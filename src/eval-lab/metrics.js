/**
 * 阶段 4C：评测结果聚合指标（纯函数）。
 *
 * 口径与既有 stats / harness-score 对齐：
 * - 分母为 0 的比率返回 null（未知），不编 0 或 100%；
 * - 费用/Token 保持三态（measured / estimated / mixed / unknown），未知不编 0；
 *   费用未知时效率只使用耗时（duration_only）；
 * - 独立复核只认 independenceOk === true 的终审，其余单独计入 unverified；
 * - 输出只含计数、比例、时长与稳定状态码，不含任何正文/路径。
 */

import { EVAL_LIMITS } from './tasks.js';

export function round(value, digits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function ratio(part, whole) {
  return whole > 0 ? round(part / whole, 4) : null;
}

function resourceSource(measuredRuns, estimatedRuns) {
  if (measuredRuns > 0 && estimatedRuns > 0) return 'mixed';
  if (estimatedRuns > 0) return 'estimated';
  if (measuredRuns > 0) return 'measured';
  return 'unknown';
}

function resourceSummary(records, kind) {
  let measuredRuns = 0;
  let estimatedRuns = 0;
  let unknownRuns = 0;
  let total = 0;
  for (const record of records) {
    const view = record.usage?.[kind] || { value: null, source: 'unknown' };
    if (view.source === 'measured' || view.source === 'estimated') {
      if (view.source === 'measured') measuredRuns += 1;
      else estimatedRuns += 1;
      total += Number(view.value) || 0;
    } else {
      unknownRuns += 1;
    }
  }
  const known = measuredRuns + estimatedRuns > 0;
  const isCost = kind === 'cost';
  const value = known ? round(total, isCost ? 6 : 2) : null;
  const note = known
    ? estimatedRuns > 0
      ? isCost
        ? `含 ${estimatedRuns} 次估算，不是账单金额`
        : `含 ${estimatedRuns} 次估算，不是 CLI 回报的真实用量`
      : ''
    : isCost
      ? '费用未知（API 未返回计价）'
      : '运行的 CLI 没有回报 token 用量';
  return {
    known,
    value,
    source: resourceSource(measuredRuns, estimatedRuns),
    measuredRuns,
    estimatedRuns,
    unknownRuns,
    ...(isCost ? { currency: 'USD' } : {}),
    note,
  };
}

function durationSummary(records) {
  const values = records
    .map((record) => record.durationMs)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const knownRuns = values.length;
  if (!knownRuns) {
    return { knownRuns: 0, unknownRuns: records.length, avg: null, median: null, max: null, total: null };
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  const mid = Math.floor(knownRuns / 2);
  const median = knownRuns % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return {
    knownRuns,
    unknownRuns: records.length - knownRuns,
    avg: round(total / knownRuns, 2),
    median: round(median, 2),
    max: values[knownRuns - 1],
    total: round(total, 2),
  };
}

function qualitySummary(records) {
  const counts = { ok: 0, attention: 0, defective: 0, unknown: 0 };
  for (const record of records) {
    const verdict = record.quality?.verdict;
    if (verdict === 'ok' || verdict === 'attention' || verdict === 'defective') counts[verdict] += 1;
    else counts.unknown += 1;
  }
  const known = counts.ok + counts.attention + counts.defective;
  return { ...counts, okRate: ratio(counts.ok, known) };
}

function reviewsSummary(records) {
  const counts = { reviewed: 0, passed: 0, requestChanges: 0, rejected: 0, passRate: null, unverified: 0 };
  for (const record of records) {
    const reviews = Array.isArray(record.reviews) ? record.reviews : [];
    const real = reviews.filter((review) => review && review.status !== 'UNREVIEWED');
    const independent = real.filter((review) => review.independenceOk === true);
    const latest = independent[independent.length - 1];
    if (latest) {
      counts.reviewed += 1;
      if (latest.status === 'PASS') counts.passed += 1;
      else if (latest.status === 'REQUEST_CHANGES') counts.requestChanges += 1;
      else counts.rejected += 1;
    } else if (real.length > 0) {
      counts.unverified += 1;
    }
  }
  counts.passRate = ratio(counts.passed, counts.reviewed);
  return counts;
}

function findingsSummary(records) {
  const out = {
    availableRuns: 0,
    unknownRuns: 0,
    fixed: 0,
    open: 0,
    reopened: 0,
    acceptedRisk: 0,
    waived: 0,
    missed: 0,
    fixedRate: null,
  };
  for (const record of records) {
    const findings = record.findings;
    if (!findings?.available) {
      out.unknownRuns += 1;
      continue;
    }
    out.availableRuns += 1;
    for (const key of ['fixed', 'open', 'reopened', 'acceptedRisk', 'waived', 'missed']) {
      out[key] += Number(findings[key]) || 0;
    }
  }
  const denominator = out.fixed + out.open + out.reopened + out.missed;
  out.fixedRate = denominator > 0 ? round(out.fixed / denominator, 4) : null;
  return out;
}

function citationsSummary(records) {
  const out = {
    availableRuns: 0,
    unknownRuns: 0,
    required: 0,
    provided: 0,
    supported: 0,
    citationRate: null,
    evidenceCoverage: null,
  };
  for (const record of records) {
    const citations = record.citations;
    if (!citations?.available) {
      out.unknownRuns += 1;
      continue;
    }
    out.availableRuns += 1;
    out.required += citations.required;
    out.provided += citations.provided;
    out.supported += citations.supported;
  }
  if (out.required > 0) {
    out.citationRate = round(out.provided / out.required, 4);
    out.evidenceCoverage = round(out.supported / out.required, 4);
  }
  return out;
}

function budgetSummary(records) {
  const out = {
    known: 0,
    within: 0,
    exceeded: 0,
    degraded: 0,
    paused: 0,
    unknown: 0,
    withinRate: null,
    exceededRate: null,
  };
  for (const record of records) {
    const status = ['within', 'exceeded', 'degraded', 'paused'].includes(record.budget)
      ? record.budget
      : 'unknown';
    out[status] += 1;
  }
  out.known = out.within + out.exceeded + out.degraded + out.paused;
  out.unknown = records.length - out.known;
  out.withinRate = ratio(out.within, out.known);
  out.exceededRate = ratio(out.exceeded, out.known);
  return out;
}

function finalVerdictSummary(records) {
  const out = { accept: 0, acceptWithNotes: 0, revise: 0, reject: 0, unknown: 0 };
  for (const record of records) {
    const verdict = record.finalVerdict;
    if (verdict === 'accept') out.accept += 1;
    else if (verdict === 'accept_with_notes') out.acceptWithNotes += 1;
    else if (verdict === 'revise') out.revise += 1;
    else if (verdict === 'reject') out.reject += 1;
    else out.unknown += 1;
  }
  const known = out.accept + out.acceptWithNotes + out.revise + out.reject;
  const accepted = out.accept + out.acceptWithNotes;
  return { ...out, accepted, acceptRate: ratio(accepted, known) };
}

function outcomesSummary(records) {
  const map = new Map();
  for (const record of records) {
    const key = record.outcome || 'unknown';
    map.set(key, (map.get(key) || 0) + 1);
  }
  const rows = [...map.entries()]
    .map(([outcome, count]) => ({ outcome, count }))
    .sort((a, b) => b.count - a.count || a.outcome.localeCompare(b.outcome));
  const top = rows.slice(0, EVAL_LIMITS.maxOutcomes);
  const shown = top.reduce((sum, item) => sum + item.count, 0);
  return { outcomes: top, outcomesOther: records.length - shown };
}

/** 聚合一组已归一化结果记录为有界基准摘要。 */
export function summarizeRecords(records) {
  const list = Array.isArray(records) ? records : [];
  const stateCounts = {
    COMPLETED: 0,
    FAILED: 0,
    TIMED_OUT: 0,
    CANCELLED: 0,
    BLOCKED: 0,
    UNKNOWN: 0,
  };
  let successCount = 0;
  for (const record of list) {
    const state = Object.hasOwn(stateCounts, record.state) ? record.state : 'UNKNOWN';
    stateCounts[state] += 1;
    if (record.success === true) successCount += 1;
  }
  const knownState = list.length - stateCounts.UNKNOWN;
  const durationMs = durationSummary(list);
  const tokens = resourceSummary(list, 'tokens');
  const cost = {
    ...resourceSummary(list, 'cost'),
    legacyZeroCostRuns: list.filter((record) => record.legacyZeroCost === true).length,
  };
  const costKnownRuns = cost.measuredRuns + cost.estimatedRuns;
  const efficiency = {
    basis: cost.known ? 'duration_and_cost' : 'duration_only',
    durationOnly: !cost.known,
    costIncluded: cost.known,
    avgDurationMs: durationMs.avg,
    avgCostUsd: cost.known && costKnownRuns > 0 ? round(cost.value / costKnownRuns, 6) : null,
    note: cost.known
      ? '费用有已知观测，效率可结合耗时与费用；估算与未知仍单列，不按 0 计。'
      : '费用未知（API 未返回计价），效率仅使用耗时，不把未知费用按 0 计。',
  };
  return {
    results: list.length,
    successCount,
    successRate: ratio(successCount, knownState),
    stateCounts,
    ...outcomesSummary(list),
    durationMs,
    quality: qualitySummary(list),
    reviews: reviewsSummary(list),
    findings: findingsSummary(list),
    citations: citationsSummary(list),
    tokens,
    cost,
    efficiency,
    budget: budgetSummary(list),
    finalVerdict: finalVerdictSummary(list),
  };
}
