/**
 * 数据目录的**租约协议**（写入租约 / 维护租约）。
 *
 * 这里解决的问题不是「同一时刻只允许一个 icolink」，桌面服务端与 MCP 服务本来
 * 就可以并存；需要互斥的是两类动作：
 *
 * - **写入**：桌面服务、MCP、CLI 的 run/resume/recover、触发器与工作流命令；
 * - **维护**：备份与恢复。它们要求「复制/替换期间没有任何写进程」。
 *
 * 只写一个「我在跑」的名册是不够的——名册是检查，不是锁。检查与真正开始写之间
 * 有一个窗口，备份可以在别人登记之前看到「空闲」，然后与写进程同时进行：
 *
 *   进程 A：检查名册 → 空闲
 *   进程 B：登记 → 开始写
 *   进程 A：开始复制         ← 得到新旧混合的快照
 *
 * 所以协议是「短锁 + 租约」两层：
 *
 * 1. **短锁**（`<dataDir>.active/lock/`）只包住「读名册 → 判冲突 → 写租约文件」
 *    这一小段同步代码，是真正的临界区；持有时间以毫秒计。
 * 2. **租约文件**（`<dataDir>.active/<token>.lease.json`）代表「我从现在起会写」，
 *    在短锁里创建，进程退出时删除，跟整个写过程同寿。
 *
 * 维护租约的顺序有讲究：**先立标记，再查写入者**。反过来会出现同样的窗口——
 * 查完发现空闲、还没立标记，写进程正好进来。反过来之后，任何一方要么看到对方
 * 的标记而拒绝，要么在短锁里排在对方之前，不存在两边都通过的交错。
 *
 * 租约用**唯一 token** 标识，不靠 PID：
 * - PID 会被系统复用，两个进程可能同名；
 * - 释放时必须只删自己那一份——按 PID 删会误伤「PID 相同但另一份」的租约；
 * - 同一进程嵌套获取（服务端 + 同一进程里的备份）要能区分各自的持有次数。
 *
 * 死进程留下的残片（崩溃、强杀）在**短锁内**清理：读得到内容且 PID 已死的，
 * 或者读不出内容的半截文件，都可以确定没有活人持有。活着的持有者一律不动——
 * 宁可让备份多等一次，也不能把有效租约删掉让人并发写。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pidAlive } from './store.js';

const LEASE_SUFFIX = '.lease.json';
const LEGACY_RE = /^\d+\.json$/;
const TMP_SUFFIX = '.tmp';
const LOCK_NAME = 'lock';
/** 短锁最长等待：临界区只有几次同步文件操作，等不到就是有人卡住或锁是残片。 */
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 15;
/** 没有 owner.json 的锁目录超过这么久就按残片处理（持有者死在 mkdir 与写 owner 之间）。 */
const LOCK_STALE_MS = 15_000;

/**
 * 本进程持有的租约。key 是名册目录，值是 token 与嵌套层数。
 *
 * 有了它，同一进程里再取一次同一数据目录的租约就是「计数 +1」，不会写出
 * 两份文件、也不会在释放时把别人的那份删掉。
 */
const held = new Map();

/**
 * 本进程已经释放、但文件没删掉的租约（占用、权限、瞬时冲突）。
 *
 * 计数不受影响（释放只减一次），但文件还在，活 PID 会让它被当成「有人还在写」。
 * 下一次进短锁时按路径重试删除；删不掉也没关系——进程退出后它会变成死租约，
 * 由 `sweepStale()` 收掉。
 */
const abandonedLeases = new Set();

export class DataDirBusyError extends Error {
  /**
   * @param {string} message 面向用户的一句话
   * @param {{action?: string, holders?: object[]}} detail
   */
  constructor(message, { action = '', holders = [] } = {}) {
    super(message);
    this.name = 'DataDirBusyError';
    this.code = 'DATA_DIR_BUSY';
    this.action = action;
    this.holders = holders;
  }
}

/**
 * 数据目录的规范形式：能解析就解析真实路径，解析不了就退回「父目录真实 + 名字」。
 *
 * 名册目录是按这个字符串分键的。如果只做 `path.resolve`，同一个数据目录的两种写法
 * （经过 junction / 符号链接的路径 vs 真实路径）会得到**两个互不相干的名册**：
 * 一边拿着维护租约，另一边照样能拿到写入租约，互斥直接失效（实测成立）。
 * 父目录那一层也要解析：数据目录可能还没建出来，但它的父目录可能本身就是链接
 * （macOS 的 `/tmp` 就是）。
 */
function canonicalDataDir(dataDir) {
  const resolved = path.resolve(dataDir);
  try {
    return realpathSync.native(resolved);
  } catch {
    /* 还不存在：解析父目录 */
  }
  try {
    return path.join(realpathSync.native(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

function registryDir(dataDir) {
  return `${canonicalDataDir(dataDir)}.active`;
}

function leaseFile(dataDir, token) {
  return path.join(registryDir(dataDir), `${token}${LEASE_SUFFIX}`);
}

/** Node 主线程可以阻塞等待：短锁的重试间隔用它，避免把同步协议拆成异步。 */
function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

/* ── 短锁 ─────────────────────────────────────────────── */

/**
 * 锁是一个**文件**，用 `wx` 原子创建，不是目录。
 *
 * 目录要靠 `rmdir`/`rm -r` 释放：在 Windows 上这类删除会被杀毒、索引器或
 * 「安全删除」外壳拦截，实测能慢到秒级、还会偶发失败——那会把一把毫秒级的
 * 锁变成全局瓶颈。`unlink` 一个文件要轻得多，失败也只影响自己这一次。
 */
function lockFileOf(dir) {
  return path.join(dir, `${LOCK_NAME}.lock`);
}

function lockOwner(lockFile) {
  try {
    const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
    const pid = Number(raw?.pid);
    return Number.isInteger(pid) && pid > 0 ? { pid } : null;
  } catch {
    return null;
  }
}

/**
 * 锁是否已成残片。
 *
 * owner 写着活 PID 就一律当有效——即使它已经拿了很久。误删活锁会让两个进程
 * 同时进临界区，那比「等到超时并报错」严重得多。
 */
function lockIsStale(lockFile) {
  const owner = lockOwner(lockFile);
  if (owner) return !pidAlive(owner.pid);
  try {
    return Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

/**
 * 「一方在删、一方在建」时可能出现的瞬时错误码。
 *
 * `EINVAL` / `ENOTDIR` 是 macOS（APFS）上的同一类症状：名册目录被对方 `rmdir`
 * 掉的瞬间，`open(..., 'wx')` 与 `rename` 可能报这两个码而不是 `ENOENT`
 * （CI run 49436373348 上实测）。参数是固定的，不存在「写错了」这一说；重试会
 * 重建目录再试，**重试完仍然失败就照原样抛出**，不吞。
 */
const TRANSIENT_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EPERM', 'EBUSY', 'EACCES', 'EINVAL']);

/**
 * 在名册目录里做一次原子创建，容忍「目录刚被另一个进程收掉」。
 *
 * `tidyRegistry()` 会在租约清空后删掉整个 `.active` 目录。多个进程共用同一个数据
 * 目录时（桌面端 + MCP + CLI，或 CI 里共用 ICOLINK_HOME 的测试进程），A 刚
 * `mkdir` 完、B 的释放把空目录删掉，A 的 `open(..., 'wx')` 就会拿到 ENOENT。
 * 这不是致命错误，重建目录再试一次即可；连续失败才说明真的写不进去。
 */
function withRegistryDir(dir, run) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return run();
    } catch (error) {
      // 只重试上面那类「目录刚被收掉」的瞬时错误；EEXIST（锁被别人持有）
      // 之类有语义的错误立刻抛给调用方。
      if (!TRANSIENT_FS_ERRORS.has(error?.code)) throw error;
      lastError = error;
      // 退避逐次加长：两边都用固定 5ms 的节奏重试时，容易和对方的删除动作同拍
      // （livelock），越跑越撞。8 次最坏合计 180ms，只在高竞争时发生。
      sleepSync(5 + attempt * 5);
    }
  }
  throw lastError;
}

/** @returns {() => void} 释放函数，重复调用无害。 */
function acquireShortLock(dataDir) {
  const dir = registryDir(dataDir);
  const lockFile = lockFileOf(dir);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd = null;
    try {
      fd = withRegistryDir(dir, () => openSync(lockFile, 'wx', 0o600));
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (lockIsStale(lockFile)) {
        try {
          unlinkSync(lockFile);
        } catch {
          /* 别的进程刚好也清掉了 */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `数据目录租约锁被占用：${lockFile}。` +
            '确认没有 icolink 在运行后，可以删掉这个文件（或整个 .active 目录）再重试。',
        );
      }
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    try {
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
    } finally {
      closeSync(fd);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        unlinkSync(lockFile);
      } catch {
        /* 已经被当成残片清理 */
      }
    };
  }
}

/* ── 租约文件 ─────────────────────────────────────────── */

function leaseNames(dataDir) {
  let names = [];
  try {
    names = readdirSync(registryDir(dataDir));
  } catch {
    return [];
  }
  return names
    .filter((name) => name !== LOCK_NAME)
    .filter((name) => name.endsWith(LEASE_SUFFIX) || LEGACY_RE.test(name));
}

/**
 * 读一份租约。文件名就是 token：内容被改坏也换不走别人的租约号。
 *
 * 老版本写的是 `<pid>.json`，仍然照读——升级过程中旧进程还在跑时，
 * 新代码必须看得见它，否则升级瞬间的备份会以为目录是空闲的。
 */
function readLease(file) {
  const name = path.basename(file);
  const token = name.endsWith(LEASE_SUFFIX)
    ? name.slice(0, -LEASE_SUFFIX.length)
    : name.replace(/\.json$/, '');
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const pid = Number(raw?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    token,
    pid,
    kind: raw.kind === 'maintenance' ? 'maintenance' : 'write',
    role: String(raw.role || ''),
    startedAt: String(raw.startedAt || ''),
    host: String(raw.host || ''),
  };
}

function liveLeases(dataDir, { excludeTokens = [] } = {}) {
  const dir = registryDir(dataDir);
  const out = [];
  for (const name of leaseNames(dataDir)) {
    const file = path.join(dir, name);
    const entry = readLease(file);
    if (!entry) continue;
    if (excludeTokens.includes(entry.token)) continue;
    if (!pidAlive(entry.pid)) continue;
    out.push({ ...entry, file });
  }
  return out;
}

/** 死租约与半截文件只在短锁里清：锁外清理可能与别人的登记撞上。 */
function sweepStale(dataDir) {
  const dir = registryDir(dataDir);
  // 先清「本进程已经释放、但上次没删掉」的那几份：它们是我们自己放掉的，
  // 活 PID 也不代表有人还在写。
  for (const file of abandonedLeases) {
    if (path.dirname(file) !== dir) continue;
    try {
      unlinkSync(file);
      abandonedLeases.delete(file);
    } catch {
      /* 仍然删不掉：留着，下次再试 */
    }
  }
  for (const name of leaseNames(dataDir)) {
    const file = path.join(dir, name);
    const entry = readLease(file);
    if (entry && pidAlive(entry.pid)) continue;
    try {
      unlinkSync(file);
    } catch {
      /* 别的进程刚好也在清 */
    }
  }
  let leftovers = [];
  try {
    leftovers = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of leftovers) {
    if (!name.endsWith(TMP_SUFFIX)) continue;
    try {
      unlinkSync(path.join(dir, name));
    } catch {
      /* 同上 */
    }
  }
}

function writeLease(dataDir, token, kind, role) {
  const dir = registryDir(dataDir);
  const file = path.join(dir, `${token}${LEASE_SUFFIX}`);
  const payload = {
    token,
    kind,
    pid: process.pid,
    role: String(role || ''),
    startedAt: new Date().toISOString(),
    host: os.hostname(),
  };
  // 先写临时文件再改名：读的人不会看到半截 JSON，清理方也能按 .tmp 收尸。
  const temp = path.join(dir, `${token}${TMP_SUFFIX}`);
  // 写临时文件与改名放在同一个重试里：目录可能在两步之间被对方收掉。
  withRegistryDir(dir, () => {
    writeFileSync(temp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
  });
  return file;
}

/** 空目录顺手收掉；有人还在用就留着（rmdir 会失败）。 */
function tidyRegistry(dir) {
  try {
    rmdirSync(dir);
  } catch {
    /* 还有租约或锁：不是错误 */
  }
}

function whoOf(holders) {
  return holders
    .map((item) => {
      const role = item.role || (item.kind === 'maintenance' ? '维护' : 'icolink');
      return `${role} (PID ${item.pid})`;
    })
    .join('、');
}

/**
 * 「这些登记其实是死的」时怎么办。
 *
 * 存活判断只有一道 PID 探针，而 PID 会被系统复用：重启之后同一个号很可能
 * 已经发给别的进程，探针于是把一份崩溃残留读成「还活着」。这里**不改判据**
 * （误删活租约的代价是两个写者加一次备份同时跑，比多等一次严重得多），
 * 而是在拒绝启动时把人工恢复路径写清楚：谁占着、登记在哪儿、确认之后删哪个。
 */
function staleHint(dataDir) {
  return (
    `\n如果确认这些进程早已不存在（例如重启后 PID 被系统复用），` +
    `可删掉 ${registryDir(dataDir)} 下对应的 .lease.json 后重试。`
  );
}

function makeHandle(dataDir, token, kind, role) {
  const dir = registryDir(dataDir);
  const file = leaseFile(dataDir, token);
  // 每个 handle 自己记「放过了没有」。共享计数只有一个，重复释放必须什么都不做：
  // 否则外层多放一次就会把内层还在用的那份一起减掉，租约文件提前消失，维护租约
  // 随即以为目录空闲——两个写者与一次备份同时跑。
  let released = false;
  return {
    token,
    kind,
    role,
    file,
    /** 释放一次。嵌套获取时只减计数，归零才真正删文件；重复调用没有任何副作用。 */
    release() {
      if (released) return;
      released = true;
      const current = held.get(dir);
      if (current && current.token === token) {
        current.count -= 1;
        if (current.count > 0) return;
        held.delete(dir);
      }
      try {
        unlinkSync(file);
      } catch {
        // 已经被当成死租约清理，或者删不掉（占用、权限）。计数已经在上面减过且
        // 不会再减，所以「删不掉」只会留下一份多余的租约文件，不会打乱计数。
        // 记下来：下一次进短锁时顺手清掉，免得它在维护租约看来是个活着的写者。
        abandonedLeases.add(file);
      }
      tidyRegistry(dir);
    },
  };
}

/* ── 两族租约 ─────────────────────────────────────────── */

/**
 * 取得写入租约：从这一刻起本进程会写数据目录。
 *
 * 有维护租约在跑时**拒绝**：备份/恢复正要求目录静止，这时候开写会立刻把
 * 一致性破坏掉。调用方应当把这条拒绝当成启动失败，而不是「记一笔继续跑」。
 *
 * @param {string} dataDir
 * @param {string} [role] 名册里显示的角色，例如「桌面服务」「CLI 运行」
 * @returns {{token: string, kind: string, role: string, file: string, release: () => void}}
 */
export function acquireWriteLease(dataDir, role = '写进程') {
  const dir = registryDir(dataDir);
  const current = held.get(dir);
  if (current) {
    if (current.kind !== 'write') {
      throw new DataDirBusyError(
        `本进程正在${current.role || '维护'}数据目录，期间不能开新的写入。等它结束后再试。`,
        { action: current.role },
      );
    }
    current.count += 1;
    return makeHandle(dataDir, current.token, 'write', current.role);
  }

  const releaseLock = acquireShortLock(dataDir);
  try {
    sweepStale(dataDir);
    const maintenance = liveLeases(dataDir).filter((item) => item.kind === 'maintenance');
    if (maintenance.length) {
      throw new DataDirBusyError(`数据目录正在${whoOf(maintenance)}，暂时不能写入。等它结束后再启动。`, {
        action: maintenance[0].role || '维护',
        holders: maintenance,
      });
    }
    const token = randomUUID();
    writeLease(dataDir, token, 'write', role);
    held.set(dir, { token, kind: 'write', count: 1, role });
    return makeHandle(dataDir, token, 'write', role);
  } finally {
    releaseLock();
  }
}

/**
 * 取得维护租约：备份/恢复用，保证操作期间没有任何写入者。
 *
 * 失败时抛 `DataDirBusyError`，消息里列出还活着的写进程，用户知道该先关谁。
 *
 * @param {string} dataDir
 * @param {string} [action] 「备份」或「恢复」，进错误文案
 */
export function acquireMaintenanceLease(dataDir, action = '维护') {
  const dir = registryDir(dataDir);
  const current = held.get(dir);
  if (current) {
    if (current.kind !== 'maintenance') {
      throw new DataDirBusyError(
        `本进程仍在写这个数据目录（${current.role || '写进程'}），不能同时${action}。` +
          '写完再试，或用维护租约包住整段操作。',
        { action },
      );
    }
    current.count += 1;
    return makeHandle(dataDir, current.token, 'maintenance', current.role);
  }

  const releaseLock = acquireShortLock(dataDir);
  try {
    sweepStale(dataDir);
    const otherMaintenance = liveLeases(dataDir).filter((item) => item.kind === 'maintenance');
    if (otherMaintenance.length) {
      throw new DataDirBusyError(
        `数据目录正在${whoOf(otherMaintenance)}，不能同时再${action}。等它结束后重试。` + staleHint(dataDir),
        { action, holders: otherMaintenance },
      );
    }
    const token = randomUUID();
    // 先立标记再查写入者：顺序反了就会出现「查完空闲、立标记之前别人进来」的窗口。
    writeLease(dataDir, token, 'maintenance', action);
    const writers = liveLeases(dataDir).filter((item) => item.kind !== 'maintenance');
    if (writers.length) {
      try {
        unlinkSync(leaseFile(dataDir, token));
      } catch {
        /* 已经不在 */
      }
      tidyRegistry(dir);
      throw new DataDirBusyError(
        `检测到 icolink 仍在运行：${whoOf(writers)}。` +
          `请先退出应用与 MCP 服务再${action}，否则数据会被覆盖或写成混合状态。` +
          staleHint(dataDir),
        { action, holders: writers },
      );
    }
    held.set(dir, { token, kind: 'maintenance', count: 1, role: action });
    return makeHandle(dataDir, token, 'maintenance', action);
  } finally {
    releaseLock();
  }
}

/**
 * 备份/恢复前的守卫（不建租约，只检查）。
 *
 * 保留给诊断与「只想问一句」的场景；真正要做维护的动作必须用
 * `acquireMaintenanceLease`——检查本身挡不住检查之后才启动的写进程。
 */
export function assertDataDirIdle(dataDir, action) {
  const dir = registryDir(dataDir);
  const own = held.get(dir);
  const active = liveLeases(dataDir, { excludeTokens: own ? [own.token] : [] });
  if (!active.length) return;
  throw new DataDirBusyError(
    `检测到 icolink 仍在运行：${whoOf(active)}。` +
      `请先退出应用与 MCP 服务再${action}，否则数据会被覆盖或写成混合状态。` +
      staleHint(dataDir),
    { action, holders: active },
  );
}

/** 当前仍在使用该数据目录的进程（不含本进程自己持有的那份）。 */
export function activeProcesses(dataDir) {
  const dir = registryDir(dataDir);
  const own = held.get(dir);
  return liveLeases(dataDir, { excludeTokens: own ? [own.token] : [] }).map((entry) => ({
    token: entry.token,
    pid: entry.pid,
    kind: entry.kind,
    role: entry.role,
    startedAt: entry.startedAt,
    host: entry.host,
  }));
}

/** 测试与诊断：名册目录是否存在（不创建）。 */
export function hasRegistry(dataDir) {
  return existsSync(registryDir(dataDir));
}

/**
 * 本进程是否已经持有维护租约。
 *
 * 恢复流程要给自己做一份安全备份，那份备份不能再取一次维护租约（会撞上自己）；
 * 它用这个判断确认「跳过获取」是有依据的，而不是调用方忘了取。
 */
export function holdsMaintenanceLease(dataDir) {
  const current = held.get(registryDir(dataDir));
  return Boolean(current && current.kind === 'maintenance');
}

/** 写入租约包住一段操作；异常也会释放。 */
export async function withWriteLease(dataDir, role, task) {
  const lease = acquireWriteLease(dataDir, role);
  try {
    return await task(lease);
  } finally {
    lease.release();
  }
}

/** 维护租约包住一段操作；异常也会释放。 */
export async function withMaintenanceLease(dataDir, action, task) {
  const lease = acquireMaintenanceLease(dataDir, action);
  try {
    return await task(lease);
  } finally {
    lease.release();
  }
}
