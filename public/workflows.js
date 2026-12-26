/* icolink · 可视化工作流编辑器（A-404）
   零依赖、零构建。节点位置用绝对坐标，连线用一层 SVG；所有动态文本走
   textContent，不拼 HTML 字符串。 */

import { t } from './i18n.js';
import { cancelPointerGestures } from './pointer-gesture.js';
import { askConfirm } from './confirm.js';
import { connect, disconnect, removeNodes } from './workflow-model.js';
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

export function createWorkflowEditor({
  request,
  notify = () => {},
  errorText = null,
  onClose = null,
  onRunStarted = null,
} = {}) {
  const dom = editorDom();
  // 错误文案统一过外层注入的 errorText（R2-28）：英文界面不混入服务端中文。
  const errText = (error) => (errorText ? errorText(error) : t(error?.message || error || ''));

  const state = createEditorState();

  const nodeById = (id) => state.nodes.find((node) => node.id === id) || null;

  const { pushHistory, undo, redo } = createHistory({ state, render, notify, t });

  const markDirty = makeMarkDirty(state, dom, t);

  let lifecycle = null;

  /* ── 渲染 ────────────────────────────────────────────── */

  function render() {
    renderTemplateList();
    renderCanvas();
    renderInspector();
    runtime?.renderFooter?.();
    dom.sub.textContent = [
      state.current ? `v${state.current.version}` : '',
      t('{n} 个节点', { n: state.nodes.length }),
      state.dirty ? t('未保存') : '',
    ]
      .filter(Boolean)
      .join(' · ');
    applyTransform();
  }

  function nodeStatus(node) {
    return state.status[node.id] || { state: 'idle' };
  }

  function focusInspector() {
    const first = dom.inspector?.querySelector('input, textarea, select, button');
    first?.focus();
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
    close: lifecycle.close,
    suspend: lifecycle.suspend,
    // UI-01：外层离开守卫用这四个回答「有没有改动、要不要保存、放弃怎么恢复」。
    isDirty: () => state.dirty,
    saveNow: () => runtime.save({ silent: true }),
    discard: async () => {
      // 先确认重新载入成功再清 dirty：请求失败时仍留在原视图，必须继续视为有改动（R2-13）。
      if (state.current?.id) await selectTemplate(state.current.id);
      else newDraft();
      state.dirty = false;
      return true;
    },
    describeDirty: () => t('你修改了工作流画布或设置，离开后这些修改会丢失。'),
  };
}
