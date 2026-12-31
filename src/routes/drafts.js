/**
 * Phase 1：Thread / Draft / Confirm / Run 路由。
 * 唯一启动入口 POST /api/drafts/:id/run 经服务层确认门；其它写操作只改草稿。
 */
/* eslint-disable complexity, max-lines-per-function -- Phase 1/2 草稿/线程路由集中分发并处理兼容错误码。 */
import { maskReportText } from '../path-redact.js';
import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { publicRun } from '../store.js';
import {
  createThreadWithPlan,
  createTurnWithPlan,
  createStandaloneDraft,
  getDraft,
  getDraftHistory,
  patchDraft,
  applyDraftPatch,
  confirmDraft,
  runDraft,
  undoDraft,
  replanDraft,
  getDraftVersion,
  diffDraftVersions,
  abandonDraft,
  forkDraft,
  saveTemplate,
  saveAutomation,
  draftStatusFor,
  ensureDraftStores,
} from '../drafts/service.js';
import { publicThreadSummary, publicDraft } from '../drafts/sanitize.js';

const THREADS_PATH = /^\/api\/threads$/;
const THREAD_TURNS_PATH = /^\/api\/threads\/([A-Za-z0-9_-]{4,40})\/turns$/;
const DRAFT_HISTORY_ONE_PATH = /^\/api\/drafts\/(drf_[a-z0-9]{8,16})\/history\/(\d{1,4})$/;
const DRAFT_PATH =
  /^\/api\/drafts\/(drf_[a-z0-9]{8,16})(\/apply-patch|\/confirm|\/run|\/undo|\/history|\/abandon|\/fork|\/save-template|\/save-automation|\/replan|\/revise|\/versions|\/diff)?$/;
const DRAFTS_PATH = /^\/api\/drafts$/;

const WINDOW_MS = 60_000;

function attachRequestAbort(req, res) {
  const controller = new AbortController();
  const onAborted = () => controller.abort();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  req.once('aborted', onAborted);
  res.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup() {
      req.off('aborted', onAborted);
      res.off('close', onClose);
    },
  };
}

function createRateLimiter() {
  const buckets = new Map();
  return function check(req, kind) {
    const limit = kind === 'write' ? 20 : kind === 'modify' ? 60 : 240;
    const key = `${kind}:${req.socket?.remoteAddress || 'local'}`;
    const now = Date.now();
    if (buckets.size > 128) {
      for (const [k, times] of buckets)
        if (!times.length || now - times[times.length - 1] >= WINDOW_MS) buckets.delete(k);
    }
    const bucket = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
    if (bucket.length >= limit) throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    bucket.push(now);
    buckets.set(key, bucket);
  };
}

function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return 20;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50)
    throw new HttpError(400, 'limit 必须是 1–50 的整数', 'limit_invalid');
  return n;
}

function parseOffsetCursor(raw) {
  if (!raw) return 0;
  const s = String(raw);
  if (!/^\d{1,6}$/.test(s)) throw new HttpError(400, 'cursor 不合法', 'cursor_invalid');
  return Number(s);
}

function listThreads(core, url) {
  const limit = parseLimit(url.searchParams.get('limit'));
  const offset = parseOffsetCursor(url.searchParams.get('cursor'));
  const filter = url.searchParams.get('filter') || 'all';
  if (!['all', 'active', 'automation', 'archived'].includes(filter)) {
    throw new HttpError(400, 'filter 不合法', 'filter_invalid');
  }
  const projectId = (url.searchParams.get('projectId') || '').trim();
  if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
    throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
  }
  const merged = new Map();
  // 旧运行派生线程（run 摘要按 threadId 合并）
  let oldRuns = [];
  try {
    oldRuns = core.store?.list?.(200) || [];
  } catch {
    oldRuns = [];
  }
  for (const run of oldRuns) {
    const tid = run.threadId || run.id;
    if (!tid || merged.has(tid)) continue;
    const turns = (() => {
      try {
        return core.store?.runsOfThread?.(tid) || [];
      } catch {
        return [];
      }
    })();
    const latest = turns.length
      ? turns.reduce((a, b) => ((Number(b.turn) || 1) >= (Number(a.turn) || 1) ? b : a), turns[0])
      : run;
    merged.set(tid, {
      id: tid,
      title: maskReportText(String(latest.prompt || run.prompt || '').replace(/\s+/g, ' '), { max: 80 }),
      latestTurn: Number(latest.turn) || 1,
      state: latest.state || 'COMPLETED',
      hasDraft: false,
      draftStatus: '',
      activeRunId: ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(latest.state) ? latest.id : null,
      origin: { kind: 'user' },
      updatedAt: latest.updatedAt || latest.createdAt || null,
      createdAt: latest.createdAt || null,
      archivedAt: latest.archivedAt || null,
      projectId: latest.projectId || '',
      legacy: true,
    });
  }
  // 新线程优先
  const newThreads = (core.threads?.list?.() || []).map((thread) =>
    publicThreadSummary(thread, { lookupRun: (rid) => core.store?.get?.(rid) || null }),
  );
  for (const thread of newThreads) merged.set(thread.id, thread);
  let items = [...merged.values()];
  if (projectId) items = items.filter((t) => t.projectId === projectId);
  if (filter === 'archived') items = items.filter((t) => t.archivedAt);
  else if (filter === 'automation')
    items = items.filter((t) => t.origin?.kind === 'automation' && !t.archivedAt);
  else if (filter === 'active')
    items = items.filter((t) => !t.archivedAt && (t.activeRunId || t.hasDraft || t.draftStatus === 'draft'));
  else items = items.filter((t) => !t.archivedAt);
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const page = items.slice(offset, offset + limit);
  return {
    threads: page,
    nextCursor: offset + limit < items.length ? String(offset + limit) : '',
  };
}

function publicDraftsSummaryOfThread(core, threadId) {
  try {
    return (core.drafts.list() || [])
      .filter((d) => d.threadId === threadId)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, 10)
      .map((d) => ({
        id: d.id,
        revision: d.revision,
        title: d.title,
        status: draftStatusFor(core, d),
        source: d.source,
        updatedAt: d.updatedAt,
      }));
  } catch {
    return [];
  }
}

function draftsSummaryAttach(core, thread) {
  return { ...thread, drafts: publicDraftsSummaryOfThread(core, thread.id) };
}

export function createDraftRoutes({ core }) {
  const checkRate = createRateLimiter();
  return async function handleDrafts(req, res, { url, pathname, method }) {
    ensureDraftStores(core);
    if (DRAFTS_PATH.test(pathname) && method === 'POST') {
      checkRate(req, 'write');
      const body = await readJsonBody(req);
      const result = await createStandaloneDraft(core, body);
      sendJson(res, 201, result);
      return true;
    }
    const versionMatch = DRAFT_HISTORY_ONE_PATH.exec(pathname);
    if (versionMatch && method === 'GET') {
      checkRate(req, 'read');
      sendJson(res, 200, getDraftVersion(core, versionMatch[1], versionMatch[2]));
      return true;
    }
    const draftMatch = DRAFT_PATH.exec(pathname);
    if (draftMatch) {
      const id = draftMatch[1];
      const action = draftMatch[2] || '';
      if (!action) {
        if (method === 'GET') {
          checkRate(req, 'read');
          const preview = url.searchParams.get('preview') === '1';
          const includeHistory = url.searchParams.get('includeHistory') === '1';
          const body = getDraft(core, id, { preview });
          if (includeHistory) body.history = getDraftHistory(core, id).items;
          sendJson(res, 200, body);
          return true;
        }
        if (method === 'PATCH') {
          checkRate(req, 'modify');
          const body = await readJsonBody(req);
          const result = await patchDraft(core, id, body);
          sendJson(res, 200, result);
          return true;
        }
        return false;
      }
      if (action === '/history' && method === 'GET') {
        checkRate(req, 'read');
        sendJson(res, 200, getDraftHistory(core, id));
        return true;
      }
      if (action === '/versions' && method === 'GET') {
        checkRate(req, 'read');
        const history = getDraftHistory(core, id);
        sendJson(res, 200, { ...history, versions: history.items });
        return true;
      }
      if (action === '/diff' && method === 'GET') {
        checkRate(req, 'read');
        const fromRaw = url.searchParams.get('from');
        const toRaw = url.searchParams.get('to');
        sendJson(
          res,
          200,
          diffDraftVersions(core, id, {
            from: fromRaw === null ? undefined : fromRaw,
            to: toRaw === null ? undefined : toRaw,
          }),
        );
        return true;
      }
      if ((action === '/replan' || action === '/revise') && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        const abort = attachRequestAbort(req, res);
        try {
          const result = await replanDraft(core, id, body, { signal: abort.signal });
          sendJson(res, result.created ? 201 : 200, result);
        } finally {
          abort.cleanup();
        }
        return true;
      }
      if (action === '/apply-patch' && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        const result = await applyDraftPatch(core, id, body);
        sendJson(
          res,
          result.created || (body.target === 'new-draft' && body.mode === 'apply') ? 201 : 200,
          result,
        );
        return true;
      }
      if (action === '/confirm' && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        sendJson(res, 200, await confirmDraft(core, id, body));
        return true;
      }
      if (action === '/run' && method === 'POST') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        const headerKey =
          typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
        const result = await runDraft(core, id, body, { idempotencyKey: headerKey });
        sendJson(res, result.reused ? 200 : 201, result);
        return true;
      }
      if (action === '/undo' && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        sendJson(res, 200, await undoDraft(core, id, body));
        return true;
      }
      if (action === '/abandon' && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        sendJson(res, 200, await abandonDraft(core, id, body));
        return true;
      }
      if (action === '/fork' && method === 'POST') {
        checkRate(req, 'modify');
        const body = await readJsonBody(req);
        sendJson(res, 201, await forkDraft(core, id, body));
        return true;
      }
      if (action === '/save-template' && method === 'POST') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        const result = await saveTemplate(core, id, body);
        sendJson(res, result.status, { workflow: result.workflow, draft: result.draft });
        return true;
      }
      if (action === '/save-automation' && method === 'POST') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        const result = await saveAutomation(core, id, body);
        sendJson(res, result.status, {
          automation: result.automation,
          workflow: result.workflow,
          draft: result.draft,
        });
        return true;
      }
      return false;
    }
    if (THREADS_PATH.test(pathname)) {
      if (method === 'POST') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        if (typeof core.config?.listHarnessesAsync === 'function') {
          // 与 CLI/桌面端一致：先确保探测缓存可用；失败不阻断规划（由 planner 的 harness 校验给出错误）。
          try {
            await core.config.listHarnessesAsync();
          } catch {
            /* ignore */
          }
        }
        const abort = attachRequestAbort(req, res);
        try {
          const result = await createThreadWithPlan(core, body, { signal: abort.signal });
          sendJson(res, 201, result);
        } finally {
          abort.cleanup();
        }
        return true;
      }
      if (method === 'GET') {
        checkRate(req, 'read');
        sendJson(res, 200, listThreads(core, url));
        return true;
      }
      return false;
    }
    const turnMatch = THREAD_TURNS_PATH.exec(pathname);
    if (turnMatch && method === 'POST') {
      checkRate(req, 'write');
      const body = await readJsonBody(req);
      const threadId = turnMatch[1];
      if (!core.threads?.get?.(threadId) && /^run_/.test(threadId)) {
        // 旧线程：从旧运行派生一个线程记录（兼容旧 API 的续写入口）
        const anyRun = (() => {
          try {
            const runs = core.store?.runsOfThread?.(threadId) || [];
            return runs[runs.length - 1] || core.store?.get?.(threadId) || null;
          } catch {
            return null;
          }
        })();
        if (anyRun) {
          const id = anyRun.threadId || anyRun.id;
          const oldRuns = (() => {
            try {
              return core.store.runsOfThread?.(id) || [anyRun];
            } catch {
              return [anyRun];
            }
          })();
          await core.threads.withLock(() => {
            if (core.threads.get(id)) return;
            const now = new Date().toISOString();
            core.threads.put({
              id,
              title: String(oldRuns[0]?.prompt || '').slice(0, 80),
              projectId: anyRun.projectId || '',
              cwd: anyRun.cwd || '',
              workspace: typeof anyRun.workspace === 'string' ? anyRun.workspace : anyRun.cwd || '',
              origin: { kind: 'user' },
              activeDraftId: null,
              latestTurn: oldRuns.reduce((max, r) => Math.max(max, Number(r.turn) || 1), 1),
              turnCount: oldRuns.length,
              turns: oldRuns.map((r) => ({
                id: `trn_${String(r.id)
                  .replace(/[^a-z0-9]/gi, '')
                  .slice(-12)
                  .toLowerCase()
                  .padStart(12, '0')}`,
                turn: Number(r.turn) || 1,
                promptChars: String(r.prompt || '').length,
                status: ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(r.state)
                  ? r.state === 'CANCELLED'
                    ? 'cancelled'
                    : r.state === 'COMPLETED'
                      ? 'completed'
                      : 'failed'
                  : 'running',
                draftId: null,
                runId: r.id,
                createdAt: r.createdAt || now,
                updatedAt: r.updatedAt || now,
              })),
              createdAt: now,
              updatedAt: now,
            });
            core.threads.save();
          });
        }
      }
      const abort = attachRequestAbort(req, res);
      try {
        const result = await createTurnWithPlan(core, threadId, body, { signal: abort.signal });
        sendJson(res, 201, result);
      } finally {
        abort.cleanup();
      }
      return true;
    }
    return false;
  };
}

export function attachDraftSummaries(core, threadView) {
  if (!threadView || !threadView.thread) return threadView;
  return draftsSummaryAttach(core, threadView.thread);
}

export { publicRun, publicDraft };
