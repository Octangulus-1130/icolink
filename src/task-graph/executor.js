/**
 * 依赖驱动的调度器。
 *
 * 它唯一知道的事是「哪些任务现在能跑」，其余全部由外部注入：
 * - `execute(task, ctx)`：怎么把一件事真正做出来（起 CLI、等结果）；
 * - `assign(task, ctx)`：这件事交给谁（O-205 的能力匹配从这里插进来）；
 * - `onEvent(event)`：进度怎么报出去。
 *
 * 这三样都不在这里实现，是刻意的。O-201 第 13 条要求「调度逻辑与具体 Harness
 * 适配逻辑分离」——一旦这个文件 import 了 runner 或 registry，换一个执行后端
 * 就得改调度器，而调度器恰恰是最不该跟着变的那一层。
 *
 * 并行度由**依赖边**决定，不是按执行者分组。旧实现是「同一个 Harness 串行、
 * 不同 Harness 并行」，那等于用一个和任务语义无关的维度去切并行——两个互不
 * 依赖的任务分给同一个 Harness 会白等，两个有依赖的任务分给不同 Harness 却
 * 会一起跑。这里的规则只有一条：依赖都完成了就能跑。
 */

import { TaskGraph } from './graph.js';
import { TASK_STATUS } from './schema.js';

/**
 * @param {object} normalized normalizeGraph 的产物（须先通过 validateGraph）
 * @param {object} options
 * @param {(task: object, ctx: object) => Promise<{ok: boolean, output?: string, artifacts?: string[], error?: string}>} options.execute
 * @param {(task: object, ctx: object) => Promise<string|null>|string|null} [options.assign]
 * @param {number} [options.concurrency] 同时在跑的任务上限
 * @param {AbortSignal} [options.signal]
 * @param {(event: object) => void} [options.onEvent]
 */
export async function runGraph(normalized, {
  execute,
  assign = null,
  concurrency = 4,
  signal = null,
  onEvent = null,
} = {}) {
  if (typeof execute !== 'function') throw new Error('runGraph 需要 execute 回调');
  const graph = new TaskGraph(normalized);
  const emit = (event) => {
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch {
      /* 事件回调出错不该让整张图停下 */
    }
  };

  const limit = Math.max(1, Math.min(
    Number.isFinite(concurrency) ? Math.floor(concurrency) : 4,
    Math.max(graph.size, 1),
  ));
  const stats = {
    started: 0, completed: 0, failed: 0, blocked: 0, retried: 0, cancelled: 0,
  };
  const running = new Map();

  emit({ type: 'graph_start', total: graph.size, concurrency: limit });

  /** 跑一个任务，含重试。所有出口都必须把自己从 running 里摘掉。 */
  const runOne = async (task) => {
    const maxAttempts = Math.max(1, task.retryPolicy?.maxAttempts ?? 1);
    let lastError = '';
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (signal?.aborted) break;
        let harnessId = task.assignedHarness || null;
        if (assign) {
          // 装了分配器，就以它为准。它返回空表示「没有谁能满足要求」——
          // 这是一条真结论，必须失败并把理由说出来，不能退回「随便找一个」。
          try {
            const picked = await assign(task, { graph, attempt });
            if (!picked) {
              lastError = '没有满足任务要求的执行者';
              break;
            }
            harnessId = picked;
          } catch (error) {
            lastError = `分配执行者失败：${String(error?.message || error)}`;
            break;
          }
        }
        // 没装分配器、任务也没指定执行者时**不算失败**：执行者选择是 O-205 的
        // 职责，调度层不该假设它一定发生过。这时候 harnessId 为 null 传下去，
        // 由 execute 自己决定用谁（或按顺序挑一个）。
        graph.start(task.id, harnessId);
        stats.started += 1;
        emit({
          type: 'task_start', taskId: task.id, harnessId, attempt: attempt + 1,
        });

        let result;
        try {
          result = await execute(task, {
            graph, harnessId, attempt, signal,
          });
        } catch (error) {
          result = { ok: false, error: String(error?.message || error) };
        }

        if (result?.ok) {
          graph.complete(task.id, { output: result.output, artifacts: result.artifacts });
          stats.completed += 1;
          emit({
            type: 'task_done', taskId: task.id, harnessId, artifacts: task.artifacts,
          });
          return;
        }
        lastError = String(result?.error || '执行失败');
        if (attempt < maxAttempts - 1 && !signal?.aborted) {
          stats.retried += 1;
          emit({
            type: 'task_retry', taskId: task.id, attempt: attempt + 1, error: lastError,
          });
        }
      }

      if (signal?.aborted) {
        graph.cancel(task.id, '已取消');
        stats.cancelled += 1;
        emit({ type: 'task_cancelled', taskId: task.id });
        return;
      }
      // 失败传播的返回值是被连带 BLOCKED 的任务，一起报出去：用户需要知道
      // 「挂掉一个、连带 N 个没跑」，而不是只看到一条失败。
      const blocked = graph.fail(task.id, lastError);
      stats.failed += 1;
      stats.blocked += blocked.length;
      emit({
        type: 'task_failed', taskId: task.id, error: lastError, blocked,
      });
    } finally {
      running.delete(task.id);
    }
  };

  while (!graph.isSettled()) {
    if (signal?.aborted) {
      graph.cancelAll('已取消');
      break;
    }
    // 填满并发：每轮重新取 ready()，因为上一轮可能刚好有任务完成、放出了后继。
    while (running.size < limit) {
      const next = graph.ready().find((task) => !running.has(task.id));
      if (!next) break;
      const promise = runOne(next);
      running.set(next.id, promise);
    }
    if (running.size === 0) break;
    // 等「任意一个」结束，而不是等全部：等全部会让并行退化成批处理，
    // 一批里最慢的那个会挡住下一批的启动。
    await Promise.race([...running.values()]);
  }

  // 取消后仍要把在飞的任务等回来，否则调用方会以为已经收尾，而子进程还在跑。
  if (running.size) await Promise.allSettled([...running.values()]);

  // 走到这里还没 settled，说明剩下的 PENDING 任务永远等不到依赖（理论上
  // validateGraph 已经拦住环与缺失依赖，这里是兜底）。不能让他们静默留在
  // PENDING——那会让「任务跑完了吗」永远答不上来。
  if (!graph.isSettled()) {
    const stuck = graph.tasks.filter((task) => task.status === TASK_STATUS.PENDING);
    for (const task of stuck) {
      graph.cancel(task.id, '依赖无法满足，未执行');
      stats.cancelled += 1;
      emit({ type: 'task_cancelled', taskId: task.id, reason: '依赖无法满足' });
    }
  }

  const progress = graph.progress();
  const ok = graph.size > 0 && progress.completed === graph.size;
  emit({ type: 'graph_done', progress, ok });
  return {
    graph, stats, progress, ok,
  };
}
