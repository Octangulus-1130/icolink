/* eslint-disable max-lines-per-function -- 抽屉事件接线集中一处，便于逐项核对焦点、Esc 与未保存守卫。 */
/**
 * 自动化总览抽屉（R5，取代旧独立自动化整页）。
 *
 * 低层级右侧抽屉，覆在当前会话上方不换页：头部标题 + 计数 + 关闭；
 * 列表展示自动化摘要与行内操作（立即运行 / 暂停启用 / 测试 / 删除）；
 * 「新建自动化」在当前抽屉内展开紧凑表单子面板（模板、何时运行、名称、
 * 参数、执行限制、启用），沿用既有 /api/triggers 后端协议与旧数据。
 *
 * 实现分在 public/ 下：动作在 triggers-controller.js，列表与状态面板在
 * triggers-view.js，这里是 DOM、唯一状态与事件接线。
 */

import { t } from './i18n.js';
import { askUnsaved } from './unsaved.js';
import { closeDrawer, isOpen, openDrawer, trapFocus } from './app/drawer.js';
import { watchFormEdits } from './trigger-draft.js';
import { createTriggersView as createTriggersViewParts } from './triggers-view.js';
import { createTriggersController } from './triggers-controller.js';
import { clampAutomationBudget } from './app/automation-model.js';

function createInitialState() {
  return {
    triggers: [],
    workflows: [],
    current: null,
    dirty: false,
    // 口令是只写字段：编辑时输入框永远为空，只有用户点「清除」才发 clearSecret。
    clearSecret: false,
    loading: false,
    // 刷新排队与代次（R2-06）：并发调用不丢、旧代次响应不落地。
    refreshPromise: null,
    refreshAgain: false,
    refreshQueuedQuiet: true,
    refreshGen: 0,
    // 在途标志（R2-31 / C-02 / C-05）：请求返回前不许重复发起，也不能被后台刷新复位。
    cancelPending: false,
    saving: false,
    firing: false,
    testing: false,
    removing: false,
    removingId: '',
    source: 'template',
    confirmDeleteId: '',
    rowErrors: new Map(),
    // G1：总览默认只展示列表；点击某条自动化才展开高级编辑器。
    editorOpen: false,
    history: null,
    historyId: '',
    historyLoading: false,
    historyError: '',
    togglingId: '',
    // 上一次渲染工作流下拉框时的选项指纹：没变就不重建（重建会丢选中项）。
    workflowSignature: null,
  };
}

// eslint-disable-next-line complexity -- 抽屉事件接线集中一处，便于逐项核对焦点、Esc 与未保存守卫。
export function createTriggersView({
  request,
  notify = () => {},
  errorText = null,
  onRunStarted = null,
  onOpen = null,
  onClose = null,
  getDraft = () => null,
  getConfig = () => ({ budget: {}, sandboxMode: 'off' }),
  openRun = null,
} = {}) {
  const errText = (error) => (errorText ? errorText(error) : t(error?.message || error || ''));
  const dom = {
    drawer: document.getElementById('automation-drawer'),
    overlay: document.getElementById('automation-overlay'),
    closeBtn: document.getElementById('automation-close'),
    editor: document.getElementById('automation-editor'),
    count: document.getElementById('trg-count'),
    formTitle: document.getElementById('trg-form-title'),
    list: document.getElementById('trg-list'),
    note: document.getElementById('trg-note'),
    badge: document.getElementById('nav-trigger-badge'),
    nav: document.getElementById('nav-triggers'),
    form: document.getElementById('trg-form'),
    advanced: document.getElementById('trg-advanced'),
    name: document.getElementById('trg-name'),
    workflow: document.getElementById('trg-workflow'),
    type: document.getElementById('trg-type'),
    typeNote: document.getElementById('trg-type-note'),
    sandbox: document.getElementById('trg-sandbox'),
    every: document.getElementById('trg-every'),
    everyField: document.getElementById('trg-every-field'),
    paths: document.getElementById('trg-paths'),
    pathsField: document.getElementById('trg-paths-field'),
    recursive: document.getElementById('trg-recursive'),
    debounce: document.getElementById('trg-debounce'),
    debounceField: document.getElementById('trg-debounce-field'),
    secret: document.getElementById('trg-secret'),
    secretField: document.getElementById('trg-secret-field'),
    secretState: document.getElementById('trg-secret-state'),
    secretClear: document.getElementById('trg-secret-clear'),
    runStates: document.getElementById('trg-run-states'),
    runStatesField: document.getElementById('trg-run-states-field'),
    params: document.getElementById('trg-params'),
    minInterval: document.getElementById('trg-min-interval'),
    maxRuns: document.getElementById('trg-max-runs'),
    policy: document.getElementById('trg-policy'),
    budgetMinutes: document.getElementById('trg-budget-minutes'),
    budgetTokens: document.getElementById('trg-budget-tokens'),
    budgetCost: document.getElementById('trg-budget-cost'),
    inboxTimeout: document.getElementById('trg-inbox-timeout'),
    notifyFailure: document.getElementById('trg-notify-failure'),
    graphPin: document.getElementById('trg-graph-pin'),
    clampNote: document.getElementById('trg-clamp-note'),
    enabled: document.getElementById('trg-enabled'),
    save: document.getElementById('trg-save'),
    revert: document.getElementById('trg-revert'),
    hint: document.getElementById('trg-form-hint'),
    status: document.getElementById('trg-status'),
    fire: document.getElementById('trg-fire'),
    cancel: document.getElementById('trg-cancel'),
    test: document.getElementById('trg-test'),
    del: document.getElementById('trg-delete'),
    // 测试结果与运行历史为抽屉内联面板，不再弹模态。
    testPanel: document.getElementById('trg-test-panel'),
    testSub: document.getElementById('trg-test-sub'),
    testBody: document.getElementById('trg-test-body'),
    testNote: document.getElementById('trg-test-note'),
    testClose: document.getElementById('trg-test-close'),
    history: document.getElementById('trg-history'),
    historySub: document.getElementById('trg-history-sub'),
    historyList: document.getElementById('trg-history-list'),
    historyNote: document.getElementById('trg-history-note'),
    historyClose: document.getElementById('trg-history-close'),
  };
  if (!dom.form) return { open() {}, close() {}, refresh() {} };

  const state = createInitialState();
  const config = () => ({
    budget: getConfig?.()?.budget || {},
    sandboxMode: getConfig?.()?.sandboxMode || 'off',
  });

  // 动作与渲染互相引用：视图的列表点击回到控制器，控制器的刷新调视图。
  let controller = null;
  const view = createTriggersViewParts({
    dom,
    state,
    actions: { select: (id, opts) => controller.select(id, opts) },
    notify,
    errorText: errText,
    getDraft: () => getDraft?.(),
    getConfig: () => config(),
  });
  controller = createTriggersController({
    dom,
    state,
    request,
    notify,
    errorText: errText,
    t,
    view,
    onRunStarted,
    getDraft: () => getDraft?.(),
    getConfig: () => config(),
  });

  window.addEventListener('icolink:automations-changed', () => {
    void controller.refresh({ quiet: true }).catch((error) => {
      void error;
    });
  });

  /* ── 事件 ─────────────────────────────────────────────── */

  // 表单级委托：input 与 change 都算改动。
  watchFormEdits(dom.form, () => {
    state.dirty = true;
    dom.hint.hidden = false;
    dom.hint.textContent = t('有未保存修改：先保存，再测试或触发。');
    view.updateActions();
  });
  dom.type?.addEventListener('change', () => {
    view.syncTypeFields();
  });
  for (const input of [dom.budgetTokens, dom.budgetCost, dom.budgetMinutes]) {
    input?.addEventListener('input', () => {
      const minutes = Number(dom.budgetMinutes?.value) || 0;
      const clamped = clampAutomationBudget(
        {
          maxTokens: dom.budgetTokens?.value,
          maxCostUsd: dom.budgetCost?.value,
          maxDurationMs: minutes > 0 ? minutes * 60_000 : '',
        },
        config().budget,
      );
      view.renderClampNote(clamped.notice);
    });
  }
  dom.secretClear?.addEventListener('click', () => {
    state.clearSecret = true;
    if (dom.secret) dom.secret.value = '';
    view.renderSecretState(state.current?.hasSecret === true, true);
    state.dirty = true;
    dom.hint.hidden = false;
    dom.hint.textContent = t('保存后会清除口令');
    view.updateActions();
  });
  dom.secret?.addEventListener('input', () => {
    if (String(dom.secret.value || '').trim() && state.clearSecret) {
      state.clearSecret = false;
      view.renderSecretState(state.current?.hasSecret === true);
    }
  });
  dom.form.addEventListener('submit', controller.save);
  dom.revert?.addEventListener('click', () => {
    if (state.source === 'draft') controller.selectDraft({ keepDirty: true });
    else if (state.current) controller.select(state.current.id, { keepDirty: true });
    else view.newDraft();
  });
  dom.fromDraft?.addEventListener('click', () => {
    controller
      .confirmDiscard(t('当前改动还没保存，切换会丢失。'))
      .then((ok) => {
        if (!ok) return;
        controller.selectDraft();
        dom.name?.focus();
      })
      .catch((error) => notify(errText(error), 'error'));
  });
  dom.historyClose?.addEventListener('click', () => controller.closeHistory());
  dom.fire?.addEventListener('click', controller.fire);
  dom.cancel?.addEventListener('click', controller.cancelLast);
  dom.test?.addEventListener('click', () => {
    controller.testTrigger().catch((error) => notify(errText(error), 'error'));
  });
  dom.testClose?.addEventListener('click', () => {
    controller.closeTestDialog();
    dom.test?.focus();
  });
  dom.del?.addEventListener('click', controller.remove);
  // 新建自动化：不跳页、不弹模态；在当前抽屉内切到紧凑新建表单。
  dom.add?.addEventListener('click', () => {
    controller
      .confirmDiscard(t('当前改动还没保存，新建会丢失。'))
      .then((ok) => {
        if (!ok) return;
        view.newDraft();
        dom.name?.focus();
      })
      .catch((error) => notify(errText(error), 'error'));
  });

  // 行内操作（紧凑图标）：立即运行、暂停/启用、测试（不启动）、删除。
  dom.list?.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!button) {
      if (event.target instanceof Element && !event.target.closest('.trg-row-actions, .trg-row-menu')) {
        for (const menu of dom.list.querySelectorAll('.trg-row-menu')) {
          if (!menu.hidden) {
            menu.hidden = true;
            menu.closest('li')?.querySelector('.trg-more-btn')?.setAttribute('aria-expanded', 'false');
          }
        }
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const id = button.dataset.id || '';
    const action = button.dataset.action || '';
    if (!id || !action) return;
    runRowAction(button, action, id).catch((error) => notify(errText(error), 'error'));
  });
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('.trg-row-actions, .trg-row-menu')) return;
    for (const menu of dom.list.querySelectorAll('.trg-row-menu')) {
      if (!menu.hidden) {
        menu.hidden = true;
        menu.closest('li')?.querySelector('.trg-more-btn')?.setAttribute('aria-expanded', 'false');
      }
    }
  });
  dom.historyList?.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!button || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const action = button.dataset.action || '';
    if (action === 'open-thread') {
      const runId = button.dataset.runId || '';
      if (!runId) return;
      close({ restoreFocus: false });
      Promise.resolve(openRun?.(runId)).catch((error) => notify(errText(error), 'error'));
      return;
    }
    if (action === 'cancel-last') {
      controller.cancelLast().catch((error) => notify(errText(error), 'error'));
    }
  });

  // eslint-disable-next-line complexity -- G2.2 行内动作分发：更多菜单/编辑/历史/删除/开关集中一处。
  async function runRowAction(button, action, id) {
    if (action !== 'more') {
      for (const menu of dom.list.querySelectorAll('.trg-row-menu')) {
        if (!menu.hidden) {
          menu.hidden = true;
          menu.closest('li')?.querySelector('.trg-more-btn')?.setAttribute('aria-expanded', 'false');
        }
      }
    }
    if (action === 'more') {
      const host = button.closest('li');
      const menu = host?.querySelector('.trg-row-menu');
      if (!menu) return;
      const willOpen = menu.hidden;
      for (const other of dom.list.querySelectorAll('.trg-row-menu')) {
        if (other !== menu) {
          other.hidden = true;
          other.closest('li')?.querySelector('.trg-more-btn')?.setAttribute('aria-expanded', 'false');
        }
      }
      menu.hidden = !willOpen;
      button.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen) menu.querySelector('button:not([disabled])')?.focus({ preventScroll: true });
      return;
    }
    if (action === 'edit') {
      const ok = await controller.select(id, { revealEditor: true });
      if (ok) dom.name?.focus();
      return;
    }
    if (action === 'toggle') {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      try {
        await controller.toggle(id);
      } finally {
        if (button.isConnected) {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      }
      return;
    }
    if (action === 'delete') {
      state.confirmDeleteId = id;
      view.renderList();
      return;
    }
    if (action === 'delete-cancel') {
      state.confirmDeleteId = '';
      view.renderList();
      return;
    }
    if (action === 'delete-confirm') {
      await controller.removeById(id);
      return;
    }
    if (action === 'open-thread') {
      const runId = button.dataset.runId || '';
      if (!runId) return;
      close({ restoreFocus: false });
      await Promise.resolve(openRun?.(runId));
      return;
    }
    if (action === 'history') {
      if (state.current?.id !== id) {
        const ok = await controller.select(id);
        if (!ok) return;
      }
      await controller.openHistory(id);
      return;
    }
    if (action === 'cancel-last') {
      if (state.current?.id !== id) {
        const ok = await controller.select(id);
        if (!ok) return;
      }
      await controller.cancelLast();
      return;
    }
    if (state.current?.id !== id) {
      const ok = await controller.select(id);
      if (!ok) return;
    }
    if (action === 'fire') await controller.fire();
    else if (action === 'test') await controller.testTrigger();
  }

  view.syncTypeFields();
  view.newDraft();
  view.renderDraftButton();

  /* ── 抽屉开关 / 焦点 / 键盘 ───────────────────────────── */

  let liveTimer = null;
  function startLive() {
    if (liveTimer) return;
    liveTimer = setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (dom.drawer?.hidden) return;
      if (state.loading) return;
      controller.refresh({ quiet: true });
    }, 15_000);
  }
  function stopLive() {
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
  }
  window.addEventListener('beforeunload', stopLive);

  function open(options = {}) {
    const focusId = typeof options?.focusId === 'string' ? options.focusId : '';
    // G1：总览每次打开默认只显示列表与日常管理；点击某条自动化才展开编辑区。
    view.hideEditor?.();
    openDrawer(dom.drawer, dom.overlay, { trigger: dom.nav });
    onOpen?.();
    Promise.resolve(controller.refresh())
      .then(() => {
        if (focusId && state.current?.id !== focusId && state.triggers.some((item) => item.id === focusId)) {
          return controller.select(focusId);
        }
        return undefined;
      })
      .catch((error) => notify(errText(error), 'error'));
    startLive();
    dom.closeBtn?.focus({ preventScroll: true });
  }

  function close({ restoreFocus = true } = {}) {
    const wasOpen = isOpen(dom.drawer);
    stopLive();
    view.hideEditor?.();
    closeDrawer(dom.drawer, dom.overlay, { restoreFocus });
    if (wasOpen) onClose?.();
  }

  async function requestClose({ restoreFocus = true } = {}) {
    if (!isOpen(dom.drawer)) return true;
    if (state.dirty) {
      const choice = await askUnsaved({
        title: t('有未保存的修改'),
        message: t('你修改了自动化配置，关闭后这些修改会丢失。'),
        saveLabel: t('保存并关闭'),
      });
      if (choice === 'cancel') return false;
      if (choice === 'save') {
        const saved = await controller.save(null, { silent: true });
        if (!saved) return false;
      } else {
        state.dirty = false;
        dom.hint.hidden = true;
      }
    }
    close({ restoreFocus });
    return true;
  }

  dom.drawer?.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      const openMenu = [...(dom.list?.querySelectorAll('.trg-row-menu') || [])].find((menu) => !menu.hidden);
      if (openMenu) {
        openMenu.hidden = true;
        const more = openMenu.closest('li')?.querySelector('.trg-more-btn');
        more?.setAttribute('aria-expanded', 'false');
        more?.focus({ preventScroll: true });
        return;
      }
      if (dom.history && !dom.history.hidden) {
        controller.closeHistory();
        return;
      }
      if (dom.testPanel && !dom.testPanel.hidden) {
        controller.closeTestDialog();
        dom.test?.focus();
        return;
      }
      requestClose().catch((error) => notify(errText(error), 'error'));
      return;
    }
    trapFocus(event, dom.drawer);
  });
  dom.closeBtn?.addEventListener('click', () => {
    requestClose().catch((error) => notify(errText(error), 'error'));
  });
  dom.overlay?.addEventListener('click', () => {
    requestClose().catch((error) => notify(errText(error), 'error'));
  });
  // 焦点落在抽屉外（例如确认框关闭后原按钮已被移除）时 Esc 也要能关闭抽屉。
  document.addEventListener('keydown', (event) => {
    if (!isOpen(dom.drawer)) return;
    // 抽屉上方弹出的模态（确认/未保存/指南等）不能被抽屉的焦点陷阱抢走 Tab；
    // 原生 <dialog> 只做 inert 不循环焦点，抽屉打开时由这里把 Tab 留在模态内。
    const modal = document.querySelector('dialog[open]');
    if (modal) {
      if (event.key === 'Tab') trapFocus(event, modal);
      return;
    }
    if (event.key === 'Tab' && !dom.drawer.contains(document.activeElement)) {
      trapFocus(event, dom.drawer);
      return;
    }
    if (event.key !== 'Escape') return;
    if (dom.drawer.contains(document.activeElement)) return;
    event.preventDefault();
    if (dom.history && !dom.history.hidden) {
      controller.closeHistory();
      return;
    }
    if (dom.testPanel && !dom.testPanel.hidden) {
      controller.closeTestDialog();
      dom.test?.focus();
      return;
    }
    requestClose().catch((error) => notify(errText(error), 'error'));
  });

  return {
    open,
    close,
    requestClose,
    refresh: controller.refresh,
    stop: stopLive,
    isOpen: () => isOpen(dom.drawer),
    // UI-01：离开守卫接口；保存失败返回 false，草稿与提示都留在原处。
    isDirty: () => state.dirty,
    saveNow: () => controller.save(),
    discard: () => controller.discard(),
    describeDirty: () => t('你修改了自动化配置，离开后这些修改会丢失。'),
  };
}
