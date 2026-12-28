/**
 * 前端单一 store（批次 1a）：极简不可变 store + rAF/调度器批量通知。
 *
 * - getState 始终同步返回最新状态（reducer 立即执行），避免旧控制器读到旧值；
 * - subscribe 通知经 scheduler 合并：同一帧内多次 dispatch 只通知一次；
 * - scheduler 可注入，测试里同步手动冲刷，浏览器里默认 requestAnimationFrame。
 */

function defaultScheduler(fn) {
  if (typeof requestAnimationFrame === 'function') {
    let id = requestAnimationFrame(fn);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(fn, 0);
  return () => clearTimeout(id);
}

export function createStore({ reducer, initialState, scheduler = defaultScheduler }) {
  let state = initialState;
  let cancelScheduled = null;
  const listeners = new Set();

  function flush() {
    cancelScheduled = null;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        /* 单个订阅者出错不能拖垮其它订阅者 */
      }
    }
  }

  function scheduleNotify() {
    if (cancelScheduled || !listeners.size) return;
    cancelScheduled = scheduler(flush);
    if (cancelScheduled === undefined) cancelScheduled = () => {};
  }

  return {
    getState() {
      return state;
    },
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return state;
      state = next;
      scheduleNotify();
      return state;
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    select(selector) {
      return typeof selector === 'function' ? selector(state) : undefined;
    },
    /** 立即冲刷待通知（取消已排程的帧）；主要用于测试和页面隐藏前。 */
    flush() {
      if (cancelScheduled) {
        try {
          cancelScheduled();
        } catch {
          /* 已经执行过则忽略 */
        }
        cancelScheduled = null;
      }
      flush();
    },
    listenerCount() {
      return listeners.size;
    },
  };
}
