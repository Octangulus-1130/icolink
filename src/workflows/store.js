import { existsSync, renameSync, statSync } from 'node:fs';
import { atomicWriteJson, readJsonFile } from '../util.js';
import {
  WORKFLOW_ID_RE,
  WORKFLOW_LIMITS,
  newWorkflowId,
  normalizeTemplate,
  templateSummary,
  validateTemplate,
} from './schema.js';

/**
 * 工作流模板的持久化（A-403）。
 *
 * 单独一个文件，理由与项目、MCP 权限表相同：模板是「配置」，不该跟运行记录
 * 混在一起，也不该被一次「保存设置」顺带写回旧值。
 */
const SCHEMA_VERSION = 1;
const EXPORT_SCHEMA = 'icolink.workflow/1';

export class WorkflowStore {
  #file;

  #items = new Map();

  #loaded = false;

  #blocked = false;

  #repaired = false;

  constructor(file) {
    if (typeof file !== 'string' || !file) throw new Error('WorkflowStore 需要文件路径');
    this.#file = file;
  }

  get file() {
    return this.#file;
  }

  load() {
    this.#items = new Map();
    this.#repaired = false;
    let data = null;
    let oversized = false;
    try {
      if (statSync(this.#file).size > WORKFLOW_LIMITS.maxFileBytes) oversized = true;
    } catch {
      // 文件不存在：正常，按空表开始。
    }
    if (oversized) {
      this.#repaired = true;
      this.#backup();
    } else {
      data = readJsonFile(this.#file, null);
    }
    if (!oversized && data && Array.isArray(data.workflows)) {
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
        this.#items.set(template.id, template);
      }
    } else if (existsSync(this.#file)) {
      // 认不出的形状：先备份再按空表起，不能让它覆盖用户原来的文件。
      this.#repaired = true;
      this.#backup();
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

  #ensureLoaded() {
    if (!this.#loaded) this.load();
  }

  list() {
    this.#ensureLoaded();
    return [...this.#items.values()]
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(templateSummary);
  }

  get(id) {
    this.#ensureLoaded();
    if (!WORKFLOW_ID_RE.test(String(id || ''))) return null;
    return this.#items.get(id) || null;
  }

  #save() {
    atomicWriteJson(this.#file, {
      version: SCHEMA_VERSION,
      workflows: [...this.#items.values()],
    }, 0o600);
  }

  #check(template, harnessIds) {
    if (!template.name) {
      return { ok: false, error: '模板需要一个名字', code: 'workflow_name_required' };
    }
    // 子工作流要能查「引用的模板在不在」：模板库自己就是那份清单。
    // 同时把模板库当解析器交进去：保存时就按展开后的整图校验一次，
    // 别等用户点运行才发现「展开后超过 32 个任务 / 子图里有悬空依赖」。
    const templateIds = this.list().map((item) => item.id).filter((id) => id !== template.id);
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
    if (this.#blocked) {
      return { ok: false, error: '模板文件无法读写，请检查数据目录权限', code: 'workflow_blocked' };
    }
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
    this.#items.set(template.id, template);
    this.#save();
    return { ok: true, workflow: template };
  }

  update(id, patch, { harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    const source = patch && typeof patch === 'object' ? patch : {};
    const merged = normalizeTemplate({
      ...existing,
      ...source,
      // 显式给了 graph 就用新的；没给就保留原来的图。
      graph: source.graph && typeof source.graph === 'object' ? source.graph : existing.graph,
      createdAt: existing.createdAt,
    }, { id: existing.id, version: existing.version + 1 });
    const checked = this.#check(merged, harnessIds);
    if (!checked.ok) return checked;
    this.#items.set(merged.id, merged);
    this.#save();
    return { ok: true, workflow: merged };
  }

  remove(id) {
    this.#ensureLoaded();
    const key = String(id || '');
    if (!this.#items.has(key)) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    this.#items.delete(key);
    this.#save();
    return { ok: true };
  }

  copy(id, { harnessIds = [] } = {}) {
    this.#ensureLoaded();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    if (this.#items.size >= WORKFLOW_LIMITS.maxTemplates) {
      return { ok: false, error: `模板最多 ${WORKFLOW_LIMITS.maxTemplates} 个`, code: 'workflow_limit' };
    }
    const copy = normalizeTemplate({
      ...existing,
      name: `${existing.name}（副本）`,
    }, { id: newWorkflowId(), version: 1 });
    const checked = this.#check(copy, harnessIds);
    if (!checked.ok) return checked;
    this.#items.set(copy.id, copy);
    this.#save();
    return { ok: true, workflow: copy };
  }

  /** 导出为可移植 JSON。带上 schema 标识，导入方才能判断自己认不认识。 */
  exportOne(id) {
    const template = this.get(id);
    if (!template) return { ok: false, error: '找不到这个模板', code: 'workflow_missing' };
    return {
      ok: true,
      document: {
        schema: EXPORT_SCHEMA,
        exportedAt: new Date().toISOString(),
        workflow: template,
      },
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
    const template = normalizeTemplate(source);
    const checked = this.#check(template, harnessIds);
    if (!checked.ok) return checked;
    if (this.#items.size >= WORKFLOW_LIMITS.maxTemplates) {
      return { ok: false, error: `模板最多 ${WORKFLOW_LIMITS.maxTemplates} 个`, code: 'workflow_limit' };
    }
    const wanted = WORKFLOW_ID_RE.test(source.id || '') ? source.id : '';
    const keepId = wanted && !this.#items.has(wanted);
    template.id = keepId ? wanted : newWorkflowId();
    while (this.#items.has(template.id)) template.id = newWorkflowId();
    this.#items.set(template.id, template);
    this.#save();
    return { ok: true, workflow: template, renamed: Boolean(wanted) && !keepId };
  }
}
