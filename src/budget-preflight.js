/**
 * 运行前成本预检（P1-3 阶段 A1）。
 *
 * 纯函数层：给定设置、项目默认预算、本次请求、历史记录与累计账本，
 * 算出「运行前应该让用户看到什么」：
 * - 本次生效的预算上限与策略，以及每一项来自哪里（设置 / 项目 / 请求）；
 * - 每个 Harness 的 usage 可控能力，明确哪些项不可控；
 * - 项目/工作区本周/本月累计与周期剩余（未知保持未知）；
 * - 同类历史运行的耗时/用量参考区间（明确声明仅参考、不构成承诺）。
 *
 * 路由只负责校验参数与读盘；这里不读文件、不发请求。
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';

import {
  LIMIT_SPECS,
  normalizeCostMeasure,
  normalizeLimits,
  normalizeMeasure,
  normalizePolicy,
} from './budget.js';
import { DEFAULT_PROJECT_ID, PROJECT_ID_RE } from './projects.js';
import { remainingFromBucket, emptyUsageSummary } from './project-usage.js';
import { summarizeUsageSupport, usageSupportFor } from './usage-parser.js';

const HARNESS_ID_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const TERMINAL_RUN_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const MAX_HISTORY_SAMPLES = 30;

function pathKey(value) {
  const resolved = path.resolve(String(value || ''));
  let real = resolved;
  try {
    real = realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function validProjectId(value) {
  return typeof value === 'string' && PROJECT_ID_RE.test(value) ? value : DEFAULT_PROJECT_ID;
}

/** 累计账本的 scope 键：显式/匹配到的项目，缺省归默认项目（工作区）。 */
export function scopeKeyForProject(projectId) {
  return `project:${validProjectId(projectId)}`;
}

/**
 * 选择这次运行按哪个项目的默认预算与累计口径计算：
 * 显式 projectId > 同工作目录的非归档项目 > 默认项目（当前工作区）。
 */
export function pickBudgetProject(projects, { projectId = '', cwd = '' } = {}) {
  if (!projects || typeof projects.get !== 'function') return null;
  const explicitId =
    typeof projectId === 'string' && PROJECT_ID_RE.test(projectId.trim()) ? projectId.trim() : '';
  if (explicitId) {
    const explicit = projects.get(explicitId);
    if (explicit) return explicit;
  }
  if (cwd && typeof projects.list === 'function') {
    let key = '';
    try {
      key = pathKey(cwd);
    } catch {
      key = '';
    }
    if (key) {
      const list = projects.list({ includeArchived: false });
      if (Array.isArray(list)) {
        const match = list.find(
          (item) =>
            item && !item.archivedAt && typeof item.cwd === 'string' && item.cwd && pathKey(item.cwd) === key,
        );
        if (match) return match;
      }
    }
  }
  if (explicitId) return null;
  const def = projects.get(DEFAULT_PROJECT_ID);
  if (def) return def;
  if (typeof projects.list === 'function') {
    const list = projects.list({ includeArchived: false });
    if (Array.isArray(list)) return list.find((item) => item && !item.archivedAt) || null;
  }
  return null;
}

/**
 * 生效预算 = 全局设置 → 项目默认（仅其设了上限的项与对应策略）→ 本次请求。
 * 请求里没写的项不会被项目或设置凭空变成「不限」，旧行为保持完全一致。
 */
// eslint-disable-next-line complexity -- 逐项合并三处来源，线性分支比工厂更直观。
export function resolveEffectiveBudget({ settings = {}, project = null, request = null } = {}) {
  const settingLimits = normalizeLimits(settings?.budget?.limits || settings?.budget || {});
  const projectRaw = project && project.budget && typeof project.budget === 'object' ? project.budget : null;
  const projectLimits = normalizeLimits(projectRaw?.limits || {});
  const requestLimits = normalizeLimits(request?.limits || request || {});
  const hasProjectLimits = LIMIT_SPECS.some((spec) => projectLimits[spec.key] != null);
  const limits = {};
  const sources = {};
  for (const spec of LIMIT_SPECS) {
    const key = spec.key;
    if (requestLimits[key] != null) {
      limits[key] = requestLimits[key];
      sources[key] = 'request';
    } else if (hasProjectLimits && projectLimits[key] != null) {
      limits[key] = projectLimits[key];
      sources[key] = 'project';
    } else if (settingLimits[key] != null) {
      limits[key] = settingLimits[key];
      sources[key] = 'settings';
    } else {
      limits[key] = null;
      sources[key] = 'unset';
    }
  }
  const settingPolicy = normalizePolicy(settings?.budget?.policy, 'stop');
  const projectPolicy =
    hasProjectLimits && projectRaw ? normalizePolicy(projectRaw.policy, settingPolicy) : settingPolicy;
  const policy =
    request && typeof request === 'object' && request.policy != null
      ? normalizePolicy(request.policy, projectPolicy)
      : projectPolicy;
  return { policy, limits, sources, projectBudgetApplied: hasProjectLimits };
}

/** 运行/预检共享的项目归属解析：显式 id > 同 cwd 非归档项目 > 默认项目。 */
export function effectiveBudgetProject(projects, { projectId = '', cwd = '' } = {}) {
  return pickBudgetProject(projects, { projectId, cwd });
}

function rangeOf(values) {
  const list = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  const median = list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
  return {
    min: list[0],
    median: Number(median.toFixed(2)),
    max: list[list.length - 1],
    count: list.length,
  };
}

function durationOf(run) {
  const start = Date.parse(run?.startedAt || '');
  const end = Date.parse(run?.endedAt || '');
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start;
  const elapsed = Number(run?.budget?.elapsedMs);
  if (Number.isFinite(elapsed) && elapsed > 0) return elapsed;
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const sum = steps.reduce((total, step) => {
    const ms = Number(step?.durationMs);
    return total + (Number.isFinite(ms) && ms > 0 ? ms : 0);
  }, 0);
  return sum > 0 ? sum : null;
}

/**
 * 同类历史运行的耗时/用量参考区间。
 *
 * 匹配口径（按可得字段的并集）：同项目（无项目归属归默认项目）、同 Harness
 * （至少命中一个参与者）、同工作流模板（给了 workflowId 时）。排除试运行与非
 * 终态记录；只使用真实记录的数字，缺失字段保持 null。样本最多取最近 30 条。
 */
// eslint-disable-next-line complexity -- 样本匹配与三态区间汇总集中在一处，避免抽象丢失口径。
export function buildHistoryReference(
  runs = [],
  { harnessIds = [], projectId = '', workflowId = '', limit = MAX_HISTORY_SAMPLES } = {},
) {
  const ids = Array.isArray(harnessIds)
    ? [...new Set(harnessIds.filter((id) => typeof id === 'string' && HARNESS_ID_RE.test(id)))].slice(0, 8)
    : [];
  const harnessSet = new Set(ids);
  const scopeId = typeof projectId === 'string' && PROJECT_ID_RE.test(projectId) ? projectId : '';
  const wfId = typeof workflowId === 'string' ? workflowId.slice(0, 40) : '';
  const hasCriteria = harnessSet.size > 0 || Boolean(scopeId) || Boolean(wfId);
  const matched = [];
  if (hasCriteria && Array.isArray(runs)) {
    for (const run of runs) {
      if (!run || typeof run !== 'object') continue;
      if (run.kind === 'trial') continue;
      if (run.state && !TERMINAL_RUN_STATES.has(String(run.state))) continue;
      const runScope = PROJECT_ID_RE.test(String(run.projectId || '')) ? run.projectId : DEFAULT_PROJECT_ID;
      const byProject = Boolean(scopeId) && runScope === scopeId;
      const runHarnesses = Array.isArray(run.harnessIds) ? run.harnessIds : [];
      const byHarness = harnessSet.size > 0 && runHarnesses.some((id) => harnessSet.has(id));
      const byWorkflow = Boolean(wfId) && String(run.workflowId || '') === wfId;
      if (byProject || byHarness || byWorkflow) matched.push(run);
    }
  }
  matched.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const samples = matched.slice(
    0,
    Math.max(1, Math.min(MAX_HISTORY_SAMPLES, Number(limit) || MAX_HISTORY_SAMPLES)),
  );
  const durations = samples.map(durationOf).filter((value) => Number.isFinite(value) && value >= 0);
  let tokenKnown = 0;
  let tokenMeasured = 0;
  let tokenEstimated = 0;
  const tokenValues = [];
  let costKnown = 0;
  let costMeasured = 0;
  let costEstimated = 0;
  const costValues = [];
  for (const run of samples) {
    const rawTokens = run.budget?.tokens;
    const tokenView =
      rawTokens && typeof rawTokens === 'object'
        ? normalizeView(rawTokens)
        : { source: 'unknown', value: null };
    if (tokenView.source !== 'unknown' && tokenView.value != null) {
      tokenKnown += 1;
      if (tokenView.source === 'estimated') tokenEstimated += 1;
      else tokenMeasured += 1;
      tokenValues.push(tokenView.value);
    }
    const costView = normalizeCostView(run.budget?.cost, rawTokens);
    if (costView.source !== 'unknown' && costView.value != null) {
      costKnown += 1;
      if (costView.source === 'estimated') costEstimated += 1;
      else costMeasured += 1;
      costValues.push(costView.value);
    }
  }
  const tokenRange = rangeOf(tokenValues);
  const costRange = rangeOf(costValues);
  return {
    sampleCount: samples.length,
    disclaimer: 'history_reference_only',
    matchedBy: {
      project: Boolean(scopeId),
      harness: harnessSet.size > 0,
      workflow: Boolean(wfId),
    },
    durationMs: rangeOf(durations),
    tokens: tokenRange
      ? {
          ...tokenRange,
          knownRuns: tokenKnown,
          measuredRuns: tokenMeasured,
          estimatedRuns: tokenEstimated,
          unknownRuns: samples.length - tokenKnown,
          source:
            tokenMeasured > 0 && tokenEstimated > 0 ? 'mixed' : tokenMeasured > 0 ? 'measured' : 'estimated',
        }
      : null,
    costUsd: costRange
      ? {
          ...costRange,
          min: Number(costRange.min.toFixed(6)),
          median: Number(costRange.median.toFixed(6)),
          max: Number(costRange.max.toFixed(6)),
          currency: 'USD',
          knownRuns: costKnown,
          measuredRuns: costMeasured,
          estimatedRuns: costEstimated,
          unknownRuns: samples.length - costKnown,
          source:
            costMeasured > 0 && costEstimated > 0 ? 'mixed' : costMeasured > 0 ? 'measured' : 'estimated',
        }
      : null,
    costUnknownRuns: samples.length - costKnown,
    emptyReason: samples.length ? '' : 'no_similar_runs',
  };
}

function normalizeView(raw) {
  return normalizeMeasure(raw);
}
function normalizeCostView(cost, tokens) {
  return normalizeCostMeasure(cost, tokens);
}

/** 组装运行前预检响应；不包含 prompt、密钥或路径原文。 */
export function buildPreflightPayload({
  settings = {},
  project = null,
  harnesses = [],
  usageStore = null,
  runs = [],
  input = {},
  now = Date.now(),
} = {}) {
  const harnessIds = Array.isArray(input.harnessIds)
    ? [...new Set(input.harnessIds.filter((id) => typeof id === 'string' && HARNESS_ID_RE.test(id)))].slice(
        0,
        8,
      )
    : [];
  const scopeProjectId = validProjectId(project?.id);
  const effective = resolveEffectiveBudget({
    settings,
    project,
    request: input.budget && typeof input.budget === 'object' ? input.budget : null,
  });
  const supportItems = (
    Array.isArray(harnesses) && harnesses.length ? harnesses : harnessIds.map((id) => ({ id }))
  )
    .slice(0, 8)
    .map(usageSupportFor);
  const supportSummary = summarizeUsageSupport(supportItems);
  const usage =
    usageStore && typeof usageStore.summary === 'function'
      ? usageStore.summary(scopeProjectId, { now })
      : emptyUsageSummary(scopeProjectId, now);
  const remaining = {
    week: remainingFromBucket(usage.week, effective.limits),
    month: remainingFromBucket(usage.month, effective.limits),
  };
  const history = buildHistoryReference(runs, {
    harnessIds,
    projectId: PROJECT_ID_RE.test(String(input.projectId || '')) ? input.projectId : scopeProjectId,
    workflowId: typeof input.workflowId === 'string' ? input.workflowId : '',
  });
  return {
    budget: {
      policy: effective.policy,
      limits: effective.limits,
      sources: effective.sources,
      projectBudgetApplied: effective.projectBudgetApplied,
      scope: {
        projectId: scopeProjectId,
        name: typeof project?.name === 'string' ? project.name.slice(0, 60) : '',
        workspaceDefault: scopeProjectId === DEFAULT_PROJECT_ID || !input.projectId,
      },
    },
    usageSupport: supportItems,
    usageSupportControllable: supportSummary,
    usage: {
      scopeKey: usage.scopeKey,
      projectId: usage.projectId,
      week: usage.week,
      month: usage.month,
      remaining,
    },
    history,
  };
}
