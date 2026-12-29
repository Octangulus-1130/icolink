import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planDraft } from '../src/planner/index.js';
import { draftGraphView } from '../src/drafts/compile.js';
import { normalizeGraph } from '../src/task-graph/schema.js';
import { runGraph } from '../src/task-graph/executor.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { resolveInboxItem } from '../src/inbox/service.js';

const ROSTER = [
  { id: 'alpha', name: 'Alpha', detected: true },
  { id: 'beta', name: 'Beta', detected: true },
  { id: 'gamma', name: 'Gamma', detected: true },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeCore(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g1-flow-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  return {
    dir,
    store: new Store(path.join(dir, 'sessions.json')),
    drafts,
    threads,
    audit: { append: () => {} },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => ROSTER.map((r) => ({ merged: { ...r } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async () => {
        throw new Error('planner must not start runs');
      },
    },
  };
}

test('G1 复杂规划：计划→两模型并行→独立复核→总结 产出 5 节点 6 条依赖边，右栏图可读', async (t) => {
  const core = fakeCore(t);
  const res = await planDraft(core, {
    prompt: '先计划，两个模型并行分析，再独立复核，最后总结',
    harnessIds: [],
    roster: ROSTER,
    capabilityProfiles: {},
    target: { projectId: '', cwd: '', workspace: '' },
    settings: { planner: { llm: { enabled: 'off', timeoutMs: 45000 } } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.plan.ruleId, 'plan_parallel_review');
  const tasks = res.draft.graph.tasks;
  assert.equal(tasks.length, 5, '计划 + 两个并行执行 + 独立复核 + 总结');
  const kinds = tasks.map((task) => task.kind).sort();
  assert.deepEqual(kinds, ['agent', 'agent', 'agent', 'aggregate', 'review']);
  const plan = tasks.find((task) => task.id === 'm1_plan');
  const execs = tasks.filter((task) => /^m1_exec/.test(task.id));
  const review = tasks.find((task) => task.kind === 'review');
  const summary = tasks.find((task) => task.kind === 'aggregate');
  assert.ok(plan && execs.length === 2 && review && summary);
  assert.deepEqual(
    execs.map((task) => task.dependencies[0]),
    ['m1_plan', 'm1_plan'],
  );
  assert.ok(review.dependencies.includes(execs[0].id));
  for (const dep of [execs[0].id, execs[1].id, review.id]) {
    assert.ok(summary.dependencies.includes(dep), '总结等待两个并行分支与复核');
  }

  const view = draftGraphView({ ...res.draft, id: 'drf_g1flow000001', revision: 1 });
  assert.equal(view.mode, 'draft');
  assert.equal(view.nodes.length, 5);
  assert.equal(view.edges.length, 6, '5 节点应投影 6 条有向依赖边');
  for (const edge of view.edges) {
    assert.equal(edge.type, 'dependency');
    assert.equal(edge.kind, 'dependency');
  }
  const pos = new Map(view.nodes.map((node) => [node.id, node.position]));
  assert.ok(pos.get(plan.id).y < pos.get(execs[0].id).y, '计划在最上方，下游在下方');
  assert.ok(pos.get(plan.id).y < pos.get(execs[1].id).y);
  assert.equal(pos.get(execs[0].id).y, pos.get(execs[1].id).y, '并行分支同一行');
  assert.ok(pos.get(execs[0].id).x < pos.get(execs[1].id).x, '并行分支左右并排');
  assert.ok(pos.get(review.id).y > pos.get(execs[0].id).y, '复核在并行执行下方');
  assert.ok(pos.get(summary.id).y > pos.get(review.id).y, '总结在复核下方（最末层）');
  const widthSpan =
    Math.max(...view.nodes.map((node) => node.position.x + 172)) -
    Math.min(...view.nodes.map((node) => node.position.x));
  assert.ok(widthSpan <= 372, `默认右栏可 0.9+ 可读缩放下应能容纳并行宽度：${widthSpan}`);
});

test('G1 协调派发：真实调度遵循依赖顺序、并行峰值=2，复核 REJECT 阻断总结', async () => {
  const tasks = [
    { id: 'm1_plan', title: '计划', description: '计划', assignedHarness: 'alpha', dependencies: [] },
    {
      id: 'm1_exec1',
      title: '执行 1',
      description: '执行1',
      assignedHarness: 'alpha',
      dependencies: ['m1_plan'],
    },
    {
      id: 'm1_exec2',
      title: '执行 2',
      description: '执行2',
      assignedHarness: 'beta',
      dependencies: ['m1_plan'],
    },
    {
      id: 'm1_review',
      title: '独立复核',
      description: '复核',
      assignedHarness: 'gamma',
      dependencies: ['m1_exec1'],
    },
    {
      id: 'm1_summary',
      title: '总结',
      description: '总结',
      assignedHarness: 'alpha',
      dependencies: ['m1_exec1', 'm1_exec2', 'm1_review'],
    },
  ];
  const graph = normalizeGraph({ tasks, maxTasks: 8 });
  const events = [];
  let live = 0;
  let peak = 0;
  const result = await runGraph(graph, {
    concurrency: 4,
    execute: async (task) => {
      events.push(`start:${task.id}`);
      if (task.id === 'm1_exec1' || task.id === 'm1_exec2') {
        live += 1;
        peak = Math.max(peak, live);
        await delay(25);
        live -= 1;
      }
      events.push(`end:${task.id}`);
      return { ok: true, output: `${task.id} ok` };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(peak, 2, '两个并行执行节点必须同时在跑');
  assert.ok(events.indexOf('end:m1_plan') < events.indexOf('start:m1_exec1'));
  assert.ok(events.indexOf('end:m1_plan') < events.indexOf('start:m1_exec2'));
  assert.ok(events.indexOf('end:m1_exec1') < events.indexOf('start:m1_review'));
  assert.ok(events.indexOf('end:m1_review') < events.indexOf('start:m1_summary'));
  assert.ok(events.indexOf('end:m1_exec2') < events.indexOf('start:m1_summary'));

  // 复核 REJECT：复核节点失败，下游总结被阻断不执行
  const rejected = [];
  const reviewVariant = tasks.map((task) =>
    task.id === 'm1_review' ? { ...task, reviewer: 'alpha', reviewPolicy: { maxRevisions: 2 } } : task,
  );
  const blocked = await runGraph(normalizeGraph({ tasks: reviewVariant, maxTasks: 8 }), {
    concurrency: 4,
    execute: async (task) => {
      rejected.push(task.id);
      return { ok: true, output: `${task.id} ok` };
    },
    review: async (task) =>
      task.id === 'm1_review'
        ? { status: 'REJECT', issues: [{ severity: 'high', description: '方向错误' }] }
        : null,
  });
  assert.equal(blocked.ok, false);
  assert.equal(rejected.includes('m1_summary'), false, 'REJECT 后总结不得执行');
  assert.equal(rejected.includes('m1_review'), true, '复核节点自身已执行并给出拒绝');
});

test('G1 review_human 最小处置：标记已处理与忽略都走现有 inbox resolve 并记录状态', async (t) => {
  const core = fakeCore(t);
  const run = core.store.createRun({
    prompt: '需要人工复核',
    state: 'FAILED',
    graph: { tasks: [{ id: 't1', title: '复核任务', needsHuman: true, status: 'FAILED' }] },
  });
  const firstId = `review_human:${run.id}:t1`;
  const ignored = await resolveInboxItem(core, firstId, { action: 'ignore' });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.item.kind, 'review_human');
  assert.equal(ignored.item.resolution.action, 'ignore');
  const reused = await resolveInboxItem(core, firstId, { action: 'ignore' });
  assert.equal(reused.reused, true, '重复忽略幂等');
  const conflict = await resolveInboxItem(core, firstId, { action: 'acknowledge' }).catch((error) => error);
  assert.equal(conflict.code, 'inbox_already_resolved');
  // 运行状态与 needsHuman 不被自动改写，仍由用户决定是否重跑
  assert.equal(core.store.get(run.id).graph.tasks[0].needsHuman, true);
});
