/**
 * 线程只读路由（批次 1a）：把同一话题的多个轮次（run 记录）整理成回合列表，
 * 并为选中回合附带统一 GraphView。只读、无正文、无绝对路径、有界、按来源限频。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { boundGraphView, buildGraphView } from '../graph-view.js';
import { maskReportText } from '../path-redact.js';

const THREAD_PATH = /^\/api\/threads\/([A-Za-z0-9_-]{4,40})$/;
const PROJECT_ID_PATTERN = /^prj_[a-z0-9]{8,20}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_READS = 240;

const turnOf = (run) => (Number.isInteger(Number(run?.turn)) && Number(run?.turn) > 0 ? Number(run.turn) : 1);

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

function getThread(req, res, { core, threadId, url, checkReadRate }) {
  checkReadRate(req);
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
  };
  sendJson(res, 200, body);
  return true;
}

export function createThreadRoutes({ core }) {
  const buckets = new Map();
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
