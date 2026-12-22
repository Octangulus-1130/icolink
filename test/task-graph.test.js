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
import { attachProvenance } from '../src/task-graph/artifacts.js';
import { runGraph } from '../src/task-graph/executor.js';
import { buildReviewPrompt, pickReviewer } from '../src/task-graph/review.js';

const delay = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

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
  const task = normalizeTask(
    {
      id: 'has space!',
      title: 'x'.repeat(200),
      instruction: '照这里的描述做',
      dependencies: ['a', 'a', 'b'],
    },
    2,
  );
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
    id: `t${i}`,
    description: 'x',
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
  const result = validateGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'x' },
        { id: 'a', description: 'y' },
      ],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('重复') && p.includes('a')));
});

test('O-201 校验：依赖不存在的任务被拒', () => {
  const result = validateGraph(
    normalizeGraph({
      tasks: [{ id: 'a', description: 'x', dependencies: ['ghost'] }],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('ghost')));
});

test('O-201 校验：自依赖被拒', () => {
  const result = validateGraph(
    normalizeGraph({
      tasks: [{ id: 'a', description: 'x', dependencies: ['a'] }],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('依赖了自己')));
});

test('O-201 校验：循环依赖被拒，并且把环路径写出来', () => {
  const result = validateGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'x', dependencies: ['c'] },
        { id: 'b', description: 'y', dependencies: ['a'] },
        { id: 'c', description: 'z', dependencies: ['b'] },
      ],
    }),
  );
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
  assert.deepEqual(
    graph.ready().map((t) => t.id),
    ['a', 'b'],
  );
});

test('O-201 状态：多后继等同一组前置——只完成一半时不放行', () => {
  const g = new TaskGraph(diamond());
  g.start('a');
  g.complete('a', { output: 'A 的结果', artifacts: ['a.md'] });
  assert.deepEqual(
    g.ready().map((t) => t.id),
    ['b'],
    'c 要等 a 和 b 都完成',
  );
  g.start('b');
  g.complete('b');
  assert.deepEqual(
    g.ready().map((t) => t.id),
    ['c'],
  );
});

test('O-201 状态：失败传播是传递的，不能只标记直接后继', () => {
  const g = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'x' },
        { id: 'b', description: 'y', dependencies: ['a'] },
        { id: 'c', description: 'z', dependencies: ['b'] },
        { id: 'd', description: '无关', dependencies: [] },
      ],
    }),
  );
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
      { id: 'a', description: 'x' },
      { id: 'b', description: 'y' },
      { id: 'c', description: 'z' },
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
      // 用可重试的措辞：错误分类是白名单制，「执行超时」才认作瞬时故障。
      // 随便一句「失败了」会被判成不可重试——那是对的，不认识的错误不该盲试。
      return attempts === 1 ? { ok: false, error: '执行超时' } : { ok: true, output: '好了' };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(result.ok, true);
  assert.equal(result.stats.retried, 1);
  assert.equal(result.graph.get('a').attempts, 2);
});

test('O-206 失败分类：不可重试的错误不重试，只跑一次', async () => {
  let attempts = 0;
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', retryPolicy: { maxAttempts: 3 } }],
  });
  const result = await runGraph(graph, {
    execute: async () => {
      attempts += 1;
      return { ok: false, error: 'spawn my-agent ENOENT' };
    },
  });
  assert.equal(attempts, 1, '找不到命令是永久故障，重试三次只是白等');
  assert.equal(result.ok, false);
  assert.equal(result.graph.get('a').history.length, 1);
  assert.equal(result.graph.get('a').history[0].kind, 'missing_command');
});

test('O-206 中间成果：失败时已落盘的文件仍然记在任务上', async () => {
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const result = await runGraph(graph, {
    execute: async () => {
      const error = new Error('执行超时');
      error.artifacts = { artifacts: ['out/half.md'], tracked: true };
      throw error;
    },
  });
  assert.deepEqual(result.graph.get('a').artifacts, ['out/half.md'], '做了一半也是成果');
  assert.equal(result.ok, false);
});

test('O-207 复核：没指定 reviewer 的任务不触发复核', async () => {
  let reviewed = 0;
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '做完了' }),
    review: async () => {
      reviewed += 1;
      return null;
    },
  });
  assert.equal(reviewed, 1, '回调会被问一次');
  assert.equal(result.graph.get('a').reviews.length, 0, '但返回 null 表示不审，不该留记录');
  assert.equal(result.ok, true);
});

test('O-207 复核：REQUEST_CHANGES 会带着意见重做一版', async () => {
  const prompts = [];
  let reviewed = 0;
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', reviewer: 'r', reviewPolicy: { maxRevisions: 1 } }],
  });
  const result = await runGraph(graph, {
    execute: async (task, ctx) => {
      prompts.push(ctx.previousReview || '(首次)');
      return { ok: true, output: `第 ${prompts.length} 版` };
    },
    review: async () => {
      reviewed += 1;
      return reviewed === 1
        ? {
            status: 'REQUEST_CHANGES',
            issues: [{ severity: 'high', description: '缺测试', suggestion: '补上' }],
          }
        : { status: 'PASS', issues: [], independenceOk: true };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(prompts.length, 2, '第一版被要求修改，应当重做');
  assert.match(prompts[1], /缺测试/, '审查意见必须真的进到第二次的 prompt 里');
  assert.equal(result.graph.get('a').reviews.length, 2, '每一版都要留下对应的审查记录');
  assert.equal(result.stats.revised, 1);
});

test('O-207 复核：改满上限仍不过时阻断下游，交给人而不是算完成', async () => {
  const graph = normalizeGraph({
    tasks: [
      { id: 'a', description: 'x', reviewer: 'r', reviewPolicy: { maxRevisions: 1 } },
      // 下游依赖 a：如果 a 被标成完成，b 就会拿着一份没过审的产出继续跑。
      { id: 'b', description: 'y', dependencies: ['a'] },
    ],
  });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '还是不行' }),
    review: async () => ({
      status: 'REQUEST_CHANGES',
      issues: [{ severity: 'medium', description: '不够好' }],
    }),
  });
  const task = result.graph.get('a');
  assert.equal(result.stats.reviewExhausted, 1);
  assert.equal(task.status, 'FAILED', '没过审就不是完成');
  assert.equal(task.needsHuman, true, '要能被汇总单独列出来交给人');
  assert.match(task.error, /需要人工处理/);
  assert.equal(result.graph.get('b').status, 'BLOCKED', '下游不能拿未过审的成果继续跑');
  assert.equal(result.ok, false);
});

test('O-207 复核：REJECT 直接失败，不再重做', async () => {
  let executions = 0;
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', reviewer: 'r', reviewPolicy: { maxRevisions: 3 } }],
  });
  const result = await runGraph(graph, {
    execute: async () => {
      executions += 1;
      return { ok: true, output: '方向错了' };
    },
    review: async () => ({ status: 'REJECT', issues: [{ severity: 'high', description: '做错方向' }] }),
  });
  assert.equal(executions, 1, '方向性错误改措辞没用');
  assert.equal(result.ok, false);
});

test('O-208 质量：规则校验能指出缺了哪个文件，且模型评分不参与结论', async () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', expectedOutput: ['report.md'] }],
  });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '我写了报告', artifacts: [] }),
  });
  assert.equal(result.quality.verdict, 'defective');
  assert.ok(result.quality.reasons.some((line) => line.includes('report.md')));
  const reasonItem = result.quality.reasonItems.find((entry) => entry.id === 'missing_expected');
  assert.ok(reasonItem, '质量理由要带结构化的 id + 参数');
  assert.equal(reasonItem.params.taskId, 'a');
  assert.deepEqual(reasonItem.params.files, ['report.md']);
  assert.equal(result.quality.modelReview, null, '没做模型评审时不该凭空有分数');
});

test('O-201 调度：没有执行者时失败并说清原因，不假装跑过', async () => {
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const result = await runGraph(graph, {
    assign: () => null,
    execute: async () => {
      throw new Error('不该被调用');
    },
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

test('N02 调度：执行器报告运行已取消时按 CANCELLED 结算，不记 FAILED', async () => {
  const controller = new AbortController();
  const started = [];
  const graph = normalizeGraph({
    tasks: Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, description: 'x' })),
  });
  const result = await runGraph(graph, {
    concurrency: 1,
    signal: controller.signal,
    execute: async (task) => {
      started.push(task.id);
      controller.abort();
      return { ok: false, cancelled: true, error: '运行已取消' };
    },
  });

  assert.deepEqual(started, ['t0'], '取消后不能再起新任务');
  assert.equal(result.graph.get('t0').status, TASK_STATUS.CANCELLED, '取消不是失败');
  assert.equal(result.stats.failed, 0, '不能记 FAILED');
  assert.equal(result.stats.blocked, 0, '不能产生 BLOCKED');
  assert.equal(result.stats.cancelled, 3, '已启动与未启动的节点都要计入取消统计');
  assert.equal(result.progress.cancelled, 3, '统计要与图进度一致');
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

/* ── 复核的输入与选人（审计发现的三处）────────────────────── */

test('O-207 复核者拿到的是本次结果，不是空串', async () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: 'x', reviewer: 'r' }],
  });
  let seen = null;
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '这是要被审的正文' }),
    review: async (task, ctx) => {
      seen = ctx?.output;
      return { status: 'PASS', issues: [], independenceOk: true };
    },
  });
  assert.equal(seen, '这是要被审的正文', '复核发生在 complete 之前，输出必须显式传');
  assert.equal(result.graph.get('a').status, 'COMPLETED');
});

test('O-207 复核提示词优先用显式传入的结果', () => {
  const task = { description: '要求', output: '' };
  const prompt = buildReviewPrompt(task, { output: '实际结果正文' });
  assert.match(prompt, /实际结果正文/);
  assert.doesNotMatch(prompt, /（结果为空）/, '不能对着空结果写审查意见');
});

test('O-207 不把执行者本人选成复核者', () => {
  // A-01：显式点名执行者本人时不通过独立性校验，返回空由调用方记 UNREVIEWED，
  // 不再静默换成名单里的另一个人。
  assert.equal(pickReviewer({ reviewer: 'a' }, [{ id: 'a' }, { id: 'b' }], 'a'), null, '点名自己直接失败');
  assert.equal(pickReviewer({}, [{ id: 'a' }, { id: 'b' }], 'a'), 'b');
  assert.equal(pickReviewer({ reviewer: 'a' }, [{ id: 'a' }], 'a'), null, '没有别人就明确返回空');
});

/* ── 重试次数的语义（审计：注释说重试一次，实现却当成总次数）────────── */

test('O-206 maxAttempts 是总尝试次数：默认 2 表示失败后再试一次', async () => {
  let attempts = 0;
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x' }] });
  const result = await runGraph(graph, {
    execute: async () => {
      attempts += 1;
      return { ok: false, error: '执行超时' };
    },
  });
  assert.equal(attempts, 2, '默认值必须真的带来一次重试，否则「默认重试」是句空话');
  assert.equal(result.graph.get('a').attempts, 2);
  assert.equal(result.stats.retried, 1);
});

test('O-206 maxAttempts: 1 表示不重试，0 按 1 读', async () => {
  for (const policy of [{ maxAttempts: 1 }, { maxAttempts: 0 }]) {
    let attempts = 0;
    const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x', retryPolicy: policy }] });
    await runGraph(graph, {
      execute: async () => {
        attempts += 1;
        return { ok: false, error: '执行超时' };
      },
    });
    assert.equal(attempts, 1, `${JSON.stringify(policy)} 只该跑一次`);
  }
});

test('O-206 maxAttempts 超过硬上限时被夹到 5，不会无限重试', async () => {
  let attempts = 0;
  const graph = normalizeGraph({ tasks: [{ id: 'a', description: 'x', retryPolicy: { maxAttempts: 99 } }] });
  await runGraph(graph, {
    execute: async () => {
      attempts += 1;
      return { ok: false, error: '执行超时' };
    },
  });
  assert.equal(attempts, 5);
});

test('O-212 快照保留来源追踪，而不是只留在内存里', () => {
  const graph = new TaskGraph(normalizeGraph({ tasks: [{ id: 'a', description: '写文件' }] }));
  const task = graph.get('a');
  attachProvenance(task, {
    harnessId: 'h1',
    files: ['a.md'],
    tracked: true,
    startedAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:00:05.000Z',
  });
  const snap = graph.snapshot();
  const info = snap.tasks[0].provenance;
  assert.ok(info, '快照丢了 provenance，落盘后来源追踪就是空的');
  assert.equal(info.harnessId, 'h1');
  assert.equal(info.tracked, true);
  assert.equal(info.artifacts[0].path, 'a.md');
});

test('A-404 调度：条件跳过的任务不进入复核，也不计入完成数', async () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: '做点事', reviewer: 'r1', reviewPolicy: { maxRevisions: 1 } }],
  });
  let reviewed = 0;
  const result = await runGraph(graph, {
    execute: async (task) => {
      // 编排层的 execute 在条件不成立时就是这样标记并返回的。
      task.skipped = true;
      return { ok: true, output: '【已跳过】条件不成立' };
    },
    review: async () => {
      reviewed += 1;
      return { status: 'REQUEST_CHANGES' };
    },
  });
  assert.equal(reviewed, 0, '跳过的任务不能再跑一次复核');
  assert.equal(result.ok, true);
  assert.equal(result.progress.skipped, 1);
  assert.equal(result.progress.completed, 0, '跳过不算完成');
  assert.equal(result.graph.get('a').skipped, true);
});
