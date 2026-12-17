import { isTerminal } from '../src/status.js';

/**
 * 真正退出应用时要收掉的运行。
 *
 * 关闭主窗口只是收进托盘（进程、服务与正在执行的协作继续跑），不会走到这里；
 * 只有托盘菜单「退出 icolink」或系统触发的退出才进入 before-quit，用它把运行收掉。
 *
 * 这段逻辑原来内联在 `main.js` 里，判据是 `run.status === 'running'`——而运行
 * 记录里根本没有 `status` 字段（v1 时代才叫 status，现在是大写的 `state`）。
 * 于是过滤结果永远是空数组：退出时一条运行都没被取消，子进程继续跑；下次
 * 启动它们被当成孤儿收成失败，又被崩溃恢复提示「可以接着做」，正好把
 * 「同一批文件被两次执行」的风险放大。
 *
 * 抽成纯函数是为了能直接测：这类「判据写错、结果恒为空」的 bug 不会报错，
 * 只会安静地什么都不做，靠人工点一遍也很难发现。
 */

/** 只保留「还没结束」的运行。`state` 是唯一权威字段。 */
export function activeRunsOf(runs) {
  return (Array.isArray(runs) ? runs : []).filter(
    (run) => run && typeof run.state === 'string' && !isTerminal(run.state),
  );
}

/**
 * 取消这些运行。
 *
 * 单条失败不该挡住其它运行：一条运行可能由别的进程持有（`cancel` 会抛
 * run_owned_elsewhere），也可能刚好在这一刻自己结束了。收集失败原因而不是
 * 让第一条例外吃掉整轮收尾。
 */
export function cancelActiveRuns(orchestrator, runs) {
  const active = activeRunsOf(runs);
  const failed = [];
  if (!orchestrator || typeof orchestrator.cancel !== 'function') {
    return { active, failed };
  }
  for (const run of active) {
    try {
      orchestrator.cancel(run.id);
    } catch (error) {
      failed.push({ id: run.id, error: String(error?.message || error).slice(0, 200) });
    }
  }
  return { active, failed };
}
