/**
 * 汇合节点（Join）的回归测试。
 *
 * 汇合是「多个上游什么时候才算齐」的声明：全部成功（all）、任一成功即可
 * （any）、还是够 N 个就行（quorum）。三层的失败方式不同，所以分开测：
 *
 * - schema：写歪的策略要被收敛成可解释的值，而不是静默变成 all；
 * - graph：ready 要按策略放行，**失败传播也必须按策略判断**——否则 any
 *   汇合在第一条分支失败时就被连带 BLOCKED，等于没有汇合；
 * - 编译：画布上的汇合节点要真的变成下游任务的 join 策略与依赖边；
 * - 画布：连线规则与本地自检要和服务端一致，别让人画完才发现保存被拒。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TASK_STATUS, normalizeGraph, normalizeTask } from '../src/task-graph/schema.js';
import { TaskGraph } from '../src/task-graph/graph.js';
import { evaluateCondition } from '../src/task-graph/condition.js';
import { compileWorkflowTasks, normalizeTemplate, validateTemplate } from '../src/workflows/schema.js';
import { KINDS, connect, nodesToTasks, nodesFromTemplate, validateDraft } from '../public/workflow-model.js';

const HARNESSES = ['workbuddy', 'dsh'];

/** 一份带汇合节点的模板（画布形状与服务端一致）。 */
function templateWith(joinMode, joinCount = 2) {
  return normalizeTemplate({
    name: '并行 + 汇合',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '方案 A', description: '写 A', dependencies: [] },
        { id: 'b', kind: 'agent', title: '方案 B', description: '写 B', dependencies: [] },
        {
          id: 'j',
          kind: 'join',
          title: '汇合',
          dependencies: ['a', 'b'],
          joinMode,
          joinCount,
        },
        { id: 'c', kind: 'agent', title: '收口', description: '汇总', dependencies: ['j'] },
      ],
    },
  });
}

/* ── schema：策略收敛 ───────────────────────────────────── */

test('Join 归一化：all 不落字段，any 固定 1，quorum 夹到 1..32', () => {
  assert.equal(normalizeTask({ join: { mode: 'all' } }).join, null);
  assert.deepEqual(normalizeTask({ join: { mode: 'any', count: 9 } }).join, { mode: 'any', count: 1 });
  assert.deepEqual(normalizeTask({ join: { mode: 'quorum', count: 2.7 } }).join, {
    mode: 'quorum',
    count: 2,
  });
  assert.deepEqual(normalizeTask({ join: { mode: 'quorum', count: 0 } }).join, { mode: 'quorum', count: 1 });
  assert.deepEqual(normalizeTask({ join: { mode: 'quorum', count: 99 } }).join, {
    mode: 'quorum',
    count: 32,
  });
  // 不认识的写法一律当 all：宁可退回「都等齐」，也不要凭猜放行。
  assert.equal(normalizeTask({ join: { mode: 'some' } }).join, null);
  assert.equal(normalizeTask({}).join, null);
});

/* ── graph：就绪判定 ───────────────────────────────────── */

function joinGraph(mode, count) {
  return new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        { id: 'c', description: 'C' },
        { id: 'd', description: '汇合后收口', dependencies: ['a', 'b', 'c'], join: { mode, count } },
      ],
    }),
  );
}

test('Join all：三条分支都完成才放行（与旧行为一致）', () => {
  const graph = joinGraph('all', 1);
  graph.start('a');
  graph.complete('a', 'ok');
  graph.start('b');
  graph.complete('b', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    false,
  );
  graph.start('c');
  graph.complete('c', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    true,
  );
});

test('Join any：一条分支完成就放行，其余还在跑也不等', () => {
  const graph = joinGraph('any', 1);
  graph.start('a');
  graph.complete('a', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    true,
    'any 不该等其余分支',
  );
});

test('Join quorum：够数的瞬间放行，差一个就继续等', () => {
  const graph = joinGraph('quorum', 2);
  graph.start('a');
  graph.complete('a', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    false,
  );
  graph.start('b');
  graph.complete('b', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    true,
  );
});

/* ── graph：失败传播 ───────────────────────────────────── */

test('Join any：一条分支失败不连带阻断，最后一条也失败才阻断', () => {
  const graph = joinGraph('any', 1);
  const first = graph.fail('a', '挂了');
  assert.deepEqual(first, [], '另一条分支还活着，不该阻断汇合');
  assert.equal(graph.get('d').status, TASK_STATUS.PENDING);

  const second = graph.fail('b', '也挂了');
  // c 还在跑，仍有成功的可能，不能提前判死。
  assert.equal(graph.get('d').status, TASK_STATUS.PENDING);
  assert.deepEqual(second, []);

  const last = graph.fail('c', '全挂了');
  assert.deepEqual(last, ['d'], '三条都失败，汇合任务应被阻断');
  assert.equal(graph.get('d').status, TASK_STATUS.BLOCKED);
});

test('Join quorum：剩余分支不足以凑够数量时就阻断', () => {
  const graph = joinGraph('quorum', 2);
  assert.deepEqual(graph.fail('a', '挂了'), []);
  // 还剩 b、c 两条，最多凑 2 个，仍有可能。
  assert.equal(graph.get('d').status, TASK_STATUS.PENDING);
  // b 再失败：只剩 c 一条，最多成功 1 个 < 2。
  assert.deepEqual(graph.fail('b', '挂了'), ['d']);
  assert.equal(graph.get('d').status, TASK_STATUS.BLOCKED);
});

test('Join any：跳过的分支不算「成功」', () => {
  const graph = joinGraph('any', 1);
  graph.start('a');
  // 条件不成立被跳过：状态是 COMPLETED，但它是 skipped。
  graph.complete('a', '');
  graph.get('a').skipped = true;
  assert.equal(
    graph.ready().some((task) => task.id === 'd'),
    false,
    '跳过的分支不该满足 any',
  );
});

test('快照保留 join：落盘/推送丢了它，续跑就变成「都等齐」', () => {
  const graph = joinGraph('quorum', 2);
  const snapshot = graph.snapshot();
  const d = snapshot.tasks.find((task) => task.id === 'd');
  assert.deepEqual(d.join, { mode: 'quorum', count: 2 });
  const plain = snapshot.tasks.find((task) => task.id === 'a');
  assert.equal(plain.join, null);
});

/* ── 编译：设计图 → 执行图 ─────────────────────────────── */

test('编译 join：下游拿到全部分支依赖与汇合策略', () => {
  const { tasks, nodeMap } = compileWorkflowTasks(templateWith('any').graph.tasks);
  const c = tasks.find((task) => task.id === 'c');
  assert.deepEqual([...c.dependencies].sort(), ['a', 'b']);
  assert.deepEqual(c.join, { mode: 'any', count: 1 });
  // 汇合节点本身不产生任务，映射到它牵起来的分支，画布据此显示聚合状态。
  assert.deepEqual([...nodeMap.j].sort(), ['a', 'b']);
  assert.equal(
    tasks.some((task) => task.id === 'j'),
    false,
  );
});

test('编译 join：all 不带策略字段，行为与普通依赖一致', () => {
  const { tasks } = compileWorkflowTasks(templateWith('all').graph.tasks);
  const c = tasks.find((task) => task.id === 'c');
  assert.equal(c.join, null);
  assert.deepEqual([...c.dependencies].sort(), ['a', 'b']);
});

/* ── 校验 ─────────────────────────────────────────────── */

test('校验 join：少于两个上游、数量超额都要拒绝', () => {
  const one = templateWith('any');
  one.graph.tasks = one.graph.tasks.filter((node) => node.id !== 'b');
  one.graph.tasks.find((node) => node.id === 'j').dependencies = ['a'];
  const oneVerdict = validateTemplate(one, { harnessIds: HARNESSES });
  assert.equal(oneVerdict.ok, false);
  assert.match(oneVerdict.problems.join('；'), /汇合/);

  const over = templateWith('quorum', 3);
  const overVerdict = validateTemplate(over, { harnessIds: HARNESSES });
  assert.equal(overVerdict.ok, false);
  assert.match(overVerdict.problems.join('；'), /汇合.*3|3.*汇合/);

  const valid = templateWith('quorum', 2);
  assert.equal(validateTemplate(valid, { harnessIds: HARNESSES }).ok, true);
});

/* ── 画布模型 ─────────────────────────────────────────── */

test('画布：join 节点带策略字段往返，不丢配置', () => {
  assert.ok(KINDS.join, '画布应认识汇合节点');
  const nodes = nodesFromTemplate(templateWith('quorum', 2));
  const join = nodes.find((node) => node.kind === 'join');
  assert.equal(join.joinMode, 'quorum');
  assert.equal(join.joinCount, 2);

  const tasks = nodesToTasks(nodes);
  const saved = tasks.find((task) => task.kind === 'join');
  assert.equal(saved.joinMode, 'quorum');
  assert.equal(saved.joinCount, 2);
});

test('画布：汇合节点的出口只接任务，也不能连回自己的上游', () => {
  const nodes = nodesFromTemplate(templateWith('any'));
  const fresh = {
    id: 'z',
    kind: 'agent',
    title: '新任务',
    description: '收口之后再做一步',
    dependencies: [],
    requires: [],
    expectedOutput: [],
    inputArtifacts: [],
    retryPolicy: { maxAttempts: 2, fallbackHarness: null },
    reviewPolicy: { maxRevisions: 1 },
    when: null,
    branch: null,
    files: [],
    condition: null,
    joinMode: null,
    joinCount: 0,
    position: null,
  };
  const toAgent = connect([...nodes, fresh], 'j', 'z', {});
  assert.equal(toAgent.ok, true, '汇合 → 任务应允许');

  // 连回自己牵起来的分支就是成环：j 依赖 a，a 再依赖 j。
  const toBranch = connect(nodes, 'j', 'a', {});
  assert.equal(toBranch.ok, false);
  assert.match(toBranch.error, /成环|已经存在/);
});

test('画布自检：汇合只有一个上游或数量超过上游数会报出来', () => {
  const nodes = nodesFromTemplate(templateWith('quorum', 2));
  const join = nodes.find((node) => node.kind === 'join');
  join.dependencies = ['a'];
  join.joinCount = 2;
  const problems = validateDraft(nodes);
  assert.ok(
    problems.some((item) => /汇合/.test(item.message)),
    '应提示汇合配置有问题',
  );
});

/* ── 持久化与续跑 ─────────────────────────────────────── */

test('汇合策略过一遍磁盘：运行图与设计图都不能丢', async () => {
  const { default: fs } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/store.js');

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-join-')));
  try {
    const file = path.join(dir, 'runs.json');
    const store = new Store(file);
    const run = store.createRun({
      prompt: '并行后再汇合',
      mode: 'lead',
      cwd: dir,
      harnessIds: ['a'],
      graph: {
        tasks: [
          { id: 'a', title: 'A', status: 'PENDING' },
          { id: 'b', title: 'B', status: 'PENDING' },
          {
            id: 'c',
            title: '收口',
            status: 'PENDING',
            dependencies: ['a', 'b'],
            join: { mode: 'quorum', count: 2 },
          },
        ],
      },
      design: {
        tasks: [
          { id: 'a', kind: 'agent', title: 'A' },
          { id: 'b', kind: 'agent', title: 'B' },
          {
            id: 'j',
            kind: 'join',
            title: '汇合',
            dependencies: ['a', 'b'],
            joinMode: 'quorum',
            joinCount: 2,
          },
          { id: 'c', kind: 'agent', title: '收口', dependencies: ['j'] },
        ],
      },
    });
    store.persist();

    const reloaded = new Store(file).get(run.id);
    assert.deepEqual(
      reloaded.graph.tasks.find((task) => task.id === 'c').join,
      { mode: 'quorum', count: 2 },
      '运行图丢了 join，续跑会退回「都等齐」',
    );
    const designJoin = reloaded.design.tasks.find((task) => task.kind === 'join');
    assert.equal(designJoin.joinMode, 'quorum', '设计图丢了策略，再打开画布会显示成 all');
    assert.equal(designJoin.joinCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('续跑带出的 done：any 汇合不必把已满足的条件重新等一遍', () => {
  // 上一张图里 a 成功、b 失败；续跑时 a 变成材料，b 要重跑。
  const byTask = (join) =>
    new TaskGraph(
      normalizeGraph({
        tasks: [
          { id: 'b', description: '重跑 B' },
          { id: 'c', description: '收口', dependencies: ['b'], join },
        ],
      }),
    );

  const carried = byTask({ mode: 'any', count: 1, done: 1 });
  assert.equal(
    carried.ready().some((task) => task.id === 'c'),
    true,
    'any 已经满足过，应立即开跑',
  );

  const lost = byTask({ mode: 'any', count: 1 });
  assert.equal(
    lost.ready().some((task) => task.id === 'c'),
    false,
    '丢了 done 就会重新等 b',
  );

  // quorum 3：已成功 1 个，剩两条都得成功，不能因为依赖变少就放宽。
  const quorum = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'b', description: 'B' },
        { id: 'd', description: 'D' },
        {
          id: 'e',
          description: '收口',
          dependencies: ['b', 'd'],
          join: { mode: 'quorum', count: 3, done: 1 },
        },
      ],
    }),
  );
  quorum.start('b');
  quorum.complete('b', 'ok');
  assert.equal(
    quorum.ready().some((task) => task.id === 'e'),
    false,
  );
  quorum.start('d');
  quorum.complete('d', 'ok');
  assert.equal(
    quorum.ready().some((task) => task.id === 'e'),
    true,
  );
});

test('done 随快照落盘：1 不会变成 0', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'b', description: 'B' },
        { id: 'c', description: 'C', dependencies: ['b'], join: { mode: 'any', count: 1, done: 1 } },
      ],
    }),
  );
  assert.deepEqual(graph.snapshot().tasks.find((task) => task.id === 'c').join, {
    mode: 'any',
    count: 1,
    done: 1,
  });
});

/* ── 复审补充：汇合开跑后的失败传播与「全跳过」 ─────────── */

/** a、b 两条分支汇合进 j，j 之后再接 c：专门测「汇合下游」的传播。 */
function joinedChain() {
  return new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        { id: 'j', description: '汇合', dependencies: ['a', 'b'], join: { mode: 'any', count: 1 } },
        { id: 'c', description: '收口', dependencies: ['j'] },
      ],
    }),
  );
}

test('Join any：汇合已经开跑后另一条分支失败，不能阻断它的下游', () => {
  const graph = joinedChain();
  graph.start('a');
  graph.complete('a', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'j'),
    true,
  );
  graph.start('j');

  // 这正是 any 汇合的常态：第一条分支成功后汇合就开跑，其余分支还在飞。
  // 它们随后失败时，汇合本身的结果还没定，下游不能提前被判死。
  assert.deepEqual(graph.fail('b', '另一条分支挂了'), []);
  assert.equal(graph.get('j').status, TASK_STATUS.RUNNING);
  assert.equal(graph.get('c').status, TASK_STATUS.PENDING, '汇合的下游不该被连带 BLOCKED');

  graph.complete('j', 'ok');
  assert.equal(
    graph.ready().some((task) => task.id === 'c'),
    true,
    '汇合完成后下游照常放行',
  );
});

test('Join any：汇合已经完成、另一条分支随后失败，不能把下游标成阻断', () => {
  const graph = joinedChain();
  graph.start('a');
  graph.complete('a', 'ok');
  graph.start('j');
  graph.complete('j', 'ok');

  // 并发窗口里下游还没被调度（PENDING），这时另一条分支才失败。
  // 已完成的汇合是「成功节点」，失败传播必须在这里停住——继续往下走会把
  // 一条已经拿到成果的链路标成 BLOCKED，用户看到的是「跑完了但下游没跑」。
  assert.deepEqual(graph.fail('b', '迟到的失败'), []);
  assert.equal(graph.get('j').status, TASK_STATUS.COMPLETED, '已成功的汇合是传播屏障');
  assert.equal(graph.get('c').status, TASK_STATUS.PENDING, '已完成汇合的下游不该被连带 BLOCKED');
  assert.equal(
    graph.ready().some((task) => task.id === 'c'),
    true,
    '下游仍然可以照常执行',
  );
});

test('Join any：一支被跳过、另一支失败，凑不出成功就阻断下游', () => {
  const graph = joinedChain();
  graph.start('a');
  graph.complete('a', '');
  // 条件分支被跳过：它「完成」了，但不算一次成功。
  graph.get('a').skipped = true;
  assert.deepEqual(graph.fail('b', '另一支挂了'), ['j', 'c']);
  assert.equal(graph.get('j').status, TASK_STATUS.BLOCKED);
  assert.equal(graph.get('c').status, TASK_STATUS.BLOCKED);
});

test('Join quorum：跳过 + 失败让成功数不够时，汇合与下游一起阻断', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        { id: 'd', description: 'D' },
        {
          id: 'j',
          description: '汇合',
          dependencies: ['a', 'b', 'd'],
          join: { mode: 'quorum', count: 2 },
        },
        { id: 'c', description: '收口', dependencies: ['j'] },
      ],
    }),
  );
  graph.start('a');
  graph.complete('a', 'ok');
  graph.start('b');
  graph.complete('b', '');
  graph.get('b').skipped = true;
  // 2/3：a 成功、b 跳过、d 失败 → 只有 1 个成功，凑不够。
  assert.deepEqual(graph.fail('d', '挂了'), ['j', 'c']);
  assert.equal(graph.get('j').status, TASK_STATUS.BLOCKED);
});

test('续跑 done：已完成的分支数够数时，剩余分支失败不该把汇合判死', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'b', description: 'B' },
        {
          id: 'j',
          description: '汇合',
          dependencies: ['b'],
          join: { mode: 'any', count: 1, done: 1 },
        },
        { id: 'c', description: '收口', dependencies: ['j'] },
      ],
    }),
  );
  // 上一张图里已经有一条分支成功（done=1），这次只剩 b；b 挂了也不影响
  // 「any 已经满足」这个事实——把汇合判死等于让续跑白丢上一轮成果。
  assert.deepEqual(graph.fail('b', '挂了'), []);
  assert.equal(graph.get('j').status, TASK_STATUS.PENDING);
  assert.equal(graph.get('c').status, TASK_STATUS.PENDING);
  assert.equal(
    graph.ready().some((task) => task.id === 'j'),
    true,
    'done 已满足 any，汇合照常可开跑',
  );
});

test('Join 带 when：够数之后仍要过条件，条件不成立就跳过', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        {
          id: 'j',
          description: '汇合',
          dependencies: ['a', 'b'],
          join: { mode: 'any', count: 1 },
          when: { ref: 'a', op: 'contains', value: '复核通过' },
        },
        { id: 'c', description: '收口', dependencies: ['j'] },
      ],
    }),
  );
  graph.start('a');
  graph.complete('a', { output: '复核通过' });
  const get = (id) => graph.get(id);
  // 汇合策略只决定「什么时候开跑」；开跑前还要过 when，两件事不能互相顶替。
  assert.equal(evaluateCondition(graph.get('j'), get, new Set()).action, 'run');

  graph.get('a').output = '复核未通过';
  assert.equal(evaluateCondition(graph.get('j'), get, new Set()).action, 'skip');
});

test('Join 之后的复核失败：只阻断自己的下游，不回卷已完成的汇合', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        { id: 'j', description: '汇合', dependencies: ['a', 'b'], join: { mode: 'any', count: 1 } },
        { id: 'c', description: '收口', dependencies: ['j'] },
        { id: 'd', description: '收口之后', dependencies: ['c'] },
      ],
    }),
  );
  graph.start('a');
  graph.complete('a', 'ok');
  graph.start('j');
  graph.complete('j', 'ok');
  graph.start('c');
  graph.get('c').needsHuman = true;
  // 复核改了几版仍不通过：这是「需要人工处理」的失败，不是上游传播。
  assert.deepEqual(graph.fail('c', '复核未通过'), ['d']);
  assert.equal(graph.get('j').status, TASK_STATUS.COMPLETED, '已完成的汇合不能被下游失败回卷');
  assert.equal(graph.get('d').status, TASK_STATUS.BLOCKED);
  assert.equal(graph.get('c').needsHuman, true, '人工处理标记要保留');
});

test('Join 嵌套：内层汇合完成后再接外层汇合，分支迟到失败不会穿透两层', () => {
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        { id: 'a', description: 'A' },
        { id: 'b', description: 'B' },
        { id: 'j1', description: '内层汇合', dependencies: ['a', 'b'], join: { mode: 'any', count: 1 } },
        { id: 'c', description: '内层收口', dependencies: ['j1'] },
        { id: 'd', description: 'D' },
        { id: 'j2', description: '外层汇合', dependencies: ['c', 'd'], join: { mode: 'any', count: 1 } },
        { id: 'e', description: '外层收口', dependencies: ['j2'] },
      ],
    }),
  );
  graph.start('a');
  graph.complete('a', 'ok');
  graph.start('j1');
  graph.complete('j1', 'ok');
  graph.start('c');
  graph.complete('c', 'ok');

  // b 迟到失败：内层已成功，不该穿透到 c；外层已有一条成功，也不该判死。
  assert.deepEqual(graph.fail('b', '迟到'), []);
  assert.equal(graph.get('j1').status, TASK_STATUS.COMPLETED);
  assert.equal(graph.get('c').status, TASK_STATUS.COMPLETED);
  assert.equal(graph.get('j2').status, TASK_STATUS.PENDING);
  // d 也失败：外层仍有 c 成功，e 照常可跑。
  assert.deepEqual(graph.fail('d', '也挂了'), []);
  assert.equal(graph.get('e').status, TASK_STATUS.PENDING);
  assert.equal(
    graph.ready().some((task) => task.id === 'j2'),
    true,
  );
});

test('Join any：上游全部被跳过时放行进调度，交给条件求值标成跳过', () => {
  const graph = joinedChain();
  for (const id of ['a', 'b']) {
    graph.start(id);
    graph.complete(id, '');
    graph.get(id).skipped = true;
  }
  // 跳过不算成功，所以汇合不能被「满足」；但也不能永远 PENDING——
  // 收尾时它会被当成「依赖无法满足」取消，一次「两支都没走到」的流程
  // 会变成整次运行失败。放它过去，condition.js 会按「上游被跳过」跳过它。
  assert.equal(
    graph.ready().some((task) => task.id === 'j'),
    true,
  );
});

test('校验 join：任务同时依赖汇合与其它执行节点要拒绝', () => {
  const template = normalizeTemplate({
    name: '混着连',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: 'a' },
        { id: 'b', kind: 'agent', title: 'B', description: 'b' },
        { id: 'd', kind: 'agent', title: 'D', description: 'd' },
        { id: 'j', kind: 'join', title: '汇合', dependencies: ['a', 'b'], joinMode: 'any' },
        { id: 'c', kind: 'agent', title: 'C', description: 'c', dependencies: ['j', 'd'] },
      ],
    },
  });
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false, '汇合策略作用在整个依赖集合上，混连没有唯一解');
  assert.match(verdict.problems.join('；'), /汇合/);

  // 画布自检给同一结论，别让人画完才在保存时被拒。
  const nodes = nodesFromTemplate(template);
  assert.ok(validateDraft(nodes).some((item) => /汇合/.test(item.message)));
});

/* ── 复审补充：同一条件两侧的合流 ───────────────────────── */

/** if/else 两支 + 汇合 + 收口：最典型的「分支汇合」画法。 */
function ifElseTemplate(joinMode = 'any') {
  return normalizeTemplate({
    name: 'if/else 合流',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: '做 A' },
        {
          id: 'c1',
          kind: 'condition',
          title: '条件',
          condition: { op: 'contains', value: 'PASS' },
          dependencies: ['a'],
        },
        {
          id: 'b',
          kind: 'agent',
          title: 'B',
          description: '成立时',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
        {
          id: 'd',
          kind: 'agent',
          title: 'D',
          description: '不成立时',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: false },
        },
        { id: 'j', kind: 'join', title: '合流', dependencies: ['b', 'd'], joinMode },
        { id: 'e', kind: 'agent', title: '继续', description: '汇总', dependencies: ['j'] },
      ],
    },
  });
}

test('Join 可以合并同一条件的两侧：任务直接等两侧仍被拒，插了汇合节点就放行', () => {
  const direct = ifElseTemplate('any');
  // 把汇合节点去掉、让 e 直接依赖两侧：普通任务仍然拒绝。
  direct.graph.tasks = direct.graph.tasks.filter((node) => node.kind !== 'join');
  direct.graph.tasks.find((node) => node.id === 'e').dependencies = ['b', 'd'];
  const rejected = validateTemplate(direct, { harnessIds: HARNESSES });
  assert.equal(rejected.ok, false);

  const merged = ifElseTemplate('any');
  const verdict = validateTemplate(merged, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, true, verdict.problems?.join('；'));
  const { tasks } = compileWorkflowTasks(merged.graph.tasks);
  const e = tasks.find((task) => task.id === 'e');
  assert.deepEqual([...e.dependencies].sort(), ['b', 'd']);
  assert.deepEqual(e.join, { mode: 'any', count: 1 });
});

test('Join any：一支成功、另一支被跳过时照常开始；一支没成功才跳过', () => {
  const completed = (id) => ({ id, status: 'COMPLETED', skipped: false });
  const skippedTask = (id) => ({ id, status: 'COMPLETED', skipped: true });
  const byId = new Map([
    ['b', completed('b')],
    ['d', skippedTask('d')],
  ]);
  const task = { id: 'e', dependencies: ['b', 'd'], join: { mode: 'any', count: 1 } };
  // 旧规则「任一上游被跳过就整条跳过」会把 if/else 的合流永远掐掉。
  assert.equal(evaluateCondition(task, (id) => byId.get(id), new Set(['d'])).action, 'run');

  const nothing = new Map([
    ['b', skippedTask('b')],
    ['d', skippedTask('d')],
  ]);
  assert.equal(
    evaluateCondition(task, (id) => nothing.get(id), new Set(['b', 'd'])).action,
    'skip',
    '两条都没成功：合流没有可开始的理由',
  );
});

test('Join quorum：被跳过的分支不算成功，凑不够就开始不了', () => {
  const byId = new Map([
    ['b', { id: 'b', status: 'COMPLETED', skipped: false }],
    ['d', { id: 'd', status: 'COMPLETED', skipped: true }],
  ]);
  const task = { id: 'e', dependencies: ['b', 'd'], join: { mode: 'quorum', count: 2 } };
  assert.equal(evaluateCondition(task, (id) => byId.get(id), new Set(['d'])).action, 'skip');
});
