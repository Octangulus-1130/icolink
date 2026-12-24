/* 沙箱端到端（A-407）：走完整 executeHarness → spawn 路径，用真机制跑。
 *
 * 与 sandbox-boundary.test.js 的区别：那条直接调 `buildSandboxLaunch` + spawn，
 * 验证的是参数构造；这条从 `executeHarness` 进去，验证的是**执行层接线**——
 * 策略结算、命令替换、只读挂载、结果记录全都在同一条链路上。
 *
 * 本机（Windows）没有机制 → 两条都 skip。ubuntu（bwrap）与 macOS（sandbox-exec）
 * 的 CI 作业才是这条要求的证据。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { executeHarness } from '../src/runner.js';
import { probeSandbox } from '../src/sandbox/probe.js';
import { resolveSandboxPolicy } from '../src/sandbox/policy.js';

const probe = probeSandbox();
const OUTSIDE = path.join(path.sep === '\\' ? 'C:\\' : '/usr', 'icolink-e2e-should-not-exist');

function makeCwd(t) {
  // 放在 home 下而不是 os.tmpdir()：Linux 上 bwrap 会把 /tmp 挂成 tmpfs，
  // cwd 在 /tmp 里会让「绑定工作目录」变成绑定一块空 tmpfs，测出来的不可信。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function fakeHarness(script) {
  return {
    id: 'fake',
    name: '假 Harness',
    command: process.execPath,
    promptTransport: 'stdin',
    streamFormat: 'plain',
    args: ['-e', script],
  };
}

function requiredPolicy() {
  return resolveSandboxPolicy({
    requested: { mode: 'required', allowNetwork: false },
    probe,
  });
}

test('A-407 端到端：required 策略下工作目录内可写', async (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const policy = requiredPolicy();
  assert.equal(policy.ok, true);
  assert.equal(policy.mode, 'enforced');

  const dir = makeCwd(t);
  const result = await executeHarness({
    harness: fakeHarness("require('fs').writeFileSync('inside.txt','ok'); console.log('WROTE')"),
    prompt: 'hi',
    cwd: dir,
    sandbox: { policy, readOnlyRoots: [dir] },
  });

  assert.equal(result.state, 'COMPLETED', `沙箱内应当能写工作目录：${result.error || ''}`);
  assert.match(result.output, /WROTE/);
  assert.equal(result.sandbox.mode, 'enforced');
  assert.equal(result.sandbox.mechanism, probe.best);
  assert.equal(fs.readFileSync(path.join(dir, 'inside.txt'), 'utf8'), 'ok');
});

test('A-407 端到端：required 策略下工作目录之外写不了', async (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const dir = makeCwd(t);
  const result = await executeHarness({
    harness: fakeHarness(
      `const fs=require('fs');try{fs.writeFileSync(${JSON.stringify(OUTSIDE)},'x');console.log('WROTE')}catch(error){console.log('DENIED:'+error.code)}`,
    ),
    prompt: 'hi',
    cwd: dir,
    sandbox: { policy: requiredPolicy(), readOnlyRoots: [dir] },
  });

  assert.equal(result.state, 'COMPLETED', `脚本本身应当跑通：${result.error || ''}`);
  assert.match(result.output, /DENIED/, `工作目录外的写入必须被拒绝，实际输出：${result.output}`);
  assert.equal(fs.existsSync(OUTSIDE), false, '工作目录外不该真的出现文件');
});
