/**
 * 审计流的落盘（A-410）。
 *
 * 为什么不是「像会话记录那样整份 JSON 重写」：审计的价值在于**崩溃也不丢**。
 * 整份重写在写入中途崩掉，丢的是整份；append-only 最坏只丢正在写的那一行，
 * 已经写进去的每一行都还在。
 *
 * 为什么不做压缩：压缩＝整份重写，与上一条直接冲突。磁盘增长由两道闸兜住：
 * 按月的保留期限（`retentionDays`）与目录总字节上限（`maxTotalBytes`）。
 * 代价是保留粒度是「整月」：实际留下的可能略多于设定天数。
 *
 * 为什么清理只删整个文件：删行要重写文件，回到第一条的问题。
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { clampInt } from '../util.js';
import { encodeAuditRecord, normalizeAuditRecord } from './schema.js';
import { maskRecord } from './redact.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const FILE_RE = /^audit-(\d{4})-(\d{2})(?:\.p(\d{1,3}))?\.jsonl$/;

/** `YYYY-MM`（UTC）。文件名、查询与清理都用它，避免本地时区把月底切成两个月。 */
export function monthOf(date) {
  const value = date instanceof Date ? date : new Date(date);
  const year = value.getUTCFullYear();
  const month = String(value.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function monthStart(month) {
  return new Date(`${month}-01T00:00:00.000Z`);
}

/** 该月最后一毫秒。用于「整月是否整体早于保留线」的判断。 */
function monthEnd(month) {
  const start = monthStart(month);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1) - 1);
}

function parseFile(name) {
  const match = FILE_RE.exec(name);
  if (!match) return null;
  return {
    name,
    month: `${match[1]}-${match[2]}`,
    part: match[3] ? Number(match[3]) : 1,
  };
}

export class AuditLog {
  constructor(
    dir,
    {
      retentionDays = 30,
      maxFileBytes = MAX_FILE_BYTES,
      maxTotalBytes = MAX_TOTAL_BYTES,
      now = () => new Date(),
      home = '',
      roots = [],
      // 运行期清理：长驻进程不重启时，保留期与总量闸不能只在启动时跑一次。
      pruneEveryWrites = 500,
      pruneEveryMs = 10 * 60 * 1000,
    } = {},
  ) {
    this.dir = dir;
    this.retentionDays = clampInt(retentionDays, 0, 3650, 30);
    this.maxFileBytes = clampInt(maxFileBytes, 1024, 256 * 1024 * 1024, MAX_FILE_BYTES);
    this.maxTotalBytes = clampInt(maxTotalBytes, 2048, 1024 * 1024 * 1024, MAX_TOTAL_BYTES);
    this.lastError = '';
    this.warnings = [];
    this.writable = true;
    this.now = now;
    this.home = home;
    this.roots = roots;
    // 本月已写条数。构造时懒统计一次，之后自增。
    // 注意：多进程同时写同一个目录时 `n` 会重复——它只用于同文件内的稳定 tie-break，
    // 排序与去重一律以 `at` + 文件名 + 行号为准。
    this.counters = new Map();
    // 运行期清理的节流计数：每 N 次写入或每 T 毫秒清一次。
    this.pruneEveryWrites = clampInt(pruneEveryWrites, 1, 100000, 500);
    this.pruneEveryMs = clampInt(pruneEveryMs, 1000, 24 * 60 * 60 * 1000, 10 * 60 * 1000);
    this.writesSincePrune = 0;
    this.lastPruneAt = this.now().getTime();
    // 当前写入目标（当月文件 + 已用字节）。工具调用是高频写入，每次 append
    // 都 readdir + sort + stat 会把事件循环同步占住；这里只在换月/换分片时刷新。
    this.targetCache = null;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      statSync(dir);
    } catch (error) {
      this.writable = false;
      this.lastError = String(error?.message || error);
    }
  }

  #files() {
    if (!this.writable && !existsSync(this.dir)) return [];
    let names = [];
    try {
      names = readdirSync(this.dir).filter((name) => FILE_RE.test(name));
    } catch (error) {
      this.lastError = String(error?.message || error);
      return [];
    }
    return names
      .map(parseFile)
      .filter(Boolean)
      .sort((a, b) => (a.month === b.month ? a.part - b.part : a.month.localeCompare(b.month)));
  }

  /** 统计某月已写条数。只数换行，不解析 JSON：坏行也算一条，序号才不会回头。 */
  #countOf(month) {
    if (this.counters.has(month)) return this.counters.get(month);
    let total = 0;
    for (const file of this.#files()) {
      if (file.month !== month) continue;
      try {
        // 别人的进程可以直接往文件里追加。超过我们自己的分片上限就不再整份
        // 读进来数行——`n` 只是同文件内的 tie-break，不值得为它冒内存风险。
        if (statSync(path.join(this.dir, file.name)).size > this.maxFileBytes * 2) {
          // 放进 warnings 而不是 lastError：后者会在下一次成功写入时被清空，
          // 这条提示会 100% 看不见。
          this.warnings = [...(this.warnings || []), '审计文件超出预期大小，序号计数跳过'].slice(-8);
          continue;
        }
        const text = readFileSync(path.join(this.dir, file.name), 'utf8');
        total += text.split('\n').filter(Boolean).length;
      } catch {
        // 读不到就按 0 算：序号可能重复，但不会让写入失败。
      }
    }
    this.counters.set(month, total);
    return total;
  }

  /**
   * 当前该写哪个分片：当月最后一个文件，写满就开下一个。
   * 返回文件与**写入前的字节数**，调用方据此在内存里累加，不必每条都 stat。
   */
  #pickFile(month, lineLength) {
    const parts = this.#files().filter((file) => file.month === month);
    if (!parts.length) return { name: `audit-${month}.jsonl`, size: 0 };
    const last = parts[parts.length - 1];
    const full = path.join(this.dir, last.name);
    let size = 0;
    try {
      size = statSync(full).size;
    } catch {
      size = 0;
    }
    if (size > 0 && size + lineLength + 1 > this.maxFileBytes) {
      return { name: `audit-${month}.p${last.part + 1}.jsonl`, size: 0 };
    }
    return { name: last.name, size };
  }

  /** 取写入目标；命中缓存时不碰文件系统。 */
  #target(month, lineBytes) {
    const cache = this.targetCache;
    const wouldExceed = cache && cache.size > 0 && cache.size + lineBytes + 1 > this.maxFileBytes;
    if (cache && cache.month === month && !wouldExceed) return cache.name;
    // 缓存说「快满了」时以磁盘实际大小为准：别的进程可能也在追加，
    // 只信内存计数会让文件越过上限（而读侧有 16 MB 的整份读取上限）。
    if (cache && cache.month === month && wouldExceed) {
      let actual = 0;
      try {
        actual = statSync(path.join(this.dir, cache.name)).size;
      } catch {
        actual = 0;
      }
      if (actual > 0 && actual + lineBytes + 1 <= this.maxFileBytes) {
        this.targetCache = { month, name: cache.name, size: actual };
        return cache.name;
      }
    }
    const picked = this.#pickFile(month, lineBytes);
    this.targetCache = { month, name: picked.name, size: picked.size };
    return picked.name;
  }

  /**
   * 追加一条。返回 `{ok,file,n}` 或 `{ok:false,error}`。
   *
   * 绝不抛异常：审计是旁路，写不进去不能把正在跑的任务一起拖垮。
   * 失败原因留在 `lastError` 与 `status()` 里，让「审计坏了」本身是可发现的。
   */
  append(raw) {
    const record = normalizeAuditRecord(raw, { now: this.now });
    if (!record) return { ok: false, error: '审计记录不合法（type/event 缺失或形状不对）' };

    const now = this.now();
    const month = monthOf(now);
    const n = this.#countOf(month) + 1;
    const masked = maskRecord(record, { home: this.home, roots: this.roots });
    const line = encodeAuditRecord({ ...masked, n });
    if (!line) {
      this.lastError = '单条记录超过长度上限，已丢弃';
      return { ok: false, error: this.lastError };
    }

    const name = this.#target(month, Buffer.byteLength(line) + 1);
    const file = path.join(this.dir, name);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // 目录与文件都不能是链接：同用户进程把 `audit-*.jsonl` 换成指向
      // 别的文件的链接，append 就会以 icolink 的身份往那里追加——审计
      // 既能被静默关掉（→ /dev/null），也能被用来污染别的文件。
      const dirInfo = lstatSync(this.dir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new Error('审计目录被替换为链接或非目录');
      }
      // lstat 与 write 之间仍有窗口：POSIX 用 O_NOFOLLOW，但 Windows 上这个
      // 常量不存在，所以**打开之后再复核一次**（注释以前承诺过、代码里没有）：
      // 符号链接、多链接（硬链接到别的文件）、realpath 跑出审计目录都拒绝写入。
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | noFollow;
      const fd = openSync(file, flags, 0o600);
      try {
        const opened = fstatSync(fd);
        const listed = lstatSync(file);
        if (listed.isSymbolicLink()) throw new Error('审计文件被替换为符号链接');
        if (opened.nlink > 1) throw new Error('审计文件是多链接（可能指向别处）');
        const realDir = realpathSync.native(this.dir);
        const realFile = realpathSync.native(file);
        if (realDir !== path.dirname(realFile)) throw new Error('审计文件不在审计目录内');
        writeSync(fd, `${line}\n`);
      } finally {
        closeSync(fd);
      }
      this.counters.set(month, n);
      // 缓存里的字节数必须跟着走，否则分片永远不会轮转。
      // 按 UTF-8 字节累计：中文每条 3 字节，用字符数会少算，文件越过读侧上限
      // 之后整月记录会被判成「整份不可读」。
      if (this.targetCache && this.targetCache.name === name) {
        this.targetCache.size += Buffer.byteLength(line) + 1;
      }
      this.writable = true;
      // 成功一次就把上次的错误清掉：否则瞬时失败的原因会永久挂在 status 上，
      // 运维学会忽略它，等于「审计坏了」永远不可见。
      // 但序号统计的提示放在 warnings 里，不能被这里顺手抹掉。
      this.lastError = '';
      // 运行期清理：只在成功写入后尝试，失败也不影响这条记录。
      this.writesSincePrune += 1;
      const elapsed = now.getTime() - this.lastPruneAt;
      if (this.writesSincePrune >= this.pruneEveryWrites || elapsed >= this.pruneEveryMs) {
        this.writesSincePrune = 0;
        this.lastPruneAt = now.getTime();
        try {
          this.prune();
        } catch {
          /* 清理失败留到下次；写盘本身已经成功 */
        }
      }
      return { ok: true, file: name, n };
    } catch (error) {
      this.writable = false;
      this.lastError = String(error?.message || error);
      return { ok: false, error: this.lastError };
    }
  }

  /**
   * 文件首/末条记录的 `at`（有界读，只取边缘 256 KB）。
   *
   * `oldestAt/newestAt` 以前取「月首零点」，界面会把「覆盖到本月 9 号」
   * 显示成「覆盖到本月 1 号」——状态字段在撒谎。取不到就回落到月首。
   */
  #edgeAt(name, fromStart) {
    const full = path.join(this.dir, name);
    let text = '';
    try {
      const size = statSync(full).size;
      const length = Math.min(size, 256 * 1024);
      const fd = openSync(full, 'r');
      try {
        const buf = Buffer.alloc(length);
        const position = fromStart ? 0 : Math.max(0, size - length);
        const read = readSync(fd, buf, 0, length, position);
        text = buf.subarray(0, read).toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return '';
    }
    const lines = text.split('\n').filter((line) => line.trim());
    if (!lines.length) return '';
    // 崩溃可能留下半行：从边缘往里找**能解析出 at** 的记录，而不是拿到半截
    // JSON 就回落到「月首零点」。取多条里的极值：文件首行不一定是最小 at
    // （跨月写入时事件时间可能早于文件名月份），末日文件同理取最大。
    const ordered = fromStart ? lines : [...lines].reverse();
    const values = [];
    for (const pick of ordered.slice(0, 100)) {
      try {
        const record = JSON.parse(pick);
        if (typeof record?.at === 'string' && record.at) values.push(record.at);
      } catch {
        /* 这一行坏了，继续往里找 */
      }
    }
    if (!values.length) return '';
    return fromStart
      ? values.reduce((min, item) => (item < min ? item : min))
      : values.reduce((max, item) => (item > max ? item : max));
  }

  /**
   * 清理。只删整个文件，绝不重写。
   * - `days=0`：不按时间删（永久保留）。
   * - 当月文件永不删：正在写的文件被删掉，序号会从 1 重来。
   * - 总字节超闸时从最旧的文件删起，同样跳过当月。
   */
  prune({ days = this.retentionDays, dryRun = false } = {}) {
    const now = this.now();
    const current = monthOf(now);
    const keepDays = clampInt(days, 0, 3650, this.retentionDays);
    const cutoff = keepDays > 0 ? new Date(now.getTime() - keepDays * DAY_MS) : null;
    const removed = [];

    const files = this.#files();
    const sizes = new Map();
    let total = 0;
    for (const file of files) {
      try {
        const size = statSync(path.join(this.dir, file.name)).size;
        sizes.set(file.name, size);
        total += size;
      } catch {
        sizes.set(file.name, 0);
      }
    }

    const drop = (file) => {
      if (dryRun) {
        removed.push(file.name);
        total -= sizes.get(file.name) || 0;
        return;
      }
      try {
        rmSync(path.join(this.dir, file.name), { force: true });
        removed.push(file.name);
        total -= sizes.get(file.name) || 0;
      } catch (error) {
        // 删不掉（被占用 / 权限）留到下次，不中断其它文件的清理。
        this.lastError = String(error?.message || error);
      }
    };

    if (cutoff) {
      for (const file of files) {
        if (file.month === current) continue;
        if (monthEnd(file.month) < cutoff) drop(file);
      }
    }

    if (total > this.maxTotalBytes) {
      for (const file of this.#files()) {
        if (total <= this.maxTotalBytes) break;
        if (file.month === current) continue;
        drop(file);
      }
    }

    const left = this.#files();
    // 删过文件之后，缓存里的目标可能已经被删掉（例如整月被清理）。
    this.targetCache = null;
    return {
      removed,
      bytes: left.reduce((sum, file) => {
        try {
          return sum + statSync(path.join(this.dir, file.name)).size;
        } catch {
          return sum;
        }
      }, 0),
      oldestAt: (() => {
        const at = left.length
          ? this.#edgeAt(left[0].name, true) || monthStart(left[0].month).toISOString()
          : '';
        return at;
      })(),
      newestAt: (() => {
        if (!left.length) return '';
        const edge = this.#edgeAt(left[left.length - 1].name, false);
        const oldest = this.#edgeAt(left[0].name, true);
        const candidate = edge || monthStart(left[left.length - 1].month).toISOString();
        // 末行为半截/空分片时不要输出「覆盖到 1 号」这种早于起点的值。
        return oldest && candidate < oldest ? oldest : candidate;
      })(),
    };
  }

  status() {
    const files = this.#files();
    let bytes = 0;
    for (const file of files) {
      try {
        bytes += statSync(path.join(this.dir, file.name)).size;
      } catch {
        // 统计失败不影响状态可读性。
      }
    }
    return {
      dir: this.dir,
      writable: this.writable,
      files: files.length,
      fileNames: files.map((file) => file.name),
      bytes,
      retentionDays: this.retentionDays,
      oldestAt: files.length
        ? this.#edgeAt(files[0].name, true) || monthStart(files[0].month).toISOString()
        : '',
      newestAt: (() => {
        if (!files.length) return '';
        const edge = this.#edgeAt(files[files.length - 1].name, false);
        const oldest = this.#edgeAt(files[0].name, true);
        const candidate = edge || monthStart(files[files.length - 1].month).toISOString();
        return oldest && candidate < oldest ? oldest : candidate;
      })(),
      lastError: this.lastError,
      warnings: [...(this.warnings || [])],
    };
  }
}
