/* eslint-disable max-lines-per-function -- 抽屉事件接线集中一处，便于逐项核对焦点、Esc 与未保存守卫。 */
/**
 * 自动化总览抽屉（R5，取代旧独立触发器整页）。
 *
 * 低层级右侧抽屉，覆在当前会话上方不换页：头部标题 + 计数 + 关闭；
 * 列表展示触发器摘要与行内操作（立即运行 / 暂停启用 / 测试 / 删除）；
 * 「新建自动化」在当前抽屉内展开紧凑表单子面板（模板、触发方式、名称、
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
    togglingId: '',
    // 上一次渲染工作流下拉框时的选项指纹：没变就不重建（重建会丢选中项）。
    workflowSignature: null,
  };
}

export function createTriggersView({
  request,
  notify = () => {},
  errorText = null,
  onRunStarted = null,
  onOpen = null,
  onClose = null,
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
    name: document.getElementById('trg-name'),
    workflow: document.getElementById('trg-workflow'),
    type: document.getElementById('trg-type'),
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
    params: document.getElementById('trg-params'),
    minInterval: document.getElementById('trg-min-interval'),
    maxRuns: document.getElementById('trg-max-runs'),
    policy: document.getElementById('trg-policy'),
    budgetMinutes: document.getElementById('trg-budget-minutes'),
    enabled: document.getElementById('trg-enabled'),
    save: document.getElementById('trg-save'),
    revert: document.getElementById('trg-revert'),
    hint: document.getElementById('trg-form-hint'),
    status: document.getElementById('trg-status'),
    fire: document.getElementById('trg-fire'),
    cancel: document.getElementById('trg-cancel'),
    test: document.getElementById('trg-test'),
    del: document.getElementById('trg-delete'),
    add: document.getElementById('trg-new'),
    // 测试结果改为抽屉内联面板，不再弹模态。
    testPanel: document.getElementById('trg-test-panel'),
    testSub: document.getElementById('trg-test-sub'),
    testBody: document.getElementById('trg-test-body'),
    testNote: document.getElementById('trg-test-note'),
    testClose: document.getElementById('trg-test-close'),
  };
  if (!dom.form) return { open() {}, close() {}, refresh() {} };

  const state = createInitialState();

  // 动作与渲染互相引用：视图的列表点击回到控制器，控制器的刷新调视图。
  let controller = null;
  const view = createTriggersViewParts({
    dom,
    state,
    actions: { select: (id) => controller.select(id) },
    notify,
    errorText: errText,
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
    if (state.current) controller.select(state.current.id, { keepDirty: true });
    else view.newDraft();
  });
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
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const id = button.dataset.id || '';
    const action = button.dataset.action || '';
    if (!id || !action) return;
    runRowAction(button, action, id).catch((error) => notify(errText(error), 'error'));
  });

  async function runRowAction(button, action, id) {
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
    if (state.current?.id !== id) {
      const ok = await controller.select(id);
      if (!ok) return;
    }
    if (action === 'fire') await controller.fire();
    else if (action === 'test') await controller.testTrigger();
    else if (action === 'delete') {
      await controller.remove();
      if (isOpen(dom.drawer) && state.current?.id !== id) dom.add?.focus();
    }
  }

  view.syncTypeFields();
  view.newDraft();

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

  function open() {
    openDrawer(dom.drawer, dom.overlay, { trigger: dom.nav });
    onOpen?.();
    controller.refresh();
    startLive();
    dom.closeBtn?.focus({ preventScroll: true });
  }

  function close({ restoreFocus = true } = {}) {
    const wasOpen = isOpen(dom.drawer);
    stopLive();
    closeDrawer(dom.drawer, dom.overlay, { restoreFocus });
    if (wasOpen) onClose?.();
  }

  async function requestClose({ restoreFocus = true } = {}) {
    if (!isOpen(dom.drawer)) return true;
    if (state.dirty) {
      const choice = await askUnsaved({
        title: t('有未保存的修改'),
        message: t('你修改了触发器配置，关闭后这些修改会丢失。'),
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
    describeDirty: () => t('你修改了触发器配置，离开后这些修改会丢失。'),
  };
}
