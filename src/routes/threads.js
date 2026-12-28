/* eslint-disable complexity -- 线程只读路由合并草稿/运行/旧线程三类视图，集中处理兼容分支。 */
/**
 * 线程只读路由（批次 1a）：把同一话题的多个轮次（run 记录）整理成回合列表，
 * 并为选中回合附带统一 GraphView。只读、无正文、无绝对路径、有界、按来源限频。
 */

import { HttpError, SECURITY_HEADERS } from '../security.js';
import { sendJson } from '../http/response.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { boundGraphView, buildGraphView } from '../graph-view.js';
import { maskReportText } from '../path-redact.js';
import { publicRun } from '../store/public-shape.js';
import { publicDraft, publicThread, deriveDraftStatus } from '../drafts/sanitize.js';
import { draftGraphView } from '../drafts/compile.js';
import { listInbox } from '../inbox/service.js';
import {
  ensureThreadBus,
  slimDraftForEvent,
  slimRunForEvent,
  sanitizeEventPayload,
} from '../drafts/events.js';

const THREAD_PATH = /^\/api\/threads\/([A-Za-z0-9_-]{4,40})$/;
const THREAD_STREAM_PATH = /^\/api\/threads\/([A-Za-z0-9_-]{4,40})\/stream$/;
const MAX_THREAD_STREAMS = 64;
const STREAM_PING_MS = 15_000;
const MAX_STREAM_MS = 30 * 60_000;
const PROJECT_ID_PATTERN = /^prj_[a-z0-9]{8,20}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_READS = 240;

const turnOf = (run) => (Number.isInteger(Number(run?.turn)) && Number(run?.turn) > 0 ? Number(run.turn) : 1);

function inboxCountForThread(core, threadId) {
  try {
    const id = String(threadId || '');
    if (!id) return 0;
    return listInbox(core, { limit: 100, threadId: id }).items.length;
  } catch {
    return 0;
  }
}

function textOf(value, max = 120) {
  return typeof value === 'string' ? maskReportText(value, { max }) : '';
}

function summarizeRevision(run) {
  return `${run.id}:${run.state || ''}:${run.updatedAt || run.createdAt || ''}`;
}

function findRuns(core, id) {
  const store = core.store || {};
  let list = [];
  if (typeof store.runsOfThread === 'function') {
    try {
      const found = store.runsOfThread(id);
      if (Array.isArray(found)) list = found.filter((item) => item && typeof item === 'object');
    } catch {
      list = [];
    }
  }
  if (!list.length) {
    let direct = null;
    try {
      direct = readSanitizedRun(store, id) || store.get?.(id) || null;
    } catch {
      direct = null;
    }
    if (!direct) return null;
    const threadId = typeof direct.threadId === 'string' && direct.threadId ? direct.threadId : direct.id;
    if (threadId !== id && typeof store.runsOfThread === 'function') {
      try {
        const found = store.runsOfThread(threadId);
        if (Array.isArray(found) && found.length)
          list = found.filter((item) => item && typeof item === 'object');
      } catch {
        list = [];
      }
    }
    if (!list.length) list = [direct];
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  out.sort((a, b) => {
    const diff = turnOf(a) - turnOf(b);
    return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  return out;
}

function knowledgeFor(core, runId) {
  try {
    return typeof core.orchestrator?.knowledgeOf === 'function' ? core.orchestrator.knowledgeOf(runId) : null;
  } catch {
    return null;
  }
}

function parseTurn(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) throw new HttpError(400, '回合号必须是 1–9999 的整数', 'turn_invalid');
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 9999) {
    throw new HttpError(400, '回合号必须是 1–9999 的整数', 'turn_invalid');
  }
  return parsed;
}

function assertProjectQuery(url, run) {
  const raw = url?.searchParams?.get('projectId');
  if (raw === null || raw === undefined || raw === '') return;
  const projectId = String(raw).trim();
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
  }
  if (!run?.projectId || run.projectId !== projectId) {
    throw new HttpError(403, '这次会话不属于该项目', 'project_scope_denied');
  }
}

function lookupRunAny(core, runId) {
  if (!runId) return null;
  try {
    return (
      core.store?.get?.(runId) ||
      readSanitizedRun(core.store, runId) ||
      core.store?.ensureRun?.(runId) ||
      null
    );
  } catch {
    return null;
  }
}

function draftStatusOf(core, draft) {
  if (!draft) return '';
  return deriveDraftStatus(draft, {
    runExists: (runId) => Boolean(lookupRunAny(core, runId)),
    runState: lookupRunAny(core, draft.consumedByRunId)?.state || '',
  });
}

function publicDraftFor(core, draft) {
  if (!draft) return null;
  return publicDraft(draft, { runExists: (runId) => Boolean(lookupRunAny(core, runId)) });
}

const TURN_STATUS_UPPER = {
  draft: 'DRAFT',
  confirmed: 'CONFIRMED',
  running: 'RUNNING',
  completed: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
  abandoned: 'ABANDONED',
};

const TURN_ACTIVE_STATES = new Set(['PENDING', 'QUEUED', 'RUNNING', 'RETRYING']);

function turnStatusFromRun(run) {
  if (!run) return 'draft';
  const state = String(run.state || '').toUpperCase();
  if (TURN_ACTIVE_STATES.has(state)) return 'running';
  if (state === 'COMPLETED' || state === 'SUCCEEDED') return 'completed';
  if (state === 'CANCELLED') return 'cancelled';
  if (state === 'FAILED' || state === 'TIMED_OUT') return 'failed';
  return 'running';
}

function getNewThread(core, res, { threadId, url }) {
  const thread = core.threads.get(threadId);
  if (!thread) return false;
  const requestedTurn = parseTurn(url?.searchParams?.get('turn'));
  const sorted = [...thread.turns].sort((a, b) => a.turn - b.turn);
  if (!sorted.length) throw new HttpError(404, '找不到这个会话的轮次', 'turn_missing');
  let selected = sorted[sorted.length - 1];
  if (requestedTurn !== null) {
    selected = sorted.find((t) => t.turn === requestedTurn) || null;
    if (!selected) throw new HttpError(404, '找不到这一轮对话', 'turn_missing');
  }
  const projectRaw = url?.searchParams?.get('projectId');
  if (projectRaw !== null && projectRaw !== undefined && projectRaw !== '') {
    const projectId = String(projectRaw).trim();
    if (!PROJECT_ID_PATTERN.test(projectId)) throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
    if (!thread.projectId || thread.projectId !== projectId) {
      throw new HttpError(403, '这次会话不属于该项目', 'project_scope_denied');
    }
  }
  const runsCache = new Map();
  const runFor = (runId) => {
    if (!runId) return null;
    if (!runsCache.has(runId)) runsCache.set(runId, lookupRunAny(core, runId));
    return runsCache.get(runId);
  };
  const turnViews = sorted.map((t) => {
    const run = runFor(t.runId);
    const draft = t.draftId ? core.drafts.get(t.draftId) : null;
    const title = draft?.title || (run?.prompt ? String(run.prompt).replace(/\s+/g, ' ').slice(0, 80) : '');
    return {
      // 1a 兼容字段
      runId: t.runId || null,
      turn: t.turn,
      state: run ? textOf(run.state, 20) : TURN_STATUS_UPPER[t.status] || 'DRAFT',
      outcome: run && typeof run.outcome === 'string' ? textOf(run.outcome, 20) || null : null,
      title: textOf(title, 80),
      mode: run ? textOf(run.mode, 20) : 'lead',
      createdAt: t.createdAt || null,
      updatedAt: t.updatedAt || null,
      revision: run ? summarizeRevision(run) : `draft:${t.draftId || ''}:${draft?.revision || 1}`,
      // Phase 1 新字段
      id: t.id,
      draftId: t.draftId || null,
      status: run ? turnStatusFromRun(run) : t.status,
      promptChars: t.promptChars || 0,
    };
  });
  const selectedRun = runFor(selected.runId);
  const selectedDraft = selected.draftId ? core.drafts.get(selected.draftId) : null;
  const activeDraftRaw =
    (thread.activeDraftId ? core.drafts.get(thread.activeDraftId) : null) || selectedDraft || null;
  let graphView;
  try {
    if (selectedRun) {
      graphView = boundGraphView(
        buildGraphView(selectedRun, { knowledge: knowledgeFor(core, selectedRun.id) }),
      );
    } else {
      graphView = draftGraphView(publicDraftFor(core, activeDraftRaw) || selectedDraft);
    }
  } catch {
    graphView = draftGraphView(activeDraftRaw ? publicDraftFor(core, activeDraftRaw) : null);
  }
  const drafts = (core.drafts.list() || [])
    .filter((d) => d.threadId === thread.id)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, 10)
    .map((d) => ({
      id: d.id,
      revision: d.revision,
      title: d.title,
      status: draftStatusOf(core, d),
      source: d.source,
      updatedAt: d.updatedAt,
    }));
  const selectedStatus = selectedRun ? turnStatusFromRun(selectedRun) : selected.status;
  const activeRun =
    selectedStatus === 'running' && selectedRun ? slimRunForEvent(publicRun(selectedRun)) : null;
  const threadView = publicThread(thread);
  if (Array.isArray(threadView.turns)) {
    threadView.turns = threadView.turns.map((turn) => {
      const run = runFor(turn.runId);
      return run ? { ...turn, status: turnStatusFromRun(run) } : turn;
    });
  }
  const body = {
    // 1a 兼容字段
    threadId: thread.id,
    latestTurn: thread.latestTurn || selected.turn,
    selectedRunId: selected.runId || null,
    selectedTurn: selected.turn,
    turns: turnViews,
    graphView,
    // Phase 1 扩展
    thread: threadView,
    draft: publicDraftFor(core, activeDraftRaw),
    drafts,
    status: activeRun
      ? textOf(activeRun.state, 20)
      : selectedRun
        ? textOf(selectedRun.state, 20)
        : selected.status,
    activeRun,
    inboxCount: inboxCountForThread(core, threadId || threadView?.id),
  };
  sendJson(res, 200, body);
  return true;
}

function getThread(req, res, { core, threadId, url, checkReadRate }) {
  checkReadRate(req);
  if (core.threads?.get?.(threadId)) {
    return getNewThread(core, res, { threadId, url });
  }
  const runs = findRuns(core, threadId);
  if (!runs?.length) throw new HttpError(404, '找不到这个会话', 'thread_missing');
  const resolvedThreadId =
    typeof runs[0].threadId === 'string' && runs[0].threadId ? runs[0].threadId : threadId;
  const latestTurn = runs.reduce((max, item) => Math.max(max, turnOf(item)), 1);
  const visibleRuns = runs.length > 100 ? runs.slice(-100) : runs;
  const requestedTurn = parseTurn(url?.searchParams?.get('turn'));
  let selected = runs[runs.length - 1];
  if (requestedTurn !== null) {
    selected = runs.find((item) => turnOf(item) === requestedTurn) || null;
    if (!selected) throw new HttpError(404, '找不到这一轮对话', 'turn_missing');
  }
  const turnRuns = visibleRuns.includes(selected)
    ? visibleRuns
    : [...visibleRuns.slice(1), selected].sort((a, b) => {
        const diff = turnOf(a) - turnOf(b);
        return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      });
  assertProjectQuery(url, selected);
  let graphView;
  try {
    graphView = boundGraphView(buildGraphView(selected, { knowledge: knowledgeFor(core, selected.id) }));
  } catch {
    throw new HttpError(500, '无法生成这次会话的图视图', 'graph_view_failed');
  }
  const body = {
    threadId: resolvedThreadId,
    latestTurn,
    selectedRunId: selected.id,
    selectedTurn: turnOf(selected),
    turns: turnRuns.map((item) => ({
      runId: item.id,
      turn: turnOf(item),
      state: textOf(item.state, 20),
      outcome: typeof item.outcome === 'string' ? textOf(item.outcome, 20) || null : null,
      title: textOf(item.title || '', 80),
      mode: textOf(item.mode, 20),
      createdAt: typeof item.createdAt === 'string' ? textOf(item.createdAt, 40) : null,
      updatedAt: typeof item.updatedAt === 'string' ? textOf(item.updatedAt, 40) || null : null,
      revision: summarizeRevision(item),
    })),
    graphView,
    // Phase 1 兼容扩展：旧线程没有草稿
    draft: null,
    drafts: [],
    status: textOf(selected.state, 20),
    inboxCount: inboxCountForThread(core, resolvedThreadId),
  };
  sendJson(res, 200, body);
  return true;
}

function buildStreamSnapshot(core, threadId) {
  const thread = core.threads?.get?.(threadId) || null;
  if (thread) {
    const drafts = (core.drafts?.list?.() || [])
      .filter((d) => d.threadId === thread.id)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, 10);
    const activeDraftRaw =
      (thread.activeDraftId ? core.drafts.get(thread.activeDraftId) : null) ||
      (drafts[0] ? core.drafts.get(drafts[0].id) : null) ||
      null;
    const turnViews = [...thread.turns]
      .sort((a, b) => a.turn - b.turn)
      .map((t) => {
        const run = lookupRunAny(core, t.runId);
        return {
          ...t,
          runId: t.runId || null,
          status: run ? turnStatusFromRun(run) : t.status,
          state: run ? textOf(run.state, 20) : TURN_STATUS_UPPER[t.status] || 'DRAFT',
        };
      });
    let activeRun = null;
    for (const t of turnViews) {
      if (t.runId) {
        const run = lookupRunAny(core, t.runId);
        if (run && TURN_ACTIVE_STATES.has(String(run.state || '').toUpperCase())) {
          const slim = publicRun(run);
          activeRun = slim ? { ...slim, output: undefined, steps: undefined } : null;
        }
      }
    }
    let graphView;
    if (activeRun?.id) {
      try {
        graphView = boundGraphView(buildGraphView(lookupRunAny(core, activeRun.id)));
      } catch {
        graphView = draftGraphView(publicDraftFor(core, activeDraftRaw));
      }
    } else {
      graphView = draftGraphView(publicDraftFor(core, activeDraftRaw));
    }
    return {
      thread: publicThread(thread),
      turns: turnViews,
      drafts: drafts.map((d) => ({
        id: d.id,
        revision: d.revision,
        title: d.title,
        status: draftStatusOf(core, d),
        source: d.source,
        updatedAt: d.updatedAt,
      })),
      draft: slimDraftForEvent(publicDraftFor(core, activeDraftRaw)),
      activeRun,
      graphView,
      inboxCount: inboxCountForThread(core, thread.id),
    };
  }
  const runs = findRuns(core, threadId);
  if (!runs?.length) return null;
  const latest = runs[runs.length - 1];
  const resolvedThreadId =
    typeof runs[0].threadId === 'string' && runs[0].threadId ? runs[0].threadId : threadId;
  let activeRun = null;
  for (const run of runs) {
    if (TURN_ACTIVE_STATES.has(String(run.state || '').toUpperCase())) {
      const slim = publicRun(run);
      activeRun = slim ? { ...slim, output: undefined, steps: undefined } : null;
    }
  }
  let graphView;
  try {
    graphView = boundGraphView(buildGraphView(latest, { knowledge: knowledgeFor(core, latest.id) }));
  } catch {
    graphView = draftGraphView(null);
  }
  const latestTurn = runs.reduce((max, item) => Math.max(max, turnOf(item)), 1);
  return {
    thread: {
      id: resolvedThreadId,
      title: textOf(String(latest.prompt || '').replace(/\s+/g, ' '), 80),
      projectId: latest.projectId || '',
      legacy: true,
      latestTurn,
      turnCount: runs.length,
      turns: runs.map((item) => ({
        id: `legacy_${item.id}`,
        turn: turnOf(item),
        status: turnStatusFromRun(item),
        draftId: null,
        runId: item.id,
        createdAt: item.createdAt || null,
        updatedAt: item.updatedAt || null,
      })),
    },
    turns: runs.map((item) => ({
      runId: item.id,
      turn: turnOf(item),
      state: textOf(item.state, 20),
      title: textOf(item.title || '', 80),
      status: turnStatusFromRun(item),
      draftId: null,
    })),
    drafts: [],
    draft: null,
    activeRun,
    graphView,
    inboxCount: inboxCountForThread(core, resolvedThreadId),
  };
}

function serveThreadStream(req, res, { core, threadId, url, checkReadRate, streamState }) {
  checkReadRate(req);
  const snapshot = buildStreamSnapshot(core, threadId);
  if (!snapshot) throw new HttpError(404, '找不到这个会话', 'thread_missing');
  const rawAfter = url?.searchParams?.get('afterSeq');
  let afterSeq = 0;
  if (rawAfter !== null && rawAfter !== undefined && rawAfter !== '') {
    if (!/^\d{1,9}$/.test(String(rawAfter))) {
      throw new HttpError(400, 'afterSeq 必须是非负整数', 'after_seq_invalid');
    }
    afterSeq = Number(rawAfter);
  }
  if (streamState.active >= MAX_THREAD_STREAMS) {
    throw new HttpError(429, '并发事件流数量已达上限，请稍后再试', 'rate_limited');
  }
  const bus = ensureThreadBus(core);
  let closed = false;
  let ping = null;
  let unsubscribe = () => {};
  let lastSeq = 0;
  let backpressuredSince = 0;
  const startedAt = Date.now();
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    closed = true;
    if (ping) clearInterval(ping);
    try {
      unsubscribe();
    } catch {
      /* ignore */
    }
    streamState.active = Math.max(0, streamState.active - 1);
  };
  streamState.active += 1;
  try {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
  } catch (error) {
    cleanup();
    throw error;
  }
  const writeLine = (line) => {
    if (closed) return false;
    try {
      const ok = res.write(line);
      if (ok === false) backpressuredSince = backpressuredSince || Date.now();
      else backpressuredSince = 0;
      return true;
    } catch {
      cleanup();
      return false;
    }
  };
  const writeEvent = (event) => {
    if (closed) return false;
    if (event.seq <= lastSeq && event.type !== 'ping') return false;
    if (event.type !== 'ping') lastSeq = event.seq;
    return writeLine(`${JSON.stringify(event)}\n`);
  };
  const sendSnapshot = () => {
    const seq = bus.currentSeq(threadId);
    lastSeq = seq;
    const event = {
      v: 2,
      seq,
      ts: new Date().toISOString(),
      threadId,
      runId: snapshot.activeRun?.id || '',
      draftId: snapshot.draft?.id || '',
      type: 'thread.snapshot',
      payload: sanitizeEventPayload({
        reset: true,
        seq,
        ...snapshot,
      }),
    };
    writeLine(`${JSON.stringify(event)}\n`);
  };
  req.on?.('close', cleanup);
  res.on?.('close', cleanup);
  res.on?.('error', cleanup);
  res.on?.('drain', () => {
    backpressuredSince = 0;
  });
  if (afterSeq === 0 || !bus.canResume(threadId, afterSeq)) {
    sendSnapshot();
  } else {
    const recent = bus.recent(threadId, { afterSeq, limit: 500 });
    for (const event of recent.events) writeEvent(event);
    lastSeq = Math.max(
      lastSeq,
      recent.events.length ? recent.events[recent.events.length - 1].seq : afterSeq,
    );
  }
  if (!closed) {
    unsubscribe = bus.subscribe(threadId, (event) => {
      if (closed) return;
      if (event.seq <= lastSeq) return;
      writeEvent(event);
    });
  }
  ping = setInterval(() => {
    if (closed) return;
    // 慢客户端长期背压或连接超时上限：主动释放连接槽。
    if (Date.now() - startedAt > MAX_STREAM_MS) {
      cleanup();
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    if (backpressuredSince && Date.now() - backpressuredSince > 30_000) {
      cleanup();
      res.destroy?.();
      return;
    }
    writeLine(
      `${JSON.stringify({
        v: 2,
        seq: lastSeq,
        ts: new Date().toISOString(),
        threadId,
        runId: '',
        draftId: '',
        type: 'ping',
        payload: {},
      })}\n`,
    );
  }, STREAM_PING_MS);
  ping.unref?.();
  return true;
}

export function createThreadRoutes({ core }) {
  const buckets = new Map();
  const streamState = { active: 0 };
  function checkReadRate(req) {
    const key = req.socket?.remoteAddress || 'local';
    const now = Date.now();
    if (buckets.size > 64) {
      for (const [bucketKey, times] of buckets) {
        if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) buckets.delete(bucketKey);
      }
    }
    const bucket = (buckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_READS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    buckets.set(key, bucket);
  }
  return async function handleThreads(req, res, ctx) {
    if (ctx.method !== 'GET') return false;
    const streamMatch = THREAD_STREAM_PATH.exec(ctx.pathname || '');
    if (streamMatch) {
      return serveThreadStream(req, res, {
        core,
        threadId: streamMatch[1],
        url: ctx.url,
        checkReadRate,
        streamState,
      });
    }
    const match = THREAD_PATH.exec(ctx.pathname || '');
    if (!match) return false;
    return getThread(req, res, {
      core,
      threadId: match[1],
      url: ctx.url,
      checkReadRate,
    });
  };
}

export { THREAD_PATH };
