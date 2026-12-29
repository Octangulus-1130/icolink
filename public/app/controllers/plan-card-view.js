/* eslint-disable complexity, max-lines-per-function -- 计划卡视图按草稿字段逐块生成 DOM，集中一处便于核对层级与禁用态。 */
import { t } from '../../i18n.js';
import {
  KIND_LABEL,
  KIND_ICON,
  executorTargets,
  canAddReview,
  pickReviewTarget,
  budgetSummaryParts,
  moduleText,
} from '../plan-card-model.js';
import { triggerNodeView } from '../trigger-model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLICY_LABEL = { stop: '停止', ask: '询问', degrade: '降级' };
const CONSENSUS_LABEL = { all: '全部一致', quorum: '够数即可', judge: '裁判判定', until: '条件达成' };
const RISK_REASON_LABEL = {
  removed_multiple_nodes: '删除多个节点',
  added_many_nodes: '新增多个节点',
  bulk_reconnect: '大量调整连线',
  trigger_changed: '修改触发器',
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

function modelName(id, models) {
  if (!id) return t('自动选择');
  return models.find((item) => item.id === id)?.name || id;
}

function taskById(draft, id) {
  return (draft?.graph?.tasks || []).find((node) => node.id === id) || null;
}

function statusText(p) {
  if (p.phase === 'submitting') return t('正在生成计划…');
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
  return t('草稿 · 待确认 v{revision}', { revision: p.draft?.revision || 1 });
}

function readonlyExecutorText(node) {
  if (node?.kind === 'approval') return t('人工确认');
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

function nodeHasMenu(draft, node) {
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  if (['panel', 'loop', 'agent', 'review'].includes(node?.kind)) return true;
  if (canAddReview(tasks, node)) return true;
  return tasks.length > 1;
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

function renderNodeRow(node, draft, models, single, busy, selectedNodeId = '') {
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
  const kind = el('span', 'plan-node-kind');
  kind.title = t(KIND_LABEL[node.kind] || node.kind || '任务');
  kind.append(svgIcon(KIND_ICON[node.kind] || 'i-kind-agent'));
  kind.append(el('span', 'visually-hidden', t(KIND_LABEL[node.kind] || node.kind || '任务')));
  row.append(kind);
  const titleBtn = el('button', 'plan-node-title', node.title || node.id || '');
  titleBtn.type = 'button';
  titleBtn.dataset.action = 'select-node';
  titleBtn.dataset.nodeId = node.id || '';
  titleBtn.setAttribute('aria-pressed', String(Boolean(node.id && node.id === selectedNodeId)));
  row.append(titleBtn);

  const targets = executorTargets(node);
  const execWrap = el('span', 'plan-node-execs');
  if (!targets.length) {
    const readonly = readonlyExecutorText(node);
    if (readonly) execWrap.append(el('span', 'plan-node-readonly', readonly));
  }
  targets.forEach((target, index) => {
    if (target.kind === 'participant' && index > 0) execWrap.append(el('span', 'plan-exec-sep', '·'));
    const btn = el('button', 'plan-exec-btn', modelName(target.harnessId, models));
    btn.type = 'button';
    btn.dataset.action = 'pick-executor';
    btn.dataset.nodeId = node.id || '';
    btn.dataset.targetKind = target.kind;
    btn.dataset.targetIndex = String(index);
    btn.dataset.targetField = target.field || '';
    btn.setAttribute('aria-label', t('更换执行者：{name}', { name: modelName(target.harnessId, models) }));
    btn.title = t('更换执行者');
    btn.disabled = busy || node.kind === 'trigger';
    execWrap.append(btn);
  });
  row.append(execWrap);

  const metas = [];
  if (node.kind === 'panel') metas.push(t('{n} 轮', { n: node.params?.maxRounds || 2 }));
  if (node.kind === 'loop') metas.push(t('最多 {n} 轮', { n: node.params?.maxIterations || 1 }));
  if (node.reviewer) metas.push(t('复核 {name}', { name: modelName(node.reviewer, models) }));
  if (node.kind === 'trigger') {
    const triggerView = triggerNodeView(node);
    if (triggerView) metas.push(triggerView.summary);
  }
  if (metas.length) row.append(el('span', 'plan-node-meta', metas.join(' · ')));

  if (nodeHasMenu(draft, node)) {
    const menuBtn = el('button', 'icon-btn plan-node-menu', '⋯');
    menuBtn.type = 'button';
    menuBtn.dataset.action = 'node-menu';
    menuBtn.dataset.nodeId = node.id || '';
    menuBtn.setAttribute('aria-label', t('节点操作：{title}', { title: node.title || node.id || '' }));
    menuBtn.title = t('节点操作');
    menuBtn.disabled = busy || node.kind === 'trigger';
    row.append(menuBtn);
  }
  return row;
}

function renderPanel(panel, draft, models, busy) {
  if (!panel || !draft) return null;
  const pop = el('div', 'plan-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', t('计划编辑'));
  const head = el('div', 'plan-pop-head');
  const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
  cancel.type = 'button';
  cancel.dataset.action = 'close-panel';
  const addHead = (title) => {
    pop.setAttribute('aria-label', title);
    head.append(el('strong', 'plan-pop-title', title), cancel);
    pop.append(head);
  };
  const node = panel.nodeId ? taskById(draft, panel.nodeId) : null;

  if (panel.type === 'executor' && node) {
    addHead(t('选择执行者'));
    const targets = executorTargets(node);
    const target = targets[Number(panel.targetIndex) || 0];
    const list = el('div', 'plan-pop-list');
    for (const model of models) {
      const item = el('button', 'plan-pop-item', model.name);
      item.type = 'button';
      item.dataset.action = 'choose-executor';
      item.dataset.harnessId = model.id;
      const current = target?.harnessId === model.id;
      item.setAttribute('aria-pressed', current ? 'true' : 'false');
      if (current) item.classList.add('is-current');
      list.append(item);
    }
    if (!models.length) list.append(el('p', 'plan-note', t('没有可用模型')));
    pop.append(list);
    return pop;
  }
  if (panel.type === 'review') {
    const target = taskById(draft, panel.targetId);
    addHead(t('为「{title}」选择复核者', { title: target?.title || target?.id || '' }));
    const list = el('div', 'plan-pop-list');
    const candidates = models.filter((model) => model.id !== target?.assignedHarness);
    for (const model of candidates) {
      const item = el('button', 'plan-pop-item', model.name);
      item.type = 'button';
      item.dataset.action = 'choose-reviewer';
      item.dataset.harnessId = model.id;
      list.append(item);
    }
    if (!candidates.length) list.append(el('p', 'plan-note', t('没有与被复核任务独立的模型')));
    pop.append(list);
    return pop;
  }
  if (panel.type === 'params' && node) {
    addHead(t('调整参数'));
    const body = el('div', 'plan-pop-fields');
    const addSelect = (labelText, field, options) => {
      const label = el('label', 'plan-pop-field');
      label.append(el('span', null, labelText));
      const select = el('select');
      select.dataset.field = field;
      select.setAttribute('aria-label', labelText);
      for (const [value, text] of options) select.append(new Option(text, value));
      label.append(select);
      body.append(label);
      return select;
    };
    if (node.kind === 'panel' || node.kind === 'loop') {
      const current = Number(
        node.kind === 'panel' ? node.params?.maxRounds || 2 : node.params?.maxIterations || 1,
      );
      const options = [1, 2, 3, 4, 5].map((n) => [String(n), t('{n} 轮', { n })]);
      const rounds = addSelect(t('轮数'), 'rounds', options);
      rounds.value = String(current);
    }
    if (node.kind === 'panel') {
      const consensus = addSelect(
        t('共识策略'),
        'consensus',
        Object.keys(CONSENSUS_LABEL).map((key) => [key, t(CONSENSUS_LABEL[key])]),
      );
      consensus.value = node.params?.consensus?.strategy || 'all';
    }
    if (node.kind === 'agent') {
      const options = [['', t('无复核')]].concat(
        models
          .filter((m) => m.id !== node.assignedHarness || m.id === node.reviewer)
          .map((m) => [m.id, m.name]),
      );
      const reviewer = addSelect(t('复核者'), 'reviewer', options);
      reviewer.value = node.reviewer || '';
    }
    if (node.kind === 'review') {
      const current = Number(node.params?.maxRevisions ?? 1);
      const select = addSelect(
        t('最多修订'),
        'maxRevisions',
        [0, 1, 2, 3].map((n) => [String(n), String(n)]),
      );
      select.value = String(current);
      const reviewer = addSelect(t('复核者'), 'reviewerHarness', [
        ['', t('自动选择')],
        ...models.map((m) => [m.id, m.name]),
      ]);
      reviewer.value = node.params?.reviewerHarness || '';
    }
    if (!body.childElementCount) body.append(el('p', 'plan-note', t('此节点没有可调的基础参数')));
    pop.append(body);
    const actions = el('div', 'plan-pop-actions');
    const apply = el('button', 'btn btn-quiet btn-sm', t('应用'));
    apply.type = 'button';
    apply.dataset.action = 'apply-params';
    apply.disabled = busy || !body.querySelector('[data-field]');
    actions.append(apply);
    pop.append(actions);
    return pop;
  }
  if (panel.type === 'budget') {
    addHead(t('预算与策略'));
    const budget = draft.defaults?.budget || {};
    const limits = budget.limits || {};
    const body = el('div', 'plan-pop-fields');
    const addInput = (labelText, field, value, type = 'text') => {
      const label = el('label', 'plan-pop-field');
      label.append(el('span', null, labelText));
      const input = el('input');
      input.type = type;
      input.dataset.field = field;
      input.setAttribute('aria-label', labelText);
      if (value !== null && value !== undefined) input.value = String(value);
      label.append(input);
      body.append(label);
    };
    addInput(t('Token 上限'), 'maxTokens', limits.maxTokens, 'number');
    addInput(t('费用上限（USD）'), 'maxCostUsd', limits.maxCostUsd, 'number');
    const label = el('label', 'plan-pop-field');
    label.append(el('span', null, t('超限策略')));
    const select = el('select');
    select.dataset.field = 'policy';
    select.setAttribute('aria-label', t('超限策略'));
    for (const key of ['stop', 'ask', 'degrade']) select.append(new Option(t(POLICY_LABEL[key]), key));
    select.value = budget.policy || 'stop';
    label.append(select);
    body.append(label);
    pop.append(body);
    const actions = el('div', 'plan-pop-actions');
    const apply = el('button', 'btn btn-quiet btn-sm', t('应用'));
    apply.type = 'button';
    apply.dataset.action = 'apply-budget';
    apply.disabled = busy;
    actions.append(apply);
    pop.append(actions);
    return pop;
  }
  if (panel.type === 'add') {
    addHead(t('添加节点'));
    const list = el('div', 'plan-pop-list');
    const tasks = draft.graph?.tasks || [];
    const canPickReview = Boolean(pickReviewTarget(tasks, models));
    const hasTrigger = tasks.some((node) => node?.kind === 'trigger');
    for (const [action, label, disabled] of [
      ['add-task', '任务', false],
      ['add-review', '独立复核', !canPickReview],
      ['add-discussion', '讨论/圆桌', false],
      ['add-parallel', '并行组', false],
      ['add-trigger', '触发器', hasTrigger],
    ]) {
      const item = el('button', 'plan-pop-item', t(label));
      item.type = 'button';
      item.dataset.action = action;
      item.disabled = busy || disabled;
      list.append(item);
    }
    pop.append(list);
    return pop;
  }
  if (panel.type === 'node' && node) {
    addHead(t('节点操作'));
    const list = el('div', 'plan-pop-list');
    const addItem = (action, label, extra = {}) => {
      const item = el('button', 'plan-pop-item', t(label));
      item.type = 'button';
      item.dataset.action = action;
      item.dataset.nodeId = node.id;
      item.disabled = busy;
      if (extra.danger) item.classList.add('is-danger');
      list.append(item);
    };
    if (['panel', 'loop', 'agent', 'review'].includes(node.kind)) addItem('edit-params', '调整参数');
    if (canAddReview(draft.graph?.tasks || [], node)) addItem('add-review-for', '添加独立复核');
    if ((draft.graph?.tasks || []).length > 1) addItem('delete-node', '删除节点', { danger: true });
    pop.append(list);
    return pop;
  }
  if (panel.type === 'replan') {
    addHead(t('重新规划'));
    pop.append(el('p', 'plan-note', t('重新规划会按原需求替换当前计划，确定吗？')));
    const actions = el('div', 'plan-pop-actions');
    const confirm = el('button', 'btn btn-quiet btn-sm', t('确认重新规划'));
    confirm.type = 'button';
    confirm.dataset.action = 'confirm-replan';
    confirm.disabled = busy;
    actions.append(confirm);
    pop.append(actions);
    return pop;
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
  notice,
  abandonArmed,
  selectedNodeId = '',
  hideUndo = false,
  models,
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
    p.phase === 'submitting' || p.phase === 'confirming' || busy === true ? 'true' : 'false',
  );
  const frag = document.createDocumentFragment();
  const draft = p.draft || null;
  const head = el('div', 'plan-card-head');
  const badge = el('span', 'plan-badge', statusText(p));
  badge.dataset.status = p.phase === 'running' ? 'running' : draft?.status || p.phase || 'draft';
  head.append(badge);
  if (draft) {
    head.append(el('strong', 'plan-title', draft.title || (p.prompt || '').slice(0, 60) || t('计划')));
    head.append(el('span', 'plan-module', t(moduleText(draft))));
  }
  frag.append(head);

  if (p.phase === 'submitting') {
    frag.append(el('p', 'plan-note', t('正在生成计划…')));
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
  if (notice) {
    const ok = el('p', 'plan-notice', notice);
    ok.setAttribute('role', 'status');
    frag.append(ok);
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
    const tasks = Array.isArray(draft.graph?.tasks) ? draft.graph.tasks : [];
    const list = el('ol', `plan-nodes${tasks.length === 1 ? ' is-single' : ''}`);
    for (const node of tasks.slice(0, 8)) {
      list.append(renderNodeRow(node, draft, models, tasks.length === 1, busy, selectedNodeId));
    }
    frag.append(list);
    if (tasks.length > 8) frag.append(el('p', 'plan-note', t('还有 {n} 步', { n: tasks.length - 8 })));

    const est = draft.rationale?.estimates || p.plan?.estimates || {};
    const meta = el('div', 'plan-meta');
    if (est.minAgentCalls !== undefined || est.maxAgentCalls !== undefined) {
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
    const budget = draft.defaults?.budget;
    const budgetParts = budgetSummaryParts(budget);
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
      meta.append(
        el(
          'span',
          'plan-meta-item plan-warn',
          t('规划回退：{reason}', { reason: draft.planner.fallback.reason }),
        ),
      );
    }
    frag.append(meta);

    const rationale = draft.rationale;
    const planWarnings = Array.isArray(rationale?.warnings) ? rationale.warnings.slice(0, 8) : [];
    if (planWarnings.length) {
      const warningBox = el('div', 'plan-warnings-inline');
      warningBox.setAttribute('role', 'status');
      for (const warn of planWarnings) {
        warningBox.append(el('p', 'plan-warning-inline', `⚠ ${t(String(warn?.text || warn?.code || ''))}`));
      }
      frag.append(warningBox);
    }
    if (rationale?.summary || (rationale?.reasons || []).length) {
      const details = el('details', 'plan-rationale');
      details.append(el('summary', '', t('理由与说明')));
      if (rationale.summary) details.append(el('p', 'plan-reason', rationale.summary));
      for (const reason of (rationale.reasons || []).slice(0, 8)) {
        details.append(el('p', 'plan-reason', `· ${reason.text || reason.code}`));
      }
      frag.append(details);
    }
    const pop = renderPanel(panel, draft, models, busy);
    if (pop) frag.append(pop);
  }

  if (editable) {
    const actions = el('div', 'plan-actions');
    const primary = el(
      'button',
      'btn btn-primary plan-confirm',
      p.phase === 'confirming' ? t('正在启动…') : t('确认并运行'),
    );
    primary.type = 'button';
    primary.dataset.action = 'confirm-run';
    primary.setAttribute('aria-label', t('确认并运行'));
    primary.disabled = busy || p.phase === 'confirming';
    actions.append(primary);
    const addBtn = el('button', 'btn btn-quiet plan-btn', t('添加'));
    addBtn.type = 'button';
    addBtn.dataset.action = 'add-node';
    addBtn.setAttribute('aria-label', t('添加节点'));
    addBtn.disabled = busy;
    const budgetBtn = el('button', 'btn btn-quiet plan-btn', t('预算'));
    budgetBtn.type = 'button';
    budgetBtn.dataset.action = 'edit-budget';
    budgetBtn.disabled = busy;
    actions.append(addBtn, budgetBtn);
    if ((draft?.revision || 1) > 1 && !hideUndo) {
      const undo = el('button', 'btn btn-quiet plan-btn', t('撤销'));
      undo.type = 'button';
      undo.dataset.action = 'undo-draft';
      undo.disabled = busy;
      actions.append(undo);
    }
    const replan = el('button', 'btn btn-quiet plan-btn', t('重新规划'));
    replan.type = 'button';
    replan.dataset.action = 'replan';
    replan.disabled = busy;
    actions.append(replan);
    if (!abandonArmed) {
      const abandon = el('button', 'btn btn-quiet plan-abandon', t('放弃'));
      abandon.type = 'button';
      abandon.dataset.action = 'abandon';
      abandon.disabled = busy || p.phase === 'confirming';
      actions.append(abandon);
    } else {
      actions.append(el('span', 'plan-confirm-inline', t('放弃这份计划？')));
      const yes = el('button', 'btn btn-quiet plan-abandon-yes', t('放弃计划'));
      yes.type = 'button';
      yes.dataset.action = 'abandon-confirm';
      yes.disabled = busy;
      const cancel = el('button', 'btn btn-quiet plan-abandon-cancel', t('继续编辑'));
      cancel.type = 'button';
      cancel.dataset.action = 'abandon-cancel';
      cancel.disabled = busy;
      actions.append(yes, cancel);
    }
    frag.append(actions);
    frag.append(el('p', 'plan-hint', t('确认之前不会运行')));
  }
  box.replaceChildren(frag);
}
