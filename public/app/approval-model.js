/**
 * Phase F3 纯模型：审批卡状态/动作映射与文案推导（不读 DOM、不发请求）。
 * 只根据公开 run.approvals 记录推导显示状态；绝不伪造批准或 userDecision。
 */
import { t } from '../i18n.js';

export const APPROVAL_TIMEOUT_LABEL = {
  cancel: '超时后取消',
  complete: '超时后继续（不计为批准）',
};

export const APPROVAL_RESULT_LABEL = {
  approved: '已批准',
  rejected: '已拒绝',
  timeout_cancel: '已超时 · 已取消',
  timeout_complete: '已超时 · 继续执行（未批准）',
  cancelled: '已取消',
  orphan_interrupted: '进程中断 · 未批准',
};

export const APPROVAL_STATUS_LABEL = {
  pending: '等待批准',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
  cancelled: '已取消',
  orphaned: '已中断',
};

export function approvalActionFor(action) {
  return action === 'reject' ? 'reject' : action === 'approve' ? 'approve' : '';
}

/** 与服务端 approval-runtime 一致：approve/reject 接口按节点路径调用。 */
export function approvalEndpoint(runId, nodeId, action) {
  const verb = approvalActionFor(action);
  if (!runId || !nodeId || !verb) return '';
  return `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/${verb}`;
}

export function approvalExpiredByClock(approval, now = Date.now()) {
  const at = Date.parse(String(approval?.expiresAt || ''));
  return Number.isFinite(at) && at > 0 && at <= now;
}

export function formatRemaining(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value <= 0) return t('已到时间');
  const total = Math.round(value / 1000);
  if (total < 60) return t('剩余 {n} 秒', { n: total });
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return t('剩余 {m} 分 {s} 秒', { m: minutes, s: String(total % 60).padStart(2, '0') });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('剩余 {h} 小时 {m} 分', { h: hours, m: minutes % 60 });
  return t('剩余 {d} 天 {h} 小时', { d: Math.floor(hours / 24), h: hours % 24 });
}

/**
 * 单个审批记录的显示模型。
 * phase：pending / expired-clock（本地到点但后端仍 pending，禁用按钮并等待刷新）/
 * approved / rejected / expired / cancelled / orphaned。
 */
// eslint-disable-next-line complexity -- 单条审批卡的状态/剩余时间/结果标签逐项映射，集中一处便于核对。
export function approvalCardModel(approval, { runId = '', node = null, now = Date.now() } = {}) {
  if (!approval || typeof approval !== 'object' || !approval.nodeId) return null;
  const rawStatus = String(approval.status || 'pending');
  const clockExpired = rawStatus === 'pending' && approvalExpiredByClock(approval, now);
  const phase = clockExpired ? 'expired-clock' : rawStatus;
  const pending = rawStatus === 'pending' && !clockExpired;
  const expiredAt = Date.parse(String(approval.expiresAt || ''));
  const remainingMs = Number.isFinite(expiredAt) ? Math.max(0, expiredAt - now) : null;
  const timeoutAction = approval.timeoutAction === 'complete' ? 'complete' : 'cancel';
  const when = approval.when === 'after' ? 'after' : 'before';
  const title = node?.title || t('人工确认');
  const prompt = String(approval.prompt || '').trim() || t('这个步骤需要你确认后才会继续。');
  const scopeBits = [
    when === 'before' ? t('执行前确认') : t('执行后确认'),
    node?.assignedHarness ? t('执行者：{name}', { name: node.assignedHarness }) : '',
  ].filter(Boolean);
  const resultKey = phase === 'expired' ? approval.decision || 'timeout_cancel' : approval.decision || '';
  let resultLabel = '';
  if (!pending) {
    if (phase === 'expired') {
      resultLabel = t(
        APPROVAL_RESULT_LABEL[resultKey] ||
          (timeoutAction === 'complete' ? 'timeout_complete' : 'timeout_cancel'),
      );
    } else if (phase === 'approved' || phase === 'rejected') {
      resultLabel = t(APPROVAL_STATUS_LABEL[phase]);
    } else if (phase === 'orphaned' || phase === 'cancelled') {
      resultLabel = t(APPROVAL_RESULT_LABEL[resultKey] || APPROVAL_STATUS_LABEL[phase]);
    } else if (phase === 'expired-clock') {
      resultLabel = t('已到超时时间，等待服务端收尾');
    }
  }
  return {
    runId,
    nodeId: approval.nodeId,
    title,
    prompt,
    status: rawStatus,
    phase,
    pending,
    clockExpired,
    when,
    timeoutAction,
    timeoutLabel: t(APPROVAL_TIMEOUT_LABEL[timeoutAction]),
    scopeText: scopeBits.join(' · '),
    riskText: t('批准后该节点会继续执行；拒绝会阻断节点并标记为已拒绝。'),
    requestedAt: approval.requestedAt || '',
    expiresAt: approval.expiresAt || '',
    remainingMs,
    remainingText:
      pending && remainingMs !== null ? formatRemaining(remainingMs) : clockExpired ? t('超时时间已过') : '',
    resultLabel,
    note: approval.note || '',
    decision: approval.decision || '',
    decidedBy: approval.decidedBy || '',
    actions: pending ? ['approve', 'reject'] : [],
    canApprove: pending,
    canReject: pending,
    canLocate: Boolean(approval.nodeId),
  };
}

export function approvalListModels(run, graphView = null, now = Date.now()) {
  const list = Array.isArray(run?.approvals) ? run.approvals : [];
  const nodes = Array.isArray(graphView?.nodes) ? graphView.nodes : [];
  return list
    .map((approval) => {
      const node = nodes.find((item) => item.id === approval?.nodeId) || null;
      return approvalCardModel(approval, { runId: run?.id || '', node, now });
    })
    .filter(Boolean);
}

/** 错误归类：409 过期/已决定/不可用、网络与权限内联提示使用。 */
export function approvalErrorInfo(error) {
  const status = Number(error?.status) || 0;
  const code = String(error?.code || '');
  if (code === 'approval_expired' || code === 'inbox_item_expired') {
    return { kind: 'expired', message: t('人工确认已过期，不会自动批准；请刷新查看结果。') };
  }
  if (code === 'approval_already_decided') {
    return { kind: 'conflict', message: t('这项确认已被决定，已刷新为最新结果。') };
  }
  if (code === 'approval_orphaned') {
    return { kind: 'orphaned', message: t('等待进程已中断，这次确认不会生效，请重新运行。') };
  }
  if (code === 'approval_not_pending' || code === 'approval_pending_external') {
    return { kind: 'conflict', message: t('当前不可处置：可能已结束或由其它进程持有。') };
  }
  if (code === 'approval_action_inflight') {
    return { kind: 'conflict', message: t('这项确认正在处理中，请等待结果。') };
  }
  if (code === 'approval_action_invalid') {
    return { kind: 'error', message: t('动作不适用于这次人工确认。') };
  }
  if (status === 401 || status === 403) {
    return { kind: 'forbidden', message: t('没有权限执行这个操作。') };
  }
  if (code === 'offline' || code === 'timeout' || (status === 0 && !code)) {
    return { kind: 'offline', message: t('网络中断，操作未确认，请刷新后重试。') };
  }
  if (status === 409) {
    return { kind: 'conflict', message: error?.message ? t(error.message) : t('状态已变化，请刷新。') };
  }
  return { kind: 'error', message: error?.message ? t(error.message) : t('操作失败，请重试。') };
}

/** 提交前按钮状态：busy 时全部禁用，防止重复请求。 */
export function approvalButtonState(model, { busy = false, rejectArmed = false } = {}) {
  const pending = Boolean(model?.pending);
  return {
    approveDisabled: busy || !pending,
    rejectDisabled: busy || !pending,
    approveBusy: busy,
    rejectLabel: rejectArmed ? t('确认拒绝') : t('拒绝'),
    showRejectConfirm: rejectArmed && pending,
  };
}
