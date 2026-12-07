/**
 * P-302：续跑计划。
 *
 * 这一组测试盯的是判断，不是执行：
 * 哪些任务可以复用、哪些必须重跑、依赖怎么从「边」变成「材料」、
 * 什么情况下必须停下来而不是硬跑。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildResumePlan, describeResume } from '../src/task-graph/resume.js';

function runWith(tasks, steps = []) {
  return { id: 'run_parent0001', graph: { tasks }, steps };
}

test('P-302 已完成的任务被复用，未完成的排在依赖之后', () => {
  const plan = buildResumePlan(runWith([
    { id: 't1', title: '读需求', status: 'COMPLETED', artifacts: ['docs/req.md'], outputDigest: '需求已梳理' },
    { id: 't2', title: '写实现', status: 'FAILED', dependencies: ['t1'], error: '执行超时' },
    { id: 't3', title: '补测试', status: 'PENDING', dependencies: ['t2'] },
  ]));

  assert.equal(plan.ok, true);
  assert.deepEqual(plan.completed.map((item) => item.id), ['t1']);
  assert.deepEqual(plan.tasks.map((item) => item.id), ['t2', 't3']);

  const t2 = plan.tasks.find((item) => item.id === 't2');
  assert.deepEqual(t2.dependencies, [], '对已完成任务的依赖要断开');
  assert.deepEqual(t2.seeded.map((item) => item.taskId), ['t1'], '改成材料引用');
  assert.deepEqual(t2.seeded[0].artifacts, ['docs/req.md']);
  assert.equal(t2.previousError, '执行超时', '上次失败原因要带过来');

  const t3 = plan.tasks.find((item) => item.id === 't3');
  assert.deepEqual(t3.dependencies, ['t2'], '未完成任务之间的依赖要保留');
  assert.deepEqual(plan.artifacts, ['docs/req.md']);
  assert.match(describeResume(plan), /复用 1 个已完成任务/);
});

test('P-302 全部完成时明确拒绝，而不是偷偷重跑一遍', () => {
  const plan = buildResumePlan(runWith([
    { id: 't1', status: 'COMPLETED' },
    { id: 't2', status: 'COMPLETED', dependencies: ['t1'] },
  ]));
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'nothing_to_resume');
  assert.equal(plan.tasks.length, 0);
});

test('P-302 没有任务图时不能按任务续跑', () => {
  const plan = buildResumePlan({ id: 'run_x', steps: [] });
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'no_graph');
});

test('P-302 依赖一个不存在的任务时停下来报清楚', () => {
  const plan = buildResumePlan(runWith([
    { id: 't1', status: 'PENDING', dependencies: ['ghost'] },
  ]));
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'missing_dependency');
  assert.match(plan.problems[0].detail, /ghost/);
});

test('P-302 未完成任务之间成环时拒绝，并指出环上有谁', () => {
  const plan = buildResumePlan(runWith([
    { id: 'a', status: 'PENDING', dependencies: ['b'] },
    { id: 'b', status: 'PENDING', dependencies: ['a'] },
  ]));
  assert.equal(plan.ok, false);
  const cycle = plan.problems.find((item) => item.kind === 'cycle');
  assert.ok(cycle, '必须报出循环依赖');
  assert.deepEqual([...cycle.taskIds].sort(), ['a', 'b']);
});

test('P-302 复核没过、等人工确认的任务不能被当成「已完成」复用', () => {
  const plan = buildResumePlan(runWith([
    { id: 't1', status: 'COMPLETED', needsHuman: true, artifacts: ['out/x.md'] },
    { id: 't2', status: 'PENDING' },
  ]));
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.completed, [], '待人工确认的产出不是可复用成果');
  assert.deepEqual(plan.tasks.map((item) => item.id), ['t1', 't2']);
  assert.equal(plan.tasks.find((item) => item.id === 't1').needsHuman, true);
});

test('P-302 复用的摘要优先取任务上的，缺失时回落到步骤输出', () => {
  const plan = buildResumePlan(runWith(
    [
      { id: 't1', status: 'COMPLETED', artifacts: ['a.md'] },
      { id: 't2', status: 'PENDING' },
    ],
    [{ id: 'stp_1', harnessId: 'a', taskId: 't1', output: '步骤里的结论' }],
  ));
  assert.equal(plan.completed[0].outputDigest, '步骤里的结论');
});

test('P-302 任务图被截断时拒绝，而不是假装「全部完成」', () => {
  const plan = buildResumePlan({
    id: 'run_truncated',
    graph: { tasks: [{ id: 't1', status: 'COMPLETED' }], truncated: 3 },
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'graph_truncated');
  assert.match(plan.problems[0].detail, /另外 3 个/);
});
