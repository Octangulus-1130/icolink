import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { upsertSum } from '../scripts/release-sums.mjs';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-sums-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sha(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('摘要清单：两个资产共存，同一文件重算不重复', (t) => {
  const dir = tempDir(t);
  const a = path.join(dir, 'a.zip');
  const b = path.join(dir, 'b.exe');
  const sums = path.join(dir, 'SHA256SUMS.txt');
  fs.writeFileSync(a, 'aaa');
  fs.writeFileSync(b, 'bbb');

  upsertSum(sums, a);
  upsertSum(sums, b);
  let lines = fs.readFileSync(sums, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], new RegExp(`^${sha(a)}  a\\.zip$`));
  assert.match(lines[1], new RegExp(`^${sha(b)}  b\\.exe$`));

  fs.writeFileSync(a, 'changed');
  upsertSum(sums, a);
  lines = fs.readFileSync(sums, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], new RegExp(`^${sha(a)}  a\\.zip$`));
});
