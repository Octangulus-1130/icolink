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
 * - 任务状态、尝试次数、复核记录 → `run.graph.tasks`
 * - 执行时长、超时、输出量 → `run.steps`
 * - 费用与 token → `run.budget.{cost,tokens}`（多数 CLI 不回报，保持未知）
 *
 * 隐私：结果里只有计数、时长与比例，没有 prompt、任务标题或输出正文。
 * 统计是拿来判断「谁更稳」的，不是拿来回顾内容的。
 */

/** 统计结果格式版本。 */
export const STATS_SCHEMA = 1;

/** 任务类型未知时的分组名。不拿标题猜类型——那是虚构。 */
export const UNTYPED = '未标注';

const DAY_MS = 24 * 60 * 60 * 1000;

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
  const reason = String(step?.reason || '');
  return /超时|timeout|timed out/i.test(reason);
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
  const realReviews = (task) =>
    (Array.isArray(task.reviews) ? task.reviews : []).filter(
      (review) => review && ['PASS', 'REQUEST_CHANGES', 'REJECT'].includes(review.status),
    );
  const reviewed = tasks.filter((task) => realReviews(task).length > 0);
  const passed = reviewed.filter((task) => {
    const list = realReviews(task);
    return list[list.length - 1]?.status === 'PASS';
  }).length;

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
      retries,
    },
    reviewer: {
      reviewed: reviewed.length,
      passed,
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
  const selected = all
    .filter((run) => run && typeof run === 'object')
    .filter((run) => (projectId ? run.projectId === projectId : true))
    .filter((run) => inRange(run, range));
  const collected = collect(selected);
  const overall = summarize(collected.tasks, collected.steps);

  const result = {
    schema: STATS_SCHEMA,
    generatedAt: isoAt(now),
    range: { from: range.from, to: range.to, days: Number.isFinite(Number(days)) ? Number(days) : 30 },
    projectId: projectId || '',
    // 没有任何运行时不编造比率：insufficient 让界面显示「暂无数据」。
    insufficient: selected.length === 0,
    source: describeSource({ coverage, runs: all, selected }),
    overall: {
      runs: {
        total: selected.length,
        completed: countState(selected, 'COMPLETED'),
        failed: countState(selected, 'FAILED'),
        cancelled: countState(selected, 'CANCELLED'),
        avgDurationMs: mean(runDurations(selected)),
      },
      ...overall,
      tokens: tokenSummary(collected),
      cost: costSummary(collected),
    },
    byHarness: groupRows(collected.byHarness, 'harnessId'),
    byTaskType: groupRows(collected.byTaskType, 'type'),
  };

  // Harness 的顺序要稳定：按任务数降序、同数按 id。图表读到一半顺序变化
  // 会让人以为数据变了。
  result.byHarness.sort((a, b) => b.tasks.total - a.tasks.total || a.harnessId.localeCompare(b.harnessId));
  result.byTaskType.sort((a, b) => b.tasks.total - a.tasks.total || a.type.localeCompare(b.type));
  return result;
}

/** 把选中运行摊平成任务、步骤与两个维度的分组。 */
function collect(runs) {
  const tasks = [];
  const steps = [];
  let tokensKnown = 0;
  let tokensTotal = 0;
  let costKnown = 0;
  let costTotal = 0;
  const byHarness = new Map();
  const byTaskType = new Map();

  for (const run of runs) {
    const runTasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
    const runSteps = Array.isArray(run.steps) ? run.steps : [];
    tasks.push(...runTasks);
    steps.push(...runSteps);

    const tokenValue = Number(run.budget?.tokens?.value);
    if (Number.isFinite(tokenValue) && tokenValue >= 0) {
      tokensKnown += 1;
      tokensTotal += tokenValue;
    }
    const costValue = Number(run.budget?.cost?.value);
    if (Number.isFinite(costValue) && costValue >= 0) {
      costKnown += 1;
      costTotal += costValue;
    }

    for (const task of runTasks) {
      groupOf(byHarness, task.assignedHarness || UNTYPED).tasks.push(task);
      groupOf(byTaskType, taskTypeOf(task)).tasks.push(task);
    }
    for (const step of runSteps) {
      groupOf(byHarness, step.harnessId || UNTYPED).steps.push(step);
    }
  }
  return { tasks, steps, tokensKnown, tokensTotal, costKnown, costTotal, byHarness, byTaskType };
}

/** 取分组，没有就建一个；任务与步骤两个数组各自累加。 */
function groupOf(map, key) {
  if (!map.has(key)) map.set(key, { tasks: [], steps: [] });
  return map.get(key);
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

function tokenSummary({ tokensKnown, tokensTotal }) {
  return {
    known: tokensKnown > 0,
    value: tokensKnown > 0 ? tokensTotal : null,
    runsWithData: tokensKnown,
    note: tokensKnown > 0 ? '' : '运行的 CLI 没有回报 token 用量',
  };
}

function costSummary({ costKnown, costTotal }) {
  return {
    known: costKnown > 0,
    value: costKnown > 0 ? costTotal : null,
    runsWithData: costKnown,
    currency: 'USD',
    note: costKnown > 0 ? '' : '没有费用数据；不按字符数估算',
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
