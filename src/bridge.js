/* Anthropic Messages → OpenAI Chat Completions 的本机转换层。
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
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';

const MAX_BODY = 8 * 1024 * 1024;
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
/** 上游可能不认 CLI 要的超大预算，收一收更稳。 */
const MAX_OUTPUT_TOKENS = 32_768;
/** 和 registry / server 路由用的是同一套 id 规则，宽松一点没关系，能用就行。 */
const HARNESS_ID = /^[A-Za-z0-9_-]{1,40}$/;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 把 Anthropic 的 content block 摊平成 OpenAI 的 role/content/tool_calls。 */
function toOpenAIMessages(body) {
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const message of body.messages || []) {
    if (typeof message?.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    const texts = [];
    const toolCalls = [];
    const toolResults = [];
    for (const block of message?.content || []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      } else if (block?.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input || {}) },
        });
      } else if (block?.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content: textOf(block.content) || JSON.stringify(block.content ?? ''),
        });
      }
    }
    // tool 消息必须紧跟对应的 tool_calls，顺序反了 OpenAI 会拒。
    if (toolResults.length) messages.push(...toolResults);
    if (texts.length || toolCalls.length) {
      const entry = { role: message.role, content: texts.join('\n') || null };
      if (toolCalls.length) entry.tool_calls = toolCalls;
      messages.push(entry);
    }
  }
  return messages;
}

export function toOpenAIRequest(body) {
  const payload = {
    model: body.model,
    messages: toOpenAIMessages(body),
    max_tokens: Math.min(Number(body.max_tokens) || 4096, MAX_OUTPUT_TOKENS),
    // 跟着调用方要的形状走：它要 JSON 就去要 JSON，别拿一份流回去让上层解析失败。
    stream: body.stream !== false,
  };
  if (Number.isFinite(Number(body.temperature))) payload.temperature = Number(body.temperature);
  if (Number.isFinite(Number(body.top_p))) payload.top_p = Number(body.top_p);
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    payload.stop = body.stop_sequences.slice(0, 4);
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools
      .filter((tool) => tool?.name)
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          parameters: tool.input_schema || { type: 'object', properties: {} },
        },
      }));
    // 「必须调工具」这类意图要一起转过去，否则上游按默认的 auto 处理，
    // 直接回一段文本、不给 tool_use，调用方拿不到结构化结果还看不出原因。
    const pick = body.tool_choice;
    if (pick?.type === 'any') payload.tool_choice = 'required';
    else if (pick?.type === 'tool' && pick.name) {
      payload.tool_choice = { type: 'function', function: { name: pick.name } };
    } else if (pick?.type === 'none') payload.tool_choice = 'none';
  }
  return payload;
}

function stopReasonOf(finishReason) {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function anthropicError(type, message) {
  return JSON.stringify({ type: 'error', error: { type, message } });
}

/** 上游可能写成 .../v1 或 .../v1/，统一去掉尾巴再拼 /chat/completions。 */
function chatCompletionsUrl(base) {
  return `${String(base).replace(/\/+$/, '')}/chat/completions`;
}

/**
 * 建一个转换层实例。`getUpstream(id)` 每次请求才读，改了地址不用重建。
 */
export function createBridge({ getUpstream }) {
  const token = randomBytes(16).toString('hex');
  let server = null;
  let base = '';
  let starting = null;

  const handleMessages = async (req, res, harnessId) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(anthropicError('invalid_request_error', '请求体过大'));
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(anthropicError('invalid_request_error', '请求体过大'));
        return;
      }
      chunks.push(chunk);
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(anthropicError('invalid_request_error', '请求体不是合法 JSON'));
      return;
    }

    const upstream = String(getUpstream(harnessId) || '');
    if (!upstream) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', '没有配置上游接口地址'));
      return;
    }

    // 直接把 CLI 带来的凭据转给上游；转换层自己不留任何密钥。
    const key = String(
      req.headers['x-api-key']
      || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || '',
    );

    // 客户端断开（用户点停止、关掉窗口）时要立刻掐掉上游，否则网关那边会
    // 按 token 继续跑到超时。不能用 req 的 close：它在请求体读完时就触发了。
    const clientGone = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) clientGone.abort();
    });

    // 空闲计时器：每收到一块流数据就重置。总上限只兜底，不参与正常判断。
    const upstreamAbort = new AbortController();
    let idleTimer = null;
    let maxTimer = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        upstreamAbort.abort(new Error('upstream_idle'));
      }, UPSTREAM_IDLE_TIMEOUT_MS);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };
    const clearUpstreamTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      idleTimer = null;
      maxTimer = null;
    };
    armIdle();
    maxTimer = setTimeout(() => {
      upstreamAbort.abort(new Error('upstream_max'));
    }, UPSTREAM_MAX_MS);
    if (typeof maxTimer.unref === 'function') maxTimer.unref();

    let response;
    try {
      response = await fetch(chatCompletionsUrl(upstream), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(toOpenAIRequest(body)),
        redirect: 'error',
        signal: AbortSignal.any([upstreamAbort.signal, clientGone.signal]),
      });
    } catch (error) {
      clearUpstreamTimers();
      const message = upstreamAbort.signal.aborted
        ? (String(upstreamAbort.signal.reason?.message || '') === 'upstream_max'
          ? '上游请求超过 2 小时总上限'
          : '上游长时间没有响应（5 分钟无数据）')
        : `上游请求失败：${error?.message || error}`;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', clientGone.signal.aborted ? '客户端已断开' : message));
      return;
    }

    if (!response.ok) {
      // 先读完错误体，再清计时器。清早了的话，上游发一个 4xx 头然后卡着不吐 body，
      // 这次请求就再也没有截止时间——改动之前那个 600 秒的 AbortSignal.timeout
      // 至少还兜着这一层。计时器活着时，到点 abort 会让 response.text() 直接失败。
      const text = await response.text().catch(() => '');
      clearUpstreamTimers();
      res.writeHead(response.status, { 'content-type': 'application/json' });
      // 原样带上上游的状态码与片段，CLI 那边才能看出是鉴权还是限流。
      // 404 补一句路径提示，但不要把完整地址拼进去：地址允许带 query，
      // 那里面可能有密钥，而这段文字会进运行输出并存进历史。
      const hint = response.status === 404
        ? '（上游没有这个路径：OpenAI 面是 {接口地址}/chat/completions，检查地址是不是少了 /v1）'
        : '';
      res.end(anthropicError('api_error', (text.slice(0, 800) || `上游返回 ${response.status}`) + hint));
      return;
    }

    // 注意：这里不能按「客户端要不要流」来选出口。网关不认 stream 参数是常事
    // （这个转译层就是为行为不一致的网关准备的），所以下面只看上游回了什么形状，
    // 两个出口共用同一套 block 序列。
    const wantsStream = body.stream === true;
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }

    const blocks = new Map();
    let summary = null;

    const send = (event, data) => {
      if (wantsStream) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return;
      }
      if (event === 'content_block_start') {
        blocks.set(data.index, { block: { ...data.content_block }, json: '' });
      } else if (event === 'content_block_delta') {
        const slot = blocks.get(data.index);
        if (!slot) return;
        if (data.delta.type === 'text_delta') slot.block.text = (slot.block.text || '') + data.delta.text;
        else if (data.delta.type === 'input_json_delta') slot.json += data.delta.partial_json || '';
      } else if (event === 'message_delta') {
        summary = data;
      }
    };

    const finish = () => {
      clearUpstreamTimers();
      if (wantsStream) {
        res.end();
        return;
      }
      const content = [...blocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, slot]) => {
          if (slot.block.type !== 'tool_use') return { type: 'text', text: slot.block.text || '' };
          let input = {};
          try { input = JSON.parse(slot.json || '{}'); } catch { input = {}; }
          return { type: 'tool_use', id: slot.block.id, name: slot.block.name, input };
        });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content,
        stop_reason: summary?.delta?.stop_reason || 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: summary?.usage?.input_tokens || 0, output_tokens: summary?.usage?.output_tokens || 0 },
      }));
    };

    const fail = (message) => {
      clearUpstreamTimers();
      if (wantsStream) {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
        send('error', { type: 'error', error: { type: 'api_error', message } });
        res.end();
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', message));
    };

    send('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    // 上游回的是完整 JSON（多半是不认 stream 参数的网关）：把它拆成同序的
    // block 事件交给 send，流客户端拿到的仍是一条正常的 Anthropic 流，
    // 而不是「200 + 空正文」。这一步不做的话，正文和 tool_use 会被静默吞掉。
    if (!/text\/event-stream/i.test(response.headers.get('content-type') || '')) {
      let data;
      try {
        data = await response.json();
      } catch {
        fail('上游返回的不是合法 JSON');
        return;
      }
      clearUpstreamTimers();
      const choice = data.choices?.[0] || {};
      const message = choice.message || {};
      const whole = [];
      if (typeof message.content === 'string' && message.content) {
        whole.push({ type: 'text', text: message.content });
      }
      for (const call of message.tool_calls || []) {
        whole.push({
          type: 'tool_use',
          id: call.id,
          name: call.function?.name,
          input: call.function?.arguments || '{}',
        });
      }
      whole.forEach((block, slot) => {
        const contentBlock = block.type === 'tool_use'
          ? { type: 'tool_use', id: block.id, name: block.name, input: {} }
          : { type: 'text', text: '' };
        send('content_block_start', { type: 'content_block_start', index: slot, content_block: contentBlock });
        if (block.type === 'tool_use') {
          send('content_block_delta', {
            type: 'content_block_delta',
            index: slot,
            delta: { type: 'input_json_delta', partial_json: block.input },
          });
        } else {
          send('content_block_delta', {
            type: 'content_block_delta',
            index: slot,
            delta: { type: 'text_delta', text: block.text },
          });
        }
        send('content_block_stop', { type: 'content_block_stop', index: slot });
      });
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReasonOf(choice.finish_reason), stop_sequence: null },
        usage: {
          input_tokens: data.usage?.prompt_tokens || 0,
          output_tokens: data.usage?.completion_tokens || 0,
        },
      });
      send('message_stop', { type: 'message_stop' });
      finish();
      return;
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let index = 0;
    let textOpen = false;
    let chars = 0;
    let stopReason = 'end_turn';
    // Anthropic 的 content block 是串行的，OpenAI 的 tool_calls 分片却是
    // 按 index 交错到达，所以先攒齐、最后一次性按顺序发出去。
    const tools = new Map();

    const closeText = () => {
      if (!textOpen) return;
      send('content_block_stop', { type: 'content_block_stop', index });
      textOpen = false;
      index += 1;
    };

    try {
      for await (const chunk of response.body) {
        armIdle();
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let event;
          try { event = JSON.parse(payload); } catch { continue; }
          // 网关在流里报错时给的是 {"error":{...}}，没有 choices。吞掉它的话
          // 客户端只会看到「200 + 空回答」，额度与限流问题全被掩盖成「模型没说话」。
          if (event.error) {
            closeText();
            fail(event.error.message || '上游返回错误');
            return;
          }
          const choice = event.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta || {};
          if (typeof delta.content === 'string' && delta.content) {
            if (!textOpen) {
              textOpen = true;
              send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
            }
            chars += delta.content.length;
            send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta.content } });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const slot = call.index ?? 0;
              if (!tools.has(slot)) tools.set(slot, { id: '', name: '', args: '' });
              const item = tools.get(slot);
              if (call.id) item.id = call.id;
              if (call.function?.name) item.name += call.function.name;
              if (typeof call.function?.arguments === 'string') item.args += call.function.arguments;
            }
          }
          if (choice.finish_reason) stopReason = stopReasonOf(choice.finish_reason);
        }
      }
    } catch (error) {
      closeText();
      fail(`上游流中断：${error?.message || error}`);
      return;
    }

    closeText();
    clearUpstreamTimers();
    for (const [slot, item] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
      if (!item.name) continue;
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: item.id || `toolu_${slot}`, name: item.name, input: {} },
      });
      if (item.args) {
        send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: item.args } });
      }
      send('content_block_stop', { type: 'content_block_stop', index });
      index += 1;
    }
    if (tools.size) stopReason = 'tool_use';

    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: chars },
    });
    send('message_stop', { type: 'message_stop' });
    finish();
  };

  const handle = async (req, res) => {
    // 路径里的一次性令牌就是鉴权：没有它连路由都不匹配。
    const pathname = String(req.url || '/').split('?')[0];
    if (!pathname.startsWith(`/${token}/`)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(anthropicError('not_found_error', '没有这个接口'));
      return;
    }
    const rest = pathname.slice(token.length + 2);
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
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          res.end(anthropicError('api_error', '转换层内部错误'));
        });
      });
      // Node 默认的 requestTimeout 是 5 分钟；长连接与慢速大请求不该被这条
      // 默认值掐断。请求体本身有 MAX_BODY 上限，不需要靠 socket 超时兜底。
      created.requestTimeout = 0;
      created.headersTimeout = 60_000;
      created.timeout = 0;
      await new Promise((resolve, reject) => {
        const onError = (error) => { created.off('listening', onListening); reject(error); };
        const onListening = () => { created.off('error', onError); resolve(); };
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
    starting.catch(() => { starting = null; });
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
