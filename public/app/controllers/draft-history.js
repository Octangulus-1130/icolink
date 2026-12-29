/* eslint-disable max-lines-per-function -- 版本历史抽屉：列表/差异/内联回滚确认/409 状态集中一处。 */
/**
 * Phase F2 版本历史抽屉（非模态，复用 R5 overlay + drawer 样式）：
 * 列表来自 GET /api/drafts/:id/history；点选版本用 GET /diff 生成差异并复用差异卡渲染；
 * 回滚走 POST /undo {baseRevision, toRevision}，成功后刷新计划卡/右图并关闭抽屉。
 */
import { t } from '../../i18n.js';
import { closeDrawer, isOpen, openDrawer, trapFocus } from '../drawer.js';
import { describeDiff } from '../patch-diff.js';
import {
  historySourceLabel,
  rollbackParams,
  versionDiffParams,
  rollbackNotice,
} from '../draft-edit-model.js';
import { renderChangeList } from './patch-card-view.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatTime(iso) {
  const at = Date.parse(String(iso || ''));
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function createDraftHistory(ctx) {
  const { request, notify, errorText } = ctx;
  let panel = null;
  let overlay = null;
  let triggerEl = null;
  let bound = false;
  let items = [];
  let currentRevision = 0;
  let selectedRevision = null;
  let diffData = null;
  let diffLoading = false;
  let diffError = '';
  let rollbackConfirm = false;
  let busy = false;
  let inlineError = '';
  let seq = 0;

  function draft() {
    return ctx.getDraft?.() || null;
  }

  function ensureDom() {
    if (panel) return;
    overlay = el('div', 'r5-overlay draft-history-overlay');
    overlay.id = 'draft-history-overlay';
    overlay.hidden = true;
    panel = el('aside', 'r5-drawer r5-drawer-right draft-history-drawer');
    panel.id = 'draft-history-drawer';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'draft-history-title');
    panel.tabIndex = -1;
    panel.hidden = true;
    document.body.append(overlay, panel);
  }

  function renderHead() {
    const head = el('header', 'r5-drawer-head');
    const titleWrap = el('div', 'r5-drawer-title');
    const title = el('h2', null, t('版本历史'));
    title.id = 'draft-history-title';
    const count = el('span', 'r5-count', t('当前 v{revision}', { revision: currentRevision || 1 }));
    titleWrap.append(title, count);
    const close = el('button', 'r5-drawer-close', '×');
    close.type = 'button';
    close.dataset.action = 'dh-close';
    close.setAttribute('aria-label', t('关闭版本历史'));
    close.title = t('关闭版本历史');
    head.append(titleWrap, close);
    return head;
  }

  function renderList() {
    const list = el('ul', 'dh-list');
    list.setAttribute('aria-label', t('草稿版本'));
    const ordered = [...items].sort((a, b) => Number(b.revision) - Number(a.revision));
    for (const item of ordered) {
      const rev = Number(item.revision);
      const wrap = el('li', 'dh-item-wrap');
      const button = el('button', 'dh-item');
      button.type = 'button';
      button.dataset.action = 'dh-item';
      button.dataset.rev = String(rev);
      if (item.current || rev === currentRevision) button.classList.add('is-current');
      if (selectedRevision === rev) button.classList.add('is-selected');
      button.setAttribute('aria-pressed', String(selectedRevision === rev));
      button.append(el('span', 'dh-rev', `v${rev}`));
      const main = el('span', 'dh-main');
      const summary = item.summary || historySourceLabel(item.source) || t('草稿版本');
      main.append(el('span', 'dh-summary', summary));
      const metaBits = [historySourceLabel(item.source), formatTime(item.at)].filter(Boolean);
      main.append(el('span', 'dh-meta', metaBits.join(' · ')));
      button.append(main);
      if (item.current || rev === currentRevision) {
        button.append(el('span', 'dh-current', t('当前')));
      }
      wrap.append(button);
      list.append(wrap);
    }
    if (!ordered.length) list.append(el('li', 'dh-empty', t('暂无历史版本')));
    return list;
  }

  function renderDiff(draftNow) {
    if (selectedRevision === null) return null;
    const section = el('section', 'dh-diff');
    section.setAttribute('aria-label', t('版本差异'));
    if (selectedRevision === currentRevision) {
      section.append(el('p', 'dh-note', t('这是当前版本，没有差异。')));
      return section;
    }
    const head = el('div', 'dh-diff-head');
    head.append(
      el('strong', 'dh-diff-title', t('与当前 v{current} 的差异', { current: currentRevision })),
      el('span', 'dh-rev', `v${selectedRevision} → v${currentRevision}`),
    );
    section.append(head);
    if (diffLoading) {
      section.append(el('p', 'dh-note', t('正在加载差异…')));
      return section;
    }
    if (diffError) {
      const err = el('p', 'dh-error', diffError);
      err.setAttribute('role', 'alert');
      section.append(err);
      return section;
    }
    if (!diffData) {
      section.append(el('p', 'dh-note', t('选择左侧版本查看差异')));
      return section;
    }
    const changes = describeDiff({
      diff: diffData.diff,
      models: ctx.getModels?.(draftNow) || [],
    });
    section.append(renderChangeList(section, changes, { selectedNodeId: '' }));
    const impact = diffData.impact;
    if (impact && typeof impact === 'object') {
      const bits = [];
      if (impact.nodesAdded) bits.push(t('新增 {n} 节点', { n: impact.nodesAdded }));
      if (impact.nodesRemoved) bits.push(t('删除 {n} 节点', { n: impact.nodesRemoved }));
      if (impact.nodesChanged) bits.push(t('修改 {n} 节点', { n: impact.nodesChanged }));
      if (bits.length) section.append(el('p', 'dh-impact', bits.join(' · ')));
    }
    if (rollbackConfirm) {
      const confirm = el('div', 'dh-confirm');
      confirm.setAttribute('role', 'alert');
      confirm.append(
        el(
          'p',
          'dh-confirm-text',
          t('回滚到 v{target}？会生成新的版本，当前未确认的修改会被替换。', {
            target: selectedRevision,
          }),
        ),
      );
      const actions = el('div', 'dh-actions');
      const yes = el('button', 'btn btn-quiet btn-sm dh-confirm-yes', t('确认回滚'));
      yes.type = 'button';
      yes.dataset.action = 'dh-rollback-confirm';
      yes.disabled = busy;
      const no = el('button', 'btn btn-quiet btn-sm', t('取消'));
      no.type = 'button';
      no.dataset.action = 'dh-rollback-cancel';
      no.disabled = busy;
      actions.append(yes, no);
      confirm.append(actions);
      section.append(confirm);
    } else {
      const actions = el('div', 'dh-actions');
      const rollback = el(
        'button',
        'btn btn-quiet btn-sm dh-rollback',
        busy ? t('正在回滚…') : t('回滚到此版本'),
      );
      rollback.type = 'button';
      rollback.dataset.action = 'dh-rollback';
      rollback.disabled = busy;
      actions.append(rollback);
      section.append(actions);
    }
    return section;
  }

  function render() {
    if (!panel) return;
    const draftNow = draft();
    if (!draftNow?.id) {
      close();
      return;
    }
    const body = el('div', 'r5-drawer-body dh-body');
    if (inlineError) {
      const err = el('p', 'dh-error dh-inline-error', inlineError);
      err.setAttribute('role', 'alert');
      body.append(err);
    }
    body.append(renderList());
    const diff = renderDiff(draftNow);
    if (diff) body.append(diff);
    panel.replaceChildren(renderHead(), body);
  }

  async function loadHistory() {
    const draftNow = draft();
    if (!draftNow?.id) return;
    const mine = (seq += 1);
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(draftNow.id)}/history`);
      if (mine !== seq || !isOpen(panel)) return;
      items = Array.isArray(data?.items) ? data.items : [];
      currentRevision = Number(data?.currentRevision || draftNow.revision || 1);
      if (selectedRevision !== null && selectedRevision > currentRevision) selectedRevision = null;
      render();
    } catch (error) {
      if (mine !== seq) return;
      inlineError = errorText(error) || t('加载版本历史失败');
      render();
    }
  }

  async function loadDiff(revision) {
    const draftNow = draft();
    if (!draftNow?.id) return;
    const params = versionDiffParams(currentRevision, revision);
    if (!params) {
      diffData = null;
      diffError = '';
      diffLoading = false;
      render();
      return;
    }
    const mine = (seq += 1);
    diffData = null;
    diffError = '';
    diffLoading = true;
    rollbackConfirm = false;
    inlineError = '';
    render();
    try {
      const data = await request(
        `/api/drafts/${encodeURIComponent(draftNow.id)}/diff?from=${params.from}&to=${params.to}`,
      );
      if (mine !== seq || !isOpen(panel)) return;
      diffData = data;
      diffLoading = false;
      render();
    } catch (error) {
      if (mine !== seq) return;
      diffLoading = false;
      diffError = errorText(error) || t('加载版本差异失败');
      render();
    }
  }

  async function confirmRollback() {
    const draftNow = draft();
    if (!draftNow?.id || busy || selectedRevision === null) return;
    const sourceDraftId = draftNow.id;
    const params = rollbackParams(draftNow, selectedRevision);
    if (!params.ok) {
      inlineError = params.reason;
      rollbackConfirm = false;
      render();
      return;
    }
    busy = true;
    inlineError = '';
    render();
    const targetRevision = selectedRevision;
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(draftNow.id)}/undo`, {
        method: 'POST',
        body: params.body,
        timeout: 60_000,
      });
      busy = false;
      rollbackConfirm = false;
      if (draft()?.id !== sourceDraftId) return;
      const newRev = data?.revision ?? data?.draft?.revision ?? draftNow.revision + 1;
      ctx.applyRolledBack?.(data, {
        noticeText: rollbackNotice(targetRevision, newRev),
      });
      notify(t('已回滚到 v{revision}', { revision: targetRevision }));
      close();
    } catch (error) {
      busy = false;
      rollbackConfirm = false;
      if (error?.code === 'draft_stale') {
        try {
          const fresh = await request(`/api/drafts/${encodeURIComponent(draftNow.id)}`, { method: 'GET' });
          if (draft()?.id !== sourceDraftId) return;
          if (fresh?.draft) {
            ctx.applyRolledBack?.(fresh, {
              noticeText: t('计划已更新到 v{revision}，请重新确认。', { revision: fresh.draft.revision }),
            });
            currentRevision = Number(fresh.draft.revision);
            inlineError = t('草稿已更新到 v{revision}，请重新选择要回滚的版本。', {
              revision: fresh.draft.revision,
            });
          } else {
            inlineError = t('草稿已更新，请刷新后重试。');
          }
        } catch {
          inlineError = t('草稿已更新，请刷新后重试。');
        }
        await loadHistory();
        render();
        return;
      }
      inlineError = errorText(error) || t('回滚失败');
      render();
    }
  }

  function focusSoon() {
    requestAnimationFrame(() => {
      const target =
        panel?.querySelector('.dh-confirm .dh-confirm-yes') ||
        panel?.querySelector('.dh-item.is-selected') ||
        panel?.querySelector('.dh-item.is-current') ||
        panel?.querySelector('[data-action="dh-close"]');
      target?.focus?.();
    });
  }

  async function open(trigger = null) {
    const draftNow = draft();
    if (!draftNow?.id) return;
    ensureDom();
    triggerEl = trigger || document.getElementById('draft-history-btn') || null;
    items = [];
    selectedRevision = null;
    diffData = null;
    diffError = '';
    rollbackConfirm = false;
    busy = false;
    inlineError = '';
    currentRevision = Number(draftNow.revision || 1);
    render();
    openDrawer(panel, overlay, { trigger: triggerEl });
    focusSoon();
    await loadHistory();
  }

  function close() {
    if (!panel || !isOpen(panel)) return;
    closeDrawer(panel, overlay, { restoreFocus: true });
  }

  async function handleDraftChanged() {
    if (!panel || !isOpen(panel)) return;
    const draftNow = draft();
    if (!draftNow?.id) return;
    rollbackConfirm = false;
    busy = false;
    selectedRevision = null;
    diffData = null;
    diffError = '';
    diffLoading = false;
    await loadHistory();
    if (!isOpen(panel)) return;
    inlineError = t('草稿已更新到 v{revision}，请重新选择要回滚的版本。', {
      revision: currentRevision || draftNow.revision || 1,
    });
    render();
  }

  function handleClick(event) {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target || target.disabled) return;
    const action = target.dataset.action;
    if (action === 'dh-close') {
      event.stopPropagation();
      close();
      return;
    }
    if (action === 'dh-item') {
      event.stopPropagation();
      const rev = Number(target.dataset.rev);
      if (!Number.isInteger(rev)) return;
      selectedRevision = rev;
      diffData = null;
      rollbackConfirm = false;
      inlineError = '';
      render();
      void loadDiff(rev);
      return;
    }
    if (action === 'dh-rollback') {
      event.stopPropagation();
      rollbackConfirm = true;
      render();
      focusSoon();
      return;
    }
    if (action === 'dh-rollback-cancel') {
      event.stopPropagation();
      rollbackConfirm = false;
      render();
      return;
    }
    if (action === 'dh-rollback-confirm') {
      event.stopPropagation();
      void confirmRollback();
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    ensureDom();
    overlay.addEventListener('click', () => close());
    panel.addEventListener('click', handleClick);
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === 'Tab') trapFocus(event, panel);
    });
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || !isOpen(panel)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      },
      true,
    );
  }

  return {
    bind,
    open,
    close,
    handleDraftChanged,
    isOpen: () => isOpen(panel),
    reload: loadHistory,
  };
}
