import { copyFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { atomicWriteJson, readJsonFile } from '../util.js';
import {
  WORKFLOW_ID_RE,
  WORKFLOW_LIMITS,
  newWorkflowId,
  normalizeTemplate,
  templateSummary,
  validateTemplate,
} from './schema.js';
import { templateFingerprint } from './fingerprint.js';
import { compareTemplates } from './versioning.js';
import { filterWorkflowSummaries } from './search.js';

/**
 * 工作流模板的持久化（A-403）。
 *
 * 单独一个文件，理由与项目、MCP 权限表相同：模板是「配置」，不该跟运行记录
 * 混在一起，也不该被一次「保存设置」顺带写回旧值。
 */
const SCHEMA_VERSION = 1;
const EXPORT_SCHEMA = 'icolink.workflow/1';
/** 每个模板最多保留的版本快照数（有界保留；永远保留最新一份）。 */
export const WORKFLOW_HISTORY_LIMIT = 20;
/** 单份导出文档上限：超过时按最旧优先裁剪历史快照，当前模板始终保留。 */
export const WORKFLOW_EXPORT_MAX_BYTES = WORKFLOW_LIMITS.maxFileBytes;
/** 工作流导入 HTTP body 上限：必须容纳一份正常导出的最大文档（另留包装余量）。 */
export const WORKFLOW_IMPORT_MAX_BODY_BYTES = WORKFLOW_LIMITS.maxFileBytes + 1024 * 1024;
/** 加载时的硬抢救上限：超过它的文件才放弃解析，避免超大文件拖死进程。 */
const WORKFLOW_SALVAGE_BYTES = WORKFLOW_LIMITS.maxFileBytes * 16;

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cleanVersionMeta(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function historyMapFrom(historyObject) {
  const map = new Map();
  for (const [id, entries] of Object.entries(historyObject || {})) {
    if (!WORKFLOW_ID_RE.test(id) || !Array.isArray(entries) || !entries.length) continue;
    map.set(id, [...entries]);
  }
  return map;
}

function historyObjectOf(historyMap) {
  const out = {};
  const source = historyMap instanceof Map ? historyMap.entries() : Object.entries(historyMap || {});
  for (const [id, entries] of source) {
    if (!WORKFLOW_ID_RE.test(String(id || '')) || !Array.isArray(entries) || !entries.length) continue;
    out[id] = [...entries];
  }
  return out;
}

function historySortKey(entry) {
  return String(entry?.updatedAt || entry?.savedAt || entry?.createdAt || '');
}

function historyItemsOf(historyObject) {
  const items = [];
  for (const [id, entries] of Object.entries(historyObject)) {
    for (const entry of entries) {
      items.push({ id, entry, key: historySortKey(entry), version: Number(entry?.version) || 0 });
    }
  }
  return items;
}

function documentWithHistory(base, items) {
  const history = {};
  for (const item of items) {
    if (!history[item.id]) history[item.id] = [];
    history[item.id].push(item.entry);
  }
  for (const list of Object.values(history)) {
    list.sort((a, b) => (Number(a?.version) || 0) - (Number(b?.version) || 0));
  }
  return { history, document: { ...base, history } };
}

/** 与原子写盘/导出使用的 JSON.stringify(value, null, 2) 同一口径（UTF-8 字节）。 */
function prettyBytes(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8');
}

/**
 * 把版本历史塞进字节预算：保留最新快照，放不下时从最旧的开始丢；
 * 当前模板（base.workflows / base.workflow）不在裁剪范围内。
 * 预算按实际落盘/导出的 pretty JSON 字节数精确校验（二分最大可容纳条数）。
 */
export function packHistoryWithinBudget(historyInput, baseObject, budgetBytes) {
  const base = baseObject && typeof baseObject === 'object' ? baseObject : {};
  const all = historyItemsOf(historyObjectOf(historyInput));
  all.sort((a, b) => b.key.localeCompare(a.key) || b.version - a.version || a.id.localeCompare(b.id));
  const budget = Number.isFinite(Number(budgetBytes))
    ? Math.max(0, Math.trunc(Number(budgetBytes)))
    : WORKFLOW_LIMITS.maxFileBytes;
  const documentFor = (count) => documentWithHistory(base, all.slice(0, count)).document;
  if (prettyBytes(documentFor(0)) > budget) {
    return {
      history: {},
      document: { ...base, history: {} },
      trimmed: all.length > 0,
    };
  }
  let low = 0;
  let high = all.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (prettyBytes(documentFor(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const packed = documentWithHistory(base, all.slice(0, low));
  return {
    history: packed.history,
    document: packed.document,
    trimmed: low < all.length,
  };
}

export class WorkflowStore {
  #file;

  #items = new Map();

  #history = new Map();

  #loaded = false;

  #blocked = false;

  #repaired = false;

  #writeJson;

  constructor(file, { writeJson = atomicWriteJson } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('WorkflowStore 需要文件路径');
    this.#file = file;
    // 写入函数做成注入点：测试要验证「磁盘失败时内存要不要回滚」，而
    // 拔网线/写满磁盘在单测里不可控。
    this.#writeJson = writeJson;
  }

  get file() {
    return this.#file;
  }

  load() {
    this.#items = new Map();
    this.#history = new Map();
    this.#repaired = false;
    let data = null;
    let oversized = false;
    let tooLarge = false;
    let size = 0;
    try {
      size = statSync(this.#file).size;
      if (size > WORKFLOW_LIMITS.maxFileBytes) oversized = true;
      if (size > WORKFLOW_SALVAGE_BYTES) tooLarge = true;
    } catch {
      // 文件不存在：正常，按空表开始。
    }
    const fileExists = existsSync(this.#file);
    if (fileExists && !tooLarge) data = readJsonFile(this.#file, null);
    const validShape = Boolean(data && Array.isArray(data.workflows));
    if (tooLarge || (oversized && !validShape)) {
      // 超大且无法解析（或超过抢救上限）：保持旧行为，备份后按空表起。
      this.#repaired = true;
      this.#backup();
      data = null;
      oversized = false;
    } else if (!oversized && fileExists && !validShape) {
      // 认不出的形状：先备份再按空表起，不能让它覆盖用户原来的文件。
      this.#repaired = true;
      this.#backup();
      data = null;
    }
    if (data && validShape) {
      const seen = new Set();
      for (const raw of data.workflows.slice(0, WORKFLOW_LIMITS.maxTemplates)) {
        if (!raw || !WORKFLOW_ID_RE.test(raw.id || '')) {
          this.#repaired = true;
          continue;
        }
        if (seen.has(raw.id)) {
          this.#repaired = true;
          continue;
        }
        seen.add(raw.id);
        const template = normalizeTemplate(raw, { id: raw.id, version: raw.version });
        // 旧文件里的 updatedAt 是事实：重新加载不要把每个模板都标成「刚刚修改」。
        if (typeof raw.updatedAt === 'string' && raw.updatedAt) template.updatedAt = raw.updatedAt;
        this.#items.set(template.id, template);
      }
      this.#loadHistory(data.history);
      for (const template of this.#items.values()) this.#backfillHistory(template);
      if (oversized) {
        // 历史过大但模板可读：保留原文件副本，按字节预算重写裁剪历史后的文件，
        // 绝不让整个模板库因为历史超限而「消失」。
        this.#repaired = true;
        this.#backupCopy();
        try {
          this.#save();
        } catch {
          // 裁剪后仍超限（当前模板本身就过大）：保留内存里的模板与原文件，
          // 下次更新保存时还会按同一预算再检查。
        }
      }
    }
    this.#loaded = true;
    return {
      workflows: this.list(),
      repaired: this.#repaired,
      blocked: this.#blocked,
    };
  }

  #backup() {
    try {
      renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
    } catch {
      this.#blocked = true;
    }
  }

  #backupCopy() {
    try {
      copyFileSync(this.#file, `${this.#file}.oversized-${Date.now()}.bak`);
    } catch {
      // 无法复制备份不阻断抢救：稍后会原子写入裁剪后的文件。
    }
  }

  #ensureLoaded() {
    if (!this.#loaded) this.load();
  }

  list(filters = null) {
    this.#ensureLoaded();
    const sorted = [...this.#items.values()]
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(templateSummary);
    if (!filters || typeof filters !== 'object') return sorted;
    const hasFilter = ['query', 'domain', 'risk', 'tag'].some((key) => String(filters[key] || '').trim());
    return hasFilter ? filterWorkflowSummaries(sorted, filters) : sorted;
  }

  get(id) {
    this.#ensureLoaded();
    if (!WORKFLOW_ID_RE.test(String(id || ''))) return null;
    return this.#items.get(id) || null;
  }

  #makeEntry(template, fingerprint = '', meta = {}) {
    const snapshot = cloneJson(template);
    const print = fingerprint || templateFingerprint(snapshot);
    snapshot.fingerprint = print;
    const entry = {
      version: snapshot.version,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      savedAt: snapshot.updatedAt,
      fingerprint: print,
      snapshot,
    };
    const note = cleanVersionMeta(meta?.note, 300);
    const source = cleanVersionMeta(meta?.source, 60);
    if (note) entry.note = note;
    if (source) entry.source = source;
    return entry;
  }

  #appendHistory(id, entry) {
    const current = this.#history.get(id) || [];
    const byVersion = new Map(current.map((item) => [item.version, item]));
    const previous = byVersion.get(entry.version);
    const merged =
      previous && entry.note === undefined && entry.source === undefined
        ? {
            ...entry,
            ...(previous.note ? { note: previous.note } : {}),
            ...(previous.source ? { source: previous.source } : {}),
          }
        : entry;
    byVersion.set(entry.version, merged);
    const sorted = [...byVersion.values()].sort((a, b) => a.version - b.version);
    this.#history.set(id, sorted.slice(-WORKFLOW_HISTORY_LIMIT));
  }

  #backfillHistory(template) {
    const current = this.#history.get(template.id) || [];
    if (current.some((item) => item.version === template.version)) return;
    this.#appendHistory(template.id, this.#makeEntry(template));
  }

  #parseHistoryEntry(item, id) {
    if (!item || typeof item !== 'object') return null;
    const version = Number(item.version ?? item.snapshot?.version);
    if (!Number.isInteger(version) || version < 1 || version > 9999) return null;
    const source = item.snapshot && typeof item.snapshot === 'object' ? item.snapshot : item.template;
    if (!source || typeof source !== 'object') return null;
    const template = normalizeTemplate(source, { id, version });
    if (typeof source.createdAt === 'string' && source.createdAt) template.createdAt = source.createdAt;
    if (typeof item.updatedAt === 'string' && item.updatedAt) template.updatedAt = item.updatedAt;
    else if (typeof source.updatedAt === 'string' && source.updatedAt) template.updatedAt = source.updatedAt;
    const print =
      typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.fingerprint)
        ? item.fingerprint
        : templateFingerprint(template);
    const note = cleanVersionMeta(item.note, 300);
    const sourceMeta = cleanVersionMeta(item.source, 60);
    return {
      version,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : template.createdAt,
      updatedAt: template.updatedAt,
      savedAt: typeof item.savedAt === 'string' ? item.savedAt : template.updatedAt,
      fingerprint: print,
      snapshot: { ...template, fingerprint: print },
      ...(note ? { note } : {}),
      ...(sourceMeta ? { source: sourceMeta } : {}),
    };
  }

  #loadHistory(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [id, entries] of Object.entries(raw)) {
      if (!WORKFLOW_ID_RE.test(id) || !this.#items.has(id) || !Array.isArray(entries)) continue;
      const parsed = entries
        .slice(-WORKFLOW_HISTORY_LIMIT * 2)
        .map((item) => this.#parseHistoryEntry(item, id))
        .filter(Boolean);
      if (!parsed.length) continue;
      const byVersion = new Map(parsed.map((entry) => [entry.version, entry]));
      this.#history.set(
        id,
        [...byVersion.values()].sort((a, b) => a.version - b.version).slice(-WORKFLOW_HISTORY_LIMIT),
      );
    }
  }

  /** 某个模板的版本历史（按版本号升序；返回副本，调用方改不到内部状态）。 */
  historyOf(id) {
    this.#ensureLoaded();
    const key = String(id || '');
    if (!WORKFLOW_ID_RE.test(key) || !this.#items.has(key)) return [];
    return cloneJson(this.#history.get(key) || []);
  }

  history(id) {
    return this.historyOf(id);
  }

  getHistory(id) {
    return this.historyOf(id);
  }

  versions(id) {
    return this.historyOf(id);
  }

  getVersion(id, version) {
    const wanted = Number(version);
    return this.historyOf(id).find((item) => item.version === wanted) || null;
  }

  /** 对比同一模板的两个历史版本（缺省对比上一版与当前版）。 */
  compare(id, fromVersion, toVersion) {
    this.#ensureLoaded();
    const entries = this.historyOf(id);
    if (!entries.length)
      return { ok: false, error: '找不到这个模板的版本历史', code: 'workflow_history_missing' };
    const latest = entries[entries.length - 1];
    const to = toVersion == null || toVersion === '' ? latest.version : Number(toVersion);
    const from = fromVersion == null || fromVersion === '' ? Math.max(1, to - 1) : Number(fromVersion);
    const before = entries.find((item) => item.version === from);
    const after = entries.find((item) => item.version === to);
    if (!before || !after) {
      return { ok: false, error: `找不到版本：${!before ? from : to}`, code: 'workflow_version_missing' };
    }
    return {
      ok: true,
      from: before.version,
      to: after.version,
      diff: compareTemplates(before.snapshot, after.snapshot),
    };
  }

  #save() {
    const base = { version: SCHEMA_VERSION, workflows: [...this.#items.values()] };
    const baseBytes = prettyBytes({ ...base, history: {} });
    if (baseBytes > WORKFLOW_LIMITS.maxFileBytes) {
      throw new Error(
        `模板总大小超过 ${WORKFLOW_LIMITS.maxFileBytes} 字节上限，已拒绝保存（现有文件保持不变）`,
      );
    }
    const packed = packHistoryWithinBudget(this.#history, base, WORKFLOW_LIMITS.maxFileBytes);
    this.#writeJson(this.#file, packed.document, 0o600);
    // 写盘成功后内存里的历史也收敛到同一份裁剪结果，避免「界面上有、重启后没了」。
    this.#history = historyMapFrom(packed.history);
  }

  /**
   * 先落盘、后提交内存；写盘失败就回到调用前的状态。
   *
   * 原来的写法是先改 Map 再 `#save()`：磁盘一失败（空间不足、目录只读、
   * Windows 上被杀软/占用挡住 rename），当前进程记住了新值、磁盘还是旧值。
   * 表现是最难查的那种「重启后改动消失」——新建的模板没了、删除的又回来了。
   *
   * 做法：把 Map 换成一个副本交给 mutate，保存成功才把副本留下；失败时
   * 直接把字段指回原来的 Map（原 Map 没被改过）。
   */
  #commit(mutate) {
    if (this.#blocked) {
      return { ok: false, error: '模板文件无法读写，请检查数据目录权限', code: 'workflow_blocked' };
    }
    const previous = this.#items;
    const previousHistory = this.#history;
    this.#items = new Map(previous);
    this.#history = new Map([...previousHistory].map(([key, list]) => [key, [...list]]));
    let result;
    try {
      result = mutate();
    } catch (error) {
      this.#items = previous;
      this.#history = previousHistory;
      throw error;
    }
    if (result && result.ok === false) {
      this.#items = previous;
      this.#history = previousHistory;
      return result;
    }
    try {
      this.#save();
      return result;
    } catch (error) {
      this.#items = previous;
      this.#history = previousHistory;
      return {
        ok: false,
        error: `模板保存失败：${error?.message || error}`,
        code: 'workflow_save_failed',
      };
    }
  }

  #check(template, harnessIds) {
    if (!template.name) {
      return { ok: false, error: '模板需要一个名字', code: 'workflow_name_required' };
    }
    // 子工作流要能查「引用的模板在不在」：模板库自己就是那份清单。
    // 同时把模板库当解析器交进去：保存时就按展开后的整图校验一次，
    // 别等用户点运行才发现「展开后超过 32 个任务 / 子图里有悬空依赖」。
    const templateIds = this.list()
      .map((item) => item.id)
      .filter((id) => id !== template.id);
    const verdict = validateTemplate(template, {
      harnessIds,
      templateIds,
      resolve: (id) => this.get(id),
    });
    if (!verdict.ok) {
      return { ok: false, error: verdict.problems.join('；'), code: 'workflow_invalid' };
    }
    return { ok: true };
  }

  create(raw, { harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const template = normalizeTemplate(raw);
    const checked = this.#check(template, harnessIds);
    if (!checked.ok) return checked;
    if (this.#items.size >= WORKFLOW_LIMITS.maxTemplates) {
      return {
        ok: false,
        error: `模板最多 ${WORKFLOW_LIMITS.maxTemplates} 个，先删掉一些再保存`,
        code: 'workflow_limit',
      };
    }
    template.id = newWorkflowId();
    while (this.#items.has(template.id)) template.id = newWorkflowId();
    return this.#commit(() => {
      this.#items.set(template.id, template);
      this.#history.set(template.id, [this.#makeEntry(template)]);
      return { ok: true, workflow: template };
    });
  }

  update(id, patch, { harnessIds = [], note = '', source = '' } = {}) {
    this.#ensureLoaded();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    if (existing.version >= 9999) {
      return {
        ok: false,
        error: '模板版本号已达上限 9999，无法继续保存新版本',
        code: 'workflow_version_limit',
      };
    }
    const source_ = patch && typeof patch === 'object' ? patch : {};
    const merged = normalizeTemplate(
      {
        ...existing,
        ...source_,
        // 显式给了 graph 就用新的；没给就保留原来的图。
        graph: source_.graph && typeof source_.graph === 'object' ? source_.graph : existing.graph,
        createdAt: existing.createdAt,
      },
      { id: existing.id, version: existing.version + 1 },
    );
    const checked = this.#check(merged, harnessIds);
    if (!checked.ok) return checked;
    return this.#commit(() => {
      // 旧模板第一次更新时先补一份当前版本快照：不能只留下新版本，
      // 否则「升级前长什么样」就永远丢了。
      this.#appendHistory(existing.id, this.#makeEntry(existing));
      this.#items.set(merged.id, merged);
      this.#appendHistory(merged.id, this.#makeEntry(merged, '', { note, source }));
      return { ok: true, workflow: merged };
    });
  }

  /**
   * 从历史快照恢复为新版本：不改写任何历史条目，当前版本号 +1 并带备注/来源。
   */
  restore(id, version, { note = '', harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    const wanted = Number(version);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > 9999) {
      return { ok: false, error: '版本号必须是 1 到 9999 的整数', code: 'workflow_version_invalid' };
    }
    if (existing.version >= 9999) {
      return {
        ok: false,
        error: '模板版本号已达上限 9999，无法继续保存新版本',
        code: 'workflow_version_limit',
      };
    }
    const entry = this.getVersion(id, wanted);
    if (!entry || !entry.snapshot || typeof entry.snapshot !== 'object') {
      return { ok: false, error: `找不到版本：${wanted}`, code: 'workflow_version_missing' };
    }
    const snapshot = entry.snapshot;
    const merged = normalizeTemplate(
      {
        ...snapshot,
        createdAt: existing.createdAt,
      },
      { id: existing.id, version: existing.version + 1 },
    );
    const checked = this.#check(merged, harnessIds);
    if (!checked.ok) return checked;
    const entryNote = cleanVersionMeta(note, 300) || `从 v${wanted} 恢复`;
    const source = `restore:v${wanted}`;
    return this.#commit(() => {
      this.#appendHistory(existing.id, this.#makeEntry(existing));
      this.#items.set(merged.id, merged);
      this.#appendHistory(merged.id, this.#makeEntry(merged, '', { note: entryNote, source }));
      return { ok: true, workflow: merged, restoredFrom: wanted, note: entryNote };
    });
  }

  remove(id) {
    this.#ensureLoaded();
    const key = String(id || '');
    if (!this.#items.has(key)) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    return this.#commit(() => {
      this.#items.delete(key);
      this.#history.delete(key);
      return { ok: true };
    });
  }

  copy(id, { harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    if (this.#items.size >= WORKFLOW_LIMITS.maxTemplates) {
      return { ok: false, error: `模板最多 ${WORKFLOW_LIMITS.maxTemplates} 个`, code: 'workflow_limit' };
    }
    const copy = normalizeTemplate(
      {
        ...existing,
        name: `${existing.name}（副本）`,
      },
      { id: newWorkflowId(), version: 1 },
    );
    const checked = this.#check(copy, harnessIds);
    if (!checked.ok) return checked;
    return this.#commit(() => {
      this.#items.set(copy.id, copy);
      this.#history.set(copy.id, [this.#makeEntry(copy)]);
      return { ok: true, workflow: copy };
    });
  }

  /** 导出为可移植 JSON。带上 schema 标识，导入方才能判断自己认不认识。 */
  exportOne(id) {
    const template = this.get(id);
    if (!template) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    const base = {
      schema: EXPORT_SCHEMA,
      exportedAt: new Date().toISOString(),
      workflow: template,
    };
    // 导出历史也受同一份字节预算约束：超限裁剪最旧版本，当前模板永远保留，
    // 导出体不超过导入接口的安全上限。
    const packed = packHistoryWithinBudget(
      new Map([[id, this.historyOf(id)]]),
      base,
      WORKFLOW_EXPORT_MAX_BYTES,
    );
    // 单模板导出的 history 是版本数组（兼容既有格式）；内部按 {id: [...]} 估算
    // 预算更保守，转成数组只会更小。
    return {
      ok: true,
      document: { ...base, history: packed.history[id] || [] },
    };
  }

  /**
   * 导入。id 冲突时不覆盖，另起一个新 id——「导入」的语义是「多一份」，
   * 覆盖别人的模板需要更明确的意图。
   */
  importOne(raw, { harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const source = raw?.workflow && typeof raw.workflow === 'object' ? raw.workflow : raw;
    if (!source || typeof source !== 'object') {
      return { ok: false, error: '导入内容不是一份模板', code: 'workflow_invalid' };
    }
    const sourceVersion = Number(source.version);
    const template = normalizeTemplate(source, {
      version:
        Number.isInteger(sourceVersion) && sourceVersion > 0 && sourceVersion <= 9999 ? sourceVersion : 1,
    });
    const checked = this.#check(template, harnessIds);
    if (!checked.ok) return checked;
    if (this.#items.size >= WORKFLOW_LIMITS.maxTemplates) {
      return { ok: false, error: `模板最多 ${WORKFLOW_LIMITS.maxTemplates} 个`, code: 'workflow_limit' };
    }
    const wanted = WORKFLOW_ID_RE.test(source.id || '') ? source.id : '';
    const keepId = wanted && !this.#items.has(wanted);
    template.id = keepId ? wanted : newWorkflowId();
    while (this.#items.has(template.id)) template.id = newWorkflowId();
    const importedHistory = this.#importHistory(raw, template);
    return this.#commit(() => {
      this.#items.set(template.id, template);
      this.#history.set(template.id, importedHistory);
      return { ok: true, workflow: template, renamed: Boolean(wanted) && !keepId };
    });
  }

  #importHistory(raw, template) {
    const entries = Array.isArray(raw?.history) ? raw.history : [];
    const parsed = [];
    for (const item of entries.slice(-WORKFLOW_HISTORY_LIMIT * 2)) {
      if (!item || typeof item !== 'object') continue;
      const version = Number(item.version ?? item.snapshot?.version);
      if (!Number.isInteger(version) || version < 1 || version > 9999) continue;
      const source = item.snapshot && typeof item.snapshot === 'object' ? item.snapshot : item.template;
      if (!source || typeof source !== 'object') continue;
      const snapshot = normalizeTemplate({ ...source, id: template.id }, { id: template.id, version });
      if (typeof source.createdAt === 'string' && source.createdAt) snapshot.createdAt = source.createdAt;
      if (typeof item.updatedAt === 'string' && item.updatedAt) snapshot.updatedAt = item.updatedAt;
      // 导入内容不可信：指纹永远按快照内容重算，不直接信任文件里写的
      // fingerprint 字段（否则 sameContent 可能与结构差异矛盾）。
      const print = templateFingerprint(snapshot);
      snapshot.fingerprint = print;
      const note = cleanVersionMeta(item.note, 300);
      const sourceMeta = cleanVersionMeta(item.source, 60);
      parsed.push({
        version,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : snapshot.createdAt,
        updatedAt: snapshot.updatedAt,
        savedAt: typeof item.savedAt === 'string' ? item.savedAt : snapshot.updatedAt,
        fingerprint: print,
        snapshot,
        ...(note ? { note } : {}),
        ...(sourceMeta ? { source: sourceMeta } : {}),
      });
    }
    if (!parsed.length) return [this.#makeEntry(template)];
    const byVersion = new Map(parsed.map((entry) => [entry.version, entry]));
    // 导入的模板自身版本号来自源模板：当前这一版始终以模板本身为准。
    byVersion.set(template.version, this.#makeEntry(template));
    return [...byVersion.values()].sort((a, b) => a.version - b.version).slice(-WORKFLOW_HISTORY_LIMIT);
  }
}
