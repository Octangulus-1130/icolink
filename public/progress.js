/**
 * 运行进度的纯计算。
 *
 * 前端渲染与单测共用这一份：状态计数、当前轮次、重试上下文。这里刻意
 * 不产出百分比——多 Agent 一次调用的耗时取决于模型与工具，没有可靠分母，
 * 任何比例都是猜的；猜出来的 60% 比一句「执行中 2」更误导。
 *
 * 调用方：public/app.js 的 runProgressText()；test/progress.test.js。
 * 现有文件里没有承担同一职责的模块（状态文案在 app.js，状态机在 src/status.js）。
 */
export function progressOf(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const count = (predicate) => steps.filter(predicate).length;
  const completed = count((step) => step.state === 'COMPLETED');
  const running = count((step) => step.state === 'RUNNING' || step.state === 'RETRYING');
  const waiting = count((step) => step.state === 'PENDING' || step.state === 'QUEUED');

  const rounds = Math.max(1, Number(run?.rounds) || 1);
  const seen = steps.reduce((max, step) => Math.max(max, Number(step.round) || 1), 0);
  // 轮次只报「已经出现过的最大的那一轮」，不预测下一轮。历史记录里
  // 中途停下时 seen 会小于 rounds，这是事实，不该补齐成满轮。
  const round = Math.min(Math.max(1, seen || 1), rounds);

  const retry = run?.state === 'RETRYING' && run?.retry?.to
    ? { from: run.retry.from || '', to: run.retry.to }
    : null;

  return {
    total: steps.length,
    completed,
    running,
    waiting,
    round,
    rounds,
    retry,
    updatedAt: typeof run?.updatedAt === 'string' ? run.updatedAt : '',
    // 没有 percent。这是刻意的缺省，不是忘了写。
  };
}
