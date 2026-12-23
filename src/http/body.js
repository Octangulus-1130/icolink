/**
 * 请求体读取。
 *
 * 上限与错误码集中在这里：路由只管拿对象，不再各自实现长度检查，
 * 也不会出现某个端点忘了限制请求体大小。
 */

import { HttpError } from '../security.js';

export const MAX_BODY = 256 * 1024;

export async function readJsonBody(req, { maxBytes } = {}) {
  const limit =
    Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.trunc(Number(maxBytes)) : MAX_BODY;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求体过大', 'body_too_large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON', 'bad_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是一个对象', 'bad_body');
  }
  return parsed;
}
