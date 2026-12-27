/**
 * 知识条目的持久化存储（P1-1）。
 *
 * 旧实现只有一个进程内 Map，运行结束或重启就丢，且最多保留 20 次；
 * 这里把每次运行的知识条目写到 `<数据目录>/knowledge/<runId>.json`：
 * - 单运行最多 200 条、单文件读取有硬上限，落盘前统一脱敏；
 * - 默认保留最近 200 次运行（写入时裁剪最旧文件）；
 * - 每条记录带项目 / 工作区 / 话题 / 运行归属，搜索必须显式给范围，
 *   不提供无范围全库查询，避免跨项目静默泄漏；
 * - 路径参数严格白名单，只认 `run_[A-Za-z0-9_-]{4,40}` 文件名。
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';

import { STAGE, VERIFICATION, normalizeHandoffFields } from './knowledge.js';
import { MAX_PROBLEMS, cleanText as baseCleanText, cleanupRelations } from './knowledge-handoff.js';
import { writeJsonDurable } from './storage/session-files.js';
import { redact } from './util.js';

export const KNOWLEDGE_SCHEMA = 1;
export const KNOWLEDGE_KEEP_RUNS = 200;
export const KNOWLEDGE_MAX_ENTRIES_PER_RUN = 200;
export const MAX_KNOWLEDGE_FILE_BYTES = 512 * 1024;
export const MAX_KNOWLEDGE_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_LIMIT = 50;
const MAX_SEARCH_QUERY = 100;

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const RUN_FILE_RE = /^(run_[A-Za-z0-9_-]{4,40})\.json$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const KNOWLEDGE_ID_RE = /^knowledge-\d{1,4}$/;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return redact(value.trim()).slice(0, max);
}

function cleanRawText(value, max) {
  if (typeof value !== 'string') return '';
  return redact(value).slice(0, max);
}

/** 与内存归一同一套白名单清洗，再叠加凭据脱敏。 */
function storeScrub(value, max, options) {
  return redact(baseCleanText(value, max, options))
    .slice(0, max)
    .trim();
}

/** 一条知识条目的白名单投影 + 脱敏（读取与写入共用，旧记录补默认字段）。 */
export function sanitizeKnowledgeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && KNOWLEDGE_ID_RE.test(raw.id) ? raw.id : '';
  if (!id) return null;
  const fields = normalizeHandoffFields({ ...raw, id }, { scrub: storeScrub });
  if (!fields.content) return null;
  return { id, ...fields };
}

function countsOf(entries) {
  let confirmed = 0;
  let disputed = 0;
  let openConflicts = 0;
  for (const entry of entries) {
    if (entry.stage === STAGE.CONFIRMED) confirmed += 1;
    if (entry.verification === VERIFICATION.DISPUTED) disputed += 1;
    if (entry.conflictState === 'open') openConflicts += 1;
  }
  return { total: entries.length, confirmed, disputed, openConflicts };
}

/** 写侧与读侧同一 512 KB 字节上限：超限时裁掉最旧条目，保证落盘后仍可被读回。 */
function trimRecordToBytes(record) {
  const byteLength = () => Buffer.byteLength(JSON.stringify(record, null, 2), 'utf8');
  while (record.entries.length > 1 && byteLength() > MAX_KNOWLEDGE_FILE_BYTES) {
    record.entries.shift();
    record.counts = countsOf(record.entries);
  }
  return byteLength() <= MAX_KNOWLEDGE_FILE_BYTES;
}

/** 一次运行的知识记录清洗（不信任磁盘 JSON）。 */
export function sanitizeKnowledgeRecord(raw, { expectedRunId = '' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId = typeof raw.runId === 'string' && RUN_ID_RE.test(raw.runId) ? raw.runId : '';
  if (!runId) return null;
  if (expectedRunId && runId !== expectedRunId) return null;
  const entries = Array.isArray(raw.entries)
    ? raw.entries
        .slice(0, KNOWLEDGE_MAX_ENTRIES_PER_RUN)
        .map((entry) => sanitizeKnowledgeEntry(entry))
        .filter(Boolean)
    : [];
  // 记录级关系清洗：去越界/自引用/成环，显式冲突两端一致（旧记录缺字段已由条目补默认）。
  const byId = new Map();
  for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  cleanupRelations(byId);
  const cleanedEntries = [...byId.values()];
  const problems = Array.isArray(raw.problems)
    ? raw.problems
        .filter((item) => typeof item === 'string')
        .slice(-MAX_PROBLEMS)
        .map((item) => cleanRawText(item, 200))
        .filter(Boolean)
    : [];
  return {
    schema: KNOWLEDGE_SCHEMA,
    runId,
    projectId: typeof raw.projectId === 'string' && PROJECT_ID_RE.test(raw.projectId) ? raw.projectId : '',
    workspace: cleanRawText(raw.workspace, 400),
    threadId: cleanText(raw.threadId, 40) || runId,
    title: cleanText(raw.title, 120),
    mode: cleanText(raw.mode, 20),
    createdAt: cleanText(raw.createdAt, 40),
    updatedAt: cleanText(raw.updatedAt, 40) || cleanText(raw.createdAt, 40),
    entries: cleanedEntries,
    counts: countsOf(cleanedEntries),
    problems,
  };
}

function encodeKnowledgeCursor(item) {
  const payload = { t: item.sortAt, r: item.origin.runId, i: item.id };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeKnowledgeCursor(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.t !== 'string' || parsed.t.length > 40) return null;
  if (typeof parsed.r !== 'string' || !RUN_ID_RE.test(parsed.r)) return null;
  if (typeof parsed.i !== 'string' || !KNOWLEDGE_ID_RE.test(parsed.i)) return null;
  const canonical = Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url');
  if (canonical !== value) return null;
  return { t: parsed.t, r: parsed.r, i: parsed.i };
}

function isBeforeCursor(item, cursor) {
  if (item.sortAt !== cursor.t) return item.sortAt < cursor.t;
  if (item.origin.runId !== cursor.r) return item.origin.runId < cursor.r;
  return item.id < cursor.i;
}

function emptySearch(extra = {}) {
  return { entries: [], nextCursor: null, total: 0, scanned: 0, truncated: false, ...extra };
}

// eslint-disable-next-line complexity -- 检索约束逐项解析默认值，线性校验集中一处。
function buildSearchConstraints(raw) {
  const {
    query = '',
    projectId = '',
    workspace = '',
    runId = '',
    threadId = '',
    type = '',
    kind = '',
    status = '',
    conflict = '',
    stage = '',
    verification = '',
    from = '',
    to = '',
    cursor = '',
    limit = 20,
    projectOwnerOf = null,
  } = raw || {};
  const scoped = Boolean(projectId || workspace || runId || threadId);
  let decodedCursor = null;
  if (cursor) {
    decodedCursor = decodeKnowledgeCursor(cursor);
    if (!decodedCursor) return { badCursor: true };
  }
  return {
    scoped,
    decodedCursor,
    q: typeof query === 'string' ? query.trim().slice(0, MAX_SEARCH_QUERY).toLowerCase() : '',
    projectId,
    projectOwnerOf: typeof projectOwnerOf === 'function' ? projectOwnerOf : null,
    workspace,
    runId,
    threadId,
    type,
    kind,
    status,
    conflict,
    stage,
    verification,
    fromMs: from ? Date.parse(from) : null,
    toMs: to ? Date.parse(to) : null,
    take: Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(Number(limit) || 20))),
  };
}

function recordMatchesScope(record, c) {
  if (c.projectId) {
    const direct = record.projectId === c.projectId;
    // P1-01：旧记录没有 projectId 时，按唯一归属（含归档项目、最长根优先）判断，
    // 不让默认项目或重叠根项目泄漏其它项目的旧知识。
    const legacy =
      !record.projectId &&
      typeof c.projectOwnerOf === 'function' &&
      c.projectOwnerOf(record.workspace) === c.projectId;
    if (!direct && !legacy) return false;
  }
  if (c.workspace && record.workspace !== c.workspace) return false;
  if (c.threadId && (record.threadId || record.runId) !== c.threadId) return false;
  return true;
}

function entryMatches(entry, record, c) {
  if (c.type && entry.type !== c.type) return false;
  if (c.kind && entry.kind !== c.kind) return false;
  if (c.status && entry.status !== c.status) return false;
  if (c.conflict && entry.conflictState !== c.conflict) return false;
  if (c.stage && entry.stage !== c.stage) return false;
  if (c.verification && entry.verification !== c.verification) return false;
  if (c.fromMs != null || c.toMs != null) {
    const at = Date.parse(record.createdAt || entry.createdAt || '');
    if (!Number.isFinite(at)) return false;
    if (c.fromMs != null && at < c.fromMs) return false;
    if (c.toMs != null && at > c.toMs) return false;
  }
  if (!c.q) return true;
  const evidenceRefs = Array.isArray(entry.evidence)
    ? entry.evidence.map((item) => `${item.kind} ${item.ref}`).join('\n')
    : '';
  const hay = [
    entry.content,
    entry.id,
    entry.kind,
    entry.status,
    entry.sourceHarness,
    entry.sourceTask,
    entry.authorRole,
    entry.taskId,
    evidenceRefs,
    record.title,
    record.runId,
  ]
    .join('\n')
    .toLowerCase();
  return hay.includes(c.q);
}

function knowledgeItem(entry, record) {
  return {
    ...entry,
    sortAt: entry.updatedAt || entry.createdAt || record.createdAt || '',
    origin: {
      runId: record.runId,
      threadId: record.threadId || record.runId,
      runTitle: record.title,
      projectId: record.projectId,
      workspace: record.workspace,
      mode: record.mode,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    },
  };
}

function sortKnowledgeItems(a, b) {
  const byTime = String(b.sortAt).localeCompare(String(a.sortAt));
  if (byTime !== 0) return byTime;
  const byRun = b.origin.runId.localeCompare(a.origin.runId);
  return byRun !== 0 ? byRun : b.id.localeCompare(a.id);
}

function readSearchFile(item, budget) {
  let stats;
  try {
    stats = lstatSync(item.file);
  } catch {
    return { skip: true };
  }
  if (!stats.isFile()) return { skip: true };
  if (stats.size > MAX_KNOWLEDGE_FILE_BYTES) return { truncated: true, skip: true };
  if (budget.bytes + stats.size > MAX_KNOWLEDGE_SEARCH_BYTES) return { truncated: true, stop: true };
  budget.bytes += stats.size;
  let raw;
  try {
    raw = JSON.parse(readFileSync(item.file, 'utf8'));
  } catch {
    return { truncated: true, skip: true };
  }
  const record = sanitizeKnowledgeRecord(raw, { expectedRunId: item.id });
  return record ? { record } : { skip: true };
}

export class KnowledgeStore {
  constructor(options = {}) {
    const config = typeof options === 'string' ? { root: options } : options || {};
    const { root, maxRuns = KNOWLEDGE_KEEP_RUNS } = config;
    if (typeof root !== 'string' || !root) throw new Error('KnowledgeStore 需要存储目录');
    this.root = root;
    this.createdAtById = new Map();
    this.maxRuns =
      Number.isFinite(Number(maxRuns)) && Number(maxRuns) >= 1
        ? Math.min(1000, Math.floor(Number(maxRuns)))
        : KNOWLEDGE_KEEP_RUNS;
  }

  fileFor(runId) {
    if (!runId || !RUN_ID_RE.test(String(runId))) throw new Error('非法的运行 id');
    return path.join(this.root, `${runId}.json`);
  }

  /** 读取时也确认根目录是真实目录（非符号链接），失败按不可用处理。 */
  safeRoot() {
    let info = null;
    try {
      info = lstatSync(this.root);
    } catch {
      return '';
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return '';
    try {
      const real = realpathSync.native(this.root);
      const check = lstatSync(real);
      return check.isSymbolicLink() || !check.isDirectory() ? '' : real;
    } catch {
      return '';
    }
  }

  ensureRoot() {
    let info = null;
    try {
      info = lstatSync(this.root);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (info) {
      if (info.isSymbolicLink()) throw new Error('知识目录是符号链接，拒绝写入');
      if (!info.isDirectory()) throw new Error('知识目录不是目录，拒绝写入');
    } else {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
    }
    const real = realpathSync.native(this.root);
    const check = lstatSync(real);
    if (check.isSymbolicLink() || !check.isDirectory()) throw new Error('知识目录不可信');
    return real;
  }

  #readRecord(runId) {
    let file;
    try {
      const root = this.safeRoot();
      if (!root) return null;
      if (!RUN_ID_RE.test(String(runId || ''))) return null;
      file = path.join(root, `${runId}.json`);
    } catch {
      return null;
    }
    let stats;
    try {
      stats = lstatSync(file);
    } catch {
      return null;
    }
    if (!stats.isFile()) return null;
    if (stats.size > MAX_KNOWLEDGE_FILE_BYTES) return null;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      return sanitizeKnowledgeRecord(raw, { expectedRunId: runId });
    } catch {
      return null;
    }
  }

  /**
   * 取一次运行的知识正文（只用于历史搜索匹配，P1-1a）。
   *
   * 与 search 共用同样的文件大小上限与总额预算（budget = { bytes }），
   * 防止一次搜索把所有历史知识文件反复读进内存。
   */
  textForRun(runId, budget = null) {
    if (!RUN_ID_RE.test(String(runId || ''))) return '';
    if (budget?.exhausted) return '';
    const root = this.safeRoot();
    if (!root) return '';
    const file = path.join(root, `${runId}.json`);
    let stats;
    try {
      stats = lstatSync(file);
    } catch {
      return '';
    }
    if (!stats.isFile() || stats.size > MAX_KNOWLEDGE_FILE_BYTES) return '';
    if (budget) {
      if (budget.bytes + stats.size > MAX_KNOWLEDGE_SEARCH_BYTES) {
        budget.exhausted = true;
        return '';
      }
      budget.bytes += stats.size;
    }
    try {
      const record = sanitizeKnowledgeRecord(JSON.parse(readFileSync(file, 'utf8')), {
        expectedRunId: runId,
      });
      if (!record) return '';
      return record.entries.map((entry) => entry.content || '').join('\n');
    } catch {
      return '';
    }
  }

  getRun(runId) {
    return this.#readRecord(runId);
  }

  /** 保存一次运行的知识快照；返回是否写入成功，不因失败抛出到运行流程。 */
  // eslint-disable-next-line complexity -- 落盘前元数据补全、白名单清洗、字节裁剪与链接预检集中一处。
  saveRun(meta = {}, snapshot = {}) {
    const runId = typeof meta?.runId === 'string' ? meta.runId : '';
    if (!runId || !RUN_ID_RE.test(runId)) throw new Error('非法的运行 id');
    const entries = Array.isArray(snapshot)
      ? snapshot
      : Array.isArray(snapshot?.entries)
        ? snapshot.entries
        : [];
    const now = new Date().toISOString();
    const record = sanitizeKnowledgeRecord(
      {
        schema: KNOWLEDGE_SCHEMA,
        runId,
        projectId: typeof meta.projectId === 'string' ? meta.projectId : '',
        workspace: typeof meta.workspace === 'string' ? meta.workspace : '',
        threadId: typeof meta.threadId === 'string' && meta.threadId ? meta.threadId : runId,
        title: typeof meta.title === 'string' ? meta.title : '',
        mode: typeof meta.mode === 'string' ? meta.mode : '',
        createdAt: typeof meta.createdAt === 'string' && meta.createdAt ? meta.createdAt : now,
        updatedAt: now,
        entries: entries.slice(0, KNOWLEDGE_MAX_ENTRIES_PER_RUN),
        problems: Array.isArray(snapshot?.problems) ? snapshot.problems : [],
      },
      { expectedRunId: runId },
    );
    if (!record) return false;
    if (!trimRecordToBytes(record)) return false;
    try {
      this.ensureRoot();
      const file = this.fileFor(runId);
      if (existsSync(file)) {
        const stats = lstatSync(file);
        if (stats.isSymbolicLink() || !stats.isFile()) return false;
      }
      writeJsonDurable(file, record, { mode: 0o600 });
      this.createdAtById.set(runId, record.createdAt);
    } catch {
      return false;
    }
    this.prune();
    return true;
  }

  removeRun(runId) {
    try {
      if (!RUN_ID_RE.test(String(runId || ''))) return false;
      const root = this.safeRoot();
      if (!root) return false;
      rmSync(path.join(root, `${runId}.json`), { force: true });
      this.createdAtById.delete(runId);
      return true;
    } catch {
      return false;
    }
  }

  #files() {
    const root = this.safeRoot();
    if (!root) return [];
    let names = [];
    try {
      names = readdirSync(root);
    } catch {
      return [];
    }
    return names
      .map((name) => RUN_FILE_RE.exec(name))
      .filter(Boolean)
      .map((match) => ({ id: match[1], file: path.join(root, `${match[1]}.json`) }));
  }

  /** 保留策略：按 createdAt 保留最近 maxRuns 个运行知识文件。 */
  prune(keep = this.maxRuns) {
    const limit = Math.max(1, Math.min(1000, Number(keep) || this.maxRuns));
    const files = this.#files();
    if (files.length <= limit) return { removed: [] };
    const rows = files.map((item) => {
      let createdAt = this.createdAtById.get(item.id);
      if (createdAt === undefined) {
        try {
          const stats = lstatSync(item.file);
          if (!stats.isFile() || stats.size > MAX_KNOWLEDGE_FILE_BYTES) createdAt = '';
          else {
            const raw = JSON.parse(readFileSync(item.file, 'utf8'));
            createdAt = typeof raw?.createdAt === 'string' ? raw.createdAt : '';
          }
        } catch {
          createdAt = '';
        }
        this.createdAtById.set(item.id, createdAt);
      }
      return { ...item, createdAt };
    });
    rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    const removed = [];
    for (const row of rows.slice(limit)) {
      try {
        rmSync(row.file, { force: true });
        removed.push(row.id);
        this.createdAtById.delete(row.id);
      } catch {
        /* 单个文件删不掉不影响其余清理 */
      }
    }
    return { removed };
  }

  /**
   * 搜索持久化知识条目。
   *
   * 必须显式给 scope（projectId / workspace / runId / threadId 至少一项）；
   * 无范围返回 scopeRequired，不默认扫全库。范围之间取交集，避免跨项目泄漏。
   */
  search(raw = {}) {
    const c = buildSearchConstraints(raw);
    if (c.badCursor) return emptySearch({ badCursor: true });
    if (!c.scoped) return emptySearch({ scopeRequired: true });
    const matched = [];
    let scanned = 0;
    let truncated = false;
    const budget = { bytes: 0 };
    for (const item of this.#files()) {
      if (c.runId && item.id !== c.runId) continue;
      const read = readSearchFile(item, budget);
      if (read.truncated) truncated = true;
      if (read.stop) break;
      if (read.skip || !read.record) continue;
      scanned += 1;
      if (!recordMatchesScope(read.record, c)) continue;
      for (const entry of read.record.entries) {
        if (entryMatches(entry, read.record, c)) matched.push(knowledgeItem(entry, read.record));
      }
    }
    matched.sort(sortKnowledgeItems);
    const total = matched.length;
    const afterCursor = c.decodedCursor
      ? matched.filter((item) => isBeforeCursor(item, c.decodedCursor))
      : matched;
    const page = afterCursor.slice(0, c.take);
    const last = page[page.length - 1];
    const nextCursor = afterCursor.length > c.take && last ? encodeKnowledgeCursor(last) : null;
    return {
      entries: page.map((item) => {
        const { sortAt: _sortAt, ...entry } = item;
        return entry;
      }),
      nextCursor,
      total,
      scanned,
      truncated,
    };
  }
}
