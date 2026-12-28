/* icolink · 可视化工作流编辑器（A-404）
   零依赖、零构建。节点位置用绝对坐标，连线用一层 SVG；所有动态文本走
   textContent，不拼 HTML 字符串。 */

import { t } from './i18n.js';
import { cancelPointerGestures } from './pointer-gesture.js';
import { askConfirm } from './confirm.js';
import { connect, disconnect, ensurePositions, nodesFromTemplate, removeNodes } from './workflow-model.js';
import { applyGraphPatch as applyPatch } from './app/graph-patch.js';
import { editorDom } from './workflows/editor-dom.js';
import { createEditorState } from './workflows/editor-state.js';
import { createHistory } from './workflows/editor-history.js';
import { createLifecycle } from './workflows/editor-lifecycle.js';
import { createInspectorPanel } from './workflows/inspector.js';
import { createCanvasView } from './workflows/canvas.js';
import { createCanvasEvents } from './workflows/canvas-events.js';
import { createWorkflowTemplates } from './workflows/templates.js';
import { createWorkflowRuntime } from './workflows/runtime.js';
import { createToolbar } from './workflows/toolbar.js';

function makeMarkDirty(state, dom, t) {
  return () => {
    state.dirty = true;
    if (dom.sub && !dom.sub.textContent.includes(t('未保存'))) {
      dom.sub.textContent = `${dom.sub.textContent} · ${t('未保存')}`;
    }
  };
}

/* eslint-disable max-lines-per-function, complexity -- 编辑器装配/草稿 API 集中一处，便于共享状态。 */
export function createWorkflowEditor({
  request,
  notify = () => {},
  errorText = null,
  onClose = null,
  onRunStarted = null,
  onEvent = () => {},
  onChange = () => {},
  onSelection = () => {},
} = {}) {
  const dom = editorDom();
  const emitEvent = (type, payload = {}) => {
    try {
      onEvent(type, payload);
    } catch {
      /* 集成方回调异常不能打断编辑器自身的保存/运行 */
    }
  };
  // 错误文案统一过外层注入的 errorText（R2-28）：英文界面不混入服务端中文。
  const errText = (error) => (errorText ? errorText(error) : t(error?.message || error || ''));

  const state = createEditorState();

  const nodeById = (id) => state.nodes.find((node) => node.id === id) || null;

  const { pushHistory, undo, redo } = createHistory({ state, render, notify, t });

  let softNotify = () => {};
  const baseMarkDirty = makeMarkDirty(state, dom, t);
  const markDirty = () => {
    baseMarkDirty();
    softNotify();
  };

  let lifecycle = null;

  /* ── 渲染 ────────────────────────────────────────────── */

  let lastSelectionNotified = '\u0000';
  let lastSelectionSig = '\u0000';

  function plainCopy(value) {
    if (value === null || value === undefined) return value;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }

  function snapshot() {
    return {
      current: plainCopy(state.current),
      nodes: plainCopy(state.nodes) || [],
      selectedId: state.selectedId || '',
      dirty: state.dirty === true,
      problems: (state.problems || []).map((item) => item.message || String(item)),
      advanced: state.advanced === true,
      saving: state.saving === true,
      runPending: state.runPending === true,
      runId: state.run?.id || '',
      runState: state.run?.state || '',
      templateCount: state.templates.length,
    };
  }

  softNotify = () => {
    try {
      const selectedId = state.selectedId || '';
      const selectedNode = selectedId ? nodeById(selectedId) : null;
      const selectionSig = selectedNode
        ? `${selectedNode.id}|${selectedNode.title || ''}|${selectedNode.kind || ''}`
        : '';
      if (selectionSig !== lastSelectionSig) {
        lastSelectionSig = selectionSig;
        lastSelectionNotified = selectedId;
        onSelection(selectedId, selectedNode, snapshot());
      }
      onChange(snapshot());
    } catch {
      /* 字段级联动失败不能影响表单输入 */
    }
  };

  function render() {
    renderTemplateList();
    renderCanvas();
    renderInspector();
    runtime?.renderFooter?.();
    applyTransform();
    const selectedId = state.selectedId || '';
    const selectedNode = selectedId ? nodeById(selectedId) : null;
    const selectionSig = selectedNode
      ? `${selectedNode.id}|${selectedNode.title || ''}|${selectedNode.kind || ''}`
      : '';
    if (selectionSig !== lastSelectionSig || selectedId !== lastSelectionNotified) {
      lastSelectionNotified = selectedId;
      lastSelectionSig = selectionSig;
      try {
        onSelection(selectedId, selectedNode, snapshot());
      } catch {
        /* 选择联动失败不能影响画布渲染 */
      }
    }
    try {
      onChange(snapshot());
    } catch {
      /* 状态同步失败不能影响画布渲染 */
    }
  }

  function nodeStatus(node) {
    return state.status[node.id] || { state: 'idle' };
  }

  function focusInspector() {
    const first = dom.inspector?.querySelector('input, textarea, select, button');
    first?.focus();
  }

  function setInspectorHidden(hidden, { focus = true } = {}) {
    if (!dom.inspector) return;
    dom.inspector.hidden = hidden;
    dom.view?.classList.toggle('is-inspector-hidden', hidden);
    const label = hidden ? t('展开配置面板') : t('收起配置面板');
    dom.inspectorToggle?.setAttribute('aria-expanded', String(!hidden));
    dom.inspectorToggle?.setAttribute('aria-label', label);
    if (dom.inspectorToggle) dom.inspectorToggle.title = label;
    if (!hidden && focus) {
      const first = dom.inspector.querySelector('input, textarea, select, button');
      first?.focus?.();
    }
  }

  function pushHistorySafe() {
    try {
      pushHistory();
    } catch {
      /* 历史不可用时仍允许改动草稿 */
    }
  }

  function applyNodes(nextNodes, { selectedId = '', fit = true, history = true } = {}) {
    if (!Array.isArray(nextNodes)) return false;
    if (history) pushHistorySafe();
    state.nodes = ensurePositions(nextNodes);
    state.selectedId = selectedId || '';
    state.selectedEdge = null;
    state.multi = new Set(selectedId ? [selectedId] : []);
    state.dirty = true;
    state.problems = [];
    render();
    if (fit) window.requestAnimationFrame(() => canvasView.fitView?.());
    return true;
  }

  function applyPatchToDraft(patch) {
    const result = applyPatch({ nodes: state.nodes, selectedId: state.selectedId }, patch);
    if (!result.applied.length && !result.ok) return result;
    applyNodes(result.draft.nodes, { selectedId: result.draft.selectedId, fit: true });
    return result;
  }

  function importDraft(draft, { dirty = false, fit = true } = {}) {
    const current = draft?.current ? plainCopy(draft.current) : null;
    const nodes = ensurePositions(plainCopy(draft?.nodes) || []);
    cancelPointerGestures('draft-import');
    runtime?.stopPolling?.();
    state.current = current;
    state.nodes = nodes;
    state.selectedId = draft?.selectedId || '';
    state.multi = new Set(state.selectedId ? [state.selectedId] : []);
    state.selectedEdge = null;
    state.dirty = dirty === true;
    state.history = [];
    state.future = [];
    state.keyboardConnect = null;
    state.problems = [];
    state.status = {};
    state.run = null;
    state.runId = '';
    state.zoom = 1;
    state.pan = { x: 24, y: 24 };
    canvasView.clearFitNotice?.();
    render();
    if (fit) window.requestAnimationFrame(() => canvasView.fitView?.());
  }

  function loadDesign(design, meta = {}) {
    const source = design && typeof design === 'object' ? design : {};
    const tasks = Array.isArray(source.tasks)
      ? source.tasks
      : Array.isArray(source.graph?.tasks)
        ? source.graph.tasks
        : [];
    const template = {
      id: meta.id || source.id || '',
      name: meta.name || source.name || t('未命名工作流'),
      description: source.description || '',
      domain: source.domain || '',
      tags: Array.isArray(source.tags) ? [...source.tags] : [],
      requiredCapabilities: Array.isArray(source.requiredCapabilities)
        ? [...source.requiredCapabilities]
        : [],
      expectedDeliverables: Array.isArray(source.expectedDeliverables)
        ? [...source.expectedDeliverables]
        : [],
      acceptanceCriteria: Array.isArray(source.acceptanceCriteria) ? [...source.acceptanceCriteria] : [],
      riskLevel: source.riskLevel || 'medium',
      recommendedHarnesses: Array.isArray(source.recommendedHarnesses)
        ? [...source.recommendedHarnesses]
        : [],
      reviewPolicy: source.reviewPolicy || {
        required: false,
        independence: 'different-harness',
        maxRevisions: 1,
      },
      version: Number(meta.version || source.version || 1) || 1,
      params: Array.isArray(source.params) ? plainCopy(source.params) : [],
      defaults: source.defaults
        ? plainCopy(source.defaults)
        : {
            harnesses: defaultHarnessIds(),
            mode: 'lead',
            rounds: 3,
            synthesize: true,
            timeoutSec: 0,
            budget: null,
          },
      promptTemplate: source.promptTemplate || '',
      graph: { tasks },
    };
    importDraft(
      { current: template, nodes: ensurePositions(nodesFromTemplate(template)), selectedId: '' },
      { dirty: meta.dirty === true, fit: true },
    );
    return template;
  }

  function defaultHarnessIds() {
    return (state.harnesses || [])
      .filter((item) => item && item.detected !== false && item.authStatus !== 'missing')
      .map((item) => item.id)
      .slice(0, 2);
  }

  // 交互与工具栏在画布之后装配；回调通过它们转发，避免复制事件状态。
  let events = null;
  let toolbar = null;

  const cardCtx = {
    get selectedId() {
      return state.selectedId;
    },
    get multi() {
      return state.multi;
    },
    get templates() {
      return state.templates;
    },
    get currentTemplate() {
      return state.current || null;
    },
    onKeydown: (event, node) => events?.onNodeKeydown(event, node),
    bind: (el, node) => events?.bindNode(el, node),
    statusOf: (node) => nodeStatus(node),
  };

  // 画布视图只拿状态引用与回调，不复制缩放/选择/拖动状态。
  const canvasView = createCanvasView({
    dom,
    state,
    nodeById,
    cardCtx,
    searchNodes: (query) => (events ? events.searchNodes(query) : []),
    renderProblems: () => toolbar?.renderProblems(),
    render,
  });
  const { renderNodes, drawEdges, renderCanvas, applyTransform } = canvasView;

  events = createCanvasEvents({
    dom,
    state,
    nodeById,
    t,
    notify,
    askConfirm,
    connect,
    disconnect,
    removeNodes,
    pushHistory,
    markDirty,
    render,
    focusInspector,
    onNodeActivate: (nodeId) => {
      setInspectorHidden(false, { focus: false });
      try {
        onSelection(nodeId, nodeById(nodeId), snapshot());
      } catch {
        /* 选择联动失败不能影响画布交互 */
      }
    },
    undo,
    redo,
    view: canvasView,
  });

  /* ── 配置面板 ────────────────────────────────────────── */

  const inspector = createInspectorPanel({
    dom,
    state,
    nodeById,
    pushHistory,
    markDirty,
    render,
    renderNodes,
    drawEdges,
    request,
    errorText: errText,
    confirmDiscard: (message) => templates.confirmDiscard(message),
    onTemplateRestored: async (id) => {
      await lifecycle.loadTemplates();
      await selectTemplate(id);
      notify(t('已从旧版本恢复为新版本'));
    },
  });
  const { renderInspector } = inspector;

  // 模板生命周期用到的保存动作在运行模块里；调用发生在装配之后。
  let runtime = null;
  const templates = createWorkflowTemplates({
    dom,
    state,
    request,
    notify,
    errorText: errText,
    t,
    cancelPointerGestures,
    stopPolling: () => runtime?.stopPolling(),
    render,
    view: canvasView,
    save: (opts) => runtime.save(opts),
    reloadTemplates: () => lifecycle.loadTemplates(),
    onEvent: emitEvent,
  });
  const { renderTemplateList, newDraft, selectTemplate, confirmDiscard, openExamples, closeExamples } =
    templates;

  /* ── 运行状态 ────────────────────────────────────────── */

  runtime = createWorkflowRuntime({
    dom,
    state,
    request,
    notify,
    errorText: errText,
    t,
    nodeById,
    nodeStatus,
    loadTemplates: () => lifecycle.loadTemplates(),
    render,
    renderCanvas,
    renderProblems: () => toolbar.renderProblems(),
    view: canvasView,
    templates: { confirmDiscard, newDraft, selectTemplate },
    onRunStarted,
    onEvent: emitEvent,
  });
  toolbar = createToolbar({
    ...runtime,
    dom,
    state,
    notify,
    errorText: errText,
    confirmDiscard,
    newDraft,
    openExamples,
    closeExamples,
    pushHistory,
    render,
    close: () => lifecycle?.close(),
    focusInspector,
    nodeById,
    view: canvasView,
    setInspectorHidden: (hidden) => setInspectorHidden(hidden),
  });
  const { renderAddButtons, bindToolbar } = toolbar;
  lifecycle = createLifecycle({
    dom,
    state,
    request,
    notify,
    errorText: errText,
    t,
    cancelPointerGestures,
    stopPolling: () => runtime.stopPolling(),
    onClose,
    resumePolling: () => runtime.resumePolling(),
    selectTemplate,
    newDraft,
    renderAddButtons,
    renderTemplateList,
  });
  events.bindSearch();
  events.bindMinimap();
  bindToolbar();
  templates.bindFilters();
  dom.importBtn?.addEventListener('click', () => dom.importFile?.click());
  dom.importFile?.addEventListener('change', () => {
    templates.importFile().catch((error) => notify(errText(error), 'error'));
  });
  dom.exportBtn?.addEventListener('click', () => {
    templates.exportCurrent().catch((error) => notify(errText(error), 'error'));
  });
  dom.copyBtn?.addEventListener('click', () => {
    templates.copyCurrent().catch((error) => notify(errText(error), 'error'));
  });
  events.bindCanvasPan();
  events.bindCanvasKeys();

  return {
    open: lifecycle.open,
    openSilent: () => lifecycle.open({ silent: true }),
    ensureContext: () => lifecycle.ensureContext(),
    close: lifecycle.close,
    suspend: lifecycle.suspend,
    resumePolling: () => runtime?.resumePolling?.(),
    // UI-01：外层离开守卫用这四个回答「有没有改动、要不要保存、放弃怎么恢复」。
    isDirty: () => state.dirty,
    saveNow: () => runtime.save({ silent: true }),
    discard: async () => {
      // 先确认重新载入成功再清 dirty：请求失败时仍留在原视图，必须继续视为有改动（R2-13）。
      if (state.current?.id) await selectTemplate(state.current.id, { silent: true });
      else newDraft({ silent: true });
      state.dirty = false;
      return true;
    },
    describeDirty: () => t('你修改了工作流画布或设置，离开后这些修改会丢失。'),
    // R2：右侧工作台统一底座 API（简化操作 / 高级编辑 / 持久化接入点）。
    getState: () => state,
    getDom: () => dom,
    snapshot,
    isAdvanced: () => state.advanced === true,
    setAdvanced: (advanced) => {
      state.advanced = Boolean(advanced);
      if (state.advanced) setInspectorHidden(false);
      render();
    },
    setInspectorHidden,
    openInspector: () => setInspectorHidden(false),
    closeInspector: () => setInspectorHidden(true),
    isInspectorOpen: () => Boolean(dom.inspector && !dom.inspector.hidden),
    selectNode: (nodeId, { open = true } = {}) => {
      const node = nodeById(nodeId);
      if (!node) return false;
      state.selectedId = nodeId;
      state.multi = new Set([nodeId]);
      state.selectedEdge = null;
      render();
      if (open) setInspectorHidden(false);
      canvasView.centerNode?.(node);
      return true;
    },
    clearSelection: () => {
      state.selectedId = '';
      state.multi = new Set();
      state.selectedEdge = null;
      render();
    },
    openTemplateInspector: () => {
      state.selectedId = '';
      state.multi = new Set();
      render();
      setInspectorHidden(false);
    },
    newBlank: (opts) => templates.newDraft(opts),
    selectTemplate: (id, opts) => templates.selectTemplate(id, opts),
    switchTemplate: (id) => templates.switchTemplate(id),
    openLibrary: () => lifecycle.open({ silent: true }),
    ensureTemplates: () => lifecycle.open({ silent: true }),
    loadTemplates: () => lifecycle.loadTemplates(),
    saveCurrent: (opts) => runtime.save(opts),
    runCurrent: () => runtime.runTemplate(),
    previewCurrent: () => runtime.openPreview(),
    testCurrent: () => runtime.testTemplate(),
    trialCurrent: () => runtime.trialTemplate(),
    removeCurrent: () => runtime.removeTemplate(),
    applyNodes,
    applyGraphPatch: applyPatchToDraft,
    importDraft,
    loadDesign,
    undo: () => undo(),
    redo: () => redo(),
    fitView: (options) => canvasView.fitView?.(options),
    centerNode: (id) => {
      const node = nodeById(id);
      if (node) canvasView.centerNode?.(node);
    },
    refreshAfterRestore: () => render(),
    openExamples,
    closeExamples,
    exportCurrent: () => templates.exportCurrent(),
    copyCurrent: () => templates.copyCurrent(),
    importFile: () => templates.importFile(),
  };
}
