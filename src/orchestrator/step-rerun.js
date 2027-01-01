/**
 * 无任务图运行续跑的执行段（P1-7）。
 *
 * 只负责按模式组装提示词并调用注入的 runStep，把旧步骤与重跑尝试的
 * supersededBy / retryOf 关系交给调用方落盘；状态、预算、终态仍由编排层管。
 */

import { buildTaskContext, resolveContextBudget } from '../context-budget.js';
import {
  STRATEGY_PROMPT_CAP,
  cleanStepOutput,
  relayPrompt,
  relaySegmentPrompt,
  roundtablePrompt,
} from './prompts.js';

const completedWithOutput = (step) =>
  Boolean(step) && step.state === 'COMPLETED' && Boolean(String(step.output || '').trim());

export function activeRunSteps(run) {
  return (Array.isArray(run?.steps) ? run.steps : []).filter(
    (step) => step && typeof step === 'object' && !step.supersededBy,
  );
}

function roleSpecOf(run, harnessId) {
  const list = Array.isArray(run?.roundtableRoles) ? run.roundtableRoles : [];
  return list.find((item) => item && item.harnessId === harnessId) || null;
}

function roundtablePromptFor({ run, plan, target, harness, basePrompt, settings }) {
  const round = plan.round || 1;
  const roleSpec = roleSpecOf(run, target.harnessId);
  if (round <= 1) {
    return {
      prompt: roleSpec ? roundtablePrompt(basePrompt, 1, [], [], '', roleSpec) : basePrompt,
      context: null,
      hasPeerOutput: false,
      roleSpec,
    };
  }
  const previous = activeRunSteps(run).filter(
    (step) => Number(step.round || 1) === round - 1 && completedWithOutput(step),
  );
  const others = previous
    .filter((step) => step.harnessId !== target.harnessId)
    .map((step) => ({
      harnessId: step.harnessId,
      name: step.name || step.harnessId,
      output: step.output,
      artifacts: [],
    }));
  const roundBudget = resolveContextBudget({ harness, settings });
  const digestRoom = Math.max(1_000, STRATEGY_PROMPT_CAP - basePrompt.length - 1_500);
  const roundCtx = buildTaskContext({
    upstream: others.map((item) => ({
      id: item.harnessId,
      title: item.name,
      output: cleanStepOutput(item.output),
      artifacts: item.artifacts || [],
    })),
    budgetChars: Math.min(roundBudget.chars, digestRoom),
  });
  return {
    prompt: roundtablePrompt(basePrompt, round, others, [], roundCtx.text || '', roleSpec),
    context: roundCtx.stats || null,
    hasPeerOutput: others.length > 0,
    roleSpec,
  };
}

function retryOptions(target) {
  const priorAttempt = target.stepId && Number(target.attempt) >= 1 ? Number(target.attempt) + 1 : 1;
  return {
    ...(priorAttempt > 1 ? { attempt: priorAttempt } : {}),
    ...(target.stepId ? { retryOf: target.stepId } : {}),
    ...(target.label ? { label: target.label } : {}),
  };
}

async function runBroadcastTargets({ plan, basePrompt, runOne }) {
  await Promise.all(plan.targets.map((target) => runOne(target, { prompt: basePrompt })));
}

function lastReusedOutput(run, plan) {
  const reusedIds = plan.reused.map((item) => item.stepId).filter(Boolean);
  const lastId = reusedIds.length ? reusedIds[reusedIds.length - 1] : '';
  if (!lastId) return { output: '', name: '' };
  const step = activeRunSteps(run).find((item) => item.id === lastId);
  if (!completedWithOutput(step)) return { output: '', name: '' };
  return { output: String(step.output || ''), name: step.name || step.harnessId || '' };
}

async function runRelayTargets({ run, plan, harnessById, basePrompt, runOne, isCancelled }) {
  let previousState = lastReusedOutput(run, plan);
  previousState.artifacts = [];
  const lastHarnessId = plan.targets[plan.targets.length - 1]?.harnessId || '';
  const segments = Array.isArray(run?.relaySegments) ? run.relaySegments : [];
  for (const target of plan.targets) {
    if (isCancelled()) break;
    const harness = harnessById.get(target.harnessId);
    const segment = segments.find((item) => item && item.harnessId === target.harnessId) || null;
    const segmentIndex = segment ? segments.indexOf(segment) : -1;
    const stepPrompt = segment
      ? relaySegmentPrompt(basePrompt, segment, {
          index: Math.max(0, segmentIndex),
          total: segments.length,
          isLast: target.harnessId === lastHarnessId,
          previous: previousState.output
            ? { output: previousState.output, artifacts: previousState.artifacts }
            : null,
          previousName: previousState.name,
        })
      : previousState.output
        ? relayPrompt(basePrompt, previousState.name, previousState.output)
        : basePrompt;
    const result = await runOne(target, {
      prompt: stepPrompt,
      isLast: target.harnessId === lastHarnessId,
    });
    if (!result) continue;
    if (result.state === 'CANCELLED') break;
    if (result.state === 'COMPLETED' && String(result.output || '').trim()) {
      previousState = {
        output: String(result.output || ''),
        name: harness?.name || target.name || target.harnessId,
        artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
      };
      continue;
    }
    break;
  }
}

async function runRoundtableTargets({ run, plan, harnessById, settings, basePrompt, runOne }) {
  await Promise.all(
    plan.targets.map((target) => {
      const harness = harnessById.get(target.harnessId);
      if (!harness) return Promise.resolve(null);
      const composed = roundtablePromptFor({
        run,
        plan,
        target,
        harness,
        basePrompt,
        settings,
      });
      return runOne(target, {
        prompt: composed.prompt,
        round: plan.round || 1,
        context: composed.context,
        hasPeerOutput: composed.hasPeerOutput,
        ...(composed.roleSpec ? { roundtableRole: composed.roleSpec } : {}),
      });
    }),
  );
}

/**
 * 执行计划里的目标步骤；返回 { results, invoked }。
 * 接力按原顺序串行并沿用已完成前序输出；广播/圆桌并行；取消时立即停手。
 */
export async function executeStepRerunPlan({
  run,
  plan,
  harnessById,
  settings = null,
  basePrompt,
  runStep,
  markSuperseded,
  isCancelled = () => false,
}) {
  const results = [];
  const invoked = [];
  const runOne = async (target, options) => {
    if (isCancelled()) return null;
    const harness = harnessById.get(target.harnessId);
    if (!harness) return null;
    const result = await runStep(harness, { ...retryOptions(target), ...options });
    if (target.stepId && result?.id) markSuperseded?.(target.stepId, result.id);
    if (result) results.push(result);
    invoked.push(target);
    return result;
  };

  if (plan.mode === 'broadcast') {
    await runBroadcastTargets({ plan, basePrompt, runOne });
  } else if (plan.mode === 'relay') {
    await runRelayTargets({ run, plan, harnessById, basePrompt, runOne, isCancelled });
  } else if (plan.mode === 'roundtable') {
    await runRoundtableTargets({ run, plan, harnessById, settings, basePrompt, runOne });
  }
  return { results, invoked };
}
