/* 协议模型与预检的单元测试（P-311）。
 *
 * 转译层最容易出的问题不是「抛异常」，而是「悄悄少了一块」：图片被丢掉、
 * 工具参数坏 JSON 被换成 {}、is_error 被抹平。这一组测试专门盯着
 * 「哪一块会被降级 / 哪一块必须报错」，并且要求错误里带得上具体路径。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BRIDGE_LIMITS,
  DIRECTION_FORWARD,
  DIRECTION_REVERSE,
  PROTOCOL_MODEL,
  analyzeRequest,
  describeCapabilities,
  mapUpstreamError,
  summarizeIssues,
} from '../src/protocols.js';

const codes = (list) => list.map((item) => item.code);

test('P-311 能力表：两个协议、两个方向，能力级别只用约定的五种', () => {
  assert.ok(PROTOCOL_MODEL.protocols['anthropic-messages']);
  assert.ok(PROTOCOL_MODEL.protocols['openai-chat']);
  const allowed = new Set(['native', 'converted', 'degraded', 'unsupported', 'ignored']);
  const levels = new Set();
  for (const direction of Object.values(PROTOCOL_MODEL.directions)) {
    assert.ok(direction.from && direction.to && direction.endpoint);
    assert.ok(Array.isArray(direction.features) && direction.features.length > 5);
    for (const feature of direction.features) {
      assert.ok(feature.key, '每个能力都要有 key');
      assert.ok(allowed.has(feature.support), `未知的能力级别：${feature.support}`);
      levels.add(feature.support);
    }
  }
  // 五个级别都必须在表里出现，否则「明确报错」这一档就是空话。
  assert.deepEqual([...levels].sort(), [...allowed].sort());
});

test('P-311 能力表覆盖计划要求的检查点', () => {
  const keys = new Set([
    ...PROTOCOL_MODEL.directions[DIRECTION_FORWARD].features.map((item) => item.key),
    ...PROTOCOL_MODEL.directions[DIRECTION_REVERSE].features.map((item) => item.key),
  ]);
  for (const required of [
    'text',
    'system',
    'image-base64',
    'image-url',
    'tool-use',
    'tool-calls',
    'tool-result',
    'tool-result-is-error',
    'max-tokens',
    'stop-sequences',
    'thinking',
    'document',
    'input-audio',
    'n',
  ]) {
    assert.ok(keys.has(required), `能力表缺少 ${required}`);
  }
  // 上限必须真的被声明出来，而不是散在代码里的魔法数字。
  assert.equal(BRIDGE_LIMITS.maxOutputTokens, 32_768);
  assert.equal(BRIDGE_LIMITS.stopSequences['openai-chat'], 4);
  assert.deepEqual(
    [...BRIDGE_LIMITS.imageMediaTypes],
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  );
});

test('P-311 纯文本请求没有 FATAL，也没有无谓警告', () => {
  const review = analyzeRequest(DIRECTION_FORWARD, {
    model: 'm',
    max_tokens: 1024,
    system: '你是助手',
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: [{ type: 'text', text: '在' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: '继续' },
          { type: 'text', text: '第二段' },
        ],
      },
    ],
  });
  assert.deepEqual(review.fatal, []);
  assert.deepEqual(review.warnings, []);
});

test('P-311 缺 max_tokens / 超上限 / 停用词过多：一个必报错，两个只警告', () => {
  const missing = analyzeRequest(DIRECTION_FORWARD, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(codes(missing.fatal), ['max_tokens_required']);
  assert.equal(missing.fatal[0].path, 'max_tokens');

  const big = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 99_999,
    stop_sequences: ['a', 'b', 'c', 'd', 'e'],
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(big.fatal, []);
  assert.deepEqual(codes(big.warnings), ['max_tokens_clamped', 'stop_sequences_clamped']);

  const bad = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 0,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(codes(bad.fatal), ['max_tokens_invalid']);
});

test('P-311 图片：base64 与 URL 都能转，格式不支持时明确报错', () => {
  const ok = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        ],
      },
    ],
  });
  assert.deepEqual(ok.fatal, []);

  const tiff = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [
      {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/tiff', data: 'AAAA' } }],
      },
    ],
  });
  assert.deepEqual(codes(tiff.fatal), ['unsupported_image_media']);
  assert.equal(tiff.fatal[0].path, 'messages[0].content[0].source.media_type');

  const ftp = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'ftp://x/a.png' } }] }],
  });
  assert.deepEqual(codes(ftp.fatal), ['unsupported_image_source']);
});

test('P-311 tool_result：文本能转，图片必须拒绝，is_error 只降级', () => {
  const text = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [{ type: 'text', text: 'ok' }],
            is_error: true,
          },
        ],
      },
    ],
  });
  assert.deepEqual(text.fatal, []);
  assert.deepEqual(codes(text.warnings), ['tool_result_error_flag_dropped']);
  assert.equal(text.warnings[0].path, 'messages[0].content[0].is_error');

  const image = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [
              { type: 'text', text: '截图' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(codes(image.fatal), ['unsupported_tool_result_image']);
  assert.equal(image.fatal[0].path, 'messages[0].content[0].content[1]');
});

test('P-311 没有等价物的块一律 FATAL，思考块只警告', () => {
  const document = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AA' } },
        ],
      },
    ],
  });
  assert.deepEqual(codes(document.fatal), ['unsupported_document']);
  assert.equal(document.fatal[0].path, 'messages[0].content[0]');

  const serverTool = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [{ role: 'user', content: [{ type: 'web_search_tool_result', content: [] }] }],
  });
  assert.deepEqual(codes(serverTool.fatal), ['unsupported_server_tool']);

  const thinking = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '想一想' }] },
      { role: 'user', content: '继续' },
    ],
  });
  assert.deepEqual(thinking.fatal, []);
  assert.deepEqual(codes(thinking.warnings), ['thinking_block_dropped', 'thinking_parameter_ignored']);
});

test('P-311 未知块 / 错误 role / system 里塞图片：都要指出具体位置', () => {
  const unknown = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [{ role: 'user', content: [{ type: 'video', source: {} }] }],
  });
  assert.deepEqual(codes(unknown.fatal), ['unsupported_block']);
  assert.deepEqual(unknown.fatal[0].path, 'messages[0].content[0]');

  const role = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [{ role: 'system', content: 'x' }],
  });
  assert.deepEqual(codes(role.fatal), ['unsupported_role']);
  assert.equal(role.fatal[0].path, 'messages[0].role');

  const system = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    system: [{ type: 'image', source: {} }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(codes(system.fatal), ['system_block_invalid']);
});

test('P-311 反向：合法请求（图片 + 工具调用）零 FATAL', () => {
  const review = analyzeRequest(DIRECTION_REVERSE, {
    model: 'claude-x',
    messages: [
      { role: 'system', content: '你是助手' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '结果' },
    ],
    tools: [{ type: 'function', function: { name: 'search' } }],
  });
  assert.deepEqual(review.fatal, []);
  // 没给 max_tokens 只警告（Anthropic 那边必须补一个）。
  assert.deepEqual(codes(review.warnings), ['max_tokens_defaulted']);
});

test('P-311 反向：工具参数不是 JSON 对象时必须报错，不能退回 {}', () => {
  const broken = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"cmd": ' } }],
      },
    ],
  });
  assert.deepEqual(codes(broken.fatal), ['tool_arguments_invalid']);
  assert.equal(broken.fatal[0].path, 'messages[0].tool_calls[0].function.arguments');

  const array = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '[1,2]' } }],
      },
    ],
  });
  assert.deepEqual(codes(array.fatal), ['tool_arguments_not_object']);

  // 空参数是合法的（无参数工具），不能误伤。
  const empty = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: '' } }],
      },
    ],
  });
  assert.deepEqual(empty.fatal, []);
});

test('P-311 反向：音频、文件、n>1 各自明确拒绝', () => {
  const audio = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA' } }] }],
  });
  assert.deepEqual(codes(audio.fatal), ['unsupported_input_audio']);

  const file = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'f1' } }] }],
  });
  assert.deepEqual(codes(file.fatal), ['unsupported_file_part']);

  const many = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    n: 3,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(codes(many.fatal), ['n_unsupported']);
});

test('P-311 反向：temperature 超 1、parallel_tool_calls、logprobs 都是警告', () => {
  const review = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    temperature: 1.7,
    parallel_tool_calls: false,
    logprobs: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(review.fatal, []);
  assert.deepEqual(codes(review.warnings), [
    'temperature_clamped',
    'parallel_tool_calls_not_enforced',
    'logprobs_ignored',
  ]);
});

test('P-311 错误映射：状态码 → 对端类型，正文取 message，纯文本保留', () => {
  const auth = mapUpstreamError(
    DIRECTION_FORWARD,
    401,
    JSON.stringify({ error: { message: 'Invalid key', type: 'invalid_api_key' } }),
  );
  assert.equal(auth.type, 'authentication_error');
  assert.equal(auth.message, 'Invalid key');
  assert.equal(auth.upstreamType, 'invalid_api_key');

  const limited = mapUpstreamError(DIRECTION_FORWARD, 429, JSON.stringify({ error: { message: '慢点' } }));
  assert.equal(limited.type, 'rate_limit_error');

  const html = mapUpstreamError(DIRECTION_FORWARD, 502, '<html>bad gateway</html>');
  assert.equal(html.type, 'api_error');
  assert.equal(html.message, '<html>bad gateway</html>');

  const reverse = mapUpstreamError(DIRECTION_REVERSE, 404, 'not found');
  assert.equal(reverse.type, 'invalid_request_error');

  const empty = mapUpstreamError(DIRECTION_REVERSE, 418, '');
  assert.equal(empty.message, '上游返回 418');
});

test('P-311 摘要与能力快照可直接给界面/端点用', () => {
  const review = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 16,
    messages: [{ role: 'user', content: [{ type: 'document', source: {} }] }],
  });
  const line = summarizeIssues(review.fatal);
  assert.match(line, /messages\[0\]\.content\[0\]/);
  assert.match(line, /文档块/);
  assert.equal(JSON.stringify(describeCapabilities()).includes('unsupported'), true);
});

test('P-311 顶层不是对象时返回 body_invalid，而不是抛异常', () => {
  for (const direction of [DIRECTION_FORWARD, DIRECTION_REVERSE]) {
    const review = analyzeRequest(direction, null);
    assert.deepEqual(codes(review.fatal), ['body_invalid']);
  }
});

test('P-311 反向 data URI：只收 base64 且类型在允许列表内', () => {
  const html = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:text/html;base64,AAAA' } }] },
    ],
  });
  assert.deepEqual(codes(html.fatal), ['unsupported_image_media']);

  const plain = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png,AAAA' } }] }],
  });
  assert.deepEqual(codes(plain.fatal), ['unsupported_image_source']);
});

test('P-311 反向：json_schema 过大或嵌套过深都要在转发前拒绝', () => {
  const big = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    response_format: {
      type: 'json_schema',
      json_schema: { schema: { type: 'object', description: 'x'.repeat(70_000) } },
    },
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.deepEqual(codes(big.fatal), ['response_format_too_large']);

  // 无法序列化（循环引用）→ 必须在转发前拒绝。
  //
  // 这里不能靠「嵌套 8000 层让 JSON.stringify 栈溢出」：那是引擎实现细节——
  // V8 在 Node 24 上能序列化十万层（实测），于是同一个用例会先撞上 64 KB 上限，
  // 得到 too_large 而不是 invalid。循环引用是确定性的「无法序列化」，与引擎无关；
  // 产品侧对这种情况的判词本来也写着「嵌套过深或含循环引用」。
  const circular = { type: 'object' };
  circular.self = circular;
  const tooDeep = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    response_format: { type: 'json_schema', json_schema: { schema: circular } },
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.deepEqual(codes(tooDeep.fatal), ['response_format_invalid']);
});

test('P-311 反向：tool_calls 不是数组时拒绝，字符串不会被逐字符迭代', () => {
  const review = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [{ role: 'assistant', content: null, tool_calls: 'ab' }],
  });
  assert.deepEqual(codes(review.fatal), ['tool_call_invalid']);
  assert.equal(review.fatal[0].path, 'messages[0].tool_calls');
});

test('P-311 反向：对象型 arguments 视为合法（转换器直接用对象）', () => {
  const review = analyzeRequest(DIRECTION_REVERSE, {
    max_tokens: 8,
    messages: [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: { cmd: 'ls' } } }],
      },
    ],
  });
  assert.deepEqual(review.fatal, []);
});

/* ── 能力表里四行「只有声明、没有用例」的补充 ──────────────
 *
 * test/capability-coverage.test.js 要求每条能力行都能在测试里找到证据。
 * 它第一次跑起来报的就是这四行：citations / cache-control / metadata /
 * parallel-tool-use 写进了能力表，却没有任何用例证明过实际行为。
 * 表上说「降级并警告」，就得有用例真的看到那条警告——否则表只是一句愿望。
 */

test('P-311 citations：正文保留、引用标注丢弃并警告', () => {
  const review = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 64,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '带引用标注的正文',
            citations: [{ type: 'char_location', cited_text: 'x', document_index: 0 }],
          },
        ],
      },
    ],
  });
  assert.deepEqual(review.fatal, [], '引用标注不是致命项：正文还在');
  assert.deepEqual(codes(review.warnings), ['citations_dropped']);
  assert.equal(review.warnings[0].path, 'messages[0].content[0].citations');
});

test('P-311 cache_control 与 metadata 属于「只忽略不报」：既不拦也不刷警告', () => {
  // 这两项只影响计费与延迟，不参与语义。把它们做成警告，用户会在每一条
  // 请求上看到一条无意义的提示，最后学会无视整个警告通道。
  const review = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 64,
    metadata: { user_id: 'u_1' },
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: '带缓存提示的正文', cache_control: { type: 'ephemeral' } }],
      },
    ],
  });
  assert.deepEqual(review.fatal, []);
  assert.deepEqual(review.warnings, []);
});

test('P-311 disable_parallel_tool_use 无法强制：警告后照样放行', () => {
  const review = analyzeRequest(DIRECTION_FORWARD, {
    max_tokens: 64,
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(review.fatal, [], '这是降级不是拒绝：请求仍然能转发');
  assert.deepEqual(codes(review.warnings), ['parallel_tool_calls_not_enforced']);
  assert.equal(review.warnings[0].path, 'tool_choice.disable_parallel_tool_use');
});
