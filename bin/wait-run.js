/**
 * 等待运行进入终态（CLI run / workflows 共用）。
 *
 * 预算挂起要交还控制权：继续等只会等到超时，用户也不知道该去授权。
 */

export async function waitForRun(core, runId, timeoutMs = 30 * 60 * 1000) {
  const started = Date.now();
  const terminal = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
  while (Date.now() - started < timeoutMs) {
    const run = core.store.get(runId);
    if (!run) return null;
    if (terminal.has(run.state)) return run;
    // 预算挂起要交还控制权：继续等下去只会等到超时，用户也不知道该去授权。
    if (run.budget?.paused) return run;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return core.store.get(runId);
}
