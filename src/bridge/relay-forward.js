/* 正向中继：Anthropic Messages 请求 → OpenAI 形状上游 → Anthropic 事件序列。
 *
 * 一次请求的生命周期都在这里：读体、预检、找上游、发请求、按上游回的
 * 形状（SSE 或整包 JSON）折回 Anthropic 的 content block 事件。
 *
 * 拆分纪律：
 * - 字节上限、读体、上游闸门、告警在 wire.js；
 * - 请求/响应形状转换在 convert-forward.js；
 * - 地址拼接在 upstream-url.js；
 * - 本文件只保留「转发」与「事件序列」。
 */

import {
  BRIDGE_LIMITS,
  DIRECTION_FORWARD,
  analyzeRequest,
  mapUpstreamError,
  summarizeIssues,
} from '../protocols.js';
import {
  MAX_BODY,
  MAX_ERROR_BODY,
  MAX_JSON_BODY,
  MAX_SSE_LINE,
  anthropicError,
  createUpstreamGuard,
  isEventStream,
  normalizeToolArguments,
  readBodyLimited,
  readJsonBody,
  scrubSecrets,
  trackWarnings,
} from './wire.js';
import { jsonChoiceBlocks, stopReasonOf, toOpenAIRequest } from './convert-forward.js';
import { chatCompletionsUrl } from './upstream-url.js';

/**
 * 非流出口的累积器 + 两个终态。
 *
 * `send()` 在流式客户端下直接写 SSE；在非流客户端下把同一串事件攒回
 * `blocks`，最后由 `finish()` 一次性序列化成 message。两个出口共用一套
 * block 序列——上游回流的形状与客户端要不要流无关。
 */
function createForwardSink({ res, wantsStream, model, applyWarnings, clearTimers }) {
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
    clearTimers();
    if (wantsStream) {
      res.end();
      return;
    }
    const content = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => {
        if (slot.block.type !== 'tool_use') return { type: 'text', text: slot.block.text || '' };
        const parsed = normalizeToolArguments(slot.json);
        return {
          type: 'tool_use',
          id: slot.block.id,
          name: slot.block.name,
          input: parsed.ok ? JSON.parse(parsed.json) : {},
        };
      });
    // 流式上游 + 非流客户端：动态警告（reasoning 等）要补进响应头，
    // 此时头还没发出去。
    applyWarnings();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: summary?.delta?.stop_reason || 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: summary?.usage?.input_tokens || 0,
          output_tokens: summary?.usage?.output_tokens || 0,
        },
      }),
    );
  };

  const fail = (message) => {
    clearTimers();
    if (wantsStream) {
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
      send('error', { type: 'error', error: { type: 'api_error', message } });
      res.end();
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(anthropicError('api_error', message));
  };

  return { send, finish, fail };
}

/** 把一整包 JSON 折出的 block 列表按顺序发成 start / delta / stop 三连。 */
function emitWholeBlocks(sink, blocks) {
  blocks.forEach((block, slot) => {
    const contentBlock =
      block.type === 'tool_use'
        ? { type: 'tool_use', id: block.id, name: block.name, input: {} }
        : { type: 'text', text: '' };
    sink.send('content_block_start', {
      type: 'content_block_start',
      index: slot,
      content_block: contentBlock,
    });
    if (block.type === 'tool_use') {
      sink.send('content_block_delta', {
        type: 'content_block_delta',
        index: slot,
        delta: { type: 'input_json_delta', partial_json: block.input },
      });
    } else {
      sink.send('content_block_delta', {
        type: 'content_block_delta',
        index: slot,
        delta: { type: 'text_delta', text: block.text },
      });
    }
    sink.send('content_block_stop', { type: 'content_block_stop', index: slot });
  });
}

/**
 * 上游回完整 JSON（多半是不认 stream 参数的网关）：拆成同序的 block 事件
 * 交给 send，流客户端拿到的仍是一条正常的 Anthropic 流。
 */
async function relayForwardJson({ response, sink, armIdle, clearTimers, scrub }) {
  const { text: raw, truncated } = await readBodyLimited(response, MAX_JSON_BODY, armIdle);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    sink.fail(truncated ? '上游响应超过 16 MB 上限' : '上游返回的不是合法 JSON');
    return;
  }
  clearTimers();
  // HTTP 200 + {"error":...} 是网关的常见形状（额度、鉴权、内容审核）。
  // 不认它，就会变成「200 + 空回答」，问题全被藏起来。
  if (data?.error) {
    sink.fail(scrub(data.error.message || '上游返回错误'));
    return;
  }
  if (!data || !Array.isArray(data.choices) || !data.choices.length) {
    sink.fail('上游返回的 JSON 缺少 choices');
    return;
  }
  const choice = data.choices[0] || {};
  const converted = jsonChoiceBlocks(data);
  if (!converted.ok) {
    sink.fail(converted.error);
    return;
  }
  emitWholeBlocks(sink, converted.blocks);
  sink.send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReasonOf(choice.finish_reason), stop_sequence: null },
    usage: {
      input_tokens: data.usage?.prompt_tokens || 0,
      output_tokens: data.usage?.completion_tokens || 0,
    },
  });
  sink.send('message_stop', { type: 'message_stop' });
  sink.finish();
}

function closeTextBlock(sink, state) {
  if (!state.textOpen) return;
  sink.send('content_block_stop', { type: 'content_block_stop', index: state.index });
  state.textOpen = false;
  state.index += 1;
}

/** 记下上游在流里报的真实用量；没报时由收尾处退回字符数估算。 */
function applyUsage(state, event) {
  if (event.usage && Number.isFinite(Number(event.usage.completion_tokens))) {
    state.usage = {
      input: Number(event.usage.prompt_tokens) || 0,
      output: Number(event.usage.completion_tokens) || 0,
    };
  }
}

function applyTextDelta(state, sink, delta, noteWarn) {
  // DeepSeek 一类网关会把思维链放在 reasoning_content 里。它不是正文，
  // 不能混进 text_delta（会污染回答），但凭空消失也要留痕。
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
    noteWarn('reasoning_dropped');
  }
  // 结构化输出被拒时，OpenAI 用 refusal 字段给理由。丢掉它，用户只看到
  // 一个空回答，会以为模型坏了。
  const piece =
    typeof delta.content === 'string' && delta.content
      ? delta.content
      : typeof delta.refusal === 'string' && delta.refusal
        ? delta.refusal
        : '';
  if (!piece) return;
  if (typeof delta.refusal === 'string' && delta.refusal) noteWarn('refusal_as_text');
  if (!state.textOpen) {
    state.textOpen = true;
    sink.send('content_block_start', {
      type: 'content_block_start',
      index: state.index,
      content_block: { type: 'text', text: '' },
    });
  }
  state.chars += piece.length;
  sink.send('content_block_delta', {
    type: 'content_block_delta',
    index: state.index,
    delta: { type: 'text_delta', text: piece },
  });
}

/**
 * 工具调用分片累积。返回错误文案表示必须中止；返回 null 表示还可以继续。
 * 上限有三道：槽位数、单槽位参数、合计参数——最后一道防的是 64 × 1 MB。
 */
function applyToolDeltas(state, calls) {
  for (const call of calls) {
    const slot = call.index ?? 0;
    if (!state.tools.has(slot)) {
      if (state.tools.size >= BRIDGE_LIMITS.maxToolSlots) {
        return '上游一次返回的工具调用过多，已停止转发';
      }
      state.tools.set(slot, { id: '', name: '', args: '' });
    }
    const item = state.tools.get(slot);
    if (call.id) item.id = String(call.id).slice(0, BRIDGE_LIMITS.maxNameChars);
    if (call.function?.name) {
      item.name = (item.name + call.function.name).slice(0, BRIDGE_LIMITS.maxNameChars);
    }
    // 对象型 arguments 在分片流里没有标准位置，出现就视为坏上游。
    if (call.function?.arguments !== undefined && typeof call.function.arguments !== 'string') {
      return '上游返回的工具参数不是字符串，无法拼接';
    }
    if (typeof call.function?.arguments === 'string') {
      item.args += call.function.arguments;
      state.totalToolArgs += call.function.arguments.length;
      // 分片是上游想发多少就发多少；不设上限时，一个坏掉的上游
      // 能靠持续吐参数把进程内存吃光。
      if (state.totalToolArgs > BRIDGE_LIMITS.maxBodyBytes) {
        return '上游返回的工具参数合计超过 8 MB，已停止转发';
      }
      if (item.args.length > BRIDGE_LIMITS.maxToolArguments) {
        return '上游返回的工具参数超过 1 MB 上限，已停止转发';
      }
    }
  }
  return null;
}

/** 一个 choice 里的 delta：正文、工具分片、结束原因。 */
function applyChoiceDelta(state, choice, { sink, noteWarn }) {
  const delta = choice.delta || {};
  applyTextDelta(state, sink, delta, noteWarn);
  if (Array.isArray(delta.tool_calls)) {
    const problem = applyToolDeltas(state, delta.tool_calls);
    if (problem) return problem;
  }
  if (choice.finish_reason) state.stopReason = stopReasonOf(choice.finish_reason);
  return null;
}

/**
 * 消费一条 SSE 行。返回错误文案表示要中止；返回 null 表示继续。
 * 网关在流里报错时给的是 {"error":{...}}，没有 choices。吞掉它的话，
 * 客户端只会看到「200 + 空回答」，额度与限流问题全被掩盖成「模型没说话」。
 */
function consumeForwardLine(line, { sink, state, noteWarn, scrub }) {
  if (line.length > MAX_SSE_LINE) return '上游数据行过长，已停止转发';
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return null;
  }
  if (event.error) return scrub(event.error.message || '上游返回错误');
  applyUsage(state, event);
  const choice = event.choices?.[0];
  if (!choice) return null;
  return applyChoiceDelta(state, choice, { sink, noteWarn });
}

/** 收尾时才发工具块：Anthropic 的 block 串行，OpenAI 的分片却是交错到达的。 */
function emitForwardTools(sink, state) {
  for (const [slot, item] of [...state.tools.entries()].sort((a, b) => a[0] - b[0])) {
    if (!item.name) continue;
    // 分片拼起来的参数必须能解析成对象；否则客户端拿到的是一个会抛
    // JSON.parse 的 tool_use，而且错误现场在流里，几乎无法定位。
    const parsed = normalizeToolArguments(item.args);
    if (!parsed.ok) return `上游返回的工具参数不是合法 JSON（${item.name}）`;
    sink.send('content_block_start', {
      type: 'content_block_start',
      index: state.index,
      content_block: { type: 'tool_use', id: item.id || `toolu_${slot}`, name: item.name, input: {} },
    });
    sink.send('content_block_delta', {
      type: 'content_block_delta',
      index: state.index,
      delta: { type: 'input_json_delta', partial_json: parsed.json },
    });
    sink.send('content_block_stop', { type: 'content_block_stop', index: state.index });
    state.index += 1;
  }
  return null;
}

async function relayForwardStream({ response, sink, armIdle, clearTimers, noteWarn, scrub }) {
  const decoder = new TextDecoder();
  let buffer = '';
  const state = {
    index: 0,
    textOpen: false,
    chars: 0,
    stopReason: 'end_turn',
    // 上游在最后一块里报的真实用量。没报时退回字符数估算——它不是 token，
    // 但比「一律 0」更能让上层看出「这一轮确实产出了东西」。
    usage: null,
    // Anthropic 的 content block 是串行的，OpenAI 的 tool_calls 分片却是
    // 按 index 交错到达；先攒齐，最后一次性按顺序发出去。
    tools: new Map(),
    // 单个槽位 1 MB 不够：64 个槽位仍然可以凑到 64 MB。给合计也设一道闸。
    totalToolArgs: 0,
  };
  const closeText = () => closeTextBlock(sink, state);

  try {
    for await (const chunk of response.body) {
      armIdle();
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        const problem = consumeForwardLine(line, { sink, state, noteWarn, scrub });
        if (problem) {
          closeText();
          sink.fail(problem);
          return;
        }
      }
      // 一条永远不换行的 data 行会把 buffer 无限撑大。
      if (buffer.length > MAX_SSE_LINE) {
        closeText();
        sink.fail('上游数据行过长，已停止转发');
        return;
      }
    }
  } catch (error) {
    closeText();
    sink.fail(scrub(`上游流中断：${error?.message || error}`));
    return;
  }

  closeText();
  clearTimers();
  const problem = emitForwardTools(sink, state);
  if (problem) {
    sink.fail(problem);
    return;
  }
  if (state.tools.size) state.stopReason = 'tool_use';

  sink.send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: state.stopReason, stop_sequence: null },
    usage: state.usage
      ? { input_tokens: state.usage.input, output_tokens: state.usage.output }
      : { output_tokens: state.chars },
  });
  sink.send('message_stop', { type: 'message_stop' });
  sink.finish();
}

/**
 * 建一个正向 handler。`getUpstream(id)` 每次请求才读，改了地址不用重建。
 */
function createForwardHandler({ getUpstream }) {
  return async (req, res, harnessId) => {
    const body = await readJsonBody(req, res, {
      maxBody: MAX_BODY,
      sendError: (message) => anthropicError('invalid_request_error', message),
    });
    if (body === undefined) return;

    // 预检必须在读上游、发任何字节之前：不支持的块要在这里 400，
    // 而不是先转发一份缺了图片的请求、再让模型按错误前提回答。
    const review = analyzeRequest(DIRECTION_FORWARD, body);
    if (review.fatal.length) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: summarizeIssues(review.fatal),
            detail: review.fatal.slice(0, 20),
          },
        }),
      );
      return;
    }
    const wantsStream = body.stream === true;
    // 流式响应的头已经发出去了，之后才发现的降级只能走 SSE 注释行。
    // 注释按 SSE 规范会被客户端忽略，不会破坏事件解析。
    const { noteWarn, applyWarnings } = trackWarnings(review, res, wantsStream);

    const upstream = String(getUpstream(harnessId) || '');
    if (!upstream) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', '没有配置上游接口地址'));
      return;
    }

    // 直接把 CLI 带来的凭据转给上游；转换层自己不留任何密钥。
    const key = String(
      req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '',
    );

    // 客户端断开（用户点停止、关掉窗口）时要立刻掐掉上游，否则网关那边会
    // 按 token 继续跑到超时。不能用 req 的 close：它在请求体读完时就触发了。
    // 空闲计时器：每收到一块流数据就重置。总上限只兜底，不参与正常判断。
    const { clientGone, upstreamAbort, armIdle, clearTimers } = createUpstreamGuard(res);

    let response;
    try {
      response = await fetch(chatCompletionsUrl(upstream), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(toOpenAIRequest(body, { warn: noteWarn })),
        redirect: 'error',
        signal: AbortSignal.any([upstreamAbort.signal, clientGone.signal]),
      });
    } catch (error) {
      clearTimers();
      const message = upstreamAbort.signal.aborted
        ? String(upstreamAbort.signal.reason?.message || '') === 'upstream_max'
          ? '上游请求超过 2 小时总上限'
          : '上游长时间没有响应（5 分钟无数据）'
        : `上游请求失败：${error?.message || error}`;
      // 错误里可能带 URL/query（含密钥），写回客户端前先抹掉。
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        anthropicError(
          'api_error',
          clientGone.signal.aborted ? '客户端已断开' : scrubSecrets(message, key, upstream),
        ),
      );
      return;
    }

    if (!response.ok) {
      // 先读完错误体，再清计时器。清早了的话，上游发一个 4xx 头然后卡着不吐 body，
      // 这次请求就再也没有截止时间。计时器活着时，到点 abort 会让读取直接失败。
      const { text } = await readBodyLimited(response, MAX_ERROR_BODY, armIdle);
      clearTimers();
      // 错误类型按调用方（Anthropic）的词汇表给：CLI 靠 type 决定是重试还是
      // 提示用户改密钥。上游的 type 是 OpenAI 词汇（rate_limit_exceeded 之类），
      // 直接塞过去它不认识。
      const mapped = mapUpstreamError(DIRECTION_FORWARD, response.status, text);
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.setHeader('retry-after', retryAfter);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      // 404 补一句路径提示，但不要把完整地址拼进去：地址允许带 query，
      // 那里面可能有密钥，而这段文字会进运行输出并存进历史。
      const hint =
        response.status === 404
          ? '（上游没有这个路径：OpenAI 面是 {接口地址}/chat/completions，检查地址是不是少了 /v1）'
          : '';
      res.end(anthropicError(mapped.type, scrubSecrets(mapped.message, key, upstream) + hint));
      return;
    }

    // 注意：这里不能按「客户端要不要流」来选出口。网关不认 stream 参数是常事
    // （这个转译层就是为行为不一致的网关准备的），所以下面只看上游回了什么形状，
    // 两个出口共用同一套 block 序列。
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }

    const sink = createForwardSink({ res, wantsStream, model: body.model, applyWarnings, clearTimers });
    sink.send('message_start', {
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

    const scrub = (text) => scrubSecrets(text, key, upstream);
    if (!isEventStream(response)) {
      await relayForwardJson({ response, sink, armIdle, clearTimers, scrub });
      return;
    }
    await relayForwardStream({ response, sink, armIdle, clearTimers, noteWarn, scrub });
  };
}

export { createForwardHandler };
