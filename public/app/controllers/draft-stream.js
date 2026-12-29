/* eslint-disable complexity -- 流读取/重连/事件过滤集中一处，便于核对生命周期与清理。 */
/**
 * Phase F2 轻量线程事件订阅（SSE v2 / NDJSON）：仅在有活跃草稿线程时连接
 * GET /api/threads/:id/stream?afterSeq=，把 draft.updated/patch_applied/confirmed/created
 * 交给上层刷新状态（不直接改 DOM/不覆盖 dirty 字段）。断线退避重连，切换线程自动中止。
 */
export function createDraftStream({ getToken, onEvent } = {}) {
  let threadId = '';
  let controller = null;
  let retryTimer = 0;
  let lastSeq = 0;
  let seqToken = 0;
  let stopped = true;
  let failures = 0;

  function clearTimer() {
    if (retryTimer) {
      window.clearTimeout(retryTimer);
      retryTimer = 0;
    }
  }

  function stop() {
    stopped = true;
    clearTimer();
    seqToken += 1;
    if (controller) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
      controller = null;
    }
    threadId = '';
    lastSeq = 0;
  }

  function scheduleRetry(mine) {
    if (stopped || mine !== seqToken || !threadId) return;
    failures += 1;
    if (failures > 8) {
      stop();
      return;
    }
    clearTimer();
    const delay = Math.min(30_000, 1400 * 2 ** Math.min(5, failures - 1));
    retryTimer = window.setTimeout(() => {
      retryTimer = 0;
      if (!stopped && mine === seqToken && threadId) void connect();
    }, delay);
  }

  async function connect() {
    if (stopped || !threadId) return;
    const token = typeof getToken === 'function' ? getToken() : '';
    if (!token) {
      stop();
      return;
    }
    const mine = seqToken;
    const thread = threadId;
    const abort = new AbortController();
    controller = abort;
    try {
      const query = lastSeq > 0 ? `?afterSeq=${lastSeq}` : '';
      const response = await fetch(`/api/threads/${encodeURIComponent(thread)}/stream${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: abort.signal,
      });
      if (!response.ok || !response.body) {
        if (response.status === 401 || response.status === 404) {
          stop();
          return;
        }
        scheduleRetry(mine);
        return;
      }
      const reader = response.body.getReader();
      failures = 0;
      const decoder = new TextDecoder();
      let buffer = '';
      while (!stopped && mine === seqToken && controller === abort) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf('\n');
        while (cut !== -1) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          if (line) {
            try {
              const event = JSON.parse(line);
              if (event && event.v === 2) {
                if (Number.isInteger(event.seq)) lastSeq = event.seq;
                const type = String(event.type || '');
                if (type === 'ping') {
                  /* 心跳只推进 seq */
                } else if (
                  ['draft.updated', 'draft.patch_applied', 'draft.confirmed', 'draft.created'].includes(type)
                ) {
                  onEvent?.(event);
                }
              }
            } catch {
              /* 丢弃无法解析的行 */
            }
          }
          cut = buffer.indexOf('\n');
        }
      }
      if (!stopped && mine === seqToken && controller === abort) {
        controller = null;
        scheduleRetry(mine);
      }
    } catch {
      if (controller === abort) controller = null;
      if (!stopped && mine === seqToken) scheduleRetry(mine);
    }
  }

  function watch(nextThreadId) {
    const id = String(nextThreadId || '');
    if (!id) {
      stop();
      return;
    }
    if (id === threadId && !stopped) return;
    stop();
    threadId = id;
    stopped = false;
    failures = 0;
    seqToken += 1;
    void connect();
  }

  return {
    watch,
    stop,
    getThreadId: () => threadId,
    isActive: () => !stopped && Boolean(threadId),
  };
}
