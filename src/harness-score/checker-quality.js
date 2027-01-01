/**
 * C3 checker 质量度量（离线派生、有界、旧记录缺失为未知，不新增模型调用）。
 *
 * 口径（v1 可落地最小子集）：
 * - 只认有显式 `reviewerHarnessId` 且 `checkerRole` 为 checker/verifier 的
 *   最新一次真实复核（PASS / REQUEST_CHANGES / REJECT）归属到 reviewer；
 *   缺 `reviewerHarnessId` 或旧记录缺 `checkerRole` 时记为 legacy，不估算。
 * - 有效 finding 数：该 checker 提出（`raisedByHarnessId` 优先，缺失回落当前
 *   reviewer）且最终状态为 verified / fixed / waived / accepted-risk 的去重
 *   finding 数；任务缺少 findings 元数据时有效 finding 为未知（null）。
 * - 漏检事件：该 checker 在某次运行里给出过 PASS，之后出现可观测信号：
 *   - user_decision：运行 userDecision 为 modified / rejected；
 *   - rework：运行已发起返工（reworkRunId）；
 *   - verifier_failed：确定性 verifier=rule-checks 结论 defective，或验证节点/
 *     verifier 步骤失败/超时。
 *   每次运行对每个通过过的 checker 每类信号最多计 1 次（不重复放大）。
 * - 指标只作参考展示，不进入综合分与排序。
 */

import { isEffectiveFindingStatus } from '../task-graph/findings.js';

const MAX_CHECKERS_PER_RUN = 8;
const REAL_STATUSES = new Set(['PASS', 'REQUEST_CHANGES', 'REJECT']);
const MISSED_TYPES = Object.freeze(['user_decision', 'rework', 'verifier_failed']);

function safeId(value, max = 40) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function upper(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function emptyMissed() {
  return { user_decision: 0, rework: 0, verifier_failed: 0 };
}

function verifierFailed(run) {
  if (String(run?.quality?.verdict || '') === 'defective') return true;
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  if (
    tasks.some(
      (task) =>
        task &&
        String(task.taskType || '').toLowerCase() === 'verify' &&
        ['FAILED', 'TIMED_OUT'].includes(upper(task.status)),
    )
  ) {
    return true;
  }
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  return steps.some(
    (step) =>
      step &&
      (String(step.role || '') === 'verifier' ||
        (step.deliverable === false && /质量评审|quality/i.test(String(step.label || '')))) &&
      ['FAILED', 'TIMED_OUT'].includes(upper(step.state)),
  );
}

/**
 * 单条运行的 checker 派生指标（无正文、有界）。
 */
export function deriveRunCheckerMetrics(run) {
  const runId = safeId(run?.id);
  const checkers = new Map();
  const ensure = (harnessId) => {
    if (!harnessId) return null;
    if (checkers.has(harnessId)) return checkers.get(harnessId);
    if (checkers.size >= MAX_CHECKERS_PER_RUN) return null;
    const entry = {
      harnessId,
      reviewedTasks: 0,
      passedTasks: 0,
      effectiveFindings: 0,
      findingsKnown: true,
      missedByType: emptyMissed(),
      missedEvents: 0,
    };
    checkers.set(harnessId, entry);
    return entry;
  };
  let legacyReviews = 0;
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks.slice(0, 32) : [];
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const reviews = (Array.isArray(task.reviews) ? task.reviews : []).filter(
      (review) => review && typeof review === 'object',
    );
    const real = reviews.filter((review) => REAL_STATUSES.has(upper(review.status)));
    const latest = real[real.length - 1];
    if (!latest) continue;
    const harnessId = safeId(latest.reviewerHarnessId ?? latest.reviewerId ?? '');
    const role = String(latest.checkerRole || '')
      .trim()
      .toLowerCase();
    const roleKnown = role === 'checker' || role === 'verifier';
    if (!harnessId || !roleKnown) {
      if (safeId(latest.reviewerId) || harnessId) legacyReviews += 1;
      continue;
    }
    const entry = ensure(harnessId);
    if (!entry) continue;
    entry.reviewedTasks += 1;
    if (upper(latest.status) === 'PASS') entry.passedTasks += 1;
    if (!Array.isArray(latest.findings)) {
      entry.findingsKnown = false;
    } else {
      for (const finding of latest.findings) {
        if (!finding || typeof finding !== 'object') continue;
        if (!isEffectiveFindingStatus(String(finding.status || ''))) continue;
        const raisedBy = safeId(finding.raisedByHarnessId) || harnessId;
        if (raisedBy === harnessId) entry.effectiveFindings += 1;
      }
    }
  }

  const userDecision = String(run?.userDecision?.decision || '')
    .trim()
    .toLowerCase();
  const signals = {
    user_decision: userDecision === 'modified' || userDecision === 'rejected',
    rework: typeof run?.reworkRunId === 'string' && Boolean(run.reworkRunId.trim()),
    verifier_failed: verifierFailed(run),
  };
  for (const entry of checkers.values()) {
    if (entry.passedTasks > 0) {
      for (const type of MISSED_TYPES) {
        if (!signals[type]) continue;
        entry.missedByType[type] = 1;
        entry.missedEvents += 1;
      }
    }
    if (!entry.findingsKnown) entry.effectiveFindings = null;
  }
  return {
    runId,
    checkers: [...checkers.values()],
    legacyReviews,
    unknown: checkers.size === 0 && legacyReviews > 0,
  };
}

/**
 * 聚合某个 harness 的 checker 参考指标（供评分解释轻量展示）。
 * 没有已知样本时全部为 null / unknown=true，绝不估算。
 */
export function checkerReferenceForRuns(runs = [], harnessId = '') {
  const wanted = safeId(harnessId);
  const list = Array.isArray(runs) ? runs : [];
  let reviewedTasks = 0;
  let passedTasks = 0;
  let effectiveSum = 0;
  let allFindingsKnown = true;
  let sampleRuns = 0;
  let legacyReviews = 0;
  let missedEvents = 0;
  const missedByType = emptyMissed();
  for (const run of list) {
    if (!run || typeof run !== 'object' || run.kind === 'trial') continue;
    const metrics = deriveRunCheckerMetrics(run);
    const entry = metrics.checkers.find((item) => item.harnessId === wanted);
    if (entry) {
      sampleRuns += 1;
      reviewedTasks += entry.reviewedTasks;
      passedTasks += entry.passedTasks;
      if (entry.findingsKnown && entry.effectiveFindings !== null) {
        effectiveSum += entry.effectiveFindings;
      } else {
        allFindingsKnown = false;
      }
      missedEvents += entry.missedEvents;
      for (const type of MISSED_TYPES) missedByType[type] += entry.missedByType[type] || 0;
    }
    if (metrics.legacyReviews > 0) {
      // 旧记录缺少 reviewerHarnessId：只有 reviewerId 恰好等于目标时归到它的未知样本。
      const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks.slice(0, 32) : [];
      for (const task of tasks) {
        const reviews = (Array.isArray(task?.reviews) ? task.reviews : []).filter(
          (review) => review && typeof review === 'object',
        );
        const real = reviews.filter((review) => REAL_STATUSES.has(upper(review.status)));
        const latest = real[real.length - 1];
        if (!latest) continue;
        if (safeId(latest.reviewerHarnessId)) continue;
        const legacyId = safeId(latest.reviewerId);
        if (legacyId && legacyId === wanted) legacyReviews += 1;
      }
    }
  }
  const unknown = reviewedTasks === 0;
  return {
    harnessId: wanted,
    reviewedTasks,
    passedTasks,
    effectiveFindings: unknown ? null : allFindingsKnown ? effectiveSum : null,
    missedEvents: unknown ? null : missedEvents,
    missedByType: unknown ? emptyMissed() : missedByType,
    sampleRuns,
    legacyReviews,
    unknown,
    reason: unknown ? (legacyReviews > 0 ? 'legacy_missing_reviewer' : 'no_checker_samples') : '',
    note: '仅作 checker 参考展示，不参与综合分与排序。',
  };
}
