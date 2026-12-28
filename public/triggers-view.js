/* icolink · 触发器的列表与状态渲染
   侧栏列表、工作流下拉框、口令状态、表单回填/新建、动作按钮可用性，
   以及主区状态面板（健康、文件监听、Webhook 接入信息）。

   状态仍由视图实例持有（dom/state 都是传入的引用）；这里只渲染，
   切换触发器时通过 actions.select 回到控制器。

   迁移说明：函数体从 triggers.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from './i18n.js';
import {
  TYPE_LABEL,
  subtitleOf,
  stateLabel,
  formatTime,
  describeReason,
  listeningDetail,
  skipDetailText,
  triggerReasonText,
} from './triggers-format.js';
import { remainingUnit, triggerHealth } from './trigger-health.js';

// 上次渲染时的列表指纹（R2-16）：15 秒刷新内容没变就不重建，焦点不被冲掉。
let listSig = '';

function updateBadge(ctx) {
  const { dom, state } = ctx;
  const failing = state.triggers.filter(
    (item) => item.lastState === 'FAILED' || item.lastState === 'TIMED_OUT',
  ).length;
  if (dom.badge) {
    dom.badge.hidden = failing === 0;
    dom.badge.textContent = String(failing);
  }
  dom.nav?.classList.toggle('is-alert', failing > 0);
}

function listSignature(state) {
  return JSON.stringify([
    state.current?.id || '',
    state.togglingId || '',
    state.triggers.map((trigger) => [
      trigger.id,
      trigger.name || '',
      trigger.enabled !== false,
      trigger.lastState || '',
      trigger.lastRunAt || '',
      trigger.lastError || '',
      trigger.lastSkipCode || '',
      trigger.type || '',
      subtitleOf(trigger),
    ]),
  ]);
}

function restoreTriggerFocus(dom, focusId) {
  if (!focusId) return;
  const target = [...dom.list.querySelectorAll('.trg-item')].find((el) => el.dataset.id === focusId);
  if (target) target.focus({ preventScroll: true });
}

function actionIcon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

function nextText(trigger, health) {
  if (!health.next) return '';
  if (health.next.overdue) return t('下次：即将触发');
  const unit = remainingUnit(health.next.remainingMs);
  const span =
    unit.unit === 'hour'
      ? t('{n} 小时', { n: unit.n })
      : unit.unit === 'minute'
        ? t('{n} 分钟', { n: unit.n })
        : t('{n} 秒', { n: unit.n });
  return t('下次 · 约 {span}后', { span });
}

// eslint-disable-next-line complexity -- 列表行摘要与紧凑操作逐项组装，线性分支集中一处。
function renderList(ctx) {
  const { dom, state } = ctx;
  if (!dom.list) return;
  if (dom.count) dom.count.textContent = String(state.triggers.length);
  if (dom.formTitle) {
    dom.formTitle.textContent = state.current ? t('编辑触发器') : t('新建自动化');
  }
  const signature = listSignature(state);
  if (signature === listSig) return;
  const focusId =
    document.activeElement && dom.list.contains(document.activeElement)
      ? document.activeElement.dataset?.id || ''
      : '';
  listSig = signature;
  dom.list.textContent = '';
  if (!state.triggers.length) {
    if (dom.note) {
      dom.note.hidden = false;
      dom.note.textContent = t('还没有自动化，点「新建自动化」创建第一条。');
    }
    return;
  }
  if (dom.note) dom.note.hidden = true;
  for (const trigger of state.triggers) {
    const li = document.createElement('li');
    li.className = 'trg-row';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'trg-item';
    button.dataset.id = trigger.id;
    const failed = trigger.lastState === 'FAILED' || trigger.lastState === 'TIMED_OUT';
    const skipped = trigger.lastState === 'SKIPPED';
    const enabled = trigger.enabled !== false;
    button.classList.add(enabled ? 'is-on' : 'is-off');
    if (failed) button.classList.add('is-failed');
    if (state.current?.id === trigger.id) button.classList.add('is-current');

    const dot = document.createElement('span');
    dot.className = 'trg-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'trg-item-text';
    const head = document.createElement('span');
    head.className = 'trg-item-head';
    const strong = document.createElement('strong');
    strong.textContent = trigger.name || trigger.id;
    head.append(strong);
    if (trigger.lastState) {
      const stateEl = document.createElement('span');
      stateEl.className = 'trg-item-state';
      stateEl.dataset.state = trigger.lastState;
      stateEl.textContent = t('上次 · {state}', { state: stateLabel(trigger.lastState) });
      head.append(stateEl);
    }
    const health = triggerHealth(trigger, { now: Date.now() });
    const meta = document.createElement('span');
    meta.className = 'trg-item-meta';
    const type = TYPE_LABEL[trigger.type] || '';
    const sub = subtitleOf(trigger);
    const parts = [type ? t(type) : '', type && sub !== t(type) ? sub : ''].filter(Boolean);
    if (enabled && health.next) parts.push(nextText(trigger, health));
    if (trigger.lastRunAt) parts.push(formatTime(trigger.lastRunAt));
    meta.textContent = parts.join(' · ');
    text.append(head, meta);
    const reasonText = failed || skipped ? skipDetailText(trigger) || String(trigger.lastError || '') : '';
    if (reasonText) {
      const reason = document.createElement('span');
      reason.className = 'trg-item-reason';
      reason.textContent = reasonText;
      reason.title = reasonText;
      text.append(reason);
    }
    button.append(dot, text);
    li.append(button);

    const actions = document.createElement('span');
    actions.className = 'trg-row-actions';
    const busy = state.togglingId === trigger.id;
    const makeAction = (action, icon, label, extraClass = '') => {
      const act = document.createElement('button');
      act.type = 'button';
      act.className = `trg-act ${extraClass}`.trim();
      act.dataset.action = action;
      act.dataset.id = trigger.id;
      const full = t(label, { name: trigger.name || trigger.id });
      act.setAttribute('aria-label', full);
      act.title = full;
      if (icon) act.append(actionIcon(icon));
      if (action === 'toggle') act.classList.toggle('is-on', enabled);
      if (busy && action === 'toggle') {
        act.disabled = true;
        act.setAttribute('aria-busy', 'true');
      }
      return act;
    };
    actions.append(
      makeAction('fire', 'i-play', '立即运行：{name}'),
      makeAction('toggle', '', enabled ? '暂停：{name}' : '启用：{name}', 'trg-switch'),
      makeAction('test', 'i-check', '测试：{name}'),
      makeAction('delete', 'i-trash', '删除：{name}', 'is-danger'),
    );
    li.append(actions);
    dom.list.append(li);
  }
  restoreTriggerFocus(dom, focusId);
}

function renderWorkflowOptions(ctx) {
  const { dom, state } = ctx;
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

/** 口令状态：摘要只有 hasSecret，没有明文，所以这里只说「有没有」。 */
function renderSecretState(ctx, hasSecret, clearing = false) {
  const { dom } = ctx;
  if (dom.secretState) {
    dom.secretState.textContent = clearing
      ? t('保存后会清除口令。')
      : hasSecret
        ? t('已设置口令；留空表示保持不变。')
        : t('还没有设置口令。');
  }
  if (dom.secretClear) {
    dom.secretClear.hidden = !hasSecret || clearing;
    dom.secretClear.disabled = clearing;
  }
}

function syncTypeFields(ctx) {
  const { dom } = ctx;
  const type = dom.type.value;
  dom.everyField.hidden = type !== 'schedule';
  dom.pathsField.hidden = type !== 'file';
  dom.debounceField.hidden = type !== 'file';
  dom.secretField.hidden = type !== 'webhook';
}

/** 把一条触发器摘要填进主表单：select 与「放弃改动」共用同一条路径。 */
function fillForm(ctx, trigger) {
  const { dom } = ctx;
  if (dom.testPanel) dom.testPanel.hidden = true;
  dom.name.value = trigger.name || '';
  if (dom.workflow) dom.workflow.value = trigger.workflowId || '';
  dom.type.value = trigger.type || 'manual';
  dom.every.value = String(trigger.schedule?.everySec ?? 900);
  dom.paths.value = (trigger.files?.paths || []).join('\n');
  if (dom.recursive) dom.recursive.checked = trigger.files?.recursive !== false;
  dom.debounce.value = String(trigger.files?.debounceSec ?? 30);
  // 摘要不含明文口令：永远从空开始，留空 = 保持原值。
  dom.secret.value = '';
  renderSecretState(ctx, trigger.hasSecret === true);
  dom.params.value = Object.entries(trigger.params || {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  dom.minInterval.value = String(trigger.limits?.minIntervalSec ?? 60);
  dom.maxRuns.value = String(trigger.limits?.maxRunsPerHour ?? 6);
  dom.policy.value = trigger.budget?.policy || 'stop';
  const maxMs = Number(trigger.budget?.limits?.maxDurationMs);
  dom.budgetMinutes.value = String(Number.isFinite(maxMs) ? Math.round(maxMs / 60000) : 0);
  dom.enabled.checked = trigger.enabled !== false;
  syncTypeFields(ctx);
  renderList(ctx);
  renderStatus(ctx);
  updateActions(ctx);
  dom.hint.hidden = true;
}

function newDraft(ctx) {
  const { dom, state } = ctx;
  if (dom.testPanel) dom.testPanel.hidden = true;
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
  renderSecretState(ctx, false);
  dom.params.value = '';
  dom.minInterval.value = '60';
  dom.maxRuns.value = '6';
  dom.policy.value = 'stop';
  dom.budgetMinutes.value = '0';
  dom.enabled.checked = true;
  syncTypeFields(ctx);
  renderStatus(ctx);
  updateActions(ctx);
  renderList(ctx);
  dom.hint.hidden = true;
}

function updateActions(ctx) {
  const { dom, state } = ctx;
  const has = Boolean(state.current);
  // 未保存时服务端只有旧配置：测试和触发都会跑「上一个版本」，必须禁用。
  const locked = !has || state.dirty;
  // 在途标志与 dirty 一起锁（C-02）：15 秒后台刷新会重新调用这里，
  // 只靠一次性的 dom.disabled 会被悄悄放开。
  dom.fire.disabled = locked || state.firing === true;
  dom.fire.setAttribute('aria-busy', state.firing === true ? 'true' : 'false');
  dom.test.disabled = locked || state.testing === true;
  dom.test.setAttribute('aria-busy', state.testing === true ? 'true' : 'false');
  // 取消在途也禁用并标 aria-busy（R2-31）：刷新回填时不会被恢复成可点。
  dom.cancel.disabled = !has || !state.current?.lastRunId || state.cancelPending === true;
  dom.cancel.setAttribute('aria-busy', state.cancelPending === true ? 'true' : 'false');
  dom.del.disabled = !has || state.removing === true;
  dom.del.setAttribute('aria-busy', state.removing === true ? 'true' : 'false');
}

/** 「现在到底在不在监听」：开关、调度、模板、执行者分开说，不合并成一句「已启用」。 */
function renderHealth(trigger) {
  const health = triggerHealth(trigger, { now: Date.now() });
  const meta = {
    listening: {
      tone: 'ok',
      // webhook / manual 没有「监听」这回事，标题要说实话。
      title:
        trigger.type === 'webhook'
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
function renderWebhook(ctx, trigger) {
  const { notify } = ctx;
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
  headerRow(
    t('口令'),
    'x-icolink-trigger-secret',
    trigger.hasSecret ? t('已设置（不回显）') : t('未设置（知道地址就能触发）'),
  );
  row(t('事件去重'), t('eventId · 600 秒'));

  const origin =
    typeof location !== 'undefined' && location.origin ? location.origin : 'http://127.0.0.1:<端口>';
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
    const fallback = () => {
      // 剪贴板 API 不可用或被权限策略拒绝时回退到 execCommand('copy')，
      // 与主界面的 copyText 同一条兜底路径。
      let ok = false;
      let area = null;
      try {
        area = document.createElement('textarea');
        area.value = template;
        area.setAttribute('readonly', '');
        area.className = 'visually-hidden';
        document.body.append(area);
        area.select();
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      } finally {
        area?.remove();
      }
      if (ok) done();
      else notify(t('复制失败，请手动选中下面的模板'), 'error');
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(template).then(done).catch(fallback);
    } else {
      fallback();
    }
  });

  section.append(h, dl, pre, copy);
  return section;
}

function statusRow(dl, label, value) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  dl.append(dt, dd);
}

/** 状态区分三类信息：定义（启用/模板/配置是否成立）、调度（现在与下次）、执行历史。 */
function statusBlock(title, kind) {
  const section = document.createElement('section');
  section.className = 'trg-status-block';
  section.dataset.block = kind;
  const heading = document.createElement('h3');
  heading.className = 'trg-status-heading';
  heading.textContent = t(title);
  const dl = document.createElement('dl');
  dl.className = 'trg-kv';
  section.append(heading);
  return { section, dl };
}

function renderDefinitionBlock(trigger, health) {
  const { section, dl } = statusBlock('定义状态', 'definition');
  statusRow(dl, t('开关'), trigger.enabled ? t('已启用') : t('已停用'));
  statusRow(dl, t('模板'), trigger.workflowName || trigger.workflowId);
  statusRow(dl, t('配置'), health.state === 'blocked' ? t('有问题，需要先修复') : t('有效'));
  section.append(dl);
  return section;
}

function nextRunText(health) {
  if (!health.next) return '';
  if (health.next.overdue) return t('已过预计时间，等待调度');
  const unit = remainingUnit(health.next.remainingMs);
  const span =
    unit.unit === 'hour'
      ? t('{n} 小时', { n: unit.n })
      : unit.unit === 'minute'
        ? t('{n} 分钟', { n: unit.n })
        : t('{n} 秒', { n: unit.n });
  return t('{time} · 约 {span}后', {
    time: formatTime(new Date(health.next.at).toISOString()),
    span,
  });
}

function renderScheduleBlock(trigger, health) {
  const { section, dl } = statusBlock('调度状态', 'schedule');
  section.append(renderHealth(trigger));
  statusRow(dl, t('上次触发'), trigger.lastRunAt ? formatTime(trigger.lastRunAt) : t('还没跑过'));
  const next = nextRunText(health);
  if (next) statusRow(dl, t('下次（预计）'), next);
  section.append(dl);
  return section;
}

function renderHistoryBlock(trigger) {
  const { section, dl } = statusBlock('执行历史', 'history');
  statusRow(
    dl,
    t('上次运行'),
    trigger.lastRunAt ? `${stateLabel(trigger.lastState)} · ${formatTime(trigger.lastRunAt)}` : t('还没跑过'),
  );
  statusRow(dl, t('最近运行'), trigger.lastRunId ? trigger.lastRunId : t('没有记录'));
  if (trigger.lastRunAt) statusRow(dl, t('触发原因'), triggerReasonText(trigger));
  const lastError = skipDetailText(trigger);
  if (lastError) statusRow(dl, t('原因'), lastError);
  section.append(dl);
  if (Array.isArray(trigger.failures) && trigger.failures.length) {
    const title = document.createElement('h4');
    title.className = 'trg-failures-title';
    title.textContent = t('最近失败');
    const ul = document.createElement('ul');
    ul.className = 'trg-failures';
    for (const item of trigger.failures.slice(0, 5)) {
      const li = document.createElement('li');
      const time = document.createElement('time');
      time.textContent = formatTime(item.at);
      li.append(time, document.createTextNode(item.error || ''));
      ul.append(li);
    }
    section.append(title, ul);
  }
  return section;
}

function renderStatus(ctx) {
  const { dom, state } = ctx;
  if (!dom.status) return;
  dom.status.textContent = '';
  if (!state.current) return;
  const trigger = state.current;
  const health = triggerHealth(trigger, { now: Date.now() });
  dom.status.append(
    renderDefinitionBlock(trigger, health),
    renderScheduleBlock(trigger, health),
    renderHistoryBlock(trigger),
  );
  if (trigger.type === 'webhook') dom.status.append(renderWebhook(ctx, trigger));
  if (trigger.type === 'file') dom.status.append(renderFiles(trigger));
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {{select:Function}} ctx.actions  控制器动作（至少要有 select）
 * @param {Function} ctx.notify
 */
export function createTriggersView(ctx) {
  ctx.dom.list?.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-action]')) return;
    const item = event.target instanceof Element ? event.target.closest('.trg-item') : null;
    if (!item) return;
    const id = item.dataset.id || '';
    if (!id) return;
    Promise.resolve(ctx.actions.select(id)).catch((error) => ctx.notify(ctx.errorText(error), 'error'));
  });
  return {
    updateBadge: () => updateBadge(ctx),
    renderList: () => renderList(ctx),
    renderWorkflowOptions: () => renderWorkflowOptions(ctx),
    renderSecretState: (hasSecret, clearing) => renderSecretState(ctx, hasSecret, clearing),
    syncTypeFields: () => syncTypeFields(ctx),
    fillForm: (trigger) => fillForm(ctx, trigger),
    newDraft: () => newDraft(ctx),
    updateActions: () => updateActions(ctx),
    renderStatus: () => renderStatus(ctx),
  };
}
