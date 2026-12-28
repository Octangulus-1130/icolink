import test from 'node:test';
import assert from 'node:assert/strict';

import { compactSummary } from '../public/app/channel-summary.js';

test('F1 频道摘要：去掉 Markdown/代码/knowledge 块并压成短摘要', () => {
  const text = [
    '## 结论',
    '',
    '这是 **加粗** 与 `行内代码`，还有 [链接](https://example.com)。',
    '',
    '```knowledge',
    '{"type":"fact","content":"不应展示的知识"}',
    '```',
    '',
    '```js',
    'const a = 1;',
    '```',
    '- 项一',
  ].join('\n');
  const summary = compactSummary(text, 80);
  assert.equal(summary.includes('不应展示的知识'), false);
  assert.equal(summary.includes('const a = 1'), false);
  assert.equal(summary.includes('**'), false);
  assert.equal(summary.includes('##'), false);
  assert.equal(summary.includes('https://example.com'), false);
  assert.match(summary, /结论/);
  assert.match(summary, /加粗/);
  assert.match(summary, /链接/);
});

test('F1 频道摘要：空白与超长文本', () => {
  assert.equal(compactSummary('   \n\t  ', 80), '');
  const long = `${'甲'.repeat(200)}`;
  const summary = compactSummary(long, 40);
  assert.equal(summary.length, 40);
  assert.ok(summary.endsWith('…'));
});
