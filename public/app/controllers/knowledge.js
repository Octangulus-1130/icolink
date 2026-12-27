/* icolink · 知识库（P1-1）
   读持久化的知识条目：按范围（项目 / 工作区 / 当前运行）隔离，支持关键词、
   类型筛选与分页；每条可跳回来源运行。不提供无范围全库查询。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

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

// eslint-disable-next-line complexity -- 条目徽标/证据/关联/人工裁决按钮逐项组装，线性分支集中一处
function entryRow(entry, deps) {
  const { ui, hideSheet, loadRun, notify, errorText, request, reload } = deps;
  const li = elem('li', 'knowledge-row knowledge-handoff-row');
  const kind = kindOf(entry);
  const status = statusOf(entry);
  const conflictState = entry.conflictState || 'none';
  const head = elem('div', 'knowledge-head');
  head.append(
    elem('span', 'knowledge-kind knowledge-handoff-kind', t(KIND_TEXT[kind] || entry.type || '事实')),
    elem('span', 'knowledge-status-badge', t(STATUS_TEXT[status] || status || '待处理')),
    elem('span', 'knowledge-type', t(TYPE_TEXT[entry.type] || entry.type || '事实')),
    elem('span', 'knowledge-stage', t(STAGE_TEXT[entry.stage] || entry.stage || '草稿')),
    elem('span', 'knowledge-verify', t(VERIFY_TEXT[entry.verification] || entry.verification || '待验证')),
  );
  if (conflictState === 'open' || conflictState === 'resolved') {
    const badge = elem(
      'span',
      `knowledge-conflict-badge knowledge-conflict-${conflictState}`,
      conflictState === 'open' ? t('未决冲突') : t('冲突已裁决'),
    );
    head.append(badge);
  }
  const origin = entry.origin || {};
  const meta = [
    entry.authorRole ? t('角色：{role}', { role: entry.authorRole }) : '',
    entry.taskId ? t('任务：{task}', { task: entry.taskId }) : '',
    Number.isFinite(Number(entry.round)) && entry.round !== null
      ? t('第 {round} 轮', { round: entry.round })
      : '',
    entry.sourceHarness ? t('来自 {name}', { name: entry.sourceHarness }) : '',
    entry.updatedAt || entry.createdAt || '',
  ]
    .filter(Boolean)
    .join(' · ');
  head.append(elem('span', 'knowledge-meta', meta));
  li.append(head);
  li.append(elem('p', 'knowledge-content', entry.content || ''));
  if (Array.isArray(entry.evidence) && entry.evidence.length) {
    const evidence = elem('ul', 'knowledge-evidence');
    for (const item of entry.evidence.slice(0, 6)) {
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
  const idText = [entry.id, origin.runTitle || '', origin.runId || ''].filter(Boolean).join(' · ');
  foot.append(elem('span', 'knowledge-origin', idText));
  if (origin.runId) {
    const open = elem('button', 'btn btn-quiet btn-sm', t('打开来源运行'));
    open.type = 'button';
    open.addEventListener('click', () => {
      hideSheet(ui.knowledgeDialog);
      Promise.resolve(loadRun(origin.runId)).catch((error) => notify(errorText(error), 'error'));
    });
    foot.append(open);
  }
  // P1-03 / C1：人工核验与冲突裁决动作（POST /api/runs/:id/knowledge）。
  // Agent 提交的条目默认是草稿/待验证，这里提供确认、存疑、改判、解决冲突、
  // 关闭与作废；已作废条目为终态，不再给出修改入口。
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
    const addAction = (label, body) => {
      const button = elem('button', 'btn btn-quiet btn-sm', t(label));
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
    addAction('作废条目', { action: 'supersede' });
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
  return li;
}

function renderLoaded(ui, data, reset, deps) {
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (reset) ui.knowledgeList.replaceChildren();
  if (!entries.length && reset) {
    const empty = ui.knowledgeSearch.value.trim()
      ? t('没有匹配的知识条目。')
      : t('这个范围内还没有知识条目。');
    ui.knowledgeList.replaceChildren(elem('li', 'hint', empty));
  } else {
    if (!reset) ui.knowledgeList.querySelector('.hint')?.remove();
    for (const entry of entries) ui.knowledgeList.append(entryRow(entry, deps));
  }
  const retention = data.retention || {};
  const openConflicts = entries.filter((entry) => entry.conflictState === 'open').length;
  if (ui.knowledgeConflicts) {
    ui.knowledgeConflicts.hidden = openConflicts === 0;
    ui.knowledgeConflicts.textContent = openConflicts
      ? t('发现 {n} 条未决冲突，需要人工裁决。', { n: openConflicts })
      : '';
  }
  const summary = t('共 {total} 条（扫描 {scanned} 次运行）', {
    total: Number(data.total) || 0,
    scanned: Number(data.scanned) || 0,
  });
  ui.knowledgeSummary.textContent = summary + (data.truncated ? t('；扫描已到上限') : '');
  ui.knowledgeNote.textContent = retention.note
    ? t('知识默认保留最近 {runs} 次运行；黑板保留最近 {board} 次。', {
        runs: Number(retention.knowledgeRuns) || 200,
        board: Number(retention.boardRuns) || 20,
      })
    : '';
  ui.knowledgeSub.textContent = t('只显示所选范围（项目 / 工作空间 / 话题 / 运行）内的知识，不跨项目合并。');
}

export function createKnowledgeController(ctx) {
  const { request, errorText, state, ui, showSheet, hideSheet, loadRun, notify } = ctx;
  const rowDeps = { ui, hideSheet, loadRun, notify, errorText, request, reload: () => load(true) };
  let seq = 0;
  let cursor = '';
  let loading = false;

  function refreshScopeOptions() {
    const choices = scopeChoices(state);
    const previous = ui.knowledgeScope.value;
    ui.knowledgeScope.replaceChildren(...choices.map((item) => new Option(item.label, item.value)));
    const wanted = choices.some((item) => item.value === previous) ? previous : defaultScope(state, choices);
    ui.knowledgeScope.value = wanted;
    return choices.length > 0;
  }

  async function load(reset = true) {
    if ((loading && !reset) || !ui.knowledgeScope.value) return;
    const mine = (seq += 1);
    loading = true;
    ui.knowledgeMore.disabled = true;
    cursor = reset ? '' : cursor;
    if (reset) {
      ui.knowledgeList.replaceChildren(elem('li', 'hint', t('正在读取知识条目…')));
      ui.knowledgeMore.hidden = true;
      ui.knowledgeNote.textContent = '';
    } else {
      ui.knowledgeMore.textContent = t('正在加载…');
    }
    try {
      const data = await request(`/api/knowledge?${buildParams(ui, cursor, reset).toString()}`);
      if (mine !== seq) return;
      renderLoaded(ui, data, reset, rowDeps);
      cursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
      ui.knowledgeMore.hidden = !cursor;
    } catch (error) {
      if (mine !== seq) return;
      ui.knowledgeList.replaceChildren(elem('li', 'hint', errorText(error)));
      ui.knowledgeSummary.textContent = '';
      ui.knowledgeMore.hidden = true;
    } finally {
      if (mine === seq) {
        loading = false;
        ui.knowledgeMore.disabled = false;
        ui.knowledgeMore.textContent = t('加载更多');
      }
    }
  }

  async function open() {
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
    ui.knowledgeSub.textContent = '';
    if (ui.knowledgeConflicts) {
      ui.knowledgeConflicts.hidden = true;
      ui.knowledgeConflicts.textContent = '';
    }
    ui.knowledgeList.replaceChildren();
    const hasScope = refreshScopeOptions();
    showSheet(ui.knowledgeDialog);
    if (!hasScope) {
      ui.knowledgeSummary.textContent = t('先打开或运行一次会话，或先创建项目，再查看知识。');
      ui.knowledgeMore.hidden = true;
      return;
    }
    await load(true);
  }

  function bind() {
    const reload = () => load(true).catch((error) => notify(errorText(error), 'error'));
    ui.knowledgeBtn?.addEventListener('click', () => {
      open().catch((error) => notify(errorText(error), 'error'));
    });
    ui.knowledgeScope?.addEventListener('change', reload);
    ui.knowledgeType?.addEventListener('change', reload);
    ui.knowledgeKind?.addEventListener('change', reload);
    ui.knowledgeStatus?.addEventListener('change', reload);
    ui.knowledgeConflict?.addEventListener('change', reload);
    ui.knowledgeStage?.addEventListener('change', reload);
    ui.knowledgeVerification?.addEventListener('change', reload);
    ui.knowledgeFrom?.addEventListener('change', reload);
    ui.knowledgeTo?.addEventListener('change', reload);
    ui.knowledgeSearch?.addEventListener('change', reload);
    ui.knowledgeSearch?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      reload();
    });
    ui.knowledgeMore?.addEventListener('click', () => {
      load(false).catch((error) => notify(errorText(error), 'error'));
    });
    ui.closeKnowledge?.addEventListener('click', () => hideSheet(ui.knowledgeDialog));
    ui.knowledgeDone?.addEventListener('click', () => hideSheet(ui.knowledgeDialog));
  }

  return { open, bind };
}
