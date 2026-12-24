/**
 * P-305：统一附件预处理。
 *
 * 这组测试只关心一件事：**判定依据是不是内容**。旧实现按后缀决定
 * 「要不要抽文本」，于是改名文件会被送错解析器，或者压根不解析。
 * 这里用最小样本把四条路都钉住：
 *
 *   docx 改名 .bin   → 仍然按 docx 抽出正文
 *   文本改名 .docx   → 直接按文本处理，不进解析器
 *   PNG              → 标记 unsupported，不假装能读
 *   超预算 / 预算耗尽 → too_large / deadline，附件照样落盘
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { ATTACHMENT_STATUS, classifyAttachment, preprocessAttachment } from '../src/attachments.js';
import { resetExtractPoolForTest } from '../src/extract-pool.js';
import { saveUploads } from '../src/uploads.js';

function tempDir(t, prefix = 'icolink-attach-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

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
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((sum, item) => sum + item.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function makeDocx(text = '这段正文只存在于 document.xml 里') {
  return makeZip([
    {
      name: 'word/document.xml',
      data: `<w:document><w:body><w:p>${text}</w:p></w:body></w:document>`,
      deflate: true,
    },
  ]);
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

/* ── 分类 ───────────────────────────────────────────────── */

test('P-305 分类看内容：docx 改名 .bin 仍然要抽，文本改名 .docx 不进解析器', () => {
  const docx = classifyAttachment(makeDocx(), '报告.bin');
  assert.equal(docx.needsExtraction, true);
  assert.equal(docx.kind, 'docx');
  assert.equal(docx.mediaCategory, 'ooxml');
  assert.equal(docx.detectedBy, 'content');

  const text = classifyAttachment(Buffer.from('这是普通文本'), '说明.docx');
  assert.equal(text.needsExtraction, false);
  assert.equal(text.status, ATTACHMENT_STATUS.TEXT);
  assert.equal(text.mediaType, 'text/plain');
});

test('P-305 图片与空文件被明确标记，不假装能读', () => {
  const image = classifyAttachment(PNG, '图.png');
  assert.equal(image.needsExtraction, false);
  assert.equal(image.status, ATTACHMENT_STATUS.UNSUPPORTED);
  assert.equal(image.mediaType, 'image/png');

  const empty = classifyAttachment(Buffer.alloc(0), '空.txt');
  assert.equal(empty.status, ATTACHMENT_STATUS.EMPTY);
});

test('P-305 超过单份解析预算的文档在排队之前就判 too_large', () => {
  const classified = classifyAttachment(makeDocx(), '大.docx', { maxBytes: 16 });
  assert.equal(classified.needsExtraction, false);
  assert.equal(classified.status, ATTACHMENT_STATUS.TOO_LARGE);
});

/* ── 预处理 ─────────────────────────────────────────────── */

test('P-305 改名成 .bin 的 docx 仍能抽出正文，并记录提取器版本与哈希', async () => {
  const docx = makeDocx('改名之后仍然读得出来');
  const result = await preprocessAttachment(docx, '报告.bin');
  assert.equal(result.status, ATTACHMENT_STATUS.EXTRACTED);
  assert.match(result.text, /改名之后仍然读得出来/);
  assert.equal(result.textKind, 'docx');
  assert.equal(result.mediaType.includes('wordprocessingml'), true);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(result.hashSkipped, false);
  assert.ok(result.extractorVersion, '提取器版本要落进元数据');
  assert.equal(result.chars, result.text.length);
  await resetExtractPoolForTest();
});

test('P-305 图片返回 unsupported 而不是空正文', async () => {
  const result = await preprocessAttachment(PNG, '图.png');
  assert.equal(result.status, ATTACHMENT_STATUS.UNSUPPORTED);
  assert.equal(result.text, '');
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
});

test('P-305 批次预算已用完：不再排进解析线程，状态是 deadline', async () => {
  const result = await preprocessAttachment(makeDocx(), 'a.docx', { deadline: Date.now() - 1 });
  assert.equal(result.status, ATTACHMENT_STATUS.DEADLINE);
});

test('P-305 超过体积上限：不启动解析，附件元数据仍然完整', async () => {
  const result = await preprocessAttachment(makeDocx(), 'b.docx', { maxBytes: 8 });
  assert.equal(result.status, ATTACHMENT_STATUS.TOO_LARGE);
});

/* ── 与上传落盘的关系 ───────────────────────────────────── */

test('P-305 上传链路按内容处理：改名文档抽文本、文本直读、图片标未提取', async (t) => {
  const cwd = tempDir(t);
  try {
    const docx = makeDocx('上传时就该认出这是 docx');
    const text = Buffer.from('这份说明不需要抽取');
    const result = await saveUploads(
      [
        { name: '报告.bin', data: docx },
        { name: '说明.docx', data: text },
        { name: '图.png', data: PNG },
      ],
      cwd,
      {
        // 这条用例测的是「按内容分类」，不该随机器装没装 tesseract 改变结论：
        // 注入「没有引擎」，把 OCR 环境变量从断言里摘出去。
        ocrDetection: {
          available: false,
          command: '',
          backend: '',
          languages: 'eng',
          note: '测试注入：无引擎',
        },
      },
    );

    const [renamed, plain, image] = result.files;
    assert.equal(renamed.textStatus, 'extracted');
    assert.ok(renamed.textPath, '抽出来的正文要另存一份');
    assert.equal(renamed.textKind, 'docx');
    assert.equal(renamed.kind, 'docx');
    assert.equal(renamed.detectedBy, 'content');
    assert.equal(renamed.mediaCategory, 'ooxml');
    assert.ok(renamed.extractorVersion);
    assert.equal(fs.readFileSync(renamed.textPath, 'utf8').includes('上传时就该认出'), true);

    assert.equal(plain.textStatus, 'text', '文本不需要「抽」，但状态要说清');
    assert.equal(plain.textPath, undefined);
    assert.equal(plain.mediaType, 'text/plain');

    // A-408 之后图片走 OCR 适配器：本机没有引擎时状态是 ocr_unavailable，
    // 而不是笼统的 unsupported。两条分支都用注入确定性地钉住。
    assert.equal(image.textStatus, 'ocr_unavailable', '没有引擎时要明确说「没做 OCR」');
    assert.equal(image.mediaType, 'image/png');
    // 原始字节必须原样保留：任何预处理都不许改写附件本身。
    assert.deepEqual(fs.readFileSync(image.path), PNG);
    assert.deepEqual(fs.readFileSync(renamed.path), docx);

    // 有引擎时：OCR 出来的文字与「抽取正文」同权，落一份纯文本副本。
    const withEngine = await saveUploads([{ name: '图2.png', data: PNG }], cwd, {
      ocrDetection: {
        available: true,
        command: 'tesseract',
        backend: 'tesseract',
        languages: 'eng',
        note: '',
      },
      ocrImpl: async () => ({ status: 'ok', text: '图片里的字', chars: 5, reason: '', durationMs: 3 }),
    });
    const [scanned] = withEngine.files;
    assert.equal(scanned.textStatus, 'extracted');
    assert.equal(scanned.textKind, 'ocr');
    assert.ok(scanned.textPath, 'OCR 正文也要另存一份');
    assert.match(fs.readFileSync(scanned.textPath, 'utf8'), /图片里的字/);
  } finally {
    await resetExtractPoolForTest();
  }
});
