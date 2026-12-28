import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../util.js';
import { HttpError } from '../security.js';
import { DRAFT_ID_RE, DRAFT_LIMITS, normalizeDraft, newDraftId, newThreadId, newTurnId } from './schema.js';
import { normalizeThread, normalizeTurn } from './sanitize.js';

const LOCK_WAIT_MS = 5000;
const UNKNOWN_STALE_MS = 30_000;
const MAX_HOLD_MS = 600_000;

function lockOwnerAlive(lock) {
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(lock, 'utf8').trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    if (error?.code === 'ESRCH') return false;
    return null;
  }
}

function sleepTick() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

function acquireLock(file, { lockWaitMs, unknownStaleMs, maxHoldMs }) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeFileSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return lock;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = lockOwnerAlive(lock);
      let age = Infinity;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        /* lock released */
      }
      try {
        if (owner === false) unlinkSync(lock);
        else if (owner === null && age > unknownStaleMs) unlinkSync(lock);
        else if (owner === true && age > maxHoldMs) unlinkSync(lock);
      } catch {
        /* lock released */
      }
      if (Date.now() > deadline) {
        return null;
      }
      sleepTick();
    }
  }
}

function releaseLock(lock) {
  try {
    unlinkSync(lock);
  } catch {
    /* already gone */
  }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function ensureSafeDir(dir, dataDir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    throw new HttpError(409, '数据目录不可用', 'draft_store_blocked');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new HttpError(409, '数据目录链接被拒绝', 'draft_store_blocked');
  }
  let real;
  try {
    real = realpathSync.native(dir);
  } catch {
    throw new HttpError(409, '数据目录不可用', 'draft_store_blocked');
  }
  let rootReal;
  try {
    rootReal = realpathSync.native(dataDir);
  } catch {
    rootReal = path.resolve(dataDir);
  }
  if (!isWithin(rootReal, real)) {
    throw new HttpError(409, '路径越界被拒绝', 'draft_store_blocked');
  }
  return real;
}

function assertRegularFile(file, dataDir) {
  const dir = path.dirname(file);
  if (dataDir && !isWithin(path.resolve(dataDir), path.resolve(dir))) {
    throw new HttpError(409, '路径越界被拒绝', 'draft_store_blocked');
  }
  if (!existsSync(dir)) return;
  ensureSafeDir(dir, dataDir);
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new HttpError(409, '链接或特殊文件被拒绝', 'draft_store_blocked');
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function digestOf(file) {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

class JsonLockedStore {
  constructor(
    file,
    { dataDir, lockWaitMs = LOCK_WAIT_MS, unknownStaleMs = UNKNOWN_STALE_MS, maxHoldMs = MAX_HOLD_MS } = {},
  ) {
    this.file = file;
    this.dataDir = dataDir || path.dirname(file);
    this.lockWaitMs = lockWaitMs;
    this.unknownStaleMs = unknownStaleMs;
    this.maxHoldMs = maxHoldMs;
    this.blocked = false;
    this.loaded = false;
    this.stamp = '';
    this.backup = '';
  }

  #checkFile() {
    assertRegularFile(this.file, this.dataDir);
  }

  #remember() {
    this.stamp = digestOf(this.file);
  }

  #backupCorrupt() {
    try {
      const target = `${this.file}.corrupt-${Date.now()}.bak`;
      renameSync(this.file, target);
      this.backup = target;
      return true;
    } catch {
      this.blocked = true;
      return false;
    }
  }

  _readDocument(maxBytes, shapeKey) {
    this.#checkFile();
    let data = null;
    let broken = false;
    try {
      const stat = statSync(this.file);
      if (stat.size > maxBytes) broken = true;
    } catch {
      // missing is fine
    }
    if (broken) this.#backupCorrupt();
    else data = readJsonSafe(this.file);
    const valid = Boolean(data && typeof data === 'object' && Array.isArray(data[shapeKey]));
    if (!broken && !valid && existsSync(this.file)) {
      this.#backupCorrupt();
      data = null;
    }
    this.loaded = true;
    return valid ? data : null;
  }

  _stampNow() {
    this.#remember();
  }

  reloadIfChanged() {
    const digest = digestOf(this.file);
    if (!this.loaded) {
      return true;
    }
    if (digest === this.stamp) return false;
    return true;
  }

  /** 读路径按磁盘摘要刷新：跨进程读到旧 revision/状态时及时对齐。 */
  _refreshForRead() {
    try {
      if (this.reloadIfChanged()) this._reloadFromDisk();
    } catch {
      /* 读取失败时保留内存视图，写路径仍会 fail-closed */
    }
  }

  withLock(fn) {
    this.#checkFile();
    const lock = acquireLock(this.file, this);
    if (!lock) throw new HttpError(409, '草稿文件正在被另一个进程修改，请稍后重试', 'draft_locked');
    const snapshot = this._snapshot();
    try {
      const changed = this.reloadIfChanged();
      if (changed) this._reloadFromDisk();
      const result = fn();
      return result;
    } catch (error) {
      this._restore(snapshot);
      throw error;
    } finally {
      releaseLock(lock);
    }
  }

  _writeDocument(doc) {
    if (this.blocked) throw new HttpError(409, '草稿存储被阻止写入', 'draft_store_blocked');
    this.#checkFile();
    const payload = JSON.stringify(doc, null, 2);
    const bytes = Buffer.byteLength(payload, 'utf8');
    return bytes;
  }

  _atomicWrite(doc) {
    const bytes = this._writeDocument(doc);
    try {
      atomicWriteJson(this.file, doc, 0o600);
    } catch {
      throw new HttpError(500, '草稿存储写入失败', 'draft_store_error');
    }
    this.#remember();
    return bytes;
  }
}

export class DraftStore extends JsonLockedStore {
  constructor(file, options = {}) {
    super(file, options);
    this.drafts = new Map();
    this.blocked = false;
  }

  get dataDirResolved() {
    return this.dataDir;
  }

  get historyRoot() {
    return path.join(path.dirname(this.file), 'drafts', 'history');
  }

  _reloadFromDisk() {
    const data = this._readDocument(DRAFT_LIMITS.maxFileBytes, 'drafts');
    this.drafts = new Map();
    if (data) {
      for (const raw of data.drafts.slice(0, DRAFT_LIMITS.maxDrafts)) {
        const draft = normalizeDraft(raw, { id: raw?.id || '' });
        if (!DRAFT_ID_RE.test(draft.id)) continue;
        this.drafts.set(draft.id, draft);
      }
    }
    this._stampNow();
  }

  load() {
    this._checkFileSafe();
    this._reloadFromDisk();
    return { drafts: this.list(), blocked: this.blocked, backup: this.backup };
  }

  _checkFileSafe() {
    // reuse parent private check via a harmless lock-free call
    assertRegularFile(this.file, this.dataDir);
  }

  _snapshot() {
    return JSON.stringify([...this.drafts.entries()]);
  }

  _restore(snapshot) {
    try {
      this.drafts = new Map(JSON.parse(snapshot));
    } catch {
      this.drafts = new Map();
    }
  }

  list() {
    this._refreshForRead();
    return [...this.drafts.values()].map((draft) => normalizeDraft(draft, { id: draft.id }));
  }

  get(id) {
    if (!DRAFT_ID_RE.test(String(id || ''))) return null;
    this._refreshForRead();
    const draft = this.drafts.get(id);
    return draft ? normalizeDraft(draft, { id: draft.id }) : null;
  }

  has(id) {
    return DRAFT_ID_RE.test(String(id || '')) && this.drafts.has(id);
  }

  put(draft) {
    const normalized = normalizeDraft(draft, { id: draft?.id || '' });
    if (!DRAFT_ID_RE.test(normalized.id)) throw new HttpError(400, '草稿 id 不合法', 'draft_id_invalid');
    const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
    if (bytes > DRAFT_LIMITS.maxDraftBytes) {
      throw new HttpError(400, '单份草稿超过 128 KB 上限', 'draft_too_large');
    }
    this.drafts.set(normalized.id, normalized);
    return normalized;
  }

  delete(id) {
    this.drafts.delete(id);
  }

  save() {
    const doc = { schema: 1, drafts: [...this.drafts.values()] };
    const bytes = Buffer.byteLength(JSON.stringify(doc, null, 2), 'utf8');
    if (bytes > DRAFT_LIMITS.maxFileBytes) {
      throw new HttpError(409, '草稿存储超过 4 MB 上限', 'draft_limit');
    }
    this._atomicWrite(doc);
  }

  /** 在锁内创建一份新草稿；自动生成 id 并按策略裁剪腾位。 */
  create(raw, { runExists = () => true, now = new Date().toISOString() } = {}) {
    return this.withLock(() => {
      if (this.blocked) throw new HttpError(409, '草稿存储被阻止写入', 'draft_store_blocked');
      if (this.drafts.size >= DRAFT_LIMITS.maxDrafts) this.pruneLocked({ runExists });
      if (this.drafts.size >= DRAFT_LIMITS.maxDrafts) {
        throw new HttpError(409, '草稿槽位已满（最多 100 份）', 'draft_limit');
      }
      let id = newDraftId();
      while (this.drafts.has(id)) id = newDraftId();
      const draft = normalizeDraft(
        { ...raw, id, revision: 1, history: [], createdAt: now, updatedAt: now },
        { id, now },
      );
      this.put(draft);
      this.save();
      return this.get(id);
    });
  }

  pruneLocked({ runExists = () => true } = {}) {
    const all = [...this.drafts.values()];
    const byAge = (a, b) =>
      String(a.updatedAt || a.createdAt || '').localeCompare(String(b.updatedAt || b.createdAt || ''));
    // 1) abandoned 最旧
    const abandoned = all.filter((d) => d.abandonedAt).sort(byAge);
    for (const draft of abandoned) {
      if (this.drafts.size < DRAFT_LIMITS.maxDrafts) break;
      this.drafts.delete(draft.id);
    }
    // 2) consumed 且 run 已不存在，保留最近 20 份 consumed
    if (this.drafts.size >= DRAFT_LIMITS.maxDrafts) {
      const consumed = all
        .filter((d) => d.consumedByRunId && runExists(d.consumedByRunId) === false)
        .sort(byAge);
      const protectedIds = new Set(
        all
          .filter((d) => d.consumedByRunId)
          .sort((a, b) => byAge(b, a))
          .slice(0, 20)
          .map((d) => d.id),
      );
      for (const draft of consumed) {
        if (this.drafts.size < DRAFT_LIMITS.maxDrafts) break;
        if (protectedIds.has(draft.id)) continue;
        this.drafts.delete(draft.id);
      }
    }
  }

  /** 只有锁内调用；commit 时写回。 */
  commitLocked() {
    this.save();
  }

  // ── history ──────────────────────────────────────────────
  #historyDir(draftId, { create = false } = {}) {
    if (!DRAFT_ID_RE.test(String(draftId || ''))) {
      throw new HttpError(400, '草稿 id 不合法', 'draft_id_invalid');
    }
    const draftsDir = path.join(path.dirname(this.file), 'drafts');
    const historyDir = path.join(draftsDir, 'history');
    if (create) {
      ensureSafeDir(path.dirname(this.file), this.dataDir);
      ensureSafeDir(draftsDir, this.dataDir);
      ensureSafeDir(historyDir, this.dataDir);
    }
    const dir = path.join(historyDir, draftId);
    if (create) ensureSafeDir(dir, this.dataDir);
    else if (existsSync(dir)) ensureSafeDir(dir, this.dataDir);
    return dir;
  }

  writeHistory(draft, { at = new Date().toISOString(), source = 'manual', summary = '', hash = '' } = {}) {
    const dir = this.#historyDir(draft.id, { create: true });
    const rev = draft.revision;
    if (!Number.isInteger(rev) || rev < 1 || rev > 9999) {
      throw new HttpError(400, '版本号不合法', 'draft_revision_invalid');
    }
    const file = path.join(dir, `r${rev}.json`);
    assertRegularFile(file, this.dataDir);
    const snapshot = {
      revision: rev,
      at,
      source,
      summary: typeof summary === 'string' ? summary.slice(0, 200) : '',
      hash,
      draft: {
        schema: draft.schema,
        prompt: draft.prompt,
        title: draft.title,
        target: draft.target,
        params: draft.params,
        defaults: draft.defaults,
        promptTemplate: draft.promptTemplate,
        graph: draft.graph,
      },
    };
    const payload = JSON.stringify(snapshot, null, 2);
    if (Buffer.byteLength(payload, 'utf8') > DRAFT_LIMITS.maxHistoryFileBytes) {
      throw new HttpError(400, '草稿历史快照超过 128 KB 上限', 'draft_too_large');
    }
    const tmp = path.join(dir, `.r${rev}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      assertRegularFile(file, this.dataDir);
      renameSync(tmp, file);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore cleanup */
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, '草稿历史写入失败', 'draft_store_error');
    }
    this.#pruneHistoryLocked(dir);
    return { revision: rev, path: file };
  }

  #pruneHistoryLocked(dir) {
    let files = [];
    try {
      files = readdirSync(dir)
        .map((name) => {
          const m = /^r(\d{1,4})\.json$/.exec(name);
          return m ? { name, rev: Number(m[1]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.rev - b.rev);
    } catch {
      return;
    }
    if (files.length <= DRAFT_LIMITS.maxHistoryFiles) return;
    const keep = new Set();
    if (files.some((f) => f.rev === 1)) keep.add(1);
    for (const item of files.slice(-(DRAFT_LIMITS.maxHistoryFiles - keep.size))) keep.add(item.rev);
    for (const item of files) {
      if (keep.has(item.rev)) continue;
      try {
        unlinkSync(path.join(dir, item.name));
      } catch {
        /* ignore */
      }
    }
  }

  readHistory(draftId, revision) {
    const { readDraftHistoryFile } = this.#historyHelpers;
    return readDraftHistoryFile(this, draftId, revision);
  }

  get #historyHelpers() {
    return { readDraftHistoryFile: readDraftHistoryFileImpl };
  }

  listHistoryFiles(draftId) {
    if (!DRAFT_ID_RE.test(String(draftId || ''))) return [];
    const dir = path.join(this.historyRoot, draftId);
    if (!existsSync(dir)) return [];
    try {
      ensureSafeDir(dir, this.dataDir);
      return readdirSync(dir)
        .map((name) => {
          const m = /^r(\d{1,4})\.json$/.exec(name);
          return m ? { name, revision: Number(m[1]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.revision - b.revision);
    } catch {
      return [];
    }
  }

  removeHistory(draftId) {
    if (!DRAFT_ID_RE.test(String(draftId || ''))) return;
    const dir = path.join(this.historyRoot, draftId);
    if (!existsSync(dir)) return;
    try {
      ensureSafeDir(dir, this.dataDir);
      for (const item of this.listHistoryFiles(draftId)) {
        try {
          unlinkSync(path.join(dir, item.name));
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

function readDraftHistoryFileImpl(store, draftId, revision) {
  if (!DRAFT_ID_RE.test(String(draftId || ''))) {
    throw new HttpError(400, '草稿 id 不合法', 'draft_id_invalid');
  }
  const rev = Number(revision);
  if (!Number.isInteger(rev) || rev < 1 || rev > 9999) {
    throw new HttpError(400, '版本号不合法', 'draft_revision_invalid');
  }
  const dir = path.join(store.historyRoot, draftId);
  if (!existsSync(dir)) return null;
  try {
    ensureSafeDir(dir, store.dataDir);
  } catch {
    return null;
  }
  const file = path.join(dir, `r${rev}.json`);
  assertRegularFile(file, store.dataDir);
  if (!existsSync(file)) return null;
  const data = readJsonSafe(file);
  if (!data || typeof data !== 'object') return null;
  return data;
}

export class ThreadStore extends JsonLockedStore {
  constructor(file, options = {}) {
    super(file, options);
    this.threads = new Map();
  }

  _reloadFromDisk() {
    const data = this._readDocument(DRAFT_LIMITS.maxThreadsFileBytes, 'threads');
    this.threads = new Map();
    if (data) {
      for (const raw of data.threads.slice(0, DRAFT_LIMITS.maxThreads)) {
        const thread = normalizeThread(raw, { id: raw?.id || '' });
        if (!/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(thread.id)) continue;
        this.threads.set(thread.id, thread);
      }
    }
    this._stampNow();
  }

  load() {
    assertRegularFile(this.file, this.dataDir);
    this._reloadFromDisk();
    return { threads: this.list(), blocked: this.blocked, backup: this.backup };
  }

  _snapshot() {
    return JSON.stringify([...this.threads.entries()]);
  }

  _restore(snapshot) {
    try {
      this.threads = new Map(JSON.parse(snapshot));
    } catch {
      this.threads = new Map();
    }
  }

  list() {
    this._refreshForRead();
    return [...this.threads.values()].map((t) => normalizeThread(t, { id: t.id }));
  }

  get(id) {
    if (!/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(String(id || ''))) return null;
    this._refreshForRead();
    const thread = this.threads.get(id);
    return thread ? normalizeThread(thread, { id: thread.id }) : null;
  }

  put(thread) {
    const normalized = normalizeThread(thread, { id: thread?.id || '' });
    if (!/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(normalized.id)) {
      throw new HttpError(400, '线程 id 不合法', 'thread_id_invalid');
    }
    this.threads.set(normalized.id, normalized);
    return normalized;
  }

  delete(id) {
    this.threads.delete(id);
  }

  save() {
    const doc = { schema: 1, threads: [...this.threads.values()] };
    const bytes = Buffer.byteLength(JSON.stringify(doc, null, 2), 'utf8');
    if (bytes > DRAFT_LIMITS.maxThreadsFileBytes) {
      throw new HttpError(409, '线程存储超过 1 MB 上限', 'thread_limit');
    }
    this._atomicWrite(doc);
  }

  pruneLocked({ isActive = () => false } = {}) {
    const archived = [...this.threads.values()]
      .filter((t) => t.archivedAt && !isActive(t))
      .sort((a, b) => String(a.archivedAt).localeCompare(String(b.archivedAt)));
    for (const thread of archived) {
      if (this.threads.size < DRAFT_LIMITS.maxThreads) break;
      this.threads.delete(thread.id);
    }
  }

  create(raw, { now = new Date().toISOString(), isActive = () => false } = {}) {
    return this.withLock(() => {
      if (this.blocked) throw new HttpError(409, '线程存储被阻止写入', 'thread_store_blocked');
      if (this.threads.size >= DRAFT_LIMITS.maxThreads) this.pruneLocked({ isActive });
      if (this.threads.size >= DRAFT_LIMITS.maxThreads) {
        throw new HttpError(409, '线程槽位已满（最多 200 条）', 'thread_limit');
      }
      let id = newThreadId();
      while (this.threads.has(id)) id = newThreadId();
      const thread = normalizeThread(
        { ...raw, id, turns: raw.turns || [], createdAt: now, updatedAt: now },
        { id, now },
      );
      this.put(thread);
      this.save();
      return this.get(id);
    });
  }
}

export function newTurn() {
  return newTurnId();
}

export function normalizeTurnForThread(raw, now) {
  return normalizeTurn(raw, now);
}

export { atomicWriteJson, ensureSafeDir };
