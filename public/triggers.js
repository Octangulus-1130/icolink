/**
 * 触发器视图（A-405）。
 *
 * 之前只有 CLI 与 HTTP：桌面上根本没有入口。这一层把「什么时候跑、跑哪个
 * 模板、上次跑成没成」放进界面，并且只做三件后端已经支持的事——保存配置、
 * 立刻触发一次、取消最近一次。调度本身在服务端，界面不持有定时器。
 *
 * 列表在侧栏，表单与状态在主区：列表回答「有哪些」，主区回答「这一条现在
 * 什么状态」。两者分开，切换触发器时不会整页重排。
 *
 * 实现分在 public/ 下：动作在 triggers-controller.js，列表与状态面板在
 * triggers-view.js，这里是 DOM、唯一状态、向导与事件接线。
 */

import { t } from './i18n.js';
import { TYPE_LABEL, typeHint, formatEvery } from './triggers-format.js';
import { watchFormEdits } from './trigger-draft.js';
import { createTriggersWizard } from './triggers-wizard.js';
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
    // 在途标志（R2-31 / C-02 / C-05）：取消、保存、立即触发、测试、删除
    // 在请求返回前不许重复发起，也不能被 15 秒后台刷新复位按钮。
    cancelPending: false,
    saving: false,
    firing: false,
    testing: false,
    removing: false,
    // 上一次渲染工作流下拉框时的选项指纹：没变就不重建（重建会丢选中项）。
    // 初值 null 而不是 ''：空列表的指纹就是 ''，用 '' 初始化会让第一次渲染
    // 直接跳过，连「还没有模板」的占位项都不显示。
    workflowSignature: null,
  };
}

export function createTriggersView({
  request,
  notify = () => {},
  errorText = null,
  onRunStarted = null,
} = {}) {
  const errText = (error) => (errorText ? errorText(error) : t(error?.message || error || ''));
  const dom = {
    view: document.getElementById('view-triggers'),
    list: document.getElementById('trg-list'),
    note: document.getElementById('trg-note'),
    badge: document.getElementById('nav-trigger-badge'),
    nav: document.getElementById('nav-triggers'),
    form: document.getElementById('trg-form'),
    sub: document.getElementById('trg-sub'),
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
    testDialog: document.getElementById('trg-test-dialog'),
    testSub: document.getElementById('trg-test-sub'),
    testBody: document.getElementById('trg-test-body'),
    testNote: document.getElementById('trg-test-note'),
    testClose: document.getElementById('trg-test-close'),
    closeTest: document.getElementById('close-trg-test'),
    // 新建向导（UI-03）
    wizard: document.getElementById('trg-wizard'),
    wizProgress: document.getElementById('trg-wizard-progress'),
    wizSteps: document.getElementById('trg-wizard-steps'),
    wizName: document.getElementById('trg-wiz-name'),
    wizWorkflow: document.getElementById('trg-wiz-workflow'),
    wizParams: document.getElementById('trg-wiz-params'),
    wizEvery: document.getElementById('trg-wiz-every'),
    wizPaths: document.getElementById('trg-wiz-paths'),
    wizRecursive: document.getElementById('trg-wiz-recursive'),
    wizDebounce: document.getElementById('trg-wiz-debounce'),
    wizSecret: document.getElementById('trg-wiz-secret'),
    wizMinInterval: document.getElementById('trg-wiz-min-interval'),
    wizMaxRuns: document.getElementById('trg-wiz-max-runs'),
    wizPolicy: document.getElementById('trg-wiz-policy'),
    wizBudgetMinutes: document.getElementById('trg-wiz-budget-minutes'),
    wizSummary: document.getElementById('trg-wiz-summary'),
    wizPrev: document.getElementById('trg-wizard-prev'),
    wizNext: document.getElementById('trg-wizard-next'),
    wizFinish: document.getElementById('trg-wizard-finish'),
    wizSkip: document.getElementById('trg-wizard-skip'),
    wizClose: document.getElementById('trg-wizard-close'),
  };
  if (!dom.form) return { open() {}, refresh() {} };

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
  // 向导自己持有步骤与校验，主表单只负责接收它写回的值。
  const wizardView = createTriggersWizard({
    dom,
    state,
    typeHint,
    typeLabel: TYPE_LABEL,
    formatEvery,
    notify,
    syncTypeFields: view.syncTypeFields,
    save: controller.save,
    testTrigger: controller.testTrigger,
  });

  /* ── 事件 ─────────────────────────────────────────────── */

  // 表单级委托：input 与 change 都算改动。逐个字段绑定的老做法漏掉了工作流
  // 下拉框，改完它 dirty 仍是 false，刷新时就按「没有改动」回填（C01-1 的同一
  // 个 bug 换了个字段）。
  watchFormEdits(dom.form, () => {
    state.dirty = true;
    dom.hint.hidden = false;
    dom.hint.textContent = t('有未保存修改：先保存，再测试或触发。');
    // 服务端只有已保存的配置：按钮状态必须跟着脏标记走，不能让人以为
    // 正在测试的是眼前这份草稿。
    view.updateActions();
  });
  dom.type?.addEventListener('change', () => {
    view.syncTypeFields();
  });
  // 清除口令是一次显式操作：不点它，空输入框永远表示「保持原值」。
  dom.secretClear?.addEventListener('click', () => {
    state.clearSecret = true;
    if (dom.secret) dom.secret.value = '';
    view.renderSecretState(state.current?.hasSecret === true, true);
    state.dirty = true;
    dom.hint.hidden = false;
    dom.hint.textContent = t('保存后会清除口令');
    view.updateActions();
  });
  // 点了清除又输入新口令：以新口令为准，取消清除。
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
  // 测试只校验：不启动运行、不占去重与限频。
  dom.test?.addEventListener('click', () => {
    controller.testTrigger().catch((error) => notify(errText(error), 'error'));
  });
  dom.testClose?.addEventListener('click', controller.closeTestDialog);
  dom.closeTest?.addEventListener('click', controller.closeTestDialog);
  dom.del?.addEventListener('click', controller.remove);
  // 新建走向导：四步回答完再落盘；不想用可以跳过，直接在表单里填。
  dom.add?.addEventListener('click', () => {
    controller
      .confirmDiscard(t('当前改动还没保存，新建会丢失。'))
      .then((ok) => {
        if (ok) wizardView.open();
      })
      .catch((error) => notify(errText(error), 'error'));
  });
  dom.wizClose?.addEventListener('click', () => wizardView.close());
  dom.wizSkip?.addEventListener('click', () => {
    wizardView.close();
    view.newDraft();
    dom.name.focus();
  });
  dom.wizPrev?.addEventListener('click', () => wizardView.prev());
  dom.wizNext?.addEventListener('click', () => wizardView.next());
  dom.wizFinish?.addEventListener('click', () => {
    dom.wizFinish.disabled = true;
    wizardView
      .finish()
      .catch((error) => notify(errText(error), 'error'))
      .finally(() => {
        dom.wizFinish.disabled = false;
      });
  });
  for (const radio of dom.wizard?.querySelectorAll('input[name="trg-wiz-type"]') || []) {
    radio.addEventListener('change', () => wizardView.syncType());
  }

  view.syncTypeFields();
  view.newDraft();

  // 后台的定时/文件/webhook 触发不会发事件到界面，状态面板不能停在打开
  // 那一刻。15 秒一次、只在视图可见时跑；切走时不刷新，省掉无谓请求。
  let liveTimer = null;
  function startLive() {
    if (liveTimer) return;
    liveTimer = setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (dom.view?.hidden) return;
      if (state.loading) return;
      controller.refresh({ quiet: true });
    }, 15_000);
  }
  function stopLive() {
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
  }
  window.addEventListener('beforeunload', stopLive);

  return {
    open() {
      controller.refresh();
      startLive();
    },
    refresh: controller.refresh,
    stop: stopLive,
    // UI-01：离开守卫接口；保存失败返回 false，草稿与提示都留在原处。
    isDirty: () => state.dirty,
    saveNow: () => controller.save(),
    discard: () => controller.discard(),
    describeDirty: () => t('你修改了触发器配置，离开后这些修改会丢失。'),
  };
}
