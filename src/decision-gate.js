/**
 * 用户决定闸门（P1-6 批次 3）。
 *
 * 产品定位仍是本地单用户。「接受结论 / 需修改 / 拒绝」原本只作用于已经结束的
 * 正式运行；这里做两件小而明确的事：
 * 1. 把「哪些运行可以记录确认」收敛成服务端也遵守的规则——只有终态正式运行
 *    （或正停在决定闸门上的运行）可以记录，试运行与进行中的运行一律拒绝；
 * 2. 提供可选的工作流决定闸门：默认关闭；设置里开启后，带工作流归属的正式运行
 *    在收尾前进入 `decisionGate.pending=true`，等待用户通过现有确认接口做决定
 *    才走最终判定（接受 / 拒绝都收尾，取消会叫醒等待者）。
 *
 * 闸门只保存一份等待器在内存里，和预算闸门同一模式：取消、清理都必须叫醒它，
 * 否则运行会永远挂着。进程重启后运行仍由现有孤儿收尾流程按 FAILED/CANCELLED
 * 处理，不伪装成「还在等人点」。
 */

import { TERMINAL_STATES } from './status.js';

export const DECISION_GATE_DEFAULT = Object.freeze({ enabled: false });

/** 服务端记录用户确认前的统一校验（UI 与路由共用同一规则）。 */
export function canRecordDecision(run) {
  if (!run || typeof run !== 'object') {
    return { ok: false, status: 404, code: 'run_missing', error: '找不到这次运行' };
  }
  if (run.kind === 'trial') {
    return {
      ok: false,
      status: 409,
      code: 'decision_trial_not_allowed',
      error: '试运行不支持用户确认，也不计入正式统计。',
    };
  }
  const running = !TERMINAL_STATES.includes(String(run.state || ''));
  if (run.decisionGate?.pending === true && running) {
    return { ok: true, gated: true };
  }
  if (running) {
    return {
      ok: false,
      status: 409,
      code: 'decision_run_not_finished',
      error: '只有已完成的正式运行（或正在等待用户决定的运行）才能记录用户确认。',
    };
  }
  return { ok: true, gated: false };
}

/** 这次运行在收尾前是否应停在用户决定闸门。 */
export function decisionGateApplies(run, settings) {
  if (!run || typeof run !== 'object') return false;
  if (run.kind === 'trial') return false;
  if (!run.workflowId) return false;
  if (run.userDecision) return false;
  if (run.decisionGate?.required === true) return false;
  return settings?.decisionGate?.enabled === true;
}

/** 归一化落盘的闸门快照：只保留固定字段，避免任意对象被写进运行记录。 */
export function sanitizeDecisionGate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max = 40) =>
    typeof value === 'string'
      ? value
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, max)
      : '';
  const decision = ['accepted', 'modified', 'rejected'].includes(raw.decision) ? raw.decision : '';
  return {
    required: raw.required === true,
    pending: raw.pending === true,
    verdictState: ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(raw.verdictState)
      ? raw.verdictState
      : '',
    verdictOutcome: ['ok', 'partial', 'failed', 'cancelled', 'timed_out'].includes(raw.verdictOutcome)
      ? raw.verdictOutcome
      : '',
    requestedAt: text(raw.requestedAt, 40),
    resolvedAt: text(raw.resolvedAt, 40),
    decision,
    cancelled: raw.cancelled === true,
  };
}

export function createDecisionGates() {
  const waiters = new Map();

  function wait(runId) {
    const existing = waiters.get(runId);
    if (existing) return existing.promise;
    let resolveIn;
    let resolveDone;
    const promise = new Promise((resolve) => {
      resolveIn = resolve;
    });
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    waiters.set(runId, { promise, resolve: resolveIn, done, resolveDone, resolved: false });
    return promise;
  }

  function resolve(runId, payload = {}) {
    const waiter = waiters.get(runId);
    if (!waiter || waiter.resolved) return null;
    waiter.resolved = true;
    const safe = payload && typeof payload === 'object' ? payload : {};
    waiter.resolve({
      decision: ['accepted', 'modified', 'rejected'].includes(safe.decision) ? safe.decision : '',
      note: typeof safe.note === 'string' ? safe.note.slice(0, 200) : '',
      ...(safe.cancelled === true ? { cancelled: true } : {}),
    });
    return waiter.done;
  }

  function finish(runId, finalRun = null) {
    const waiter = waiters.get(runId);
    if (!waiter) return false;
    if (!waiter.resolved) {
      waiter.resolved = true;
      waiter.resolve({ cancelled: true });
    }
    waiters.delete(runId);
    waiter.resolveDone(finalRun);
    return true;
  }

  function has(runId) {
    return waiters.has(runId);
  }

  return { wait, resolve, finish, has, size: () => waiters.size };
}
