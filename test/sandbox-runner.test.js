/* 沙箱接进 spawn 之后的行为（A-407）。
 *
 * 这一层不测「bwrap 参数对不对」（那在 sandbox.test.js / CI 真机边界里），
 * 只测三件调度语义：
 *   1. 策略要求隔离但本机做不到 → **不 spawn**，直接失败；
 *   2. 策略生效 → 用沙箱命令替换原命令，并把只读目录带进去；
 *   3. 未要求隔离（含完全访问绕过）→ 照常跑，但结果里写明「未隔离」及原因。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { executeHarness } from '../src/runner.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-sbx-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 假 Harness：真跑起来就会写一个标记文件，用来证明「到底有没有起进程」。 */
function markerHarness(marker) {
  return {
    id: 'fake',
    name: '假 Harness',
    command: process.execPath,
    promptTransport: 'stdin',
    streamFormat: 'plain',
    args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); console.log('RAN')`],
  };
}

test('A-407 要求隔离却不可用：一个进程都不起', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    sandbox: { policy: { ok: false, mode: 'off', mechanism: '', reason: '本机没有可用机制' } },
  });

  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'sandbox_unavailable');
  assert.match(result.error, /没有可用机制/);
  assert.equal(fs.existsSync(marker), false, '策略拒绝时绝不能真的把进程拉起来');
});

test('A-407 策略生效：用沙箱命令替换原命令，并带上只读目录', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  let captured = null;
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    sandbox: {
      policy: {
        ok: true,
        mode: 'enforced',
        mechanism: 'bwrap',
        allowNetwork: false,
        reason: '使用 bwrap 隔离',
      },
      readOnlyRoots: [dir, path.join(dir, '.git')],
    },
    sandboxBuild: (options) => {
      captured = options;
      // 用一个必然成功的小脚本代替「沙箱里的 CLI」，证明替换后的命令确实被执行。
      return {
        command: process.execPath,
        args: ['-e', "console.log('SANDBOXED')"],
        mechanism: 'bwrap',
        writableRoots: [dir],
      };
    },
  });

  assert.equal(result.state, 'COMPLETED');
  assert.match(result.output, /SANDBOXED/);
  assert.equal(result.sandbox.mode, 'enforced');
  assert.equal(result.sandbox.mechanism, 'bwrap');
  assert.equal(result.sandbox.allowNetwork, false);
  assert.deepEqual(result.sandbox.writableRoots, [dir]);

  assert.ok(captured, '构造器必须被调用');
  assert.equal(captured.allowNetwork, false);
  // 工具目录 + 调用方给的工作区根 / .git 都要进只读列表。
  assert.ok(captured.readOnlyRoots.includes(path.dirname(process.execPath)), '要带上工具自己的安装目录');
  assert.ok(captured.readOnlyRoots.includes(dir));
  assert.ok(captured.readOnlyRoots.includes(path.join(dir, '.git')));
});

test('A-407 探测到了机制却构造不出参数：同样不 spawn，不退回裸跑', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    sandbox: {
      policy: {
        ok: true,
        mode: 'enforced',
        mechanism: 'firejail',
        allowNetwork: true,
        reason: '',
      },
    },
    sandboxBuild: () => null,
  });

  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'sandbox_unavailable');
  assert.match(result.error, /firejail/);
  assert.equal(fs.existsSync(marker), false);
});

test('A-407 未要求隔离（含完全访问绕过）：照常跑，但结果写明未隔离的原因', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    sandbox: {
      policy: {
        ok: true,
        mode: 'off',
        mechanism: '',
        allowNetwork: true,
        reason: '完全访问：本次不套沙箱（未隔离）',
      },
    },
  });

  assert.equal(result.state, 'COMPLETED');
  assert.equal(fs.existsSync(marker), true, '未要求隔离时应当照常执行');
  assert.equal(result.sandbox.mode, 'off');
  assert.match(result.sandbox.reason, /完全访问/);
});

test('A-407 完全不传 sandbox：保持旧行为，且明确记录「未要求沙箱」', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.sandbox.mode, 'off');
  assert.match(result.sandbox.reason, /未要求沙箱/);
});
