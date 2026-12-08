import { randomBytes } from 'node:crypto';
import { GRAPH_LIMITS, normalizeGraph, validateGraph } from '../task-graph/schema.js';
import { MODES } from '../registry.js';
import { normalizeLimits, normalizePolicy } from '../budget.js';
import { clampInt } from '../util.js';

/**
 * 工作流模板模型（A-403）。
 *
 * 模板 = 一张任务图 + 一组参数 + 一份执行默认值。它**不是**运行记录：
 * `normalizeTask` 会顺带塞进 status/attempts/output/history 这些运行时字段，
 * 模板只保留设计字段，否则「保存一次模板」就会把某次运行的状态一起存进去，
 * 下次用模板时看起来像「任务已经做过」。
 */

export const WORKFLOW_LIMITS = Object.freeze({
  maxTemplates: 50,
  maxParams: 12,
  maxNameChars: 60,
  maxDescriptionChars: 2000,
  maxPromptChars: 8000,
  maxParamLabel: 40,
  maxEnumOptions: 20,
  maxPatternChars: 200,
  maxStringParam: 2000,
  /** 模板文件字节上限：超过说明有人往里塞了不该塞的东西。 */
  maxFileBytes: 1024 * 1024,
});

export const WORKFLOW_ID_RE = /^wf_[a-z0-9]{8,16}$/;
export const PARAM_TYPES = Object.freeze(['string', 'number', 'boolean', 'enum']);
const PARAM_NAME_RE = /^[\p{L}_][\p{L}\p{N}_-]{0,31}$/u;
const PLACEHOLDER_RE = /\{\{\s*([\p{L}\p{N}_-]+)\s*\}\}/gu;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export function newWorkflowId() {
  return `wf_${randomBytes(6).toString('hex')}`;
}

/** 参数默认值按类型收敛；不合法就当作「没有默认值」。 */
function normalizeParamDefault(type, value, options) {
  if (value === undefined || value === null) return null;
  if (type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (type === 'boolean') {
    return typeof value === 'boolean' ? value : null;
  }
  if (type === 'enum') {
    const one = text(value, 60);
    return one && options.includes(one) ? one : null;
  }
  const one = String(value).slice(0, WORKFLOW_LIMITS.maxStringParam);
  return one || null;
}

function normalizeParam(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = text(raw.name, 32);
  if (!PARAM_NAME_RE.test(name)) return null;
  const type = PARAM_TYPES.includes(raw.type) ? raw.type : 'string';
  let options = [];
  if (type === 'enum') {
    const list = Array.isArray(raw.options) ? raw.options : [];
    options = [...new Set(list.map((item) => text(item, 60)).filter(Boolean))]
      .slice(0, WORKFLOW_LIMITS.maxEnumOptions);
    // 枚举没有可选项就没有意义：宁可拒绝这一个参数，也不生成一个永远校验不过的模板。
    if (!options.length) return null;
  }
  let pattern = '';
  if (type === 'string' && typeof raw.pattern === 'string' && raw.pattern.trim()) {
    const candidate = raw.pattern.trim().slice(0, WORKFLOW_LIMITS.maxPatternChars);
    try {
      new RegExp(candidate);
      pattern = candidate;
    } catch {
      // 编译不了的正则存下来只会在启动时炸，直接丢掉。
      pattern = '';
    }
  }
  return {
    name,
    label: text(raw.label, WORKFLOW_LIMITS.maxParamLabel) || name,
    type,
    required: raw.required === true,
    default: normalizeParamDefault(type, raw.default, options),
    options,
    pattern,
    maxLength: type === 'string'
      ? clampInt(raw.maxLength, 1, WORKFLOW_LIMITS.maxStringParam, 200)
      : 0,
  };
}

function normalizeParams(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const param = normalizeParam(item);
    if (!param || seen.has(param.name)) continue;
    seen.add(param.name);
    out.push(param);
    if (out.length >= WORKFLOW_LIMITS.maxParams) break;
  }
  return out;
}

/** 任务的设计字段：不含任何运行时状态。 */
function designTask(task) {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    assignedHarness: task.assignedHarness || null,
    dependencies: [...task.dependencies],
    requires: [...task.requires],
    expectedOutput: [...task.expectedOutput],
    inputArtifacts: [...task.inputArtifacts],
    retryPolicy: { ...task.retryPolicy },
    reviewer: task.reviewer || null,
    reviewPolicy: { ...task.reviewPolicy },
  };
}

function normalizeDefaults(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const harnesses = Array.isArray(source.harnesses)
    ? [...new Set(source.harnesses.filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().slice(0, 40)))].slice(0, 8)
    : [];
  const timeout = Number(source.timeoutSec);
  return {
    harnesses,
    mode: MODES.includes(source.mode) ? source.mode : 'lead',
    rounds: clampInt(source.rounds, 1, 12, 3),
    synthesize: source.synthesize !== false,
    // 0 = 不指定，交给全局默认。夹到 10–3600，0 是合法值。
    timeoutSec: Number.isFinite(timeout) && timeout > 0
      ? clampInt(timeout, 10, 3600, 0)
      : 0,
    budget: source.budget && typeof source.budget === 'object'
      ? {
        policy: normalizePolicy(source.budget.policy, 'stop'),
        limits: normalizeLimits(source.budget.limits || {}),
      }
      : null,
  };
}

/**
 * 归一化一份模板。不校验引用（那需要 Harness 列表），只收敛形状。
 *
 * `id` 由调用方在「新建」时留空、在「更新/导入」时传入；这里不生成随机 id，
 * 是为了让「导入同一份模板两次」能由 store 决定是覆盖还是新建。
 */
export function normalizeTemplate(raw, { id = '', version = 1 } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const graph = normalizeGraph({ tasks: source.graph?.tasks });
  const now = new Date().toISOString();
  return {
    id: WORKFLOW_ID_RE.test(id) ? id : '',
    name: text(source.name, WORKFLOW_LIMITS.maxNameChars),
    description: text(source.description, WORKFLOW_LIMITS.maxDescriptionChars),
    version: clampInt(version, 1, 9999, 1),
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : now,
    updatedAt: now,
    params: normalizeParams(source.params),
    defaults: normalizeDefaults(source.defaults),
    promptTemplate: typeof source.promptTemplate === 'string'
      ? source.promptTemplate.slice(0, WORKFLOW_LIMITS.maxPromptChars)
      : '',
    graph: { tasks: graph.tasks.map(designTask) },
  };
}

/**
 * 校验模板能不能用（A-403 第 10 条：不允许引用不存在的 Harness 或任务）。
 *
 * `harnessIds` 必须由调用方给出（config 是唯一事实来源）。空列表不是
 * 「跳过检查」，而是「这台机器没有任何 Harness」——模板同样不可执行。
 */
export function validateTemplate(template, { harnessIds = [] } = {}) {
  const problems = [];
  if (!template || typeof template !== 'object') {
    return { ok: false, problems: ['模板不是对象'] };
  }
  if (!template.name) problems.push('模板需要一个名字');
  if (!Array.isArray(template.graph?.tasks) || !template.graph.tasks.length) {
    problems.push('模板的任务图是空的');
  } else {
    const graph = normalizeGraph({ tasks: template.graph.tasks });
    const verdict = validateGraph(graph);
    if (!verdict.ok) problems.push(...verdict.problems);

    const known = new Set(harnessIds);
    if (!known.size) {
      problems.push('这台机器没有可用的 Harness，模板无法执行');
    } else {
      for (const task of graph.tasks) {
        for (const [field, label] of [
          ['assignedHarness', '执行者'],
          ['reviewer', '审查者'],
        ]) {
          const id = task[field];
          if (id && !known.has(id)) problems.push(`任务 ${task.id} 的${label}不存在：${id}`);
        }
        const fallback = task.retryPolicy?.fallbackHarness;
        if (fallback && !known.has(fallback)) {
          problems.push(`任务 ${task.id} 的备用执行者不存在：${fallback}`);
        }
      }
      for (const id of template.defaults?.harnesses || []) {
        if (!known.has(id)) problems.push(`默认 Harness 不存在：${id}`);
      }
    }
  }
  return { ok: problems.length === 0, problems: problems.slice(0, 8) };
}

/**
 * 校验一次启动的参数（A-403 第 2、6 条）。
 *
 * @returns {{ok: boolean, problems: string[], values: object}}
 */
export function validateParams(params, input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const problems = [];
  const values = {};
  for (const param of Array.isArray(params) ? params : []) {
    const provided = Object.hasOwn(source, param.name);
    const value = provided ? source[param.name] : param.default;
    const missing = value === undefined || value === null || value === '';

    if (missing) {
      if (param.required) problems.push(`缺少必填参数：${param.label || param.name}`);
      if (param.default !== null) values[param.name] = param.default;
      continue;
    }

    if (param.type === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n)) {
        problems.push(`参数「${param.label || param.name}」需要数字`);
        continue;
      }
      values[param.name] = n;
      continue;
    }
    if (param.type === 'boolean') {
      if (typeof value !== 'boolean') {
        problems.push(`参数「${param.label || param.name}」需要 true 或 false`);
        continue;
      }
      values[param.name] = value;
      continue;
    }

    const one = String(value);
    if (param.type === 'enum') {
      if (!param.options.includes(one)) {
        problems.push(`参数「${param.label || param.name}」只能是：${param.options.join('、')}`);
        continue;
      }
      values[param.name] = one;
      continue;
    }

    if (param.maxLength && one.length > param.maxLength) {
      problems.push(`参数「${param.label || param.name}」超过 ${param.maxLength} 个字符`);
      continue;
    }
    if (param.pattern) {
      let re = null;
      try {
        re = new RegExp(param.pattern);
      } catch {
        re = null;
      }
      if (re && !re.test(one)) {
        problems.push(`参数「${param.label || param.name}」不符合格式要求`);
        continue;
      }
    }
    values[param.name] = one;
  }
  return { ok: problems.length === 0, problems: problems.slice(0, 8), values };
}

/** 把 `{{name}}` 换成参数值；没提供的保留原样，便于发现漏配。 */
export function renderText(value, values) {
  return String(value ?? '').replace(PLACEHOLDER_RE, (match, name) => {
    if (!Object.hasOwn(values, name)) return match;
    const v = values[name];
    return v === undefined || v === null ? '' : String(v);
  });
}

/**
 * 模板 + 参数 → 一次运行的输入。
 *
 * 任务图的 description/title 会做占位符替换；harnessIds 来自 defaults。
 * 有任务图时强制 `lead`：`#lead` 的 preset 分支就是「按现成图执行」，
 * 用别的模式会让模板里的依赖关系被忽略。
 */
export function renderTemplate(template, input = {}) {
  const check = validateParams(template.params, input);
  if (!check.ok) return { ok: false, problems: check.problems };
  const values = check.values;
  const tasks = (template.graph?.tasks || []).map((task) => ({
    ...task,
    title: renderText(task.title, values),
    description: renderText(task.description, values),
  }));
  const prompt = renderText(template.promptTemplate, values)
    || `按工作流模板「${template.name}」执行 ${tasks.length} 个任务。`;
  return {
    ok: true,
    values,
    prompt,
    graph: { tasks },
    harnessIds: [...(template.defaults?.harnesses || [])],
    mode: 'lead',
    rounds: template.defaults?.rounds,
    synthesize: template.defaults?.synthesize !== false,
    timeoutMs: template.defaults?.timeoutSec ? template.defaults.timeoutSec * 1000 : undefined,
    budget: template.defaults?.budget || undefined,
  };
}

/** 列表用的摘要：不把整张图带回前端。 */
export function templateSummary(template) {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    version: template.version,
    params: template.params.length,
    tasks: template.graph?.tasks?.length || 0,
    harnesses: [...(template.defaults?.harnesses || [])],
    mode: template.defaults?.mode || 'lead',
    updatedAt: template.updatedAt,
  };
}

export { GRAPH_LIMITS };
