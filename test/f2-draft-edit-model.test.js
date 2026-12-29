/* Phase F2 纯模型测试：右栏草稿编辑 ops、版本回滚参数、dirty 冲突策略、卡片撤销唯一性。 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setLocale } from '../public/i18n.js';
import {
  buildDirtyOps,
  buildDeleteOps,
  buildEditForm,
  historySourceLabel,
  rollbackParams,
  versionDiffParams,
  dirtyConflictPolicy,
  cardCanUndo,
  planCardShowsUndo,
  rollbackNotice,
} from '../public/app/draft-edit-model.js';

function makeDraft(tasks, budget = null) {
  return {
    id: 'drf_abcdef123456',
    revision: 3,
    title: '草稿',
    graph: { tasks },
    defaults: {
      harnesses: ['workbuddy', 'dsh'],
      budget: budget || { policy: 'stop', limits: { maxTokens: 1000, maxCostUsd: 1 } },
    },
  };
}

const AGENT = {
  id: 'n1',
  kind: 'agent',
  title: '执行 1',
  description: '写代码',
  assignedHarness: 'workbuddy',
  reviewer: null,
  dependencies: [],
};
const PANEL = {
  id: 'p1',
  kind: 'panel',
  title: '圆桌',
  description: '讨论',
  params: {
    maxRounds: 2,
    consensus: { strategy: 'all', quorum: 0, untilField: 'continue' },
    timeoutSec: 0,
    participants: [{ harnessId: 'workbuddy' }, { harnessId: 'dsh' }],
  },
};
const REVIEW = {
  id: 'r1',
  kind: 'review',
  title: '独立复核',
  description: '复核',
  params: { maxRevisions: 1, reviewerHarness: 'dsh', targetId: 'n1' },
};
const TRIGGER = {
  id: 'trg1',
  kind: 'trigger',
  title: '手动触发',
  trigger: { type: 'schedule', enabled: false },
};

test('F2 draft-edit：节点常用字段生成结构化 updateNode ops', () => {
  const draft = makeDraft([AGENT]);
  const { ops, problems } = buildDirtyOps(AGENT, draft, {
    title: '  新标题  ',
    description: '新提示词',
    reviewer: 'dsh',
  });
  assert.deepEqual(problems, []);
  const titleOp = ops.find((op) => op.op === 'updateNode' && op.patch.title !== undefined);
  assert.equal(titleOp.patch.title, '新标题');
  const descOp = ops.find((op) => op.op === 'updateNode' && op.patch.description !== undefined);
  assert.equal(descOp.patch.description, '新提示词');
  const reviewOp = ops.find((op) => op.op === 'updateNode' && op.patch.reviewer !== undefined);
  assert.equal(reviewOp.patch.reviewer, 'dsh');
});

test('F2 draft-edit：执行者/轮数/共识/超时/复核者/删除/触发器 ops', () => {
  const draft = makeDraft([AGENT, PANEL, REVIEW, TRIGGER]);
  const exec = buildDirtyOps(AGENT, draft, { 'executor.0': 'dsh' });
  assert.deepEqual(exec.ops, [{ op: 'updateNode', id: 'n1', patch: { assignedHarness: 'dsh' } }]);

  const panel = buildDirtyOps(PANEL, draft, {
    rounds: '4',
    consensus: 'judge',
    timeout: '120',
  });
  assert.equal(panel.problems.length, 0);
  const rounds = panel.ops.find((op) => op.patch?.params?.maxRounds !== undefined);
  assert.equal(rounds.patch.params.maxRounds, 4);
  const consensus = panel.ops.find((op) => op.patch?.params?.consensus !== undefined);
  assert.equal(consensus.patch.params.consensus.strategy, 'judge');
  const timeout = panel.ops.find((op) => op.patch?.params?.timeoutSec !== undefined);
  assert.equal(timeout.patch.params.timeoutSec, 120);

  const review = buildDirtyOps(REVIEW, draft, { reviewer: 'workbuddy' });
  assert.deepEqual(review.ops, [
    { op: 'updateNode', id: 'r1', patch: { params: { reviewerHarness: 'workbuddy' } } },
  ]);

  const trigger = buildDirtyOps(TRIGGER, draft, { triggerEnabled: true });
  assert.deepEqual(trigger.ops, [{ op: 'updateTrigger', nodeId: 'trg1', trigger: { enabled: true } }]);
  // DOM 收集路径可能传入字符串，也必须能启用触发器（不静默失效）
  const triggerFromDom = buildDirtyOps(TRIGGER, draft, { triggerEnabled: 'true' });
  assert.deepEqual(triggerFromDom.ops, [{ op: 'updateTrigger', nodeId: 'trg1', trigger: { enabled: true } }]);
  // 执行者可回到自动选择（assignedHarness: null）
  const auto = buildDirtyOps(AGENT, draft, { 'executor.0': '' });
  assert.deepEqual(auto.ops, [{ op: 'updateNode', id: 'n1', patch: { assignedHarness: null } }]);

  assert.deepEqual(buildDeleteOps(AGENT), [{ op: 'removeNode', id: 'n1' }]);
  assert.deepEqual(buildDeleteOps(null), []);
});

test('F2 draft-edit：全局预算、字段校验与无变化', () => {
  const draft = makeDraft([AGENT]);
  const budget = buildDirtyOps(AGENT, draft, {
    'budget.maxTokens': '2000',
    'budget.policy': 'ask',
  });
  assert.equal(budget.problems.length, 0);
  assert.equal(budget.ops.length, 1);
  assert.equal(budget.ops[0].op, 'updateBudget');
  assert.equal(budget.ops[0].budget.policy, 'ask');
  assert.equal(budget.ops[0].budget.limits.maxTokens, 2000);
  assert.equal(budget.ops[0].budget.limits.maxCostUsd, 1);

  const bad = buildDirtyOps(AGENT, draft, { 'budget.maxTokens': '-5' });
  assert.ok(bad.problems.length >= 1);
  assert.equal(bad.ops.length, 0);

  const emptyTitle = buildDirtyOps(AGENT, draft, { title: '   ' });
  assert.ok(emptyTitle.problems.length >= 1);
  const emptyDesc = buildDirtyOps(AGENT, draft, { description: '  ' });
  assert.ok(emptyDesc.problems.length >= 1);

  const same = buildDirtyOps(AGENT, draft, {
    title: '执行 1',
    description: '写代码',
    'executor.0': 'workbuddy',
  });
  assert.equal(same.ops.length, 0);
  assert.equal(same.problems.length, 0);

  const sameHarnessReviewer = buildDirtyOps(AGENT, draft, { reviewer: 'workbuddy' });
  assert.ok(sameHarnessReviewer.problems.length >= 1);
});

test('F2 draft-edit：表单初始值覆盖标题/指令/执行者/复核者/轮数/共识/预算/触发器', () => {
  const draft = makeDraft([AGENT, PANEL, REVIEW, TRIGGER]);
  const agentForm = buildEditForm(AGENT, draft, [
    { id: 'workbuddy', name: 'WorkBuddy' },
    { id: 'dsh', name: 'DeepSeek Harness' },
  ]);
  assert.equal(agentForm.title, '执行 1');
  assert.equal(agentForm.description, '写代码');
  assert.equal(agentForm.executors.length, 1);
  assert.equal(agentForm.executors[0].harnessId, 'workbuddy');
  assert.equal(agentForm.reviewer.value, '');
  assert.equal(agentForm.budget.maxTokens, 1000);
  const panelForm = buildEditForm(PANEL, draft, []);
  assert.equal(panelForm.rounds, 2);
  assert.equal(panelForm.consensus, 'all');
  assert.equal(panelForm.timeout, 0);
  const reviewForm = buildEditForm(REVIEW, draft, []);
  assert.equal(reviewForm.reviewer.value, 'dsh');
  assert.equal(reviewForm.reviewer.kind, 'review');
  assert.equal(buildEditForm(TRIGGER, draft, []).triggerEnabled, false);
});

test('F2 draft-edit：版本来源标签、回滚参数与版本差异查询', () => {
  setLocale('zh');
  assert.equal(historySourceLabel('initial'), '初始');
  assert.equal(historySourceLabel('patch'), '改图');
  assert.equal(historySourceLabel('replan'), '重新规划');
  assert.equal(historySourceLabel('undo'), '撤销');
  assert.equal(historySourceLabel('fork'), '复制');
  const draft = makeDraft([AGENT]);
  assert.deepEqual(rollbackParams(draft, 2), {
    ok: true,
    body: { baseRevision: 3, toRevision: 2 },
  });
  assert.equal(rollbackParams(draft, 3).ok, false);
  assert.equal(rollbackParams(draft, 0).ok, false);
  assert.equal(rollbackParams(draft, 9).ok, false);
  assert.equal(rollbackParams(null, 1).ok, false);
  assert.deepEqual(versionDiffParams(3, 2), { from: 2, to: 3 });
  assert.equal(versionDiffParams(3, 3), null);
  assert.equal(versionDiffParams(1, 0), null);
});

test('F2 draft-edit：dirty 冲突策略（保留本地修改 / 无脏数据静默刷新 / 节点消失清脏）', () => {
  const incoming = makeDraft([AGENT]);
  incoming.revision = 4;
  const dirty = dirtyConflictPolicy({
    currentDraft: makeDraft([AGENT]),
    incomingDraft: incoming,
    selectedNodeId: 'n1',
    dirtyKeys: ['title'],
  });
  assert.equal(dirty.adopt, true);
  assert.equal(dirty.conflict, true);
  assert.equal(dirty.keepDirty, true);
  assert.deepEqual(dirty.clearDirty, []);
  assert.ok(dirty.message.includes('v4'));

  const clean = dirtyConflictPolicy({
    currentDraft: makeDraft([AGENT]),
    incomingDraft: incoming,
    selectedNodeId: 'n1',
    dirtyKeys: [],
  });
  assert.equal(clean.adopt, true);
  assert.equal(clean.conflict, false);
  assert.equal(clean.keepDirty, false);

  const gone = makeDraft([{ ...AGENT, id: 'other' }]);
  gone.revision = 4;
  const dropped = dirtyConflictPolicy({
    currentDraft: makeDraft([AGENT]),
    incomingDraft: gone,
    selectedNodeId: 'n1',
    dirtyKeys: ['title'],
  });
  assert.equal(dropped.conflict, true);
  assert.equal(dropped.keepDirty, false);
  assert.deepEqual(dropped.clearDirty, ['title']);
  assert.equal(dropped.dropSelection, true);

  const sameRev = dirtyConflictPolicy({
    currentDraft: makeDraft([AGENT]),
    incomingDraft: makeDraft([AGENT]),
    selectedNodeId: 'n1',
    dirtyKeys: ['title'],
  });
  assert.equal(sameRev.conflict, false);
  assert.equal(sameRev.keepDirty, true);

  const switched = dirtyConflictPolicy({
    currentDraft: makeDraft([AGENT]),
    incomingDraft: { ...makeDraft([AGENT]), id: 'drf_other12345678' },
    selectedNodeId: 'n1',
    dirtyKeys: ['title'],
  });
  assert.equal(switched.resetDraft, true);
  assert.equal(switched.keepDirty, false);
  assert.deepEqual(switched.clearDirty, ['title']);
});

test('F2 draft-edit：已应用差异卡撤销唯一（仅最新版本卡片可撤销，计划卡不重复按钮）', () => {
  const draft = makeDraft([AGENT]);
  draft.revision = 4;
  const cards = [
    { id: 'c1', draftId: draft.id, status: 'applied', appliedRevision: 3 },
    { id: 'c2', draftId: draft.id, status: 'applied', appliedRevision: 4 },
    { id: 'c3', draftId: draft.id, status: 'preview', appliedRevision: null },
  ];
  assert.equal(cardCanUndo(cards[0], draft, cards), false);
  assert.equal(cardCanUndo(cards[1], draft, cards), true);
  assert.equal(planCardShowsUndo(cards, draft), false, '差异卡已提供撤销时计划卡不再重复');
  const draftAfterUndo = { ...draft, revision: 5 };
  assert.equal(cardCanUndo(cards[1], draftAfterUndo, cards), false);
  assert.equal(planCardShowsUndo(cards, draftAfterUndo), true, '卡片撤销过期后计划卡恢复撤销');
  assert.match(rollbackNotice(2, 5), /v5/);
  assert.match(rollbackNotice(2, 5), /v2/);
});

test('F2 draft-edit：复核节点最多修订在右栏可编辑并生成 params op（接管计划卡草稿不丢）', () => {
  const review = {
    id: 'rv1',
    kind: 'review',
    title: '独立复核',
    description: '',
    dependencies: ['n1'],
    params: { targetId: 'n1', reviewerHarness: 'dsh', maxRevisions: 1 },
  };
  const draft = makeDraft([AGENT, review]);
  const form = buildEditForm(review, draft, [
    { id: 'workbuddy', name: 'WorkBuddy' },
    { id: 'dsh', name: 'DeepSeek Harness' },
  ]);
  assert.equal(form.maxRevisions, 1);
  assert.equal(form.reviewer.kind, 'review');
  const changed = buildDirtyOps(review, draft, { maxRevisions: '3', reviewer: 'workbuddy' });
  assert.deepEqual(changed.problems, []);
  assert.deepEqual(changed.ops, [
    { op: 'updateNode', id: 'rv1', patch: { params: { reviewerHarness: 'workbuddy' } } },
    { op: 'updateNode', id: 'rv1', patch: { params: { maxRevisions: 3 } } },
  ]);
  const unchanged = buildDirtyOps(review, draft, { maxRevisions: '1', reviewer: 'dsh' });
  assert.deepEqual(unchanged.ops, []);
  const invalid = buildDirtyOps(review, draft, { maxRevisions: '9' });
  assert.ok(invalid.problems.length >= 1);
});
