/**
 * H1.2「向你提问」（ask_user）运行时等待器。
 *
 * 与 approval-runtime 同一模式（内存等待 Promise、timer unref、先到先得、
 * 幂等清理、不自动回答、不写 userDecision），额外提供每运行一个「回答中」
 * 槽位：同一运行同时最多只有 1 个 pending 问题，其余 ask_user 节点按到达
 * 顺序排队，等前一个被回答/取消/超时后才请求用户输入。
 */

function keyOf(runId, nodeId) {
  return `${runId}:${nodeId}`;
}

export function createAskUserRuntime(deps = {}) {
  const waiters = new Map();
  const gates = new Map(); // runId -> { busy, queue: [{ resolve, release, signal, onAbort }] }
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

  function gateFor(runId) {
    let gate = gates.get(runId);
    if (!gate) {
      gate = { busy: false, queue: [] };
      gates.set(runId, gate);
    }
    return gate;
  }

  function makeRelease(runId, token) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const gate = gates.get(runId);
      if (!gate) return;
      while (gate.queue.length) {
        const next = gate.queue.shift();
        if (next.signal?.aborted) {
          next.resolve(null);
          continue;
        }
        if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
        next.resolve({ release: makeRelease(runId, token) });
        return;
      }
      gate.busy = false;
      gates.delete(runId);
    };
  }

  /** 取每运行唯一的「等待用户回答」槽位；返回 { release } 或 null（已取消）。 */
  function acquire(runId, signal = null) {
    const gate = gateFor(runId);
    if (!gate.busy) {
      gate.busy = true;
      return Promise.resolve({ release: makeRelease(runId, null) });
    }
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry = { resolve, signal, onAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        entry.onAbort = () => {
          const index = gate.queue.indexOf(entry);
          if (index !== -1) gate.queue.splice(index, 1);
          resolve(null);
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      gate.queue.push(entry);
    });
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
    const action = options.onTimeout === 'remind' ? 'remind' : 'cancel';
    if (timeoutMs > 0) {
      const timer = schedule(() => {
        settle(waiter, {
          decision: 'timeout',
          timedOut: true,
          timeoutAction: action,
        });
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      waiter.timer = timer;
    }
    if (options.signal && typeof options.signal.addEventListener === 'function') {
      const onAbort = () => {
        settle(waiter, { decision: 'cancelled', cancelled: true });
      };
      if (options.signal.aborted) {
        settle(waiter, { decision: 'cancelled', cancelled: true });
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => options.signal.removeEventListener('abort', onAbort);
      }
    }
    return promise;
  }

  /**
   * 提交回答：先到先得；没有等待器时 not_pending，已结算由编排层做幂等/冲突。
   * 绝不自动选择选项，也绝不伪造回答。
   */
  function resolve(runId, nodeId, answer = null) {
    const waiter = waiters.get(keyOf(runId, nodeId));
    if (!waiter) return { ok: false, reason: 'not_pending' };
    if (waiter.resolved) return { ok: false, reason: 'already_resolved', outcome: waiter.outcome };
    const outcome = { decision: 'answer', answer, timedOut: false, cancelled: false };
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
          cancelled: true,
          reason: String(reason || '').slice(0, 40),
        })
      ) {
        count += 1;
      }
    }
    const gate = gates.get(runId);
    if (gate) {
      for (const entry of gate.queue.splice(0, gate.queue.length)) {
        if (entry.onAbort) entry.signal?.removeEventListener('abort', entry.onAbort);
        entry.resolve(null);
      }
      if (!gate.busy) gates.delete(runId);
    }
    return count;
  }

  function finishRun(runId) {
    const count = cancelRun(runId, 'run_finished');
    const gate = gates.get(runId);
    if (gate && !gate.busy) gates.delete(runId);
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
    acquire,
    wait,
    resolve,
    cancelRun,
    finishRun,
    has,
    list,
    size: () => waiters.size,
  };
}
