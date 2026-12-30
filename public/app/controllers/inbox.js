/* eslint-disable max-lines-per-function -- 收件箱抽屉：列表/过滤/内联处置/共享审批/已读/跳转集中一处便于核对一致性。 */
/**
 * Phase F3 收件箱抽屉（低层级右侧抽屉，非模态页）：
 * - 复用在页 #inbox-panel + #inbox-overlay（r5 drawer 模式），同时保留崩溃恢复条目；
 * - 派生六类待处置项 + 计数徽标（GET /api/inbox/count，页面隐藏暂停轮询）；
 * - 内联处置（确认/输入均内联，无模态）、共享 approvalService、已读/忽略；
 * - 处置后刷新列表/计数并回调外层刷新当前 run/thread，避免各造一套状态。
 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { closeDrawer, openDrawer, trapFocus } from '../drawer.js';
import { approvalErrorInfo } from '../approval-model.js';
import {
  buildInboxResolveBody,
  filterInboxItems,
  inboxCountText,
  inboxEmptyText,
  inboxItemView,
  inboxQuery,
  inboxResolvedNotice,
  safeInboxText,
} from '../inbox-model.js';

const COUNT_POLL_MS = 15_000;

export function createInboxController({
  request,
  errorText = (error) => String(error?.message || error || ''),
  state,
  ui,
  approvalService,
  onOpenRun = null,
  onOpenAutomation = () => {},
  onRunChanged = () => {},
  onRecoveryApply = () => {},
  onRecoveryDrop = () => {},
} = {}) {
  const panel = document.getElementById('inbox-panel');
  const overlay = document.getElementById('inbox-overlay');
  const trigger = document.getElementById('rail-inbox');
  const body = document.getElementById('inbox-body');
  const note = document.getElementById('inbox-note');
  const countEl = document.getElementById('inbox-count');
  const kindEl = document.getElementById('inbox-kind');
  const moreBtn = document.getElementById('inbox-more');
  const tabs = [...document.querySelectorAll('[data-inbox-tab]')];

  let items = [];
  let nextCursor = '';
  let tab = 'pending';
  let kind = '';
  let loading = false;
  let loadError = '';
  let seq = 0;
  let busyId = '';
  let editor = null; // { id, action, confirm? }
  let itemErrors = new Map();
  let noticeText = '';
  let countTimer = null;
  let refreshTimer = null;
  let countInFlight = false;
  let countQueued = false;
  let bound = false;
  let recoveryBound = false;

  function setNote(text) {
    if (!note) return;
    note.textContent = text || '';
    note.hidden = !text;
  }

  function updateBadge() {
    const pending = Math.max(0, Number(state?.inboxPendingCount) || 0);
    const recovery = Array.isArray(state?.recoveryEntries) ? state.recoveryEntries.length : 0;
    const total = pending + recovery;
    if (ui?.inboxBadge) {
      ui.inboxBadge.hidden = total === 0;
      ui.inboxBadge.textContent = inboxCountText(total);
    }
    if (ui?.railInbox) ui.railInbox.classList.toggle('is-alert', total > 0);
    if (ui?.navRecoveryBadge) {
      ui.navRecoveryBadge.hidden = recovery === 0;
      ui.navRecoveryBadge.textContent = inboxCountText(recovery);
    }
    if (countEl) {
      countEl.textContent = loading && !items.length ? '' : t('{n} 条待处理', { n: pending });
    }
  }

  async function refreshCount() {
    if (!state?.token || (document.visibilityState && document.visibilityState !== 'visible')) {
      countQueued = false;
      return;
    }
    if (countInFlight) {
      countQueued = true;
      return;
    }
    countInFlight = true;
    try {
      const data = await request('/api/inbox/count');
      state.inboxPendingCount = Math.max(0, Number(data?.pending) || 0);
    } catch {
      /* 计数失败保留上次值，不弹错；列表打开时再显示错误 */
    } finally {
      countInFlight = false;
    }
    updateBadge();
    if (countQueued) {
      countQueued = false;
      void refreshCount();
    }
  }

  /** 事件触发时的防抖刷新：合并短时间内的审批/运行状态多条更新，避免请求风暴。 */
  function scheduleCountRefresh(delay = 120) {
    if (!state?.token) return;
    if (refreshTimer) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(
      () => {
        refreshTimer = null;
        void refreshCount();
      },
      Math.max(0, Number(delay) || 0),
    );
  }

  function inboxErrorText(error) {
    const code = String(error?.code || '');
    if (code === 'inbox_item_expired' || code === 'approval_expired' || code === 'decision_gate_closed') {
      return t('这项已过期或已结束，不会自动批准；请刷新后查看结果。');
    }
    if (code === 'inbox_already_resolved') {
      return t('这项已经处置过，动作不同已拒绝；已刷新为最新状态。');
    }
    if (code === 'inbox_item_not_pending' || code === 'approval_not_pending') {
      return t('这项当前不可处置，可能已结束或由其它进程持有。');
    }
    if (code === 'inbox_action_invalid') {
      return t('动作不适用于该条目，阻塞项不能忽略。');
    }
    if (code === 'inbox_item_missing' || code === 'run_missing') {
      return t('条目或关联运行已不存在。');
    }
    if (code === 'approval_orphaned') return approvalErrorInfo(error).message;
    if (code === 'approval_action_inflight') return t('这项确认正在处理中，请等待结果。');
    if (code === 'ask_user_already_answered') return t('这个问题已经回答过了，已刷新为最新状态。');
    if (code === 'ask_user_expired') return t('这个问题已超时，不会再接受回答，也不会自动选择。');
    if (code === 'ask_user_cancelled') return t('这个问题已取消，不会再接受回答。');
    if (code === 'ask_user_orphaned') return t('等待进程已中断，请重新运行后再回答。');
    if (code === 'ask_user_not_pending') return t('这个问题当前不在等待回答，可能已结束。');
    if (code === 'ask_user_answer_invalid') {
      return String(error?.message || t('回答不合法，请检查选项或补充文字。'));
    }
    if (code === 'ask_user_pending_external') {
      return t('这次运行由另一个窗口持有，请在启动它的窗口里回答。');
    }
    if (code === 'confirm_required') return t('需要显式确认才能执行这个操作。');
    return errorText(error) || t('操作失败，请重试。');
  }

  function actionButton(view, action) {
    const btn = elem('button', `btn btn-sm inbox-action is-${action.tone}`, action.label);
    btn.type = 'button';
    btn.dataset.action = 'inbox-resolve';
    btn.dataset.id = view.id;
    btn.dataset.act = action.id;
    btn.disabled = busyId === view.id || !view.pending;
    if (busyId === view.id) btn.setAttribute('aria-busy', 'true');
    return btn;
  }

  function renderEditor(view) {
    if (!editor || editor.id !== view.id) return null;
    const action = view.actions.find((entry) => entry.id === editor.action);
    if (!action) return null;
    const wrap = elem('div', 'inbox-inline-editor');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', t('处理这一项'));
    if (action.needsConfirm) {
      const text = action.confirmLabel || t('确认执行「{action}」？', { action: action.label });
      wrap.append(elem('p', 'inbox-confirm-text', text));
    }
    let area = null;
    if (action.needsContent) {
      wrap.append(elem('label', 'inbox-field-label', t('裁决说明（可选）')));
      area = elem('textarea', 'inbox-input');
      area.rows = 2;
      area.maxLength = 2000;
      area.dataset.inboxField = 'content';
      area.placeholder = t('写一句裁决内容，例如采纳哪一方');
      area.setAttribute('aria-label', t('裁决说明'));
      wrap.append(area);
    } else if (action.needsNote) {
      wrap.append(elem('label', 'inbox-field-label', t('备注（可选）')));
      area = elem('input', 'inbox-input');
      area.type = 'text';
      area.maxLength = 200;
      area.dataset.inboxField = 'note';
      area.placeholder = t('备注最多 200 字');
      area.setAttribute('aria-label', t('备注'));
      wrap.append(area);
    }
    const actions = elem('div', 'inbox-inline-actions');
    const confirm = elem(
      'button',
      'btn btn-primary btn-sm',
      busyId === view.id ? t('正在处理…') : action.needsConfirm ? t('确认') : action.label,
    );
    confirm.type = 'button';
    confirm.dataset.action = 'inbox-confirm';
    confirm.dataset.id = view.id;
    confirm.dataset.act = action.id;
    confirm.disabled = busyId === view.id;
    const cancel = elem('button', 'btn btn-quiet btn-sm', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'inbox-cancel';
    cancel.disabled = busyId === view.id;
    actions.append(confirm, cancel);
    wrap.append(actions);
    return wrap;
  }

  // eslint-disable-next-line complexity -- 收件箱条目渲染按类型追加动作/快捷选项。
  function renderItem(rawItem) {
    const view = inboxItemView(rawItem);
    const article = elem('article', 'inbox-item');
    article.dataset.id = view.id;
    article.dataset.kind = view.kind;
    article.dataset.state = view.state;
    if (view.resolved) article.classList.add('is-resolved');
    if (view.expiredLike) article.classList.add('is-expired');
    if (view.pending) article.classList.add('is-pending');

    const head = elem('div', 'inbox-item-head');
    const icon = elem('span', `inbox-kind-icon is-${view.kind}`);
    icon.setAttribute('aria-hidden', 'true');
    icon.dataset.icon = view.kindIcon;
    head.append(icon, elem('span', 'inbox-kind-label', view.kindLabel));
    const stateEl = elem('span', 'inbox-state', view.stateLabel);
    stateEl.dataset.state = view.state;
    head.append(stateEl);
    article.append(head);

    const main = elem('button', 'inbox-item-main');
    main.type = 'button';
    main.dataset.action = 'inbox-open';
    main.dataset.id = view.id;
    main.append(elem('strong', 'inbox-item-title', view.title));
    if (view.summary && view.summary !== view.title)
      main.append(elem('span', 'inbox-item-summary', view.summary));
    const metaParts = [];
    if (view.runId) metaParts.push(t('关联运行'));
    else if (view.automationId) metaParts.push(t('关联自动化'));
    if (view.createdAt) metaParts.push(formatTime(view.createdAt));
    if (view.expiresAt && view.pending)
      metaParts.push(t('截止 {time}', { time: formatTime(view.expiresAt) }));
    if (metaParts.length) main.append(elem('span', 'inbox-item-meta', metaParts.join(' · ')));
    article.append(main);

    const error = itemErrors.get(view.id) || '';
    if (error) {
      const err = elem('p', 'inbox-item-error', error);
      err.setAttribute('role', 'alert');
      article.append(err);
    }
    if (view.pending && view.actions.length) {
      const actions = elem('div', 'inbox-actions');
      for (const action of view.actions) actions.append(actionButton(view, action));
      // 「向你提问」单选快捷选项：点一下即可回答；多选/自由输入通过「去回答」定位到线程提问卡。
      if (view.kind === 'ask_user' && !view.allowMultiple && view.askOptions.length) {
        const quick = elem('div', 'inbox-ask-options');
        quick.setAttribute('aria-label', t('快捷选项'));
        for (const option of view.askOptions) {
          const btn = elem('button', 'btn btn-quiet btn-sm inbox-ask-option', option.label);
          btn.type = 'button';
          btn.dataset.action = 'inbox-ask-option';
          btn.dataset.id = view.id;
          btn.dataset.optionId = option.id;
          btn.disabled = busyId === view.id;
          quick.append(btn);
        }
        article.append(quick);
      }
      if (view.isNotification && !view.read) {
        const readBtn = elem('button', 'btn btn-quiet btn-sm inbox-mark-read', t('标为已读'));
        readBtn.type = 'button';
        readBtn.dataset.action = 'inbox-read';
        readBtn.dataset.id = view.id;
        readBtn.disabled = busyId === view.id;
        actions.append(readBtn);
      }
      article.append(actions);
    } else if (view.pending && view.isNotification && !view.read) {
      const actions = elem('div', 'inbox-actions');
      const readBtn = elem('button', 'btn btn-quiet btn-sm inbox-mark-read', t('标为已读'));
      readBtn.type = 'button';
      readBtn.dataset.action = 'inbox-read';
      readBtn.dataset.id = view.id;
      readBtn.disabled = busyId === view.id;
      actions.append(readBtn);
      article.append(actions);
    }
    const inline = renderEditor(view);
    if (inline) article.append(inline);
    return article;
  }

  function formatTime(value) {
    const at = Date.parse(String(value || ''));
    if (!Number.isFinite(at)) return '';
    const diff = Date.now() - at;
    if (diff >= 0 && diff < 60_000) return t('刚刚');
    const date = new Date(at);
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const mi = String(date.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi}`;
  }

  function renderRecovery(frag) {
    const entries = Array.isArray(state?.recoveryEntries) ? state.recoveryEntries : [];
    if (!entries.length) return;
    const section = elem('section', 'inbox-recovery');
    section.setAttribute('aria-label', t('可恢复会话'));
    section.append(elem('p', 'inbox-lead', t('有 {n} 个会话可以恢复继续执行。', { n: entries.length })));
    const first = entries[0];
    const title = safeInboxText(first?.prompt || first?.title || '', 80) || t('未命名会话');
    section.append(elem('p', 'inbox-item-title', title));
    const actions = elem('div', 'inbox-actions');
    const apply = elem('button', 'btn btn-primary btn-sm', t('继续执行'));
    apply.type = 'button';
    apply.dataset.action = 'inbox-recovery-apply';
    const drop = elem('button', 'btn btn-quiet btn-sm', t('忽略'));
    drop.type = 'button';
    drop.dataset.action = 'inbox-recovery-drop';
    actions.append(apply, drop);
    section.append(actions);
    frag.append(section);
  }

  function applyTabUi() {
    for (const button of tabs) {
      const active = button.dataset.inboxTab === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    if (kindEl) kindEl.value = kind;
  }

  function render() {
    if (!body) return;
    applyTabUi();
    updateBadge();
    const frag = document.createDocumentFragment();
    renderRecovery(frag);
    const visible = filterInboxItems(items, tab, kind).map((item) => inboxItemView(item));
    const listWrap = elem('div', 'inbox-list');
    listWrap.setAttribute('aria-live', 'polite');
    if (loading && !items.length) {
      listWrap.append(elem('p', 'inbox-empty is-loading', t('正在读取收件箱…')));
    } else if (loadError && !items.length) {
      const box = elem('div', 'inbox-empty is-error');
      box.setAttribute('role', 'alert');
      box.append(elem('p', null, loadError));
      const retry = elem('button', 'btn btn-quiet btn-sm', t('重试'));
      retry.type = 'button';
      retry.dataset.action = 'inbox-retry';
      box.append(retry);
      listWrap.append(box);
    } else if (!visible.length) {
      const emptyText =
        items.length > 0 && tab !== 'all'
          ? t('当前页没有符合筛选的条目，可加载更多或切换「全部」。')
          : inboxEmptyText(tab, kind);
      listWrap.append(elem('p', 'inbox-empty', emptyText));
    } else {
      for (const raw of items) {
        if (kind && raw.kind !== kind) continue;
        if (!filterInboxItems([raw], tab, '').length) continue;
        listWrap.append(renderItem(raw));
      }
    }
    if (loadError && items.length) {
      const err = elem('p', 'inbox-inline-error', loadError);
      err.setAttribute('role', 'alert');
      listWrap.append(err);
    }
    if (moreBtn) moreBtn.hidden = !nextCursor;
    if (moreBtn) moreBtn.disabled = loading;
    if (moreBtn) moreBtn.textContent = loading && items.length ? t('正在加载…') : t('加载更多');
    frag.append(listWrap);
    body.replaceChildren(frag);
    setNote(noticeText);
  }

  async function loadList({ reset = true, quiet = false } = {}) {
    if (reset) {
      items = [];
      nextCursor = '';
      if (!quiet) {
        loading = true;
        loadError = '';
        render();
      }
    }
    const cursor = reset ? '' : nextCursor;
    const seqNow = (seq += 1);
    loading = true;
    if (!quiet) loadError = '';
    if (moreBtn && !reset) {
      moreBtn.disabled = true;
      moreBtn.textContent = t('正在加载…');
    }
    try {
      const data = await request(`/api/inbox?${inboxQuery({ tab, kind, cursor, limit: 30 })}`);
      if (seqNow !== seq) return;
      const page = Array.isArray(data?.items) ? data.items : [];
      items = reset ? page : [...items, ...page];
      nextCursor = data?.nextCursor || '';
      loading = false;
      loadError = '';
      if (typeof data?.pending === 'number') {
        state.inboxPendingCount = Math.max(0, Number(data.pending) || 0);
      }
      if (!quiet || isOpen()) render();
      else updateBadge();
    } catch (error) {
      if (seqNow !== seq) return;
      loading = false;
      loadError = inboxErrorText(error);
      render();
    }
  }

  async function refreshQuiet() {
    await loadList({ reset: true, quiet: true });
    await refreshCount();
  }

  async function markRead(id) {
    if (!id || busyId) return;
    busyId = id;
    itemErrors.delete(id);
    render();
    try {
      await request('/api/inbox/read', { method: 'POST', body: { ids: [id] } });
      noticeText = t('已标为已读');
      busyId = '';
      await refreshQuiet();
    } catch (error) {
      busyId = '';
      itemErrors.set(id, inboxErrorText(error));
      render();
    }
  }

  // eslint-disable-next-line complexity -- 审批/收件箱多条处置分支与错误码刷新集中一处保持状态一致。
  async function resolveItem(id, action, note = '') {
    if (!id || !action || busyId) return;
    const raw = items.find((item) => item.id === id) || null;
    if (!raw) return;
    // 「向你提问」的「去回答」定位到线程提问卡（不在此处伪造答案）。
    if (raw.kind === 'ask_user' && action === 'answer') {
      await openItem(id);
      return;
    }
    busyId = id;
    itemErrors.delete(id);
    noticeText = '';
    render();
    try {
      let result = null;
      if (raw.kind === 'approval' && (action === 'approve' || action === 'reject')) {
        if (!raw.runId || !raw.nodeId) {
          const error = new Error('inbox_item_missing');
          error.code = 'inbox_item_missing';
          throw error;
        }
        const data = await approvalService.decide({
          runId: raw.runId,
          nodeId: raw.nodeId,
          action,
          note,
        });
        result = { reused: data?.reused === true };
      } else {
        result = await request(`/api/inbox/${encodeURIComponent(id)}/resolve`, {
          method: 'POST',
          body: buildInboxResolveBody(action),
          timeout: 60_000,
        });
      }
      busyId = '';
      editor = null;
      noticeText = inboxResolvedNotice(result);
      await refreshQuiet();
      onRunChanged(raw.runId || '', raw.threadId || '');
    } catch (error) {
      busyId = '';
      itemErrors.set(id, inboxErrorText(error));
      const code = error?.code || '';
      if (
        code === 'inbox_already_resolved' ||
        code === 'inbox_item_expired' ||
        code === 'inbox_item_not_pending' ||
        code === 'approval_already_decided' ||
        code === 'approval_expired' ||
        code === 'approval_orphaned' ||
        code === 'approval_not_pending' ||
        code === 'approval_pending_external'
      ) {
        await refreshQuiet();
      } else {
        render();
      }
    }
  }

  function openEditor(id, action) {
    const raw = items.find((item) => item.id === id);
    if (!raw) return;
    const view = inboxItemView(raw);
    const spec = view.actions.find((entry) => entry.id === action);
    if (!spec) return;
    if (spec.needsConfirm || spec.needsNote || spec.needsContent) {
      editor = { id, action };
      itemErrors.delete(id);
      render();
      const input = body.querySelector('.inbox-inline-editor .inbox-input');
      if (input) input.focus?.();
      else body.querySelector('.inbox-inline-editor .btn-primary')?.focus?.();
      return;
    }
    void resolveItem(id, action);
  }

  async function openItem(id) {
    const raw = items.find((item) => item.id === id);
    if (!raw) return;
    const view = inboxItemView(raw);
    if (view.runId || (view.threadId && /^run_/.test(view.threadId))) {
      const runId = view.runId || view.threadId;
      if (typeof onOpenRun !== 'function') return;
      setNote(t('正在打开关联运行…'));
      try {
        const ok = await onOpenRun(runId);
        if (ok === false) {
          setNote(t('关联的运行不存在或已归档。'));
          return;
        }
        close();
      } catch (error) {
        setNote(inboxErrorText(error));
      }
      return;
    }
    if (view.automationId) {
      close({ restoreFocus: false });
      onOpenAutomation(view.automationId);
      return;
    }
    setNote(t('这条事项没有可打开的线程或运行。'));
  }

  // eslint-disable-next-line complexity -- 收件箱点击动作分派（含提问去回答/快捷选项）。
  function handleClick(event) {
    const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!btn || btn.disabled) return;
    // 点击后可能立即重绘把按钮从 DOM 摘掉；阻止冒泡避免外层“点击抽屉外关闭”误判。
    event.stopPropagation();
    const action = btn.dataset.action;
    if (action === 'inbox-retry') {
      void loadList({ reset: true });
      return;
    }
    if (action === 'inbox-recovery-apply') {
      close({ restoreFocus: false });
      onRecoveryApply();
      return;
    }
    if (action === 'inbox-recovery-drop') {
      close({ restoreFocus: false });
      onRecoveryDrop();
      return;
    }
    const id = btn.dataset.id || '';
    if (action === 'inbox-open') {
      void openItem(id);
      return;
    }
    if (action === 'inbox-read') {
      void markRead(id);
      return;
    }
    if (action === 'inbox-resolve') {
      event.stopPropagation();
      const raw = items.find((item) => item.id === id);
      if (raw?.kind === 'ask_user' && (btn.dataset.act || '') === 'answer') {
        void openItem(id);
        return;
      }
      openEditor(id, btn.dataset.act || '');
      return;
    }
    if (action === 'inbox-ask-option') {
      event.stopPropagation();
      void resolveAskQuick(id, btn.dataset.optionId || '');
      return;
    }
    if (action === 'inbox-cancel') {
      editor = null;
      render();
      return;
    }
    if (action === 'inbox-confirm') {
      const act = btn.dataset.act || '';
      const wrap = btn.closest('.inbox-inline-editor');
      const input = wrap?.querySelector('.inbox-input');
      const field = input?.dataset.inboxField || '';
      const value = input ? String(input.value || '') : '';
      void resolveWithForm(id, act, field, value);
    }
  }

  async function resolveAskQuick(id, optionId) {
    if (!id || !optionId || busyId) return;
    const raw = items.find((item) => item.id === id) || null;
    if (!raw || raw.kind !== 'ask_user') return;
    busyId = id;
    itemErrors.delete(id);
    noticeText = '';
    render();
    try {
      const result = await request(`/api/inbox/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: { action: 'answer', selected: [optionId] },
        timeout: 60_000,
      });
      busyId = '';
      noticeText = inboxResolvedNotice(result);
      await refreshQuiet();
      onRunChanged(raw.runId || '', raw.threadId || '');
    } catch (error) {
      busyId = '';
      itemErrors.set(id, inboxErrorText(error));
      const code = error?.code || '';
      if (
        code === 'inbox_already_resolved' ||
        code === 'inbox_item_expired' ||
        code === 'inbox_item_not_pending' ||
        code.startsWith('ask_user_')
      ) {
        await refreshQuiet();
      } else render();
    }
  }

  async function resolveWithForm(id, action, field, value) {
    if (!id || !action || busyId) return;
    const raw = items.find((item) => item.id === id);
    if (!raw) return;
    if (raw.kind === 'approval') {
      await resolveItem(id, action, field === 'note' ? value : '');
      return;
    }
    busyId = id;
    itemErrors.delete(id);
    noticeText = '';
    render();
    try {
      const body = buildInboxResolveBody(action, field === 'content' ? { content: value } : { note: value });
      const result = await request(`/api/inbox/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body,
        timeout: 60_000,
      });
      busyId = '';
      editor = null;
      noticeText = inboxResolvedNotice(result);
      await refreshQuiet();
      onRunChanged(raw.runId || '', raw.threadId || '');
    } catch (error) {
      busyId = '';
      itemErrors.set(id, inboxErrorText(error));
      const code = error?.code || '';
      if (
        code === 'inbox_already_resolved' ||
        code === 'inbox_item_expired' ||
        code === 'inbox_item_not_pending'
      ) {
        await refreshQuiet();
      } else render();
    }
  }

  function handleChange(event) {
    const target = event.target;
    if (target === kindEl) {
      kind = kindEl.value;
      void loadList({ reset: true });
      return;
    }
    if (target?.dataset?.inboxTab) {
      tab = target.dataset.inboxTab;
      editor = null;
      void loadList({ reset: true });
    }
  }

  function isOpen() {
    return Boolean(panel && !panel.hidden);
  }

  function open() {
    if (!panel) return;
    openDrawer(panel, overlay, { trigger });
    ui.railInbox?.setAttribute('aria-expanded', 'true');
    noticeText = '';
    render();
    void loadList({ reset: true });
    void refreshCount();
    window.setTimeout(() => {
      panel.querySelector('#inbox-close')?.focus?.({ preventScroll: true });
    }, 0);
  }

  function close({ restoreFocus = true } = {}) {
    if (!panel || panel.hidden) return false;
    editor = null;
    closeDrawer(panel, overlay, { restoreFocus });
    ui.railInbox?.setAttribute('aria-expanded', 'false');
    return true;
  }

  function toggle() {
    if (isOpen()) close();
    else open();
  }

  function bind() {
    if (bound) return;
    bound = true;
    trigger?.addEventListener('click', (event) => {
      event.stopPropagation();
      toggle();
    });
    document.getElementById('inbox-close')?.addEventListener('click', () => close());
    overlay?.addEventListener('click', () => close());
    body?.addEventListener('click', handleClick);
    window.addEventListener('icolink:inbox-refresh', () => {
      void refreshQuiet();
    });
    kindEl?.addEventListener('change', handleChange);
    for (const button of tabs) button.addEventListener('click', handleChange);
    moreBtn?.addEventListener('click', () => void loadList({ reset: false }));
    panel?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (editor) {
          editor = null;
          render();
          return;
        }
        close();
        return;
      }
      trapFocus(event, panel);
    });
  }

  function startCountPolling() {
    if (countTimer) return;
    countTimer = window.setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      void refreshCount();
    }, COUNT_POLL_MS);
  }

  window.addEventListener('beforeunload', () => {
    if (countTimer) window.clearInterval(countTimer);
    if (refreshTimer) window.clearTimeout(refreshTimer);
    countTimer = null;
    refreshTimer = null;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshCount();
  });

  bind();
  applyTabUi();
  render();
  void refreshCount();
  startCountPolling();

  return {
    open,
    close,
    toggle,
    isOpen,
    refresh: () => loadList({ reset: true }),
    refreshQuiet,
    refreshCount,
    scheduleCountRefresh,
    updateBadge,
    bindRecovery: () => {
      recoveryBound = true;
    },
    isRecoveryBound: () => recoveryBound,
    resetForTest: () => {
      items = [];
      editor = null;
      itemErrors.clear();
    },
  };
}
