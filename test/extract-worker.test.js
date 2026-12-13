/* 抽取 Worker 的回归测试。
 *
 * 这一层要守的不是「能解出字」——那是 extract.test.js 的事——而是**失败的形状**：
 * 超时、崩溃、排队满、线程被取消，每一种都必须变成调用方看得懂的状态码，
 * 而不是一个挂住不回的 Promise。
 *
 * 手法分两半：
 * - 真线程只用来验「线程化本身没坏」（协议、Buffer 不被 detach、落盘不受影响）；
 * - 超时与崩溃用假线程确定性触发。靠真线程造 OOM 或定时卡死，只能靠运气。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import {
  EXTRACT_STATUS,
  ExtractPool,
  extractTextInWorker,
  resetExtractPoolForTest,
} from '../src/extract-pool.js';
import { saveUploads } from '../src/uploads.js';

/* ── 造样本：最小 ZIP（抽取器不校验 CRC，写 0 不影响任何路径） ── */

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
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

function docx(text) {
  return makeZip([
    { name: 'word/document.xml', data: `<w:document><w:p><w:t>${text}</w:t></w:p></w:document>` },
  ]);
}

/* ── 假线程：确定性触发超时 / 崩溃 / 排队 ───────────────── */

/**
 * 只实现调度层用得到的那几个成员。
 *
 * `script(self, message)` 决定收到任务后做什么：回一条结果、什么都不做（用来
 * 造超时），或者自己 emit('error')（用来造崩溃）。
 */
class FakeWorker {
  constructor(script) {
    this.script = script;
    this.handlers = new Map();
    this.posted = [];
    this.terminated = false;
  }

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(handler);
    return this;
  }

  emit(event, payload) {
    for (const handler of this.handlers.get(event) || []) handler(payload);
  }

  postMessage(message) {
    this.posted.push(message);
    this.script?.(this, message);
  }

  // 与真 Worker 保持接口对称：池会在派活时 ref、空闲时 unref。替身没有真实
  // 句柄，两个方法都是空的——但必须存在，否则 ref 那一侧的行为在测试里根本没走。
  unref() {}

  ref() {}

  terminate() {
    this.terminated = true;
    this.emit('exit', 1);
    return Promise.resolve(1);
  }
}

/** 建一个用假线程的池，并把造出来的线程按顺序收好，方便断言。 */
function fakePool({ limits = {}, script } = {}) {
  const workers = [];
  const pool = new ExtractPool({
    limits,
    spawnWorker: () => {
      const worker = new FakeWorker(
        script ? (self, message) => script(self, message, workers.length - 1) : null,
      );
      workers.push(worker);
      return worker;
    },
  });
  return { pool, workers };
}

/* ── 真线程：线程化本身是否成立 ─────────────────────────── */

test('S-108 真线程：docx 的正文能穿过消息协议回到主线程', async () => {
  const outcome = await extractTextInWorker(docx('线程里解出来的正文'), 'a.docx', { timeoutMs: 10_000 });
  assert.equal(outcome.status, EXTRACT_STATUS.EXTRACTED);
  assert.equal(outcome.kind, 'docx');
  assert.match(outcome.text, /线程里解出来的正文/);
  await resetExtractPoolForTest();
});

test('S-108 抽不出可信文本是一个正常结论，不是故障', async () => {
  const outcome = await extractTextInWorker(Buffer.from('PK\x03\x04 坏掉的容器'), 'a.docx', {
    timeoutMs: 10_000,
  });
  assert.equal(outcome.status, EXTRACT_STATUS.EMPTY, '应当报 empty，而不是 crashed');
  assert.equal(outcome.text, undefined);
  await resetExtractPoolForTest();
});

test('S-108 抽取不会偷走调用方的 Buffer：transferList 一传，附件就落成空文件', async () => {
  const zip = docx('附件原始字节不能被搬走');
  const before = zip.length;
  await extractTextInWorker(zip, 'a.docx', { timeoutMs: 10_000 });
  // 这条断言挡的是一类很难查的事故：postMessage 若带上 transferList，主线程这份
  // 内存会被 detach，后续 writeFile 写出去的就是 0 字节——而上传返回成功。
  assert.equal(zip.length, before, 'Buffer 被 detach 了');
  assert.equal(zip.readUInt32LE(0), 0x04034b50, '内容已经不可读');
  await resetExtractPoolForTest();
});

/* ── 超时 ───────────────────────────────────────────────── */

test('S-108 超时：线程被 terminate，任务收成 timeout，池还能继续用', async () => {
  const { pool, workers } = fakePool({
    limits: { concurrency: 1, taskTimeoutMs: 20 },
    // 不回任何消息 —— 模拟解析卡住。
    script: () => {},
  });
  const outcome = await pool.extract(Buffer.from('x'), 'stuck.docx');
  assert.equal(outcome.status, EXTRACT_STATUS.TIMEOUT);
  assert.equal(outcome.code, 'extract_timeout');
  assert.equal(workers[0].terminated, true, '超时必须真的把线程杀掉，否则它一直占着 CPU');
  assert.equal(pool.stats().busy, 0, '超时后槽位要释放');

  // 池在超时之后必须还能接活：不能因为一次卡死就永久少一个并发位。
  const second = await pool.extract(Buffer.from('y'), 'again.docx', { timeoutMs: 20 });
  assert.equal(second.status, EXTRACT_STATUS.TIMEOUT);
  assert.equal(workers.length, 2, '第二次要用新线程，而不是复用被杀掉的');
  await pool.close();
});

/* ── 崩溃 ───────────────────────────────────────────────── */

test('S-108 崩溃：线程自己挂了也只影响本次任务，下一次换新线程跑完', async () => {
  const { pool, workers } = fakePool({
    limits: { concurrency: 1 },
    script: (self, message, index) => {
      if (index === 0) {
        self.emit('error', new Error('模拟原生栈溢出'));
        return;
      }
      self.emit('message', {
        type: 'result',
        id: message.id,
        ok: true,
        result: { text: '崩溃之后的正文', kind: 'docx' },
      });
    },
  });
  const first = await pool.extract(Buffer.from('x'), 'boom.docx');
  assert.equal(first.status, EXTRACT_STATUS.CRASHED);
  assert.equal(first.code, 'extract_worker_crashed');

  const second = await pool.extract(Buffer.from('y'), 'ok.docx');
  assert.equal(second.status, EXTRACT_STATUS.EXTRACTED, '崩溃不该让池永久失效');
  assert.equal(second.text, '崩溃之后的正文');
  assert.equal(workers.length, 2);
  await pool.close();
});

test('S-108 worker 尚未开工就退出：同样按崩溃上报，不能挂住', async () => {
  const { pool } = fakePool({
    limits: { concurrency: 1 },
    script: (self) => {
      self.emit('exit', 3);
    },
  });
  const outcome = await pool.extract(Buffer.from('x'), 'a.docx');
  assert.equal(outcome.status, EXTRACT_STATUS.CRASHED);
  await pool.close();
});

/* ── 并发与排队 ─────────────────────────────────────────── */

test('S-108 并发上限：超出的任务排队，前一个完成后再派给同一个线程', async () => {
  const { pool, workers } = fakePool({
    limits: { concurrency: 1 },
    script: () => {}, // 先都不回，手工控制时序
  });
  const first = pool.extract(Buffer.from('x'), 'a.docx', { timeoutMs: 5_000 });
  assert.equal(pool.stats().busy, 1);
  const second = pool.extract(Buffer.from('y'), 'b.docx', { timeoutMs: 5_000 });
  assert.equal(pool.stats().waiting, 1, '并发上限为 1 时第二个必须排队');
  assert.equal(workers.length, 1, '排队不该多开线程');

  // 手工让第一条返回：第二个任务应被派给同一个线程。
  workers[0].emit('message', {
    type: 'result',
    id: workers[0].posted[0].id,
    ok: true,
    result: { text: '第一个', kind: 'docx' },
  });
  assert.equal((await first).status, EXTRACT_STATUS.EXTRACTED);
  assert.equal(workers[0].posted.length, 2, '第二个任务要被派出去');
  workers[0].emit('message', {
    type: 'result',
    id: workers[0].posted[1].id,
    ok: true,
    result: { text: '第二个', kind: 'docx' },
  });
  assert.equal((await second).text, '第二个');
  assert.equal(pool.stats().waiting, 0);
  await pool.close();
});

test('S-108 排队满直接回 busy：不能让上传请求无限排队等到超时', async () => {
  const { pool } = fakePool({
    limits: { concurrency: 1, maxQueue: 1 },
    script: () => {},
  });
  const running = pool.extract(Buffer.from('x'), 'a.docx', { timeoutMs: 5_000 });
  const queued = pool.extract(Buffer.from('y'), 'b.docx', { timeoutMs: 5_000 });
  const rejected = await pool.extract(Buffer.from('z'), 'c.docx', { timeoutMs: 5_000 });
  assert.equal(rejected.status, EXTRACT_STATUS.BUSY);
  assert.equal(rejected.code, 'extract_queue_full');
  assert.equal(pool.stats().waiting, 1, '队列里只该有那一个');
  await pool.close();
  await Promise.all([running, queued]);
});

/* ── 取消与拒绝 ─────────────────────────────────────────── */

test('S-108 运行中被取消：线程被终止，状态是 cancelled 而不是 failed', async () => {
  const { pool, workers } = fakePool({ limits: { concurrency: 1 }, script: () => {} });
  const controller = new AbortController();
  const running = pool.extract(Buffer.from('x'), 'a.docx', { timeoutMs: 5_000, signal: controller.signal });
  controller.abort();
  const outcome = await running;
  assert.equal(outcome.status, EXTRACT_STATUS.CANCELLED);
  assert.equal(workers[0].terminated, true);
  await pool.close();
});

test('S-108 排队中被取消：直接从队列摘掉，不占线程也不等超时', async () => {
  const { pool, workers } = fakePool({ limits: { concurrency: 1 }, script: () => {} });
  const running = pool.extract(Buffer.from('x'), 'a.docx', { timeoutMs: 5_000 });
  const controller = new AbortController();
  const queued = pool.extract(Buffer.from('y'), 'b.docx', { timeoutMs: 5_000, signal: controller.signal });
  assert.equal(pool.stats().waiting, 1);
  controller.abort();
  assert.equal((await queued).status, EXTRACT_STATUS.CANCELLED);
  assert.equal(pool.stats().waiting, 0);
  assert.equal(workers.length, 1, '被取消的排队任务不该拉起线程');
  await pool.close();
  await running;
});

test('S-108 超大附件在进线程之前就被拒：不拿主线程的内存去换一次注定失败的解析', async () => {
  const { pool, workers } = fakePool({ limits: { maxBytesPerTask: 8 }, script: () => {} });
  const outcome = await pool.extract(Buffer.from('0123456789'), 'big.docx');
  assert.equal(outcome.status, EXTRACT_STATUS.TOO_LARGE);
  assert.equal(workers.length, 0, '大小不合规的附件不该起线程');
  await pool.close();
});

/* ── 与上传落盘的关系 ───────────────────────────────────── */

test('S-108 附件落盘不受抽取影响：抽不出文本时文件仍在，且状态写进 entry', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'icolink-extract-'));
  try {
    const good = docx('落盘之后还能抽出正文');
    const bad = Buffer.from('PK\x03\x04 坏掉的 docx');
    const result = await saveUploads(
      [
        { name: 'good.docx', data: good },
        { name: 'bad.docx', data: bad },
      ],
      cwd,
    );
    const [goodEntry, badEntry] = result.files;

    assert.equal(goodEntry.textStatus, EXTRACT_STATUS.EXTRACTED);
    assert.ok(goodEntry.textPath, '抽出来的正文要落成 .extracted.txt');
    assert.equal(goodEntry.textKind, 'docx');

    // 落盘的原始附件必须还是完整字节：这是 transferList 事故最终会暴露的地方。
    assert.equal((await readFile(goodEntry.path)).length, good.length);

    assert.equal(badEntry.textStatus, EXTRACT_STATUS.EMPTY, '抽不出要如实标注，而不是留空');
    assert.ok(existsSync(badEntry.path), '抽不出文本的附件照样要落盘');
    assert.equal((await readFile(badEntry.path)).length, bad.length);
  } finally {
    await resetExtractPoolForTest();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('S-108 批次解析预算用完：剩下的附件只记 deadline，不再逐个等到超时', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'icolink-extract-'));
  try {
    const result = await saveUploads(
      [
        { name: 'a.docx', data: docx('第一份文档的正文') },
        { name: 'b.docx', data: docx('第二份文档的正文') },
      ],
      cwd,
      { extractBudgetMs: 0 },
    );
    assert.deepEqual(
      result.files.map((entry) => entry.textStatus),
      ['deadline', 'deadline'],
    );
    for (const entry of result.files) assert.ok(existsSync(entry.path), '预算用尽不影响附件落盘');
  } finally {
    await resetExtractPoolForTest();
    await rm(cwd, { recursive: true, force: true });
  }
});
