import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { clampInt } from './util.js';

/**
 * dispatch 的幂等键（A-401 第 8 条）。
 *
 * 为什么不能只放在内存里：MCP 客户端断线重连、或用户重跑一次 `icolink mcp`
 * 之后，同一个 key 必须仍然认得出「这条任务已经提交过」。只放内存的话，
 * 重连一次就会重复启动一整轮 CLI——既花时间也可能重复改文件。
 *
 * 为什么用追加日志而不是「读整份 → 改 → 写回」：多个 MCP 进程同时使用是
 * 正常用法（每个客户端一个进程）。整份覆盖会让后写的进程抹掉先写的条目，
 * 于是「提交过」这件事在另一个进程眼里不存在——幂等直接失效。追加一行是
 * 原子的，读取时按 key 取最后一条即可。
 *
 * 落盘的是「key → runId + 内容指纹」：指纹用来区分「重试同一个请求」与
 * 「复用了同一个 key 但内容不同」。后者必须报错，不能悄悄返回旧任务的结果。
 */
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_:.-]{7,127}$/;

/**
 * 压缩锁的过期时间。
 *
 * 压缩是「读盘 → 写临时文件 → rename」，正常只有几毫秒；10 秒还没释放，
 * 说明进程崩在中间了。过期后允许别的进程接管，否则一次崩溃会让幂等写入
 * 停摆到锁被手工删掉。
 */
const COMPACT_LOCK_STALE_MS = 10_000;

/** 追加等待压缩结束的上限：压缩是毫秒级，1 秒足够；超时说明磁盘卡住了。 */
const APPEND_LOCK_WAIT_MS = 1_000;
const APPEND_LOCK_POLL_MS = 10;

/**
 * 同步睡一小会儿。
 *
 * 这里没有 await 可用（#append 是同步的），而 Node 的主线程允许 Atomics.wait。
 * 只在「另一个进程正在压缩」这个毫秒级窗口里用。
 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 50));
}

export function idempotencyKeyValid(key) {
  return typeof key === 'string' && KEY_RE.test(key.trim());
}

/**
 * 请求指纹：只覆盖会改变执行结果的字段。
 *
 * 广播模式下排序 harnesses 是有意的：`--with a,b` 与 `--with b,a` 是同一次
 * 任务，不该因为参数顺序不同就判成冲突。接力模式下顺序有意义，所以按原序。
 */
export function fingerprintDispatch(args = {}) {
  const harnesses = Array.isArray(args.harnesses)
    ? args.harnesses
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const ordered = args.mode === 'relay' ? harnesses : [...harnesses].sort();
  const payload = {
    prompt: typeof args.prompt === 'string' ? args.prompt : '',
    harnesses: ordered,
    mode: typeof args.mode === 'string' ? args.mode : '',
    cwd: typeof args.cwd === 'string' ? args.cwd : '',
    projectId: typeof args.projectId === 'string' ? args.projectId : '',
    rounds: Number(args.rounds) || 0,
    synthesize: args.synthesize !== false,
    timeoutSec: Number(args.timeoutSec) || 0,
    budget: args.budget && typeof args.budget === 'object' ? args.budget : null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function canonicalParams(value, depth = 0) {
  if (depth > 6) return '[deep]';
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, 4000);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => canonicalParams(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const key of keys.slice(0, 100)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      Object.defineProperty(out, key, {
        value: canonicalParams(value[key], depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return null;
}

/**
 * 工作流运行指纹：覆盖 workflowId、模板版本、参数、项目、cwd、执行者、模式与
 * 预算，避免同一个幂等键被拿来运行另一个版本或另一组参数的工作流。
 * 参数对象按键名排序，语义相同的参数不会因为键顺序不同被判成冲突。
 */
export function fingerprintWorkflow(args = {}) {
  const harnesses = Array.isArray(args.harnessIds)
    ? args.harnessIds
    : Array.isArray(args.harnesses)
      ? args.harnesses
      : [];
  const normalizedHarnesses = harnesses
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32);
  const payload = {
    kind: 'workflow',
    workflowId: typeof args.workflowId === 'string' ? args.workflowId.trim() : '',
    version: Number(args.version ?? args.templateVersion) || 0,
    params: canonicalParams(args.params && typeof args.params === 'object' ? args.params : null),
    projectId: typeof args.projectId === 'string' ? args.projectId.trim() : '',
    cwd: typeof args.cwd === 'string' ? args.cwd.trim() : '',
    harnessIds: normalizedHarnesses,
    mode: typeof args.mode === 'string' ? args.mode.trim() : '',
    budget: canonicalParams(args.budget && typeof args.budget === 'object' ? args.budget : null),
    timeoutMs: Number(args.timeoutMs) || 0,
    rounds: Number(args.rounds) || 0,
    synthesize: args.synthesize !== false,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export class IdempotencyStore {
  constructor(
    file,
    {
      ttlMs = TTL_MS,
      maxEntries = MAX_ENTRIES,
      now = () => Date.now(),
      lockWaitMs = APPEND_LOCK_WAIT_MS,
    } = {},
  ) {
    this.file = file;
    this.ttlMs = clampInt(ttlMs, 60_000, 7 * 24 * 60 * 60 * 1000, TTL_MS);
    this.maxEntries = clampInt(maxEntries, 20, 5000, MAX_ENTRIES);
    this.now = now;
    // 追加等待压缩锁的上限。测试里调小，生产用默认值。
    this.lockWaitMs = clampInt(lockWaitMs, 0, 5_000, APPEND_LOCK_WAIT_MS);
    /** @type {Map<string, {runId: string, hash: string, at: number}>} */
    this.entries = new Map();
    /**
     * 正在处理、还没拿到 runId 的键。
     *
     * `lookup` 查不到它：第一个请求在 `await start` 挂起时，第二个同键请求
     * 如果只看落盘记录，会以为「没提交过」再启动一次。这张表就是那段窗口
     * 的占位，命中直接告诉调用方「在处理中」。
     */
    this.pending = new Map();
    this.lineCount = 0;
    this.lastError = '';
    /**
     * 旧格式（整份 JSON）还没成功迁移成追加日志。
     *
     * 迁移失败时绝不能直接 append：新行会拼到最后一行的 `}` 后面，整份文件
     * 从此读不出来。这个标记让 append 先重试压缩，失败就明确拒绝写入。
     */
    this.needsRewrite = false;
    this.#load();
  }

  #apply(item) {
    if (!item || typeof item.key !== 'string') return;
    if (item.deleted === true) {
      this.entries.delete(item.key);
      return;
    }
    if (typeof item.runId !== 'string') return;
    const at = Number(item.at);
    if (!Number.isFinite(at)) return;
    this.entries.set(item.key, {
      runId: item.runId.slice(0, 40),
      hash: typeof item.hash === 'string' ? item.hash : '',
      at,
    });
  }

  #load() {
    if (!this.file || !existsSync(this.file)) return;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      this.lastError = String(error?.message || error);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) return;

    // 兼容旧格式（整份 JSON 对象）。升级后第一次读会走这里，下一次写就转成
    // 追加日志；不迁移的话老用户的幂等记录会在升级当天全部失效。
    try {
      const whole = JSON.parse(trimmed);
      if (whole && Array.isArray(whole.entries)) {
        for (const item of whole.entries) this.#apply(item);
        // 旧文件末尾没有换行，直接 append 会把新记录拼到最后一行 `}` 上，
        // 从此整份文件都读不出来。读进来就立刻重写成一行一条。
        if (!this.#compact()) {
          this.needsRewrite = true;
          this.lastError = '旧格式幂等文件暂时无法迁移（另一个进程正在处理），本次不写入';
        }
        return;
      }
    } catch {
      // 不是整份 JSON：按行读。
    }

    let bad = 0;
    let good = 0;
    for (const line of trimmed.split('\n')) {
      if (!line.trim()) continue;
      try {
        this.#apply(JSON.parse(line));
        this.lineCount += 1;
        good += 1;
      } catch {
        // 半截行（上次写到一半断电）跳过就行：后面的行仍然有效。
        bad += 1;
      }
    }
    if (bad && !good) {
      // 整份都读不出来：留一份现场再继续。直接覆盖等于把「为什么丢了」
      // 的证据一起删掉。
      this.lastError = `幂等文件有 ${bad} 行无法解析，已备份为 .bad`;
      try {
        renameSync(this.file, `${this.file}.bad`);
        this.lineCount = 0;
      } catch {
        // 备份失败也不阻断启动：这一次按空表用，下一次写会重新建。
      }
    } else if (bad) {
      this.lastError = `幂等文件有 ${bad} 行无法解析（已跳过）`;
    }
    this.#prune();
  }

  /**
   * 追加一条记录。
   *
   * 返回值是「有没有真的落盘」，不是「有没有抛异常」：磁盘满、目录不可写、
   * 文件被换成目录时，appendFileSync 会抛错，而旧的实现只记 lastError 就
   * 返回，claim/commit 仍然报告成功——幂等保护在最需要它的时候失效。
   *
   * 追加必须和压缩互斥。压缩是「读盘 → 写临时文件 → rename」，另一个进程
   * 在这个窗口里追加的行写进了旧 inode，rename 之后整条消失；只给压缩加锁
   * 而不让追加参与，等于什么都没挡（实测一次压缩会丢十几条记录）。
   *
   * @returns {boolean} true 表示这条记录已经写进文件
   */
  #append(record) {
    if (!this.file) return true;
    // 旧格式还没迁移成功：先重试压缩，仍然失败就拒绝追加，绝不写出半份文件。
    if (this.needsRewrite && !this.#compact()) {
      this.lastError = '旧格式幂等文件暂时无法迁移（另一个进程正在处理），本次不写入';
      return false;
    }
    const lock = `${this.file}.compact.lock`;
    if (!this.#acquireLockWithin(lock, this.lockWaitMs)) {
      // 压缩正常只有几毫秒；等满上限还拿不到，说明持有者卡住了。宁可拒绝，
      // 也不能在别人的压缩窗口里写一条注定被覆盖的记录。
      this.lastError = '幂等文件正在被另一个进程压缩，本次不写入';
      return false;
    }
    try {
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      this.lineCount += 1;
      this.lastError = '';
    } catch (error) {
      this.lastError = String(error?.message || error);
      return false;
    } finally {
      this.#releaseFileLock(lock);
    }
    // 追加日志会一直长；超过上限的 4 倍就压一次。压缩不是每次写都做，
    // 否则又回到「整份重写」的老问题。压缩要在锁释放之后做：它自己会取锁。
    if (this.lineCount > this.maxEntries * 4) this.#compact();
    return true;
  }

  /**
   * 把磁盘上别的进程追加的条目并进来。
   *
   * 压缩是「整份重写」，如果只写本实例内存里的条目，别的进程刚写进去的
   * 就会被抹掉——表现为「我明明提交过，另一个客户端重试时又跑了一遍」。
   */
  #mergeFromDisk() {
    if (!this.file || !existsSync(this.file)) return;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (!item || typeof item.key !== 'string') continue;
      const current = this.entries.get(item.key);
      if (current && Number(item.at) <= current.at) continue;
      this.#apply(item);
    }
  }

  /**
   * 把日志压成「每个 key 一行」。
   *
   * 这是整份重写，必须跨进程互斥：A 进程读盘、B 进程追加、A 再 rename，
   * B 刚写的那条就不在 A 的内存里，会被覆盖掉——表现为「明明提交过，
   * 另一个客户端重试时又跑了一遍」。
   *
   * 拿不到锁就跳过本次压缩（不写、不 rename），下一次追加再试。压缩失败
   * 不影响已经追加的记录，只是文件暂时长一点。
   *
   * @returns {boolean} 是否完成了重写
   */
  #compact() {
    if (!this.file) return false;
    const lock = `${this.file}.compact.lock`;
    if (!this.#acquireFileLock(lock, COMPACT_LOCK_STALE_MS)) return false;
    // 记下锁的所有者：压缩超过过期时间被别的进程接管后，这里的 finally
    // 不能把对方新建的锁删掉（否则第三个进程会以为锁空闲）。
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
    try {
      try {
        writeFileSync(lock, token);
      } catch {
        // 写不进所有权标记时退化成「存在即删」：只是失去了接管保护。
      }
      this.#mergeFromDisk();
      // 合并会把盘上的历史条目都带回来；不裁一次，压缩等于把文件原样重写。
      this.#prune();
      const tmp = `${this.file}.${process.pid}.tmp`;
      const body = [...this.entries.entries()]
        .map(([key, value]) => JSON.stringify({ key, ...value }))
        .join('\n');
      writeFileSync(tmp, body ? `${body}\n` : '', { mode: 0o600 });
      renameSync(tmp, this.file);
      this.lineCount = this.entries.size;
      this.needsRewrite = false;
      return true;
    } catch (error) {
      this.lastError = String(error?.message || error);
      return false;
    } finally {
      this.#releaseFileLock(lock, token);
    }
  }

  #prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, value] of this.entries) {
      if (value.at < cutoff) this.entries.delete(key);
    }
    if (this.entries.size <= this.maxEntries) return;
    // 按「记住的时间」取最新 N 条，而不是按插入顺序：压缩时会把盘上别的
    // 进程写的条目合并进来，它们的插入顺序在末尾、时间却可能更早，按顺序
    // 裁会先删掉真正最新的那几条。
    const ordered = [...this.entries.entries()].sort(
      (a, b) => (Number(a[1].at) || 0) - (Number(b[1].at) || 0),
    );
    this.entries = new Map(ordered.slice(-this.maxEntries));
  }

  /**
   * 查一次。命中且指纹相同 → `{replayed:true, runId}`；
   * 命中但指纹不同 → `{conflict:true}`；过期视同不存在。
   */
  lookup(key, hash) {
    const hit = this.entries.get(key);
    if (hit) {
      if (hit.at < this.now() - this.ttlMs) {
        this.entries.delete(key);
        this.#append({ key, deleted: true, at: this.now() });
        return null;
      }
      if (hit.hash && hash && hit.hash !== hash) return { conflict: true, runId: hit.runId };
      return { replayed: true, runId: hit.runId };
    }
    return this.#lookupFromDisk(key, hash);
  }

  /**
   * 内存没命中时读一次盘。
   *
   * 必须有这一步：另一个 MCP 进程在**本进程启动之后**提交了同一个键，本进程
   * 的内存里没有它。只看内存就会再启动一轮 CLI——这正是幂等要防的事。
   * 幂等文件上限 500 条，读一次的成本远低于重复跑一遍任务。
   */
  #lookupFromDisk(key, hash) {
    if (!this.file || !existsSync(this.file)) return null;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return null;
    }
    let found = null;
    let pendingAt = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (!item || item.key !== key) continue;
      if (item.deleted === true) {
        found = null;
        pendingAt = 0;
      } else if (item.pending === true) {
        const at = Number(item.at) || 0;
        if (!found) pendingAt = at;
      } else if (typeof item.runId === 'string') {
        found = item;
        pendingAt = 0;
      }
    }
    if (found) {
      if (found.hash && hash && found.hash !== hash) return { conflict: true, runId: found.runId };
      return { replayed: true, runId: found.runId };
    }
    if (pendingAt && this.now() - pendingAt < 5 * 60_000) return { pending: true };
    return null;
  }

  /**
   * 占位：同一进程内，同一个键在拿到 runId 之前不能被第二次提交穿透。
   *
   * 返回 `{reserved}` / `{pending}` / `{replayed}` / `{conflict}` 四选一。
   * 跨进程的同一瞬间仍然可能各启动一次（没有跨进程锁）——但落盘记录会让
   * 后到的那个在下一次重试时命中，而这里挡住的是最常见的「客户端连发两次」。
   */
  claim(key, hash) {
    const hit = this.lookup(key, hash);
    if (hit) return hit;
    const held = this.pending.get(key);
    if (held) {
      // 占位不能永远有效：进程 A 在 start 之前崩掉/早退时，同一个键在
      // TTL 内会一直被告知「处理中」。超过 5 分钟就当成失败占位。
      if (this.now() - held.at < 5 * 60_000) return { pending: true };
      this.pending.delete(key);
    }

    // 跨进程互斥：内存里的 pending 只在本进程有效，两个 MCP 进程同时提交
    // 同一个键时都会以为「没人占」。锁文件用 O_EXCL 创建，谁先创建谁占。
    const lock = this.file ? `${this.file}.lock.${key}` : '';
    let token = '';
    if (lock) {
      const acquired = this.#acquireClaimLock(lock);
      if (!acquired.ok) return { pending: true };
      token = acquired.token;
      // 锁前查到的可能是陈旧结果：另一个进程可能刚好在这两步之间提交了
      // 同一个键。拿到锁必须**重新读一遍**，确认仍未命中才写 pending；
      // 只凭锁前的查询结果写占位，会让一次已完成的提交被第二次派发。
      const again = this.lookup(key, hash);
      if (again) {
        this.#releaseFileLock(lock, token);
        return again;
      }
    }
    this.pending.set(key, {
      hash: hash || '',
      at: this.now(),
      lock,
      token,
    });
    // 落一行 pending：其它进程（以及本进程重启后）能看出「有人正在提交」。
    const persisted = this.#append({ key, pending: true, hash: hash || '', at: this.now() });
    if (!persisted) {
      // 写不进去就不能说自己占位成功：否则调用方会启动一轮 CLI，而幂等
      // 记录并不存在，断开重连后同一个键会再跑一次。
      const reason = this.lastError || '未知错误';
      this.#releaseLock(key);
      return { error: `幂等记录无法写入磁盘：${reason}` };
    }
    return { reserved: true };
  }

  /** 创建锁文件。已存在且不超过 staleMs → 视为别人占着；过期则抢过来。 */
  #acquireFileLock(lock, staleMs = 5 * 60_000) {
    try {
      closeSync(openSync(lock, 'wx'));
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
      try {
        if (this.now() - statSync(lock).mtimeMs < staleMs) return false;
        unlinkSync(lock);
      } catch {
        return false;
      }
      try {
        closeSync(openSync(lock, 'wx'));
        return true;
      } catch {
        return false;
      }
    }
  }

  /**
   * 同键提交的互斥锁：占位期间不让另一个进程再启动一轮。
   *
   * 锁文件里写一个唯一 token。超过 5 分钟会被别的进程当成陈旧锁接管；
   * 原进程恢复后如果无条件 `unlink`，删掉的是**新持有者**的锁，第三个进程
   * 立刻又能进来——重复提交的窗口被重新打开。释放时核对 token 才能避免。
   */
  #acquireClaimLock(lock) {
    if (!this.#acquireFileLock(lock, 5 * 60_000)) return { ok: false, token: '' };
    const token = `${process.pid}:${this.now()}:${Math.random().toString(36).slice(2, 10)}`;
    try {
      writeFileSync(lock, token);
    } catch {
      // 所有权标记写不进去：退化成「存在即删」，至少互斥本身还在。
      return { ok: true, token: '' };
    }
    return { ok: true, token };
  }

  /**
   * 在 waitMs 内等一把文件锁（同步轮询）。
   *
   * 追加路径要用它：压缩只占锁几毫秒，等一下就能写；等不到才拒绝。
   * 锁本身仍按 COMPACT_LOCK_STALE_MS 判过期，等待时间只影响调用方耐心。
   */
  #acquireLockWithin(lock, waitMs) {
    const started = Date.now();
    for (;;) {
      if (this.#acquireFileLock(lock, COMPACT_LOCK_STALE_MS)) {
        try {
          writeFileSync(lock, `${process.pid}:${Date.now()}`);
        } catch {
          // 所有权标记写不进去不影响互斥本身。
        }
        return true;
      }
      if (Date.now() - started >= waitMs) return false;
      sleepSync(APPEND_LOCK_POLL_MS);
    }
  }

  /**
   * 释放文件锁。
   *
   * 带 token 时先核对内容：锁一旦被当成过期抢走，删掉它等于替别人解锁。
   */
  #releaseFileLock(lock, token = '') {
    try {
      if (token) {
        let held = '';
        try {
          held = readFileSync(lock, 'utf8');
        } catch {
          return;
        }
        if (held !== token) return;
      }
      unlinkSync(lock);
    } catch {
      // 锁已经不在了（被当成过期清理掉）也算正常。
    }
  }

  #releaseLock(key) {
    const held = this.pending.get(key);
    this.pending.delete(key);
    if (!held?.lock) return;
    // 只删自己持有的锁：token 不匹配说明已经过期、被别的进程接管了，
    // 这时 unlink 等于替别人解锁。
    this.#releaseFileLock(held.lock, held.token || '');
  }

  /** 提交成功：占位换成正式记录。返回 {ok}，写盘失败不冒充成功。 */
  commit(key, runId, hash) {
    this.#releaseLock(key);
    return this.remember(key, runId, hash);
  }

  /** 启动失败：把占位撤掉，让调用方能用同一个键重试。 */
  abort(key) {
    const held = this.pending.get(key);
    this.#releaseLock(key);
    // 只删锁不够：claim 时往盘上写了一行 pending，不把它作废的话，
    // 同一个键在 5 分钟内重试会被读盘逻辑再判成「处理中」。
    if (held) this.#append({ key, deleted: true, at: this.now() });
  }

  remember(key, runId, hash) {
    this.entries.delete(key);
    const at = this.now();
    this.entries.set(key, { runId, hash, at });
    const persisted = this.#append({ key, runId, hash, at });
    this.#prune();
    if (!persisted) {
      // 内存里已经有这条：本进程内重试仍会复用同一个 runId；跨进程/重启后
      // 不保证，调用方必须把「没有落盘」这件事告诉用户。
      return {
        key,
        runId,
        ok: false,
        error: this.lastError || '未知错误',
      };
    }
    return { key, runId, ok: true };
  }

  forget(key) {
    if (!this.entries.delete(key)) return false;
    this.#append({ key, deleted: true, at: this.now() });
    return true;
  }

  get size() {
    return this.entries.size;
  }
}
