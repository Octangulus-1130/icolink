/** Phase 4：节点级操作统一服务（CLI / MCP 共用）。 */
import { HttpError } from '../security.js';
import { readSanitizedRun } from '../store/sanitizers.js';

function requireRun(core, runId) {
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(id)) {
    throw new HttpError(404, '找不到这次运行', 'run_missing');
  }
  const run = core.store?.get?.(id) || readSanitizedRun(core.store, id);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  return run;
}

export function approveNode(core, runId, nodeId, decision, note = '') {
  const run = requireRun(core, runId);
  if (typeof core.orchestrator?.resolveApproval !== 'function') {
    throw new HttpError(409, '当前服务不支持人工确认', 'approval_runtime_unavailable');
  }
  if (typeof note === 'string' && note.trim().length > 200) {
    throw new HttpError(400, '备注不能超过 200 字', 'approval_note_invalid');
  }
  const result = core.orchestrator.resolveApproval(
    run.id,
    nodeId,
    decision === 'reject' ? 'reject' : 'approve',
    note,
  );
  return { ...result, run: result.run || core.store.get(run.id) };
}

export async function rerunNode(core, runId, nodeId, { note = '', harnessIds = [] } = {}) {
  const run = requireRun(core, runId);
  if (typeof core.orchestrator?.rerunTask !== 'function') {
    throw new HttpError(409, '当前服务不支持节点重跑', 'node_rerun_unavailable');
  }
  const next = await core.orchestrator.rerunTask(run.id, nodeId, {
    note: typeof note === 'string' ? note.slice(0, 200) : '',
    harnessIds: Array.isArray(harnessIds) ? harnessIds.filter((x) => typeof x === 'string').slice(0, 8) : [],
  });
  return { run: next };
}

export function reassignNode(core, runId, nodeId, harnessId, note = '') {
  const run = requireRun(core, runId);
  if (typeof core.orchestrator?.reassignNode !== 'function') {
    throw new HttpError(409, '当前服务不支持节点改派', 'node_reassign_unavailable');
  }
  return core.orchestrator.reassignNode(run.id, nodeId, harnessId, note);
}

export function steerNode(core, runId, nodeId, text) {
  const run = requireRun(core, runId);
  if (typeof core.orchestrator?.steerNode !== 'function') {
    throw new HttpError(409, '当前服务不支持节点插话', 'node_steer_unavailable');
  }
  return core.orchestrator.steerNode(run.id, nodeId, text);
}
