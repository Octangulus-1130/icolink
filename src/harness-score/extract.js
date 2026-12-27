/**
 * 从一条运行记录派生评分观测（纯函数，无落盘、无模型调用）。
 *
 * 产出的观测分两类：
 * - 比例/二值观测（kind 缺省）：按桶、维度、UTC 日期聚合进 stats
 * - 效率原始观测（kind:'eff'）：耗时与步骤级成本（三态不编造），查询时按同桶中位数归一
 *
 * 同时返回排除计数与样本摘要（只有 runId/taskId/角色/桶/结果码/时间，不含正文）。
 */

import {
  normalizeMode,
  normalizeRole,
  normalizeTaskType,
  normalizeVersionKey,
  bucketKeyOf,
  UNTYPED,
} from './policy.js';
import { redact } from '../util.js';
import { dayKeyOf } from './math.js';

export const EXTERNAL_FAILURE_KINDS = Object.freeze([
  'billing',
  'rate_limit',
  'network',
  'not_ready',
  'auth',
  'quota',
]);
export const BUDGET_REASONS = Object.freeze(['budget_exceeded', 'budget_degraded', 'budget_paused']);
export const HANDOFF_RE = /(?:^|\n)\s*(?:```handoff\b|##\s*交接|交接说明\s*[:：]|handoff\s*[:：])/i;

const EXTERNAL_SET = new Set(EXTERNAL_FAILURE_KINDS);
const BUDGET_SET = new Set(BUDGET_REASONS);
const USER_CANCEL_REASONS = new Set(['cancelled_by_user', 'cancelled', 'user_cancel']);

function emptyExclusions() {
  return {
    trial: 0,
    userCancelled: 0,
    budgetTruncated: 0,
    blocked: 0,
    skipped: 0,
    envEvents: 0,
    needsHuman: 0,
    unreviewed: 0,
    legacy: 0,
    versionDiscounted: 0,
    qualityMissing: 0,
    costMissing: 0,
  };
}

function upper(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function firstRequires(task) {
  if (!Array.isArray(task?.requires)) return '';
  for (const item of task.requires) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return '';
}

function taskTypeFor(task, run) {
  const raw = task?.taskType || firstRequires(task) || run?.taskType || run?.workflowSnapshot?.domain || '';
  return normalizeTaskType(raw || UNTYPED);
}

function runTaskType(run) {
  return normalizeTaskType(run?.taskType || run?.workflowSnapshot?.domain || UNTYPED);
}

function parseDay(run, fallbackMs) {
  const at = Date.parse(String(run?.endedAt || run?.updatedAt || run?.createdAt || ''));
  const ms = Number.isFinite(at) ? at : fallbackMs;
  return { at: new Date(ms).toISOString(), day: dayKeyOf(ms) };
}

function versionFor(run, harnessId, versions) {
  const fromRun =
    run?.harnessVersions && typeof run.harnessVersions === 'object' ? run.harnessVersions[harnessId] : '';
  const value = fromRun || (versions && typeof versions === 'object' ? versions[harnessId] : '') || '';
  return normalizeVersionKey(value);
}

function versionFactor(version, harnessId, currentVersions) {
  const raw = currentVersions && typeof currentVersions === 'object' ? currentVersions[harnessId] : '';
  const current = normalizeVersionKey(raw || '');
  if (!raw || current === 'unknown' || !version || version === 'unknown') return 1;
  return String(current) === String(version) ? 1 : 0.3;
}

function inferStepRole(step) {
  const raw = String(step?.role || '')
    .trim()
    .toLowerCase();
  if (['checker', 'verifier', 'synthesizer', 'lead'].includes(raw)) return raw;
  if (raw === 'synthesis') return 'synthesizer';
  if (raw === 'worker' || raw === 'member' || !raw) {
    const label = String(step?.label || '');
    if (step?.deliverable === false) {
      if (/质量评审|quality/i.test(label)) return 'verifier';
      if (/复核|review/i.test(label)) return 'checker';
    }
    return 'maker';
  }
  return normalizeRole(raw);
}

function externalKindOf(step) {
  const kind = String(step?.failure?.kind || '').trim();
  if (kind) return EXTERNAL_SET.has(kind) ? kind : '';
  const reason = String(step?.reason || '');
  for (const candidate of EXTERNAL_SET) {
    if (reason.includes(candidate)) return candidate;
  }
  return '';
}

function isBudgetReason(step) {
  return BUDGET_SET.has(String(step?.reason || '').trim());
}

function isUserCancelStep(step, run) {
  const reason = String(step?.reason || '').trim();
  if (USER_CANCEL_REASONS.has(reason)) return true;
  if (run?.cancelled === true && upper(step?.state) === 'CANCELLED' && !isBudgetReason(step)) return true;
  return false;
}

function adaptationExternal(entry) {
  const kind = String(entry?.kind || '').trim();
  return EXTERNAL_SET.has(kind);
}

function normalizeDeliverable(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

function isConclusionLike(item) {
  const text = String(item || '').trim();
  if (!text) return true;
  if (text.length > 80) return true;
  if (/\s/.test(text)) return true;
  return /^(结论|conclusion|总结|summary)/i.test(text);
}

function expectedFilesOf(task) {
  const list = Array.isArray(task?.expectedOutput) ? task.expectedOutput : [];
  return list
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim().slice(0, 200))
    .filter((item) => !isConclusionLike(item));
}

function deliverablesComplete(task) {
  const expected = expectedFilesOf(task);
  if (!expected.length) return null;
  const artifacts = Array.isArray(task?.artifacts) ? task.artifacts : [];
  const actual = new Set(
    artifacts.filter((item) => typeof item === 'string').map((item) => normalizeDeliverable(item)),
  );
  return expected.every((item) => actual.has(normalizeDeliverable(item)));
}

function userDecisionOf(run) {
  const raw = run?.userDecision ?? run?.workflowDecision ?? run?.confirmation ?? run?.userConfirmation;
  const value = typeof raw === 'string' ? raw : (raw?.decision ?? raw?.result ?? raw?.status ?? '');
  const asked = String(value || '')
    .trim()
    .toLowerCase();
  const map = {
    accepted: 1,
    accept: 1,
    approved: 1,
    modified: 0.5,
    modify: 0.5,
    edited: 0.5,
    rejected: 0,
    reject: 0,
  };
  return Object.hasOwn(map, asked) ? map[asked] : null;
}

function qualityScoreOf(run) {
  const verdict = String(run?.quality?.verdict || '').trim();
  if (verdict === 'ok') return 1;
  if (verdict === 'attention') return 0.6;
  if (verdict === 'defective') return 0;
  return null;
}

function citationsScoreOf(run) {
  const list = Array.isArray(run?.citations) ? run.citations : [];
  if (!list.length) return null;
  const invalid = list.filter((item) => !item || item.valid !== true).length;
  return Math.max(0, Math.min(1, 1 - invalid / Math.max(1, list.length)));
}

function isLegacyRun(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  // 只有真正的旧记录特征才算 legacy：小写状态、缺角色、COMPLETED 缺 outcome、无图也无步骤。
  // 新写入的无任务图运行（broadcast/relay/roundtable）不再被误判为旧记录。
  const lowercase = (value) => typeof value === 'string' && value && value !== value.toUpperCase();
  if (lowercase(run?.state)) return true;
  if (steps.some((step) => lowercase(step?.state))) return true;
  if (run?.state === 'COMPLETED' && !run?.outcome) return true;
  if (steps.length && steps.every((step) => !step?.role)) return true;
  return tasks.length === 0 && steps.length === 0;
}

/**
 * @param {object} run
 * @param {{now?: number, versions?: Record<string,string>, currentVersions?: Record<string,string>}} [options]
 */
// eslint-disable-next-line max-lines-per-function, complexity -- 单条运行的观测派生集中一处，便于对照设计口径。
export function extractRunContributions(run, options = {}) {
  const now =
    options.now !== null && options.now !== undefined && Number.isFinite(Number(options.now))
      ? Number(options.now)
      : Date.now();
  const out = {
    contributions: [],
    samples: [],
    exclusions: emptyExclusions(),
    trial: false,
    legacy: false,
  };
  if (!run || typeof run !== 'object' || Array.isArray(run)) return out;
  if (run.kind === 'trial') {
    out.trial = true;
    out.exclusions.trial = 1;
    return out;
  }
  const runId = typeof run.id === 'string' ? run.id.slice(0, 40) : '';
  const mode = normalizeMode(run.mode);
  const { at, day } = parseDay(run, now);
  const versions = options.versions && typeof options.versions === 'object' ? options.versions : {};
  const currentVersions =
    options.currentVersions && typeof options.currentVersions === 'object'
      ? options.currentVersions
      : versions;
  const legacy = isLegacyRun(run);
  out.legacy = legacy;
  if (legacy) out.exclusions.legacy += 1;

  const emit = (obs) => {
    const version = versionFor(run, obs.harnessId, versions);
    const factor = versionFactor(version, obs.harnessId, currentVersions);
    if (factor < 1) out.exclusions.versionDiscounted += 1;
    const scale = (value) => (factor < 1 ? value * factor : value);
    if (obs.kind === 'eff') {
      out.contributions.push({
        kind: 'eff',
        harnessId: obs.harnessId,
        bucketKey: obs.bucketKey,
        day,
        version,
        durationMs: obs.durationMs,
        costUsd: obs.costUsd,
        costSource: obs.costSource,
        weight: scale(obs.weight ?? 1),
      });
      return;
    }
    const weight = scale(Number.isFinite(Number(obs.weight)) ? Number(obs.weight) : 1);
    const count = scale(Number.isFinite(Number(obs.count)) ? Number(obs.count) : 1);
    if (!(weight > 0) || !(count > 0)) return;
    out.contributions.push({
      kind: 'ratio',
      harnessId: obs.harnessId,
      bucketKey: obs.bucketKey,
      day,
      version,
      dim: obs.dim,
      y: obs.y,
      weight,
      count,
    });
  };
  const sample = (harnessId, taskId, bucketKey, result) => {
    if (!harnessId || out.samples.length >= 64) return;
    out.samples.push({
      harnessId,
      runId,
      taskId: redact(String(taskId || '')).slice(0, 40),
      bucketKey,
      at,
      result,
    });
  };

  const steps = (Array.isArray(run.steps) ? run.steps : []).filter(
    (step) =>
      step &&
      typeof step === 'object' &&
      !step.supersededBy &&
      typeof step.harnessId === 'string' &&
      step.harnessId,
  );
  const graphTasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
  const hasGraph = graphTasks.length > 0;

  // 交付单元（用于运行级 Q 子分按交付步骤占比分摊到 Harness）。
  const unitCounts = new Map();
  const addUnit = (harnessId, bucketKey) => {
    if (!harnessId) return;
    let byBucket = unitCounts.get(harnessId);
    if (!byBucket) {
      byBucket = new Map();
      unitCounts.set(harnessId, byBucket);
    }
    byBucket.set(bucketKey, (byBucket.get(bucketKey) || 0) + 1);
  };
  if (hasGraph) {
    for (const task of graphTasks) {
      if (!task || task.skipped === true) continue;
      const harnessId = typeof task.assignedHarness === 'string' ? task.assignedHarness.slice(0, 40) : '';
      if (!harnessId) continue;
      addUnit(harnessId, bucketKeyOf(taskTypeFor(task, run), mode, 'maker'));
    }
  } else {
    for (const step of steps) {
      if (step.deliverable === false) continue;
      if (isBudgetReason(step) || isUserCancelStep(step, run)) continue;
      if (inferStepRole(step) !== 'maker') continue;
      addUnit(step.harnessId, bucketKeyOf(runTaskType(run), mode, 'maker'));
    }
  }
  const totalUnits = [...unitCounts.values()].reduce(
    (sum, buckets) => sum + [...buckets.values()].reduce((s, n) => s + n, 0),
    0,
  );
  const allocations = [];
  for (const [harnessId, buckets] of unitCounts.entries()) {
    for (const [bucketKey, count] of buckets.entries()) {
      if (totalUnits > 0 && count > 0) {
        allocations.push({ harnessId, bucketKey, weight: count / totalUnits });
      }
    }
  }

  // 运行级 Q 子分与用户确认（按交付占比分摊）。
  const qualityRule = qualityScoreOf(run);
  if (qualityRule === null) out.exclusions.qualityMissing += 1;
  else {
    for (const item of allocations) {
      emit({
        harnessId: item.harnessId,
        bucketKey: item.bucketKey,
        dim: 'quality_rule',
        y: qualityRule,
        weight: item.weight,
        count: item.weight,
      });
    }
  }
  const citationsScore = citationsScoreOf(run);
  if (citationsScore !== null) {
    for (const item of allocations) {
      emit({
        harnessId: item.harnessId,
        bucketKey: item.bucketKey,
        dim: 'quality_citations',
        y: citationsScore,
        weight: item.weight,
        count: item.weight,
      });
    }
  }
  const confirmScore = userDecisionOf(run);
  if (confirmScore !== null) {
    for (const item of allocations) {
      emit({
        harnessId: item.harnessId,
        bucketKey: item.bucketKey,
        dim: 'quality_confirm',
        y: confirmScore,
        weight: item.weight,
        count: item.weight,
      });
    }
  }

  // 任务级观测（有任务图时）。
  if (hasGraph) {
    for (const task of graphTasks) {
      if (!task || typeof task !== 'object') continue;
      const harnessId = typeof task.assignedHarness === 'string' ? task.assignedHarness.slice(0, 40) : '';
      if (!harnessId) continue;
      const taskType = taskTypeFor(task, run);
      const bucketKey = bucketKeyOf(taskType, mode, 'maker');
      const taskId = String(task.id || '').slice(0, 40);
      const matchingSteps = steps.filter((step) => step.taskId === task.id && step.harnessId === harnessId);
      if (task.skipped === true) {
        if (matchingSteps.some(isBudgetReason)) out.exclusions.budgetTruncated += 1;
        else out.exclusions.skipped += 1;
        sample(harnessId, taskId, bucketKey, 'skipped');
        continue;
      }
      if (matchingSteps.some(isBudgetReason)) {
        out.exclusions.budgetTruncated += 1;
        sample(harnessId, taskId, bucketKey, 'budget_truncated');
        continue;
      }
      const status = upper(task.status);
      if (status === 'BLOCKED') {
        out.exclusions.blocked += 1;
        sample(harnessId, taskId, bucketKey, 'blocked');
        continue;
      }
      if (status === 'CANCELLED') {
        out.exclusions.userCancelled += 1;
        sample(harnessId, taskId, bucketKey, 'cancelled');
        continue;
      }
      const history = Array.isArray(task.history) ? task.history : [];
      const lastHistory = history[history.length - 1];
      const externalKind =
        (lastHistory && adaptationExternal(lastHistory) ? String(lastHistory.kind) : '') ||
        matchingSteps.map(externalKindOf).find(Boolean) ||
        '';
      if (externalKind) {
        out.exclusions.envEvents += 1;
        sample(harnessId, taskId, bucketKey, 'env_excluded');
        continue;
      }
      const needsHuman = task.needsHuman === true;
      if (needsHuman) out.exclusions.needsHuman += 1;
      const matchedStep = matchingSteps.find((step) => step.deliverable !== false) || matchingSteps[0];
      let outputOk = true;
      if (matchedStep && typeof matchedStep.output === 'string')
        outputOk = matchedStep.output.trim().length > 0;
      const deliverableOk = deliverablesComplete(task);
      let y = 1;
      if (needsHuman) y = 0;
      else if (status !== 'COMPLETED') y = 0;
      else if (!outputOk) y = 0;
      else if (deliverableOk === false) y = 0;
      emit({ harnessId, bucketKey, dim: 'reliability', y, weight: 1, count: 1 });
      sample(harnessId, taskId, bucketKey, y === 1 ? 'ok' : needsHuman ? 'needs_human' : 'failed');

      if (deliverableOk !== null) {
        emit({
          harnessId,
          bucketKey,
          dim: 'quality_deliverable',
          y: deliverableOk ? 1 : 0,
          weight: 1,
          count: 1,
        });
      }
      const reviews = Array.isArray(task.reviews) ? task.reviews : [];
      const real = reviews.filter(
        (review) => review && ['PASS', 'REQUEST_CHANGES', 'REJECT'].includes(review.status),
      );
      const latest = real[real.length - 1];
      if (latest && latest.independenceOk === true) {
        const hadChange = real.some(
          (review) => review.status === 'REQUEST_CHANGES' || review.status === 'REJECT',
        );
        let vScore = 0;
        if (latest.status === 'PASS') vScore = hadChange ? 0.5 : 1;
        emit({ harnessId, bucketKey, dim: 'review', y: vScore, weight: 1, count: 1 });
        if (hadChange) {
          emit({
            harnessId,
            bucketKey,
            dim: 'collab_fix',
            y: latest.status === 'PASS' ? 1 : 0,
            weight: 1,
            count: 1,
          });
        }
      } else if (
        reviews.some((review) => review?.status === 'UNREVIEWED') ||
        (task.reviewer && real.length === 0 && reviews.length === 0)
      ) {
        out.exclusions.unreviewed += 1;
      }
    }
  }

  // 步骤级观测：稳定性 / 效率 / 交接合规 / 无图模式完成可靠性 / 重试事件。
  const taskTypeById = new Map();
  for (const task of graphTasks) {
    if (task && typeof task === 'object' && typeof task.id === 'string') {
      taskTypeById.set(task.id, taskTypeFor(task, run));
    }
  }
  for (const step of steps) {
    const harnessId = step.harnessId.slice(0, 40);
    const role = inferStepRole(step);
    const stepTaskType =
      step.taskId && taskTypeById.has(step.taskId) ? taskTypeById.get(step.taskId) : runTaskType(run);
    const stepBucket = bucketKeyOf(stepTaskType, mode, role);
    const state = upper(step.state);
    const graphTask = hasGraph && step.taskId && taskTypeById.has(step.taskId);
    if (isBudgetReason(step)) {
      if (!graphTask) out.exclusions.budgetTruncated += 1;
      continue;
    }
    if (isUserCancelStep(step, run)) {
      if (!graphTask) out.exclusions.userCancelled += 1;
      continue;
    }
    const externalKind = state === 'FAILED' || state === 'TIMED_OUT' ? externalKindOf(step) : '';
    if (externalKind && !graphTask) out.exclusions.envEvents += 1;
    if (state === 'COMPLETED') {
      const degraded =
        (Number(step.parserUnknownEvents) || 0) > 0 || (Number(step.parserNonJsonLines) || 0) > 0;
      emit({
        harnessId,
        bucketKey: stepBucket,
        dim: 'stability',
        y: degraded ? 0.5 : 1,
        weight: 1,
        count: 1,
      });
    } else if ((state === 'FAILED' || state === 'TIMED_OUT') && !externalKind) {
      emit({ harnessId, bucketKey: stepBucket, dim: 'stability', y: 0, weight: 1, count: 1 });
    }
    if (state === 'COMPLETED' && step.durationMs != null && Number.isFinite(Number(step.durationMs))) {
      const usage = step.usage && typeof step.usage === 'object' ? step.usage : null;
      const costUsd =
        usage && Number.isFinite(Number(usage.costUsd)) && Number(usage.costUsd) >= 0
          ? Number(usage.costUsd)
          : null;
      const costSource =
        usage && ['measured', 'estimated'].includes(usage.costSource) ? usage.costSource : 'unknown';
      emit({
        kind: 'eff',
        harnessId,
        bucketKey: stepBucket,
        durationMs: Number(step.durationMs),
        costUsd: costSource === 'unknown' ? null : costUsd,
        costSource: costSource === 'unknown' ? 'unknown' : costSource,
      });
      if (costSource === 'unknown') out.exclusions.costMissing += 1;
    }
    if (!hasGraph && step.deliverable !== false && role === 'maker') {
      if (externalKind) {
        // 无任务图模式下外部额度/鉴权/网络类失败同样不计入 Harness 可靠性分母。
        sample(harnessId, '', stepBucket, 'env_excluded');
      } else {
        let y = 0;
        if (state === 'COMPLETED') {
          const output = typeof step.output === 'string' ? step.output : '';
          y = output.trim().length > 0 ? 1 : 0;
        }
        emit({ harnessId, bucketKey: stepBucket, dim: 'reliability', y, weight: 1, count: 1 });
        sample(harnessId, '', stepBucket, y === 1 ? 'ok' : 'failed');
      }
    }
    if (step.deliverable !== false && role === 'maker' && (mode === 'relay' || mode === 'lead')) {
      const output = typeof step.output === 'string' ? step.output : '';
      if (output.trim()) {
        emit({
          harnessId,
          bucketKey: stepBucket,
          dim: 'collab_handoff',
          y: HANDOFF_RE.test(output) ? 1 : 0,
          weight: 1,
          count: 1,
        });
      }
    }
  }
  // 失败步骤已计入稳定性一次；history 中的重试记录不再重复计样本，只统计外部失败事件。
  for (const task of graphTasks) {
    const history = Array.isArray(task?.history) ? task.history : [];
    for (const entry of history) {
      if (entry && entry.retryable === true && adaptationExternal(entry)) {
        out.exclusions.envEvents += 1;
      }
    }
  }

  // 汇总步骤/记录。
  const synthesis = run.synthesis && typeof run.synthesis === 'object' ? run.synthesis : null;
  if (synthesis && typeof synthesis.harnessId === 'string' && synthesis.harnessId) {
    const harnessId = synthesis.harnessId.slice(0, 40);
    const bucketKey = bucketKeyOf(runTaskType(run), mode, 'synthesizer');
    const state = upper(synthesis.state);
    if (isBudgetReason(synthesis)) out.exclusions.budgetTruncated += 1;
    else if (isUserCancelStep(synthesis, run)) out.exclusions.userCancelled += 1;
    else if (state === 'COMPLETED' || state === 'FAILED' || state === 'TIMED_OUT') {
      const externalKind = state === 'COMPLETED' ? '' : externalKindOf(synthesis);
      if (externalKind) out.exclusions.envEvents += 1;
      else {
        const output = typeof synthesis.output === 'string' ? synthesis.output : '';
        const y = state === 'COMPLETED' && output.trim().length > 0 ? 1 : 0;
        emit({ harnessId, bucketKey, dim: 'reliability', y, weight: 1, count: 1 });
        sample(harnessId, '', bucketKey, y === 1 ? 'ok' : 'failed');
        if (state === 'COMPLETED') {
          emit({ harnessId, bucketKey, dim: 'stability', y: 1, weight: 1, count: 1 });
        } else {
          emit({ harnessId, bucketKey, dim: 'stability', y: 0, weight: 1, count: 1 });
        }
      }
      if (
        state === 'COMPLETED' &&
        synthesis.durationMs != null &&
        Number.isFinite(Number(synthesis.durationMs))
      ) {
        const usage = synthesis.usage && typeof synthesis.usage === 'object' ? synthesis.usage : null;
        const costUsd =
          usage && Number.isFinite(Number(usage.costUsd)) && Number(usage.costUsd) >= 0
            ? Number(usage.costUsd)
            : null;
        const costSource =
          usage && ['measured', 'estimated'].includes(usage.costSource) ? usage.costSource : 'unknown';
        emit({
          kind: 'eff',
          harnessId,
          bucketKey,
          durationMs: Number(synthesis.durationMs),
          costUsd: costSource === 'unknown' ? null : costUsd,
          costSource,
        });
      }
    }
  }

  return out;
}
