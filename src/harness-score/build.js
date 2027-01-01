/**
 * 评分卡与解释对象的构建（纯函数：输入 stats/配置，输出脱敏对象）。
 *
 * 核心口径见 policy.js：
 * - 时间衰减按 UTC 日粒度应用（w=2^(-Δday/H)）
 * - 少样本向能力画像先验收缩；比例维度用 Beta 后验 95% CI，连续维度用加权标准误近似
 * - 缺失/未知维度返回 score:null，不补 0 或 100
 * - 桶回退链 (type,role) → (type,*) → (*,role) → (*,*)
 */

import {
  DIMENSION_KEYS,
  DIMENSION_WEIGHTS,
  DIMENSION_LABELS,
  QUALITY_SUB_WEIGHTS,
  QUALITY_SUB_DIMS,
  COLLAB_SUB_WEIGHTS,
  COLLAB_SUB_DIMS,
  UNTYPED,
  buildPolicy,
  parseSelection,
  parseBucketKey,
  sanitizeHarnessId,
} from './policy.js';
import { resolveRange } from '../stats.js';
import { DAY_MS, betaInterval, clamp01, dayIndexOf, dayKeyToIndex, isoWeekKey, round } from './math.js';
import { createStats, addContributions } from './stats.js';
import { collectCohort, selectionMatches } from './cohort.js';
import { extractRunContributions } from './extract.js';
import { checkerReferenceForRuns } from './checker-quality.js';
import { costBinValue, durationBinValue } from './stats-bucket.js';

function addToMap(map, key, value) {
  map.set(key, (map.get(key) || 0) + value);
}

function priorFor(profiles, harnessId, taskType) {
  const p = profiles && typeof profiles === 'object' ? profiles[harnessId] : null;
  const entry = p && p.entries && typeof p.entries === 'object' ? p.entries[taskType] : null;
  if (!entry) return 0.5;
  let raw = 45;
  if (entry.value === false) return 0.325;
  if (entry.value === true) raw = entry.source === 'probe' ? 56 : 48;
  const capFit = Math.min(1, Math.max(0, (raw - 20) / 60));
  return round(0.5 + 0.35 * (capFit - 0.5), 4);
}

function harvestVersionMap(capabilityProfiles) {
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

function runInRange(run, range) {
  const at = Date.parse(String(run?.endedAt || run?.updatedAt || run?.createdAt || ''));
  if (!Number.isFinite(at)) return false;
  if (range.fromMs != null && at < range.fromMs) return false;
  if (range.toMs != null && at > range.toMs) return false;
  return true;
}

/** 从运行记录派生 stats（不含 trial）。 */
export function deriveStatsFromRuns(
  runs,
  { projectId = '', versions = {}, now = Date.now(), range = null } = {},
) {
  const stats = createStats();
  const exclusions = {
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
  let selectedRuns = 0;
  let excludedTrials = 0;
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run !== 'object') continue;
    if (projectId && run.projectId !== projectId) continue;
    if (range && !runInRange(run, range)) continue;
    if (run.kind === 'trial') {
      excludedTrials += 1;
      exclusions.trial += 1;
      continue;
    }
    selectedRuns += 1;
    const extracted = extractRunContributions(run, { now, versions, currentVersions: versions });
    addContributions(stats, extracted.contributions);
    for (const key of Object.keys(exclusions)) {
      exclusions[key] += Number(extracted.exclusions[key]) || 0;
    }
  }
  return { stats, exclusions, selectedRuns, excludedTrials };
}

function ratioDim(cell, prior, alpha, meta = {}) {
  if (!cell || !(cell.sw > 0)) return null;
  const sw = Math.max(0, cell.sw);
  const swy = Math.max(0, Math.min(sw, cell.swy));
  const score = clamp01((alpha * prior + swy) / (alpha + sw));
  const [lo, hi] = betaInterval(alpha * prior + swy, alpha * (1 - prior) + Math.max(0, sw - swy));
  return {
    score: round(score, 4),
    ci: [round(clamp01(lo), 4), round(clamp01(hi), 4)],
    n: round(cell.n, 2),
    nEff: round(sw, 4),
    prior: round(prior, 4),
    alpha,
    priorWeight: round(alpha / (alpha + sw), 4),
    empiricalWeight: round(sw / (alpha + sw), 4),
    ...meta,
  };
}

function continuousDim(cell, alpha, meta = {}) {
  if (!cell || !(cell.sw > 0)) return null;
  const sw = Math.max(0, cell.sw);
  const rawMean = clamp01(cell.swy / sw);
  const score = clamp01((alpha * 0.5 + cell.swy) / (alpha + sw));
  const rawVar = Math.max(0, cell.swy2 / sw - rawMean * rawMean);
  const se = Math.sqrt(rawVar / Math.max(sw, 1e-9) + 0.25 / (alpha + sw) ** 2);
  const half = 1.959963984540054 * se;
  return {
    score: round(score, 4),
    ci: [round(clamp01(score - half), 4), round(clamp01(score + half), 4)],
    n: round(cell.n, 2),
    nEff: round(sw, 4),
    prior: 0.5,
    alpha,
    priorWeight: round(alpha / (alpha + sw), 4),
    empiricalWeight: round(sw / (alpha + sw), 4),
    ...meta,
  };
}

function efficiencyCell(harness, cohort) {
  const dur = harness.eff.dur;
  const durTotal = [...dur.values()].reduce((sum, n) => sum + n, 0);
  if (!(durTotal > 0)) return null;
  const durScoreOf = (value) => {
    if (!(cohort.durMedian > 0)) return 0;
    return Math.min(2, Math.max(0, cohort.durMedian / Math.max(value, 1e-6))) / 2;
  };
  const summarize = (hist, valueOf, scoreOf) => {
    let weight = 0;
    let sum = 0;
    let sumSq = 0;
    for (const [bin, count] of hist.entries()) {
      const w = Number(count);
      if (!(w > 0)) continue;
      // 直方图键是档位索引，归一化必须用档位代表值（毫秒 / 美元），不能拿索引本身当用量。
      const y = scoreOf(valueOf(Number(bin)));
      weight += w;
      sum += w * y;
      sumSq += w * y * y;
    }
    if (!(weight > 0)) return null;
    const mean = sum / weight;
    const variance = Math.max(0, sumSq / weight - mean * mean);
    return { weight, mean, variance };
  };
  let durMean;
  if (cohort.durTotal <= 1) {
    durMean = { weight: durTotal, mean: 0.5, variance: 0 };
  } else {
    durMean = summarize(dur, durationBinValue, durScoreOf);
  }
  if (!durMean) return null;
  const costCombined = new Map();
  for (const [bin, count] of harness.eff.costM.entries()) addToMap(costCombined, bin, count);
  for (const [bin, count] of harness.eff.costE.entries()) addToMap(costCombined, bin, count);
  const costTotal = [...costCombined.values()].reduce((sum, n) => sum + n, 0);
  let costMean = null;
  if (costTotal > 0 && cohort.costMedian > 0) {
    if (cohort.costTotal <= 1) {
      costMean = { weight: costTotal, mean: 0.5, variance: 0 };
    } else {
      const costScoreOf = (value) => {
        if (!(cohort.costMedian > 0)) return 0;
        return Math.min(2, Math.max(0, cohort.costMedian / Math.max(value, 1e-9))) / 2;
      };
      costMean = summarize(costCombined, costBinValue, costScoreOf);
    }
  }
  const hasCost = Boolean(costMean && costMean.weight > 0);
  const mean = hasCost ? 0.6 * durMean.mean + 0.4 * costMean.mean : durMean.mean;
  const variance = hasCost ? 0.36 * durMean.variance + 0.16 * costMean.variance : durMean.variance;
  const weight = durMean.weight;
  return {
    cell: {
      n: weight,
      sw: weight,
      swy: weight * mean,
      swy2: weight * (variance + mean * mean),
    },
    costObserved: hasCost,
    costCoverage: round(costTotal / Math.max(durTotal, 1e-9), 3),
  };
}

function compositeDim(parts, subWeights, axisMeta) {
  const present = Object.entries(parts).filter(([, value]) => value && value.score != null);
  if (!present.length) return null;
  const weightSum = present.reduce((sum, [key]) => sum + (subWeights[key] || 0), 0);
  if (!(weightSum > 0)) return null;
  let score = 0;
  let variance = 0;
  let n = 0;
  let nEff = 0;
  let prior = 0;
  let priorWeight = 0;
  const outParts = {};
  for (const [key, value] of present) {
    const w = (subWeights[key] || 0) / weightSum;
    score += w * value.score;
    const half = (value.ci[1] - value.ci[0]) / 2;
    variance += (w * half) ** 2;
    n += value.n;
    nEff += value.nEff;
    prior += w * value.prior;
    priorWeight += w * value.priorWeight;
    outParts[key] = { ...value, weight: round(w, 4) };
  }
  const half = Math.sqrt(variance);
  return {
    score: round(score, 4),
    ci: [round(clamp01(score - half), 4), round(clamp01(score + half), 4)],
    n: round(n, 2),
    nEff: round(nEff, 4),
    prior: round(prior, 4),
    priorWeight: round(priorWeight, 4),
    empiricalWeight: round(1 - priorWeight, 4),
    parts: outParts,
    ...axisMeta,
  };
}

// eslint-disable-next-line complexity -- 单 Harness 逐维组装与综合分计算集中一处，便于核对口径。
export function scoreHarnessAtLevel(harnessId, harnessData, cohort, { policy, profiles, levelPermission }) {
  const p0 = priorFor(profiles, harnessId, levelPermission.taskType || UNTYPED);
  const usePrior = levelPermission.taskType ? p0 : 0.5;
  const alpha = policy.alphas;
  const dimsRaw = harnessData ? harnessData.dims : new Map();
  const reliability = ratioDim(dimsRaw.get('reliability'), usePrior, alpha.reliability);
  const review = ratioDim(dimsRaw.get('review'), usePrior, alpha.review);
  const stability = continuousDim(dimsRaw.get('stability'), alpha.stability);
  const qParts = {};
  for (const dim of QUALITY_SUB_DIMS) {
    const built = ratioDim(dimsRaw.get(dim), usePrior, alpha[dim] || alpha.quality);
    if (built) qParts[dim] = built;
  }
  const quality = compositeDim(qParts, QUALITY_SUB_WEIGHTS);
  const cParts = {};
  for (const dim of COLLAB_SUB_DIMS) {
    const built = ratioDim(dimsRaw.get(dim), usePrior, alpha[dim] || alpha.collaboration);
    if (built) cParts[dim] = built;
  }
  const collaboration = compositeDim(cParts, COLLAB_SUB_WEIGHTS);

  let efficiency = null;
  let costObserved = false;
  let costCoverage = null;
  if (harnessData) {
    const eff = efficiencyCell(harnessData, cohort);
    if (eff) {
      costObserved = eff.costObserved;
      costCoverage = eff.costCoverage;
      efficiency = continuousDim(eff.cell, alpha.efficiency, {
        costIncluded: eff.costObserved,
        costCoverage: eff.costCoverage,
      });
    }
  }

  const dims = {
    reliability: reliability || { score: null, reason: 'no_samples' },
    quality: quality || { score: null, reason: 'no_quality_coverage' },
    review: review || { score: null, reason: 'no_review_coverage' },
    efficiency: efficiency || { score: null, reason: 'no_samples' },
    stability: stability || { score: null, reason: 'no_samples' },
    collaboration: collaboration || { score: null, reason: 'no_collaboration_coverage' },
  };

  const role = levelPermission.role || 'maker';
  const weights = policy.roleWeights[role] || DIMENSION_WEIGHTS;
  const observed = DIMENSION_KEYS.filter((key) => dims[key]?.score != null);
  const weightSum = observed.reduce((sum, key) => sum + (weights[key] || 0), 0);
  let score = null;
  let scoreLower = null;
  let scoreUpper = null;
  let confidence = 'insufficient';
  let nTotal = 0;
  let nEffTotal = 0;
  let coverage = 0;
  if (observed.length && weightSum > 0) {
    let mean = 0;
    let variance = 0;
    for (const key of observed) {
      const w = (weights[key] || 0) / weightSum;
      const dim = dims[key];
      mean += w * dim.score;
      const half = (dim.ci[1] - dim.ci[0]) / 2;
      variance += (w * half) ** 2;
    }
    const half = Math.sqrt(variance);
    score = round(mean * 100, 1);
    scoreLower = round(clamp01(mean - half) * 100, 1);
    scoreUpper = round(clamp01(mean + half) * 100, 1);
    const basisKey = dims.reliability?.score != null ? 'reliability' : observed[0];
    const basis = dims[basisKey];
    nTotal = basis?.n ?? 0;
    nEffTotal = basis?.nEff ?? 0;
    coverage = observed.length / DIMENSION_KEYS.length;
    if (nEffTotal < 3 || half > 0.35) confidence = 'insufficient';
    else if (nEffTotal < 10 || half > 0.15) confidence = 'preliminary';
    else confidence = 'stable';
  }
  return {
    dims,
    weights,
    score,
    scoreLower,
    scoreUpper,
    confidence,
    rankEligible: score != null && confidence !== 'insufficient',
    nTotal: round(nTotal, 2),
    nEff: round(nEffTotal, 2),
    coverage: round(coverage, 2),
    costObserved,
    costCoverage,
  };
}

function levelLabel(selection) {
  return `${selection.taskType || '*'}|${selection.mode || '*'}|${selection.role || '*'}`;
}

function fallbackLevels(selection) {
  const levels = [selection];
  const add = (value) => {
    const key = JSON.stringify(value);
    if (!levels.some((item) => JSON.stringify(item) === key)) levels.push(value);
  };
  if (selection.taskType && selection.role) add({ ...selection, role: '' });
  if (selection.taskType) add({ taskType: '', mode: selection.mode, role: selection.role });
  if (selection.role) add({ taskType: selection.taskType, mode: selection.mode, role: '' });
  add({ taskType: '', mode: selection.mode, role: '' });
  return levels;
}

function cardOf(harnessId, scored, meta) {
  return {
    harnessId,
    score: scored.score,
    scoreLower: scored.scoreLower,
    scoreUpper: scored.scoreUpper,
    confidence: scored.confidence,
    rankEligible: scored.rankEligible,
    nTotal: scored.nTotal,
    nEff: scored.nEff,
    coverage: scored.coverage,
    dims: scored.dims,
    weights: scored.weights,
    trend: meta.trend || [],
    bucketUsed: meta.bucketUsed,
    fallbackFrom: meta.fallbackFrom,
    excluded: meta.excluded === true,
    coverageNotes: meta.coverageNotes || [],
  };
}

function buildTrend(stats, query, level, harnessId, policy) {
  if (!(stats instanceof Map)) return [];
  const buckets = stats.get(harnessId);
  if (!(buckets instanceof Map)) return [];
  const weeks = new Set();
  for (const [bucketKey, bucket] of buckets.entries()) {
    const parsed = parseBucketKey(bucketKey);
    if (!parsed || !selectionMatches(parsed, level)) continue;
    const days = new Set();
    for (const dayMap of bucket.dims.values()) for (const day of dayMap.keys()) days.add(day);
    for (const field of ['dur', 'costM', 'costE']) {
      for (const day of bucket.eff[field].keys()) days.add(day);
    }
    for (const day of days) {
      const idx = dayKeyToIndex(day);
      if (!Number.isFinite(idx)) continue;
      if (query.fromIdx != null && idx < query.fromIdx) continue;
      if (query.toIdx != null && idx > query.toIdx) continue;
      const key = isoWeekKey(idx * DAY_MS);
      if (key) weeks.add(key);
    }
  }
  const sortedWeeks = [...weeks].sort().slice(-6);
  const trend = [];
  for (const week of sortedWeeks) {
    // 周一为起点：找到该周周一 UTC 日。
    const parsedWeek = /^(\d{4})-W(\d{2})$/.exec(week);
    if (!parsedWeek) continue;
    const year = Number(parsedWeek[1]);
    const weekNo = Number(parsedWeek[2]);
    const jan4 = Date.UTC(year, 0, 4);
    const jan4Day = (new Date(jan4).getUTCDay() + 6) % 7;
    const week1Monday = jan4 - jan4Day * DAY_MS;
    const mondayIdx = dayIndexOf(week1Monday + (weekNo - 1) * 7 * DAY_MS);
    const weekQuery = { ...query, decay: false };
    const cohort = collectCohort(stats, weekQuery, level, {
      fromIdx: mondayIdx,
      toIdx: mondayIdx + 6,
    });
    if (!cohort.harnesses.has(harnessId)) continue;
    const scored = scoreHarnessAtLevel(harnessId, cohort.harnesses.get(harnessId), cohort, {
      policy,
      profiles: query.profiles,
      levelPermission: level,
    });
    if (scored.score != null) {
      trend.push({ week, score: scored.score, nEff: scored.nEff });
    }
  }
  return trend;
}

function coverageNotesOf(card, live) {
  const notes = [];
  if (card.score == null) return ['暂无数据（样本不足）'];
  if (card.confidence === 'insufficient') notes.push('样本不足，仅参考');
  if (card.dims.quality.score == null) notes.push('质量覆盖不完整');
  if (card.dims.review.score == null) notes.push('暂无独立复核记录');
  if (card.dims.efficiency.score == null) notes.push('暂无耗时观测');
  else if (!card.dims.efficiency.costIncluded) notes.push('成本未知，仅用耗时');
  if (card.dims.collaboration.score == null) notes.push('暂无协作行为观测');
  if (live.versionDiscounted) notes.push('版本已变，历史折扣');
  return notes;
}

function emptyQueryContext({ from, to, days, now, profiles, policy }) {
  const range = resolveRange({ from, to, days }, now);
  const rawDays = Number(days);
  const dayCount = Number.isFinite(rawDays) ? Math.min(3650, Math.max(0, rawDays)) : 30;
  const fromIdx = range.fromMs != null ? dayIndexOf(range.fromMs) : null;
  const toIdx = dayIndexOf(range.toMs);
  return {
    fromIdx,
    toIdx,
    nowIdx: dayIndexOf(now),
    decay: dayCount !== 0,
    halfLifeDays: policy.halfLifeDays,
    range,
    profiles,
  };
}

/** 汇总统计里当前范围内的桶清单与筛选项（给 UI 下拉与 API buckets）。 */
function buildBucketsAndFacets(stats, query, selection, excluded) {
  const buckets = new Map();
  const taskTypes = new Set();
  const roles = new Set();
  const modes = new Set();
  if (!(stats instanceof Map)) return { buckets: [], facets: { taskTypes: [], roles: [], modes: [] } };
  for (const [harnessId, harnessBuckets] of stats.entries()) {
    if (excluded.has(harnessId)) continue;
    for (const [bucketKey, bucket] of harnessBuckets.entries()) {
      const parsed = parseBucketKey(bucketKey);
      if (!parsed || !selectionMatches(parsed, selection)) continue;
      let present = false;
      let maxDimN = 0;
      for (const days of bucket.dims.values()) {
        for (const [day, cell] of days.entries()) {
          const idx = dayKeyToIndex(day);
          if (query.fromIdx != null && idx < query.fromIdx) continue;
          if (query.toIdx != null && idx > query.toIdx) continue;
          present = true;
          maxDimN = Math.max(maxDimN, cell.n);
        }
      }
      if (!present) {
        for (const field of ['dur', 'costM', 'costE']) {
          for (const day of bucket.eff[field].keys()) {
            const idx = dayKeyToIndex(day);
            if (query.fromIdx != null && idx < query.fromIdx) continue;
            if (query.toIdx != null && idx > query.toIdx) continue;
            present = true;
          }
        }
      }
      if (!present) continue;
      taskTypes.add(parsed.taskType);
      roles.add(parsed.role);
      modes.add(parsed.mode);
      const entry = buckets.get(bucketKey) || {
        key: bucketKey,
        taskType: parsed.taskType,
        mode: parsed.mode,
        role: parsed.role,
        n: 0,
        harnesses: new Set(),
      };
      entry.n += Math.max(maxDimN, 0);
      entry.harnesses.add(harnessId);
      buckets.set(bucketKey, entry);
    }
  }
  return {
    buckets: [...buckets.values()]
      .map((item) => ({
        key: item.key,
        taskType: item.taskType,
        mode: item.mode,
        role: item.role,
        n: round(item.n, 2),
        harnesses: item.harnesses.size,
      }))
      .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key)),
    facets: {
      taskTypes: [...taskTypes].sort(),
      roles: [...roles].sort(),
      modes: [...modes].sort(),
    },
  };
}

function baseSourceInfo({ runs, coverage, aggregate, extra = {} }) {
  const scanned = Number(coverage?.scanned) || (Array.isArray(runs) ? runs.length : 0);
  const retentionRuns = Number(coverage?.retentionRuns) || 0;
  const degraded = Boolean(coverage?.degraded);
  return {
    runs: Number.isFinite(Number(extra.selectedRuns)) ? Number(extra.selectedRuns) : 0,
    scanned,
    retentionRuns,
    degraded,
    aggregate,
    legacyRuns: Number(extra.legacyRuns) || 0,
    excludedTrials: Number(extra.excludedTrials) || 0,
    note: degraded ? `历史记录读取不完整（${coverage?.reason || '读取失败'}），本次只统计可读到的运行。` : '',
  };
}

function policySummary(policy) {
  return {
    policyVersion: policy.policyVersion,
    weights: policy.weights,
    roleWeights: policy.roleWeights,
    qualitySubWeights: policy.qualitySubWeights,
    collabSubWeights: policy.collabSubWeights,
    halfLifeDays: policy.halfLifeDays,
    thetaPrior: policy.thetaPrior,
    alphas: policy.alphas,
    versionDriftWeight: policy.versionDriftWeight,
    assignInfluence: policy.assignInfluence,
    explorationRate: policy.explorationRate,
    formulas: policy.formulas,
    dimensionLabels: DIMENSION_LABELS,
  };
}

/**
 * 构建评分卡。
 * @param {Array<object>} runs 历史运行记录
 * @param {object} options
 */
// eslint-disable-next-line max-lines-per-function, complexity -- 评分卡装配按来源/范围/回退/汇总线性展开，集中便于审计口径。
export function buildScorecard(runs = [], options = {}) {
  const now =
    options.now !== null && options.now !== undefined && Number.isFinite(Number(options.now))
      ? Number(options.now)
      : Date.now();
  const empiricalScoring = options.empiricalScoring || options.settings?.empiricalScoring || {};
  const policy = buildPolicy(empiricalScoring);
  const disabled = empiricalScoring && empiricalScoring.enabled === false;
  const parsedSelection = parseSelection({
    bucket: options.bucket || '',
    role: options.role || '',
    mode: options.mode || '',
    taskType: options.taskType || '',
  });
  if (!parsedSelection.ok) {
    const error = new Error(parsedSelection.message);
    error.code = parsedSelection.code;
    throw error;
  }
  const selection = parsedSelection.selection;
  const profiles =
    options.capabilityProfiles && typeof options.capabilityProfiles === 'object'
      ? options.capabilityProfiles
      : {};
  const query = emptyQueryContext({
    from: options.from || '',
    to: options.to || '',
    days: options.days ?? 30,
    now,
    profiles,
    policy,
  });
  const projectId =
    typeof options.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(options.projectId)
      ? options.projectId
      : '';
  const source = ['auto', 'derived', 'aggregate'].includes(options.source) ? options.source : 'auto';
  const allRuns = Array.isArray(runs) ? runs : [];
  const scopedRuns = projectId ? allRuns.filter((run) => run?.projectId === projectId) : allRuns;
  const rangeRuns = scopedRuns.filter((run) => runInRange(run, query.range));
  const trialRuns = rangeRuns.filter((run) => run?.kind === 'trial');
  const versions = harvestVersionMap(profiles);
  const ledgerData = options.ledgerData || null;
  const ledgerUsable = Boolean(
    ledgerData && ledgerData.stats instanceof Map && ledgerData.stats.size > 0 && ledgerData.stale !== true,
  );
  const ledgerBehind = Boolean(ledgerData && ledgerData.behind === true);

  let stats;
  let aggregateMode;
  let derivedInfo = null;
  if (disabled) {
    stats = createStats();
    aggregateMode = 'derived';
  } else if (
    (source === 'aggregate' && !projectId) ||
    (source === 'auto' && !projectId && ledgerUsable && !ledgerBehind)
  ) {
    if (ledgerUsable) {
      stats = ledgerData.stats;
      aggregateMode = 'disk';
    } else {
      stats = createStats();
      aggregateMode = source === 'aggregate' ? 'none' : 'derived';
    }
  } else {
    derivedInfo = deriveStatsFromRuns(scopedRuns, {
      projectId,
      versions,
      now,
      range: query.range,
    });
    stats = derivedInfo.stats;
    aggregateMode = 'derived';
  }

  const excluded = new Set(
    (Array.isArray(options.excludeHarnesses) ? options.excludeHarnesses : policy.excludeHarnesses)
      .map(sanitizeHarnessId)
      .filter(Boolean),
  );
  const targetId = options.harnessId ? sanitizeHarnessId(options.harnessId) : '';

  // 解释/说明用的排除统计（即使读账本也从可读运行里统计，缺失时计 0）。
  let exclusions = derivedInfo?.exclusions || null;
  if (!exclusions) {
    exclusions = {
      trial: trialRuns.length,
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
  const selectedRunsCount = derivedInfo
    ? derivedInfo.selectedRuns
    : rangeRuns.filter((run) => run?.kind !== 'trial').length;

  const levels = fallbackLevels(selection);
  const levelCohorts = new Map();
  const levelScored = new Map();
  const ensureLevel = (index) => {
    if (levelCohorts.has(index)) return levelCohorts.get(index);
    const level = levels[index];
    const cohort = collectCohort(stats, query, level);
    const scoredMap = new Map();
    for (const [harnessId, harnessData] of cohort.harnesses.entries()) {
      scoredMap.set(
        harnessId,
        scoreHarnessAtLevel(harnessId, harnessData, cohort, {
          policy,
          profiles,
          levelPermission: level,
        }),
      );
    }
    const entry = { level, cohort, scoredMap };
    levelCohorts.set(index, entry);
    levelScored.set(index, entry);
    return entry;
  };

  let targetHarnesses = [];
  if (targetId) {
    targetHarnesses = excluded.has(targetId) ? [] : [targetId];
  } else {
    const found = new Set();
    const probeLevel = levels[levels.length - 1];
    const all = collectCohort(stats, query, { ...probeLevel, taskType: '', mode: selection.mode, role: '' });
    for (const harnessId of all.harnesses.keys()) {
      if (!excluded.has(harnessId)) found.add(harnessId);
    }
    targetHarnesses = [...found];
  }

  const harnesses = [];
  for (const harnessId of targetHarnesses) {
    let chosenIndex = -1;
    for (let index = 0; index < levels.length; index += 1) {
      const entry = ensureLevel(index);
      if (entry.cohort.harnesses.has(harnessId)) {
        chosenIndex = index;
        break;
      }
    }
    const levelIndex = chosenIndex === -1 ? 0 : chosenIndex;
    const entry = ensureLevel(levelIndex);
    const harnessData = entry.cohort.harnesses.get(harnessId) || null;
    const scored = scoreHarnessAtLevel(harnessId, harnessData, entry.cohort, {
      policy,
      profiles,
      levelPermission: entry.level,
    });
    const chosenLevelLabel = levelLabel(entry.level);
    const requestedLabel = levelLabel(selection);
    const fallbackFrom = chosenIndex > 0 ? requestedLabel : '';
    const card = cardOf(harnessId, scored, {
      bucketUsed: chosenLevelLabel,
      fallbackFrom,
      trend: chosenIndex === -1 ? [] : buildTrend(stats, query, entry.level, harnessId, policy),
    });
    const live = {
      versionDiscounted:
        (aggregateMode === 'disk'
          ? Number(ledgerData?.meta?.versionDiscounted)
          : Number(exclusions.versionDiscounted)) > 0,
    };
    card.coverageNotes = coverageNotesOf(card, live);
    // C3：checker 质量只作参考展示（轻量、不参与分数与排序，旧记录/无样本为未知）。
    card.checkerReference = checkerReferenceForRuns(
      rangeRuns.filter((run) => run && typeof run === 'object' && run.kind !== 'trial'),
      harnessId,
    );
    harnesses.push(card);
  }

  const confidenceRank = { stable: 0, preliminary: 1, insufficient: 2 };
  harnesses.sort(
    (a, b) =>
      (confidenceRank[a.confidence] ?? 9) - (confidenceRank[b.confidence] ?? 9) ||
      (b.scoreLower ?? -1) - (a.scoreLower ?? -1) ||
      a.harnessId.localeCompare(b.harnessId),
  );

  const { buckets, facets } = buildBucketsAndFacets(stats, query, selection, excluded);
  const notes = [];
  if (disabled) notes.push('评分展示已关闭；可在设置中重新开启。');
  notes.push(
    policy.assignInfluence === 'off'
      ? '评分仅作只读展示，不影响派活（assignInfluence=off）；未知维度不估算，小样本仅参考。'
      : '评分以低权重辅助派活（assignInfluence=assist）；只使用可信下界，低置信度不加分，未知不估算。',
  );
  if (exclusions.trial > 0) notes.push(`试运行已排除 ${exclusions.trial} 次，不计入正式评分。`);
  if (exclusions.budgetTruncated > 0)
    notes.push(`预算截断 ${exclusions.budgetTruncated} 项未计为 Harness 失败。`);
  if (exclusions.envEvents > 0) notes.push(`环境/额度事件 ${exclusions.envEvents} 次未计入失败分母。`);
  if (exclusions.userCancelled > 0) notes.push(`用户取消 ${exclusions.userCancelled} 项未计入完成率分母。`);
  if (exclusions.blocked > 0) notes.push(`BLOCKED（上游失败连带）${exclusions.blocked} 项未计为自身失败。`);
  if (exclusions.unreviewed > 0) notes.push(`未复核 ${exclusions.unreviewed} 项，未计入复核通过率。`);
  if (exclusions.legacy > 0) notes.push(`旧记录 ${exclusions.legacy} 条缺少新字段，按未知/未标注处理。`);
  if (projectId && ledgerUsable && source === 'auto')
    notes.push('聚合账本为全局共享，按项目查看时改用历史运行派生。');
  if (ledgerBehind && source === 'auto') notes.push('聚合账本落后于最近运行，已改用历史运行派生。');
  if (ledgerBehind && aggregateMode === 'disk') notes.push('聚合账本落后于最近运行，结果可能不完整。');
  if (aggregateMode === 'none') notes.push('聚合账本为空或版本不匹配。');
  if (options.includeTrials && trialRuns.length) {
    notes.push(`试运行 ${trialRuns.length} 次单独列示，不参与正式评分。`);
  }

  let trials = null;
  if (options.includeTrials && trialRuns.length) {
    // 试运行单独成表：仅用于探索样张，不混入正式评分。
    const trialAsRun = trialRuns.map((run) => ({ ...run, kind: 'run' }));
    const trialCard = buildScorecard(trialAsRun, {
      ...options,
      days: 0,
      from: '',
      to: '',
      projectId: '',
      source: 'derived',
      includeTrials: false,
      ledgerData: null,
      empiricalScoring: { ...empiricalScoring, enabled: true },
    });
    trials = { count: trialRuns.length, harnesses: trialCard.harnesses };
  }

  return {
    schema: 1,
    policyVersion: policy.policyVersion,
    generatedAt: new Date(now).toISOString(),
    disabled,
    policy: policySummary(policy),
    scope: {
      projectId,
      days: Number.isFinite(Number(options.days)) ? Number(options.days) : 30,
      from: query.range.from,
      to: query.range.to,
      bucket: levelLabel(selection),
      selection,
      harnessId: targetId,
      includeTrials: options.includeTrials === true,
      source,
      decay: query.decay,
    },
    source: baseSourceInfo({
      runs: allRuns,
      coverage: options.coverage,
      aggregate: aggregateMode,
      extra: {
        selectedRuns: selectedRunsCount,
        legacyRuns: exclusions.legacy,
        excludedTrials: trialRuns.length,
      },
    }),
    harnesses,
    buckets,
    facets,
    exclusions: { ...exclusions },
    trials,
    notes,
  };
}
