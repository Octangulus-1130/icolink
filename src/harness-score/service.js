/**
 * 评分服务层：HTTP 路由与 CLI 共用同一套参数校验、评分卡与解释对象构建。
 * 只返回计数/比例/时长/CI/桶键/错误码；绝不回传 prompt、标题、任务描述、输出正文或路径。
 */

import { DEFAULT_EMPIRICAL_SCORING, parseSelection, parseBucketKey, sanitizeHarnessId } from './policy.js';
import { buildScorecard } from './build.js';
import { buildCalibration } from './calibration.js';
import { extractRunContributions } from './extract.js';
import { resolveRange } from '../stats.js';

export { DEFAULT_EMPIRICAL_SCORING };

function readParam(input, key) {
  if (!input) return '';
  if (typeof input.get === 'function') return input.get(key) ?? '';
  const value = input[key];
  return value === undefined || value === null ? '' : String(value);
}

// eslint-disable-next-line complexity -- 评分查询参数逐项校验，错误码与路由/CLI 共用。
export function validateScoreQuery(input = {}) {
  const projectId = String(readParam(input, 'projectId') || '').trim();
  if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
    return { ok: false, code: 'project_id_invalid', message: '项目 id 不合法' };
  }
  const daysRaw = readParam(input, 'days');
  const daysText = String(daysRaw ?? '').trim();
  const days = daysText === '' ? 30 : Number(daysText);
  if (!Number.isFinite(days) || !Number.isInteger(days) || days < 0 || days > 3650) {
    return { ok: false, code: 'score_days_invalid', message: 'days 需要是 0–3650 的整数' };
  }
  const from = String(readParam(input, 'from') || '').trim();
  const to = String(readParam(input, 'to') || '').trim();
  if (from && !Number.isFinite(Date.parse(from))) {
    return { ok: false, code: 'score_range_invalid', message: 'from 不是合法时间' };
  }
  if (to && !Number.isFinite(Date.parse(to))) {
    return { ok: false, code: 'score_range_invalid', message: 'to 不是合法时间' };
  }
  const parsed = parseSelection({
    bucket: String(readParam(input, 'bucket') || ''),
    role: String(readParam(input, 'role') || ''),
    mode: String(readParam(input, 'mode') || ''),
    taskType: String(readParam(input, 'taskType') || ''),
  });
  if (!parsed.ok) return parsed;
  const harnessRaw = String(readParam(input, 'harnessId') || '').trim();
  let harnessId = '';
  if (harnessRaw) {
    harnessId = sanitizeHarnessId(harnessRaw);
    if (!harnessId || harnessId !== harnessRaw) {
      return { ok: false, code: 'score_harness_invalid', message: 'harnessId 不合法' };
    }
  }
  const trialsRaw = String(readParam(input, 'includeTrials') ?? '')
    .trim()
    .toLowerCase();
  let includeTrials = false;
  if (trialsRaw === '1' || trialsRaw === 'true') includeTrials = true;
  else if (trialsRaw === '' || trialsRaw === '0' || trialsRaw === 'false') includeTrials = false;
  else return { ok: false, code: 'score_include_trials_invalid', message: 'includeTrials 只能是 0 或 1' };
  const sourceRaw = String(readParam(input, 'source') || 'auto')
    .trim()
    .toLowerCase();
  if (!['auto', 'derived', 'aggregate'].includes(sourceRaw)) {
    return { ok: false, code: 'score_source_invalid', message: 'source 只能是 auto、derived 或 aggregate' };
  }
  if (projectId && sourceRaw === 'aggregate') {
    return {
      ok: false,
      code: 'score_aggregate_project_unsupported',
      message: '聚合账本为全局本机共享，不支持按项目过滤；请使用 source=derived 或 auto',
    };
  }
  return {
    ok: true,
    query: {
      projectId,
      days,
      from,
      to,
      bucket: String(readParam(input, 'bucket') || ''),
      role: String(readParam(input, 'role') || ''),
      mode: String(readParam(input, 'mode') || ''),
      taskType: String(readParam(input, 'taskType') || ''),
      harnessId,
      includeTrials,
      source: sourceRaw,
      selection: parsed.selection,
    },
  };
}

export function capabilityVersions(core) {
  const out = {};
  try {
    const profiles = core?.config?.capabilityProfiles?.();
    if (profiles && typeof profiles === 'object') {
      for (const [id, profile] of Object.entries(profiles)) {
        const harnessId = sanitizeHarnessId(id);
        if (!harnessId || !profile || typeof profile !== 'object') continue;
        const version = typeof profile.version === 'string' ? profile.version.trim().slice(0, 40) : '';
        if (version) out[harnessId] = version;
      }
    }
  } catch {
    /* 画像是可选先验：读取失败不阻断评分 */
  }
  return out;
}

function historyWithCoverage(core) {
  let history = { runs: [], degraded: false };
  try {
    if (core?.store && typeof core.store.historyRuns === 'function') {
      history = core.store.historyRuns() || history;
    } else if (core?.store?.runs instanceof Map) {
      history = { runs: [...core.store.runs.values()], degraded: false };
    }
  } catch {
    // 原始错误信息可能包含本地绝对路径，只回固定原因码，不回传 error.message。
    history = {
      runs: [],
      degraded: true,
      reason: 'history_read_failed',
      reasonCode: 'history_read_failed',
    };
  }
  const runs = Array.isArray(history.runs) ? history.runs : [];
  return {
    runs,
    coverage: {
      retentionRuns: Number(core?.config?.settings?.historyRetentionRuns) || 0,
      scanned: runs.length,
      degraded: history.degraded === true,
      reason: history.reason || '',
      reasonCode: history.reasonCode || '',
      reasonParams: history.reasonParams || null,
    },
  };
}

function ledgerDataForCore(core, runs, versions) {
  let ledgerData = null;
  try {
    if (core?.scoreLedger && typeof core.scoreLedger.read === 'function') {
      const read = core.scoreLedger.read({ currentVersions: versions });
      const ledgerUpdated = Date.parse(read.meta?.updatedAt || '');
      let latestEnded = 0;
      for (const run of runs) {
        if (!run || typeof run !== 'object' || run.kind === 'trial') continue;
        const at = Date.parse(String(run.endedAt || ''));
        if (Number.isFinite(at) && at > latestEnded) latestEnded = at;
      }
      const behind =
        read.ok === true &&
        Number.isFinite(ledgerUpdated) &&
        latestEnded > 0 &&
        ledgerUpdated + 60_000 < latestEnded;
      ledgerData = {
        stats: read.stats,
        meta: read.meta,
        stale: read.meta?.stale === true || read.ok !== true,
        behind,
      };
    }
  } catch {
    ledgerData = null;
  }
  return ledgerData;
}

export function scorecardForCore(core, query, { now = Date.now() } = {}) {
  const { runs, coverage } = historyWithCoverage(core);
  const empiricalScoring = core?.config?.settings?.empiricalScoring || DEFAULT_EMPIRICAL_SCORING;
  const profiles = (() => {
    try {
      return core?.config?.capabilityProfiles?.() || {};
    } catch {
      return {};
    }
  })();
  const versions = capabilityVersions(core);
  let ledgerData = ledgerDataForCore(core, runs, versions);
  if (query.source === 'auto' && !ledgerData) ledgerData = null;
  return buildScorecard(runs, {
    now,
    projectId: query.projectId,
    days: query.days,
    from: query.from,
    to: query.to,
    bucket: query.bucket,
    role: query.role,
    mode: query.mode,
    taskType: query.taskType,
    harnessId: query.harnessId,
    includeTrials: query.includeTrials,
    source: query.source,
    empiricalScoring,
    capabilityProfiles: profiles,
    coverage,
    ledgerData,
  });
}

/** 批次 8B：只读校准/评估报告（与评分卡共用历史/账本/策略/画像读取与参数校验）。 */
export function calibrationForCore(core, query, { now = Date.now() } = {}) {
  const { runs, coverage } = historyWithCoverage(core);
  const empiricalScoring = core?.config?.settings?.empiricalScoring || DEFAULT_EMPIRICAL_SCORING;
  const profiles = (() => {
    try {
      return core?.config?.capabilityProfiles?.() || {};
    } catch {
      return {};
    }
  })();
  const versions = capabilityVersions(core);
  const ledgerData = ledgerDataForCore(core, runs, versions);
  return buildCalibration(runs, {
    now,
    projectId: query.projectId || '',
    days: query.days ?? 30,
    from: query.from || '',
    to: query.to || '',
    bucket: query.bucket || '',
    role: query.role || '',
    mode: query.mode || '',
    taskType: query.taskType || '',
    harnessId: query.harnessId || '',
    includeTrials: false,
    source: query.source || 'auto',
    empiricalScoring,
    capabilityProfiles: profiles,
    coverage,
    ledgerData,
  });
}

function dimDetail(key, dim, card, policy) {
  const info = dim || { score: null, reason: 'no_samples' };
  return {
    key,
    label: policy.dimensionLabels[key] || key,
    weight: card.weights?.[key] ?? policy.weights[key],
    alpha: policy.alphas[key] ?? policy.thetaPrior,
    formula: policy.formulas[key] || '',
    ...info,
  };
}

/**
 * 解释抽屉数据：维度分解、公式、权重、先验/实证权重、样本摘要（无正文）与趋势。
 */
// eslint-disable-next-line complexity -- 解释对象汇总维度/公式/样本/被拒原因，集中一处便于核对脱敏边界。
export function explainForCore(core, harnessId, query, { now = Date.now() } = {}) {
  const validatedId = sanitizeHarnessId(harnessId);
  if (!validatedId || validatedId !== String(harnessId || '')) {
    const error = new Error('harnessId 不合法');
    error.code = 'score_harness_invalid';
    throw error;
  }
  // 评分主体与列表同源（auto 有账本时读账本，解释与卡片分数一致）；样本摘要仍从历史运行抽取。
  const base = scorecardForCore(core, { ...query, harnessId: validatedId, includeTrials: false }, { now });
  const policy = base.policy;
  const card = base.harnesses[0] || null;
  const dimensions = Object.keys(policy.dimensionLabels).map((key) =>
    dimDetail(key, card?.dims?.[key], card || { weights: {} }, policy),
  );
  const missing = dimensions
    .filter((dim) => dim.score == null)
    .map((dim) => ({
      key: dim.key,
      label: dim.label,
      reason: dim.reason || 'no_samples',
    }));
  const notes = [...(base.notes || []), ...(card?.coverageNotes || [])];
  notes.push('当前批次未采集派活淘汰原因（assignmentAudit），被拒原因列表为空。');

  let samples = [];
  if (!base.disabled) {
    const { runs, coverage } = historyWithCoverage(core);
    const range = resolveRange({ from: query.from, to: query.to, days: query.days }, now);
    const versions = capabilityVersions(core);
    // 样本筛选始终服从请求的筛选条件（即使评分发生了桶回退也不混入范围外样本）。
    const selection = query.selection || { taskType: '', mode: '', role: '' };
    const seen = new Set();
    for (const run of runs) {
      if (!run || typeof run !== 'object' || run.kind === 'trial') continue;
      if (query.projectId && run.projectId !== query.projectId) continue;
      const at = Date.parse(String(run.endedAt || run.updatedAt || run.createdAt || ''));
      if (!Number.isFinite(at)) continue;
      if (range.fromMs != null && at < range.fromMs) continue;
      if (range.toMs != null && at > range.toMs) continue;
      const extracted = extractRunContributions(run, { now, versions, currentVersions: versions });
      for (const sample of extracted.samples) {
        if (sample.harnessId !== validatedId) continue;
        const parsed = parseBucketKey(sample.bucketKey);
        if (!parsed) continue;
        if (selection.taskType && parsed.taskType !== selection.taskType) continue;
        if (selection.mode && parsed.mode !== selection.mode) continue;
        if (selection.role && parsed.role !== selection.role) continue;
        const key = `${sample.runId}|${sample.taskId}|${sample.bucketKey}|${sample.result}`;
        if (seen.has(key)) continue;
        seen.add(key);
        samples.push({
          runId: sample.runId,
          taskId: sample.taskId,
          result: sample.result,
          at: sample.at,
          bucketKey: sample.bucketKey,
          role: parsed.role,
          taskType: parsed.taskType,
          mode: parsed.mode,
        });
      }
    }
    samples.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    samples = samples.slice(0, 50);
    if (card?.score != null && samples.length === 0) {
      notes.push('样本已超出历史保留范围，分数来自聚合账本。');
    }
    void coverage;
  }

  return {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    disabled: base.disabled === true,
    harnessId: validatedId,
    policyVersion: policy.policyVersion,
    policy: {
      dimensionLabels: policy.dimensionLabels,
      weights: policy.weights,
      roleWeights: policy.roleWeights,
      qualitySubWeights: policy.qualitySubWeights,
      collabSubWeights: policy.collabSubWeights,
      alphas: policy.alphas,
      thetaPrior: policy.thetaPrior,
      halfLifeDays: policy.halfLifeDays,
      versionDriftWeight: policy.versionDriftWeight,
      assignInfluence: policy.assignInfluence,
      formulas: policy.formulas,
    },
    scope: base.scope,
    source: base.source,
    bucketUsed: card?.bucketUsed || '',
    fallbackFrom: card?.fallbackFrom || '',
    score: card?.score ?? null,
    scoreLower: card?.scoreLower ?? null,
    scoreUpper: card?.scoreUpper ?? null,
    confidence: card?.confidence || 'insufficient',
    nTotal: card?.nTotal ?? 0,
    nEff: card?.nEff ?? 0,
    coverage: card?.coverage ?? 0,
    dimensions,
    missing,
    trend: card?.trend || [],
    samples,
    sampleCount: samples.length,
    rejectedReasons: [],
    rejectedNote: 'assignment_audit_not_available',
    coverageNotes: card?.coverageNotes || [],
    checkerReference: card?.checkerReference || null,
    notes,
  };
}
