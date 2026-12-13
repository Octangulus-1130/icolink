/* 图片 OCR 适配器（A-408）。
 *
 * 这里的两类断言要分开看：
 * - 假 spawn：验证「退出码 / 超时 / 空结果 / 引擎缺失」四条分支与清洗逻辑，
 *   任何机器上都能跑；
 * - 真 tesseract：用 `test/fixtures/ocr-sample.png` 真认一次字。本机没装引擎
 *   就 skip——skip 不是通过，CI 的 ubuntu 作业会装上 tesseract 真跑。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OCR_LIMITS, OCR_STATUS, detectOcr, runOcr } from '../src/ocr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'ocr-sample.png');

function fakeChild({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let killed = false;
  child.kill = () => {
    killed = true;
    child.emit('close', null);
  };
  const emitSoon = (fn) => setImmediate(fn);
  emitSoon(() => {
    if (hang) return;
    if (stdout) child.stdout.emit('data', Buffer.from(stdout));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    emitSoon(() => child.emit('close', code));
  });
  return { child, wasKilled: () => killed };
}

test('A-408 OCR：没装引擎时如实报不可用，并给出安装提示', async () => {
  const detection = detectOcr({ platform: 'linux', pathValue: '/usr/bin', exists: () => false });
  assert.equal(detection.available, false);
  assert.match(detection.note, /tesseract/);

  const result = await runOcr('/tmp/x.png', { detection });
  assert.equal(result.status, OCR_STATUS.UNAVAILABLE);
  assert.equal(result.text, '');
});

test('A-408 OCR：识别成功时清洗多余空行', async () => {
  const { child } = fakeChild({ stdout: 'ICOLINK 2026\n\n\n\n第二行   \n' });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.OK);
  assert.equal(result.text, 'ICOLINK 2026\n\n第二行');
  assert.equal(result.chars, result.text.length);
});

test('A-408 OCR：引擎报错时带上退出码与 stderr，不抛异常', async () => {
  const { child } = fakeChild({ code: 1, stderr: 'Failed loading language chi_sim' });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.FAILED);
  assert.match(result.reason, /退出码 1/);
  assert.match(result.reason, /chi_sim/);
});

test('A-408 OCR：没有识别出文字时是 empty，不是 ok', async () => {
  const { child } = fakeChild({ stdout: '   \n\n' });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.EMPTY);
  assert.match(result.reason, /没有识别出文字/);
});

test('A-408 OCR：超时会杀掉子进程并记 timeout', async () => {
  const { child, wasKilled } = fakeChild({ hang: true });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    timeoutMs: 30,
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.TIMEOUT);
  assert.equal(wasKilled(), true, '超时必须真的终止引擎，不能让它继续跑');
});

test('A-408 OCR：TSV 输出按块/行重排，列间距保留成两个空格', async () => {
  // 两行两列：第二列的 left 远离第一列末尾 → 判为列间距（双空格）；
  // 第二块与第一块之间要有空行。
  const header =
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
  const row = (block, par, line, word, left, width, text) =>
    ['5', '1', block, par, line, word, left, '10', width, '24', '95', text].join('\t');
  const tsv = [
    header,
    row(1, 1, 1, 1, 10, 40, '姓名'),
    row(1, 1, 1, 2, 300, 40, '年龄'),
    row(1, 1, 2, 1, 10, 40, '张三'),
    row(1, 1, 2, 2, 300, 40, '42'),
    row(2, 1, 1, 1, 10, 60, '备注'),
  ].join('\n');
  const { child } = fakeChild({ stdout: tsv });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.OK);
  assert.equal(result.text, '姓名  年龄\n张三  42\n\n备注');
});

test('A-408 OCR：TSV 解析不出来时回落到原始文本', async () => {
  const { child } = fakeChild({ stdout: '普通文本输出\n第二行' });
  const result = await runOcr('/tmp/x.png', {
    detection: { available: true, command: 'tesseract', backend: 'tesseract', languages: 'eng', note: '' },
    spawnImpl: () => child,
  });
  assert.equal(result.status, OCR_STATUS.OK);
  assert.equal(result.text, '普通文本输出\n第二行');
});

test('A-408 OCR：真引擎识别固定样张（没有 tesseract 就 skip）', async (t) => {
  const detection = detectOcr();
  if (!detection.available) {
    t.skip(`本机没有 OCR 引擎：${detection.note}`);
    return;
  }
  const result = await runOcr(FIXTURE, { detection, timeoutMs: OCR_LIMITS.timeoutMs });
  assert.equal(result.status, OCR_STATUS.OK, `真引擎应当能读出样张：${result.reason}`);
  // 样张上是「ICOLINK 2026」；OCR 可能插空格，按归一化后的子串判断。
  const normalized = result.text.replace(/\s+/g, ' ').toUpperCase();
  assert.match(normalized, /ICOLINK/);
  assert.match(normalized, /2026/);
});
