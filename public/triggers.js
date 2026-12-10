/**
 * 触发器视图（A-405）。
 *
 * 之前只有 CLI 与 HTTP：桌面上根本没有入口。这一层把「什么时候跑、跑哪个
 * 模板、上次跑成没成」放进界面，并且只做三件后端已经支持的事——保存配置、
 * 立刻触发一次、取消最近一次。调度本身在服务端，界面不持有定时器。
 *
 * 列表在侧栏，表单与状态在主区：列表回答「有哪些」，主区回答「这一条现在
 * 什么状态」。两者分开，切换触发器时不会整页重排。
 */

import { t } from './i18n.js';
import { decideRefresh, watchFormEdits } from './trigger-draft.js';
import { remainingUnit, triggerHealth } from './trigger-health.js';
import { askUnsaved } from './unsaved.js';
import { askConfirm } from './confirm.js';

const TYPE_LABEL = {
  schedule: '定时',
  file: '文件变化',
  webhook: '外部事件',
  manual: '仅手动',
};

/** 每种触发方式的一句话说明。跟着语言走，所以是函数不是常量表。 */
function typeHint(type) {
  if (type === 'schedule') return t('按间隔自动跑。桌面端在跑的时候才生效。');
  if (type === 'file') return t('监听路径变化，去抖后跑一次。');
  if (type === 'webhook') return t('外部系统调用 /fire 时跑，可设口令。');
  return t('不自动跑，只在点「立即触发」时执行。');
}

export function createTriggersView({ request, notify = () => {} } = {}) {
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

  const state = {
    triggers: [],
    workflows: [],
    current: null,
    dirty: false,
    // 口令是只写字段：编辑时输入框永远为空，只有用户点「清除」才发 clearSecret。
    clearSecret: false,
    loading: false,
    // 上一次渲染工作流下拉框时的选项指纹：没变就不重建（重建会丢选中项）。
    // 初值 null 而不是 ''：空列表的指纹就是 ''，用 '' 初始化会让第一次渲染
    // 直接跳过，连「还没有模板」的占位项都不显示。
    workflowSignature: null,
  };

  /* ── 读 ───────────────────────────────────────────────── */

  async function refresh({ quiet = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    try {
      const [triggers, workflows] = await Promise.all([
        request('/api/triggers'),
        request('/api/workflows'),
      ]);
      state.triggers = Array.isArray(triggers.triggers) ? triggers.triggers : [];
      state.workflows = Array.isArray(workflows.workflows) ? workflows.workflows : [];
      renderList();
      renderWorkflowOptions();
      updateBadge();
      // 选中的那条如果被删了，退回第一条；一条都没有就显示空表单。
      // 但「有未保存草稿」时不能回填：用户切走再回来，改了一半的配置
      // 会被服务端数据覆盖，而且不会有任何提示（C01-1）。
      const plan = decideRefresh({
        currentId: state.current?.id || '',
        dirty: state.dirty,
        ids: state.triggers.map((item) => item.id),
        firstId: state.triggers[0]?.id || '',
      });
      if (plan.action === 'keep-current') {
        // 只换状态面板与动作按钮用的服务端快照，表单保持原样。
        state.current = state.triggers.find((item) => item.id === plan.id) || state.current;
        renderList();
        renderStatus();
        updateActions();
      } else if (plan.action === 'keep-draft') {
        // 新建草稿还没保存：刷新列表不能把它替换成第一条。
        renderStatus();
        updateActions();
      } else if (plan.action === 'orphan-draft') {
        // 正在编辑的触发器被别的窗口删了。草稿留着，之后的保存按新建处理；
        // 静默清空等于把用户刚写的内容一起删掉。
        state.current = null;
        renderList();
        renderStatus();
        updateActions();
        dom.hint.hidden = false;
        dom.hint.textContent = t('未保存（原触发器已被删除，保存会新建一条）');
        notify(t('正在编辑的触发器已被删除，改动仍保留在表单里'), 'error');
      } else if (plan.action === 'select') {
        select(plan.id, { keepDirty: true });
      } else {
        newDraft();
      }
    } catch (error) {
      // 后台刷新失败不弹红框：15 秒一次会把「连不上」刷成一屏噪音。
      if (!quiet) notify(error.message, 'error');
    } finally {
      state.loading = false;
    }
  }

  function updateBadge() {
    const failing = state.triggers.filter(
      (item) => item.lastState === 'FAILED' || item.lastState === 'TIMED_OUT',
    ).length;
    if (dom.badge) {
      dom.badge.hidden = failing === 0;
      dom.badge.textContent = String(failing);
    }
    dom.nav?.classList.toggle('is-alert', failing > 0);
  }

  /* ── 列表 ─────────────────────────────────────────────── */

  const TYPE_TEXT = { schedule: '定时', file: '文件变化', webhook: '外部事件', manual: '仅手动' };

  function renderList() {
    if (!dom.list) return;
    dom.list.textContent = '';
    if (!state.triggers.length) {
      if (dom.note) {
        dom.note.hidden = false;
        dom.note.textContent = t('还没有触发器。点右上角的加号建一条：选一个模板，定下什么时候跑。');
      }
      return;
    }
    if (dom.note) dom.note.hidden = true;
    for (const trigger of state.triggers) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'trg-item';
      button.dataset.id = trigger.id;
      const failed = trigger.lastState === 'FAILED' || trigger.lastState === 'TIMED_OUT';
      // 开关状态与「上次结果」是两条信息：圆点只表达开关，失败另用徽标与左侧细条。
      if (trigger.enabled) button.classList.add('is-on');
      else button.classList.add('is-off');
      if (failed) button.classList.add('is-failed');
      if (state.current?.id === trigger.id) button.classList.add('is-current');

      const dot = document.createElement('span');
      dot.className = 'trg-dot';
      const text = document.createElement('span');
      text.className = 'trg-item-text';
      const head = document.createElement('span');
      head.className = 'trg-item-head';
      const strong = document.createElement('strong');
      strong.textContent = trigger.name || trigger.id;
      head.append(strong);
      // 上次结果写成文字，不再只靠一颗圆点；失败与「已启用」是两件事。
      if (trigger.lastState) {
        const state = document.createElement('span');
        state.className = 'trg-item-state';
        state.dataset.state = trigger.lastState;
        state.textContent = stateLabel(trigger.lastState);
        head.append(state);
      }
      const small = document.createElement('small');
      const sub = subtitleOf(trigger);
      const type = TYPE_TEXT[trigger.type] || '';
      small.textContent = type && sub !== t(type) ? `${t(type)} · ${sub}` : sub;
      text.append(head, small);
      button.append(dot, text);
      button.addEventListener('click', () => {
      select(trigger.id).catch((error) => notify(error.message, 'error'));
    });
      li.append(button);
      dom.list.append(li);
    }
  }

  function subtitleOf(trigger) {
    if (trigger.type === 'schedule' && trigger.schedule) {
      return t('每 {span}', { span: formatEvery(trigger.schedule.everySec) });
    }
    if (trigger.type === 'file' && trigger.files) {
      return trigger.files.paths.join('、');
    }
    if (trigger.type === 'webhook') return t('外部事件');
    return t('仅手动');
  }

  /** ISO 时间 → 「今天 14:32 / 12-08 14:32」。状态面板里不该出现带 Z 的时区串。 */
  function formatTime(iso) {
    const at = Date.parse(iso || '');
    if (!Number.isFinite(at)) return String(iso || '');
    const date = new Date(at);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.toDateString() === now.toDateString()) return t('今天 {clock}', { clock });
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
  }

  function stateLabel(value) {
    const map = {
      RUNNING: '进行中',
      COMPLETED: '完成',
      FAILED: '失败',
      TIMED_OUT: '超时',
      CANCELLED: '已停止',
      SKIPPED: '已跳过',
    };
    return map[value] ? t(map[value]) : (value || t('已触发'));
  }

  function formatEvery(sec) {
    const n = Number(sec) || 0;
    if (n % 3600 === 0) return t('{n} 小时', { n: n / 3600 });
    if (n % 60 === 0) return t('{n} 分钟', { n: n / 60 });
    return t('{n} 秒', { n });
  }

  function renderWorkflowOptions() {
    if (!dom.workflow) return;
    // 选项没变就什么都别做：重建 <select> 会把 selectedIndex 打回 0，
    // 15 秒一次的后台刷新会把用户刚选的工作流悄悄换回第一条。
    const signature = state.workflows
      .map((item) => `${item.id}:${item.name || ''}:${item.version ?? ''}`)
      .join('|');
    if (signature === state.workflowSignature) return;
    state.workflowSignature = signature;
    const keep = dom.workflow.value;
    dom.workflow.textContent = '';
    if (!state.workflows.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = t('（还没有模板，先去工作流里建一份）');
      dom.workflow.append(option);
    } else {
      for (const item of state.workflows) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = `${item.name} · v${item.version}`;
        dom.workflow.append(option);
      }
    }
    if (!keep) return;
    // 保留当前选择；模板被删掉时补一个占位项，别把用户选的 id 悄悄换成第一条
    // （保存会被服务端明确拒绝，比静默换掉更容易发现）。
    const exists = [...dom.workflow.options].some((option) => option.value === keep);
    if (!exists) dom.workflow.append(new Option(keep, keep));
    dom.workflow.value = keep;
  }

  /* ── 表单 ─────────────────────────────────────────────── */

  /** 口令状态：摘要只有 hasSecret，没有明文，所以这里只说「有没有」。 */
  function renderSecretState(hasSecret, clearing = false) {
    if (dom.secretState) {
      dom.secretState.textContent = clearing
        ? t('保存后会清除口令。')
        : (hasSecret ? t('已设置口令；留空表示保持不变。') : t('还没有设置口令。'));
    }
    if (dom.secretClear) {
      dom.secretClear.hidden = !hasSecret || clearing;
      dom.secretClear.disabled = clearing;
    }
  }

  /**
   * 视图内的「未保存」守卫（UI-01）：换触发器 / 新建都走同一套三选一。
   * @returns {Promise<boolean>} 是否可以继续
   */
  async function confirmDiscard(message) {
    if (!state.dirty) return true;
    const choice = await askUnsaved({ message, saveLabel: t('保存并继续') });
    if (choice === 'cancel') return false;
    if (choice === 'save') return save(null, { silent: true });
    return true;
  }

  async function select(id, { keepDirty = false } = {}) {
    const trigger = state.triggers.find((item) => item.id === id);
    if (!trigger) return false;
    if (state.dirty && !keepDirty) {
      if (!(await confirmDiscard(t('当前改动还没保存，切换会丢失。')))) return false;
    }
    state.current = trigger;
    state.dirty = false;
    state.clearSecret = false;
    dom.name.value = trigger.name || '';
    if (dom.workflow) dom.workflow.value = trigger.workflowId || '';
    dom.type.value = trigger.type || 'manual';
    dom.every.value = String(trigger.schedule?.everySec ?? 900);
    dom.paths.value = (trigger.files?.paths || []).join('\n');
    if (dom.recursive) dom.recursive.checked = trigger.files?.recursive !== false;
    dom.debounce.value = String(trigger.files?.debounceSec ?? 30);
    // 摘要不含明文口令：永远从空开始，留空 = 保持原值。
    dom.secret.value = '';
    renderSecretState(trigger.hasSecret === true);
    dom.params.value = Object.entries(trigger.params || {})
      .map(([key, value]) => `${key}=${value}`).join('\n');
    dom.minInterval.value = String(trigger.limits?.minIntervalSec ?? 60);
    dom.maxRuns.value = String(trigger.limits?.maxRunsPerHour ?? 6);
    dom.policy.value = trigger.budget?.policy || 'stop';
    const maxMs = Number(trigger.budget?.limits?.maxDurationMs);
    dom.budgetMinutes.value = String(Number.isFinite(maxMs) ? Math.round(maxMs / 60000) : 0);
    dom.enabled.checked = trigger.enabled !== false;
    syncTypeFields();
    renderList();
    renderStatus();
    updateActions();
    dom.hint.hidden = true;
    return true;
  }

  function newDraft() {
    state.current = null;
    state.dirty = false;
    state.clearSecret = false;
    dom.name.value = '';
    if (dom.workflow) dom.workflow.value = state.workflows[0]?.id || '';
    dom.type.value = 'schedule';
    dom.every.value = '900';
    dom.paths.value = '';
    if (dom.recursive) dom.recursive.checked = true;
    dom.debounce.value = '30';
    dom.secret.value = '';
    renderSecretState(false);
    dom.params.value = '';
    dom.minInterval.value = '60';
    dom.maxRuns.value = '6';
    dom.policy.value = 'stop';
    dom.budgetMinutes.value = '0';
    dom.enabled.checked = true;
    syncTypeFields();
    renderStatus();
    updateActions();
    dom.hint.hidden = true;
  }

  function syncTypeFields() {
    const type = dom.type.value;
    dom.everyField.hidden = type !== 'schedule';
    dom.pathsField.hidden = type !== 'file';
    dom.debounceField.hidden = type !== 'file';
    dom.secretField.hidden = type !== 'webhook';
    if (dom.sub) dom.sub.textContent = typeHint(type);
  }

  /* ── 新建向导（UI-03） ────────────────────────────────── */
  //
  // 直接摊开表单要用户同时回答「跑什么、什么时候跑、失败怎么办」，第一次
  // 配置的人很容易停在一屏参数前。向导把同样的问题拆成四步，高级项收进
  // 折叠区；最后仍写回主表单再走同一个 save()，不复制一套提交逻辑。

  const wizard = { step: 1 };

  function wizardType() {
    return dom.wizard?.querySelector('input[name="trg-wiz-type"]:checked')?.value || 'schedule';
  }

  function wizardParamMap() {
    const params = {};
    for (const line of String(dom.wizParams?.value || '').split('\n')) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (key) params[key] = value;
    }
    return params;
  }

  function renderWizardWorkflows() {
    if (!dom.wizWorkflow) return;
    dom.wizWorkflow.textContent = '';
    if (!state.workflows.length) {
      dom.wizWorkflow.append(new Option(t('（还没有模板，先去工作流里建一份）'), ''));
      return;
    }
    for (const item of state.workflows) {
      dom.wizWorkflow.append(new Option(`${item.name} · v${item.version}`, item.id));
    }
    dom.wizWorkflow.value = state.workflows[0].id;
  }

  function syncWizardType() {
    const type = wizardType();
    for (const node of dom.wizard?.querySelectorAll('[data-wiz-for]') || []) {
      node.hidden = node.dataset.wizFor !== type;
    }
    // :has() 不是所有内核都支持，选中态由类名决定。
    for (const card of dom.wizard?.querySelectorAll('.wiz-card') || []) {
      const radio = card.querySelector('input[name="trg-wiz-type"]');
      card.classList.toggle('is-picked', Boolean(radio?.checked));
    }
  }

  function suggestedWizardName() {
    const option = dom.wizWorkflow?.selectedOptions?.[0];
    const base = String(option?.textContent || '').split(' · v')[0].trim() || t('自动化');
    return `${base} · ${t(TYPE_LABEL[wizardType()])}`;
  }

  function renderWizardStep() {
    if (!dom.wizard) return;
    const step = wizard.step;
    if (dom.wizProgress) {
      dom.wizProgress.textContent = t('第 {current} / {total} 步', { current: step, total: 4 });
    }
    for (const section of dom.wizard.querySelectorAll('[data-wiz-step]')) {
      section.hidden = Number(section.dataset.wizStep) !== step;
    }
    for (const item of dom.wizSteps?.querySelectorAll('li') || []) {
      const value = Number(item.dataset.step);
      item.classList.toggle('is-current', value === step);
      item.classList.toggle('is-done', value < step);
    }
    if (dom.wizPrev) dom.wizPrev.hidden = step === 1;
    if (dom.wizNext) {
      dom.wizNext.hidden = step === 4;
      dom.wizNext.textContent = step === 3 ? t('下一步：确认') : t('下一步');
    }
    if (dom.wizFinish) dom.wizFinish.hidden = step !== 4;
    if (step === 4) renderWizardSummary();
  }

  function renderWizardSummary() {
    if (!dom.wizSummary) return;
    dom.wizSummary.textContent = '';
    const type = wizardType();
    const workflow = state.workflows.find((item) => item.id === dom.wizWorkflow?.value);
    const params = wizardParamMap();
    const rows = [];
    rows.push([t('名称'), dom.wizName?.value.trim() || suggestedWizardName()]);
    rows.push([t('触发方式'), `${t(TYPE_LABEL[type])} · ${typeHint(type)}`]);
    rows.push([t('模板'), workflow ? `${workflow.name} · v${workflow.version}` : t('未选择')]);
    rows.push([t('参数'), Object.keys(params).length
      ? t('{n} 个', { n: Object.keys(params).length })
      : t('无')]);
    if (type === 'schedule') {
      rows.push([t('间隔'), formatEvery(Number(dom.wizEvery?.value) || 900)]);
    }
    if (type === 'file') {
      const paths = String(dom.wizPaths?.value || '').split('\n')
        .map((line) => line.trim()).filter(Boolean);
      rows.push([t('监听路径'), paths.join('、') || t('未设置')]);
      rows.push([t('递归子目录'), dom.wizRecursive?.checked ? t('是') : t('否')]);
    }
    if (type === 'webhook') {
      rows.push([t('口令'), String(dom.wizSecret?.value || '').trim()
        ? t('已设置')
        : t('未设置（知道地址就能触发）')]);
    }
    rows.push([t('限频'), t('最小间隔 {min} 秒 · 每小时最多 {max} 次', {
      min: Number(dom.wizMinInterval?.value) || 0,
      max: Number(dom.wizMaxRuns?.value) || 1,
    })]);
    const minutes = Number(dom.wizBudgetMinutes?.value) || 0;
    rows.push([t('预算'), minutes > 0 ? t('最长运行 {n} 分钟', { n: minutes }) : t('用全局设置')]);
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dom.wizSummary.append(dt, dd);
    }
  }

  function openWizard() {
    if (!dom.wizard) return;
    wizard.step = 1;
    if (dom.wizName) dom.wizName.value = '';
    if (dom.wizParams) dom.wizParams.value = '';
    if (dom.wizEvery) dom.wizEvery.value = '900';
    if (dom.wizPaths) dom.wizPaths.value = '';
    if (dom.wizRecursive) dom.wizRecursive.checked = true;
    if (dom.wizDebounce) dom.wizDebounce.value = '30';
    if (dom.wizSecret) dom.wizSecret.value = '';
    if (dom.wizMinInterval) dom.wizMinInterval.value = '60';
    if (dom.wizMaxRuns) dom.wizMaxRuns.value = '6';
    if (dom.wizPolicy) dom.wizPolicy.value = 'stop';
    if (dom.wizBudgetMinutes) dom.wizBudgetMinutes.value = '0';
    const first = dom.wizard.querySelector('input[name="trg-wiz-type"][value="schedule"]');
    if (first) first.checked = true;
    renderWizardWorkflows();
    syncWizardType();
    renderWizardStep();
    if (typeof dom.wizard.showModal === 'function') dom.wizard.showModal();
    else dom.wizard.setAttribute('open', '');
  }

  function closeWizard() {
    if (!dom.wizard) return;
    if (typeof dom.wizard.close === 'function') dom.wizard.close();
    else dom.wizard.removeAttribute('open');
  }

  function wizardNext() {
    if (wizard.step === 2) {
      if (!dom.wizWorkflow?.value) {
        notify(t('先选一个工作流模板'), 'error');
        dom.wizWorkflow?.focus();
        return;
      }
      // 名字留空就给一个能认出来的默认值，省一步打字；之后随时能改。
      if (!String(dom.wizName?.value || '').trim()) dom.wizName.value = suggestedWizardName();
    }
    if (wizard.step === 3 && wizardType() === 'file'
      && !String(dom.wizPaths?.value || '').trim()) {
      notify(t('文件触发器至少要有一个监听路径'), 'error');
      dom.wizPaths?.focus();
      return;
    }
    wizard.step = Math.min(4, wizard.step + 1);
    renderWizardStep();
  }

  /** 把向导的答案写回主表单：提交仍只有 save() 一条路。 */
  function applyWizardToForm() {
    const type = wizardType();
    dom.name.value = String(dom.wizName?.value || '').trim() || suggestedWizardName();
    if (dom.workflow) dom.workflow.value = dom.wizWorkflow?.value || '';
    dom.type.value = type;
    dom.every.value = String(Number(dom.wizEvery?.value) || 900);
    dom.paths.value = String(dom.wizPaths?.value || '');
    if (dom.recursive) dom.recursive.checked = dom.wizRecursive ? dom.wizRecursive.checked : true;
    dom.debounce.value = String(Number(dom.wizDebounce?.value) || 30);
    dom.secret.value = String(dom.wizSecret?.value || '').trim();
    dom.params.value = String(dom.wizParams?.value || '');
    dom.minInterval.value = String(Number(dom.wizMinInterval?.value) || 0);
    dom.maxRuns.value = String(Number(dom.wizMaxRuns?.value) || 1);
    dom.policy.value = dom.wizPolicy?.value || 'stop';
    dom.budgetMinutes.value = String(Number(dom.wizBudgetMinutes?.value) || 0);
    dom.enabled.checked = true;
    state.current = null;
    state.clearSecret = false;
    syncTypeFields();
    // 程序化赋值不会触发 input/change：脏标记要自己打上，
    // 这样保存失败时「有未保存修改」的提示是准的。
    state.dirty = true;
  }

  async function finishWizard() {
    applyWizardToForm();
    const ok = await save();
    if (!ok) return false;
    closeWizard();
    // 「保存并测试」不能只保存：校验一次，把能不能跑直接摊在眼前。
    await testTrigger();
    return true;
  }

  function updateActions() {
    const has = Boolean(state.current);
    // 未保存时服务端只有旧配置：测试和触发都会跑「上一个版本」，必须禁用。
    const locked = !has || state.dirty;
    dom.fire.disabled = locked;
    dom.test.disabled = locked;
    dom.cancel.disabled = !has || !state.current?.lastRunId;
    dom.del.disabled = !has;
  }

  function collect() {
    const params = {};
    for (const line of String(dom.params.value || '').split('\n')) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (key) params[key] = value;
    }
    const minutes = Number(dom.budgetMinutes.value) || 0;
    return {
      name: String(dom.name.value || '').trim(),
      workflowId: dom.workflow?.value || '',
      type: dom.type.value,
      enabled: dom.enabled.checked,
      params,
      schedule: { everySec: Number(dom.every.value) || 900 },
      files: {
        paths: String(dom.paths.value || '').split('\n').map((line) => line.trim()).filter(Boolean),
        debounceSec: Number(dom.debounce.value) || 30,
        recursive: dom.recursive ? dom.recursive.checked : true,
      },
      // 口令是只写字段：空串 = 保持原值（服务端语义），
      // 只有点过「清除」才发 clearSecret。
      secret: String(dom.secret.value || '').trim(),
      ...(state.clearSecret ? { clearSecret: true } : {}),
      limits: {
        minIntervalSec: Number(dom.minInterval.value) || 0,
        maxRunsPerHour: Number(dom.maxRuns.value) || 1,
      },
      budget: minutes > 0
        ? { policy: dom.policy.value, limits: { maxDurationMs: minutes * 60_000 } }
        : null,
    };
  }

  async function save(event, { silent = false } = {}) {
    event?.preventDefault();
    const payload = collect();
    if (!payload.name) {
      notify(t('触发器需要一个名字'), 'error');
      dom.name.focus();
      return false;
    }
    if (!payload.workflowId) {
      notify(t('先选一个工作流模板'), 'error');
      dom.workflow?.focus();
      return false;
    }
    dom.save.disabled = true;
    try {
      const data = state.current
        ? await request(`/api/triggers/${state.current.id}`, { method: 'PATCH', body: payload })
        : await request('/api/triggers', { method: 'POST', body: payload });
      state.current = data.trigger;
      state.dirty = false;
      state.clearSecret = false;
      if (!silent) notify(t('已保存'));
      await refresh();
      if (data.trigger?.id) select(data.trigger.id, { keepDirty: true });
      return true;
    } catch (error) {
      // 失败保留草稿：dirty 不动，用户改完还能再存。
      notify(error.message, 'error');
      return false;
    } finally {
      dom.save.disabled = false;
    }
  }

  /**
   * 测试/触发前先落盘（UI-01）：表单有未保存改动时，服务端拿到的仍是旧配置。
   * 自动保存并明确说出来，别让用户以为测的是刚改的那份。
   */
  async function saveBeforeAction(message) {
    if (!state.dirty) return true;
    const saved = await save(null, { silent: true });
    if (!saved) return false;
    notify(message);
    return true;
  }

  async function fire() {
    if (!state.current) return;
    if (!(await saveBeforeAction(t('已保存当前修改，正在触发')))) return;
    dom.fire.disabled = true;
    try {
      const data = await request(`/api/triggers/${state.current.id}/fire`, {
        method: 'POST',
        // manual：这是桌面端的人工操作，不该被 webhook 口令挡住；
        // 外部调用不带这个字段，仍然要过口令。
        body: { reason: '桌面端手动触发', manual: true },
      });
      if (data.skipped) notify(t('这次没有启动：{reason}', { reason: data.reason }));
      else notify(t('已启动运行 {id}', { id: data.run?.id || '' }));
      await refresh();
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      updateActions();
    }
  }

  async function cancelLast() {
    if (!state.current) return;
    try {
      const data = await request(`/api/triggers/${state.current.id}/cancel`, { method: 'POST', body: {} });
      notify(data.already ? t('那次运行已经结束了') : t('已请求停止'));
      await refresh();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  /* ── 测试触发（U03）：只校验，不启动运行 ───────────────── */

  function renderTestResult(result) {
    if (!result?.ok) {
      dom.testSub.textContent = t('现在不能启动');
    } else {
      dom.testSub.textContent = t('可以启动');
    }
    const frag = document.createDocumentFragment();
    const list = document.createElement('ul');
    list.className = 'trg-check-list';
    for (const check of result?.checks || []) {
      const li = document.createElement('li');
      li.className = `trg-check is-${check.level || 'info'}`;
      const label = document.createElement('strong');
      label.textContent = check.label || '';
      const detail = document.createElement('span');
      detail.textContent = check.detail || '';
      li.append(label, detail);
      list.append(li);
    }
    frag.append(list);

    if (result?.plan) {
      const facts = document.createElement('ul');
      facts.className = 'wf-preview-facts';
      const fact = (label, value) => {
        const li = document.createElement('li');
        const strong = document.createElement('span');
        strong.textContent = `${label}：`;
        li.append(strong, document.createTextNode(value));
        facts.append(li);
      };
      fact(t('任务'), String(result.plan.tasks?.length || 0));
      fact(t('模式'), result.plan.mode || t('未指定'));
      fact(t('候选执行者'), (result.plan.harnessIds || []).join('、') || t('未指定'));
      fact(t('工作目录'), result.plan.cwd || t('未指定'));
      fact(t('预算'), result.plan.budget ? t('已设置') : t('不限'));
      if (result.plan.sandbox) {
        fact(t('实际隔离'), result.plan.sandbox.ok === false
          ? t('要求隔离但本机做不到：{reason}', { reason: result.plan.sandbox.reason || t('未知原因') })
          : result.plan.sandbox.mode === 'enforced'
            ? t('已隔离（{mechanism}）', { mechanism: result.plan.sandbox.mechanism || 'sandbox' })
            : t('未隔离'));
      }
      frag.append(facts);
    }

    dom.testBody.replaceChildren(frag);
    dom.testNote.textContent = t('测试只校验，不会创建运行，也不占去重与限频窗口。');
    if (typeof dom.testDialog?.showModal === 'function') dom.testDialog.showModal();
    else dom.testDialog?.setAttribute('open', '');
  }

  async function testTrigger() {
    if (!state.current) return;
    if (!(await saveBeforeAction(t('已保存当前修改，正在测试')))) return;
    dom.test.disabled = true;
    try {
      const result = await request(`/api/triggers/${state.current.id}/test`, { method: 'POST', body: {} });
      renderTestResult(result);
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      dom.test.disabled = !state.current;
    }
  }

  function closeTestDialog() {
    if (typeof dom.testDialog?.close === 'function') dom.testDialog.close();
    else dom.testDialog?.removeAttribute('open');
  }

  async function remove() {
    if (!state.current) return;
    const ok = await askConfirm({
      title: t('删除触发器'),
      message: t('删除触发器「{name}」？', { name: state.current.name || state.current.id }),
      detail: t('删除后不再监听；已经产生的运行记录会保留。'),
      confirmLabel: t('删除触发器'),
      danger: true,
    });
    if (!ok) return;
    try {
      await request(`/api/triggers/${state.current.id}`, { method: 'DELETE' });
      state.current = null;
      notify(t('已删除'));
      await refresh();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  /* ── 状态面板 ─────────────────────────────────────────── */

  /** 跳过原因 → 一句能指导下一步的话。详情保留原文，英文界面也不吞证据。 */
  function describeReason(reason) {
    const detail = String(reason?.detail || '');
    switch (reason?.code) {
      case 'template-missing':
        return t('绑定的模板已不存在，触发会被拒绝。');
      case 'harness-missing':
        return t('执行者已卸载：{list}', { list: detail });
      case 'deduped':
        return t('事件被去重：同一事件在去抖窗口内只算一次。');
      case 'rate-limited':
        return t('触发被限频：{detail}', { detail });
      case 'watcher-invalid':
        return t('文件监听路径无效：{detail}', { detail });
      case 'partial-watch':
        return t('监听范围不完整：{detail}', { detail });
      case 'disabled':
        return t('触发器已停用，自动触发不会跑。');
      default:
        return t('上次被跳过：{detail}', { detail });
    }
  }

  function listeningDetail(trigger) {
    if (trigger.type === 'schedule') {
      return t('每 {span}检查一次；只在应用运行时生效。', {
        span: formatEvery(trigger.schedule?.everySec),
      });
    }
    if (trigger.type === 'file') {
      const count = Array.isArray(trigger.files?.paths) ? trigger.files.paths.length : 0;
      return t('正在监听 {n} 个路径{scope}。', {
        n: count,
        scope: trigger.files?.recursive !== false ? t('（含子目录）') : t('（仅根目录）'),
      });
    }
    if (trigger.type === 'webhook') return t('外部系统 POST /fire 时会触发。');
    return t('不自动触发，只在你点「立即触发」时执行。');
  }

  /** 「现在到底在不在监听」：开关、调度、模板、执行者分开说，不合并成一句「已启用」。 */
  function renderHealth(trigger) {
    const health = triggerHealth(trigger, { now: Date.now() });
    const meta = {
      listening: {
        tone: 'ok',
        // webhook / manual 没有「监听」这回事，标题要说实话。
        title: trigger.type === 'webhook'
          ? t('等待外部调用')
          : trigger.type === 'manual'
            ? t('仅手动触发')
            : t('正在监听'),
        detail: listeningDetail(trigger),
      },
      disabled: {
        tone: 'off',
        title: t('已停用'),
        detail: t('自动触发不会跑；点「立即触发」仍可人工跑一次，但不会重新启用。'),
      },
      'not-armed': {
        tone: 'warn',
        title: t('未挂起'),
        detail: t('定时与文件监听只在桌面服务运行时生效；关掉应用就会停止。'),
      },
      blocked: {
        tone: 'error',
        title: t('已挂起，但现在跑不起来'),
        detail: t('模板或执行者有问题，触发会被拒绝；先修好下面的原因。'),
      },
    };
    const view = meta[health.state] || meta.listening;
    const box = document.createElement('section');
    box.className = `trg-health is-${view.tone}`;
    box.dataset.state = health.state;
    const dot = document.createElement('span');
    dot.className = 'trg-health-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('div');
    text.className = 'trg-health-text';
    const strong = document.createElement('strong');
    strong.textContent = view.title;
    const p = document.createElement('p');
    p.textContent = view.detail;
    text.append(strong, p);
    box.append(dot, text);

    const frag = document.createDocumentFragment();
    frag.append(box);
    if (health.reasons.length) {
      const ul = document.createElement('ul');
      ul.className = 'trg-health-reasons';
      for (const reason of health.reasons) {
        const li = document.createElement('li');
        li.className = `is-${reason.level || 'info'}`;
        li.textContent = describeReason(reason);
        ul.append(li);
      }
      frag.append(ul);
    }
    return frag;
  }


  /** 文件监听的路径、递归与限制：长路径必须能折行，不能撑开状态栏。 */
  function renderFiles(trigger) {
    const section = document.createElement('section');
    section.className = 'trg-files';
    const h = document.createElement('h3');
    h.textContent = t('文件监听');
    const list = document.createElement('ul');
    list.className = 'trg-file-paths';
    for (const one of trigger.files?.paths || []) {
      const li = document.createElement('li');
      li.textContent = one;
      list.append(li);
    }
    const facts = document.createElement('p');
    facts.className = 'field-note';
    facts.textContent = [
      trigger.files?.recursive !== false ? t('递归子目录') : t('仅根目录'),
      t('去抖 {n} 秒', { n: Number(trigger.files?.debounceSec) || 0 }),
    ].join(' · ');
    section.append(h, list, facts);
    return section;
  }

  /** Webhook 接入信息：把「怎么调」直接写出来，而不是让用户去翻 README。 */
  function renderWebhook(trigger) {
    const section = document.createElement('section');
    section.className = 'trg-webhook';
    const h = document.createElement('h3');
    h.textContent = t('Webhook 接入信息');
    const dl = document.createElement('dl');
    dl.className = 'trg-kv trg-kv-code';
    const row = (label, value, code = false) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      if (code) {
        const el = document.createElement('code');
        el.textContent = value;
        dd.append(el);
      } else {
        dd.textContent = value;
      }
      dl.append(dt, dd);
    };
    row(t('请求方式'), 'POST');
    row(t('接口路径'), `/api/triggers/${trigger.id}/fire`, true);
    // 头名与取值分两行：挤在一行时 `<` 会断在行尾，看起来像没写完。
    const headerRow = (label, header, value) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      const code = document.createElement('code');
      code.textContent = header;
      dd.append(code, document.createElement('br'), document.createTextNode(value));
      dl.append(dt, dd);
    };
    headerRow(t('鉴权'), 'Authorization', t('Bearer <服务令牌>'));
    headerRow(t('口令'), 'x-icolink-trigger-secret', trigger.hasSecret
      ? t('已设置（不回显）')
      : t('未设置（知道地址就能触发）'));
    row(t('事件去重'), t('eventId · 600 秒'));

    const origin = (typeof location !== 'undefined' && location.origin)
      ? location.origin
      : 'http://127.0.0.1:<端口>';
    const lines = [
      `curl -X POST ${origin}/api/triggers/${trigger.id}/fire \\`,
      '  -H "Authorization: Bearer <服务令牌>"',
      '  -H "Content-Type: application/json"',
    ];
    if (trigger.hasSecret) lines.push('  -H "x-icolink-trigger-secret: <Webhook 口令>"');
    lines.push('  -d \'{"reason":"外部事件","eventId":"evt-001"}\'');
    const template = lines.join('\n');

    const pre = document.createElement('pre');
    pre.className = 'trg-curl';
    pre.textContent = template;

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn btn-quiet btn-sm';
    copy.textContent = t('复制请求模板');
    copy.addEventListener('click', () => {
      const done = () => notify(t('请求模板已复制'));
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(template).then(done)
          .catch(() => notify(t('复制失败，请手动选中下面的模板'), 'error'));
      } else {
        notify(t('复制失败，请手动选中下面的模板'), 'error');
      }
    });

    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = t('把 <服务令牌>、<Webhook 口令> 与本机地址换成真实值。口令不会显示在界面上，忘了就重设一个。');

    section.append(h, dl, pre, copy, note);
    return section;
  }

  function renderStatus() {
    if (!dom.status) return;
    dom.status.textContent = '';
    if (!state.current) {
      const p = document.createElement('p');
      p.className = 'trg-status-empty';
      p.textContent = t('选中左边的触发器，这里显示它上一次跑得怎么样。');
      dom.status.append(p);
      return;
    }
    const trigger = state.current;
    const health = triggerHealth(trigger, { now: Date.now() });
    dom.status.append(renderHealth(trigger));
    // 「服务在跑」不是永久事实：关掉应用，定时器与文件监听就一起停了。
    // 这句话要常驻，而不是只在出问题时才说。
    if (health.state === 'listening' && (trigger.type === 'schedule' || trigger.type === 'file')) {
      const note = document.createElement('p');
      note.className = 'field-note trg-health-note';
      note.textContent = t('能看到这个页面说明服务在运行；关掉应用后监听会一起停止。');
      dom.status.append(note);
    }

    const h = document.createElement('h3');
    h.textContent = t('状态');
    const dl = document.createElement('dl');
    dl.className = 'trg-kv';
    const row = (label, value) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dl.append(dt, dd);
    };
    row(t('开关'), trigger.enabled ? t('已启用') : t('已停用'));
    row(t('模板'), trigger.workflowName || trigger.workflowId);
    row(t('上次'), trigger.lastRunAt
      ? `${stateLabel(trigger.lastState)} · ${formatTime(trigger.lastRunAt)}`
      : t('还没跑过'));
    if (health.next) {
      if (health.next.overdue) {
        row(t('下次（预计）'), t('已过预计时间，等待调度'));
      } else {
        const unit = remainingUnit(health.next.remainingMs);
        const span = unit.unit === 'hour'
          ? t('{n} 小时', { n: unit.n })
          : unit.unit === 'minute'
            ? t('{n} 分钟', { n: unit.n })
            : t('{n} 秒', { n: unit.n });
        row(t('下次（预计）'), t('{time} · 约 {span}后', {
          time: formatTime(new Date(health.next.at).toISOString()),
          span,
        }));
      }
    }
    if (trigger.lastRunAt) {
      row(t('触发原因'), trigger.lastReason || t('未记录'));
      row(t('最近运行'), trigger.lastRunId
        ? `${stateLabel(trigger.lastState)} · ${trigger.lastRunId}`
        : t('没有记录'));
    }
    if (trigger.lastError) row(t('原因'), trigger.lastError);
    dom.status.append(h, dl);
    if (health.next && !health.next.overdue) {
      const note = document.createElement('p');
      note.className = 'field-note';
      note.textContent = t('这只是按上次运行加间隔的估计，不是保证执行时间。');
      dom.status.append(note);
    }

    if (trigger.type === 'webhook') dom.status.append(renderWebhook(trigger));
    if (trigger.type === 'file') dom.status.append(renderFiles(trigger));

    if (Array.isArray(trigger.failures) && trigger.failures.length) {
      const title = document.createElement('h3');
      title.textContent = t('最近失败');
      title.style.marginTop = '14px';
      const ul = document.createElement('ul');
      ul.className = 'trg-failures';
      for (const item of trigger.failures.slice(0, 5)) {
        const li = document.createElement('li');
        const time = document.createElement('time');
        time.textContent = formatTime(item.at);
        li.append(time, document.createTextNode(item.error || ''));
        ul.append(li);
      }
      dom.status.append(title, ul);
    }
  }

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
    updateActions();
  });
  dom.type?.addEventListener('change', () => {
    syncTypeFields();
  });
  // 清除口令是一次显式操作：不点它，空输入框永远表示「保持原值」。
  dom.secretClear?.addEventListener('click', () => {
    state.clearSecret = true;
    if (dom.secret) dom.secret.value = '';
    renderSecretState(state.current?.hasSecret === true, true);
    state.dirty = true;
    dom.hint.hidden = false;
    dom.hint.textContent = t('保存后会清除口令');
    updateActions();
  });
  // 点了清除又输入新口令：以新口令为准，取消清除。
  dom.secret?.addEventListener('input', () => {
    if (String(dom.secret.value || '').trim() && state.clearSecret) {
      state.clearSecret = false;
      renderSecretState(state.current?.hasSecret === true);
    }
  });
  dom.form.addEventListener('submit', save);
  dom.revert?.addEventListener('click', () => {
    if (state.current) select(state.current.id, { keepDirty: true });
    else newDraft();
  });
  dom.fire?.addEventListener('click', fire);
  dom.cancel?.addEventListener('click', cancelLast);
  // 测试只校验：不启动运行、不占去重与限频。
  dom.test?.addEventListener('click', () => {
    testTrigger().catch((error) => notify(error.message, 'error'));
  });
  dom.testClose?.addEventListener('click', closeTestDialog);
  dom.closeTest?.addEventListener('click', closeTestDialog);
  dom.del?.addEventListener('click', remove);
  // 新建走向导：四步回答完再落盘；不想用可以跳过，直接在表单里填。
  dom.add?.addEventListener('click', () => {
    confirmDiscard(t('当前改动还没保存，新建会丢失。'))
      .then((ok) => { if (ok) openWizard(); })
      .catch((error) => notify(error.message, 'error'));
  });
  dom.wizClose?.addEventListener('click', closeWizard);
  dom.wizSkip?.addEventListener('click', () => {
    closeWizard();
    newDraft();
    dom.name.focus();
  });
  dom.wizPrev?.addEventListener('click', () => {
    wizard.step = Math.max(1, wizard.step - 1);
    renderWizardStep();
  });
  dom.wizNext?.addEventListener('click', wizardNext);
  dom.wizFinish?.addEventListener('click', () => {
    dom.wizFinish.disabled = true;
    finishWizard().catch((error) => notify(error.message, 'error'))
      .finally(() => { dom.wizFinish.disabled = false; });
  });
  for (const radio of dom.wizard?.querySelectorAll('input[name="trg-wiz-type"]') || []) {
    radio.addEventListener('change', syncWizardType);
  }

  syncTypeFields();
  newDraft();

  // 后台的定时/文件/webhook 触发不会发事件到界面，状态面板不能停在打开
  // 那一刻。15 秒一次、只在视图可见时跑；切走时不刷新，省掉无谓请求。
  let liveTimer = null;
  function startLive() {
    if (liveTimer) return;
    liveTimer = setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (dom.view?.hidden) return;
      if (state.loading) return;
      refresh({ quiet: true });
    }, 15_000);
  }
  function stopLive() {
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
  }
  window.addEventListener('beforeunload', stopLive);

  return {
    open() {
      refresh();
      startLive();
    },
    refresh,
    stop: stopLive,
    // UI-01：离开守卫接口；保存失败返回 false，草稿与提示都留在原处。
    isDirty: () => state.dirty,
    saveNow: () => save(),
    discard: () => {
      state.dirty = false;
      state.clearSecret = false;
      dom.hint.hidden = true;
      if (state.current?.id) select(state.current.id, { keepDirty: true });
      else newDraft();
    },
    describeDirty: () => t('你修改了触发器配置，离开后这些修改会丢失。'),
  };
}
