/* icolink · 预算闸门
   一次运行开新任务、跑汇总之前都要过这里：额度够就放行，用尽就按策略
   （stop / degrade / ask）收尾、降级或挂起等授权。

   这里持有「等授权」的 waiter 表。它是唯一一处「运行停下来等用户点一下」的
   状态：取消、拒绝、清理都必须把它叫醒，否则运行会永远挂着。 */

import { HttpError } from '../security.js';
import { isTerminal } from '../status.js';
import { notePatch } from '../note-parts.js';

/** 违约行的结构化摘要（A-10 收尾）：数字与项 key 按当前语言格式化。 */
function breachParams(breach) {
  if (!breach || typeof breach !== 'object') return null;
  return {
    key: String(breach.key || ''),
    used: Number.isFinite(Number(breach.used)) ? Number(breach.used) : null,
    limit: Number.isFinite(Number(breach.limit)) ? Number(breach.limit) : null,
  };
}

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
    const params = { breach: breachParams(breach) };
    if (!breach) {
      if (verdict?.note === '没有可降级的内容，按停止处理') params.whyCode = 'no_degrade';
      else if (verdict?.note === '用户未授权追加预算') params.whyCode = 'denied';
      else if (verdict?.note) params.why = String(verdict.note).slice(0, 120);
    }
    store.updateRun(runId, {
      cancelled: true,
      ...notePatch('budget_stopped', params, `预算用尽（${why}），已按停止策略结束`),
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
      ...notePatch(
        'budget_paused',
        { breach: breachParams(breach) },
        `预算用尽（${breach ? `${breach.label} ${breach.text}` : '预算'}），等待授权继续`,
      ),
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

  function degrade(runId, verdict) {
    store.updateRun(runId, {
      ...notePatch(
        'budget_degraded',
        {
          breach: breachParams(verdict.breach),
          actions: Array.isArray(verdict.changes?.actions) ? verdict.changes.actions : [],
        },
        `预算用尽（${verdict.breach.label}）：${verdict.changes.reason}`,
      ),
    });
    sync(runId);
  }

  /**
   * 过闸门。返回结构化三态，而不是一个布尔值：
   * - `{action:'continue'}`：可以继续；
   * - `{action:'degrade'}`：用已有产出收尾，不再开新任务，但**不是取消**；
   * - `{action:'stop'}`：运行已被标记取消。
   *
   * 以前 stop 与 degrade 都返回 false，调用方只能一律写成 CANCELLED，
   * 降级策略最终在任务图里表现成失败。
   */
  async function gate(runId) {
    const budget = budgets.get(runId);
    if (!budget) return { action: 'continue' };
    let verdict = budget.evaluate();
    if (verdict.action === 'continue') return { action: 'continue' };

    if (verdict.action === 'degrade') {
      degrade(runId, verdict);
      return { action: 'degrade' };
    }

    if (verdict.action === 'pause') {
      await pause(runId, verdict);
      // 醒来后重新判：授权是把上限放宽，用户也可能直接点了停止。
      verdict = budget.evaluate();
      if (verdict.action === 'continue') return { action: 'continue' };
      if (verdict.action === 'degrade') {
        degrade(runId, verdict);
        return { action: 'degrade' };
      }
      // 仍是 pause 说明等到的不是「追加预算」而是取消（settle(false)）。
      return { action: 'stop' };
    }

    stop(runId, verdict);
    return { action: 'stop' };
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
      ...notePatch(
        'budget_granted',
        { applied: Array.isArray(result.appliedItems) ? result.appliedItems : [] },
        `已授权追加预算：${result.applied.join('；') || '继续执行'}`,
      ),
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
