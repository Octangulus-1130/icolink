/**
 * 抽取任务的调度层：并发、超时、崩溃隔离。
 *
 * 三种失效必须分开处理，因为它们对调用方的含义完全不同：
 * - **超时**：解析卡住了。线程被 terminate，任务算「没解析出来」，附件事后仍可重试。
 * - **崩溃**：线程自己挂了（OOM、原生栈溢出）。同样不影响主进程，但要说实话——
 *   这不是「文档里没字」，而是「解析器没跑完」。
 * - **抽不出**：解析正常跑完，只是没有可信文本。这是 `extract.js` 返回 null 的
 *   正常结论，不该被当成故障报警。
 *
 * 一个必须守住的细节：**永远不要把调用方的 Buffer 放进 transferList**。
 * 传进去会 detach 主线程那份内存，附件随后落盘就成了 0 字节文件——而上传
 * 明明返回了成功。宁可多一次结构化克隆（有上限、可控），也不要一个静默的空文件。
 */

import { Worker } from 'node:worker_threads';

import { EXTRACT_LIMITS } from './extract.js';

/** 一次抽取的结果状态。调用方据此决定标题、界面文案与是否可重试。 */
export const EXTRACT_STATUS = {
  EXTRACTED: 'extracted',
  EMPTY: 'empty',
  TIMEOUT: 'timeout',
  CRASHED: 'crashed',
  BUSY: 'busy',
  TOO_LARGE: 'too_large',
  CANCELLED: 'cancelled',
};

/**
 * 调度预算：管时间与并发，和 `EXTRACT_LIMITS`（管内存）分开。
 *
 * - `concurrency`：同时解析几份。默认 2——再多也只是把同一个 CPU 切得更碎，
 *   而每次解析本身是同步的，靠的是「不堵主线程」而不是「并行更快」。
 * - `taskTimeoutMs`：真实的 Word/PDF 都在几百毫秒内完成；8 秒还没结束，多半
 *   是构造出来的病理样本，继续等只会拖住整批上传。
 * - `maxQueue`：排队上限。满了直接回 busy，让上传方知道「现在解析不过来」，
 *   而不是默默无限排队直到请求超时。
 * - `idleShutdownMs`：空闲线程的存活时间。长驻应用里线程不该永远占着。
 */
export const EXTRACT_WORKER_LIMITS = {
  concurrency: 2,
  taskTimeoutMs: 8_000,
  maxQueue: 16,
  maxBytesPerTask: EXTRACT_LIMITS.maxTotalBytes,
  idleShutdownMs: 30_000,
};

function failed(status, code, message = '') {
  return { status, code, message };
}

export class ExtractPool {
  #limits;

  #spawn;

  #slots = new Set();

  #queue = [];

  #nextId = 1;

  #closed = false;

  constructor({ limits = {}, spawnWorker } = {}) {
    this.#limits = { ...EXTRACT_WORKER_LIMITS, ...limits };
    // 注入口留给测试：超时与崩溃这两条路要能确定性触发，靠真线程只能靠运气。
    this.#spawn = spawnWorker || (() => new Worker(new URL('./extract-worker.js', import.meta.url)));
  }

  stats() {
    let busy = 0;
    for (const slot of this.#slots) if (slot.job) busy += 1;
    return {
      limit: this.#limits.concurrency,
      workers: this.#slots.size,
      busy,
      waiting: this.#queue.length,
    };
  }

  /**
   * 解析一份附件。
   *
   * @returns {Promise<{status: string, text?: string, kind?: string, code?: string, message?: string}>}
   *   永远 resolve（不 reject）：一次抽不出文本不该让整批上传变成异常。
   */
  extract(buffer, name, { timeoutMs, signal, kind = '' } = {}) {
    if (this.#closed)
      return Promise.resolve(failed(EXTRACT_STATUS.CRASHED, 'extract_pool_closed', '抽取池已关闭'));
    if (!Buffer.isBuffer(buffer) || !buffer.length) return Promise.resolve({ status: EXTRACT_STATUS.EMPTY });
    if (buffer.length > this.#limits.maxBytesPerTask) {
      return Promise.resolve(
        failed(
          EXTRACT_STATUS.TOO_LARGE,
          'extract_too_large',
          `附件超过 ${this.#limits.maxBytesPerTask} 字节`,
        ),
      );
    }
    if (signal?.aborted)
      return Promise.resolve(failed(EXTRACT_STATUS.CANCELLED, 'extract_cancelled', '上传已取消'));

    return new Promise((resolve) => {
      const job = {
        id: this.#nextId++,
        name,
        // 内容识别出的类型（docx/pdf…）。它优先于后缀，改名文件才不会解析错。
        kind,
        data: buffer,
        resolve,
        timeoutMs: timeoutMs ?? this.#limits.taskTimeoutMs,
        signal,
        timer: null,
        onAbort: null,
      };
      const slot = this.#idleSlot();
      if (slot) {
        this.#dispatch(slot, job);
        return;
      }
      if (this.#queue.length >= this.#limits.maxQueue) {
        resolve(failed(EXTRACT_STATUS.BUSY, 'extract_queue_full', '正在解析的附件太多，请稍后重试'));
        return;
      }
      // 排队期间要能被取消：否则「用户关掉对话框」之后这次解析还是会占一个线程。
      if (signal) {
        job.onAbort = () => {
          const at = this.#queue.indexOf(job);
          if (at === -1) return;
          this.#queue.splice(at, 1);
          resolve(failed(EXTRACT_STATUS.CANCELLED, 'extract_cancelled', '上传已取消'));
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.#queue.push(job);
    });
  }

  /** 关掉所有线程（测试收尾、应用退出）。可重复调用。 */
  async close() {
    this.#closed = true;
    for (const job of this.#queue.splice(0)) {
      this.#detachSignal(job);
      job.resolve(failed(EXTRACT_STATUS.CANCELLED, 'extract_pool_closed', '抽取池已关闭'));
    }
    const slots = [...this.#slots];
    this.#slots.clear();
    await Promise.all(
      slots.map(async (slot) => {
        // 正在跑的任务必须在这里结算：terminate 之后 'exit' 回调会因为 slot.dead
        // 而跳过崩溃处理，于是那条 Promise 只能等自己的超时计时器——关池子却让
        // 调用方多等 8 秒，是最容易被写成「偶发卡顿」的那种 bug。
        if (slot.job)
          this.#settle(slot, failed(EXTRACT_STATUS.CANCELLED, 'extract_pool_closed', '抽取池已关闭'));
        slot.dead = true;
        this.#clearIdle(slot);
        try {
          await slot.worker.terminate();
        } catch {
          /* 已经死掉的线程 terminate 会抛，收尾时不必再报 */
        }
      }),
    );
  }

  #idleSlot() {
    for (const slot of this.#slots) if (!slot.job && !slot.dead) return slot;
    if (this.#slots.size >= this.#limits.concurrency) return null;
    return this.#makeSlot();
  }

  #makeSlot() {
    const worker = this.#spawn();
    const slot = { worker, job: null, idleTimer: null, dead: false };
    worker.on('message', (message) => this.#onMessage(slot, message));
    worker.on('error', (error) => this.#crash(slot, error?.message || 'Worker 崩溃'));
    worker.on('exit', (code) => {
      // terminate() 之后也会走到这里，那条路已经结算过了（slot.dead）。
      if (!slot.dead) this.#crash(slot, `Worker 退出（code ${code}）`);
    });
    // unref：空闲线程不该拖住进程退出。一次性 CLI 与测试进程都会被它卡住。
    worker.unref?.();
    this.#slots.add(slot);
    return slot;
  }

  #dispatch(slot, job) {
    slot.job = job;
    this.#clearIdle(slot);
    // 忙碌时必须 ref：unref 的 handle 不会让事件循环保持存活。主线程只有这条
    // 抽取 promise 在等、又没有别的活动句柄时（一次性 CLI、`node --test` 的
    // 子进程），Node 会判定「没有待办」直接退出，报
    // `Promise resolution is still pending but the event loop has already resolved`，
    // 任务被 cancelledByParent 取消。这不是测试环境特有的——同样会让一次
    // 未完成的解析静默消失。
    slot.worker.ref?.();
    if (job.signal) {
      job.onAbort = () => {
        if (slot.job !== job) return;
        this.#settle(slot, failed(EXTRACT_STATUS.CANCELLED, 'extract_cancelled', '上传已取消'));
        this.#retire(slot);
      };
      job.signal.addEventListener('abort', job.onAbort, { once: true });
    }
    job.timer = setTimeout(() => {
      if (slot.job !== job) return;
      this.#settle(
        slot,
        failed(
          EXTRACT_STATUS.TIMEOUT,
          'extract_timeout',
          `解析超过 ${Math.round(job.timeoutMs / 1000)} 秒仍未结束`,
        ),
      );
      // 超时只能靠终止线程：同步解析没有能让它自己停下的检查点。
      this.#retire(slot);
    }, job.timeoutMs);
    // 这里**故意不 unref**。任务的超时计时器是「还有期待」的唯一凭据：把它
    // unref 掉，再加上空闲线程也是 unref 的，主线程就可能一个活动句柄都不剩，
    // Node 直接退出——本该在 8 秒后报 timeout，结果进程先没了。只有空闲计时器
    // （#idle 里那个）才该 unref，因为那才是「没事可做」。

    try {
      // 注意：没有第二个参数（transferList）。见文件头的说明。
      slot.worker.postMessage({
        type: 'extract',
        id: job.id,
        name: job.name,
        kind: job.kind,
        data: job.data,
      });
    } catch (error) {
      this.#settle(
        slot,
        failed(EXTRACT_STATUS.CRASHED, 'extract_post_failed', String(error?.message || error)),
      );
      this.#retire(slot);
    }
  }

  #onMessage(slot, message) {
    const job = slot.job;
    // 线程被复用过，迟到的旧消息必须丢掉：按 id 对账，不看「当前是谁」。
    if (!job || message?.id !== job.id) return;
    if (message.type === 'progress') return;
    if (message.type !== 'result') return;
    let outcome;
    if (!message.ok) {
      outcome = failed(
        EXTRACT_STATUS.CRASHED,
        message.error?.code || 'extract_failed',
        message.error?.message || '解析器报错',
      );
    } else if (!message.result) {
      outcome = { status: EXTRACT_STATUS.EMPTY };
    } else {
      outcome = { status: EXTRACT_STATUS.EXTRACTED, text: message.result.text, kind: message.result.kind };
    }
    this.#settle(slot, outcome);
    this.#idle(slot);
  }

  #settle(slot, outcome) {
    const job = slot.job;
    if (!job) return;
    slot.job = null;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    this.#detachSignal(job);
    job.resolve(outcome);
    this.#pump();
  }

  #detachSignal(job) {
    if (job.onAbort && job.signal) job.signal.removeEventListener('abort', job.onAbort);
    job.onAbort = null;
  }

  #pump() {
    while (this.#queue.length) {
      const slot = this.#idleSlot();
      if (!slot) return;
      const job = this.#queue.shift();
      this.#detachSignal(job);
      this.#dispatch(slot, job);
    }
  }

  #idle(slot) {
    // 刚释放的槽位可能已经被 #pump 派了新任务：这时不能再挂空闲计时器，
    // 否则一个正在干活的线程会在 30 秒后被当成空闲线程杀掉。
    if (slot.dead || slot.job) return;
    // 走完一单才放开事件循环：空闲线程不该拖住进程退出（一次性 CLI 会卡在
    // 这里），但忙碌线程必须能被等到。与 #dispatch 的 ref 成对。
    slot.worker.unref?.();
    this.#clearIdle(slot);
    if (this.#closed) {
      this.#retire(slot);
      return;
    }
    slot.idleTimer = setTimeout(() => this.#retire(slot), this.#limits.idleShutdownMs);
    slot.idleTimer.unref?.();
  }

  #clearIdle(slot) {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  #crash(slot, message) {
    if (slot.dead) return;
    if (slot.job) this.#settle(slot, failed(EXTRACT_STATUS.CRASHED, 'extract_worker_crashed', message));
    this.#retire(slot);
  }

  #retire(slot) {
    if (slot.dead) return;
    slot.dead = true;
    this.#slots.delete(slot);
    this.#clearIdle(slot);
    try {
      slot.worker.terminate?.();
    } catch {
      /* 线程已经没了 */
    }
    this.#pump();
  }
}

let sharedPool = null;

/** 进程级默认池。第一次用到时才建，没上传过文档的进程不付线程成本。 */
export function getExtractPool() {
  if (!sharedPool) sharedPool = new ExtractPool();
  return sharedPool;
}

/**
 * 主线程侧的唯一入口：把文档丢给线程解析。
 *
 * 不叫 `extractTextAsync` 是有意的——它和 `extractText` 不是同一件事：
 * 前者会超时、会拒绝、会返回状态码，后者只会返回 null 或文本。
 */
export function extractTextInWorker(buffer, name, options) {
  return getExtractPool().extract(buffer, name, options);
}

/** 测试收尾：把默认池连同线程一起关掉，免得进程被 worker 卡住。 */
export async function resetExtractPoolForTest() {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.close();
}
