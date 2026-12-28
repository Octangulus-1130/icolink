/**
 * R2 右侧工作流 Workbench 纯逻辑单测：
 * - GraphPatch 应用（不可变、增删改/连线/错误）
 * - 自然语言最小改图与一句话生成流程（普通节点、可校验）
 * - 高阶算子自动接线与合理默认值（生成结果通过 validateDraft）
 * - store drafts 切片 / 模式 / 系统消息 reducer
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../public/app/store/store.js';
import { initialState, reduce } from '../public/app/store/entities.js';
import { applyGraphPatch, parseDraftCommand, parseFlowIntent } from '../public/app/graph-patch.js';
import { OPERATORS, applyOperator } from '../public/workflows/operators.js';
import { autoLayout, createNode, validateDraft } from '../public/workflow-model.js';
import { setLocale } from '../public/i18n.js';

const HARNESSES = [
  { id: 'workbuddy', name: 'WorkBuddy', detected: true, authStatus: 'ready' },
  { id: 'codex', name: 'Codex', detected: true, authStatus: 'ready' },
];

function baseNodes() {
  const first = {
    ...createNode('agent', { x: 60, y: 70 }),
    id: 'n1',
    title: '分析任务',
    description: '分析需求并给出方案',
    assignedHarness: 'workbuddy',
    dependencies: [],
  };
  return [first];
}

test('GraphPatch：增/改/删节点与连线均不可变，错误有可读问题列表', () => {
  const nodes = baseNodes();
  const before = JSON.stringify(nodes);
  const added = applyGraphPatch(
    { nodes },
    {
      ops: [
        {
          op: 'addNode',
          node: {
            id: 'n2',
            kind: 'agent',
            title: '实现',
            description: '实现方案',
            dependencies: ['n1'],
            assignedHarness: 'codex',
          },
        },
      ],
    },
  );
  assert.equal(added.ok, true);
  assert.equal(added.draft.nodes.length, 2);
  assert.equal(JSON.stringify(nodes), before, '原节点数组未被修改');
  assert.equal(added.draft.nodes[1].dependencies[0], 'n1');

  const updated = applyGraphPatch(added.draft, {
    ops: [{ op: 'updateNode', id: 'n2', patch: { title: '实现（改）', assignedHarness: 'workbuddy' } }],
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.draft.nodes[1].title, '实现（改）');
  assert.equal(updated.draft.nodes[1].assignedHarness, 'workbuddy');
  assert.equal(added.draft.nodes[1].title, '实现', '旧草稿保持不变');

  const edge = applyGraphPatch(updated.draft, { ops: [{ op: 'addEdge', from: 'n1', to: 'n2' }] });
  assert.equal(edge.ok, false, '重复边应报告问题');
  assert.ok(edge.problems.length >= 1);

  const removed = applyGraphPatch(updated.draft, { ops: [{ op: 'removeNode', id: 'n1' }] });
  assert.equal(removed.ok, true);
  assert.equal(removed.draft.nodes.length, 1);
  assert.deepEqual(removed.draft.nodes[0].dependencies, []);

  const missing = applyGraphPatch(updated.draft, { ops: [{ op: 'updateNode', id: 'nope', patch: {} }] });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.length >= 1);
  const unsupported = applyGraphPatch(updated.draft, { ops: [{ op: 'rewriteAll' }] });
  assert.equal(unsupported.ok, false);
});

test('自然语言最小改图：加复核/加任务/改执行者，非指令不拦截', () => {
  setLocale('zh');
  const nodes = baseNodes();
  assert.deepEqual(parseDraftCommand('帮我总结这份变更', { nodes, harnesses: HARNESSES }), {
    handled: false,
  });

  const review = parseDraftCommand('加复核', { nodes, selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(review.handled, true);
  assert.equal(review.ok, true);
  assert.match(review.summary, /独立复核/);
  const appliedReview = applyGraphPatch({ nodes }, review.patch);
  assert.equal(appliedReview.ok, true);
  const verify = appliedReview.draft.nodes.find((node) => node.kind === 'verify');
  assert.ok(verify, '生成了验证节点');
  assert.equal(verify.dependencies[0], 'n1');
  assert.notEqual(verify.assignedHarness, 'workbuddy', '复核自动选不同执行者');
  assert.deepEqual(validateDraft(appliedReview.draft.nodes), []);

  const task = parseDraftCommand('加一个任务', { nodes, selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(task.ok, true);
  const appliedTask = applyGraphPatch({ nodes }, task.patch);
  assert.equal(appliedTask.draft.nodes.length, 2);
  assert.deepEqual(appliedTask.draft.nodes[1].dependencies, ['n1']);
  assert.deepEqual(validateDraft(appliedTask.draft.nodes), []);

  const change = parseDraftCommand('把执行者换成 dsh', { nodes, selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(change.handled, true);
  assert.equal(change.ok, false, '不存在的执行者给出可读失败');
  assert.match(change.reason, /dsh/);
  const good = parseDraftCommand('把执行者换成 codex', { nodes, selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(good.ok, true);
  assert.equal(applyGraphPatch({ nodes }, good.patch).draft.nodes[0].assignedHarness, 'codex');

  const toReview = parseDraftCommand('把复核换成 Codex', {
    nodes: appliedReview.draft.nodes,
    harnesses: HARNESSES,
  });
  assert.equal(toReview.ok, true);
  const applied = applyGraphPatch(appliedReview.draft, toReview.patch);
  assert.equal(applied.draft.nodes.find((node) => node.kind === 'verify').assignedHarness, 'codex');

  const noReview = parseDraftCommand('把复核换成 Codex', { nodes, harnesses: HARNESSES });
  assert.equal(noReview.handled, true);
  assert.equal(noReview.ok, false);
  assert.match(noReview.reason, /复核/);

  const english = parseDraftCommand('add a review', { nodes, selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(english.ok, true);
  const enChange = parseDraftCommand('change executor to codex', {
    nodes,
    selectedId: 'n1',
    harnesses: HARNESSES,
  });
  assert.equal(enChange.ok, true);
});

test('一句话生成流程：普通节点链，自动选不同复核者并通过校验', () => {
  setLocale('zh');
  const parsed = parseFlowIntent('分析需求 → 独立复核 → 汇总', { harnesses: HARNESSES });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.nodes.length, 3);
  assert.equal(parsed.nodes[1].kind, 'verify');
  assert.equal(parsed.nodes[2].title, '汇总');
  assert.equal(parsed.nodes[1].assignedHarness, 'codex');
  assert.deepEqual(validateDraft(parsed.nodes), []);
  assert.deepEqual(parseFlowIntent('', { harnesses: HARNESSES }).ok, false);
  const single = parseFlowIntent('写一份发布说明', { harnesses: HARNESSES });
  assert.equal(single.ok, true);
  assert.equal(single.nodes.length, 1);
  assert.equal(single.nodes[0].description, '写一份发布说明');
});

test('高阶算子：任务/并行/复核/条件/迭代/汇总自动接线且可校验，触发器占位', () => {
  setLocale('zh');
  const ids = OPERATORS.map((item) => item.id);
  for (const id of ['task', 'parallel', 'review', 'condition', 'loop', 'aggregate', 'trigger']) {
    assert.ok(ids.includes(id), `缺少算子 ${id}`);
  }
  const nodes = baseNodes();
  for (const op of ['task', 'parallel', 'review', 'condition', 'loop', 'aggregate']) {
    const result = applyOperator(nodes, op, { selectedId: 'n1', harnesses: HARNESSES });
    assert.equal(result.ok, true, `${op} 应成功：${result.reason || ''}`);
    assert.ok(result.nodes.length > nodes.length, `${op} 应新增节点`);
    assert.ok(result.selectedId, `${op} 应选中新节点`);
    const problems = validateDraft(result.nodes);
    assert.deepEqual(problems, [], `${op} 生成结果应通过草稿校验：${JSON.stringify(problems)}`);
  }
  // 插入到选中节点之后：原有下游自动改接新节点。
  const chain = applyOperator(nodes, 'task', { selectedId: 'n1', harnesses: HARNESSES }).nodes;
  const n2 = { ...chain[1], title: '收尾', description: '整理收尾' };
  const withDownstream = [chain[0], n2];
  const inserted = applyOperator(withDownstream, 'task', { selectedId: 'n1', harnesses: HARNESSES });
  const newId = inserted.nodes.find((node) => !['n1', n2.id].includes(node.id)).id;
  assert.deepEqual(inserted.nodes.find((node) => node.id === n2.id).dependencies, [newId]);
  assert.deepEqual(validateDraft(inserted.nodes), []);

  const placeholder = applyOperator(nodes, 'trigger', { selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(placeholder.ok, false);
  assert.equal(placeholder.placeholder, true);
  assert.equal(placeholder.nodes, nodes);
  const unknown = applyOperator(nodes, 'nope', { selectedId: 'n1', harnesses: HARNESSES });
  assert.equal(unknown.ok, false);
  // 空节点上也能直接生成可运行任务/汇总。
  const fromEmpty = applyOperator([], 'task', { harnesses: HARNESSES });
  assert.equal(fromEmpty.ok, true);
  assert.deepEqual(validateDraft(fromEmpty.nodes), []);
});

test('统一 store：drafts 快照/补丁不可变、模式/库/消息/选中 reducer 有界', () => {
  const store = createStore({ reducer: reduce, initialState, scheduler: () => undefined });
  const draft = {
    id: 'wf_12345678',
    name: '草稿',
    version: 1,
    nodes: baseNodes(),
    current: { id: 'wf_12345678', name: '草稿' },
    selectedId: 'n1',
    dirty: false,
    problems: [],
    revision: 1,
  };
  store.dispatch({ type: 'draft/snapshot', threadId: 'run_t1', draft });
  assert.equal(store.getState().drafts.activeId, 'run_t1');
  assert.equal(store.getState().drafts.byThread.run_t1.nodes.length, 1);
  const before = store.getState().drafts;
  store.dispatch({ type: 'draft/snapshot', threadId: 'run_t1', draft: { ...draft } });
  assert.equal(store.getState().drafts, before, '相同 revision 不重复写入');
  store.dispatch({
    type: 'draft/patch',
    threadId: 'run_t1',
    patch: { ops: [{ op: 'updateNode', id: 'n1', patch: { title: '改名' } }] },
  });
  const after = store.getState().drafts;
  assert.notEqual(after, before);
  assert.equal(after.byThread.run_t1.nodes[0].title, '改名');
  assert.equal(after.byThread.run_t1.revision, 2);
  assert.equal(after.byThread.run_t1.dirty, true);
  assert.equal(before.byThread.run_t1.nodes[0].title, '分析任务', '旧快照不可变');
  const afterPatch = after;
  store.dispatch({ type: 'draft/patch', threadId: 'missing', patch: { ops: [] } });
  assert.equal(store.getState().drafts, afterPatch, '未知线程补丁不产生新状态');

  let state = store.getState();
  state = reduce(state, { type: 'ui/setWbMode', mode: 'edit' });
  assert.equal(state.ui.wbMode, 'edit');
  state = reduce(state, { type: 'ui/setLibraryOpen', open: true });
  assert.equal(state.ui.wbLibraryOpen, true);
  state = reduce(state, { type: 'ui/setWbMode', mode: 'run' });
  assert.equal(state.ui.wbLibraryOpen, false, '切换模式收起模板库');
  state = reduce(state, { type: 'ui/wbSelection', nodeId: 'n1', title: '任务 1', kind: 'agent' });
  assert.equal(state.ui.wbSelection.title, '任务 1');
  for (let index = 0; index < 20; index += 1) {
    state = reduce(state, {
      type: 'ui/wbMessage',
      message: { id: `m${index}`, kind: 'info', text: `消息 ${index}` },
    });
  }
  assert.equal(state.ui.wbMessages.length, 12, '系统消息有上限');
  assert.equal(state.ui.wbMessages[state.ui.wbMessages.length - 1].text, '消息 19');
  state = reduce(state, { type: 'ui/wbClearMessages' });
  assert.deepEqual(state.ui.wbMessages, []);
  assert.equal(state.ui.wbSelection, null);
});

test('autoLayout/节点校验与算子配合：布局坐标稳定', () => {
  const laid = autoLayout(baseNodes());
  assert.equal(laid[0].position.x, 60);
});
