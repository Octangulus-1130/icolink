import test from 'node:test';
import assert from 'node:assert/strict';

import {
  availableModels,
  executorTargets,
  executorOp,
  removeNodeOp,
  roundsOp,
  consensusOp,
  reviewerOp,
  budgetOp,
  addTaskOp,
  addDiscussionOp,
  addParallelOp,
  addReviewOp,
  canAddReview,
  pickReviewTarget,
  flowTailIds,
} from '../public/app/plan-card-model.js';

const MODELS = [
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'dsh', name: 'DeepSeek Harness' },
];

function draft(tasks, budget = null) {
  return {
    id: 'drf_abcdef123456',
    defaults: { harnesses: ['workbuddy', 'dsh'], budget },
    graph: { tasks },
  };
}

test('F1 计划卡模型：可用模型列表按状态过滤并去重，缺失时回退草稿默认模型', () => {
  const list = availableModels(draft([]), [
    { id: 'workbuddy', name: 'WorkBuddy', detected: true },
    { id: 'old', name: 'Old', detected: false },
    { id: 'dsh', name: 'DeepSeek Harness', detected: true, probeOk: false },
    { id: 'dsh', name: 'DeepSeek Harness' },
  ]);
  assert.deepEqual(
    list.map((item) => [item.id, item.name]),
    [
      ['workbuddy', 'WorkBuddy'],
      ['dsh', 'DeepSeek Harness'],
    ],
  );
  // H2 自审：roster 名称若是内部小写 id，内建 Harness 仍显示统一显示名；自定义名保留。
  const names = availableModels(draft([]), [
    { id: 'workbuddy', name: 'workbuddy', detected: true },
    { id: 'dsh', name: 'dsh', detected: true },
    { id: 'custom_x', name: '我的自定义模型', detected: true },
  ]);
  assert.deepEqual(
    names.map((item) => [item.id, item.name]),
    [
      ['workbuddy', 'WorkBuddy'],
      ['dsh', 'DeepSeek Harness'],
      ['custom_x', '我的自定义模型'],
    ],
  );
  const fallback = availableModels(draft([]), []);
  assert.deepEqual(
    fallback.map((item) => item.id),
    ['workbuddy', 'dsh'],
  );
  assert.deepEqual(
    fallback.map((item) => item.name),
    ['WorkBuddy', 'DeepSeek Harness'],
  );
});

test('F1 计划卡模型：执行者目标覆盖普通节点、参与者和参数型执行者', () => {
  const agent = { id: 'a1', kind: 'agent', assignedHarness: 'workbuddy' };
  assert.deepEqual(executorTargets(agent), [
    { kind: 'field', field: 'assignedHarness', harnessId: 'workbuddy' },
  ]);
  const panel = {
    id: 'p1',
    kind: 'panel',
    params: {
      participants: [
        { harnessId: 'workbuddy', role: 'proposer' },
        { harnessId: 'dsh', role: 'red-team' },
      ],
    },
  };
  const targets = executorTargets(panel);
  assert.equal(targets.length, 2);
  assert.deepEqual(targets[0], { kind: 'participant', index: 0, harnessId: 'workbuddy' });
  assert.deepEqual(targets[1], { kind: 'participant', index: 1, harnessId: 'dsh' });
  assert.deepEqual(executorTargets({ id: 'r1', kind: 'review', params: { reviewerHarness: 'dsh' } }), [
    { kind: 'param', field: 'reviewerHarness', harnessId: 'dsh' },
  ]);
  assert.deepEqual(executorTargets({ id: 'g1', kind: 'aggregate', params: { synthesizerHarness: 'dsh' } }), [
    { kind: 'param', field: 'synthesizerHarness', harnessId: 'dsh' },
  ]);
  assert.deepEqual(executorTargets({ id: 'ap1', kind: 'approval' }), []);
  assert.deepEqual(executorTargets({ id: 'tr1', kind: 'transform' }), []);
  assert.deepEqual(executorTargets({ id: 'fo1', kind: 'fan-out' }), []);
});

test('F1 计划卡模型：改执行者生成结构化 op', () => {
  const agent = { id: 'a1', kind: 'agent', assignedHarness: 'workbuddy' };
  assert.deepEqual(executorOp(agent, executorTargets(agent)[0], 'dsh'), {
    op: 'updateNode',
    id: 'a1',
    patch: { assignedHarness: 'dsh' },
  });
  const panel = {
    id: 'p1',
    kind: 'panel',
    params: { participants: [{ harnessId: 'workbuddy' }, { harnessId: 'dsh' }] },
  };
  assert.deepEqual(executorOp(panel, executorTargets(panel)[1], 'workbuddy'), {
    op: 'updateParticipant',
    nodeId: 'p1',
    action: 'update',
    index: 1,
    participant: { harnessId: 'workbuddy' },
  });
  const review = { id: 'r1', kind: 'review', params: { reviewerHarness: 'dsh' } };
  assert.deepEqual(executorOp(review, executorTargets(review)[0], 'workbuddy'), {
    op: 'updateNode',
    id: 'r1',
    patch: { params: { reviewerHarness: 'workbuddy' } },
  });
  assert.equal(executorOp(agent, { kind: 'field', field: 'assignedHarness' }, ''), null);
});

test('F1 计划卡模型：轮数/共识/复核/预算 op 与边界校验', () => {
  const panel = {
    id: 'p1',
    kind: 'panel',
    params: {
      maxRounds: 2,
      participants: [{ harnessId: 'workbuddy' }, { harnessId: 'dsh' }],
      consensus: { strategy: 'all', quorum: 0, untilField: 'continue' },
    },
  };
  assert.deepEqual(roundsOp(panel, 4), {
    op: 'updateNode',
    id: 'p1',
    patch: { params: { maxRounds: 4 } },
  });
  assert.equal(roundsOp(panel, 0), null);
  assert.equal(roundsOp(panel, 6), null);
  assert.equal(roundsOp({ id: 'a1', kind: 'agent' }, 2), null);
  assert.deepEqual(roundsOp({ id: 'l1', kind: 'loop', params: { maxIterations: 2 } }, 3), {
    op: 'updateNode',
    id: 'l1',
    patch: { params: { maxIterations: 3 } },
  });
  assert.deepEqual(consensusOp(panel, 'quorum'), {
    op: 'updateNode',
    id: 'p1',
    patch: { params: { consensus: { strategy: 'quorum', quorum: 2, untilField: 'continue' } } },
  });
  assert.equal(consensusOp(panel, 'bogus'), null);

  const agent = { id: 'a1', kind: 'agent', assignedHarness: 'workbuddy', reviewer: null };
  assert.deepEqual(reviewerOp(agent, 'dsh'), {
    op: 'addReview',
    targetId: 'a1',
    reviewerHarness: 'dsh',
    maxRevisions: 1,
  });
  const reviewed = { ...agent, reviewer: 'dsh' };
  assert.deepEqual(reviewerOp(reviewed, 'dsh'), null);
  assert.deepEqual(reviewerOp(reviewed, ''), {
    op: 'updateNode',
    id: 'a1',
    patch: { reviewer: null },
  });

  const d = draft([], { policy: 'stop', limits: { maxTokens: 1000 } });
  assert.deepEqual(budgetOp(d, { maxTokens: 5000, policy: 'ask' }), {
    op: 'updateBudget',
    budget: { policy: 'ask', limits: { maxTokens: 5000 } },
  });
  assert.equal(budgetOp(d, { maxTokens: -1, policy: 'stop' }), null);
  assert.equal(budgetOp(d, { maxTokens: 1000, policy: 'stop' }), null);
});

test('F1 计划卡模型：删除/添加常用节点生成合法结构化 ops', () => {
  const baseTasks = [
    { id: 'm1_plan', kind: 'agent', title: '计划', assignedHarness: 'workbuddy', dependencies: [] },
    { id: 'm1_exec', kind: 'agent', title: '执行', assignedHarness: 'dsh', dependencies: ['m1_plan'] },
  ];
  const d = draft(baseTasks);
  assert.deepEqual(removeNodeOp(baseTasks[0]), { op: 'removeNode', id: 'm1_plan' });
  const taskOp = addTaskOp(d, MODELS);
  assert.equal(taskOp.op, 'addNode');
  assert.equal(taskOp.node.kind, 'agent');
  assert.equal(taskOp.node.assignedHarness, 'workbuddy');
  assert.ok(taskOp.node.title);
  assert.ok(taskOp.node.description);
  assert.deepEqual(taskOp.node.dependencies, ['m1_exec'], '新增步骤接在流程末端，不产生孤立节点');

  const reviewOp = addReviewOp(baseTasks[1], 'workbuddy');
  assert.deepEqual(reviewOp, {
    op: 'addReview',
    targetId: 'm1_exec',
    reviewerHarness: 'workbuddy',
    maxRevisions: 1,
  });
  assert.equal(pickReviewTarget([]), null);
  assert.equal(pickReviewTarget(baseTasks.slice(0, 1), []).id, 'm1_plan');
  const withReview = [
    ...baseTasks,
    { id: 'rv', kind: 'review', params: { targetId: 'm1_plan' }, dependencies: ['m1_plan'] },
  ];
  assert.equal(canAddReview(withReview, baseTasks[0]), false);
  assert.equal(pickReviewTarget(withReview, []).id, 'm1_exec');
  const covered = [
    { id: 'a1', kind: 'agent', assignedHarness: 'workbuddy' },
    { id: 'rv', kind: 'review', params: { targetId: 'a1' }, dependencies: ['a1'] },
  ];
  assert.equal(pickReviewTarget(covered, []), null);

  const discuss = addDiscussionOp(d, MODELS);
  assert.equal(discuss.op, 'addDiscussion');
  assert.equal(discuss.participants.length, 2);
  assert.equal(discuss.maxRounds, 2);
  assert.equal(discuss.consensus.strategy, 'all');
  assert.deepEqual(discuss.from, ['m1_exec']);
  assert.equal(addDiscussionOp(d, MODELS.slice(0, 1)), null);

  const parallel = addParallelOp(d, MODELS);
  assert.equal(parallel.op, 'addParallelGroup');
  assert.equal(parallel.participants.length, 2);
  assert.equal(parallel.participants[0].harnessId, 'workbuddy');
  assert.equal(parallel.participants[1].harnessId, 'dsh');
  assert.equal(parallel.aggregate, true);
  assert.deepEqual(parallel.connectFrom, ['m1_exec']);
  assert.equal(addParallelOp(d, MODELS.slice(0, 1)), null);

  const fan = draft([
    ...baseTasks,
    { id: 'b2', kind: 'agent', title: '分支二', assignedHarness: 'dsh', dependencies: ['m1_plan'] },
  ]);
  assert.deepEqual(flowTailIds(fan.graph.tasks).sort(), ['b2', 'm1_exec'], '并行末端都接住新步骤');

  const withTrigger = draft([
    ...baseTasks,
    { id: 'trg1', kind: 'trigger', title: '自动运行', dependencies: [] },
  ]);
  assert.deepEqual(flowTailIds(withTrigger.graph.tasks), ['m1_exec'], '自动运行节点不算依赖末端');
  assert.deepEqual(addTaskOp(withTrigger, MODELS).node.dependencies, ['m1_exec']);
  assert.deepEqual(addDiscussionOp(withTrigger, MODELS).from, ['m1_exec']);
  const onlyTrigger = draft([{ id: 'trg1', kind: 'trigger', title: '自动运行', dependencies: [] }]);
  assert.deepEqual(flowTailIds(onlyTrigger.graph.tasks), [], '只有自动运行节点时不产生悬挂依赖');
});
