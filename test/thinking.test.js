import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDshReasoningParser, createStreamParser } from '../src/parsers.js';
import { Store } from '../src/store.js';
import { buildInvocation, executeHarness } from '../src/runner.js';
import { stepTimeoutMs } from '../src/orchestrator/prompts.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-thinking-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function line(event) {
  return `${JSON.stringify(event)}\n`;
}

function textOf(segments) {
  return segments.map((item) => item.text).join('');
}

test('claude-json 解析器：assistant 的 thinking 与正文分成 think / out 两种流', () => {
  const parser = createStreamParser('claude-json', { onTool: () => {} });
  const segments = parser.push(
    line({
      type: 'assistant',
      message: {
        id: 'msg_1',
        content: [
          { type: 'thinking', thinking: '先算一下。' },
          { type: 'text', text: '答案是 4。' },
        ],
      },
    }),
  );
  assert.deepEqual(segments, [
    { stream: 'think', text: '先算一下。' },
    { stream: 'out', text: '答案是 4。\n' },
  ]);
});

test('claude-json 解析器：stream_event 先到的正文不再被 assistant 重复输出，thinking 仍补上', () => {
  const parser = createStreamParser('claude-json', { onTool: () => {} });
  const messageId = '01a2824baacb7bb2857b0025dc19b55c';
  const partial = parser.push(
    [
      line({
        type: 'stream_event',
        _messageId: messageId,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      }),
      line({
        type: 'stream_event',
        _messageId: messageId,
        event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '想' } },
      }),
    ].join(''),
  );
  assert.deepEqual(partial, [
    { stream: 'out', text: 'OK' },
    { stream: 'think', text: '想' },
  ]);
  // CLI 随后补发完整消息：正文与已流出的思考都要跳过，不重复打两遍。
  const complete = parser.push(
    [
      line({
        type: 'assistant',
        message: {
          id: messageId,
          content: [
            { type: 'thinking', thinking: '想' },
            { type: 'text', text: 'OK' },
          ],
        },
      }),
      line({ type: 'result', subtype: 'success', result: 'OK' }),
    ].join(''),
  );
  assert.deepEqual(complete, []);
});

test('claude-json 解析器：assistant 里只出现在完整消息的 thinking 不会被去重误删', () => {
  const parser = createStreamParser('claude-json', { onTool: () => {} });
  const messageId = 'msg_partial_text_only';
  parser.push(
    line({
      type: 'stream_event',
      _messageId: messageId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好的。' } },
    }),
  );
  const rest = parser.push(
    line({
      type: 'assistant',
      message: {
        id: messageId,
        content: [
          { type: 'thinking', thinking: '只出现在完整消息里' },
          { type: 'text', text: '好的。' },
        ],
      },
    }),
  );
  assert.deepEqual(rest, [{ stream: 'think', text: '只出现在完整消息里' }]);
});

test('claude-json 解析器：被去重的 assistant 消息里 tool_use 仍然进审计回调', () => {
  const calls = [];
  const parser = createStreamParser('claude-json', { onTool: (info) => calls.push(info) });
  const messageId = 'msg_tool';
  parser.push(
    line({
      type: 'stream_event',
      _messageId: messageId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '我先看一下。' } },
    }),
  );
  parser.push(
    line({
      type: 'assistant',
      message: {
        id: messageId,
        content: [
          { type: 'text', text: '我先看一下。' },
          { type: 'tool_use', id: 'toolu_9', name: 'Read', input: { file_path: '/tmp/a' } },
        ],
      },
    }),
  );
  parser.push(
    line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'ok' }] },
    }),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Read');
});

test('DSH stderr 解析器：标记前的诊断按 err 放行，标记后的思考归 think，重复标记行被吃掉', () => {
  const parser = createDshReasoningParser();
  const chunks = [];
  // 标记被拆成两块；第一段诊断也先到。
  chunks.push(...parser.push('warning: something\n'));
  chunks.push(...parser.push('dsh: rea'));
  chunks.push(...parser.push('soning:\n第一步，'));
  chunks.push(...parser.push('第二步。\n'));
  chunks.push(...parser.push('dsh: reasoning:\n第二轮思考'));
  chunks.push(...parser.flush());
  assert.deepEqual(
    chunks.filter((item) => item.stream === 'err').map((item) => item.text),
    ['warning: something\n'],
  );
  assert.equal(textOf(chunks.filter((item) => item.stream === 'think')), '第一步，第二步。\n第二轮思考');
});

test('DSH stderr 解析器：思考文本跨 chunk 时不丢字，也不把标记带进思考', () => {
  const parser = createDshReasoningParser();
  const first = parser.push('dsh: reasoning:\nThe user asks');
  assert.deepEqual(first, [{ stream: 'think', text: 'The user asks' }]);
  const second = parser.push(' in Chinese.\n下一步');
  assert.equal(textOf(second), ' in Chinese.\n下一步');
  const last = parser.flush();
  assert.equal(textOf(last), '');
});

test('DSH stderr 解析器：思考之后的 `dsh: AUTH:` 诊断要交回 err，不能吞进思考', () => {
  const parser = createDshReasoningParser();
  const chunks = [];
  chunks.push(...parser.push('dsh: reasoning:\n先想一下……\n'));
  chunks.push(...parser.push('dsh: AUTH: Invalid token\n'));
  chunks.push(...parser.push('dsh: reasoning:\n第二次思考\n'));
  chunks.push(...parser.push('补一行\n'));
  chunks.push(...parser.flush());
  assert.deepEqual(
    chunks.filter((item) => item.stream === 'err').map((item) => item.text),
    ['dsh: AUTH: Invalid token\n'],
  );
  assert.equal(textOf(chunks.filter((item) => item.stream === 'think')), '先想一下……\n第二次思考\n补一行\n');
});

test('DSH stderr 解析器：被拆开的 `dsh: ` 诊断行不会漏进思考', () => {
  const parser = createDshReasoningParser();
  parser.push('dsh: reasoning:\n思考一段\n');
  const wait = parser.push('dsh: ');
  assert.deepEqual(wait, [], '前缀未完整时等待，不误判成思考');
  const diag = parser.push('AUTH: token expired\n');
  assert.equal(
    diag
      .filter((item) => item.stream === 'err')
      .map((item) => item.text)
      .join(''),
    'dsh: AUTH: token expired\n',
  );
  assert.equal(
    diag.some((item) => item.stream === 'think'),
    false,
  );
  assert.deepEqual(parser.flush(), []);
});

test('claude-json 解析器：message_stop 给已流出的正文补换行，两段消息不会粘成一行', () => {
  const parser = createStreamParser('claude-json', { onTool: () => {} });
  const first = parser.push(
    [
      line({
        type: 'stream_event',
        _messageId: 'm1',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一段' } },
      }),
      line({ type: 'stream_event', _messageId: 'm1', event: { type: 'message_stop' } }),
      line({
        type: 'stream_event',
        _messageId: 'm2',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第二段' } },
      }),
      line({ type: 'stream_event', _messageId: 'm2', event: { type: 'message_stop' } }),
    ].join(''),
  );
  assert.equal(textOf(first), '第一段\n第二段\n');
  assert.equal(
    first.every((item) => item.stream === 'out'),
    true,
  );
});

test('Store：think 片段进独立的 thinking 字段，不发进 output，事件仍带 s=think', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['dsh'] });
  const step = store.addStep(run.id, { harnessId: 'dsh', name: 'DSH' });
  const events = [];
  const off = store.subscribe(run.id, (event) => events.push(event));
  store.appendOutput(run.id, step.id, '内部推理', 'think');
  store.appendOutput(run.id, step.id, '最终正文', 'out');
  off();
  const current = store.get(run.id);
  const stored = current.steps.find((item) => item.id === step.id);
  assert.equal(stored.output, '最终正文');
  assert.equal(stored.thinking, '内部推理');
  assert.equal(stored.output.includes('内部推理'), false);
  assert.ok(events.some((event) => event.t === 'chunk' && event.s === 'think' && event.d === '内部推理'));
  assert.ok(events.some((event) => event.t === 'chunk' && event.s === 'out' && event.d === '最终正文'));
});

test('Store：汇总的 think 片段也不混进 synth 结论', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['dsh'] });
  store.setSynthesis(run.id, { harnessId: 'dsh', name: 'DSH', monogram: 'DS', attempt: 1 });
  const events = [];
  const off = store.subscribe(run.id, (event) => events.push(event));
  store.appendSynthesis(run.id, '汇总时的思考', 'think');
  store.appendSynthesis(run.id, '最终结论', 'out');
  off();
  const current = store.get(run.id);
  assert.equal(current.synthesis.output, '最终结论');
  assert.equal(current.synthesis.thinking, '汇总时的思考');
  assert.ok(events.some((event) => event.t === 'chunk' && event.synthesis === true && event.s === 'think'));
});

test('runner：DSH 把思考写到 stderr 时只回报到 think，output 里没有推理内容', async () => {
  const chunks = [];
  const script = [
    "process.stderr.write('dsh: reasoning:\\n先想清楚答案。\\n');",
    "process.stdout.write('最终回答：OK\\n');",
  ].join(' ');
  const result = await executeHarness({
    harness: {
      id: 'lifecycle',
      name: '生命周期',
      monogram: 'LC',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      thinkingFormat: 'dsh-stderr',
    },
    prompt: 'hi',
    cwd: process.cwd(),
    timeoutMs: 20_000,
    envPassthrough: [],
    onChunk: (text, stream) => chunks.push([stream, text]),
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output.trim(), '最终回答：OK');
  assert.equal(result.thinking.trim(), '先想清楚答案。');
  assert.ok(
    chunks.some(([stream, text]) => stream === 'think' && text.includes('先想清楚答案')),
    'onChunk 应收到 think 流',
  );
  assert.equal(
    chunks.some(([stream, text]) => stream !== 'think' && text.includes('先想清楚答案')),
    false,
    '思考内容不能混进 out/err 流',
  );
});

test('buildInvocation：声明了 partialMessagesFlag 的 Harness 即使 args 被用户覆盖也会补上', () => {
  const harness = {
    resolvedCommand: process.execPath,
    args: [
      '{entry}',
      '-p',
      '{prompt}',
      '--output-format',
      'stream-json',
      '--tools',
      'default',
      '--permission-mode',
      'bypassPermissions',
    ],
    promptTransport: 'argv',
    partialMessagesFlag: '--include-partial-messages',
  };
  const invocation = buildInvocation(harness, 'hi');
  const formatAt = invocation.args.indexOf('--output-format');
  assert.equal(invocation.args[formatAt + 1], 'stream-json');
  assert.equal(invocation.args[formatAt + 2], '--include-partial-messages');
  // 已经自己加过的不重复追加。
  const again = buildInvocation({ ...harness, args: [...harness.args, '--include-partial-messages'] }, 'hi');
  assert.equal(again.args.filter((arg) => arg === '--include-partial-messages').length, 1);
  // 不是 stream-json 输出时不乱加开关。
  const plain = buildInvocation(
    { ...harness, args: ['{entry}', '-p', '{prompt}', '--output-format', 'json'] },
    'hi',
  );
  assert.equal(plain.args.includes('--include-partial-messages'), false);
  // `--output-format=stream-json` 合并写法也认。
  const combined = buildInvocation(
    { ...harness, args: ['{entry}', '-p', '{prompt}', '--output-format=stream-json'] },
    'hi',
  );
  assert.equal(combined.args.includes('--output-format=stream-json'), true);
  assert.equal(combined.args.includes('--include-partial-messages'), true);
});

test('HTTP：getRun 分开回传 thinkingOutputs，thinkingLength 反映思考长度', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['dsh'] });
  const step = store.addStep(run.id, { harnessId: 'dsh', name: 'DSH' });
  store.appendOutput(run.id, step.id, '思考内容', 'think');
  store.appendOutput(run.id, step.id, '正文内容', 'out');
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const core = {
    store,
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    config: { settings: { workspaceRoots: [dir] }, listHarnessesAsync: async () => [] },
  };
  const server = await startServer({ core, token: 'thinking-token-0123456789', port: 0 });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}`, {
    headers: { Authorization: 'Bearer thinking-token-0123456789' },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.outputs[step.id], '正文内容');
  assert.equal(data.thinkingOutputs[step.id], '思考内容');
  assert.equal(data.run.steps[0].thinkingLength, 4);
});

test('HTTP：stream 在收到 end 后主动结束响应，客户端不会一直挂着等', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['dsh'] });
  store.addStep(run.id, { harnessId: 'dsh', name: 'DSH' });
  const core = {
    store,
    orchestrator: { cancel: () => run, queueStats: () => ({ global: {}, lanes: [] }) },
    config: { settings: { workspaceRoots: [dir] }, listHarnessesAsync: async () => [] },
  };
  const token = 'thinking-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const responsePromise = fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/stream`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const response = await responsePromise;
  assert.equal(response.status, 200);
  const bodyPromise = response.text();
  // 模拟运行收尾：store.finishRun 发出 end 事件；服务端应写完 end 就关连接。
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const body = await Promise.race([
    bodyPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('stream 没有在 end 后关闭')), 3000)),
  ]);
  assert.ok(body.includes('"t":"end"'), '响应里应有 end 事件');
});

test('stepTimeoutMs：Harness 声明的空闲下限能盖过旧配置里更短的超时', () => {
  // 复现事故：配置覆盖里存着旧的 600 秒，但 WorkBuddy 声明空闲至少 20 分钟。
  assert.equal(
    stepTimeoutMs(
      { timeoutMs: 600_000, timeoutExplicit: false },
      { timeoutMs: 600_000, idleFloorMs: 1_200_000 },
      300_000,
    ),
    1_200_000,
  );
  // 比下限更长时按原值走（包括本次运行显式指定）。
  assert.equal(
    stepTimeoutMs(
      { timeoutMs: 3_600_000, timeoutExplicit: true },
      { timeoutMs: 600_000, idleFloorMs: 1_200_000 },
    ),
    3_600_000,
  );
  // 没声明下限的 Harness 行为不变。
  assert.equal(stepTimeoutMs({}, { timeoutMs: 600_000 }, 300_000), 600_000);
});
