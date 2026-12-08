import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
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
    ? args.harnesses.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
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

export class IdempotencyStore {
  constructor(file, { ttlMs = TTL_MS, maxEntries = MAX_ENTRIES, now = () => Date.now() } = {}) {
    this.file = file;
    this.ttlMs = clampInt(ttlMs, 60_000, 7 * 24 * 60 * 60 * 1000, TTL_MS);
    this.maxEntries = clampInt(maxEntries, 20, 5000, MAX_ENTRIES);
    this.now = now;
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
        this.#compact();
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

  #append(record) {
    if (!this.file) return;
    try {
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      this.lineCount += 1;
      this.lastError = '';
      // 追加日志会一直长；超过上限的 4 倍就压一次。压缩不是每次写都做，
      // 否则又回到「整份重写」的老问题。
      if (this.lineCount > this.maxEntries * 4) this.#compact();
    } catch (error) {
      this.lastError = String(error?.message || error);
    }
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

  #compact() {
    if (!this.file) return;
    this.#mergeFromDisk();
    // 合并会把盘上的历史条目都带回来；不裁一次，压缩等于把文件原样重写。
    this.#prune();
    const tmp = `${this.file}.${process.pid}.tmp`;
    const body = [...this.entries.entries()]
      .map(([key, value]) => JSON.stringify({ key, ...value }))
      .join('\n');
    try {
      writeFileSync(tmp, body ? `${body}\n` : '', { mode: 0o600 });
      renameSync(tmp, this.file);
      this.lineCount = this.entries.size;
    } catch (error) {
      this.lastError = String(error?.message || error);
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
    const ordered = [...this.entries.entries()]
      .sort((a, b) => (Number(a[1].at) || 0) - (Number(b[1].at) || 0));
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
    if (lock) {
      const acquired = this.#acquireLock(lock);
      if (!acquired) return { pending: true };
    }
    this.pending.set(key, { hash: hash || '', at: this.now(), lock });
    // 落一行 pending：其它进程（以及本进程重启后）能看出「有人正在提交」。
    this.#append({ key, pending: true, hash: hash || '', at: this.now() });
    return { reserved: true };
  }

  /** 创建锁文件。已存在且不超过 5 分钟 → 视为别人占着；过期则抢过来。 */
  #acquireLock(lock) {
    try {
      closeSync(openSync(lock, 'wx'));
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
      try {
        if (this.now() - statSync(lock).mtimeMs < 5 * 60_000) return false;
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

  #releaseLock(key) {
    const held = this.pending.get(key);
    this.pending.delete(key);
    if (!held?.lock) return;
    try {
      unlinkSync(held.lock);
    } catch {
      // 锁已经不在了（被当成过期清理掉）也算正常。
    }
  }

  /** 提交成功：占位换成正式记录。 */
  commit(key, runId, hash) {
    this.#releaseLock(key);
    this.remember(key, runId, hash);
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
    this.#append({ key, runId, hash, at });
    this.#prune();
    return { key, runId };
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
