/* eslint-disable complexity, max-lines-per-function -- 单一 reducer/事件映射按 action/type 扁平分支。 */
/**
 * 前端单一 store 的实体与纯 reducer（批次 1a）。
 *
 * 只处理不可变归并：服务端快照/增量事件、线程摘要、UI 选择与布局。
 * 不读 DOM、不发请求；同步与调度分别在 sync.js / store.js。
 */

import { applyGraphPatch } from '../graph-patch.js';

export const initialState = Object.freeze({
  activeRunId: null,
  viewedRunId: null,
  runs: {},
  graphViews: {},
  graphState: {},
  threads: { byId: {} },
  drafts: { byThread: {}, activeId: '' },
  deltas: {},
  /** 当前未确认计划卡的 UI 状态；右侧草稿图仍从 graphViews[draft:<id>] 读取。 */
  draftPlan: null,
  ui: {
    layout: 'split',
    splitRatio: 0.6,
    graphCollapsed: false,
    graphFullscreen: false,
    selectedNodeId: null,
    selectedStepId: null,
    draftSelectedNodeId: '',
    inspectorOpen: false,
    inspectorTab: 'overview',
    paletteOpen: false,
    focusedPane: 'chat',
    legacy: false,
    viewedTurnRunId: null,
    wbMode: 'run',
    wbLibraryOpen: false,
    wbAdvanced: false,
    wbSelection: null,
    wbMessages: [],
  },
  sync: {
    lastSeqByThread: {},
    statusByRun: {},
    gaps: 0,
    lastEventAt: 0,
  },
});

const LAYOUTS = new Set(['split', 'chat', 'graph']);
const MAX_DELTA_CHARS = 8192;

function clampRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.6;
  return Math.round(Math.min(0.75, Math.max(0.25, n)) * 100) / 100;
}

function nodeOfView(graphView, nodeId) {
  return (graphView?.nodes || []).find((node) => node.id === nodeId) || null;
}

export function recomputeCounts(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  return {
    total: list.length,
    done: list.filter((node) => node.status === 'COMPLETED').length,
    failed: list.filter((node) => node.status === 'FAILED' || node.status === 'TIMED_OUT').length,
    active: list.filter((node) => ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(node.status)).length,
    blocked: list.filter((node) => node.status === 'BLOCKED').length,
    skipped: list.filter((node) => node.status === 'SKIPPED').length,
    needsHuman: list.filter((node) => node.needsHuman === true).length,
  };
}

export function applyGraphNode(graphView, { nodeId, node, revision }) {
  if (!graphView) return graphView;
  const id = nodeId || node?.id;
  if (!id) return graphView;
  const existing = Array.isArray(graphView.nodes) ? graphView.nodes : [];
  let found = false;
  const nodes = existing.map((item) => {
    if (item.id !== id) return item;
    found = true;
    return { ...item, ...node, id };
  });
  if (!found) nodes.push({ ...node, id });
  return {
    ...graphView,
    nodes,
    counts: recomputeCounts(nodes),
    revision: revision || graphView.revision,
  };
}

function mergeStepIntoRun(run, { stepId, state, patch }) {
  if (!run || !Array.isArray(run.steps)) return patch ? run : run;
  let changed = false;
  const steps = run.steps.map((step) => {
    if (!step || step.id !== stepId) return step;
    changed = true;
    return { ...step, ...(patch || {}), ...(state ? { state } : {}) };
  });
  if (!changed) return run;
  return { ...run, steps };
}

function appendDelta(state, action) {
  const runId = action.runId || state.activeRunId;
  const stepId = action.stepId || '';
  if (!runId || !stepId) return state;
  const stream = action.stream === 'think' || action.stream === 'err' ? action.stream : 'out';
  const text = String(action.text || '').slice(0, MAX_DELTA_CHARS);
  if (!text) return state;
  const runDeltas = state.deltas[runId] || {};
  const stepDeltas = runDeltas[stepId] || { out: '', think: '', err: '' };
  let merged = (stepDeltas[stream] || '') + text;
  if (merged.length > MAX_DELTA_CHARS) merged = merged.slice(merged.length - MAX_DELTA_CHARS);
  return {
    ...state,
    deltas: {
      ...state.deltas,
      [runId]: { ...runDeltas, [stepId]: { ...stepDeltas, [stream]: merged } },
    },
  };
}

export function reduce(state = initialState, action = {}) {
  if (!action || typeof action !== 'object') return state;
  switch (action.type) {
    case 'run/snapshot':
    case 'compat/run': {
      const run = action.run;
      if (!run || typeof run !== 'object' || !run.id) return state;
      const active = action.activate !== false;
      const existing = state.runs[run.id];
      const merged = existing && action.merge ? { ...existing, ...run } : { ...run };
      const terminal = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state || ''));
      return {
        ...state,
        activeRunId: active ? run.id : state.activeRunId,
        viewedRunId: active && !state.ui.viewedTurnRunId ? run.id : state.viewedRunId,
        runs: { ...state.runs, [run.id]: merged },
        graphViews: state.graphViews,
        sync: terminal
          ? {
              ...state.sync,
              statusByRun: {
                ...state.sync.statusByRun,
                [run.id]: action.ended ? 'ended' : state.sync.statusByRun[run.id],
              },
            }
          : state.sync,
      };
    }
    case 'compat/clear':
      return {
        ...state,
        activeRunId: null,
        viewedRunId: null,
        ui: {
          ...state.ui,
          selectedNodeId: null,
          selectedStepId: null,
          inspectorOpen: false,
          viewedTurnRunId: null,
        },
        deltas: {},
      };
    case 'run/end': {
      const run = action.run;
      if (!run || !run.id) return state;
      return {
        ...reduce(state, { type: 'run/snapshot', run, activate: false }),
        sync: {
          ...state.sync,
          statusByRun: { ...state.sync.statusByRun, [run.id]: 'ended' },
        },
      };
    }
    case 'run/stepState': {
      const runId = action.runId || state.activeRunId;
      const run = state.runs[runId];
      if (!run) return state;
      const nextRun = mergeStepIntoRun(run, {
        stepId: action.stepId,
        state: action.state,
        patch: action.patch,
      });
      if (nextRun === run) return state;
      return { ...state, runs: { ...state.runs, [runId]: nextRun } };
    }
    case 'step/delta':
      return appendDelta(state, action);
    case 'graph/loading': {
      const runId = action.runId;
      if (!runId) return state;
      return {
        ...state,
        graphState: { ...state.graphState, [runId]: { status: 'loading', error: '' } },
      };
    }
    case 'graph/error': {
      const runId = action.runId;
      if (!runId) return state;
      return {
        ...state,
        graphState: {
          ...state.graphState,
          [runId]: { status: 'error', error: String(action.error || '') },
        },
      };
    }
    case 'graph/snapshot': {
      const view = action.graphView;
      const runId = view?.runId || action.runId;
      if (!runId || !view || typeof view !== 'object') return state;
      const draftView = String(runId).startsWith('draft:');
      return {
        ...state,
        viewedRunId:
          action.setViewed === true ? runId : state.viewedRunId || (draftView ? state.viewedRunId : runId),
        graphViews: { ...state.graphViews, [runId]: view },
        graphState: { ...state.graphState, [runId]: { status: 'ready', error: '' } },
      };
    }
    case 'graph/remove': {
      const runId = action.runId;
      if (!runId || !state.graphViews[runId]) return state;
      const graphViews = { ...state.graphViews };
      delete graphViews[runId];
      const graphState = { ...state.graphState };
      delete graphState[runId];
      return { ...state, graphViews, graphState };
    }
    case 'graph/node': {
      const runId = action.runId || state.activeRunId;
      const current = state.graphViews[runId];
      if (!runId || !current) return state;
      const next = applyGraphNode(current, action);
      if (next === current) return state;
      return {
        ...state,
        graphViews: { ...state.graphViews, [runId]: next },
        graphState: { ...state.graphState, [runId]: { status: 'ready', error: '' } },
      };
    }
    case 'thread/snapshot': {
      const thread = action.thread;
      if (!thread || typeof thread !== 'object' || !thread.threadId) return state;
      const byId = { ...state.threads.byId, [thread.threadId]: thread };
      return {
        ...state,
        threads: { byId },
      };
    }
    case 'ui/setLayout':
      if (!LAYOUTS.has(action.layout)) return state;
      return { ...state, ui: { ...state.ui, layout: action.layout } };
    case 'ui/setSplitRatio':
      return { ...state, ui: { ...state.ui, splitRatio: clampRatio(action.ratio) } };
    case 'ui/setGraphCollapsed':
      return {
        ...state,
        ui: { ...state.ui, graphCollapsed: Boolean(action.collapsed), graphFullscreen: false },
      };
    case 'ui/setGraphFullscreen':
      // 全屏只临时覆盖布局，不改用户折叠偏好；退出全屏后恢复原折叠状态。
      return {
        ...state,
        ui: {
          ...state.ui,
          graphFullscreen: Boolean(action.fullscreen),
        },
      };
    case 'ui/selectNode': {
      const view = state.graphViews[action.runId || state.viewedRunId || state.activeRunId];
      const node = view ? nodeOfView(view, action.nodeId) : null;
      const nodeId = action.nodeId || null;
      return {
        ...state,
        ui: {
          ...state.ui,
          selectedNodeId: node?.id || nodeId,
          selectedStepId: action.stepId || node?.stepId || node?.stepIds?.[0] || null,
          inspectorOpen: action.openInspector === true ? true : state.ui.inspectorOpen,
          inspectorTab: action.tab || state.ui.inspectorTab,
          focusedPane: action.focusedPane || state.ui.focusedPane,
        },
      };
    }
    case 'ui/clearSelection':
      return {
        ...state,
        ui: { ...state.ui, selectedNodeId: null, selectedStepId: null, inspectorOpen: false },
      };
    case 'ui/inspectorOpen':
      return { ...state, ui: { ...state.ui, inspectorOpen: Boolean(action.open) } };
    case 'ui/inspectorTab':
      return { ...state, ui: { ...state.ui, inspectorTab: String(action.tab || 'overview') } };
    case 'ui/paletteOpen':
      return { ...state, ui: { ...state.ui, paletteOpen: Boolean(action.open) } };
    case 'ui/focusedPane':
      return { ...state, ui: { ...state.ui, focusedPane: action.pane === 'graph' ? 'graph' : 'chat' } };
    case 'ui/setLegacyMode':
      return { ...state, ui: { ...state.ui, legacy: Boolean(action.legacy) } };
    case 'ui/setViewedRun':
      return {
        ...state,
        viewedRunId: action.runId || state.viewedRunId,
        ui: {
          ...state.ui,
          selectedNodeId: null,
          selectedStepId: null,
          inspectorOpen: false,
          viewedTurnRunId: action.isCurrent === true ? null : action.runId || null,
        },
      };
    case 'ui/setWbMode': {
      const mode = action.mode === 'edit' || action.mode === 'draft' ? action.mode : 'run';
      return {
        ...state,
        ui: {
          ...state.ui,
          wbMode: mode,
          wbLibraryOpen: action.keepLibrary === true ? state.ui.wbLibraryOpen : false,
        },
      };
    }
    case 'ui/setLibraryOpen':
      return { ...state, ui: { ...state.ui, wbLibraryOpen: Boolean(action.open) } };
    case 'ui/setWbAdvanced':
      return { ...state, ui: { ...state.ui, wbAdvanced: Boolean(action.advanced) } };
    case 'ui/wbSelection': {
      const selection = action.nodeId
        ? {
            nodeId: action.nodeId,
            title: String(action.title || ''),
            kind: String(action.kind || ''),
          }
        : null;
      return {
        ...state,
        ui: {
          ...state.ui,
          wbSelection: selection,
          selectedNodeId: selection ? selection.nodeId : state.ui.selectedNodeId,
        },
      };
    }
    case 'ui/wbMessage': {
      const message = action.message && typeof action.message === 'object' ? action.message : null;
      if (!message || !message.text) return state;
      const existing = Array.isArray(state.ui.wbMessages) ? state.ui.wbMessages : [];
      const entry = {
        id: String(message.id || `m${Date.now().toString(36)}${existing.length}`),
        kind: String(message.kind || 'info'),
        text: String(message.text),
        nodeId: message.nodeId ? String(message.nodeId) : '',
      };
      const rest = existing.filter((item) => item.id !== entry.id);
      const next = [...rest, entry];
      return {
        ...state,
        ui: { ...state.ui, wbMessages: next.slice(-12) },
      };
    }
    case 'ui/wbClearMessages':
      return { ...state, ui: { ...state.ui, wbMessages: [], wbSelection: null } };
    case 'draft/snapshot': {
      const threadId = String(action.threadId || action.draft?.threadId || '');
      const draft = action.draft && typeof action.draft === 'object' ? action.draft : null;
      if (!threadId || !draft) return state;
      const existing = state.drafts?.byThread?.[threadId];
      if (existing && draft.revision !== undefined && existing.revision === draft.revision) {
        return state;
      }
      return {
        ...state,
        drafts: {
          activeId: threadId,
          byThread: { ...(state.drafts?.byThread || {}), [threadId]: { ...draft, threadId } },
        },
      };
    }
    case 'draft/patch': {
      const threadId = String(action.threadId || state.drafts?.activeId || '');
      const existing = state.drafts?.byThread?.[threadId];
      if (!existing) return state;
      const result = applyGraphPatch({ nodes: existing.nodes || [] }, action.patch);
      if (!result.ok && !result.applied.length) return state;
      const revision = (Number(existing.revision) || 0) + 1;
      const nextDraft = {
        ...existing,
        nodes: result.draft.nodes,
        revision,
        dirty: true,
      };
      return {
        ...state,
        drafts: {
          ...state.drafts,
          byThread: { ...state.drafts.byThread, [threadId]: nextDraft },
        },
      };
    }
    case 'draftPlan/set':
      return { ...state, draftPlan: action.plan && typeof action.plan === 'object' ? action.plan : null };
    case 'ui/setDraftSelectedNode':
      return {
        ...state,
        ui: { ...state.ui, draftSelectedNodeId: action.nodeId ? String(action.nodeId) : '' },
      };
    case 'sync/status':
      return {
        ...state,
        sync: {
          ...state.sync,
          statusByRun: { ...state.sync.statusByRun, [action.runId]: action.status },
        },
      };
    case 'sync/meta':
      return {
        ...state,
        sync: {
          ...state.sync,
          gaps: action.gaps !== undefined ? action.gaps : state.sync.gaps,
          lastEventAt: action.lastEventAt !== undefined ? action.lastEventAt : state.sync.lastEventAt,
          lastSeqByThread:
            action.threadId && action.lastSeq !== undefined
              ? { ...state.sync.lastSeqByThread, [action.threadId]: action.lastSeq }
              : state.sync.lastSeqByThread,
        },
      };
    default:
      return state;
  }
}

/** 把服务端 v2 事件或旧事件转成 store action；无关事件返回 null。 */
export function serverEventToAction(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type || '';
  if (type === 'graph.snapshot' || (event.t === 'graph' && event.payload?.graphView)) {
    const graphView = event.payload?.graphView || event.graphView;
    if (!graphView || typeof graphView !== 'object') return null;
    return { type: 'graph/snapshot', runId: graphView.runId || event.runId || '', graphView };
  }
  if (type === 'graph.node') {
    const payload = event.payload || {};
    if (!payload.nodeId && !payload.node?.id) return null;
    return {
      type: 'graph/node',
      runId: event.runId || '',
      nodeId: payload.nodeId || payload.node.id,
      node: payload.node || {},
      revision: payload.revision || '',
    };
  }
  if (type === 'run.snapshot' || event.t === 'run') {
    // 真实 SSE v2 事件把 run 放在顶层（同时兼容旧测试/客户端 payload.run 包装）。
    const run = event.payload?.run || event.run;
    return run && typeof run === 'object' ? { type: 'run/snapshot', run } : null;
  }
  if (type === 'run.end' || event.t === 'end') {
    const run = event.payload?.run || event.run;
    return run && typeof run === 'object' ? { type: 'run/end', run } : null;
  }
  if (type === 'step.state') {
    const source = event.event && typeof event.event === 'object' ? event.event : {};
    const stepId = event.stepId || event.payload?.stepId || source.id || '';
    const state = event.state || event.payload?.state || source.state || '';
    return {
      type: 'run/stepState',
      runId: event.runId || '',
      stepId,
      state,
      patch:
        event.payload?.patch ||
        (source.state
          ? {
              state: source.state,
              reason: source.reason || '',
              ...(source.failure ? { failure: source.failure } : {}),
            }
          : null),
    };
  }
  if (type === 'step.delta') {
    return {
      type: 'step/delta',
      runId: event.runId || '',
      stepId: event.stepId || event.payload?.stepId || '',
      stream: event.s || event.payload?.s || 'out',
      text: event.d || event.payload?.d || '',
    };
  }
  if (type === 'ping' || event.t === 'ping') return null;
  // 旧 chunk 由现有频道控制器直接消费，store 不重复保存正文。
  return null;
}

export function applyServerEvent(state, event) {
  const action = serverEventToAction(event);
  return action ? reduce(state, action) : state;
}
