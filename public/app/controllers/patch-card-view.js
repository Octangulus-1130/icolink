/**
 * Phase F2 差异卡视图：线程时间线内联改图/重规划预览、风险确认、歧义候选、已应用摘要与撤销。
 * 复用 patch-diff 纯函数输出；不弹模态、不自动应用。版本抽屉复用 renderChangeList。
 */
import { t } from '../../i18n.js';
import { describeDiff, impactLine, riskLabel } from '../patch-diff.js';
import { cardCanUndo } from '../draft-edit-model.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function warningText(warning) {
  if (!warning) return '';
  if (typeof warning === 'string') return warning;
  return warning.text || warning.code || '';
}

export function renderChangeList(host, items, { selectedNodeId = '', compact = false } = {}) {
  const list = el('ul', `patch-changes${compact ? ' is-compact' : ''}`);
  const listItems = Array.isArray(items) ? items : [];
  if (!listItems.length) {
    const li = el('li', 'patch-change is-empty', t('没有可见变化'));
    list.append(li);
    return list;
  }
  for (const item of listItems) {
    const li = el('li', 'patch-change');
    li.dataset.kind = item.kind || 'other';
    if (item.nodeId) {
      li.dataset.nodeId = item.nodeId;
      if (item.nodeId === selectedNodeId) li.classList.add('is-target');
      const button = el('button', 'patch-change-btn', item.text);
      button.type = 'button';
      button.dataset.action = 'patch-target';
      button.dataset.nodeId = item.nodeId;
      button.setAttribute('aria-label', t('查看节点：{text}', { text: item.text }));
      li.append(button);
    } else {
      li.append(el('span', 'patch-change-text', item.text));
    }
    list.append(li);
  }
  return list;
}

function statusBadgeText(card) {
  if (card.status === 'loading') return t('正在预览改图…');
  if (card.status === 'applied') {
    const rev = card.appliedRevision ?? '';
    return card.savedAsNew
      ? t('已另存为新草稿 · v{revision}', { revision: rev })
      : card.kind === 'replan'
        ? t('已重新规划 · v{revision}', { revision: rev })
        : t('已应用 · v{revision}', { revision: rev });
  }
  if (card.status === 'undone') return t('已撤销');
  if (card.kind === 'replan') return t('重新规划预览');
  return t('改图预览');
}

function statusErrorText(card) {
  if (!card.error) return '';
  if (card.error.message) return card.error.message;
  return t('请求失败');
}

function renderCandidates(card) {
  const box = el('div', 'patch-candidates');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', t('候选解析'));
  if (card.resolution) {
    const chip = el('span', 'patch-resolution');
    chip.append(el('span', null, t('已选：{label}', { label: card.resolution.label || '' })));
    const clear = el('button', 'patch-resolution-clear', '×');
    clear.type = 'button';
    clear.dataset.action = 'patch-candidate-clear';
    clear.setAttribute('aria-label', t('清除候选选择'));
    clear.title = t('清除候选选择');
    chip.append(clear);
    box.append(chip);
    return box;
  }
  const chips = Array.isArray(card.candidates) ? card.candidates : [];
  chips.forEach((candidate, index) => {
    const button = el('button', 'patch-candidate');
    button.type = 'button';
    button.dataset.action = 'patch-candidate';
    button.dataset.candidateIndex = String(index);
    button.setAttribute(
      'aria-label',
      candidate.meta
        ? t('选择候选：{label}（{meta}）', { label: candidate.label, meta: candidate.meta })
        : t('选择候选：{label}', { label: candidate.label }),
    );
    button.append(el('span', 'patch-candidate-label', candidate.label));
    if (candidate.meta) button.append(el('span', 'patch-candidate-meta', candidate.meta));
    box.append(button);
  });
  return box;
}

function renderProblems(problems, className = 'patch-problems') {
  const list = el('ul', className);
  for (const item of problems.slice(0, 4)) list.append(el('li', null, item));
  return list;
}

function renderRiskConfirm(card) {
  const risk = el('div', 'patch-risk');
  risk.setAttribute('role', 'alert');
  const detail = impactLine(card.riskImpact || card.preview?.impact, card.preview?.diff);
  risk.append(
    el(
      'p',
      'patch-risk-text',
      detail ? t('高风险改动，确认后才会应用：{detail}', { detail }) : t('高风险改动，确认后才会应用。'),
    ),
  );
  const actions = el('div', 'patch-actions is-risk');
  const confirm = el('button', 'btn btn-quiet btn-sm', card.busy ? t('正在应用…') : t('确认应用修改'));
  confirm.type = 'button';
  confirm.dataset.action = 'patch-apply-confirm';
  confirm.disabled = card.busy === true;
  const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
  cancel.type = 'button';
  cancel.dataset.action = 'patch-risk-cancel';
  cancel.disabled = card.busy === true;
  actions.append(confirm, cancel);
  risk.append(actions);
  return risk;
}

function renderPreviewBody(card, { draft, models, selectedNodeId }) {
  const frag = document.createDocumentFragment();
  const preview = card.preview || {};
  const items = describeDiff({
    diff: preview.diff,
    before: card.baseDraft || draft,
    after: preview.draftPreview || preview.proposedDraft || null,
    ops: preview.ops || [],
    models,
  });
  frag.append(renderChangeList(null, items, { selectedNodeId }));
  const warnings = (preview.warnings || []).map(warningText).filter(Boolean).slice(0, 3);
  if (warnings.length) {
    const list = el('ul', 'patch-warnings');
    for (const warning of warnings) list.append(el('li', null, warning));
    frag.append(list);
  }
  const problems = (preview.validation?.problems || [])
    .map((item) => (typeof item === 'string' ? item : item?.message || ''))
    .filter(Boolean)
    .slice(0, 4);
  if (problems.length) frag.append(renderProblems(problems));
  const impact = impactLine(preview.impact, preview.diff);
  if (impact) frag.append(el('p', 'patch-impact', t('影响：{detail}', { detail: impact })));
  const ops = Array.isArray(preview.ops) ? preview.ops : [];
  if (ops.length || preview.summary) {
    const details = el('details', 'patch-details');
    details.append(el('summary', null, t('详情')));
    if (preview.summary) details.append(el('p', 'patch-summary', String(preview.summary).slice(0, 300)));
    if (ops.length) details.append(el('pre', 'patch-ops', JSON.stringify(ops, null, 2)));
    frag.append(details);
  }
  return frag;
}

// eslint-disable-next-line complexity -- 差异卡状态分支集中在预览卡渲染，便于保持层级一致。
function renderPreviewCard(card, ctx) {
  const box = el('article', 'patch-card');
  box.dataset.cardId = card.id;
  box.dataset.status = card.status;
  box.dataset.kind = card.kind || 'patch';
  box.dataset.draftId = card.draftId || '';
  if (card.busy) box.setAttribute('aria-busy', 'true');
  const head = el('div', 'patch-head');
  const badge = el('span', 'patch-badge', statusBadgeText(card));
  badge.dataset.status = card.status;
  head.append(badge);
  const preview = card.preview || {};
  if (preview.impact?.risk) {
    const risk = el('span', 'patch-risk-badge', riskLabel(preview.impact.risk));
    risk.dataset.risk = preview.impact.risk;
    head.append(risk);
  }
  if (card.instruction) {
    const ask = el('span', 'patch-instruction', card.instruction);
    ask.title = card.instruction;
    head.append(ask);
  }
  box.append(head);

  if (card.status === 'loading') {
    box.append(el('p', 'patch-note', t('正在生成改图预览…')));
    return box;
  }

  if (
    card.preview &&
    (card.preview.diff ||
      card.preview.ops?.length ||
      card.preview.draftPreview ||
      card.preview.proposedDraft ||
      card.preview.impact ||
      card.preview.validation?.problems?.length)
  ) {
    box.append(renderPreviewBody(card, ctx));
  }

  const errorBox = card.error ? el('div', 'patch-error') : null;
  if (errorBox) {
    errorBox.setAttribute('role', 'alert');
    errorBox.append(el('span', null, statusErrorText(card)));
    const problems = (card.error.problems || [])
      .map((item) => (typeof item === 'string' ? item : item?.message || ''))
      .filter(Boolean)
      .slice(0, 4);
    if (problems.length) errorBox.append(renderProblems(problems, 'patch-error-problems'));
    box.append(errorBox);
  }

  const isCandidateState = card.status === 'ambiguous' || card.status === 'unknown_harness';
  if (isCandidateState) {
    box.append(renderCandidates(card));
  }
  if (card.resolution && card.status === 'preview') box.append(renderCandidates(card));

  if (card.status === 'unsupported') {
    const suggestions = Array.isArray(card.error?.suggestions) ? card.error.suggestions.slice(0, 4) : [];
    if (suggestions.length) {
      const row = el('div', 'patch-suggestions');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', t('可尝试的说法'));
      for (const suggestion of suggestions) {
        const button = el('button', 'patch-suggestion', suggestion);
        button.type = 'button';
        button.dataset.action = 'patch-suggestion';
        row.append(button);
      }
      box.append(row);
    }
  }
  if (card.status === 'rejected') box.append(el('p', 'patch-note', t('草稿保持不变。')));

  if (card.status === 'stale' || card.status === 'running') {
    if (card.status === 'running') box.append(el('p', 'patch-note', t('运行中不会修改原草稿。')));
  }

  if (card.riskPending) {
    box.append(renderRiskConfirm(card));
  } else if (card.status === 'preview' && card.preview) {
    const actions = el('div', 'patch-actions');
    const primary = el(
      'button',
      'btn btn-quiet btn-sm patch-apply',
      card.busy ? t('正在应用…') : card.kind === 'replan' ? t('采用方案') : t('应用修改'),
    );
    primary.type = 'button';
    primary.dataset.action = 'patch-apply';
    primary.disabled =
      card.busy === true || card.preview.validation?.ok === false || card.error?.blocking === true;
    const cancel = el('button', 'btn btn-quiet btn-sm patch-cancel', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'patch-cancel';
    cancel.disabled = card.busy === true;
    actions.append(primary, cancel);
    box.append(actions);
  } else if (card.status === 'running') {
    const actions = el('div', 'patch-actions');
    const save = el(
      'button',
      'btn btn-quiet btn-sm patch-save-new',
      card.kind === 'replan' ? t('另存当前草稿') : t('另存新草稿'),
    );
    save.type = 'button';
    save.dataset.action = 'patch-save-new';
    save.disabled = card.busy === true;
    const cancel = el('button', 'btn btn-quiet btn-sm patch-cancel', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'patch-cancel';
    cancel.disabled = card.busy === true;
    actions.append(save, cancel);
    box.append(actions);
  } else if (card.status !== 'loading') {
    const actions = el('div', 'patch-actions');
    const cancel = el('button', 'btn btn-quiet btn-sm patch-cancel', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'patch-cancel';
    cancel.disabled = card.busy === true;
    actions.append(cancel);
    box.append(actions);
  }
  return box;
}

function renderAppliedCard(card, ctx) {
  const { draft, models, selectedNodeId } = ctx;
  const applied = card.status === 'applied';
  const box = el('article', `patch-card patch-card-applied${applied ? '' : ' is-undone'}`);
  box.dataset.cardId = card.id;
  box.dataset.status = card.status;
  box.dataset.kind = card.kind || 'patch';
  box.dataset.draftId = card.appliedDraftId || card.draftId || '';
  const head = el('div', 'patch-head');
  const badge = el('span', 'patch-badge', statusBadgeText(card));
  badge.dataset.status = card.status;
  head.append(badge);
  if (card.instruction) {
    const ask = el('span', 'patch-instruction', card.instruction);
    ask.title = card.instruction;
    head.append(ask);
  }
  box.append(head);
  const items = Array.isArray(card.appliedItems)
    ? card.appliedItems
    : card.preview
      ? describeDiff({
          diff: card.preview.diff,
          before: card.baseDraft || draft,
          after: card.preview.draftPreview || card.preview.proposedDraft || null,
          ops: card.preview.ops || [],
          models,
        })
      : [];
  if (items.length) box.append(renderChangeList(box, items.slice(0, 3), { selectedNodeId, compact: true }));
  if (!applied) {
    box.append(
      el(
        'p',
        'patch-note',
        card.undoneNotice ||
          (card.undoneRevision
            ? t('已撤销，当前为 v{revision}', { revision: card.undoneRevision })
            : t('已撤销')),
      ),
    );
  }
  if (applied && cardCanUndo(card, draft)) {
    const actions = el('div', 'patch-actions');
    const undo = el('button', 'btn btn-quiet btn-sm patch-undo', t('撤销'));
    undo.type = 'button';
    undo.dataset.action = 'patch-undo';
    undo.disabled = card.busy === true;
    actions.append(undo);
    box.append(actions);
  }
  if (applied && card.error) {
    const err = el('p', 'patch-error', statusErrorText(card));
    err.setAttribute('role', 'alert');
    box.append(err);
  }
  return box;
}

export function renderPatchCards({ box, cards, draft, models = [], selectedNodeId = '' }) {
  if (!box) return;
  const list = Array.isArray(cards) ? cards : [];
  if (!list.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const frag = document.createDocumentFragment();
  const ctx = { draft, models, selectedNodeId };
  for (const card of list) {
    if (card.status === 'applied' || card.status === 'undone') {
      frag.append(renderAppliedCard(card, ctx));
    } else {
      frag.append(renderPreviewCard(card, ctx));
    }
  }
  box.replaceChildren(frag);
}
