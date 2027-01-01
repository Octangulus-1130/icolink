/**
 * 批次 8B：校准报告的信号汇总（探索采样 / trial 留出 / 费用未知）与共享边界工具。
 * 纯函数、只读、有界脱敏；不写盘、不调用模型。
 */

import {
  UNTYPED,
  bucketKeyOf,
  parseBucketKey,
  normalizeMode,
  normalizeRole,
  normalizeTaskType,
} from './policy.js';
import { resolveRange } from '../stats.js';
import { round } from './math.js';
import { normalizeStepUsage } from '../usage-normalize.js';
import { redact } from '../util.js';

export const CALIBRATION_LIMITS = Object.freeze({
  harnesses: 32,
  buckets: 24,
  explorationBuckets: 16,
  compareBuckets: 8,
  policyVersions: 16,
  bias: 16,
  advice: 16,
  notes: 16,
  text: 160,
  minCompare: 5,
});

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const REAL_REVIEWS = new Set(['PASS', 'REQUEST_CHANGES', 'REJECT']);
const TERMINAL_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'BLOCKED']);
const MAX_DECISIONS = 2000;

export function clip(value, max = CALIBRATION_LIMITS.text) {
  const text = redact(String(value ?? ''))
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

function safeBucket(raw, max = 80) {
  if (typeof raw !== 'string') return '';
  if (parseBucketKey(raw)) return raw;
  return clip(raw, max);
}

function upper(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

export function runInRange(run, range) {
  const at = Date.parse(String(run?.endedAt || run?.updatedAt || run?.createdAt || ''));
  if (!Number.isFinite(at)) return false;
  if (range.fromMs != null && at < range.fromMs) return false;
  if (range.toMs != null && at > range.toMs) return false;
  return true;
}

export function normalizeNow(value) {
  return value !== null && value !== undefined && Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

export function normalizeDays(value) {
  if (value === undefined || value === null || value === '') return 30;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 3650) return 30;
  return n;
}

export function normalizeProjectId(value) {
  return typeof value === 'string' && /^prj_[a-z0-9]{8,20}$/.test(value) ? value : '';
}

export function normalizeDateText(value) {
  if (typeof value !== 'string') return '';
  return Number.isFinite(Date.parse(value)) ? value : '';
}

export function validRuns(runs) {
  return Array.isArray(runs)
    ? runs.filter((run) => run && typeof run === 'object' && !Array.isArray(run))
    : [];
}

function bucketLabelFor(task, run) {
  const requires = Array.isArray(task?.requires)
    ? task.requires.find((item) => typeof item === 'string' && item.trim()) || ''
    : '';
  const rawType = task?.taskType || requires || run?.taskType || run?.workflowSnapshot?.domain || UNTYPED;
  return bucketKeyOf(
    normalizeTaskType(rawType || UNTYPED),
    normalizeMode(run?.mode),
    normalizeRole(task?.role || 'maker'),
  );
}

function classifyTaskOutcome(task) {
  if (!task || typeof task !== 'object') return 'pending_verification';
  if (task.skipped === true) return 'skipped';
  const status = upper(task.status);
  const reviews = Array.isArray(task.reviews) ? task.reviews : [];
  const real = reviews.filter((review) => review && REAL_REVIEWS.has(upper(review.status)));
  const latest = real[real.length - 1];
  if (latest && upper(latest.status) === 'REJECT') return 'rejected';
  if (status === 'COMPLETED') {
    if (task.needsHuman === true) return 'pending_verification';
    if (latest && upper(latest.status) === 'REQUEST_CHANGES') return 'pending_verification';
    return 'success';
  }
  if (TERMINAL_FAILED.has(status)) return 'failed';
  return 'pending_verification';
}

function emptyOutcomes() {
  return { success: 0, failed: 0, rejected: 0, pendingVerification: 0, skipped: 0 };
}

function addOutcome(counts, outcome) {
  if (outcome === 'success') counts.success += 1;
  else if (outcome === 'failed') counts.failed += 1;
  else if (outcome === 'rejected') counts.rejected += 1;
  else if (outcome === 'skipped') counts.skipped += 1;
  else counts.pendingVerification += 1;
}

function policyVersionOf(raw) {
  const text = clip(raw, 40);
  return text || 'unknown';
}

// eslint-disable-next-line complexity -- 单条运行派生探索/非探索派活记录，字段逐项有界脱敏。
function decisionsFromRun(run, pushDecision) {
  const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks.slice(0, 32) : [];
  const taskById = new Map();
  for (const task of tasks) {
    if (task && typeof task === 'object' && typeof task.id === 'string') taskById.set(task.id, task);
  }
  let hasAudit = false;
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const audit = Array.isArray(task.assignmentAudit) ? task.assignmentAudit.slice(0, 32) : [];
    if (!audit.length) continue;
    hasAudit = true;
    const outcome = classifyTaskOutcome(task);
    const fallbackBucket = bucketLabelFor(task, run);
    for (const record of audit) {
      if (!record || typeof record !== 'object') continue;
      const exploration = record.exploration === true || record.reasonCode === 'exploration_sample';
      pushDecision({
        runId: clip(run.id, 40),
        taskId: clip(record.taskId || task.id, 40),
        bucket: safeBucket(record.bucket) || fallbackBucket,
        chosen: clip(record.chosen || task.assignedHarness, 40),
        exploration,
        policyVersion: policyVersionOf(record.policyVersion),
        outcome,
        source: 'audit',
      });
    }
  }
  if (hasAudit) return;
  const events = Array.isArray(run.events) ? run.events.slice(-200) : [];
  for (const event of events) {
    if (!event || typeof event !== 'object' || event.code !== 'assignment.decided') continue;
    const task = event.taskId ? taskById.get(event.taskId) || null : null;
    const exploration = event.exploration === true || event.reasonCode === 'exploration_sample';
    pushDecision({
      runId: clip(run.id, 40),
      taskId: clip(event.taskId, 40),
      bucket: task ? bucketLabelFor(task, run) : 'unknown',
      chosen: clip(event.harnessId, 40),
      exploration,
      policyVersion: policyVersionOf(event.policyVersion),
      outcome: classifyTaskOutcome(task),
      source: 'event',
    });
  }
}

export function collectDecisions(formalRuns) {
  const decisions = [];
  let truncated = false;
  const pushDecision = (entry) => {
    if (decisions.length >= MAX_DECISIONS) {
      truncated = true;
      return;
    }
    decisions.push(entry);
  };
  for (const run of formalRuns) decisionsFromRun(run, pushDecision);
  return { decisions, truncated };
}

function rateOfOutcomes(outcomes) {
  const decided = outcomes.success + outcomes.failed + outcomes.rejected;
  return {
    resolved: decided,
    success: outcomes.success,
    successRate: decided > 0 ? round(outcomes.success / decided, 4) : null,
  };
}

export function summarizeExploration(decisions, policy) {
  const outcomes = emptyOutcomes();
  const explorationOutcomes = emptyOutcomes();
  const nonExplorationOutcomes = emptyOutcomes();
  const buckets = new Map();
  const versions = new Map();
  let explorationCount = 0;
  for (const decision of decisions) {
    addOutcome(outcomes, decision.outcome);
    addOutcome(decision.exploration ? explorationOutcomes : nonExplorationOutcomes, decision.outcome);
    if (decision.exploration) explorationCount += 1;
    const bucket = buckets.get(decision.bucket) || {
      bucket: decision.bucket || 'unknown',
      total: 0,
      explorationCount: 0,
      explorationOutcomes: emptyOutcomes(),
      nonExplorationOutcomes: emptyOutcomes(),
    };
    bucket.total += 1;
    if (decision.exploration) {
      bucket.explorationCount += 1;
      addOutcome(bucket.explorationOutcomes, decision.outcome);
    } else {
      addOutcome(bucket.nonExplorationOutcomes, decision.outcome);
    }
    buckets.set(bucket.bucket, bucket);
    const version = decision.policyVersion || 'unknown';
    const vEntry = versions.get(version) || { policyVersion: version, count: 0, explorationCount: 0 };
    vEntry.count += 1;
    if (decision.exploration) vEntry.explorationCount += 1;
    versions.set(version, vEntry);
  }
  const total = decisions.length;
  const explorationRatio = total > 0 ? round(explorationCount / total, 4) : null;
  const sortedBuckets = [...buckets.values()].sort(
    (a, b) => b.total - a.total || a.bucket.localeCompare(b.bucket),
  );
  const byBucket = sortedBuckets.slice(0, CALIBRATION_LIMITS.explorationBuckets).map((bucket) => ({
    bucket: clip(bucket.bucket, 80),
    total: bucket.total,
    explorationCount: bucket.explorationCount,
    nonExplorationCount: bucket.total - bucket.explorationCount,
    explorationRatio: bucket.total > 0 ? round(bucket.explorationCount / bucket.total, 4) : null,
    outcomes: { ...bucket.explorationOutcomes },
    nonExplorationOutcomes: { ...bucket.nonExplorationOutcomes },
  }));
  const compareBuckets = sortedBuckets
    .filter(
      (bucket) =>
        bucket.explorationCount >= CALIBRATION_LIMITS.minCompare &&
        bucket.total - bucket.explorationCount >= CALIBRATION_LIMITS.minCompare,
    )
    .slice(0, CALIBRATION_LIMITS.compareBuckets)
    .map((bucket) => {
      const ex = rateOfOutcomes(bucket.explorationOutcomes);
      const non = rateOfOutcomes(bucket.nonExplorationOutcomes);
      return {
        bucket: clip(bucket.bucket, 80),
        exploratory: { n: bucket.explorationCount, ...ex },
        nonExploratory: { n: bucket.total - bucket.explorationCount, ...non },
        delta:
          ex.successRate != null && non.successRate != null
            ? round(ex.successRate - non.successRate, 4)
            : null,
      };
    });
  let reason = '';
  if (total === 0) reason = 'no_decisions';
  else if (explorationCount === 0) reason = 'no_exploration_samples';
  else if (compareBuckets.length === 0) reason = 'insufficient_samples';
  const selectionBiasWarning = clip(
    '选择偏差警示：探索样本并非随机分配且量小，对照差异不构成因果结论，请勿据此自动调整权重或探索率。',
  );
  let comparisonNote;
  if (reason === 'no_decisions') comparisonNote = '暂无派活审计样本，无法统计探索比例；未发现探索样本。';
  else if (reason === 'no_exploration_samples')
    comparisonNote = `未发现探索样本（当前配置探索率 ${policy.explorationRate}）；仅启用探索采样并产生派活后才会出现。`;
  else if (reason === 'insufficient_samples')
    comparisonNote = `探索样本或同桶对照不足（每桶至少 ${CALIBRATION_LIMITS.minCompare} 条），暂不给出对照差异。`;
  else comparisonNote = '同桶探索与非探索对照样本达到最低门槛，但探索非随机分配，仅作观察。';

  let explorationNote;
  if (total === 0) explorationNote = '暂无派活审计（assignmentAudit / assignment.decided），未发现探索样本。';
  else if (explorationCount === 0) explorationNote = '未发现探索样本（探索采样可能未开启或尚未命中）。';
  else
    explorationNote = `已发现 ${explorationCount} 次探索派活，占比 ${(explorationRatio * 100).toFixed(1)}%；探索样本按非随机处理，仅作观察。`;

  const policyVersions = [...versions.values()]
    .sort((a, b) => b.count - a.count || a.policyVersion.localeCompare(b.policyVersion))
    .slice(0, CALIBRATION_LIMITS.policyVersions)
    .map((entry) => ({
      policyVersion: clip(entry.policyVersion, 40),
      count: entry.count,
      explorationCount: entry.explorationCount,
      note: entry.policyVersion === 'unknown' ? '旧记录缺少策略版本，归 unknown' : '',
    }));

  return {
    available: total > 0,
    configuredRate: policy.explorationRate,
    totalAssignments: total,
    explorationCount,
    explorationRatio,
    outcomes,
    explorationOutcomes,
    nonExplorationOutcomes,
    byBucket,
    comparison: {
      available: compareBuckets.length > 0,
      reason,
      minSamples: CALIBRATION_LIMITS.minCompare,
      buckets: compareBuckets,
      selectionBiasWarning,
      note: clip(comparisonNote),
    },
    policyVersions,
    note: clip(explorationNote),
  };
}

// eslint-disable-next-line complexity -- 运行组摘要逐项统计状态/质量/复核/费用计数。
function summarizeRunGroup(runs) {
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let qualityCovered = 0;
  let reviewedTasks = 0;
  let totalTasks = 0;
  let costObservations = 0;
  let costUnknown = 0;
  for (const run of runs) {
    const state = upper(run.state);
    if (state === 'COMPLETED') completed += 1;
    else if (state === 'FAILED' || state === 'TIMED_OUT') failed += 1;
    else if (state === 'CANCELLED') cancelled += 1;
    const verdict = String(run.quality?.verdict || '').trim();
    if (verdict === 'ok' || verdict === 'attention' || verdict === 'defective') qualityCovered += 1;
    const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue;
      totalTasks += 1;
      const reviews = Array.isArray(task.reviews) ? task.reviews : [];
      if (reviews.some((review) => review && REAL_REVIEWS.has(upper(review.status)))) reviewedTasks += 1;
    }
    const observations = [];
    for (const step of Array.isArray(run.steps) ? run.steps : []) {
      if (
        step &&
        typeof step === 'object' &&
        Number.isFinite(Number(step.durationMs)) &&
        step.durationMs != null
      ) {
        observations.push(step.usage);
      }
    }
    const synthesis = run.synthesis && typeof run.synthesis === 'object' ? run.synthesis : null;
    if (
      synthesis &&
      upper(synthesis.state) === 'COMPLETED' &&
      synthesis.durationMs != null &&
      Number.isFinite(Number(synthesis.durationMs))
    ) {
      observations.push(synthesis.usage);
    }
    for (const usage of observations) {
      costObservations += 1;
      if (normalizeStepUsage(usage).costSource === 'unknown') costUnknown += 1;
    }
  }
  const decided = completed + failed;
  const runCount = runs.length;
  return {
    runs: runCount,
    completed,
    failed,
    cancelled,
    successRate: decided > 0 ? round(completed / decided, 4) : null,
    qualityCovered,
    qualityCoverage: runCount > 0 ? round(qualityCovered / runCount, 4) : null,
    totalTasks,
    reviewedTasks,
    reviewCoverage: totalTasks > 0 ? round(reviewedTasks / totalTasks, 4) : null,
    costObservations,
    costUnknown,
    costUnknownRate: costObservations > 0 ? round(costUnknown / costObservations, 4) : null,
  };
}

/**
 * 纯函数：按 kind='trial' 选出留出运行，与正式运行分开汇总并给出对照指标。
 * 不创建任何 trial 运行、不发起模型调用。
 */
export function summarizeHoldoutGroups(runs, options = {}) {
  const now = normalizeNow(options.now);
  const days = normalizeDays(options.days);
  const projectId = normalizeProjectId(options.projectId);
  const range = resolveRange(
    { from: normalizeDateText(options.from), to: normalizeDateText(options.to), days },
    now,
  );
  const scoped = validRuns(runs).filter(
    (run) => (!projectId || run.projectId === projectId) && runInRange(run, range),
  );
  const formalRuns = scoped.filter((run) => run.kind !== 'trial');
  const trialRuns = scoped.filter((run) => run.kind === 'trial');
  const formal = summarizeRunGroup(formalRuns);
  const trial = trialRuns.length ? summarizeRunGroup(trialRuns) : null;
  const available = trialRuns.length > 0;
  const metricDefs = [
    ['successRate', '运行成功率（不含取消）'],
    ['qualityCoverage', '质量评估覆盖率'],
    ['reviewCoverage', '独立复核任务覆盖率'],
    ['costUnknownRate', '费用未知占比'],
  ];
  const comparison = trial
    ? metricDefs.map(([metric, label]) => {
        const formalValue = formal[metric];
        const trialValue = trial[metric];
        return {
          metric,
          label,
          formal: formalValue,
          trial: trialValue,
          delta:
            typeof formalValue === 'number' && typeof trialValue === 'number'
              ? round(trialValue - formalValue, 4)
              : null,
        };
      })
    : [];
  return {
    available,
    formalCount: formalRuns.length,
    trialCount: trialRuns.length,
    selector: 'run.kind === "trial"',
    requiredAction: 'explicit_user_initiated_trial_with_budget',
    guide: clip(
      '如需留出对照，请在具备额度并经你显式确认后发起 kind=trial 基准运行，再回看本报告；本功能不会自动创建 trial 运行或消耗额度。',
    ),
    note: clip(
      available
        ? '已找到 trial 留出运行，与正式运行分开统计；trial 仍不进入正式评分。'
        : '无留出样本。运行 trial 基准需由用户显式发起并可能消耗真实 Harness 额度；本报告只读，不会自动创建 trial 运行。',
    ),
    formal,
    trial,
    comparison,
  };
}

export function summarizeCost(formalRuns, cards) {
  let observations = 0;
  let measured = 0;
  let estimated = 0;
  let unknown = 0;
  const record = (usage) => {
    observations += 1;
    const source = normalizeStepUsage(usage).costSource;
    if (source === 'measured') measured += 1;
    else if (source === 'estimated') estimated += 1;
    else unknown += 1;
  };
  for (const run of formalRuns) {
    for (const step of Array.isArray(run.steps) ? run.steps : []) {
      if (
        step &&
        typeof step === 'object' &&
        step.durationMs != null &&
        Number.isFinite(Number(step.durationMs))
      ) {
        record(step.usage);
      }
    }
    const synthesis = run.synthesis && typeof run.synthesis === 'object' ? run.synthesis : null;
    if (
      synthesis &&
      upper(synthesis.state) === 'COMPLETED' &&
      synthesis.durationMs != null &&
      Number.isFinite(Number(synthesis.durationMs))
    ) {
      record(synthesis.usage);
    }
  }
  const efficiencyHarnesses = cards.filter((card) => card.dims?.efficiency?.score != null).length;
  const durationOnlyHarnesses = cards.filter(
    (card) => card.dims?.efficiency?.score != null && card.dims.efficiency.costIncluded === false,
  ).length;
  const unknownRate = observations > 0 ? round(unknown / observations, 4) : null;
  const durationOnlyRate =
    efficiencyHarnesses > 0 ? round(durationOnlyHarnesses / efficiencyHarnesses, 4) : null;
  let note;
  if (observations === 0) {
    note = '暂无费用观测（未知不按 0 计）；学校 API 不返回计价，成本相关结论需谨慎。';
  } else if (unknown > 0) {
    note = `费用未知占比 ${(unknownRate * 100).toFixed(1)}%；学校 API 不返回计价，成本相关结论需谨慎，效率维度对未知成本样本仅按耗时计算。`;
  } else {
    note = '费用观测均已回报（实测/估算）；仍请结合实际计价口径谨慎解读成本结论。';
  }
  return {
    available: observations > 0,
    observations,
    measured,
    estimated,
    unknown,
    unknownRate,
    efficiencyHarnesses,
    durationOnlyHarnesses,
    durationOnlyRate,
    note: clip(note),
  };
}
