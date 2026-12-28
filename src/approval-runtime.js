/**
 * 人工确认（approval）运行时等待器。
 *
 * 与 decision-gate 同一模式：内存里保存等待中的审批 Promise，定时器 unref，
 * 批准/拒绝/取消/超时先到先得，结束后幂等清理。这里不写任何运行记录或
 * userDecision —— 持久化与审计由编排层/路由完成；崩溃重启后没有等待器，
 * 必须由恢复流程按失败/取消收尾，绝不自动批准。
 */

export const APPROVAL_DEFAULT_TIMEOUT = 30 * 60 * 1000;
export const APPROVAL_MIN_TIMEOUT = 60 * 1000;
export const APPROVAL_MAX_TIMEOUT = 7 * 24 * 60 * 60 * 1000;

function keyOf(runId, nodeId) {
  return `${runId}:${nodeId}`;
}

export function normalizeApprovalTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return APPROVAL_DEFAULT_TIMEOUT;
  return Math.min(APPROVAL_MAX_TIMEOUT, Math.max(APPROVAL_MIN_TIMEOUT, Math.trunc(n)));
}

export function createApprovalRuntime(deps = {}) {
  const waiters = new Map();
  const schedule = typeof deps.schedule === 'function' ? deps.schedule : (fn, ms) => setTimeout(fn, ms);
  const cancelSchedule =
    typeof deps.cancelSchedule === 'function' ? deps.cancelSchedule : (timer) => clearTimeout(timer);

  function clearTimer(waiter) {
    if (!waiter || waiter.timer == null) return;
    const timer = waiter.timer;
    waiter.timer = null;
    try {
      cancelSchedule(timer);
    } catch {
      /* 清理失败不阻断 */
    }
  }

  function settle(waiter, outcome) {
    if (!waiter || waiter.resolved) return false;
    waiter.resolved = true;
    clearTimer(waiter);
    if (waiter.abortCleanup) {
      try {
        waiter.abortCleanup();
      } catch {
        /* ignore */
      }
      waiter.abortCleanup = null;
    }
    waiter.outcome = outcome;
    waiters.delete(waiter.key);
    waiter.resolve(outcome);
    return true;
  }

  function wait(runId, nodeId, options = {}) {
    const key = keyOf(runId, nodeId);
    const existing = waiters.get(key);
    if (existing) return existing.promise;
    let resolveIn;
    const promise = new Promise((resolve) => {
      resolveIn = resolve;
    });
    const waiter = {
      key,
      runId,
      nodeId,
      promise,
      resolve: resolveIn,
      resolved: false,
      outcome: null,
      timer: null,
      abortCleanup: null,
    };
    waiters.set(key, waiter);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Math.trunc(Number(options.timeoutMs)) : 0;
    const action = options.onTimeout === 'complete' ? 'complete' : 'cancel';
    if (timeoutMs > 0) {
      const timer = schedule(() => {
        settle(waiter, {
          decision: 'timeout',
          note: '',
          timedOut: true,
          timeoutAction: action,
        });
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      waiter.timer = timer;
    }
    if (options.signal && typeof options.signal.addEventListener === 'function') {
      const onAbort = () => {
        settle(waiter, { decision: 'cancelled', note: '', cancelled: true });
      };
      if (options.signal.aborted) {
        settle(waiter, { decision: 'cancelled', note: '', cancelled: true });
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => options.signal.removeEventListener('abort', onAbort);
      }
    }
    return promise;
  }

  /**
   * 提交批准/拒绝。先到先得：已超时/已取消/已决定都返回 not_pending 或已决定结果，
   * 调用方据此返回 409 / 幂等结果，绝不覆盖已定结果。
   */
  function resolve(runId, nodeId, payload = {}) {
    const waiter = waiters.get(keyOf(runId, nodeId));
    if (!waiter) return { ok: false, reason: 'not_pending' };
    if (waiter.resolved) {
      return { ok: false, reason: 'already_resolved', outcome: waiter.outcome };
    }
    const decision = payload && payload.decision === 'reject' ? 'reject' : 'approve';
    const note = typeof payload?.note === 'string' ? payload.note.slice(0, 200) : '';
    const outcome = { decision, note, timedOut: false, cancelled: false };
    settle(waiter, outcome);
    return { ok: true, outcome };
  }

  function cancelRun(runId, reason = 'cancelled') {
    let count = 0;
    for (const waiter of [...waiters.values()]) {
      if (waiter.runId !== runId) continue;
      if (
        settle(waiter, {
          decision: 'cancelled',
          note: String(reason || '').slice(0, 200),
          cancelled: true,
          reason: String(reason || '').slice(0, 40),
        })
      ) {
        count += 1;
      }
    }
    return count;
  }

  function finishRun(runId) {
    let count = 0;
    for (const waiter of [...waiters.values()]) {
      if (waiter.runId !== runId) continue;
      if (settle(waiter, { decision: 'cancelled', note: '', cancelled: true })) count += 1;
      else waiters.delete(waiter.key);
    }
    return count;
  }

  function has(runId, nodeId) {
    return waiters.has(keyOf(runId, nodeId));
  }

  function list(runId = '') {
    return [...waiters.values()]
      .filter((w) => !runId || w.runId === runId)
      .map((w) => ({ runId: w.runId, nodeId: w.nodeId, resolved: w.resolved }));
  }

  return {
    wait,
    resolve,
    cancelRun,
    finishRun,
    has,
    list,
    size: () => waiters.size,
  };
}
