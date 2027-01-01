/**
 * 无任务图运行（广播 / 接力 / 圆桌）的失败步骤续跑计划（P1-7）。
 *
 * 只做判断，不执行、不写盘。目标不是「整轮重来」，而是找出哪些参与者
 * 失败 / 未完成 / 未执行，复用已完成的成果，把它们合并回原运行记录。
 *
 * 覆盖范围（诚实边界）：
 * - 广播：只重跑未完成的参与者（每个 harness 取最新一次尝试）；
 * - 接力：从第一个未完成/未执行的棒次开始顺次重跑（前面已完成的输出作为上下文）；
 * - 圆桌：只重跑**最后一轮**里未完成的参与者，并复用同轮/上一轮已完成发言；
 *   不自动补跑未开始的后续轮次；
 * - 有任务图的运行明确拒绝（继续使用原有 resume/retry/rerun 语义）。
 */

import { isTerminal, STATES } from './status.js';

const GRAPHLESS_MODES = new Set(['broadcast', 'relay', 'roundtable']);
const DONE = STATES.COMPLETED;

const str = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const hasOutput = (step) => Boolean(step && String(step.output || '').trim());
const isCompleted = (step) => Boolean(step && step.state === DONE && hasOutput(step));
const activeStepsOf = (run) =>
  (Array.isArray(run?.steps) ? run.steps : []).filter(
    (step) => step && typeof step === 'object' && !step.supersededBy,
  );

function reject(code, detail, params = {}) {
  return {
    ok: false,
    code,
    detail,
    params,
    summary: detail,
    targets: [],
    reused: [],
  };
}

function harnessOrder(run, steps) {
  const ids = [];
  for (const id of Array.isArray(run?.harnessIds) ? run.harnessIds : []) {
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  }
  for (const step of steps) {
    const id = str(step?.harnessId, 40);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 每个 harness 的最新一步（按步骤出现顺序，后面覆盖前面）。 */
function latestByHarness(steps, filter = () => true) {
  const map = new Map();
  for (const step of steps) {
    if (!filter(step)) continue;
    const id = str(step.harnessId, 40);
    if (!id) continue;
    map.set(id, step);
  }
  return map;
}

function targetOf(harnessId, step, { round = 1, reason = '' } = {}) {
  const state = step ? str(step.state, 20) : '';
  const derived =
    reason ||
    (!step
      ? 'not_started'
      : state === DONE && !hasOutput(step)
        ? 'empty_output'
        : str(step.reason, 60) || str(step.failure?.kind, 60) || 'failed');
  return {
    harnessId,
    name: str(step?.name, 60) || harnessId,
    stepId: str(step?.id, 40),
    label: str(step?.label, 60),
    attempt: Math.max(1, Number(step?.attempt) || 1),
    round: round || 1,
    state,
    reason: derived,
    error: str(step?.error, 200),
  };
}

function reusedOf(harnessId, step, round = 1) {
  return {
    harnessId,
    name: str(step?.name, 60) || harnessId,
    stepId: str(step?.id, 40),
    round: round || 1,
    outputChars: String(step?.output || '').length,
  };
}

function summarizePlan({ mode, targets, reused, round }) {
  const names = targets.map((item) => item.name || item.harnessId).join('、');
  const reusedNames = reused.map((item) => item.name || item.harnessId).join('、');
  const roundText = mode === 'roundtable' && round > 1 ? `第 ${round} 轮 ` : '';
  return (
    `将重跑${roundText} ${targets.length} 个失败或未完成的参与者` +
    (names ? `（${names}）` : '') +
    `，复用 ${reused.length} 个已完成参与者` +
    (reusedNames ? `（${reusedNames}）` : '')
  );
}

function planRelayTargets(order, latest) {
  const firstIncomplete = order.findIndex((id) => !isCompleted(latest.get(id)));
  if (firstIncomplete === -1) return null;
  const targets = [];
  const reused = [];
  for (let index = 0; index < order.length; index += 1) {
    const id = order[index];
    const step = latest.get(id);
    if (index < firstIncomplete) {
      reused.push(reusedOf(id, step, 1));
      continue;
    }
    const afterIncomplete = index > firstIncomplete && isCompleted(step);
    targets.push(
      targetOf(id, step, {
        round: 1,
        reason: !step ? 'not_started' : afterIncomplete ? 'after_incomplete' : '',
      }),
    );
  }
  return { targets, reused };
}

export function buildStepResumePlan(run) {
  if (!run || typeof run !== 'object') return reject('run_missing', '找不到这次运行');
  if (Array.isArray(run.graph?.tasks) && run.graph.tasks.length) {
    return reject('has_graph', '这次运行有任务图，请继续使用「续跑 / 重跑节点」入口');
  }
  if (!isTerminal(run.state)) {
    return reject('run_active', '这次运行还在进行中，先停掉或等它结束再重跑未完成步骤');
  }
  const mode = str(run.mode, 20);
  if (!GRAPHLESS_MODES.has(mode)) {
    return reject(
      'unsupported_mode',
      `当前只支持广播 / 接力 / 圆桌的无任务图运行续跑（这次是 ${mode || '未知模式'}）；有任务图或主管/续跑模式请使用原有续跑 / 重跑入口`,
    );
  }
  const steps = activeStepsOf(run);
  let order = harnessOrder(run, steps);
  if (mode === 'relay') {
    const segmentIds = (Array.isArray(run.relaySegments) ? run.relaySegments : [])
      .map((item) => str(item?.harnessId, 40))
      .filter(Boolean);
    if (segmentIds.length) order = [...new Set([...segmentIds, ...order])];
  }
  if (!order.length) return reject('no_harness', '这次运行没有记录参与者，无法重跑');
  const synthesize = {
    // 接力模式没有汇总步骤；即使 run.synthesize 因默认值记录为 true 也不应展示/触发汇总。
    enabled: Boolean(run.synthesize) && mode !== 'relay',
    state: str(run.synthesis?.state, 20),
  };

  let targets = [];
  let reused = [];
  let round = 1;

  if (mode === 'relay') {
    const latest = latestByHarness(steps, (step) => Number(step.round || 1) === 1);
    const planned = planRelayTargets(order, latest);
    if (!planned) {
      return reject('nothing_to_rerun', '所有接力棒次都已完成，没有需要重跑的步骤');
    }
    targets = planned.targets;
    reused = planned.reused;
  } else {
    if (mode === 'roundtable') {
      const withRound = steps.filter((step) => Number(step.round) >= 1);
      round = withRound.length ? Math.max(...withRound.map((step) => Number(step.round) || 1)) : 1;
    }
    const latest = latestByHarness(
      steps,
      mode === 'roundtable'
        ? (step) => Number(step.round || 1) === round
        : (step) => Number(step.round || 1) === 1,
    );
    for (const id of order) {
      const step = latest.get(id);
      if (isCompleted(step)) reused.push(reusedOf(id, step, round));
      else targets.push(targetOf(id, step, { round }));
    }
  }

  if (!targets.length) {
    return reject(
      'nothing_to_rerun',
      mode === 'roundtable'
        ? '最后一轮的参与者都已完成，没有需要重跑的步骤（本入口不会自动补跑未开始的轮次）'
        : '所有参与者都已完成，没有需要重跑的步骤',
    );
  }

  return {
    ok: true,
    mode,
    round,
    targets,
    reused,
    synthesize,
    summary: summarizePlan({ mode, targets, reused, round }),
  };
}

export const STEP_RESUME_MODES = [...GRAPHLESS_MODES];
