/**
 * Phase F3 共享审批处置服务（线程审批卡与收件箱共用）。
 * 同一 runId+nodeId 在途请求合并为一个 Promise，避免两处入口重复发请求。
 */
import { approvalActionFor, approvalEndpoint } from './approval-model.js';

export function createApprovalService({ request, onSettled = () => {} } = {}) {
  const inFlight = new Map();
  const listeners = new Set();

  function emit(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* 单个订阅者出错不影响主流程 */
      }
    }
  }

  async function decide({ runId, nodeId, action, note = '' } = {}) {
    const verb = approvalActionFor(action);
    if (!verb || !runId || !nodeId) {
      const error = new Error('approval_action_invalid');
      error.code = 'approval_action_invalid';
      error.message = '动作不适用于这次人工确认';
      throw error;
    }
    const lockKey = `${runId}:${nodeId}`;
    if (inFlight.has(lockKey)) {
      const shared = inFlight.get(lockKey);
      // 同动作重复点击复用同一请求；相反动作并发时明确拒绝，避免把批准显示成拒绝。
      if (shared.verb === verb) return shared.promise;
      const error = new Error('这项确认正在处理中，请等待结果。');
      error.code = 'approval_action_inflight';
      error.status = 409;
      throw error;
    }
    const path = approvalEndpoint(runId, nodeId, verb);
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 200) : '';
    const promise = Promise.resolve()
      .then(async () => {
        emit({ type: 'pending', runId, nodeId, action: verb });
        let data;
        try {
          data = await request(path, {
            method: 'POST',
            body: { note: cleanNote },
            timeout: 45_000,
          });
        } catch (error) {
          emit({ type: 'failed', runId, nodeId, action: verb, error });
          throw error;
        }
        emit({ type: 'settled', runId, nodeId, action: verb, data });
        try {
          await Promise.resolve(onSettled({ runId, nodeId, action: verb, data }));
        } catch {
          /* 订阅回调失败不影响已落库的审批结果 */
        }
        return data;
      })
      .finally(() => {
        inFlight.delete(lockKey);
      });
    inFlight.set(lockKey, { verb, promise });
    return promise;
  }

  return {
    decide,
    isBusy: (runId, nodeId) => inFlight.has(`${runId}:${nodeId}`),
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    size: () => inFlight.size,
  };
}
