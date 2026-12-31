/* eslint-disable complexity, max-lines, max-lines-per-function -- 计划卡控制器：发送/内联编辑/确认运行状态机集中一处。 */
/* iColink · 极简计划卡（Phase F1）
   发送需求 → POST /api/threads（或 threads/:id/turns）→ 展示草稿计划卡，右栏同步草稿图；
   手动编辑走 apply-patch 结构化 ops / undo / replan；唯一主按钮「确认并运行」调用
   POST /api/drafts/:id/run {confirmedRevision, confirm:true}。本模块绝不自动调用 /run。 */

import { t } from '../../i18n.js';
import { harnessDisplayName } from '../format.js';
import { localizeApiError } from '../../error-i18n.js';
import {
  availableModels,
  executorTargets,
  executorOp,
  removeNodeOp,
  roundsOp,
  consensusOp,
  budgetOp,
  addTaskOp,
  addAskUserOp,
  askUserEditPatch,
  addDiscussionOp,
  addParallelOp,
  addReviewOp,
  addTriggerOp,
  canAddReview,
  pickReviewTarget,
} from '../plan-card-model.js';
import { buildDraftAutomationPayload, emptyAutomationForm } from '../automation-model.js';
import { renderPlanCard, isEditablePlan } from './plan-card-view.js';
import { createChatEdit } from './chat-edit.js';
import { createDraftStream } from './draft-stream.js';

const ASK_ERROR_TEXT = {
  question_required: '请填写问题',
  too_few: '选项需要 2–6 个，或留空只让用户输入',
  too_many: '选项最多 6 个',
  options_range: '选项需要 2–6 个，或留空只让用户输入',
  duplicate: '选项文字不能重复',
  no_answer_channel: '至少保留选项或允许补充文字',
  limit_exceeded: '每份计划最多 3 个「向你提问」节点',
};

export function createPlanCardController(ctx) {
  const { state, ui, request, notify, errorText } = ctx;
  let busy = false;
  let abandonArmed = false;
  let panel = null;
  let pendingRisk = null;
  let selectedNodeId = '';
  let editingNodeId = '';
  let nodeEditDraft = {};
  let inlineWarn = '';
  let inlineDiscardArmed = false;
  let notifiedInlineNode = '';
  let deleteArmed = false;
  let moreOpen = false;
  let addOpen = false;
  let automationForm = null;
  let askForm = null;
  let automationNote = '';
  let chatEdit = null;
  let sendAbort = null;
  let expandedDesc = new Set();
  const cancelPlanning = () => {
    if (!sendAbort) return false;
    sendAbort.abort();
    return true;
  };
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

  function harnessNamesFor() {
    const names = {};
    const list = Array.isArray(state.harnesses) ? state.harnesses : [];
    for (const item of list) {
      if (item && item.id) names[item.id] = harnessDisplayName(item.id, list);
    }
    for (const id of ['workbuddy', 'dsh']) {
      if (!names[id]) names[id] = harnessDisplayName(id, list);
    }
    return names;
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
      abandonArmed,
      selectedNodeId,
      editingNodeId,
      nodeEditDraft,
      inlineWarn,
      inlineDiscardArmed,
      deleteArmed,
      moreOpen,
      addOpen,
      automationForm,
      askForm,
      automationNote,
      hideUndo: p?.draft ? chatEdit?.planCardHasUndo?.(p.draft) === true : false,
      models: p?.draft ? modelsFor(p.draft) : [],
      harnessNames: harnessNamesFor(),
      expandedDesc,
    });
    chatEdit?.render?.();
    if (ctx.onInlineEditChange && notifiedInlineNode !== editingNodeId) {
      notifiedInlineNode = editingNodeId;
      ctx.onInlineEditChange(editingNodeId);
    }
  }

  function focusPanel() {
    const box = ui.planCard;
    if (!box) return;
    const target =
      box.querySelector('.plan-more-menu button:not([disabled])') ||
      box.querySelector('.plan-add-choices button:not([disabled])') ||
      box.querySelector(
        '.plan-inline-panel input:not([disabled]), .plan-inline-panel select:not([disabled]), .plan-inline-panel textarea:not([disabled])',
      ) ||
      box.querySelector('.plan-inline-panel button:not([disabled])') ||
      box.querySelector(
        '.plan-node-editor input:not([disabled]), .plan-node-editor textarea:not([disabled])',
      );
    target?.focus?.();
  }

  function closeTransient() {
    panel = null;
    automationForm = null;
    askForm = null;
    editingNodeId = '';
    nodeEditDraft = {};
    inlineWarn = '';
    inlineDiscardArmed = false;
    deleteArmed = false;
    moreOpen = false;
    addOpen = false;
  }

  function inlineDraftDirty(node) {
    if (!editingNodeId || !node) return false;
    const draft = nodeEditDraft || {};
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeTitle') &&
      String(draft.nodeTitle || '').trim() !== String(node.title || '')
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeDesc') &&
      String(draft.nodeDesc || '').trim() !== String(node.description || '')
    ) {
      return true;
    }
    const currentRounds = String(
      node.kind === 'panel' ? node.params?.maxRounds || 2 : node.params?.maxIterations || 1,
    );
    if (Object.prototype.hasOwnProperty.call(draft, 'rounds') && String(draft.rounds) !== currentRounds) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'consensus') &&
      String(draft.consensus) !== String(node.params?.consensus?.strategy || 'all')
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'maxRevisions') &&
      String(draft.maxRevisions) !== String(Number(node.params?.maxRevisions ?? 1))
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'reviewerHarness') &&
      String(draft.reviewerHarness || '') !== String(node.params?.reviewerHarness || '')
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeQuestion') &&
      String(draft.nodeQuestion || '').trim() !== String(node.question || '')
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeOptionsText') &&
      String(draft.nodeOptionsText || '') !== (node.options || []).map((item) => item.label).join('\n')
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeAllowMultiple') &&
      String(draft.nodeAllowMultiple) !== String(node.allowMultiple === true)
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(draft, 'nodeAllowFreeText') &&
      String(draft.nodeAllowFreeText) !== String(node.allowFreeText !== false)
    ) {
      return true;
    }
    return false;
  }

  /** 行内有未应用修改时阻止静默离开，改用内联确认/提示。 */
  function blockInlineLeave() {
    const p = plan();
    if (!editingNodeId || !inlineDraftDirty(taskById(p?.draft, editingNodeId))) return false;
    inlineWarn = t('当前节点有未应用的修改，请先应用或取消。');
    inlineDiscardArmed = true;
    render();
    focusPanel();
    return true;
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
    if (changed && ctx.hasUnsavedRightEdit?.()) {
      ctx.warnUnsavedRightEdit?.();
      return;
    }
    if (changed && editingNodeId && editingNodeId !== next && blockInlineLeave()) {
      return;
    }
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

  function closeInlineEditFor(nodeId, { transfer = false } = {}) {
    if (!nodeId || editingNodeId !== nodeId) return false;
    const draftCopy = transfer ? { ...nodeEditDraft } : null;
    editingNodeId = '';
    nodeEditDraft = {};
    inlineWarn = '';
    inlineDiscardArmed = false;
    deleteArmed = false;
    panel = null;
    automationForm = null;
    moreOpen = false;
    addOpen = false;
    render();
    return draftCopy || true;
  }

  function getSelectedNodeId() {
    return selectedNodeId;
  }

  function adoptDraftData(data, { newDraft = false } = {}) {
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
    if (data?.draft) {
      automationNote = '';
      p.error = '';
      p.errorProblems = [];
    }
    const tasks = Array.isArray(p.draft?.graph?.tasks) ? p.draft.graph.tasks : [];
    if (selectedNodeId && !tasks.some((node) => node.id === selectedNodeId)) {
      selectedNodeId = '';
      state.draftSelectedNodeId = '';
      ctx.onDraftSelection?.('');
    }
    if (editingNodeId && !tasks.some((node) => node.id === editingNodeId)) editingNodeId = '';
    closeTransient();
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
        adoptDraftData(fresh);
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
        p.error = t('计划已有更新，请重新确认后再运行。');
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
    automationNote = '';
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
      closeTransient();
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
        automationForm = null;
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
    automationNote = '';
    pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/undo`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision },
      });
      if (plan() !== p) return;
      applyDraftResponse(p, data);
      closeTransient();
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

  async function clearFullAccess() {
    const p = plan();
    if (!p?.draft || busy) return;
    busy = true;
    p.error = '';
    p.errorProblems = [];
    automationNote = '';
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}`, {
        method: 'PATCH',
        body: { baseRevision: p.draft.revision, permissions: { fullAccess: false } },
      });
      if (plan() !== p) return;
      applyDraftResponse(p, data);
      closeTransient();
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
    automationNote = '';
    pendingRisk = null;
    render();
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/replan`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision, mode: 'apply' },
        timeout: 300_000,
      });
      if (plan() !== p) return;
      applyDraftResponse(p, data);
      closeTransient();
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
    return ui.planCard?.querySelector(`.plan-budget [data-field="${name}"]`)?.value ?? '';
  }

  function readNodeField(name) {
    return ui.planCard?.querySelector(`.plan-node-editor [data-field="${name}"]`)?.value ?? '';
  }

  function handleApplyNodeEdit() {
    const p = plan();
    const draft = p?.draft;
    const node = editingNodeId ? taskById(draft, editingNodeId) : null;
    if (!node) return;
    const ops = [];
    const titleRaw = String(readNodeField('nodeTitle')).trim();
    if (titleRaw && titleRaw !== String(node.title || '')) {
      ops.push({ op: 'updateNode', id: node.id, patch: { title: titleRaw.slice(0, 120) } });
    }
    if (['agent', 'verify', 'review'].includes(node.kind)) {
      const descRaw = String(readNodeField('nodeDesc')).trim();
      if (node.kind === 'agent' && !descRaw) {
        p.error = t('任务需要说明');
        p.errorProblems = [];
        render();
        return;
      }
      if (descRaw !== String(node.description || '')) {
        ops.push({ op: 'updateNode', id: node.id, patch: { description: descRaw.slice(0, 4000) } });
      }
    }
    if (node.kind === 'ask_user') {
      const patchResult = askUserEditPatch(node, {
        question: readNodeField('nodeQuestion'),
        optionsText: readNodeField('nodeOptionsText'),
        allowMultiple: readNodeField('nodeAllowMultiple') === 'true',
        allowFreeText: readNodeField('nodeAllowFreeText') !== 'false',
      });
      if (!patchResult.ok) {
        p.error = t(ASK_ERROR_TEXT[patchResult.error] || '请检查提问内容');
        p.errorProblems = [];
        render();
        return;
      }
      if (Object.keys(patchResult.patch).length) {
        ops.push({ op: 'updateNode', id: node.id, patch: patchResult.patch });
      }
    }
    if (node.kind === 'panel' || node.kind === 'loop') {
      const op = roundsOp(node, readNodeField('rounds'));
      if (op) ops.push(op);
    }
    if (node.kind === 'panel') {
      const op = consensusOp(node, readNodeField('consensus'));
      if (op) ops.push(op);
    }
    if (node.kind === 'review') {
      const rounds = Number(readNodeField('maxRevisions'));
      if (
        Number.isInteger(rounds) &&
        rounds >= 0 &&
        rounds <= 3 &&
        rounds !== Number(node.params?.maxRevisions ?? 1)
      ) {
        ops.push({ op: 'updateNode', id: node.id, patch: { params: { maxRevisions: rounds } } });
      }
      const currentReviewer = node.params?.reviewerHarness || '';
      const nextReviewer = readNodeField('reviewerHarness');
      if (nextReviewer && nextReviewer !== currentReviewer) {
        ops.push({ op: 'updateNode', id: node.id, patch: { params: { reviewerHarness: nextReviewer } } });
      }
    }
    if (!ops.length) {
      editingNodeId = '';
      deleteArmed = false;
      render();
      return;
    }
    void applyOps(ops);
  }

  function handleExecutorChange(select) {
    const p = plan();
    const draft = p?.draft;
    const node = taskById(draft, select.dataset.nodeId || '');
    if (!node) return;
    const target = executorTargets(node)[Number(select.dataset.execIndex) || 0];
    const op = executorOp(node, target, select.value);
    if (!op) return;
    void applyOps([op]);
  }

  async function saveAutomation() {
    const p = plan();
    const draft = p?.draft;
    if (!p || !draft || busy) return;
    const box = ui.planCard;
    const field = (name) => box?.querySelector(`.plan-inline-panel [data-auto-field="${name}"]`)?.value ?? '';
    const name = String(field('name')).trim();
    const type = String(field('type') || 'schedule');
    const everyMin = Number(String(field('everyMin')).trim()) || 30;
    const paths = String(field('paths') || '');
    const draftTriggerNode = (draft.graph?.tasks || []).find((node) => node?.kind === 'trigger');
    const draftTrigger = draftTriggerNode?.trigger || null;
    const base = emptyAutomationForm();
    const form = {
      ...base,
      name,
      type,
      enabled: draftTrigger ? draftTrigger.enabled === true : true,
      everySec: Math.min(604800, Math.max(60, Math.round(everyMin * 60))),
      paths,
      minIntervalSec: Number.isInteger(draftTrigger?.limits?.minIntervalSec)
        ? draftTrigger.limits.minIntervalSec
        : 60,
      maxRunsPerHour: Number.isInteger(draftTrigger?.limits?.maxRunsPerHour)
        ? draftTrigger.limits.maxRunsPerHour
        : 6,
      debounceSec: Number.isInteger(draftTrigger?.files?.debounceSec) ? draftTrigger.files.debounceSec : 30,
      recursive: draftTrigger?.files?.recursive !== false,
      sandboxMode: ['inherit', 'off', 'prefer', 'required'].includes(draftTrigger?.permissions?.sandboxMode)
        ? draftTrigger.permissions.sandboxMode
        : 'inherit',
      policy: ['stop', 'ask', 'degrade'].includes(draftTrigger?.budget?.policy)
        ? draftTrigger.budget.policy
        : 'stop',
      graphPin: draftTrigger?.graphPin === 'latest' ? 'latest' : 'pinned',
      inboxTimeout: draftTrigger?.inboxPolicy?.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
      notifyOnFailure: draftTrigger?.inboxPolicy?.notifyOnFailure !== false,
      runStates: (Array.isArray(draftTrigger?.runComplete?.onStates)
        ? draftTrigger.runComplete.onStates
        : ['COMPLETED', 'FAILED', 'TIMED_OUT']
      ).join(','),
      globalBudget: state.settings?.budget || {},
      globalSandbox: state.settings?.sandbox?.mode || 'off',
    };
    if (!name) {
      p.error = t('请填写名称');
      p.errorProblems = [];
      render();
      return;
    }
    const checked = buildDraftAutomationPayload(form, {
      baseRevision: draft.revision,
      draftTrigger,
    });
    if (!checked.ok) {
      p.error = t('请检查填写内容');
      p.errorProblems = checked.problems;
      render();
      return;
    }
    const payload = { ...checked.payload };
    const trigger = { ...(payload.trigger || {}) };
    delete trigger.secret;
    trigger.permissions = { ...(trigger.permissions || {}), fullAccess: false };
    payload.trigger = trigger;
    delete payload.secret;
    busy = true;
    p.error = '';
    p.errorProblems = [];
    render();
    try {
      await request(`/api/drafts/${encodeURIComponent(draft.id)}/save-automation`, {
        method: 'POST',
        body: payload,
        timeout: 60_000,
      });
      if (plan() !== p) return;
      panel = null;
      automationForm = null;
      moreOpen = false;
      automationNote = t('已保存到自动化总览');
      try {
        window.dispatchEvent(new CustomEvent('icolink:automations-changed'));
      } catch {
        /* 非浏览器环境忽略 */
      }
    } catch (error) {
      if (plan() !== p) return;
      p.error = errorText(error) || t('保存失败');
      setErrorProblems(p, error);
    } finally {
      busy = false;
      if (plan() === p) render();
    }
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
      render();
      return;
    }
    void applyOps([op]);
  }

  async function handleAction(action, btn) {
    const p = plan();
    const draft = p?.draft;
    if (action === 'cancel-planning') {
      cancelPlanning();
      return undefined;
    }
    if (!p || !draft) return;
    const models = modelsFor(draft);
    if (action === 'select-node') {
      return setSelectedNode(btn.dataset.nodeId || '', { source: 'card' });
    }
    if (action === 'toggle-node-desc') {
      const id = btn.dataset.nodeId || '';
      if (!id) return undefined;
      if (expandedDesc.has(id)) expandedDesc.delete(id);
      else expandedDesc.add(id);
      return render();
    }
    if (action === 'confirm-run') return confirmAndRun();
    if (action === 'abandon') {
      abandonArmed = true;
      moreOpen = false;
      return render();
    }
    if (action === 'abandon-cancel') {
      abandonArmed = false;
      return render();
    }
    if (action === 'abandon-confirm') return abandonPlan();
    if (action === 'close-panel') {
      panel = null;
      automationForm = null;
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
    if (action === 'toggle-node-edit') {
      const nodeId = btn.dataset.nodeId || '';
      if (editingNodeId === nodeId) {
        if (blockInlineLeave()) return undefined;
        editingNodeId = '';
        nodeEditDraft = {};
        inlineWarn = '';
        inlineDiscardArmed = false;
        deleteArmed = false;
        return render();
      }
      if (ctx.hasUnsavedRightEdit?.()) {
        ctx.warnUnsavedRightEdit?.();
        document.querySelector('#draft-inspector [data-field="title"]')?.focus?.();
        return undefined;
      }
      if (editingNodeId && editingNodeId !== nodeId && blockInlineLeave()) return undefined;
      editingNodeId = nodeId;
      const node = nodeId ? taskById(draft, nodeId) : null;
      nodeEditDraft = node
        ? {
            nodeTitle: node.title || '',
            nodeDesc: node.description || '',
            rounds: String(
              node.kind === 'panel' ? node.params?.maxRounds || 2 : node.params?.maxIterations || 1,
            ),
            consensus: node.params?.consensus?.strategy || 'all',
            maxRevisions: String(Number(node.params?.maxRevisions ?? 1)),
            reviewerHarness: node.params?.reviewerHarness || '',
            nodeQuestion: node.question || '',
            nodeOptionsText: (node.options || []).map((item) => item.label).join('\n'),
            nodeAllowMultiple: String(node.allowMultiple === true),
            nodeAllowFreeText: String(node.allowFreeText !== false),
          }
        : {};
      deleteArmed = false;
      inlineWarn = '';
      inlineDiscardArmed = false;
      panel = null;
      automationForm = null;
      addOpen = false;
      moreOpen = false;
      if (nodeId) {
        selectedNodeId = nodeId;
        state.draftSelectedNodeId = nodeId;
        ctx.onDraftSelection?.(nodeId);
        ctx.refreshComposer?.();
      }
      render();
      focusPanel();
      return undefined;
    }
    if (action === 'close-node-edit') {
      if (blockInlineLeave()) {
        inlineDiscardArmed = true;
        render();
        focusPanel();
        return undefined;
      }
      editingNodeId = '';
      nodeEditDraft = {};
      inlineWarn = '';
      inlineDiscardArmed = false;
      deleteArmed = false;
      return render();
    }
    if (action === 'confirm-close-node-edit') {
      editingNodeId = '';
      nodeEditDraft = {};
      inlineWarn = '';
      inlineDiscardArmed = false;
      deleteArmed = false;
      return render();
    }
    if (action === 'cancel-close-node-edit') {
      inlineWarn = '';
      inlineDiscardArmed = false;
      return render();
    }
    if (action === 'ask-delete-node') {
      deleteArmed = true;
      return render();
    }
    if (action === 'cancel-delete-node') {
      deleteArmed = false;
      return render();
    }
    if (action === 'delete-node') {
      const op = removeNodeOp(taskById(draft, btn.dataset.nodeId || editingNodeId));
      if (!op) return undefined;
      editingNodeId = '';
      nodeEditDraft = {};
      return applyOps([op]);
    }
    if (action === 'apply-node-edit') return handleApplyNodeEdit();
    if (action === 'apply-budget') return handleApplyBudget();
    if (action === 'toggle-add') {
      if (!addOpen && blockInlineLeave()) return undefined;
      addOpen = !addOpen;
      if (addOpen) {
        panel = null;
        automationForm = null;
        moreOpen = false;
        editingNodeId = '';
        nodeEditDraft = {};
        inlineWarn = '';
        inlineDiscardArmed = false;
        deleteArmed = false;
      }
      render();
      if (addOpen) focusPanel();
      return undefined;
    }
    if (action === 'toggle-more') {
      if (!moreOpen && blockInlineLeave()) return undefined;
      moreOpen = !moreOpen;
      if (moreOpen) {
        addOpen = false;
        panel = null;
        automationForm = null;
        editingNodeId = '';
        nodeEditDraft = {};
        inlineWarn = '';
        inlineDiscardArmed = false;
        deleteArmed = false;
      }
      render();
      if (moreOpen) focusPanel();
      return undefined;
    }
    if (action === 'open-automation') {
      moreOpen = false;
      addOpen = false;
      editingNodeId = '';
      nodeEditDraft = {};
      panel = { type: 'automation' };
      const draftTrigger =
        (draft.graph?.tasks || []).find((node) => node?.kind === 'trigger')?.trigger || null;
      automationForm = {
        name: draft.title || '',
        type: draftTrigger?.type || 'schedule',
        everyMin: Math.max(1, Math.round(Number(draftTrigger?.schedule?.everySec || 1800) / 60)),
        paths: Array.isArray(draftTrigger?.files?.paths) ? draftTrigger.files.paths.join('\n') : '',
      };
      render();
      focusPanel();
      return undefined;
    }
    if (action === 'save-automation') return saveAutomation();
    if (action === 'choose-reviewer') {
      const target = taskById(draft, panel?.targetId);
      const op = addReviewOp(target, btn.dataset.harnessId);
      if (!op) {
        panel = null;
        return render();
      }
      return applyOps([op]);
    }
    if (action === 'add-task') {
      const op = addTaskOp(draft, models);
      if (!op) {
        p.error = t('没有可用模型');
        addOpen = false;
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
        addOpen = false;
        return render();
      }
      addOpen = false;
      panel = { type: 'review', targetId: target.id };
      render();
      focusPanel();
      return undefined;
    }
    if (action === 'add-ask-user') {
      const askCount = (draft.graph?.tasks || []).filter((node) => node?.kind === 'ask_user').length;
      if (askCount >= 3) {
        p.error = t('每份计划最多 3 个「向你提问」节点');
        addOpen = false;
        return render();
      }
      addOpen = false;
      panel = { type: 'ask-user' };
      askForm = { question: '', optionsText: '', allowMultiple: false, allowFreeText: true };
      render();
      focusPanel();
      return undefined;
    }
    if (action === 'submit-add-ask-user') {
      const form = askForm || {};
      const box = ui.planCard;
      const questionField = box?.querySelector('.plan-inline-panel [data-ask-field="question"]');
      const optionsField = box?.querySelector('.plan-inline-panel [data-ask-field="options"]');
      const multiField = box?.querySelector('.plan-inline-panel [data-ask-field="allowMultiple"]');
      const freeField = box?.querySelector('.plan-inline-panel [data-ask-field="allowFreeText"]');
      const payload = {
        question: questionField ? questionField.value : form.question,
        optionsText: optionsField ? optionsField.value : form.optionsText,
        allowMultiple: multiField ? multiField.checked === true : form.allowMultiple === true,
        allowFreeText: freeField ? freeField.checked !== false : form.allowFreeText !== false,
      };
      const result = addAskUserOp(draft, payload);
      if (!result.ok) {
        p.error = t(ASK_ERROR_TEXT[result.error] || '请检查提问内容');
        p.errorProblems = [];
        return render();
      }
      result.op.node.title = t('向你提问：{question}', {
        question: String(payload.question || '')
          .trim()
          .slice(0, 40),
      }).slice(0, 60);
      return applyOps([result.op]);
    }
    if (action === 'add-discussion') {
      const op = addDiscussionOp(draft, models);
      if (!op) {
        p.error = t('至少需要两个可用模型');
        addOpen = false;
        return render();
      }
      op.title = t('讨论/圆桌');
      return applyOps([op]);
    }
    if (action === 'add-parallel') {
      const op = addParallelOp(draft, models);
      if (!op) {
        p.error = t('至少需要两个可用模型');
        addOpen = false;
        return render();
      }
      op.title = t('并行组');
      return applyOps([op]);
    }
    if (action === 'add-trigger') {
      if ((draft.graph?.tasks || []).some((node) => node.kind === 'trigger')) {
        p.error = t('每份计划最多一个自动运行步骤');
        addOpen = false;
        return render();
      }
      return applyOps([addTriggerOp()]);
    }
    if (action === 'clear-full-access') {
      return clearFullAccess();
    }
    if (action === 'undo-draft') {
      moreOpen = false;
      return undoDraft();
    }
    if (action === 'replan') {
      moreOpen = false;
      panel = { type: 'replan' };
      render();
      focusPanel();
      return undefined;
    }
    if (action === 'confirm-replan') return replanApply();
    if (action === 'retry-plan') {
      moreOpen = false;
      panel = null;
      return replanApply();
    }
    if (action === 'open-planner-settings') {
      ctx.openPlannerSettings?.();
      return undefined;
    }
    return undefined;
  }

  function bind() {
    const box = ui.planCard;
    box?.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
      if (!btn || btn.disabled) {
        const row = event.target instanceof Element ? event.target.closest('.plan-node-main') : null;
        if (
          row &&
          !(event.target instanceof Element && event.target.closest('button, select, input, textarea, a'))
        ) {
          setSelectedNode(row.closest('.plan-node')?.dataset.nodeId || '', { source: 'card' });
        }
        return;
      }
      event.stopPropagation();
      void handleAction(btn.dataset.action, btn);
    });
    const syncInlineDraft = (target) => {
      if (!(target instanceof Element)) return;
      if (target.closest('.plan-inline-panel') && automationForm) {
        const autoField = target.dataset.autoField || '';
        if (['name', 'type', 'everyMin', 'paths'].includes(autoField)) {
          automationForm[autoField] = target.value;
        }
      }
      if (target.closest('.plan-inline-panel') && askForm) {
        const askField = target.dataset.askField || '';
        if (askField === 'question' || askField === 'options') {
          askForm[askField === 'question' ? 'question' : 'optionsText'] = target.value;
        } else if (askField === 'allowMultiple' || askField === 'allowFreeText') {
          askForm[askField] = target.checked === true;
        }
      }
      if (target.closest('.plan-node-editor') && target.dataset.field) {
        nodeEditDraft[target.dataset.field] = target.value;
        inlineWarn = '';
        inlineDiscardArmed = false;
      }
    };
    box?.addEventListener('input', (event) => {
      syncInlineDraft(event.target);
    });
    box?.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.matches('.plan-exec-select')) {
        handleExecutorChange(target);
        return;
      }
      syncInlineDraft(target);
      if (target.matches('.plan-inline-panel [data-auto-field="type"]')) {
        const type = String(target.value || 'schedule');
        const panelEl = target.closest('.plan-inline-panel');
        for (const wrap of panelEl?.querySelectorAll('[data-auto-wrap]') || []) {
          wrap.hidden = wrap.dataset.autoWrap !== type;
        }
      }
    });
    box?.addEventListener('keydown', (event) => {
      if (
        event.key === 'Escape' &&
        (panel || pendingRisk || abandonArmed || moreOpen || addOpen || editingNodeId)
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (!panel && !pendingRisk && !moreOpen && !addOpen && editingNodeId && blockInlineLeave()) {
          return;
        }
        panel = null;
        automationForm = null;
        pendingRisk = null;
        abandonArmed = false;
        moreOpen = false;
        addOpen = false;
        editingNodeId = '';
        nodeEditDraft = {};
        inlineWarn = '';
        inlineDiscardArmed = false;
        deleteArmed = false;
        render();
        return;
      }
      if (
        event.key === 'Enter' &&
        event.target instanceof Element &&
        event.target.matches('.plan-budget input, .plan-node-editor input')
      ) {
        event.preventDefault();
        if (event.target.closest('.plan-budget')) handleApplyBudget();
        else handleApplyNodeEdit();
        return;
      }
      if (
        (event.key === 'Enter' || event.key === ' ') &&
        event.target instanceof Element &&
        event.target.matches('.plan-node-main') &&
        !event.target.closest('button')
      ) {
        event.preventDefault();
        setSelectedNode(event.target.closest('.plan-node')?.dataset.nodeId || '', { source: 'card' });
      }
    });
    document.addEventListener('click', (event) => {
      if (!panel && !pendingRisk && !moreOpen && !addOpen) return;
      if (ui.planCard?.contains(event.target)) return;
      panel = null;
      automationForm = null;
      pendingRisk = null;
      moreOpen = false;
      addOpen = false;
      render();
    });
    render();
  }

  /* ── 发送 / 确认运行 / 放弃 / 追问续规划恢复 ─────────────── */

  function beginFollowup(prompt = '') {
    draftStream.stop();
    chatEdit?.clearAll?.();
    selectedNodeId = '';
    state.draftSelectedNodeId = '';
    state.draftPlan = {
      phase: 'closing',
      prompt,
      draft: null,
      graphView: null,
      plan: null,
      error: '',
    };
    abandonArmed = false;
    panel = null;
    pendingRisk = null;
    editingNodeId = '';
    automationNote = '';
    closeTransient();
    render();
  }

  function applyFollowupResult(data) {
    const draft = data?.draft || null;
    if (!draft) return false;
    const p = {
      phase: 'draft_ready',
      prompt: draft.prompt || '',
      threadId: data?.thread?.id || draft.threadId || '',
      turnId: data?.turn?.id || draft.turnId || '',
      draft,
      graphView: data?.graphView || null,
      plan: data?.plan || null,
      followup: data?.followup || draft.followup || null,
      error: '',
    };
    state.draftPlan = p;
    abandonArmed = false;
    panel = null;
    pendingRisk = null;
    editingNodeId = '';
    automationNote = '';
    closeTransient();
    render();
    ctx.onDraftReady?.(p);
    ctx.onDraftUpdated?.(p);
    watchDraftStream(p);
    ctx.refreshComposer?.();
    return true;
  }

  function failFollowup(prompt = '', error = '') {
    const p = {
      phase: 'error',
      prompt,
      draft: null,
      graphView: null,
      plan: null,
      error: String(error || ''),
    };
    state.draftPlan = p;
    render();
    ctx.onDraftUpdated?.(p);
    ctx.refreshComposer?.();
  }

  async function restoreFollowup(run) {
    if (!run?.id || run.followup?.mode !== 'continue') return false;
    try {
      const data = await request(`/api/runs/${encodeURIComponent(run.id)}/followup`);
      if (state.run?.id !== run.id) return false;
      if (!data?.draft) return false;
      return applyFollowupResult({
        draft: data.draft,
        graphView: data.graphView,
        plan: data.plan,
        followup: data.followup || data.draft.followup || null,
        thread: state.draftPlan?.threadId ? { id: state.draftPlan.threadId } : null,
      });
    } catch {
      return false;
    }
  }

  async function sendDraftPrompt(input) {
    if (busy || sendAbort) return false;
    draftStream.stop();
    // 已有草稿时重新发送：旧草稿图不能继续挂在右栏冒充当前草稿。
    if (state.draftPlan?.draft?.id) {
      ctx.onDraftCleared?.();
      if (ui.planCard) ui.planCard.removeAttribute('aria-busy');
    }
    chatEdit?.clearAll?.();
    selectedNodeId = '';
    state.draftSelectedNodeId = '';
    expandedDesc = new Set();
    const controller = new AbortController();
    sendAbort = controller;
    const p = {
      phase: 'submitting',
      stage: 'understanding',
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
    editingNodeId = '';
    automationNote = '';
    closeTransient();
    // G4.1：克制的阶段状态，避免只定格在「发送中…」；先理解需求，再规划步骤。
    const stageTimer = window.setTimeout(() => {
      if (state.draftPlan === p && p.phase === 'submitting' && p.stage === 'understanding') {
        p.stage = 'planning';
        render();
      }
    }, 900);
    render();
    ctx.refreshComposer?.();
    const materialPayload = Array.isArray(input.materials) ? input.materials : [];
    const body = {
      prompt: input.prompt,
      harnessIds: Array.isArray(input.harnessIds) ? input.harnessIds : [],
      ...(materialPayload.length ? { materials: materialPayload } : {}),
      cwd: input.cwd || '',
      workspace: input.workspace || '',
      projectId: input.projectId || '',
      ...(input.fullAccess === true ? { fullAccess: true } : {}),
      ...(input.autoSimple === true ? { autoSimple: true } : {}),
    };
    const previous = input.previous || null;
    const endpoint = previous
      ? `/api/threads/${encodeURIComponent(previous.threadId || previous.id)}/turns`
      : '/api/threads';
    try {
      const data = await request(endpoint, {
        method: 'POST',
        body,
        timeout: 300_000,
        signal: controller.signal,
      });
      const current = state.draftPlan === p ? p : null;
      if (!current) return false;
      current.phase = 'draft_ready';
      current.stage = '';
      current.threadId = data.thread?.id || data.threadId || '';
      current.turnId = data.turn?.id || '';
      current.draft = data.draft;
      current.graphView = data.graphView;
      current.plan = data.plan;
      current.autoRun = data.autoRun || null;
      current.error = '';
      if (data.autoRun && data.autoRun.attempted === true) {
        if (data.autoRun.started === true && data.run?.id) {
          // G3.3：简单任务直接运行——不显示计划卡，直接进入运行中卡片与结果流。
          current.phase = 'running';
          current.run = data.run;
          clear();
          ctx.onRunStarted?.(data, p);
          return true;
        }
        current.error = t(String(data.autoRun.message || '自动运行没有启动，请点「确认并运行」重试。'));
      }
      render();
      ctx.onDraftReady?.(current);
      ctx.onDraftUpdated?.(current);
      watchDraftStream(current);
      ctx.refreshComposer?.();
      return true;
    } catch (error) {
      if (state.draftPlan === p) {
        if (error?.code === 'aborted' || error?.code === 'planner_cancelled' || controller.signal.aborted) {
          // G4.1：取消后回到可重新发送状态，不显示错误、不残留草稿/运行；内联提示「已取消规划」。
          p.phase = 'cancelled';
          p.stage = '';
          p.error = '';
          p.draft = null;
          p.graphView = null;
          p.plan = null;
          render();
          ctx.refreshComposer?.();
          ctx.onDraftCleared?.();
          return false;
        }
        p.phase = 'error';
        p.stage = '';
        p.error = errorText(error);
        render();
        notify(errorText(error), 'error');
      }
      return false;
    } finally {
      window.clearTimeout(stageTimer);
      if (sendAbort === controller) sendAbort = null;
      ctx.refreshComposer?.();
    }
  }

  async function confirmAndRun() {
    const p = plan();
    if (!p?.draft || busy) return null;
    busy = true;
    p.phase = 'confirming';
    p.error = '';
    p.errorProblems = [];
    closeTransient();
    editingNodeId = '';
    pendingRisk = null;
    render();
    try {
      const fullAccess = p.draft?.permissions?.fullAccess === true;
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/run`, {
        method: 'POST',
        body: {
          confirmedRevision: p.draft.revision,
          confirm: true,
          ...(fullAccess ? { fullAccess: true, acknowledgeFullAccess: true } : {}),
        },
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
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/abandon`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision },
      });
      if (data?.sourceRun) ctx.onSourceRunUpdated?.(data.sourceRun);
      p.phase = 'abandoned';
      p.error = '';
      closeTransient();
      editingNodeId = '';
      pendingRisk = null;
      draftStream.stop();
      ctx.onDraftAbandoned?.(p);
    } catch (error) {
      if (error?.code === 'draft_stale') {
        await refreshStale(p, error);
      } else {
        p.error = errorText(error);
      }
      closeTransient();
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
    cancelPlanning();
    state.draftPlan = null;
    expandedDesc = new Set();
    abandonArmed = false;
    panel = null;
    pendingRisk = null;
    automationNote = '';
    editingNodeId = '';
    closeTransient();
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
    cancelPlanning,
    isPlanning: () => Boolean(sendAbort),
    beginFollowup,
    applyFollowupResult,
    failFollowup,
    restoreFollowup,
    confirmAndRun,
    abandonPlan,
    markRunEnded,
    clear,
    render,
    bind,
    getPlan: plan,
    getSelectedNodeId,
    getInlineEditingNodeId: () => editingNodeId,
    closeInlineEditFor,
    setSelectedNode,
    clearSelectedNode,
    adoptDraftData,
    handleDraftEvent,
    handleComposerInput: (text) => chatEdit.handleComposerInput(text),
    planCardShowsUndo: () => (plan()?.draft ? chatEdit.planCardHasUndo(plan().draft) : true),
  };
}
