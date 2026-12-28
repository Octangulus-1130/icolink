/** Phase 4：收件箱只读列表/计数与统一处置路由。 */
import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { listInbox, markInboxRead, resolveInboxItem } from '../inbox/service.js';

const ITEM_RESOLVE = /^\/api\/inbox\/([^/]{1,140})\/resolve$/;
const WINDOW_MS = 60_000;

function createRateLimiter() {
  const buckets = new Map();
  return function check(req, kind) {
    const limit = kind === 'write' ? 30 : 120;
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

export function createInboxRoutes({ core }) {
  const checkRate = createRateLimiter();
  return async function handleInbox(req, res, { url, pathname, method }) {
    if (pathname === '/api/inbox' && method === 'GET') {
      checkRate(req, 'read');
      sendJson(
        res,
        200,
        listInbox(core, {
          state: url.searchParams.get('state') || 'pending',
          kind: url.searchParams.get('kind') || '',
          projectId: url.searchParams.get('projectId') || '',
          limit: url.searchParams.get('limit') ?? undefined,
          cursor: url.searchParams.get('cursor') ?? undefined,
        }),
      );
      return true;
    }
    if (pathname === '/api/inbox/count' && method === 'GET') {
      checkRate(req, 'read');
      const payload = listInbox(core, { limit: 1 });
      sendJson(res, 200, { pending: payload.pending, countsByKind: payload.countsByKind });
      return true;
    }
    if (pathname === '/api/inbox/read' && method === 'POST') {
      checkRate(req, 'write');
      const body = await readJsonBody(req);
      sendJson(res, 200, markInboxRead(core, body));
      return true;
    }
    const match = ITEM_RESOLVE.exec(pathname);
    if (match && method === 'POST') {
      checkRate(req, 'write');
      const body = await readJsonBody(req);
      let itemId = '';
      try {
        itemId = decodeURIComponent(match[1]);
      } catch {
        throw new HttpError(400, '收件箱条目 ID 不合法', 'inbox_item_invalid');
      }
      sendJson(res, 200, await resolveInboxItem(core, itemId, body));
      return true;
    }
    return false;
  };
}
