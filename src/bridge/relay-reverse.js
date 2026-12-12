/* 反向中继：OpenAI Chat Completions 请求 → Anthropic 形状上游 → OpenAI 流。
 *
 * 用于「provider 说 OpenAI、端点只收 Anthropic」的组合。与正向共用同一个
 * 监听与令牌，按路径区分：正向是 /messages，反向是 /chat/completions。
 *
 * 状态全部在 `createReverseState()` 里：非流客户端要攒回一份完整 message，
 * 流客户端只透传；两边的工具参数上限共用同一组闸门。
 */

import {
  BRIDGE_LIMITS,
  DIRECTION_REVERSE,
  analyzeRequest,
  mapUpstreamError,
  summarizeIssues,
} from '../protocols.js';
import {
  MAX_BODY,
  MAX_COLLECTED_TEXT,
  MAX_ERROR_BODY,
  MAX_JSON_BODY,
  MAX_SSE_LINE,
  createUpstreamGuard,
  isEventStream,
  openAIError,
  readBodyLimited,
  readJsonBody,
  scrubSecrets,
  trackWarnings,
} from './wire.js';
import { finishReasonOf, toAnthropicRequest, toOpenAIResponse } from './convert-reverse.js';
import { messagesUrl } from './upstream-url.js';

/** 出口：流式帧、非流 JSON、错误帧。三种终态都在这里收口。 */
function createReverseSink({ res, wantsStream, model, applyWarnings, noteWarn }) {
  const id = `chatcmpl_${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  const emit = (delta, finishReason = null, usage = null) => {
    if (!wantsStream) return;
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model: model || '',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (usage) chunk.usage = usage;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const fail = (message) => {
    if (wantsStream) {
      res.write(`data: ${openAIError(message)}\n\n`);
      res.end();
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(openAIError(message));
  };

  const completeStream = (finishReason, usage) => {
    emit({}, finishReason, usage);
    res.write('data: [DONE]\n\n');
    res.end();
  };

  const completeJson = (payload) => {
    applyWarnings();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };

  return { wantsStream, model, report: { warn: noteWarn }, emit, fail, completeStream, completeJson };
}

function createReverseState() {
  return {
    blockIndex: 0,
    toolSlots: new Map(),
    // 非流客户端遇到流式上游时要攒回一个完整 message；流客户端只透传。
    collected: new Map(),
    // collected 在流式客户端下是空的，不能拿它判断「有没有收到内容」，
    // 否则一条正常结束但没发 message_stop 的流会被误报成空流。
    sawContent: false,
    // 单个槽位 1 MB、最多 64 个槽位；合计再设一道闸，避免 64 MB/请求。
    totalToolArgs: 0,
    toolIndex: -1,
    stopReason: 'end_turn',
    usage: null,
  };
}

function collectedMessage(state) {
  const content = [...state.collected.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, block]) => {
      if (block.type === 'tool_use') {
        let input = {};
        try {
          input = JSON.parse(block.args || '{}');
        } catch {
          input = {};
        }
        return { type: 'tool_use', id: block.id, name: block.name, input };
      }
      return { type: 'text', text: block.text || '' };
    });
  return {
    content,
    stop_reason: state.stopReason,
    usage: {
      input_tokens: state.usage?.prompt_tokens || 0,
      output_tokens: state.usage?.completion_tokens || 0,
    },
  };
}

/**
 * 上游可能在参数分片发完前就断开：这时 slot 里是半截 JSON。
 * 按「已收齐」返回，等于把坏参数交给客户端去 JSON.parse 抛错。
 */
function brokenArguments(state) {
  for (const slot of state.toolSlots.values()) {
    if (slot.overflow) return true;
    try {
      const parsed = JSON.parse(slot.args || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function unfinishedTool(state) {
  return [...state.toolSlots.values()].some((slot) => !slot.done);
}

/** 工具参数没走到 content_block_stop 就是没收齐，两个出口都不能当正常结束。 */
function toolsUnsettled(state) {
  return unfinishedTool(state) || brokenArguments(state);
}

function applyMessageStart(state, event) {
  const used = event.message?.usage || event.usage;
  if (!used) return;
  const input = Number(used.input_tokens) || 0;
  const output = Number(used.output_tokens) || 0;
  state.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

function applyMessageDelta(state, event) {
  if (event.delta?.stop_reason) state.stopReason = event.delta.stop_reason;
  if (event.usage) {
    const input = Number(event.usage.input_tokens) || state.usage?.prompt_tokens || 0;
    const output = Number(event.usage.output_tokens) || state.usage?.completion_tokens || 0;
    state.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  }
}

/** 开一个 content block：正文只记一句「有内容」，工具块要建槽位。 */
function startBlock(state, event, sink, noteWarn) {
  const block = event.content_block || {};
  state.blockIndex = Number(event.index) || 0;
  if (block.type === 'tool_use') {
    state.sawContent = true;
    if (!sink.wantsStream) {
      state.collected.set(state.blockIndex, {
        type: 'tool_use',
        id: String(block.id || '').slice(0, BRIDGE_LIMITS.maxNameChars),
        name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
        args: '',
      });
    }
  } else if (block.type === 'text') {
    state.sawContent = true;
    if (!sink.wantsStream) state.collected.set(state.blockIndex, { type: 'text', text: '' });
  } else {
    // thinking / redacted_thinking / server_tool_use：Anthropic 独有，
    // OpenAI 的 delta 里没有对应形状。正文不受影响，但要让调用方知道。
    noteWarn(
      block.type === 'thinking' || block.type === 'redacted_thinking'
        ? 'thinking_block_dropped'
        : 'unsupported_block',
    );
    return null;
  }
  if (block.type !== 'tool_use') return null;
  if (state.toolSlots.size >= BRIDGE_LIMITS.maxToolSlots) {
    return '上游一次返回的工具调用过多，已停止转发';
  }
  state.toolIndex += 1;
  const initial = block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : '';
  const tooLarge = initial.length > BRIDGE_LIMITS.maxToolArguments;
  state.toolSlots.set(state.blockIndex, {
    index: state.toolIndex,
    id: block.id,
    name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
    args: tooLarge ? '' : initial,
    overflow: tooLarge,
  });
  // 参数先留空，等 content_block_stop 校验完再一次性给出完整 JSON。
  // 分片先发出去就没法在发现坏 JSON 时收回了。
  sink.emit({
    tool_calls: [
      {
        index: state.toolIndex,
        id: block.id,
        type: 'function',
        function: { name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars), arguments: '' },
      },
    ],
  });
  return null;
}

/** 关一个工具块：参数在这里才第一次被 JSON.parse 校验。 */
function stopBlock(state, event, sink) {
  const index = Number(event.index) || 0;
  const slot = state.toolSlots.get(index);
  const kept = state.collected.get(index);
  if (!slot) return null;
  // 工具参数在这里才真正成立：前面收的都是分片，拼起来可能根本
  // 不是合法 JSON。直接转给客户端的话，它那边的 JSON.parse 会抛，
  // 而错误现场在流里，很难定位。宁可在这里明确报错。
  const args = slot.args || '{}';
  let parsed = null;
  if (!slot.overflow) {
    try {
      parsed = JSON.parse(args);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return slot.overflow
      ? '上游返回的工具参数超过 1 MB 上限，已停止转发'
      : '上游返回的工具参数不是合法的 JSON 对象，已停止转发';
  }
  // 无参数工具不会发 input_json_delta：补一个 "{}"，否则客户端
  // 拿到 arguments: ""，JSON.parse 直接抛。
  slot.args = args;
  slot.done = true;
  if (kept) kept.args = args;
  sink.emit({ tool_calls: [{ index: slot.index, function: { arguments: args } }] });
  return null;
}

function applyTextPiece(state, index, text, sink) {
  const kept = state.collected.get(index);
  if (kept) {
    kept.text += text;
    if (kept.text.length > MAX_COLLECTED_TEXT) return '上游正文超过 8 MB 上限，已停止转发';
  }
  sink.emit({ content: text });
  return null;
}

function applyToolPiece(state, index, piece) {
  const slot = state.toolSlots.get(index);
  if (slot && !slot.overflow) {
    slot.args += piece;
    state.totalToolArgs += piece.length;
    // 超限后停止累积：继续收只会让内存一直涨，而结论已经定了。
    if (
      slot.args.length > BRIDGE_LIMITS.maxToolArguments ||
      state.totalToolArgs > BRIDGE_LIMITS.maxBodyBytes
    ) {
      slot.overflow = true;
      slot.args = '';
    }
  }
  const kept = state.collected.get(index);
  // 非流那份副本也只在不溢出时累积，否则等于绕过了上面的上限。
  if (kept && slot && !slot.overflow) kept.args += piece;
}

function deltaBlock(state, event, sink, noteWarn) {
  const index = Number(event.index) || 0;
  const delta = event.delta || {};
  if (delta.type === 'text_delta' && delta.text) {
    return applyTextPiece(state, index, delta.text, sink);
  }
  if (delta.type === 'input_json_delta' && delta.partial_json) {
    applyToolPiece(state, index, delta.partial_json);
    return null;
  }
  if (delta.type === 'thinking_delta' || delta.type === 'signature_delta') {
    noteWarn('thinking_block_dropped');
  }
  return null;
}

/**
 * 消费一条上游 SSE 行。
 * 返回 `{error}` 表示要中止，`{stop:true}` 表示收到 message_stop，其余继续。
 */
function consumeReverseLine(line, { sink, state, noteWarn, scrub }) {
  if (line.length > MAX_SSE_LINE) return { error: '上游数据行过长，已停止转发' };
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return null;
  }

  if (event.type === 'error' || event.error) {
    return { error: scrub(event.error?.message || '上游返回错误') };
  }
  if (event.type === 'message_start') {
    applyMessageStart(state, event);
    return null;
  }
  if (event.type === 'content_block_start') {
    const error = startBlock(state, event, sink, noteWarn);
    return error ? { error } : null;
  }
  if (event.type === 'content_block_delta') {
    const error = deltaBlock(state, event, sink, noteWarn);
    return error ? { error } : null;
  }
  if (event.type === 'content_block_stop') {
    const error = stopBlock(state, event, sink);
    return error ? { error } : null;
  }
  if (event.type === 'message_delta') {
    applyMessageDelta(state, event);
    return null;
  }
  if (event.type === 'message_stop') return { stop: true };
  return null;
}

/**
 * 收到 message_stop：先校验工具参数，再按客户端要的形状收尾。
 * 上游可以只发半截参数就 message_stop：不检查就会把空参数当成一次
 * 成功的工具调用交出去。
 */
function finishAtMessageStop(state, sink) {
  if (toolsUnsettled(state)) {
    sink.fail('上游在工具参数收齐前就结束了连接');
    return;
  }
  if (sink.wantsStream) {
    sink.completeStream(finishReasonOf(state.stopReason), state.usage);
    return;
  }
  sink.completeJson(toOpenAIResponse(collectedMessage(state), sink.model, sink.report));
}

/**
 * 上游没有发 message_stop 就结束：按已收到的内容收尾，不要留一条半截流。
 * 但工具参数没走到 content_block_stop 就是没收齐，无论客户端要不要流，
 * 都不能当成一次正常结束。
 */
function finishWithoutStop(state, sink) {
  if (toolsUnsettled(state)) {
    sink.fail('上游在工具参数收齐前就结束了连接');
    return;
  }
  if (sink.wantsStream && !state.sawContent) {
    // 一个块都没收到就结束：不能回 role + stop + [DONE]，那看起来像
    // 「模型没说话」，把上游故障藏起来。
    sink.fail('上游流意外结束（没有收到内容）');
    return;
  }
  if (sink.wantsStream) {
    sink.completeStream(finishReasonOf(state.stopReason), state.usage);
    return;
  }
  if (state.collected.size) {
    // 上游没发 message_stop 就断了，但内容已经收齐：给完整结果，别丢。
    sink.completeJson(toOpenAIResponse(collectedMessage(state), sink.model, sink.report));
    return;
  }
  sink.fail('上游流意外结束');
}

/** 上游回完整 JSON（不认 stream 的网关）：要么整包回，要么拆成一条流。 */
async function relayReverseJson({ response, sink, armIdle, clearTimers, scrub }) {
  const { text: raw, truncated } = await readBodyLimited(response, MAX_JSON_BODY, armIdle);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    clearTimers();
    sink.fail(truncated ? '上游响应超过 16 MB 上限' : '上游返回的不是合法 JSON');
    return;
  }
  clearTimers();
  if (data?.error || data?.type === 'error') {
    sink.fail(scrub(data.error?.message || data.message || '上游返回错误'));
    return;
  }
  if (!data || typeof data !== 'object' || (data.content !== undefined && !Array.isArray(data.content))) {
    sink.fail('上游返回的 JSON 形状不对（content 必须是数组）');
    return;
  }
  const full = toOpenAIResponse(data, sink.model, sink.report);
  if (!sink.wantsStream) {
    sink.completeJson(full);
    return;
  }
  const message = full.choices[0].message;
  sink.emit({ content: message.content });
  (message.tool_calls || []).forEach((call, index) => {
    sink.emit({ tool_calls: [{ index, id: call.id, type: 'function', function: call.function }] });
  });
  sink.completeStream(full.choices[0].finish_reason, full.usage);
}

async function relayReverseStream({ response, sink, armIdle, clearTimers, noteWarn, scrub }) {
  const decoder = new TextDecoder();
  let buffer = '';
  const state = createReverseState();
  const ctx = { sink, state, noteWarn, scrub };

  try {
    for await (const chunk of response.body) {
      armIdle();
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        const outcome = consumeReverseLine(line, ctx);
        if (outcome?.error) {
          clearTimers();
          sink.fail(outcome.error);
          return;
        }
        if (outcome?.stop) {
          clearTimers();
          finishAtMessageStop(state, sink);
          return;
        }
      }
      if (buffer.length > MAX_SSE_LINE) {
        clearTimers();
        sink.fail('上游数据行过长，已停止转发');
        return;
      }
    }
  } catch (error) {
    clearTimers();
    sink.fail(scrub(`上游流中断：${error?.message || error}`));
    return;
  }

  clearTimers();
  finishWithoutStop(state, sink);
}

/**
 * 建一个反向 handler。`getUpstream(id)` 每次请求才读，改了地址不用重建。
 */
function createReverseHandler({ getUpstream }) {
  return async (req, res, harnessId) => {
    const body = await readJsonBody(req, res, { maxBody: MAX_BODY, sendError: openAIError });
    if (body === undefined) return;

    const review = analyzeRequest(DIRECTION_REVERSE, body);
    if (review.fatal.length) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: summarizeIssues(review.fatal),
            type: 'invalid_request_error',
            code: 'unsupported_feature',
            detail: review.fatal.slice(0, 20),
          },
        }),
      );
      return;
    }
    const wantsStream = body.stream === true;
    const { noteWarn, applyWarnings } = trackWarnings(review, res, wantsStream);

    const upstream = String(getUpstream(harnessId) || '');
    if (!upstream) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(openAIError('没有配置上游接口地址'));
      return;
    }

    // OpenAI 客户端用 Authorization: Bearer；Anthropic 上游要 x-api-key。
    // 只做头部换名，密钥不落地。
    const key =
      String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
      String(req.headers['x-api-key'] || '');
    const { clientGone, upstreamAbort, armIdle, clearTimers } = createUpstreamGuard(res);

    let forwarded;
    try {
      forwarded = toAnthropicRequest(body, { warn: noteWarn });
    } catch {
      // 预检应当已经挡住所有会让转换抛异常的形状；走到这里说明有缺口。
      // 明确回 400，而不是 500，也不要留下跑着的计时器。
      clearTimers();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(openAIError('请求内容无法安全转换成 Anthropic Messages'));
      return;
    }
    if (!forwarded.messages.length) {
      clearTimers();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(openAIError('请求里没有可转发的消息（messages 为空，或只包含无法转换的内容）'));
      return;
    }

    let response;
    try {
      response = await fetch(messagesUrl(upstream), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { 'x-api-key': key } : {}),
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(forwarded),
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
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(openAIError(clientGone.signal.aborted ? '客户端已断开' : scrubSecrets(message, key, upstream)));
      return;
    }

    if (!response.ok) {
      const { text } = await readBodyLimited(response, MAX_ERROR_BODY, armIdle);
      clearTimers();
      const mapped = mapUpstreamError(DIRECTION_REVERSE, response.status, text);
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.setHeader('retry-after', retryAfter);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      const hint =
        response.status === 404
          ? '（上游没有这个路径：Anthropic 面是 {接口地址}/messages，检查地址是不是少了 /v1 或 /anthropic）'
          : '';
      res.end(openAIError(scrubSecrets(mapped.message, key, upstream) + hint));
      return;
    }

    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }

    const sink = createReverseSink({ res, wantsStream, model: body.model, applyWarnings, noteWarn });
    // OpenAI 的流第一条要先给 role，客户端据此建好消息对象。
    if (wantsStream) sink.emit({ role: 'assistant' });

    const scrub = (text) => scrubSecrets(text, key, upstream);
    if (!isEventStream(response)) {
      await relayReverseJson({ response, sink, armIdle, clearTimers, scrub });
      return;
    }
    await relayReverseStream({ response, sink, armIdle, clearTimers, noteWarn, scrub });
  };
}

export { createReverseHandler };
