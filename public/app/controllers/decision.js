/* icolink · 用户确认控制器（C-03）
   在已完成正式运行上记录「接受 / 需修改 / 拒绝」结论（可附备注），并展示
   当前 userDecision；提交后刷新运行视图与已打开的统计页。
   不适用于未完成运行/trial；无权限或非法载荷由服务端拒绝并显示可读错误。 */

import { t } from '../../i18n.js';
import { openSheet } from '../dom.js';

const DECISIONS = ['accepted', 'modified', 'rejected'];
const DECISION_TEXT = {
  accepted: '已接受',
  modified: '需修改',
  rejected: '已拒绝',
};

function decisionText(decision) {
  return t(DECISION_TEXT[decision] || decision || '尚未确认');
}

function timeText(value) {
  const at = Date.parse(String(value || ''));
  return Number.isFinite(at) ? new Date(at).toLocaleString() : String(value || '');
}

/** 运行是否可以记录用户确认：已结束的正式运行，或正停在决定闸门上的正式运行。 */
export function canDecideRun(run) {
  if (!run || typeof run !== 'object') return false;
  if (run.kind === 'trial') return false;
  if (run.decisionGate?.pending === true) return true;
  return ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state || ''));
}

/** 当前确认的展示句；旧记录没有 userDecision 时明确写「尚未确认」。 */
export function decisionSummaryText(run) {
  const decision = run?.userDecision;
  if (!decision || !DECISIONS.includes(decision.decision)) {
    if (run?.decisionGate?.pending === true) {
      return t('等待用户决定（接受 / 需修改 / 拒绝）');
    }
    if (run?.decisionGate?.timedOut === true) {
      return t('决定闸门已超时（未记录用户确认）');
    }
    return t('尚未记录用户确认（接受 / 需修改 / 拒绝）');
  }
  const bits = [t('用户确认：{decision}', { decision: decisionText(decision.decision) })];
  if (decision.note) bits.push(t('备注：{note}', { note: decision.note }));
  if (decision.at) bits.push(t('时间：{at}', { at: timeText(decision.at) }));
  if (run.reworkRunId) bits.push(t('返工运行：{id}', { id: run.reworkRunId }));
  return bits.join(' · ');
}

export function createDecisionController(ctx) {
  const { request, notify, errorText, state, ui } = ctx;
  let busy = false;

  function setBusy(next) {
    busy = next;
    for (const button of [ui.decisionAccept, ui.decisionModified, ui.decisionReject]) {
      if (!button) continue;
      button.disabled = next;
      button.setAttribute('aria-busy', next ? 'true' : 'false');
    }
    if (ui.decisionCancel) ui.decisionCancel.disabled = next;
    if (ui.decisionRework) ui.decisionRework.disabled = next;
  }

  function showError(message) {
    if (!ui.decisionError) return;
    ui.decisionError.textContent = message || '';
    ui.decisionError.hidden = !message;
  }

  function refreshCurrent(run) {
    if (ui.decisionCurrent) ui.decisionCurrent.textContent = decisionSummaryText(run);
    if (ui.decisionNote && run?.userDecision?.note) {
      ui.decisionNote.value = run.userDecision.note;
    }
    if (ui.decisionRework) {
      ui.decisionRework.hidden = !(run?.userDecision?.decision === 'modified' && !run?.reworkRunId);
    }
  }

  function render(run) {
    const formal = Boolean(run) && run.kind !== 'trial';
    const applicable = canDecideRun(run);
    if (ui.decisionBtn) {
      ui.decisionBtn.hidden = !applicable;
      const decision = run?.userDecision?.decision;
      if (ui.decisionCount) {
        ui.decisionCount.textContent =
          applicable && DECISIONS.includes(decision) ? decisionText(decision) : '';
      }
    }
    if (!ui.roDecision) return;
    if (!run) {
      ui.roDecision.hidden = true;
      ui.roDecision.textContent = '';
      return;
    }
    const completed =
      ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state)) ||
      run?.decisionGate?.pending === true;
    if (!completed) {
      ui.roDecision.hidden = true;
      ui.roDecision.textContent = '';
      return;
    }
    ui.roDecision.hidden = false;
    if (!formal) {
      ui.roDecision.textContent = t('试运行不支持用户确认，也不计入正式统计。');
      return;
    }
    ui.roDecision.textContent = decisionSummaryText(run);
  }

  function open() {
    const run = state.run;
    if (!canDecideRun(run)) return;
    showError('');
    if (ui.decisionNote) ui.decisionNote.value = run.userDecision?.note || '';
    refreshCurrent(run);
    if (ui.decisionDialog) openSheet(ui.decisionDialog);
  }

  function close() {
    if (!ui.decisionDialog) return;
    if (typeof ui.decisionDialog.close === 'function') ui.decisionDialog.close();
    else ui.decisionDialog.removeAttribute('open');
  }

  async function submit(decision) {
    if (busy) return;
    const run = state.run;
    if (!run?.id) return;
    if (!canDecideRun(run)) {
      showError(t('只有已完成的正式运行（或等待用户决定的运行）才能记录用户确认。'));
      return;
    }
    if (!DECISIONS.includes(decision)) {
      showError(t('确认结论只能是接受、需修改或拒绝。'));
      return;
    }
    const note = String(ui.decisionNote?.value || '').trim();
    if (note.length > 200) {
      showError(t('备注最多 200 字。'));
      return;
    }
    setBusy(true);
    showError('');
    const runId = run.id;
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}/decision`, {
        method: 'POST',
        body: { decision, note },
      });
      if (data?.run && state.run?.id === runId) ctx.applyRun(data.run);
      notify(t('已记录用户确认：{decision}', { decision: decisionText(decision) }));
      close();
      ctx.refreshStats?.();
    } catch (error) {
      const message = errorText ? errorText(error) : t(error?.message || error || '');
      showError(message);
      notify(message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function startRework() {
    if (busy) return;
    const run = state.run;
    if (!run?.id) return;
    if (run.userDecision?.decision !== 'modified') {
      showError(t('只有标记为「需修改」的正式运行才能发起返工。'));
      return;
    }
    setBusy(true);
    showError('');
    try {
      const data = await request(`/api/runs/${encodeURIComponent(run.id)}/rework`, {
        method: 'POST',
        body: {},
      });
      if (data?.parent && state.run?.id === run.id) ctx.applyRun?.(data.parent);
      notify(t('已发起返工运行：{id}', { id: data?.run?.id || '' }));
      close();
      if (data?.run?.id && typeof ctx.loadRun === 'function') await ctx.loadRun(data.run.id);
      ctx.refreshStats?.();
    } catch (error) {
      const message = errorText ? errorText(error) : t(error?.message || error || '');
      showError(message);
      notify(message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function bind() {
    ui.decisionBtn?.addEventListener('click', open);
    ui.closeDecision?.addEventListener('click', close);
    ui.decisionCancel?.addEventListener('click', close);
    ui.decisionAccept?.addEventListener('click', () => submit('accepted'));
    ui.decisionModified?.addEventListener('click', () => submit('modified'));
    ui.decisionReject?.addEventListener('click', () => submit('rejected'));
    ui.decisionRework?.addEventListener('click', () => startRework());
  }

  return { bind, render, open, close, submit, startRework };
}
