/**
 * 前端 store 派生选择器（批次 1a）：画布/检查器/联动/兼容 facade 只从这里读。
 * 纯函数，不读 DOM、不改状态。
 */

export function selectActiveRunId(state) {
  return state?.activeRunId || '';
}

export function selectViewedRunId(state) {
  return state?.ui?.viewedTurnRunId || state?.viewedRunId || state?.activeRunId || '';
}

export function selectActiveRun(state) {
  const id = selectActiveRunId(state);
  return id ? state.runs?.[id] || null : null;
}

export function selectRun(state, runId) {
  return runId ? state?.runs?.[runId] || null : null;
}

export function selectGraphView(state, runId) {
  return runId ? state?.graphViews?.[runId] || null : null;
}

export function selectViewedGraphView(state) {
  return selectGraphView(state, selectViewedRunId(state));
}

export function selectGraphState(state, runId) {
  const id = runId || selectViewedRunId(state);
  return (
    (id ? state?.graphState?.[id] : null) || {
      status: id ? 'idle' : 'empty',
      error: '',
    }
  );
}

export function selectSelectedNodeId(state) {
  return state?.ui?.selectedNodeId || null;
}

export function selectSelectedNode(state) {
  const nodeId = selectSelectedNodeId(state);
  if (!nodeId) return null;
  const view = selectViewedGraphView(state);
  return (view?.nodes || []).find((node) => node.id === nodeId) || null;
}

export function selectNodeByStepId(state, stepId, runId = '') {
  if (!stepId) return null;
  const view = selectGraphView(state, runId || selectViewedRunId(state));
  if (!view) return null;
  const nodeId = view.stepMap?.[stepId] || '';
  if (nodeId) {
    const found = (view.nodes || []).find((node) => node.id === nodeId);
    if (found) return found;
  }
  return (
    (view.nodes || []).find(
      (node) => node.stepId === stepId || (Array.isArray(node.stepIds) && node.stepIds.includes(stepId)),
    ) || null
  );
}

export function selectThread(state, threadId) {
  return threadId ? state?.threads?.byId?.[threadId] || null : null;
}

export function selectThreadTurns(state, threadId) {
  return selectThread(state, threadId)?.turns || [];
}

export function selectRunIsTerminal(state, runId) {
  const run = selectRun(state, runId) || selectActiveRun(state);
  return ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run?.state || ''));
}

export function selectPendingSummary(state) {
  const view = selectViewedGraphView(state);
  const counts = view?.counts || { total: 0, done: 0, failed: 0, active: 0 };
  return {
    total: counts.total || 0,
    done: counts.done || 0,
    failed: counts.failed || 0,
    active: counts.active || 0,
    needsHuman: counts.needsHuman || 0,
  };
}

/** 兼容旧控制器/旧 `state.run` 读法：从 store 派生旧字段。 */
export function selectCompatRunState(state) {
  const run = selectActiveRun(state);
  return {
    run,
    currentRunId: run?.id || state?.activeRunId || null,
    liveRunId: run && ['QUEUED', 'RUNNING', 'RETRYING', 'PENDING'].includes(run.state || '') ? run.id : null,
    threadTurns: selectThreadTurns(state, run?.threadId || run?.id || ''),
    viewedRunId: selectViewedRunId(state),
  };
}

/** 当前计划卡草稿（含规划阶段/风险确认等 UI 元数据），与草稿图共享同一 Store。 */
export function selectDraftPlan(state) {
  return state?.draftPlan || null;
}

export function selectDraftSelectedNodeId(state) {
  return state?.ui?.draftSelectedNodeId || '';
}
