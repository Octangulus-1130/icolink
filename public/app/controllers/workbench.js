/* eslint-disable max-lines, max-lines-per-function, complexity -- 工作台装配/布局/联动集中一处；纯逻辑已拆到 graph/、store/ 与 wb-edit。 */
/**
 * 常驻双视窗工作台（批次 1a 只读联动 MVP）。
 *
 * 布局：桌面 ≥1280 默认展开右栏约 40%（可拖拽 25%–75%、折叠、全屏）；
 * <1280 默认折叠只留画布切换；<900 单栏“对话 / 画布”页签；偏好持久化到
 * localStorage（icolink.split / icolink.canvas）；?legacy=1 或 icolink.legacy=1
 * 回退旧单栏视图。
 *
 * 数据：所有图状态来自 store（由 SSE v2 / REST 快照驱动）；点选节点↔左侧
 * 消息/步骤联动；节点检查器懒加载；命令面板最小集与快捷键。
 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { createRawOutputViewer } from '../../raw-output.js';
import { createOutputViewer } from '../../output-viewer.js';
import { createGraphCanvas } from '../graph/graph-canvas.js';
import { createNodeInspector } from '../graph/node-inspector.js';
import { createCommandPalette } from '../graph/command-palette.js';
import { bindLegacyShortcuts, runPaletteAction, workbenchRunStatus } from '../graph/palette-actions.js';
import { createGraphSync } from '../store/sync.js';
import { CANVAS_NODE } from '../graph/model.js';
import { createWbEdit } from './wb-edit.js';
import { createDraftEdit } from './draft-edit.js';
import { createDraftHistory } from './draft-history.js';
import { availableModels } from '../plan-card-model.js';
import {
  selectActiveRun,
  selectActiveRunId,
  selectGraphState,
  selectGraphView,
  selectNodeByStepId,
  selectSelectedNodeId,
  selectThreadTurns,
  selectViewedGraphView,
  selectViewedRunId,
} from '../store/selectors.js';

const SPLIT_KEY = 'icolink.split';
const CANVAS_KEY = 'icolink.canvas';
const LEGACY_KEY = 'icolink.legacy';
const NARROW_MQ = '(max-width: 899px)';
const COLLAPSE_MQ = '(max-width: 1279px)';

function reduceMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function parseRatio(raw, fallback = 0.6) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(0.75, Math.max(0.25, value));
}

export function createWorkbench(ctx) {
  const {
    store,
    state,
    ui,
    prefs = { get: () => '', set: () => {} },
    api,
    apiBlob,
    toast,
    errText,
    getRunStream,
    getWorkflowEditor = () => null,
    loadRun = null,
  } = ctx;

  const mainEl = document.querySelector('.main');
  const paneEl = document.getElementById('graph-pane');
  const splitterEl = document.getElementById('workbench-splitter');
  const canvasHost = document.getElementById('graph-canvas-host');
  const titleEl = document.getElementById('wf-title');
  const legacyBadge = document.getElementById('graph-legacy-badge');
  const draftBadge = document.getElementById('graph-draft-badge');
  const turnBadge = document.getElementById('graph-turn-badge');
  const turnPicker = document.getElementById('graph-turn-picker');
  const turnSelect = document.getElementById('graph-turn-select');
  const toggleBtn = document.getElementById('wb-toggle-canvas');
  const fullscreenItem = document.getElementById('wb-fullscreen-item');
  const railDot = document.getElementById('graph-rail-dot');
  const tabChat = document.getElementById('wb-tab-chat');
  const tabGraph = document.getElementById('wb-tab-graph');
  const tabGraphDot = document.getElementById('wb-tab-graph-dot');
  const viewWorkflowsEl = document.getElementById('view-workflows');
  const libraryEl = document.getElementById('side-workflows');
  const modeEditBtn = document.getElementById('wb-mode-edit');

  const legacyRequested =
    /[?&]legacy=1(?:&|$)/.test(String(window.location.search || '')) || prefs.get(LEGACY_KEY, '0') === '1';
  const inert = {
    handleStreamEvent: () => false,
    onRunShown: () => {},
    onRunCleared: () => {},
    onStreamStart: () => {},
    onView: () => {},
    openPalette: () => ui.prompt?.focus?.(),
  };
  if (legacyRequested) {
    document.body.classList.add('legacy-workbench');
    bindLegacyShortcuts(ui);
    return inert;
  }

  if (!canvasHost || !paneEl || !mainEl) {
    bindLegacyShortcuts(ui);
    return inert;
  }

  const rawViewer = createRawOutputViewer({ request: api, apiBlob, notify: toast, errorText: errText });
  const outputViewer = createOutputViewer({ request: api, notify: toast, errorText: errText });

  const sync = createGraphSync({
    store,
    requestGraph: async (runId) => api(`/api/runs/${encodeURIComponent(runId)}/graph`),
    requestThread: async (threadId) => api(`/api/threads/${encodeURIComponent(threadId)}`),
  });

  let viewSeq = 0;
  let lastRenderKey = '';
  let lastRenderedView = null;
  let draftSnapshot = null;

  function draftKeyOf(draftId) {
    return `draft:${draftId || ''}`;
  }

  /** 草稿图：后端按依赖深度分层投影坐标（左→右、并行同列），这里原样使用，保证连线不出错。 */
  function compactDraftView(view) {
    if (!view || view.mode !== 'draft') return view;
    const nodes = Array.isArray(view.nodes) ? view.nodes : [];
    if (!nodes.length) return view;
    const hasPositions = nodes.every(
      (node) =>
        node?.position &&
        Number.isFinite(Number(node.position.x)) &&
        Number.isFinite(Number(node.position.y)),
    );
    if (hasPositions) return view;
    return {
      ...view,
      nodes: nodes.map((node, index) => ({
        ...node,
        position: {
          x: CANVAS_NODE.padX + index * (CANVAS_NODE.width + CANVAS_NODE.gapX),
          y: CANVAS_NODE.padY,
        },
      })),
    };
  }

  /** 草稿图联动（F2）：左栏计划卡/对话改图/右栏编辑器更新后同步草稿图、编辑面板与版本抽屉。 */
  function onDraftUpdated() {
    const p = state.draftPlan;
    if (!p?.draft || !p?.graphView) return;
    if (['abandoned', 'running', 'ended', 'error'].includes(p.phase)) return;
    if (wbEdit?.isActive?.()) {
      wbEdit.persistCurrent();
      wbEdit.setActive(false);
    }
    if (draftSnapshot?.draft?.id && draftSnapshot.draft.id !== p.draft.id) {
      store.dispatch({ type: 'graph/remove', runId: draftKeyOf(draftSnapshot.draft.id) });
    }
    const graphView = compactDraftView(p.graphView);
    draftSnapshot = {
      draft: p.draft,
      graphView,
      threadId: p.threadId || p.draft.threadId || '',
    };
    store.dispatch({
      type: 'graph/snapshot',
      runId: draftKeyOf(p.draft.id),
      graphView,
      setViewed: false,
    });
    store.dispatch({ type: 'ui/setWbMode', mode: 'draft' });
    store.dispatch({ type: 'ui/setLibraryOpen', open: false });
    draftEditor?.syncDraft(p.draft);
    const selectedId = ctx.getDraftSelectedNode?.() || state.draftSelectedNodeId || '';
    const tasks = Array.isArray(p.draft.graph?.tasks) ? p.draft.graph.tasks : [];
    const stillExists = Boolean(selectedId && tasks.some((node) => node.id === selectedId));
    if (stillExists) {
      store.dispatch({
        type: 'ui/selectNode',
        nodeId: selectedId,
        openInspector: false,
        runId: draftKeyOf(p.draft.id),
        focusedPane: 'graph',
      });
    } else {
      store.dispatch({ type: 'ui/clearSelection' });
      inspector.close();
      highlightLeft(null);
    }
    if (draftHistory?.isOpen?.()) void draftHistory.handleDraftChanged?.();
    if (!window.matchMedia(NARROW_MQ).matches) {
      store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: false });
    } else {
      store.dispatch({ type: 'ui/setLayout', layout: 'chat' });
    }
    applyLayout();
    draftEditor?.render?.();
    renderGraph();
    if (stillExists) canvas.setSelected(selectedId);
    requestAnimationFrame(() => {
      canvas.fit();
      window.setTimeout(() => canvas.fit(), 140);
    });
  }

  function dropDraftView() {
    if (draftSnapshot?.draft?.id) {
      store.dispatch({ type: 'graph/remove', runId: draftKeyOf(draftSnapshot.draft.id) });
    }
    draftSnapshot = null;
  }

  function leaveDraftMode() {
    dropDraftView();
    store.dispatch({ type: 'ui/clearSelection' });
    inspector.close();
    highlightLeft(null);
    draftHistory?.close?.();
    draftEditor?.syncDraft(null);
    if (store.getState().ui.wbMode === 'draft') {
      store.dispatch({ type: 'ui/setWbMode', mode: 'run' });
      if (!selectViewedRunId(store.getState())) {
        store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: true });
      }
    }
    applyLayout();
    renderGraph();
  }

  function onDraftAbandoned() {
    leaveDraftMode();
  }

  function onDraftCleared() {
    leaveDraftMode();
  }

  const inspector = createNodeInspector({
    host: paneEl,
    request: api,
    notify: toast,
    errorText: errText,
    rawViewer,
    outputViewer,
    harnessName: (id) => ctx.harnessLabel?.(id) || id,
    onTabChange: (tab) => {
      store.dispatch({ type: 'ui/inspectorTab', tab });
    },
    onClose: () => {
      store.dispatch({ type: 'ui/inspectorOpen', open: false });
    },
    onLocateStep: () => {
      const stepId = store.getState().ui.selectedStepId;
      const target = stepId ? findLeftTarget(stepId) : null;
      target?.scrollIntoView?.({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
    },
    onBudget: () => {
      const strip = document.getElementById('budget-strip');
      if (!strip) return;
      strip.scrollIntoView?.({ block: 'nearest' });
      const button = strip.querySelector('button');
      if (button) button.focus();
      else toast(t('当前没有可操作的预算授权按钮'));
    },
    onRerunNode: async (node, { runId }) => {
      const taskId = node.taskId || node.id;
      const data = await api(
        `/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/rerun`,
        { method: 'POST', body: {} },
      );
      window.dispatchEvent(new CustomEvent('icolink:inbox-refresh'));
      if (data?.run?.id && typeof loadRun === 'function') {
        void Promise.resolve(loadRun(data.run.id)).catch((error) => {
          void error;
        });
      }
      return data;
    },
    onResolveHuman: async (node, action, { runId }) => {
      const taskId = node.taskId || node.id;
      const itemId = `review_human:${runId}:${taskId}`;
      const data = await api(`/api/inbox/${encodeURIComponent(itemId)}/resolve`, {
        method: 'POST',
        body: { action },
      });
      window.dispatchEvent(new CustomEvent('icolink:inbox-refresh'));
      try {
        await sync.loadGraph(runId, { setViewed: true });
      } catch {
        /* 图刷新失败不覆盖已处理结果 */
      }
      return data;
    },
  });

  const canvas = createGraphCanvas({
    host: canvasHost,
    onSelectNode: (nodeId) => {
      selectNode(nodeId, { source: 'canvas', openInspector: true });
    },
    onOpenInspector: (nodeId) => {
      selectNode(nodeId, { source: 'canvas', openInspector: true, focusInspector: true });
    },
    onClearSelection: () => clearSelection(),
    onRetry: () => {
      const runId = selectViewedRunId(store.getState());
      if (runId) sync.loadGraph(runId, { setViewed: true });
    },
    onLocateFailed: (nodeId) => selectNode(nodeId, { source: 'canvas', center: true, openInspector: true }),
    onLocateActive: (nodeId) => selectNode(nodeId, { source: 'canvas', center: true, openInspector: true }),
    harnessName: (id) => ctx.harnessLabel?.(id) || id,
  });

  const palette = createCommandPalette({
    onAction: (actionId) => runCommand(actionId),
  });

  window.addEventListener('icolink:open-node', (event) => {
    const detail = event?.detail || {};
    const nodeId = String(detail.nodeId || '');
    if (!nodeId) return;
    const resolveNodeId = () => {
      const view = currentGraphView();
      const nodes = Array.isArray(view?.nodes) ? view.nodes : [];
      const hit = nodes.find(
        (node) =>
          node &&
          (node.id === nodeId ||
            node.taskId === nodeId ||
            (Array.isArray(node.stepIds) && node.stepIds.includes(nodeId))),
      );
      return hit?.id || nodeId;
    };
    const open = () =>
      selectNode(resolveNodeId(), {
        source: 'run-card',
        openInspector: true,
        focusInspector: true,
      });
    const viewed = selectViewedRunId(store.getState());
    if (detail.runId && detail.runId !== viewed) {
      sync
        .loadGraph(detail.runId, { setViewed: true })
        .then(open)
        .catch((error) => {
          void error;
        });
    } else {
      open();
    }
  });

  const draftEditor = createDraftEdit({
    state,
    request: api,
    notify: toast,
    errorText: errText,
    getDraft: () => state.draftPlan?.draft || draftSnapshot?.draft || null,
    getSelectedNodeId: () => ctx.getDraftSelectedNode?.() || state.draftSelectedNodeId || '',
    getInlineEditingNodeId: () => ctx.getInlineEditingNodeId?.() || '',
    onTakeOverRightEdit: (nodeId) => ctx.closePlanInlineEdit?.(nodeId, { transfer: true }),
    clearSelectedNode: () => ctx.clearDraftNodeSelection?.(),
    adoptDraftData: (data, options) => ctx.applyDraftData?.(data, options),
    getMode: () => store.getState().ui.wbMode,
  });
  const draftHistory = createDraftHistory({
    request: api,
    notify: toast,
    errorText: errText,
    getDraft: () => state.draftPlan?.draft || draftSnapshot?.draft || null,
    getModels: (draft) => availableModels(draft, state.harnesses || []),
    applyRolledBack: (data, options) => ctx.applyDraftData?.(data, options),
  });
  draftEditor.bind();
  draftHistory.bind();

  // ── 右侧工作台：简化编辑（复用 workflow editor 实例，统一 store drafts） ──
  function activeRunForEdit() {
    const s = store.getState();
    const viewed = selectViewedRunId(s);
    if (viewed && s.runs[viewed]) return s.runs[viewed];
    return selectActiveRun(s);
  }

  function currentThreadKey() {
    const run = activeRunForEdit();
    return run ? String(run.threadId || run.id || 'new') : 'new';
  }

  const editor = getWorkflowEditor();
  const wbEdit = createWbEdit({
    store,
    editor,
    toast,
    errText,
    getThreadKey: currentThreadKey,
    getRun: activeRunForEdit,
    onModeRequest: (mode) => {
      store.dispatch({ type: 'ui/setWbMode', mode });
      if (mode === 'edit') {
        store.dispatch({ type: 'ui/setLibraryOpen', open: false });
      }
      renderGraph();
      if (mode === 'edit') fitEditorSoon();
      else requestAnimationFrame(() => canvas.fit());
    },
    onLibraryRequest: (open) => {
      void openLibrary(open);
    },
    onMessage: (message) => {
      store.dispatch({ type: 'ui/wbMessage', message });
    },
  });

  /** 编辑态画布适配：布局/栏宽动画结束后再量尺寸，避免 R3 打开编辑时节点被左右裁切。 */
  function fitEditorSoon() {
    const run = () => {
      if (store.getState().ui.wbMode === 'edit') editor?.fitView?.({ contain: true });
    };
    requestAnimationFrame(() => {
      run();
      window.setTimeout(run, 80);
      window.setTimeout(run, 280);
    });
  }

  /** 显式打开右侧工作台：展开右栏，窄屏切到画布页签。 */
  function revealWorkbench() {
    if (store.getState().ui.graphCollapsed) {
      store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: false });
    }
    if (window.matchMedia(NARROW_MQ).matches) {
      store.dispatch({ type: 'ui/setLayout', layout: 'graph' });
    }
    applyLayout();
  }

  async function openLibrary(open) {
    if (open) {
      wbEdit.closeMenus();
      try {
        await wbEdit.ensureLibrary();
      } catch (error) {
        toast(errText(error), 'error');
        return;
      }
      store.dispatch({ type: 'ui/setLibraryOpen', open: true });
      revealWorkbench();
      applyLayout();
      window.setTimeout(() => {
        document.getElementById('wb-library-close')?.focus?.();
      }, 0);
    } else {
      store.dispatch({ type: 'ui/setLibraryOpen', open: false });
      applyLayout();
      document.getElementById('wb-more-btn')?.focus?.();
      fitEditorSoon();
    }
  }

  async function openBlankFlow() {
    wbEdit.closeMenus();
    wbEdit.persistCurrent();
    revealWorkbench();
    try {
      await wbEdit.openBlank();
      applyLayout();
      fitEditorSoon();
    } catch (error) {
      toast(errText(error), 'error');
    }
  }

  async function openTemplates() {
    wbEdit.closeMenus();
    revealWorkbench();
    await openLibrary(true);
  }

  async function enterEditMode() {
    if (store.getState().ui.wbMode === 'edit' && wbEdit.isActive()) {
      revealWorkbench();
      applyLayout();
      return;
    }
    try {
      await wbEdit.restoreForThread(activeRunForEdit(), currentThreadKey());
      store.dispatch({ type: 'ui/setWbMode', mode: 'edit' });
      store.dispatch({ type: 'ui/setLibraryOpen', open: false });
      revealWorkbench();
      renderGraph();
      fitEditorSoon();
    } catch (error) {
      toast(errText(error), 'error');
    }
  }

  function enterRunMode() {
    wbEdit.persistCurrent();
    wbEdit.setActive(false);
    wbEdit.closeMenus();
    store.dispatch({ type: 'ui/setWbMode', mode: 'run' });
    store.dispatch({ type: 'ui/setLibraryOpen', open: false });
    renderGraph();
    requestAnimationFrame(() => {
      canvas.fit();
      window.setTimeout(() => canvas.fit(), 160);
    });
  }

  function onNewSession() {
    dropDraftView();
    wbEdit.persistCurrent();
    wbEdit.setActive(false);
    wbEdit.closeMenus();
    store.dispatch({ type: 'ui/setWbMode', mode: 'run' });
    store.dispatch({ type: 'ui/setLibraryOpen', open: false });
    // 新建/空会话不显示右栏：等真正发起运行或从「+」显式打开流程/模板再展开。
    store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: true });
    store.dispatch({ type: 'ui/wbClearMessages' });
    store.dispatch({ type: 'ui/wbSelection', nodeId: '' });
    applyLayout();
    renderGraph();
  }

  function onWorkflowRunStarted(runId, run) {
    if (!run?.id) return;
    dropDraftView();
    const threadId = String(run.threadId || run.id || '');
    wbEdit.persistDraftTo(threadId);
    wbEdit.setActive(false);
    store.dispatch({ type: 'ui/setWbMode', mode: 'run' });
    store.dispatch({ type: 'ui/setLibraryOpen', open: false });
    store.dispatch({
      type: 'ui/wbMessage',
      message: { id: 'wb-run-started', kind: 'ok', text: t('已从工作流启动运行') },
    });
    if (typeof loadRun === 'function') {
      Promise.resolve(loadRun(runId)).catch((error) => {
        if (error?.code !== 'unauthorized') toast(errText(error), 'error');
      });
    } else {
      onRunShown(run);
    }
  }

  function editDirtyGuard() {
    return {
      isDirty: () => wbEdit.isActive() && Boolean(editor?.isDirty?.()),
      saveNow: () => editor?.saveNow?.(),
      discard: () => editor?.discard?.(),
      describeDirty: () => editor?.describeDirty?.() || t('离开后这些修改会丢失。'),
    };
  }

  function currentGraphView() {
    return selectViewedGraphView(store.getState());
  }

  function viewedRunId() {
    return selectViewedRunId(store.getState());
  }

  function findLeftTarget(stepId) {
    if (!stepId) return null;
    const safe = String(stepId).replace(/["\\]/g, '\\$&');
    return (
      document.querySelector(`#channels .channel[data-step-id="${safe}"]`) ||
      document.querySelector(`.run-task[data-step-id="${safe}"]`) ||
      null
    );
  }

  function leftTargetsForNode(node) {
    if (!node) return [];
    const ids = new Set();
    if (node.stepId) ids.add(node.stepId);
    for (const id of node.stepIds || []) ids.add(id);
    const targets = [];
    for (const id of ids) {
      const safe = String(id).replace(/["\\]/g, '\\$&');
      for (const el of document.querySelectorAll(
        `#channels .channel[data-step-id="${safe}"], .run-task[data-step-id="${safe}"]`,
      )) {
        targets.push(el);
      }
    }
    if ((node.role === 'synthesizer' || node.kind === 'summary') && ui.synthesis) targets.push(ui.synthesis);
    return targets;
  }

  function highlightLeft(node, { scroll = false } = {}) {
    for (const el of document.querySelectorAll('#stage .is-linked')) {
      el.classList.remove('is-linked');
      el.removeAttribute('data-linked-node');
    }
    if (!node) return;
    const targets = leftTargetsForNode(node);
    for (const el of targets) {
      el.classList.add('is-linked');
      el.dataset.linkedNode = node.id;
    }
    if (scroll && targets[0] && typeof targets[0].scrollIntoView === 'function') {
      targets[0].scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
    }
  }

  function selectNode(
    nodeId,
    { openInspector = false, center = false, source = '', focusInspector = false } = {},
  ) {
    if (store.getState().ui.wbMode === 'draft') {
      const currentSelectedId = ctx.getDraftSelectedNode?.() || state.draftSelectedNodeId || '';
      if (nodeId !== currentSelectedId && draftEditor?.isDirty?.()) {
        draftEditor.showUnsavedWarning?.();
        if (currentSelectedId) canvas.setSelected(currentSelectedId);
        return;
      }
      store.dispatch({
        type: 'ui/selectNode',
        nodeId: nodeId || '',
        openInspector: false,
        runId: draftKeyOf(draftSnapshot?.draft?.id || ''),
        focusedPane: 'graph',
      });
      canvas.setSelected(nodeId || '', { center, focus: false });
      draftEditor?.selectNode?.(nodeId || '');
      ctx.onDraftNodeSelected?.(nodeId || '');
      renderGraph();
      return;
    }
    const view = currentGraphView();
    const offset =
      !source && document.activeElement && document.activeElement.classList?.contains('is-linked')
        ? 'left'
        : source;
    store.dispatch({
      type: 'ui/selectNode',
      nodeId,
      openInspector,
      runId: viewedRunId(),
      focusedPane: 'graph',
    });
    const node = (view?.nodes || []).find((item) => item.id === nodeId) || null;
    canvas.setSelected(nodeId, { center: center || offset === 'left', focus: false });
    highlightLeft(node, { scroll: offset === 'left' });
    if (node && (openInspector || inspector.isOpen())) {
      const runId = viewedRunId();
      const graphView = currentGraphView();
      inspector.open({ runId, node, graphView, tab: store.getState().ui.inspectorTab });
      if (focusInspector) document.querySelector('#inspector-close')?.focus?.();
    }
  }

  function clearSelection() {
    const inDraft = store.getState().ui.wbMode === 'draft';
    if (inDraft && draftEditor?.isDirty?.()) {
      draftEditor.showUnsavedWarning?.();
      const currentSelectedId = ctx.getDraftSelectedNode?.() || state.draftSelectedNodeId || '';
      if (currentSelectedId) canvas.setSelected(currentSelectedId);
      return;
    }
    store.dispatch({ type: 'ui/clearSelection' });
    canvas.setSelected(null);
    highlightLeft(null);
    if (inDraft) {
      draftEditor?.selectNode?.('');
      ctx.onDraftNodeSelected?.('');
      renderGraph();
      return;
    }
    inspector.close();
  }

  function openBlackboard(runId, preferredNodeId = '') {
    const targetRunId = runId || viewedRunId();
    if (!targetRunId) return false;
    const view = selectGraphView(store.getState(), targetRunId) || currentGraphView();
    const nodes = Array.isArray(view?.nodes) ? view.nodes : [];
    const preferred = String(preferredNodeId || '');
    const node =
      nodes.find((item) => item.id === preferred) ||
      nodes.find((item) => item.taskId && item.taskId === preferred) ||
      nodes[0];
    if (!node) return false;
    revealWorkbench();
    selectNode(node.id, { openInspector: true, source: 'left', center: false });
    inspector.setTab('blackboard');
    store.dispatch({ type: 'ui/inspectorTab', tab: 'blackboard' });
    window.setTimeout(() => {
      document.querySelector('#node-inspector .inspector-tab[data-tab="blackboard"]')?.focus?.();
    }, 0);
    return true;
  }

  function shouldAdoptDraftEvents() {
    return Boolean(draftEditor?.isInspectorOpen?.() || draftHistory?.isOpen?.());
  }

  function onInlineEditChange() {
    draftEditor?.render?.();
  }

  function warnUnsavedRightEdit() {
    draftEditor?.showUnsavedWarning?.();
  }

  function hasUnsavedRightEdit(nodeId) {
    if (nodeId) return draftEditor?.isDirtyForNode?.(nodeId) === true;
    return draftEditor?.isDirty?.() === true;
  }

  function syncDraftSelection(nodeId) {
    if (store.getState().ui.wbMode !== 'draft') return;
    const currentSelectedId = ctx.getDraftSelectedNode?.() || state.draftSelectedNodeId || '';
    if (nodeId !== currentSelectedId && draftEditor?.isDirty?.()) {
      draftEditor.showUnsavedWarning?.();
      return;
    }
    const key = draftKeyOf(draftSnapshot?.draft?.id || '');
    if (nodeId) {
      store.dispatch({
        type: 'ui/selectNode',
        nodeId,
        openInspector: false,
        runId: key,
        focusedPane: 'graph',
      });
      canvas.setSelected(nodeId, { center: false, focus: false });
    } else {
      store.dispatch({ type: 'ui/clearSelection' });
      canvas.setSelected(null);
    }
    draftEditor?.selectNode?.(nodeId || '');
    draftEditor?.render?.();
    renderGraph();
  }

  // ── 布局 ─────────────────────────────────────────────────────
  function applyLayout() {
    const uiState = store.getState().ui;
    const mode = uiState.wbMode === 'edit' ? 'edit' : uiState.wbMode === 'draft' ? 'draft' : 'run';
    const baseRatio = parseRatio(uiState.splitRatio, 0.6);
    // 编辑态默认把右栏放宽到约 55%（左 45%）；用户手动拖过就完全听用户的。
    const ratio = mode === 'edit' && prefs.get(SPLIT_KEY, '') === '' ? Math.min(baseRatio, 0.45) : baseRatio;
    mainEl.style.setProperty('--wb-ratio', String(ratio));
    mainEl.classList.toggle('is-graph-collapsed', uiState.graphCollapsed && !uiState.graphFullscreen);
    mainEl.classList.toggle('is-graph-full', uiState.graphFullscreen);
    mainEl.dataset.wbTab = uiState.layout === 'graph' ? 'graph' : 'chat';
    const collapsed = uiState.graphCollapsed && !uiState.graphFullscreen;
    paneEl.dataset.mode = mode;
    paneEl.classList.toggle('is-library-open', uiState.wbLibraryOpen === true);
    if (viewWorkflowsEl) viewWorkflowsEl.hidden = mode !== 'edit';
    if (canvasHost) canvasHost.hidden = mode === 'edit';
    if (libraryEl) libraryEl.hidden = uiState.wbLibraryOpen !== true;
    if (splitterEl) {
      splitterEl.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      splitterEl.setAttribute('aria-valuemin', '25');
      splitterEl.setAttribute('aria-valuemax', '75');
      splitterEl.setAttribute('aria-valuetext', t('对话区占 {n}%', { n: Math.round(ratio * 100) }));
    }
    if (tabChat) {
      tabChat.setAttribute('aria-selected', String(uiState.layout !== 'graph'));
      tabChat.tabIndex = uiState.layout !== 'graph' ? 0 : -1;
    }
    if (tabGraph) {
      tabGraph.setAttribute('aria-selected', String(uiState.layout === 'graph'));
      tabGraph.tabIndex = uiState.layout === 'graph' ? 0 : -1;
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(!collapsed));
      toggleBtn.setAttribute('aria-pressed', String(!collapsed));
      const label = collapsed ? t('展开画布') : t('收起画布');
      toggleBtn.setAttribute('aria-label', label);
      toggleBtn.title = label;
    }
    if (fullscreenItem) {
      fullscreenItem.textContent = uiState.graphFullscreen ? t('退出全屏画布') : t('全屏画布');
    }
    if (paneEl) paneEl.hidden = document.body.dataset.view && document.body.dataset.view !== 'sessions';
    wbEdit?.renderSystem?.();
    draftEditor?.render?.();
  }

  function setRatio(ratio, { persist = true } = {}) {
    store.dispatch({ type: 'ui/setSplitRatio', ratio });
    if (persist) prefs.set(SPLIT_KEY, String(parseRatio(ratio)));
    applyLayout();
  }

  function toggleCollapsed(force) {
    const uiState = store.getState().ui;
    const narrow = window.matchMedia(NARROW_MQ).matches;
    if (narrow && !document.body.classList.contains('legacy-workbench')) {
      const nextLayout = uiState.layout === 'graph' ? 'chat' : 'graph';
      store.dispatch({ type: 'ui/setLayout', layout: nextLayout });
      prefs.set(CANVAS_KEY, nextLayout === 'graph' ? 'open' : 'collapsed');
      applyLayout();
      if (nextLayout === 'graph') {
        if (store.getState().ui.wbMode === 'edit') fitEditorSoon();
        else requestAnimationFrame(() => canvas.fit());
      }
      return;
    }
    const next = typeof force === 'boolean' ? force : !uiState.graphCollapsed;
    store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: next });
    prefs.set(CANVAS_KEY, next ? 'collapsed' : 'open');
    applyLayout();
    if (!next) {
      if (store.getState().ui.wbMode === 'edit') fitEditorSoon();
      else {
        requestAnimationFrame(() => {
          canvas.fit();
          window.setTimeout(() => canvas.fit(), 160);
        });
      }
    }
  }

  function setFullscreen(next) {
    const uiState = store.getState().ui;
    const target = typeof next === 'boolean' ? next : !uiState.graphFullscreen;
    if (window.matchMedia(NARROW_MQ).matches) {
      // 窄屏没有“全屏画布”概念：进入时等价切到画布页签，退出时清掉遗留全屏态。
      if (target) {
        store.dispatch({ type: 'ui/setGraphFullscreen', fullscreen: false });
        store.dispatch({ type: 'ui/setLayout', layout: 'graph' });
        applyLayout();
        requestAnimationFrame(() => canvas.fit());
      } else if (uiState.graphFullscreen) {
        store.dispatch({ type: 'ui/setGraphFullscreen', fullscreen: false });
        applyLayout();
      }
      return;
    }
    store.dispatch({ type: 'ui/setGraphFullscreen', fullscreen: target });
    applyLayout();
    if (target) requestAnimationFrame(() => canvas.fit());
  }

  // ── 画布渲染与联动 ─────────────────────────────────────────
  function renderGraph() {
    const storeState = store.getState();
    const isDraft = storeState.ui.wbMode === 'draft' && Boolean(draftSnapshot);
    const draftKey = isDraft ? draftKeyOf(draftSnapshot.draft.id) : '';
    const runId = isDraft ? draftKey : selectViewedRunId(storeState);
    const view = isDraft
      ? selectGraphView(storeState, draftKey) || draftSnapshot.graphView
      : selectViewedGraphView(storeState);
    const gState = isDraft ? { status: 'ready', error: '' } : selectGraphState(storeState, runId);
    const selectedId = selectSelectedNodeId(storeState);
    const loading = !isDraft && gState.status === 'loading' && !view;
    const error = gState.status === 'error' ? gState.error || t('加载失败') : '';
    const activeRun = selectActiveRun(storeState);
    const isHistorical =
      !isDraft &&
      Boolean(storeState.ui.viewedTurnRunId) &&
      storeState.ui.viewedTurnRunId !== selectActiveRunId(storeState);
    const threads = storeState.threads?.byId || {};
    const renderKey = JSON.stringify([
      runId,
      isDraft,
      draftSnapshot?.draft?.revision || 0,
      draftSnapshot?.draft?.title || '',
      storeState.ui.wbMode,
      view?.runId || '',
      view?.revision || '',
      view?.legacy === true,
      gState.status,
      error,
      selectedId,
      storeState.ui.inspectorOpen,
      storeState.ui.layout,
      storeState.ui.graphCollapsed,
      storeState.ui.graphFullscreen,
      isHistorical,
      activeRun?.id || '',
      activeRun?.state || '',
      Object.values(threads).map((thread) => [
        thread.threadId,
        (thread.turns || []).map((turn) => [turn.runId, turn.state || '']),
      ]),
    ]);
    if (renderKey === lastRenderKey && view === lastRenderedView) return;
    lastRenderKey = renderKey;
    lastRenderedView = view;
    canvas.render(view, {
      selectedNodeId: isDraft ? selectedId : selectedId,
      loading,
      error,
      status: isDraft ? '' : workbenchRunStatus(view),
    });
    if (titleEl && storeState.ui.wbMode !== 'edit') {
      if (isDraft) {
        titleEl.textContent = draftSnapshot.draft.title || t('草稿计划');
      } else {
        const runMeta = storeState.runs?.[runId] || activeRun;
        titleEl.textContent = isHistorical
          ? t('历史回合图')
          : runMeta?.workflowName ||
            runMeta?.workflowSnapshot?.name ||
            runMeta?.title ||
            draftSnapshot?.draft?.title ||
            activeRun?.title ||
            t('未命名流程');
      }
    }
    if (draftBadge) {
      draftBadge.hidden = true;
      draftBadge.textContent = '';
      draftBadge.removeAttribute('title');
    }
    if (turnBadge) {
      turnBadge.hidden = isDraft ? true : !isHistorical;
      if (isHistorical) turnBadge.textContent = t('只读查看');
    }
    if (legacyBadge) {
      legacyBadge.hidden = isDraft || !view?.legacy;
      if (!isDraft && view?.legacy)
        legacyBadge.textContent = t(view.labels?.legacyNotice || '旧模式推导视图');
    }
    if (isDraft) {
      if (turnPicker) turnPicker.hidden = true;
      if (inspector.isOpen()) inspector.close();
    } else {
      renderTurnPicker(storeState, runId);
    }
    // 故障/待人工状态点：折叠态与窄屏页签可见
    const failed = isDraft
      ? 0
      : (view?.counts?.failed || 0) + (view?.counts?.needsHuman || 0) + (view?.budget?.paused ? 1 : 0);
    if (railDot) {
      railDot.hidden = !failed;
      railDot.classList.toggle('is-failed', failed > 0);
    }
    if (tabGraphDot) {
      tabGraphDot.hidden = !failed;
      tabGraphDot.textContent = failed ? String(failed) : '';
    }
    const selectedNode =
      !isDraft && selectedId ? (view?.nodes || []).find((node) => node.id === selectedId) : null;
    if (!isDraft && inspector.isOpen()) {
      if (selectedNode) inspector.updateNode(selectedNode, view);
      else inspector.close();
    }
    if (!isDraft && selectedNode) {
      canvas.setSelected(selectedNode.id);
      highlightLeft(selectedNode);
    }
    if (!isDraft && activeRun && view && view.runId === activeRun.id) {
      canvas.root.dataset.runState = String(view.state || '');
    }
  }

  function renderTurnPicker(storeState, viewedId) {
    if (!turnPicker || !turnSelect) return;
    const activeRun = selectActiveRun(storeState);
    const threadId = activeRun?.threadId || activeRun?.id || '';
    const turns = selectThreadTurns(storeState, threadId);
    if (!turns || turns.length <= 1) {
      turnPicker.hidden = true;
      return;
    }
    turnPicker.hidden = false;
    const sig = `${turns.map((item) => `${item.runId}:${item.turn}:${item.state || ''}`).join('|')}|${viewedId}`;
    if (turnSelect.dataset.sig !== sig) {
      turnSelect.dataset.sig = sig;
      turnSelect.replaceChildren(
        ...turns.map((item) => {
          const option = elem(
            'option',
            null,
            t('第 {n} 轮 · {state}', { n: item.turn, state: item.state || '' }),
          );
          option.value = item.runId;
          return option;
        }),
      );
    }
    if (viewedId) turnSelect.value = viewedId;
  }

  async function selectTurn(runId) {
    const stateNow = store.getState();
    const activeId = selectActiveRunId(stateNow);
    if (!runId) return;
    canvas.setSelected(null);
    highlightLeft(null);
    inspector.close();
    if (runId === activeId) {
      store.dispatch({ type: 'ui/setViewedRun', runId, isCurrent: true });
      await sync.loadGraph(runId, { setViewed: false });
    } else {
      store.dispatch({ type: 'ui/setViewedRun', runId, isCurrent: false });
      await sync.loadGraph(runId, { setViewed: true });
    }
    renderGraph();
  }

  // ── 运行生命周期钩子 ───────────────────────────────────────
  function onRunShown(run) {
    if (!run?.id) return;
    dropDraftView();
    if (wbEdit?.isActive?.()) {
      wbEdit.persistCurrent();
      wbEdit.setActive(false);
    }
    wbEdit?.closeMenus?.();
    store.dispatch({ type: 'ui/setWbMode', mode: 'run' });
    store.dispatch({ type: 'ui/setLibraryOpen', open: false });
    // 回到已有运行：按用户偏好/宽度默认展开或收起右栏（空会话的强制折叠不沿用）。
    const canvasPref = prefs.get(CANVAS_KEY, '');
    const collapseForRun =
      canvasPref === 'collapsed'
        ? true
        : canvasPref === 'open'
          ? false
          : window.matchMedia(COLLAPSE_MQ).matches;
    store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: collapseForRun });
    const threadId = run.threadId || run.id;
    sync.activate(run.id, { threadId });
    store.dispatch({ type: 'run/snapshot', run });
    store.dispatch({ type: 'ui/setViewedRun', runId: run.id, isCurrent: true });
    store.dispatch({ type: 'ui/clearSelection' });
    highlightLeft(null);
    inspector.clear();
    const seq = (viewSeq += 1);
    sync.loadGraph(run.id, { setViewed: false }).then(() => {
      if (seq !== viewSeq) return;
      renderGraph();
      requestAnimationFrame(() => canvas.fit());
    });
    sync.loadThread(threadId).then(() => renderGraph());
    const terminal = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state || ''));
    if (!terminal) sync.startPolling(run.id);
    else sync.stopPolling();
    renderGraph();
  }

  function onRunCleared() {
    viewSeq += 1;
    dropDraftView();
    sync.activate('');
    sync.stop();
    store.dispatch({ type: 'compat/clear' });
    highlightLeft(null);
    inspector.clear();
    renderGraph();
  }

  function onStreamStart(runId) {
    sync.markReconnect(runId);
    if (runId) sync.startPolling(runId);
  }

  function handleStreamEvent(event) {
    if (!event || typeof event !== 'object') return false;
    // store 派发会经订阅者按 rAF 合并渲染；这里不再每个 chunk/ping 同步重画。
    const handled = sync.handleEvent(event);
    if (event.v === 2 && typeof ctx.onDraftStreamEvent === 'function') {
      ctx.onDraftStreamEvent(event);
    }
    return handled;
  }

  function onView(name) {
    lastRenderKey = '';
    lastRenderedView = null;
    const sessions = name === 'sessions';
    if (!sessions) editor?.suspend?.();
    applyLayout();
    if (paneEl) paneEl.hidden = !sessions;
    if (splitterEl) splitterEl.hidden = !sessions;
    wbEdit?.renderSystem?.();
    if (sessions) {
      editor?.resumePolling?.();
      if (store.getState().ui.wbMode === 'edit') fitEditorSoon();
      else {
        requestAnimationFrame(() => {
          canvas.fit();
          window.setTimeout(() => canvas.fit(), 160);
        });
      }
    }
  }

  // ── 命令面板与快捷键 ───────────────────────────────────────
  function runCommand(actionId) {
    return runPaletteAction(actionId, {
      ui,
      store,
      getRunStream,
      canvas,
      currentGraphView,
      selectNode,
      clearSelection,
      toggleCollapsed,
      setFullscreen,
      toast,
    });
  }

  function isTypingTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || '');
  }

  function onKeydown(event) {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && !event.altKey && event.key.toLowerCase() === 'k' && !event.shiftKey) {
      if (palette.isOpen()) {
        event.preventDefault();
        event.stopPropagation();
        palette.close();
        return;
      }
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      palette.open();
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    if (meta && !event.altKey && event.key.toLowerCase() === 'l' && !event.shiftKey) {
      event.preventDefault();
      ui.prompt?.focus?.();
      ui.prompt?.select?.();
      return;
    }
    if (meta && event.shiftKey && event.key.toLowerCase() === 'g') {
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      toggleCollapsed();
      return;
    }
    if (meta && event.key === '\\') {
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      setFullscreen();
      return;
    }
    if (event.key === 'Escape') {
      if (document.body.dataset.view && document.body.dataset.view !== 'sessions') return;
      if (wbEdit.closeMenus({ focus: true })) {
        event.preventDefault();
        return;
      }
      const uiState = store.getState().ui;
      if (uiState.wbLibraryOpen) {
        event.preventDefault();
        void openLibrary(false);
        return;
      }
      if (uiState.graphFullscreen) {
        event.preventDefault();
        setFullscreen(false);
        return;
      }
      if (uiState.wbMode === 'edit') {
        if (editor?.isInspectorOpen?.()) {
          event.preventDefault();
          editor.closeInspector();
        }
        return;
      }
      if (inspector.isOpen()) {
        event.preventDefault();
        clearSelection();
        return;
      }
      if (uiState.selectedNodeId) {
        event.preventDefault();
        clearSelection();
      }
      return;
    }
    if (document.body.dataset.view && document.body.dataset.view !== 'sessions') return;
    if (isTypingTarget(event.target)) return;
    if (event.key.toLowerCase() === 'f' && !meta && !event.altKey) {
      const paneFocused = paneEl.contains(document.activeElement) || document.activeElement === paneEl;
      if (paneFocused) {
        event.preventDefault();
        canvas.fit();
      }
    }
  }

  // ── DOM 事件绑定 ───────────────────────────────────────────
  function bindLayoutEvents() {
    if (splitterEl) {
      let dragging = false;
      const updateFromClientX = (clientX, persist = true) => {
        const rect = mainEl.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = (clientX - rect.left) / rect.width;
        setRatio(ratio, { persist });
      };
      splitterEl.addEventListener('pointerdown', (event) => {
        if (window.matchMedia(NARROW_MQ).matches) return;
        dragging = true;
        splitterEl.setPointerCapture?.(event.pointerId);
        mainEl.classList.add('is-resizing');
        event.preventDefault();
      });
      splitterEl.addEventListener('pointermove', (event) => {
        if (!dragging) return;
        // 拖拽过程只更新视觉，松手时再落一次偏好，避免每个 pointermove 同步写 localStorage。
        updateFromClientX(event.clientX, false);
      });
      const end = () => {
        if (!dragging) return;
        dragging = false;
        mainEl.classList.remove('is-resizing');
        setRatio(store.getState().ui.splitRatio);
      };
      splitterEl.addEventListener('pointerup', end);
      splitterEl.addEventListener('pointercancel', end);
      splitterEl.addEventListener('keydown', (event) => {
        const uiState = store.getState().ui;
        const base = parseRatio(uiState.splitRatio, 0.6);
        // 键盘微调与当前实际显示的比例一致（编辑态未手动拖拽时默认左 45%）。
        const current =
          uiState.wbMode === 'edit' && prefs.get(SPLIT_KEY, '') === '' ? Math.min(base, 0.45) : base;
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          setRatio(current - 0.02);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          setRatio(current + 0.02);
        } else if (event.key === 'Home') {
          event.preventDefault();
          setRatio(0.25);
        } else if (event.key === 'End') {
          event.preventDefault();
          setRatio(0.75);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleCollapsed();
        }
      });
    }
    toggleBtn?.addEventListener('click', () => toggleCollapsed());
    fullscreenItem?.addEventListener('click', () => {
      wbEdit.closeMenus();
      setFullscreen();
    });
    const switchTab = (layout) => {
      store.dispatch({ type: 'ui/setLayout', layout });
      applyLayout();
      if (layout === 'graph') {
        if (store.getState().ui.wbMode === 'edit') fitEditorSoon();
        else requestAnimationFrame(() => canvas.fit());
      }
    };
    tabChat?.addEventListener('click', () => switchTab('chat'));
    tabGraph?.addEventListener('click', () => switchTab('graph'));
    tabChat?.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        switchTab('graph');
        tabGraph?.focus();
      }
    });
    tabGraph?.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        switchTab('chat');
        tabChat?.focus();
      }
    });
    turnSelect?.addEventListener('change', () => {
      selectTurn(turnSelect.value);
    });
    modeEditBtn?.addEventListener('click', () => {
      void enterEditMode();
    });
    document.getElementById('draft-history-btn')?.addEventListener('click', (event) => {
      event.stopPropagation();
      const more = document.getElementById('wb-more-btn');
      wbEdit.closeMenus();
      void draftHistory.open(more);
    });
  }

  function bindLinkageEvents() {
    ui.stage?.addEventListener('click', (event) => {
      if (document.body.dataset.view && document.body.dataset.view !== 'sessions') return;
      const interactive = event.target.closest?.(
        'button, a, input, select, textarea, summary, details, [role="button"]',
      );
      if (interactive && !interactive.classList.contains('channel')) {
        // 卡片内的按钮（复制/原始输出等）仍只做原动作，不抢联选。
        if (interactive.closest('.run-task') || interactive.closest('.channel')) return;
      }
      const holder = event.target.closest?.('[data-step-id]');
      const stepId = holder?.dataset?.stepId || '';
      if (!stepId) return;
      const storeState = store.getState();
      const node = selectNodeByStepId(storeState, stepId, viewedRunId());
      if (!node) return;
      store.dispatch({ type: 'ui/focusedPane', pane: 'graph' });
      selectNode(node.id, { source: 'left', openInspector: false });
      const view = currentGraphView();
      const full = (view?.nodes || []).find((item) => item.id === node.id);
      canvas.setSelected(node.id, { center: true });
      highlightLeft(full || node, { scroll: false });
    });
  }

  // 左侧频道/任务列表重建后，维持当前选中节点的高亮与 data-node-id 标注。
  function resyncLinkageAttributes() {
    const view = currentGraphView();
    if (!view) return;
    const selectedId = selectSelectedNodeId(store.getState());
    if (selectedId) {
      const node = (view.nodes || []).find((item) => item.id === selectedId);
      if (node) highlightLeft(node);
    }
  }

  let observer = null;
  function observeStage() {
    if (typeof MutationObserver !== 'function' || !ui.stage) return;
    let scheduled = false;
    observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        resyncLinkageAttributes();
      });
    });
    observer.observe(ui.stage, { childList: true, subtree: true });
  }

  function setupPreferences() {
    const savedRatio = prefs.get(SPLIT_KEY, '');
    if (savedRatio !== '') {
      store.dispatch({ type: 'ui/setSplitRatio', ratio: parseRatio(savedRatio, 0.6) });
    }
    const savedCanvas = prefs.get(CANVAS_KEY, '');
    if (savedCanvas === 'collapsed') store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: true });
    else if (savedCanvas === 'open') store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: false });
    // 默认收起：空会话不显示右栏；打开具体运行时 onRunShown 再按宽度/偏好决定展开。
    else store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: true });
  }

  function init() {
    setupPreferences();
    wbEdit.bind();
    bindLayoutEvents();
    bindLinkageEvents();
    observeStage();
    document.addEventListener('keydown', onKeydown);
    store.subscribe(() => {
      applyLayout();
      renderGraph();
    });
    const narrowMq = window.matchMedia(NARROW_MQ);
    narrowMq.addEventListener?.('change', (event) => {
      if (event.matches && store.getState().ui.graphFullscreen) {
        store.dispatch({ type: 'ui/setGraphFullscreen', fullscreen: false });
      }
      applyLayout();
      renderGraph();
    });
    // <1280 默认折叠右栏；用户手动切换过（有 canvas 偏好）则尊重用户选择。
    window.matchMedia(COLLAPSE_MQ).addEventListener?.('change', (event) => {
      if (prefs.get(CANVAS_KEY, '') !== '') return;
      if (!event.matches && ui.window?.classList.contains('is-empty-session')) return;
      store.dispatch({ type: 'ui/setGraphCollapsed', collapsed: event.matches });
      applyLayout();
      if (!event.matches) requestAnimationFrame(() => canvas.fit());
    });
    window.addEventListener('beforeunload', () => observer?.disconnect());
    applyLayout();
    renderGraph();
  }

  init();

  return {
    handleStreamEvent,
    onRunShown,
    onRunCleared,
    onDraftUpdated,
    onDraftAbandoned,
    onDraftCleared,
    onStreamStart,
    onView,
    onNewSession,
    onWorkflowRunStarted,
    openBlankFlow,
    openTemplates,
    dirtyGuard: editDirtyGuard,
    openLibrary,
    enterEditMode,
    enterRunMode,
    wbEdit,
    toggleCollapsed,
    setFullscreen,
    selectNode,
    clearSelection,
    openBlackboard,
    syncDraftSelection,
    onInlineEditChange,
    hasUnsavedRightEdit,
    warnUnsavedRightEdit,
    shouldAdoptDraftEvents,
    openPalette: () => palette.open(),
    getCurrentGraphView: () => currentGraphView(),
    getCanvas: () => canvas,
    getInspector: () => inspector,
    getSync: () => sync,
    renderGraph,
    applyLayout,
  };
}
