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
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync,
} from 'node:fs';
import path from 'node:path';

import { clampInt } from '../util.js';
import { encodeAuditRecord, normalizeAuditRecord } from './schema.js';
import { maskPath } from './redact.js';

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

/**
 * 路径掩码（`maskPath`）在这里真正生效。
 *
 * 为什么放在写入前而不是各个调用方：`detail` 的字段是会长的，靠每个写点
 * 自己记得掩码，早晚漏一个。统一入口只认「看起来像绝对路径的字符串」，
 * 对 `RUNNING` 这种值原样返回，没有副作用。
 */
function maskRecord(record, { home, roots }) {
  if (!home && !(roots && roots.length)) return record;
  const out = { ...record };
  if (out.scope) {
    const scope = { ...out.scope };
    for (const [key, value] of Object.entries(scope)) {
      if (typeof value === 'string') scope[key] = maskPath(value, { home, roots });
    }
    out.scope = scope;
  }
  if (out.detail) {
    const detail = {};
    for (const [key, value] of Object.entries(out.detail)) {
      detail[key] = typeof value === 'string' ? maskPath(value, { home, roots }) : value;
    }
    out.detail = detail;
  }
  return out;
}

export class AuditLog {
  constructor(dir, {
    retentionDays = 30,
    maxFileBytes = MAX_FILE_BYTES,
    maxTotalBytes = MAX_TOTAL_BYTES,
    now = () => new Date(),
    home = '',
    roots = [],
  } = {}) {
    this.dir = dir;
    this.retentionDays = clampInt(retentionDays, 0, 3650, 30);
    this.maxFileBytes = clampInt(maxFileBytes, 1024, 256 * 1024 * 1024, MAX_FILE_BYTES);
    this.maxTotalBytes = clampInt(maxTotalBytes, 2048, 1024 * 1024 * 1024, MAX_TOTAL_BYTES);
    this.lastError = '';
    this.writable = true;
    this.now = now;
    this.home = home;
    this.roots = roots;
    // 本月已写条数。构造时懒统计一次，之后自增。
    // 注意：多进程同时写同一个目录时 `n` 会重复——它只用于同文件内的稳定 tie-break，
    // 排序与去重一律以 `at` + 文件名 + 行号为准。
    this.counters = new Map();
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
        const text = readFileSync(path.join(this.dir, file.name), 'utf8');
        total += text.split('\n').filter(Boolean).length;
      } catch {
        // 读不到就按 0 算：序号可能重复，但不会让写入失败。
      }
    }
    this.counters.set(month, total);
    return total;
  }

  /** 当前该写哪个分片：当月最后一个文件，写满就开下一个。 */
  #targetFile(month, lineLength) {
    const parts = this.#files().filter((file) => file.month === month);
    if (!parts.length) return `audit-${month}.jsonl`;
    const last = parts[parts.length - 1];
    const full = path.join(this.dir, last.name);
    let size = 0;
    try {
      size = statSync(full).size;
    } catch {
      size = 0;
    }
    if (size > 0 && size + lineLength + 1 > this.maxFileBytes) {
      return `audit-${month}.p${last.part + 1}.jsonl`;
    }
    return last.name;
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

    const name = this.#targetFile(month, line.length);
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
      try {
        if (lstatSync(file).isSymbolicLink()) throw new Error('审计文件被替换为符号链接');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      appendFileSync(file, `${line}\n`, { mode: 0o600 });
      this.counters.set(month, n);
      this.writable = true;
      return { ok: true, file: name, n };
    } catch (error) {
      this.writable = false;
      this.lastError = String(error?.message || error);
      return { ok: false, error: this.lastError };
    }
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
    return {
      removed,
      bytes: left.reduce((sum, file) => {
        try {
          return sum + statSync(path.join(this.dir, file.name)).size;
        } catch {
          return sum;
        }
      }, 0),
      oldestAt: left.length ? monthStart(left[0].month).toISOString() : '',
      newestAt: left.length ? monthStart(left[left.length - 1].month).toISOString() : '',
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
      oldestAt: files.length ? monthStart(files[0].month).toISOString() : '',
      newestAt: files.length ? monthStart(files[files.length - 1].month).toISOString() : '',
      lastError: this.lastError,
    };
  }
}
