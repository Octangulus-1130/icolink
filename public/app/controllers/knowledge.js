/* icolink · 知识库（R5：右侧低层级抽屉）
   读持久化的知识条目：按范围（项目 / 工作区 / 当前运行）隔离，支持关键词、
   类型筛选与常用高级筛选；每条可跳回来源运行。不提供无范围全库查询。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { harnessDisplayName } from '../format.js';
import { closeDrawer, openDrawer, trapFocus } from '../drawer.js';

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
    ui.knowledgeType?.value ||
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

// eslint-disable-next-line max-lines-per-function, complexity -- G2.1 知识卡片按状态/动作/菜单逐项组装，集中一处便于核对。
function entryRow(entry, deps) {
  const { close, loadRun, notify, errorText, request, reload, replaceEntry } = deps;
  const li = elem('li', 'knowledge-row knowledge-handoff-row');
  if (entry.id) li.dataset.entryId = String(entry.id);
  const kind = kindOf(entry);
  const status = statusOf(entry);
  const conflictState = entry.conflictState || 'none';
  const origin = entry.origin || {};
  const harnesses = Array.isArray(deps.harnesses) ? deps.harnesses : [];

  const head = elem('div', 'knowledge-head');
  // 默认最多一个轻标签：未决冲突优先提示；否则按核验/阶段/类型取一个，不再堆 3 个标签。
  let tagText = t(KIND_TEXT[kind] || entry.type || '事实');
  let tagClass = 'knowledge-tag';
  if (conflictState === 'open') {
    tagText = t('未决冲突');
    tagClass = 'knowledge-conflict-badge knowledge-conflict-open';
  } else if (entry.verification === 'verified') {
    tagText = t('已验证');
  } else if (entry.verification === 'disputed') {
    tagText = t('有争议');
  } else if (entry.stage === 'confirmed') {
    tagText = t('已确认');
  }
  head.append(elem('span', tagClass, tagText));
  const sourceName = entry.sourceHarness
    ? harnessDisplayName(entry.sourceHarness, harnesses) || entry.sourceHarness
    : '';
  const when = shortTime(entry.updatedAt || entry.createdAt);
  const metaParts = [sourceName ? t('来自 {name}', { name: sourceName }) : '', when].filter(Boolean);
  if (metaParts.length) head.append(elem('span', 'knowledge-meta', metaParts.join(' · ')));
  li.append(head);

  const contentText = String(entry.content || '');
  const content = elem('p', 'knowledge-content', contentText);
  content.title = contentText;
  li.append(content);
  const contentToggle = elem('button', 'knowledge-content-toggle', t('展开全文'));
  contentToggle.type = 'button';
  contentToggle.setAttribute('aria-expanded', 'false');
  contentToggle.hidden = true;
  contentToggle.addEventListener('click', () => {
    const expanded = li.classList.toggle('is-content-expanded');
    contentToggle.textContent = expanded ? t('收起') : t('展开全文');
    contentToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  });
  li.append(contentToggle);

  // 原始依据、冲突关系与来源运行全部默认折叠；内部仍只用纯文本节点渲染。
  const evidenceList = Array.isArray(entry.evidence) ? entry.evidence.slice(0, 6) : [];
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
  const hasOrigin = Boolean(origin.runId || origin.runTitle);
  const details = elem('details', 'knowledge-details');
  const detailCount = evidenceList.length + links.length + (hasOrigin ? 1 : 0);
  details.append(
    elem(
      'summary',
      'knowledge-details-summary',
      detailCount ? t('查看依据与来源（{n}）', { n: detailCount }) : t('查看来源与详情'),
    ),
  );
  if (evidenceList.length) {
    const evidence = elem('ul', 'knowledge-evidence');
    for (const item of evidenceList) {
      if (!item || typeof item !== 'object') continue;
      const text = [
        item.note || '',
        item.ref || '',
        item.range || '',
        item.sha256 ? `sha256:${String(item.sha256).slice(0, 12)}…` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      evidence.append(elem('li', 'knowledge-evidence-item', text));
    }
    details.append(evidence);
  }
  if (entry.resolution?.by) {
    // 已裁决冲突仍保留一行克制说明在依据里。
    details.append(elem('p', 'knowledge-relations', links.pop() || ''));
  }
  if (links.length) details.append(elem('p', 'knowledge-relations', links.join(' · ')));
  if (hasOrigin) {
    const foot = elem('div', 'knowledge-foot');
    const originLabel = origin.runTitle || t('来源运行');
    const originEl = elem('span', 'knowledge-origin', originLabel);
    originEl.title = origin.runTitle || '';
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
    details.append(foot);
  }
  li.append(details);

  // 人工核验与冲突裁决动作：默认只露一个主操作 + 「更多 ⋯」，其余收进菜单，后端能力不变。
  if (origin.runId && typeof request === 'function' && status !== 'superseded') {
    const actions = elem('div', 'knowledge-actions');
    const feedback = elem('span', 'knowledge-row-feedback');
    feedback.setAttribute('role', 'status');
    feedback.hidden = true;
    const buttons = [];
    const setButtonsBusy = (busy) => {
      for (const button of buttons) button.disabled = busy;
    };
    const showFeedback = (text, tone = 'ok') => {
      feedback.hidden = !text;
      feedback.textContent = text || '';
      feedback.dataset.tone = tone;
    };
    const menu = elem('div', 'knowledge-more-menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    const moreBtn = elem('button', 'btn btn-quiet btn-sm knowledge-more-btn', t('更多 ⋯'));
    moreBtn.type = 'button';
    moreBtn.dataset.action = 'more';
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    buttons.push(moreBtn);
    const closeMenu = () => {
      menu.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
    };
    const openMenu = () => {
      for (const other of document.querySelectorAll('.knowledge-more-menu')) {
        if (other !== menu) {
          other.hidden = true;
          other
            .closest('.knowledge-row')
            ?.querySelector('.knowledge-more-btn')
            ?.setAttribute('aria-expanded', 'false');
        }
      }
      menu.hidden = false;
      moreBtn.setAttribute('aria-expanded', 'true');
      menu.querySelector('button:not([disabled])')?.focus({ preventScroll: true });
    };
    const runAction = async (button, body, okText, options = {}) => {
      setButtonsBusy(true);
      button.setAttribute('aria-busy', 'true');
      if (options.closeMenu !== false) closeMenu();
      try {
        const data = await request(`/api/runs/${encodeURIComponent(origin.runId)}/knowledge`, {
          method: 'POST',
          body: { id: entry.id, ...body },
        });
        const updated = data && data.entry ? data.entry : null;
        if (updated && typeof replaceEntry === 'function') {
          replaceEntry(entry.id, updated, { message: okText || t('已更新'), tone: 'ok' });
        } else {
          showFeedback(okText || t('已更新'), 'ok');
          if (typeof reload === 'function') await reload();
        }
      } catch (error) {
        if (error?.code !== 'unauthorized') {
          showFeedback(errorText(error), 'error');
          feedback.setAttribute('role', 'alert');
        }
      } finally {
        button.removeAttribute('aria-busy');
        if (button.isConnected) setButtonsBusy(false);
      }
    };
    const defs = [];
    const addDef = (key, label, body, extraClass = '', title = '') => {
      defs.push({ key, label: t(label), body, extraClass, title });
    };
    if (entry.stage !== 'confirmed') {
      addDef('confirm', '确认条目', { action: 'confirm' }, '', t('确认这条内容可进入后续流程'));
    } else {
      addDef('draft', '退回草稿', { action: 'draft' }, '', t('退回未确认状态，后续流程不再直接引用'));
    }
    if (entry.verification !== 'verified') {
      addDef('verify', '标为已验证', { action: 'verify' }, '', t('标记为已核对依据通过（与确认条目不同）'));
    }
    if (entry.verification !== 'disputed') {
      addDef('dispute', '存疑', { action: 'dispute' }, '', t('标记这条内容有争议，需要人工复核'));
    }
    if (conflictState === 'open') {
      addDef('resolve', '解决冲突', { action: 'resolve' }, '', t('把未决冲突标为已裁决'));
    }
    if (status !== 'resolved') {
      addDef('close', '关闭条目', { action: 'close' }, '', t('关闭这条条目，不再待处理'));
    }
    addDef('supersede', '作废条目', { action: 'supersede' }, 'btn-danger-quiet', t('作废这条条目'));
    addDef('edit', '改判', null, '', t('直接修改知识内容'));
    let primaryKey = '';
    if (entry.stage !== 'confirmed') primaryKey = 'confirm';
    else if (entry.verification !== 'verified') primaryKey = 'verify';
    else if (conflictState === 'open') primaryKey = 'resolve';
    else if (status !== 'resolved') primaryKey = 'close';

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
      showFeedback('', 'ok');
    });
    saveEdit.addEventListener('click', () => {
      const content = String(area.value || '').trim();
      if (!content) {
        showFeedback(t('知识内容不能为空。'), 'error');
        return;
      }
      runAction(saveEdit, { action: 'edit', content }, t('已保存修改'));
    });
    editor.append(area, saveEdit, cancelEdit);

    const makeButton = (def, inMenu) => {
      const button = elem(
        'button',
        `${inMenu ? 'knowledge-menu-item' : 'btn btn-primary btn-sm knowledge-primary'} ${def.extraClass}`.trim(),
        def.label,
      );
      button.type = 'button';
      button.dataset.action = def.key;
      if (def.title) button.title = def.title;
      if (inMenu) {
        button.setAttribute('role', 'menuitem');
        if (def.extraClass.includes('btn-danger-quiet')) button.classList.add('is-danger');
      }
      button.disabled = false;
      buttons.push(button);
      button.addEventListener('click', () => {
        if (def.key === 'edit') {
          closeMenu();
          editor.hidden = false;
          area.focus();
          return;
        }
        runAction(button, def.body, t('已更新'));
      });
      return button;
    };
    if (primaryKey) {
      const primary = defs.find((item) => item.key === primaryKey);
      if (primary) actions.append(makeButton(primary, false));
    }
    const moreWrap = elem('span', 'knowledge-more');
    moreWrap.append(moreBtn, menu);
    actions.append(moreWrap);
    for (const def of defs) {
      if (def.key === primaryKey) {
        // 主操作已外露；仍在菜单里保留一项不会重复按钮——其余动作进菜单即可。
        continue;
      }
      menu.append(makeButton(def, true));
    }
    moreBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (menu.hidden) openMenu();
      else closeMenu();
    });
    actions.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || menu.hidden) return;
      event.stopPropagation();
      closeMenu();
      moreBtn.focus();
    });
    li.append(editor, actions, feedback);
  }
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
    for (const entry of entries) {
      const row = entryRow(entry, deps);
      ui.knowledgeList.append(row);
      syncContentOverflow(row);
    }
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

/** 正文超过 4 行才显示「展开全文」：按实际布局溢出判断，兼容窄屏与不同字号。 */
function syncContentOverflow(li) {
  const content = li?.querySelector?.('.knowledge-content');
  const toggle = li?.querySelector?.('.knowledge-content-toggle');
  if (!content || !toggle || li.classList.contains('is-content-expanded')) return;
  toggle.hidden = content.scrollHeight <= content.clientHeight + 1;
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
    get harnesses() {
      return Array.isArray(state.harnesses) ? state.harnesses : [];
    },
    reload: () => load(true),
    replaceEntry: (oldId, updated, feedbackMsg) => {
      const old = ui.knowledgeList?.querySelector?.(`.knowledge-row[data-entry-id="${oldId}"]`);
      if (!old) return;
      const next = entryRow(updated, rowDeps);
      old.replaceWith(next);
      syncContentOverflow(next);
      const fb = next.querySelector?.('.knowledge-row-feedback');
      if (fb && feedbackMsg && feedbackMsg.message) {
        fb.hidden = false;
        fb.textContent = feedbackMsg.message;
        fb.dataset.tone = feedbackMsg.tone || 'ok';
      }
      next.querySelector?.('.knowledge-actions button')?.focus?.({ preventScroll: true });
    },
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
    if (ui.knowledgeType) ui.knowledgeType.value = '';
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
      'knowledgeType',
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
      if (target && !target.closest('.knowledge-more')) {
        for (const menu of document.querySelectorAll('.knowledge-more-menu')) {
          if (!menu.hidden) {
            menu.hidden = true;
            menu.previousElementSibling?.setAttribute?.('aria-expanded', 'false');
          }
        }
      }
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
