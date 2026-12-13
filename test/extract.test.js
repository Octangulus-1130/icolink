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
    local.writeUInt32LE(0, 14); // crc
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16); // crc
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
    {
      name: 'word/document.xml',
      data: '<w:document><w:p><w:t>这一段是压缩过的正文</w:t></w:p></w:document>',
      deflate: true,
    },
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
  const garbage = Array.from({ length: 600 }, () =>
    String.fromCharCode(0x80 + Math.floor(Math.random() * 0x40)),
  ).join('');
  const pdf = makePdf(`(${garbage.slice(0, 200)}) Tj`);
  assert.equal(extractText(pdf, 'a.pdf'), null);
});

/* ── 该放弃的时候必须放弃 ─────────────────────────────── */

test('截断的 / 不是 ZIP 的 docx 返回 null，而不是抛错', () => {
  assert.equal(extractText(Buffer.from('not a zip at all'), 'a.docx'), null);
  const zip = makeZip([
    { name: 'word/document.xml', data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>' },
  ]);
  assert.equal(extractText(zip.subarray(0, 40), 'a.docx'), null);
});

test('抽出来太短（空白文档）返回 null：写个空 txt 只会让模型以为有内容', () => {
  const zip = makeZip([
    { name: 'word/document.xml', data: '<w:document><w:p><w:t>短</w:t></w:p></w:document>' },
  ]);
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
  const zip = makeZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>',
    },
  ]);
  const at = centralOffset(zip);
  // 只改声明值，不动真实数据：预检必须在 inflate 之前就把它挡掉。
  zip.writeUInt32LE(EXTRACT_LIMITS.maxEntryBytes + 1, at + 24);
  assert.equal(extractText(zip, 'a.docx'), null);
});

test('zip 炸弹：压缩比超过上限的条目不解压', () => {
  const zip = makeZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>',
      deflate: true,
    },
  ]);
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
  zip.writeUInt32LE(1, at + 24); // 谎报解压后大小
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

/* ── S-107：预算覆盖审计 ───────────────────────────────
 *
 * 上一组用例证明「单条炸弹挡得住」。这一组要证明的是另一半：**每个**解压路径
 * 都受预算控制，而不只是最显眼的那一条。审计结论要能落到用例上，否则下次改
 * 预算时没人知道哪条路径会悄悄失去保护。
 *
 * 手法：临时压低某一项预算再还原。EXTRACT_LIMITS 是导出对象，抽取器每次调用
 * 都现读，所以压低之后就能用 KB 级的样本测出 MB 级闸门的行为。
 */

/** 临时改预算，结束后无条件还原（含中途抛异常）。 */
function withLimits(patch, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(patch)) {
    assert.ok(key in EXTRACT_LIMITS, `预算表里没有 ${key}，测试写的键名要真的存在`);
    saved.set(key, EXTRACT_LIMITS[key]);
    EXTRACT_LIMITS[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) EXTRACT_LIMITS[key] = value;
  }
}

/** 拼一个带多条 FlateDecode 流的 PDF，用来测「流条数」与「累计流大小」。 */
function makePdfWithStreams(texts) {
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  texts.forEach((text, index) => {
    const body = deflateSync(Buffer.from(text, 'latin1'));
    parts.push(
      Buffer.from(
        `${index + 1} 0 obj\n<< /Length ${body.length} /Filter /FlateDecode >>\nstream\n`,
        'latin1',
      ),
    );
    parts.push(body);
    parts.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

test('S-107 预算表就是唯一来源：正文长度上限也必须在表里查得到', () => {
  assert.equal(typeof EXTRACT_LIMITS.maxTextChars, 'number');
  assert.equal(typeof EXTRACT_LIMITS.maxScanBytes, 'number');
  for (const key of [
    'maxZipEntries',
    'maxEntryBytes',
    'maxTotalBytes',
    'maxRatio',
    'maxInflateAttempts',
    'maxPdfStreams',
    'maxPdfStreamBytes',
    'maxPdfTotalBytes',
  ]) {
    assert.equal(typeof EXTRACT_LIMITS[key], 'number', `${key} 必须集中定义`);
  }
});

test('S-107 正文长度按 maxTextChars 截断，不是解多少给多少', () => {
  const body = '正'.repeat(EXTRACT_LIMITS.maxTextChars + 5000);
  const zip = makeZip([
    { name: 'word/document.xml', data: `<w:document><w:p><w:t>${body}</w:t></w:p></w:document>` },
  ]);
  const out = extractText(zip, 'a.docx');
  assert.ok(out);
  assert.equal(out.text.length, EXTRACT_LIMITS.maxTextChars, '超长正文要被截到上限');
});

test('S-107 累计预算横跨所有条目：前面解出来的还能用，后面的不再解', () => {
  // 两个条目各 600 KB，累计预算压到 900 KB：第一条进去，第二条就该被挡。
  const big = (marker) => `<w:document><w:p><w:t>${marker}${'A'.repeat(600_000)}</w:t></w:p></w:document>`;
  const zip = makeZip([
    { name: 'word/document.xml', data: big('正文') },
    { name: 'word/footnotes.xml', data: big('脚注') },
  ]);
  const out = withLimits({ maxTotalBytes: 900_000 }, () => extractText(zip, 'a.docx'));
  assert.ok(out, '超预算不该整份作废');
  assert.match(out.text, /正文/);
  assert.doesNotMatch(out.text, /脚注/, '累计预算用完之后不该再解下一条');
});

test('S-107 条目数预算限制的是「解了几条」，超出的条目直接不解', () => {
  const slide = (text) => `<p:sld><a:t>${text}</a:t></p:sld>`;
  const zip = makeZip([
    { name: 'ppt/slides/slide1.xml', data: slide('第一页') },
    { name: 'ppt/slides/slide2.xml', data: slide('第二页') },
    { name: 'ppt/slides/slide3.xml', data: slide('第三页') },
  ]);
  const out = withLimits({ maxZipEntries: 2 }, () => extractText(zip, 'a.pptx'));
  assert.ok(out);
  assert.match(out.text, /第一页/);
  assert.match(out.text, /第二页/);
  assert.doesNotMatch(out.text, /第三页/, '第 3 条超出条目预算，不能解');
});

test('S-107 压缩比:恰好等于上限放行，超过才跳过', () => {
  const data = '<w:document><w:p><w:t>压在边界上的正文</w:t></w:p></w:document>';
  const zip = makeZip([{ name: 'word/document.xml', data, deflate: true }]);
  const at = centralOffset(zip);
  const compressed = zip.readUInt32LE(at + 20);
  // 声明值刚好等于「压缩体积 × 上限」：比较用的是 `>`，所以这条必须放行。
  zip.writeUInt32LE(compressed * EXTRACT_LIMITS.maxRatio, at + 24);
  assert.ok(extractText(zip, 'a.docx'), '刚好等于上限不该被挡');

  zip.writeUInt32LE(compressed * EXTRACT_LIMITS.maxRatio + 1, at + 24);
  assert.equal(extractText(zip, 'a.docx'), null, '超过上限一个字节就该跳过');
});

test('S-107 压缩体积声明为 0 时不做除法：畸形容器不能把检查变成 NaN', () => {
  const zip = makeZip([
    { name: 'word/document.xml', data: '<w:document><w:p><w:t>空的容器</w:t></w:p></w:document>' },
  ]);
  const at = centralOffset(zip);
  zip.writeUInt32LE(0, at + 20); // compressedSize
  zip.writeUInt32LE(0, at + 24); // uncompressedSize
  // 比例检查必须被 `> 0` 守住，否则 0/0 是 NaN，NaN > 200 为 false 也就罢了，
  // 真出问题的是把 NaN 一路带进 maxOutputLength。
  assert.equal(extractText(zip, 'a.docx'), null, '声明 0/0 的条目解不出正文，如实返回 null');
});

test('S-107 PDF 流条数受 maxPdfStreams 限制', () => {
  const first = 'BT (Quarterly revenue grew by twelve percent year over year) Tj ET';
  const second = 'BT (SECRETSECOND stream must not be read when the cap is one) Tj ET';
  const pdf = makePdfWithStreams([first, second]);
  const out = withLimits({ maxPdfStreams: 1 }, () => extractText(pdf, 'a.pdf'));
  assert.ok(out, '第一条流仍然要读出来');
  assert.match(out.text, /Quarterly revenue/);
  assert.doesNotMatch(out.text, /SECRETSECOND/, '超出流条数预算的流不能解');
});

test('S-107 PDF 累计流预算用完之后停止解压', () => {
  const text = 'BT (some readable ascii text that is long enough to look like prose) Tj ET';
  const pdf = makePdfWithStreams([text, text]);
  // 单条上限留大，只压累计：第一条就用光预算，第二条必须停下。
  const out = withLimits({ maxPdfTotalBytes: 8 }, () => extractText(pdf, 'a.pdf'));
  assert.equal(out, null, '预算耗尽时宁可返回 null，也不交半份文本');
});

test('S-107 损坏容器：目录指针越界、本地头签名不对、EOCD 缺失都只返回 null', () => {
  const good = makeZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:p><w:t>正文正文正文</w:t></w:p></w:document>',
    },
  ]);

  const pastEnd = Buffer.from(good);
  const eocdAt = pastEnd.length - 22;
  pastEnd.writeUInt32LE(0x7fffffff, eocdAt + 16);
  assert.equal(extractText(pastEnd, 'a.docx'), null, '目录指针在缓冲区外');

  const badLocal = Buffer.from(good);
  badLocal.writeUInt32LE(0xdeadbeef, 0);
  assert.equal(extractText(badLocal, 'a.docx'), null, '本地头签名不对');

  assert.equal(extractText(Buffer.from('PK\x03\x04 只有本地头没有目录'), 'a.docx'), null, 'EOCD 缺失');
});

test('S-107 解压失败后不残留状态：连打 12 个炸弹，正常文档仍然抽得出', () => {
  // 每一条失败路径都会把 room 记进累计预算。若那是模块级状态，后面的正常
  // 文档就会莫名其妙「预算已用尽」——这正是失败路径最典型的泄漏形态。
  // 12 次足够看出累积，又不至于让这条用例自己变成慢测试（每颗 ~70 ms）。
  const payload = 'A'.repeat(EXTRACT_LIMITS.maxEntryBytes + 1024);
  for (let index = 0; index < 12; index += 1) {
    const bomb = makeZip([{ name: 'word/document.xml', data: payload, deflate: true }]);
    assert.equal(extractText(bomb, 'bomb.docx'), null);
  }
  const normal = makeZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:p><w:t>炸弹之后的正常正文</w:t></w:p></w:document>',
    },
  ]);
  const out = extractText(normal, 'after.docx');
  assert.ok(out, '预算状态不能跨调用累积');
  assert.match(out.text, /炸弹之后的正常正文/);
});
