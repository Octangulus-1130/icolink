/* icolink · 知识库（R5：右侧低层级抽屉）
   读持久化的知识条目：按范围（项目 / 工作区 / 当前运行）隔离，支持关键词、
   类型筛选与常用高级筛选；每条可跳回来源运行。不提供无范围全库查询。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { closeDrawer, openDrawer, trapFocus } from '../drawer.js';

const TYPE_TEXT = {
  fact: '事实',
  conclusion: '结论',
  question: '待验证',
  failure: '失败',
  suggestion: '建议',
  claim: '主张',
  decision: '决定',
  evidence: '证据',
  todo: '待办',
  review_finding: '复核问题',
  open_question: '未决问题',
};
const KIND_TEXT = {
  claim: '主张',
  decision: '决定',
  evidence: '证据',
  todo: '待办',
  review_finding: '复核问题',
  open_question: '未决问题',
};
const STATUS_TEXT = {
  open: '待处理',
  claimed: '已认领',
  supported: '已支持',
  refuted: '已反驳',
  resolved: '已解决',
  superseded: '已作废',
  blocked: '受阻',
};
const LEGACY_KIND = {
  fact: 'claim',
  conclusion: 'claim',
  question: 'open_question',
  failure: 'evidence',
  suggestion: 'todo',
};
const STAGE_TEXT = { draft: '草稿', confirmed: '已确认阶段' };
const VERIFY_TEXT = { pending: '待验证', verified: '已验证', disputed: '有争议' };

function kindOf(entry) {
  return KIND_TEXT[entry?.kind] ? entry.kind : LEGACY_KIND[entry?.type] || entry?.kind || 'claim';
}

function statusOf(entry) {
  if (STATUS_TEXT[entry?.status]) return entry.status;
  return entry?.type === 'failure' ? 'blocked' : 'open';
}

function basename(value) {
  const clean = String(value || '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function runTitle(run) {
  if (!run) return '';
  return (
    String(run.title || run.prompt || '')
      .trim()
      .split('\n')[0]
      .slice(0, 46) ||
    run.id ||
    ''
  );
}

function shortTime(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return text.slice(0, 16);
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// eslint-disable-next-line complexity -- 范围选项按项目/工作空间/话题/运行合并去重，线性分支集中一处
function scopeChoices(state) {
  const map = new Map();
  const add = (value, label) => {
    if (!value || map.has(value)) return;
    map.set(value, label);
  };
  const current = state.run;
  for (const project of Array.isArray(state.projects) ? state.projects : []) {
    if (!project?.id) continue;
    add(`project:${project.id}`, t('项目：{name}', { name: project.name || project.id }));
  }
  if (current?.projectId) {
    const project = (state.projects || []).find((item) => item.id === current.projectId);
    add(`project:${current.projectId}`, t('项目：{name}', { name: project?.name || current.projectId }));
  }
  const seenWorkspaces = new Set();
  const addWorkspace = (ws) => {
    if (typeof ws !== 'string' || !ws || seenWorkspaces.has(ws)) return;
    seenWorkspaces.add(ws);
    add(`workspace:${ws}`, t('工作空间：{name}', { name: basename(ws) }));
  };
  if (typeof current?.workspace === 'string') addWorkspace(current.workspace);
  if (typeof state.cwd === 'string') addWorkspace(state.cwd);
  for (const run of [...(state.runs || []), ...(state.historyExtra || [])]) {
    addWorkspace(typeof run?.workspace === 'string' ? run.workspace : run?.cwd || '');
  }
  if (current?.threadId || current?.id) {
    const threadId = current.threadId || current.id;
    add(`thread:${threadId}`, t('话题：{name}', { name: runTitle(current) }));
  }
  if (current?.id) {
    add(`run:${current.id}`, t('当前运行：{name}', { name: runTitle(current) }));
  }
  return [...map.entries()].map(([value, label]) => ({ value, label }));
}

function defaultScope(state, choices) {
  const current = state.run;
  if (current?.projectId && choices.some((item) => item.value === `project:${current.projectId}`)) {
    return `project:${current.projectId}`;
  }
  if (
    typeof current?.workspace === 'string' &&
    current.workspace &&
    choices.some((item) => item.value === `workspace:${current.workspace}`)
  ) {
    return `workspace:${current.workspace}`;
  }
  if (current?.id && choices.some((item) => item.value === `run:${current.id}`)) {
    return `run:${current.id}`;
  }
  return choices[0]?.value || '';
}

/** 日期输入框是本地日历日：转成当地 00:00:00 / 23:59:59.999 的 UTC ISO，避免时区偏移。 */
function localDateBoundary(value, endOfDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return value;
  const date = endOfDay
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999)
    : new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return Number.isFinite(date.getTime()) ? date.toISOString() : value;
}

// eslint-disable-next-line complexity -- 范围/类型/状态/日期筛选参数逐个拼接，线性分支集中一处
function buildParams(ui, cursor, reset) {
  const value = ui.knowledgeScope.value || '';
  const [kind, ...rest] = value.split(':');
  const scopeValue = rest.join(':');
  const params = new URLSearchParams({ limit: '20' });
  if (kind === 'project') params.set('projectId', scopeValue);
  else if (kind === 'workspace') params.set('workspace', scopeValue);
  else if (kind === 'thread') params.set('threadId', scopeValue);
  else if (kind === 'run') params.set('runId', scopeValue);
  const query = ui.knowledgeSearch.value.trim();
  if (query) params.set('query', query);
  const type = ui.knowledgeType.value;
  if (type) params.set('type', type);
  if (ui.knowledgeKind?.value) params.set('kind', ui.knowledgeKind.value);
  if (ui.knowledgeStatus?.value) params.set('status', ui.knowledgeStatus.value);
  if (ui.knowledgeConflict?.value) params.set('conflict', ui.knowledgeConflict.value);
  if (ui.knowledgeStage?.value) params.set('stage', ui.knowledgeStage.value);
  if (ui.knowledgeVerification?.value) params.set('verification', ui.knowledgeVerification.value);
  const from = String(ui.knowledgeFrom?.value || '').trim();
  const to = String(ui.knowledgeTo?.value || '').trim();
  if (from) params.set('from', localDateBoundary(from, false));
  if (to) params.set('to', localDateBoundary(to, true));
  if (!reset && cursor) params.set('cursor', cursor);
  return params;
}

function hasAdvancedFilters(ui) {
  return Boolean(
    ui.knowledgeKind?.value ||
    ui.knowledgeStatus?.value ||
    ui.knowledgeConflict?.value ||
    ui.knowledgeStage?.value ||
    ui.knowledgeVerification?.value ||
    ui.knowledgeFrom?.value ||
    ui.knowledgeTo?.value,
  );
}

function syncAdvancedDot(ui) {
  if (!ui.knowledgeAdvancedDot) return;
  ui.knowledgeAdvancedDot.hidden = !hasAdvancedFilters(ui);
  ui.knowledgeAdvancedToggle?.classList.toggle('is-active', hasAdvancedFilters(ui));
}

// eslint-disable-next-line complexity -- 条目徽标/证据/关联/人工裁决按钮逐项组装，线性分支集中一处
function entryRow(entry, deps) {
  const { close, loadRun, notify, errorText, request, reload } = deps;
  const li = elem('li', 'knowledge-row knowledge-handoff-row');
  if (entry.id) li.dataset.entryId = String(entry.id);
  const kind = kindOf(entry);
  const status = statusOf(entry);
  const conflictState = entry.conflictState || 'none';
  const head = elem('div', 'knowledge-head');
  const typeLabel = t(TYPE_TEXT[entry.type] || entry.type || '事实');
  const kindLabel = t(KIND_TEXT[kind] || entry.type || '事实');
  head.append(elem('span', 'knowledge-type-badge', typeLabel));
  if (kindLabel !== typeLabel) {
    head.append(elem('span', 'knowledge-kind knowledge-handoff-kind', kindLabel));
  }
  head.append(elem('span', 'knowledge-status-badge', t(STATUS_TEXT[status] || status || '待处理')));
  const verify = elem(
    'span',
    `knowledge-verify knowledge-verify-${entry.verification || 'pending'}`,
    t(VERIFY_TEXT[entry.verification] || entry.verification || '待验证'),
  );
  head.append(verify);
  if (entry.stage === 'confirmed') {
    head.append(elem('span', 'knowledge-stage', t(STAGE_TEXT[entry.stage])));
  }
  if (conflictState === 'open' || conflictState === 'resolved') {
    const badge = elem(
      'span',
      `knowledge-conflict-badge knowledge-conflict-${conflictState}`,
      conflictState === 'open' ? t('未决冲突') : t('冲突已裁决'),
    );
    head.append(badge);
  }
  const origin = entry.origin || {};
  const metaParts = [
    entry.sourceHarness ? t('来自 {name}', { name: entry.sourceHarness }) : '',
    shortTime(entry.updatedAt || entry.createdAt),
  ].filter(Boolean);
  if (metaParts.length) head.append(elem('span', 'knowledge-meta', metaParts.join(' · ')));
  li.append(head);

  const content = elem('p', 'knowledge-content', entry.content || '');
  content.title = entry.content || '';
  li.append(content);

  if (Array.isArray(entry.evidence) && entry.evidence.length) {
    const evidence = elem('ul', 'knowledge-evidence');
    for (const item of entry.evidence.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      const text = [
        `${item.kind || 'ref'}:${item.ref || ''}`,
        item.range || '',
        item.sha256 ? `sha256:${String(item.sha256).slice(0, 12)}…` : '',
        item.note || '',
      ]
        .filter(Boolean)
        .join(' · ');
      evidence.append(elem('li', 'knowledge-evidence-item', text));
    }
    li.append(evidence);
  }
  const links = [];
  if (Array.isArray(entry.conflictsWith) && entry.conflictsWith.length) {
    links.push(t('冲突：{ids}', { ids: entry.conflictsWith.join('、') }));
  }
  if (Array.isArray(entry.supersedes) && entry.supersedes.length) {
    links.push(t('替代：{ids}', { ids: entry.supersedes.join('、') }));
  }
  if (Array.isArray(entry.relatesTo) && entry.relatesTo.length) {
    links.push(t('相关：{ids}', { ids: entry.relatesTo.join('、') }));
  }
  if (entry.resolution?.by) {
    links.push(
      t('已由 {by} 裁决', { by: entry.resolution.by }) +
        (entry.resolution.note ? `：${entry.resolution.note}` : ''),
    );
  }
  if (links.length) li.append(elem('p', 'knowledge-relations', links.join(' · ')));
  const foot = elem('div', 'knowledge-foot');
  const originLabel = [origin.runTitle || '', origin.runId || ''].filter(Boolean).join(' · ');
  const originEl = elem('span', 'knowledge-origin', originLabel);
  originEl.title = entry.id || '';
  foot.append(originEl);
  if (origin.runId) {
    const open = elem('button', 'btn btn-quiet btn-sm', t('打开来源运行'));
    open.type = 'button';
    open.addEventListener('click', () => {
      close();
      Promise.resolve(loadRun(origin.runId)).catch((error) => notify(errorText(error), 'error'));
    });
    foot.append(open);
  }
  // P1-03 / C1：人工核验与冲突裁决动作（POST /api/runs/:id/knowledge）。
  if (origin.runId && typeof request === 'function' && status !== 'superseded') {
    const actions = elem('div', 'knowledge-actions');
    const buttons = [];
    const setButtonsBusy = (busy) => {
      for (const button of buttons) button.disabled = busy;
    };
    const runAction = async (button, body) => {
      setButtonsBusy(true);
      button.setAttribute('aria-busy', 'true');
      try {
        await request(`/api/runs/${encodeURIComponent(origin.runId)}/knowledge`, {
          method: 'POST',
          body: { id: entry.id, ...body },
        });
        notify(t('已更新知识条目。'), 'ok');
        if (typeof reload === 'function') await reload();
      } catch (error) {
        if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
      } finally {
        button.removeAttribute('aria-busy');
        if (button.isConnected) setButtonsBusy(false);
      }
    };
    const addAction = (label, body, extraClass = '') => {
      const button = elem('button', `btn btn-quiet btn-sm ${extraClass}`.trim(), t(label));
      button.type = 'button';
      button.addEventListener('click', () => {
        runAction(button, body);
      });
      buttons.push(button);
      actions.append(button);
      return button;
    };
    if (entry.stage !== 'confirmed') addAction('确认条目', { action: 'confirm' });
    else addAction('退回草稿', { action: 'draft' });
    if (entry.verification !== 'verified') addAction('标为已验证', { action: 'verify' });
    if (entry.verification !== 'disputed') addAction('存疑', { action: 'dispute' });
    if (conflictState === 'open') addAction('解决冲突', { action: 'resolve' });
    if (status !== 'resolved') addAction('关闭条目', { action: 'close' });
    addAction('作废条目', { action: 'supersede' }, 'btn-danger-quiet');
    const editBtn = elem('button', 'btn btn-quiet btn-sm', t('改判'));
    editBtn.type = 'button';
    buttons.push(editBtn);
    actions.append(editBtn);
    foot.append(actions);

    const editor = elem('div', 'knowledge-edit');
    editor.hidden = true;
    const area = elem('textarea', 'knowledge-edit-input');
    area.rows = 2;
    area.maxLength = 600;
    area.value = entry.content || '';
    area.setAttribute('aria-label', t('修改知识内容'));
    const saveEdit = elem('button', 'btn btn-primary btn-sm', t('保存修改'));
    saveEdit.type = 'button';
    const cancelEdit = elem('button', 'btn btn-quiet btn-sm', t('取消'));
    cancelEdit.type = 'button';
    buttons.push(saveEdit, cancelEdit);
    cancelEdit.addEventListener('click', () => {
      editor.hidden = true;
      area.value = entry.content || '';
    });
    saveEdit.addEventListener('click', () => {
      const content = String(area.value || '').trim();
      if (!content) {
        notify(t('知识内容不能为空。'), 'error');
        return;
      }
      runAction(saveEdit, { action: 'edit', content });
    });
    editBtn.addEventListener('click', () => {
      editor.hidden = !editor.hidden;
      if (!editor.hidden) area.focus();
    });
    editor.append(area, saveEdit, cancelEdit);
    li.append(editor);
  }
  li.append(foot);
  // 旧测试读取 .knowledge-conflict-resolved 的已裁决徽标；保留 li 级状态类便于样式/测试。
  if (conflictState === 'resolved') li.classList.add('knowledge-conflict-resolved');
  return li;
}

function renderLoaded(ui, data, reset, deps) {
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (reset) ui.knowledgeList.replaceChildren();
  if (!entries.length && reset) {
    const empty =
      ui.knowledgeSearch.value.trim() || hasAdvancedFilters(ui)
        ? t('没有匹配的知识条目。')
        : t('这个范围内还没有知识条目。');
    const li = elem('li', 'knowledge-empty', empty);
    ui.knowledgeList.replaceChildren(li);
  } else {
    if (!reset) ui.knowledgeList.querySelector('.knowledge-empty')?.remove();
    for (const entry of entries) ui.knowledgeList.append(entryRow(entry, deps));
  }
  const openConflicts = entries.filter((entry) => entry.conflictState === 'open').length;
  if (ui.knowledgeConflicts) {
    ui.knowledgeConflicts.hidden = openConflicts === 0;
    ui.knowledgeConflicts.textContent = openConflicts
      ? t('发现 {n} 条未决冲突，需要人工裁决。', { n: openConflicts })
      : '';
  }
  const total = Number(data.total) || 0;
  ui.knowledgeSummary.textContent = data.truncated ? t('{n} 条+', { n: total }) : t('{n} 条', { n: total });
  ui.knowledgeNote.textContent = '';
  if (ui.knowledgeSub) ui.knowledgeSub.textContent = '';
  syncAdvancedDot(ui);
}

// eslint-disable-next-line max-lines-per-function -- 知识库抽屉控制器集中处理抽屉开关/筛选/分页/焦点归还。
export function createKnowledgeController(ctx) {
  const { request, errorText, state, ui, loadRun, notify } = ctx;
  let seq = 0;
  let cursor = '';
  let loading = false;

  function close() {
    if (ui.knowledgeAdvancedPop) ui.knowledgeAdvancedPop.hidden = true;
    ui.knowledgeAdvancedToggle?.setAttribute('aria-expanded', 'false');
    closeDrawer(ui.knowledgeDrawer, ui.knowledgeOverlay, { restoreFocus: true });
  }
  const rowDeps = {
    ui,
    close,
    loadRun,
    notify,
    errorText,
    request,
    reload: () => load(true),
  };

  function refreshScopeOptions() {
    const choices = scopeChoices(state);
    const previous = ui.knowledgeScope.value;
    ui.knowledgeScope.replaceChildren(...choices.map((item) => new Option(item.label, item.value)));
    const wanted = choices.some((item) => item.value === previous) ? previous : defaultScope(state, choices);
    ui.knowledgeScope.value = wanted;
    return choices.length > 0;
  }

  // eslint-disable-next-line complexity -- 重置/追加加载共用一套请求与失败保留逻辑。
  async function load(reset = true) {
    if ((loading && !reset) || !ui.knowledgeScope.value) return;
    const mine = (seq += 1);
    const focusedInList = reset && Boolean(ui.knowledgeList?.contains(document.activeElement));
    const focusText = focusedInList ? document.activeElement?.textContent || '' : '';
    const focusEntry = focusedInList
      ? document.activeElement?.closest?.('.knowledge-row')?.dataset?.entryId || ''
      : '';
    loading = true;
    ui.knowledgeMore.disabled = true;
    cursor = reset ? '' : cursor;
    if (reset) {
      ui.knowledgeList.replaceChildren(elem('li', 'knowledge-empty is-loading', t('正在读取知识条目…')));
      ui.knowledgeMore.hidden = true;
      ui.knowledgeNote.textContent = '';
    } else {
      ui.knowledgeNote.textContent = '';
      ui.knowledgeMore.textContent = t('正在加载…');
    }
    try {
      const data = await request(`/api/knowledge?${buildParams(ui, cursor, reset).toString()}`);
      if (mine !== seq) return;
      renderLoaded(ui, data, reset, rowDeps);
      cursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
      ui.knowledgeMore.hidden = !cursor;
      if (focusedInList) {
        const buttons = [...ui.knowledgeList.querySelectorAll('.knowledge-actions button')];
        const match =
          buttons.find(
            (button) =>
              button.textContent === focusText &&
              (!focusEntry || button.closest('.knowledge-row')?.dataset.entryId === focusEntry),
          ) ||
          buttons[0] ||
          ui.knowledgeList.querySelector('.knowledge-foot button') ||
          ui.closeKnowledge;
        match?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (mine !== seq) return;
      if (reset) {
        ui.knowledgeList.replaceChildren(elem('li', 'knowledge-empty is-error', errorText(error)));
        ui.knowledgeSummary.textContent = '';
        ui.knowledgeMore.hidden = true;
      } else {
        // 加载更多失败不清掉已加载的条目与游标：保留重试入口与已读内容。
        ui.knowledgeNote.textContent = errorText(error);
        ui.knowledgeMore.hidden = !cursor;
      }
    } finally {
      if (mine === seq) {
        loading = false;
        ui.knowledgeMore.disabled = false;
        ui.knowledgeMore.textContent = t('加载更多');
      }
    }
  }

  async function open() {
    if (typeof ctx.closeAutomation === 'function') {
      const canOpen = await ctx.closeAutomation();
      if (!canOpen) return;
    }
    ui.knowledgeSearch.value = '';
    ui.knowledgeType.value = '';
    if (ui.knowledgeKind) ui.knowledgeKind.value = '';
    if (ui.knowledgeStatus) ui.knowledgeStatus.value = '';
    if (ui.knowledgeConflict) ui.knowledgeConflict.value = '';
    if (ui.knowledgeStage) ui.knowledgeStage.value = '';
    if (ui.knowledgeVerification) ui.knowledgeVerification.value = '';
    if (ui.knowledgeFrom) ui.knowledgeFrom.value = '';
    if (ui.knowledgeTo) ui.knowledgeTo.value = '';
    ui.knowledgeSummary.textContent = '';
    ui.knowledgeNote.textContent = '';
    if (ui.knowledgeSub) ui.knowledgeSub.textContent = '';
    if (ui.knowledgeConflicts) {
      ui.knowledgeConflicts.hidden = true;
      ui.knowledgeConflicts.textContent = '';
    }
    if (ui.knowledgeAdvancedPop) ui.knowledgeAdvancedPop.hidden = true;
    ui.knowledgeAdvancedToggle?.setAttribute('aria-expanded', 'false');
    syncAdvancedDot(ui);
    ui.knowledgeList.replaceChildren();
    const hasScope = refreshScopeOptions();
    openDrawer(ui.knowledgeDrawer, ui.knowledgeOverlay, { trigger: ui.knowledgeBtn });
    ui.knowledgeSearch.focus();
    if (!hasScope) {
      ui.knowledgeList.replaceChildren(
        elem('li', 'knowledge-empty', t('先打开或运行一次会话，或先创建项目，再查看知识。')),
      );
      ui.knowledgeMore.hidden = true;
      return;
    }
    await load(true);
  }

  function setAdvancedOpen(openState) {
    if (!ui.knowledgeAdvancedPop) return;
    ui.knowledgeAdvancedPop.hidden = !openState;
    ui.knowledgeAdvancedToggle?.setAttribute('aria-expanded', openState ? 'true' : 'false');
    if (openState) {
      ui.knowledgeAdvancedPop.querySelector('select, input')?.focus();
    }
  }

  function clearAdvanced() {
    for (const key of [
      'knowledgeKind',
      'knowledgeStatus',
      'knowledgeConflict',
      'knowledgeStage',
      'knowledgeVerification',
      'knowledgeFrom',
      'knowledgeTo',
    ]) {
      if (ui[key]) ui[key].value = '';
    }
    syncAdvancedDot(ui);
    load(true).catch((error) => notify(errorText(error), 'error'));
  }

  function bind() {
    const reload = () => load(true).catch((error) => notify(errorText(error), 'error'));
    ui.knowledgeBtn?.addEventListener('click', () => {
      if (ui.knowledgeDrawer && !ui.knowledgeDrawer.hidden) {
        close();
        return;
      }
      open().catch((error) => notify(errorText(error), 'error'));
    });
    ui.closeKnowledge?.addEventListener('click', () => close());
    ui.knowledgeOverlay?.addEventListener('click', () => close());
    ui.knowledgeScope?.addEventListener('change', reload);
    ui.knowledgeType?.addEventListener('change', reload);
    for (const key of [
      'knowledgeKind',
      'knowledgeStatus',
      'knowledgeConflict',
      'knowledgeStage',
      'knowledgeVerification',
      'knowledgeFrom',
      'knowledgeTo',
    ]) {
      ui[key]?.addEventListener('change', () => {
        syncAdvancedDot(ui);
        reload();
      });
    }
    ui.knowledgeAdvancedToggle?.addEventListener('click', (event) => {
      event.stopPropagation();
      setAdvancedOpen(ui.knowledgeAdvancedPop?.hidden !== false);
    });
    ui.knowledgeAdvancedClear?.addEventListener('click', () => clearAdvanced());
    ui.knowledgeAdvancedDone?.addEventListener('click', () => {
      setAdvancedOpen(false);
      ui.knowledgeAdvancedToggle?.focus();
    });
    ui.knowledgeSearch?.addEventListener('change', reload);
    ui.knowledgeSearch?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      reload();
    });
    ui.knowledgeMore?.addEventListener('click', () => {
      load(false).catch((error) => notify(errorText(error), 'error'));
    });
    document.addEventListener('keydown', (event) => {
      if (!ui.knowledgeDrawer || ui.knowledgeDrawer.hidden) return;
      // 抽屉上方弹出的模态（确认/未保存/指南等）不能被抽屉的焦点陷阱抢走 Tab；
      // 原生 <dialog> 只做 inert 不循环焦点，抽屉打开时由这里把 Tab 留在模态内。
      const modal = document.querySelector('dialog[open]');
      if (modal) {
        if (event.key === 'Tab') trapFocus(event, modal);
        return;
      }
      if (event.key === 'Tab' && !ui.knowledgeDrawer.contains(document.activeElement)) {
        trapFocus(event, ui.knowledgeDrawer);
        return;
      }
      if (event.key !== 'Escape') return;
      if (ui.knowledgeDrawer.contains(document.activeElement)) return;
      event.preventDefault();
      if (ui.knowledgeAdvancedPop && !ui.knowledgeAdvancedPop.hidden) {
        setAdvancedOpen(false);
        ui.knowledgeAdvancedToggle?.focus();
      } else {
        close();
      }
    });
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !ui.knowledgeAdvancedPop || ui.knowledgeAdvancedPop.hidden) return;
      if (target.closest('#knowledge-advanced-pop') || target.closest('#knowledge-advanced-toggle')) return;
      setAdvancedOpen(false);
    });
    ui.knowledgeDrawer?.addEventListener('keydown', (event) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (ui.knowledgeAdvancedPop && !ui.knowledgeAdvancedPop.hidden) {
          setAdvancedOpen(false);
          ui.knowledgeAdvancedToggle?.focus();
        } else {
          close();
        }
        return;
      }
      trapFocus(event, ui.knowledgeDrawer);
    });
  }

  return { open, close, bind };
}
