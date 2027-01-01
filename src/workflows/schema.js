import { randomBytes } from 'node:crypto';
import {
  GRAPH_LIMITS,
  WHEN_OPS,
  isSafePattern,
  normalizeGraph,
  normalizeTask,
  validateGraph,
} from '../task-graph/schema.js';
import { MODES } from '../registry.js';
import { normalizeLimits, normalizePolicy } from '../budget.js';
import {
  DEFAULT_REVIEW_INDEPENDENCE,
  REVIEW_INDEPENDENCE,
  normalizeReviewIndependence,
} from '../task-graph/review.js';
import { normalizeTemplateReviewPolicy, normalizeWorkflowMeta, validateWorkflowMeta } from './meta.js';
import { normalizeAskUserSpec, validateAskUserSpec } from '../ask-user.js';
import { clampInt } from '../util.js';

/**
 * 工作流模板模型（A-403 / A-404）。
 *
 * 模板 = 一张图 + 一组参数 + 一份执行默认值。它**不是**运行记录：
 * `normalizeTask` 会顺带塞进 status/attempts/output/history 这些运行时字段，
 * 模板只保留设计字段，否则「保存一次模板」就会把某次运行的状态一起存进去，
 * 下次用模板时看起来像「任务已经做过」。
 *
 * 图里有五种节点（A-404）。其中只有 `agent` 会被真正执行，其余四种在启动前
 * **编译**成执行层认识的东西：
 *
 * - `verify`（验证）→ 上游任务的 `reviewer`：验证不是另起一个任务，而是
 *   上游任务完成后的独立复核与返工（O-207 已有的机制）。
 * - `condition`（条件）→ 下游任务的 `when`：启动前比一次输出文本，不成立就
 *   跳过整条分支。
 * - `input` / `output`（文件输入/产出）→ 下游/上游任务的 `inputArtifacts` /
 *   `expectedOutput`，同时写进任务描述，让执行者真的去读、真的去交。
 *
 * 这样 A-404 不需要改调度器：执行层看到的仍然只是一张普通任务图。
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
  /**
   * 模板文件字节上限：超过说明有人往里塞了不该塞的东西。
   *
   * 1 MB 在 A-404 之后不够用：32 个节点 × 4000 字描述，十来个模板就能
   * 超过。超限的处理是「备份后按空表启动」，等于模板全部消失——宁可放宽，
   * 也不要让一次正常保存把整份配置变成 .corrupt 备份。
   */
  maxFileBytes: 8 * 1024 * 1024,
  maxFiles: 16,
  maxFileChars: 200,
  maxNodes: GRAPH_LIMITS.hardMaxTasks,
});

export const WORKFLOW_ID_RE = /^wf_[a-z0-9]{8,16}$/;

const templateIdOf = (template) => (WORKFLOW_ID_RE.test(String(template?.id || '')) ? template.id : '');
export const PARAM_TYPES = Object.freeze(['string', 'number', 'boolean', 'enum']);
export const NODE_KINDS = Object.freeze([
  'agent',
  'verify',
  'condition',
  'input',
  'output',
  'join',
  'subflow',
  'ask_user',
]);
export const NODE_KIND_LABEL = Object.freeze({
  agent: '任务',
  verify: '验证',
  condition: '条件',
  input: '文件输入',
  output: '文件产出',
  join: '汇合',
  subflow: '子工作流',
  ask_user: '向你提问',
});
export const JOIN_MODES = Object.freeze(['all', 'any', 'quorum']);
export const JOIN_MODE_LABEL = Object.freeze({
  all: '全部成功',
  any: '任一成功',
  quorum: '够数即可',
});

const PARAM_NAME_RE = /^[\p{L}_][\p{L}\p{N}_-]{0,31}$/u;
// 这三个名字会与对象原型撞车：`values['__proto__']=x` 不会创建自有属性，
// 结果必填校验通过、占位符却永远不被替换。
const RESERVED_PARAM_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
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
  if (!PARAM_NAME_RE.test(name) || RESERVED_PARAM_NAMES.has(name)) return null;
  const type = PARAM_TYPES.includes(raw.type) ? raw.type : 'string';
  let options = [];
  if (type === 'enum') {
    const list = Array.isArray(raw.options) ? raw.options : [];
    options = [...new Set(list.map((item) => text(item, 60)).filter(Boolean))].slice(
      0,
      WORKFLOW_LIMITS.maxEnumOptions,
    );
    // 枚举没有可选项就没有意义：宁可拒绝这一个参数，也不生成一个永远校验不过的模板。
    if (!options.length) return null;
  }
  let pattern = '';
  if (type === 'string' && typeof raw.pattern === 'string' && raw.pattern.trim()) {
    const candidate = raw.pattern.trim().slice(0, WORKFLOW_LIMITS.maxPatternChars);
    try {
      new RegExp(candidate);
      // 嵌套量词这类写法会把事件循环卡死（JS 没有正则超时），不保存。
      pattern = isSafePattern(candidate) ? candidate : '';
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
    maxLength: type === 'string' ? clampInt(raw.maxLength, 1, WORKFLOW_LIMITS.maxStringParam, 200) : 0,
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

function fileList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const one = text(item, WORKFLOW_LIMITS.maxFileChars);
    if (one && !out.includes(one)) out.push(one);
    if (out.length >= WORKFLOW_LIMITS.maxFiles) break;
  }
  return out;
}

/** 节点在画布上的位置。不合法就是 null，由界面自动布局。 */
function normalizePosition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.max(-100000, Math.min(100000, Math.round(x))),
    y: Math.max(-100000, Math.min(100000, Math.round(y))),
  };
}

/** 条件节点的判断：比什么、比哪个值。上游来自它唯一的依赖边。 */
function normalizeCondition(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const op = WHEN_OPS.includes(source.op) || source.op === 'noneOf' ? source.op : 'contains';
  const out = { op, value: text(source.value, 200) };
  if (typeof source.field === 'string' && source.field.trim()) out.field = source.field.trim().slice(0, 40);
  if (op === 'noneOf') {
    out.cases = (Array.isArray(source.cases) ? source.cases : [])
      .slice(0, 8)
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        op: WHEN_OPS.includes(item.op) ? item.op : 'contains',
        value: text(item.value, 200),
      }));
  }
  return out;
}

/** 条件分支边：这个节点属于哪个条件节点的「成立/不成立」一侧。 */
function normalizeBranch(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ref = text(raw.ref, GRAPH_LIMITS.maxIdChars);
  // matches=false 表示「不成立」一侧。字段名不用 when：它与任务的执行条件
  // （when）是两件事，同名会让读代码的人以为可以互相替换。
  return { ref, matches: raw.matches !== false };
}

function explicitIndependenceOf(raw) {
  const policy = raw?.reviewPolicy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false;
  if (policy.independenceExplicit === true) return true;
  if (policy.independenceExplicit === false) return false;
  // 旧模板没有显式标记：非默认值视为节点自己选的；默认值视为跟随模板。
  const value = typeof policy.independence === 'string' ? policy.independence.trim().toLowerCase() : '';
  return REVIEW_INDEPENDENCE.includes(value) && value !== DEFAULT_REVIEW_INDEPENDENCE;
}

/** 任务的设计字段：不含任何运行时状态。 */
function designTask(task, raw = null) {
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
    reviewPolicy: {
      maxRevisions: task.reviewPolicy?.maxRevisions ?? 1,
      independence: normalizeReviewIndependence(task.reviewPolicy?.independence),
      independenceExplicit: explicitIndependenceOf(raw ?? task),
    },
    // 高级用法：不经过条件节点，直接在这个任务上写执行条件。
    when: task.when ? { ...task.when } : null,
    // 批次 7：节点声明的写文件白名单（旧模板没有就不落字段）。
    ...(typeof task.writesFiles === 'boolean' ? { writesFiles: task.writesFiles === true } : {}),
    // 崩溃恢复（A-406）：标了它，恢复时这一步允许自动重跑。
    recoverySafe: task.recoverySafe === true,
    ...(task.approval ? { approval: { ...task.approval } } : {}),
    ...(task.fanOut ? { fanOut: { ...task.fanOut } } : {}),
    ...(task.transform
      ? {
          transform: {
            outputs: task.transform.outputs.map((o) => ({ ...o })),
            writeKnowledge: task.transform.writeKnowledge === true,
          },
        }
      : {}),
  };
}

/** 子工作流节点引用哪份模板。只校验形状：存在性要等模板库可用时再查。 */
function normalizeTemplateRef(raw) {
  const ref = text(raw?.templateId, 40);
  return WORKFLOW_ID_RE.test(ref) ? ref : '';
}

/** 汇合节点：多个上游之间「什么时候算齐」。默认 all，与旧模板一致。 */
function normalizeJoinNode(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const mode = JOIN_MODES.includes(source.joinMode) ? source.joinMode : 'all';
  const asked = Number(source.joinCount);
  const count = mode === 'all' ? 0 : mode === 'any' ? 1 : clampInt(asked, 1, GRAPH_LIMITS.hardMaxTasks, 2);
  return { joinMode: mode, joinCount: count };
}

// eslint-disable-next-line complexity -- 设计节点字段按 kind 收敛并保留 Phase 3 逻辑元数据。
function normalizeDesignTask(raw, index) {
  const base = normalizeTask(raw, index);
  const kind = NODE_KINDS.includes(raw?.kind) ? raw.kind : 'agent';
  // 有 files 字段就以它为准，哪怕是空数组：旧模板可能同时带着
  // inputArtifacts/expectedOutput，用 `??` 回退会让「清空文件」保存后
  // 又从旧字段复活。
  const files =
    kind === 'input' || kind === 'output'
      ? Object.hasOwn(raw || {}, 'files')
        ? fileList(raw.files)
        : fileList(kind === 'input' ? raw?.inputArtifacts : raw?.expectedOutput)
      : [];
  return {
    ...designTask(base, raw),
    kind,
    position: normalizePosition(raw?.position),
    files,
    condition: kind === 'condition' ? normalizeCondition(raw?.condition) : null,
    branch: kind === 'agent' ? normalizeBranch(raw?.branch) : null,
    // 汇合策略只对汇合节点有意义；其它节点也写出默认值，避免「画布上
    // 切过一次类型」留下半套字段。
    ...(kind === 'join' ? normalizeJoinNode(raw) : { joinMode: null, joinCount: 0 }),
    templateId: kind === 'subflow' ? normalizeTemplateRef(raw) : '',
    moduleId:
      kind === 'subflow' && /^mod_[a-z][a-z0-9_]{2,39}$/.test(String(raw?.moduleId || ''))
        ? String(raw.moduleId)
        : '',
    ...(kind === 'subflow' && raw?.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
      ? { params: { ...raw.params } }
      : {}),
    ...(base.approval ? { approval: { ...base.approval } } : {}),
    ...(base.fanOut ? { fanOut: { ...base.fanOut } } : {}),
    ...(base.transform ? { transform: base.transform } : {}),
    ...(kind === 'ask_user'
      ? (() => {
          const spec = normalizeAskUserSpec(
            raw?.askUser && typeof raw.askUser === 'object' ? raw.askUser : raw,
          );
          return {
            question: spec.question,
            options: spec.options,
            allowMultiple: spec.allowMultiple,
            allowFreeText: spec.allowFreeText,
            recommendedId: spec.recommendedId,
            timeoutMs: spec.timeoutMs,
            onTimeout: spec.onTimeout,
          };
        })()
      : {}),
  };
}

function normalizeDefaults(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const harnesses = Array.isArray(source.harnesses)
    ? [
        ...new Set(
          source.harnesses
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => item.trim().slice(0, 40)),
        ),
      ].slice(0, 8)
    : [];
  const timeout = Number(source.timeoutSec);
  return {
    harnesses,
    mode: MODES.includes(source.mode) ? source.mode : 'lead',
    rounds: clampInt(source.rounds, 1, 12, 3),
    synthesize: source.synthesize !== false,
    // 0 = 不指定，交给全局默认。夹到 10–3600，0 是合法值。
    timeoutSec: Number.isFinite(timeout) && timeout > 0 ? clampInt(timeout, 10, 3600, 0) : 0,
    budget:
      source.budget && typeof source.budget === 'object'
        ? {
            policy: normalizePolicy(source.budget.policy, 'stop'),
            limits: normalizeLimits(source.budget.limits || {}),
          }
        : null,
    // 批次 7：模板可选工作区隔离默认值（非法值不写入，回落全局 shared）。
    ...(source.workspaceIsolation === 'task' || source.workspaceIsolation === 'shared'
      ? { workspaceIsolation: source.workspaceIsolation }
      : {}),
  };
}

/**
 * 归一化一份模板。不校验引用（那需要 Harness 列表），只收敛形状。
 *
 * `id` 由调用方在「新建」时留空、在「更新/导入」时传入；这里不生成随机 id，
 * 是为了让「导入同一份模板两次」能由 store 决定是覆盖还是新建。
 */
/**
 * 归一化一个工作流模板：设计图、参数声明与默认值。
 *
 * @param {object} raw
 * @param {{id?: string, version?: number}} [options] 已存在的 id/版本才会保留
 * @returns {import('../types.js').WorkflowTemplate}
 */
export function normalizeTemplate(raw, { id = '', version = 1 } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawTasks = Array.isArray(source.graph?.tasks) ? source.graph.tasks : [];
  const tasks = rawTasks
    .slice(0, WORKFLOW_LIMITS.maxNodes)
    .map((item, index) => normalizeDesignTask(item, index));
  const now = new Date().toISOString();
  const meta = normalizeWorkflowMeta(source);
  return {
    id: WORKFLOW_ID_RE.test(id) ? id : '',
    name: text(source.name, WORKFLOW_LIMITS.maxNameChars).replace(/[\u0000-\u001f\u007f]/g, ''),
    description: meta.description,
    ...meta,
    version: clampInt(version, 1, 9999, 1),
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : now,
    updatedAt: now,
    params: normalizeParams(source.params),
    defaults: normalizeDefaults(source.defaults),
    promptTemplate:
      typeof source.promptTemplate === 'string'
        ? source.promptTemplate.slice(0, WORKFLOW_LIMITS.maxPromptChars)
        : '',
    graph: {
      tasks,
      // 原始条数：用来判断「是不是被截断了」，与运行图同一个口径。
      declared: rawTasks.length,
    },
  };
}

/* ── 设计图 → 执行图（A-404） ───────────────────────────── */

function addFiles(map, id, files) {
  if (!files.length) return;
  const current = map.get(id) || [];
  map.set(id, [...new Set([...current, ...files])]);
}

/**
 * 把设计节点编译成执行层认识的任务图。
 *
 * 返回 `{tasks, nodeMap}`：`nodeMap` 把「设计节点 id」映射到「运行时任务 id」，
 * 界面据此把运行状态贴回节点（验证节点没有自己的任务，映射到被验证的任务）。
 */
function collectInputNode(node, { nodeMap, dependentsOf, extraInputs }) {
  nodeMap[node.id] = [];
  for (const target of dependentsOf(node.id)) {
    if (target.kind === 'agent') addFiles(extraInputs, target.id, node.files || []);
  }
}

function collectOutputNode(node, { nodeMap, byId, extraOutputs }) {
  nodeMap[node.id] = [];
  const up = byId.get((node.dependencies || [])[0]);
  if (up?.kind === 'agent') addFiles(extraOutputs, up.id, node.files || []);
}

function collectVerifyNode(node, { nodeMap, byId, reviewers }) {
  const up = byId.get((node.dependencies || [])[0]);
  if (!up || up.kind !== 'agent') {
    nodeMap[node.id] = [];
    return;
  }
  reviewers.set(up.id, {
    harness: node.assignedHarness || '',
    maxRevisions: node.reviewPolicy?.maxRevisions ?? 1,
    independence: normalizeReviewIndependence(node.reviewPolicy?.independence),
    independenceExplicit: node.reviewPolicy?.independenceExplicit === true,
    nodeId: node.id,
  });
  nodeMap[node.id] = [up.id];
}

function collectConditionNode(node, { nodeMap, dependentsOf, branchWhen }) {
  const ref = (node.dependencies || [])[0] || '';
  const targets = [];
  for (const target of dependentsOf(node.id)) {
    if (target.kind !== 'agent') continue;
    if (!target.branch || target.branch.ref !== node.id) continue;
    branchWhen.set(target.id, {
      condId: node.id,
      ref,
      op: node.condition?.op || 'contains',
      value: node.condition?.value || '',
      ...(node.condition?.field ? { field: node.condition.field } : {}),
      ...(Array.isArray(node.condition?.cases) ? { cases: node.condition.cases.map((c) => ({ ...c })) } : {}),
      matches: target.branch.matches !== false,
    });
    targets.push(target.id);
  }
  nodeMap[node.id] = targets;
}

function collectJoinNode(node, { nodeMap, byId, joinBranches }) {
  // 只认直接连进来的任务节点。校验会拒绝其它写法（验证/条件/汇合嵌套），
  // 这里再滤一遍是为了让绕过校验的手改模板也不会把汇合悄悄放行。
  const branches = [];
  for (const depId of node.dependencies || []) {
    const dep = byId.get(depId);
    if (dep?.kind === 'agent') branches.push(dep.id);
  }
  joinBranches.set(node.id, branches);
  nodeMap[node.id] = branches;
}

const NODE_COLLECTORS = {
  input: collectInputNode,
  output: collectOutputNode,
  verify: collectVerifyNode,
  condition: collectConditionNode,
  join: collectJoinNode,
};

/** 一个任务真正要等谁；汇合节点把分支摊平成真实依赖，并把策略带下去。 */
function agentDependencies(node, { byId, kindOf, joinBranches }) {
  const deps = new Set();
  // 一个任务只允许一个汇合策略：两个汇合节点给出不同答案时（一个 any、
  // 一个 quorum），「什么时候开跑」就没有唯一解。校验会拒掉这种画法。
  let join = null;
  for (const depId of node.dependencies || []) {
    const dep = byId.get(depId);
    if (!dep) continue;
    if (dep.kind === 'agent' || dep.kind === 'ask_user') deps.add(dep.id);
    else if (dep.kind === 'verify') {
      const upId = (dep.dependencies || [])[0];
      if (kindOf(upId) === 'agent') deps.add(upId);
    } else if (dep.kind === 'condition') {
      const ref = (dep.dependencies || [])[0];
      if (kindOf(ref) === 'agent') deps.add(ref);
    } else if (dep.kind === 'join') {
      for (const branch of joinBranches.get(dep.id) || []) deps.add(branch);
      if (dep.joinMode === 'any') join = { mode: 'any', count: 1 };
      else if (dep.joinMode === 'quorum') {
        join = { mode: 'quorum', count: Math.min(dep.joinCount || 1, (dep.dependencies || []).length) };
      }
    }
    // input/output 不是执行节点：它们贡献文件清单，不产生依赖边。
  }
  return { deps, join };
}

function agentWhen(node, { kindOf, branchWhen }, deps) {
  let when = node.when ? { ...node.when } : null;
  const branch = branchWhen.get(node.id);
  if (!branch) return when;
  when = {
    ref: branch.ref,
    op: branch.op,
    value: branch.value,
    // 「不成立」一侧就是同一个条件的取反。
    negate: !branch.matches,
    ...(branch.field ? { field: branch.field } : {}),
    ...(Array.isArray(branch.cases) ? { cases: branch.cases.map((c) => ({ ...c })) } : {}),
  };
  if (kindOf(branch.ref) === 'agent') deps.add(branch.ref);
  return when;
}

/**
 * 文件节点不能只存在画布上：把清单写进描述，执行者才知道要读/交什么。
 * 说明放前、清单放后：描述会被执行层按 4000 字截断、落盘再截到 1200 字，
 * 把文件清单放前面会把真正的任务指令挤掉，续跑时等于换了个任务。
 */
function taskNotes(node, { deps, join, inputs, outputs }) {
  const notes = [];
  if (inputs.length) {
    notes.push(
      `可用输入文件（相对工作目录，先读再动手；读不到就说明情况，不要编造内容）：\n${inputs.map((f) => `- ${f}`).join('\n')}`,
    );
  }
  if (node.branch) {
    notes.push(
      `这是条件分支的「${node.branch.matches !== false ? '成立' : '不成立'}」一侧：` +
        '只有上游输出满足条件时才会执行；被跳过时不要把它当成失败。',
    );
  }
  if (outputs.length) {
    notes.push(`必须产出这些文件（相对工作目录）：\n${outputs.map((f) => `- ${f}`).join('\n')}`);
  }
  if (join) {
    notes.push(
      `这是一个汇合节点之后的任务：上游 ${deps.size} 条分支里` +
        `${join.mode === 'any' ? '任意一条成功' : `够 ${join.count} 条成功`}就会开始，` +
        '未完成的分支不会等你；需要它们的成果时先检查文件在不在。',
    );
  }
  return notes;
}

function reviewOf(node, reviewers, defaultIndependence = '') {
  const entry = reviewers.get(node.id);
  const nodePolicy = node.reviewPolicy || {};
  const explicit = entry ? entry.independenceExplicit === true : nodePolicy.independenceExplicit === true;
  const own = entry ? entry.independence : nodePolicy.independence;
  // 模板级 reviewPolicy.independence 只作为节点未显式设置时的默认值；
  // 节点显式设置（含显式选回 different-harness）优先，旧模板缺省仍是 different-harness。
  const independence = normalizeReviewIndependence(
    explicit ? own : defaultIndependence || own || DEFAULT_REVIEW_INDEPENDENCE,
  );
  return {
    reviewer: entry?.harness || node.reviewer || null,
    maxRevisions: entry ? entry.maxRevisions : (node.reviewPolicy?.maxRevisions ?? 0),
    independence,
  };
}

// eslint-disable-next-line complexity -- 编译按节点类型汇总依赖/复核/ask_user 元数据。
export function compileWorkflowTasks(
  designTasks,
  { defaultIndependence = '', requiredCapabilities = [], domain = '' } = {},
) {
  const templateCaps = Array.isArray(requiredCapabilities)
    ? [
        ...new Set(
          requiredCapabilities
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => item.trim().slice(0, 40)),
        ),
      ].slice(0, 12)
    : [];
  const templateDomain = typeof domain === 'string' && domain.trim() ? domain.trim().slice(0, 40) : '';
  const list = Array.isArray(designTasks) ? designTasks.filter((item) => item && item.id) : [];
  const byId = new Map(list.map((node) => [node.id, node]));
  const dependentsOf = (id) => list.filter((node) => (node.dependencies || []).includes(id));
  const kindOf = (id) => byId.get(id)?.kind || '';

  const extraInputs = new Map();
  const extraOutputs = new Map();
  const reviewers = new Map();
  const branchWhen = new Map();
  // 汇合节点 id → 它真正牵起来的任务 id。汇合本身不执行，只是下游依赖的
  // 一种「合并写法」：下游要等的是这些任务，不是那个圆圈。
  const joinBranches = new Map();
  const nodeMap = {};

  const ctx = {
    nodeMap,
    byId,
    dependentsOf,
    extraInputs,
    extraOutputs,
    reviewers,
    branchWhen,
    joinBranches,
    kindOf,
  };
  for (const node of list) NODE_COLLECTORS[node.kind]?.(node, ctx);

  const tasks = [];
  for (const node of list) {
    if (node.kind !== 'agent' && node.kind !== 'ask_user') continue;
    const { deps, join } = agentDependencies(node, ctx);
    const when = agentWhen(node, ctx, deps);
    const inputs = [...new Set([...(node.inputArtifacts || []), ...(extraInputs.get(node.id) || [])])];
    const outputs = [...new Set([...(node.expectedOutput || []), ...(extraOutputs.get(node.id) || [])])];
    const { reviewer, maxRevisions, independence } = reviewOf(node, reviewers, defaultIndependence);
    const askSpec =
      node.kind === 'ask_user'
        ? normalizeAskUserSpec(node.askUser && typeof node.askUser === 'object' ? node.askUser : node)
        : node.askUser && typeof node.askUser === 'object'
          ? normalizeAskUserSpec(node.askUser)
          : null;
    tasks.push({
      id: node.id,
      title: node.title,
      description:
        node.kind === 'ask_user'
          ? askSpec?.question || node.description || ''
          : [node.description, taskNotes(node, { deps, join, inputs, outputs }).join('\n\n')]
              .filter(Boolean)
              .join('\n\n'),
      assignedHarness: node.kind === 'ask_user' ? null : node.assignedHarness,
      dependencies: [...deps],
      // 批次 5：模板级 requiredCapabilities 作为能力需求并进节点；domain 作为任务类型/评分桶上下文。
      requires: [...new Set([...(node.requires || []), ...templateCaps])],
      ...(templateDomain ? { taskType: templateDomain } : {}),
      expectedOutput: outputs,
      inputArtifacts: inputs,
      retryPolicy: { ...(node.retryPolicy || {}) },
      reviewer,
      reviewPolicy: { maxRevisions, independence },
      when,
      join,
      recoverySafe: node.recoverySafe === true,
      ...(typeof node.writesFiles === 'boolean' ? { writesFiles: node.writesFiles === true } : {}),
      ...(node.approval ? { approval: { ...node.approval } } : {}),
      ...(node.fanOut ? { fanOut: { ...node.fanOut } } : {}),
      ...(node.transform
        ? {
            transform: {
              outputs: (node.transform.outputs || []).map((o) => ({ ...o })),
              writeKnowledge: node.transform.writeKnowledge === true,
            },
          }
        : {}),
      ...(askSpec && node.kind === 'ask_user' ? { askUser: askSpec } : {}),
    });
    nodeMap[node.id] = [node.id];
  }

  return { tasks, nodeMap };
}

function checkNodeDependencies(node, label, byId, problems) {
  for (const dep of node.dependencies || []) {
    if (dep === node.id) problems.push(`${label} 依赖了自己`);
    else if (!byId.has(dep)) problems.push(`${label} 依赖了不存在的节点 ${dep}`);
  }
}

/**
 * 分支汇合：一支被跳过时它必被跳过，静默跳过比报错更难查。
 * 汇合节点（join）是唯一允许同时依赖两侧的写法；普通任务仍然拒绝，
 * 否则它会在两支互斥的路之间等一个永远不成立的「都完成」。
 */
function checkBranchSides(node, label, { byId, problems, branchSidesOf }) {
  const sides = new Map();
  // 节点自己的 branch 先算进去：false 侧节点又依赖 true 侧节点时，
  // 只看依赖会漏掉「它自己已经在另一侧」这件事。
  if (node.branch) sides.set(node.branch.ref, new Set([node.branch.matches !== false]));
  for (const dep of node.dependencies || []) {
    for (const [condId, set] of branchSidesOf(dep)) {
      if (!sides.has(condId)) sides.set(condId, new Set());
      for (const side of set) sides.get(condId).add(side);
    }
  }
  if (node.kind === 'join') return;
  for (const [condId, set] of sides) {
    if (set.size > 1) {
      const cond = byId.get(condId);
      problems.push(
        `${label} 同时依赖了条件「${cond?.title || condId}」的两侧；要合流请插一个汇合节点，别让任务直接等两侧`,
      );
    }
  }
}

function validateAgentNode(node, { label, byId, problems }) {
  // 编译时会把文件清单写进描述，所以不能靠 validateGraph 的
  // 「描述为空」检查兜底——空说明 + 一个输入节点就能绕过。
  if (!node.description) problems.push(`${label} 还没有任务说明`);
  if (node.branch) {
    const cond = byId.get(node.branch.ref);
    if (!cond) {
      problems.push(`${label} 的分支引用了不存在的条件节点 ${node.branch.ref}`);
    } else if (cond.kind !== 'condition') {
      problems.push(`${label} 的分支来源 ${node.branch.ref} 不是条件节点`);
    } else if (!(node.dependencies || []).includes(node.branch.ref)) {
      problems.push(`${label} 声明了条件分支，但没有连到条件节点 ${node.branch.ref}`);
    }
    if (node.when) problems.push(`${label} 同时设置了条件节点与直接条件，只能选一种`);
  } else if (node.when) {
    const ref = byId.get(node.when.ref);
    if (!node.when.ref) problems.push(`${label} 的执行条件缺少上游任务`);
    else if (!ref) problems.push(`${label} 的执行条件引用了不存在的节点 ${node.when.ref}`);
    else if (ref.kind !== 'agent') problems.push(`${label} 的执行条件只能引用任务节点`);
    else if (!(node.dependencies || []).includes(node.when.ref)) {
      problems.push(`${label} 的执行条件依赖 ${node.when.ref}，但没有连上这条依赖`);
    }
  }
  // 汇合策略是任务级的一颗字段，作用在**整个依赖集合**上。同时依赖汇合
  // 节点和别的执行节点时，「等哪几条」没有唯一解：any 会把另一条依赖也
  // 当成「可不等」。要么只用汇合，要么把额外依赖挪到汇合的上游。
  const execDeps = (node.dependencies || [])
    .map((id) => byId.get(id))
    .filter((dep) => dep && dep.kind !== 'input' && dep.kind !== 'output');
  if (execDeps.some((dep) => dep.kind === 'join') && execDeps.length > 1) {
    problems.push(`${label} 同时依赖汇合节点和其它节点；汇合策略只能作用于汇合节点自己收拢的分支`);
  }
}

// eslint-disable-next-line complexity -- 条件节点校验覆盖字段/数值/noneOf 与正则安全。
function validateConditionNode(node, { label, byId, problems, dependentsOf }) {
  if ((node.dependencies || []).length !== 1) {
    problems.push(`${label} 只能检查一个上游节点（当前连了 ${(node.dependencies || []).length} 条）`);
  } else if (byId.get(node.dependencies[0])?.kind !== 'agent') {
    problems.push(`${label} 的上游必须是任务节点（它要读那个任务的输出）`);
  }
  if (node.condition?.op !== 'noneOf' && !node.condition?.value) problems.push(`${label} 缺少要匹配的内容`);
  if (node.condition?.op === 'noneOf') {
    const cases = Array.isArray(node.condition.cases) ? node.condition.cases : [];
    if (!cases.length || cases.length > 8) problems.push(`${label} 的默认分支条件需要 1–8 条比较`);
  }
  if (node.condition?.op === 'matches' && node.condition.value) {
    try {
      new RegExp(node.condition.value, 'u');
    } catch {
      problems.push(`${label} 的匹配规则不是合法正则`);
    }
    if (!isSafePattern(node.condition.value)) {
      problems.push(`${label} 的匹配规则包含可能导致卡死的写法`);
    }
  }
  const branches = dependentsOf(node.id).filter((item) => item.kind === 'agent' && item.branch);
  if (!branches.length) problems.push(`${label} 还没有连出任何分支`);
  for (const target of dependentsOf(node.id)) {
    if (target.kind !== 'agent' || !target.branch || target.branch.ref !== node.id) {
      problems.push(`${label} 连到了「${target.title || target.id}」，但那条边没有标明走哪一侧分支`);
    }
  }
}

function validateVerifyNode(node, { label, byId, problems, tasks }) {
  if ((node.dependencies || []).length !== 1) {
    problems.push(`${label} 必须且只能连一个要验证的任务`);
  } else {
    const up = byId.get(node.dependencies[0]);
    if (!up || up.kind !== 'agent') problems.push(`${label} 的上游必须是任务节点`);
    if (up && up.kind === 'agent' && node.assignedHarness && up.assignedHarness === node.assignedHarness) {
      problems.push(
        `${label} 的验证者与上游任务使用同一个 Harness（${node.assignedHarness}）：独立复核不允许自我审查，请换一个 Harness`,
      );
    }
    if (up && up.reviewer) problems.push(`任务「${up.title || up.id}」已经有复核者，不能再挂验证节点`);
    const others = tasks.filter(
      (item) =>
        item.kind === 'verify' &&
        item.id !== node.id &&
        (item.dependencies || [])[0] === node.dependencies[0],
    );
    if (others.length) problems.push(`任务「${up?.title || node.dependencies[0]}」挂了多个验证节点`);
  }
  if (!node.assignedHarness) problems.push(`${label} 需要指定由谁验证`);
}

function validateInputNode(node, { label, problems, dependentsOf }) {
  if ((node.dependencies || []).length) problems.push(`${label} 是起点，不能有上游`);
  if (!(node.files || []).length) problems.push(`${label} 还没有填写文件`);
  const targets = dependentsOf(node.id);
  if (!targets.length) problems.push(`${label} 没有连到任何任务`);
  for (const target of targets) {
    if (target.kind !== 'agent') problems.push(`${label} 只能连到任务节点`);
  }
}

function validateOutputNode(node, { label, byId, problems, dependentsOf }) {
  if ((node.dependencies || []).length !== 1) problems.push(`${label} 必须且只能连一个任务`);
  else if (byId.get(node.dependencies[0])?.kind !== 'agent') {
    problems.push(`${label} 的上游必须是任务节点`);
  }
  if (dependentsOf(node.id).length) problems.push(`${label} 是终点，不能有下游`);
  if (!(node.files || []).length) problems.push(`${label} 还没有填写文件`);
}

function validateJoinNode(node, { label, byId, problems, dependentsOf }) {
  const ups = node.dependencies || [];
  // 只有一个上游的「汇合」不是汇合，是一条普通依赖——画它的人多半
  // 以为自己在配策略，实际什么都没发生。
  if (ups.length < 2) {
    problems.push(`${label} 至少要连两个上游任务（当前 ${ups.length} 个）`);
  }
  for (const depId of ups) {
    const up = byId.get(depId);
    if (up && up.kind !== 'agent') {
      problems.push(`${label} 的上游「${up.title || up.id}」不是任务节点；汇合只能收拢任务`);
    }
  }
  if (node.joinMode === 'quorum') {
    const count = Math.min(Math.max(1, Number(node.joinCount) || 1), GRAPH_LIMITS.hardMaxTasks);
    if (count > Math.max(2, ups.length)) {
      problems.push(`${label} 需要 ${count} 个成功，但只连了 ${ups.length} 个上游；永远等不齐`);
    }
  }
  const targets = dependentsOf(node.id);
  if (!targets.some((item) => item.kind === 'agent')) {
    problems.push(`${label} 还没有连到任何任务`);
  }
  for (const target of targets) {
    if (target.kind !== 'agent') {
      problems.push(`${label} 只能连到任务节点`);
    }
  }
  // 一个任务挂两个汇合节点：两个策略可能互相矛盾（any 与 quorum），
  // 执行层只认最后一个，等于静默丢了一个配置。
  for (const target of targets) {
    if (target.kind !== 'agent') continue;
    const joins = (target.dependencies || []).filter((id) => byId.get(id)?.kind === 'join');
    if (joins.length > 1) {
      problems.push(`任务「${target.title || target.id}」连了多个汇合节点，只能保留一个`);
    }
  }
}

function validateSubflowNode(node, { label, byId, problems, dependentsOf, template, templateIds }) {
  if (!node.templateId) {
    problems.push(`${label} 还没有选择要引用的模板`);
  } else if (templateIdOf(template) && node.templateId === templateIdOf(template)) {
    problems.push(`${label} 不能引用自己`);
  } else if (Array.isArray(templateIds) && !templateIds.includes(node.templateId)) {
    problems.push(`${label} 引用的模板 ${node.templateId} 不存在（可能已被删除）`);
  }
  for (const depId of node.dependencies || []) {
    const up = byId.get(depId);
    if (up && up.kind !== 'agent' && up.kind !== 'input') {
      problems.push(`${label} 的上游只能是任务或文件输入节点`);
    }
  }
  const targets = dependentsOf(node.id);
  if (!targets.length) problems.push(`${label} 还没有连到任何任务`);
  for (const target of targets) {
    if (target.kind !== 'agent') {
      problems.push(`${label} 只能连到任务节点（展开后的出口是普通任务）`);
    }
  }
}

function validateAskUserNode(node, { label, problems }) {
  const checked = validateAskUserSpec({
    question: node.question,
    options: node.options,
    allowMultiple: node.allowMultiple,
    allowFreeText: node.allowFreeText,
    recommendedId: node.recommendedId,
    timeoutMs: node.timeoutMs,
    onTimeout: node.onTimeout,
  });
  for (const problem of checked.problems || []) problems.push(`${label}：${problem.message}`);
}

const NODE_VALIDATORS = {
  agent: validateAgentNode,
  condition: validateConditionNode,
  verify: validateVerifyNode,
  input: validateInputNode,
  output: validateOutputNode,
  join: validateJoinNode,
  subflow: validateSubflowNode,
  ask_user: validateAskUserNode,
};

function validateNode(node, ctx) {
  const label = `${NODE_KIND_LABEL[node.kind] || '节点'}「${node.title || node.id}」`;
  const scoped = { ...ctx, label };
  checkNodeDependencies(node, label, ctx.byId, ctx.problems);
  checkBranchSides(node, label, scoped);
  NODE_VALIDATORS[node.kind]?.(node, scoped);
}

/** 每个节点一份 id 索引，顺带记下重复的 id。 */
function indexNodes(tasks) {
  const byId = new Map();
  const duplicated = new Set();
  for (const node of tasks) {
    if (byId.has(node.id)) duplicated.add(node.id);
    byId.set(node.id, node);
  }
  return { byId, duplicated };
}

/**
 * 某节点沿依赖能到达哪些「条件分支的哪一侧」。汇合判断用它：
 * 同时到达同一条件的两侧，就说明它在等两条互斥的路。
 */
function makeBranchSidesOf(byId) {
  const memo = new Map();
  const walk = (id, seen = new Set()) => {
    if (memo.has(id)) return memo.get(id);
    if (seen.has(id)) return new Map();
    seen.add(id);
    const sides = new Map();
    const node = byId.get(id);
    // 汇合节点是两条互斥路径的合流点：它自己允许同时依赖两侧，条件到这里
    // 就算结清了，不能再往下游传——否则它下面每个任务都会被判成「同时等
    // 两条互斥的路」，if/else 之后的正常流程全被拒。
    if (node?.kind === 'join') {
      memo.set(id, sides);
      return sides;
    }
    if (node?.branch) sides.set(node.branch.ref, new Set([node.branch.matches !== false]));
    for (const dep of node?.dependencies || []) {
      for (const [condId, set] of walk(dep, seen)) {
        if (!sides.has(condId)) sides.set(condId, new Set());
        for (const side of set) sides.get(condId).add(side);
      }
    }
    memo.set(id, sides);
    return sides;
  };
  return walk;
}

/**
 * 结构没问题才编译：编译结果过一遍执行层的校验（描述为空、成环、悬空依赖）。
 * 子工作流的真实图要等模板库展开之后才知道；保存时（传了 resolve）也展开
 * 一次再校验，问题应该在保存时就报，而不是等用户点运行才 400。
 */
function checkCompiledGraph(tasks, { problems, resolve, defaultIndependence = '' }) {
  const hasSubflow = tasks.some((node) => node.kind === 'subflow');
  if (problems.length || (hasSubflow && typeof resolve !== 'function')) return;
  let compiled = null;
  if (hasSubflow) {
    const expanded = expandDesign(tasks, { resolve, checkParams: false });
    if (expanded.problems.length) problems.push(...expanded.problems.slice(0, 6));
    else compiled = compileWorkflowTasks(expanded.tasks, { defaultIndependence });
  } else {
    compiled = compileWorkflowTasks(tasks, { defaultIndependence });
  }
  if (!compiled) return;
  // 模板的节点上限就是执行层的硬上限（32）；不传的话 std 默认是 8，
  // 9 个任务的设计图会在保存时被判「超过上限」。
  const graph = normalizeGraph({ tasks: compiled.tasks }, { maxTasks: GRAPH_LIMITS.hardMaxTasks });
  const verdict = validateGraph(graph);
  if (!verdict.ok) problems.push(...verdict.problems);
  if (!compiled.tasks.length) problems.push('这张图里没有可执行的任务节点');
}

function checkHarnessRefs(tasks, template, { problems, harnessIds, checkDefaults }) {
  const known = new Set(harnessIds);
  if (!known.size) {
    problems.push('这台机器没有可用的 Harness，模板无法执行');
    return;
  }
  for (const node of tasks) {
    for (const [field, label] of [
      ['assignedHarness', node.kind === 'verify' ? '验证者' : '执行者'],
      ['reviewer', '审查者'],
    ]) {
      const id = node[field];
      if (id && !known.has(id)) problems.push(`节点「${node.title || node.id}」的${label}不存在：${id}`);
    }
    const fallback = node.retryPolicy?.fallbackHarness;
    if (fallback && !known.has(fallback)) {
      problems.push(`节点「${node.title || node.id}」的备用执行者不存在：${fallback}`);
    }
  }
  if (!checkDefaults) return;
  for (const id of template.defaults?.harnesses || []) {
    if (!known.has(id)) problems.push(`默认 Harness 不存在：${id}`);
  }
}

/**
 * 校验模板能不能用（A-403 第 10 条 + A-404 的节点结构）。
 *
 * `harnessIds` 必须由调用方给出（config 是唯一事实来源）。空列表不是
 * 「跳过检查」，而是「这台机器没有任何 Harness」——模板同样不可执行。
 */
export function validateTemplate(
  template,
  { harnessIds = [], checkDefaults = true, templateIds = null, resolve = null } = {},
) {
  const problems = [];
  if (!template || typeof template !== 'object') {
    return { ok: false, problems: ['模板不是对象'] };
  }
  if (!template.name) problems.push('模板需要一个名字');
  validateWorkflowMeta(template, problems);
  const tasks = Array.isArray(template.graph?.tasks) ? template.graph.tasks : [];
  if (!tasks.length) {
    return { ok: false, problems: ['模板的任务图是空的'] };
  }

  const { byId, duplicated } = indexNodes(tasks);
  if (duplicated.size) {
    problems.push(`节点 id 重复：${[...duplicated].join('、')}。每个节点必须有唯一 id`);
  }
  if (template.graph?.declared > WORKFLOW_LIMITS.maxNodes) {
    problems.push(`节点数量超过上限（${template.graph.declared} > ${WORKFLOW_LIMITS.maxNodes}）`);
  }

  const dependentsOf = (id) => tasks.filter((node) => (node.dependencies || []).includes(id));
  const ctx = {
    problems,
    byId,
    tasks,
    dependentsOf,
    branchSidesOf: makeBranchSidesOf(byId),
    template,
    templateIds,
  };
  for (const node of tasks) validateNode(node, ctx);

  checkCompiledGraph(tasks, {
    problems,
    resolve,
    defaultIndependence: normalizeTemplateReviewPolicy(template.reviewPolicy).independence,
  });
  checkHarnessRefs(tasks, template, { problems, harnessIds, checkDefaults });

  return { ok: problems.length === 0, problems: problems.slice(0, 12) };
}

/**
 * 校验一次启动的参数（A-403 第 2、6 条）。
 *
 * @returns {{ok: boolean, problems: string[], values: object}}
 */
function missingParam(param, value, { problems, values }) {
  if (!(value === undefined || value === null || value === '')) return false;
  if (param.required) problems.push(`缺少必填参数：${param.label || param.name}`);
  if (param.default !== null) values[param.name] = param.default;
  return true;
}

/** 类型收窄：不合法就记一条问题并返回 null，调用方据此跳过这个参数。 */
function coerceParam(param, value, problems) {
  const label = param.label || param.name;
  if (param.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      problems.push(`参数「${label}」需要数字`);
      return null;
    }
    return n;
  }
  if (param.type === 'boolean') {
    if (typeof value !== 'boolean') {
      problems.push(`参数「${label}」需要 true 或 false`);
      return null;
    }
    return value;
  }
  const one = String(value);
  if (param.type === 'enum') {
    if (!param.options.includes(one)) {
      problems.push(`参数「${label}」只能是：${param.options.join('、')}`);
      return null;
    }
    return one;
  }
  if (param.maxLength && one.length > param.maxLength) {
    problems.push(`参数「${label}」超过 ${param.maxLength} 个字符`);
    return null;
  }
  if (param.pattern) {
    let re = null;
    try {
      re = new RegExp(param.pattern);
    } catch {
      re = null;
    }
    if (re && !re.test(one)) {
      problems.push(`参数「${label}」不符合格式要求`);
      return null;
    }
  }
  return one;
}

export function validateParams(params, input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const problems = [];
  const values = {};
  for (const param of Array.isArray(params) ? params : []) {
    const provided = Object.hasOwn(source, param.name);
    const value = provided ? source[param.name] : param.default;
    if (missingParam(param, value, { problems, values })) continue;
    const coerced = coerceParam(param, value, problems);
    if (coerced === null) continue;
    values[param.name] = coerced;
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

/** 参数替换要覆盖到节点上的所有展示文本：漏一处就会在运行时看到 `{{x}}`。 */
function renderDesignNode(node, values) {
  return {
    ...node,
    title: renderText(node.title, values),
    description: renderText(node.description, values),
    files: (node.files || []).map((file) => renderText(file, values)),
    condition: node.condition ? { ...node.condition, value: renderText(node.condition.value, values) } : null,
  };
}

/**
 * 展开子工作流节点（启动前一次性，执行层看不到这一步）。
 *
 * 规则写死，是为了让「展开后到底跑什么」可以一眼解释清：
 *
 * - 子模板节点照常渲染占位符，id 统一加 `f<序号>_` 前缀，避免与父图撞名；
 * - 子图没有内部依赖的**任务**入口接父级上游；父级下游改为等子图出口；
 *   出口 = 子图里没有别的执行节点依赖它的任务（文件产出不算出口）；
 * - 参数按名字复用父级取值，子模板的必填参数没人给就报错；
 * - 只展开一层：子模板里再出现子工作流直接拒绝，避免出现「展开到一半
 *   才发现深度没有上限」。
 *
 * 返回 `{tasks, problems, aliases}`。`aliases` 是「子节点 id → 展开后的
 * 全部节点 id」，编译后用它补画布映射。
 */
export function expandDesign(
  nodes,
  { resolve = null, depth = 0, values = {}, templateId = '', checkParams = true } = {},
) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.some((node) => node.kind === 'subflow')) {
    return { tasks: list, problems: [], aliases: new Map() };
  }
  const problems = [];
  const out = [];
  const aliases = new Map();
  const replace = new Map();
  let counter = 0;
  // 前缀要和已有 id 不撞：模板允许手工写/导入的节点 id，本来就有人叫 f1_x。
  // 撞名后展开图里会出现两个同 id 任务，按 id 建映射时后者静默覆盖前者。
  const used = new Set(list.map((item) => String(item.id || '')).filter(Boolean));

  for (const node of list) {
    if (node.kind !== 'subflow') {
      out.push(node);
      continue;
    }
    const label = `子工作流「${node.title || node.id}」`;
    // 失败时留一个占位的任务节点：整张图不该因为一个坏节点只剩半张，
    // 用户也要能在画布上看见「问题出在这里」。
    const stub = (note) =>
      out.push({
        ...node,
        kind: 'agent',
        templateId: '',
        description: node.description || `${label}：${note}`,
      });

    const refId = node.templateId || '';
    if (!refId) {
      problems.push(`${label} 还没有选择要引用的模板`);
      stub('未选择模板');
      continue;
    }
    if (templateId && refId === templateId) {
      problems.push(`${label} 不能引用自己`);
      stub('不能引用自己');
      continue;
    }
    if (depth >= 1) {
      problems.push(`${label} 里还有子工作流：只支持一层，不能再嵌套`);
      stub('不支持嵌套');
      continue;
    }
    const child = resolve ? resolve(refId) : null;
    if (!child) {
      problems.push(`${label} 引用的模板 ${refId} 不存在（可能已被删除）`);
      stub('模板不存在');
      continue;
    }
    const childDesign = Array.isArray(child.graph?.tasks) ? child.graph.tasks : [];
    if (childDesign.some((item) => item.kind === 'subflow')) {
      problems.push(`${label} 引用的模板里还有子工作流：只支持一层，不能再嵌套`);
      stub('不支持嵌套');
      continue;
    }
    // 子模板参数与父级共用一个取值空间：同名参数直接沿用。
    // Phase 3：subflow.params 可为每个子参数显式映射（支持 {{parentParam}} 占位符与字面量）。
    let childValues = values;
    if (checkParams) {
      const mapped =
        node.params && typeof node.params === 'object' && !Array.isArray(node.params) ? node.params : null;
      const childInput = {};
      for (const param of Array.isArray(child.params) ? child.params : []) {
        if (mapped && Object.hasOwn(mapped, param.name)) {
          let v = mapped[param.name];
          if (typeof v === 'string') v = renderText(v, values);
          if (param.type === 'number' && typeof v === 'string' && v.trim() !== '') v = Number(v);
          if (param.type === 'boolean' && typeof v === 'string') {
            if (v === 'true') v = true;
            else if (v === 'false') v = false;
          }
          childInput[param.name] = v;
        } else if (Object.hasOwn(values, param.name)) {
          childInput[param.name] = values[param.name];
        }
      }
      const check = validateParams(child.params || [], childInput);
      if (!check.ok) {
        problems.push(`${label} 的参数不满足：${check.problems.join('；')}`);
        stub('参数不满足');
        continue;
      }
      childValues = check.values;
    }

    const childDefault = normalizeTemplateReviewPolicy(child.reviewPolicy).independence;
    const childNodes = childDesign.map((item) => {
      const rendered = renderDesignNode(item, childValues);
      if (rendered.reviewPolicy?.independenceExplicit === true) return rendered;
      // 子模板自己的复核独立性默认值在展开时固化，避免被父模板默认值覆盖。
      return {
        ...rendered,
        reviewPolicy: {
          ...(rendered.reviewPolicy || {}),
          independence: childDefault,
          independenceExplicit: true,
        },
      };
    });
    const childIds = new Set(childNodes.map((item) => item.id));
    // 选一个不与现有 id 撞名的前缀：同一份父图里的多个子流程各占一个。
    let prefix = '';
    do {
      counter += 1;
      prefix = `f${counter}_`;
    } while (childNodes.some((item) => used.has(prefix + item.id)));
    const parentDeps = [...(node.dependencies || [])];
    // 父级上游不能接到文件节点上：那会变成「输入节点有上游」，而 input /
    // output 本来就不是任务。入口按下面的**可执行任务**算，这条检查自然满足。

    const renamed = childNodes.map((item) => {
      const deps = (item.dependencies || []).map((dep) => (childIds.has(dep) ? prefix + dep : dep));
      return {
        ...item,
        id: prefix + item.id,
        dependencies: [...new Set(deps)],
        // 条件分支的引用也要跟着改名，否则展开后指向一个不存在的节点。
        // 直接条件（when.ref）同理：它指向上游任务，漏改会在启动校验时报
        // 「执行条件引用了不存在的任务」，含条件的子模板直接跑不起来。
        branch:
          item.branch && childIds.has(item.branch.ref)
            ? { ...item.branch, ref: prefix + item.branch.ref }
            : item.branch,
        when:
          item.when && childIds.has(item.when.ref)
            ? { ...item.when, ref: prefix + item.when.ref }
            : item.when,
      };
    });
    for (const item of renamed) used.add(item.id);

    // 入口 / 出口按**可执行任务**算，不按设计节点的拓扑算：
    // input / output / condition / verify / join 都不产生任务，只是画布上的
    // 连接件。直接用拓扑会得到两个错误结论：
    //   Input → Agent：入口是 Input，父级上游「接到了文件节点」而被拒；
    //   Agent → Output：Agent 被 Output 依赖，出口只剩 Output（又被排除），
    //   于是「展开后没有可执行的任务节点」。
    // 编译一次拿到的依赖边就是执行层真正会看到的边，用它算才和运行一致。
    const compiled = compileWorkflowTasks(renamed);
    if (!compiled.tasks.length) {
      problems.push(`${label} 展开后没有可执行的任务节点`);
      stub('没有可执行任务');
      continue;
    }
    const dependedOn = new Set(compiled.tasks.flatMap((task) => task.dependencies));
    const entryIds = compiled.tasks.filter((task) => !task.dependencies.length).map((task) => task.id);
    const exitIds = compiled.tasks.filter((task) => !dependedOn.has(task.id)).map((task) => task.id);
    if (!exitIds.length) {
      // 全是任务却找不到出口，只可能是子图里有环。照实拒绝，别把半张图接上。
      problems.push(`${label} 展开后没有可执行的任务节点`);
      stub('没有可执行任务');
      continue;
    }

    // 父级上游接到入口任务上。入口在编译后一定是 Agent（文件节点不产生边），
    // 所以「文件输入不能有上游」这条语义不会被破坏。
    const withParents = parentDeps.length
      ? renamed.map((item) =>
          entryIds.includes(item.id)
            ? { ...item, dependencies: [...new Set([...(item.dependencies || []), ...parentDeps])] }
            : item,
        )
      : renamed;

    replace.set(node.id, exitIds);
    aliases.set(
      node.id,
      renamed.map((item) => item.id),
    );
    out.push(...withParents);
  }

  // 第二遍：父级原来依赖子节点的，改成依赖子图出口。
  const tasks = out.map((node) => {
    if (!(node.dependencies || []).some((dep) => replace.has(dep))) return node;
    const deps = [];
    for (const dep of node.dependencies) {
      if (replace.has(dep)) deps.push(...replace.get(dep));
      else deps.push(dep);
    }
    return { ...node, dependencies: [...new Set(deps)] };
  });

  return { tasks, problems, aliases };
}

/**
 * 模板 + 参数 → 一次运行的输入。
 *
 * 任务图的文本会做占位符替换，然后编译成执行图：验证 → 复核者，
 * 条件 → when，文件节点 → 输入/产出清单。
 * 有任务图时强制 `lead`：`#lead` 的 preset 分支就是「按现成图执行」，
 * 用别的模式会让模板里的依赖关系被忽略。
 */
export function renderTemplate(template, input = {}, { resolve = null } = {}) {
  const check = validateParams(template.params, input);
  if (!check.ok) return { ok: false, stage: 'params', problems: check.problems };
  const values = check.values;
  const rendered = (template.graph?.tasks || []).map((node) => renderDesignNode(node, values));
  // 子工作流在编译前展开：执行层看到的必须是一张普通任务图，
  // 调度器、复核、条件与汇合都不用知道「子工作流」这个概念。
  const expanded = expandDesign(rendered, {
    resolve,
    values,
    templateId: template.id || '',
  });
  if (expanded.problems.length) {
    // stage 让调用方把「参数不对」与「子工作流展开不了」分开报：
    // 两者都是 400，但用户要改的地方完全不同。
    return { ok: false, stage: 'expand', problems: expanded.problems.slice(0, 8) };
  }
  const templateIndependence = normalizeTemplateReviewPolicy(template.reviewPolicy).independence;
  const compiled = compileWorkflowTasks(expanded.tasks, {
    defaultIndependence: templateIndependence,
    requiredCapabilities: template.requiredCapabilities || [],
    domain: template.domain || '',
  });
  // 子节点自己不产生任务：把画布映射指到它展开出来的全部任务，
  // 界面才能把运行状态贴回那个节点。
  for (const [subflowId, childIds] of expanded.aliases) {
    // 去重：条件/汇合节点会把同一批下游任务映射好几次，重复 id 只会让
    // 状态聚合多算几遍，还可能提前撞上落盘时的 32 条上限。
    compiled.nodeMap[subflowId] = [...new Set(childIds.flatMap((id) => compiled.nodeMap[id] || []))];
  }
  if (!compiled.tasks.length) {
    return {
      ok: false,
      stage: 'empty',
      problems: ['这张图里没有可执行的任务节点（只有文件或条件节点）'],
    };
  }
  const prompt =
    renderText(template.promptTemplate, values) ||
    `按工作流模板「${template.name}」执行 ${compiled.tasks.length} 个任务。`;
  return {
    ok: true,
    values,
    prompt,
    graph: { tasks: compiled.tasks, nodeMap: compiled.nodeMap },
    // 渲染后的设计节点：编排层把它存进运行记录，「保存为模板」时原样取回。
    // 用渲染后的版本而不是模板原文——参数已经在标题、描述、条件里替换过。
    design: { tasks: rendered, nodeMap: compiled.nodeMap },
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
  const tasks = template.graph?.tasks || [];
  const counts = {};
  for (const node of tasks) counts[node.kind || 'agent'] = (counts[node.kind || 'agent'] || 0) + 1;
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    domain: template.domain || '',
    tags: Array.isArray(template.tags) ? [...template.tags] : [],
    riskLevel: template.riskLevel || 'medium',
    requiredCapabilities: Array.isArray(template.requiredCapabilities)
      ? [...template.requiredCapabilities]
      : [],
    recommendedHarnesses: Array.isArray(template.recommendedHarnesses)
      ? [...template.recommendedHarnesses]
      : [],
    reviewPolicy: template.reviewPolicy || null,
    version: template.version,
    params: template.params.length,
    tasks: tasks.length,
    nodes: counts,
    harnesses: [...(template.defaults?.harnesses || [])],
    mode: template.defaults?.mode || 'lead',
    updatedAt: template.updatedAt,
  };
}

export { GRAPH_LIMITS } from '../task-graph/schema.js';
export { WORKFLOW_META_LIMITS, RISK_LEVELS, normalizeWorkflowMeta, validateWorkflowMeta } from './meta.js';
export { templateFingerprint } from './fingerprint.js';
