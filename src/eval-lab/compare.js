/**
 * 阶段 4C：共识 vs 单模型、评分路由 vs 基线的可复现对比与增益/收缩建议。
 *
 * 硬规则：
 * - 任一臂样本少于 minArmSamples（默认 3）时状态固定为 `insufficient_data`，
 *   deltas 为 null，建议方向固定 `unknown`，绝不编造量化差值或结论；
 * - 样本足够也只给观测差值（treatment - baseline），不自动修改任何权重/模板/设置；
 * - 费用未知时成本差值保持 null（unknown），不按 0 参与对比。
 */

import { EVAL_LIMITS } from './tasks.js';
import { round, summarizeRecords } from './metrics.js';

function delta(baselineValue, treatmentValue, digits = 4) {
  if (!Number.isFinite(baselineValue) || !Number.isFinite(treatmentValue)) return null;
  return round(treatmentValue - baselineValue, digits);
}

function metricDeltas(baseline, treatment) {
  const findingsComparable = baseline.findings.availableRuns > 0 && treatment.findings.availableRuns > 0;
  return {
    successRate: delta(baseline.successRate, treatment.successRate, 4),
    qualityOkRate: delta(baseline.quality.okRate, treatment.quality.okRate, 4),
    reviewPassRate: delta(baseline.reviews.passRate, treatment.reviews.passRate, 4),
    evidenceCoverage: delta(baseline.citations.evidenceCoverage, treatment.citations.evidenceCoverage, 4),
    fixedRate: delta(baseline.findings.fixedRate, treatment.findings.fixedRate, 4),
    avgDurationMs: delta(baseline.durationMs.avg, treatment.durationMs.avg, 2),
    avgCostUsd: delta(baseline.efficiency.avgCostUsd, treatment.efficiency.avgCostUsd, 6),
    exceededRate: delta(baseline.budget.exceededRate, treatment.budget.exceededRate, 4),
    missedFindings: findingsComparable ? treatment.findings.missed - baseline.findings.missed : null,
  };
}

function armOf(label, records) {
  return { label, records: records.length, summary: summarizeRecords(records) };
}

function statusFor(baselineRecords, treatmentRecords) {
  const min = EVAL_LIMITS.minArmSamples;
  if (!baselineRecords.length && !treatmentRecords.length) {
    return { available: false, status: 'insufficient_data', reason: 'no_data', unknown: true };
  }
  if (!baselineRecords.length || !treatmentRecords.length) {
    return { available: false, status: 'insufficient_data', reason: 'missing_arm', unknown: true };
  }
  if (baselineRecords.length < min || treatmentRecords.length < min) {
    return { available: true, status: 'insufficient_data', reason: 'min_samples_not_met', unknown: true };
  }
  return { available: true, status: 'sufficient', reason: '', unknown: false };
}

/** 构建一个双臂对比（整体 + 按任务分解，有界）。 */
export function buildComparison({
  name,
  baselineLabel,
  treatmentLabel,
  tasks,
  baselineRecords,
  treatmentRecords,
}) {
  const state = statusFor(baselineRecords, treatmentRecords);
  const baselineArm = armOf(baselineLabel, baselineRecords);
  const treatmentArm = armOf(treatmentLabel, treatmentRecords);
  const deltas =
    state.status === 'sufficient' ? metricDeltas(baselineArm.summary, treatmentArm.summary) : null;
  const perTask = [];
  for (const task of (Array.isArray(tasks) ? tasks : []).slice(0, EVAL_LIMITS.maxTasks)) {
    const baselineTask = baselineRecords.filter((record) => record.taskId === task.id);
    const treatmentTask = treatmentRecords.filter((record) => record.taskId === task.id);
    if (!baselineTask.length && !treatmentTask.length) continue;
    const taskState = statusFor(baselineTask, treatmentTask);
    const baselineSummary = summarizeRecords(baselineTask);
    const treatmentSummary = summarizeRecords(treatmentTask);
    perTask.push({
      taskId: task.id,
      baselineRecords: baselineTask.length,
      treatmentRecords: treatmentTask.length,
      status: taskState.status,
      reason: taskState.reason,
      deltas: taskState.status === 'sufficient' ? metricDeltas(baselineSummary, treatmentSummary) : null,
    });
  }
  return {
    name,
    baseline: baselineLabel,
    treatment: treatmentLabel,
    available: state.available,
    status: state.status,
    reason: state.reason,
    unknown: state.unknown,
    minSamplesPerArm: EVAL_LIMITS.minArmSamples,
    arms: { baseline: baselineArm, treatment: treatmentArm },
    deltas,
    perTask,
  };
}

const RECOMMENDATION_CODES = Object.freeze({
  consensusVsSingle: {
    gain: 'consensus_gain',
    shrink: 'consensus_shrink_signal',
    neutral: 'consensus_neutral',
    unknown: 'consensus_vs_single_unknown',
  },
  scoringRoutingVsBaseline: {
    gain: 'scoring_routing_gain',
    shrink: 'scoring_routing_shrink_signal',
    neutral: 'scoring_routing_neutral',
    unknown: 'scoring_routing_unknown',
  },
});

function metricValue(summary, metric) {
  if (metric === 'successRate') return summary.successRate;
  if (metric === 'qualityOkRate') return summary.quality.okRate;
  return null;
}

function pickMetric(comparison) {
  if (!comparison.deltas) return null;
  for (const metric of ['successRate', 'qualityOkRate']) {
    if (comparison.deltas[metric] != null) return metric;
  }
  return null;
}

/** 从两个对比生成有界增益/收缩/未知建议（不写回任何配置）。 */
export function buildRecommendations(comparisons = {}) {
  const out = [];
  for (const name of ['consensusVsSingle', 'scoringRoutingVsBaseline']) {
    const comparison = comparisons[name];
    if (!comparison) continue;
    const codes = RECOMMENDATION_CODES[name];
    const baselineRecords = comparison.arms?.baseline?.records ?? 0;
    const treatmentRecords = comparison.arms?.treatment?.records ?? 0;
    if (comparison.status !== 'sufficient') {
      out.push({
        code: codes.unknown,
        comparison: name,
        direction: 'unknown',
        reason: comparison.reason || 'insufficient_data',
        quantified: null,
        summary: `样本不足（基线 ${baselineRecords} 条、对照 ${treatmentRecords} 条，每臂至少 ${EVAL_LIMITS.minArmSamples} 条），不判断增益或收缩。`,
      });
      continue;
    }
    const metric = pickMetric(comparison);
    const baselineSummary = comparison.arms.baseline.summary;
    const treatmentSummary = comparison.arms.treatment.summary;
    const baselineValue = metric ? metricValue(baselineSummary, metric) : null;
    const treatmentValue = metric ? metricValue(treatmentSummary, metric) : null;
    const observed = metric ? comparison.deltas[metric] : null;
    if (metric == null || observed == null) {
      out.push({
        code: codes.unknown,
        comparison: name,
        direction: 'unknown',
        reason: 'metric_unavailable',
        quantified: null,
        summary: '样本数量足够但没有可比较的核心比例指标，保持 unknown，不编造结论。',
      });
      continue;
    }
    let direction = 'neutral';
    if (observed >= EVAL_LIMITS.minGainDelta) direction = 'gain';
    else if (observed <= -EVAL_LIMITS.minGainDelta) direction = 'shrink';
    out.push({
      code: codes[direction],
      comparison: name,
      direction,
      reason: '',
      metric,
      baselineValue,
      treatmentValue,
      delta: observed,
      threshold: EVAL_LIMITS.minGainDelta,
      quantified: {
        metric,
        baselineValue,
        treatmentValue,
        delta: observed,
        threshold: EVAL_LIMITS.minGainDelta,
      },
      summary:
        direction === 'gain'
          ? `观测到 ${metric} 差值 +${observed}（对照 − 基线），达到增益阈值 ${EVAL_LIMITS.minGainDelta}；仅作只读建议。`
          : direction === 'shrink'
            ? `观测到 ${metric} 差值 ${observed}（对照 − 基线），低于收缩阈值 -${EVAL_LIMITS.minGainDelta}；建议复核是否收缩该方案。`
            : `${metric} 差值 ${observed}（对照 − 基线）未超过 ±${EVAL_LIMITS.minGainDelta} 阈值，暂判中性。`,
    });
  }
  return out.slice(0, EVAL_LIMITS.maxRecommendations);
}
