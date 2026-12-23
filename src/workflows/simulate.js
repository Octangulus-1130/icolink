/**
 * 工作流模拟测试模式（C-02）。
 *
 * 目标：不启动任何真实模型 / Harness，用确定性模拟执行验证工作流的任务图：
 * 依赖关系、条件分支（when）、汇合策略（all/any/quorum）、参数替换、文件
 * 输入/输出与预期交付物对比，以及失败 / 超时 / 错误 / 复核路径的可复现结果。
 *
 * 复用：
 * - `workflows/schema.js` 的 normalizeTemplate / validateTemplate / renderTemplate
 *   （与正式启动走同一套参数校验、子工作流展开和编译）；
 * - `task-graph/executor.js` 的 `runGraph`（注入模拟 execute / review 回调，
 *   调度、依赖、汇合、失败传播与复核修订循环全部沿用真实执行器）。
 *
 * 隔离：本模块是纯内存执行，不写 Store、不创建 run、不读/写工作目录，也不
 * 调用 runner/orchestrator；结果明确标记 `kind: 'simulation'` 与
 * `realHarnessesUsed: false`，不进入正式运行列表/统计。
 */

import { redactBoundedText } from '../redact-value.js';
import { GRAPH_LIMITS, normalizeGraph, validateGraph } from '../task-graph/schema.js';
import { evaluateCondition } from '../task-graph/condition.js';
import { runGraph } from '../task-graph/executor.js';
import { renderTemplate, validateTemplate } from './schema.js';
import { templateFingerprint } from './fingerprint.js';
import { compareDeliverables } from './deliverables.js';

export const SIMULATION_LIMITS = Object.freeze({
  maxOutcomeEntries: 32,
  maxOutputChars: 8000,
  maxResultOutputChars: 1200,
  maxResultErrorChars: 400,
  maxArtifactItems: 16,
  maxArtifactChars: 200,
  maxEvents: 80,
});

export const SIMULATION_OUTCOMES = Object.freeze([
  'ok',
  'fail',
  'timeout',
  'error',
  'request_changes',
  'reject',
  'unreviewed',
]);

const OUTCOME_ALIASES = {
  ok: 'ok',
  success: 'ok',
  pass: 'ok',
  fail: 'fail',
  failed: 'fail',
  timeout: 'timeout',
  timed_out: 'timeout',
  error: 'error',
  throw: 'error',
  request_changes: 'request_changes',
  revise: 'request_changes',
  reject: 'reject',
  unreviewed: 'unreviewed',
};

const textOf = (value, max) => (typeof value === 'string' ? redactBoundedText(value, max) : '');

/** 模拟执行不需要本机真的装了 Harness：只做模板结构校验，把引用名当作合法标识。 */
export function harnessIdsForSimulation(template) {
  const out = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) out.add(value.trim().slice(0, 40));
  };
  for (const id of Array.isArray(template?.defaults?.harnesses) ? template.defaults.harnesses : []) add(id);
  for (const node of Array.isArray(template?.graph?.tasks) ? template.graph.tasks : []) {
    add(node?.assignedHarness);
    add(node?.reviewer);
    add(node?.retryPolicy?.fallbackHarness);
  }
  if (!out.size) out.add('simulated-harness');
  return [...out];
}

function generatedStringParam(param, name) {
  const max = Number(param.maxLength) > 0 ? Math.min(2000, Number(param.maxLength)) : 200;
  const candidates = ['test', `test-${name}`, 'sample', 'a', '1'];
  let re = null;
  if (typeof param.pattern === 'string' && param.pattern) {
    try {
      re = new RegExp(param.pattern);
    } catch {
      re = null;
    }
  }
  for (const base of candidates) {
    const candidate = base.slice(0, max);
    if (!re || re.test(candidate)) return candidate;
  }
  return candidates[0].slice(0, max);
}

function generatedValue(param, name) {
  if (param.type === 'enum') {
    return Array.isArray(param.options) && param.options.length ? param.options[0] : 'test';
  }
  if (param.type === 'number') return Number.isFinite(Number(param.default)) ? Number(param.default) : 1;
  if (param.type === 'boolean') return true;
  return generatedStringParam(param, name);
}

/**
 * 固定测试输入：显式传入的值优先；缺失的必填/无默认值参数按类型生成确定值。
 * 这样用户刚保存模板、参数还没填全时也能直接做一次模拟测试。
 */
export function fixedTestInputs(template, provided = {}) {
  const source = provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {};
  const values = {};
  const autoFilled = [];
  for (const param of Array.isArray(template?.params) ? template.params : []) {
    if (!param || typeof param.name !== 'string' || !param.name) continue;
    const has = Object.hasOwn(source, param.name);
    const value = has ? source[param.name] : undefined;
    const missingValue = value === undefined || value === null || value === '';
    if (!missingValue) {
      values[param.name] = value;
      continue;
    }
    if (param.default !== null && param.default !== undefined) {
      values[param.name] = param.default;
      continue;
    }
    values[param.name] = generatedValue(param, param.name);
    autoFilled.push(param.name);
  }
  return { values, autoFilled };
}

function taskIdSet(template) {
  const ids = new Set();
  for (const node of Array.isArray(template?.graph?.tasks) ? template.graph.tasks : []) {
    if (typeof node?.id === 'string' && node.id) ids.add(node.id);
  }
  return ids;
}

function sanitizeOutcomes(body, taskIds) {
  const outcomes = new Map();
  const raw = body?.outcomes;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        ok: false,
        code: 'simulation_input_invalid',
        problems: ['outcomes 必须是任务 id 到结果的映射'],
      };
    }
    const entries = Object.entries(raw);
    if (entries.length > SIMULATION_LIMITS.maxOutcomeEntries) {
      return {
        ok: false,
        code: 'simulation_input_invalid',
        problems: [`outcomes 最多 ${SIMULATION_LIMITS.maxOutcomeEntries} 项`],
      };
    }
    for (const [id, value] of entries) {
      if (!taskIds.has(id)) continue;
      const normalized =
        OUTCOME_ALIASES[
          String(value || '')
            .trim()
            .toLowerCase()
        ];
      if (!normalized) {
        return {
          ok: false,
          code: 'simulation_input_invalid',
          problems: [`任务 ${id} 的模拟结果不合法：${String(value).slice(0, 40)}`],
        };
      }
      outcomes.set(id, normalized);
    }
  }
  for (const [field, outcome] of [
    ['failTaskId', 'fail'],
    ['timeoutTaskId', 'timeout'],
    ['errorTaskId', 'error'],
  ]) {
    const id = body?.[field];
    if (typeof id === 'string' && taskIds.has(id)) outcomes.set(id, outcome);
  }
  return { ok: true, outcomes };
}

function sanitizeStringMap(raw, taskIds, field, maxChars) {
  const map = new Map();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: [`${field} 必须是任务 id 到字符串的映射`] };
  }
  const entries = Object.entries(raw);
  if (entries.length > SIMULATION_LIMITS.maxOutcomeEntries) {
    return {
      ok: false,
      problems: [`${field} 最多 ${SIMULATION_LIMITS.maxOutcomeEntries} 项`],
    };
  }
  for (const [id, value] of entries) {
    if (!taskIds.has(id)) continue;
    if (typeof value !== 'string') return { ok: false, problems: [`${field} 的任务 ${id} 必须是字符串`] };
    map.set(id, value.slice(0, maxChars));
  }
  return { ok: true, map };
}

function sanitizeArtifactMap(raw, taskIds) {
  const map = new Map();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: ['artifacts 必须是任务 id 到路径数组的映射'] };
  }
  const entries = Object.entries(raw);
  if (entries.length > SIMULATION_LIMITS.maxOutcomeEntries) {
    return {
      ok: false,
      problems: [`artifacts 最多 ${SIMULATION_LIMITS.maxOutcomeEntries} 项`],
    };
  }
  for (const [id, value] of entries) {
    if (!taskIds.has(id)) continue;
    if (!Array.isArray(value)) return { ok: false, problems: [`artifacts 的任务 ${id} 必须是数组`] };
    const list = [];
    for (const item of value.slice(0, SIMULATION_LIMITS.maxArtifactItems)) {
      if (typeof item !== 'string') continue;
      const one = item.trim().slice(0, SIMULATION_LIMITS.maxArtifactChars);
      if (one && !list.includes(one)) list.push(one);
    }
    map.set(id, list);
  }
  return { ok: true, map };
}

export function sanitizeSimulationOptions(body, template) {
  const taskIds = taskIdSet(template);
  const outcomes = sanitizeOutcomes(body, taskIds);
  if (!outcomes.ok) return outcomes;
  const outputs = sanitizeStringMap(body?.outputs, taskIds, 'outputs', SIMULATION_LIMITS.maxOutputChars);
  if (!outputs.ok) {
    return { ok: false, code: 'simulation_input_invalid', problems: outputs.problems };
  }
  const artifacts = sanitizeArtifactMap(body?.artifacts, taskIds);
  if (!artifacts.ok) {
    return { ok: false, code: 'simulation_input_invalid', problems: artifacts.problems };
  }
  const provided = body?.params ?? body?.testInputs;
  if (provided !== undefined && provided !== null) {
    if (typeof provided !== 'object' || Array.isArray(provided)) {
      return { ok: false, code: 'workflow_param_invalid', problems: ['测试参数必须是对象'] };
    }
  }
  return {
    ok: true,
    providedParams: provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {},
    outcomes: outcomes.outcomes,
    outputs: outputs.map,
    artifacts: artifacts.map,
  };
}

function defaultSimulatedOutput(task) {
  return `[模拟输出] ${task.id} ${task.title || ''}\n通过 / PASS`;
}

function makeSimulatedExecutor(options) {
  const { outcomes, outputs, artifacts } = options;
  const skippedTasks = new Set();
  return async (task, ctx) => {
    const guard = evaluateCondition(task, (id) => ctx.graph.get(id), skippedTasks);
    if (task.when && guard.action !== 'fail') task.conditionEvaluated = true;
    if (guard.action === 'skip') {
      skippedTasks.add(task.id);
      task.skipped = true;
      return { ok: true, skipped: true, output: `【已跳过】${guard.reason}`, artifacts: [] };
    }
    if (guard.action === 'fail') return { ok: false, error: guard.reason };

    const outcome = outcomes.get(task.id) || 'ok';
    if (outcome === 'error') throw new Error(`模拟执行错误：任务 ${task.id}`);
    if (outcome === 'fail') return { ok: false, error: `模拟失败：任务 ${task.id}` };
    if (outcome === 'timeout') return { ok: false, error: `模拟超时：任务 ${task.id}` };
    const produced = artifacts.has(task.id)
      ? [...artifacts.get(task.id)]
      : Array.isArray(task.expectedOutput)
        ? [...task.expectedOutput]
        : [];
    const output = outputs.has(task.id) ? outputs.get(task.id) : defaultSimulatedOutput(task);
    return { ok: true, output, artifacts: produced };
  };
}

function simulatedReviewOf(task, ctx, outcomes) {
  if (!task.reviewer) return null;
  const outcome = outcomes.get(task.id) || 'ok';
  const base = {
    executorId: ctx.executorId || task.assignedHarness || 'simulated-executor',
    reviewerId: task.reviewer,
    executorHarnessId: ctx.executorId || task.assignedHarness || 'simulated-executor',
    reviewerHarnessId: task.reviewer,
    independenceOk: true,
    policy: task.reviewPolicy?.independence,
  };
  if (outcome === 'unreviewed') {
    return {
      ...base,
      status: 'UNREVIEWED',
      independenceOk: false,
      reasonCode: 'simulated_unreviewed',
      raw: '模拟复核未完成',
    };
  }
  if (outcome === 'reject') {
    return {
      ...base,
      status: 'REJECT',
      issues: [{ severity: 'high', description: '模拟复核拒绝' }],
      reasonCode: 'simulated_reject',
      reason: '模拟复核拒绝',
    };
  }
  if (outcome === 'request_changes' && ctx.revision === 0) {
    return {
      ...base,
      status: 'REQUEST_CHANGES',
      issues: [{ severity: 'medium', description: '模拟复核要求修改' }],
      reasonCode: 'simulated_request_changes',
      reason: '模拟复核要求修改（下一版通过）',
    };
  }
  return { ...base, status: 'PASS', reasonCode: 'simulated_pass', reason: '模拟复核通过' };
}

function taskResultOf(task, index) {
  const reviews = (Array.isArray(task.reviews) ? task.reviews : []).slice(-8).map((review) => ({
    revision: Number(review?.revision) || 0,
    status: String(review?.status || '').slice(0, 20),
    independenceOk: review?.independenceOk === true,
    reason: textOf(review?.reason || review?.raw || '', 200),
    issues: Array.isArray(review?.issues) ? review.issues.length : 0,
  }));
  return {
    id: String(task.id || `task-${index + 1}`).slice(0, 40),
    title: textOf(task.title || '', 80),
    description: textOf(task.description || '', 400),
    status: String(task.status || '').slice(0, 20),
    skipped: task.skipped === true,
    attempts: Number(task.attempts) || 0,
    harnessId: typeof task.assignedHarness === 'string' ? task.assignedHarness.slice(0, 40) : '',
    simulated: true,
    dependencies: Array.isArray(task.dependencies) ? task.dependencies.slice(0, 32) : [],
    expectedOutput: Array.isArray(task.expectedOutput) ? task.expectedOutput.slice(0, 16) : [],
    inputArtifacts: Array.isArray(task.inputArtifacts) ? task.inputArtifacts.slice(0, 16) : [],
    artifacts: Array.isArray(task.artifacts) ? task.artifacts.slice(0, 32) : [],
    output: textOf(task.output || '', SIMULATION_LIMITS.maxResultOutputChars),
    error: textOf(task.error || '', SIMULATION_LIMITS.maxResultErrorChars),
    when: task.when ? { ...task.when } : null,
    join: task.join ? { ...task.join } : null,
    reviewer: typeof task.reviewer === 'string' ? task.reviewer.slice(0, 40) : '',
    reviewPolicy: task.reviewPolicy ? { ...task.reviewPolicy } : null,
    reviews,
  };
}

function declaredInputsOf(template) {
  const out = [];
  const seen = new Set();
  for (const node of Array.isArray(template?.graph?.tasks) ? template.graph.tasks : []) {
    if (node?.kind !== 'input') continue;
    for (const file of Array.isArray(node.files) ? node.files : []) {
      if (typeof file !== 'string' || !file.trim()) continue;
      const one = file.trim().slice(0, 200);
      if (seen.has(one)) continue;
      seen.add(one);
      out.push(one);
    }
  }
  return out.slice(0, 32);
}

function simulationFailure(code, problems, meta = {}) {
  return {
    ok: false,
    kind: 'simulation',
    simulated: true,
    realHarnessesUsed: false,
    verifiedRealModel: false,
    code,
    problems: Array.isArray(problems) ? problems.slice(0, 8) : [String(problems || code)],
    ...meta,
  };
}

/**
 * 运行一次确定性模拟测试。
 *
 * @param {object} core  { workflows: { get(id) } }
 * @param {object} template 归一化后的模板
 * @param {object} [body]   { params/testInputs, outcomes, outputs, artifacts, failTaskId, timeoutTaskId, errorTaskId }
 */
export async function simulateWorkflow(core, template, body = {}) {
  if (!template) return simulationFailure('workflow_missing', ['找不到这个工作流模板']);
  const verdict = validateTemplate(template, { harnessIds: harnessIdsForSimulation(template) });
  if (!verdict.ok) return simulationFailure('workflow_invalid', verdict.problems);

  const options = sanitizeSimulationOptions(body && typeof body === 'object' ? body : {}, template);
  if (!options.ok) return simulationFailure(options.code, options.problems);

  const inputs = fixedTestInputs(template, options.providedParams);
  const rendered = renderTemplate(template, inputs.values, {
    resolve: (id) => core?.workflows?.get?.(id) || null,
  });
  if (!rendered.ok) {
    const code = rendered.stage === 'expand' ? 'workflow_subflow_invalid' : 'workflow_param_invalid';
    return simulationFailure(code, rendered.problems);
  }

  const compiled = {
    tasks: rendered.graph.tasks,
    maxTasks: GRAPH_LIMITS.hardMaxTasks,
    declared: rendered.graph.tasks.length,
  };
  const normalized = normalizeGraph(compiled, { maxTasks: GRAPH_LIMITS.hardMaxTasks });
  const graphVerdict = validateGraph(normalized);
  if (!graphVerdict.ok) return simulationFailure('workflow_invalid', graphVerdict.problems);

  const events = [];
  const outcome = await runGraph(normalized, {
    execute: makeSimulatedExecutor(options),
    review: async (task, ctx) => simulatedReviewOf(task, ctx, options.outcomes),
    quality: false,
    concurrency: 4,
    onEvent: (event) => {
      if (events.length < SIMULATION_LIMITS.maxEvents) events.push(event?.type || '');
    },
  });

  const tasks = outcome.graph.tasks.map(taskResultOf);
  const deliverables = compareDeliverables({
    expectedDeliverables: Array.isArray(template.expectedDeliverables) ? template.expectedDeliverables : [],
    tasks: outcome.graph.tasks,
  });
  const fingerprint = templateFingerprint(template);
  const redactedInputs = {};
  for (const [key, value] of Object.entries(inputs.values)) {
    redactedInputs[key] = typeof value === 'string' ? redactBoundedText(value, 1000) : value;
  }
  return {
    ok: outcome.ok,
    kind: 'simulation',
    simulated: true,
    realHarnessesUsed: false,
    verifiedRealModel: false,
    note: '确定性模拟执行：只验证任务图结构、参数替换、条件/汇合与交付物对比，不代表真实模型或 Harness 能力。',
    workflowId: template.id || '',
    workflowName: template.name || '',
    workflowVersion: Number(template.version) || 1,
    workflowFingerprint: fingerprint,
    params: redactedInputs,
    autoFilled: inputs.autoFilled,
    prompt: textOf(rendered.prompt, 2000),
    declaredInputs: declaredInputsOf(template),
    tasks,
    stats: outcome.stats,
    progress: outcome.progress,
    deliverables,
    finalState: outcome.ok ? 'COMPLETED' : 'FAILED',
    events,
    generatedAt: new Date().toISOString(),
  };
}
