import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanupSimpleDir } from '../src/drafts/service.js';

function tempBase(t, prefix = 'icolink-cleanup-test-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

test('cleanupSimpleDir：临时根经由符号链接/接合点别名时仍按真实路径清理', (t) => {
  const base = tempBase(t);
  const aliasParent = tempBase(t, 'icolink-cleanup-alias-');
  const dir = path.join(base, 'icolink-simple-alias1');
  fs.mkdirSync(dir);
  const alias = path.join(aliasParent, 'tmp-alias');
  try {
    fs.symlinkSync(base, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`当前环境不能创建目录链接：${error.code || error.message}`);
    return;
  }
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  t.after(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.TMPDIR = alias;
  process.env.TMP = alias;
  process.env.TEMP = alias;
  assert.equal(
    path.resolve(os.tmpdir()).toLowerCase(),
    path.resolve(alias).toLowerCase(),
    '模拟临时根别名（macOS /var vs /private/var、Windows 短路径 vs 长路径）',
  );
  cleanupSimpleDir(dir);
  assert.equal(fs.existsSync(dir), false, '别名临时根下的隔离目录必须被清理');
});

test('cleanupSimpleDir：拒绝清理非隔离命名或临时目录之外的目录', (t) => {
  const base = tempBase(t);
  const normal = path.join(base, 'not-simple-dir');
  fs.mkdirSync(normal);
  cleanupSimpleDir(normal);
  assert.equal(fs.existsSync(normal), true);
  cleanupSimpleDir(base);
  assert.equal(fs.existsSync(base), true);
});
