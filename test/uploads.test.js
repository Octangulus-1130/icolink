/* 上传的回归测试：这一层是唯一「外部字符串直接参与路径拼接」的地方，
 * 也是唯一「外部内容直接写盘」的地方，所以每条拒绝都必须有测试盯着。
 *
 * 特别要防的是「看起来成功了、其实写到了别处」——那种失败不会报错，
 * 只会在某天发现工作目录里多了一个不该存在的文件。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  existsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  safeFileName,
  parseMultipart,
  saveUploads,
  handleUpload,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_MULTIPART_PARTS,
  UPLOAD_LIMITS,
  uploadQueueLength,
  resetUploadSlotsForTest,
} from '../src/uploads.js';

function tempDir() {
  // 与实现层对齐：落盘路径经过 realpath 之后再拼 `.icolink/uploads`，
  // 而 `result.dir.startsWith(path.join(cwd, ...))` 这种断言拿的是这里的 cwd。
  // 带 8.3 短名的路径（CI 的 D:\a\_temp）上两者会不一致，普通路径下相同。
  return realpathSync.native(mkdtempSync(path.join(tmpdir(), 'icolink-upload-')));
}

/**
 * 建一个目录链接。Windows 上普通 symlink 要管理员权限，junction 不需要，
 * 而且 lstat 同样把它报成符号链接——这两种都是我们要挡的东西。
 */
function makeDirLink(target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false;
    throw error;
  }
}

test('文件名只留叶子名：路径分隔符不能把落点带出目标目录', () => {
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('..\\..\\Windows\\system32\\x.dll'), 'x.dll');
  assert.equal(safeFileName('/absolute/path.txt'), 'path.txt');
  assert.equal(safeFileName('C:\\Users\\x\\a.txt'), 'a.txt');
});

test('Windows 保留设备名要改写：CON.txt 打不开也删不掉', () => {
  assert.equal(safeFileName('CON.txt'), '_CON.txt');
  assert.equal(safeFileName('con'), '_con');
  assert.equal(safeFileName('LPT1.log'), '_LPT1.log');
  // 只是以这些字母开头的普通名字不该被动。
  assert.equal(safeFileName('console.txt'), 'console.txt');
});

test('结尾的点和空格要去掉：Windows 会静默吃掉它们，写进去的名字和读出来的会不一致', () => {
  assert.equal(safeFileName('report.txt.'), 'report.txt');
  assert.equal(safeFileName('report.txt   '), 'report.txt');
  assert.equal(safeFileName('...'), 'file');
});

test('控制字符与非法字符换成下划线，空名字兜底', () => {
  assert.equal(safeFileName('a\u0000b.txt'), 'a_b.txt');
  assert.equal(safeFileName('a<b>c|d?.txt'), 'a_b_c_d_.txt');
  assert.equal(safeFileName(''), 'file');
  assert.equal(safeFileName('   '), 'file');
});

test('超长文件名截断后仍保留扩展名', () => {
  const long = `${'a'.repeat(200)}.md`;
  const out = safeFileName(long);
  assert.ok(out.length <= 120, `长度应 <=120，实际 ${out.length}`);
  assert.ok(out.endsWith('.md'), '扩展名要留下');
});

test('multipart 能切出普通字段与文件段', () => {
  const boundary = '----icolink-test';
  const body = [
    `--${boundary}\r\nContent-Disposition: form-data; name="cwd"\r\n\r\nD:\\work\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n`,
    'Content-Type: text/plain\r\n\r\nhello\r\n',
    `--${boundary}--\r\n`,
  ].join('');
  const { fields, files } = parseMultipart(Buffer.from(body, 'utf8'), boundary);
  assert.equal(fields.get('cwd'), 'D:\\work');
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'a.txt');
  assert.equal(files[0].data.toString('utf8'), 'hello');
});

test('空的 filename 段要跳过：没选文件时浏览器仍会送一段空的', () => {
  const boundary = 'b0';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename=""\r\n\r\n\r\n--${boundary}--\r\n`;
  const { files } = parseMultipart(Buffer.from(body, 'utf8'), boundary);
  assert.equal(files.length, 0);
});

test('落盘写在 .icolink/uploads 下，同名文件加序号而不是覆盖', async () => {
  const cwd = tempDir();
  try {
    const result = await saveUploads(
      [
        { name: 'same.txt', data: Buffer.from('one') },
        { name: 'same.txt', data: Buffer.from('two') },
      ],
      cwd,
    );
    assert.equal(result.files.length, 2);
    assert.equal(result.files[0].name, 'same.txt');
    assert.equal(result.files[1].name, 'same (1).txt');
    assert.equal(readFileSync(result.files[0].path, 'utf8'), 'one');
    assert.equal(readFileSync(result.files[1].path, 'utf8'), 'two');
    assert.ok(result.dir.startsWith(path.join(cwd, '.icolink', 'uploads')), '落点要在工作目录内');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('落点不会跑出目标目录：即使传进来的名字带着分隔符', async () => {
  const cwd = tempDir();
  try {
    // 直接调 saveUploads 传一个未净化的名字（绕过 parseMultipart 那层净化），
    // 验证纵深防御那一层：它必须拒绝，而不是悄悄写到上一级目录去。
    const result = await saveUploads([{ name: '..\\..\\evil.txt', data: Buffer.from('x') }], cwd);
    assert.equal(result.files.length, 0, '越界的名字要被拒绝');
    assert.equal(result.skipped, 1, '拒绝要记进 skipped，不能静默消失');
    assert.equal(existsSync(path.join(cwd, '..', 'evil.txt')), false, '上级目录不能出现文件');

    // 正斜杠也要拒绝：它在 POSIX 上是主分隔符，在 Windows 上同样被接受为分隔符。
    // 只测反斜杠的话，这条用例在 POSIX 机器上根本蒙不到真正的分隔符。
    const slash = await saveUploads([{ name: '../../evil2.txt', data: Buffer.from('x') }], cwd);
    assert.equal(slash.files.length, 0, '正斜杠的越界名同样要被拒绝');
    assert.equal(slash.skipped, 1);
    assert.equal(existsSync(path.join(cwd, '..', 'evil2.txt')), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('超过数量上限的文件被记进 skipped，不会静默丢弃', async () => {
  const cwd = tempDir();
  try {
    const many = Array.from({ length: MAX_UPLOAD_FILES + 3 }, (_, index) => ({
      name: `f${index}.txt`,
      data: Buffer.from('x'),
    }));
    const result = await saveUploads(many, cwd);
    assert.equal(result.files.length, MAX_UPLOAD_FILES);
    assert.equal(result.skipped, 3);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('.icolink 是指向工作区外的链接时整批拒绝：不能顺着链接把文件丢到外面', async (t) => {
  const cwd = tempDir();
  const outside = tempDir();
  try {
    if (!makeDirLink(outside, path.join(cwd, '.icolink'))) {
      t.skip('当前环境不允许创建目录链接');
      return;
    }
    // 这是最阴的一种失败：写盘成功了，只是写到了工作区外。
    // 必须抛错，而不是「看起来成功」。
    await assert.rejects(
      () => saveUploads([{ name: 'leak.txt', data: Buffer.from('x') }], cwd),
      (error) => error?.code === 'unsafe_upload_path',
      '指向外部的链接目录要被拒绝',
    );
    assert.equal(existsSync(path.join(outside, 'uploads')), false, '外部目录不该被建出 uploads');
    assert.equal(existsSync(path.join(outside, 'leak.txt')), false, '外部目录不该出现文件');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('并发上传同名文件时互不干扰：每批各自一个目录，内容都要在', async () => {
  const cwd = tempDir();
  try {
    const batches = await Promise.all(
      ['one', 'two', 'three', 'four', 'five'].map((text) =>
        saveUploads([{ name: 'same.txt', data: Buffer.from(text) }], cwd),
      ),
    );
    assert.equal(new Set(batches.map((item) => item.dir)).size, batches.length, '目录不能撞车');
    for (const [index, batch] of batches.entries()) {
      assert.equal(batch.files.length, 1);
      assert.equal(batch.files[0].name, 'same.txt', '各自的目录里不需要加序号');
      assert.equal(readFileSync(batch.files[0].path, 'utf8'), ['one', 'two', 'three', 'four', 'five'][index]);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('单个文件超过上限时记进 skipped，不落盘', async () => {
  const cwd = tempDir();
  try {
    const oversized = Buffer.alloc(MAX_UPLOAD_FILE_BYTES + 1, 0x61);
    const result = await saveUploads(
      [
        { name: 'huge.txt', data: oversized },
        { name: 'ok.txt', data: Buffer.from('ok') },
      ],
      cwd,
    );
    assert.equal(result.files.length, 1, '只有超限的那个被挡下');
    assert.equal(result.files[0].name, 'ok.txt');
    assert.equal(result.skipped, 1);
    assert.equal(existsSync(path.join(result.dir, 'huge.txt')), false, '超限文件不能落盘');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/* ── S-104：解析阶段的上限 ─────────────────────────────── */

/** 按描述拼一份完整的 multipart 请求体。 */
function multipartBody(boundary, parts) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename !== undefined) {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name || 'file'}"; filename="${part.filename}"\r\n` +
            'Content-Type: application/octet-stream\r\n\r\n',
        ),
      );
      const data = part.data === undefined ? '' : part.data;
      chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n`));
      const value = part.value === undefined ? '' : part.value;
      chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)));
    }
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

test('S-104 分段总数在解析时就截止：第 81 段被拒，不再继续建对象', () => {
  const boundary = 'b-parts';
  // 用 filename="" 的段（浏览器「没选文件」的空 input）：它们照样占一个分段，
  // 但不算文件。改成 81 个真实文件的话会先撞上 64 个文件的闸，测不到分段上限。
  const parts = Array.from({ length: MAX_MULTIPART_PARTS + 1 }, (_, _index) => ({
    filename: '',
    data: '',
  }));
  assert.throws(
    () => parseMultipart(multipartBody(boundary, parts), boundary),
    (error) => error?.code === 'multipart_too_many_parts',
    '超出分段上限要抛错，而不是「解析完再按 64 个截断」',
  );
});

test('S-104 恰好到上限的请求可以通过：64 个文件 + 16 个字段 = 80 段', () => {
  const boundary = 'b-exact';
  const parts = [
    ...Array.from({ length: MAX_UPLOAD_FILES }, (_, index) => ({ filename: `f${index}.txt`, data: '' })),
    ...Array.from({ length: UPLOAD_LIMITS.fields }, (_, index) => ({ name: `field${index}`, value: 'v' })),
  ];
  const parsed = parseMultipart(multipartBody(boundary, parts), boundary);
  assert.equal(parsed.parts, MAX_MULTIPART_PARTS, '边界值本身不算超限');
  assert.equal(parsed.files.length, MAX_UPLOAD_FILES);
  assert.equal(parsed.fields.size, UPLOAD_LIMITS.fields);
});

test('S-104 普通字段单独计数：第 17 个字段被拒', () => {
  const boundary = 'b-fields';
  const parts = Array.from({ length: UPLOAD_LIMITS.fields + 1 }, (_, index) => ({
    name: `field${index}`,
    value: 'v',
  }));
  assert.throws(
    () => parseMultipart(multipartBody(boundary, parts), boundary),
    (error) => error?.code === 'multipart_too_many_fields',
  );
});

test('S-104 超长分段头部被拒：不必扫完整块缓冲才发现', () => {
  const boundary = 'b-head';
  const hugeName = 'a'.repeat(UPLOAD_LIMITS.headerBytes);
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${hugeName}"\r\n\r\nx\r\n--${boundary}--\r\n`,
  );
  assert.throws(
    () => parseMultipart(body, boundary),
    (error) => error?.code === 'multipart_header_too_large',
  );
});

test('S-104 超长文件名被拒', () => {
  const boundary = 'b-name';
  const body = multipartBody(boundary, [{ filename: `${'a'.repeat(256)}.txt`, data: 'x' }]);
  assert.throws(
    () => parseMultipart(body, boundary),
    (error) => error?.code === 'multipart_file_name_too_long',
  );
});

test('S-104 普通字段正文超过上限被拒', () => {
  const boundary = 'b-field';
  const body = multipartBody(boundary, [
    { name: 'cwd', value: Buffer.alloc(UPLOAD_LIMITS.fieldBytes + 1, 0x61) },
  ]);
  assert.throws(
    () => parseMultipart(body, boundary),
    (error) => error?.code === 'multipart_field_too_large',
  );
});

test('S-104 没有结束标记的请求按不完整拒绝，不把半份当成成功', () => {
  const boundary = 'b-cut';
  const full = multipartBody(boundary, [{ filename: 'a.txt', data: 'hello' }]);
  const text = full.toString('utf8');
  const cut = Buffer.from(text.slice(0, text.lastIndexOf(`--${boundary}--`)), 'utf8');
  assert.throws(
    () => parseMultipart(cut, boundary),
    (error) => error?.code === 'multipart_incomplete',
  );
});

test('S-104 恰好 64 个文件可以通过：边界值本身不算超限', () => {
  const boundary = 'b-files-exact';
  const parts = Array.from({ length: MAX_UPLOAD_FILES }, (_, index) => ({
    filename: `f${index}.txt`,
    data: '',
  }));
  const parsed = parseMultipart(multipartBody(boundary, parts), boundary);
  assert.equal(parsed.files.length, MAX_UPLOAD_FILES);
  assert.equal(parsed.parts, MAX_UPLOAD_FILES, '64 个文件就是 64 段，没有别的段');
});

test('S-104 第 65 个文件在解析阶段就被拒，且不再解析后面的段', () => {
  const boundary = 'b-files-over';
  const parts = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, index) => ({
    filename: `f${index}.txt`,
    data: '',
  }));
  const head = multipartBody(boundary, parts);
  const closing = Buffer.from(`--${boundary}--\r\n`);
  // 在 65 个文件后面再接一段「头部超长」的分段：如果实现是先把文件全收下、
  // 事后再截断，就会先撞上头部上限（multipart_header_too_large）；只有真的
  // 在第 65 个文件处停下，才会是 multipart_too_many_files。
  const padded = Buffer.concat([
    head.subarray(0, head.length - closing.length),
    Buffer.from(
      `--${boundary}\r\nX-Pad: ${'a'.repeat(UPLOAD_LIMITS.headerBytes + 64)}\r\n\r\nv\r\n--${boundary}--\r\n`,
    ),
  ]);
  assert.throws(
    () => parseMultipart(padded, boundary),
    (error) => error?.code === 'multipart_too_many_files',
    '第 65 个文件必须当场拒绝，而不是继续往下解析',
  );
});

test('S-104 提高分段上限也绕不过文件数限制', () => {
  const boundary = 'b-zero';
  const parts = Array.from({ length: MAX_UPLOAD_FILES + 5 }, (_, index) => ({
    filename: `z${index}.txt`,
    data: '',
  }));
  const body = multipartBody(boundary, parts);
  // 这里是旧用例的接续：以前把 parts 抬到 200，解析就会收下 69 个文件，
  // 再由 saveUploads 按 64 截断。文件数闸前移之后，抬 parts 也过不去。
  assert.throws(
    () => parseMultipart(body, boundary, { parts: 200 }),
    (error) => error?.code === 'multipart_too_many_files',
    'parts 抬高只放宽分段总数，不放宽文件数',
  );
});

test('S-104 第二层仍然有效：绕过解析直接交给 saveUploads 的 67 个文件按 64 落盘', async () => {
  const cwd = tempDir();
  try {
    const many = Array.from({ length: MAX_UPLOAD_FILES + 3 }, (_, index) => ({
      name: `z${index}.txt`,
      data: Buffer.from(''),
    }));
    const result = await saveUploads(many, cwd);
    assert.equal(result.files.length, MAX_UPLOAD_FILES, 'saveUploads 自己也要守住，不能只信解析层');
    assert.equal(result.skipped, 3);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/* ── S-105：超时与等待队列 ─────────────────────────────── */

/** 造一个可控的「请求」：PassThrough 当 IncomingMessage 用。 */
function makeUploadReq(body, { boundary = 'b-stream', headers = {}, hang = false } = {}) {
  const req = new PassThrough();
  // 被服务端主动 destroy 之后，测试里可能还有一次写入；吞掉免得变成未捕获异常。
  req.on('error', () => {});
  req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}`, ...headers };
  if (body) {
    if (hang) req.write(body.subarray(0, Math.min(4, body.length)));
    else req.end(body);
  }
  return req;
}

function uploadOpts(cwd, limits = {}) {
  return {
    resolveCwd: () => ({ real: cwd, root: cwd }),
    // 必须给完整的一份：readAll / acquireSlot 都直接读字段，缺项会变成 NaN 超时。
    limits: { ...UPLOAD_LIMITS, ...limits },
  };
}

test('S-105 空闲超时：发几个字节就不动，请求会自己断开', async () => {
  resetUploadSlotsForTest();
  const req = makeUploadReq(Buffer.from('x'), { hang: true });
  await assert.rejects(
    () => handleUpload(req, uploadOpts(tmpdir(), { idleMs: 30, totalMs: 5_000 })),
    (error) => error?.code === 'upload_idle_timeout',
  );
  assert.equal(uploadQueueLength(), 0, '超时后队列里不该还留着人');
});

test('S-105 绝对超时：一直在发数据也不能无限拖下去', async () => {
  resetUploadSlotsForTest();
  const req = new PassThrough();
  req.on('error', () => {});
  req.headers = { 'content-type': 'multipart/form-data; boundary=b-total' };
  // 每 10ms 挤一点：空闲计时器永远不会触发，只有绝对超时拦得住。
  const drip = setInterval(() => req.write('--b-total\r\n'), 10);
  try {
    await assert.rejects(
      () => handleUpload(req, uploadOpts(tmpdir(), { idleMs: 5_000, totalMs: 60 })),
      (error) => error?.code === 'upload_total_timeout',
    );
  } finally {
    clearInterval(drip);
    req.destroy();
  }
});

test('S-105 队列满直接拒绝，不把请求挂住', async () => {
  resetUploadSlotsForTest();
  const opts = uploadOpts(tmpdir(), {
    parallel: 1,
    waiters: 1,
    queueMs: 5_000,
    idleMs: 5_000,
    totalMs: 5_000,
  });
  const first = makeUploadReq(Buffer.from('x'), { hang: true });
  const firstDone = handleUpload(first, opts).catch((error) => error);
  const second = makeUploadReq(Buffer.from('x'), { hang: true });
  const secondDone = handleUpload(second, opts).catch((error) => error);

  const third = makeUploadReq(Buffer.from('x'), { hang: true });
  const busy = await handleUpload(third, opts).catch((error) => error);
  assert.equal(busy?.code, 'upload_busy', '1 个在跑 + 1 个在等，第三个就该 429');

  third.destroy();
  first.destroy();
  second.destroy();
  await Promise.all([firstDone, secondDone]);
});

test('S-105 排队超时：等到上限还没轮到就放弃', async () => {
  resetUploadSlotsForTest();
  const opts = uploadOpts(tmpdir(), {
    parallel: 1,
    waiters: 4,
    queueMs: 40,
    idleMs: 5_000,
    totalMs: 5_000,
  });
  const first = makeUploadReq(Buffer.from('x'), { hang: true });
  const firstDone = handleUpload(first, opts).catch((error) => error);

  const second = makeUploadReq(Buffer.from('x'), { hang: true });
  const secondError = await handleUpload(second, opts).catch((error) => error);
  assert.equal(secondError?.code, 'upload_busy');
  assert.match(secondError.message, /等待上传槽位/, '要说清是排队超时，不是队列满');

  second.destroy();
  first.destroy();
  await firstDone;
});

test('S-105 客户端断开后槽位立刻归还，紧接着的上传能成功', async () => {
  resetUploadSlotsForTest();
  const cwd = tempDir();
  const opts = uploadOpts(cwd, { parallel: 1, waiters: 1, idleMs: 5_000, totalMs: 5_000 });
  try {
    const first = makeUploadReq(Buffer.from('x'), { hang: true });
    const firstDone = handleUpload(first, opts).catch((error) => error);
    first.destroy();
    const error = await firstDone;
    assert.equal(error?.code, 'upload_aborted');

    const boundary = 'b-after-abort';
    const body = multipartBody(boundary, [{ filename: 'ok.txt', data: 'ok' }]);
    const result = await handleUpload(makeUploadReq(body, { boundary }), opts);
    assert.equal(result.files.length, 1, '槽位没归还的话这里会一直排队');
    assert.equal(readFileSync(result.files[0].path, 'utf8'), 'ok');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('S-105 超时之后再次上传不受影响', async () => {
  resetUploadSlotsForTest();
  const cwd = tempDir();
  const opts = uploadOpts(cwd, { idleMs: 25, totalMs: 5_000 });
  try {
    await assert.rejects(
      () => handleUpload(makeUploadReq(Buffer.from('x'), { hang: true }), opts),
      (error) => error?.code === 'upload_idle_timeout',
    );
    const boundary = 'b-after-timeout';
    const body = multipartBody(boundary, [{ filename: 'again.txt', data: 'again' }]);
    const result = await handleUpload(makeUploadReq(body, { boundary }), opts);
    assert.equal(result.files.length, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('S-105 Content-Length 已经超限时直接拒绝，不占槽位', async () => {
  resetUploadSlotsForTest();
  const req = makeUploadReq(null, { headers: { 'content-length': String(MAX_UPLOAD_BYTES + 1) } });
  await assert.rejects(
    () => handleUpload(req, uploadOpts(tmpdir())),
    (error) => error?.code === 'too_large',
  );
  assert.equal(uploadQueueLength(), 0);
});

/* ── S-106：落点路径加固 ───────────────────────────────── */

/** 建一个文件链接；Windows 上没有权限时返回 false，由用例自行 skip。 */
function makeFileLink(target, linkPath) {
  try {
    symlinkSync(target, linkPath, 'file');
    return true;
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false;
    throw error;
  }
}

test('S-106 不在授权根里的 cwd 一律拒绝：不再只信一次校验结果', async () => {
  const cwd = tempDir();
  const other = tempDir();
  try {
    await assert.rejects(
      () => saveUploads([{ name: 'x.txt', data: Buffer.from('x') }], cwd, { root: other }),
      (error) => error?.code === 'unsafe_upload_path',
      'saveUploads 自己也要核对归属，不能假设调用方一定校验过',
    );
    assert.equal(existsSync(path.join(cwd, '.icolink')), false, '被拒时不该先建目录');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('S-106 .icolink/uploads 被换成 junction 时整批拒绝', async (t) => {
  const cwd = tempDir();
  const outside = tempDir();
  try {
    mkdirSync(path.join(cwd, '.icolink'), { recursive: true });
    if (!makeDirLink(outside, path.join(cwd, '.icolink', 'uploads'))) {
      t.skip('当前环境不允许创建目录链接');
      return;
    }
    await assert.rejects(
      () => saveUploads([{ name: 'x.txt', data: Buffer.from('x') }], cwd),
      (error) => error?.code === 'unsafe_upload_path',
    );
    assert.equal(existsSync(path.join(outside, 'x.txt')), false, '外部目录不该出现文件');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('S-106 检查与写入之间目录被换成链接：这次上传失败并回滚', async (t) => {
  const cwd = tempDir();
  const outside = tempDir();
  try {
    let swapped = false;
    const error = await saveUploads([{ name: 'a.txt', data: Buffer.from('x') }], cwd, {
      // 这一步模拟的正是 realpath 检查之后、open 之前的那一瞬间：
      // 攻击者把运行目录换成 junction。Node 没有 openat，关不死这个窗口，
      // 要求是「能立刻发现、把刚写的文件删掉、明确失败」。
      onBeforeWrite: async (full) => {
        if (swapped) return;
        const dir = path.dirname(full);
        rmSync(dir, { recursive: true, force: true });
        if (!makeDirLink(outside, dir)) return;
        swapped = true;
      },
    }).then(
      () => null,
      (error_) => error_,
    );

    if (!swapped) {
      t.skip('当前环境不允许创建目录链接');
      return;
    }
    assert.equal(
      error?.code,
      'upload_dir_unsafe',
      '不能把「写到了外面」当成成功，也不能降级成「跳过这一条」',
    );
    assert.equal(existsSync(path.join(outside, 'a.txt')), false, '写到外面的文件要回滚');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('S-106 目标文件名已被占成链接时改序号写入，不顺着链接覆盖', async (t) => {
  const cwd = tempDir();
  const outside = tempDir();
  const victim = path.join(outside, 'victim.txt');
  try {
    writeFileSync(victim, 'ORIGINAL', 'utf8');
    let planted = false;
    const result = await saveUploads([{ name: 'a.txt', data: Buffer.from('NEW') }], cwd, {
      onBeforeWrite: async (full) => {
        if (planted) return;
        planted = makeFileLink(victim, full);
      },
    });
    if (!planted) {
      t.skip('当前环境不允许创建文件符号链接');
      return;
    }
    assert.equal(result.files.length, 1);
    assert.notEqual(result.files[0].name, 'a.txt', 'wx 撞上链接就该换序号，而不是跟过去写');
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL', '外部文件不能被改写');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('S-106 落点目录名带 32 位随机串，不可预测', async () => {
  const cwd = tempDir();
  try {
    const result = await saveUploads([{ name: 'a.txt', data: Buffer.from('x') }], cwd);
    const leaf = path.basename(result.dir);
    assert.match(leaf, /-.+-[0-9a-f]{32}$/, `目录名应为「时间戳-32 位十六进制」，实际 ${leaf}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('文件名里的双向控制字符要压平：否则 invoice\u202Etxt.exe 会显示成 invoiceexe.txt', () => {
  const name = safeFileName('invoice\u202Etxt.exe');
  assert.equal(name.includes('\u202e'), false, 'RTL override 必须被替换');
  assert.equal(safeFileName('a\u202Db.txt').includes('\u202d'), false);
  assert.equal(safeFileName('bidi\u2066x\u2069.txt').includes('\u2066'), false);
});

test('上传目录有总占用上限：到顶时拒绝并说清怎么清理，而不是删旧批次', async () => {
  const cwd = tempDir();
  try {
    const first = await saveUploads([{ name: 'a.txt', data: Buffer.from('0123456789') }], cwd);
    assert.equal(first.files.length, 1);
    // 上限设成 1 字节：第二次上传必须被拒绝，且错误里带清理提示。
    await assert.rejects(
      () => saveUploads([{ name: 'b.txt', data: Buffer.from('x') }], cwd, { uploadsBytes: 1 }),
      (error) => {
        assert.equal(error.code, 'upload_quota_exceeded');
        assert.match(error.message, /清理/);
        return true;
      },
    );
    // 旧文件不能被悄悄删掉：历史运行的材料还指向它们。
    assert.equal(existsSync(first.files[0].path), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('上传配额：已有占用要加上本批大小，不能只看上传前的目录', async () => {
  const cwd = tempDir();
  const uploads = path.join(cwd, '.icolink', 'uploads');
  try {
    mkdirSync(path.join(uploads, 'old-batch'), { recursive: true });
    writeFileSync(path.join(uploads, 'old-batch', 'old.bin'), Buffer.alloc(60));
    // 已有 60 B、本批 50 B、上限 100 B：只看旧占用（60 <= 100）会放行，
    // 传完就变成 110 B——配额等于没有。
    await assert.rejects(
      () => saveUploads([{ name: 'new.bin', data: Buffer.alloc(50) }], cwd, { uploadsBytes: 100 }),
      (error) => {
        assert.equal(error.code, 'upload_quota_exceeded');
        assert.match(error.message, /本次|正在写入/);
        return true;
      },
    );
    // 拒绝时不该留下半批文件。
    assert.equal(existsSync(path.join(uploads, 'old-batch', 'old.bin')), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('N32 不同工作区的并发上传不共享预留量', async () => {
  const a = tempDir();
  const b = tempDir();
  try {
    // 两个工作区各自 60 B，上限各 100 B。旧实现用一个全局预留，
    // 第二个工作区会看到 A 的 60 B 而误判超限。
    const settled = await Promise.allSettled([
      saveUploads([{ name: 'a.bin', data: Buffer.alloc(60) }], a, { uploadsBytes: 100 }),
      saveUploads([{ name: 'b.bin', data: Buffer.alloc(60) }], b, { uploadsBytes: 100 }),
    ]);
    assert.deepEqual(
      settled.map((item) => item.status),
      ['fulfilled', 'fulfilled'],
      '不同工作区应各自独立计算配额',
    );
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('上传配额：已有 + 本批刚好等于上限时放行，不多算', async () => {
  const cwd = tempDir();
  const uploads = path.join(cwd, '.icolink', 'uploads');
  try {
    mkdirSync(path.join(uploads, 'old-batch'), { recursive: true });
    writeFileSync(path.join(uploads, 'old-batch', 'old.bin'), Buffer.alloc(40));
    const result = await saveUploads([{ name: 'new.bin', data: Buffer.alloc(60) }], cwd, {
      uploadsBytes: 100,
    });
    assert.equal(result.files.length, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('上传配额：并发批次不能各自按同一份旧占用一起通过', async () => {
  const cwd = tempDir();
  try {
    // 上限只装得下一个 60 B 批次。没有预留时，两个请求会同时读到 0 B
    // 然后都通过；有预留时第二个必须看见第一个的占用。
    const batch = () => saveUploads([{ name: 'x.bin', data: Buffer.alloc(60) }], cwd, { uploadsBytes: 100 });
    const settled = await Promise.allSettled([batch(), batch()]);
    const ok = settled.filter((item) => item.status === 'fulfilled');
    const failed = settled.filter((item) => item.status === 'rejected');
    assert.equal(ok.length, 1, '100 B 上限只该放进一个 60 B 批次');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason?.code, 'upload_quota_exceeded');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
