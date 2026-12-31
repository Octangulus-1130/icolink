/* eslint-disable complexity, max-lines, max-lines-per-function -- 计划卡视图按草稿字段逐块生成 DOM，集中一处便于核对层级与禁用态。 */
import { t } from '../../i18n.js';
import { harnessDisplayName } from '../format.js';
import {
  KIND_LABEL,
  KIND_ICON,
  executorTargets,
  pickReviewTarget,
  budgetSummaryParts,
  moduleText,
} from '../plan-card-model.js';
import { triggerNodeView, triggerTypeOptions } from '../trigger-model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLICY_LABEL = { stop: '停止', ask: '询问', degrade: '降级' };
const CONSENSUS_LABEL = { all: '全部一致', quorum: '够数即可', judge: '裁判判定', until: '条件达成' };
const RISK_REASON_LABEL = {
  removed_multiple_nodes: '删除多个节点',
  added_many_nodes: '新增多个节点',
  bulk_reconnect: '大量调整连线',
  trigger_changed: '修改自动化',
  budget_raised: '预算显著提高',
  budget_policy_relaxed: '放宽预算策略',
  rounds_changed: '调整轮数',
  participants_changed: '调整参与者',
  consensus_changed: '调整共识策略',
  review_removed: '移除复核保障',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgIcon(id) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function modelName(id, models, names = {}) {
  if (!id) return t('自动选择');
  const display = harnessDisplayName(id, Array.isArray(models) ? models : []);
  if (display && display !== String(id)) return display;
  return names[id] || display || String(id);
}

function taskById(draft, id) {
  return (draft?.graph?.tasks || []).find((node) => node.id === id) || null;
}

function statusText(p) {
  if (p.phase === 'submitting') return t(p.stage === 'planning' ? '正在规划步骤…' : '正在理解你的需求…');
  if (p.phase === 'closing') return t('正在收尾当前步骤…');
  if (p.phase === 'cancelled') return t('已取消规划');
  if (p.phase === 'error') return t('未生成');
  if (p.phase === 'confirming') return t('正在启动…');
  if (p.phase === 'abandoned') return t('已放弃');
  if (p.phase === 'running') return t('运行中');
  const status = p.draft?.status || 'draft';
  if (status === 'consumed' && p.run) {
    const s = String(p.run.state || '');
    if (s === 'COMPLETED') return t('已完成');
    if (s === 'FAILED' || s === 'TIMED_OUT') return t('失败');
    if (s === 'CANCELLED') return t('已取消');
    return t('运行中');
  }
  return t('待确认');
}

function readonlyExecutorText(node) {
  if (node?.kind === 'approval') return t('人工确认');
  if (node?.kind === 'ask_user') return t('等待你的回答');
  if (node?.kind === 'transform') return t('服务端确定性');
  if (node?.kind === 'fan-out') {
    const list =
      Array.isArray(node.fanOut?.participants) && node.fanOut.participants.length
        ? node.fanOut.participants
        : node.fanOut?.items || [];
    return Array.isArray(list) && list.length ? t('{n} 位参与者', { n: list.length }) : '';
  }
  return '';
}

function impactText(impact) {
  if (!impact) return '';
  const bits = [];
  if (impact.nodesAdded) bits.push(t('新增 {n} 个节点', { n: impact.nodesAdded }));
  if (impact.nodesRemoved) bits.push(t('删除 {n} 个节点', { n: impact.nodesRemoved }));
  if (impact.nodesChanged) bits.push(t('修改 {n} 个节点', { n: impact.nodesChanged }));
  const reasons = (impact.riskReasons || [])
    .map((code) => (RISK_REASON_LABEL[code] ? t(RISK_REASON_LABEL[code]) : ''))
    .filter(Boolean);
  return [...bits, ...reasons].join(' · ');
}

export function isEditablePlan(p) {
  return Boolean(
    (p?.phase === 'draft_ready' || !p?.phase) &&
    p?.draft &&
    ['draft', 'confirmed', 'modified'].includes(p.draft.status || 'draft'),
  );
}

function renderExecutorControl(node, target, index, models, busy, names = {}) {
  const select = el('select', 'plan-exec-select');
  select.dataset.execIndex = String(index);
  select.dataset.nodeId = node.id || '';
  const current = target.harnessId || '';
  const seen = new Set();
  if (!current) {
    select.append(new Option(t('自动选择'), ''));
    seen.add('');
  }
  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    select.append(new Option(modelName(model.id, models, names), model.id));
  }
  if (current && !seen.has(current)) {
    select.append(new Option(modelName(current, models, names), current));
  }
  select.value = current;
  select.disabled = busy;
  select.setAttribute('aria-label', t('执行者：{name}', { name: modelName(current, models, names) }));
  select.title = t('选择由谁来执行这一步');
  return select;
}

function renderInlineEditor(
  node,
  draft,
  models,
  busy,
  deleteArmed,
  nodeEditDraft = null,
  inlineWarn = '',
  inlineDiscardArmed = false,
  harnessNames = {},
) {
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const editor = el('div', 'plan-node-editor');
  editor.dataset.nodeId = node.id || '';
  const grid = el('div', 'plan-editor-grid');
  const draftValue = (field, fallback) =>
    nodeEditDraft && Object.prototype.hasOwnProperty.call(nodeEditDraft, field)
      ? nodeEditDraft[field]
      : fallback;

  const addTextField = (labelText, field, value, multiline = false) => {
    const label = el('label', 'plan-editor-field');
    label.append(el('span', 'plan-editor-label', labelText));
    const control = multiline ? el('textarea') : el('input');
    if (!multiline) control.type = 'text';
    else control.rows = 2;
    control.dataset.field = field;
    control.setAttribute('aria-label', labelText);
    control.value = String(draftValue(field, value) || '');
    control.disabled = busy;
    label.append(control);
    grid.append(label);
  };
  const addSelect = (labelText, field, options, current) => {
    const label = el('label', 'plan-editor-field');
    label.append(el('span', 'plan-editor-label', labelText));
    const select = el('select');
    select.dataset.field = field;
    select.setAttribute('aria-label', labelText);
    for (const [value, text] of options) select.append(new Option(text, value));
    select.value = String(draftValue(field, current) ?? '');
    select.disabled = busy;
    label.append(select);
    grid.append(label);
  };

  addTextField(t('名称'), 'nodeTitle', node.title || node.id || '');
  if (['agent', 'verify', 'review'].includes(node.kind)) {
    addTextField(t('指令'), 'nodeDesc', node.description || '', true);
  }
  if (node.kind === 'ask_user') {
    const label = t('问题');
    const field = el('label', 'plan-editor-field');
    field.append(el('span', 'plan-editor-label', label));
    const area = el('textarea');
    area.rows = 2;
    area.maxLength = 500;
    area.dataset.field = 'nodeQuestion';
    area.setAttribute('aria-label', label);
    area.value = String(draftValue('nodeQuestion', node.question || ''));
    area.disabled = busy;
    field.append(area);
    grid.append(field);
    addTextField(
      t('选项（每行一个，可留空只让用户输入）'),
      'nodeOptionsText',
      (node.options || []).map((item) => item.label).join('\n'),
      true,
    );
    addSelect(
      t('允许多选'),
      'nodeAllowMultiple',
      [
        ['false', t('否')],
        ['true', t('是')],
      ],
      String(node.allowMultiple === true),
    );
    addSelect(
      t('允许补充文字'),
      'nodeAllowFreeText',
      [
        ['true', t('是')],
        ['false', t('否')],
      ],
      String(node.allowFreeText !== false),
    );
  }
  if (node.kind === 'panel' || node.kind === 'loop') {
    const current = Number(
      node.kind === 'panel' ? node.params?.maxRounds || 2 : node.params?.maxIterations || 1,
    );
    addSelect(
      t('轮数'),
      'rounds',
      [1, 2, 3, 4, 5].map((n) => [String(n), t('{n} 轮', { n })]),
      String(current),
    );
  }
  if (node.kind === 'panel') {
    addSelect(
      t('共识策略'),
      'consensus',
      Object.keys(CONSENSUS_LABEL).map((key) => [key, t(CONSENSUS_LABEL[key])]),
      node.params?.consensus?.strategy || 'all',
    );
  }
  if (node.kind === 'review') {
    addSelect(
      t('最多修订'),
      'maxRevisions',
      [0, 1, 2, 3].map((n) => [String(n), String(n)]),
      String(Number(node.params?.maxRevisions ?? 1)),
    );
    addSelect(
      t('复核者'),
      'reviewerHarness',
      [['', t('自动选择')], ...models.map((m) => [m.id, modelName(m.id, models, harnessNames)])],
      node.params?.reviewerHarness || '',
    );
  }
  if (grid.childElementCount) editor.append(grid);

  const actions = el('div', 'plan-node-editor-actions');
  const apply = el('button', 'btn btn-quiet btn-sm', t('应用'));
  apply.type = 'button';
  apply.dataset.action = 'apply-node-edit';
  apply.dataset.nodeId = node.id || '';
  apply.disabled = busy;
  const close = el('button', 'btn btn-quiet btn-sm', t('完成'));
  close.type = 'button';
  close.dataset.action = 'close-node-edit';
  close.disabled = busy;
  actions.append(apply, close);

  if (tasks.length > 1) {
    if (!deleteArmed) {
      const del = el('button', 'btn btn-quiet btn-sm plan-delete-btn', t('删除节点'));
      del.type = 'button';
      del.dataset.action = 'ask-delete-node';
      del.dataset.nodeId = node.id || '';
      del.disabled = busy;
      actions.append(del);
    } else {
      const confirmBox = el('span', 'plan-delete-confirm');
      confirmBox.append(el('span', null, t('删除这一步？')));
      const yes = el('button', 'btn btn-quiet btn-sm', t('确认删除'));
      yes.type = 'button';
      yes.dataset.action = 'delete-node';
      yes.dataset.nodeId = node.id || '';
      yes.disabled = busy;
      const no = el('button', 'btn btn-quiet btn-sm', t('取消'));
      no.type = 'button';
      no.dataset.action = 'cancel-delete-node';
      no.disabled = busy;
      confirmBox.append(yes, no);
      actions.append(confirmBox);
    }
  }
  editor.append(actions);
  if (inlineWarn) {
    const warnBox = el('div', 'plan-inline-warn-box');
    const warn = el('p', 'plan-static-note plan-inline-warn', inlineWarn);
    warn.setAttribute('role', 'status');
    warnBox.append(warn);
    if (inlineDiscardArmed) {
      const confirm = el('span', 'plan-discard-confirm');
      confirm.append(el('span', null, t('有未应用的修改')));
      const discard = el('button', 'btn btn-quiet btn-sm', t('放弃修改'));
      discard.type = 'button';
      discard.dataset.action = 'confirm-close-node-edit';
      discard.disabled = busy;
      const keep = el('button', 'btn btn-quiet btn-sm', t('继续编辑'));
      keep.type = 'button';
      keep.dataset.action = 'cancel-close-node-edit';
      keep.disabled = busy;
      confirm.append(discard, keep);
      warnBox.append(confirm);
    }
    editor.append(warnBox);
  }
  return editor;
}

function renderNodeRow(node, draft, models, opts) {
  const {
    single,
    busy,
    selectedNodeId,
    editingNodeId,
    deleteArmed,
    nodeEditDraft,
    inlineWarn,
    inlineDiscardArmed,
    harnessNames = {},
    expandedDesc = new Set(),
  } = opts;
  const row = el('li', 'plan-node');
  row.dataset.nodeId = node.id || '';
  row.dataset.kind = node.kind || 'agent';
  if (node.kind === 'trigger') {
    const triggerView = triggerNodeView(node);
    if (triggerView) {
      row.classList.add('plan-node-trigger');
      row.dataset.triggerEnabled = String(triggerView.enabled);
    }
  }
  if (single) row.classList.add('is-single');
  if (node.id && node.id === selectedNodeId) {
    row.classList.add('is-selected');
    row.dataset.selected = 'true';
  }
  if (node.id && node.id === editingNodeId) row.classList.add('is-editing');
  const main = el('div', 'plan-node-main');
  const kind = el('span', 'plan-node-kind');
  kind.title = t(KIND_LABEL[node.kind] || node.kind || '任务');
  kind.append(svgIcon(KIND_ICON[node.kind] || 'i-kind-agent'));
  kind.append(el('span', 'visually-hidden', t(KIND_LABEL[node.kind] || node.kind || '任务')));
  main.append(kind);

  const titleBtn = el(
    'button',
    'plan-node-title',
    node.kind === 'ask_user'
      ? t('向你提问：{question}', {
          question: String(node.question || node.title || '').slice(0, 36),
        })
      : node.title || node.id || '',
  );
  titleBtn.type = 'button';
  titleBtn.dataset.action = 'select-node';
  titleBtn.dataset.nodeId = node.id || '';
  titleBtn.setAttribute('aria-pressed', String(Boolean(node.id && node.id === selectedNodeId)));
  main.append(titleBtn);
  if (node.kind !== 'ask_user' && String(node.description || '').trim()) {
    const desc = String(node.description).replace(/\s+/g, ' ').trim();
    const isLong = desc.length > 100;
    const expanded = Boolean(isLong && expandedDesc?.has?.(node.id));
    const descWrap = el('span', 'plan-node-desc-wrap');
    const descEl = el(
      'span',
      `plan-node-desc${isLong ? ' is-clamped' : ''}${expanded ? ' is-expanded' : ''}`,
      desc,
    );
    descEl.title = desc;
    descWrap.append(descEl);
    if (isLong) {
      const toggle = el('button', 'plan-node-desc-toggle', expanded ? t('收起描述') : t('展开描述'));
      toggle.type = 'button';
      toggle.dataset.action = 'toggle-node-desc';
      toggle.dataset.nodeId = node.id || '';
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', t(expanded ? '收起描述' : '展开描述'));
      toggle.disabled = busy;
      descWrap.append(toggle);
    }
    main.append(descWrap);
  }

  const targets = executorTargets(node);
  const execWrap = el('span', 'plan-node-execs');
  if (!targets.length) {
    const readonly = readonlyExecutorText(node);
    if (readonly) execWrap.append(el('span', 'plan-node-readonly', readonly));
  }
  targets.forEach((target, index) => {
    if (target.kind === 'participant' && index > 0) execWrap.append(el('span', 'plan-exec-sep', '·'));
    execWrap.append(renderExecutorControl(node, target, index, models, busy, harnessNames));
  });
  main.append(execWrap);

  const metas = [];
  if (!single && node.kind === 'panel') metas.push(t('{n} 轮', { n: node.params?.maxRounds || 2 }));
  if (!single && node.kind === 'loop') metas.push(t('最多 {n} 轮', { n: node.params?.maxIterations || 1 }));
  if (node.reviewer) metas.push(t('复核 {name}', { name: modelName(node.reviewer, models, harnessNames) }));
  if (node.kind === 'trigger') {
    const triggerView = triggerNodeView(node);
    if (triggerView && (!single || triggerView.enabled)) metas.push(triggerView.summary);
  }
  if (metas.length) main.append(el('span', 'plan-node-meta', metas.join(' · ')));

  const editBtn = el(
    'button',
    'btn btn-quiet btn-sm plan-node-edit',
    editingNodeId === node.id ? t('收起') : t('编辑'),
  );
  editBtn.type = 'button';
  editBtn.dataset.action = 'toggle-node-edit';
  editBtn.dataset.nodeId = node.id || '';
  editBtn.setAttribute('aria-expanded', String(editingNodeId === node.id));
  editBtn.setAttribute('aria-label', t('编辑：{title}', { title: node.title || node.id || '' }));
  editBtn.disabled = busy;
  main.append(editBtn);
  row.append(main);

  if (editingNodeId === node.id) {
    row.append(
      renderInlineEditor(
        node,
        draft,
        models,
        busy,
        deleteArmed,
        nodeEditDraft,
        inlineWarn,
        inlineDiscardArmed,
        harnessNames,
      ),
    );
  }
  return row;
}

function renderAddChoices(draft, models, busy) {
  const box = el('div', 'plan-add-choices');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', t('添加步骤'));
  const tasks = draft.graph?.tasks || [];
  const canPickReview = Boolean(pickReviewTarget(tasks, models));
  const hasTrigger = tasks.some((node) => node?.kind === 'trigger');
  const askCount = tasks.filter((node) => node?.kind === 'ask_user').length;
  for (const [action, label, disabled, hint] of [
    ['add-task', '任务', false, ''],
    ['add-review', '独立复核', !canPickReview, ''],
    ['add-discussion', '讨论/圆桌', false, ''],
    ['add-parallel', '并行组', false, ''],
    ['add-ask-user', '向你提问', askCount >= 3, '需要用户拍板时使用'],
    ['add-trigger', '自动运行', hasTrigger, '满足条件时自动运行'],
  ]) {
    const item = el('button', 'plan-add-item');
    item.type = 'button';
    item.dataset.action = action;
    item.disabled = busy || disabled;
    item.append(el('span', 'plan-add-item-label', t(label)));
    if (hint) item.append(el('span', 'plan-add-item-hint', t(hint)));
    box.append(item);
  }
  const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
  cancel.type = 'button';
  cancel.dataset.action = 'toggle-add';
  box.append(cancel);
  return box;
}

function renderInlinePanel(panel, draft, models, busy, automationForm, askForm = null, harnessNames = {}) {
  if (!panel || !draft) return null;
  const box = el('div', 'plan-inline-panel');
  const closeBtn = () => {
    const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'close-panel';
    cancel.disabled = busy;
    return cancel;
  };
  if (panel.type === 'ask-user') {
    const form = askForm || { question: '', optionsText: '', allowMultiple: false, allowFreeText: true };
    box.append(el('strong', 'plan-inline-title', t('添加「向你提问」')));
    box.append(el('p', 'plan-note', t('流程会停下来等用户点选或补充；超时只取消或提醒，不会自动选择。')));
    const grid = el('div', 'plan-editor-grid');
    const addField = (labelText, control) => {
      const label = el('label', 'plan-editor-field');
      label.append(el('span', 'plan-editor-label', labelText));
      label.append(control);
      grid.append(label);
      return control;
    };
    const question = el('textarea');
    question.rows = 2;
    question.maxLength = 500;
    question.dataset.askField = 'question';
    question.setAttribute('aria-label', t('问题'));
    question.placeholder = t('例如：先做哪一版？');
    question.value = form.question || '';
    question.disabled = busy;
    addField(t('问题'), question);
    const options = el('textarea');
    options.rows = 3;
    options.dataset.askField = 'options';
    options.setAttribute('aria-label', t('选项（每行一个，可留空只让用户输入）'));
    options.placeholder = t('每行一个选项（可留空只让用户填写）');
    options.value = form.optionsText || '';
    options.disabled = busy;
    addField(t('选项（每行一个，可留空只让用户输入）'), options);
    const multiLabel = el('label', 'plan-editor-field plan-editor-check');
    const multi = el('input');
    multi.type = 'checkbox';
    multi.dataset.askField = 'allowMultiple';
    multi.checked = form.allowMultiple === true;
    multi.disabled = busy;
    multiLabel.append(multi, el('span', null, t('允许多选')));
    grid.append(multiLabel);
    const freeLabel = el('label', 'plan-editor-field plan-editor-check');
    const free = el('input');
    free.type = 'checkbox';
    free.dataset.askField = 'allowFreeText';
    free.checked = form.allowFreeText !== false;
    free.disabled = busy;
    freeLabel.append(free, el('span', null, t('允许补充文字')));
    grid.append(freeLabel);
    box.append(grid);
    const add = el('button', 'btn btn-primary btn-sm', busy ? t('正在添加…') : t('添加'));
    add.type = 'button';
    add.dataset.action = 'submit-add-ask-user';
    add.disabled = busy;
    box.append(add, closeBtn());
    return box;
  }
  if (panel.type === 'review') {
    const target = taskById(draft, panel.targetId);
    box.append(
      el(
        'strong',
        'plan-inline-title',
        t('为「{title}」选择复核者', { title: target?.title || target?.id || '' }),
      ),
    );
    const list = el('div', 'plan-pop-list');
    const candidates = models.filter((model) => model.id !== target?.assignedHarness);
    for (const model of candidates) {
      const item = el('button', 'plan-pop-item', modelName(model.id, models, harnessNames));
      item.type = 'button';
      item.dataset.action = 'choose-reviewer';
      item.dataset.harnessId = model.id;
      item.disabled = busy;
      list.append(item);
    }
    if (!candidates.length) list.append(el('p', 'plan-note', t('没有与被复核任务独立的模型')));
    box.append(list, closeBtn());
    return box;
  }
  if (panel.type === 'replan') {
    box.append(el('p', 'plan-note', t('重新规划会按原需求替换当前计划，确定吗？')));
    const confirm = el('button', 'btn btn-quiet btn-sm', t('确认重新规划'));
    confirm.type = 'button';
    confirm.dataset.action = 'confirm-replan';
    confirm.disabled = busy;
    box.append(confirm, closeBtn());
    return box;
  }
  if (panel.type === 'automation') {
    box.append(el('strong', 'plan-inline-title', t('设为自动化')));
    box.append(el('p', 'plan-note', t('保存后可在「自动化总览」里查看、暂停或立即运行。')));
    const grid = el('div', 'plan-editor-grid');
    const addField = (labelText, control) => {
      const label = el('label', 'plan-editor-field');
      label.append(el('span', 'plan-editor-label', labelText));
      label.append(control);
      grid.append(label);
      return control;
    };
    const nameInput = el('input');
    nameInput.type = 'text';
    nameInput.maxLength = 60;
    nameInput.dataset.autoField = 'name';
    nameInput.setAttribute('aria-label', t('名称'));
    nameInput.value = automationForm?.name ?? draft.title ?? '';
    nameInput.disabled = busy;
    addField(t('名称'), nameInput);

    const typeSelect = el('select');
    typeSelect.dataset.autoField = 'type';
    typeSelect.setAttribute('aria-label', t('何时自动运行'));
    for (const option of triggerTypeOptions()) {
      if (option.disabled) continue;
      typeSelect.append(new Option(option.label, option.id));
    }
    typeSelect.value = automationForm?.type || 'schedule';
    typeSelect.disabled = busy;
    addField(t('何时自动运行'), typeSelect);

    const everyLabel = el('label', 'plan-editor-field');
    everyLabel.dataset.autoWrap = 'schedule';
    everyLabel.append(el('span', 'plan-editor-label', t('每隔多少分钟')));
    const everyInput = el('input');
    everyInput.type = 'number';
    everyInput.min = '1';
    everyInput.max = '10080';
    everyInput.dataset.autoField = 'everyMin';
    everyInput.setAttribute('aria-label', t('每隔多少分钟'));
    everyInput.value = String(automationForm?.everyMin || 30);
    everyInput.disabled = busy;
    everyLabel.append(everyInput);
    everyLabel.hidden = (automationForm?.type || 'schedule') !== 'schedule';
    grid.append(everyLabel);

    const pathsLabel = el('label', 'plan-editor-field');
    pathsLabel.dataset.autoWrap = 'file';
    pathsLabel.append(el('span', 'plan-editor-label', t('监听路径（每行一个）')));
    const pathsInput = el('textarea');
    pathsInput.rows = 2;
    pathsInput.dataset.autoField = 'paths';
    pathsInput.setAttribute('aria-label', t('监听路径（每行一个）'));
    pathsInput.value = automationForm?.paths || '';
    pathsInput.placeholder = t('例如：src/');
    pathsInput.disabled = busy;
    pathsLabel.append(pathsInput);
    pathsLabel.hidden = (automationForm?.type || 'schedule') !== 'file';
    grid.append(pathsLabel);
    box.append(grid);

    const save = el('button', 'btn btn-primary btn-sm', busy ? t('正在保存…') : t('保存为自动化'));
    save.type = 'button';
    save.dataset.action = 'save-automation';
    save.disabled = busy;
    box.append(save, closeBtn());
    return box;
  }
  return null;
}

export function renderPlanCard({
  box,
  p,
  editable,
  busy,
  panel,
  pendingRisk,
  abandonArmed,
  selectedNodeId = '',
  editingNodeId = '',
  nodeEditDraft = null,
  inlineWarn = '',
  inlineDiscardArmed = false,
  deleteArmed = false,
  moreOpen = false,
  addOpen = false,
  automationForm = null,
  askForm = null,
  automationNote = '',
  hideUndo = false,
  models,
  harnessNames = {},
  expandedDesc = new Set(),
}) {
  if (!box) return;
  if (!p) {
    box.hidden = true;
    box.replaceChildren();
    box.removeAttribute('aria-busy');
    delete box.dataset.draftId;
    delete box.dataset.revision;
    delete box.dataset.phase;
    return;
  }
  box.hidden = false;
  if (p.draft?.id) box.dataset.draftId = p.draft.id;
  else delete box.dataset.draftId;
  if (p.draft?.revision) box.dataset.revision = String(p.draft.revision);
  else delete box.dataset.revision;
  box.dataset.phase = p.phase || '';
  box.setAttribute(
    'aria-busy',
    p.phase === 'submitting' || p.phase === 'closing' || p.phase === 'confirming' || busy === true
      ? 'true'
      : 'false',
  );
  const frag = document.createDocumentFragment();
  const draft = p.draft || null;
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const single = tasks.length === 1;
  box.classList.toggle('is-single-plan', single);
  // H2 自审：收尾中/生成中只保留一条清晰标题 + 一句说明，不再同时显示重复的小 pill（plan-badge）与说明行。
  const transientPhase = p.phase === 'submitting' || p.phase === 'closing' || p.phase === 'cancelled';
  if (!transientPhase) {
    const head = el('div', 'plan-card-head');
    const badge = el('span', 'plan-badge', statusText(p));
    badge.dataset.status = p.phase === 'running' ? 'running' : draft?.status || p.phase || 'draft';
    head.append(badge);
    if (draft) {
      head.append(el('strong', 'plan-title', draft.title || (p.prompt || '').slice(0, 60) || t('计划')));
      if (!single) head.append(el('span', 'plan-module', t(moduleText(draft))));
    }
    frag.append(head);
  }

  if (p.phase === 'submitting') {
    const stageTitle = el(
      'strong',
      'plan-title plan-stage-title',
      t(p.stage === 'planning' ? '正在规划步骤…' : '正在理解你的需求…'),
    );
    stageTitle.setAttribute('role', 'status');
    frag.append(stageTitle);
    frag.append(el('p', 'plan-note', t('正在把需求整理成可确认的计划，可随时取消。')));
    const cancelBtn = el('button', 'btn btn-quiet btn-sm plan-cancel-btn', t('取消规划'));
    cancelBtn.type = 'button';
    cancelBtn.dataset.action = 'cancel-planning';
    cancelBtn.setAttribute('aria-label', t('取消规划'));
    frag.append(cancelBtn);
    box.replaceChildren(frag);
    return;
  }
  if (p.phase === 'cancelled') {
    const note = el('p', 'plan-note plan-cancelled-note', t('已取消规划，可直接重新发送。'));
    note.setAttribute('role', 'status');
    frag.append(note);
    box.replaceChildren(frag);
    return;
  }
  if (p.phase === 'closing') {
    frag.append(el('strong', 'plan-title', t('正在收尾当前步骤…')));
    frag.append(el('p', 'plan-note', t('已完成的成果会保留，并按你的新要求规划接下来的步骤。')));
    box.replaceChildren(frag);
    return;
  }
  if (p.phase === 'abandoned') {
    frag.append(el('p', 'plan-note', t('已放弃，这份计划不会运行。')));
    box.replaceChildren(frag);
    return;
  }
  if (!editable && draft && (p.phase === 'running' || p.phase === 'ended')) {
    box.replaceChildren(frag);
    return;
  }

  if (p.error) {
    const errBox = el('div', 'plan-error');
    errBox.setAttribute('role', 'alert');
    errBox.append(el('span', null, p.error));
    const problems = Array.isArray(p.errorProblems) ? p.errorProblems.slice(0, 4) : [];
    if (problems.length) {
      const list = el('ul', 'plan-problems');
      for (const item of problems) list.append(el('li', null, item));
      errBox.append(list);
    }
    frag.append(errBox);
  }
  if (automationNote) {
    frag.append(el('p', 'plan-static-note', automationNote));
  }
  if (pendingRisk) {
    const risk = el('div', 'plan-risk');
    risk.setAttribute('role', 'alert');
    const detail = impactText(pendingRisk.impact);
    risk.append(
      el(
        'p',
        'plan-risk-text',
        detail ? t('这次改动影响较大：{detail}', { detail }) : t('这次改动影响较大，需要确认后再应用。'),
      ),
    );
    const riskActions = el('div', 'plan-pop-actions');
    const ack = el('button', 'btn btn-quiet btn-sm', t('确认应用'));
    ack.type = 'button';
    ack.dataset.action = 'risk-ack';
    ack.disabled = busy;
    const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'risk-cancel';
    cancel.disabled = busy;
    riskActions.append(ack, cancel);
    risk.append(riskActions);
    frag.append(risk);
  }

  if (draft) {
    if (draft.permissions?.fullAccess === true) {
      const fullBox = el('div', 'plan-full-access');
      fullBox.setAttribute('role', 'status');
      fullBox.dataset.fullAccess = '1';
      const line = el('div', 'plan-full-access-line');
      line.append(el('span', 'plan-full-access-badge', t('本次完全访问')));
      line.append(el('strong', 'plan-full-access-title', t('本次将以完全访问运行')));
      fullBox.append(line);
      fullBox.append(
        el(
          'p',
          'plan-full-access-note',
          t('可绕过工作目录范围与沙箱，仅本次有效；确认运行后生效，自动化与续规划不继承。'),
        ),
      );
      if (editable) {
        const clear = el('button', 'btn btn-quiet btn-sm plan-full-access-clear', t('取消完全访问'));
        clear.type = 'button';
        clear.dataset.action = 'clear-full-access';
        clear.disabled = busy;
        fullBox.append(clear);
      }
      frag.append(fullBox);
    }
    const followup = draft.followup && draft.followup.mode === 'continue' ? draft.followup : null;
    const completed = Array.isArray(followup?.completed) ? followup.completed : [];
    const completedCount = Number(followup?.completedCount) || completed.length;
    if (followup && completedCount > 0) {
      const saved = el('details', 'plan-followup');
      saved.append(el('summary', 'plan-followup-summary', t('已保留 {n} 步成果', { n: completedCount })));
      if (completed.length) {
        const list = el('ul', 'plan-followup-list');
        for (const item of completed.slice(0, 8)) {
          const li = el('li');
          li.append(el('strong', null, item.title || t('已完成步骤')));
          if (item.summary) li.append(el('span', 'plan-followup-result', item.summary.slice(0, 800)));
          if (Array.isArray(item.artifacts) && item.artifacts.length) {
            li.append(
              el('span', 'plan-followup-artifacts', t('产物：{names}', { names: item.artifacts.join('、') })),
            );
          }
          list.append(li);
        }
        saved.append(list);
        if (completed.length > 8) {
          saved.append(el('p', 'plan-note', t('还有 {n} 步成果', { n: completed.length - 8 })));
        }
      }
      frag.append(saved);
      frag.append(el('p', 'plan-followup-next', t('接下来按你的新要求做：')));
    }
    if (tasks.length) {
      const list = el('ol', `plan-nodes${single ? ' is-single' : ''}`);
      for (const node of tasks.slice(0, 8)) {
        list.append(
          renderNodeRow(node, draft, models, {
            single,
            busy,
            selectedNodeId,
            editingNodeId,
            nodeEditDraft,
            inlineWarn,
            inlineDiscardArmed,
            deleteArmed,
            harnessNames,
            expandedDesc,
          }),
        );
      }
      frag.append(list);
      if (tasks.length > 8) frag.append(el('p', 'plan-note', t('还有 {n} 步', { n: tasks.length - 8 })));
    }

    if (addOpen) frag.append(renderAddChoices(draft, models, busy));

    const planWarningsRaw = Array.isArray(draft.rationale?.warnings)
      ? draft.rationale.warnings.slice(0, 8)
      : [];
    if (planWarningsRaw.length) {
      const warningBox = el('div', 'plan-warnings-inline');
      warningBox.setAttribute('role', 'status');
      for (const warn of planWarningsRaw) {
        warningBox.append(el('p', 'plan-warning-inline', `⚠ ${t(String(warn?.text || warn?.code || ''))}`));
        if (warn?.code === 'planner_fallback') {
          const actions = el('div', 'plan-warning-actions');
          const retry = el('button', 'btn btn-quiet btn-sm', t('重试规划'));
          retry.type = 'button';
          retry.dataset.action = 'retry-plan';
          retry.disabled = busy;
          const configure = el('button', 'btn btn-quiet btn-sm', t('去设置规划模型'));
          configure.type = 'button';
          configure.dataset.action = 'open-planner-settings';
          actions.append(retry, configure);
          warningBox.append(actions);
        }
      }
      frag.append(warningBox);
    }

    const est = draft.rationale?.estimates || p.plan?.estimates || {};
    const budget = draft.defaults?.budget;
    const budgetParts = budgetSummaryParts(budget);
    const hasSettings =
      !single ||
      budgetParts.length > 0 ||
      Boolean(budget?.policy && budget.policy !== 'stop') ||
      Boolean(draft.planner?.usage) ||
      Boolean(draft.planner?.fallback) ||
      Boolean(draft.rationale?.summary) ||
      Boolean((draft.rationale?.reasons || []).length);
    if (hasSettings && editable) {
      const settings = el('details', 'plan-settings');
      const hasRationale = Boolean(draft.rationale?.summary || (draft.rationale?.reasons || []).length);
      settings.append(el('summary', 'plan-settings-summary', t(hasRationale ? '理由与说明' : '运行设置')));
      const body = el('div', 'plan-settings-body');
      if (hasRationale) {
        const rationale = draft.rationale;
        const reasonBox = el('div', 'plan-rationale');
        if (rationale.summary) reasonBox.append(el('p', 'plan-reason', rationale.summary));
        for (const reason of (rationale.reasons || []).slice(0, 8)) {
          reasonBox.append(el('p', 'plan-reason', `· ${reason.text || reason.code}`));
        }
        body.append(reasonBox);
      }
      const meta = el('div', 'plan-meta');
      const plannerSource = draft.planner?.source;
      if (draft.planner?.model || draft.planner?.provider || draft.planner?.harnessId) {
        const providerLabel =
          { deepseek: 'DeepSeek', openai: 'OpenAI', custom: '自定义 API' }[draft.planner.provider] ||
          t('自有 API');
        const modelLabel =
          plannerSource === 'api'
            ? `${providerLabel}${draft.planner.model ? ` · ${draft.planner.model}` : ''}`
            : harnessNames[draft.planner.harnessId] || draft.planner.harnessId;
        if (modelLabel)
          meta.append(el('span', 'plan-meta-item', t('规划模型：{name}', { name: modelLabel })));
      }
      if (!single && (est.minAgentCalls !== undefined || est.maxAgentCalls !== undefined)) {
        meta.append(
          el(
            'span',
            'plan-meta-item',
            t('预计调用 {min}–{max} 次', {
              min: est.minAgentCalls ?? est.agentCalls ?? 0,
              max: est.maxAgentCalls ?? est.agentCalls ?? 0,
            }),
          ),
        );
      }
      if (budgetParts.length) {
        const policy = POLICY_LABEL[budget.policy] ? t(POLICY_LABEL[budget.policy]) : '';
        meta.append(
          el(
            'span',
            'plan-meta-item',
            t('预算 {summary}', { summary: [...budgetParts, policy].filter(Boolean).join(' · ') }),
          ),
        );
      }
      if (draft.planner?.usage) {
        meta.append(
          el(
            'span',
            'plan-meta-item',
            t('规划 1 次 · {tokens} tokens', { tokens: draft.planner.usage.tokens ?? '未知' }),
          ),
        );
      }
      if (draft.planner?.fallback) {
        meta.append(el('span', 'plan-meta-item plan-warn', t('通用多步流程')));
      }
      if (meta.childElementCount) body.append(meta);

      const budgetBox = el('div', 'plan-budget');
      budgetBox.append(el('span', 'plan-editor-label', t('运行预算')));
      const budgetGrid = el('div', 'plan-editor-grid');
      const addInput = (labelText, field, value, type = 'text') => {
        const label = el('label', 'plan-editor-field');
        label.append(el('span', 'plan-editor-label', labelText));
        const input = el('input');
        input.type = type;
        input.dataset.field = field;
        input.setAttribute('aria-label', labelText);
        if (value !== null && value !== undefined) input.value = String(value);
        input.disabled = busy;
        label.append(input);
        budgetGrid.append(label);
      };
      const limits = budget?.limits || {};
      addInput(t('Token 上限'), 'maxTokens', limits.maxTokens, 'number');
      addInput(t('费用上限（USD）'), 'maxCostUsd', limits.maxCostUsd, 'number');
      const policyLabel = el('label', 'plan-editor-field');
      policyLabel.append(el('span', 'plan-editor-label', t('超限策略')));
      const policySelect = el('select');
      policySelect.dataset.field = 'policy';
      policySelect.setAttribute('aria-label', t('超限策略'));
      for (const key of ['stop', 'ask', 'degrade'])
        policySelect.append(new Option(t(POLICY_LABEL[key]), key));
      policySelect.value = budget?.policy || 'stop';
      policySelect.disabled = busy;
      policyLabel.append(policySelect);
      budgetGrid.append(policyLabel);
      budgetBox.append(budgetGrid);
      const applyBudget = el('button', 'btn btn-quiet btn-sm', t('应用'));
      applyBudget.type = 'button';
      applyBudget.dataset.action = 'apply-budget';
      applyBudget.disabled = busy;
      budgetBox.append(applyBudget);
      body.append(budgetBox);
      settings.append(body);
      frag.append(settings);
    }

    const inline = renderInlinePanel(panel, draft, models, busy, automationForm, askForm, harnessNames);
    if (inline) frag.append(inline);
  }

  if (editable) {
    const actions = el('div', 'plan-actions');
    const addBtn = el('button', 'btn btn-quiet plan-btn', t('+ 添加步骤'));
    addBtn.type = 'button';
    addBtn.dataset.action = 'toggle-add';
    addBtn.setAttribute('aria-expanded', String(addOpen));
    addBtn.setAttribute('aria-label', t('添加步骤'));
    addBtn.disabled = busy;
    const moreBtn = el('button', 'btn btn-quiet plan-btn plan-more-btn', t('更多 ⋯'));
    moreBtn.type = 'button';
    moreBtn.dataset.action = 'toggle-more';
    moreBtn.setAttribute('aria-expanded', String(moreOpen));
    moreBtn.setAttribute('aria-haspopup', 'true');
    moreBtn.disabled = busy;
    const continuing = draft?.followup?.mode === 'continue';
    const primaryLabel =
      p.phase === 'confirming' ? t('正在启动…') : continuing ? t('确认并继续') : t('确认并运行');
    const primary = el('button', 'btn btn-primary plan-confirm', primaryLabel);
    primary.type = 'button';
    primary.dataset.action = 'confirm-run';
    primary.setAttribute('aria-label', primaryLabel);
    primary.disabled = busy || p.phase === 'confirming';
    actions.append(addBtn, moreBtn, primary);
    frag.append(actions);

    if (moreOpen) {
      const menu = el('div', 'plan-more-menu');
      menu.setAttribute('role', 'group');
      menu.setAttribute('aria-label', t('更多操作'));
      const addMore = (action, label, danger = false) => {
        const item = el('button', 'plan-more-item', t(label));
        item.type = 'button';
        item.dataset.action = action;
        item.disabled = busy;
        if (danger) item.classList.add('is-danger');
        menu.append(item);
      };
      addMore('open-automation', '设为自动化');
      addMore('replan', '重新规划');
      if ((draft?.revision || 1) > 1 && !hideUndo) addMore('undo-draft', '撤销上一步');
      addMore('abandon', '放弃', true);
      frag.append(menu);
    }
    if (abandonArmed) {
      const confirm = el('div', 'plan-inline-panel plan-abandon-confirm');
      confirm.append(el('span', null, t('放弃这份计划？')));
      const yes = el('button', 'btn btn-quiet btn-sm plan-abandon-yes', t('放弃计划'));
      yes.type = 'button';
      yes.dataset.action = 'abandon-confirm';
      yes.disabled = busy;
      const cancel = el('button', 'btn btn-quiet btn-sm plan-abandon-cancel', t('继续编辑'));
      cancel.type = 'button';
      cancel.dataset.action = 'abandon-cancel';
      cancel.disabled = busy;
      confirm.append(yes, cancel);
      frag.append(confirm);
    }
  }
  box.replaceChildren(frag);
}
