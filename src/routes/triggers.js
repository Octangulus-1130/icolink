/**
 * 自动化路由（Phase 4）：新 `/api/automations` 与旧 `/api/triggers` 共用同一组服务。
 * 旧路径保留并带 `X-Icolink-Deprecated: legacy-triggers` 响应头。
 */
/* eslint-disable complexity -- 自动化路由按动作线性分发，便于逐项核对别名与旧兼容。 */
import { HttpError } from '../security.js';
import { publicRun } from '../store.js';
import { safeEqual } from '../util.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import {
  automationHistory,
  cancelLastAutomation,
  createAutomation,
  deleteAutomation,
  fireAutomation,
  getAutomation,
  listAutomations,
  patchAutomation,
  pauseAutomation,
  resumeAutomation,
  testAutomation,
} from '../automations/service.js';

const ITEM_PATH =
  /^\/api\/(?:automations|triggers)\/(trg_[a-z0-9]{8,16})(?:\/(fire|run|cancel|cancel-last|test|pause|resume|runs|history))?$/;
const COLLECTION_PATH = /^\/api\/(automations|triggers)$/;

const WINDOW_MS = 60_000;

function createRateLimiter() {
  const buckets = new Map();
  return function check(req, kind) {
    const limit = kind === 'write' ? 20 : 240;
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

function send(res, status, body, legacy) {
  sendJson(res, status, body, legacy ? { 'X-Icolink-Deprecated': 'legacy-triggers' } : undefined);
}

export function createTriggerRoutes({ core }) {
  const checkRate = createRateLimiter();
  return async function handleAutomations(req, res, { pathname, method }) {
    const collection = COLLECTION_PATH.exec(pathname);
    if (collection) {
      const legacy = collection[1] === 'triggers';
      if (method === 'GET') {
        checkRate(req, 'read');
        const url = new URL(`http://local${req.url || pathname}`);
        send(
          res,
          200,
          listAutomations(core, {
            projectId: url.searchParams.get('projectId') || '',
            enabled: url.searchParams.get('enabled'),
          }),
          legacy,
        );
        return true;
      }
      if (method === 'POST') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        send(res, 201, createAutomation(core, body), legacy);
        return true;
      }
      throw new HttpError(405, '这个自动化接口不支持该操作', 'method_not_allowed');
    }

    const match = ITEM_PATH.exec(pathname);
    if (!match) return false;
    const legacy = pathname.startsWith('/api/triggers/');
    const id = match[1];
    const action = match[2] || '';
    if (!action) {
      if (method === 'GET') {
        checkRate(req, 'read');
        send(res, 200, getAutomation(core, id), legacy);
        return true;
      }
      if (method === 'PATCH') {
        checkRate(req, 'write');
        const body = await readJsonBody(req);
        send(res, 200, patchAutomation(core, id, body), legacy);
        return true;
      }
      if (method === 'DELETE') {
        checkRate(req, 'write');
        send(res, 200, deleteAutomation(core, id), legacy);
        return true;
      }
      throw new HttpError(405, '这个自动化不支持该操作', 'method_not_allowed');
    }

    if (action === 'test' && method === 'POST') {
      checkRate(req, 'write');
      send(res, 200, await testAutomation(core, id), legacy);
      return true;
    }
    if (action === 'pause' && method === 'POST') {
      checkRate(req, 'write');
      await readJsonBody(req).catch(() => ({}));
      send(res, 200, pauseAutomation(core, id), legacy);
      return true;
    }
    if (action === 'resume' && method === 'POST') {
      checkRate(req, 'write');
      const body = await readJsonBody(req);
      send(res, 200, resumeAutomation(core, id, body), legacy);
      return true;
    }
    if ((action === 'cancel' || action === 'cancel-last') && method === 'POST') {
      checkRate(req, 'write');
      send(res, 200, cancelLastAutomation(core, id), legacy);
      return true;
    }
    if ((action === 'runs' || action === 'history') && method === 'GET') {
      checkRate(req, 'read');
      const url = new URL(`http://local${req.url || pathname}`);
      const limitRaw = Number(url.searchParams.get('limit') || 50);
      const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : 50;
      const cursorRaw = url.searchParams.get('cursor') || '0';
      const offset = /^\d{1,6}$/.test(cursorRaw) ? Number(cursorRaw) : 0;
      send(res, 200, automationHistory(core, id, { limit, offset }), legacy);
      return true;
    }
    if (action === 'fire' && method === 'POST') {
      checkRate(req, 'write');
      const body = (await readJsonBody(req)) || {};
      core.triggers.reloadIfChanged?.();
      const trigger = core.triggers.get(id);
      if (!trigger) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
      const manual = body.manual === true;
      if (!manual && trigger.type === 'webhook' && trigger.secret) {
        const provided = req.headers['x-icolink-trigger-secret'];
        if (!safeEqual(String(provided || ''), trigger.secret)) {
          throw new HttpError(401, '触发器口令不正确', 'trigger_secret_invalid');
        }
      }
      const result = await fireAutomation(core, id, {
        manual,
        reason: typeof body.reason === 'string' ? body.reason : '',
        eventId: typeof body.eventId === 'string' ? body.eventId : '',
        dedupeSec: 600,
      });
      return sendFireResult(res, result, legacy);
    }
    if (action === 'run' && method === 'POST') {
      checkRate(req, 'write');
      const body = (await readJsonBody(req)) || {};
      // 「立即运行」是用户显式动作；manual 默认 true（旧 /fire 仍需显式 manual）。
      const manual = body.manual !== false;
      const result = await fireAutomation(core, id, {
        manual,
        reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason : '手动触发',
        eventId: typeof body.eventId === 'string' ? body.eventId : '',
        dedupeSec: 600,
      });
      return sendFireResult(res, result, legacy);
    }
    throw new HttpError(405, '这个自动化不支持该操作', 'method_not_allowed');
  };
}

function sendFireResult(res, result, legacy) {
  if (result.skipped) {
    if (Number(result.status) >= 400) {
      throw new HttpError(Number(result.status), result.reason, result.code || 'trigger_blocked');
    }
    if (result.code === 'trigger_blocked') {
      throw new HttpError(500, result.reason, 'trigger_blocked');
    }
    send(
      res,
      200,
      {
        skipped: true,
        reason: result.reason,
        ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
        ...(result.reasonParams ? { reasonParams: result.reasonParams } : {}),
        ...(result.code ? { code: result.code } : {}),
      },
      legacy,
    );
    return true;
  }
  const run = publicRun(result.run);
  send(
    res,
    201,
    { run, threadId: run.threadId || run.id, automationId: run.origin?.automationId || '' },
    legacy,
  );
  return true;
}
