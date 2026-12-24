/**
 * 两次运行对比（P1-1a）。
 *
 * 纯函数：只读两份运行记录，输出状态 / 失败 / 耗时 / 步骤 / Token / 费用 /
 * 结论差异。拿不到的字段保持 null（界面显示「未知」），不按 0 或估算补齐；
 * 旧记录里的 measured $0 费用误报按预算层同一口径降级成 unknown。
 */

import { normalizeCostMeasure, normalizeMeasure } from './budget.js';
import { answerOfRun } from './thread.js';
import { redactBoundedText } from './redact-value.js';

const TEXT_LIMIT = 20_000;
const MAX_DIFF_LINES_PER_SIDE = 300;
const MAX_DIFF_OUTPUT_LINES = 400;

function safeText(value, max) {
  if (typeof value !== 'string') return '';
  return redactBoundedText(value, max);
}

function factsOf(run) {
  const workspace =
    typeof run?.workspace === 'string' ? run.workspace : typeof run?.cwd === 'string' ? run.cwd : '';
  return {
    id: typeof run?.id === 'string' ? run.id : '',
    title: safeText(run?.title, 200),
    mode: typeof run?.mode === 'string' ? run.mode : '',
    state: typeof run?.state === 'string' ? run.state : '',
    outcome: typeof run?.outcome === 'string' ? run.outcome : null,
    createdAt: typeof run?.createdAt === 'string' ? run.createdAt : null,
    endedAt: typeof run?.endedAt === 'string' ? run.endedAt : null,
    projectId: typeof run?.projectId === 'string' ? run.projectId : '',
    workspace: safeText(workspace, 400),
    harnessIds: Array.isArray(run?.harnessIds) ? run.harnessIds.filter((id) => typeof id === 'string') : [],
  };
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
    const state = String(step?.state || '').toUpperCase();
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

function failuresOf(run) {
  if (Array.isArray(run?.failures) && run.failures.length) {
    return run.failures
      .filter((item) => item && typeof item === 'object')
      .slice(0, 40)
      .map((item) => ({
        stepId: safeText(item.stepId, 40),
        harnessId: safeText(item.harnessId, 40),
        state: typeof item.state === 'string' ? item.state : '',
        reason: safeText(item.reason, 300),
        error: safeText(item.error, 500),
      }));
  }
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  return steps
    .filter((step) => ['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(step?.state || '').toUpperCase()))
    .slice(0, 40)
    .map((step) => ({
      stepId: safeText(step.id, 40),
      harnessId: safeText(step.harnessId, 40),
      state: typeof step.state === 'string' ? step.state : '',
      reason: safeText(step.reason, 300),
      error: safeText(step.error, 500),
    }));
}

function tasksOf(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  if (!tasks.length) {
    return { available: false, total: null, completed: null, failed: null, blocked: null, other: null };
  }
  const counts = { total: tasks.length, completed: 0, failed: 0, blocked: 0, other: 0 };
  for (const task of tasks) {
    const status = String(task?.status || '').toUpperCase();
    if (status === 'COMPLETED') counts.completed += 1;
    else if (status === 'FAILED' || status === 'TIMED_OUT') counts.failed += 1;
    else if (status === 'BLOCKED') counts.blocked += 1;
    else counts.other += 1;
  }
  return { available: true, ...counts };
}

function measureDelta(left, right, round) {
  if (left.source === 'unknown' || right.source === 'unknown' || left.value == null || right.value == null) {
    return { delta: null, deltaSource: 'unknown' };
  }
  const raw = right.value - left.value;
  const delta = round ? Math.round(raw) : Number(raw.toFixed(6));
  return {
    delta,
    deltaSource: left.source === 'estimated' || right.source === 'estimated' ? 'estimated' : 'measured',
  };
}

function splitLines(text) {
  if (!text) return [];
  return text.split(/\r?\n/);
}

/** 行级 LCS 差异（有界）：最多比较每侧 300 行、输出最多 400 行，超出标记 truncated。 */
export function diffLines(leftText, rightText) {
  const leftRaw = String(leftText || '');
  const rightRaw = String(rightText || '');
  let left = splitLines(leftRaw);
  let right = splitLines(rightRaw);
  let truncated = false;
  if (left.length > MAX_DIFF_LINES_PER_SIDE) {
    left = left.slice(0, MAX_DIFF_LINES_PER_SIDE);
    truncated = true;
  }
  if (right.length > MAX_DIFF_LINES_PER_SIDE) {
    right = right.slice(0, MAX_DIFF_LINES_PER_SIDE);
    truncated = true;
  }
  const n = left.length;
  const m = right.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      ops.push({ op: '=', text: left[i].slice(0, 500) });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: '-', text: left[i].slice(0, 500) });
      i += 1;
    } else {
      ops.push({ op: '+', text: right[j].slice(0, 500) });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ op: '-', text: left[i].slice(0, 500) });
    i += 1;
  }
  while (j < m) {
    ops.push({ op: '+', text: right[j].slice(0, 500) });
    j += 1;
  }
  let lines = ops;
  if (ops.length > MAX_DIFF_OUTPUT_LINES) {
    lines = ops.slice(0, MAX_DIFF_OUTPUT_LINES);
    truncated = true;
  }
  return {
    equal: leftRaw === rightRaw,
    truncated,
    lines,
    added: ops.filter((line) => line.op === '+').length,
    removed: ops.filter((line) => line.op === '-').length,
  };
}

function conclusionOf(run) {
  const { text } = answerOfRun(run);
  const raw = String(text || '');
  const cut = raw.length > TEXT_LIMIT;
  return { text: redactBoundedText(raw.slice(0, TEXT_LIMIT), TEXT_LIMIT), cut };
}

function stateSummary(run) {
  return { state: typeof run.state === 'string' ? run.state : '', outcome: run.outcome || null };
}

function statusSummary(l, r) {
  const left = stateSummary(l);
  const right = stateSummary(r);
  return { equal: left.state === right.state && left.outcome === right.outcome, left, right };
}

function qualitySummary(l, r) {
  const left = typeof l.quality?.verdict === 'string' ? l.quality.verdict : null;
  const right = typeof r.quality?.verdict === 'string' ? r.quality.verdict : null;
  return { left, right, equal: left === right };
}

function measurePayload(view) {
  return { value: view.value, source: view.source, note: view.note };
}

function resourceSummary(leftView, rightView, round) {
  return {
    left: measurePayload(leftView),
    right: measurePayload(rightView),
    ...measureDelta(leftView, rightView, round),
  };
}

function conclusionSummary(l, r) {
  const left = conclusionOf(l);
  const right = conclusionOf(r);
  const diff = diffLines(left.text, right.text);
  return {
    equal: diff.equal && !left.cut && !right.cut,
    truncated: diff.truncated || left.cut || right.cut,
    leftLength: left.text.length,
    rightLength: right.text.length,
    added: diff.added,
    removed: diff.removed,
    lines: diff.lines,
  };
}

function durationSummary(l, r) {
  const leftMs = durationOf(l);
  const rightMs = durationOf(r);
  const deltaMs = leftMs == null || rightMs == null ? null : rightMs - leftMs;
  return { leftMs, rightMs, deltaMs };
}

/** 对比两次运行；字段缺失 / 未回报一律给 null，不虚构数值。 */
export function compareRuns(left, right) {
  const l = left && typeof left === 'object' ? left : {};
  const r = right && typeof right === 'object' ? right : {};
  const leftFailures = failuresOf(l);
  const rightFailures = failuresOf(r);
  return {
    left: factsOf(l),
    right: factsOf(r),
    status: statusSummary(l, r),
    duration: durationSummary(l, r),
    steps: { left: stepsOf(l), right: stepsOf(r) },
    tasks: { left: tasksOf(l), right: tasksOf(r) },
    failures: {
      equal: JSON.stringify(leftFailures) === JSON.stringify(rightFailures),
      left: leftFailures,
      right: rightFailures,
    },
    quality: qualitySummary(l, r),
    tokens: resourceSummary(normalizeMeasure(l.budget?.tokens), normalizeMeasure(r.budget?.tokens), true),
    cost: resourceSummary(
      normalizeCostMeasure(l.budget?.cost, l.budget?.tokens),
      normalizeCostMeasure(r.budget?.cost, r.budget?.tokens),
      false,
    ),
    conclusion: conclusionSummary(l, r),
  };
}
