/**
 * 前端单一 store（批次 1a）纯函数测试：reducer / selectors / 批量调度 /
 * seq 校验与重同步 / 轮询兜底。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../public/app/store/store.js';
import {
  initialState,
  reduce,
  serverEventToAction,
  applyGraphNode,
  recomputeCounts,
} from '../public/app/store/entities.js';
import {
  selectActiveRun,
  selectGraphView,
  selectViewedGraphView,
  selectSelectedNode,
  selectSelectedNodeId,
  selectNodeByStepId,
  selectCompatRunState,
  selectThreadTurns,
  selectDraftPlan,
  selectDraftSelectedNodeId,
} from '../public/app/store/selectors.js';
import { createGraphSync, seqDecision, mapServerEvent } from '../public/app/store/sync.js';

function sampleRun(id, over = {}) {
  return {
    id,
    threadId: id,
    state: 'RUNNING',
    title: '运行',
    mode: 'lead',
    steps: [{ id: 's1', taskId: 't1', state: 'RUNNING', harnessId: 'workbuddy' }],
    graph: {
      tasks: [
        { id: 't1', title: '分析', status: 'RUNNING', dependencies: [] },
        { id: 't2', title: '收口', status: 'PENDING', dependencies: ['t1'] },
      ],
    },
    ...over,
  };
}

function sampleGraph(runId, over = {}) {
  return {
    v: 1,
    runId,
    threadId: runId,
    state: 'RUNNING',
    revision: 'g:1',
    derivedFrom: 'graph',
    legacy: false,
    counts: { total: 2, done: 0, failed: 0, active: 2, blocked: 0, skipped: 0, needsHuman: 0 },
    nodes: [
      {
        id: 't1',
        title: '分析',
        status: 'RUNNING',
        role: 'maker',
        harnessId: 'workbuddy',
        stepId: 's1',
        stepIds: ['s1'],
        attempt: 1,
        reviews: { count: 0, verdicts: [] },
        findings: [],
        artifacts: { count: 0, items: [] },
      },
      {
        id: 't2',
        title: '收口',
        status: 'PENDING',
        role: 'maker',
        harnessId: 'workbuddy',
        stepId: '',
        stepIds: [],
        attempt: 1,
        reviews: { count: 0, verdicts: [] },
        findings: [],
        artifacts: { count: 0, items: [] },
      },
    ],
    edges: [{ id: 'dependency:t1:t2', from: 't1', to: 't2', type: 'dependency' }],
    stepMap: { s1: 't1' },
    ...over,
  };
}

test('entities：serverEventToAction 映射 v2/旧事件到纯 action', () => {
  assert.deepEqual(mapServerEvent({ type: 'graph.snapshot', payload: { graphView: { runId: 'r1' } } }), {
    type: 'graph/snapshot',
    runId: 'r1',
    graphView: { runId: 'r1' },
  });
  const nodeAction = serverEventToAction({
    type: 'graph.node',
    runId: 'r1',
    payload: { nodeId: 'n1', node: { id: 'n1', status: 'COMPLETED' }, revision: 'g:2' },
  });
  assert.equal(nodeAction.type, 'graph/node');
  assert.equal(nodeAction.nodeId, 'n1');
  assert.equal(nodeAction.revision, 'g:2');
  const runAction = serverEventToAction({
    type: 'run.snapshot',
    payload: { run: { id: 'r1', state: 'RUNNING' } },
  });
  assert.equal(runAction.type, 'run/snapshot');
  assert.equal(runAction.run.id, 'r1');
  const legacy = serverEventToAction({ t: 'run', run: { id: 'r1', state: 'RUNNING' } });
  assert.equal(legacy.type, 'run/snapshot');
  assert.equal(serverEventToAction({ type: 'ping' }), null);
  assert.equal(serverEventToAction({ t: 'ping' }), null);
  // 旧 chunk 不走 store（由现有频道流处理）
  assert.equal(serverEventToAction({ t: 'chunk', stepId: 's1', d: 'x' }), null);
  const stateAction = serverEventToAction({ type: 'step.state', stepId: 's1', state: 'COMPLETED' });
  assert.equal(stateAction.type, 'run/stepState');
  // 真实 SSE v2 事件把 run 放在顶层；state 事件在 event.event 里。
  const realRun = serverEventToAction({ v: 2, seq: 2, type: 'run.snapshot', run: { id: 'r1' } });
  assert.equal(realRun.type, 'run/snapshot');
  assert.equal(realRun.run.id, 'r1');
  const realEnd = serverEventToAction({
    v: 2,
    seq: 9,
    type: 'run.end',
    run: { id: 'r1', state: 'COMPLETED' },
  });
  assert.equal(realEnd.type, 'run/end');
  const realState = serverEventToAction({
    v: 2,
    seq: 3,
    type: 'step.state',
    runId: 'r1',
    event: { id: 's1', state: 'COMPLETED', reason: 'done' },
  });
  assert.equal(realState.type, 'run/stepState');
  assert.equal(realState.stepId, 's1');
  assert.equal(realState.state, 'COMPLETED');
  assert.equal(realState.patch.reason, 'done');
});

test('entities：不可变更新 run 快照 / graph 快照 / graph.node 增量并重算计数', () => {
  let state = initialState;
  const run = sampleRun('r1');
  state = reduce(state, { type: 'run/snapshot', run });
  assert.equal(selectActiveRun(state).id, 'r1');
  const prevGraphs = state.graphViews;
  const prevRuns = state.runs;
  state = reduce(state, { type: 'graph/snapshot', runId: 'r1', graphView: sampleGraph('r1') });
  assert.notEqual(state.graphViews, prevGraphs, 'reducer 不可变');
  assert.equal(state.runs, prevRuns);
  const runsBeforeNode = state.runs;
  assert.equal(state.graphViews.r1.nodes.length, 2);
  assert.equal(selectActiveRun(state).id, 'r1');
  const before = state.graphViews.r1;
  const next = applyGraphNode(before, {
    nodeId: 't1',
    node: { ...before.nodes[0], status: 'COMPLETED', durationMs: 42 },
    revision: 'g:2',
  });
  assert.notEqual(next, before);
  assert.equal(before.nodes[0].status, 'RUNNING', '原快照不被修改');
  state = reduce(state, {
    type: 'graph/node',
    runId: 'r1',
    nodeId: 't1',
    node: { ...before.nodes[0], status: 'COMPLETED' },
    revision: 'g:2',
  });
  assert.equal(state.graphViews.r1.nodes[0].status, 'COMPLETED');
  assert.equal(state.graphViews.r1.revision, 'g:2');
  assert.equal(state.graphViews.r1.counts.done, 1);
  assert.equal(next.counts.done, 1);
  // 新增未知节点也能归并（不丢事件）
  state = reduce(state, {
    type: 'graph/node',
    runId: 'r1',
    nodeId: 't9',
    node: { id: 't9', status: 'FAILED', title: '新节点' },
    revision: 'g:3',
  });
  assert.equal(state.graphViews.r1.nodes.length, 3);
  assert.equal(state.runs, runsBeforeNode, 'graph.node 不改 run 快照');
  assert.equal(recomputeCounts(state.graphViews.r1.nodes).failed, 1);
  // 同一批增量多个节点共享同一个 revision：两次更新必须都归并且视图对象引用变化。
  const viewBefore = state.graphViews.r1;
  state = reduce(state, {
    type: 'graph/node',
    runId: 'r1',
    nodeId: 't1',
    node: { ...viewBefore.nodes.find((n) => n.id === 't1'), status: 'RUNNING' },
    revision: 'g:same',
  });
  state = reduce(state, {
    type: 'graph/node',
    runId: 'r1',
    nodeId: 't2',
    node: { ...viewBefore.nodes.find((n) => n.id === 't2'), status: 'COMPLETED' },
    revision: 'g:same',
  });
  const t1 = state.graphViews.r1.nodes.find((n) => n.id === 't1');
  const t2 = state.graphViews.r1.nodes.find((n) => n.id === 't2');
  assert.equal(t1.status, 'RUNNING');
  assert.equal(t2.status, 'COMPLETED');
  assert.notEqual(state.graphViews.r1, viewBefore);
});

test('entities：UI actions 选择/联动/布局有界；step.state 合并 run.steps', () => {
  let state = reduce(initialState, { type: 'run/snapshot', run: sampleRun('r1') });
  state = reduce(state, { type: 'graph/snapshot', runId: 'r1', graphView: sampleGraph('r1') });
  state = reduce(state, { type: 'ui/selectNode', nodeId: 't1', openInspector: true });
  assert.equal(state.ui.selectedNodeId, 't1');
  assert.equal(state.ui.selectedStepId, 's1');
  assert.equal(state.ui.inspectorOpen, true);
  assert.equal(selectSelectedNode(state)?.id, 't1');
  assert.equal(selectSelectedNodeId(state), 't1');
  assert.equal(selectNodeByStepId(state, 's1')?.id, 't1');
  assert.equal(selectNodeByStepId(state, 'missing'), null);
  state = reduce(state, { type: 'ui/clearSelection' });
  assert.equal(state.ui.selectedNodeId, null);
  assert.equal(state.ui.inspectorOpen, false);
  state = reduce(state, { type: 'ui/setSplitRatio', ratio: 0.99 });
  assert.equal(state.ui.splitRatio, 0.75);
  state = reduce(state, { type: 'ui/setSplitRatio', ratio: 0.01 });
  assert.equal(state.ui.splitRatio, 0.25);
  state = reduce(state, { type: 'ui/setSplitRatio', ratio: 'nope' });
  assert.equal(state.ui.splitRatio, 0.6);
  state = reduce(state, { type: 'ui/setLayout', layout: 'graph' });
  assert.equal(state.ui.layout, 'graph');
  state = reduce(state, { type: 'ui/setLayout', layout: 'bogus' });
  assert.equal(state.ui.layout, 'graph');
  state = reduce(state, { type: 'ui/setGraphCollapsed', collapsed: true });
  assert.equal(state.ui.graphCollapsed, true);
  state = reduce(state, { type: 'ui/setGraphFullscreen', fullscreen: true });
  assert.equal(state.ui.graphFullscreen, true);
  assert.equal(state.ui.graphCollapsed, true, '全屏只临时覆盖布局，不改折叠偏好');
  state = reduce(state, { type: 'ui/setGraphFullscreen', fullscreen: false });
  assert.equal(state.ui.graphCollapsed, true, '退出全屏后恢复原折叠状态');

  state = reduce(state, { type: 'run/stepState', runId: 'r1', stepId: 's1', state: 'COMPLETED' });
  assert.equal(state.runs.r1.steps[0].state, 'COMPLETED');
  assert.equal(state.runs.r1.graph.tasks[0].status, 'RUNNING');
});

test('store：dispatch 同步更新状态，订阅按调度器批量合并（rAF 节流）', () => {
  const scheduled = [];
  const store = createStore({
    reducer: reduce,
    initialState,
    scheduler: (fn) => scheduled.push(fn),
  });
  const seen = [];
  const unsubscribe = store.subscribe((state) => seen.push(state));
  store.dispatch({ type: 'run/snapshot', run: sampleRun('r1') });
  store.dispatch({ type: 'graph/snapshot', runId: 'r1', graphView: sampleGraph('r1') });
  store.dispatch({ type: 'ui/selectNode', nodeId: 't2' });
  assert.equal(store.getState().ui.selectedNodeId, 't2');
  assert.equal(seen.length, 0, '通知被调度器合并');
  assert.equal(scheduled.length, 1, '同一帧内只调度一次');
  scheduled.shift()();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ui.selectedNodeId, 't2');
  assert.equal(
    store.select((state) => selectSelectedNode(state)?.title),
    '收口',
  );
  unsubscribe();
  store.dispatch({ type: 'ui/clearSelection' });
  scheduled.shift()?.();
  assert.equal(seen.length, 1, '取消订阅后不再通知');
});

test('selectors：graphView / 查看回合 / 线程回合列表 / 旧 state.run 兼容 facade', () => {
  let state = reduce(initialState, { type: 'run/snapshot', run: sampleRun('r1') });
  state = reduce(state, { type: 'graph/snapshot', runId: 'r1', graphView: sampleGraph('r1') });
  state = reduce(state, {
    type: 'thread/snapshot',
    thread: {
      threadId: 'r1',
      latestTurn: 2,
      selectedRunId: 'r2',
      turns: [
        { runId: 'r1', turn: 1, state: 'COMPLETED' },
        { runId: 'r2', turn: 2, state: 'RUNNING' },
      ],
    },
  });
  const threadTurns = selectThreadTurns(state, 'r1');
  assert.equal(threadTurns.length, 2);
  assert.equal(selectViewedGraphView(state)?.runId, 'r1');
  state = reduce(state, { type: 'ui/setViewedRun', runId: 'r2' });
  assert.equal(state.viewedRunId, 'r2');
  state = reduce(state, {
    type: 'graph/snapshot',
    runId: 'r2',
    graphView: sampleGraph('r2', { state: 'RUNNING' }),
  });
  assert.equal(selectViewedGraphView(state)?.runId, 'r2');
  assert.equal(selectGraphView(state, 'r1')?.runId, 'r1');
  assert.equal(selectGraphView(state, 'missing'), null);
  const compat = selectCompatRunState(state);
  assert.equal(compat.run?.id, 'r1');
  assert.equal(compat.currentRunId, 'r1');
  // 空态
  assert.equal(selectCompatRunState(initialState).run, null);
  assert.equal(selectViewedGraphView(initialState), null);
});

test('sync：seqDecision 处理首包/快照重置/重复/跳号', () => {
  assert.deepEqual(seqDecision(null, { seq: 5, type: 'graph.node' }), { decision: 'accept', lastSeq: 5 });
  assert.deepEqual(seqDecision(5, { seq: 6, type: 'graph.node' }), { decision: 'accept', lastSeq: 6 });
  assert.deepEqual(seqDecision(6, { seq: 6, type: 'graph.node' }), { decision: 'ignore', lastSeq: 6 });
  assert.deepEqual(seqDecision(6, { seq: 9, type: 'graph.node' }), { decision: 'resync', lastSeq: 6 });
  assert.deepEqual(seqDecision(9, { seq: 1, type: 'run.snapshot' }), { decision: 'accept', lastSeq: 1 });
  assert.deepEqual(seqDecision(9, { seq: 2, type: 'graph.snapshot' }), { decision: 'accept', lastSeq: 2 });
  assert.deepEqual(seqDecision(null, { t: 'ping' }), { decision: 'accept', lastSeq: null });
});

test('sync：handleEvent 按 seq 归并、遇到跳号触发 GET graph 重同步', async () => {
  const scheduled = [];
  const store = createStore({ reducer: reduce, initialState, scheduler: (fn) => scheduled.push(fn) });
  let graphFetches = 0;
  const sync = createGraphSync({
    store,
    requestGraph: async (runId) => {
      graphFetches += 1;
      return { graphView: sampleGraph(runId, { revision: `g:resync${graphFetches}` }) };
    },
    now: () => 1000,
  });
  sync.activate('r1');
  sync.handleEvent({ v: 2, seq: 1, type: 'run.snapshot', payload: { run: sampleRun('r1') } });
  assert.equal(store.getState().runs.r1.id, 'r1');
  sync.handleEvent({ v: 2, seq: 2, type: 'graph.snapshot', payload: { graphView: sampleGraph('r1') } });
  assert.equal(store.getState().graphViews.r1.revision, 'g:1');
  // 重复事件忽略
  sync.handleEvent({ v: 2, seq: 2, type: 'graph.node', payload: { nodeId: 't1', node: {} } });
  assert.equal(store.getState().graphViews.r1.revision, 'g:1');
  // 正常增量
  sync.handleEvent({
    v: 2,
    seq: 3,
    type: 'graph.node',
    payload: {
      nodeId: 't1',
      node: { ...store.getState().graphViews.r1.nodes[0], status: 'COMPLETED' },
      revision: 'g:1b',
    },
  });
  assert.equal(store.getState().graphViews.r1.nodes[0].status, 'COMPLETED');
  // 跳号 -> 异步重同步
  sync.handleEvent({ v: 2, seq: 9, type: 'graph.node', payload: { nodeId: 't2', node: {} } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(graphFetches, 1);
  assert.equal(store.getState().graphViews.r1.revision, 'g:resync1');
  assert.equal(store.getState().sync.gaps >= 1, true);
  // 后续事件 seq=10 应正常接收，不再重复触发重同步。
  sync.handleEvent({
    v: 2,
    seq: 10,
    type: 'graph.node',
    payload: {
      nodeId: 't2',
      node: { ...store.getState().graphViews.r1.nodes[1], status: 'RUNNING' },
      revision: 'g:resync1b',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(graphFetches, 1);
  assert.equal(store.getState().graphViews.r1.nodes[1].status, 'RUNNING');
  // 真实 SSE 顶层 run 包络进入 store（不再是 payload.run 包装）。
  sync.handleEvent({
    v: 2,
    seq: 11,
    type: 'run.snapshot',
    run: sampleRun('r1', { state: 'RUNNING', title: '新标题' }),
  });
  assert.equal(store.getState().runs.r1.title, '新标题');
  sync.handleEvent({ v: 2, seq: 12, type: 'run.end', run: sampleRun('r1', { state: 'COMPLETED' }) });
  assert.equal(store.getState().runs.r1.state, 'COMPLETED');
});

test('sync：轮询兜底只在长时间无事件时拉取 graph，终态后停止', async () => {
  const scheduled = [];
  const store = createStore({ reducer: reduce, initialState, scheduler: (fn) => scheduled.push(fn) });
  let now = 0;
  let fetches = 0;
  let timerFn = null;
  let cleared = 0;
  const sync = createGraphSync({
    store,
    requestGraph: async (runId) => {
      fetches += 1;
      return { graphView: sampleGraph(runId) };
    },
    now: () => now,
    setPollTimer: (fn) => {
      timerFn = fn;
      return 1;
    },
    clearPollTimer: () => {
      cleared += 1;
    },
  });
  sync.activate('r1');
  sync.startPolling('r1');
  assert.ok(timerFn);
  now = 500;
  timerFn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetches, 0, '刚有活动不轮询');
  now = 60_000;
  sync.handleEvent({ v: 2, seq: 1, type: 'graph.snapshot', payload: { graphView: sampleGraph('r1') } });
  now = 120_000;
  timerFn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetches, 1);
  sync.handleEvent({
    v: 2,
    seq: 2,
    type: 'run.end',
    payload: { run: sampleRun('r1', { state: 'COMPLETED' }) },
  });
  sync.stop();
  assert.ok(cleared >= 1);
  assert.equal(store.getState().sync.statusByRun.r1, 'ended');
});

test('sync：清空会话/切换运行后丢弃在途的旧 graph 响应，不把空会话画布写回来', async () => {
  const scheduled = [];
  const store = createStore({ reducer: reduce, initialState, scheduler: (fn) => scheduled.push(fn) });
  let resolveGraph = null;
  const sync = createGraphSync({
    store,
    requestGraph: (runId) =>
      new Promise((resolve) => {
        resolveGraph = () => resolve({ graphView: sampleGraph(runId) });
      }),
    now: () => 1000,
  });
  sync.activate('r1');
  const pending = sync.loadGraph('r1');
  // 请求在途时用户新建会话：旧响应回来不得复活已清空的图。
  sync.activate('');
  resolveGraph();
  assert.equal(await pending, null);
  assert.equal(store.getState().graphViews.r1, undefined);
  assert.equal(store.getState().ui.viewedRunId ?? null, null);

  let resolveResync = null;
  const sync2 = createGraphSync({
    store,
    requestGraph: (runId) =>
      new Promise((resolve) => {
        resolveResync = () => resolve({ graphView: sampleGraph(runId) });
      }),
    now: () => 1000,
  });
  sync2.activate('r2');
  const resyncPending = sync2.resync('r2');
  sync2.stop();
  resolveResync();
  await resyncPending;
  assert.equal(store.getState().graphViews.r2, undefined);
  assert.equal(store.getState().sync.statusByRun.r2 === 'error', false, '已停止的旧请求不应再写入错误状态');
});

test('B01：计划卡与草稿选中节点归属单一 store，旧 state 门面读写不产生副本', () => {
  const store = createStore({ reducer: reduce, initialState, scheduler: () => {} });
  const plan = { threadId: 'thr_1', phase: 'ready', draft: { id: 'drf_1', revision: 2 } };
  store.dispatch({ type: 'draftPlan/set', plan });
  store.dispatch({ type: 'ui/setDraftSelectedNode', nodeId: 'n2' });
  assert.equal(selectDraftPlan(store.getState()), plan, 'draftPlan 保持对象身份，异步阶段比较仍可靠');
  assert.equal(selectDraftSelectedNodeId(store.getState()), 'n2');
  store.dispatch({ type: 'ui/setDraftSelectedNode', nodeId: '' });
  assert.equal(selectDraftSelectedNodeId(store.getState()), '');
  store.dispatch({ type: 'draftPlan/set', plan: null });
  assert.equal(selectDraftPlan(store.getState()), null);
});
