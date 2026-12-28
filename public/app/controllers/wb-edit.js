/* eslint-disable max-lines-per-function, complexity -- 右侧简化工作台编辑控制集中一处，便于保持菜单/事件/草稿同步一致。 */
/**
 * 右侧工作台的简化编辑控制（R2）。
 *
 * 复用 workflows/* 的 editor 实例与数据模型，但重塑默认体验：
 * - 顶部只留：添加（高阶算子）/ 模板 / 运行 / ⋯；
 * - 画布、搜索、缩放、适配、检查器按需；高级节点面板与完整字段收进“高级编辑”；
 * - 与统一 store 的 drafts 切片同步，并为对话 GraphPatch / 计划卡预留同一入口。
 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { OPERATORS, applyOperator } from '../../workflows/operators.js';
import { parseDraftCommand, parseFlowIntent } from '../graph-patch.js';

const ADD_MENU = 'wb-add-menu';
const MORE_MENU = 'wb-more-menu';

export function createWbEdit({
  store,
  editor,
  toast,
  errText = (error) => String(error?.message || error || ''),
  getThreadKey,
  onModeRequest,
  onLibraryRequest,
  onMessage,
}) {
  const pane = document.getElementById('graph-pane');
  const addBtn = document.getElementById('wb-add-btn');
  const addMenu = document.getElementById(ADD_MENU);
  const moreBtn = document.getElementById('wb-more-btn');
  const moreMenu = document.getElementById(MORE_MENU);
  const advToggle = document.getElementById('wb-advanced-toggle');
  const titleEl = document.getElementById('wf-title');

  const menus = [
    { btn: addBtn, menu: addMenu },
    { btn: moreBtn, menu: moreMenu },
  ];

  let active = false;
  let boundThreadKey = '';
  let revSeq = 0;
  let lastSyncSig = '';
  let lastHeaderSig = '';

  function emit(kind, text, extra = {}) {
    if (!text) return;
    onMessage({
      id: extra.id || `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
      kind,
      text,
      nodeId: extra.nodeId || '',
    });
  }

  function closeMenus({ focus = false } = {}) {
    let hadOpen = false;
    for (const { btn, menu } of menus) {
      if (!menu) continue;
      if (!menu.hidden) hadOpen = true;
      menu.hidden = true;
      btn?.setAttribute('aria-expanded', 'false');
      btn?.classList.remove('is-open');
      if (focus && hadOpen) btn?.focus();
    }
    return hadOpen;
  }

  function toggleMenu(btn, menu) {
    if (!btn || !menu) return;
    const open = menu.hidden !== false;
    closeMenus();
    if (!open) return;
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('is-open');
    const first = menu.querySelector('button:not([disabled])');
    first?.focus?.();
  }

  function renderAddMenu() {
    if (!addMenu) return;
    addMenu.replaceChildren();
    for (const op of OPERATORS) {
      const item = elem('button', 'wb-menu-item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.dataset.op = op.id;
      item.id = `wb-add-${op.id}`;
      item.title = t(op.hint);
      const label = elem('span', 'wb-menu-label', t(op.label));
      item.append(label);
      if (op.id === 'trigger') {
        const badge = elem('span', 'wb-menu-badge', t('即将支持'));
        item.append(badge);
      }
      addMenu.append(item);
    }
    const more = elem('button', 'wb-menu-item wb-menu-more');
    more.type = 'button';
    more.setAttribute('role', 'menuitem');
    more.id = 'wb-add-more';
    more.textContent = t('更多节点…');
    addMenu.append(more);
  }

  function threadKeyNow() {
    try {
      return String(getThreadKey?.() || 'new');
    } catch {
      return 'new';
    }
  }

  function setActive(value, key = '') {
    active = Boolean(value);
    if (active) {
      boundThreadKey = key || threadKeyNow();
      lastSyncSig = '';
      syncDraft(true);
    }
  }

  function isActive() {
    return active;
  }

  function syncDraft(force = false) {
    if (!active) return;
    const snap = editor.snapshot();
    const current = snap.current || {};
    const sig = JSON.stringify([
      current.id || '',
      current.name || '',
      current.version || 1,
      snap.nodes,
      snap.dirty,
      snap.problems,
      snap.selectedId,
    ]);
    if (!force && sig === lastSyncSig) return;
    lastSyncSig = sig;
    revSeq += 1;
    store.dispatch({
      type: 'draft/snapshot',
      threadId: boundThreadKey,
      draft: {
        id: current.id || '',
        templateId: current.id || '',
        name: current.name || '',
        version: current.version || 1,
        nodes: snap.nodes,
        current: snap.current,
        selectedId: snap.selectedId,
        dirty: snap.dirty === true,
        problems: snap.problems,
        source: 'editor',
        revision: revSeq,
      },
    });
  }

  function persistCurrent() {
    if (active) syncDraft(true);
  }

  /** 把当前编辑器里的草稿快照绑定写入指定线程（运行发起后保留同一份草稿）。 */
  function persistDraftTo(threadKey) {
    const key = String(threadKey || threadKeyNow());
    const snap = editor.snapshot();
    const current = snap.current || {};
    revSeq += 1;
    store.dispatch({
      type: 'draft/snapshot',
      threadId: key,
      draft: {
        id: current.id || '',
        templateId: current.id || '',
        name: current.name || '',
        version: current.version || 1,
        nodes: snap.nodes,
        current: snap.current,
        selectedId: snap.selectedId,
        dirty: snap.dirty === true,
        problems: snap.problems,
        source: 'editor',
        revision: revSeq,
      },
    });
    lastSyncSig = '';
  }

  function updateHeader(snapshot) {
    const current = snapshot.current || {};
    const sig = `${current.name || ''}|${snapshot.advanced}|${current.id || ''}`;
    if (sig === lastHeaderSig) return;
    lastHeaderSig = sig;
    if (titleEl) titleEl.textContent = current.name || t('未命名工作流');
    if (pane) pane.dataset.advanced = snapshot.advanced ? 'true' : 'false';
    advToggle?.setAttribute('aria-checked', snapshot.advanced ? 'true' : 'false');
  }

  function scheduleFit() {
    const run = () => editor.fitView?.({ contain: true });
    window.requestAnimationFrame(() => {
      run();
      window.setTimeout(run, 80);
      window.setTimeout(run, 280);
    });
  }

  function activateCurrent() {
    const key = threadKeyNow();
    onModeRequest?.('edit');
    onLibraryRequest?.(false);
    lastSyncSig = '';
    setActive(true, key);
    scheduleFit();
    const state = editor.getState();
    const selected = (state.nodes || []).find((node) => node.id === state.selectedId) || null;
    if (selected) {
      store.dispatch({
        type: 'ui/wbSelection',
        nodeId: selected.id,
        title: selected.title || '',
        kind: selected.kind || '',
      });
    }
  }

  function handleEditorChange(snapshot) {
    updateHeader(snapshot);
    if (active) syncDraft(false);
  }

  function handleEditorSelection(nodeId, node) {
    if (!active) return;
    store.dispatch({
      type: 'ui/wbSelection',
      nodeId: nodeId || '',
      title: node?.title || '',
      kind: node?.kind || '',
    });
  }

  function handleEditorEvent(type, payload = {}) {
    if (type === 'draft:new') {
      if (payload.silent) return;
      activateCurrent();
      emit('info', t('已打开空白流程图'), { id: 'wb-open-blank' });
      return;
    }
    if (type === 'template:open') {
      if (payload.silent) return;
      activateCurrent();
      emit('info', t('已打开模板「{name}」', { name: payload.name || t('未命名工作流') }), {
        id: 'wb-open-template',
      });
      return;
    }
    if (type === 'template:saved') {
      if (payload.silent) return;
      emit('ok', t('已保存模板「{name}」', { name: payload.name || t('未命名工作流') }), {
        id: 'wb-saved',
      });
      return;
    }
    if (type === 'validation:failed') {
      const text = t('校验未通过：{message}', { message: t(payload.message || '') });
      emit('warn', text, { id: 'wb-validation' });
      return;
    }
    if (type === 'template:removed') {
      emit('info', t('已删除模板「{name}」', { name: payload.name || '' }), { id: 'wb-removed' });
    }
  }

  function operatorLabel(id) {
    const found = OPERATORS.find((item) => item.id === id);
    return found ? t(found.label) : id;
  }

  function addOperator(op) {
    closeMenus();
    if (!active) return;
    const state = editor.getState();
    const result = applyOperator(state.nodes || [], op, {
      selectedId: state.selectedId || '',
      harnesses: state.harnesses || [],
    });
    if (!result.ok) {
      if (result.placeholder) {
        emit('info', result.reason, { id: 'wb-trigger-placeholder' });
      } else {
        toast(errText({ message: result.reason }), 'error');
      }
      return;
    }
    editor.applyNodes(result.nodes, { selectedId: result.selectedId });
    emit('ok', t('已添加：{label}', { label: operatorLabel(op) }), { id: `wb-op-${op}` });
  }

  function enableAdvanced(force) {
    const next = typeof force === 'boolean' ? force : !editor.isAdvanced();
    editor.setAdvanced(next);
    if (next) {
      emit('info', t('已进入高级编辑：可逐节点调整全部字段与连线'), { id: 'wb-advanced' });
    }
  }

  async function openBlank() {
    await editor.ensureContext();
    editor.newBlank();
  }

  async function ensureLibrary() {
    await editor.ensureContext();
  }

  async function restoreForThread(run, threadKey = '') {
    await editor.ensureContext();
    const key = String(threadKey || threadKeyNow());
    const stored = store.getState().drafts?.byThread?.[key];
    if (stored && stored.current && Array.isArray(stored.nodes) && stored.nodes.length) {
      editor.importDraft(
        { current: stored.current, nodes: stored.nodes, selectedId: stored.selectedId || '' },
        { dirty: stored.dirty === true, fit: true },
      );
      lastSyncSig = '';
      setActive(true, key);
      return 'draft';
    }
    if (run?.workflowId) {
      try {
        await editor.selectTemplate(run.workflowId, { silent: true });
        lastSyncSig = '';
        setActive(true, key);
        return 'template';
      } catch {
        /* 模板已删除：回退到运行快照，旧运行本身不受影响 */
      }
    }
    if (run?.workflowSnapshot?.graph?.tasks?.length) {
      editor.loadDesign(run.workflowSnapshot, {
        name: run.workflowName || run.workflowSnapshot.name,
        version: run.workflowVersion || run.workflowSnapshot.version,
        dirty: false,
      });
      lastSyncSig = '';
      setActive(true, key);
      return 'snapshot';
    }
    if (run?.design?.tasks?.length) {
      editor.loadDesign(run.design, {
        name: run.design.name || run.workflowName || t('运行草稿'),
        dirty: false,
      });
      lastSyncSig = '';
      setActive(true, key);
      return 'snapshot';
    }
    editor.newBlank({ silent: true });
    lastSyncSig = '';
    setActive(true, key);
    return 'blank';
  }

  async function handleEmptyPrompt(text) {
    try {
      await editor.ensureContext();
    } catch (error) {
      toast(errText(error), 'error');
      return false;
    }
    const state = editor.getState();
    const parsed = parseFlowIntent(text, { harnesses: state.harnesses || [] });
    if (!parsed.ok) {
      toast(t(parsed.reason || '先描述想要的流程'), 'error');
      return false;
    }
    editor.loadDesign({ name: t('新流程'), description: text, tasks: parsed.nodes }, { dirty: true });
    const key = threadKeyNow();
    onModeRequest?.('edit');
    onLibraryRequest?.(false);
    lastSyncSig = '';
    setActive(true, key);
    scheduleFit();
    emit('ok', parsed.summary, { id: 'wb-nl-flow' });
    return true;
  }

  /**
   * 对话改图入口：仅在右侧编辑草稿时尝试解析最小指令。
   * @returns {{handled: boolean, ok?: boolean}}
   */
  function tryDraftCommand(prompt) {
    if (!active || store.getState().ui?.wbMode !== 'edit') return { handled: false };
    const state = editor.getState();
    const parsed = parseDraftCommand(prompt, {
      nodes: state.nodes || [],
      selectedId: state.selectedId || '',
      harnesses: state.harnesses || [],
    });
    if (!parsed.handled) return { handled: false };
    if (!parsed.ok) {
      emit('warn', parsed.reason || t('这条改图指令没有生效'), { id: 'wb-patch-error' });
      return { handled: true, ok: false };
    }
    const result = editor.applyGraphPatch(parsed.patch);
    if (!result.ok) {
      emit('warn', (result.problems || []).join('；') || t('这条改图指令没有生效'), {
        id: 'wb-patch-error',
      });
      return { handled: true, ok: false };
    }
    emit('ok', t('已按对话更新草稿：{summary}', { summary: parsed.summary }), { id: 'wb-patch' });
    return { handled: true, ok: true };
  }

  function selectFromLeft(nodeId) {
    if (!nodeId) return;
    editor.selectNode(nodeId, { open: true });
  }

  function renderSystem() {
    const host = document.getElementById('thread-system');
    if (!host) return;
    const state = store.getState();
    const messages = Array.isArray(state.ui?.wbMessages) ? state.ui.wbMessages : [];
    const selection = state.ui?.wbSelection || null;
    const editMode = state.ui?.wbMode === 'edit';
    const frag = document.createDocumentFragment();
    for (const message of messages.slice(-4)) {
      const item = elem('div', `thread-sys-item is-${message.kind || 'info'}`);
      item.dataset.kind = message.kind || 'info';
      item.dataset.msgId = message.id || '';
      if (message.nodeId) {
        const button = elem('button', 'thread-sys-link', message.text);
        button.type = 'button';
        button.dataset.nodeId = message.nodeId;
        button.addEventListener('click', () => selectFromLeft(message.nodeId));
        item.append(button);
      } else {
        item.append(elem('span', 'thread-sys-text', message.text));
      }
      frag.append(item);
    }
    if (editMode && selection?.nodeId) {
      const line = elem('button', 'thread-sys-item thread-sys-selection');
      line.type = 'button';
      line.dataset.nodeId = selection.nodeId;
      line.title = t('查看节点属性');
      line.append(elem('span', 'thread-sys-dot'));
      line.append(
        elem(
          'span',
          'thread-sys-text',
          t('画布选中：{title}', { title: selection.title || selection.nodeId }),
        ),
      );
      line.addEventListener('click', () => selectFromLeft(selection.nodeId));
      frag.append(line);
    }
    host.replaceChildren(frag);
    host.hidden = !host.childElementCount;
  }

  function bind() {
    renderAddMenu();
    addBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleMenu(addBtn, addMenu);
    });
    moreBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleMenu(moreBtn, moreMenu);
    });
    document.getElementById('wb-library-close')?.addEventListener('click', () => {
      onLibraryRequest?.(false);
    });
    addMenu?.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      if (!button) return;
      if (button.id === 'wb-add-more') {
        closeMenus();
        enableAdvanced(true);
        return;
      }
      if (button.dataset.op) addOperator(button.dataset.op);
    });
    moreMenu?.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      if (!button) return;
      if (button.id === 'wb-advanced-toggle') {
        closeMenus();
        enableAdvanced();
        return;
      }
      if (button.id === 'wb-library-item') {
        closeMenus();
        onLibraryRequest?.(!store.getState().ui?.wbLibraryOpen);
        return;
      }
      if (button.id === 'wb-history-btn') {
        closeMenus();
        if (!active) activateCurrent();
        onModeRequest?.('edit');
        editor.openTemplateInspector();
        return;
      }
      // 其余菜单项由工具栏原有处理器负责；这里只收起菜单。
      closeMenus();
    });
    document.getElementById('wb-undo')?.addEventListener('click', () => editor.undo());
    document.getElementById('wb-redo')?.addEventListener('click', () => editor.redo());
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest('#wb-add-menu') || target.closest('#wb-add-btn')) return;
      if (target.closest('#wb-more-menu') || target.closest('#wb-more-btn')) return;
      closeMenus();
    });
  }

  return {
    bind,
    closeMenus,
    handleEditorChange,
    handleEditorSelection,
    handleEditorEvent,
    openBlank,
    ensureLibrary,
    restoreForThread,
    persistCurrent,
    persistDraftTo,
    setActive,
    isActive,
    handleEmptyPrompt,
    tryDraftCommand,
    renderSystem,
    selectFromLeft,
    addOperator,
    enableAdvanced,
    getBoundThreadKey: () => boundThreadKey,
  };
}
