/* eslint-disable max-lines-per-function, complexity -- 对话改图控制器：输入路由、预览/应用/撤销、候选/错误/运行中/重规划状态机集中一处。 */
/**
 * Phase F2 对话改图（PlanPatchCard 控制器）：
 * 活跃草稿时左栏输入先走 apply-patch preview（不写盘不运行）；not_edit_instruction 回退新 Turn；
 * 支持 /改图 /flow 强制改图、/replan 重规划预览、歧义/未知 Harness 候选、安全拒绝、409 stale、
 * 运行中只读另存新草稿、已应用摘要与撤销。所有写操作都经后端 Draft API。
 */
import { t } from '../../i18n.js';
import { localizeApiError } from '../../error-i18n.js';
import {
  describeDiff,
  routeComposerInput,
  isNotEditInstruction,
  buildCandidateChips,
  resolveCandidate,
  makeRequestId,
} from '../patch-diff.js';
import { cardCanUndo, planCardShowsUndo, appliedNotice } from '../draft-edit-model.js';
import { renderPatchCards } from './patch-card-view.js';

function errorProblems(error) {
  return Array.isArray(error?.problems)
    ? error.problems
        .map((item) => {
          if (typeof item === 'string') return item;
          const message = item?.message || '';
          return item?.code ? localizeApiError(item.code, message) : message;
        })
        .filter(Boolean)
        .slice(0, 6)
    : [];
}

function rawErrorMessage(error) {
  return String(error?.serverMessage || error?.message || '');
}

export function createChatEdit(ctx) {
  const { request, notify, errorText } = ctx;
  const cards = [];
  let submitting = false;
  let bound = false;

  function draft() {
    return ctx.getDraft();
  }

  function plan() {
    return ctx.getPlan();
  }

  function selectedNodeId() {
    return ctx.getSelectedNodeId?.() || '';
  }

  function render() {
    renderPatchCards({
      box: typeof document !== 'undefined' ? document.getElementById('patch-cards') : null,
      cards,
      draft: draft(),
      models: draft() ? ctx.getModels(draft()) : [],
      selectedNodeId: selectedNodeId(),
    });
  }

  function hasActiveDraft() {
    const p = plan();
    return Boolean(p?.draft?.id && !['abandoned', 'error', 'submitting'].includes(p.phase));
  }

  function removeUnsettledCards() {
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      if (!['applied', 'undone'].includes(cards[i].status)) cards.splice(i, 1);
    }
  }

  function cardById(id) {
    return cards.find((card) => card.id === id) || null;
  }

  function cardError(error, fallback = '') {
    return {
      code: String(error?.code || 'error'),
      message: fallback || errorText(error) || t('请求失败'),
      reason: error?.reason || '',
      suggestions: Array.isArray(error?.suggestions) ? error.suggestions.slice(0, 6) : [],
      problems: errorProblems(error),
      serverMessage: rawErrorMessage(error),
    };
  }

  async function refreshFresh(p, noticeText) {
    if (!p?.draft?.id) return null;
    const expectedId = p.draft.id;
    try {
      const fresh = await request(`/api/drafts/${encodeURIComponent(expectedId)}`, { method: 'GET' });
      if (fresh?.draft && plan() === p && p.draft?.id === expectedId && fresh.draft.id === expectedId) {
        const message = typeof noticeText === 'function' ? noticeText(fresh.draft.revision) : noticeText;
        ctx.adoptDraftData(fresh, { noticeText: message || '' });
        return fresh;
      }
    } catch {
      /* 保留原错误提示 */
    }
    return null;
  }

  function markStale(card, p, error) {
    card.status = 'stale';
    card.busy = false;
    card.error = {
      code: 'draft_stale',
      message: t('草稿已更新到 v{revision}，请重新提交这条修改', {
        revision: error?.currentRevision || p?.draft?.revision || '',
      }),
    };
    if (p?.draft?.id) {
      void refreshFresh(p, (rev) => t('计划已更新到 v{revision}，请重新确认。', { revision: rev }));
    }
  }

  function markRunningReadonly(card, error) {
    card.status = 'running';
    card.busy = false;
    card.error = {
      code: error?.code || 'draft_running_readonly',
      message: t('草稿正在运行，暂时只读。可另存为新草稿继续修改。'),
    };
  }

  function applyPreviewPayload(card, data, submittedBase) {
    const isReplan = Boolean(data?.proposedDraft && !Array.isArray(data?.ops));
    if (isReplan) card.kind = 'replan';
    card.baseRevision = data?.revision ?? submittedBase;
    const draftPreview = data?.draftPreview || data?.proposedDraft || null;
    const validation = data?.validation || { ok: true, problems: [] };
    if (Array.isArray(data?.ops)) card.preview.ops = data.ops;
    card.preview = {
      ...card.preview,
      ops: Array.isArray(data?.ops) ? data.ops : [],
      diff: data?.diff || null,
      impact: data?.impact || data?.diff?.impact || null,
      draftPreview,
      proposedDraft: data?.proposedDraft || null,
      plan: data?.plan || null,
      graphView: data?.graphView || null,
      validation,
      warnings: Array.isArray(data?.warnings) ? data.warnings : [],
      summary: data?.summary || '',
      source: data?.source || '',
    };
    if (validation.ok === false) {
      const problems = (validation.problems || [])
        .map((item) => (typeof item === 'string' ? item : item?.message || ''))
        .filter(Boolean);
      card.status = 'error';
      card.error = {
        code: data?.code || 'draft_invalid',
        message: data?.message || t('改图后校验失败'),
        problems,
      };
    } else {
      card.status = 'preview';
      card.error = null;
    }
  }

  function handlePreviewFailure(card, error, p, { forced = false } = {}) {
    const code = error?.code || '';
    if (isNotEditInstruction(error) && !forced) return 'fallback';
    if (code === 'patch_ambiguous' || code === 'patch_unknown_harness') {
      card.status = code === 'patch_ambiguous' ? 'ambiguous' : 'unknown_harness';
      const message = errorText(error) || t('需要确认候选后才能继续');
      card.error = {
        code,
        message,
        reason: error?.reason || '',
        serverMessage: rawErrorMessage(error),
        candidates: Array.isArray(error?.candidates) ? error.candidates : [],
      };
      card.candidates = buildCandidateChips(error, { draft: p.draft, models: ctx.getModels(p.draft) });
      card.original = {
        status: card.status,
        error: { ...card.error },
        candidates: card.candidates.slice(),
      };
      return 'handled';
    }
    if (code === 'patch_unsupported') {
      card.status = 'unsupported';
      card.error = {
        code,
        message: errorText(error) || t('这个改动暂不支持'),
        reason: error?.reason || '',
        suggestions: Array.isArray(error?.suggestions) ? error.suggestions.slice(0, 6) : [],
      };
      return 'handled';
    }
    if (code === 'patch_rejected' || code === 'patch_field_forbidden' || code === 'harness_forbidden') {
      card.status = 'rejected';
      card.preview = {};
      card.error = { code, message: errorText(error) || t('这条指令已被安全拒绝') };
      return 'handled';
    }
    if (code === 'draft_stale') {
      markStale(card, p, error);
      return 'handled';
    }
    if (code === 'draft_running_readonly' || code === 'draft_already_consumed') {
      markRunningReadonly(card, error);
      return 'handled';
    }
    card.status = 'error';
    card.error = cardError(error);
    return 'handled';
  }

  async function runPreview(
    card,
    p,
    { instruction, selectedNodeId: nodeId, replan = false, forced = false } = {},
  ) {
    const draftId = encodeURIComponent(p.draft.id);
    const base = p.draft.revision;
    card.status = 'loading';
    card.error = null;
    card.busy = true;
    render();
    try {
      let data;
      if (replan || card.kind === 'replan') {
        data = await request(`/api/drafts/${draftId}/replan`, {
          method: 'POST',
          body: {
            baseRevision: base,
            ...(instruction ? { instruction } : {}),
            mode: 'preview',
          },
          timeout: 120_000,
        });
      } else {
        data = await request(`/api/drafts/${draftId}/apply-patch`, {
          method: 'POST',
          body: {
            baseRevision: base,
            instruction,
            ...(nodeId ? { selectedNodeId: nodeId } : {}),
            mode: 'preview',
            requestId: card.requestId || makeRequestId('preq'),
          },
          timeout: 60_000,
        });
      }
      if (plan() !== p) return 'stale';
      card.busy = false;
      applyPreviewPayload(card, data, base);
      render();
      return card.status === 'preview' ? 'preview' : 'handled';
    } catch (error) {
      if (plan() !== p) return 'stale';
      card.busy = false;
      const result = handlePreviewFailure(card, error, p, { forced });
      if (result === 'fallback') {
        const at = cards.indexOf(card);
        if (at !== -1) cards.splice(at, 1);
        render();
        return 'fallback';
      }
      render();
      return 'handled';
    }
  }

  async function handleComposerInput(text) {
    if (submitting) return { handled: true, clearInput: false };
    const p = plan();
    const route = routeComposerInput(text, { hasDraft: hasActiveDraft() });
    if (!hasActiveDraft()) {
      if (route.mode === 'patch' || route.mode === 'replan') {
        notify(t('当前没有可修改的草稿，先发送任务生成计划草稿。'), 'error');
        return { handled: true, clearInput: false };
      }
      return { handled: false, clearInput: false };
    }
    if (!route.instruction && route.mode !== 'replan') {
      notify(t('请说明要如何修改草稿'), 'error');
      return { handled: true, clearInput: false };
    }
    if (!route.instruction && route.mode === 'replan') {
      /* /replan 可无描述，直接按原需求重规划预览 */
    }
    submitting = true;
    try {
      removeUnsettledCards();
      const nodeId = selectedNodeId();
      const card = {
        id: makeRequestId('card'),
        kind: route.mode === 'replan' ? 'replan' : 'patch',
        draftId: p.draft.id,
        baseRevision: p.draft.revision,
        baseDraft: p.draft,
        appliedDraftId: '',
        instruction: route.instruction,
        baseInstruction: route.instruction,
        selectedNodeId: nodeId,
        baseSelectedNodeId: nodeId,
        requestId: makeRequestId('pap'),
        status: 'loading',
        preview: {},
        error: null,
        candidates: [],
        resolution: null,
        original: null,
        riskPending: false,
        riskImpact: null,
        busy: true,
        appliedRevision: null,
        appliedItems: [],
        undoneRevision: null,
        savedAsNew: false,
      };
      cards.push(card);
      while (cards.length > 12) {
        const old = cards.findIndex((item) => ['applied', 'undone'].includes(item.status));
        if (old === -1) break;
        cards.splice(old, 1);
      }
      render();
      const outcome = await runPreview(card, p, {
        instruction: route.instruction,
        selectedNodeId: nodeId,
        replan: route.mode === 'replan',
        forced: route.forced,
      });
      if (outcome === 'fallback') return { handled: false, clearInput: false };
      return { handled: true, clearInput: outcome === 'preview' };
    } finally {
      submitting = false;
    }
  }

  function focusRiskConfirm() {
    window.requestAnimationFrame(() => {
      document.querySelector('#patch-cards .patch-card .patch-risk button')?.focus?.();
    });
  }

  async function applyCard(card, { riskAck = false, target = '' } = {}) {
    const p = plan();
    if (!p?.draft?.id || !card || card.busy) return;
    const preview = card.preview || {};
    const impact = card.riskImpact || preview.impact || {};
    if (!riskAck && (impact.risk === 'high' || card.riskPending)) {
      card.riskPending = true;
      card.riskImpact = impact;
      render();
      focusRiskConfirm();
      return;
    }
    card.busy = true;
    card.riskPending = false;
    render();
    const draftId = encodeURIComponent(p.draft.id);
    const isReplan = card.kind === 'replan';
    const baseRevision = card.baseRevision || p.draft.revision;
    try {
      let data;
      if (isReplan) {
        data = await request(`/api/drafts/${draftId}/replan`, {
          method: 'POST',
          body: {
            baseRevision,
            ...(card.instruction ? { instruction: card.instruction } : {}),
            mode: 'apply',
            ...(target ? { target } : {}),
          },
          timeout: 120_000,
        });
      } else {
        data = await request(`/api/drafts/${draftId}/apply-patch`, {
          method: 'POST',
          body: {
            baseRevision,
            instruction: card.instruction,
            ...(card.selectedNodeId ? { selectedNodeId: card.selectedNodeId } : {}),
            mode: 'apply',
            requestId: card.requestId || makeRequestId('pap'),
            ...(riskAck ? { riskAck: true } : {}),
            ...(target ? { target } : {}),
          },
          timeout: 60_000,
        });
      }
      if (plan() !== p || p.draft?.id !== card.draftId) return;
      card.busy = false;
      const newDraft = target === 'new-draft' || data?.created === true;
      const revision = data?.revision ?? data?.draft?.revision ?? baseRevision;
      card.status = 'applied';
      card.appliedRevision = revision;
      card.appliedDraftId = data?.draft?.id || card.draftId;
      card.savedAsNew = newDraft;
      card.appliedItems = describeDiff({
        diff: data?.diff,
        before: card.baseDraft || p.draft,
        after: data?.draft || preview.draftPreview || preview.proposedDraft || null,
        ops: data?.appliedOps || preview.ops || [],
        models: ctx.getModels(p.draft),
      });
      card.error = null;
      card.riskImpact = null;
      if (newDraft) {
        clearOtherCards(card);
        ctx.adoptDraftData(data, {
          noticeText: t('已另存为新草稿 v{revision}', { revision }),
          newDraft: true,
        });
      } else {
        ctx.adoptDraftData(data, {
          noticeText: isReplan
            ? t('已重新规划到 v{revision}，需重新确认并运行', { revision })
            : appliedNotice(revision),
        });
      }
      render();
    } catch (error) {
      if (plan() !== p || p.draft?.id !== card.draftId) return;
      card.busy = false;
      const code = error?.code || '';
      if (code === 'patch_confirm_required') {
        card.riskPending = true;
        card.riskImpact = error?.impact || preview.impact || null;
        card.error = null;
        render();
        focusRiskConfirm();
        return;
      }
      if (code === 'draft_stale') {
        markStale(card, p, error);
        render();
        return;
      }
      if (code === 'draft_running_readonly' || code === 'draft_already_consumed') {
        markRunningReadonly(card, error);
        render();
        return;
      }
      if (code === 'patch_rejected' || code === 'patch_field_forbidden' || code === 'harness_forbidden') {
        card.status = 'rejected';
        card.preview = {};
        card.riskPending = false;
        card.error = cardError(error);
        render();
        return;
      }
      card.error = cardError(error);
      if (card.status === 'loading') card.status = 'error';
      render();
    }
  }

  function clearOtherCards(keep) {
    for (const card of cards) {
      if (card === keep) continue;
      if (!['applied', 'undone'].includes(card.status)) continue;
      card.status = 'undone';
      card.undoneNotice = t('已切换到新草稿');
      card.appliedRevision = null;
      card.error = null;
    }
  }

  async function forkRunningAsNew(card, p) {
    const draftId = encodeURIComponent(card.draftId || p.draft.id);
    const data = await request(`/api/drafts/${draftId}/fork`, {
      method: 'POST',
      body: { baseRevision: p.draft.revision },
    });
    if (plan() !== p || p.draft?.id !== card.draftId) return;
    card.busy = false;
    const revision = data?.draft?.revision ?? 1;
    card.status = 'applied';
    card.savedAsNew = true;
    card.appliedRevision = revision;
    card.appliedDraftId = data?.draft?.id || card.draftId;
    card.appliedItems = [{ kind: 'other', text: t('已另存当前草稿（重规划未应用）'), nodeId: '' }];
    card.error = null;
    card.riskPending = false;
    clearOtherCards(card);
    ctx.adoptDraftData(data, {
      noticeText: t('已另存为新草稿 v{revision}', { revision }),
      newDraft: true,
    });
    render();
  }

  async function saveCardAsNewDraft(card) {
    const p = plan();
    if (!p?.draft?.id || !card || card.busy) return;
    const preview = card.preview || {};
    const impact = preview.impact || {};
    if (impact.risk === 'high' && !card.riskPending) {
      card.riskPending = true;
      card.riskImpact = impact;
      render();
      focusRiskConfirm();
      return;
    }
    card.busy = true;
    render();
    const draftId = encodeURIComponent(p.draft.id);
    try {
      if (card.kind === 'replan' && ['running', 'stale'].includes(card.status)) {
        await forkRunningAsNew(card, p);
        return;
      }
      let data;
      if (card.kind === 'replan') {
        data = await request(`/api/drafts/${draftId}/replan`, {
          method: 'POST',
          body: {
            baseRevision: card.baseRevision || p.draft.revision,
            ...(card.instruction ? { instruction: card.instruction } : {}),
            mode: 'apply',
            target: 'new-draft',
          },
          timeout: 120_000,
        });
      } else {
        data = await request(`/api/drafts/${draftId}/apply-patch`, {
          method: 'POST',
          body: {
            baseRevision: card.baseRevision || p.draft.revision,
            instruction: card.instruction,
            ...(card.selectedNodeId ? { selectedNodeId: card.selectedNodeId } : {}),
            mode: 'apply',
            target: 'new-draft',
            requestId: card.requestId || makeRequestId('pnew'),
            ...(card.riskPending ? { riskAck: true } : {}),
          },
          timeout: 60_000,
        });
      }
      if (plan() !== p || p.draft?.id !== card.draftId) return;
      card.busy = false;
      card.riskPending = false;
      card.status = 'applied';
      card.savedAsNew = true;
      const revision = data?.revision ?? data?.draft?.revision ?? 1;
      card.appliedRevision = revision;
      card.appliedDraftId = data?.draft?.id || card.draftId;
      card.appliedItems = describeDiff({
        diff: data?.diff,
        before: card.baseDraft || p.draft,
        after: data?.draft || null,
        ops: data?.appliedOps || preview.ops || [],
        models: ctx.getModels(p.draft),
      });
      card.error = null;
      clearOtherCards(card);
      ctx.adoptDraftData(data, {
        noticeText: t('已另存为新草稿 v{revision}', { revision }),
        newDraft: true,
      });
      render();
    } catch (error) {
      if (plan() !== p || p.draft?.id !== card.draftId) return;
      card.busy = false;
      const code = error?.code || '';
      if (code === 'patch_confirm_required') {
        card.riskPending = true;
        card.riskImpact = error?.impact || preview.impact || null;
        card.error = null;
        render();
        focusRiskConfirm();
        return;
      }
      if (code === 'draft_stale') {
        markStale(card, p, error);
        render();
        return;
      }
      if (code === 'patch_rejected' || code === 'patch_field_forbidden' || code === 'harness_forbidden') {
        card.status = 'rejected';
        card.preview = {};
        card.riskPending = false;
        card.error = cardError(error);
        render();
        return;
      }
      card.error = cardError(error);
      render();
    }
  }

  async function undoCard(card) {
    const p = plan();
    if (!p?.draft?.id || !card || card.busy) return;
    if (!cardCanUndo(card, p.draft, cards)) return;
    card.busy = true;
    card.error = null;
    render();
    try {
      const data = await request(
        `/api/drafts/${encodeURIComponent(card.appliedDraftId || p.draft.id)}/undo`,
        {
          method: 'POST',
          body: { baseRevision: p.draft.revision },
        },
      );
      if (plan() !== p || p.draft?.id !== card.appliedDraftId) return;
      card.busy = false;
      card.status = 'undone';
      card.undoneRevision = data?.revision ?? data?.draft?.revision ?? p.draft.revision;
      card.error = null;
      ctx.adoptDraftData(data, {
        noticeText: t('已撤销到 v{revision}', { revision: card.undoneRevision }),
      });
      render();
    } catch (error) {
      if (plan() !== p || p.draft?.id !== card.appliedDraftId) return;
      card.busy = false;
      if (error?.code === 'draft_stale') {
        card.error = { code: 'draft_stale', message: t('草稿已在别处更新，已刷新；请重新操作。') };
        const fresh = await refreshFresh(p, (rev) =>
          t('计划已更新到 v{revision}，请重新确认。', { revision: rev }),
        );
        if (fresh) render();
        return;
      }
      card.error = cardError(error);
      render();
    }
  }

  function chooseCandidate(card, index) {
    const candidate = Array.isArray(card.candidates) ? card.candidates[index] : null;
    const p = plan();
    if (!candidate || !p?.draft?.id) return;
    const resolved = resolveCandidate({
      instruction: card.baseInstruction,
      selectedNodeId: card.baseSelectedNodeId,
      candidate,
      error: card.error,
      models: ctx.getModels(p.draft),
    });
    card.resolution = { candidate, label: resolved.label || candidate.label };
    card.instruction = resolved.instruction;
    card.selectedNodeId = resolved.selectedNodeId;
    void runPreview(card, p, {
      instruction: card.instruction,
      selectedNodeId: card.selectedNodeId,
      replan: card.kind === 'replan',
      forced: true,
    }).then((outcome) => {
      if (outcome !== 'preview' && card.status !== 'loading') {
        card.resolution = null;
        card.original = null;
        render();
      }
    });
  }

  function clearCandidateResolution(card) {
    card.resolution = null;
    card.instruction = card.baseInstruction;
    card.selectedNodeId = card.baseSelectedNodeId;
    if (card.original) {
      card.status = card.original.status;
      card.error = { ...card.original.error };
      card.candidates = card.original.candidates.slice();
    }
    render();
  }

  function dismissCard(card) {
    const at = cards.indexOf(card);
    if (at === -1) return;
    if (['applied', 'undone'].includes(card.status)) return;
    cards.splice(at, 1);
    render();
  }

  function handleAction(action, btn) {
    const box = btn.closest?.('.patch-card');
    const card = box ? cardById(box.dataset.cardId) : null;
    if (!card) return;
    if (action === 'patch-apply') return void applyCard(card);
    if (action === 'patch-apply-confirm') {
      if (card.status === 'running' || card.status === 'stale') {
        return void saveCardAsNewDraft(card);
      }
      return void applyCard(card, { riskAck: true });
    }
    if (action === 'patch-risk-cancel') {
      card.riskPending = false;
      render();
      return undefined;
    }
    if (action === 'patch-cancel') return dismissCard(card);
    if (action === 'patch-undo') return void undoCard(card);
    if (action === 'patch-candidate') {
      return chooseCandidate(card, Number(btn.dataset.candidateIndex));
    }
    if (action === 'patch-candidate-clear') return clearCandidateResolution(card);
    if (action === 'patch-suggestion') {
      ctx.setComposerText?.(btn.textContent || '');
      return undefined;
    }
    if (action === 'patch-save-new') return void saveCardAsNewDraft(card);
    if (action === 'patch-target') {
      ctx.setSelectedNode?.(btn.dataset.nodeId || '', { source: 'card' });
      return undefined;
    }
    return undefined;
  }

  function bind() {
    if (bound) return;
    const box = document.getElementById('patch-cards');
    if (!box) return;
    bound = true;
    box.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
      if (!btn || btn.disabled) return;
      event.stopPropagation();
      handleAction(btn.dataset.action, btn);
    });
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const cardEl = event.target instanceof Element ? event.target.closest('.patch-card') : null;
      const card = cardEl ? cardById(cardEl.dataset.cardId) : null;
      if (card?.riskPending) {
        event.preventDefault();
        card.riskPending = false;
        render();
      }
    });
  }

  function clearAll() {
    cards.length = 0;
    render();
  }

  function clearForDraft(draftId) {
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      if (cards[i].draftId !== draftId && cards[i].appliedDraftId !== draftId) cards.splice(i, 1);
    }
    render();
  }

  function syncAfterExternalUpdate() {
    /* 外部更新（计划卡/右栏/SSE）后刷新卡片高亮与目标；已应用卡撤销状态随草稿版本变化。 */
    render();
  }

  function planCardHasUndo(draftNow) {
    return !planCardShowsUndo(cards, draftNow);
  }

  function visibleCount() {
    return cards.length;
  }

  return {
    bind,
    render,
    handleComposerInput,
    clearAll,
    clearForDraft,
    syncAfterExternalUpdate,
    planCardHasUndo,
    visibleCount,
    getCards: () => cards,
  };
}
