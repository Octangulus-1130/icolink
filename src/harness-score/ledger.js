/**
 * 聚合评分账本（批次 1b）：`<数据目录>/scores/aggregate.json`。
 *
 * 只存计数、加权和、桶键/版本键与时间戳——不存 prompt、标题、任务描述、输出正文
 * 或文件路径。运行记录默认只保留 40 条，账本让长期样本不被裁掉。
 *
 * 安全与边界：
 * - 路径固定在数据目录内；读取/写入都拒绝符号链接与非真实目录；
 * - 原子 durable 写入（fsync + rename），POSIX 0600/0700，Windows 走 ACL pin；
 * - 短锁串行化跨进程写入，同一 runId 幂等（lastProcessedRunIds ≤ 256）；
 * - Harness/版本/桶/日期/文件大小都有硬上限（≤ 512KB），超限按最旧裁剪；
 * - 写入失败向调用方抛出，由编排层吞掉（不影响运行收尾），下次可从历史重建。
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { scheduleAclPin } from '../acl.js';
import { isInsideRoot } from '../security.js';
import { writeJsonDurable } from '../storage/session-files.js';
import {
  POLICY_VERSION,
  INTERNAL_DIMS,
  parseBucketKey,
  normalizeVersionKey,
  sanitizeHarnessId,
} from './policy.js';
import { createStats, addContributions, statsFromPlain, statsToPlain, mergeStats } from './stats.js';
import { extractRunContributions } from './extract.js';

export const LEDGER_SCHEMA = 1;
export const AGGREGATION_VERSION = 1;
export const MAX_LEDGER_BYTES = 512 * 1024;
export const MAX_PROCESSED_RUNS = 256;
export const MAX_LEDGER_HARNESSES = 64;
export const MAX_LEDGER_VERSIONS = 8;
export const MAX_LEDGER_BUCKETS = 48;
export const MAX_BUCKET_DAYS = 366;
export const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_RETRY_MS = 10;

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIM_SET = new Set(INTERNAL_DIMS);

function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

function finiteNonNeg(value, cap = 1e12) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(cap, n);
}

function versionKeyOf(raw) {
  return normalizeVersionKey(raw);
}

function emptyLedger() {
  return {
    schema: LEDGER_SCHEMA,
    aggregationVersion: AGGREGATION_VERSION,
    policyVersion: POLICY_VERSION,
    updatedAt: '',
    lastProcessedRunIds: [],
    harnesses: {},
  };
}

function sanitizeCell(raw) {
  if (!Array.isArray(raw)) return null;
  const [n, sw, swy, swy2] = raw.map((value) => finiteNonNeg(value, 1e15));
  if (!Number.isFinite(n) || n === 0) return null;
  const safeSw = Math.max(0, sw);
  const safeSwy = Math.min(safeSw, Math.max(0, swy));
  const safeSwy2 = Math.min(safeSw, Math.max(0, swy2));
  return [n, safeSw, safeSwy, safeSwy2];
}

function sanitizeBins(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [bin, value] of Object.entries(raw)) {
    if (count >= 32) break;
    if (!/^\d{1,2}$/.test(bin) || Number(bin) < 0 || Number(bin) >= 32) continue;
    const num = finiteNonNeg(value, 1e12);
    if (!(num > 0)) continue;
    out[bin] = num;
    count += 1;
  }
  return out;
}

// eslint-disable-next-line complexity -- 账本磁盘结构逐字段白名单清洗，防原型污染与超限。
function sanitizeVersionData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { buckets: {} };
  const rawBuckets =
    raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets) ? raw.buckets : {};
  const buckets = {};
  let bucketCount = 0;
  for (const [bucketKey, bucket] of Object.entries(rawBuckets)) {
    if (bucketCount >= MAX_LEDGER_BUCKETS) break;
    const parsed = parseBucketKey(bucketKey);
    if (!parsed) continue;
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const dims = {};
    if (bucket.dims && typeof bucket.dims === 'object' && !Array.isArray(bucket.dims)) {
      for (const [dim, days] of Object.entries(bucket.dims)) {
        if (!DIM_SET.has(dim) || !days || typeof days !== 'object' || Array.isArray(days)) continue;
        const outDays = {};
        for (const [day, cell] of Object.entries(days)) {
          if (!DAY_KEY_RE.test(day)) continue;
          const clean = sanitizeCell(cell);
          if (clean) outDays[day] = clean;
        }
        const trimmed = trimDaysObject(outDays, MAX_BUCKET_DAYS);
        if (Object.keys(trimmed).length) dims[dim] = trimmed;
      }
    }
    const eff = {};
    if (bucket.eff && typeof bucket.eff === 'object' && !Array.isArray(bucket.eff)) {
      for (const field of ['dur', 'costM', 'costE']) {
        const days = bucket.eff[field];
        if (!days || typeof days !== 'object' || Array.isArray(days)) continue;
        const outDays = {};
        for (const [day, bins] of Object.entries(days)) {
          if (!DAY_KEY_RE.test(day)) continue;
          const clean = sanitizeBins(bins);
          if (Object.keys(clean).length) outDays[day] = clean;
        }
        const trimmed = trimDaysObject(outDays, MAX_BUCKET_DAYS);
        if (Object.keys(trimmed).length) eff[field] = trimmed;
      }
    }
    if (!Object.keys(dims).length && !Object.keys(eff).length) continue;
    buckets[bucketKey] = { dims, ...(Object.keys(eff).length ? { eff } : {}) };
    bucketCount += 1;
  }
  return { buckets };
}

function trimDaysObject(days, max) {
  const keys = Object.keys(days).sort();
  if (keys.length <= max) return days;
  const out = {};
  for (const key of keys.slice(-max)) out[key] = days[key];
  return out;
}

function sanitizeProcessedIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw.slice(-MAX_PROCESSED_RUNS * 2)) {
    if (typeof item !== 'string' || !RUN_ID_RE.test(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.slice(-MAX_PROCESSED_RUNS);
}

function sanitizeHarnesses(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let harnessCount = 0;
  for (const [rawId, harness] of Object.entries(raw)) {
    if (harnessCount >= MAX_LEDGER_HARNESSES) break;
    const id = sanitizeHarnessId(rawId);
    if (!id || !harness || typeof harness !== 'object' || Array.isArray(harness)) continue;
    const rawVersions =
      harness.versions && typeof harness.versions === 'object' && !Array.isArray(harness.versions)
        ? harness.versions
        : {};
    const versions = {};
    let versionCount = 0;
    for (const [rawVersion, versionData] of Object.entries(rawVersions)) {
      if (versionCount >= MAX_LEDGER_VERSIONS) break;
      const key = versionKeyOf(rawVersion);
      const clean = sanitizeVersionData(versionData);
      if (!Object.keys(clean.buckets).length) continue;
      versions[key] = clean;
      versionCount += 1;
    }
    if (!Object.keys(versions).length) continue;
    out[id] = {
      updatedAt:
        typeof harness.updatedAt === 'string' && harness.updatedAt ? harness.updatedAt.slice(0, 40) : '',
      versions,
    };
    harnessCount += 1;
  }
  return out;
}

function latestDayOfBuckets(buckets) {
  let latest = '';
  for (const bucket of Object.values(buckets || {})) {
    for (const days of Object.values(bucket?.dims || {})) {
      for (const day of Object.keys(days || {})) if (day > latest) latest = day;
    }
    for (const field of ['dur', 'costM', 'costE']) {
      for (const day of Object.keys(bucket?.eff?.[field] || {})) if (day > latest) latest = day;
    }
  }
  return latest;
}

function scaleVersionData(versionData, factor) {
  if (factor === 1) return versionData;
  const buckets = {};
  for (const [bucketKey, bucket] of Object.entries(versionData.buckets || {})) {
    const dims = {};
    for (const [dim, days] of Object.entries(bucket.dims || {})) {
      const outDays = {};
      for (const [day, cell] of Object.entries(days)) {
        const [n, sw, swy, swy2] = cell;
        outDays[day] = [n, sw * factor, swy * factor, swy2 * factor];
      }
      dims[dim] = outDays;
    }
    const eff = {};
    for (const field of ['dur', 'costM', 'costE']) {
      const days = bucket.eff?.[field];
      if (!days) continue;
      const outDays = {};
      for (const [day, bins] of Object.entries(days)) {
        const outBins = {};
        for (const [bin, count] of Object.entries(bins)) outBins[bin] = count * factor;
        outDays[day] = outBins;
      }
      eff[field] = outDays;
    }
    buckets[bucketKey] = { dims, ...(Object.keys(eff).length ? { eff } : {}) };
  }
  return { buckets };
}

/** 将账本原始结构（按版本分组）展平为查询用 stats，并应用版本漂移折扣。 */
export function flattenLedgerHarnesses(harnesses, currentVersions = {}) {
  const stats = createStats();
  let versionDiscounted = 0;
  for (const [harnessId, harness] of Object.entries(harnesses || {})) {
    const rawCurrent =
      currentVersions && typeof currentVersions === 'object' ? String(currentVersions[harnessId] || '') : '';
    const current = normalizeVersionKey(rawCurrent);
    for (const [version, versionData] of Object.entries(harness.versions || {})) {
      const stale = Boolean(
        rawCurrent && current !== 'unknown' && version !== 'unknown' && version !== current,
      );
      if (stale) versionDiscounted += 1;
      const scaled = scaleVersionData(versionData, stale ? 0.3 : 1);
      const partial = statsFromPlain({ harnesses: { [harnessId]: scaled } });
      mergeStats(stats, partial);
    }
  }
  return { stats, versionDiscounted };
}

function oldestDayCandidate(ledger) {
  let best = null;
  for (const [harnessId, harness] of Object.entries(ledger.harnesses)) {
    for (const [version, versionData] of Object.entries(harness.versions)) {
      for (const [bucketKey, bucket] of Object.entries(versionData.buckets)) {
        const consider = (day, pathInfo) => {
          if (!best || day < best.day) {
            best = { day, harnessId, version, bucketKey, ...pathInfo };
          }
        };
        for (const [dim, days] of Object.entries(bucket.dims || {})) {
          for (const day of Object.keys(days)) consider(day, { kind: 'dim', dim });
        }
        for (const field of ['dur', 'costM', 'costE']) {
          for (const day of Object.keys(bucket.eff?.[field] || {})) {
            consider(day, { kind: 'eff', field });
          }
        }
      }
    }
  }
  return best;
}

function pruneBounds(ledger) {
  // Harness 上限：按 updatedAt 淘汰最旧。
  const harnessIds = Object.keys(ledger.harnesses);
  if (harnessIds.length > MAX_LEDGER_HARNESSES) {
    const keep = harnessIds
      .sort((a, b) =>
        String(ledger.harnesses[a].updatedAt || '').localeCompare(
          String(ledger.harnesses[b].updatedAt || ''),
        ),
      )
      .slice(-MAX_LEDGER_HARNESSES);
    const next = {};
    for (const id of keep) next[id] = ledger.harnesses[id];
    ledger.harnesses = next;
  }
  for (const harness of Object.values(ledger.harnesses)) {
    const versions = Object.keys(harness.versions);
    if (versions.length > MAX_LEDGER_VERSIONS) {
      const keep = versions
        .sort((a, b) =>
          latestDayOfBuckets(harness.versions[a].buckets).localeCompare(
            latestDayOfBuckets(harness.versions[b].buckets),
          ),
        )
        .slice(-MAX_LEDGER_VERSIONS);
      const next = {};
      for (const version of keep) next[version] = harness.versions[version];
      harness.versions = next;
    }
    for (const versionData of Object.values(harness.versions)) {
      const keys = Object.keys(versionData.buckets);
      if (keys.length > MAX_LEDGER_BUCKETS) {
        const keep = keys
          .sort((a, b) =>
            latestDayOfBuckets({ [a]: versionData.buckets[a] }).localeCompare(
              latestDayOfBuckets({ [b]: versionData.buckets[b] }),
            ),
          )
          .slice(-MAX_LEDGER_BUCKETS);
        const next = {};
        for (const key of keep) next[key] = versionData.buckets[key];
        versionData.buckets = next;
      }
      for (const bucket of Object.values(versionData.buckets)) {
        for (const dim of Object.keys(bucket.dims || {})) {
          bucket.dims[dim] = trimDaysObject(bucket.dims[dim], MAX_BUCKET_DAYS);
        }
        for (const field of ['dur', 'costM', 'costE']) {
          if (bucket.eff?.[field]) bucket.eff[field] = trimDaysObject(bucket.eff[field], MAX_BUCKET_DAYS);
        }
      }
    }
  }
}

function trimToByteLimit(ledger, maxBytes) {
  let serialized = JSON.stringify(ledger);
  let guard = 0;
  while (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    guard += 1;
    if (guard > 100000) throw new Error('评分账本超过大小上限，拒绝写出');
    const candidate = oldestDayCandidate(ledger);
    if (!candidate) {
      const ids = Object.keys(ledger.harnesses);
      if (ids.length > 1) {
        const oldest = ids.sort((a, b) =>
          String(ledger.harnesses[a].updatedAt || '').localeCompare(
            String(ledger.harnesses[b].updatedAt || ''),
          ),
        )[0];
        delete ledger.harnesses[oldest];
        serialized = JSON.stringify(ledger);
        continue;
      }
      break;
    }
    const bucket =
      ledger.harnesses[candidate.harnessId].versions[candidate.version].buckets[candidate.bucketKey];
    if (candidate.kind === 'dim') delete bucket.dims[candidate.dim][candidate.day];
    else delete bucket.eff[candidate.field][candidate.day];
    const emptyDims = Object.entries(bucket.dims || {}).every(([, days]) => !Object.keys(days).length);
    const emptyEff = ['dur', 'costM', 'costE'].every(
      (field) => !bucket.eff?.[field] || !Object.keys(bucket.eff[field]).length,
    );
    if (emptyDims && emptyEff)
      delete ledger.harnesses[candidate.harnessId].versions[candidate.version].buckets[candidate.bucketKey];
    const versionData = ledger.harnesses[candidate.harnessId].versions[candidate.version];
    if (versionData && !Object.keys(versionData.buckets).length) {
      delete ledger.harnesses[candidate.harnessId].versions[candidate.version];
    }
    const harness = ledger.harnesses[candidate.harnessId];
    if (harness && !Object.keys(harness.versions).length) delete ledger.harnesses[candidate.harnessId];
    serialized = JSON.stringify(ledger);
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new Error('评分账本超过大小上限，拒绝写出');
  }
  return JSON.parse(serialized);
}

export class ScoreLedger {
  #dataDir;

  #scoresDir;

  #file;

  #now;

  #write;

  constructor({ dataDir, now = Date.now, write = null } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('ScoreLedger 需要数据目录');
    this.#dataDir = path.resolve(dataDir);
    this.#scoresDir = path.join(this.#dataDir, 'scores');
    this.#file = path.join(this.#scoresDir, 'aggregate.json');
    this.#now = typeof now === 'function' ? now : Date.now;
    this.#write = typeof write === 'function' ? write : null;
  }

  get file() {
    return this.#file;
  }

  get dataDir() {
    return this.#dataDir;
  }

  #realDataDir() {
    try {
      const info = lstatSync(this.#dataDir);
      if (info.isSymbolicLink() || !info.isDirectory()) return '';
      const real = realpathSync.native(this.#dataDir);
      const check = lstatSync(real);
      return check.isSymbolicLink() || !check.isDirectory() ? '' : real;
    } catch {
      // 数据目录还不存在：按解析后的路径校验，创建时再复查。
      if (!existsSync(this.#dataDir)) return this.#dataDir;
      return '';
    }
  }

  #safeScoresDir({ create = false } = {}) {
    const dataReal = this.#realDataDir();
    if (!dataReal) throw new Error('数据目录不可信（链接或非目录），拒绝读写评分账本');
    let info = null;
    try {
      info = lstatSync(this.#scoresDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (info) {
      if (info.isSymbolicLink()) throw new Error('评分目录是符号链接，拒绝访问');
      if (!info.isDirectory()) throw new Error('评分目录不是目录，拒绝访问');
    } else if (create) {
      mkdirSync(this.#scoresDir, { recursive: true, mode: 0o700 });
      if (!existsSync(this.#dataDir)) mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    } else {
      return '';
    }
    const real = realpathSync.native(this.#scoresDir);
    const check = lstatSync(real);
    if (check.isSymbolicLink() || !check.isDirectory()) throw new Error('评分目录不可信');
    if (!isInsideRoot(dataReal, real)) throw new Error('评分目录不在数据目录内，拒绝访问');
    if (create) {
      if (process.platform === 'win32') {
        scheduleAclPin(real);
      } else {
        try {
          chmodSync(real, 0o700);
        } catch {
          /* 已存在目录权限收紧失败不阻断读取，文件本身仍按 0600 写 */
        }
      }
    }
    return real;
  }

  #safeReadFile() {
    let dir;
    try {
      dir = this.#safeScoresDir({ create: false });
    } catch {
      return { ok: false, reason: 'unsafe_dir' };
    }
    if (!dir) return { ok: false, reason: 'missing', exists: false };
    let info;
    try {
      info = lstatSync(this.#file);
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, reason: 'missing', exists: false };
      return { ok: false, reason: 'unreadable' };
    }
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!info.isFile()) return { ok: false, reason: 'not_file' };
    if (info.size > MAX_LEDGER_BYTES) return { ok: false, reason: 'too_large' };
    try {
      const real = realpathSync.native(this.#file);
      if (!isInsideRoot(dir, real)) return { ok: false, reason: 'outside_root' };
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    return { ok: true, dir, info };
  }

  #parseRaw() {
    const check = this.#safeReadFile();
    if (!check.ok) return { ok: false, reason: check.reason, exists: check.exists === true, raw: null };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return { ok: false, reason: 'corrupt', exists: true, raw: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'corrupt', exists: true, raw: null };
    }
    if (parsed.schema !== LEDGER_SCHEMA || parsed.aggregationVersion !== AGGREGATION_VERSION) {
      return { ok: false, reason: 'version_mismatch', stale: true, exists: true, raw: null };
    }
    const ledger = {
      schema: LEDGER_SCHEMA,
      aggregationVersion: AGGREGATION_VERSION,
      policyVersion:
        typeof parsed.policyVersion === 'string' && parsed.policyVersion
          ? parsed.policyVersion.slice(0, 40)
          : POLICY_VERSION,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt.slice(0, 40) : '',
      lastProcessedRunIds: sanitizeProcessedIds(parsed.lastProcessedRunIds),
      harnesses: sanitizeHarnesses(parsed.harnesses),
    };
    return { ok: true, raw: ledger };
  }

  /** 读取账本并展平为查询用 stats（版本漂移折扣在此应用）。 */
  read({ currentVersions = {} } = {}) {
    const parsed = this.#parseRaw();
    const meta = {
      exists: parsed.exists === true,
      stale: parsed.stale === true,
      reason: parsed.reason || '',
      updatedAt: parsed.raw?.updatedAt || '',
      policyVersion: parsed.raw?.policyVersion || '',
      aggregationVersion: AGGREGATION_VERSION,
      processedRuns: parsed.raw?.lastProcessedRunIds?.length || 0,
    };
    if (!parsed.ok) {
      return { ok: false, stats: createStats(), meta: { ...meta, versionDiscounted: 0 } };
    }
    const { stats, versionDiscounted } = flattenLedgerHarnesses(parsed.raw.harnesses, currentVersions);
    return { ok: true, stats, meta: { ...meta, versionDiscounted } };
  }

  #withLock(run) {
    this.#safeScoresDir({ create: true });
    const lockFile = `${this.#file}.lock`;
    const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`;
    let fd = null;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        fd = openSync(lockFile, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), 'utf8');
        } catch {
          /* 锁内容只用于排查陈旧锁与归属校验 */
        }
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const st = lstatSync(lockFile);
          if (st.isSymbolicLink()) throw new Error('评分账本锁是符号链接，拒绝继续');
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try {
              // 删除前复核同一个锁文件（mtime/size/ino），降低陈旧锁清理 TOCTOU。
              const again = lstatSync(lockFile);
              if (
                !again.isSymbolicLink() &&
                again.isFile() &&
                again.mtimeMs === st.mtimeMs &&
                again.size === st.size &&
                again.ino === st.ino
              ) {
                unlinkSync(lockFile);
              }
            } catch {
              /* 别的进程刚释放 */
            }
            continue;
          }
        } catch (inspectError) {
          if (inspectError?.message?.includes('符号链接')) throw inspectError;
          if (Date.now() > deadline) throw new Error('评分账本被其他进程占用');
          sleepSync(LOCK_RETRY_MS);
          continue;
        }
        if (Date.now() > deadline) throw new Error('评分账本被其他进程占用');
        sleepSync(LOCK_RETRY_MS);
      }
    }
    try {
      return run();
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
      try {
        // 只有锁内容里的 token 仍属于自己才释放，避免陈旧锁接管后误删新持锁者的锁。
        const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (parsed && parsed.token === token) unlinkSync(lockFile);
      } catch {
        /* 锁已不在或无法读取：不冒险删除未知文件 */
      }
    }
  }

  #persist(ledger) {
    pruneBounds(ledger);
    const payload = trimToByteLimit(ledger, MAX_LEDGER_BYTES);
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_LEDGER_BYTES) {
      throw new Error('评分账本超过大小上限，拒绝写出');
    }
    const dir = this.#safeScoresDir({ create: true });
    this.#safeReadTarget(dir);
    if (this.#write) {
      this.#write(this.#file, payload);
    } else {
      if (process.platform === 'win32') scheduleAclPin(dir);
      writeJsonDurable(this.#file, payload, { mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(this.#file, 0o600);
        } catch {
          /* 已存在权限由 umask 兜底 */
        }
      }
    }
    return payload;
  }

  #safeReadTarget(dir) {
    let info = null;
    try {
      info = lstatSync(this.#file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error('评分账本文件是符号链接，拒绝写入');
    if (!info.isFile()) throw new Error('评分账本路径不是普通文件，拒绝写入');
    const real = realpathSync.native(this.#file);
    if (!isInsideRoot(dir, real)) throw new Error('评分账本真实路径不在评分目录内，拒绝写入');
  }

  #mergeContributions(ledger, contributions) {
    const groups = new Map();
    for (const obs of contributions) {
      const harnessId = sanitizeHarnessId(obs.harnessId);
      if (!harnessId) continue;
      const bucketKey = obs.bucketKey;
      if (!bucketKey || !parseBucketKey(bucketKey)) continue;
      const version = versionKeyOf(obs.version);
      const key = JSON.stringify([harnessId, version]);
      if (!groups.has(key)) groups.set(key, { harnessId, version, items: [] });
      groups.get(key).items.push({ ...obs, harnessId, bucketKey });
    }
    for (const group of groups.values()) {
      const { harnessId, version, items } = group;
      if (!ledger.harnesses[harnessId]) {
        ledger.harnesses[harnessId] = { updatedAt: '', versions: {} };
      }
      const harness = ledger.harnesses[harnessId];
      if (!harness.versions[version]) harness.versions[version] = { buckets: {} };
      const existing = harness.versions[version].buckets;
      const stats = statsFromPlain({ harnesses: { [harnessId]: { buckets: existing } } });
      const partial = createStats();
      addContributions(partial, items);
      mergeStats(stats, partial);
      const plain = statsToPlain(stats);
      harness.versions[version] = { buckets: plain.harnesses?.[harnessId]?.buckets || {} };
      harness.updatedAt = new Date(this.#now()).toISOString();
    }
  }

  /**
   * 记录一条已结束运行的评分摘要。
   * @returns {{recorded:boolean, reason?:string}}
   */
  recordRun(run, { versions = {}, policyVersion = POLICY_VERSION, now = null } = {}) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) return { recorded: false, reason: 'invalid' };
    if (run.kind === 'trial') return { recorded: false, reason: 'trial' };
    if (typeof run.id !== 'string' || !RUN_ID_RE.test(run.id))
      return { recorded: false, reason: 'invalid_id' };
    const at = now !== null && now !== undefined && Number.isFinite(Number(now)) ? Number(now) : this.#now();
    return this.#withLock(() => {
      const parsed = this.#parseRaw();
      let ledger;
      if (parsed.ok) ledger = parsed.raw;
      else if (
        parsed.reason === 'corrupt' ||
        parsed.reason === 'too_large' ||
        parsed.reason === 'version_mismatch'
      ) {
        // 损坏/旧结构/超限：保留备份后从空账本开始（可从历史重建）。
        this.#backupCorrupt();
        ledger = emptyLedger();
      } else if (
        parsed.reason === 'symlink' ||
        parsed.reason === 'unsafe_dir' ||
        parsed.reason === 'outside_root'
      ) {
        throw new Error(`评分账本路径不可信：${parsed.reason}`);
      } else {
        ledger = emptyLedger();
      }
      if (ledger.lastProcessedRunIds.includes(run.id)) return { recorded: false, reason: 'duplicate' };
      const extracted = extractRunContributions(run, { now: at, versions, currentVersions: {} });
      if (extracted.trial) return { recorded: false, reason: 'trial' };
      this.#mergeContributions(ledger, extracted.contributions);
      ledger.lastProcessedRunIds.push(run.id);
      if (ledger.lastProcessedRunIds.length > MAX_PROCESSED_RUNS) {
        ledger.lastProcessedRunIds = ledger.lastProcessedRunIds.slice(-MAX_PROCESSED_RUNS);
      }
      ledger.updatedAt = new Date(at).toISOString();
      ledger.policyVersion =
        typeof policyVersion === 'string' && policyVersion ? policyVersion.slice(0, 40) : POLICY_VERSION;
      this.#persist(ledger);
      return { recorded: true };
    });
  }

  /** 备份损坏/旧结构/超限账本；超限文件不做整份读取，只按 lstat 校验后改名。 */
  #backupCorrupt() {
    if (this.#write) return;
    let dir;
    try {
      dir = this.#safeScoresDir({ create: false });
    } catch {
      throw new Error('评分账本目录不可信，无法备份，已停止写入');
    }
    if (!dir) return;
    let info;
    try {
      info = lstatSync(this.#file);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new Error('评分账本无法读取状态，已停止写入');
    }
    if (info.isSymbolicLink()) throw new Error('评分账本文件是符号链接，拒绝备份');
    if (!info.isFile()) throw new Error('评分账本路径不是普通文件，拒绝备份');
    try {
      const real = realpathSync.native(this.#file);
      if (!isInsideRoot(dir, real)) throw new Error('outside');
    } catch {
      throw new Error('评分账本真实路径不在评分目录内，拒绝备份');
    }
    try {
      renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
    } catch {
      /* 备份失败不覆盖原文件 */
      throw new Error('评分账本损坏且无法备份，已停止写入');
    }
    this.#pruneBackups(dir);
  }

  #pruneBackups(dir) {
    try {
      const names = readdirSync(dir)
        .filter((name) => /^aggregate\.json\.corrupt-\d+\.bak$/.test(name))
        .sort();
      while (names.length > 3) {
        const oldest = names.shift();
        try {
          const full = path.join(dir, oldest);
          const info = lstatSync(full);
          if (info.isFile() && !info.isSymbolicLink()) unlinkSync(full);
        } catch {
          /* 清理旧备份失败不影响本次写入 */
        }
      }
    } catch {
      /* 忽略 */
    }
  }

  /** 从历史运行重建账本（原子替换）；只写非 trial 运行。 */
  rebuild(runs = [], { versions = {}, now = null, policyVersion = POLICY_VERSION } = {}) {
    const at = now !== null && now !== undefined && Number.isFinite(Number(now)) ? Number(now) : this.#now();
    return this.#withLock(() => {
      const ledger = emptyLedger();
      let processed = 0;
      for (const run of Array.isArray(runs) ? runs : []) {
        if (!run || typeof run !== 'object' || run.kind === 'trial') continue;
        if (typeof run.id !== 'string' || !RUN_ID_RE.test(run.id)) continue;
        if (ledger.lastProcessedRunIds.includes(run.id)) continue;
        const extracted = extractRunContributions(run, { now: at, versions, currentVersions: {} });
        if (extracted.trial) continue;
        this.#mergeContributions(ledger, extracted.contributions);
        ledger.lastProcessedRunIds.push(run.id);
        if (ledger.lastProcessedRunIds.length > MAX_PROCESSED_RUNS) {
          ledger.lastProcessedRunIds = ledger.lastProcessedRunIds.slice(-MAX_PROCESSED_RUNS);
        }
        processed += 1;
      }
      ledger.updatedAt = new Date(at).toISOString();
      ledger.policyVersion =
        typeof policyVersion === 'string' && policyVersion ? policyVersion.slice(0, 40) : POLICY_VERSION;
      this.#persist(ledger);
      return { rebuilt: true, processed, updatedAt: ledger.updatedAt };
    });
  }

  /** 仅清空聚合账本文件（不删除运行记录/审计）。调用方需已完成确认与审计。 */
  reset() {
    return this.#withLock(() => {
      const check = this.#safeReadFile();
      if (!check.ok) return { cleared: false, reason: check.reason };
      if (check.info.isSymbolicLink() || !check.info.isFile()) return { cleared: false, reason: 'unsafe' };
      try {
        unlinkSync(this.#file);
        return { cleared: true };
      } catch {
        return { cleared: false, reason: 'unlink_failed' };
      }
    });
  }
}
