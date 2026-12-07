/**
 * TaskGraph 的回归测试（O-201）。
 *
 * 分三层测，因为三层各有各的失败方式：
 * - schema：模型写歪了能不能拦住，且拦得说得清；
 * - graph：状态迁移对不对，尤其是失败传播要传递到底；
 * - executor：并行与依赖是不是真的按图跑，不是按分组跑。
 *
 * 这里刻意把「并行」测成**并发峰值**而不是耗时：CI 机器负载不稳，断言
 * 「3 个任务在 100ms 内跑完」迟早会假红，断言「同时在跑的任务数达到 3」
 * 才是这条要求本身。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  GRAPH_LIMITS,
  TASK_STATUS,
  normalizeGraph,
  normalizeTask,
  validateGraph,
} from '../src/task-graph/schema.js';
import { TaskGraph } from '../src/task-graph/graph.js';
import { runGraph } from '../src/task-graph/executor.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 一张最小的合法图：三个任务，c 依赖 a 与 b。 */
function diamond() {
  return normalizeGraph({
    tasks: [
      { id: 'a', description: '做 A', expectedOutput: ['a.md'] },
      { id: 'b', description: '做 B' },
      { id: 'c', description: '合并 A 与 B', dependencies: ['a', 'b'] },
    ],
  });
}

/* ── schema：归一化 ─────────────────────────────────────── */

test('O-201 归一化：缺省字段补齐，超长字段裁剪，非法 id 用兜底序号', () => {
  const task = normalizeTask({
    id: 'has space!', title: 'x'.repeat(200), instruction: '照这里的描述做', dependencies: ['a', 'a', 'b'],
  }, 2);
  assert.equal(task.id, 'task-3', '不合法 id 应替换为 task-<序号>');
  assert.equal(task.title.length, GRAPH_LIMITS.maxTitleChars);
  assert.equal(task.description, '照这里的描述做', 'instruction 是 description 的别名');
  assert.deepEqual(task.dependencies, ['a', 'b'], '重复依赖应去重');
  assert.equal(task.status, TASK_STATUS.PENDING);
});

test('O-201 归一化：dependsOn / needs 与 dependencies 等价', () => {
  assert.deepEqual(normalizeTask({ dependsOn: ['x'] }).dependencies, ['x']);
  assert.deepEqual(normalizeTask({ needs: ['y'] }).dependencies, ['y']);
});

test('O-201 归一化：节点数超过硬上限时截断，但记下原始条数', () => {
  const tasks = Array.from({ length: GRAPH_LIMITS.hardMaxTasks + 10 }, (_, i) => ({
    id: `t${i}`, description: 'x',
  }));
  const graph = normalizeGraph({ tasks });
  assert.equal(graph.tasks.length, GRAPH_LIMITS.hardMaxTasks);
  assert.equal(graph.declared, tasks.length, 'declared 要保留真相，否则看起来像模型只给了 32 个');
});

/* ── schema：校验 ───────────────────────────────────────── */

test('O-201 校验：空图被拒', () => {
  const result = validateGraph(normalizeGraph({ tasks: [] }));
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /空/);
});

test('O-201 校验：重复 id 被拒，且点名是哪个', () => {
  const result = validateGraph(normalizeGraph({
    tasks: [{ id: 'a', description: 'x' }, { id: 'a', description: 'y' }],
  }));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('重复') && p.includes('a')));
});

test('O-201 校验：依赖不存在的任务被拒', () => {
  const result = validateGraph(normalizeGraph({
    tasks: [{ id: 'a', description: 'x', dependencies: ['ghost'] }],
  }));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('ghost')));
});

test('O-201 校验：自依赖被拒', () => {
  const result = validateGraph(normalizeGraph({
    tasks: [{ id: 'a', description: 'x', dependencies: ['a'] }],
  }));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('依赖了自己')));
});

test('O-201 校验：循环依赖被拒，并且把环路径写出来', () => {
  const result = validateGraph(normalizeGraph({
    tasks: [
      { id: 'a', description: 'x', dependencies: ['c'] },
      { id: 'b', description: 'y', dependencies: ['a'] },
      { id: 'c', description: 'z', dependencies: ['b'] },
    ],
  }));
  assert.equal(result.ok, false);
  const line = result.problems.find((p) => p.includes('循环'));
  assert.ok(line, '必须明确说是循环依赖');
  // 只说「有环」没法让人改；要能让用户看见 a → c → b → a 这条链。
  assert.ok(line.includes('→'), `环路径缺失：${line}`);
});

test('O-201 校验：超过本次上限被拒（默认 8）', () => {
  const tasks = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, description: 'x' }));
  const result = validateGraph(normalizeGraph({ tasks }));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('上限')));
});

test('O-201 校验：requires 只认词表里的能力', () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', requires: ['jsonOutput', 'telepathy'] }],
  });
  const bad = validateGraph(graph, ['jsonOutput', 'stdinPrompt']);
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.includes('telepathy')));
  assert.equal(validateGraph(graph).ok, true, '不给词表时不该凭空报错');
});

test('O-201 校验：缺描述的任务被拒（执行者不知道该做什么）', () => {
  const result = validateGraph(normalizeGraph({ tasks: [{ id: 'a' }] }));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('没有描述')));
});

test('O-201 校验：正常的菱形图通过', () => {
  const result = validateGraph(diamond());
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
});

/* ── graph：状态迁移 ────────────────────────────────────── */

test('O-201 状态：初始只有无依赖的任务就绪', () => {
  const graph = new TaskGraph(diamond());
  assert.deepEqual(graph.ready().map((t) => t.id), ['a', 'b']);
});

test('O-201 状态：多后继等同一组前置——只完成一半时不放行', () => {
  const g = new TaskGraph(diamond());
  g.start('a');
  g.complete('a', { output: 'A 的结果', artifacts: ['a.md'] });
  assert.deepEqual(g.ready().map((t) => t.id), ['b'], 'c 要等 a 和 b 都完成');
  g.start('b');
  g.complete('b');
  assert.deepEqual(g.ready().map((t) => t.id), ['c']);
});

test('O-201 状态：失败传播是传递的，不能只标记直接后继', () => {
  const g = new TaskGraph(normalizeGraph({
    tasks: [
      { id: 'a', description: 'x' },
      { id: 'b', description: 'y', dependencies: ['a'] },
      { id: 'c', description: 'z', dependencies: ['b'] },
      { id: 'd', description: '无关', dependencies: [] },
    ],
  }));
  const blocked = g.fail('a', '炸了');
  assert.deepEqual(blocked.sort(), ['b', 'c'], 'b 与 c 都必须被传递阻断');
  assert.equal(g.get('c').status, TASK_STATUS.BLOCKED);
  assert.equal(g.get('d').status, TASK_STATUS.PENDING, '无关任务不该被牵连');
  assert.match(g.get('b').error, /上游任务 a/);
});

test('O-201 状态：拓扑序把前置排在前面', () => {
  const g = new TaskGraph(diamond());
  const order = g.topoOrder();
  assert.ok(order.indexOf('a') < order.indexOf('c'));
  assert.ok(order.indexOf('b') < order.indexOf('c'));
  assert.equal(order.length, 3);
});

test('O-201 状态：progress 与 isSettled 跟着走', () => {
  const g = new TaskGraph(diamond());
  assert.equal(g.isSettled(), false);
  assert.equal(g.progress().pending, 3);
  g.start('a');
  g.complete('a');
  g.start('b');
  g.fail('b', 'x');
  assert.equal(g.progress().completed, 1);
  assert.equal(g.progress().failed, 1);
  assert.equal(g.progress().blocked, 1, 'c 被 b 的失败阻断');
  assert.equal(g.isSettled(), true);
});

test('O-201 状态：cancelAll 只动 PENDING，不动在跑的', () => {
  const g = new TaskGraph(diamond());
  g.start('a');
  const cancelled = g.cancelAll('用户取消');
  assert.deepEqual(cancelled.sort(), ['b', 'c']);
  assert.equal(g.get('a').status, TASK_STATUS.RUNNING, '在跑的交给 abort 通道');
});

/* ── executor：调度 ─────────────────────────────────────── */

test('O-201 调度：无依赖任务真的并行（按并发峰值断言，不看总耗时）', async () => {
  let live = 0;
  let peak = 0;
  const graph = normalizeGraph({
    tasks: [
      { id: 'a', description: 'x' }, { id: 'b', description: 'y' }, { id: 'c', description: 'z' },
    ],
  });
  const result = await runGraph(graph, {
    concurrency: 3,
    execute: async () => {
      live += 1;
      peak = Math.max(peak, live);
      await delay(20);
      live -= 1;
      return { ok: true };
    },
  });
  assert.equal(peak, 3, '三个互不依赖的任务必须同时在跑');
  assert.equal(result.ok, true);
  assert.equal(result.progress.completed, 3);
});

test('O-201 调度：有依赖的任务必须等前置完成', async () => {
  const order = [];
  const graph = normalizeGraph({
    tasks: [
      { id: 'a', description: 'x' },
      { id: 'b', description: 'y', dependencies: ['a'] },
    ],
  });
  await runGraph(graph, {
    concurrency: 4,
    execute: async (task) => {
      order.push(`start:${task.id}`);
      await delay(15);
      order.push(`end:${task.id}`);
      return { ok: true };
    },
  });
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b']);
});

test('O-201 调度：并发上限被遵守', async () => {
  let live = 0;
  let peak = 0;
  const tasks = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, description: 'x' }));
  await runGraph(normalizeGraph({ tasks, maxTasks: 8 }), {
    concurrency: 2,
    execute: async () => {
      live += 1;
      peak = Math.max(peak, live);
      await delay(10);
      live -= 1;
      return { ok: true };
    },
  });
  assert.equal(peak, 2, `并发上限是 2，实际峰值 ${peak}`);
});

test('O-201 调度：失败会传播，后继不执行', async () => {
  const ran = [];
  const graph = normalizeGraph({
    tasks: [
      { id: 'a', description: 'x' },
      { id: 'b', description: 'y', dependencies: ['a'] },
    ],
  });
  const result = await runGraph(graph, {
    execute: async (task) => {
      ran.push(task.id);
      if (task.id === 'a') return { ok: false, error: 'A 挂了' };
      return { ok: true };
    },
  });
  assert.deepEqual(ran, ['a'], 'b 不该被执行');
  assert.equal(result.ok, false);
  assert.equal(result.progress.blocked, 1);
});

test('O-201 调度：重试按 retryPolicy 生效，第二次成功就算完成', async () => {
  let attempts = 0;
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', retryPolicy: { maxAttempts: 2 } }],
  });
  const result = await runGraph(graph, {
    execute: async () => {
      attempts += 1;
      return attempts === 1 ? { ok: false, error: '第一次失败' } : { ok: true, output: '好了' };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(result.ok, true);
  assert.equal(result.stats.retried, 1);
  assert.equal(result.graph.get('a').attempts, 2);
});

test('O-201 调度：没有执行者时失败并说清原因，不假装跑过', async () => {
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const result = await runGraph(graph, {
    assign: () => null,
    execute: async () => { throw new Error('不该被调用'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.graph.get('a').error, /没有满足任务要求的执行者/);
  assert.equal(result.stats.started, 0);
});

test('O-201 调度：assign 指定的执行者会写进任务', async () => {
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const seen = [];
  await runGraph(graph, {
    assign: () => 'codebuddy',
    execute: async (task, ctx) => {
      seen.push(ctx.harnessId);
      return { ok: true };
    },
  });
  assert.deepEqual(seen, ['codebuddy']);
  assert.equal(graph.tasks[0].assignedHarness, 'codebuddy');
});

test('O-201 调度：上游产出可以作为下游的输入被读到', async () => {
  const graph = normalizeGraph({
    tasks: [
      { id: 'a', description: '产出文件', expectedOutput: ['a.md'] },
      { id: 'b', description: '用上游的产出', dependencies: ['a'] },
    ],
  });
  let seenArtifacts = null;
  await runGraph(graph, {
    execute: async (task, ctx) => {
      if (task.id === 'b') seenArtifacts = ctx.graph.get('a').artifacts;
      return { ok: true, artifacts: task.id === 'a' ? ['out/a.md'] : [] };
    },
  });
  assert.deepEqual(seenArtifacts, ['out/a.md']);
});

test('O-201 调度：取消后不再启动新任务', async () => {
  const controller = new AbortController();
  const started = [];
  const graph = normalizeGraph({
    tasks: Array.from({ length: 4 }, (_, i) => ({ id: `t${i}`, description: 'x' })),
  });
  const result = await runGraph(graph, {
    concurrency: 1,
    signal: controller.signal,
    execute: async (task) => {
      started.push(task.id);
      controller.abort();
      await delay(5);
      return { ok: true };
    },
  });
  assert.equal(started.length, 1, '取消之后不能再起第二个');
  assert.equal(result.ok, false);
});

test('O-201 调度：事件流能还原出每个任务的开与终', async () => {
  const events = [];
  await runGraph(diamond(), {
    execute: async () => ({ ok: true }),
    onEvent: (event) => events.push(event),
  });
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'graph_start');
  assert.equal(types[types.length - 1], 'graph_done');
  assert.equal(events.filter((e) => e.type === 'task_done').length, 3);
});
