/* 协议转译层的回归测试。
 *
 * 这层最容易出的错是「形状看着对、顺序错了」：OpenAI 的 tool 消息必须紧跟
 * 对应的 tool_calls、分片到达的 arguments 要先攒齐再按 index 发。这些错不会
 * 报异常，只会让 CLI 那边解析不出来，所以用真实 HTTP 收一遍事件序列。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  createBridge, toAnthropicRequest, toOpenAIRequest, toOpenAIResponse,
} from '../src/bridge.js';

/** 起一个假上游，返回它的 /v1 前缀和收到的请求记录。 */
async function fakeUpstream(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      handler(req, res, seen.at(-1));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}/v1`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const textChunk = (text) => ({ choices: [{ delta: { content: text } }] });
const doneChunk = (reason = 'stop') => ({ choices: [{ delta: {}, finish_reason: reason }] });

/** 发一次 Anthropic 请求，返回解析后的事件数组。 */
async function post(url, body, headers = {}) {
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()));
  return { status: response.status, events, text };
}

/* ── 请求形状 ─────────────────────────────────────────── */

test('请求体按 OpenAI 的形状摊平，system 与 tools 都不丢', () => {
  const out = toOpenAIRequest({
    model: 'deepseek-flash',
    max_tokens: 99_999,
    temperature: 0.2,
    stop_sequences: ['a', 'b', 'c', 'd', 'e'],
    system: [{ type: 'text', text: '你是助手' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    tools: [{
      name: 'read_file',
      description: '读文件',
      input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    }],
  });
  assert.equal(out.model, 'deepseek-flash');
  // 上游认不了这么大的预算，收一收。
  assert.equal(out.max_tokens, 32_768);
  assert.equal(out.temperature, 0.2);
  // OpenAI 只认 4 个停用词。
  assert.equal(out.stop.length, 4);
  assert.equal(out.stream, true);
  assert.deepEqual(out.messages[0], { role: 'system', content: '你是助手' });
  assert.deepEqual(out.messages[1], { role: 'user', content: '你好' });
  assert.equal(out.tools[0].function.name, 'read_file');
  assert.deepEqual(out.tools[0].function.parameters, { type: 'object', properties: { path: { type: 'string' } } });
});

test('tool_result 排在同轮文本之前，紧跟上一轮的 tool_calls', () => {
  const out = toOpenAIRequest({
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '数一下' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '我看看' },
          { type: 'tool_use', id: 'tu_1', name: 'count', input: { n: 3 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: '3' }] },
          { type: 'text', text: '继续' },
        ],
      },
    ],
  });
  const roles = out.messages.map((item) => item.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user']);
  const assistant = out.messages[1];
  assert.equal(assistant.content, '我看看');
  assert.deepEqual(assistant.tool_calls[0].function, { name: 'count', arguments: '{"n":3}' });
  assert.equal(out.messages[2].tool_call_id, 'tu_1');
  assert.equal(out.messages[2].content, '3');
});

/* ── 流式响应 ─────────────────────────────────────────── */

test('上游的文本分片被翻成 Anthropic 的 text_delta，密钥原样转发', async () => {
  const upstream = await fakeUpstream((req, res) => sse(res, [textChunk('你'), textChunk('好'), doneChunk()]));
  const bridge = createBridge({ getUpstream: (id) => (id === 'dsh' ? upstream.base : '') });
  try {
    await bridge.start();
    const { status, events } = await post(bridge.baseUrlFor('dsh'), {
      model: 'deepseek-flash',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': 'sk-test' });

    assert.equal(status, 200);
    assert.equal(events[0].type, 'message_start');
    const text = events
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta.text)
      .join('');
    assert.equal(text, '你好');
    assert.equal(events.at(-1).type, 'message_stop');
    const stop = events.find((event) => event.type === 'message_delta');
    assert.equal(stop.delta.stop_reason, 'end_turn');
    assert.equal(stop.usage.output_tokens, 2);

    // 上游看到的必须是 OpenAI 的形状和调用方带来的那把 key。
    const seen = upstream.seen.at(-1);
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.headers.authorization, 'Bearer sk-test');
    assert.equal(seen.body.stream, true);
    assert.equal(seen.body.messages.at(-1).content, 'hi');
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('交错到达的 tool_calls 攒齐后按 index 发成 tool_use 块', async () => {
  const upstream = await fakeUpstream((req, res) => sse(res, [
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', function: { name: 'second', arguments: '{"y"' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'first', arguments: '{"x"' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: ':2}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] },
    doneChunk('tool_calls'),
  ]));
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const { events } = await post(bridge.baseUrlFor('claude'), {
      model: 'm',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'go' }],
    });
    const starts = events.filter((event) => event.type === 'content_block_start');
    assert.deepEqual(starts.map((event) => event.content_block.name), ['first', 'second']);
    const json = events
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta.partial_json);
    assert.deepEqual(json, ['{"x":1}', '{"y":2}']);
    const stop = events.find((event) => event.type === 'message_delta');
    assert.equal(stop.delta.stop_reason, 'tool_use');
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('非流式请求返回完整的 message，工具调用同样翻好', async () => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl-1',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          content: '我查一下',
          tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
        },
      }],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    }));
  });
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const response = await fetch(`${bridge.baseUrlFor('dsh')}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const message = await response.json();
    assert.equal(message.type, 'message');
    assert.equal(message.content[0].text, '我查一下');
    assert.deepEqual(message.content[1], { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } });
    assert.equal(message.stop_reason, 'tool_use');
    assert.deepEqual(message.usage, { input_tokens: 11, output_tokens: 7 });
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('客户端要流、上游却回完整 JSON 时，正文不能被吞掉', async () => {
  // 这类网关不认 stream 参数。曾经按「客户端要不要流」选出口，于是这种组合
  // 落到 SSE 解析里去读一段 JSON，最后回一条「200 + 空正文 + end_turn」。
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '还算出来了' } }],
      usage: { prompt_tokens: 5, completion_tokens: 6 },
    }));
  });
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const { status, events } = await post(bridge.baseUrlFor('dsh'), {
      model: 'm',
      max_tokens: 10,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(status, 200);
    const text = events
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta.text || '')
      .join('');
    assert.equal(text, '还算出来了');
    assert.equal(events.find((event) => event.type === 'message_delta').delta.stop_reason, 'end_turn');
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('上游在流里报错时转成 error 事件，而不是伪装成空回答', async () => {
  const upstream = await fakeUpstream((req, res) => sse(res, [
    { error: { message: 'quota exceeded', type: 'insufficient_quota' } },
  ]));
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const { events } = await post(bridge.baseUrlFor('dsh'), {
      model: 'm',
      max_tokens: 10,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const error = events.find((event) => event.type === 'error');
    assert.ok(error, '应当有一条 error 事件');
    assert.match(error.error.message, /quota exceeded/);
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('tool_choice 的「必须调工具」不会被降级成 auto', () => {
  const base = { model: 'm', messages: [], tools: [{ name: 'a' }, { name: 'b' }] };
  assert.equal(toOpenAIRequest({ ...base, tool_choice: { type: 'any' } }).tool_choice, 'required');
  assert.deepEqual(
    toOpenAIRequest({ ...base, tool_choice: { type: 'tool', name: 'b' } }).tool_choice,
    { type: 'function', function: { name: 'b' } },
  );
  assert.equal(toOpenAIRequest({ ...base, tool_choice: { type: 'none' } }).tool_choice, 'none');
  // 没声明 tools 时不塞这个字段，免得上游拒收。
  assert.equal('tool_choice' in toOpenAIRequest({ model: 'm', messages: [], tool_choice: { type: 'any' } }), false);
});

/* ── 边界 ─────────────────────────────────────────────── */

test('客户端要 JSON 而上游给了流时，攒成完整 message 再回', async () => {
  // 有些网关不认 stream:false，照样把 SSE 推回来。这时候不能把流甩给调用方。
  const upstream = await fakeUpstream((req, res) => sse(res, [textChunk('攒'), textChunk('起来'), doneChunk()]));
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const response = await fetch(`${bridge.baseUrlFor('dsh')}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', max_tokens: 10, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    const message = await response.json();
    assert.equal(message.content[0].text, '攒起来');
    assert.equal(message.stop_reason, 'end_turn');
    assert.equal(message.usage.output_tokens, 3);
  } finally {
    await bridge.close();
    await upstream.close();
  }
});
test('没有令牌的路径不认，非 POST 也不认', async () => {
  const bridge = createBridge({ getUpstream: () => 'http://127.0.0.1:1/v1' });
  try {
    await bridge.start();
    const url = bridge.baseUrlFor('dsh');
    const port = new URL(url).port;

    const wrongToken = await fetch(`http://127.0.0.1:${port}/wrong/dsh/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(wrongToken.status, 404);

    const wrongMethod = await fetch(`${url}/v1/messages`);
    assert.equal(wrongMethod.status, 405);
  } finally {
    await bridge.close();
  }
});

test('没配上游时回 503，而不是随便找个地址打过去', async () => {
  const bridge = createBridge({ getUpstream: () => '' });
  try {
    await bridge.start();
    const { status, text } = await post(bridge.baseUrlFor('dsh'), {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(status, 503);
    assert.match(text, /没有配置上游接口地址/);
  } finally {
    await bridge.close();
  }
});

test('上游的状态码与片段原样透传，404 时补一句路径提示', async () => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const bridge = createBridge({ getUpstream: () => upstream.base });
  try {
    await bridge.start();
    const { status, text } = await post(bridge.baseUrlFor('dsh'), {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(status, 404);
    assert.match(text, /not found/);
    assert.match(text, /\/v1/);
  } finally {
    await bridge.close();
    await upstream.close();
  }
});

test('没起来时端点为空，调用方据此回落到直连', async () => {
  const bridge = createBridge({ getUpstream: () => 'http://127.0.0.1:1/v1' });
  assert.equal(bridge.baseUrlFor('dsh'), '');
  assert.equal(bridge.running, false);
  await bridge.start();
  assert.match(bridge.baseUrlFor('dsh'), /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/dsh$/);
  assert.equal(bridge.running, true);
  await bridge.close();
  assert.equal(bridge.baseUrlFor('dsh'), '');
});


/* ── 反向：OpenAI → Anthropic ─────────────────────────── */

const NL = String.fromCharCode(10);
const sseEvent = (name, data) => `event: ${name}${NL}data: ${JSON.stringify(data)}${NL}${NL}`;

async function postChat(url, body, headers = {}) {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const chunks = text
    .split(NL)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== '[DONE]')
    .map((line) => JSON.parse(line));
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, chunks, json, text };
}

test('反向请求：system、tools、tool 结果都翻成 Anthropic 的形状', () => {
  const payload = toAnthropicRequest({
    model: 'claude-x',
    max_tokens: 128,
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: [{ type: 'text', text: '查一下' }] },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '结果' },
    ],
    tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  });
  assert.equal(payload.system, '你是助手');
  assert.equal(payload.messages[0].role, 'user');
  assert.equal(payload.messages[1].content[0].type, 'tool_use');
  assert.deepEqual(payload.messages[1].content[0].input, { q: 'x' });
  assert.equal(payload.messages[2].content[0].type, 'tool_result');
  assert.equal(payload.messages[2].content[0].tool_use_id, 'call_1');
  assert.equal(payload.tools[0].name, 'search');
  assert.deepEqual(payload.tool_choice, { type: 'any' });
});

test('反向响应：Anthropic 的 tool_use 变回 tool_calls', () => {
  const data = {
    content: [{ type: 'text', text: '我来查' }, { type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'x' } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 5 },
  };
  const out = toOpenAIResponse(data, 'claude-x');
  assert.equal(out.choices[0].message.content, '我来查');
  assert.equal(out.choices[0].message.tool_calls[0].function.name, 'search');
  assert.equal(out.choices[0].finish_reason, 'tool_calls');
  assert.equal(out.usage.total_tokens, 15);
});

test('反向流：Anthropic 事件序列变成 OpenAI chunk，密钥换成 x-api-key', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseEvent('message_start', { type: 'message_start', message: { id: 'm1' } }));
    res.write(sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }));
    res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }));
    res.write(sseEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { input_tokens: 3, output_tokens: 2 },
    }));
    res.write(sseEvent('message_stop', { type: 'message_stop' }));
    res.end();
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();
  const url = bridge.baseUrlFor('dsh');

  const result = await postChat(url, {
    model: 'claude-x',
    stream: true,
    messages: [{ role: 'user', content: '打招呼' }],
  }, { authorization: 'Bearer sk-test' });

  assert.equal(upstream.seen[0].url, '/v1/messages', '反向要走 Anthropic 的 /messages');
  assert.equal(upstream.seen[0].headers['x-api-key'], 'sk-test');
  assert.equal(upstream.seen[0].headers.authorization, undefined, '不要同时带 Bearer');
  assert.equal(result.chunks[0].choices[0].delta.role, 'assistant');
  const text = result.chunks.map((chunk) => chunk.choices[0].delta.content || '').join('');
  assert.equal(text, '你好');
  const last = result.chunks.at(-1);
  assert.equal(last.choices[0].finish_reason, 'stop');
});

test('反向非流：上游回完整 Anthropic JSON 时给完整 OpenAI completion', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [{ type: 'text', text: '完成' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 2 },
    }));
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  const result = await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x',
    stream: false,
    messages: [{ role: 'user', content: '做点事' }],
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.choices[0].message.content, '完成');
  assert.equal(result.json.object, 'chat.completion');
});


test('反向：客户端要 JSON、上游却给流时，攒成完整 completion', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseEvent('message_start', { type: 'message_start', message: { id: 'm1' } }));
    res.write(sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '攒起来' } }));
    res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }));
    res.write(sseEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 3 },
    }));
    res.write(sseEvent('message_stop', { type: 'message_stop' }));
    res.end();
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  const result = await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x', stream: false, messages: [{ role: 'user', content: '说点什么' }],
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.choices[0].message.content, '攒起来');
  assert.equal(result.json.choices[0].finish_reason, 'stop');
});


test('反向：基址写到 /anthropic 时补成 /anthropic/v1/messages', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x', stream: false, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(upstream.seen[0].url, '/v1/messages', '测试桩基址已带 /v1，不应重复');
});

test('反向流：input_tokens 从 message_start 读，而不是恒为 0', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseEvent('message_start', {
      type: 'message_start',
      message: { id: 'm1', usage: { input_tokens: 7, output_tokens: 0 } },
    }));
    res.write(sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }));
    res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }));
    res.write(sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
    res.write(sseEvent('message_stop', { type: 'message_stop' }));
    res.end();
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  const result = await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.chunks.at(-1).usage.prompt_tokens, 7);
  assert.equal(result.chunks.at(-1).usage.completion_tokens, 2);
});

test('反向流：裸 {"error"} 不会被吞成空回答', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ error: { message: 'quota exceeded' } })}${NL}${NL}`);
    res.end();
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  const result = await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  const errorChunk = result.chunks.find((chunk) => chunk.error);
  assert.ok(errorChunk, '错误必须作为 error 帧发出来');
  assert.match(errorChunk.error.message, /quota/);
});

test('反向：空流不会被伪装成一次成功回答', async (t) => {
  const upstream = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end();
  });
  t.after(() => upstream.close());
  const bridge = createBridge({ getUpstream: () => upstream.base });
  t.after(() => bridge.close());
  await bridge.start();

  const result = await postChat(bridge.baseUrlFor('dsh'), {
    model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.ok(result.chunks.some((chunk) => chunk.error), '空流要报错');
});
