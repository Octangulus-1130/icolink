/**
 * 事件窗口按需落盘（C3）。
 *
 * 默认关闭：关闭时绝不创建任何事件文件，Store 内存窗口与旧版行为逐字兼容。
 * 开启后每行写一条经 `publicEvent` 规范化的事件到 `<runsDir>/events/<runId>.jsonl`，
 * 只含状态字段（不写 prompt/输出/argv/环境变量），严格受条数与字节上限约束。
 * 文件/目录权限与链接拒绝走 lstat + realpath + fstat 复核，失败 fail-closed：
 * 只记错误、跳过落盘，绝不阻断运行状态机。
 */

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { publicEvent } from './store/public-shape.js';

export const EVENTS_PERSIST_DEFAULT = Object.freeze({
  persist: 'off',
  maxEventsPerRun: 5000,
  maxBytesPerRun: 2 * 1024 * 1024,
});
export const EVENTS_MAX_EVENTS_MIN = 200;
export const EVENTS_MAX_EVENTS_MAX = 20_000;
export const EVENTS_MAX_BYTES_MIN = 256 * 1024;
export const EVENTS_MAX_BYTES_MAX = 8 * 1024 * 1024;

export const EVENT_RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const EVENT_FILE_RE = /^(run_[A-Za-z0-9_-]{4,40})\.jsonl$/;
const MAX_EVENT_LINE_CHARS = 128 * 1024;
const MAX_EVENT_READ_BYTES = EVENTS_MAX_BYTES_MAX + 64 * 1024;
const MARKER_RESERVE_BYTES = 200;
const READ_CHUNK_BYTES = 64 * 1024;
const FLUSH_DELAY_MS = 30;

function parseClampedInt(value, min, max, fallback) {
  let number = NaN;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) number = Number(value.trim());
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

/** 设置层严格清洗：只认 `on`/`off`，条数夹 200..20000、字节夹 256KB..8MB，非法回落默认。 */
export function sanitizeEventsSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    persist: source.persist === 'on' ? 'on' : 'off',
    maxEventsPerRun: parseClampedInt(
      source.maxEventsPerRun,
      EVENTS_MAX_EVENTS_MIN,
      EVENTS_MAX_EVENTS_MAX,
      EVENTS_PERSIST_DEFAULT.maxEventsPerRun,
    ),
    maxBytesPerRun: parseClampedInt(
      source.maxBytesPerRun,
      EVENTS_MAX_BYTES_MIN,
      EVENTS_MAX_BYTES_MAX,
      EVENTS_PERSIST_DEFAULT.maxBytesPerRun,
    ),
  };
}

/** 单 run 是否生效：显式 true/false 优先；未设置（null）跟随全局设置。 */
export function eventsEnabledForRun(run, settings) {
  if (run?.persistEvents === true) return true;
  if (run?.persistEvents === false) return false;
  return settings?.persist === 'on';
}

function normPath(value) {
  const text = path.resolve(String(value || ''));
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

/** 事件文件路径：只接受 RUN_ID_RE 白名单，纯推导不接受任意路径。 */
export function eventPathOf(runsDir, runId) {
  if (typeof runsDir !== 'string' || !runsDir) throw new Error('缺少运行数据目录');
  if (!EVENT_RUN_ID_RE.test(String(runId || ''))) throw new Error('非法的运行 id');
  return path.join(runsDir, 'events', `${runId}.jsonl`);
}

function inspectEventsPath(runsDir, runId) {
  const file = eventPathOf(runsDir, runId);
  const dir = path.dirname(file);
  const base = path.resolve(runsDir);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, exists: false, available: false, reason: 'missing' };
    return { file, exists: false, available: false, reason: 'unreadable' };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { file, exists: true, available: false, reason: 'unsafe_dir' };
  }
  try {
    const baseStat = lstatSync(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return { file, exists: true, available: false, reason: 'unsafe_dir' };
    }
    const realDir = realpathSync.native(dir);
    const expectedDir = path.join(realpathSync.native(base), 'events');
    if (normPath(realDir) !== normPath(expectedDir)) {
      return { file, exists: true, available: false, reason: 'unsafe_dir' };
    }
  } catch {
    return { file, exists: true, available: false, reason: 'unsafe_dir' };
  }
  let fileStat;
  try {
    fileStat = lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, exists: false, available: false, reason: 'missing' };
    return { file, exists: true, available: false, reason: 'unreadable' };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { file, exists: true, available: false, reason: 'unsafe_file' };
  }
  try {
    const realFile = realpathSync.native(file);
    const expectedFile = path.join(realpathSync.native(dir), `${runId}.jsonl`);
    if (normPath(realFile) !== normPath(expectedFile)) {
      return { file, exists: true, available: false, reason: 'unsafe_file' };
    }
  } catch {
    return { file, exists: true, available: false, reason: 'unsafe_file' };
  }
  return { file, exists: true, available: true, size: fileStat.size };
}

function ensureEventsDir(runsDir, runId) {
  const file = eventPathOf(runsDir, runId);
  const dir = path.dirname(file);
  const base = path.resolve(runsDir);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error('事件目录不可用');
  }
  const baseStat = lstatSync(base);
  const dirStat = lstatSync(dir);
  if (
    baseStat.isSymbolicLink() ||
    !baseStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    !dirStat.isDirectory()
  ) {
    throw new Error('事件目录不安全');
  }
  const realDir = realpathSync.native(dir);
  const expectedDir = path.join(realpathSync.native(base), 'events');
  if (normPath(realDir) !== normPath(expectedDir)) throw new Error('事件目录被重定向');
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* 权限收紧失败不覆盖已有的更强权限 */
    }
  }
  return { file, dir, realDir };
}

function assertRegularFile(file, realDir) {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('事件文件不是普通文件');
  const realFile = realpathSync.native(file);
  const expected = path.join(realDir, path.basename(file));
  if (normPath(realFile) !== normPath(expected)) throw new Error('事件文件被重定向');
  return stat;
}

function openAppendSecure(runsDir, runId) {
  const { file, realDir } = ensureEventsDir(runsDir, runId);
  let existed = false;
  try {
    assertRegularFile(file, realDir);
    existed = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0);
  const fd = openSync(file, flags, 0o600);
  try {
    const fstat = fstatSync(fd);
    if (!fstat.isFile()) throw new Error('事件文件不是普通文件');
    const lstat = assertRegularFile(file, realDir);
    if (lstat.ino && fstat.ino && lstat.ino !== fstat.ino) throw new Error('事件文件被替换');
    if (process.platform !== 'win32') {
      try {
        fchmodSync(fd, 0o600);
      } catch {
        /* 权限收紧失败不阻断写入 */
      }
    }
    return { fd, existed, size: fstat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function openReadSecure(file) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('事件文件不是普通文件');
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function processEventLine(state, line, onEvent) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.corruptLines += 1;
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    state.corruptLines += 1;
    return;
  }
  if (parsed._meta === 1) {
    state.metaSeen = true;
    if (parsed.kind === 'truncated') state.truncated = true;
    return;
  }
  const event = publicEvent(parsed);
  if (!event || event.seq <= 0) {
    state.corruptLines += 1;
    return;
  }
  state.count += 1;
  if (!state.firstSeq || event.seq < state.firstSeq) state.firstSeq = event.seq;
  if (event.seq > state.lastSeq) state.lastSeq = event.seq;
  if (onEvent) onEvent(event);
}

function scanEventLines(fd, size, onEvent) {
  const state = {
    count: 0,
    corruptLines: 0,
    firstSeq: 0,
    lastSeq: 0,
    truncated: false,
    metaSeen: false,
  };
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let discardLine = false;
  let offset = 0;
  while (offset < size) {
    const want = Math.min(READ_CHUNK_BYTES, size - offset);
    const read = readSync(fd, buffer, 0, want, offset);
    if (read <= 0) break;
    offset += read;
    pending += decoder.write(buffer.subarray(0, read));
    if (pending.length > MAX_EVENT_LINE_CHARS) {
      const cut = pending.indexOf('\n');
      pending = cut >= 0 ? pending.slice(cut + 1) : '';
      if (cut < 0) discardLine = true;
      else discardLine = false;
      state.corruptLines += 1;
      if (!pending) continue;
    }
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (discardLine) {
        discardLine = false;
      } else if (line.length > MAX_EVENT_LINE_CHARS) {
        state.corruptLines += 1;
      } else {
        processEventLine(state, line, onEvent);
      }
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.end();
  if (pending.trim() && !discardLine) {
    if (pending.length > MAX_EVENT_LINE_CHARS) state.corruptLines += 1;
    else processEventLine(state, pending, onEvent);
  }
  return state;
}

/**
 * 有界扫描事件文件：不把整份文件读进内存，只逐行回调；返回截断与首尾 seq 摘要。
 * 缺失返回 exists:false；链接/非普通文件/损坏/超限返回 available:false + reason。
 */
export function scanEventFile(storage, runId, { onEvent = null } = {}) {
  const runsDir = typeof storage?.runsDir === 'string' ? storage.runsDir : '';
  if (!runsDir) {
    return {
      exists: false,
      available: false,
      reason: 'missing',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: 0,
    };
  }
  let info;
  try {
    info = inspectEventsPath(runsDir, runId);
  } catch {
    return {
      exists: false,
      available: false,
      reason: 'invalid',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: 0,
    };
  }
  if (!info.exists) {
    return {
      exists: false,
      available: false,
      reason: info.reason || 'missing',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: 0,
    };
  }
  if (!info.available) {
    return {
      exists: true,
      available: false,
      reason: info.reason || 'unsafe_file',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: 0,
    };
  }
  if (info.size > MAX_EVENT_READ_BYTES) {
    return {
      exists: true,
      available: false,
      reason: 'too_large',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: info.size,
    };
  }
  let opened;
  try {
    opened = openReadSecure(info.file);
  } catch {
    return {
      exists: true,
      available: false,
      reason: 'unsafe_file',
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      count: 0,
      corruptLines: 0,
      metaSeen: false,
      bytes: 0,
    };
  }
  let state;
  try {
    state = scanEventLines(opened.fd, opened.size, onEvent);
  } catch {
    state = { count: 0, corruptLines: 1, firstSeq: 0, lastSeq: 0, truncated: false, metaSeen: false };
  } finally {
    try {
      closeSync(opened.fd);
    } catch {
      /* ignore */
    }
  }
  const corrupt = state.count === 0 && state.corruptLines > 0;
  return {
    exists: true,
    available: !corrupt,
    reason: corrupt ? 'corrupt' : '',
    truncated: state.truncated,
    firstSeq: state.firstSeq,
    lastSeq: state.lastSeq,
    count: state.count,
    corruptLines: state.corruptLines,
    metaSeen: state.metaSeen,
    bytes: info.size,
  };
}

function appendEventLines(runsDir, runId, content) {
  const opened = openAppendSecure(runsDir, runId);
  const data = Buffer.from(content, 'utf8');
  try {
    let written = 0;
    while (written < data.length) {
      written += writeSync(opened.fd, data, written, data.length - written);
    }
  } finally {
    try {
      closeSync(opened.fd);
    } catch {
      /* ignore */
    }
  }
}

/** 只删除合法命名、普通文件、位于真实 events 目录内的事件文件；链接/目录/失败一律拒绝。 */
export function removeEventFile(runsDir, runId) {
  let file;
  try {
    file = eventPathOf(runsDir, runId);
  } catch {
    return false;
  }
  const dir = path.dirname(file);
  const base = path.resolve(runsDir);
  try {
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch (error) {
      // 从未开启过落盘时 events 目录不存在：没有可删的文件，算清理成功。
      return error?.code === 'ENOENT';
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const baseStat = lstatSync(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return false;
    const realDir = realpathSync.native(dir);
    const expectedDir = path.join(realpathSync.native(base), 'events');
    if (normPath(realDir) !== normPath(expectedDir)) return false;
    let fileStat;
    try {
      fileStat = lstatSync(file);
    } catch (error) {
      return error?.code === 'ENOENT';
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    const realFile = realpathSync.native(file);
    if (normPath(realFile) !== normPath(path.join(realDir, `${runId}.jsonl`))) return false;
    rmSync(file, { force: true });
    return !existsSync(file);
  } catch {
    return false;
  }
}

/**
 * 每 run 一个有界缓冲写入器：`enqueue` 只做内存排队，短定时器/flush 才真正追加。
 * 只写 `publicEvent` 规范化结果；达到条数/字节上限后追加一次截断标记并停止。
 */
export class EventSpillWriter {
  constructor({ runsDir, runId, limits, now = () => new Date().toISOString() }) {
    this.runsDir = runsDir;
    this.runId = runId;
    this.limits = sanitizeEventsSettings(limits);
    this.now = now;
    this.initialized = false;
    this.seen = new Set();
    this.buffer = [];
    this.eventCount = 0;
    this.bytesUsed = 0;
    this.firstSeq = 0;
    this.lastSeq = 0;
    this.truncated = false;
    this.markerQueued = false;
    this.headerNeeded = false;
    this.headerLine = '';
    this.error = '';
    this.closed = false;
  }

  init() {
    if (this.initialized) return this;
    if (!EVENT_RUN_ID_RE.test(String(this.runId || ''))) throw new Error('非法的运行 id');
    const info = scanEventFile({ runsDir: this.runsDir }, this.runId, {
      onEvent: (event) => this.seen.add(event.seq),
    });
    if (info.exists && !info.available) throw new Error(`事件文件不可用：${info.reason || 'corrupt'}`);
    if (info.available) {
      this.eventCount = info.count;
      this.firstSeq = info.firstSeq;
      this.lastSeq = info.lastSeq;
      this.truncated = info.truncated;
      this.bytesUsed = info.bytes;
      this.headerNeeded = info.bytes === 0 && !info.metaSeen;
    } else {
      this.headerNeeded = true;
    }
    if (this.headerNeeded) {
      this.headerLine = `${JSON.stringify({
        _meta: 1,
        schema: 1,
        runId: this.runId,
        createdAt: this.now(),
      })}\n`;
      this.bytesUsed += Buffer.byteLength(this.headerLine, 'utf8');
    }
    this.initialized = true;
    return this;
  }

  #markTruncated() {
    if (this.truncated) return;
    this.truncated = true;
    if (this.markerQueued) return;
    this.markerQueued = true;
    const marker = `${JSON.stringify({ _meta: 1, schema: 1, kind: 'truncated', at: this.now() })}\n`;
    const bytes = Buffer.byteLength(marker, 'utf8');
    if (this.bytesUsed + bytes <= this.limits.maxBytesPerRun) {
      this.buffer.push(marker);
      this.bytesUsed += bytes;
    }
  }

  enqueue(event) {
    if (!this.initialized) this.init();
    if (this.closed || this.error || this.truncated) return false;
    const item = publicEvent(event);
    if (!item || item.seq <= 0 || this.seen.has(item.seq)) return false;
    const line = `${JSON.stringify(item)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const byteBudget = Math.max(0, this.limits.maxBytesPerRun - MARKER_RESERVE_BYTES);
    if (this.eventCount >= this.limits.maxEventsPerRun || this.bytesUsed + lineBytes > byteBudget) {
      this.#markTruncated();
      return false;
    }
    this.buffer.push(line);
    this.bytesUsed += lineBytes;
    this.eventCount += 1;
    this.seen.add(item.seq);
    if (!this.firstSeq || item.seq < this.firstSeq) this.firstSeq = item.seq;
    if (item.seq > this.lastSeq) this.lastSeq = item.seq;
    return true;
  }

  enqueueMany(events) {
    const list = (Array.isArray(events) ? events : [])
      .filter((event) => event && typeof event === 'object')
      .slice()
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    for (const event of list) this.enqueue(event);
    return this;
  }

  flush() {
    if (!this.initialized) this.init();
    if (this.error) return false;
    if (!this.buffer.length) return true;
    const chunk = `${this.headerNeeded ? this.headerLine : ''}${this.buffer.join('')}`;
    try {
      appendEventLines(this.runsDir, this.runId, chunk);
    } catch (error) {
      this.error = String(error?.message || error);
      this.buffer = [];
      throw error;
    }
    this.buffer = [];
    this.headerNeeded = false;
    return true;
  }

  close() {
    if (this.closed) return;
    try {
      this.flush();
    } catch {
      /* fail-closed：写入失败只记在 this.error，不阻断调用方 */
    }
    this.closed = true;
  }
}

export const EVENT_FLUSH_INTERVAL_MS = FLUSH_DELAY_MS;

function normalizeMemoryEvents(events) {
  const map = new Map();
  for (const raw of Array.isArray(events) ? events : []) {
    const event = publicEvent(raw);
    if (event && event.seq > 0) map.set(event.seq, event);
  }
  return [...map.values()].sort((a, b) => a.seq - b.seq);
}

function keepCandidate(list, max, event, keepSmallest) {
  const existing = list.findIndex((item) => item.seq === event.seq);
  if (existing >= 0) {
    list[existing] = event;
    return;
  }
  if (list.length < max) {
    list.push(event);
    return;
  }
  let worst = 0;
  for (let i = 1; i < list.length; i += 1) {
    if (keepSmallest ? list[i].seq > list[worst].seq : list[i].seq < list[worst].seq) worst = i;
  }
  if (keepSmallest ? event.seq < list[worst].seq : event.seq > list[worst].seq) list[worst] = event;
}

function buildSpillMeta(disk, memory, includeMemory) {
  if (!disk || !disk.exists) return null;
  if (disk.available) {
    let earliest = disk.firstSeq > 0 ? disk.firstSeq : Infinity;
    if (includeMemory && memory.length) earliest = Math.min(earliest, memory[0].seq);
    return {
      persisted: true,
      spill: {
        available: true,
        truncated: disk.truncated === true,
        firstSeq: disk.firstSeq || 0,
        lastSeq: disk.lastSeq || 0,
      },
      earliestSeq: Number.isFinite(earliest) ? earliest : 0,
    };
  }
  return {
    persisted: false,
    spill: {
      available: false,
      truncated: false,
      firstSeq: 0,
      lastSeq: 0,
      reason: disk.reason || 'corrupt',
    },
    earliestSeq: includeMemory && memory.length ? memory[0].seq : 0,
  };
}

function parseAfterCursor(after) {
  const asked = Number(after);
  if (after === null || after === undefined || !Number.isFinite(asked)) return null;
  return Math.trunc(asked);
}

function parseBeforeCursor(before) {
  const asked = Number(before);
  if (before === null || before === undefined || !Number.isFinite(asked)) return null;
  return asked;
}

function considerEvent(candidates, cap, event, cursor) {
  if (cursor.afterMode) {
    if (event.seq <= cursor.after) return;
  } else if (cursor.before !== null && event.seq >= cursor.before) {
    return;
  }
  keepCandidate(candidates, cap + 1, event, cursor.afterMode);
}

function collectCandidates(candidates, cap, list, cursor) {
  for (const event of list) considerEvent(candidates, cap, event, cursor);
}

/**
 * 合并磁盘事件 + 内存当前窗口（按 seq 去重升序），支持 before（向前翻页）或 after（增量）。
 * 仅保留所需的 limit+1 条候选，不把整份事件文件读入内存。
 */
export function queryRunEvents({
  storage = null,
  runId = '',
  memoryEvents = [],
  before = null,
  after = null,
  limit = 50,
  source = 'auto',
} = {}) {
  const parsedAfter = parseAfterCursor(after);
  const cursor = {
    afterMode: parsedAfter !== null,
    after: parsedAfter === null ? 0 : parsedAfter,
    before: parseBeforeCursor(before),
  };
  const parsedLimit = Math.floor(Number(limit));
  const cap = Math.min(200, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50));
  const memory = normalizeMemoryEvents(memoryEvents);
  const candidates = [];
  let disk = null;
  if (source !== 'memory' && storage && typeof storage.runsDir === 'string') {
    disk = scanEventFile(storage, runId, {
      onEvent: (event) => considerEvent(candidates, cap, event, cursor),
    });
  }
  const includeMemory = source !== 'disk' || !(disk && disk.available);
  if (includeMemory) collectCandidates(candidates, cap, memory, cursor);
  candidates.sort((a, b) => a.seq - b.seq);
  const hasMore = candidates.length > cap;
  let events = candidates;
  if (hasMore) events = cursor.afterMode ? candidates.slice(0, cap) : candidates.slice(-cap);
  const meta = buildSpillMeta(disk, memory, includeMemory);
  const fallbackEarliest = includeMemory && memory.length ? memory[0].seq : 0;
  return {
    events,
    hasMore,
    meta,
    disk,
    earliestSeq: meta?.earliestSeq ?? fallbackEarliest,
    firstMatchedSeq: candidates.length ? candidates[0].seq : 0,
    memoryCount: memory.length,
  };
}

export { EVENT_FILE_RE };
