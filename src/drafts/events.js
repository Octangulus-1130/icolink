/** 线程级事件总线（Phase 1 内存环形缓冲；Phase 2 的 threads/:id/stream 直接复用）。 */
export function createThreadEventBus({ maxPerThread = 500 } = {}) {
  const threads = new Map();

  function stateOf(threadId) {
    if (!threads.has(threadId)) {
      threads.set(threadId, { seq: 0, events: [], listeners: new Set() });
    }
    return threads.get(threadId);
  }

  return {
    publish({ threadId, runId = '', draftId = '', type, payload = {} }) {
      const tid = String(threadId || '');
      if (!tid) return null;
      const state = stateOf(tid);
      state.seq += 1;
      const event = {
        v: 2,
        seq: state.seq,
        ts: new Date().toISOString(),
        threadId: tid,
        runId: runId || '',
        draftId: draftId || '',
        type,
        payload,
      };
      state.events.push(event);
      if (state.events.length > maxPerThread) state.events.splice(0, state.events.length - maxPerThread);
      for (const listener of [...state.listeners]) {
        try {
          listener(event);
        } catch {
          /* 单个订阅者异常不影响发布 */
        }
      }
      return event;
    },
    subscribe(threadId, listener) {
      const state = stateOf(String(threadId || ''));
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    recent(threadId, { afterSeq = 0, limit = 200 } = {}) {
      const state = threads.get(String(threadId || ''));
      if (!state) return { events: [], seq: 0 };
      return {
        events: state.events.filter((e) => e.seq > afterSeq).slice(-Math.max(1, Math.min(500, limit))),
        seq: state.seq,
      };
    },
  };
}

export function ensureThreadBus(core) {
  if (!core.threadEvents || typeof core.threadEvents.publish !== 'function') {
    core.threadEvents = createThreadEventBus();
  }
  return core.threadEvents;
}

export function slimDraftForEvent(draft) {
  if (!draft) return null;
  const json = JSON.stringify(draft);
  if (Buffer.byteLength(json, 'utf8') <= 32 * 1024) return draft;
  return {
    ...draft,
    truncated: true,
    graph: {
      tasks: (draft.graph?.tasks || []).map((node) => ({
        ...node,
        description: typeof node.description === 'string' ? node.description.slice(0, 200) : '',
      })),
    },
  };
}
