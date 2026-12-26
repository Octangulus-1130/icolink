/**
 * per-run 跨进程原子占位（C5-1 / R1）。
 *
 * 保护范围只有「原地重跑未完成步骤」：同一 runId 被两个 icolink 进程同时点重跑时，
 * 以前两边都能通过 ownerPid 检查，在 stepResumePlanOf 的异步窗口里同时进入执行、
 * 互相覆盖运行记录与工作区文件。这里在 `<数据目录>/.run-claims/<runId>.json` 用
 * `open(..., 'wx', 0o600)` 原子创建一个只含元数据的占位：
 *
 * - 写入 `{schema:1, runId, pid, token, startedAt}`；runId 只接受白名单形状，
 *   路径纯推导，不接受调用方路径；数据目录与占位目录拒绝符号链接/非普通目录，
 *   创建后 realpath 必须仍归属数据目录；占位文件拒绝符号链接/非普通文件；
 * - EEXIST 时读取占位：持有者 pid 活着（含 EPERM）→ 拒绝抢占；
 *   持有者已死、或文件损坏/为空且 mtime 已超过新鲜窗口 → 回收后重试；
 *   刚创建的空/坏文件（mtime 很新）按「正在写入」处理，绝不误判陈旧；
 * - 回收与创建在同一个 per-run 短互斥（`<runId>.lock`，PID 存活 + mtime 兜底）
 *   里重新读取与换名，两个回收者只可能有一个成功，不会互删新占位；
 * - 陈旧锁本身的回收再经按指纹命名的 takeover 标记串行化（`.take-<指纹前 16 位>`），
 *   拿到标记后二次核对锁文件仍是被判陈旧的那一份才换名，绝不搬走刚建好的活锁；
 * - 释放时校验 token，只删自己的那一份；任何失败/超时一律 fail-closed（返回 ok:false）；
 * - 进程崩溃残留由启动清理（cleanupDeadClaims）或下一次获取按 PID 回收。
 * - 残余边界：Windows 没有 O_NOFOLLOW，读取前的 lstat 与 open/fstat、释放时校验
 *   token 与 unlink 之间仍存在同用户可替换文件的窄 TOCTOU；获取/加锁等待是有界
 *   同步等待（约 600ms / 1.5s），按本地单用户模型接受并如实记录。
 *
 * 不共用 cancel/owner-* 通道令牌：重跑占位与跨进程取消是两条独立边界。
 */

/* eslint-disable complexity -- 占位获取/回收是线性排列的多重安全检查，拆散反而难以核对每条失败路径。 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { pidAlive } from './store.js';

export const RUN_CLAIM_RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
export const RUN_CLAIM_FILE_RE = /^(run_[A-Za-z0-9_-]{4,40})\.json$/;
export const RUN_CLAIM_LOCK_RE = /^(run_[A-Za-z0-9_-]{4,40})\.lock$/;
export const RUN_CLAIM_TAKEOVER_RE = /^(run_[A-Za-z0-9_-]{4,40})\.take-[a-f0-9]{16}$/;
export const RUN_CLAIM_LIMITS = Object.freeze({
  maxFileBytes: 2048,
  freshGraceMs: 5_000,
  acquireWaitMs: 600,
  lockWaitMs: 1_500,
  lockStaleMs: 10_000,
  retryMs: 15,
});

const CLAIM_DIR_NAME = '.run-claims';
const STALE_PREFIX = '.stale-';
const TOKEN_RE = /^[a-f0-9]{32,128}$/;
const IS_WINDOWS = process.platform === 'win32';
const TRANSIENT_OPEN_CODES = ['EBUSY', 'EPERM', 'EACCES'];

function isTransientOpenError(error) {
  return IS_WINDOWS && TRANSIENT_OPEN_CODES.includes(error?.code);
}

function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, Math.max(1, Number(ms) || 1));
}

function safeEqualText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length || left.length === 0) return false;
  try {
    return timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function isPrivatePosixMode(info) {
  if (IS_WINDOWS) return true;
  return typeof info.mode === 'number' && (info.mode & 0o077) === 0;
}

function claimFailure(reason, detail = '') {
  const error = new Error(detail || reason);
  error.claimReason = reason;
  return error;
}

function resolveDataDir(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw claimFailure('invalid_data_dir', '缺少数据目录');
  }
  const resolved = path.resolve(dataDir);
  if (resolved === path.parse(resolved).root) {
    throw claimFailure('invalid_data_dir', '数据目录不能是根目录');
  }
  let info;
  try {
    info = lstatSync(resolved);
  } catch {
    throw claimFailure('invalid_data_dir', '数据目录不存在');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw claimFailure('invalid_data_dir', '数据目录不是普通目录（拒绝符号链接/Junction）');
  }
  return resolved;
}

function isInsideDir(parent, child) {
  const norm = (value) => (IS_WINDOWS ? value.toLowerCase() : value);
  const left = norm(parent);
  const right = norm(child);
  const prefix = left.endsWith(path.sep) ? left : `${left}${path.sep}`;
  return right.startsWith(prefix);
}

/** 数据目录与 `.run-claims` 预检；创建后 lstat + realpath 归属校验。 */
function ensureClaimDir(dataDir) {
  const base = resolveDataDir(dataDir);
  const dir = path.join(base, CLAIM_DIR_NAME);
  let info = null;
  try {
    info = lstatSync(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw claimFailure('claim_unavailable', '读取占位目录失败');
  }
  if (!info) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw claimFailure('claim_unavailable', '无法创建占位目录');
    }
    try {
      info = lstatSync(dir);
    } catch {
      throw claimFailure('claim_unavailable', '占位目录不可用');
    }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw claimFailure('claim_unsafe', '占位目录不是普通目录');
  }
  if (!isPrivatePosixMode(info)) {
    throw claimFailure('claim_unsafe', '占位目录权限过宽');
  }
  let realBase;
  let realDir;
  try {
    realBase = realpathSync.native(base);
    realDir = realpathSync.native(dir);
  } catch {
    throw claimFailure('claim_unsafe', '无法解析占位目录真实路径');
  }
  if (!isInsideDir(realBase, realDir)) {
    throw claimFailure('claim_unsafe', '占位目录不在数据目录内');
  }
  return { base, dir };
}

/** 有界读取普通文件并返回内容指纹；拒绝符号链接/非普通文件/权限过宽，并核对 dev/ino。 */
function readBoundedJson(file, maxBytes = RUN_CLAIM_LIMITS.maxFileBytes) {
  let pre;
  try {
    pre = lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'unsafe' };
  }
  if (pre.isSymbolicLink() || !pre.isFile()) return { state: 'unsafe' };
  const flags = fsConstants.O_RDONLY | (IS_WINDOWS ? 0 : fsConstants.O_NOFOLLOW || 0);
  let fd = -1;
  try {
    fd = openSync(file, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    // 权限/占用/句柄耗尽等未知打开错误不能当成「文件损坏」在宽限期后被回收，一律 fail-closed。
    // Windows 上与并发换名/写入撞车会产生 EBUSY/EPERM/EACCES 共享冲突：只按可重试的
    // 临时占用处理（等待后仍自行失败），绝不当成陈旧文件回收。
    if (isTransientOpenError(error)) return { state: 'transient' };
    return { state: 'unsafe' };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { state: 'unsafe' };
    if (!isPrivatePosixMode(info)) return { state: 'unsafe' };
    const preIno = Number(pre.ino);
    const fstatIno = Number(info.ino);
    if (preIno > 0 && fstatIno > 0 && (preIno !== fstatIno || Number(pre.dev) !== Number(info.dev))) {
      // lstat 与 open 之间路径被并发替换：本次不判断内容，交给调用方重试后重新检查类型。
      return { state: 'transient' };
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const fingerprint = createHash('sha256').update(buffer.subarray(0, bytes)).digest('hex');
    if (info.size > maxBytes || bytes > maxBytes) {
      return { state: 'invalid', mtimeMs: info.mtimeMs, fingerprint };
    }
    let data;
    try {
      data = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
    } catch {
      return { state: 'invalid', mtimeMs: info.mtimeMs, fingerprint };
    }
    return { state: 'ok', data, mtimeMs: info.mtimeMs, fingerprint };
  } catch {
    return { state: 'unsafe' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已关闭 */
    }
  }
}

function validateClaimData(data, runId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.schema !== 1) return null;
  if (String(data.runId || '') !== runId) return null;
  const pid = Number(data.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!TOKEN_RE.test(String(data.token || ''))) return null;
  if (!Number.isFinite(Date.parse(String(data.startedAt || '')))) return null;
  return {
    schema: 1,
    runId,
    pid,
    token: String(data.token),
    startedAt: String(data.startedAt),
  };
}

function inspectClaim(file, runId, nowMs, freshGraceMs) {
  const raw = readBoundedJson(file);
  if (raw.state === 'missing') return { state: 'missing' };
  if (raw.state === 'unsafe') return { state: 'unsafe' };
  if (raw.state === 'transient') return { state: 'busy' };
  const mtimeMs = Number(raw.mtimeMs);
  const fresh = !Number.isFinite(mtimeMs) || mtimeMs > nowMs + freshGraceMs || nowMs - mtimeMs < freshGraceMs;
  const fingerprint = raw.fingerprint || '';
  if (raw.state !== 'ok') {
    return fresh ? { state: 'busy' } : { state: 'invalid', fingerprint };
  }
  const claim = validateClaimData(raw.data, runId);
  if (!claim) return fresh ? { state: 'busy' } : { state: 'invalid', fingerprint };
  return { state: 'valid', claim, fingerprint };
}

function tryCreateClaim(file, claim) {
  let fd = -1;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw claimFailure('claim_unavailable', `无法创建占位：${error?.code || error?.message || '未知'}`);
  }
  let written = false;
  try {
    writeFileSync(fd, JSON.stringify(claim), { encoding: 'utf8' });
    try {
      fsyncSync(fd);
    } catch {
      /* 某些文件系统不支持；内容已写入，原子创建已完成 */
    }
    written = true;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已关闭 */
    }
    if (!written) {
      try {
        unlinkSync(file);
      } catch {
        /* 清理失败留待垃圾回收 */
      }
    }
  }
  return true;
}

function lockIsStale(lockFile, nowMs) {
  const raw = readBoundedJson(lockFile);
  if (raw.state === 'missing') return { stale: true, missing: true };
  if (raw.state === 'unsafe') return { stale: false, reason: 'claim_unsafe' };
  if (raw.state === 'transient') return { stale: false, fingerprint: '' };
  if (raw.state === 'ok' && raw.data && typeof raw.data === 'object') {
    const pid = Number(raw.data.pid);
    if (Number.isInteger(pid) && pid > 0) {
      return { stale: !pidAlive(pid), fingerprint: raw.fingerprint || '' };
    }
  }
  const mtimeMs = Number(raw.mtimeMs);
  if (!Number.isFinite(mtimeMs)) return { stale: false, reason: 'claim_unavailable' };
  return {
    stale: mtimeMs <= nowMs - RUN_CLAIM_LIMITS.lockStaleMs,
    fingerprint: raw.fingerprint || '',
  };
}

/**
 * 把判定为陈旧的文件原子换名到唯一 `.stale-*`，并回读确认换走的正是刚才判定
 * 的那份内容（指纹一致）才删除。
 *
 * 如果换名后发现指纹不符（说明别人刚把旧文件换走、新建了活文件而我们误换了它），
 * 不删除它：用 linkSync 尽量无损放回原路径（link 遇到已存在会失败，不会覆盖新文件），
 * 放不回则 fail-closed，绝不产生两个同时持有者。
 */
function takeStaleFile(dir, file, runIdTag, expectedFingerprint) {
  // 换名前再次核对当前路径内容仍是我们判定的那份陈旧文件；若已被并发换成新文件，
  // 绝不搬走它，直接按重试处理（把误搬活锁的窗口收窄到单次读取与换名之间）。
  const before = readBoundedJson(file);
  if (before.state === 'missing') return { ok: false, retry: true };
  if (before.state === 'unsafe') return { ok: false, reason: 'claim_unsafe' };
  if (before.state === 'transient') return { ok: false, retry: true };
  if (!expectedFingerprint || (before.fingerprint || '') !== expectedFingerprint) {
    return { ok: false, retry: true };
  }
  const stale = path.join(dir, `${STALE_PREFIX}${runIdTag}-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    renameSync(file, stale);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, retry: true };
    return { ok: false, reason: 'claim_unavailable', detail: error?.message || '' };
  }
  const moved = readBoundedJson(stale);
  const same =
    moved.state !== 'missing' &&
    moved.state !== 'unsafe' &&
    Boolean(expectedFingerprint) &&
    moved.fingerprint === expectedFingerprint;
  if (!same) {
    let restored = false;
    try {
      linkSync(stale, file);
      restored = true;
    } catch {
      restored = false;
    }
    if (restored) {
      try {
        unlinkSync(stale);
      } catch {
        /* 已放回：stale 是多余硬链接，删除失败只是多一个链接 */
      }
      return { ok: false, retry: true, restored: true };
    }
    return { ok: false, reason: 'claim_unavailable', detail: '陈旧文件已被并发替换且无法无损放回' };
  }
  try {
    const info = lstatSync(stale);
    if (!info.isSymbolicLink() && info.isFile()) unlinkSync(stale);
  } catch {
    /* 回收残留由下次清理处理 */
  }
  return { ok: true };
}

/**
 * 陈旧锁回收的串行化标记：文件名包含被判陈旧锁的指纹，所有看到同一份陈旧锁的
 * 竞争者都以 wx 抢同一个标记，只有一个能进入核对-换名区，其余重试等待。
 * 拿到标记后必须再读一次锁文件：若已被换成新锁（指纹不同/不再陈旧）就放弃，
 * 避免把刚建好的活锁误当陈旧锁搬走。标记由持有者在 finally 中按 token 删除；
 * 崩溃残留的标记带死 PID 且超过 lockStaleMs 后才由后来者/启动清理按指纹回收。
 */
function takeoverFileOf(dir, runId, fingerprint) {
  const tag = String(fingerprint || '')
    .slice(0, 16)
    .padEnd(16, '0');
  return path.join(dir, `${runId}.take-${tag}`);
}

function withTakeoverGuard(dir, runId, fingerprint, now, fn) {
  const file = takeoverFileOf(dir, runId, fingerprint);
  const token = randomBytes(16).toString('hex');
  let fd = -1;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      if (isTransientOpenError(error)) return { ok: false, retry: true };
      return { ok: false, reason: 'claim_unavailable', detail: error?.message || '' };
    }
    const raw = readBoundedJson(file);
    if (raw.state === 'missing' || raw.state === 'transient') return { ok: false, retry: true };
    if (raw.state === 'unsafe') return { ok: false, reason: 'claim_unsafe' };
    const pid = raw.state === 'ok' ? Number(raw.data?.pid) : 0;
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return { ok: false, retry: true };
    const nowMs = Number(now()) || Date.now();
    const mtimeMs = Number(raw.mtimeMs);
    if (!Number.isFinite(mtimeMs) || nowMs - mtimeMs < RUN_CLAIM_LIMITS.lockStaleMs) {
      return { ok: false, retry: true };
    }
    const took = takeStaleFile(dir, file, `take-${runId}`, raw.fingerprint || '');
    if (!took.ok && took.reason) return { ok: false, reason: took.reason, detail: took.detail || '' };
    return { ok: false, retry: true };
  }
  let wrote = false;
  try {
    const payload = {
      schema: 1,
      pid: process.pid,
      token,
      at: new Date(Number(now()) || Date.now()).toISOString(),
    };
    writeFileSync(fd, JSON.stringify(payload), { encoding: 'utf8' });
    wrote = true;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已关闭 */
    }
    if (!wrote) {
      try {
        unlinkSync(file);
      } catch {
        /* 写入失败时尽量清理标记 */
      }
    }
  }
  if (!wrote) return { ok: false, reason: 'claim_unavailable' };
  const verify = readBoundedJson(file);
  if (verify.state !== 'ok' || !safeEqualText(verify.data?.token, token)) {
    return { ok: false, retry: true };
  }
  try {
    return fn();
  } finally {
    const raw = readBoundedJson(file);
    if (raw.state === 'ok' && safeEqualText(raw.data?.token, token)) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          unlinkSync(file);
          break;
        } catch (error) {
          if (error?.code === 'ENOENT') break;
          if (!isTransientOpenError(error) || attempt === 2) break;
          sleepSync(RUN_CLAIM_LIMITS.retryMs);
        }
      }
    }
  }
}

/**
 * per-run 短互斥：只在回收死占位与创建新占位这一小段同步执行。
 * 锁文件内容是 `{schema,pid,token,at}`；持有者 PID 已死或锁文件超过 10 秒且不可读按残片回收。
 * 写入后回读自己的 token 确认锁仍归自己；回收陈旧锁时用 takeStaleFile 核对换名内容，
 * 避免两个回收者互删活锁同时进入临界区。
 */
function withReclaimMutex(dir, runId, now, lockWaitMs, fn) {
  const lockFile = path.join(dir, `${runId}.lock`);
  const deadline = Date.now() + Math.max(0, Number(lockWaitMs) || 0);
  const myToken = randomBytes(16).toString('hex');
  for (;;) {
    let fd = -1;
    try {
      fd = openSync(lockFile, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        if (!isTransientOpenError(error)) {
          return { ok: false, reason: 'claim_unavailable', detail: error?.message || '' };
        }
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      const nowMs = Number(now()) || Date.now();
      const check = lockIsStale(lockFile, nowMs);
      if (check.reason) return { ok: false, reason: check.reason };
      if (check.missing) {
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      if (check.stale) {
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        const guarded = withTakeoverGuard(dir, runId, check.fingerprint || '', now, () => {
          const again = lockIsStale(lockFile, Number(now()) || Date.now());
          if (again.reason) return { ok: false, reason: again.reason };
          if (again.missing || !again.stale) return { ok: false, retry: true };
          if ((again.fingerprint || '') !== (check.fingerprint || '')) return { ok: false, retry: true };
          return takeStaleFile(dir, lockFile, `lock-${runId}`, check.fingerprint || '');
        });
        if (guarded.ok) continue;
        if (guarded.retry) {
          if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
          sleepSync(RUN_CLAIM_LIMITS.retryMs);
          continue;
        }
        return {
          ok: false,
          reason: guarded.reason || 'claim_unavailable',
          detail: guarded.detail || '',
        };
      }
      if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
      sleepSync(RUN_CLAIM_LIMITS.retryMs);
      continue;
    }
    let wrote = false;
    try {
      const payload = {
        schema: 1,
        pid: process.pid,
        token: myToken,
        at: new Date(Number(now()) || Date.now()).toISOString(),
      };
      writeFileSync(fd, JSON.stringify(payload), { encoding: 'utf8' });
      wrote = true;
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
      if (!wrote) {
        try {
          unlinkSync(lockFile);
        } catch {
          /* 残留按陈旧锁处理 */
        }
      }
    }
    if (!wrote) return { ok: false, reason: 'claim_unavailable' };
    const verify = readBoundedJson(lockFile);
    if (verify.state !== 'ok' || !safeEqualText(verify.data?.token, myToken)) {
      // 写入后锁已被别人回收/替换：不进入临界区，也不删路径上的文件。
      return { ok: false, reason: 'claim_busy' };
    }
    try {
      return fn();
    } finally {
      const raw = readBoundedJson(lockFile);
      if (raw.state === 'ok' && safeEqualText(raw.data?.token, myToken)) {
        try {
          unlinkSync(lockFile);
        } catch {
          /* 已不在 */
        }
      }
    }
  }
}

function reclaimAndCreate({ dir, file, runId, now, freshGraceMs, pid, token, lockWaitMs }) {
  return withReclaimMutex(dir, runId, now, lockWaitMs, () => {
    const nowMs = Number(now()) || Date.now();
    const again = inspectClaim(file, runId, nowMs, freshGraceMs);
    if (again.state === 'missing') {
      const claim = makeClaimPayload(runId, pid, token, now);
      return tryCreateClaim(file, claim) ? { ok: true, file, claim } : { ok: false, reason: 'claim_retry' };
    }
    if (again.state === 'unsafe') return { ok: false, reason: 'claim_unsafe' };
    if (again.state === 'busy') return { ok: false, reason: 'claim_busy' };
    if (again.state === 'valid' && pidAlive(again.claim.pid)) {
      return {
        ok: false,
        reason: 'claim_held',
        holder: { pid: again.claim.pid, startedAt: again.claim.startedAt },
      };
    }
    const took = takeStaleFile(dir, file, runId, again.fingerprint || '');
    if (!took.ok) {
      if (took.retry) return { ok: false, reason: 'claim_retry' };
      return { ok: false, reason: took.reason || 'claim_unavailable', detail: took.detail || '' };
    }
    const claim = makeClaimPayload(runId, pid, token, now);
    return tryCreateClaim(file, claim) ? { ok: true, file, claim } : { ok: false, reason: 'claim_retry' };
  });
}

function makeClaimPayload(runId, pid, token, now) {
  return {
    schema: 1,
    runId,
    pid,
    token,
    startedAt: new Date(Number(now()) || Date.now()).toISOString(),
  };
}

function makeHandle({ base, file, claim }) {
  return {
    ok: true,
    runId: claim.runId,
    pid: claim.pid,
    token: claim.token,
    startedAt: claim.startedAt,
    file,
    release() {
      return releaseRunClaim({ dataDir: base, runId: claim.runId, token: claim.token });
    },
  };
}

/**
 * 尝试取得 per-run 占位。
 *
 * @returns {{ok:true, runId:string, pid:number, token:string, startedAt:string, file:string, release:()=>object}
 *          | {ok:false, reason:string, detail?:string, holder?:{pid:number, startedAt:string}}}
 */
export function acquireRunClaim({
  dataDir,
  runId,
  pid = process.pid,
  now = Date.now,
  token = null,
  waitMs = RUN_CLAIM_LIMITS.acquireWaitMs,
  freshGraceMs = RUN_CLAIM_LIMITS.freshGraceMs,
  lockWaitMs = RUN_CLAIM_LIMITS.lockWaitMs,
} = {}) {
  const runIdText = String(runId || '');
  if (!RUN_CLAIM_RUN_ID_RE.test(runIdText)) return { ok: false, reason: 'invalid_run_id' };
  const ownerPid = Number(pid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) return { ok: false, reason: 'invalid_pid' };
  const claimToken = TOKEN_RE.test(String(token || '')) ? String(token) : randomBytes(24).toString('hex');
  const grace = Number.isFinite(Number(freshGraceMs))
    ? Math.max(0, Number(freshGraceMs))
    : RUN_CLAIM_LIMITS.freshGraceMs;
  let ensured;
  try {
    ensured = ensureClaimDir(dataDir);
  } catch (error) {
    return { ok: false, reason: error?.claimReason || 'claim_unavailable', detail: error?.message || '' };
  }
  const { base, dir } = ensured;
  const file = path.join(dir, `${runIdText}.json`);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  for (;;) {
    const nowMs = Number(now()) || Date.now();
    try {
      const direct = makeClaimPayload(runIdText, ownerPid, claimToken, now);
      if (tryCreateClaim(file, direct)) {
        return makeHandle({ base, file, claim: direct });
      }
      const inspected = inspectClaim(file, runIdText, nowMs, grace);
      if (inspected.state === 'missing') {
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      if (inspected.state === 'unsafe') return { ok: false, reason: 'claim_unsafe' };
      if (inspected.state === 'busy') {
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      if (inspected.state === 'valid' && pidAlive(inspected.claim.pid)) {
        return {
          ok: false,
          reason: 'claim_held',
          holder: { pid: inspected.claim.pid, startedAt: inspected.claim.startedAt },
        };
      }
      const reclaimed = reclaimAndCreate({
        dir,
        file,
        runId: runIdText,
        now,
        freshGraceMs: grace,
        pid: ownerPid,
        token: claimToken,
        lockWaitMs,
      });
      if (reclaimed.ok) return makeHandle({ base, file, claim: reclaimed.claim });
      if (reclaimed.reason === 'claim_retry') {
        if (Date.now() >= deadline) return { ok: false, reason: 'claim_busy' };
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      return reclaimed;
    } catch (error) {
      return { ok: false, reason: error?.claimReason || 'claim_unavailable', detail: error?.message || '' };
    }
  }
}

/** 释放占位：必须 token 匹配且路径仍是普通文件，否则不动它。 */
export function releaseRunClaim({ dataDir, runId, token } = {}) {
  const runIdText = String(runId || '');
  if (!RUN_CLAIM_RUN_ID_RE.test(runIdText)) return { ok: false, released: false, reason: 'invalid_run_id' };
  if (!TOKEN_RE.test(String(token || ''))) {
    return { ok: false, released: false, reason: 'invalid_token' };
  }
  let ensured;
  try {
    ensured = ensureClaimDir(dataDir);
  } catch (error) {
    return {
      ok: false,
      released: false,
      reason: error?.claimReason || 'claim_unavailable',
      detail: error?.message || '',
    };
  }
  const file = path.join(ensured.dir, `${runIdText}.json`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const inspected = inspectClaim(file, runIdText, Date.now(), RUN_CLAIM_LIMITS.freshGraceMs);
    if (inspected.state === 'missing') return { ok: true, released: false, reason: 'missing' };
    if (inspected.state !== 'valid') return { ok: false, released: false, reason: 'claim_unsafe' };
    if (!safeEqualText(inspected.claim.token, token)) {
      return { ok: false, released: false, reason: 'token_mismatch' };
    }
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile()) {
        return { ok: false, released: false, reason: 'claim_unsafe' };
      }
      unlinkSync(file);
      return { ok: true, released: true };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, released: false };
      if (attempt < 2) {
        sleepSync(RUN_CLAIM_LIMITS.retryMs);
        continue;
      }
      return { ok: false, released: false, reason: 'release_failed', detail: error?.message || '' };
    }
  }
  return { ok: false, released: false, reason: 'release_failed' };
}

/**
 * 启动清理：只回收死 PID 占位、陈旧损坏占位与过期 .stale-* 残片，活占位一个不动。
 * 占位目录不存在时不创建任何东西。
 */
export function cleanupDeadClaims({
  dataDir,
  now = Date.now,
  freshGraceMs = RUN_CLAIM_LIMITS.freshGraceMs,
  maxFiles = 200,
} = {}) {
  let base;
  try {
    base = resolveDataDir(dataDir);
  } catch (error) {
    return { ok: false, reason: error?.claimReason || 'invalid_data_dir', removed: 0, kept: 0 };
  }
  const dir = path.join(base, CLAIM_DIR_NAME);
  try {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return { ok: false, reason: 'claim_unsafe', removed: 0, kept: 0 };
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, removed: 0, kept: 0 };
    return { ok: false, reason: 'claim_unavailable', removed: 0, kept: 0 };
  }
  let ensured;
  try {
    ensured = ensureClaimDir(dataDir);
  } catch (error) {
    return {
      ok: false,
      reason: error?.claimReason || 'claim_unavailable',
      removed: 0,
      kept: 0,
    };
  }
  let names = [];
  try {
    names = readdirSync(ensured.dir);
  } catch {
    return { ok: false, reason: 'claim_unavailable', removed: 0, kept: 0 };
  }
  const grace = Number.isFinite(Number(freshGraceMs))
    ? Math.max(0, Number(freshGraceMs))
    : RUN_CLAIM_LIMITS.freshGraceMs;
  let removed = 0;
  let kept = 0;
  for (const name of names.slice(0, Math.max(0, Number(maxFiles) || 0))) {
    const file = path.join(ensured.dir, name);
    const claimMatch = RUN_CLAIM_FILE_RE.exec(name);
    if (claimMatch) {
      const runId = claimMatch[1];
      const nowMs = Number(now()) || Date.now();
      const inspected = inspectClaim(file, runId, nowMs, grace);
      if (inspected.state === 'missing') continue;
      if (inspected.state === 'busy' || inspected.state === 'unsafe') {
        kept += 1;
        continue;
      }
      if (inspected.state === 'valid' && pidAlive(inspected.claim.pid)) {
        kept += 1;
        continue;
      }
      let cleaned = { ok: false, removed: false };
      try {
        cleaned = withReclaimMutex(ensured.dir, runId, now, 300, () => {
          const recheck = inspectClaim(file, runId, Number(now()) || Date.now(), grace);
          if (recheck.state === 'missing') return { ok: true, removed: false };
          if (recheck.state === 'valid' && pidAlive(recheck.claim.pid)) {
            return { ok: true, removed: false };
          }
          if (recheck.state === 'busy' || recheck.state === 'unsafe') {
            return { ok: true, removed: false };
          }
          const took = takeStaleFile(ensured.dir, file, runId, recheck.fingerprint || '');
          if (!took.ok) return { ok: false, removed: false };
          return { ok: true, removed: true };
        });
      } catch {
        cleaned = { ok: false, removed: false };
      }
      if (cleaned.ok && cleaned.removed) removed += 1;
      else kept += 1;
      continue;
    }
    if (name.startsWith(STALE_PREFIX)) {
      try {
        const info = lstatSync(file);
        if (info.isSymbolicLink() || !info.isFile()) continue;
        const nowMs = Number(now()) || Date.now();
        if (nowMs - info.mtimeMs < grace) continue;
        unlinkSync(file);
        removed += 1;
      } catch {
        /* 单个残片失败不影响其他 */
      }
      continue;
    }
    if (RUN_CLAIM_LOCK_RE.test(name)) {
      const match = RUN_CLAIM_LOCK_RE.exec(name);
      const runId = match ? match[1] : '';
      const nowMs = Number(now()) || Date.now();
      const check = lockIsStale(file, nowMs);
      if (!runId || check.reason || check.missing || !check.stale) continue;
      const guarded = withTakeoverGuard(ensured.dir, runId, check.fingerprint || '', now, () => {
        const again = lockIsStale(file, Number(now()) || Date.now());
        if (again.reason || again.missing || !again.stale) return { ok: false, retry: true };
        if ((again.fingerprint || '') !== (check.fingerprint || '')) {
          return { ok: false, retry: true };
        }
        return takeStaleFile(ensured.dir, file, 'lock-cleanup', check.fingerprint || '');
      });
      if (guarded.ok) removed += 1;
      continue;
    }
    if (RUN_CLAIM_TAKEOVER_RE.test(name)) {
      const raw = readBoundedJson(file);
      if (raw.state === 'missing' || raw.state === 'unsafe' || raw.state === 'transient') continue;
      const nowMs = Number(now()) || Date.now();
      const mtimeMs = Number(raw.mtimeMs);
      if (!Number.isFinite(mtimeMs) || nowMs - mtimeMs < RUN_CLAIM_LIMITS.lockStaleMs) continue;
      const pid = raw.state === 'ok' ? Number(raw.data?.pid) : 0;
      if (raw.state === 'ok' && Number.isInteger(pid) && pid > 0 && pidAlive(pid)) continue;
      const took = takeStaleFile(ensured.dir, file, 'take-cleanup', raw.fingerprint || '');
      if (took.ok) removed += 1;
    }
  }
  return { ok: true, removed, kept };
}
