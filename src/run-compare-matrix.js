/**
 * 批次 6C：2–4 条运行并排对比矩阵（纯函数 + 只读投影）。
 *
 * 口径：
 * - 只读已清洗的运行记录；字段缺失/未回报保持 null（界面显示「未知」），
 *   不把 unknown 或旧 measured $0 费用误报当 0（复用 budget.js 三态）；
 * - 失败分类只输出白名单 code 计数，不输出错误正文；
 * - 复核通过率只认 independenceOk===true 的复核记录（与评分引擎同口径），
 *   取每任务最新一条独立真实复核，PASS 才计入通过；
 * - 结论摘要与 diff 统一走 maskReportText（凭据 + 绝对路径脱敏）后再 diffLines；
 * - 产物清单只输出相对 paths + sha256，不读文件内容、不输出绝对路径；
 * - 同题族推荐只输出 id 与元数据，不输出 prompt 正文；
 * - 所有数组/字符串都有上限，超出时返回 truncated 标记。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { normalizeCostMeasure, normalizeMeasure } from './budget.js';
import { diffLines } from './run-compare.js';
import { answerOfRun } from './thread.js';
import { summarizeTitle } from './title.js';
import { redactBoundedText } from './redact-value.js';
import { PATH_PLACEHOLDER, maskReportPath, maskReportText } from './path-redact.js';
import { buildArtifactIndex } from './storage/records.js';
import { FINDING_STATUSES, projectRunFindings } from './task-graph/findings.js';
import { BUDGET_REASONS, EXTERNAL_FAILURE_KINDS } from './harness-score/extract.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const THREAD_RE = /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/;

export const COMPARE_LIMITS = Object.freeze({
  minRuns: 2,
  maxRuns: 4,
  maxAlignRows: 32,
  maxStepsPerCell: 8,
  maxArtifactsPerCell: 12,
  maxArtifacts: 64,
  maxFamilies: 8,
  maxPromptScan: 200,
  maxSummaryChars: 500,
  maxConclusionChars: 20_000,
  maxDiffLines: 400,
  maxFindings: 128,
});

export const FAILURE_CLASSES = Object.freeze([
  'billing',
  'rate_limit',
  'network',
  'not_ready',
  'auth',
  'quota',
  'budget_exceeded',
  'budget_degraded',
  'budget_paused',
  'cancelled_by_user',
  'timeout',
  'empty_output',
  'failed',
  'other',
]);

const EXTERNAL_SET = new Set(EXTERNAL_FAILURE_KINDS);
const BUDGET_SET = new Set(BUDGET_REASONS);
const FAILURE_SET = new Set(FAILURE_CLASSES);
const CANCEL_REASONS = new Set(['cancelled', 'cancelled_by_user', 'user_cancel']);
const REAL_REVIEWS = new Set(['PASS', 'REQUEST_CHANGES', 'REJECT']);
const ALL_REVIEW_STATUSES = new Set(['PASS', 'REQUEST_CHANGES', 'REJECT', 'UNREVIEWED']);
const FAMILY_REASON_ORDER = ['thread', 'branch', 'prompt', 'workflow'];

function clampInt(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function upper(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function errorResult(code, message) {
  return { ok: false, ids: [], error: { code, message } };
}

/**
 * 解析 `ids=a,b,c`：去重保持顺序；非法 id、少于 2、多于 4 各有稳定错误码。
 * 不合法或空项一律 `compare_ids_invalid`，数量问题在合法去重后判断。
 */
export function parseCompareIds(raw) {
  if (raw == null) return errorResult('compare_ids_invalid', '需要提供 2–4 个运行 id');
  if (typeof raw !== 'string') return errorResult('compare_ids_invalid', '运行 id 列表不合法');
  const value = raw.trim();
  if (!value) return errorResult('compare_ids_invalid', '需要提供 2–4 个运行 id');
  if (value.length > 400) return errorResult('compare_ids_invalid', '运行 id 列表过长');
  const parts = value.split(',').map((item) => item.trim());
  if (parts.some((item) => !item || !RUN_ID_RE.test(item))) {
    return errorResult('compare_ids_invalid', '运行 id 不合法');
  }
  const ids = [];
  const seen = new Set();
  for (const id of parts) {
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length < COMPARE_LIMITS.minRuns) {
    return errorResult('compare_ids_too_few', '至少选择 2 条运行进行对比');
  }
  if (ids.length > COMPARE_LIMITS.maxRuns) {
    return errorResult('compare_ids_too_many', '最多对比 4 条运行');
  }
  return { ok: true, ids, error: null };
}

function makeContext(options = {}) {
  const roots = Array.isArray(options.roots)
    ? options.roots.filter((item) => typeof item === 'string' && item).slice(0, 8)
    : [];
  return { roots };
}

function safeCode(value, max = 40) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !CODE_RE.test(raw)) return '';
  return redactBoundedText(raw, max);
}

function safeId(value, max = 40) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (RUN_ID_RE.test(raw) || THREAD_RE.test(raw) || CODE_RE.test(raw)) return raw.slice(0, max);
  return '';
}

function safeText(value, max, ctx) {
  return maskReportText(value, { max, roots: ctx.roots });
}

function safePath(value, run, ctx) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const base = String(run?.cwd || run?.workspace || '');
  const masked = maskReportPath(value, { roots: ctx.roots, cwd: base });
  if (!masked || masked === PATH_PLACEHOLDER) return '';
  return redactBoundedText(masked.replace(/\\/g, '/'), 300);
}

function shaOf(value) {
  return typeof value === 'string' && SHA256_RE.test(value) ? value : null;
}

function promptFingerprint(prompt) {
  if (typeof prompt !== 'string') return '';
  const normalized = prompt.trim().replace(/\s+/g, ' ');
  if (!normalized) return '';
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

function durationOf(run) {
  const start = Date.parse(String(run?.startedAt || run?.createdAt || ''));
  const end = Date.parse(String(run?.endedAt || ''));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function stepsOf(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const counts = { total: steps.length, completed: 0, failed: 0, timedOut: 0, cancelled: 0, other: 0 };
  const durations = [];
  for (const step of steps) {
    const state = upper(step?.state);
    if (state === 'COMPLETED') counts.completed += 1;
    else if (state === 'FAILED') counts.failed += 1;
    else if (state === 'TIMED_OUT') counts.timedOut += 1;
    else if (state === 'CANCELLED') counts.cancelled += 1;
    else counts.other += 1;
    const ms = Number(step?.durationMs);
    if (Number.isFinite(ms) && ms >= 0) durations.push(ms);
  }
  const total = durations.length ? durations.reduce((sum, value) => sum + value, 0) : null;
  return {
    ...counts,
    totalDurationMs: total,
    avgDurationMs: durations.length ? total / durations.length : null,
  };
}

function tasksOf(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  if (!tasks.length) {
    return { available: false, total: null, completed: null, failed: null, blocked: null, other: null };
  }
  const counts = { total: tasks.length, completed: 0, failed: 0, blocked: 0, other: 0 };
  for (const task of tasks) {
    const status = upper(task?.status);
    if (status === 'COMPLETED') counts.completed += 1;
    else if (status === 'FAILED' || status === 'TIMED_OUT') counts.failed += 1;
    else if (status === 'BLOCKED') counts.blocked += 1;
    else counts.other += 1;
  }
  return { available: true, ...counts };
}

function derivedFailures(run) {
  const list = [];
  for (const step of Array.isArray(run?.steps) ? run.steps : []) {
    if (step?.deliverable === false || step?.supersededBy) continue;
    const state = upper(step?.state);
    if (!['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state)) continue;
    list.push({
      stepId: step.id,
      state,
      reason: step.reason || '',
      failure: step.failure || null,
    });
    if (list.length >= 40) break;
  }
  const synthesis = run?.synthesis;
  if (Array.isArray(run?.steps) && synthesis && typeof synthesis === 'object') {
    const state = upper(synthesis.state);
    if (['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state) && list.length < 40) {
      list.push({
        stepId: synthesis.id,
        state,
        reason: synthesis.reason || '',
        failure: synthesis.failure || null,
        synthesis: true,
      });
    }
  }
  return list;
}

// eslint-disable-next-line complexity -- 失败分类按外部/预算/取消/超时/空输出白名单顺序归类，集中一处便于审计。
function classifyFailure(item, step) {
  const kind = String(item?.failure?.kind || step?.failure?.kind || '')
    .trim()
    .toLowerCase();
  if (EXTERNAL_SET.has(kind)) return kind;
  const reason = String(item?.reason || step?.reason || '').trim();
  const reasonLower = reason.toLowerCase();
  const state = upper(item?.state || step?.state);
  if (BUDGET_SET.has(reason)) return reason;
  if (kind === 'timeout' || state === 'TIMED_OUT' || reasonLower.includes('timeout')) return 'timeout';
  if (reasonLower === 'empty_output' || reasonLower.includes('empty_output')) return 'empty_output';
  if (CANCEL_REASONS.has(reasonLower) || state === 'CANCELLED') return 'cancelled_by_user';
  for (const candidate of EXTERNAL_FAILURE_KINDS) {
    if (reasonLower.includes(candidate)) return candidate;
  }
  if (state === 'FAILED') return 'failed';
  return 'other';
}

function failuresOf(run) {
  const items = Array.isArray(run?.failures) ? run.failures : derivedFailures(run);
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const counts = Object.fromEntries(FAILURE_CLASSES.map((code) => [code, 0]));
  let total = 0;
  for (const item of items.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const step = steps.find((candidate) => candidate?.id === item.stepId) || null;
    const code = classifyFailure(item, step);
    counts[code] = (counts[code] || 0) + 1;
    total += 1;
  }
  // 白名单保证不会出现额外 key。
  for (const key of Object.keys(counts)) if (!FAILURE_SET.has(key)) delete counts[key];
  return { total, counts };
}

function reviewStatsOf(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks.slice(0, 32) : [];
  let total = 0;
  let passed = 0;
  let requestChanges = 0;
  let rejected = 0;
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const reviews = Array.isArray(task.reviews) ? task.reviews : [];
    const independent = reviews.filter(
      (review) =>
        review &&
        typeof review === 'object' &&
        review.independenceOk === true &&
        REAL_REVIEWS.has(upper(review.status)),
    );
    const latest = independent[independent.length - 1];
    if (!latest) continue;
    total += 1;
    const status = upper(latest.status);
    if (status === 'PASS') passed += 1;
    else if (status === 'REQUEST_CHANGES') requestChanges += 1;
    else rejected += 1;
  }
  return {
    total,
    passed,
    requestChanges,
    rejected,
    rate: total ? Number((passed / total).toFixed(4)) : null,
  };
}

function findingsOf(run) {
  let projection = null;
  try {
    projection = projectRunFindings(run);
  } catch {
    projection = null;
  }
  const counts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
  const source = projection?.counts && typeof projection.counts === 'object' ? projection.counts : {};
  for (const status of FINDING_STATUSES) counts[status] = clampInt(source[status], 0, 1000, 0);
  return {
    total: clampInt(projection?.total, 0, COMPARE_LIMITS.maxFindings, 0),
    counts,
    truncated: projection?.truncated === true,
  };
}

function conclusionOf(run, ctx) {
  const { text } = answerOfRun(run);
  const raw = typeof text === 'string' ? text : '';
  const cut = raw.length > COMPARE_LIMITS.maxConclusionChars;
  const masked = maskReportText(raw, { max: COMPARE_LIMITS.maxConclusionChars, roots: ctx.roots });
  return {
    cut,
    diffText: masked,
    summary: maskReportText(raw, { max: COMPARE_LIMITS.maxSummaryChars, roots: ctx.roots }),
    length: Math.min(raw.length, COMPARE_LIMITS.maxConclusionChars),
  };
}

function measurePayload(view, ctx) {
  return {
    value: view.value,
    source: view.source,
    note: safeText(view.note || '', 120, ctx),
  };
}

// eslint-disable-next-line complexity -- 运行级矩阵摘要逐字段白名单投影，集中一处便于核对口径与上限。
function runSummary(run, ctx) {
  const qualityVerdict = ['ok', 'attention', 'defective'].includes(String(run?.quality?.verdict || ''))
    ? String(run.quality.verdict)
    : null;
  const conclusion = conclusionOf(run, ctx);
  return {
    id: RUN_ID_RE.test(String(run?.id || '')) ? run.id : '',
    title: safeText(run?.title || summarizeTitle(run?.prompt || ''), 200, ctx),
    kind: run?.kind === 'trial' ? 'trial' : 'run',
    mode: safeCode(run?.mode || '', 20),
    state: safeCode(run?.state || '', 20),
    outcome: typeof run?.outcome === 'string' && run.outcome ? safeCode(run.outcome, 20) : null,
    createdAt: typeof run?.createdAt === 'string' ? safeText(run.createdAt, 40, ctx) : null,
    endedAt: typeof run?.endedAt === 'string' ? safeText(run.endedAt, 40, ctx) : null,
    durationMs: durationOf(run),
    projectId: /^prj_[a-z0-9]{8,20}$/.test(String(run?.projectId || '')) ? run.projectId : '',
    threadId: safeId(run?.threadId || '', 40),
    turn: clampInt(run?.turn, 1, 9999, 1),
    workflowId: safeId(run?.workflowId || '', 40),
    workflowName: safeText(run?.workflowName || '', 60, ctx),
    workflowVersion:
      Number.isInteger(Number(run?.workflowVersion)) && Number(run.workflowVersion) > 0
        ? Number(run.workflowVersion)
        : null,
    promptFingerprint: promptFingerprint(run?.prompt),
    steps: stepsOf(run),
    tasks: tasksOf(run),
    failures: failuresOf(run),
    quality: { verdict: qualityVerdict },
    reviews: reviewStatsOf(run),
    tokens: measurePayload(normalizeMeasure(run?.budget?.tokens), ctx),
    cost: measurePayload(normalizeCostMeasure(run?.budget?.cost, run?.budget?.tokens), ctx),
    findings: findingsOf(run),
    conclusion: { length: conclusion.length, cut: conclusion.cut, summary: conclusion.summary },
  };
}

/** 把路径索引（任意分隔符）转成查找表：只接受 64 位小写 hex。 */
function normalizeHashMap(raw) {
  const out = new Map();
  if (!raw) return out;
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || !key) continue;
    const slash = key.replace(/\\/g, '/');
    out.set(slash, shaOf(value));
  }
  return out;
}

function hashFor(hashes, rawPath) {
  if (!hashes || typeof rawPath !== 'string') return null;
  const slash = rawPath.replace(/\\/g, '/');
  if (hashes.has(rawPath)) return hashes.get(rawPath);
  if (hashes.has(slash)) return hashes.get(slash);
  return null;
}

function artifactIndexes(runs) {
  return runs.map((run) => {
    try {
      return buildArtifactIndex(run);
    } catch {
      return [];
    }
  });
}

function collectRowKeys(runs, indexes) {
  void indexes;
  const keys = [];
  const seen = new Set();
  let truncated = false;
  for (const run of runs) {
    const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks.slice(0, 64) : [];
    for (const task of tasks) {
      const id = safeId(task?.id, 40);
      if (!id || seen.has(id)) continue;
      if (keys.length >= COMPARE_LIMITS.maxAlignRows) {
        truncated = true;
        continue;
      }
      seen.add(id);
      keys.push(id);
    }
    const steps = Array.isArray(run?.steps) ? run.steps.slice(0, 64) : [];
    for (const step of steps) {
      const id = safeId(step?.taskId, 40);
      if (!id || seen.has(id)) continue;
      if (keys.length >= COMPARE_LIMITS.maxAlignRows) {
        truncated = true;
        continue;
      }
      seen.add(id);
      keys.push(id);
    }
  }
  return { keys, truncated };
}

function latestReview(task) {
  const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    if (!review || typeof review !== 'object') continue;
    const status = upper(review.status);
    if (!ALL_REVIEW_STATUSES.has(status)) continue;
    return {
      status,
      independenceOk: review.independenceOk === true,
      revisions: Math.min(reviews.length, 8),
    };
  }
  return null;
}

// eslint-disable-next-line complexity -- 对齐单元按任务/步骤/复核/产物逐项组装有界投影。
function alignmentCell(run, key, index, hashes, ctx) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const task = tasks.find((item) => safeId(item?.id, 40) === key) || null;
  const steps = (Array.isArray(run?.steps) ? run.steps : []).filter(
    (step) => safeId(step?.taskId, 40) === key,
  );
  if (!task && !steps.length) {
    return {
      runId: run.id,
      present: false,
      title: '',
      harness: '',
      taskStatus: '',
      state: '',
      attempt: 0,
      review: null,
      durationMs: null,
      stepCount: 0,
      steps: [],
      artifacts: [],
    };
  }
  const latestStep = steps[steps.length - 1] || null;
  const durations = steps
    .map((step) => Number(step?.durationMs))
    .filter((ms) => Number.isFinite(ms) && ms >= 0);
  const durationMs = durations.length ? durations.reduce((sum, ms) => sum + ms, 0) : null;
  const stepAttempts = steps.map((step) => clampInt(step?.attempt, 1, 16, 1));
  const attempt = stepAttempts.length ? Math.max(...stepAttempts) : clampInt(task?.attempts, 0, 100, 0);
  const artifacts = index
    .filter((item) => safeId(item?.taskId, 40) === key)
    .slice(0, COMPARE_LIMITS.maxArtifactsPerCell)
    .map((item) => ({
      path: safePath(item.path, run, ctx),
      sha256: hashFor(hashes, item.path),
    }))
    .filter((item) => item.path);
  return {
    runId: run.id,
    present: true,
    title: safeText(task?.title || latestStep?.label || '', 80, ctx),
    harness: safeCode(task?.assignedHarness || latestStep?.harnessId || '', 40),
    taskStatus: safeCode(task?.status || '', 20),
    state: safeCode(latestStep?.state || task?.status || '', 20),
    attempt,
    review: latestReview(task),
    durationMs,
    stepCount: steps.length,
    steps: steps.slice(0, COMPARE_LIMITS.maxStepsPerCell).map((step) => ({
      harnessId: safeCode(step?.harnessId || '', 40),
      role: safeCode(step?.role || '', 20),
      state: safeCode(step?.state || '', 20),
      attempt: clampInt(step?.attempt, 1, 16, 1),
      durationMs:
        Number.isFinite(Number(step?.durationMs)) && Number(step.durationMs) >= 0
          ? Number(step.durationMs)
          : null,
      deliverable: step?.deliverable !== false,
    })),
    artifacts,
  };
}

function buildAlignment(runs, indexes, hashesByRun, ctx) {
  const { keys, truncated: keyTruncated } = collectRowKeys(runs, indexes);
  const rows = keys.map((key) => {
    const cells = runs.map((run, index) => alignmentCell(run, key, indexes[index], hashesByRun[run.id], ctx));
    const title = cells.find((cell) => cell.title)?.title || safeText(key, 80, ctx);
    return { key, title, cells };
  });
  return { rows, truncated: keyTruncated };
}

function buildArtifacts(runs, indexes, hashesByRun, ctx) {
  const paths = [];
  const seen = new Set();
  let truncated = false;
  const perRunMaps = runs.map((run, index) => {
    const map = new Map();
    for (const item of indexes[index].slice(0, COMPARE_LIMITS.maxArtifacts * 4)) {
      const display = safePath(item.path, run, ctx);
      if (!display) continue;
      const sha = hashFor(hashesByRun[run.id], item.path);
      if (!map.has(display) || sha) map.set(display, sha);
    }
    for (const display of map.keys()) {
      if (seen.has(display)) continue;
      if (paths.length >= COMPARE_LIMITS.maxArtifacts) {
        truncated = true;
        break;
      }
      seen.add(display);
      paths.push(display);
    }
    return map;
  });
  const items = paths.map((display) => {
    const runStates = runs.map((run, index) => {
      const present = perRunMaps[index].has(display);
      return {
        runId: run.id,
        present,
        sha256: present ? shaOf(perRunMaps[index].get(display)) : null,
      };
    });
    const missingRunIds = runStates.filter((item) => !item.present).map((item) => item.runId);
    let status;
    if (missingRunIds.length) status = 'partial';
    else {
      const hashes = runStates.map((item) => item.sha256);
      if (hashes.some((value) => !value)) status = 'unknown';
      else if (new Set(hashes).size === 1) status = 'same';
      else status = 'different';
    }
    return { path: display, status, missingRunIds, runs: runStates };
  });
  return { items, total: items.length, truncated };
}

function diffLineSafe(line, ctx) {
  const op = line?.op === '+' || line?.op === '-' ? line.op : '=';
  return { op, text: safeText(line?.text || '', 500, ctx) };
}

function buildConclusion(runs, conclusions, ctx) {
  const diffs = [];
  const base = conclusions[0];
  for (let index = 1; index < runs.length; index += 1) {
    const other = conclusions[index];
    const diff = diffLines(base.diffText, other.diffText);
    diffs.push({
      fromId: runs[0].id,
      toId: runs[index].id,
      equal: diff.equal && !base.cut && !other.cut,
      truncated: diff.truncated || base.cut || other.cut,
      added: diff.added,
      removed: diff.removed,
      lines: diff.lines.slice(0, COMPARE_LIMITS.maxDiffLines).map((line) => diffLineSafe(line, ctx)),
    });
  }
  return {
    equal: diffs.length > 0 && diffs.every((item) => item.equal),
    truncated: diffs.some((item) => item.truncated),
    diffs,
  };
}

function branchFamilyMatch(run, candidate) {
  const runBranch = typeof run?.branchOf?.runId === 'string' ? run.branchOf.runId : '';
  const candBranch = typeof candidate?.branchOf?.runId === 'string' ? candidate.branchOf.runId : '';
  if (runBranch && (runBranch === candidate.id || (candBranch && runBranch === candBranch))) return true;
  return Boolean(candBranch && candBranch === run.id);
}

function familyReasons(run, candidate, runFp, candFp) {
  const reasons = [];
  const runThread = safeId(run?.threadId || '', 40);
  const candThread = safeId(candidate?.threadId || '', 40);
  if (runThread && candThread && runThread === candThread) reasons.push('thread');
  if (branchFamilyMatch(run, candidate)) reasons.push('branch');
  if (runFp && candFp && runFp === candFp) reasons.push('prompt');
  const runWf = safeId(run?.workflowId || '', 40);
  const candWf = safeId(candidate?.workflowId || '', 40);
  const runVer = Number(run?.workflowVersion);
  const candVer = Number(candidate?.workflowVersion);
  if (
    runWf &&
    candWf &&
    runWf === candWf &&
    Number.isInteger(runVer) &&
    Number.isInteger(candVer) &&
    runVer > 0 &&
    runVer === candVer
  ) {
    reasons.push('workflow');
  }
  return reasons;
}

function familyCandidate(candidate, reasons, ctx) {
  const version = Number(candidate?.workflowVersion);
  return {
    id: safeId(candidate?.id || '', 40),
    title: safeText(candidate?.title || summarizeTitle(candidate?.prompt || ''), 120, ctx),
    state: safeCode(candidate?.state || '', 20),
    outcome:
      typeof candidate?.outcome === 'string' && candidate.outcome ? safeCode(candidate.outcome, 20) : null,
    mode: safeCode(candidate?.mode || '', 20),
    createdAt: typeof candidate?.createdAt === 'string' ? safeText(candidate.createdAt, 40, ctx) : null,
    workflowId: safeId(candidate?.workflowId || '', 40),
    workflowName: safeText(candidate?.workflowName || '', 60, ctx),
    workflowVersion: Number.isInteger(version) && version > 0 ? version : null,
    reasons,
  };
}

function buildFamilies(runs, candidateRuns, ctx) {
  const selected = new Set(runs.map((run) => run?.id).filter((id) => typeof id === 'string'));
  const pool = [];
  const seen = new Set(selected);
  for (const candidate of Array.isArray(candidateRuns) ? candidateRuns : []) {
    if (pool.length >= COMPARE_LIMITS.maxPromptScan) break;
    const id = safeId(candidate?.id || '', 40);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    pool.push(candidate);
  }
  const families = [];
  for (const run of runs) {
    const runFp = promptFingerprint(run?.prompt);
    const matches = [];
    for (const candidate of pool) {
      const candFp = promptFingerprint(candidate?.prompt);
      const reasons = familyReasons(run, candidate, runFp, candFp);
      if (!reasons.length) continue;
      reasons.sort((a, b) => FAMILY_REASON_ORDER.indexOf(a) - FAMILY_REASON_ORDER.indexOf(b));
      matches.push(familyCandidate(candidate, reasons, ctx));
    }
    matches.sort((a, b) => {
      if (a.reasons.length !== b.reasons.length) return b.reasons.length - a.reasons.length;
      const byTime = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      if (byTime !== 0) return byTime;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    families.push({
      runId: run.id,
      candidates: matches.slice(0, COMPARE_LIMITS.maxFamilies),
    });
  }
  return families;
}

function hashesForRun(hashesOption, runId) {
  if (!hashesOption) return new Map();
  if (typeof hashesOption.get === 'function' && hashesOption instanceof Map) {
    return normalizeHashMap(hashesOption.get(runId));
  }
  if (typeof hashesOption === 'function') return normalizeHashMap(hashesOption(runId));
  return normalizeHashMap(hashesOption[runId]);
}

/** 纯函数：给定 2–4 条已清洗运行记录与候选池，生成有界对比矩阵。 */
export function buildCompareMatrix(runs, options = {}) {
  const list = (Array.isArray(runs) ? runs : [])
    .filter((run) => run && typeof run === 'object')
    .slice(0, COMPARE_LIMITS.maxRuns);
  const ctx = makeContext(options);
  const ids = list.map((run) => (RUN_ID_RE.test(String(run?.id || '')) ? run.id : ''));
  const summaries = list.map((run) => runSummary(run, ctx));
  const indexes = artifactIndexes(list);
  const hashesByRun = Object.fromEntries(
    list.map((run) => [run.id, hashesForRun(options.artifactHashes, run.id)]),
  );
  const conclusions = list.map((run) => conclusionOf(run, ctx));
  const alignment = buildAlignment(list, indexes, hashesByRun, ctx);
  const artifacts = buildArtifacts(list, indexes, hashesByRun, ctx);
  const conclusion = buildConclusion(list, conclusions, ctx);
  const families = buildFamilies(list, options.candidates || list, ctx);
  const truncated =
    alignment.truncated ||
    artifacts.truncated ||
    conclusion.truncated ||
    summaries.some((item) => item.conclusion.cut) ||
    summaries.some((item) => item.findings.truncated);
  return {
    ids,
    runs: summaries,
    alignment,
    artifacts,
    conclusion,
    families,
    limits: {
      maxRuns: COMPARE_LIMITS.maxRuns,
      maxAlignRows: COMPARE_LIMITS.maxAlignRows,
      maxArtifacts: COMPARE_LIMITS.maxArtifacts,
      maxDiffLines: COMPARE_LIMITS.maxDiffLines,
      maxCandidatesPerRun: COMPARE_LIMITS.maxFamilies,
    },
    truncated,
  };
}

function relativeArtifactPath(rawPath, base) {
  if (typeof rawPath !== 'string' || !rawPath || !base) return '';
  try {
    const relative = path.relative(path.resolve(base), path.resolve(rawPath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
    return relative.replace(/\\/g, '/');
  } catch {
    return '';
  }
}

/**
 * 从产物索引读取某次运行的 path → sha256 映射（不读文件内容、不返回绝对路径）。
 * 没有产物管理器时返回空映射，产物 diff 标 unknown。
 */
export function artifactHashesForCore(core, run) {
  const out = {};
  if (!run || typeof run?.id !== 'string') return out;
  if (!core?.artifacts || typeof core.artifacts.list !== 'function') return out;
  let listed;
  try {
    listed = core.artifacts.list({ runId: run.id });
  } catch {
    return out;
  }
  const list = Array.isArray(listed) ? listed : Array.isArray(listed?.artifacts) ? listed.artifacts : [];
  const base = String(run.cwd || run.workspace || '');
  for (const record of list.slice(0, 512)) {
    if (!record || typeof record !== 'object') continue;
    const relative = relativeArtifactPath(record.path, base);
    if (!relative) continue;
    const sha = shaOf(record.sha256);
    if (out[relative] === undefined || sha) out[relative] = sha || null;
  }
  return out;
}
