import test from 'node:test';
import assert from 'node:assert/strict';

import {
  autoLayout,
  connect,
  createNode,
  disconnect,
  ensurePositions,
  nextNodeId,
  nodesFromTemplate,
  nodesToTasks,
  removeNodes,
  validateDraft,
} from '../public/workflow-model.js';

function node(kind, id, extra = {}) {
  return { ...createNode(kind, { x: 0, y: 0 }), id, title: id, ...extra };
}

test('A-404 画布模型：节点与模板互转不丢字段', () => {
  const template = {
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '实现',
          description: '做点什么',
          assignedHarness: 'workbuddy',
          dependencies: ['i1'],
          position: { x: 120, y: 40 },
          retryPolicy: { maxAttempts: 3, fallbackHarness: 'dsh' },
          reviewPolicy: { maxRevisions: 2 },
          expectedOutput: ['a.md'],
        },
        {
          id: 'i1',
          kind: 'input',
          title: '输入',
          files: ['spec.md'],
          dependencies: [],
        },
      ],
    },
  };
  const nodes = nodesFromTemplate(template);
  assert.equal(nodes[0].retryPolicy.maxAttempts, 3);
  assert.deepEqual(nodes[0].position, { x: 120, y: 40 });
  const tasks = nodesToTasks(nodes);
  assert.equal(tasks[1].kind, 'input');
  assert.deepEqual(tasks[1].files, ['spec.md']);
  assert.deepEqual(tasks[0].dependencies, ['i1']);
  assert.equal(tasks[0].reviewPolicy.maxRevisions, 2);
});

test('A-404 画布模型：连线的方向、重复、成环与分支都被拦住', () => {
  const a = node('agent', 'a');
  const b = node('agent', 'b');
  const input = node('input', 'i', { files: ['x.md'] });
  const output = node('output', 'o', { files: ['y.md'] });
  const cond = node('condition', 'c', { condition: { op: 'contains', value: 'PASS' } });
  let nodes = [a, b, input, output, cond];

  assert.equal(connect(nodes, 'a', 'a').ok, false, '不能连自己');
  assert.equal(connect(nodes, 'o', 'b').ok, false, '产出节点没有出口');
  assert.equal(connect(nodes, 'a', 'i').ok, false, '输入节点没有入口');

  const first = connect(nodes, 'a', 'b');
  assert.equal(first.ok, true);
  nodes = first.nodes;
  assert.deepEqual(nodes.find((item) => item.id === 'b').dependencies, ['a']);
  assert.equal(connect(nodes, 'a', 'b').ok, false, '重复边');
  assert.equal(connect(nodes, 'b', 'a').ok, false, '成环');

  const branch = connect(nodes, 'c', 'b', { matches: false });
  assert.equal(branch.ok, true, '普通依赖之外可以再加一条条件分支');
  assert.deepEqual([...branch.nodes.find((item) => item.id === 'b').dependencies].sort(), ['a', 'c']);
  assert.deepEqual(branch.nodes.find((item) => item.id === 'b').branch, { ref: 'c', matches: false });

  // 同一节点不能同时属于两个条件分支。
  const second = node('condition', 'c2', { condition: { op: 'contains', value: 'X' } });
  const conflict = connect([...branch.nodes, second], 'c2', 'b');
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /条件分支/);
});

test('A-404 画布模型：删边清分支、删节点清引用', () => {
  const nodes = [
    node('agent', 'a', { description: '做' }),
    node('condition', 'c', { condition: { op: 'contains', value: 'PASS' } }),
    node('agent', 'b', { description: '做', dependencies: ['c'], branch: { ref: 'c', matches: true } }),
  ];
  const removedEdge = disconnect(nodes, 'c', 'b');
  assert.deepEqual(removedEdge.nodes.find((item) => item.id === 'b').dependencies, []);
  assert.equal(removedEdge.nodes.find((item) => item.id === 'b').branch, null);

  const removedNode = removeNodes(nodes, ['c']);
  assert.equal(removedNode.length, 2);
  assert.deepEqual(removedNode.find((item) => item.id === 'b').dependencies, []);
  assert.equal(removedNode.find((item) => item.id === 'b').branch, null);
});

test('A-404 画布模型：自动布局按依赖分层，已有坐标不被覆盖', () => {
  const nodes = [
    node('agent', 'a', { position: { x: 500, y: 500 } }),
    node('agent', 'b', { position: null, dependencies: ['a'] }),
    node('agent', 'c', { position: null, dependencies: ['b'] }),
  ];
  const laid = autoLayout(nodes);
  const byId = new Map(laid.map((item) => [item.id, item]));
  assert.ok(byId.get('b').position.x > byId.get('a').position.x);
  assert.ok(byId.get('c').position.x > byId.get('b').position.x);

  const filled = ensurePositions(nodes);
  assert.deepEqual(filled.find((item) => item.id === 'a').position, { x: 500, y: 500 });
  assert.ok(filled.find((item) => item.id === 'b').position);
});

test('A-404 画布模型：自检能报出缺说明、条件缺分支、成环与空画布', () => {
  assert.match(validateDraft([])[0].message, /画布是空的/);

  const noDescription = [node('agent', 'a', { title: '任务' })];
  assert.match(
    validateDraft(noDescription)
      .map((item) => item.message)
      .join('；'),
    /还没有写任务说明/,
  );

  const condition = [
    node('agent', 'a', { description: '做' }),
    node('condition', 'c', { dependencies: ['a'], condition: { op: 'contains', value: '' } }),
  ];
  const messages = validateDraft(condition)
    .map((item) => item.message)
    .join('；');
  assert.match(messages, /还没填要匹配的内容/);
  assert.match(messages, /还没有连出分支/);

  const cycle = [
    node('agent', 'a', { description: '做', dependencies: ['b'] }),
    node('agent', 'b', { description: '做', dependencies: ['a'] }),
  ];
  assert.match(
    validateDraft(cycle)
      .map((item) => item.message)
      .join('；'),
    /成环/,
  );
});

test('A-404 画布模型：新节点 id 不与已有冲突', () => {
  assert.equal(nextNodeId([]), 'n1');
  assert.equal(nextNodeId([{ id: 'n1' }, { id: 'n2' }]), 'n3');
  assert.equal(nextNodeId([{ id: 'n2' }]), 'n1');
});

test('A-404 连线：从另一个出口重连同一条件节点，是「换一侧」而不是报错', () => {
  const nodes = [
    { ...createNode('agent'), id: 'a', title: 'A', dependencies: [] },
    { ...createNode('condition'), id: 'c', title: '条件', dependencies: ['a'] },
    { ...createNode('agent'), id: 'b', title: 'B', dependencies: [] },
  ];
  const first = connect(nodes, 'c', 'b', { matches: true });
  assert.equal(first.ok, true);
  assert.deepEqual(first.nodes.find((n) => n.id === 'b').branch, { ref: 'c', matches: true });

  // 再从「不成立」出口连同一个目标：换侧，而不是「这条边已经存在」。
  const second = connect(first.nodes, 'c', 'b', { matches: false });
  assert.equal(second.ok, true);
  assert.deepEqual(second.nodes.find((n) => n.id === 'b').branch, { ref: 'c', matches: false });
  assert.deepEqual(second.nodes.find((n) => n.id === 'b').dependencies, ['c'], '依赖不重复');

  // 普通节点之间仍然不允许重复边。
  const dup = connect(second.nodes, 'a', 'c');
  assert.equal(dup.ok, false);
  assert.match(dup.error, /已经存在/);
});

test('A-406 画布：可安全重跑标记随保存/加载往返', () => {
  const node = { ...createNode('agent'), id: 'a', title: 'A', description: '做 A', recoverySafe: true };
  const tasks = nodesToTasks([node]);
  assert.equal(tasks[0].recoverySafe, true, '勾了就要写进模板');

  const back = nodesFromTemplate({ graph: { tasks } });
  assert.equal(back[0].recoverySafe, true, '读回来还要是勾上的');

  // 没勾的节点不写字段：默认值由服务端兜（false），不必每个模板都带一遍。
  const plain = nodesToTasks([{ ...createNode('agent'), id: 'b', title: 'B', description: 'x' }]);
  assert.equal('recoverySafe' in plain[0], false);
  assert.equal(nodesFromTemplate({ graph: { tasks: plain } })[0].recoverySafe, false);
});
