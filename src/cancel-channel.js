/**
 * 跨进程取消的本地显式通道（P1-2）。
 *
 * 另一个 icolink 进程持有 run 时，本进程不能直接改它的记录（持有进程会把状态
 * 写回去）。这里在同一个用户数据目录下建一个私有 inbox：
 * - 持有进程启动时登记 `cancel/owner-<pid>.json`（含进程 pid 与随机令牌，0600）；
 * - 请求方读取 owner 通道文件，把 `{runId, ownerPid, requesterPid, token, ...}`
 *   原子写入 `cancel/req-<runId>.json`；
 * - 持有进程只轮询**自己拥有的活动 runId**，校验令牌/pid/时间窗/文件类型与大小，
 *   通过后消费标记并本地取消，任何异常一律 fail-closed（不取消、清掉坏标记）。
 *
 * 安全边界沿用本地单用户模型：目录在 ICOLINK_HOME / ~/.icolink 下（POSIX 上
 * 创建 0700/0600 且读取时检查文件/目录的组/其他用户位，保留 lstat + fstat dev/ino
 * 与 O_NOFOLLOW；Windows 没有 POSIX mode，登记 owner/请求取消前显式收紧 cancel/
 * 的 DACL、断开继承并回读 SDDL 确认没有 Everyone / Authenticated Users / Users，
 * 收紧或复核失败一律 fail-closed，不把跨进程取消走弱权限目录），baseDir 与
 * cancel/ 都拒绝符号链接/Junction/非目录并做 realpath 归属校验。读取经打开后的
 * 文件描述符 fstat + 有界读取，拒绝符号链接、非普通文件、超限文件、路径穿越与
 * 非法 pid/runId；不监听任何外部网络端口。
 *
 * 残余 TOCTOU（如实记录）：同系统用户的进程本来就能访问数据目录；Windows 没有
 * O_NOFOLLOW，lstat 预检到 open/fstat 之间、以及 unlink 前的路径检查与删除之间
 * 仍存在同用户可替换文件的窄窗口，本模块不声称能防住同一用户的并发替换。
 * 令牌用于防止陈旧/跨 run/伪造结构被误当成有效请求。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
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

import { ACL_SUPPORTED, broadAclEntries, pinWindowsAcl, readAclSddl } from './acl.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const OWNER_FILE_RE = /^owner-(\d{1,10})\.json$/;
const REQ_FILE_RE = /^req-(run_[A-Za-z0-9_-]{4,40})\.json$/;
const TOKEN_RE = /^[a-f0-9]{32,128}$/;
const MAX_CHANNEL_FILE_BYTES = 2048;
const MARKER_TTL_MS = 120_000;
const CLOCK_SKEW_MS = 60_000;
const CLEANUP_AGE_MS = 10 * 60_000;
const CLEANUP_MAX_FILES = 200;

const DEFAULT_ACL_DEPS = {
  supported: ACL_SUPPORTED,
  pin: pinWindowsAcl,
  readSddl: readAclSddl,
  broadEntries: broadAclEntries,
};

function isPrivatePosixMode(info) {
  if (process.platform === 'win32') return true;
  return typeof info.mode === 'number' && (info.mode & 0o077) === 0;
}

function normPath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDir(parent, child) {
  const left = normPath(parent);
  const right = normPath(child);
  const prefix = left.endsWith(path.sep) ? left : `${left}${path.sep}`;
  return right.startsWith(prefix);
}

/** Windows 上取消目录收紧：断开继承、移除宽主体并回读 SDDL 复核；失败一律 fail-closed。 */
function hardenCancelDirAcl(dir, aclDeps) {
  const deps = aclDeps || DEFAULT_ACL_DEPS;
  if (!deps.supported) return { ok: true, reason: 'not-windows' };
  let pinned;
  try {
    pinned = deps.pin(dir);
  } catch (error) {
    return { ok: false, reason: `取消通道 ACL 收紧异常：${String(error?.message || error).slice(0, 120)}` };
  }
  if (!pinned?.ok) {
    return { ok: false, reason: `取消通道 ACL 收紧失败：${String(pinned?.reason || '未知原因')}` };
  }
  let sddl = '';
  try {
    sddl = String(deps.readSddl(dir) || '');
  } catch {
    sddl = '';
  }
  if (!sddl) return { ok: false, reason: '无法回读取消通道 ACL，不能证明目录已收紧' };
  let broad = [];
  try {
    broad = Array.isArray(deps.broadEntries(sddl)) ? deps.broadEntries(sddl) : ['unknown'];
  } catch {
    broad = ['unknown'];
  }
  if (broad.length) {
    return { ok: false, reason: `取消通道 ACL 仍对宽主体开放：${broad.join('、')}` };
  }
  if (!/D:[^()]*P/.test(sddl)) return { ok: false, reason: '取消通道 ACL 仍在继承父目录权限' };
  return { ok: true, reason: 'pinned' };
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

function cancelDirOf(dataDir) {
  return path.join(path.resolve(String(dataDir || '')), 'cancel');
}

function ownerPathIn(dir, ownerPid) {
  const pid = Number(ownerPid);
  if (!Number.isInteger(pid) || pid <= 0) return '';
  return path.join(dir, `owner-${pid}.json`);
}

function markerPathIn(dir, runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) return '';
  return path.join(dir, `req-${runId}.json`);
}

/**
 * 目录预检：baseDir 与 dir 都必须是普通目录（拒绝符号链接/Junction/非目录），
 * 创建后用 realpath 复核 dir 仍直接位于 baseDir 真实路径之下；POSIX 上不能对
 * 组/其他用户开放。
 */
function ensurePrivateDirAt(baseDir, dir) {
  if (!baseDir || baseDir === path.parse(baseDir).root) throw new Error('取消通道缺少数据目录');
  const base = path.resolve(baseDir);
  if (base === path.parse(base).root) throw new Error('取消通道缺少数据目录');
  let baseInfo;
  try {
    baseInfo = lstatSync(base);
  } catch {
    throw new Error('取消通道的数据目录不可用');
  }
  if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
    throw new Error('取消通道的数据目录不是普通目录（拒绝符号链接/Junction）');
  }
  const target = path.resolve(dir);
  if (path.dirname(target) !== base) throw new Error('取消通道目录不在数据目录内');
  const name = path.basename(target);
  const realBase = realpathSync.native(base);
  if (realBase === path.parse(realBase).root) throw new Error('取消通道缺少数据目录');

  let info = null;
  try {
    info = lstatSync(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (info) {
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('取消通道目录不是普通目录');
    if (!isPrivatePosixMode(info)) throw new Error('取消通道目录权限过宽');
  } else {
    mkdirSync(target, { mode: 0o700 });
    let created;
    try {
      created = lstatSync(target);
    } catch {
      throw new Error('取消通道目录不可用');
    }
    if (created.isSymbolicLink() || !created.isDirectory()) throw new Error('取消通道目录不可用');
    if (!isPrivatePosixMode(created)) throw new Error('取消通道目录权限过宽');
  }
  let realDir;
  try {
    realDir = realpathSync.native(target);
  } catch {
    throw new Error('取消通道目录不可用');
  }
  if (normPath(path.dirname(realDir)) !== normPath(realBase) || path.basename(realDir) !== name) {
    throw new Error('取消通道目录超出数据目录范围');
  }
  if (!isInsideDir(realBase, realDir)) throw new Error('取消通道目录超出数据目录范围');
  return target;
}

function readSmallJson(file) {
  // 先 lstat：非普通文件/符号链接一律拒绝，不把它当成可读 JSON（Windows 无 O_NOFOLLOW）。
  let pre;
  try {
    pre = lstatSync(file);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  if (pre.isSymbolicLink() || !pre.isFile()) return { ok: false, reason: 'invalid' };
  const flags = fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : fsConstants.O_NOFOLLOW || 0);
  let fd = -1;
  try {
    fd = openSync(file, flags);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { ok: false, reason: 'invalid' };
    const preIno = Number(pre.ino);
    const openedIno = Number(info.ino);
    if (preIno > 0 && openedIno > 0 && (preIno !== openedIno || Number(pre.dev) !== Number(info.dev))) {
      return { ok: false, reason: 'invalid' };
    }
    if (info.size > MAX_CHANNEL_FILE_BYTES) return { ok: false, reason: 'too_large' };
    if (!isPrivatePosixMode(info)) return { ok: false, reason: 'permissions' };
    const buffer = Buffer.alloc(MAX_CHANNEL_FILE_BYTES + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_CHANNEL_FILE_BYTES) return { ok: false, reason: 'too_large' };
    let data;
    try {
      data = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
    } catch {
      return { ok: false, reason: 'corrupt' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, reason: 'corrupt' };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, reason: 'invalid' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已关闭 */
    }
  }
}

function unlinkRegular(file) {
  // 同用户残余 TOCTOU：lstat 与 unlink 之间路径仍可能被替换；Windows 没有
  // 按 inode 删除的接口，这里只保证「看到的是普通文件才删」，不声称原子不可换。
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function atomicWritePrivate(root, tmpName, file, payload) {
  const tmp = path.join(root, `${tmpName}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 写失败时尽量清掉临时文件 */
    }
    throw error;
  }
}

function readOwnerTokenAt(dir, ownerPid) {
  const file = ownerPathIn(dir, ownerPid);
  if (!file) return { ok: false, reason: 'owner_channel_invalid' };
  const record = readSmallJson(file);
  if (!record.ok) {
    return {
      ok: false,
      reason: record.reason === 'missing' ? 'owner_channel_missing' : 'owner_channel_invalid',
    };
  }
  const data = record.data;
  if (
    data.schema !== 1 ||
    Number(data.pid) !== Number(ownerPid) ||
    !TOKEN_RE.test(String(data.token || ''))
  ) {
    return { ok: false, reason: 'owner_channel_invalid' };
  }
  return { ok: true, token: String(data.token) };
}

function validMarkerData(data, markerRunId, { pid, token, now }) {
  if (!data || data.schema !== 1) return { ok: false, reason: 'schema' };
  if (String(data.runId || '') !== markerRunId) return { ok: false, reason: 'run_mismatch' };
  if (Number(data.ownerPid) !== pid) return { ok: false, reason: 'owner_mismatch' };
  if (!Number.isInteger(Number(data.requesterPid)) || Number(data.requesterPid) <= 0) {
    return { ok: false, reason: 'requester_pid' };
  }
  if (!safeEqualText(data.token, token)) return { ok: false, reason: 'token_mismatch' };
  const requested = Date.parse(data.requestedAt || '');
  const expires = Date.parse(data.expiresAt || '');
  const current = now();
  if (!Number.isFinite(requested) || !Number.isFinite(expires)) {
    return { ok: false, reason: 'timestamps' };
  }
  if (expires <= requested || expires - requested > MARKER_TTL_MS + 1000) {
    return { ok: false, reason: 'ttl_invalid' };
  }
  if (requested > current + CLOCK_SKEW_MS) return { ok: false, reason: 'future' };
  if (current > expires || current - requested > MARKER_TTL_MS) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true };
}

function pollAt({ dir, ownedRunIds, pid, token, now, onCancel }) {
  const owned = [...new Set([...(ownedRunIds || [])].map((id) => String(id || '')))]
    .filter((id) => RUN_ID_RE.test(id))
    .slice(0, 64);
  const handled = [];
  const rejected = [];
  if (!owned.length) return { handled, rejected };
  for (const runId of owned) {
    const marker = markerPathIn(dir, runId);
    if (!marker) continue;
    let exists = false;
    try {
      lstatSync(marker);
      exists = true;
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      exists = true;
    }
    if (!exists) continue;
    const record = readSmallJson(marker);
    if (!record.ok) {
      rejected.push({ runId, reason: record.reason });
      unlinkRegular(marker);
      continue;
    }
    const check = validMarkerData(record.data, runId, { pid, token, now });
    if (!check.ok) {
      rejected.push({ runId, reason: check.reason });
      unlinkRegular(marker);
      continue;
    }
    // 先交给持有者确认接受，再消费标记：持有者不接受（比如不是自己拥有的 run）
    // 时返回 false，标记保留但不算 handled，避免请求方收到假成功；回调异常同样 fail-closed。
    let accepted = true;
    if (typeof onCancel === 'function') {
      try {
        accepted = onCancel(runId, record.data) !== false;
      } catch {
        accepted = false;
      }
    }
    if (!accepted) {
      rejected.push({ runId, reason: 'not_accepted' });
      continue;
    }
    if (!unlinkRegular(marker)) {
      rejected.push({ runId, reason: 'consume_failed' });
      handled.push(runId);
      continue;
    }
    handled.push(runId);
  }
  return { handled, rejected };
}

/** 清理陈旧请求文件（只删本通道命名规则下、普通且超过 10 分钟的旧文件）。 */
function cleanupStaleAt(dir, ownPid, now) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  const cutoff = now() - CLEANUP_AGE_MS;
  for (const name of names.slice(0, CLEANUP_MAX_FILES)) {
    const ownerMatch = OWNER_FILE_RE.exec(name);
    const tempMatch = /^\.(?:owner|req)-.*\.tmp$/.test(name);
    if (!ownerMatch && !tempMatch && !REQ_FILE_RE.test(name)) continue;
    if (ownerMatch && Number(ownerMatch[1]) === ownPid) continue;
    const file = path.join(dir, name);
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      if (info.mtimeMs >= cutoff) continue;
      if (tempMatch) {
        unlinkSync(file);
        removed += 1;
        continue;
      }
      if (ownerMatch) {
        const ownerPid = Number(ownerMatch[1]);
        if (ownerPid > 0) {
          try {
            process.kill(ownerPid, 0);
            continue;
          } catch (error) {
            if (error?.code === 'EPERM') continue;
          }
        }
      }
      unlinkSync(file);
      removed += 1;
    } catch {
      /* 单个文件清理失败不影响其他 */
    }
  }
  return removed;
}

export function createCancelChannel({
  dataDir,
  pid = process.pid,
  now = Date.now,
  token = randomBytes(32).toString('hex'),
  // 仅测试/诊断注入：默认走 acl.js 的 Windows DACL 收紧与 SDDL 回读。
  acl = null,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim() || !path.isAbsolute(dataDir)) {
    throw new Error('取消通道需要绝对数据目录');
  }
  const baseDir = path.resolve(String(dataDir || ''));
  const dir = cancelDirOf(dataDir);
  const ownPid = Number.isInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : process.pid;
  const ownToken = TOKEN_RE.test(String(token || '')) ? String(token) : randomBytes(32).toString('hex');
  // 注入的 ACL 依赖只允许测试显式标记对象使用；生产调用方（orchestrator/core）不传它。
  if (acl && acl.__testOnly !== true) {
    throw new Error('取消通道 ACL 依赖仅用于测试注入');
  }
  const aclDeps = acl || DEFAULT_ACL_DEPS;
  let hardenedKey = '';

  const ensurePrivateDir = () => {
    const root = ensurePrivateDirAt(baseDir, dir);
    let info;
    let real;
    try {
      info = lstatSync(dir);
      real = realpathSync.native(dir);
    } catch {
      throw new Error('取消通道目录不可用');
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('取消通道目录不是普通目录');
    const key = `${Number(info.dev)}:${Number(info.ino)}:${normPath(real)}`;
    if (hardenedKey !== key) {
      // 收紧与复核只放在首次登记/请求（poller start / requestCancel），不进 400ms 轮询热路径。
      const hardened = hardenCancelDirAcl(dir, aclDeps);
      if (!hardened.ok) throw new Error(hardened.reason);
      hardenedKey = key;
    }
    return root;
  };
  const ownerPath = () => ownerPathIn(dir, ownPid);
  const markerPath = (runId) => markerPathIn(dir, runId);

  function registerOwner() {
    const root = ensurePrivateDir();
    const file = ownerPath();
    if (!file) throw new Error('非法 pid');
    atomicWritePrivate(root, `.owner-${ownPid}.${process.pid}.${now()}`, file, {
      schema: 1,
      pid: ownPid,
      token: ownToken,
      startedAt: new Date(now()).toISOString(),
    });
    return file;
  }

  function disposeOwnerFile() {
    const file = ownerPath();
    return file ? unlinkRegular(file) : false;
  }

  /** 请求方：读取持有进程通道令牌并写入取消标记。失败返回 {ok:false, reason}。 */
  function requestCancel({ runId, ownerPid, requesterPid = process.pid } = {}) {
    const targetRun = String(runId || '');
    const targetOwner = Number(ownerPid);
    const requester = Number(requesterPid);
    if (!RUN_ID_RE.test(targetRun)) return { ok: false, reason: 'invalid_run_id' };
    if (!Number.isInteger(targetOwner) || targetOwner <= 0) {
      return { ok: false, reason: 'invalid_owner_pid' };
    }
    if (!Number.isInteger(requester) || requester <= 0) return { ok: false, reason: 'invalid_pid' };
    let root;
    try {
      root = ensurePrivateDir();
    } catch {
      return { ok: false, reason: 'channel_unavailable' };
    }
    const owner = readOwnerTokenAt(dir, targetOwner);
    if (!owner.ok) return owner;
    const marker = markerPath(targetRun);
    if (!marker) return { ok: false, reason: 'invalid_run_id' };
    const stamp = now();
    try {
      atomicWritePrivate(root, `.req-${targetRun}.${process.pid}.${stamp}`, marker, {
        schema: 1,
        runId: targetRun,
        ownerPid: targetOwner,
        requesterPid: requester,
        token: owner.token,
        requestedAt: new Date(stamp).toISOString(),
        expiresAt: new Date(stamp + MARKER_TTL_MS).toISOString(),
      });
      return { ok: true, marker };
    } catch {
      return { ok: false, reason: 'write_failed' };
    }
  }

  function poll({ ownedRunIds = [], onCancel = null } = {}) {
    return pollAt({ dir, ownedRunIds, pid: ownPid, token: ownToken, now, onCancel });
  }

  function cleanupStale() {
    try {
      ensurePrivateDir();
    } catch {
      return 0;
    }
    return cleanupStaleAt(dir, ownPid, now);
  }

  /** 持有进程定时器：随活跃 run 起停，timer 不拖住进程退出。 */
  function createPoller({ getOwnedRunIds, onCancel, intervalMs = 400 } = {}) {
    let timer = null;
    const tick = () => {
      let owned = [];
      try {
        owned = typeof getOwnedRunIds === 'function' ? getOwnedRunIds() : [];
      } catch {
        owned = [];
      }
      if (!owned || !owned.length) return { handled: [], rejected: [] };
      return poll({ ownedRunIds: owned, onCancel });
    };
    return {
      tick,
      start() {
        if (timer) return true;
        try {
          registerOwner();
        } catch {
          /* 通道不可用时 fail-closed：不登记 owner、也不启动轮询；跨进程取消会明确失败 */
          return false;
        }
        try {
          cleanupStale();
        } catch {
          /* 陈旧清理失败不影响已登记的通道 */
        }
        timer = setInterval(tick, Math.max(100, Number(intervalMs) || 400));
        timer.unref?.();
        return true;
      },
      stop({ dispose = false } = {}) {
        if (timer) clearInterval(timer);
        timer = null;
        if (dispose) disposeOwnerFile();
      },
    };
  }

  return {
    dir,
    ownerPath,
    markerPath,
    ensurePrivateDir,
    registerOwner,
    disposeOwnerFile,
    requestCancel,
    poll,
    cleanupStale,
    createPoller,
  };
}

export const CANCEL_CHANNEL_LIMITS = Object.freeze({
  MAX_CHANNEL_FILE_BYTES,
  MARKER_TTL_MS,
});
export { RUN_ID_RE as CANCEL_RUN_ID_RE, REQ_FILE_RE as CANCEL_REQ_FILE_RE };
