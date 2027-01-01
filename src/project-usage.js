/**
 * 项目/工作区预算的周/月累计账本（P1-3 阶段 A1）。
 *
 * 口径（与运行页、预检一致）：
 * - 按 UTC 自然周（ISO 周）与 UTC 自然月分桶；
 * - 每个桶记录运行次数、步骤数、累计时长，以及 Token / 费用的三态数据；
 * - 只有运行预算里 `source !== 'unknown'` 的数值才计入 `value`，
 *   其余只增加 unknownRuns，**不写成 0**；
 * - 同一 runId 在同一项目只记一次（幂等），避免重启/补写造成重复计数；
 * - 文件与内存都有硬上限：派生数据可以丢旧桶，不能无限增长。
 *
 * 持久化位置：数据目录下 `project-usage.json`（与 sessions.json 同目录），
 * 原子落盘（writeJsonDurable，0600 权限）。项目之间用不同 scope 键隔离。
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { normalizeCostMeasure, normalizeLimits, normalizeMeasure } from './budget.js';
import { DEFAULT_PROJECT_ID, PROJECT_ID_RE } from './projects.js';
import { writeJsonDurable } from './storage/session-files.js';

export const USAGE_SCHEMA = 1;
export const MAX_USAGE_WEEKS = 16;
export const MAX_USAGE_MONTHS = 12;
export const MAX_USAGE_SCOPES = 200;
export const MAX_USAGE_SEEN = 128;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT_MS = 3_000;
const LOCK_RETRY_MS = 10;
const LOCK_STALE_MS = 15_000;

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function validProjectId(value) {
  return typeof value === 'string' && PROJECT_ID_RE.test(value) ? value : DEFAULT_PROJECT_ID;
}

/** scope 键只由项目 id 构成；无项目归属的运行归到默认项目（当前工作区）。 */
export function scopeKeyForUsage(projectId) {
  return `project:${validProjectId(projectId)}`;
}

function atMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** ISO 周键（UTC），例如 2026-W52。 */
export function weekKeyOf(value) {
  const ms = atMs(value);
  const d = new Date(ms);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7; // 周一=1 … 周日=7
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** 月键（UTC），例如 2026-12。 */
export function monthKeyOf(value) {
  const d = new Date(atMs(value));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function emptyBucket() {
  return {
    runs: 0,
    steps: 0,
    durationMs: 0,
    tokens: { total: 0, measuredRuns: 0, estimatedRuns: 0, unknownRuns: 0 },
    cost: { total: 0, measuredRuns: 0, estimatedRuns: 0, unknownRuns: 0 },
  };
}

function addMeasureToBucket(bucket, field, view) {
  const target = bucket[field];
  if (view.source === 'unknown' || view.value == null) {
    target.unknownRuns += 1;
    return;
  }
  if (view.source === 'estimated') target.estimatedRuns += 1;
  else target.measuredRuns += 1;
  target.total += Number(view.value);
  if (!Number.isFinite(target.total)) target.total = 0;
}

function sanitizeMeasureBucket(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const lim = (value) => Math.max(0, Math.min(1e15, Math.floor(finiteNonNeg(value))));
  return {
    total: Number.isFinite(Number(source.total)) && Number(source.total) >= 0 ? Number(source.total) : 0,
    measuredRuns: lim(source.measuredRuns),
    estimatedRuns: lim(source.estimatedRuns),
    unknownRuns: lim(source.unknownRuns),
  };
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBucket();
  return {
    runs: Math.floor(finiteNonNeg(raw.runs)),
    steps: Math.floor(finiteNonNeg(raw.steps)),
    durationMs: Math.floor(finiteNonNeg(raw.durationMs)),
    tokens: sanitizeMeasureBucket(raw.tokens),
    cost: sanitizeMeasureBucket(raw.cost),
  };
}

function bucketView(key, raw, roundTokens) {
  const bucket = raw && typeof raw === 'object' ? raw : null;
  const view = (field, roundValues) => {
    const target = bucket?.[field] || { total: 0, measuredRuns: 0, estimatedRuns: 0, unknownRuns: 0 };
    const known = target.measuredRuns + target.estimatedRuns;
    const source =
      known === 0
        ? 'unknown'
        : target.measuredRuns > 0 && target.estimatedRuns > 0
          ? 'mixed'
          : target.measuredRuns > 0
            ? 'measured'
            : 'estimated';
    const value =
      known === 0 ? null : roundValues ? Math.round(target.total) : Number(Number(target.total).toFixed(6));
    return {
      value,
      source,
      measuredRuns: target.measuredRuns,
      estimatedRuns: target.estimatedRuns,
      unknownRuns: target.unknownRuns,
    };
  };
  const costView = view('cost', false);
  return {
    key,
    runs: bucket ? bucket.runs : 0,
    steps: bucket ? bucket.steps : 0,
    durationMs: bucket ? bucket.durationMs : 0,
    tokens: view('tokens', roundTokens !== false),
    cost: {
      ...costView,
      currency: 'USD',
      ...(costView.source === 'unknown' ? { note: '费用未知（API 未返回计价）' } : {}),
    },
  };
}

/** 没有任何记录时的空摘要（口径与真实摘要一致，不把未知写成 0）。 */
export function emptyUsageSummary(projectId, now = Date.now()) {
  const at = atMs(now);
  return {
    scopeKey: scopeKeyForUsage(projectId),
    projectId: validProjectId(projectId),
    week: bucketView(weekKeyOf(at), null, true),
    month: bucketView(monthKeyOf(at), null, true),
  };
}

/**
 * 周期剩余：口径 = 项目/工作区默认预算上限 − 本周期累计。
 *
 * 它只反映「按项目默认上限对照本周期累计消耗」的预算空间，不是对某一次运行的
 * 拦截；单次运行仍按自身预算执行。不可得（unknown）时 remaining 为 null。
 */
export function remainingFromBucket(bucket, limits) {
  const normalized = normalizeLimitsFrom(limits);
  const view = (key) => ({
    key,
    limit: normalized[key],
    remaining: null,
    status: normalized[key] == null ? 'unset' : 'unknown',
    used: null,
    source: 'unknown',
  });
  const out = {
    maxTokens: view('maxTokens'),
    maxCostUsd: view('maxCostUsd'),
    maxDurationMs: view('maxDurationMs'),
  };
  const take = (key, used, source, roundTo) => {
    const limit = normalized[key];
    if (limit == null) return;
    if (used == null || source === 'unknown') {
      out[key] = { key, limit, remaining: null, status: 'unknown', used: null, source: 'unknown' };
      return;
    }
    const raw = Math.max(0, limit - Number(used));
    const remaining =
      key === 'maxCostUsd' ? Number(raw.toFixed(6)) : roundTo === 'ms' ? Math.floor(raw) : Math.round(raw);
    out[key] = {
      key,
      limit,
      remaining,
      status: remaining > 0 ? 'ok' : 'exhausted',
      used: key === 'maxCostUsd' ? Number(Number(used).toFixed(6)) : Math.round(Number(used)),
      source,
    };
  };
  take('maxTokens', bucket?.tokens?.value ?? null, bucket?.tokens?.source || 'unknown', 'tokens');
  take('maxCostUsd', bucket?.cost?.value ?? null, bucket?.cost?.source || 'unknown', 'cost');
  take(
    'maxDurationMs',
    Number.isFinite(Number(bucket?.durationMs)) ? Number(bucket.durationMs) : 0,
    'measured',
    'ms',
  );
  return out;
}

function normalizeLimitsFrom(limits) {
  return normalizeLimits(limits || {});
}

function readJson(file) {
  try {
    if (statSync(file).size > MAX_FILE_BYTES) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 同步短等待：账本写入临界区只有几次文件操作，用阻塞重试比异步锁更简单可靠。 */
function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

export class ProjectUsageStore {
  #file;

  #now;

  #scopes = new Map();

  #loaded = false;

  #blocked = false;

  #fileStamp = '';

  #write;

  constructor(file, { now = Date.now, write = writeJsonDurable } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('ProjectUsageStore 需要文件路径');
    this.#file = file;
    this.#now = typeof now === 'function' ? now : Date.now;
    // 测试可注入写入函数以模拟磁盘写失败；生产路径始终用原子 durable 写入。
    this.#write = typeof write === 'function' ? write : writeJsonDurable;
  }

  get file() {
    return this.#file;
  }

  load() {
    this.#scopes = new Map();
    const data = existsSync(this.#file) ? readJson(this.#file) : null;
    let repaired = false;
    if (data && typeof data === 'object' && data.scopes && typeof data.scopes === 'object') {
      for (const [rawKey, rawScope] of Object.entries(data.scopes)) {
        if (!/^project:prj_[a-z0-9]{8,20}$/.test(rawKey)) {
          repaired = true;
          continue;
        }
        if (!rawScope || typeof rawScope !== 'object') {
          repaired = true;
          continue;
        }
        const weeks = {};
        const months = {};
        const sanitizePeriods = (map, max) => {
          const out = {};
          const entries = Object.entries(map && typeof map === 'object' ? map : {})
            .filter(([key]) => /^\d{4}-(?:W\d{2}|\d{2})$/.test(key))
            .sort(([a], [b]) => a.localeCompare(b))
            .slice(-max);
          for (const [key, value] of entries) out[key] = sanitizeBucket(value);
          return out;
        };
        Object.assign(weeks, sanitizePeriods(rawScope.weeks, MAX_USAGE_WEEKS));
        Object.assign(months, sanitizePeriods(rawScope.months, MAX_USAGE_MONTHS));
        const seen = Array.isArray(rawScope.seen)
          ? rawScope.seen.filter((id) => typeof id === 'string' && RUN_ID_RE.test(id)).slice(-MAX_USAGE_SEEN)
          : [];
        this.#scopes.set(rawKey, {
          weeks,
          months,
          seen,
          updatedAt: typeof rawScope.updatedAt === 'string' ? rawScope.updatedAt.slice(0, 40) : '',
        });
      }
      if (this.#scopes.size > MAX_USAGE_SCOPES) {
        const kept = [...this.#scopes.entries()]
          .sort((a, b) => String(a[1].updatedAt).localeCompare(String(b[1].updatedAt)))
          .slice(-MAX_USAGE_SCOPES);
        this.#scopes = new Map(kept);
        repaired = true;
      }
    } else if (existsSync(this.#file)) {
      repaired = true;
      try {
        renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
      } catch {
        this.#blocked = true;
      }
    }
    this.#loaded = true;
    try {
      const st = statSync(this.#file);
      this.#fileStamp = `${st.mtimeMs}|${st.size}`;
    } catch {
      this.#fileStamp = '';
    }
    return { repaired, blocked: this.#blocked, scopes: this.#scopes.size };
  }

  #ensureLoaded() {
    if (!this.#loaded) {
      this.load();
      return;
    }
    // 桌面服务与 MCP/CLI 可能同时写账本：文件变了就重读，避免读到旧累计。
    let stamp = '';
    try {
      const st = statSync(this.#file);
      stamp = `${st.mtimeMs}|${st.size}`;
    } catch {
      stamp = '';
    }
    if (stamp !== this.#fileStamp) this.load();
  }

  #withLock(run) {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const lockFile = `${this.#file}.lock`;
    let fd = null;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        fd = openSync(lockFile, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        } catch {
          /* 锁内容只用于排查陈旧锁 */
        }
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try {
              unlinkSync(lockFile);
            } catch {
              /* 别的进程刚释放 */
            }
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) throw new Error('项目累计账本被其他进程占用');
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
        unlinkSync(lockFile);
      } catch {
        /* 已释放 */
      }
    }
  }

  #pruneScope(scope) {
    const prune = (map, max) => {
      const keys = Object.keys(map).sort();
      while (keys.length > max) {
        const old = keys.shift();
        delete map[old];
      }
    };
    prune(scope.weeks, MAX_USAGE_WEEKS);
    prune(scope.months, MAX_USAGE_MONTHS);
    if (scope.seen.length > MAX_USAGE_SEEN) scope.seen = scope.seen.slice(-MAX_USAGE_SEEN);
  }

  #save() {
    if (this.#blocked) throw new Error('项目累计账本损坏且无法备份，已停止写入');
    // 淘汰先在副本上演算：写盘失败时内存账本（包括被淘汰的旧 scope）必须保持原样，
    // 不能出现「文件没写成、内存里却删了别人的账」的状态。
    const working = new Map(this.#scopes);
    if (working.size > MAX_USAGE_SCOPES) {
      const kept = [...working.entries()]
        .sort((a, b) => String(a[1].updatedAt).localeCompare(String(b[1].updatedAt)))
        .slice(-MAX_USAGE_SCOPES);
      working.clear();
      for (const [key, value] of kept) working.set(key, value);
    }
    const payload = {
      schema: USAGE_SCHEMA,
      updatedAt: new Date(this.#now()).toISOString(),
      scopes: Object.fromEntries(working),
    };
    // 序列化后仍超过读取上限时，按最近更新淘汰最旧的 scope，绝不写出下次启动
    // 会被当成损坏文件整份丢弃的账本。
    let serialized = JSON.stringify(payload, null, 2);
    while (Buffer.byteLength(serialized, 'utf8') > MAX_FILE_BYTES && working.size > 1) {
      const oldest = [...working.entries()].sort((a, b) =>
        String(a[1].updatedAt).localeCompare(String(b[1].updatedAt)),
      )[0];
      if (!oldest) break;
      working.delete(oldest[0]);
      const trimmed = {
        schema: USAGE_SCHEMA,
        updatedAt: payload.updatedAt,
        scopes: Object.fromEntries(working),
      };
      serialized = JSON.stringify(trimmed, null, 2);
    }
    this.#write(this.#file, JSON.parse(serialized));
    this.#scopes = working;
    try {
      const st = statSync(this.#file);
      this.#fileStamp = `${st.mtimeMs}|${st.size}`;
    } catch {
      this.#fileStamp = '';
    }
  }

  /**
   * 记一次运行的项目/工作区用量。同项目同 runId 只记一次（含原地重跑：
   * 重跑沿用同一 runId，不再重复累加周月累计）。
   * 跨进程写入用短锁串行化，并在锁内重读合并，避免相互覆盖丢账。
   * 返回是否真的写入（重复/非法 runId 返回 false）。
   */
  recordRun({
    runId = '',
    projectId = '',
    at = this.#now(),
    tokens = null,
    cost = null,
    durationMs = 0,
    steps = 0,
  } = {}) {
    if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return false;
    return this.#withLock(() => {
      this.load();
      const key = scopeKeyForUsage(projectId);
      const existing = this.#scopes.get(key);
      const isNewScope = !existing;
      if (existing && existing.seen.includes(runId)) return false;
      // 快照必须在任何修改（含 seen.push 与新建周/月桶）之前拍下：
      // 落盘失败时回滚到原样，否则 seen 里留下 runId，重试会被当重复而丢账。
      const previous = existing ? JSON.parse(JSON.stringify(existing)) : null;
      const scope = existing || { weeks: {}, months: {}, seen: [], updatedAt: '' };
      if (isNewScope) this.#scopes.set(key, scope);
      scope.seen.push(runId);
      const ms = atMs(at);
      const weekKey = weekKeyOf(ms);
      const monthKey = monthKeyOf(ms);
      const tokenInput = tokens && typeof tokens === 'object' && !Array.isArray(tokens) ? tokens : null;
      const costInput = cost && typeof cost === 'object' && !Array.isArray(cost) ? cost : null;
      const tokenView = normalizeMeasure(tokenInput);
      const costView = normalizeCostMeasure(costInput, tokenInput);
      const apply = (bucket) => {
        bucket.runs += 1;
        bucket.steps += Math.floor(finiteNonNeg(steps));
        bucket.durationMs += Math.floor(finiteNonNeg(durationMs));
        addMeasureToBucket(bucket, 'tokens', tokenView);
        addMeasureToBucket(bucket, 'cost', costView);
      };
      if (!scope.weeks[weekKey]) scope.weeks[weekKey] = emptyBucket();
      if (!scope.months[monthKey]) scope.months[monthKey] = emptyBucket();
      apply(scope.weeks[weekKey]);
      apply(scope.months[monthKey]);
      scope.updatedAt = new Date(ms).toISOString();
      this.#pruneScope(scope);
      try {
        this.#save();
      } catch (error) {
        if (isNewScope) this.#scopes.delete(key);
        else this.#scopes.set(key, previous);
        throw error;
      }
      return true;
    });
  }

  /** 规划 LLM 用量写入项目账本：只累计 token/成本/时长，不增加 run/steps 次数。 */
  recordPlannerUsage({ projectId = '', at = this.#now(), tokens = null, cost = null, durationMs = 0 } = {}) {
    return this.#withLock(() => {
      this.load();
      const key = scopeKeyForUsage(projectId);
      const existing = this.#scopes.get(key);
      const isNewScope = !existing;
      const previous = existing ? JSON.parse(JSON.stringify(existing)) : null;
      const scope = existing || { weeks: {}, months: {}, seen: [], updatedAt: '' };
      if (isNewScope) this.#scopes.set(key, scope);
      const ms = atMs(at);
      const weekKey = weekKeyOf(ms);
      const monthKey = monthKeyOf(ms);
      const tokenInput = tokens && typeof tokens === 'object' && !Array.isArray(tokens) ? tokens : null;
      const costInput = cost && typeof cost === 'object' && !Array.isArray(cost) ? cost : null;
      const tokenView = normalizeMeasure(tokenInput);
      const costView = normalizeCostMeasure(costInput, tokenInput);
      const apply = (bucket) => {
        bucket.durationMs += Math.floor(finiteNonNeg(durationMs));
        addMeasureToBucket(bucket, 'tokens', tokenView);
        addMeasureToBucket(bucket, 'cost', costView);
      };
      if (!scope.weeks[weekKey]) scope.weeks[weekKey] = emptyBucket();
      if (!scope.months[monthKey]) scope.months[monthKey] = emptyBucket();
      apply(scope.weeks[weekKey]);
      apply(scope.months[monthKey]);
      scope.updatedAt = new Date(ms).toISOString();
      this.#pruneScope(scope);
      try {
        this.#save();
      } catch (error) {
        if (isNewScope) this.#scopes.delete(key);
        else this.#scopes.set(key, previous);
        throw error;
      }
      return true;
    });
  }

  /** 查询某个项目/工作区当前周与月的累计（无记录返回全 0 次、未知口径）。 */
  summary(projectId = '', { now = this.#now() } = {}) {
    this.#ensureLoaded();
    const key = scopeKeyForUsage(projectId);
    const scope = this.#scopes.get(key);
    const ms = atMs(now);
    const weekKey = weekKeyOf(ms);
    const monthKey = monthKeyOf(ms);
    return {
      scopeKey: key,
      projectId: validProjectId(projectId),
      week: bucketView(weekKey, scope?.weeks?.[weekKey], true),
      month: bucketView(monthKey, scope?.months?.[monthKey], true),
    };
  }

  /** 给诊断/测试用：当前保留的 scope 数量。 */
  size() {
    this.#ensureLoaded();
    return this.#scopes.size;
  }
}
