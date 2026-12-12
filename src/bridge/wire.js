/* 转换层的线路层：字节上限、请求体读取、上游闸门、告警与工具参数归一。
 *
 * 这些函数被两个方向的 handler 与 relay 共用，且都不持有跨请求状态
 * （定时器句柄通过返回值交给调用方释放）。放在叶节点，避免
 * relay ⇄ bridge 互相 import 形成环。
 */

import { BRIDGE_LIMITS } from '../protocols.js';

const MAX_BODY = BRIDGE_LIMITS.maxBodyBytes;
/** 错误正文只留开头：上游回一个巨型 HTML 错误页时，不该整份读进内存。 */
const MAX_ERROR_BODY = 64 * 1024;
/** 成功响应是完整 JSON（非流上游），给一个比请求体宽松、但仍然有上限的值。 */
const MAX_JSON_BODY = 16 * 1024 * 1024;
/** 单条 SSE data 行：正常事件只有几 KB；上限要容得下一整块工具参数（1 MB）+ 帧开销。 */
const MAX_SSE_LINE = 2 * 1024 * 1024;
/** 非流客户端要把正文攒回一个 message；再长就不该由转换层替上游兜底。 */
const MAX_COLLECTED_TEXT = 8 * 1024 * 1024;
/**
 * 上游超时改成分段计时。
 *
 * 以前是一个固定的 600 秒总超时：一次长回答只要流超过 10 分钟就被掐断，
 * 用户看到的是「连接超时」，但上游其实一直在正常吐字。现在拆成两个闸：
 * - 空闲超时：连续 5 分钟一个字节都没有，才认定连接卡死；
 * - 总上限：2 小时兜底，防止一个永远不结束的流把进程拖住。
 * 每收到一块数据就重置空闲计时，长回答不再被总时长误杀。
 */
const UPSTREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UPSTREAM_MAX_MS = 2 * 60 * 60 * 1000;

/**
 * 读上游正文，带字节上限。
 *
 * `response.text()` / `.json()` 是「上游发多少读多少」：一个坏掉的上游
 * 用 4xx 回 200 MB，进程就跟着吃 200 MB。错误正文只需要开头一段；
 * 成功响应也应当有界，否则一次请求就能把内存顶上去。
 */
async function readBodyLimited(response, maxBytes, onActivity) {
  if (!response.body) return { text: '', truncated: false };
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      onActivity?.();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxBytes - total;
      if (room <= 0) {
        await response.body.cancel?.().catch(() => {});
        return { text: Buffer.concat(chunks).toString('utf8'), truncated: true };
      }
      if (buffer.length > room) {
        chunks.push(buffer.subarray(0, room));
        total = maxBytes;
        await response.body.cancel?.().catch(() => {});
        return { text: Buffer.concat(chunks).toString('utf8'), truncated: true };
      }
      chunks.push(buffer);
      total += buffer.length;
    }
  } catch {
    // 读一半失败：把已读到的交回去，调用方按上游错误处理。
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
}

/**
 * 把上游/对端给的工具参数归一化成「JSON 对象字符串」。
 *
 * 三种合法输入：空（无参数工具）、对象（有些网关直接给对象）、JSON 字符串。
 * 其余一律 ok:false ——调用方必须报错，不能拿 {} 顶替。
 */
function normalizeToolArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, json: '{}' };
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    try {
      return { ok: true, json: JSON.stringify(raw) };
    } catch {
      return { ok: false };
    }
  }
  if (typeof raw !== 'string') return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  return { ok: true, json: JSON.stringify(parsed) };
}

function anthropicError(type, message) {
  return JSON.stringify({ type: 'error', error: { type, message } });
}

function openAIError(message) {
  return JSON.stringify({ error: { message: String(message || '转译失败'), type: 'api_error' } });
}

/**
 * 错误正文会写进 CLI 的日志与运行历史。上游拿到过调用方的密钥，完全可能
 * 在错误里把它回显出来；地址里的 query 也可能带 key。两样都抹掉。
 */
function scrubSecrets(text, key, upstream) {
  let out = String(text ?? '');
  if (key && key.length >= 8) out = out.split(key).join('[redacted]');
  const base = String(upstream || '');
  if (base) out = out.split(base).join('{上游地址}');
  return out;
}

/** 读请求体：超限 413、JSON 坏 400；失败时已经写好响应，返回 undefined。 */
async function readJsonBody(req, res, { maxBody, sendError }) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBody) {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(sendError('请求体过大'));
    return undefined;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(sendError('请求体过大'));
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(sendError('请求体不是合法 JSON'));
    return undefined;
  }
}

/**
 * 客户端断开 + 上游空闲/总时长两道闸。
 * 断开时要立刻掐掉上游，否则网关那边会按 token 继续跑到超时；不能用 req 的
 * close，它在请求体读完时就触发了。空闲计时器每收到一块流就重置。
 */
function createUpstreamGuard(res) {
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) clientGone.abort();
  });
  const upstreamAbort = new AbortController();
  let idleTimer = null;
  let maxTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_idle')), UPSTREAM_IDLE_TIMEOUT_MS);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    idleTimer = null;
    maxTimer = null;
  };
  armIdle();
  maxTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_max')), UPSTREAM_MAX_MS);
  if (typeof maxTimer.unref === 'function') maxTimer.unref();
  return { clientGone, upstreamAbort, armIdle, clearTimers };
}

/** 预检警告：先写响应头；流已开始后只能追加 SSE 注释行。 */
function trackWarnings(review, res, wantsStream) {
  const codes = new Set(review.warnings.map((item) => item.code));
  const applyWarnings = () => {
    if (codes.size) res.setHeader('x-icolink-warnings', [...codes].join(','));
  };
  const noteWarn = (code) => {
    if (codes.has(code)) return;
    codes.add(code);
    if (wantsStream && res.headersSent) res.write(`: icolink-warning ${code}\n\n`);
  };
  applyWarnings();
  return { noteWarn, applyWarnings };
}

/** 上游回的是流还是整包 JSON，只看它自己的 content-type。 */
function isEventStream(response) {
  return /text\/event-stream/i.test(response.headers.get('content-type') || '');
}

export {
  MAX_BODY,
  MAX_ERROR_BODY,
  MAX_JSON_BODY,
  MAX_SSE_LINE,
  MAX_COLLECTED_TEXT,
  UPSTREAM_IDLE_TIMEOUT_MS,
  UPSTREAM_MAX_MS,
  readBodyLimited,
  normalizeToolArguments,
  anthropicError,
  openAIError,
  scrubSecrets,
  readJsonBody,
  createUpstreamGuard,
  trackWarnings,
  isEventStream,
};
