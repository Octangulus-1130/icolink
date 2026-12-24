/* 资源上限的端到端验证（A-407）。
 *
 * 前面的单测只证明「参数拼对了、调度语义对」。这条要证明**限制真的生效**：
 * 把子进程放进 systemd scope，给它 64 MB 上限，再去申请 512 MB——进程必须被
 * 杀掉，而不是安静地跑完。
 *
 * 只有「Linux + 能真的建 cgroup scope」的机器才跑这条。本机（Windows）与没有
 * 用户级 systemd 的容器会 skip——skip 不是通过，CI 的 ubuntu 作业若具备条件
 * 才是证据来源。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { executeHarness } from '../src/runner.js';
import { probeLimitRuntime } from '../src/sandbox/limits.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-lim-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function memoryHarness() {
  return {
    id: 'fake',
    name: '假 Harness',
    command: process.execPath,
    promptTransport: 'stdin',
    streamFormat: 'plain',
    // 申请 512 MB 并打印成功标记：限额生效时这行永远不会出现。
    args: ['-e', "const buf=Buffer.alloc(512*1024*1024, 1); console.log('ALLOCATED', buf.length)"],
  };
}

test('A-407 资源上限端到端：超用内存的进程会被真正限制', async (t) => {
  const runtime = await probeLimitRuntime();
  if (!runtime.runtime) {
    t.skip(`本机无法建立 cgroup scope：${runtime.note}`);
    return;
  }
  const dir = tempDir(t);

  // 对照组：不设上限时同样的脚本应当跑完——排除「本来就会失败」的可能。
  const control = await executeHarness({
    harness: memoryHarness(),
    prompt: 'hi',
    cwd: dir,
    timeoutMs: 30_000,
  });
  assert.equal(control.state, 'COMPLETED', `对照组应当跑通：${control.error || ''}`);
  assert.match(control.output, /ALLOCATED/);

  // 实验组：64 MB 上限。进程要么被 cgroup 杀掉、要么分配失败退出，总之不能报完成。
  const limited = await executeHarness({
    harness: memoryHarness(),
    prompt: 'hi',
    cwd: dir,
    timeoutMs: 30_000,
    limitsPolicy: {
      ok: true,
      mode: 'enforced',
      backend: 'systemd-run',
      scope: runtime.scope || 'user',
      limits: { memoryMb: 64, tasks: 0, cpuPercent: 0 },
      reason: '',
    },
  });
  assert.notEqual(
    limited.state,
    'COMPLETED',
    `512 MB 的申请不该在 64 MB 限额下完成（输出：${limited.output}）`,
  );
  assert.equal(/ALLOCATED/.test(limited.output), false, '限额生效时不该打印分配成功');
  assert.equal(limited.limits?.mode, 'enforced');
});
