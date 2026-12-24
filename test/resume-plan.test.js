/**
 * P-302：续跑计划。
 *
 * 这一组测试盯的是判断，不是执行：
 * 哪些任务可以复用、哪些必须重跑、依赖怎么从「边」变成「材料」、
 * 什么情况下必须停下来而不是硬跑。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildResumePlan,
  describeResume,
  planResumeWithCheck,
  verifyResumeArtifacts,
} from '../src/task-graph/resume.js';

function runWith(tasks, steps = []) {
  return { id: 'run_parent0001', graph: { tasks }, steps };
}

test('P-302 已完成的任务被复用，未完成的排在依赖之后', () => {
  const plan = buildResumePlan(
    runWith([
      {
        id: 't1',
        title: '读需求',
        status: 'COMPLETED',
        artifacts: ['docs/req.md'],
        outputDigest: '需求已梳理',
      },
      { id: 't2', title: '写实现', status: 'FAILED', dependencies: ['t1'], error: '执行超时' },
      { id: 't3', title: '补测试', status: 'PENDING', dependencies: ['t2'] },
    ]),
  );

  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.completed.map((item) => item.id),
    ['t1'],
  );
  assert.deepEqual(
    plan.tasks.map((item) => item.id),
    ['t2', 't3'],
  );

  const t2 = plan.tasks.find((item) => item.id === 't2');
  assert.deepEqual(t2.dependencies, [], '对已完成任务的依赖要断开');
  assert.deepEqual(
    t2.seeded.map((item) => item.taskId),
    ['t1'],
    '改成材料引用',
  );
  assert.deepEqual(t2.seeded[0].artifacts, ['docs/req.md']);
  assert.equal(t2.previousError, '执行超时', '上次失败原因要带过来');

  const t3 = plan.tasks.find((item) => item.id === 't3');
  assert.deepEqual(t3.dependencies, ['t2'], '未完成任务之间的依赖要保留');
  assert.deepEqual(plan.artifacts, ['docs/req.md']);
  assert.match(describeResume(plan), /复用 1 个已完成任务/);
});

test('P-302 全部完成时明确拒绝，而不是偷偷重跑一遍', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 't1', status: 'COMPLETED' },
      { id: 't2', status: 'COMPLETED', dependencies: ['t1'] },
    ]),
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'nothing_to_resume');
  assert.equal(plan.tasks.length, 0);
});

test('P-302 没有任务图时不能按任务续跑', () => {
  const plan = buildResumePlan({ id: 'run_x', steps: [] });
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'no_graph');
  assert.deepEqual(plan.problems[0].params, {});
});

test('P-302 依赖一个不存在的任务时停下来报清楚', () => {
  const plan = buildResumePlan(runWith([{ id: 't1', status: 'PENDING', dependencies: ['ghost'] }]));
  assert.equal(plan.ok, false);
  assert.equal(plan.problems[0].kind, 'missing_dependency');
  assert.match(plan.problems[0].detail, /ghost/);
  assert.deepEqual(plan.problems[0].params, { taskId: 't1', dep: 'ghost' });
});

test('P-302 未完成任务之间成环时拒绝，并指出环上有谁', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'PENDING', dependencies: ['b'] },
      { id: 'b', status: 'PENDING', dependencies: ['a'] },
    ]),
  );
  assert.equal(plan.ok, false);
  const cycle = plan.problems.find((item) => item.kind === 'cycle');
  assert.ok(cycle, '必须报出循环依赖');
  assert.deepEqual([...cycle.taskIds].sort(), ['a', 'b']);
});

test('P-302 复核没过、等人工确认的任务不能被当成「已完成」复用', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 't1', status: 'COMPLETED', needsHuman: true, artifacts: ['out/x.md'] },
      { id: 't2', status: 'PENDING' },
    ]),
  );
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.completed, [], '待人工确认的产出不是可复用成果');
  assert.deepEqual(
    plan.tasks.map((item) => item.id),
    ['t1', 't2'],
  );
  assert.equal(plan.tasks.find((item) => item.id === 't1').needsHuman, true);
});

test('P-302 复用的摘要优先取任务上的，缺失时回落到步骤输出', () => {
  const plan = buildResumePlan(
    runWith(
      [
        { id: 't1', status: 'COMPLETED', artifacts: ['a.md'] },
        { id: 't2', status: 'PENDING' },
      ],
      [{ id: 'stp_1', harnessId: 'a', taskId: 't1', output: '步骤里的结论' }],
    ),
  );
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
  assert.deepEqual(plan.problems[0].params, { tasks: 1, truncated: 3 });
});

/* ── C02 / P-302：续跑之前先核对成果还在不在 ─────────────
 *
 * 只按历史记录判断「t1 已完成」是不够的：用户可能在两次运行之间删掉了
 * 产出文件。这时续跑会把一条已经不存在的路径当成材料交给下游任务，
 * 下游读不到东西又不会报错，最后得到一份「基于不存在材料」的结论。
 */

test('C02/P-302 核对成果：文件不存在要指名道姓，不能被当成可用材料', async () => {
  const plan = buildResumePlan(
    runWith([
      { id: 't1', status: 'COMPLETED', artifacts: ['out/a.md', 'out/b.md'] },
      { id: 't2', status: 'FAILED', dependencies: ['t1'] },
    ]),
  );
  assert.equal(plan.ok, true);

  // 注入存在性判断：只有 a.md 还在。
  const check = await verifyResumeArtifacts(plan, {
    cwd: '/work',
    exists: async (full) => full === path.resolve('/work', 'out/a.md'),
  });
  assert.equal(check.ok, false);
  assert.deepEqual(
    check.missing.map((item) => item.path),
    ['out/b.md'],
  );
  assert.equal(check.missing[0].taskId, 't1');
  assert.equal(check.checked, 2);
});

test('C02/P-302 只核对真正会被下游读取的材料，不看无关的已完成成果', async () => {
  // t1 已完成但没人依赖它，它的产出不该拦住这次续跑。
  const plan = buildResumePlan(
    runWith([
      { id: 't1', status: 'COMPLETED', artifacts: ['out/unused.md'] },
      { id: 't2', status: 'FAILED' },
    ]),
  );
  const check = await verifyResumeArtifacts(plan, {
    cwd: '/work',
    exists: async () => false,
  });
  assert.equal(check.checked, 0, '没有被任何待跑任务引用，就不该出现在核对清单里');
  assert.equal(check.ok, true);
});

test('C02/P-302 成果全部失效的已完成任务降级为「要重跑」，不是直接失败', async () => {
  const run = runWith([
    { id: 't1', status: 'COMPLETED', artifacts: ['out/a.md'] },
    { id: 't2', status: 'FAILED', dependencies: ['t1'] },
  ]);
  const outcome = await planResumeWithCheck(run, {
    cwd: '/work',
    exists: async () => false,
  });

  assert.deepEqual(outcome.demoted, ['t1'], '拿不到材料的已完成任务必须重新执行');
  assert.deepEqual(
    outcome.plan.tasks.map((item) => item.id),
    ['t1', 't2'],
  );
  const t2 = outcome.plan.tasks.find((item) => item.id === 't2');
  assert.deepEqual(t2.dependencies, ['t1'], '降级之后依赖边要恢复成真依赖');
  assert.deepEqual(t2.seeded, [], '不能再把不存在的文件当材料塞给下游');
  assert.equal(outcome.missing.length, 1);
});

test('C02/P-302 部分文件缺失时不降级任务，但缺失清单要带出去让调用方交代', async () => {
  const run = runWith([
    { id: 't1', status: 'COMPLETED', artifacts: ['out/a.md', 'out/b.md'] },
    { id: 't2', status: 'FAILED', dependencies: ['t1'] },
  ]);
  const outcome = await planResumeWithCheck(run, {
    cwd: '/work',
    exists: async (full) => full === path.resolve('/work', 'out/a.md'),
  });
  assert.deepEqual(outcome.demoted, []);
  assert.deepEqual(outcome.plan.tasks.find((item) => item.id === 't2').seeded[0].artifacts, ['out/a.md']);
  assert.deepEqual(
    outcome.missing.map((item) => item.path),
    ['out/b.md'],
  );
});

test('C02/P-302 复核：指向别处的符号链接不算可用材料', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const real = path.join(dir, 'real.md');
  fs.writeFileSync(real, '# 内容');
  const link = path.join(dir, 'link.md');
  try {
    fs.symlinkSync(real, link);
  } catch {
    t.skip('当前环境不允许创建文件符号链接（Windows 需要提权）');
    return;
  }

  const plan = buildResumePlan(
    runWith([
      { id: 't1', status: 'COMPLETED', artifacts: ['link.md'] },
      { id: 't2', status: 'FAILED', dependencies: ['t1'] },
    ]),
  );
  const check = await verifyResumeArtifacts(plan, { cwd: dir });
  assert.deepEqual(
    check.missing.map((item) => item.path),
    ['link.md'],
    'lstat 判链接：不能因为目标暂时存在就当成可复用材料',
  );
});

test('P-302 汇合策略随续跑图保留：any 不会退化成「都等齐」', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'FAILED', error: '分支挂了' },
      { id: 'b', status: 'PENDING' },
      {
        id: 'c',
        status: 'PENDING',
        dependencies: ['a', 'b'],
        join: { mode: 'any', count: 1 },
      },
    ]),
  );
  assert.equal(plan.ok, true);
  const c = plan.tasks.find((item) => item.id === 'c');
  assert.deepEqual(c.dependencies, ['a', 'b'], '两条分支都没完成，依赖都要留下');
  assert.deepEqual(c.join, { mode: 'any', count: 1 }, '策略丢了，续跑就变成等所有分支');
});

test('P-302 已完成的汇合分支转成材料，策略仍保留', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'COMPLETED', artifacts: ['out/a.md'] },
      { id: 'b', status: 'FAILED', error: '超时' },
      {
        id: 'c',
        status: 'PENDING',
        dependencies: ['a', 'b'],
        join: { mode: 'quorum', count: 2 },
      },
    ]),
  );
  const c = plan.tasks.find((item) => item.id === 'c');
  assert.deepEqual(c.dependencies, ['b']);
  // 已完成的 a 变成材料、不再是依赖边；带走 done，否则 quorum 会重新等。
  assert.deepEqual(c.join, { mode: 'quorum', count: 2, done: 1 });
});

test('P-302 any 汇合：已完成的分支带成 done，续跑后立刻可以开跑', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'COMPLETED', artifacts: ['out/a.md'] },
      { id: 'b', status: 'FAILED', error: '超时' },
      {
        id: 'c',
        status: 'PENDING',
        dependencies: ['a', 'b'],
        join: { mode: 'any', count: 1 },
      },
    ]),
  );
  const c = plan.tasks.find((item) => item.id === 'c');
  assert.deepEqual(c.join, { mode: 'any', count: 1, done: 1 });
  assert.deepEqual(c.dependencies, ['b']);
});

test('P-302 续跑的续跑：join.done 与前一张图的成功数累加，不把更早的成功丢掉', () => {
  // 上一张续跑图里已经带了 done:1（更早那代成功的分支），这次 a 又完成。
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'COMPLETED', artifacts: ['out/a.md'] },
      { id: 'b', status: 'FAILED', error: '又超时' },
      {
        id: 'c',
        status: 'PENDING',
        dependencies: ['a', 'b'],
        join: { mode: 'quorum', count: 3, done: 1 },
      },
    ]),
  );
  const c = plan.tasks.find((item) => item.id === 'c');
  assert.deepEqual(
    c.join,
    { mode: 'quorum', count: 3, done: 2 },
    '只写 seeded.length 会让多级续跑退回 done:1，重新等已经成功过的分支',
  );
});

test('P-302 多级续跑 done 不会超过目标数量', () => {
  const plan = buildResumePlan(
    runWith([
      { id: 'a', status: 'COMPLETED', artifacts: [] },
      {
        id: 'c',
        status: 'PENDING',
        dependencies: ['a'],
        join: { mode: 'quorum', count: 1, done: 5 },
      },
    ]),
  );
  const c = plan.tasks.find((item) => item.id === 'c');
  assert.equal(c.join.done, 1, 'done 夹在 count 上，不会因为历史脏数据放大');
});
