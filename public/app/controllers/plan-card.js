/* eslint-disable complexity, max-lines-per-function -- 计划卡控制器：发送/内联编辑/确认运行状态机集中一处。 */
/* iColink · 极简计划卡（Phase F1）
   发送需求 → POST /api/threads（或 threads/:id/turns）→ 展示草稿计划卡，右栏同步草稿图；
   手动编辑走 apply-patch 结构化 ops / undo / replan；唯一主按钮「确认并运行」调用
   POST /api/drafts/:id/run {confirmedRevision, confirm:true}。本模块绝不自动调用 /run。 */

import { t } from '../../i18n.js';
import { localizeApiError } from '../../error-i18n.js';
import {
  availableModels,
  executorTargets,
  executorOp,
  removeNodeOp,
  roundsOp,
  consensusOp,
  reviewerOp,
  budgetOp,
  addTaskOp,
  addDiscussionOp,
  addParallelOp,
  addReviewOp,
  addTriggerOp,
  canAddReview,
  pickReviewTarget,
} from '../plan-card-model.js';
import { renderPlanCard, isEditablePlan } from './plan-card-view.js';
import { createChatEdit } from './chat-edit.js';
import { createDraftStream } from './draft-stream.js';

export function createPlanCardController(ctx) {
  const { state, ui, request, notify, errorText } = ctx;
  let busy = false;
  let abandonArmed = false;
  let panel = null;
  let pendingRisk = null;
  let notice = '';
  let selectedNodeId = '';
  let chatEdit = null;
  const draftStream = createDraftStream({
    getToken: () => state.token,
    onEvent: (event) => {
      void handleDraftEvent(event);
    },
  });

  function watchDraftStream(p) {
    const threadId = p?.threadId || p?.draft?.threadId || '';
    if (!p?.draft?.id || !threadId || ['abandoned', 'error', 'submitting'].includes(p.phase)) {
      draftStream.stop();
      return;
    }
    draftStream.watch(threadId);
  }

  function plan() {
    return state.draftPlan && typeof state.draftPlan === 'object' ? state.draftPlan : null;
  }

  function modelsFor(draft) {
    return availableModels(draft, state.harnesses || []);
  }

  function taskById(draft, id) {
    return (draft?.graph?.tasks || []).find((node) => node.id === id) || null;
  }

  function render() {
    const p = plan();
    renderPlanCard({
      box: ui.planCard,
      p,
      editable: isEditablePlan(p),
      busy,
      panel,
      pendingRisk,
      notice,
      abandonArmed,
      selectedNodeId,
      hideUndo: p?.draft ? chatEdit?.planCardHasUndo?.(p.draft) === true : false,
      models: p?.draft ? modelsFor(p.draft) : [],
    });
    chatEdit?.render?.();
  }

  function focusPanel() {
    const box = ui.planCard;
    if (!box) return;
    const target =
      box.querySelector('.plan-pop .plan-pop-list button:not([disabled])') ||
      box.querySelector('.plan-pop .plan-pop-fields select, .plan-pop .plan-pop-fields input') ||
      box.querySelector('.plan-pop button:not([disabled])');
    target?.focus?.();
  }

  function openPanel(next) {
    panel = next;
    render();
    focusPanel();
  }

  function applyDraftResponse(p, data) {
    if (data?.draft) p.draft = data.draft;
    if (data?.graphView) p.graphView = data.graphView;
    if (data?.plan) p.plan = { ...(p.plan || {}), ...data.plan };
    if (data?.validation) p.validation = data.validation;
  }

  /* ── F2：选中上下文 / 统一草稿响应 / 差异卡与右栏编辑器桥接 ─ */

  function setSelectedNode(nodeId, { source = '' } = {}) {
    const p = plan();
    const tasks = Array.isArray(p?.draft?.graph?.tasks) ? p.draft.graph.tasks : [];
    const next = nodeId && tasks.some((node) => node.id === nodeId) ? nodeId : '';
    const changed = next !== selectedNodeId;
    selectedNodeId = next;
    state.draftSelectedNodeId = next;
    if (source !== 'graph') ctx.onDraftSelection?.(next);
    if (changed || source !== 'graph') {
      chatEdit?.render?.();
      render();
      ctx.refreshComposer?.();
    }
  }

  function clearSelectedNode() {
    setSelectedNode('', { source: 'other' });
  }

  function getSelectedNodeId() {
    return selectedNodeId;
  }

  function adoptDraftData(data, { noticeText = '', newDraft = false } = {}) {
    const p = plan();
    if (!p) return;
    const previousDraftId = p.draft?.id || '';
    if (data?.draft) p.draft = data.draft;
    if (data?.graphView) p.graphView = data.graphView;
    if (data?.plan) p.plan = { ...(p.plan || {}), ...data.plan };
    if (data?.validation) p.validation = data.validation;
    if (data?.threadId) p.threadId = data.threadId;
    if (data?.thread?.id) p.threadId = data.thread.id;
    if (data?.turn?.id) p.turnId = data.turn.id;
    if (data?.draft?.id && newDraft) {
      p.phase = 'draft_ready';
      p.error = '';
      p.errorProblems = [];
    }
    if (noticeText) {
      notice = noticeText;
      p.error = '';
      p.errorProblems = [];
    } else if (data?.draft) {
      notice = '';
      p.error = '';
      p.errorProblems = [];
    }
    const tasks = Array.isArray(p.draft?.graph?.tasks) ? p.draft.graph.tasks : [];
    if (selectedNodeId && !tasks.some((node) => node.id === selectedNodeId)) {
      selectedNodeId = '';
      state.draftSelectedNodeId = '';
      ctx.onDraftSelection?.('');
    }
    panel = null;
    pendingRisk = null;
    abandonArmed = false;
    if (previousDraftId && p.draft?.id && previousDraftId !== p.draft.id) {
      chatEdit?.clearForDraft?.(p.draft.id);
    }
    ctx.onDraftUpdated?.(p);
    watchDraftStream(p);
    render();
    ctx.refreshComposer?.();
  }

  async function handleDraftEvent(event) {
    if (!event || event.v !== 2) return false;
    const type = String(event.type || '');
    if (!['draft.updated', 'draft.patch_applied', 'draft.confirmed', 'draft.created'].includes(type)) {
      return false;
    }
    const p = plan();
    if (!p?.draft?.id) return false;
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
    const eventDraftId = payload.draftId || event.draftId || payload.draft?.id || '';
    if (eventDraftId && eventDraftId !== p.draft.id) return false;
    if (!ctx.shouldAdoptDraftEvents?.()) return false;
    const rev = Number(payload.revision || payload.draft?.revision || 0);
    if (rev && rev <= Number(p.draft.revision || 0)) return false;
    const expectedId = p.draft.id;
    try {
      const fresh = await request(`/api/drafts/${encodeURIComponent(expectedId)}`, { method: 'GET' });
      if (
        fresh?.draft &&
        plan() === p &&
        p.draft?.id === expectedId &&
        fresh.draft.id === expectedId &&
        Number(fresh.draft.revision || 0) > Number(p.draft.revision || 0)
      ) {
        adoptDraftData(fresh, {
          noticeText: t('已更新到 v{revision}，需重新确认并运行', {
            revision: fresh.draft.revision,
          }),
        });
      }
    } catch {
      /* 背景刷新失败保留当前状态 */
    }
    return true;
  }

  async function refreshStale(p, error) {
    p.error = errorText(error);
    if (!p.draft?.id) return;
    const expectedId = p.draft.id;
    try {
      const fresh = await request(`/api/drafts/${encodeURIComponent(expectedId)}`, { method: 'GET' });
      if (fresh?.draft && plan() === p && p.draft?.id === expectedId && fresh.draft.id === expectedId) {
        p.draft = fresh.draft;
        p.graphView = fresh.graphView;
        p.error = t('计划已更新到 v{revision}，请重新确认。', { revision: fresh.draft.revision });
        ctx.onDraftUpdated?.(p);
      }
    } catch {
      /* 保留原错误提示 */
    }
  }

  function setErrorProblems(p, error) {
    p.errorProblems = Array.isArray(error?.problems)
      ? error.problems
          .map((item) => {
            if (typeof item === 'string') return item;
            const message = item?.message || '';
            return item?.code ? localizeApiError(item.code, message) : message;
          })
          .filter(Boolean)
      : [];
  }

  /* ── 编辑动作（全部走后端 Draft API） ───────────────────── */

  async function applyOps(ops, { riskAck = false } = {}) {
    const p = plan();
    if (!p?.draft || busy || !Array.isArray(ops) || !ops.length) return false;
    busy = true;
    p.error = '';
    p.errorProblems = [];
    notice = '';
    if (!riskAck) pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/apply-patch`, {
        method: 'POST',
        body: {
          baseRevision: p.draft.revision,
          ops,
          mode: 'apply',
          ...(riskAck ? { riskAck: true } : {}),
        },
        timeout: 60_000,
      });
      if (plan() !== p) return false;
      applyDraftResponse(p, data);
      notice = t('已更新到 v{revision}，需重新确认并运行', { revision: p.draft.revision });
      panel = null;
      pendingRisk = null;
      abandonArmed = false;
      ctx.onDraftUpdated?.(p);
      return true;
    } catch (error) {
      if (plan() !== p) return false;
      const code = error?.code;
      if (
        code === 'patch_confirm_required' &&
        (error?.impact?.requiresRiskAck === true || error?.impact?.risk === 'high')
      ) {
        pendingRisk = { ops, impact: error.impact };
        p.error = '';
        panel = null;
        return false;
      }
      if (code === 'draft_stale') {
        panel = null;
        await refreshStale(p, error);
        return false;
      }
      p.error = errorText(error);
      setErrorProblems(p, error);
      panel = null;
      return false;
    } finally {
      busy = false;
      if (plan() === p) render();
    }
  }

  async function undoDraft() {
    const p = plan();
    if (!p?.draft || busy || (p.draft.revision || 1) <= 1) return;
    busy = true;
    p.error = '';
    p.errorProblems = [];
    notice = '';
    pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/undo`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision },
      });
      if (plan() !== p) return;
      applyDraftResponse(p, data);
      notice = t('已撤销到 v{revision}，需重新确认并运行', { revision: p.draft.revision });
      panel = null;
      chatEdit?.syncAfterExternalUpdate?.();
      ctx.onDraftUpdated?.(p);
    } catch (error) {
      if (plan() !== p) return;
      if (error?.code === 'draft_stale') await refreshStale(p, error);
      else p.error = errorText(error);
    } finally {
      busy = false;
      if (plan() === p) render();
    }
  }

  async function replanApply() {
    const p = plan();
    if (!p?.draft || busy) return;
    busy = true;
    p.error = '';
    p.errorProblems = [];
    notice = '';
    pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/replan`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision, mode: 'apply' },
        timeout: 120_000,
      });
      if (plan() !== p) return;
      applyDraftResponse(p, data);
      notice = t('已重新规划到 v{revision}，需重新确认并运行', { revision: p.draft.revision });
      panel = null;
      chatEdit?.syncAfterExternalUpdate?.();
      ctx.onDraftUpdated?.(p);
    } catch (error) {
      if (plan() !== p) return;
      if (error?.code === 'draft_stale') await refreshStale(p, error);
      else {
        p.error = errorText(error);
        setErrorProblems(p, error);
        panel = null;
      }
    } finally {
      busy = false;
      if (plan() === p) render();
    }
  }

  /* ── 表单动作 ───────────────────────────────────────────── */

  function readField(name) {
    return ui.planCard?.querySelector(`.plan-pop [data-field="${name}"]`)?.value ?? '';
  }

  function handleApplyParams() {
    const p = plan();
    const draft = p?.draft;
    const node = panel?.nodeId ? taskById(draft, panel.nodeId) : null;
    if (!node) return;
    const ops = [];
    if (node.kind === 'panel' || node.kind === 'loop') {
      const op = roundsOp(node, readField('rounds'));
      if (op) ops.push(op);
    }
    if (node.kind === 'panel') {
      const op = consensusOp(node, readField('consensus'));
      if (op) ops.push(op);
    }
    if (node.kind === 'agent') {
      const current = node.reviewer || '';
      const next = readField('reviewer');
      if (next !== current) {
        const op = reviewerOp(node, next);
        if (op) ops.push(op);
      }
    }
    if (node.kind === 'review') {
      const rounds = Number(readField('maxRevisions'));
      if (
        Number.isInteger(rounds) &&
        rounds >= 0 &&
        rounds <= 3 &&
        rounds !== Number(node.params?.maxRevisions ?? 1)
      ) {
        ops.push({ op: 'updateNode', id: node.id, patch: { params: { maxRevisions: rounds } } });
      }
      const currentReviewer = node.params?.reviewerHarness || '';
      const nextReviewer = readField('reviewerHarness');
      if (nextReviewer && nextReviewer !== currentReviewer) {
        ops.push({ op: 'updateNode', id: node.id, patch: { params: { reviewerHarness: nextReviewer } } });
      }
    }
    if (!ops.length) {
      panel = null;
      render();
      return;
    }
    void applyOps(ops);
  }

  function handleApplyBudget() {
    const p = plan();
    const draft = p?.draft;
    if (!draft) return;
    const maxTokensRaw = String(readField('maxTokens') ?? '').trim();
    const maxCostRaw = String(readField('maxCostUsd') ?? '').trim();
    const tokens = maxTokensRaw === '' ? null : Number(maxTokensRaw);
    const cost = maxCostRaw === '' ? null : Number(maxCostRaw);
    if (
      (tokens !== null && (!Number.isFinite(tokens) || tokens <= 0)) ||
      (cost !== null && (!Number.isFinite(cost) || cost <= 0))
    ) {
      p.error = t('预算必须是大于 0 的数字');
      p.errorProblems = [];
      render();
      return;
    }
    const op = budgetOp(draft, {
      maxTokens: tokens,
      maxCostUsd: cost,
      policy: readField('policy'),
    });
    if (!op) {
      panel = null;
      render();
      return;
    }
    void applyOps([op]);
  }

  async function handleAction(action, btn) {
    const p = plan();
    const draft = p?.draft;
    if (!p || !draft) return;
    const models = modelsFor(draft);
    if (action === 'select-node') {
      return setSelectedNode(btn.dataset.nodeId || '', { source: 'card' });
    }
    if (action === 'confirm-run') return confirmAndRun();
    if (action === 'abandon') {
      abandonArmed = true;
      return render();
    }
    if (action === 'abandon-cancel') {
      abandonArmed = false;
      return render();
    }
    if (action === 'abandon-confirm') return abandonPlan();
    if (action === 'close-panel') {
      panel = null;
      return render();
    }
    if (action === 'risk-cancel') {
      pendingRisk = null;
      return render();
    }
    if (action === 'risk-ack') {
      if (!pendingRisk) return;
      const ops = pendingRisk.ops;
      pendingRisk = null;
      return applyOps(ops, { riskAck: true });
    }
    if (action === 'pick-executor') {
      return openPanel({
        type: 'executor',
        nodeId: btn.dataset.nodeId,
        targetIndex: btn.dataset.targetIndex || '0',
        targetKind: btn.dataset.targetKind || '',
        targetField: btn.dataset.targetField || '',
      });
    }
    if (action === 'choose-executor') {
      const node = taskById(draft, panel?.nodeId);
      const target = executorTargets(node)[Number(panel?.targetIndex) || 0];
      const op = executorOp(node, target, btn.dataset.harnessId);
      if (!op) {
        panel = null;
        return render();
      }
      return applyOps([op]);
    }
    if (action === 'node-menu') return openPanel({ type: 'node', nodeId: btn.dataset.nodeId });
    if (action === 'edit-params') return openPanel({ type: 'params', nodeId: btn.dataset.nodeId });
    if (action === 'add-review-for') {
      const node = taskById(draft, btn.dataset.nodeId);
      if (node && canAddReview(draft.graph?.tasks || [], node)) {
        return openPanel({ type: 'review', targetId: node.id });
      }
      return undefined;
    }
    if (action === 'choose-reviewer') {
      const target = taskById(draft, panel?.targetId);
      const op = addReviewOp(target, btn.dataset.harnessId);
      if (!op) {
        panel = null;
        return render();
      }
      return applyOps([op]);
    }
    if (action === 'delete-node') {
      const op = removeNodeOp(taskById(draft, btn.dataset.nodeId));
      if (!op) return undefined;
      return applyOps([op]);
    }
    if (action === 'apply-params') return handleApplyParams();
    if (action === 'edit-budget') return openPanel({ type: 'budget' });
    if (action === 'apply-budget') return handleApplyBudget();
    if (action === 'add-node') return openPanel({ type: 'add' });
    if (action === 'add-task') {
      const op = addTaskOp(draft, models);
      if (!op) {
        p.error = t('没有可用模型');
        panel = null;
        return render();
      }
      op.node.title = t('新任务');
      op.node.description = t('补充任务');
      return applyOps([op]);
    }
    if (action === 'add-review') {
      const target = pickReviewTarget(draft.graph?.tasks || [], models);
      if (!target || !canAddReview(draft.graph?.tasks || [], target)) {
        p.error = t('暂无可添加独立复核的任务节点');
        panel = null;
        return render();
      }
      return openPanel({ type: 'review', targetId: target.id });
    }
    if (action === 'add-discussion') {
      const op = addDiscussionOp(draft, models);
      if (!op) {
        p.error = t('至少需要两个可用模型');
        panel = null;
        return render();
      }
      op.title = t('讨论/圆桌');
      return applyOps([op]);
    }
    if (action === 'add-parallel') {
      const op = addParallelOp(draft, models);
      if (!op) {
        p.error = t('至少需要两个可用模型');
        panel = null;
        return render();
      }
      op.title = t('并行组');
      return applyOps([op]);
    }
    if (action === 'add-trigger') {
      if ((draft.graph?.tasks || []).some((node) => node.kind === 'trigger')) {
        p.error = t('每份草稿最多一个 trigger 节点');
        panel = null;
        return render();
      }
      return applyOps([addTriggerOp()]);
    }
    if (action === 'undo-draft') return undoDraft();
    if (action === 'replan') return openPanel({ type: 'replan' });
    if (action === 'confirm-replan') return replanApply();
    return undefined;
  }

  function bind() {
    const box = ui.planCard;
    box?.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
      if (!btn || btn.disabled) {
        const row = event.target instanceof Element ? event.target.closest('.plan-node') : null;
        if (
          row &&
          !(event.target instanceof Element && event.target.closest('button, select, input, textarea, a'))
        ) {
          setSelectedNode(row.dataset.nodeId || '', { source: 'card' });
        }
        return;
      }
      event.stopPropagation();
      void handleAction(btn.dataset.action, btn);
    });
    box?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && (panel || pendingRisk || abandonArmed)) {
        event.preventDefault();
        event.stopPropagation();
        panel = null;
        pendingRisk = null;
        abandonArmed = false;
        render();
        return;
      }
      if (
        event.key === 'Enter' &&
        event.target instanceof Element &&
        event.target.matches('.plan-pop input')
      ) {
        event.preventDefault();
        if (panel?.type === 'budget') handleApplyBudget();
        return;
      }
      if (
        (event.key === 'Enter' || event.key === ' ') &&
        event.target instanceof Element &&
        event.target.matches('.plan-node') &&
        !event.target.closest('button')
      ) {
        event.preventDefault();
        setSelectedNode(event.target.dataset.nodeId || '', { source: 'card' });
      }
    });
    document.addEventListener('click', (event) => {
      if (!panel && !pendingRisk) return;
      if (ui.planCard?.contains(event.target)) return;
      panel = null;
      pendingRisk = null;
      render();
    });
    render();
  }

  /* ── 发送 / 确认运行 / 放弃 ─────────────────────────────── */

  async function sendDraftPrompt(input) {
    if (busy) return false;
    draftStream.stop();
    // 已有草稿时重新发送：旧草稿图不能继续挂在右栏冒充当前草稿。
    if (state.draftPlan?.draft?.id) {
      ctx.onDraftCleared?.();
      if (ui.planCard) ui.planCard.removeAttribute('aria-busy');
    }
    chatEdit?.clearAll?.();
    selectedNodeId = '';
    state.draftSelectedNodeId = '';
    const p = {
      phase: 'submitting',
      prompt: input.prompt,
      draft: null,
      graphView: null,
      plan: null,
      error: '',
    };
    state.draftPlan = p;
    abandonArmed = false;
    panel = null;
    pendingRisk = null;
    notice = '';
    render();
    const materialPayload = Array.isArray(input.materials) ? input.materials : [];
    const body = {
      prompt: input.prompt,
      harnessIds: Array.isArray(input.harnessIds) ? input.harnessIds : [],
      ...(materialPayload.length ? { materials: materialPayload } : {}),
      cwd: input.cwd || '',
      workspace: input.workspace || '',
      projectId: input.projectId || '',
    };
    const previous = input.previous || null;
    const endpoint = previous
      ? `/api/threads/${encodeURIComponent(previous.threadId || previous.id)}/turns`
      : '/api/threads';
    try {
      const data = await request(endpoint, { method: 'POST', body, timeout: 120_000 });
      const current = state.draftPlan === p ? p : null;
      if (!current) return false;
      current.phase = 'draft_ready';
      current.threadId = data.thread?.id || data.threadId || '';
      current.turnId = data.turn?.id || '';
      current.draft = data.draft;
      current.graphView = data.graphView;
      current.plan = data.plan;
      current.error = '';
      render();
      ctx.onDraftReady?.(current);
      ctx.onDraftUpdated?.(current);
      watchDraftStream(current);
      ctx.refreshComposer?.();
      return true;
    } catch (error) {
      if (state.draftPlan === p) {
        p.phase = 'error';
        p.error = errorText(error);
        render();
        notify(errorText(error), 'error');
      }
      return false;
    }
  }

  async function confirmAndRun() {
    const p = plan();
    if (!p?.draft || busy) return null;
    busy = true;
    p.phase = 'confirming';
    p.error = '';
    p.errorProblems = [];
    notice = '';
    panel = null;
    pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/run`, {
        method: 'POST',
        body: { confirmedRevision: p.draft.revision, confirm: true },
        timeout: 120_000,
      });
      p.phase = 'running';
      p.run = data.run;
      p.draft = data.draft || p.draft;
      p.threadId = data.thread?.id || p.threadId;
      p.lastConfirmation = data.confirmation || null;
      selectedNodeId = '';
      state.draftSelectedNodeId = '';
      ctx.onDraftSelection?.('');
      draftStream.stop();
      ctx.refreshComposer?.();
      ctx.onRunStarted?.(data, p);
      return data;
    } catch (error) {
      // 失败内联显示，不切 Run，不自动重试。
      if (error?.code === 'draft_stale') {
        await refreshStale(p, error);
      } else {
        p.error = errorText(error);
        setErrorProblems(p, error);
      }
      p.phase = 'draft_ready';
      return null;
    } finally {
      busy = false;
      render();
    }
  }

  async function abandonPlan() {
    const p = plan();
    if (!p?.draft || busy) return;
    busy = true;
    render();
    try {
      await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/abandon`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision },
      });
      p.phase = 'abandoned';
      p.error = '';
      panel = null;
      pendingRisk = null;
      draftStream.stop();
      ctx.onDraftAbandoned?.(p);
    } catch (error) {
      if (error?.code === 'draft_stale') {
        await refreshStale(p, error);
      } else {
        p.error = errorText(error);
      }
      panel = null;
      pendingRisk = null;
      notify(p.error, 'error');
    } finally {
      busy = false;
      abandonArmed = false;
      render();
    }
  }

  function markRunEnded(run) {
    const p = plan();
    if (!p || !p.run || !run) return;
    if (String(run.id) !== String(p.run.id)) return;
    p.run = run;
    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state || ''))) {
      p.phase = 'ended';
      render();
    }
  }

  function clear() {
    state.draftPlan = null;
    abandonArmed = false;
    panel = null;
    pendingRisk = null;
    notice = '';
    selectedNodeId = '';
    state.draftSelectedNodeId = '';
    chatEdit?.clearAll?.();
    draftStream.stop();
    render();
    ctx.refreshComposer?.();
    ctx.onDraftCleared?.();
  }

  chatEdit = createChatEdit({
    state,
    ui,
    request,
    notify,
    errorText,
    getPlan: plan,
    getDraft: () => plan()?.draft || null,
    getModels: (draft) => modelsFor(draft),
    getSelectedNodeId,
    setSelectedNode,
    adoptDraftData,
    setComposerText:
      ctx.setComposerText ||
      ((text) => {
        if (ui.prompt) {
          ui.prompt.value = text;
          ui.prompt.dispatchEvent(new Event('input', { bubbles: true }));
          ui.prompt.focus?.();
        }
        ctx.refreshComposer?.();
      }),
  });
  chatEdit.bind();

  return {
    sendDraftPrompt,
    confirmAndRun,
    abandonPlan,
    markRunEnded,
    clear,
    render,
    bind,
    getPlan: plan,
    getSelectedNodeId,
    setSelectedNode,
    clearSelectedNode,
    adoptDraftData,
    handleDraftEvent,
    handleComposerInput: (text) => chatEdit.handleComposerInput(text),
    planCardShowsUndo: () => (plan()?.draft ? chatEdit.planCardHasUndo(plan().draft) : true),
  };
}
