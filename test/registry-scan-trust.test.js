/* 探测环境隔离与扫描来源 containment 的回归测试。
 *
 * 从 test/registry.test.js 拆出（避免后者超过 lint 的行数上限）：钉住两件事——
 * 1. 探测子进程（--version / --help / 读模型清单）只继承白名单环境变量，不能
 *    把父进程里的 API Key / 令牌交给扫描命中的程序；
 * 2. 扫描候选根里的 versions 链接不参与版本化布局，入口不能被带出扫描根。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PRESETS, clearDetectCache, inspectHarnessAsync, probeVersion } from '../src/registry.js';

test('探测子进程只继承白名单环境变量，不把父进程里的 API Key / 令牌交出去', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-probeenv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const script = path.join(dir, 'probe-env.js');
  writeFileSync(
    script,
    "console.log(process.env.ICOLINK_PROBE_SECRET ? 'leaked' : 'probe-env 1.2.3');\n",
    'utf8',
  );
  const prevSecret = process.env.ICOLINK_PROBE_SECRET;
  process.env.ICOLINK_PROBE_SECRET = 'sk-sentinel-should-not-leak';
  try {
    const result = probeVersion(process.execPath, { args: [script] });
    assert.equal(result.ok, true);
    assert.equal(result.version, 'probe-env 1.2.3', '探测子进程不应拿到父进程的 API Key 类变量');
  } finally {
    if (prevSecret === undefined) delete process.env.ICOLINK_PROBE_SECRET;
    else process.env.ICOLINK_PROBE_SECRET = prevSecret;
  }
});

test('扫描根里的 versions 链接不参与版本化布局（不能把入口带出扫描根）', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-scanverlink-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-scanverlink-out-'));
  t.after(() => {
    clearDetectCache();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  clearDetectCache();
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const versionDir = path.join(outside, '9.9.9');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "console.log('workbuddy 9.9.9');\n", 'utf8');
  const appDir = path.join(root, 'WorkBuddy');
  mkdirSync(appDir, { recursive: true });
  try {
    symlinkSync(outside, path.join(appDir, 'versions'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const cloned = { ...wb, installRoots: [], baseCommand: wb.command, baseArgs: wb.args };
  const result = await inspectHarnessAsync(cloned, { secrets: {}, scanRoots: [root] });
  assert.equal(result.detected, false, 'versions 是链接时不应按版本化布局命中');
  assert.notEqual(result.resolvedEntry, entry);
});
