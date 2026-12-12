/* Anthropic Messages ⇄ OpenAI Chat Completions 的本机转换层（双向）。
 *
 * 方向由路径决定：
 * - /messages           → 上游 OpenAI   （Anthropic 形状的 CLI）
 * - /chat/completions   → 上游 Anthropic（OpenAI 形状的 provider）
 * 两个方向共用同一个监听、同一个一次性令牌，按 Harness id 找各自的上游。
 *
 * 为什么需要它：DeepSeek Harness 只会说 Anthropic Messages，而西湖网关的
 * Anthropic 面只给 Qwen_claude 出正文，deepseek-flash 这类模型只回思考块
 * （同一个网关的 OpenAI 面却是正常的）。于是由 icolink 在自己家里翻译一次，
 * CLI 拿到的仍是一个标准的 Anthropic 端点，模型与密钥都不用改。
 *
 * 边界：
 * - 只监听 127.0.0.1，且路径带一次性随机令牌，本机其它进程猜不到。
 * - 不存密钥：上游鉴权直接用调用方（CLI）发来的那一个，转发完即止。
 * - 只允许打 getUpstream() 给出的地址，不跟随重定向，避免变成任意 SSRF 跳板。
 * - 不做工具执行、不做缓存，只做协议形状转换。
 * - 一个监听带多个 Harness：路径第二段是 Harness id，各自转发到各自的网关，
 *   这样 claude 和 dsh 可以接不同上游而互不影响。
 *
 * 实现分在 src/bridge/ 下：
 * - wire.js            字节上限、读体、上游闸门、告警、错误信封
 * - upstream-url.js    两个方向的端点拼接
 * - convert-*.js       请求与响应的形状转换
 * - relay-*.js         两个方向的转发生命周期与事件序列
 * 本文件只保留装配、路由与监听生命周期。
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';

import { describeCapabilities } from './protocols.js';
import { anthropicError } from './bridge/wire.js';
import { createForwardHandler } from './bridge/relay-forward.js';
import { createReverseHandler } from './bridge/relay-reverse.js';

// 转换函数的对外入口保持不变：测试与外部调用方都从这里取。
export { toOpenAIRequest } from './bridge/convert-forward.js';
export { toAnthropicRequest, toOpenAIResponse } from './bridge/convert-reverse.js';

/** 和 registry / server 路由用的是同一套 id 规则，宽松一点没关系，能用就行。 */
const HARNESS_ID = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * 建一个转换层实例。`getUpstream(id)` 每次请求才读，改了地址不用重建。
 */
export function createBridge({ getUpstream }) {
  const token = randomBytes(16).toString('hex');
  let server = null;
  let base = '';
  let starting = null;

  const handleMessages = createForwardHandler({ getUpstream });
  const handleChatCompletions = createReverseHandler({ getUpstream });

  const handle = async (req, res) => {
    // 路径里的一次性令牌就是鉴权：没有它连路由都不匹配。
    const pathname = String(req.url || '/').split('?')[0];
    if (!pathname.startsWith(`/${token}/`)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(anthropicError('not_found_error', '没有这个接口'));
      return;
    }
    const rest = pathname.slice(token.length + 2);
    // 只读的协议能力表：告诉调用方「哪些能转、哪些会降级、哪些直接 400」。
    // GET 本来就不能打 /messages，因此不会和 Harness 路由冲突。
    if (req.method === 'GET' && (rest === 'capabilities' || rest === 'capabilities/')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(describeCapabilities(), null, 2));
      return;
    }
    const slash = rest.indexOf('/');
    const harnessId = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? '' : rest.slice(slash + 1);
    if (!HARNESS_ID.test(harnessId)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(anthropicError('not_found_error', '没有这个接口'));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(anthropicError('invalid_request_error', '只接受 POST'));
      return;
    }
    if (tail.endsWith('chat/completions')) {
      await handleChatCompletions(req, res, harnessId);
      return;
    }
    if (tail.endsWith('messages')) {
      await handleMessages(req, res, harnessId);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(anthropicError('not_found_error', '没有这个接口'));
  };

  const start = () => {
    if (starting) return starting;
    starting = (async () => {
      const created = http.createServer((req, res) => {
        handle(req, res).catch(() => {
          const message = '转换层内部错误';
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(anthropicError('api_error', message));
            return;
          }
          // 头已经发出去了：此时再写一段裸 JSON 会破坏 SSE 解析。
          // 流里只允许 data 帧；这一帧同时带 type 与 error 两个字段，
          // 两个方向的客户端都能识别成错误。
          const streaming = String(res.getHeader('content-type') || '').includes('text/event-stream');
          if (streaming) {
            const payload = JSON.stringify({ type: 'error', error: { type: 'api_error', message } });
            try {
              res.write(`event: error\ndata: ${payload}\n\n`);
            } catch {
              /* 连接已经断了 */
            }
          }
          res.end();
        });
      });
      // Node 默认的 requestTimeout 是 5 分钟；长连接与慢速大请求不该被这条
      // 默认值掐断。请求体本身有 MAX_BODY 上限，不需要靠 socket 超时兜底。
      created.requestTimeout = 0;
      created.headersTimeout = 60_000;
      created.timeout = 0;
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          created.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          created.off('error', onError);
          resolve();
        };
        created.once('error', onError);
        created.once('listening', onListening);
        created.listen(0, '127.0.0.1');
      });
      const address = created.address();
      server = created;
      base = `http://127.0.0.1:${address.port}/${token}`;
      // 不 unref 的话，`icolink run` 这种一次性命令会被这个监听拖住不退。
      created.unref();
      return base;
    })();
    // 起来失败时把状态清掉，下次还有机会重试；否则会永久卡在一个失败的 promise 上。
    starting.catch(() => {
      starting = null;
    });
    return starting;
  };

  return {
    /** 给某个 Harness 用的端点前缀；没起来时返回空串，调用方据此回落到直连。 */
    baseUrlFor(harnessId) {
      if (!server || !base) return '';
      return `${base}/${harnessId}`;
    },
    get running() {
      return Boolean(server);
    },
    start,
    ready: () => starting || Promise.resolve(''),
    async close() {
      const closing = server;
      server = null;
      base = '';
      starting = null;
      if (!closing) return;
      await new Promise((resolve) => closing.close(resolve));
    },
  };
}
