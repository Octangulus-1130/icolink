/* 输入材料的统一管理（A-408）。
 *
 * 这一层要保证四件事，缺一条都会让「多模态」变成「把路径拼进指令」：
 * 1. 每份材料都有 id 与明确状态（抽出了多少字 / 为什么没有正文）；
 * 2. 超出工作目录的材料被拒绝，而不是被读进来；
 * 3. 图片不算「不支持」，而是「需要能看图的 Harness」，并且能被上层识别；
 * 4. 提示词清单里不允许出现「看起来读过、其实没读」的条目。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MATERIAL_LIMITS,
  MATERIAL_STATUS,
  assembleMaterials,
  buildMaterialsPrompt,
  needsVision,
  summarizeMaterials,
} from '../src/materials.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mat-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('A-408 文本材料：正文内联，状态是 text', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, '# 说明\n这是一段文字');
  const [item] = assembleMaterials([{ path: file, name: 'notes.md', textStatus: 'text', mediaCategory: 'text' }], { cwd: dir });
  assert.equal(item.id, 'M1');
  assert.equal(item.status, MATERIAL_STATUS.TEXT);
  assert.match(item.text, /这是一段文字/);
  assert.equal(item.truncated, false);
  assert.equal(item.reason, '');
});

test('A-408 抽取材料：读纯文本副本，并保留两份路径的引用关系', (t) => {
  const dir = tempDir(t);
  const raw = path.join(dir, 'report.pdf');
  const text = path.join(dir, 'report.pdf.extracted.txt');
  fs.writeFileSync(raw, '%PDF-1.4 fake');
  fs.writeFileSync(text, '抽取出来的正文');
  const [item] = assembleMaterials([{
    path: raw, name: 'report.pdf', textStatus: 'extracted', textPath: text, kind: 'pdf', mediaCategory: 'pdf',
  }], { cwd: dir });
  assert.equal(item.status, MATERIAL_STATUS.EXTRACTED);
  assert.equal(item.text, '抽取出来的正文');
  assert.equal(item.textChars, 7);
  assert.equal(item.textPath, 'report.pdf.extracted.txt', '提取内容要能被单独引用');
  assert.equal(item.path, 'report.pdf');
});

test('A-408 图片：不是 unsupported，而是 image + 明确原因', (t) => {
  const dir = tempDir(t);
  const png = path.join(dir, 'shot.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const items = assembleMaterials([{
    path: png, name: 'shot.png', textStatus: 'unsupported', mediaCategory: 'image', mediaType: 'image/png',
  }], { cwd: dir });
  assert.equal(items[0].status, MATERIAL_STATUS.IMAGE);
  assert.match(items[0].reason, /图片不做 OCR/);
  assert.equal(needsVision(items), true);
});

test('A-408 没有正文的解析结果：写明原因，不冒充读过', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'scan.pdf');
  fs.writeFileSync(file, '%PDF-1.4');
  const items = assembleMaterials([
    { path: file, name: 'scan.pdf', textStatus: 'empty', mediaCategory: 'pdf' },
    { path: file, name: 'timeout.pdf', textStatus: 'timeout', mediaCategory: 'pdf' },
  ], { cwd: dir });
  assert.equal(items[0].status, MATERIAL_STATUS.EMPTY);
  assert.match(items[0].reason, /没有可信正文/);
  assert.equal(items[0].text, '');
  assert.equal(items[1].status, MATERIAL_STATUS.FAILED);
  assert.match(items[1].reason, /超时/);
  // 清单里必须出现这两条，且带「说明」——不允许静默省略。
  const prompt = buildMaterialsPrompt(items);
  assert.match(prompt, /M1/);
  assert.match(prompt, /M2/);
  assert.match(prompt, /不要假装读过它/);
});

test('A-408 路径越界与文件不存在：拒绝并说清原因', (t) => {
  const dir = tempDir(t);
  const outsideDir = tempDir(t);
  const outside = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outside, '不该被读到');
  const items = assembleMaterials([
    { path: outside, name: 'secret.txt', textStatus: 'text' },
    { path: path.join(dir, 'missing.txt'), name: 'missing.txt', textStatus: 'text' },
  ], { cwd: dir });
  assert.equal(items[0].status, MATERIAL_STATUS.OUTSIDE);
  assert.match(items[0].reason, /工作目录内/);
  assert.equal(items[0].text, '');
  assert.equal(items[1].status, MATERIAL_STATUS.MISSING);
});

test('A-408 正文按份截断，并如实标注 truncated', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'big.txt');
  fs.writeFileSync(file, 'x'.repeat(50));
  const [item] = assembleMaterials([{ path: file, name: 'big.txt', textStatus: 'text' }], {
    cwd: dir,
    limits: { maxTextChars: 10 },
  });
  assert.equal(item.text.length, 10);
  assert.equal(item.truncated, true);
});

test('A-408 规划版清单带正文，子任务版只带路径', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, '关键约束：只能用 Node 20');
  const items = assembleMaterials([{ path: file, name: 'a.txt', textStatus: 'text' }], { cwd: dir });

  const full = buildMaterialsPrompt(items, { inlineText: true });
  const manifest = buildMaterialsPrompt(items);
  assert.match(full, /关键约束/);
  assert.equal(manifest.includes('关键约束'), false, '子任务不该重复注入正文');
  assert.match(manifest, /a\.txt/);
});

test('A-408 落库摘要不含正文', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'b.txt');
  fs.writeFileSync(file, 'should-not-be-stored');
  const items = assembleMaterials([{ path: file, name: 'b.txt', textStatus: 'text' }], { cwd: dir });
  const summary = summarizeMaterials(items);
  assert.equal(summary.length, 1);
  assert.equal(Object.hasOwn(summary[0], 'text'), false);
  assert.equal(JSON.stringify(summary).includes('should-not-be-stored'), false);
});

test('A-408 材料份数有上限', () => {
  assert.ok(MATERIAL_LIMITS.maxFiles > 0);
  assert.ok(MATERIAL_LIMITS.maxSectionChars > MATERIAL_LIMITS.maxTextChars);
});
