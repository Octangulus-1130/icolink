/* icolink · 预算闸门
   一次运行开新任务、跑汇总之前都要过这里：额度够就放行，用尽就按策略
   （stop / degrade / ask）收尾、降级或挂起等授权。

   这里持有「等授权」的 waiter 表。它是唯一一处「运行停下来等用户点一下」的
   状态：取消、拒绝、清理都必须把它叫醒，否则运行会永远挂着。 */

import { HttpError } from '../security.js';
import { isTerminal } from '../status.js';

/**
 * @param {object} deps
 * @param {Map} deps.budgets                        runId → RunBudget
 * @param {object} deps.store                       运行存储
 * @param {(runId:string)=>Iterable} deps.controllersFor  该运行的活动控制器
 * @param {(runId:string)=>void} [deps.abortRun]    中止整次运行（任务图级信号）
 */
export function createBudgetGate({ budgets, store, controllersFor, abortRun }) {
  const waiters = new Map();

  /** 把最新额度写回运行快照，界面上的进度条读它。 */
  function sync(runId) {
    const budget = budgets.get(runId);
    if (!budget) return null;
    const snapshot = budget.toJSON();
    store.updateRun(runId, { budget: snapshot });
    return snapshot;
  }

  /** 叫醒正卡在「等授权」上的运行；没有 waiter 时是空操作。 */
  function settle(runId, value) {
    const waiter = waiters.get(runId);
    if (!waiter) return false;
    waiters.delete(runId);
    waiter.resolve(value);
    return true;
  }

  function stop(runId, verdict) {
    const breach = verdict?.breach || null;
    const why = breach ? `${breach.label} ${breach.text}` : verdict?.note || '预算用尽';
    store.updateRun(runId, {
      cancelled: true,
      note: `预算用尽（${why}），已按停止策略结束`,
      reason: 'budget_exceeded',
    });
    // 闸门通常拦在开新任务之前，但汇总或并发任务可能已经在跑——不 abort 的话
    // 它们会继续烧预算，而界面上已经显示「已停止」。
    for (const controller of controllersFor(runId)) controller.abort();
    // 只 abort 子进程不够：任务图调度器看到 signal 才会停止派发尚未启动的节点。
    // 少了这一步，预算停止后调度器仍会把剩余节点逐个派出去，每个都返回
    // 「运行已取消」，最后记成一堆 FAILED/BLOCKED。
    abortRun?.(runId);
    settle(runId, false);
    sync(runId);
  }

  function pause(runId, verdict) {
    const budget = budgets.get(runId);
    const breach = verdict?.breach || null;
    if (budget) budget.paused = true;
    store.updateRun(runId, {
      note: `预算用尽（${breach ? `${breach.label} ${breach.text}` : '预算'}），等待授权继续`,
    });
    sync(runId);

    const existing = waiters.get(runId);
    if (existing) return existing.promise;
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    waiters.set(runId, { promise, resolve });
    return promise;
  }

  /**
   * 过闸门。返回 true 表示可以继续；false 表示「这一轮不要再开新任务」。
   *
   * 注意 false 的两种含义不同：degrade 是「用已有产出收尾」，stop 是「已取消」。
   * 调用方只看返回值决定要不要继续派活，区分由运行状态承担。
   */
  async function gate(runId) {
    const budget = budgets.get(runId);
    if (!budget) return true;
    let verdict = budget.evaluate();
    if (verdict.action === 'continue') return true;

    if (verdict.action === 'degrade') {
      store.updateRun(runId, {
        note: `预算用尽（${verdict.breach.label}）：${verdict.changes.reason}`,
      });
      sync(runId);
      // 降级要真的**不再开新任务**，否则输出已经超了还在接着跑，下一步只会更超。
      // 返回 false 但不标记取消：运行照常收尾，只是用已有产出做一个部分完成。
      return false;
    }

    if (verdict.action === 'pause') {
      await pause(runId, verdict);
      // 醒来后重新判：授权是把上限放宽，用户也可能直接点了停止。
      verdict = budget.evaluate();
      return verdict.action === 'continue' || verdict.action === 'degrade';
    }

    stop(runId, verdict);
    return false;
  }

  /**
   * 用户授权追加预算（策略 ask 时）。
   *
   * 只对「正在等授权」的运行有效：已经结束的运行再放宽上限，只会让界面以为
   * 它还能继续跑。
   */
  function grant(runId, extra = {}) {
    const budget = budgets.get(runId);
    const run = store.get(runId);
    if (!budget || !run) throw new HttpError(404, '找不到这次运行', 'run_missing');
    if (isTerminal(run.state)) throw new HttpError(409, '这次运行已经结束', 'run_finished');
    if (!budget.paused) throw new HttpError(409, '这次运行没有在等待预算授权', 'budget_not_paused');

    const result = budget.grant(extra && typeof extra === 'object' ? extra : {});
    settle(runId, true);
    store.updateRun(runId, {
      note: `已授权追加预算：${result.applied.join('；') || '继续执行'}`,
    });
    sync(runId);
    return { ...result, run: store.get(runId) };
  }

  /** 拒绝授权：等同停止。 */
  function deny(runId, reason = '') {
    const budget = budgets.get(runId);
    const run = store.get(runId);
    if (!budget || !run) throw new HttpError(404, '找不到这次运行', 'run_missing');
    if (isTerminal(run.state)) throw new HttpError(409, '这次运行已经结束', 'run_finished');
    if (!budget.paused) throw new HttpError(409, '这次运行没有在等待预算授权', 'budget_not_paused');
    const decision = budget.deny(reason || '用户未授权追加预算');
    stop(runId, decision);
    return { stopped: true, run: store.get(runId) };
  }

  return { sync, gate, stop, pause, grant, deny, settle };
}
