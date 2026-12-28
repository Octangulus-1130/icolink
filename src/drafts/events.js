/**
 * 线程级事件总线（Phase 1/2）：进程内环形缓冲 500 条或 2 分钟，
 * 单调 seq（thread 作用域）；threads/:id/stream 通过 afterSeq 续传或发 snapshot reset。
 */
export function createThreadEventBus({ maxPerThread = 500, maxAgeMs = 120_000, maxThreads = 500 } = {}) {
  const threads = new Map();
  let lastSweep = Date.now();

  function stateOf(threadId) {
    if (!threads.has(threadId)) {
      threads.set(threadId, { seq: 0, events: [], listeners: new Set(), lastUsedAt: Date.now() });
    }
    return threads.get(threadId);
  }

  function prune(state, now = Date.now()) {
    while (state.events.length && now - state.events[0].at > maxAgeMs) state.events.shift();
  }

  /** 清理长期空闲且无订阅者的线程状态，并限制总线程状态数，避免进程内存无限增长。 */
  function sweep(now = Date.now(), force = false) {
    if (!force && now - lastSweep < 15_000 && threads.size <= maxThreads) return;
    lastSweep = now;
    for (const [tid, state] of threads) {
      prune(state, now);
      if (state.listeners.size === 0 && now - state.lastUsedAt > maxAgeMs) threads.delete(tid);
    }
    if (threads.size <= maxThreads) return;
    const idle = [...threads.entries()]
      .filter(([, state]) => state.listeners.size === 0)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [tid] of idle) {
      if (threads.size <= maxThreads) break;
      threads.delete(tid);
    }
  }

  /** 是否能用环形缓冲补齐 afterSeq 之后的事件（无缺口）。 */
  function canResume(threadId, afterSeq) {
    const state = threads.get(String(threadId || ''));
    if (!state) return false;
    prune(state);
    if (afterSeq === state.seq) return true;
    if (afterSeq > state.seq) return false;
    if (!state.events.length) return false;
    return state.events[0].seq <= afterSeq + 1;
  }

  return {
    publish({ threadId, runId = '', draftId = '', type, payload = {} }) {
      const tid = String(threadId || '');
      if (!tid) return null;
      const state = stateOf(tid);
      const now = Date.now();
      sweep(now);
      state.seq += 1;
      state.lastUsedAt = now;
      // 所有对外事件 payload 统一脱敏/限长；内部时间戳不进入对外 payload。
      let safePayload = sanitizeEventPayload(payload) ?? {};
      if (Buffer.byteLength(JSON.stringify(safePayload), 'utf8') > 64 * 1024) {
        safePayload = { truncated: true, reason: 'payload_too_large' };
      }
      const event = {
        v: 2,
        seq: state.seq,
        ts: new Date(now).toISOString(),
        threadId: tid,
        runId: runId || '',
        draftId: draftId || '',
        type,
        payload: safePayload,
      };
      // 内部时间戳不进入对外 payload。
      Object.defineProperty(event, 'at', { value: now, enumerable: false });
      state.events.push(event);
      prune(state, now);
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
      state.lastUsedAt = Date.now();
      return () => state.listeners.delete(listener);
    },
    recent(threadId, { afterSeq = 0, limit = 500 } = {}) {
      const state = threads.get(String(threadId || ''));
      if (!state) return { events: [], seq: 0 };
      prune(state);
      return {
        events: state.events.filter((e) => e.seq > afterSeq).slice(-Math.max(1, Math.min(500, limit))),
        seq: state.seq,
      };
    },
    currentSeq(threadId) {
      const state = threads.get(String(threadId || ''));
      return state ? state.seq : 0;
    },
    canResume,
    listenerCount(threadId) {
      const state = threads.get(String(threadId || ''));
      return state ? state.listeners.size : 0;
    },
    stats() {
      let events = 0;
      let listeners = 0;
      sweep(Date.now(), true);
      for (const state of threads.values()) {
        prune(state);
        events += state.events.length;
        listeners += state.listeners.size;
      }
      return { threads: threads.size, events, listeners };
    },
  };
}

export function ensureThreadBus(core) {
  if (!core.threadEvents || typeof core.threadEvents.publish !== 'function') {
    core.threadEvents = createThreadEventBus();
  }
  return core.threadEvents;
}

const SENSITIVE_EVENT_KEY_RE =
  /(?:secret|api[_-]?key|apikey|token|password|passwd|authorization|cookie|headers|credentials|private[_-]?key|raw[_-]?script|fullAccess|acknowledgeFullAccess|confirmations|runClaim)$/i;
const PATH_EVENT_KEYS = new Set(['cwd', 'workspace', 'textPath', 'path']);
const ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const INLINE_PATH_RE =
  /(?:[A-Za-z]:[\\/](?:[^\s"'<>|,;]{1,300})|\\\\[^\s"'<>|,;]{1,300}|\/(?:Users|home|tmp|var|etc|opt|root|mnt|private|workspace)\/[^\s"'<>|,;]{1,300})/g;

/** 事件/SSE 脱敏：去掉 secret/内部确认细节与绝对路径，并对字符串设上限。 */
export function sanitizeEventPayload(value, key = '', depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 8) return null;
  if (SENSITIVE_EVENT_KEY_RE.test(String(key || ''))) return undefined;
  if (typeof value === 'string') {
    if (PATH_EVENT_KEYS.has(key) && ABS_PATH_RE.test(value)) return '';
    const masked = value.replace(INLINE_PATH_RE, '[path]');
    return masked.length > 4000 ? `${masked.slice(0, 4000)}…` : masked;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => {
      const clean = sanitizeEventPayload(item, key, depth + 1);
      return clean === undefined ? null : clean;
    });
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const clean = sanitizeEventPayload(v, k, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return null;
}

/** run.snapshot 瘦身：去掉步骤/汇总长输出与上下文，保留元数据/状态/预算/origin。 */
export function slimRunForEvent(run) {
  if (!run || typeof run !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(run));
  delete clone.context;
  delete clone.raw;
  delete clone.events;
  if (Array.isArray(clone.steps)) {
    clone.steps = clone.steps.map((step) => {
      const { output: _output, raw: _raw, context: _context, ...rest } = step || {};
      return rest;
    });
  }
  if (clone.synthesis && typeof clone.synthesis === 'object') {
    const { output: _output, raw: _raw, ...rest } = clone.synthesis;
    clone.synthesis = rest;
  }
  const sanitized = sanitizeEventPayload(clone);
  if (Buffer.byteLength(JSON.stringify(sanitized), 'utf8') > 48 * 1024) {
    return {
      id: sanitized.id,
      state: sanitized.state,
      outcome: sanitized.outcome || null,
      mode: sanitized.mode,
      title: String(sanitized.title || '').slice(0, 80),
      threadId: sanitized.threadId || '',
      turn: sanitized.turn ?? 1,
      draftId: sanitized.draftId || null,
      draftRevision: sanitized.draftRevision ?? null,
      graphVersion: sanitized.graphVersion ?? 1,
      origin: sanitized.origin || { kind: 'user' },
      budget: sanitized.budget || null,
      createdAt: sanitized.createdAt || null,
      updatedAt: sanitized.updatedAt || null,
      truncated: true,
    };
  }
  return sanitized;
}

export function slimDraftForEvent(draft) {
  if (!draft) return null;
  const json = JSON.stringify(draft);
  if (Buffer.byteLength(json, 'utf8') <= 32 * 1024) return sanitizeEventPayload(draft);
  const slim = {
    ...draft,
    truncated: true,
    prompt: typeof draft.prompt === 'string' ? draft.prompt.slice(0, 1000) : '',
    graph: {
      tasks: (draft.graph?.tasks || []).slice(0, 32).map((node) => ({
        ...node,
        description: typeof node.description === 'string' ? node.description.slice(0, 200) : '',
        params:
          node.params && typeof node.params === 'object'
            ? JSON.parse(
                JSON.stringify(node.params, (key, value) =>
                  typeof value === 'string' ? value.slice(0, 300) : value,
                ),
              )
            : node.params,
      })),
    },
    history: Array.isArray(draft.history) ? draft.history.slice(-5) : draft.history,
    rationale: draft.rationale
      ? {
          ...draft.rationale,
          summary: String(draft.rationale.summary || '').slice(0, 200),
          reasons: (draft.rationale.reasons || []).slice(0, 4),
          warnings: (draft.rationale.warnings || []).slice(0, 4),
          assignment: (draft.rationale.assignment || []).slice(0, 12),
        }
      : draft.rationale,
  };
  if (Buffer.byteLength(JSON.stringify(slim), 'utf8') <= 32 * 1024) return sanitizeEventPayload(slim);
  // 极端情况（大量长参数）继续收紧：只保留摘要字段 + 节点 id/title/kind。
  return sanitizeEventPayload({
    id: draft.id,
    revision: draft.revision,
    status: draft.status,
    title: String(draft.title || '').slice(0, 60),
    threadId: draft.threadId,
    turnId: draft.turnId,
    turn: draft.turn,
    truncated: true,
    summaryOnly: true,
    graph: {
      tasks: (draft.graph?.tasks || []).slice(0, 32).map((node) => ({
        id: node.id,
        kind: node.kind,
        title: String(node.title || '').slice(0, 60),
        assignedHarness: node.assignedHarness || null,
        dependencies: node.dependencies || [],
      })),
    },
  });
}
