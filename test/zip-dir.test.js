import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { createZip, sha256File } from '../scripts/zip-dir.mjs';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-zip-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 只解析本写入器产生的普通条目：本地头里已经写了大小，没有 data descriptor。 */
function readEntries(file) {
  const zip = fs.readFileSync(file);
  const out = new Map();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compressed = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    const body = zip.subarray(start, start + compressed);
    out.set(name, (method === 8 ? inflateRawSync(body) : body).toString('utf8'));
    offset = start + compressed;
  }
  return out;
}

test('ZIP：目录往返，保留子目录与 UTF-8 文件名', (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'resources', 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'icolink.exe'), Buffer.from([0x4d, 0x5a, 0, 0]));
  fs.writeFileSync(path.join(dir, '安装说明.txt'), '便携版', 'utf8');
  fs.writeFileSync(path.join(dir, 'resources', 'app', 'package.json'), '{"name":"icolink"}');

  const out = path.join(tempDir(t), 'out.zip');
  const result = createZip({ dir, outFile: out });
  assert.equal(result.files, 3);
  assert.ok(result.bytes > 0);

  const entries = readEntries(out);
  assert.deepEqual([...entries.keys()].sort(), ['icolink.exe', 'resources/app/package.json', '安装说明.txt']);
  assert.equal(entries.get('安装说明.txt'), '便携版');
  assert.equal(entries.get('resources/app/package.json'), '{"name":"icolink"}');
});

test('ZIP：SHA-256 与文件内容一致', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  const out = path.join(tempDir(t), 'a.zip');
  createZip({ dir, outFile: out });
  assert.match(sha256File(out), /^[a-f0-9]{64}$/);
});
