/* 附件抽取的回归测试。
 *
 * 这一层要守的不是「能解出字」，而是「解不出字的时候说实话」。
 * 一份假的纯文本比没有更糟：模型会基于它编答案，而用户看到的是一份
 * 看起来正常的 txt。所以每条「该返回 null」的分支都必须有测试盯着。
 *
 * 测试里自己拼最小 ZIP / 最小 PDF，不引入依赖：这个项目运行时零依赖，
 * 测试也不该为了造样本去装一个压缩库。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync } from 'node:zlib';

import { extractText, needsTextExtraction, EXTRACT_LIMITS } from '../src/extract.js';

/* ── 造样本 ───────────────────────────────────────────── */

/**
 * 拼一个最小 ZIP。只写抽取器真会读的字段，CRC 一律 0——
 * 抽取器不校验 CRC，写 0 不影响任何一条被测路径。
 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data, 'utf8');
    const body = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);           // crc
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);          // flags
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);         // crc
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuffer, eocd]);
}

/** 拼一个最小 PDF：一页，正文压在一个 FlateDecode 流里。 */
function makePdf(contentStream) {
  const body = deflateSync(Buffer.from(contentStream, 'latin1'));
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${body.length} /Filter /FlateDecode >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');
  return Buffer.concat([head, body, tail]);
}

/* ── 哪些后缀需要抽 ───────────────────────────────────── */

test('只有 Office / PDF 需要抽文本，纯文本原样交给 Harness', () => {
  for (const name of ['a.docx', 'b.xlsx', 'c.pptx', 'd.pdf', 'e.DOCX', 'f.docm', 'g.pptm']) {
    assert.equal(needsTextExtraction(name), true, `${name} 应该抽`);
  }
  for (const name of ['a.md', 'b.txt', 'c.csv', 'd.json', 'e.png', 'f.docx.zip', 'noext']) {
    assert.equal(needsTextExtraction(name), false, `${name} 不该抽`);
  }
});

/* ── docx ────────────────────────────────────────────── */

test('docx：段落按换行落，单元格之间留制表符', () => {
  const xml = [
    '<?xml version="1.0"?><w:document><w:body>',
    '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>姓名</w:t></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>张三</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:p><w:r><w:t>29</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '</w:body></w:document>',
  ].join('');
  const zip = makeZip([{ name: 'word/document.xml', data: xml }]);
  const out = extractText(zip, 'a.docx');
  assert.ok(out, '应该抽得出文本');
  assert.equal(out.kind, 'docx');
  assert.match(out.text, /第一段/);
  // 制表符是「姓名」和「29」之间的唯一分隔，剥标签就会粘成一个词。
  assert.match(out.text, /张三\t29/);
});

test('docx：实体被还原，脚注跟在正文后面', () => {
  const zip = makeZip([
    { name: 'word/document.xml', data: '<w:document><w:p><w:t>A &amp; B &#65;</w:t></w:p></w:document>' },
    { name: 'word/footnotes.xml', data: '<w:footnotes><w:p><w:t>脚注内容</w:t></w:p></w:footnotes>' },
  ]);
  const out = extractText(zip, 'a.docx');
  assert.ok(out);
  assert.match(out.text, /A & B A/);
  assert.match(out.text, /脚注内容/);
});

test('docx：deflate 压缩的条目也能解', () => {
  const zip = makeZip([
    { name: 'word/document.xml', data: '<w:document><w:p><w:t>这一段是压缩过的正文</w:t></w:p></w:document>', deflate: true },
  ]);
  const out = extractText(zip, 'a.docx');
  assert.ok(out);
  assert.match(out.text, /这一段是压缩过的正文/);
});

/* ── xlsx ────────────────────────────────────────────── */

test('xlsx：t="s" 的单元格按 sharedStrings 还原成文字', () => {
  const shared = '<sst><si><t>城市</t></si><si><t>杭州</t></si></sst>';
  const sheet = [
    '<worksheet><sheetData>',
    '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>',
    '<row><c><v>42</v></c><c t="inlineStr"><is><t>直接写</t></is></c></row>',
    '</sheetData></worksheet>',
  ].join('');
  const zip = makeZip([
    { name: 'xl/sharedStrings.xml', data: shared },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
  const out = extractText(zip, 'a.xlsx');
  assert.ok(out);
  assert.equal(out.kind, 'xlsx');
  assert.match(out.text, /城市\t杭州/);
  assert.match(out.text, /42\t直接写/);
});

/* ── pptx ────────────────────────────────────────────── */

test('pptx：每页带页码前缀，页序按数字排（不是字典序）', () => {
  const slide = (text) => `<p:sld><a:t>${text}</a:t></p:sld>`;
  const zip = makeZip([
    { name: 'ppt/slides/slide10.xml', data: slide('第十页') },
    { name: 'ppt/slides/slide2.xml', data: slide('第二页') },
  ]);
  const out = extractText(zip, 'a.pptx');
  assert.ok(out);
  assert.match(out.text, /\[第 1 页\] 第二页/);
  assert.match(out.text, /\[第 2 页\] 第十页/);
});

/* ── pdf ─────────────────────────────────────────────── */

test('pdf：FlateDecode 流里的字面串能抠出来', () => {
  const pdf = makePdf('BT /F1 12 Tf (Quarterly revenue grew by twelve percent) Tj ET');
  const out = extractText(pdf, 'a.pdf');
  assert.ok(out, '应该抽得出文本');
  assert.equal(out.kind, 'pdf');
  assert.match(out.text, /Quarterly revenue grew by twelve percent/);
});

test('pdf：只有二进制、没有可读句子时返回 null，不交假文本', () => {
  // 一堆高位字节：解压得出来，但一个可读字符都没有。
  const garbage = Array.from({ length: 600 }, () => String.fromCharCode(0x80 + (Math.floor(Math.random() * 0x40)))).join('');
  const pdf = makePdf(`(${garbage.slice(0, 200)}) Tj`);
  assert.equal(extractText(pdf, 'a.pdf'), null);
});

/* ── 该放弃的时候必须放弃 ─────────────────────────────── */

test('截断的 / 不是 ZIP 的 docx 返回 null，而不是抛错', () => {
  assert.equal(extractText(Buffer.from('not a zip at all'), 'a.docx'), null);
  const zip = makeZip([{ name: 'word/document.xml', data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>' }]);
  assert.equal(extractText(zip.subarray(0, 40), 'a.docx'), null);
});

test('抽出来太短（空白文档）返回 null：写个空 txt 只会让模型以为有内容', () => {
  const zip = makeZip([{ name: 'word/document.xml', data: '<w:document><w:p><w:t>短</w:t></w:p></w:document>' }]);
  assert.equal(extractText(zip, 'a.docx'), null);
});

test('不处理的类型与空输入都返回 null', () => {
  assert.equal(extractText(Buffer.from('hello world, this is plain text'), 'a.txt'), null);
  assert.equal(extractText(Buffer.alloc(0), 'a.docx'), null);
  assert.equal(extractText('string 不是 Buffer', 'a.docx'), null);
});

/* ── 解压预算：炸弹要在写内存之前被挡住 ─────────────────── */

/** 找到 EOCD 并返回中央目录起点，用来改「声明解压大小」。 */
function centralOffset(zip) {
  for (let at = zip.length - 22; at >= 0; at -= 1) {
    if (zip.readUInt32LE(at) === 0x06054b50) return zip.readUInt32LE(at + 16);
  }
  throw new Error('测试样本不是 ZIP');
}

test('zip 炸弹：目录声明解压后超过单项上限时整条跳过', () => {
  const zip = makeZip([{
    name: 'word/document.xml',
    data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>',
  }]);
  const at = centralOffset(zip);
  // 只改声明值，不动真实数据：预检必须在 inflate 之前就把它挡掉。
  zip.writeUInt32LE(EXTRACT_LIMITS.maxEntryBytes + 1, at + 24);
  assert.equal(extractText(zip, 'a.docx'), null);
});

test('zip 炸弹：压缩比超过上限的条目不解压', () => {
  const zip = makeZip([{
    name: 'word/document.xml',
    data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>',
    deflate: true,
  }]);
  const at = centralOffset(zip);
  const declaredBytes = EXTRACT_LIMITS.maxEntryBytes - 1024;
  zip.writeUInt32LE(declaredBytes, at + 24);
  zip.writeUInt32LE(1024, at + 20);
  assert.equal(extractText(zip, 'a.docx'), null);
});

test('zip 炸弹：目录谎报 1 字节、实际解压 32 MB 时由 maxOutputLength 兜住', () => {
  // 预检只能读目录里「声明」的体积，声明是可以造假的。这条用例把声明改成 1 字节
  // （于是压缩比检查也放行），真实输出则是 maxEntryBytes + 1 KB——必须由
  // inflateRawSync 的 maxOutputLength 在写内存之前截断，而不是先分配再说。
  const payload = 'A'.repeat(EXTRACT_LIMITS.maxEntryBytes + 1024);
  const zip = makeZip([{ name: 'word/document.xml', data: payload, deflate: true }]);
  const at = centralOffset(zip);
  zip.writeUInt32LE(1, at + 24);           // 谎报解压后大小
  assert.equal(extractText(zip, 'a.docx'), null, '超预算的条目要被丢掉，不能撑爆内存');
});

test('条目预算算的是「解出来的」，不是「目录里排第几」', () => {
  // 回归用例：早先 maxZipEntries 被用在中央目录的遍历上限上，于是
  // 「前 512 条全是 word/media/*」的 docx 根本走不到 word/document.xml，
  // 正常文档被这道防炸弹的闸门静默挡掉，返回 null。
  const entries = Array.from({ length: EXTRACT_LIMITS.maxZipEntries + 1 }, (_, index) => ({
    name: `word/media/image${index}.png`,
    data: 'x',
  }));
  entries.push({
    name: 'word/document.xml',
    data: '<w:document><w:p><w:t>正文在这里，不能被媒体文件挤掉</w:t></w:p></w:document>',
  });
  const result = extractText(makeZip(entries), 'a.docx');
  assert.ok(result, '正文要能读到');
  assert.match(result.text, /正文在这里/);
});

test('pdf 炸弹：单条流超过上限时不解压，返回 null', () => {
  // 17 MB 的重复字符压完只有十几 KB，但解压后超过单条上限。
  const huge = 'A'.repeat(EXTRACT_LIMITS.maxPdfStreamBytes + 1024 * 1024);
  const pdf = makePdf(`(${huge}) Tj`);
  assert.equal(extractText(pdf, 'a.pdf'), null);
});
