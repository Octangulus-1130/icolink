/**
 * 阶段 4C：评测任务集与结果数据集的有界校验/归一化。
 *
 * 口径：
 * - 非法、缺字段、超界或旧格式记录不抛错：核心身份缺失按跳过统计，
 *   可选指标缺失按 unknown/null 统计，绝不补 0；
 * - 只读取白名单字段，忽略 prompt/output/raw/cwd/path 等自由文本；
 * - 所有 ID 都要过白名单并做凭据脱敏检测，非法值落为 unknown 且不留原文；
 * - 所有字符串、数组、计数都有上限，问题只以 code+count 计数，不带原始值。
 */

import { normalizeCostMeasure, normalizeMeasure } from '../budget.js';
import { redactBoundedText } from '../redact-value.js';
import { EVAL_CATEGORIES, EVAL_LIMITS, REVIEW_EXPECTATIONS } from './tasks.js';

export const EVAL_MODES = Object.freeze([
  'single_model',
  'consensus',
  'roundtable',
  'relay',
  'lead',
  'workflow',
  'other',
  'unknown',
]);

export const TERMINAL_STATES = Object.freeze(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'BLOCKED']);
export const QUALITY_VERDICTS = Object.freeze(['ok', 'attention', 'defective']);
export const REVIEW_STATUSES = Object.freeze(['PASS', 'REQUEST_CHANGES', 'REJECT', 'UNREVIEWED']);
export const FINAL_VERDICTS = Object.freeze(['accept', 'accept_with_notes', 'revise', 'reject']);
export const BUDGET_STATUSES = Object.freeze(['within', 'exceeded', 'degraded', 'paused']);

const CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const TASK_ID_RE = /^[a-z0-9][a-z0-9-]{2,40}$/;
const RUBRIC_METHODS = new Set(['rule', 'human', 'auto']);
const REVIEW_STATUS_SET = new Set(REVIEW_STATUSES);
const QUALITY_SET = new Set(QUALITY_VERDICTS);
const STATE_SET = new Set(TERMINAL_STATES);
const VERDICT_SET = new Set(FINAL_VERDICTS);
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

const MODE_ALIASES = Object.freeze({
  single: 'single_model',
  'single-model': 'single_model',
  single_model: 'single_model',
  consensus: 'consensus',
  roundtable: 'roundtable',
  'round-table': 'roundtable',
  relay: 'relay',
  lead: 'lead',
  workflow: 'workflow',
  other: 'other',
});

const ROUTING_ALIASES = Object.freeze({
  baseline: 'baseline',
  default: 'baseline',
  static: 'baseline',
  none: 'baseline',
  scored: 'scored',
  score: 'scored',
  routed: 'scored',
});

const BUDGET_ALIASES = Object.freeze({
  ok: 'within',
  within: 'within',
  within_budget: 'within',
  withinbudget: 'within',
  exceeded: 'exceeded',
  over: 'exceeded',
  over_budget: 'exceeded',
  budget_exceeded: 'exceeded',
  degraded: 'degraded',
  budget_degraded: 'degraded',
  paused: 'paused',
  ask: 'paused',
  budget_paused: 'paused',
});

const VERDICT_ALIASES = Object.freeze({
  accept: 'accept',
  accepted: 'accept',
  approved: 'accept',
  pass: 'accept',
  accept_with_notes: 'accept_with_notes',
  'accept-with-notes': 'accept_with_notes',
  acceptwithnotes: 'accept_with_notes',
  revise: 'revise',
  revision: 'revise',
  request_changes: 'revise',
  changes_requested: 'revise',
  reject: 'reject',
  rejected: 'reject',
});

function createCounter() {
  const map = new Map();
  return {
    bump(code, count = 1) {
      if (!code) return;
      map.set(code, (map.get(code) || 0) + Math.max(0, Math.floor(Number(count) || 0)));
    },
    list(limit = EVAL_LIMITS.maxIssues) {
      return [...map.entries()]
        .filter(([, count]) => count > 0)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([code, count]) => ({ code, count }));
    },
  };
}

function boundedText(value, max) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const clean = redactBoundedText(raw, max).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  return { text: clean.slice(0, max), clipped: raw.length > max || clean.length !== raw.trim().length };
}

function normalizeCode(raw, field, issues, { optional = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (optional) return '';
    issues.bump(`missing_${field}`);
    return 'unknown';
  }
  if (typeof raw !== 'string') {
    issues.bump(`invalid_${field}`);
    return optional ? '' : 'unknown';
  }
  const text = raw.trim();
  if (!text) {
    if (optional) return '';
    issues.bump(`missing_${field}`);
    return 'unknown';
  }
  const redacted = redactBoundedText(text, 40);
  if (redacted !== text || text.length > 40 || !CODE_RE.test(text)) {
    issues.bump(`invalid_${field}`);
    return optional ? '' : 'unknown';
  }
  return text;
}

function safeCount(value, max, issues, code) {
  if (value === undefined || value === null) return 0;
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) {
    issues.bump(code);
    return 0;
  }
  if (n > max) {
    issues.bump(code);
    return max;
  }
  return Math.floor(n);
}

// eslint-disable-next-line complexity -- 任务集逐字段校验/截断，集中一处便于核对跳过与问题码。
export function normalizeTaskSet(raw) {
  const issues = createCounter();
  const seen = new Set();
  const tasks = [];
  let skipped = 0;
  let sourceTasks = [];
  let versionRaw = '';
  if (Array.isArray(raw)) {
    sourceTasks = raw;
    issues.bump('invalid_task_set_version');
  } else if (raw && typeof raw === 'object') {
    sourceTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
    versionRaw = raw.taskSetVersion;
  } else {
    issues.bump('invalid_task_set');
    return { ok: false, taskSetVersion: 'unknown', tasks: [], issues: issues.list(), skipped: 0 };
  }
  if (!Array.isArray(raw?.tasks) && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    issues.bump('missing_tasks');
  }
  let taskSetVersion = 'unknown';
  if (typeof versionRaw === 'string' && /^[A-Za-z0-9_.-]{1,24}$/.test(versionRaw.trim())) {
    taskSetVersion = versionRaw.trim();
  } else {
    issues.bump('invalid_task_set_version');
  }
  const scanLimit = EVAL_LIMITS.maxTasks * 8;
  for (let index = 0; index < sourceTasks.length; index += 1) {
    if (index >= scanLimit) {
      skipped += sourceTasks.length - scanLimit;
      issues.bump('task_limit_exceeded', sourceTasks.length - scanLimit);
      break;
    }
    const item = sourceTasks[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skipped += 1;
      issues.bump('invalid_task');
      continue;
    }
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    if (!TASK_ID_RE.test(rawId)) {
      skipped += 1;
      issues.bump(rawId ? 'invalid_task_id' : 'invalid_task');
      continue;
    }
    if (seen.has(rawId)) {
      skipped += 1;
      issues.bump('duplicate_task_id');
      continue;
    }
    if (!EVAL_CATEGORIES.includes(item.category)) {
      skipped += 1;
      issues.bump('invalid_task_category');
      continue;
    }
    const title = boundedText(item.title, EVAL_LIMITS.maxTitle);
    if (!title.text) {
      skipped += 1;
      issues.bump('missing_title');
      continue;
    }
    if (title.clipped) issues.bump('task_field_truncated');
    const prompt = boundedText(item.prompt, EVAL_LIMITS.maxPrompt);
    if (!prompt.text) {
      skipped += 1;
      issues.bump('missing_prompt');
      continue;
    }
    if (prompt.clipped) issues.bump('task_field_truncated');
    const deliverable = boundedText(item.deliverable, EVAL_LIMITS.maxDeliverable);
    if (!deliverable.text) {
      skipped += 1;
      issues.bump('missing_deliverable');
      continue;
    }
    if (deliverable.clipped) issues.bump('task_field_truncated');
    if (!Array.isArray(item.rubric)) {
      skipped += 1;
      issues.bump('missing_rubric');
      continue;
    }
    if (item.rubric.length > EVAL_LIMITS.maxRubricItems) issues.bump('task_field_truncated');
    const rubric = [];
    for (let r = 0; r < item.rubric.length && rubric.length < EVAL_LIMITS.maxRubricItems; r += 1) {
      const entry = item.rubric[r];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        issues.bump('invalid_rubric_item');
        continue;
      }
      const idRaw = typeof entry.id === 'string' ? entry.id.trim() : '';
      const id = CODE_RE.test(idRaw) && redactBoundedText(idRaw, 24) === idRaw ? idRaw.slice(0, 24) : '';
      if (!id) issues.bump('invalid_rubric_item');
      const criterion = boundedText(entry.criterion, EVAL_LIMITS.maxCriterion);
      if (!criterion.text) {
        issues.bump('invalid_rubric_item');
        continue;
      }
      const method = RUBRIC_METHODS.has(entry.method) ? entry.method : 'human';
      if (!RUBRIC_METHODS.has(entry.method)) issues.bump('invalid_rubric_method');
      const weightRaw = Number(entry.weight);
      const weight = Number.isFinite(weightRaw) && weightRaw > 0 && weightRaw <= 10 ? weightRaw : 1;
      if (weight !== weightRaw) issues.bump('invalid_rubric_weight');
      rubric.push({ id: id || `r${r + 1}`, criterion: criterion.text, method, weight });
    }
    if (!rubric.length) {
      skipped += 1;
      issues.bump('missing_rubric');
      continue;
    }
    const capabilities = [];
    const rawCaps = Array.isArray(item.requiredCapabilities) ? item.requiredCapabilities : [];
    if (!Array.isArray(item.requiredCapabilities)) issues.bump('missing_capabilities');
    for (let c = 0; c < rawCaps.length && capabilities.length < EVAL_LIMITS.maxCapabilities; c += 1) {
      const cap = rawCaps[c];
      if (
        typeof cap === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9-]{1,30}$/.test(cap.trim()) &&
        redactBoundedText(cap.trim(), 32) === cap.trim()
      ) {
        capabilities.push(cap.trim());
      } else {
        issues.bump('invalid_capability');
      }
    }
    let reviewExpectation = item.reviewExpectation;
    if (!REVIEW_EXPECTATIONS.includes(reviewExpectation)) {
      issues.bump('invalid_review_expectation');
      reviewExpectation = 'optional';
    }
    if (tasks.length >= EVAL_LIMITS.maxTasks) {
      skipped += 1;
      issues.bump('task_limit_exceeded');
      continue;
    }
    seen.add(rawId);
    tasks.push({
      id: rawId,
      title: title.text,
      category: item.category,
      prompt: prompt.text,
      deliverable: deliverable.text,
      rubric,
      requiredCapabilities: capabilities,
      reviewExpectation,
    });
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: tasks.length > 0,
    taskSetVersion,
    tasks,
    issues: issues.list(),
    skipped,
  };
}

function toMeasureRaw(value, sourceFallback, noteFallback) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' || typeof value === 'string') {
    return { value, source: sourceFallback || 'measured', note: noteFallback || '' };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      value: value.value,
      source: value.source ?? sourceFallback,
      note: value.note ?? noteFallback ?? '',
    };
  }
  return value;
}

function inspectNumericRaw(raw, max, issues, invalidCode, rangeCode) {
  const numericRaw = typeof raw === 'number' || typeof raw === 'string' ? raw : raw?.value;
  if (numericRaw === undefined || numericRaw === null || numericRaw === '') return true;
  if (typeof numericRaw !== 'number' && typeof numericRaw !== 'string') {
    issues.bump(invalidCode);
    return false;
  }
  const n = Number(numericRaw);
  if (!Number.isFinite(n) || n < 0) {
    issues.bump(invalidCode);
    return true;
  }
  if (n > max) {
    issues.bump(rangeCode);
    return false;
  }
  return true;
}

function normalizeUsage(usageRaw, issues) {
  const usage = usageRaw && typeof usageRaw === 'object' && !Array.isArray(usageRaw) ? usageRaw : {};
  const tokensRaw = usage.tokens ?? usage.tokenUsage;
  const tokensMeasureRaw = toMeasureRaw(tokensRaw, usage.tokensSource, usage.tokensNote);
  let tokens = { value: null, source: 'unknown' };
  if (tokensMeasureRaw != null) {
    const inRange = inspectNumericRaw(
      tokensRaw,
      EVAL_LIMITS.maxTokens,
      issues,
      'invalid_tokens',
      'tokens_out_of_range',
    );
    if (inRange) {
      const view = normalizeMeasure(tokensMeasureRaw);
      tokens = { value: view.value, source: view.source };
    }
  }
  const costRaw = usage.cost ?? usage.costUsd;
  const costMeasureRaw = toMeasureRaw(costRaw, usage.costSource, usage.costNote);
  let cost = { value: null, source: 'unknown' };
  let legacyZeroCost = false;
  if (costMeasureRaw != null) {
    const inRange = inspectNumericRaw(
      costRaw,
      EVAL_LIMITS.maxCostUsd,
      issues,
      'invalid_cost',
      'cost_out_of_range',
    );
    if (inRange) {
      const view = normalizeCostMeasure(costMeasureRaw, tokensMeasureRaw);
      cost = { value: view.value, source: view.source };
      if (view.legacyZeroCost === true) {
        legacyZeroCost = true;
        issues.bump('legacy_zero_cost');
      }
    }
  }
  return { tokens, cost, legacyZeroCost };
}

function normalizeReviews(raw, issues) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.bump('invalid_reviews');
    return [];
  }
  if (raw.length > EVAL_LIMITS.maxReviews) issues.bump('reviews_truncated');
  const out = [];
  for (const item of raw.slice(0, EVAL_LIMITS.maxReviews)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.bump('invalid_review_status');
      continue;
    }
    const status = String(item.status || '')
      .trim()
      .toUpperCase();
    if (!REVIEW_STATUS_SET.has(status)) {
      issues.bump('invalid_review_status');
      continue;
    }
    out.push({ status, independenceOk: item.independenceOk === true });
  }
  return out;
}

const FINDING_KEYS = Object.freeze(['fixed', 'open', 'reopened', 'acceptedRisk', 'waived', 'missed']);
const FINDING_ALIASES = Object.freeze({
  fixed: 'fixed',
  closed: 'fixed',
  resolved: 'fixed',
  open: 'open',
  reopened: 'reopened',
  accepted_risk: 'acceptedRisk',
  acceptedrisk: 'acceptedRisk',
  waived: 'waived',
  missed: 'missed',
  missed_by_reviewer: 'missed',
});

function normalizeFindings(raw, issues) {
  if (raw === undefined || raw === null) {
    return {
      available: false,
      fixed: null,
      open: null,
      reopened: null,
      acceptedRisk: null,
      waived: null,
      missed: null,
    };
  }
  const counts = Object.fromEntries(FINDING_KEYS.map((key) => [key, 0]));
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 128)) {
      const keyRaw = typeof item === 'string' ? item : item?.status;
      const key =
        FINDING_ALIASES[
          String(keyRaw || '')
            .trim()
            .toLowerCase()
        ];
      if (!key) {
        issues.bump('invalid_findings');
        continue;
      }
      counts[key] += 1;
    }
    return { available: true, ...counts };
  }
  if (typeof raw !== 'object') {
    issues.bump('invalid_findings');
    return {
      available: false,
      fixed: null,
      open: null,
      reopened: null,
      acceptedRisk: null,
      waived: null,
      missed: null,
    };
  }
  const present = FINDING_KEYS.filter((key) => Object.hasOwn(raw, key));
  if (!present.length) {
    issues.bump('invalid_findings');
    return {
      available: false,
      fixed: null,
      open: null,
      reopened: null,
      acceptedRisk: null,
      waived: null,
      missed: null,
    };
  }
  for (const key of FINDING_KEYS) {
    counts[key] = safeCount(raw[key], EVAL_LIMITS.maxFindingCount, issues, 'invalid_findings');
  }
  return { available: true, ...counts };
}

function normalizeCitations(raw, issues) {
  const empty = { available: false, required: null, provided: null, supported: null };
  if (raw === undefined || raw === null) return empty;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    issues.bump('invalid_citations');
    return empty;
  }
  const values = {};
  let valid = true;
  for (const key of ['required', 'provided', 'supported']) {
    const value = raw[key];
    if (value === undefined || value === null) {
      issues.bump('invalid_citations');
      valid = false;
      continue;
    }
    const n =
      typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > EVAL_LIMITS.maxCitationCount) {
      issues.bump('invalid_citations');
      valid = false;
      continue;
    }
    values[key] = Math.floor(n);
  }
  if (!valid) return empty;
  let { required, provided, supported } = values;
  let inconsistent = false;
  if (provided > required) {
    provided = required;
    inconsistent = true;
  }
  if (supported > provided) {
    supported = provided;
    inconsistent = true;
  }
  if (inconsistent) issues.bump('citations_inconsistent');
  return { available: true, required, provided, supported };
}

function normalizeBudget(raw, issues) {
  if (raw === undefined || raw === null) return 'unknown';
  let statusRaw = '';
  if (typeof raw === 'string') statusRaw = raw;
  else if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.status === 'string') statusRaw = raw.status;
    else if (raw.withinBudget === true) statusRaw = 'within';
    else if (raw.exceeded === true) statusRaw = 'exceeded';
    else if (raw.degraded === true) statusRaw = 'degraded';
    else if (raw.paused === true) statusRaw = 'paused';
  }
  const key = String(statusRaw || '')
    .trim()
    .toLowerCase();
  if (BUDGET_ALIASES[key]) return BUDGET_ALIASES[key];
  issues.bump('invalid_budget');
  return 'unknown';
}

function normalizeFinalVerdict(raw, issues) {
  if (raw === undefined || raw === null || raw === '') return 'unknown';
  if (typeof raw !== 'string') {
    issues.bump('invalid_final_verdict');
    return 'unknown';
  }
  const key = raw.trim().toLowerCase().replace(/\s+/g, '_');
  if (VERDICT_SET.has(key)) return key;
  const alias = VERDICT_ALIASES[key];
  if (alias) return alias;
  issues.bump('invalid_final_verdict');
  return 'unknown';
}

function normalizeState(raw, issues) {
  if (raw === undefined || raw === null || raw === '') {
    issues.bump('missing_state');
    return 'UNKNOWN';
  }
  const state = String(raw).trim().toUpperCase();
  if (STATE_SET.has(state)) return state;
  issues.bump('invalid_state');
  return 'UNKNOWN';
}

function normalizeQuality(raw, issues) {
  if (raw === undefined || raw === null) return 'unknown';
  const verdict = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.verdict : '';
  if (typeof verdict === 'string' && QUALITY_SET.has(verdict.trim().toLowerCase())) {
    return verdict.trim().toLowerCase();
  }
  issues.bump('invalid_quality');
  return 'unknown';
}

const FAILURE_OUTCOMES = new Set([
  'failed',
  'failure',
  'error',
  'timeout',
  'timed_out',
  'cancelled',
  'blocked',
  'rejected',
  'budget_exceeded',
  'budget_degraded',
  'budget_paused',
  'empty_output',
  'partial',
]);

function normalizeHarness(raw, issues) {
  let rawId = raw;
  let rawVersion = '';
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    rawId = raw.id;
    rawVersion = raw.version;
  }
  const harness = normalizeCode(rawId, 'harness', issues);
  let version = '';
  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '') {
    const text = typeof rawVersion === 'string' ? rawVersion.trim() : '';
    if (
      text &&
      text.length <= 24 &&
      redactBoundedText(text, 24) === text &&
      /^[A-Za-z0-9_.:+-]{1,24}$/.test(text)
    ) {
      version = text;
    } else {
      issues.bump('invalid_harness_version');
    }
  }
  return { harness, harnessVersion: version };
}

function normalizeMode(raw, issues) {
  if (raw === undefined || raw === null || raw === '') {
    issues.bump('missing_mode');
    return 'unknown';
  }
  if (typeof raw !== 'string') {
    issues.bump('invalid_mode');
    return 'unknown';
  }
  const key = raw.trim().toLowerCase();
  const mode = MODE_ALIASES[key];
  if (mode) return mode;
  issues.bump('invalid_mode');
  return 'unknown';
}

function normalizeRouting(raw, issues) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    issues.bump('invalid_routing');
    return '';
  }
  const routing = ROUTING_ALIASES[raw.trim().toLowerCase()];
  if (routing) return routing;
  issues.bump('invalid_routing');
  return '';
}

function normalizeDuration(raw, issues) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    issues.bump('invalid_duration');
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    issues.bump('invalid_duration');
    return null;
  }
  if (n > EVAL_LIMITS.maxDurationMs) {
    issues.bump('duration_out_of_range');
    return null;
  }
  return Math.round(n);
}

function normalizeRecord(raw, taskSetIds, issues) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.bump('invalid_record');
    return null;
  }
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  if (!taskId) {
    issues.bump('missing_task_id');
    return null;
  }
  if (!taskSetIds.has(taskId)) {
    issues.bump('unknown_task');
    return null;
  }
  const { harness, harnessVersion } = normalizeHarness(raw.harness, issues);
  const mode = normalizeMode(raw.mode, issues);
  const routing = normalizeRouting(raw.routing, issues);
  const state = normalizeState(raw.state, issues);
  let outcome = 'unknown';
  if (raw.outcome === undefined || raw.outcome === null || raw.outcome === '') {
    issues.bump('missing_outcome');
  } else if (typeof raw.outcome !== 'string') {
    issues.bump('invalid_outcome');
  } else {
    const text = raw.outcome.trim().toLowerCase();
    if (text && text.length <= 24 && redactBoundedText(text, 24) === text && CODE_RE.test(text)) {
      outcome = text;
    } else {
      issues.bump('invalid_outcome');
    }
  }
  const success = state === 'COMPLETED' && !FAILURE_OUTCOMES.has(outcome);
  const { tokens, cost, legacyZeroCost } = normalizeUsage(raw.usage, issues);
  return {
    taskId,
    harness,
    harnessVersion,
    mode,
    routing,
    state,
    outcome,
    success,
    durationMs: normalizeDuration(raw.durationMs, issues),
    quality: { verdict: normalizeQuality(raw.quality, issues) },
    reviews: normalizeReviews(raw.reviews, issues),
    findings: normalizeFindings(raw.findings, issues),
    citations: normalizeCitations(raw.citations, issues),
    usage: { tokens, cost },
    legacyZeroCost,
    budget: normalizeBudget(raw.budget, issues),
    finalVerdict: normalizeFinalVerdict(raw.finalVerdict, issues),
  };
}

/**
 * 归一化结果数据集（对象 fixture 或结果数组）。
 * 只读白名单字段；不保留任何输入正文/路径/raw。
 */
export function normalizeDataset(raw, taskSet) {
  const issues = createCounter();
  const taskSetIds = new Set((taskSet?.tasks || []).map((task) => task.id));
  let source = raw;
  let synthetic = false;
  let declaredVersion = '';
  if (Array.isArray(raw)) {
    issues.bump('synthetic_flag_missing_or_invalid');
    source = { results: raw };
  } else if (!raw || typeof raw !== 'object') {
    issues.bump('invalid_dataset');
    source = { results: [] };
  }
  if (Object.hasOwn(source, 'synthetic')) {
    if (typeof source.synthetic === 'boolean') synthetic = source.synthetic;
    else issues.bump('synthetic_flag_missing_or_invalid');
  } else if (!Array.isArray(raw)) {
    issues.bump('synthetic_flag_missing_or_invalid');
  }
  if (typeof source.taskSetVersion === 'string' && source.taskSetVersion.trim()) {
    const text = source.taskSetVersion.trim();
    if (/^[A-Za-z0-9_.-]{1,24}$/.test(text)) {
      declaredVersion = text;
      if (
        taskSet?.taskSetVersion &&
        taskSet.taskSetVersion !== 'unknown' &&
        text !== taskSet.taskSetVersion
      ) {
        issues.bump('task_set_version_mismatch');
      }
    } else {
      issues.bump('invalid_task_set_version');
    }
  }
  const rawResults = Array.isArray(source.results)
    ? source.results
    : Array.isArray(source.runs)
      ? source.runs
      : [];
  if (!Array.isArray(source.results) && !Array.isArray(source.runs)) {
    issues.bump('missing_results');
  }
  const accepted = [];
  let skipped = 0;
  let truncated = false;
  const scanLimit = EVAL_LIMITS.maxResults + 2000;
  for (let index = 0; index < rawResults.length; index += 1) {
    if (index >= scanLimit) {
      issues.bump('result_limit_exceeded', rawResults.length - scanLimit);
      skipped += rawResults.length - scanLimit;
      truncated = true;
      break;
    }
    if (accepted.length >= EVAL_LIMITS.maxResults) {
      issues.bump('result_limit_exceeded');
      skipped += 1;
      truncated = true;
      continue;
    }
    const record = normalizeRecord(rawResults[index], taskSetIds, issues);
    if (!record) {
      skipped += 1;
      continue;
    }
    accepted.push(record);
  }
  accepted.sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return {
    synthetic,
    declaredTaskSetVersion: declaredVersion,
    rawCount: rawResults.length,
    results: accepted,
    skipped,
    truncated,
    issues: issues.list(),
    skippedCodes: issues
      .list(EVAL_LIMITS.maxIssues * 4)
      .filter((item) =>
        ['invalid_record', 'missing_task_id', 'unknown_task', 'result_limit_exceeded'].includes(item.code),
      ),
  };
}

export { boundedText, createCounter };
