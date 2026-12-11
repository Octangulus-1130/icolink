/* icolink · 并发原语
   全局信号量、单个 Harness 的 lane 上限，以及「排队中被取消」的错误形状。

   这些是编排层里最不该掺业务的部分：信号量的取消语义很容易写错，单独成文件
   之后可以只针对它写测试（test/scheduler.test.js 就是这么用的）。 */

/**
 * 排队期间被取消。
 *
 * 用 code 判而不是文案：文案会被翻译、会被改写，code 不会。调用方只需要知道
 * 「这不是执行失败，是它压根没跑」，两者的收尾完全不同。
 */
export function queueCancelledError(reason) {
  const error = new Error('已取消，退出排队');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  error.cause = reason;
  return error;
}

export function isAbortError(error) {
  return error?.code === 'ABORT_ERR' || error?.name === 'AbortError';
}

export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    // 队列里放 waiter 对象而不是裸 resolve。只有握着对象才能把它从队列中间
    // 摘掉——裸函数一旦取消就只能留在队里等着被叫醒，然后靠自己再退出。
    this.queue = [];
  }

  /**
   * 拿一个槽位。
   *
   * `signal` 是可选的：不传就和以前一样，永远等到为止。传了就必须支持中途
   * 退出，否则「用户点了停止」这件事只改了界面上的字，进程还在排队。
   *
   * 取消与分配之间没有竞态窗口，靠的是 JS 单线程：`#drain` 在一轮同步循环里
   * 完成「出队 → 摘监听 → 加计数 → resolve」，abort 回调不可能插进去。所以
   * 只有两种结果——要么从队列里被摘掉直接拒绝，要么已经被分配、由调用方
   * 负责 release。不存在「已拒绝又拿到槽位」。
   */
  acquire({ signal } = {}) {
    // 已经取消了就别排队：直接排进去只会立刻被回调摘掉，白绕一圈。
    if (signal?.aborted) return Promise.reject(queueCancelledError(signal.reason));
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const at = this.queue.indexOf(waiter);
          // 不在队列里说明它刚好在这一刻被分配了，槽位是它的，由 finally 还。
          // 这里不能再 reject：调用方已经往下走了，多一次拒绝会变成 unhandled。
          if (at === -1) return;
          this.queue.splice(at, 1);
          reject(queueCancelledError(signal.reason));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this.#drain();
  }

  /** 队列实况。只报数字，不做 ETA——模型跑多久没人能提前算出来。 */
  stats() {
    return { limit: this.limit, active: this.active, waiting: this.queue.length };
  }

  /**
   * 原地调整上限。
   *
   * 不能换成新的 Semaphore：已经排在旧对象上的任务会永远等不到 release，
   * 而它们此时可能还占着 Harness lane，于是整条 lane 一起堵死。降限时
   * 不打断正在跑的任务，只是不再放新任务进来。
   */
  setLimit(limit) {
    const next = Math.max(1, limit);
    if (next === this.limit) return;
    this.limit = next;
    this.#drain();
  }

  #drain() {
    while (this.active < this.limit && this.queue.length) {
      const waiter = this.queue.shift();
      // 先摘监听再放行：放行之后 abort 就不该再有机会碰到它。漏掉这一步的
      // 表现是"任务已经在跑，却收到一条排队取消"。
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      this.active += 1;
      waiter.resolve();
    }
  }
}

/**
 * 单个 Harness 的并发上限。
 *
 * 默认 1：同一个 CLI 同时开两个会话，多半会抢同一份登录态、会话目录和
 * 工作区文件（项目 README 里本来就把这一点列为已知限制）。不同 Harness
 * 之间仍然是并行的，所以「多人圆桌」不会因此变成串行。
 *
 * 允许在设置里按 Harness 单独放宽，但要显式配置：环境变量和凭据都还是
 * 同一份，并发越高，两个任务互相踩到的概率越大。
 */
export function harnessLaneLimit(settings, harnessId) {
  const perHarness = settings?.harnessConcurrency;
  const asked = perHarness && typeof perHarness === 'object' ? Number(perHarness[harnessId]) : NaN;
  if (Number.isFinite(asked) && asked >= 1) return Math.min(8, Math.trunc(asked));
  const fallback = Number(settings?.defaultHarnessConcurrency);
  return Number.isFinite(fallback) && fallback >= 1 ? Math.min(8, Math.trunc(fallback)) : 1;
}

/**
 * 依次拿 lane → 全局槽位 → 运行预算，返回幂等的归还函数。
 *
 * 顺序是有讲究的：运行预算排最后。先拿它再等全局槽，会让一个被预算卡住的
 * 运行白占着额度，别的运行想帮也帮不上。
 */
export async function acquireSlots({ lane, sem, runSem = null, signal, onWait }) {
  let laneHeld = false;
  let slotHeld = false;
  let runHeld = false;
  try {
    onWait?.('lane');
    await lane.acquire({ signal });
    laneHeld = true;
    onWait?.('slot');
    await sem.acquire({ signal });
    slotHeld = true;
    if (runSem) {
      onWait?.('budget');
      await runSem.acquire({ signal });
      runHeld = true;
    }
  } catch (error) {
    // 先还后拿的。这里不能用 finally：它在 throw 之后还会再跑一遍，
    // 等于把根本没拿到的槽位也还了一次，active 直接算废。
    if (runHeld) runSem.release();
    if (slotHeld) sem.release();
    if (laneHeld) lane.release();
    throw error;
  }
  // 幂等：取消与分配同时发生时，调用方可能从两条路各还一次。
  let returned = false;
  return () => {
    if (returned) return;
    returned = true;
    if (runHeld) runSem.release();
    if (slotHeld) sem.release();
    lane.release();
  };
}
