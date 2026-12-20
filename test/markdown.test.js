import test from 'node:test';
import assert from 'node:assert/strict';

import { parseInline, parseMarkdown, stripKnowledgeBlocks } from '../public/markdown.js';

function plain(nodes) {
  return (nodes || [])
    .map((node) => {
      if (node.type === 'text' || node.type === 'code') return node.text;
      if (node.type === 'br') return '\n';
      return plain(node.children);
    })
    .join('');
}

test('Markdown 解析：标题、段落、加粗、斜体、行内代码与链接', () => {
  const blocks = parseMarkdown(
    '## 结论\n\n这是 **加粗**、*斜体*、~~删除~~、`code` 与 [链接](https://example.com)。\n',
  );
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[0].level, 2);
  assert.equal(plain(blocks[0].children), '结论');
  const para = blocks[1];
  assert.equal(para.type, 'paragraph');
  const types = para.children.map((node) => node.type);
  assert.ok(types.includes('strong'));
  assert.ok(types.includes('em'));
  assert.ok(types.includes('del'));
  assert.ok(types.includes('code'));
  const link = para.children.find((node) => node.type === 'link');
  assert.equal(link.href, 'https://example.com');
  assert.equal(plain(link.children), '链接');
  assert.equal(plain(para.children), '这是 加粗、斜体、删除、code 与 链接。');
});

test('Markdown 解析：粗斜体、嵌套格式与转义 / 下划线单词不被误伤', () => {
  assert.equal(plain(parseInline('***重点***')), '重点');
  assert.equal(parseInline('***重点***')[0].type, 'strong');
  const nested = parseInline('**粗 *斜* 粗**');
  assert.equal(nested[0].type, 'strong');
  assert.ok(nested[0].children.some((node) => node.type === 'em'));
  assert.equal(plain(parseInline('foo_bar_baz')), 'foo_bar_baz');
  assert.equal(parseInline('foo_bar_baz')[0].type, 'text');
  assert.equal(plain(parseInline('\\*不是斜体\\*')), '*不是斜体*');
  assert.equal(parseInline('\\*不是斜体\\*')[0].type, 'text');
  assert.equal(plain(parseInline('`未闭合')), '`未闭合');
});

test('Markdown 解析：原始 HTML 只当文本，危险链接协议被丢弃', () => {
  const inline = parseInline('<script>alert(1)</script> [点我](javascript:alert(1))');
  assert.ok(inline.every((node) => node.type !== 'link'));
  assert.match(plain(inline), /<script>alert\(1\)<\/script>/);
  assert.equal(plain(inline).includes('点我'), true);
  const blocks = parseMarkdown('<img src=x onerror=alert(1)>');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'paragraph');
  assert.ok(blocks[0].children.every((node) => node.type === 'text'));
});

test('Markdown 解析：列表、嵌套列表与有序起始编号', () => {
  const blocks = parseMarkdown('- 甲\n- 乙\n  - 乙一\n  - 乙二\n- 丙\n\n3. 三\n4. 四\n');
  const list = blocks[0];
  assert.equal(list.type, 'list');
  assert.equal(list.ordered, false);
  assert.equal(list.items.length, 3);
  const nested = list.items[1].blocks.find((node) => node.type === 'list');
  assert.ok(nested, '乙下面应有嵌套列表');
  assert.equal(nested.items.length, 2);
  assert.equal(plain(nested.items[0].blocks[0].children), '乙一');
  const ordered = blocks[1];
  assert.equal(ordered.type, 'list');
  assert.equal(ordered.ordered, true);
  assert.equal(ordered.start, 3);
  assert.equal(ordered.items.length, 2);
});

test('Markdown 解析：代码块、引用、分隔线与表格', () => {
  const md = [
    '```js',
    'const a = 1;',
    '```',
    '',
    '> 引用 **重点**',
    '',
    '---',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
  ].join('\n');
  const blocks = parseMarkdown(md);
  assert.equal(blocks[0].type, 'code');
  assert.equal(blocks[0].lang, 'js');
  assert.equal(blocks[0].text, 'const a = 1;');
  assert.equal(blocks[1].type, 'blockquote');
  assert.equal(plain(blocks[1].children[0].children), '引用 重点');
  assert.equal(blocks[2].type, 'hr');
  assert.equal(blocks[3].type, 'table');
  assert.equal(plain(blocks[3].head[0]), '列A');
  assert.equal(plain(blocks[3].rows[0][1]), '2');
});

test('Markdown 解析：knowledge 提交块跳过，普通代码块里的示例保留', () => {
  const blocks = parseMarkdown(
    '正文\n\n```knowledge\n{"type":"fact","content":"x"}\n```\n\n````markdown\n```knowledge\n```\n````\n\n结尾\n',
  );
  assert.equal(blocks[0].type, 'paragraph');
  assert.equal(blocks[1].type, 'code');
  assert.match(blocks[1].text, /```knowledge/);
  assert.equal(blocks[2].type, 'paragraph');
  assert.equal(plain(blocks[2].children), '结尾');
  // 未闭合的 knowledge 块丢到 EOF。
  const unclosed = parseMarkdown('正文\n```knowledge\n{"type":"fact"');
  assert.equal(unclosed.length, 1);
  assert.equal(stripKnowledgeBlocks('正文\n```knowledge\n{"type":"fact"'), '正文');
});

test('Markdown 解析：标题尾部 # 只按规则剥离，空格填充不退化成二次复杂度', () => {
  const blocks = parseMarkdown('## 标题 ##\n## C#\n');
  assert.equal(plain(blocks[0].children), '标题');
  assert.equal(plain(blocks[1].children), 'C#');
  const started = Date.now();
  const wide = parseMarkdown(`# a${' '.repeat(40_000)}#x`);
  assert.equal(wide[0].type, 'heading');
  assert.ok(Date.now() - started < 1_500, '超长空格标题应线性解析');
});

test('Markdown 解析：深层单行列表不栈溢出，节点预算超限后保留纯文本', () => {
  const deepUl = parseMarkdown(`${'- '.repeat(2000)}x`);
  assert.ok(deepUl.length >= 1);
  assert.match(plain(deepUl[0].children || []) + JSON.stringify(deepUl), /x/);
  const deepOl = parseMarkdown(`${'1. '.repeat(2000)}x`);
  assert.ok(deepOl.length >= 1);
  const started = Date.now();
  const many = parseMarkdown('*a*'.repeat(20_000));
  assert.ok(Date.now() - started < 2_000, '大量行内标记应受节点预算约束');
  assert.match(JSON.stringify(many), /a/);
  const links = parseMarkdown('[x](https://example.com) '.repeat(10_000));
  assert.ok(links.length >= 1);
});

test('Markdown 解析：前端 stripKnowledgeBlocks 保留普通围栏示例并识别 CRLF', () => {
  const fenced = '说明\n````markdown\n```knowledge\n{"type":"fact"}\n```\n````\n结束';
  assert.equal(stripKnowledgeBlocks(fenced), fenced);
  assert.equal(
    stripKnowledgeBlocks('正文\r\n```knowledge\r\n{"type":"fact"}\r\n```\r\n尾\r\n'),
    '正文\r\n尾\r\n',
  );
  assert.equal(stripKnowledgeBlocks('正文\r```knowledge\r{"type":"fact"}\r```\r尾'), '正文\n尾');
  // 超长围栏行与服务端一致：不参与闭合判定（病态输入丢到 EOF）。
  const longFence = `\`\`\`knowledge\nx\n${' '.repeat(70_000)}\`\`\`\nAFTER\n`;
  assert.equal(stripKnowledgeBlocks(longFence), '');
  assert.deepEqual(parseMarkdown(longFence), []);
  // 超长行本身带围栏标记时按普通段落处理，不能让解析器解引用 null。
  const longOpen = `前言\n\`\`\`knowledge ${'x'.repeat(70_000)}\nbody\n\`\`\`\n尾\n`;
  assert.equal(stripKnowledgeBlocks(longOpen), longOpen);
  assert.doesNotThrow(() => parseMarkdown(longOpen));
  assert.doesNotThrow(() => parseMarkdown('`'.repeat(70_000)));
  const started = Date.now();
  const backticks = '`'.repeat(200_000);
  assert.equal(stripKnowledgeBlocks(backticks), backticks);
  assert.ok(Date.now() - started < 500, '无 knowledge 字样的长反引号行应快速返回');
});

test('Markdown 解析：列表内大段空行一次跳过，不退化成二次复杂度', () => {
  const started = Date.now();
  const blocks = parseMarkdown(`- 甲\n${'\n'.repeat(40_000)}- 乙\n`);
  assert.ok(Date.now() - started < 1_500, '列表内大段空行应线性解析');
  assert.equal(blocks[0].type, 'list');
  assert.equal(blocks[0].items.length, 2);
  const ordered = parseMarkdown(`1. 甲\n${'\n'.repeat(40_000)}2. 乙\n`);
  assert.equal(ordered[0].type, 'list');
  assert.equal(ordered[0].items.length, 2);
});

test('Markdown 解析：表格数据行缺列补空单元格，后续正文仍按块解析', () => {
  const md = [
    '| a | b | c |',
    '| --- | --- | --- |',
    '| 1 | 2 |',
    '',
    '## 后续标题',
    '**加粗**正文',
    '',
    '```js',
    'x();',
    '```',
  ].join('\n');
  const blocks = parseMarkdown(md);
  assert.equal(blocks[0].type, 'table');
  assert.equal(blocks[0].rows.length, 1);
  assert.equal(blocks[0].rows[0].length, 3);
  assert.equal(plain(blocks[0].rows[0][2]), '');
  assert.equal(blocks[1].type, 'heading');
  assert.equal(plain(blocks[1].children), '后续标题');
  assert.equal(blocks[2].type, 'paragraph');
  assert.ok(blocks[2].children.some((node) => node.type === 'strong'));
  assert.equal(blocks[3].type, 'code');
});

test('Markdown 解析：节点预算边界上列表首项不丢字，回落段落保留换行标记', () => {
  const text = `${'a\n\n'.repeat(3000)}- ZZZ\n`;
  assert.match(JSON.stringify(parseMarkdown(text)), /ZZZ/);
  const blocks = parseMarkdown(`${'a\n\n'.repeat(3000)}- X\n- Y\n`);
  const last = blocks[blocks.length - 1];
  assert.equal(last.type, 'paragraph');
  assert.equal(last.plain, true);
  assert.match(JSON.stringify(last), /X/);
  // 表头解析到一半预算用尽：整张表的原始文本（含剩余表头单元格）都要保留。
  const tableText = `${'para\n\n'.repeat(3000)}| a | b | c | d |\n| --- | --- | --- | --- |\n| 1 | 2 |\n`;
  const tableAst = JSON.stringify(parseMarkdown(tableText));
  for (const marker of ['a', 'b', 'c', 'd', '| 1 | 2 |']) {
    assert.ok(tableAst.includes(marker), `预算耗尽时表格内容 ${marker} 不应丢失`);
  }
});

test('Markdown 解析：转义分隔符链与反斜杠奇偶保持线性', () => {
  const started = Date.now();
  for (const unit of ['\\\\*a', '\\\\~~a', '\\\\_!', '\\\\**a']) {
    const parsed = parseMarkdown(unit.repeat(50_000));
    assert.ok(parsed.length >= 1);
  }
  assert.ok(Date.now() - started < 1_500, '转义分隔符链不应退化成二次复杂度');
});

test('Markdown 解析：递减反引号 run 链受行内扫描预算约束，不退化成二次复杂度', () => {
  const started = Date.now();
  const text = Array.from({ length: 890 }, (_, index) => '`'.repeat(890 - index) + 'a').join('');
  const blocks = parseMarkdown(text);
  assert.ok(blocks.length >= 1);
  assert.ok(Date.now() - started < 1_500, '递减反引号链应受行内扫描预算约束');
  assert.match(JSON.stringify(blocks), /a/);
  const runsStarted = Date.now();
  const longRuns = Array.from({ length: 4 }, (_, index) => '`'.repeat(99_998 - index) + 'a').join('');
  assert.ok(parseMarkdown(longRuns).length >= 1);
  assert.ok(Date.now() - runsStarted < 1_000, '少量超长反引号 run 不应触发长针扫描');
});

test('Markdown 解析：长段落后的合法链接仍渲染，超过 1000 个畸形链接仍受限', () => {
  const longPara = `${'a'.repeat(1200)} [链接](https://example.com)`;
  const nodes = parseMarkdown(longPara);
  assert.equal(nodes.length, 1);
  assert.ok(
    nodes[0].children.some((node) => node.type === 'link'),
    '长段落后的链接应保留',
  );
  const started = Date.now();
  const malformed = parseMarkdown('[x]('.repeat(50_000));
  assert.ok(malformed.length >= 1);
  assert.ok(Date.now() - started < 2_000);
});

test('Markdown 解析：换行与表格单元格都计入节点预算，畸形链接扫描也有上限', () => {
  const started = Date.now();
  const lines = parseMarkdown('a\n'.repeat(50_000));
  assert.ok(lines.length >= 1);
  assert.ok(Date.now() - started < 2_000, '大量换行不应生成超量节点而卡顿');
  const counted = JSON.stringify(lines);
  assert.ok((counted.match(/"type":"br"/g) || []).length <= 6_100, 'br 节点应受预算约束');

  const wideHead = `|${'a|'.repeat(200)}`;
  const wideDelim = `|${'---|'.repeat(200)}`;
  const wideRow = `|${'b|'.repeat(200)}`;
  const wide = parseMarkdown(`${wideHead}\n${wideDelim}\n${wideRow}`);
  assert.ok(
    wide.every((block) => block.type !== 'table'),
    '超宽表格降级为普通段落/文本',
  );
  const bigRows = parseMarkdown(`|a|b|\n|---|---|\n${'|1|2|\n'.repeat(20_000)}`);
  assert.ok(bigRows.length >= 1);

  const linkStart = Date.now();
  const malformed = parseMarkdown('[x]('.repeat(50_000));
  assert.ok(malformed.length >= 1);
  assert.ok(Date.now() - linkStart < 2_000, '畸形链接扫描应受次数预算约束');
});
