/**
 * 前端 store 同步层（批次 1a）：
 * - seq 校验：快照重置序号，重复忽略，跳号触发 GET graph 重同步；
 * - 轮询兜底：长时间没有事件时低频拉取 graph；
 * - 传输仍由现有 run-stream 的 fetch SSE 持有，本模块只消费事件与按需拉取。
 */

import { serverEventToAction } from './entities.js';

const SNAPSHOT_TYPES = new Set(['graph.snapshot', 'run.snapshot', 'thread.snapshot']);
const DEFAULT_POLL_MS = 10_000;
const DEFAULT_STALE_MS = 14_000;

/** 纯 seq 判定：返回 { decision: 'accept'|'ignore'|'resync', lastSeq }。 */
export function seqDecision(lastSeq, event) {
  const seq = event && Number.isInteger(event.seq) ? event.seq : null;
  if (seq === null) return { decision: 'accept', lastSeq: lastSeq ?? null };
  const type = event.type || '';
  if (SNAPSHOT_TYPES.has(type)) return { decision: 'accept', lastSeq: seq };
  if (lastSeq === null || lastSeq === undefined) return { decision: 'accept', lastSeq: seq };
  if (seq === lastSeq + 1) return { decision: 'accept', lastSeq: seq };
  if (seq <= lastSeq) return { decision: 'ignore', lastSeq };
  return { decision: 'resync', lastSeq };
}

export function mapServerEvent(event) {
  return serverEventToAction(event);
}

// eslint-disable-next-line max-lines-per-function -- 同步层（seq/轮询/重同步/在途丢弃）集中一个闭包，便于共享代号与定时器状态。
export function createGraphSync({
  store,
  requestGraph,
  requestThread,
  now = () => Date.now(),
  setPollTimer = (fn, ms) => {
    const id = setInterval(fn, ms);
    if (typeof id?.unref === 'function') id.unref();
    return id;
  },
  clearPollTimer = (id) => clearInterval(id),
} = {}) {
  let activeRunId = '';
  let activeThreadId = '';
  let lastSeq = null;
  let lastEventAt = 0;
  let resyncSeq = 0;
  let resyncBusy = false;
  let pollTimer = null;
  let pollRunId = '';
  // 同步代号：activate/stop 时递增，用来丢弃清空会话/切换运行后在途返回的旧图响应；
  // loadGraphSeq 让同一时刻只有最后一次 loadGraph 能写入 store（例如快速切换历史回合）。
  let generation = 0;
  let loadGraphSeq = 0;

  function setStatus(runId, status) {
    if (!runId) return;
    store.dispatch({ type: 'sync/status', runId, status });
  }

  function resetSeq(threadId = activeThreadId) {
    lastSeq = null;
    if (threadId) activeThreadId = threadId;
  }

  function activate(runId, { threadId = '' } = {}) {
    stop();
    activeRunId = runId || '';
    activeThreadId = threadId || runId || '';
    lastSeq = null;
    lastEventAt = now();
  }

  async function resync(runId = activeRunId) {
    if (!runId || typeof requestGraph !== 'function' || resyncBusy) return;
    resyncBusy = true;
    const seq = (resyncSeq += 1);
    const gen = generation;
    store.dispatch({ type: 'sync/meta', gaps: (store.getState().sync?.gaps || 0) + 1, lastEventAt: now() });
    try {
      const data = await requestGraph(runId);
      if (seq !== resyncSeq || gen !== generation || runId !== activeRunId) return;
      const graphView = data?.graphView || data;
      if (graphView && typeof graphView === 'object') {
        store.dispatch({ type: 'graph/snapshot', runId, graphView });
        lastEventAt = now();
      }
    } catch (error) {
      if (seq !== resyncSeq || gen !== generation) return;
      store.dispatch({
        type: 'graph/error',
        runId,
        error: error?.message || '',
      });
    } finally {
      if (seq === resyncSeq) resyncBusy = false;
    }
  }

  async function loadGraph(runId, { setViewed = false } = {}) {
    if (!runId || typeof requestGraph !== 'function') return null;
    const seq = (loadGraphSeq += 1);
    const gen = generation;
    store.dispatch({ type: 'graph/loading', runId });
    try {
      const data = await requestGraph(runId);
      // 请求在途期间会话被清空/切走，或已有更新的 loadGraph：丢弃这次响应。
      if (seq !== loadGraphSeq || gen !== generation) return null;
      if (!setViewed && activeRunId && runId !== activeRunId) return null;
      const graphView = data?.graphView || data;
      if (graphView && typeof graphView === 'object') {
        store.dispatch({ type: 'graph/snapshot', runId, graphView, setViewed });
        lastEventAt = now();
        return graphView;
      }
      store.dispatch({ type: 'graph/error', runId, error: '' });
      return null;
    } catch (error) {
      if (seq !== loadGraphSeq || gen !== generation) return null;
      store.dispatch({ type: 'graph/error', runId, error: error?.message || '' });
      return null;
    }
  }

  // eslint-disable-next-line complexity -- 事件协议分支集中在一个入口便于顺序校验。
  function handleEvent(event) {
    if (!event || typeof event !== 'object') return false;
    const type = event.type || '';
    const legacyT = event.t || '';
    if (type === 'ping' || legacyT === 'ping') {
      // 心跳也占用服务端 seq：推进本地序号，避免下一次事件被误判为跳号。
      if (Number.isInteger(event.seq) && lastSeq !== null && event.seq === lastSeq + 1) {
        lastSeq = event.seq;
      }
      lastEventAt = now();
      return false;
    }
    if (event.v !== 2) {
      // 旧事件没有 v2 包络：run/end 仍可归并到 store（否则旧流期间 store 会落后）。
      if (legacyT === 'run' || legacyT === 'end') {
        const action = serverEventToAction(event);
        if (action) {
          store.dispatch(action);
          lastEventAt = now();
          if (legacyT === 'end') setStatus(event.run?.id || activeRunId, 'ended');
          return true;
        }
      }
      return false;
    }
    const threadId = event.threadId || activeThreadId || event.runId || activeRunId;
    if (event.runId && activeRunId && event.runId !== activeRunId && !SNAPSHOT_TYPES.has(type)) {
      // 其它运行的增量不写进当前查看中的图。
      return false;
    }
    if (type === 'graph.snapshot' || type === 'run.snapshot' || SNAPSHOT_TYPES.has(type)) {
      if (event.runId) activeRunId = activeRunId || event.runId;
    }
    if (threadId && threadId !== activeThreadId && !threadId.startsWith(activeRunId)) {
      const stored = store.getState().sync?.lastSeqByThread?.[threadId];
      if (stored !== undefined) lastSeq = stored;
    }
    const verdict = seqDecision(lastSeq, event);
    if (verdict.decision === 'ignore') return false;
    if (verdict.decision === 'resync') {
      // 记下已观察到的 seq，避免 REST 重同步后后续每个事件都再次被判跳号。
      lastSeq = Number.isInteger(event.seq) ? event.seq : lastSeq;
      lastEventAt = now();
      store.dispatch({
        type: 'sync/meta',
        lastEventAt,
        ...(threadId ? { threadId, lastSeq } : {}),
      });
      resync(event.runId || activeRunId);
      return false;
    }
    lastSeq = verdict.lastSeq;
    if (threadId) activeThreadId = threadId;
    lastEventAt = now();
    store.dispatch({
      type: 'sync/meta',
      lastEventAt,
      ...(threadId ? { threadId, lastSeq: verdict.lastSeq } : {}),
    });
    const action = serverEventToAction(event);
    if (action) store.dispatch(action);
    if (type === 'run.end' || event.t === 'end') {
      setStatus(event.runId || activeRunId, 'ended');
      stopPolling();
    }
    return Boolean(action);
  }

  async function loadThread(threadId) {
    if (!threadId || typeof requestThread !== 'function') return null;
    try {
      const data = await requestThread(threadId);
      if (data && data.threadId) store.dispatch({ type: 'thread/snapshot', thread: data });
      return data;
    } catch {
      return null;
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      try {
        clearPollTimer(pollTimer);
      } catch {
        /* 忽略 */
      }
      pollTimer = null;
    }
    pollRunId = '';
  }

  function startPolling(runId, { pollMs = DEFAULT_POLL_MS, staleMs = DEFAULT_STALE_MS } = {}) {
    stopPolling();
    if (!runId || typeof requestGraph !== 'function') return;
    pollRunId = runId;
    const tick = () => {
      if (pollRunId !== runId) return;
      if (now() - lastEventAt < staleMs) return;
      resync(runId);
    };
    pollTimer = setPollTimer(tick, pollMs);
  }

  function stop() {
    stopPolling();
    generation += 1;
    loadGraphSeq += 1;
    resyncSeq += 1;
    resyncBusy = false;
    activeRunId = '';
    activeThreadId = '';
    lastSeq = null;
  }

  function markReconnect(runId = activeRunId) {
    lastSeq = null;
    lastEventAt = now();
    if (runId) setStatus(runId, 'streaming');
  }

  return {
    activate,
    resetSeq,
    handleEvent,
    resync,
    loadGraph,
    loadThread,
    startPolling,
    stopPolling,
    markReconnect,
    stop,
    getState: () => ({ activeRunId, activeThreadId, lastSeq, lastEventAt }),
  };
}
