/* B07-R：可取消的调度器。
 *
 * 这一组盯的不是「能不能取消」，而是「取消之后有没有真的停下来」。
 *
 * 改之前的实现里，`Semaphore.acquire()` 是一个裸 `new Promise(resolve =>
 * queue.push(resolve))`：没有 signal，没有出队接口。用户点停止时，`cancel()`
 * 只能把 step 标成 CANCELLED、把 controller abort 掉，而排队中的那个 Promise
 * 依然挂在队列里——它必须等到真正拿到槽位，才在自己的第一行代码里发现
 * 「哦我已经被取消了」然后退出。队列积压时，这个等待可能是分钟级：
 * 界面上写着「已停止」，进程里还排着队。
 *
 * 现在 acquire 接受 signal，abort 时立刻从队列摘掉并 reject。这组用例把这个
 * 行为，以及它带来的三类风险，逐条钉死：
 *   1. 取消后槽位计数不能算错（多还或少还都会让并发上限长期失真）；
 *   2. lane 与全局槽位必须一起回滚（只还一半会让整条 Harness 永久堵死）；
 *   3. 取消与分配同时发生时不能重复释放。
 *
 * 全部是纯内存调度路径，不启动真实 CLI —— 这里的正确性不依赖任何外部进程，
 * 所以没有「未在实机验证」的保留。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Orchestrator, Semaphore, isAbortError } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { TERMINAL_STATES } from '../src/status.js';

/** status.js 导出的是数组（顺序即语义顺序），查表用 Set 更快也更明确。 */
const TERMINAL = new Set(TERMINAL_STATES);

async function waitRun(store, id) {
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(id);
    if (run && TERMINAL.has(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

/** 等到条件成立。调度是异步的，"刚 cancel 完"不等于"已经收敛"。 */
async function waitFor(predicate, label, timeoutMs = 3_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时：${label}`);
}

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-scheduler-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 已经清掉 */
    }
  });
  return new Store(path.join(dir, 'sessions.json'));
}

/**
 * 造一个受控的编排器：execute 会一直挂着，直到测试显式放行。
 *
 * 必须能「卡住」，否则排队这件事根本不存在——任务一闪而过，队列永远是空的。
 */
function blockedOrchestrator(t, { harnesses = ['a'], maxConcurrent = 1 } = {}) {
  const store = tempStore(t);
  const registry = new Map(
    harnesses.map((id) => [id, { id, name: id.toUpperCase(), monogram: id.toUpperCase(), detected: true }]),
  );
  const gates = [];
  const calls = [];
  const config = {
    settings: { maxConcurrent, defaultTimeoutMs: 60_000, workspaceRoots: [os.tmpdir()] },
    findHarness: (id) => registry.get(id) || null,
    runtimeSecrets: () => ({}),
  };
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ prompt, signal }) => {
      calls.push(prompt);
      await new Promise((resolve) => {
        gates.push(resolve);
        // 真实的 runner 收到 abort 会杀进程并 resolve，假执行器也必须照做。
        // 只让测试手动放行的话，「取消一个已经开跑的任务」这类用例会永远挂
        // 在这次 await 上，看起来像实现没收敛，其实是用例自己在等自己。
        if (signal) signal.addEventListener('abort', resolve, { once: true });
      });
      // 被中断的执行，状态由 runner 判成 CANCELLED —— 这里同样不能报 COMPLETED，
      // 否则编排层会把一次取消记成成功。
      if (signal?.aborted) {
        return {
          state: 'CANCELLED',
          reason: 'cancelled_by_user',
          output: '',
          exitCode: null,
          durationMs: 1,
          error: '已取消',
          truncated: false,
          stdinMode: false,
        };
      }
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '跑完了',
        exitCode: 0,
        durationMs: 1,
        error: '',
        truncated: false,
        stdinMode: false,
      };
    },
  });
  /** 放行第 n 个真正开跑的任务。 */
  const open = (index = 0) => gates[index]?.();
  return { orchestrator, store, calls, gates, open };
}

/* ── Semaphore 本身 ────────────────────────────────────── */

test('Semaphore 排队中被 abort：立刻出队并拒绝，不占槽位', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  assert.deepEqual(sem.stats(), { limit: 1, active: 1, waiting: 0 });

  const controller = new AbortController();
  const waiting = sem.acquire({ signal: controller.signal });
  assert.equal(sem.stats().waiting, 1, '应该进了队列');

  controller.abort();
  await assert.rejects(waiting, (error) => isAbortError(error));

  // 关键：队列空了，而且没有偷偷把 active 加上去。
  assert.deepEqual(sem.stats(), { limit: 1, active: 1, waiting: 0 }, '取消后不该还留在队列里');
  sem.release();
  assert.deepEqual(sem.stats(), { limit: 1, active: 0, waiting: 0 }, '没有等待者时 release 不该放出任何人');
});

test('Semaphore 取消后再 release：不会把已取消的等待者放出来', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  const controller = new AbortController();
  const waiting = sem.acquire({ signal: controller.signal }).catch((error) => error);
  controller.abort();
  const error = await waiting;
  assert.ok(isAbortError(error));

  // 如果 #drain 只看队列长度、不看对象是否已取消，这一次 release 会把一个
  // 已经拒绝过的 waiter 再 resolve 一次——调用方拿到槽位却永远不会还。
  sem.release();
  assert.deepEqual(sem.stats(), { limit: 1, active: 0, waiting: 0 });
});

test('Semaphore 已经拿到槽位后 abort：排队那条路径不报错，槽位交给 release', async () => {
  const sem = new Semaphore(1);
  const controller = new AbortController();
  await sem.acquire({ signal: controller.signal });
  assert.equal(sem.active, 1);

  // 监听必须在分配时就被摘掉。否则会出现「任务已经在跑，却收到一条排队取消」。
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sem.stats(), { limit: 1, active: 1, waiting: 0 }, '拿到槽位后 abort 不该影响计数');
  sem.release();
  assert.equal(sem.active, 0);
});

test('Semaphore 传入已 abort 的 signal：直接拒绝，不排队', async () => {
  const sem = new Semaphore(1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sem.acquire({ signal: controller.signal }), (error) => isAbortError(error));
  assert.equal(sem.stats().waiting, 0, '已取消的任务不该先入队再出队');
});

test('Semaphore setLimit 不丢带 signal 的等待者', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  const controller = new AbortController();
  const second = sem.acquire({ signal: controller.signal });
  const third = sem.acquire();
  assert.equal(sem.stats().waiting, 2);

  sem.setLimit(3);
  await Promise.all([second, third]);
  assert.deepEqual(sem.stats(), { limit: 3, active: 3, waiting: 0 });
});

test('Semaphore 取消与 release 同时发生：计数不失真', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  const controller = new AbortController();
  const waiting = sem.acquire({ signal: controller.signal }).catch((error) => error);

  // 同一轮事件循环里既取消又归还，模拟两个请求撞在一起。
  controller.abort();
  sem.release();
  const error = await waiting;

  assert.ok(isAbortError(error), '该被取消，而不是悄悄拿到槽位');
  assert.deepEqual(sem.stats(), { limit: 1, active: 0, waiting: 0 }, '不能出现负计数或幽灵等待者');
});

test('Semaphore 连续 100 次申请后取消：队列与计数全部归零', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  for (let index = 0; index < 100; index += 1) {
    const controller = new AbortController();
    const waiting = sem.acquire({ signal: controller.signal }).catch((error) => error);
    controller.abort();
    assert.ok(isAbortError(await waiting), `第 ${index + 1} 次取消失败`);
  }
  assert.deepEqual(sem.stats(), { limit: 1, active: 1, waiting: 0 });
  sem.release();
  assert.deepEqual(sem.stats(), { limit: 1, active: 0, waiting: 0 });
});

/* ── 编排层：取消要真的让任务停下来 ────────────────────── */

test('B07-R 排队中的 step 被取消：不等前一个跑完，立刻收成 CANCELLED', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, calls, open } = blockedOrchestrator(t);
  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  // 等甲真的占住槽位再提交乙。start() 只是把执行排进微任务，立刻提交会让
  // 两条同时抢槽位，谁先谁后不确定——那样断言「乙在排队」就成了赌运气。
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');
  const second = await orchestrator.start({
    prompt: '乙',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(second.id)?.steps?.[0]?.state === 'QUEUED', '乙进入排队');

  // 前一个还卡着，说明槽位确实被占住了 —— 这正是老实现会卡死的那种局面。
  assert.equal(calls.length, 1, '同一 Harness 默认只该开一个');

  await orchestrator.cancel(second.id);
  // 不等 first 放行，直接看乙有没有停下来。
  const cancelled = await waitRun(store, second.id);
  for (const step of cancelled.steps) {
    assert.equal(step.state, 'CANCELLED', '排队中的 step 应当立刻取消');
    assert.equal(step.reason, 'cancelled_by_user');
  }
  assert.equal(calls.length, 1, '被取消的任务不该真的开跑');

  // 放行卡住的第一个，别给用例留下悬挂的 Promise。
  open(0);
  await waitRun(store, first.id);
});

test('B07-R 取消排队的任务后 Harness lane 立刻归还', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, open } = blockedOrchestrator(t);
  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');
  const second = await orchestrator.start({
    prompt: '乙',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(second.id)?.steps?.[0]?.state === 'QUEUED', '乙进入排队');

  const lane = orchestrator.harnessSems.get('a');
  await orchestrator.cancel(second.id);
  await waitRun(store, second.id);

  // 甲此刻还握着槽位，所以 active 仍是 1；要盯的是「队列里没有幽灵」。
  assert.equal(lane.queue.length, 0, 'lane 队列里还留着已取消的任务');
  assert.equal(lane.stats().waiting, 0);

  open(0);
  await waitRun(store, first.id);
  await waitFor(() => lane.active === 0, 'lane 归还');
});
test('B07-R 取消后立即提交新任务：能马上拿到槽位并跑完', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, open } = blockedOrchestrator(t);
  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');
  const doomed = await orchestrator.start({
    prompt: '乙',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(doomed.id)?.steps?.[0]?.state === 'QUEUED', '乙进入排队');
  await orchestrator.cancel(doomed.id);
  await waitRun(store, doomed.id);

  // 取消没留下任何占位：放行甲之后，新任务应当立刻接上，而不是排在幽灵后面。
  const third = await orchestrator.start({
    prompt: '丙',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  open(0);
  await waitRun(store, first.id);
  await waitFor(() => store.get(third.id)?.steps?.[0]?.state === 'RUNNING', '丙接班');
  open(1);
  const finished = await waitRun(store, third.id);
  assert.equal(finished.state, 'COMPLETED');
  assert.equal(orchestrator.sem.active, 0, '全部结束后全局槽位应归零');
});

test('B07-R 一次取消多个排队任务：全部立即收敛，不留 Controller', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, calls, open } = blockedOrchestrator(t, { maxConcurrent: 1 });
  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');
  const queued = [];
  for (const name of ['乙', '丙', '丁']) {
    queued.push(
      await orchestrator.start({
        prompt: name,
        harnessIds: ['a'],
        mode: 'broadcast',
        synthesize: false,
        cwd: os.tmpdir(),
      }),
    );
  }
  await waitFor(
    () => queued.every((run) => store.get(run.id)?.steps?.[0]?.state === 'QUEUED'),
    '三条都进入排队',
  );
  assert.equal(calls.length, 1);

  const lane = orchestrator.harnessSems.get('a');
  assert.equal(lane.queue.length, 3, '三条应当都排在 lane 上');

  for (const run of queued) await orchestrator.cancel(run.id);
  for (const run of queued) await waitRun(store, run.id);

  assert.equal(lane.queue.length, 0, '取消后 lane 队列必须清空');
  assert.equal(orchestrator.controllers.has(queued[0].id), false, '被取消的运行不该还挂着 controller');
  assert.equal(calls.length, 1, '只该有第一个任务真的执行过');

  open(0);
  await waitRun(store, first.id);
  assert.equal(orchestrator.sem.active, 0);
  assert.equal(orchestrator.sem.queue.length, 0);
});

test('B07-R 连续 20 轮「运行—取消」：槽位与队列始终归零', { timeout: 30_000 }, async (t) => {
  const { orchestrator, store } = blockedOrchestrator(t);
  for (let index = 0; index < 20; index += 1) {
    const run = await orchestrator.start({
      prompt: `第 ${index + 1} 轮`,
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: os.tmpdir(),
    });
    // 槽位可能还是空的，于是这一轮直接进入 RUNNING；也可能上一轮的收尾还没完，
    // 于是它先排一会儿队。两种都是合法路径，不能只认其中一种。
    await waitFor(
      () => ['RUNNING', 'QUEUED'].includes(store.get(run.id)?.steps?.[0]?.state),
      `第 ${index + 1} 轮进入调度`,
    );
    await orchestrator.cancel(run.id);
    const settled = await waitRun(store, run.id);
    assert.equal(settled.state, 'CANCELLED');
    assert.equal(orchestrator.sem.active, 0, `第 ${index + 1} 轮后全局计数没有归零`);
    assert.equal(orchestrator.sem.queue.length, 0, `第 ${index + 1} 轮后队列没有清空`);
    assert.equal(orchestrator.harnessSems.get('a')?.active, 0, `第 ${index + 1} 轮后 lane 没有归还`);
  }
});

test('B07-R 取消整次运行：排队 step 与汇总一起收尾，不留半截状态', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, open } = blockedOrchestrator(t, { harnesses: ['a', 'b'], maxConcurrent: 1 });
  const run = await orchestrator.start({
    prompt: '甲乙并行',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    synthesizer: 'a',
    cwd: os.tmpdir(),
  });
  // a 先拿到唯一的全局槽位，b 连 lane 都还没排上（不同 Harness，各有各的 lane）。
  await waitFor(() => store.get(run.id)?.steps?.some((s) => s.state === 'RUNNING'), '有一个开跑');
  await orchestrator.cancel(run.id);

  const settled = await waitRun(store, run.id);
  assert.equal(settled.state, 'CANCELLED');
  assert.equal(settled.outcome, null, '取消不该带成功语义的 outcome');
  assert.equal(orchestrator.sem.queue.length, 0);
  // 放行仍在跑的那一个，避免用例结束时留下挂起的 Promise。
  open(0);
});

/* ── 队列可观测性 ──────────────────────────────────────── */

test('queueStats 只报有活动的 lane，空闲时是一条空列表', async (t) => {
  const { orchestrator, store, open } = blockedOrchestrator(t, { harnesses: ['a', 'b'], maxConcurrent: 2 });
  assert.deepEqual(orchestrator.queueStats(), { global: { limit: 2, active: 0, waiting: 0 }, lanes: [] });

  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');

  const stats = orchestrator.queueStats();
  assert.deepEqual(stats.global, { limit: 2, active: 1, waiting: 0 });
  // 只在跑的那条 lane 出现在列表里，没碰过的 Harness 不该占位置。
  assert.deepEqual(stats.lanes, [{ id: 'a', limit: 1, active: 1, waiting: 0 }]);

  open(0);
  await waitRun(store, first.id);
  await waitFor(() => orchestrator.queueStats().lanes.length === 0, '空闲后 lane 列表应清空');
});

test('queueStats 反映 Harness lane 上的排队人数', { timeout: 15_000 }, async (t) => {
  const { orchestrator, store, open } = blockedOrchestrator(t);
  const first = await orchestrator.start({
    prompt: '甲',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(first.id)?.steps?.[0]?.state === 'RUNNING', '甲开跑');
  const second = await orchestrator.start({
    prompt: '乙',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  await waitFor(() => store.get(second.id)?.steps?.[0]?.state === 'QUEUED', '乙在排队');

  const stats = orchestrator.queueStats();
  assert.equal(stats.lanes[0].id, 'a');
  assert.equal(stats.lanes[0].active, 1);
  assert.equal(stats.lanes[0].waiting, 1, '排队的那个应当被数到 lane 上');

  open(0);
  await waitRun(store, first.id);
  await orchestrator.cancel(second.id);
  await waitRun(store, second.id);
});

/* ── 收尾不泄漏：失败 / 超时 / 成功都要把槽位还回去 ────────── */

test('B07-R 三种终态之后全局槽位与 lane 都归零', { timeout: 20_000 }, async (t) => {
  const store = tempStore(t);
  const registry = new Map([['a', { id: 'a', name: 'A', monogram: 'A', detected: true }]]);
  const outcomes = [
    // 失败、超时、成功各一次：任何一条路径漏掉 releaseSlots，下面第二条就会排队。
    { state: 'FAILED', reason: 'error', output: '', exitCode: 1, durationMs: 1, error: '挂了' },
    { state: 'TIMED_OUT', reason: 'timeout', output: '', exitCode: null, durationMs: 1, error: '超时' },
    { state: 'COMPLETED', reason: 'ok', output: '好', exitCode: 0, durationMs: 1, error: '' },
  ];
  let index = 0;
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 1, defaultTimeoutMs: 60_000, workspaceRoots: [os.tmpdir()] },
      findHarness: (id) => registry.get(id) || null,
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      const next = outcomes[index];
      index += 1;
      return {
        truncated: false,
        stdinMode: false,
        ...next,
        // 缺字段时给默认值，避免 sanitizer 把它们写成 undefined
        exitCode: next.exitCode ?? null,
      };
    },
  });

  for (const expected of outcomes) {
    const run = await orchestrator.start({
      harnessIds: ['a'],
      prompt: `第 ${expected.state} 次`,
      mode: 'broadcast',
    });
    const done = await waitRun(store, run.id);
    assert.equal(done.state, expected.state, `终态应为 ${expected.state}`);
    assert.deepEqual(
      orchestrator.queueStats(),
      { global: { limit: 1, active: 0, waiting: 0 }, lanes: [] },
      `${expected.state} 之后不能留下未归还的槽位`,
    );
  }
});
