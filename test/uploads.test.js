/* 上传的回归测试：这一层是唯一「外部字符串直接参与路径拼接」的地方，
 * 也是唯一「外部内容直接写盘」的地方，所以每条拒绝都必须有测试盯着。
 *
 * 特别要防的是「看起来成功了、其实写到了别处」——那种失败不会报错，
 * 只会在某天发现工作目录里多了一个不该存在的文件。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { safeFileName, parseMultipart, saveUploads, MAX_UPLOAD_FILES } from '../src/uploads.js';

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), 'icolink-upload-'));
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
    const result = await saveUploads([
      { name: 'same.txt', data: Buffer.from('one') },
      { name: 'same.txt', data: Buffer.from('two') },
    ], cwd);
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
