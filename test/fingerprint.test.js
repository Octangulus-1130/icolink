/**
 * 内容指纹与漂移检测。
 *
 * 这组测试守的是本次真正的故障面：源码改了、安装目录没跟着改，而界面不会
 * 报错。契约只有两条——「内容不同必须能被发现」和「内容相同不得误报」。
 * 中间那些用例（顺序、指纹文件自身、APP_FILES 之外）都是为了让这两条在真实
 * 文件系统上成立，而不是靠调用方小心翼翼地配合。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APP_FILES,
  FINGERPRINT_FILE,
  computeAppFingerprint,
  describeDrift,
  hashApp,
  listAppFiles,
} from '../scripts/app-fingerprint.mjs';

function tempDir(t, prefix = 'icolink-fp-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 按 `{ 'src/a.js': '内容' }` 摆出一个 app 根。 */
function makeApp(t, files = {}) {
  const dir = tempDir(t);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** 复制一份并盖上指纹，模拟 `npm run package` 装出来的样子。 */
function installFrom(t, source) {
  const dir = tempDir(t, 'icolink-installed-');
  cpSync(source, dir, { recursive: true });
  writeFileSync(path.join(dir, FINGERPRINT_FILE), `${computeAppFingerprint(source)}\n`);
  return dir;
}

const SAMPLE = {
  'package.json': '{"name":"icolink"}\n',
  'src/registry.js': 'export const a = 1;\n',
  'public/index.html': '<html></html>\n',
};

/* ── 指纹本身 ───────────────────────────────────────────── */

test('同样的内容算出同样的指纹', (t) => {
  const one = makeApp(t, SAMPLE);
  const two = makeApp(t, SAMPLE);
  assert.equal(computeAppFingerprint(one), computeAppFingerprint(two));
});

test('只改一个字节，指纹就必须变', (t) => {
  const dir = makeApp(t, SAMPLE);
  const before = computeAppFingerprint(dir);
  writeFileSync(path.join(dir, 'src', 'registry.js'), 'export const a = 2;\n');
  assert.notEqual(computeAppFingerprint(dir), before);
});

test('新增文件会改变指纹', (t) => {
  const dir = makeApp(t, SAMPLE);
  const before = computeAppFingerprint(dir);
  writeFileSync(path.join(dir, 'src', 'models.js'), 'export const b = 1;\n');
  assert.notEqual(computeAppFingerprint(dir), before);
});

test('删除文件会改变指纹', (t) => {
  const dir = makeApp(t, SAMPLE);
  const before = computeAppFingerprint(dir);
  unlinkSync(path.join(dir, 'public', 'index.html'));
  assert.notEqual(computeAppFingerprint(dir), before);
});

test('文件创建顺序不影响指纹', (t) => {
  const forward = makeApp(t, SAMPLE);
  // 同样的内容，反序写入。
  const backward = makeApp(t);
  for (const key of Object.keys(SAMPLE).reverse()) {
    const full = path.join(backward, ...key.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, SAMPLE[key]);
  }
  assert.equal(computeAppFingerprint(forward), computeAppFingerprint(backward));
});

test('指纹文件自己不算内容：写入它不会改变下一次的指纹', (t) => {
  const dir = makeApp(t, SAMPLE);
  const before = computeAppFingerprint(dir);
  writeFileSync(path.join(dir, FINGERPRINT_FILE), `${'0'.repeat(64)}\n`);
  assert.equal(computeAppFingerprint(dir), before);
});

test('APP_FILES 之外的目录不参与：工作区里的其它文件不该引起漂移', (t) => {
  const dir = makeApp(t, SAMPLE);
  const before = computeAppFingerprint(dir);
  mkdirSync(path.join(dir, 'test'), { recursive: true });
  writeFileSync(path.join(dir, 'test', 'junk.test.js'), '// 不属于 app\n');
  mkdirSync(path.join(dir, '.icolink'), { recursive: true });
  writeFileSync(path.join(dir, '.icolink', 'config.json'), '{}\n');
  assert.equal(computeAppFingerprint(dir), before);
});

test('清单只收 APP_FILES 里的条目，且按码点排序', (t) => {
  const dir = makeApp(t, { ...SAMPLE, 'bin/icolink.js': '#!/usr/bin/env node\n' });
  const files = listAppFiles(dir);
  assert.deepEqual(files, ['bin/icolink.js', 'package.json', 'public/index.html', 'src/registry.js']);
  assert.equal(APP_FILES.includes('src'), true);
});

/* ── 漂移判断 ───────────────────────────────────────────── */

test('没有指纹的旧安装：判为无从证明，而不是「一致」', (t) => {
  const source = makeApp(t, SAMPLE);
  const installed = makeApp(t, SAMPLE);
  const drift = describeDrift(source, installed);
  assert.equal(drift.ok, false);
  assert.equal(drift.reason, 'no-fingerprint');
  assert.equal(drift.installed, null);
});

test('内容一致时报 ok，且明细全空', (t) => {
  const source = makeApp(t, SAMPLE);
  const installed = installFrom(t, source);
  const drift = describeDrift(source, installed);
  assert.equal(drift.ok, true);
  assert.equal(drift.reason, 'in-sync');
  assert.deepEqual(drift.changed, []);
  assert.deepEqual(drift.missing, []);
  assert.deepEqual(drift.extra, []);
});

test('源码改过就报 drift，并精确指出是哪个文件', (t) => {
  const source = makeApp(t, SAMPLE);
  const installed = installFrom(t, source);

  // 装完之后源码又改了——这正是「忘了重新打包」的样子。
  writeFileSync(path.join(source, 'src', 'registry.js'), 'export const a = 99;\n');

  const drift = describeDrift(source, installed);
  assert.equal(drift.ok, false);
  assert.equal(drift.reason, 'drift');
  assert.deepEqual(drift.changed, ['src/registry.js']);
  assert.deepEqual(drift.missing, []);
  assert.deepEqual(drift.extra, []);
});

test('源码新增文件时报缺失', (t) => {
  const source = makeApp(t, SAMPLE);
  const installed = installFrom(t, source);
  writeFileSync(path.join(source, 'src', 'uploads.js'), 'export const up = 1;\n');

  const drift = describeDrift(source, installed);
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missing, ['src/uploads.js']);
});

test('安装目录里多出来的文件也会报出来', (t) => {
  const source = makeApp(t, SAMPLE);
  const installed = installFrom(t, source);
  writeFileSync(path.join(installed, 'src', 'stale.js'), '// 上一版残留\n');

  const drift = describeDrift(source, installed);
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.extra, ['src/stale.js']);
});

test('每份源码的指纹互不相同，不会因为同名前缀撞上', (t) => {
  const one = makeApp(t, { 'package.json': '{"a":1}\n' });
  const two = makeApp(t, { 'package.json': '{"a":2}\n' });
  assert.notEqual(hashApp(one).digest, hashApp(two).digest);
});
