/**
 * Agent 性能统计（P-310）。
 *
 * 统计最容易变成谎言的地方不是算错，而是**无中生有**：某次运行没有回报
 * token，就把字符数除以 4 估一个；某个 Harness 只跑过一次，就把它排进
 * 「最优」；没有复核记录，就把通过率写成 100%。这些数字看起来专业，
 * 却会直接影响用户换不换 Agent。
 *
 * 所以这里只有一条硬规则：**分母为 0 时返回 `null`，并让界面显示「未知」**。
 * 宁可让用户看到「暂无数据」，也不给他一个编出来的 0% 或 100%。
 *
 * 数据来源只有运行记录：
 * - 任务状态、尝试次数、复核记录 → `run.graph.tasks`；没有任务图时由 `run.steps` 折算
 * - 执行时长、超时、输出量 → `run.steps`
 * - 费用与 token → `run.budget.{cost,tokens}`（Harness 回报才计入，否则保持未知）
 * - 活跃热力图 → 选中运行按 UTC 日期的次数 / 完成数 / 步骤数
 *
 * 隐私：结果里只有计数、时长与比例，没有 prompt、任务标题或输出正文。
 * 统计是拿来判断「谁更稳」的，不是拿来回顾内容的。
 */

// 费用与 token 的三态归一（P1-3a）复用预算层的同一套口径，避免统计与运行视图
// 对同一条历史记录给出两种结论（例如旧记录的 measured $0 误报）。
import { normalizeCostMeasure, normalizeMeasure } from './budget.js';

/** 统计结果格式版本。 */
export const STATS_SCHEMA = 1;

/** 任务类型未知时的分组名。不拿标题猜类型——那是虚构。 */
export const UNTYPED = '未标注';

/** 旧运行没有 workflowId 时的分组名（历史 / 未归属）。 */
export const UNATTRIBUTED_WORKFLOW = '未归属';

/** 样本不足阈值：少于这个运行次数时标注样本不足，不给「稳定结论」。 */
export const MIN_WORKFLOW_SAMPLE = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

const TERMINAL_RUN_STATES = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'];
const USER_DECISIONS = ['accepted', 'modified', 'rejected'];

function ratio(part, whole) {
  return whole > 0 ? part / whole : null;
}

function mean(values) {
  const list = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (!list.length) return null;
  return list.reduce((sum, value) => sum + value, 0) / list.length;
}

function isoAt(ms) {
  // Date 只能表示 ±8.64e15 ms；超出时 toISOString 会抛 RangeError。
  // 一个巨大的 days 参数不该把统计接口变成 500。
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '';
  return new Date(ms).toISOString();
}

/**
 * 把时间范围解析成毫秒。
 *
 * `days` 是界面上的快捷选项（7 / 30 / 90）；0 表示不限。显式 from/to 优先。
 * 解析不了的时间不猜：该边界作废，范围按剩下的那一端算。
 */
export function resolveRange({ from = '', to = '', days = 30 } = {}, now = Date.now()) {
  const toMs = Number.isFinite(Date.parse(to)) ? Date.parse(to) : now;
  const rawDays = Number(days);
  // 0 = 不限；上限 10 年。再大没有业务意义，还会把时间戳推出 Date 的范围。
  const dayCount = Number.isFinite(rawDays) ? Math.min(3650, Math.max(0, rawDays)) : 30;
  const fromMs = Number.isFinite(Date.parse(from))
    ? Date.parse(from)
    : dayCount > 0
      ? toMs - dayCount * DAY_MS
      : null;
  return { fromMs, toMs, from: isoAt(fromMs), to: isoAt(toMs) };
}

function inRange(run, range) {
  const at = Date.parse(run?.createdAt || '');
  if (!Number.isFinite(at)) return false;
  if (range.fromMs != null && at < range.fromMs) return false;
  if (range.toMs != null && at > range.toMs) return false;
  return true;
}

function taskTypeOf(task) {
  const first = Array.isArray(task?.requires)
    ? task.requires.find((item) => typeof item === 'string' && item)
    : '';
  return first || UNTYPED;
}

function stepTimedOut(step) {
  if (step?.state === 'TIMED_OUT') return true;
  const reason = String(step?.reason || '');
  return /超时|timeout|timed out/i.test(reason);
}

/**
 * 把步骤状态折算成任务状态。
 *
 * 广播 / 圆桌 / 接力没有任务图（graph.tasks 为空），过去统计只看任务图，
 * 于是跑完一整次圆桌「任务数 0、成功率未知」——用户看到的是一次完整协作
 * 却毫无统计。缺任务图时用每个交付步骤当一行任务，状态取自步骤本身。
 */
function tasksFromSteps(steps) {
  const out = [];
  for (const step of steps) {
    if (!step || step.deliverable === false) continue;
    const raw = String(step.state || '').toUpperCase();
    const status =
      raw === 'COMPLETED'
        ? 'COMPLETED'
        : raw === 'FAILED' || raw === 'TIMED_OUT'
          ? 'FAILED'
          : raw === 'CANCELLED'
            ? 'CANCELLED'
            : raw === 'BLOCKED'
              ? 'BLOCKED'
              : 'PENDING';
    out.push({
      id: step.id || '',
      status,
      assignedHarness: step.harnessId || UNTYPED,
      attempts: Number(step.attempt) || 1,
      requires: [],
      reviews: [],
    });
  }
  return out;
}

function dayKey(value) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function startOfWeekUtc(ms) {
  const day = new Date(ms);
  const weekday = (day.getUTCDay() + 6) % 7; // 周一 = 0
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - weekday);
}

/** 每日活跃度（热力图）：按 UTC 日期归并选中运行的次数、完成数与步骤数。 */
function buildDaily(selected, range, now) {
  const byDay = new Map();
  for (const run of selected) {
    const key = dayKey(run.createdAt);
    if (!key) continue;
    const cell = byDay.get(key) || { runs: 0, completed: 0, steps: 0 };
    cell.runs += 1;
    if (run.state === 'COMPLETED') cell.completed += 1;
    cell.steps += Array.isArray(run.steps) ? run.steps.length : 0;
    byDay.set(key, cell);
  }
  const endMs = Number.isFinite(range.toMs) ? range.toMs : now;
  const endDay = Date.UTC(
    new Date(endMs).getUTCFullYear(),
    new Date(endMs).getUTCMonth(),
    new Date(endMs).getUTCDate(),
  );
  let fromMs = Number.isFinite(range.fromMs) ? range.fromMs : null;
  if (fromMs == null) {
    const keys = [...byDay.keys()].sort();
    const earliest = keys.length ? Date.parse(`${keys[0]}T00:00:00.000Z`) : NaN;
    fromMs = Number.isFinite(earliest) ? Math.min(earliest, endDay - 6 * DAY_MS) : endDay - 364 * DAY_MS;
    // 「全部」最多画一年，更早的记录仍计入总量，只是不进热力图格子。
    fromMs = Math.max(fromMs, endDay - 364 * DAY_MS);
  }
  // 始终保留最近一年的窗口：显式 from 很旧或 days 很大时也不会只画最早那段空白。
  fromMs = Math.max(fromMs, endDay - 364 * DAY_MS);
  let startMs = startOfWeekUtc(fromMs);
  // 保证至少有一整周（7 个格子），并止于周日，方便前端按周列排版。
  if (endDay - startMs < 6 * DAY_MS)
    startMs = endDay - 6 * DAY_MS - ((new Date(endDay).getUTCDay() + 6) % 7) * DAY_MS;
  const cells = [];
  let max = 0;
  for (let ms = startMs; ms <= endDay && cells.length < 371; ms += DAY_MS) {
    const key = new Date(ms).toISOString().slice(0, 10);
    const hit = byDay.get(key) || { runs: 0, completed: 0, steps: 0 };
    if (hit.runs > max) max = hit.runs;
    cells.push({ date: key, runs: hit.runs, completed: hit.completed, steps: hit.steps });
  }
  return { cells, max, days: cells.length };
}

/** 一组任务 + 相关步骤的核心指标。任务类型 / Harness 两个维度共用。 */
function summarize(tasks, steps) {
  const terminal = tasks.filter((task) =>
    ['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(task.status),
  );
  const completed = tasks.filter((task) => task.status === 'COMPLETED').length;
  const failed = tasks.filter((task) => task.status === 'FAILED').length;
  const blocked = tasks.filter((task) => task.status === 'BLOCKED').length;
  const cancelled = tasks.filter((task) => task.status === 'CANCELLED').length;
  const retries = tasks.reduce((sum, task) => sum + Math.max(0, (Number(task.attempts) || 0) - 1), 0);

  // UNREVIEWED 表示「审查没跑成」，不是一次审查结论。把它算进分母会把
  // 通过率稀释成一个既不代表通过、也不代表没审的数字。
  // 只有显式 independenceOk === true 的复核才计入独立复核统计；旧记录或
  // 缺少该字段的 PASS 计入 unverified，不能显示为通过。
  const realReviews = (task) =>
    (Array.isArray(task.reviews) ? task.reviews : []).filter(
      (review) => review && ['PASS', 'REQUEST_CHANGES', 'REJECT'].includes(review.status),
    );
  const verifiedLatest = (task) => {
    const list = realReviews(task);
    const last = list[list.length - 1];
    return last && last.independenceOk === true ? last : null;
  };
  const reviewed = tasks.filter((task) => verifiedLatest(task));
  const unverified = tasks.filter((task) => {
    const list = realReviews(task);
    return list.length > 0 && !verifiedLatest(task);
  });
  const unreviewed = tasks.filter((task) => {
    const list = Array.isArray(task.reviews) ? task.reviews : [];
    if (list.some((review) => review?.status === 'UNREVIEWED')) return true;
    // 声明了复核者/复核策略但没有任何结论记录：属于「未复核」，不是通过。
    return Boolean(task.reviewer) && realReviews(task).length === 0 && list.length === 0;
  }).length;
  const passed = reviewed.filter((task) => verifiedLatest(task)?.status === 'PASS').length;
  const revisionCounts = tasks.map((task) => {
    const list = Array.isArray(task.reviews) ? task.reviews : [];
    let maxRevision = 0;
    let reworked = 0;
    for (const review of list) {
      const n = Number(review?.revision);
      if (Number.isFinite(n) && n > 0) maxRevision = Math.max(maxRevision, n);
      if (review?.status === 'REQUEST_CHANGES' || review?.status === 'REJECT') reworked += 1;
    }
    return Math.max(maxRevision, reworked);
  });

  const durations = steps
    .map((step) => Number(step.durationMs))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const outputs = steps.map((step) => String(step.output || '').length);
  const timeouts = steps.filter(stepTimedOut).length;

  return {
    tasks: {
      total: tasks.length,
      terminal: terminal.length,
      completed,
      failed,
      blocked,
      cancelled,
      successRate: ratio(completed, completed + failed),
      failureRate: ratio(failed, completed + failed),
      // 任务完成率按全部任务算（含尚未终态/被跳过），与「成功率（终态里通过）」
      // 区分开：前端与统计接口两个名字都给，旧字段保持不变。
      completionRate: ratio(completed, tasks.length),
      taskCompletionRate: ratio(completed, tasks.length),
      avgRevisions: mean(revisionCounts),
      retries,
    },
    revisions: {
      total: revisionCounts.reduce((sum, value) => sum + value, 0),
      avgPerTask: mean(revisionCounts),
      tasksWithRevisions: revisionCounts.filter((value) => value > 0).length,
    },
    reviewer: {
      reviewed: reviewed.length,
      passed,
      // 缺少独立性确认（旧记录/伪造 PASS）的复核数：单独列出，不算通过也不算已复核。
      unverified: unverified.length,
      // 没复核成（UNREVIEWED）或声明了复核者却没有复核记录的「未复核」数量。
      unreviewed,
      // 没有复核就返回 null：100% 会被读成「都过了」，而事实是「没人审」。
      passRate: ratio(passed, reviewed.length),
    },
    execution: {
      steps: steps.length,
      timeouts,
      timeoutRate: ratio(timeouts, steps.length),
      avgDurationMs: mean(durations),
      totalDurationMs: durations.length ? durations.reduce((sum, value) => sum + value, 0) : null,
      avgOutputChars: mean(outputs),
      maxOutputChars: outputs.length ? Math.max(...outputs) : null,
    },
  };
}

/**
 * 汇总所有运行。
 *
 * @param {Array<object>} runs 完整运行记录（不是索引条目）
 * @param {{from?: string, to?: string, days?: number, projectId?: string, now?: number}} options
 */
export function buildStats(
  runs = [],
  { from = '', to = '', days = 30, projectId = '', now = Date.now(), coverage = null } = {},
) {
  const range = resolveRange({ from, to, days }, now);
  const all = Array.isArray(runs) ? runs : [];
  const scoped = all
    .filter((run) => run && typeof run === 'object')
    .filter((run) => (projectId ? run.projectId === projectId : true))
    .filter((run) => inRange(run, range));
  // C-02：真实 Harness 试运行（kind='trial'）不混入正式统计与成功率。
  const trials = scoped.filter((run) => run.kind === 'trial');
  const selected = scoped.filter((run) => run.kind !== 'trial');
  const collected = collect(selected);
  const overall = summarize(collected.tasks, collected.steps);

  const result = {
    schema: STATS_SCHEMA,
    generatedAt: isoAt(now),
    range: { from: range.from, to: range.to, days: Number.isFinite(Number(days)) ? Number(days) : 30 },
    projectId: projectId || '',
    // 没有任何运行时不编造比率：insufficient 让界面显示「暂无数据」。
    insufficient: selected.length === 0,
    excludedTrials: trials.length,
    trials: {
      count: trials.length,
      excluded: true,
      note: trials.length ? '试运行不计入正式统计与成功率' : '',
    },
    source: describeSource({ coverage, runs: all, selected }),
    overall: {
      runs: {
        total: selected.length,
        completed: countState(selected, 'COMPLETED'),
        failed: countState(selected, 'FAILED'),
        timedOut: countState(selected, 'TIMED_OUT'),
        cancelled: countState(selected, 'CANCELLED'),
        terminal: selected.filter((run) => TERMINAL_RUN_STATES.includes(run.state)).length,
        successRate: terminalRunSuccessRate(selected),
        avgDurationMs: mean(runDurations(selected)),
        totalDurationMs: totalDuration(runDurations(selected)),
      },
      ...overall,
      tokens: tokenSummary(collected),
      cost: costSummary(collected),
    },
    // 活跃热力图数据：range 内按日聚合（含空白天），days 为格子数。
    daily: buildDaily(selected, range, now),
    byHarness: groupRows(collected.byHarness, 'harnessId'),
    byTaskType: groupRows(collected.byTaskType, 'type'),
    // 按工作流与版本分组（C-03）：不同版本不混算，旧运行归入未归属。
    ...buildWorkflowStats(selected),
  };

  // Harness 的顺序要稳定：按任务数降序、同数按 id。图表读到一半顺序变化
  // 会让人以为数据变了。
  result.byHarness.sort((a, b) => b.tasks.total - a.tasks.total || a.harnessId.localeCompare(b.harnessId));
  result.byTaskType.sort((a, b) => b.tasks.total - a.tasks.total || a.type.localeCompare(b.type));
  return result;
}

function addResourceMeasure(bucket, view) {
  if (view.source === 'estimated') bucket.estimatedRuns += 1;
  else if (view.source === 'measured') bucket.measuredRuns += 1;
  else bucket.unknownRuns += 1;
  if (view.value != null && view.source !== 'unknown') bucket.total += view.value;
}

/** 把选中运行摊平成任务、步骤与两个维度的分组。 */
function collect(runs) {
  const tasks = [];
  const steps = [];
  const tokens = { measuredRuns: 0, estimatedRuns: 0, unknownRuns: 0, total: 0 };
  const cost = { measuredRuns: 0, estimatedRuns: 0, unknownRuns: 0, total: 0 };
  const byHarness = new Map();
  const byTaskType = new Map();

  for (const run of runs) {
    const rawTasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
    const runSteps = Array.isArray(run.steps) ? run.steps : [];
    // P1-7：任务状态按最新尝试折算；步骤级执行指标仍计入全部尝试（真实执行过）。
    const activeSteps = runSteps.filter((step) => !step?.supersededBy);
    // 有任务图按图算；广播/圆桌/接力没有任务图，用交付步骤折算任务行。
    const runTasks = rawTasks.length ? rawTasks : tasksFromSteps(activeSteps);
    tasks.push(...runTasks);
    steps.push(...runSteps);

    // 未知是 null，不是 0：旧记录里只有 Token 却写成 measured $0 的费用也按
    // 同一口径降级成 unknown，不参与已知费用汇总（P1-3a）。
    addResourceMeasure(tokens, normalizeMeasure(run.budget?.tokens));
    addResourceMeasure(cost, normalizeCostMeasure(run.budget?.cost, run.budget?.tokens));

    for (const task of runTasks) {
      groupOf(byHarness, task.assignedHarness || UNTYPED).tasks.push(task);
      groupOf(byTaskType, taskTypeOf(task)).tasks.push(task);
    }
    for (const step of runSteps) {
      groupOf(byHarness, step.harnessId || UNTYPED).steps.push(step);
    }
  }
  return {
    tasks,
    steps,
    tokens,
    cost,
    tokensKnown: tokens.measuredRuns + tokens.estimatedRuns,
    tokensTotal: tokens.total,
    costKnown: cost.measuredRuns + cost.estimatedRuns,
    costTotal: cost.total,
    byHarness,
    byTaskType,
  };
}

/** 取分组，没有就建一个；任务与步骤两个数组各自累加。 */
function groupOf(map, key) {
  if (!map.has(key)) map.set(key, { tasks: [], steps: [] });
  return map.get(key);
}

function totalDuration(values) {
  const list = values.filter((value) => Number.isFinite(value) && value >= 0);
  return list.length ? list.reduce((sum, value) => sum + value, 0) : null;
}

/** 最终运行状态的成功率：只按终态计数，分母为 0 时返回 null。 */
function terminalRunSuccessRate(runs) {
  const terminal = runs.filter((run) => TERMINAL_RUN_STATES.includes(run.state));
  const completed = terminal.filter((run) => run.state === 'COMPLETED').length;
  return ratio(completed, terminal.length);
}

function workflowIdentityOf(run) {
  const rawId =
    typeof run.workflowId === 'string' && run.workflowId
      ? run.workflowId
      : typeof run.workflow?.id === 'string'
        ? run.workflow.id
        : '';
  const workflowId = /^wf_[a-z0-9]{8,16}$/.test(rawId) ? rawId : '';
  if (!workflowId) {
    return { workflowId: '', workflowName: UNATTRIBUTED_WORKFLOW, version: null, unattributed: true };
  }
  const rawVersion = run.workflowVersion ?? run.workflow?.version;
  const n = Number(rawVersion);
  const version = Number.isInteger(n) && n > 0 && n <= 9999 ? n : null;
  const rawName =
    typeof run.workflowName === 'string' && run.workflowName
      ? run.workflowName
      : typeof run.workflow?.name === 'string'
        ? run.workflow.name
        : '';
  return {
    workflowId,
    workflowName: rawName.slice(0, 60) || workflowId,
    version,
    unattributed: false,
  };
}

function userDecisionOf(run) {
  const raw = run.userDecision ?? run.workflowDecision ?? run.confirmation ?? run.userConfirmation;
  const value = typeof raw === 'string' ? raw : (raw?.decision ?? raw?.result ?? raw?.status ?? '');
  const asked = String(value || '')
    .trim()
    .toLowerCase();
  const map = {
    accepted: 'accepted',
    accept: 'accepted',
    approved: 'accepted',
    modified: 'modified',
    modify: 'modified',
    edited: 'modified',
    rejected: 'rejected',
    reject: 'rejected',
  };
  return map[asked] || '';
}

function userConfirmationSummary(runs) {
  const counts = { accepted: 0, modified: 0, rejected: 0 };
  for (const run of runs) {
    const decision = userDecisionOf(run);
    if (USER_DECISIONS.includes(decision)) counts[decision] += 1;
  }
  const total = counts.accepted + counts.modified + counts.rejected;
  return {
    accepted: counts.accepted,
    modified: counts.modified,
    rejected: counts.rejected,
    total,
    known: total > 0,
    acceptanceRate: ratio(counts.accepted, total),
    note: total > 0 ? '' : '没有用户确认记录',
  };
}

function versionRow(identity, runs) {
  const collected = collect(runs);
  const core = summarize(collected.tasks, collected.steps);
  const durations = runDurations(runs);
  const total = runs.length;
  const terminal = runs.filter((run) => TERMINAL_RUN_STATES.includes(run.state));
  const resources = {
    tokens: tokenSummary(collected),
    cost: costSummary(collected),
  };
  const insufficient = total < MIN_WORKFLOW_SAMPLE;
  const runsSummary = {
    total,
    terminal: terminal.length,
    completed: countState(runs, 'COMPLETED'),
    failed: countState(runs, 'FAILED'),
    timedOut: countState(runs, 'TIMED_OUT'),
    cancelled: countState(runs, 'CANCELLED'),
    successRate: terminalRunSuccessRate(runs),
    avgDurationMs: mean(durations),
    totalDurationMs: totalDuration(durations),
  };
  const userConfirmation = userConfirmationSummary(runs);
  return {
    workflowId: identity.workflowId,
    workflowName: identity.workflowName,
    version: identity.version,
    versionKnown: identity.version !== null,
    unattributed: identity.unattributed === true,
    runs: runsSummary,
    avgDurationMs: runsSummary.avgDurationMs,
    ...core,
    taskCompletionRate: core.tasks.completionRate,
    averageRevisions: core.revisions.avgPerTask,
    retryCount: core.tasks.retries,
    unreviewed: core.reviewer.unreviewed,
    resources,
    tokens: resources.tokens,
    cost: resources.cost,
    userConfirmation,
    sample: { runs: total, min: MIN_WORKFLOW_SAMPLE, sufficient: !insufficient },
    insufficient,
    note: insufficient ? `样本不足（${total}/${MIN_WORKFLOW_SAMPLE} 次运行）` : '',
  };
}

/**
 * 按 workflowId → 版本分组：同一模板的不同版本各自独立一行，不混合计算。
 * 没有 workflowId 的旧运行统一归到「未归属」；有 id 但缺版本号的归到未知版本。
 */
function buildWorkflowStats(selected) {
  const byWorkflow = new Map();
  for (const run of selected) {
    const identity = workflowIdentityOf(run);
    const groupKey = identity.workflowId || '';
    if (!byWorkflow.has(groupKey)) {
      byWorkflow.set(groupKey, {
        workflowId: identity.workflowId,
        workflowName: identity.workflowName,
        nameAt: '',
        unattributed: identity.unattributed === true,
        versions: new Map(),
      });
    }
    const group = byWorkflow.get(groupKey);
    // 同一工作流的多条运行按时间顺序读取时，展示名取最新一次运行的名称，
    // 不被更早的历史名称覆盖。
    const runAt = String(run.createdAt || '');
    if (!identity.unattributed && identity.workflowName !== identity.workflowId && runAt >= group.nameAt) {
      group.workflowName = identity.workflowName;
      group.nameAt = runAt;
    }
    const versionKey = identity.version === null ? 'unknown' : String(identity.version);
    if (!group.versions.has(versionKey)) {
      group.versions.set(versionKey, {
        identity: { ...identity, workflowName: group.workflowName },
        runs: [],
      });
    }
    group.versions.get(versionKey).runs.push(run);
  }
  const workflowRows = [];
  const flatRows = [];
  for (const group of byWorkflow.values()) {
    const versions = [...group.versions.values()]
      .map((entry) => versionRow({ ...entry.identity, workflowName: group.workflowName }, entry.runs))
      .sort((a, b) => (b.version || 0) - (a.version || 0) || Number(a.unattributed) - Number(b.unattributed));
    flatRows.push(...versions);
    workflowRows.push({
      key: group.workflowId || 'unattributed',
      workflowId: group.workflowId,
      workflowName: group.workflowName,
      unattributed: group.unattributed,
      latestVersion: versions.find((row) => row.versionKnown)?.version ?? null,
      totalRuns: versions.reduce((sum, row) => sum + row.runs.total, 0),
      insufficient: versions.reduce((sum, row) => sum + row.runs.total, 0) < MIN_WORKFLOW_SAMPLE,
      versions,
    });
  }
  workflowRows.sort((a, b) => {
    if (a.unattributed !== b.unattributed) return a.unattributed ? 1 : -1;
    return b.totalRuns - a.totalRuns || a.workflowId.localeCompare(b.workflowId);
  });
  flatRows.sort((a, b) => {
    if (a.unattributed !== b.unattributed) return a.unattributed ? 1 : -1;
    return (
      b.runs.total - a.runs.total ||
      a.workflowId.localeCompare(b.workflowId) ||
      (b.version || 0) - (a.version || 0)
    );
  });
  return { byWorkflow: workflowRows, byWorkflowVersion: flatRows };
}

function countState(runs, state) {
  return runs.filter((run) => run.state === state).length;
}

function runDurations(runs) {
  return runs
    .map((run) => {
      const start = Date.parse(run.startedAt || '');
      const end = Date.parse(run.endedAt || '');
      return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : NaN;
    })
    .filter((value) => Number.isFinite(value));
}

function resourceSource(measuredRuns, estimatedRuns) {
  if (measuredRuns > 0 && estimatedRuns > 0) return 'mixed';
  if (estimatedRuns > 0) return 'estimated';
  if (measuredRuns > 0) return 'measured';
  return 'unknown';
}

function tokenSummary({ tokens = null } = {}) {
  const measured = Number(tokens?.measuredRuns) || 0;
  const estimated = Number(tokens?.estimatedRuns) || 0;
  const unknown = Number(tokens?.unknownRuns) || 0;
  const runsWithData = measured + estimated;
  const known = runsWithData > 0;
  return {
    known,
    value: known && tokens ? tokens.total : null,
    runsWithData,
    measuredRuns: measured,
    estimatedRuns: estimated,
    unknownRuns: unknown,
    source: resourceSource(measured, estimated),
    note: known
      ? estimated > 0
        ? `含 ${estimated} 次估算，不是 CLI 回报的真实用量`
        : ''
      : '运行的 CLI 没有回报 token 用量',
  };
}

function costSummary({ cost = null } = {}) {
  const measured = Number(cost?.measuredRuns) || 0;
  const estimated = Number(cost?.estimatedRuns) || 0;
  const unknown = Number(cost?.unknownRuns) || 0;
  const runsWithData = measured + estimated;
  const known = runsWithData > 0;
  return {
    known,
    value: known && cost ? Number(cost.total.toFixed(6)) : null,
    runsWithData,
    measuredRuns: measured,
    estimatedRuns: estimated,
    unknownRuns: unknown,
    source: resourceSource(measured, estimated),
    currency: 'USD',
    note: known
      ? estimated > 0
        ? `含 ${estimated} 次估算，不是账单金额`
        : ''
      : '费用未知（API 未返回计价）',
  };
}

function describeSource({ coverage, runs, selected }) {
  const scanned = Number(coverage?.scanned) || runs.length;
  const retentionRuns = Number(coverage?.retentionRuns) || 0;
  const degraded = Boolean(coverage?.degraded);
  return {
    runs: selected.length,
    // 数据完整性本身就是统计结论的一部分（P-310）：只说比率、不说
    // 「这些数字覆盖了什么」，用户没法判断 90 天里的曲线是不是只算了最近 40 次。
    scanned,
    retentionRuns,
    degraded,
    note: degraded
      ? `历史记录读取不完整（${coverage?.reason || '读取失败'}），` +
        '本次只统计了可读到的运行；结论可能不完整。'
      : `统计覆盖磁盘上保留的历史运行（保留上限 ${retentionRuns} 条，` +
        `本次读到 ${scanned} 条，落在所选范围内 ${selected.length} 条）；` +
        '更早的记录按保留策略已清理，不参与统计。',
    // 稳定 code + 参数（C-10）：note 是中文整句（CLI/旧客户端/中文回退照用），
    // 界面在英文下用 code + params 套前端模板翻译，不把中文插值句丢过去。
    code: degraded ? 'stats_source_degraded' : 'stats_source_coverage',
    params: degraded
      ? {
          reason: coverage?.reason || '读取失败',
          reasonCode: coverage?.reasonCode || '',
          reasonParams: coverage?.reasonParams || null,
        }
      : { retentionRuns, scanned, selected: selected.length },
  };
}

function groupRows(map, key) {
  return [...map.entries()].map(([id, group]) => ({
    [key]: id,
    ...summarize(group.tasks, group.steps),
  }));
}

/** 给 MCP / CLI 的一行摘要。 */
export function describeStats(stats) {
  if (!stats) return '没有统计数据。';
  if (stats.insufficient) return '所选范围内没有运行记录，暂时无法统计。';
  const rate = stats.overall.tasks.successRate;
  const rateText = rate == null ? '未知' : `${Math.round(rate * 100)}%`;
  return `运行 ${stats.overall.runs.total} 次 · 任务成功率 ${rateText} · 平均单步耗时 ${
    stats.overall.execution.avgDurationMs == null
      ? '未知'
      : `${Math.round(stats.overall.execution.avgDurationMs)} ms`
  }`;
}
