/* 结论对材料的引用（A-408）。
 *
 * 关注的是「校验」而不是「好看」：模型会编引用，所以未知编号、越界行号、
 * 没有正文的材料都必须判无效并留下原因；有效引用要能摘出对应正文。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CITATION_LIMITS, citationsForRecord, parseCitations, resolveCitations } from '../src/citations.js';

const MATERIALS = [
  { id: 'M1', name: '需求.txt', text: '第一行：登录\n第二行：二次验证\n第三行：审计', status: 'text' },
  { id: 'M2', name: '图.png', status: 'image', reason: '图片不做 OCR', text: '' },
];

test('A-408 引用解析：三种写法都能认，重复的只留一次', () => {
  const refs = parseCitations('据材料 [M1]；另见 [M1:2-3] 与重复 [M1:2-3]，以及 [M2:5]');
  assert.deepEqual(
    refs.map((item) => item.raw),
    ['[M1]', '[M1:2-3]', '[M2:5]'],
  );
});

test('A-408 引用解析：单行会归一成 from=to，无行号时 from=0', () => {
  const refs = parseCitations('a [M1:2] b [M2]');
  assert.deepEqual(refs[0], { type: 'material', id: 'M1', from: 2, to: 2, raw: '[M1:2]' });
  assert.deepEqual(refs[1], { type: 'material', id: 'M2', from: 0, to: 0, raw: '[M2]' });
});

test('A-408 引用校验：合法行号能摘出对应正文', () => {
  const [resolved] = resolveCitations([{ id: 'M1', from: 1, to: 2 }], MATERIALS);
  assert.equal(resolved.valid, true);
  assert.equal(resolved.excerpt, '第一行：登录\n第二行：二次验证');
});

test('A-408 引用校验：只写编号时摘开头几行', () => {
  const [resolved] = resolveCitations([{ id: 'M1', from: 0, to: 0 }], MATERIALS);
  assert.equal(resolved.valid, true);
  assert.match(resolved.excerpt, /第一行/);
});

test('A-408 引用校验：越界行号判无效并说明总行数', () => {
  const [resolved] = resolveCitations([{ id: 'M1', from: 9, to: 12 }], MATERIALS);
  assert.equal(resolved.valid, false);
  assert.match(resolved.reason, /共 3 行/);
  assert.equal(resolved.excerpt, '');
});

test('A-408 引用校验：不存在的编号、没有正文的材料都判无效', () => {
  const [unknown] = resolveCitations([{ id: 'M9', from: 1, to: 1 }], MATERIALS);
  assert.equal(unknown.valid, false);
  assert.match(unknown.reason, /没有这个材料编号/);

  const [noText] = resolveCitations([{ id: 'M2', from: 0, to: 0 }], MATERIALS);
  assert.equal(noText.valid, false);
  // 有材料自带的原因（图片不做 OCR）就沿用，没有才回落到通用说法。
  assert.match(noText.reason, /图片不做 OCR|没有正文/);
});

test('A-408 引用落库：条数有界、无效引用保留原因', () => {
  const resolved = resolveCitations(
    [
      { id: 'M1', from: 1, to: 1 },
      { id: 'M9', from: 0, to: 0 },
    ],
    MATERIALS,
  );
  const record = citationsForRecord(resolved);
  assert.equal(record.length, 2);
  assert.equal(record[0].valid, true);
  assert.equal(record[1].valid, false);
  assert.ok(record[1].reason);
  assert.ok(CITATION_LIMITS.maxRefs > 0);
});

test('A-408 引用校验：正文被截断时，越界行号不能报「这份材料共 N 行」', () => {
  // Agent 读的是全文（纯文本副本），它引用第 200 行是合理的；但内存里的
  // 正文只注入了前 12000 字。把「我们读过的行数」说成「这份材料的总行数」
  // 会把一条正确的引用记成造假。
  const truncated = [
    {
      id: 'M1',
      status: 'text',
      truncated: true,
      text: Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行`).join('\n'),
    },
  ];
  const [resolved] = resolveCitations([{ id: 'M1', from: 200, to: 201 }], truncated);
  assert.equal(resolved.valid, false);
  assert.match(resolved.reason, /可校验范围/);
  assert.doesNotMatch(resolved.reason, /共 120 行/);
});
