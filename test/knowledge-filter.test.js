import test from 'node:test';
import assert from 'node:assert/strict';

import { createKnowledgeFilter, stripKnowledgeBlocks } from '../src/knowledge-filter.js';

const BLOCK = '```knowledge\n{"type":"fact","content":"x"}\n```';

test('knowledge 过滤：去掉末尾提交块，保留正文与换行', () => {
  const input = `## 结论\n\n可用。\n\n${BLOCK}\n`;
  assert.equal(stripKnowledgeBlocks(input), '## 结论\n\n可用。\n\n');
  assert.equal(stripKnowledgeBlocks(`## 结论\n可用。\n${BLOCK}`), '## 结论\n可用。\n');
});

test('knowledge 过滤：任意分片大小与整段结果一致', () => {
  const input = `开头\n\n${BLOCK}\n中间文字\n${BLOCK}\n结尾`;
  const expected = stripKnowledgeBlocks(input);
  assert.equal(expected, '开头\n\n中间文字\n结尾');
  for (const size of [1, 2, 5, 13]) {
    const filter = createKnowledgeFilter();
    let out = '';
    for (let index = 0; index < input.length; index += size) {
      out += filter.push(input.slice(index, index + size));
    }
    out += filter.flush();
    assert.equal(out, expected, `分片 ${size} 应一致`);
  }
});

test('knowledge 过滤：未闭合的 knowledge 围栏丢到 EOF，不吞前面的正文', () => {
  assert.equal(stripKnowledgeBlocks('正文\n```knowledge\n{"type":"fact"'), '正文\n');
  assert.equal(stripKnowledgeBlocks('正文\n```knowledge\n{"type":"fact"}\n```\n之后'), '正文\n之后');
});

test('knowledge 过滤：单行写完的块只跳过该行，正文行内提及不算围栏', () => {
  assert.equal(stripKnowledgeBlocks('前\n```knowledge {"type":"fact"} ```\n后\n'), '前\n后\n');
  const inline = '按约定应使用 ```knowledge 代码块记录事实。\n正文\n';
  assert.equal(stripKnowledgeBlocks(inline), inline);
  assert.equal(stripKnowledgeBlocks('```knowledge'), '');
});

test('knowledge 过滤：普通代码围栏里的 knowledge 示例保留', () => {
  const input = ['说明', '````markdown', '```knowledge', '{"type":"fact"}', '```', '````', '结束'].join('\n');
  assert.equal(stripKnowledgeBlocks(input), input);
  const tilde = ['~~~knowledge', '{"type":"fact"}', '~~~', '正文'].join('\n');
  assert.equal(stripKnowledgeBlocks(tilde), '正文');
});

test('knowledge 过滤：CRLF 与缩进围栏也能识别', () => {
  assert.equal(
    stripKnowledgeBlocks('正文\r\n  ```knowledge\r\n{"type":"fact"}\r\n  ```\r\n结尾\r\n'),
    '正文\r\n结尾\r\n',
  );
});

test('knowledge 过滤：先以空白块开头也不会把后续正文扣住', () => {
  const filter = createKnowledgeFilter();
  const input = '  hello\nworld\n';
  let out = '';
  for (const ch of input) out += filter.push(ch);
  out += filter.flush();
  assert.equal(out, input);
});

test('knowledge 过滤：超长行不会被误判为闭合围栏，结果与分片大小无关', () => {
  const input = `\`\`\`knowledge\nx\n${' '.repeat(70_000)}\`\`\`\nAFTER\n`;
  const expected = stripKnowledgeBlocks(input);
  assert.equal(expected, '');
  for (const size of [1, 3, 13, 4096, 65536, 70_000]) {
    const filter = createKnowledgeFilter();
    let out = '';
    for (let index = 0; index < input.length; index += size) {
      out += filter.push(input.slice(index, index + size));
    }
    out += filter.flush();
    assert.equal(out, expected, `分片 ${size} 应一致`);
  }
});

test('knowledge 过滤：非 ASCII 空白前缀与仅 CR 行尾也按同一规则处理', () => {
  assert.equal(stripKnowledgeBlocks('正文\n\u00a0```knowledge\n{"type":"fact"}\n```\n尾\n'), '正文\n尾\n');
  assert.equal(stripKnowledgeBlocks('正文\r```knowledge\r{"type":"fact"}\r```\r尾'), '正文\n尾');
});

test('knowledge 过滤：流式输入也按孤立 CR 断行，CRLF 原样保留', () => {
  const crOnly = '正文\r```knowledge\r{"type":"fact"}\r```\r尾';
  const filter = createKnowledgeFilter();
  let out = '';
  for (const ch of crOnly) out += filter.push(ch);
  out += filter.flush();
  assert.equal(out, '正文\n尾');
  const crlf = '正文\r\n```knowledge\r\n{"type":"fact"}\r\n```\r\n尾\r\n';
  const filter2 = createKnowledgeFilter();
  let out2 = '';
  for (const ch of crlf) out2 += filter2.push(ch);
  out2 += filter2.flush();
  assert.equal(out2, '正文\r\n尾\r\n');
  // 线性预筛：超长反引号行不能触发二次复杂度回溯。
  const started = Date.now();
  assert.equal(stripKnowledgeBlocks('`'.repeat(200_000)), '`'.repeat(200_000));
  const longOpen = `前言\n\`\`\`knowledge ${'x'.repeat(70_000)}\nbody\n\`\`\`\n尾\n`;
  assert.equal(stripKnowledgeBlocks(longOpen), longOpen, '超长开围栏行两端都不当围栏');
  assert.ok(Date.now() - started < 500, '无 knowledge 字样的长行应快速返回');
});

test('knowledge 过滤：单行 knowledge 块后仍保持流式，不滞留下一行', () => {
  const filter = createKnowledgeFilter();
  assert.equal(filter.push('```knowledge {"type":"fact"} ```\n'), '');
  assert.equal(filter.push('后续正文'), '后续正文');
  assert.equal(filter.flush(), '');
});
