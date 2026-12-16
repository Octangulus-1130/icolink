/**
 * 新建触发器向导（UI-03）。
 *
 * 直接摊开表单要用户同时回答「跑什么、什么时候跑、失败怎么办」，第一次
 * 配置的人很容易停在一屏参数前。向导把同样的问题拆成四步，高级项收进
 * 折叠区；最后仍写回主表单再走同一个 save()，不复制一套提交逻辑。
 *
 * 依赖全部显式传入：dom（表单与对话框引用）、state（模板列表）、以及主表单
 * 的 syncTypeFields / save / testTrigger。这里不自己发请求，也不持有调度。
 */
import { t } from './i18n.js';
import { openSheet } from './app/dom.js';

/** 每次打开都从同一组默认值开始，避免上一次的输入漏进来。 */
function resetFields(dom) {
  const defaults = [
    ['wizName', ''],
    ['wizParams', ''],
    ['wizEvery', '900'],
    ['wizPaths', ''],
    ['wizDebounce', '30'],
    ['wizSecret', ''],
    ['wizMinInterval', '60'],
    ['wizMaxRuns', '6'],
    ['wizPolicy', 'stop'],
    ['wizBudgetMinutes', '0'],
  ];
  for (const [key, value] of defaults) {
    if (dom[key]) dom[key].value = value;
  }
  if (dom.wizRecursive) dom.wizRecursive.checked = true;
}

/** 步骤条：样式状态 + 读屏的 aria-current（只标当前步）。 */
function markWizardStep(item, value, step) {
  item.classList.toggle('is-current', value === step);
  item.classList.toggle('is-done', value < step);
  if (value === step) item.setAttribute('aria-current', 'step');
  else item.removeAttribute('aria-current');
}

function wizardType(dom) {
  return dom.wizard?.querySelector('input[name="trg-wiz-type"]:checked')?.value || 'schedule';
}

function wizardParamMap(dom) {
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

function renderWizardWorkflows(dom, state) {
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

function syncWizardType(dom) {
  const type = wizardType(dom);
  for (const node of dom.wizard?.querySelectorAll('[data-wiz-for]') || []) {
    node.hidden = node.dataset.wizFor !== type;
  }
  // :has() 不是所有内核都支持，选中态由类名决定。
  for (const card of dom.wizard?.querySelectorAll('.wiz-card') || []) {
    const radio = card.querySelector('input[name="trg-wiz-type"]');
    card.classList.toggle('is-picked', Boolean(radio?.checked));
  }
}

function suggestedWizardName(dom, typeLabel, type) {
  const option = dom.wizWorkflow?.selectedOptions?.[0];
  const base =
    String(option?.textContent || '')
      .split(' · v')[0]
      .trim() || t('自动化');
  return `${base} · ${t(typeLabel[type])}`;
}

function wizardSummaryRows(dom, type, workflow, meta) {
  const { typeLabel, typeHint, formatEvery } = meta;
  const params = wizardParamMap(dom);
  const rows = [];
  rows.push([t('名称'), dom.wizName?.value.trim() || suggestedWizardName(dom, typeLabel, type)]);
  rows.push([t('触发方式'), `${t(typeLabel[type])} · ${typeHint(type)}`]);
  rows.push([t('模板'), workflow ? `${workflow.name} · v${workflow.version}` : t('未选择')]);
  rows.push([
    t('参数'),
    Object.keys(params).length ? t('{n} 个', { n: Object.keys(params).length }) : t('无'),
  ]);
  if (type === 'schedule') {
    rows.push([t('间隔'), formatEvery(Number(dom.wizEvery?.value) || 900)]);
  }
  if (type === 'file') {
    const paths = String(dom.wizPaths?.value || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    rows.push([t('监听路径'), paths.join('、') || t('未设置')]);
    rows.push([t('递归子目录'), dom.wizRecursive?.checked ? t('是') : t('否')]);
  }
  if (type === 'webhook') {
    rows.push([
      t('口令'),
      String(dom.wizSecret?.value || '').trim() ? t('已设置') : t('未设置（知道地址就能触发）'),
    ]);
  }
  rows.push([
    t('限频'),
    t('最小间隔 {min} 秒 · 每小时最多 {max} 次', {
      min: Number(dom.wizMinInterval?.value) || 0,
      max: Number(dom.wizMaxRuns?.value) || 1,
    }),
  ]);
  const minutes = Number(dom.wizBudgetMinutes?.value) || 0;
  rows.push([t('预算'), minutes > 0 ? t('最长运行 {n} 分钟', { n: minutes }) : t('用全局设置')]);
  return rows;
}

export function createTriggersWizard({
  dom,
  state,
  typeHint,
  typeLabel,
  formatEvery,
  notify,
  syncTypeFields,
  save,
  testTrigger,
}) {
  const wizard = { step: 1 };
  const summaryMeta = { typeLabel, typeHint, formatEvery };

  function renderWizardSummary() {
    if (!dom.wizSummary) return;
    dom.wizSummary.textContent = '';
    const type = wizardType(dom);
    const workflow = state.workflows.find((item) => item.id === dom.wizWorkflow?.value);
    for (const [label, value] of wizardSummaryRows(dom, type, workflow, summaryMeta)) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dom.wizSummary.append(dt, dd);
    }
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
      markWizardStep(item, value, step);
    }
    if (dom.wizPrev) dom.wizPrev.hidden = step === 1;
    if (dom.wizNext) {
      dom.wizNext.hidden = step === 4;
      dom.wizNext.textContent = step === 3 ? t('下一步：确认') : t('下一步');
    }
    if (dom.wizFinish) dom.wizFinish.hidden = step !== 4;
    if (step === 4) renderWizardSummary();
  }

  function open() {
    if (!dom.wizard) return;
    wizard.step = 1;
    resetFields(dom);
    const first = dom.wizard.querySelector('input[name="trg-wiz-type"][value="schedule"]');
    if (first) first.checked = true;
    renderWizardWorkflows(dom, state);
    syncWizardType(dom);
    renderWizardStep();
    openSheet(dom.wizard);
  }

  function close() {
    if (!dom.wizard) return;
    if (typeof dom.wizard.close === 'function') dom.wizard.close();
    else dom.wizard.removeAttribute('open');
  }

  function next() {
    const type = wizardType(dom);
    if (wizard.step === 2) {
      if (!dom.wizWorkflow?.value) {
        notify(t('先选一个工作流模板'), 'error');
        dom.wizWorkflow?.focus();
        return;
      }
      // 名字留空就给一个能认出来的默认值，省一步打字；之后随时能改。
      if (!String(dom.wizName?.value || '').trim()) {
        dom.wizName.value = suggestedWizardName(dom, typeLabel, type);
      }
    }
    if (wizard.step === 3 && type === 'file' && !String(dom.wizPaths?.value || '').trim()) {
      notify(t('文件触发器至少要有一个监听路径'), 'error');
      dom.wizPaths?.focus();
      return;
    }
    wizard.step = Math.min(4, wizard.step + 1);
    renderWizardStep();
  }

  function prev() {
    wizard.step = Math.max(1, wizard.step - 1);
    renderWizardStep();
  }

  /** 把向导的答案写回主表单：提交仍只有 save() 一条路。 */
  function formValues(type) {
    return {
      name: String(dom.wizName?.value || '').trim() || suggestedWizardName(dom, typeLabel, type),
      workflowId: dom.wizWorkflow?.value || '',
      type,
      every: String(Number(dom.wizEvery?.value) || 900),
      paths: String(dom.wizPaths?.value || ''),
      recursive: dom.wizRecursive ? dom.wizRecursive.checked : true,
      debounce: String(Number(dom.wizDebounce?.value) || 30),
      secret: String(dom.wizSecret?.value || '').trim(),
      params: String(dom.wizParams?.value || ''),
      minInterval: String(Number(dom.wizMinInterval?.value) || 0),
      maxRuns: String(Number(dom.wizMaxRuns?.value) || 1),
      policy: dom.wizPolicy?.value || 'stop',
      budgetMinutes: String(Number(dom.wizBudgetMinutes?.value) || 0),
    };
  }

  /** 把向导的答案写回主表单：提交仍只有 save() 一条路。 */
  function applyToForm() {
    const values = formValues(wizardType(dom));
    dom.name.value = values.name;
    if (dom.workflow) dom.workflow.value = values.workflowId;
    dom.type.value = values.type;
    dom.every.value = values.every;
    dom.paths.value = values.paths;
    if (dom.recursive) dom.recursive.checked = values.recursive;
    dom.debounce.value = values.debounce;
    dom.secret.value = values.secret;
    dom.params.value = values.params;
    dom.minInterval.value = values.minInterval;
    dom.maxRuns.value = values.maxRuns;
    dom.policy.value = values.policy;
    dom.budgetMinutes.value = values.budgetMinutes;
    dom.enabled.checked = true;
    state.current = null;
    state.clearSecret = false;
    syncTypeFields();
    // 程序化赋值不会触发 input/change：脏标记要自己打上，
    // 这样保存失败时「有未保存修改」的提示是准的。
    state.dirty = true;
  }

  async function finish() {
    applyToForm();
    const ok = await save();
    if (!ok) return false;
    close();
    // 「保存并测试」不能只保存：校验一次，把能不能跑直接摊在眼前。
    await testTrigger();
    return true;
  }

  return {
    open,
    close,
    next,
    prev,
    syncType: () => syncWizardType(dom),
    renderStep: renderWizardStep,
    applyToForm,
    finish,
  };
}
