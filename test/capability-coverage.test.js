/* 能力表的「每一条都有测试证据」护栏。
 *
 * P-311 的验收标准是「所有声明支持的协议能力均有对应测试」。在写这份护栏之前，
 * 这句话靠的是 68 条用例的**覆盖感**——能力表里加一行，没有任何东西会因此变红。
 * citations / cache-control / metadata / parallel-tool-use 这四行就是这么漂着的：
 * 写在表里，没有一条用例证明过它们的行为。
 *
 * 现在改成可核对：
 * 1. 能力表里每一行都必须在 EVIDENCE 里登记「用哪些词能在测试里找到证据」；
 * 2. 那些词必须真的出现在 protocols.test.js 或 bridge.test.js 里；
 * 3. 反过来，EVIDENCE 里不许留已经不存在的能力行。
 *
 * 两个刻意的取舍：
 * - **不扫本文件**。否则护栏自己的针脚表就把证据凑齐了，永远绿。
 * - **跳过纯注释行**。写在注释里的一句「cache_control 直接忽略」不是测试，
 *   让它算数等于自欺。
 *
 * 它证明的是「这条能力被某条用例碰到过」，不是「行为完全正确」。后者靠
 * protocols.test.js / bridge.test.js 里的断言，不靠这份清单。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  DIRECTION_FORWARD,
  DIRECTION_REVERSE,
  PROTOCOL_MODEL,
} from '../src/protocols.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 证据来源。刻意不含本文件。 */
const EVIDENCE_FILES = ['test/protocols.test.js', 'test/bridge.test.js'];

/**
 * 每条能力行 → 能在测试里认出来的词。
 *
 * 用词而不是用例标题：标题会改，词不会。一条能力有几条用例覆盖时，命中任意一个
 * 都算——这份表回答的是「有没有人管这条」，不是「覆盖够不够密」。
 */
const EVIDENCE = {
  [DIRECTION_FORWARD]: {
    text: ['纯文本'],
    system: ['system'],
    'image-base64': ['base64'],
    'image-url': ['image_url'],
    'tool-use': ['tool_use'],
    'tool-result': ['tool_result'],
    'tool-result-is-error': ['is_error'],
    'tool-result-image': ['图片必须拒绝'],
    thinking: ['thinking'],
    'thinking-parameter': ['thinking'],
    document: ['document'],
    'server-tool': ['没有等价物的块'],
    citations: ['citations'],
    'cache-control': ['cache_control'],
    metadata: ['metadata'],
    'max-tokens': ['max_tokens'],
    'stop-sequences': ['停用词'],
    'tool-choice': ['tool_choice'],
    'parallel-tool-use': ['disable_parallel_tool_use'],
    'reasoning-content': ['reasoning_content'],
  },
  [DIRECTION_REVERSE]: {
    text: ['纯文本'],
    system: ['system'],
    'image-url': ['image_url'],
    'tool-calls': ['tool_calls'],
    'tool-result': ['tool_result'],
    'tool-result-image': ['图片必须拒绝'],
    'tool-choice': ['tool_choice'],
    'max-tokens': ['max_tokens'],
    'response-format-json': ['response_format'],
    'response-format-schema': ['json_schema'],
    n: ['n>1'],
    'input-audio': ['音频'],
    file: ['音频、文件'],
    logprobs: ['logprobs'],
    'parallel-tool-calls': ['parallel_tool_calls'],
  },
};

/** 读测试源码，去掉纯注释行——注释里提一句不算证据。 */
function evidenceText() {
  const parts = [];
  for (const relative of EVIDENCE_FILES) {
    for (const line of readFileSync(path.join(ROOT, relative), 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      parts.push(line);
    }
  }
  return parts.join('\n');
}

test('P-311 每条能力行都登记了测试证据的线索', () => {
  for (const [direction, model] of Object.entries(PROTOCOL_MODEL.directions)) {
    const registered = EVIDENCE[direction] || {};
    for (const feature of model.features) {
      assert.ok(
        Array.isArray(registered[feature.key]) && registered[feature.key].length,
        `${direction} / ${feature.key} 没有登记证据线索。新增能力行时，` +
        '请同时写下「用什么词能在测试里找到它」，否则这条能力就是一句声明。',
      );
    }
  }
});

test('P-311 每条能力行的证据线索都能在测试里找到', () => {
  const text = evidenceText();
  const missing = [];
  for (const [direction, model] of Object.entries(PROTOCOL_MODEL.directions)) {
    const registered = EVIDENCE[direction] || {};
    for (const feature of model.features) {
      const needles = registered[feature.key] || [];
      if (!needles.some((needle) => text.includes(needle))) {
        missing.push(`${direction} / ${feature.key}（试过：${needles.join('、')}）`);
      }
    }
  }
  assert.deepEqual(missing, [], `这些能力在测试里找不到任何证据：\n${missing.join('\n')}`);
});

test('P-311 证据表里不留已经不存在的能力行', () => {
  const stale = [];
  for (const [direction, registered] of Object.entries(EVIDENCE)) {
    const keys = new Set((PROTOCOL_MODEL.directions[direction]?.features || []).map((item) => item.key));
    for (const key of Object.keys(registered)) {
      if (!keys.has(key)) stale.push(`${direction} / ${key}`);
    }
  }
  assert.deepEqual(stale, [], `证据表里留着能力表已经没有的行：${stale.join('、')}`);
});
