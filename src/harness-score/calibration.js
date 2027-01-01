/**
 * 批次 8B：观察期校准/评估报告（只读离线）。
 *
 * 输入历史运行、策略与查询范围，输出有界、脱敏的校准摘要：
 * - 样本充足度（按 Harness / 桶的 n_eff、置信档分布、覆盖维度与缺失原因）
 * - 先验 vs 实证权重与收缩区间摘要（只给观察指标，绝不自动改权重/先验/theta）
 * - 探索采样统计、留出对照、费用未知覆盖（信号汇总见 calibration-signals.js）
 * - 倾向性提示与只读建议
 *
 * 纯函数优先：不写盘、不调用模型、不读取正文/路径；所有数组与字符串有界。
 */

import {
  DIMENSION_KEYS,
  DIMENSION_LABELS,
  buildPolicy,
  parseSelection,
  parseBucketKey,
  sanitizeHarnessId,
} from './policy.js';
import { buildScorecard, deriveStatsFromRuns, scoreHarnessAtLevel } from './build.js';
import { collectCohort, selectionMatches } from './cohort.js';
import { resolveRange } from '../stats.js';
import { dayIndexOf, round } from './math.js';
import {
  CALIBRATION_LIMITS,
  clip,
  runInRange,
  normalizeNow,
  normalizeDays,
  normalizeProjectId,
  normalizeDateText,
  validRuns,
  collectDecisions,
  summarizeExploration,
  summarizeHoldoutGroups,
  summarizeCost,
} from './calibration-signals.js';

export const CALIBRATION_SCHEMA = 1;
export { summarizeHoldoutGroups };

function harvestVersions(capabilityProfiles) {
  const out = {};
  if (!capabilityProfiles || typeof capabilityProfiles !== 'object') return out;
  for (const [id, profile] of Object.entries(capabilityProfiles)) {
    const harnessId = sanitizeHarnessId(id);
    if (!harnessId || !profile || typeof profile !== 'object') continue;
    const version = typeof profile.version === 'string' ? profile.version.trim().slice(0, 40) : '';
    if (version) out[harnessId] = version;
  }
  return out;
}

function missingDimsOf(dims) {
  return DIMENSION_KEYS.filter((key) => !dims || dims[key]?.score == null).map((key) => ({
    key,
    label: DIMENSION_LABELS[key] || key,
    reason: clip(dims?.[key]?.reason || 'no_samples', 40) || 'no_samples',
  }));
}

function smallSampleSummary(card, dims) {
  if (card.score == null || card.confidence === 'insufficient') {
    return { overAmplified: null, note: clip('样本不足，暂不评估权重偏差；不估算缺失维度。') };
  }
  const known = dims.filter((dim) => dim.known);
  const amplified = known.some(
    (dim) =>
      Math.abs((dim.score ?? dim.prior ?? 0) - (dim.prior ?? 0.5)) > 0.25 &&
      (dim.empiricalWeight ?? 0) >= 0.6 &&
      (dim.nEff ?? 0) < 10,
  );
  if (amplified) {
    return {
      overAmplified: true,
      note: clip('初步样本下实证权重偏高，注意小样本放大风险；仅作观察，暂不调权。'),
    };
  }
  if (card.confidence === 'preliminary') {
    return { overAmplified: false, note: clip('初步样本，建议继续观察，不要据此调整权重或先验。') };
  }
  return { overAmplified: false, note: clip('样本较充足，暂未见明显小样本放大。') };
}

function dimsForPrior(card, policy) {
  return DIMENSION_KEYS.map((key) => {
    const dim = card.dims?.[key];
    const known = Boolean(dim && dim.score != null);
    return {
      key,
      label: DIMENSION_LABELS[key] || key,
      weight: card.weights?.[key] ?? policy.weights[key],
      known,
      score: known ? dim.score : null,
      ci: known && Array.isArray(dim.ci) ? [dim.ci[0], dim.ci[1]] : null,
      prior: known ? dim.prior : null,
      priorWeight: known ? dim.priorWeight : null,
      empiricalWeight: known ? dim.empiricalWeight : null,
      n: known ? round(dim.n, 2) : null,
      nEff: known ? round(dim.nEff, 4) : null,
      reason: known ? '' : clip(dim?.reason || 'no_samples', 40) || 'no_samples',
    };
  });
}

function cardToHarness(card) {
  const missing = missingDimsOf(card.dims);
  const unknown = card.score == null;
  return {
    harnessId: card.harnessId,
    bucketUsed: clip(card.bucketUsed, 80),
    fallbackFrom: clip(card.fallbackFrom, 80),
    nTotal: unknown ? null : round(card.nTotal, 2),
    nEff: unknown ? null : round(card.nEff, 2),
    score: card.score ?? null,
    scoreLower: card.scoreLower ?? null,
    scoreUpper: card.scoreUpper ?? null,
    confidence: card.confidence || 'insufficient',
    rankEligible: card.rankEligible === true,
    coverage: unknown ? null : round(card.coverage, 2),
    dimensionsObserved: DIMENSION_KEYS.length - missing.length,
    dimensionsMissing: missing,
    qualityCovered: card.dims?.quality?.score != null,
    reviewCovered: card.dims?.review?.score != null,
    costIncluded: card.dims?.efficiency?.score != null ? card.dims.efficiency.costIncluded === true : null,
    unknown,
    note: unknown ? 'no_samples_or_missing_fields' : '',
  };
}

// eslint-disable-next-line complexity -- 按 Harness/桶枚举候选并计算最小样本得分，集中便于核对边界。
function buildBucketSamples(stats, queryCtx, selection, policy, profiles, options) {
  if (!(stats instanceof Map)) return [];
  const targetId = options.harnessId ? sanitizeHarnessId(options.harnessId) : '';
  const excluded = new Set(
    (Array.isArray(options.excludeHarnesses) ? options.excludeHarnesses : policy.excludeHarnesses)
      .map(sanitizeHarnessId)
      .filter(Boolean),
  );
  const candidates = [];
  for (const [harnessId, buckets] of stats.entries()) {
    if (excluded.has(harnessId)) continue;
    if (targetId && harnessId !== targetId) continue;
    if (!(buckets instanceof Map)) continue;
    for (const [bucketKey, bucket] of buckets.entries()) {
      const parsed = parseBucketKey(bucketKey);
      if (!parsed || !selectionMatches(parsed, selection)) continue;
      let weight = 0;
      for (const days of bucket.dims.values()) {
        for (const [day, cell] of days.entries()) {
          const idx = dayIndexOf(Date.parse(`${day}T00:00:00.000Z`));
          if (!Number.isFinite(idx)) continue;
          if (queryCtx.fromIdx != null && idx < queryCtx.fromIdx) continue;
          if (queryCtx.toIdx != null && idx > queryCtx.toIdx) continue;
          weight += Number(cell.n) || 0;
        }
      }
      if (!(weight > 0)) {
        for (const field of ['dur', 'costM', 'costE']) {
          for (const day of bucket.eff[field].keys()) {
            const idx = dayIndexOf(Date.parse(`${day}T00:00:00.000Z`));
            if (!Number.isFinite(idx)) continue;
            if (queryCtx.fromIdx != null && idx < queryCtx.fromIdx) continue;
            if (queryCtx.toIdx != null && idx > queryCtx.toIdx) continue;
            weight += 1;
          }
        }
      }
      if (!(weight > 0)) continue;
      candidates.push({ harnessId, bucketKey, parsed, weight });
    }
  }
  candidates.sort(
    (a, b) =>
      b.weight - a.weight || a.harnessId.localeCompare(b.harnessId) || a.bucketKey.localeCompare(b.bucketKey),
  );
  const out = [];
  for (const candidate of candidates.slice(0, CALIBRATION_LIMITS.buckets)) {
    const exact = {
      taskType: candidate.parsed.taskType,
      mode: candidate.parsed.mode,
      role: candidate.parsed.role,
    };
    const cohort = collectCohort(stats, queryCtx, exact);
    const harnessData = cohort.harnesses.get(candidate.harnessId) || null;
    const scored = scoreHarnessAtLevel(candidate.harnessId, harnessData, cohort, {
      policy,
      profiles,
      levelPermission: exact,
    });
    const missing = missingDimsOf(scored.dims);
    const unknown = scored.score == null;
    out.push({
      harnessId: candidate.harnessId,
      bucket: clip(candidate.bucketKey, 80),
      taskType: clip(candidate.parsed.taskType, 40),
      mode: clip(candidate.parsed.mode, 20),
      role: clip(candidate.parsed.role, 20),
      nTotal: unknown ? null : round(scored.nTotal, 2),
      nEff: unknown ? null : round(scored.nEff, 2),
      score: scored.score,
      confidence: scored.confidence || 'insufficient',
      dimensionsObserved: DIMENSION_KEYS.length - missing.length,
      dimensionsMissing: missing,
      qualityCovered: scored.dims?.quality?.score != null,
      reviewCovered: scored.dims?.review?.score != null,
      unknown,
    });
  }
  return out;
}

function overallSamples(cards, byHarness) {
  const confidenceCounts = { stable: 0, preliminary: 0, insufficient: 0 };
  const withSamples = byHarness.filter((item) => !item.unknown);
  const missingReasons = new Map();
  for (const item of byHarness) {
    for (const missing of item.dimensionsMissing) {
      missingReasons.set(missing.reason, (missingReasons.get(missing.reason) || 0) + 1);
    }
  }
  let nEffSum = 0;
  let nTotalSum = 0;
  let dimsSum = 0;
  let qualityCovered = 0;
  let reviewCovered = 0;
  for (const item of withSamples) {
    const tier = ['stable', 'preliminary', 'insufficient'].includes(item.confidence)
      ? item.confidence
      : 'insufficient';
    confidenceCounts[tier] += 1;
    nEffSum += Number(item.nEff) || 0;
    nTotalSum += Number(item.nTotal) || 0;
    dimsSum += Number(item.dimensionsObserved) || 0;
    if (item.qualityCovered) qualityCovered += 1;
    if (item.reviewCovered) reviewCovered += 1;
  }
  const unknown = withSamples.length === 0;
  return {
    harnesses: cards.length,
    harnessesWithSamples: withSamples.length,
    harnessesUnknown: byHarness.length - withSamples.length,
    nTotal: unknown ? null : round(nTotalSum, 2),
    nEff: unknown ? null : round(nEffSum, 2),
    confidenceCounts,
    dimensionsTotal: DIMENSION_KEYS.length,
    dimensionsObservedAvg: unknown ? null : round(dimsSum / withSamples.length, 2),
    qualityCovered,
    reviewCovered,
    qualityCoverage: unknown ? null : round(qualityCovered / withSamples.length, 4),
    reviewCoverage: unknown ? null : round(reviewCovered / withSamples.length, 4),
    missingReasons: [...missingReasons.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([reason, count]) => ({ reason: clip(reason, 40), count })),
    unknown,
    note: clip(
      unknown
        ? '暂无可评估样本（无样本或旧记录缺字段，按未知处理，不估算）。'
        : confidenceCounts.insufficient > 0
          ? '部分 Harness 样本不足，仅作参考。'
          : '',
    ),
  };
}

function buildBiasAndAdvice(context) {
  const {
    policy,
    scorecard,
    exploration,
    holdout,
    costCoverage,
    ledgerData,
    samples,
    priorHarnesses,
    source,
  } = context;
  const bias = [];
  const advice = [];
  const addBias = (code, level, text) => {
    if (bias.length >= CALIBRATION_LIMITS.bias) return;
    bias.push({ code, level, text: clip(text) });
  };
  const addAdvice = (code, text) => {
    if (advice.length >= CALIBRATION_LIMITS.advice) return;
    advice.push({ code, text: clip(text) });
  };
  const exclusions = scorecard.exclusions || {};
  addAdvice(
    'no_auto_weight_change',
    '只读观察：不会自动修改权重、先验强度、theta 或探索率；调整前需人工评估与批准。',
  );
  if (scorecard.disabled) addBias('score_display_disabled', 'warn', '评分展示已关闭；校准仅汇总历史观测。');
  if (Number(exclusions.legacy) > 0) {
    addBias(
      'legacy_records',
      'info',
      `旧记录 ${Number(exclusions.legacy)} 条缺少新字段，按 unknown/未标注处理。`,
    );
    addAdvice('legacy_unknown', '旧记录缺字段按 unknown 处理，不估算；补齐新字段后再纳入评估。');
  }
  if (Number(exclusions.versionDiscounted) > 0) {
    addBias(
      'version_drift',
      'info',
      `版本不一致的历史样本 ${Number(exclusions.versionDiscounted)} 项已按权重折扣处理，存在版本漂移。`,
    );
  }
  if (ledgerData?.stale) {
    addBias('ledger_stale', 'warn', '聚合账本已过期或读取失败；校准基于可读历史运行派生。');
  }
  if (ledgerData?.behind) {
    addBias('ledger_behind', 'warn', '聚合账本落后于最近运行；历史与账本可能不一致（stale/behind）。');
  }
  if (Array.isArray(policy.excludeHarnesses) && policy.excludeHarnesses.length > 0) {
    addBias(
      'excluded_harnesses',
      'info',
      `已排除 ${policy.excludeHarnesses.length} 个 Harness，不参与校准样本与统计。`,
    );
  }
  if (exploration.totalAssignments === 0) {
    addBias(
      'exploration_no_decisions',
      'info',
      `配置探索率 ${policy.explorationRate}；暂无派活审计样本，未发现探索样本。`,
    );
    addAdvice(
      'exploration_off_or_unhit',
      '未发现探索样本：如计划评估探索效果，需由用户显式启用探索采样并承担相应额度分布变化。',
    );
  } else if (exploration.explorationCount === 0) {
    addBias(
      'exploration_no_samples',
      'info',
      `配置探索率 ${policy.explorationRate}，但尚无探索派活样本（未发现探索样本）。`,
    );
    addAdvice(
      'exploration_off_or_unhit',
      '未发现探索样本：如计划评估探索效果，需由用户显式启用探索采样并承担相应额度分布变化。',
    );
  } else {
    addBias(
      'exploration_observed',
      'info',
      `探索派活 ${exploration.explorationCount}/${exploration.totalAssignments} 次（${(exploration.explorationRatio * 100).toFixed(1)}%）。`,
    );
    addBias('selection_bias', 'info', exploration.comparison.selectionBiasWarning);
    if (exploration.comparison.reason === 'insufficient_samples') {
      addAdvice(
        'exploration_more_samples',
        `探索样本或同桶对照不足（每桶至少 ${CALIBRATION_LIMITS.minCompare} 条），暂不解读差异。`,
      );
    }
    if (
      policy.explorationRate > 0 &&
      exploration.totalAssignments >= 10 &&
      Math.abs(exploration.explorationRatio - policy.explorationRate) > 0.15
    ) {
      addBias(
        'exploration_rate_mismatch',
        'info',
        `观察探索比例 ${(exploration.explorationRatio * 100).toFixed(1)}% 与配置 ${(policy.explorationRate * 100).toFixed(1)}% 偏差较大，受样本与任务结构影响。`,
      );
    }
  }
  if (!holdout.available) {
    addBias('holdout_missing', 'info', '无留出样本；trial 基准需用户显式发起并可能消耗额度。');
    addAdvice(
      'trial_benchmark_opt_in',
      '无留出样本：如需留出对照，请由用户显式发起 kind=trial 基准运行（可能消耗真实额度）。',
    );
  } else {
    addBias('holdout_present', 'info', `已有 ${holdout.trialCount} 次 trial 留出运行，与正式运行分开统计。`);
  }
  if (!costCoverage.available) {
    addBias('cost_unknown', 'info', '暂无费用观测，未知不按 0 计；成本相关结论需谨慎。');
    addAdvice('cost_caution', '学校 API 不返回计价：费用未知不当 0，成本/效率结论需谨慎。');
  } else if (Number(costCoverage.unknown) > 0) {
    addBias(
      'cost_unknown',
      'info',
      `费用未知占比 ${(costCoverage.unknownRate * 100).toFixed(1)}%；学校 API 不返回计价，成本结论需谨慎。`,
    );
    addAdvice('cost_caution', '学校 API 不返回计价：费用未知不当 0，成本/效率结论需谨慎。');
  }
  if (samples.overall.unknown) {
    addAdvice('collect_more_samples', '样本不足：继续积累正式运行样本后再评估权重与先验。');
  } else if (samples.overall.confidenceCounts.insufficient > 0) {
    addAdvice('small_sample_caution', '部分 Harness 样本不足：排名与小样本差异仅作参考，不要据此自动调权。');
  }
  if (priorHarnesses.some((item) => item.smallSample.overAmplified === true)) {
    addAdvice('review_amplification', '检测到初步样本下实证权重偏高：建议继续观察，暂不调整权重或先验。');
  }
  if (source?.degraded) {
    addBias('history_degraded', 'warn', '历史记录读取不完整，校准只统计可读运行。');
  }
  return { bias, advice };
}

function coverageNote(coverage) {
  if (!coverage || typeof coverage !== 'object') return '';
  if (coverage.degraded) {
    const reason = clip(coverage.reason || coverage.reasonCode || '读取失败', 60);
    return clip(`历史记录读取不完整（${reason}），本次只统计可读到的运行。`);
  }
  return '';
}

/**
 * 构建只读校准/评估报告（纯函数）。
 * @param {Array<object>} runs 历史运行记录（可包含 trial；不修改输入）
 * @param {object} options 查询与策略上下文
 */
// eslint-disable-next-line complexity -- 校准报告按样本/先验/探索/留出/费用/建议线性装配，集中便于核对口径。
export function buildCalibration(runs = [], options = {}) {
  const now = normalizeNow(options.now);
  const days = normalizeDays(options.days);
  const projectId = normalizeProjectId(options.projectId);
  const from = normalizeDateText(options.from);
  const to = normalizeDateText(options.to);
  const empiricalScoring =
    options.empiricalScoring && typeof options.empiricalScoring === 'object' ? options.empiricalScoring : {};
  const policy = buildPolicy(empiricalScoring);
  const disabled = empiricalScoring.enabled === false;
  const parsedSel = parseSelection({
    bucket: typeof options.bucket === 'string' ? options.bucket : '',
    role: typeof options.role === 'string' ? options.role : '',
    mode: typeof options.mode === 'string' ? options.mode : '',
    taskType: typeof options.taskType === 'string' ? options.taskType : '',
  });
  const selection = parsedSel.ok ? parsedSel.selection : { taskType: '', mode: '', role: '' };
  const profiles =
    options.capabilityProfiles && typeof options.capabilityProfiles === 'object'
      ? options.capabilityProfiles
      : {};
  const range = resolveRange({ from, to, days }, now);
  const allRuns = validRuns(runs);
  const scoped = allRuns.filter(
    (run) => (!projectId || run.projectId === projectId) && runInRange(run, range),
  );
  const formalRuns = scoped.filter((run) => run.kind !== 'trial');
  const trialRuns = scoped.filter((run) => run.kind === 'trial');
  const versions = harvestVersions(profiles);

  const scorecard = buildScorecard(allRuns, {
    now,
    projectId,
    days,
    from,
    to,
    taskType: selection.taskType,
    mode: selection.mode,
    role: selection.role,
    harnessId: options.harnessId || '',
    includeTrials: false,
    source: 'derived',
    empiricalScoring,
    capabilityProfiles: profiles,
    coverage: options.coverage || undefined,
    ledgerData: null,
  });
  const cards = Array.isArray(scorecard.harnesses) ? scorecard.harnesses : [];
  const boundedCards = cards.slice(0, CALIBRATION_LIMITS.harnesses);
  const byHarness = boundedCards.map(cardToHarness);
  const derived = deriveStatsFromRuns(allRuns, { projectId, versions, now, range });
  const queryCtx = {
    fromIdx: range.fromMs != null ? dayIndexOf(range.fromMs) : null,
    toIdx: dayIndexOf(range.toMs ?? now),
    nowIdx: dayIndexOf(now),
    decay: days !== 0,
    halfLifeDays: policy.halfLifeDays,
    profiles,
  };
  const byBucket = buildBucketSamples(derived.stats, queryCtx, selection, policy, profiles, {
    harnessId: options.harnessId || '',
    excludeHarnesses: policy.excludeHarnesses,
  });
  const overall = overallSamples(cards, byHarness);

  const priorHarnesses = boundedCards.map((card) => {
    const dims = dimsForPrior(card, policy);
    const unknown = card.score == null;
    return {
      harnessId: card.harnessId,
      bucketUsed: clip(card.bucketUsed, 80),
      fallbackFrom: clip(card.fallbackFrom, 80),
      policyVersion: policy.policyVersion,
      score: card.score ?? null,
      scoreLower: card.scoreLower ?? null,
      scoreUpper: card.scoreUpper ?? null,
      confidence: card.confidence || 'insufficient',
      nTotal: unknown ? null : round(card.nTotal, 2),
      nEff: unknown ? null : round(card.nEff, 2),
      coverage: unknown ? null : round(card.coverage, 2),
      dims,
      smallSample: smallSampleSummary(card, dims),
    };
  });

  const { decisions, truncated } = collectDecisions(formalRuns);
  const exploration = summarizeExploration(decisions, policy);
  if (truncated) {
    exploration.note = clip(`${exploration.note} 派活记录过多，仅统计最近 ${2000} 条。`);
  }
  const holdout = summarizeHoldoutGroups(allRuns, { now, days, from, to, projectId });
  const costCoverage = summarizeCost(formalRuns, boundedCards);
  const policyVersionsForPrior = exploration.policyVersions
    .slice(0, CALIBRATION_LIMITS.policyVersions)
    .map((item) => ({
      policyVersion: item.policyVersion,
      count: item.count,
      note: item.note,
    }));
  if (!policyVersionsForPrior.some((item) => item.policyVersion === policy.policyVersion)) {
    policyVersionsForPrior.unshift({
      policyVersion: policy.policyVersion,
      count: 0,
      note: '当前生效策略版本',
    });
  }

  const sourceInfo = scorecard.source || {};
  const scope = {
    projectId,
    days,
    from: range.from || '',
    to: range.to || '',
    bucket: `${selection.taskType || '*'}|${selection.mode || '*'}|${selection.role || '*'}`,
    selection,
    harnessId: options.harnessId ? sanitizeHarnessId(options.harnessId) : '',
    source: ['auto', 'derived', 'aggregate'].includes(options.source) ? options.source : 'auto',
    includeTrials: false,
  };
  const notes = [];
  const addNote = (text) => {
    if (notes.length >= CALIBRATION_LIMITS.notes) return;
    const clipped = clip(text);
    if (clipped && !notes.includes(clipped)) notes.push(clipped);
  };
  addNote('校准报告只读离线生成：不改权重/先验/策略，不新增模型调用或额度消耗。');
  addNote('校准基于可读历史运行派生；旧记录缺失字段按 unknown 处理，不估算。');
  if (disabled) addNote('评分展示已关闭；校准仅汇总历史观测。');
  if (scope.source === 'aggregate') {
    addNote('校准始终基于可读历史运行派生（需要任务级分布）；聚合账本状态仅作一致性提示。');
  }
  if (sourceInfo.note) addNote(sourceInfo.note);

  const { bias, advice } = buildBiasAndAdvice({
    policy,
    scorecard,
    exploration,
    holdout,
    costCoverage,
    ledgerData: options.ledgerData || null,
    samples: { overall },
    priorHarnesses,
    source: options.coverage || sourceInfo,
  });

  return {
    schema: CALIBRATION_SCHEMA,
    generatedAt: new Date(now).toISOString(),
    policyVersion: policy.policyVersion,
    disabled,
    readOnly: true,
    changesApplied: false,
    scope,
    source: {
      runs: formalRuns.length,
      trialRuns: trialRuns.length,
      scanned: Number(options.coverage?.scanned) || allRuns.length,
      retentionRuns: Number(options.coverage?.retentionRuns) || 0,
      degraded: options.coverage?.degraded === true,
      basis: 'derived',
      note: coverageNote(options.coverage),
    },
    policy: {
      policyVersion: policy.policyVersion,
      weights: policy.weights,
      roleWeights: policy.roleWeights,
      thetaPrior: policy.thetaPrior,
      halfLifeDays: policy.halfLifeDays,
      assignInfluence: policy.assignInfluence,
      explorationRate: policy.explorationRate,
      excludeHarnesses: [...policy.excludeHarnesses],
    },
    samples: {
      policyVersion: policy.policyVersion,
      overall,
      byHarness,
      byBucket,
      note: overall.note,
    },
    priorVsEmpirical: {
      policyVersion: policy.policyVersion,
      note: clip('只读观察：不会自动修改权重、先验强度或 theta；样本不足时不评估权重偏差。'),
      harnesses: priorHarnesses,
      policyVersions: policyVersionsForPrior.slice(0, CALIBRATION_LIMITS.policyVersions),
    },
    exploration,
    holdout,
    costCoverage,
    bias,
    advice,
    notes,
  };
}
