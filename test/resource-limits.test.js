/* 资源上限（A-407 的另一半）：内存 / 进程数 / CPU。
 *
 * 分三层测，和沙箱同一套思路：
 * 1. 能力层：归一化、探测、参数构造（任何平台都能跑）；
 * 2. 执行层：要求上限却不可用时**不 spawn**；生效时把命令包进 systemd-run；
 * 3. 编排层：设置在 start() 结算，做不到就 409。
 *
 * 本机是 Windows，systemd-run 一定不存在，所以真实执行只在 Linux 上可能发生；
 * 这里通过注入把两条分支都确定性覆盖。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  buildLimitedCommand,
  describeResourceLimits,
  detectLimitBackend,
  limitsRequested,
  normalizeResourceLimits,
  resolveLimitsPolicy,
} from '../src/sandbox/limits.js';
import { executeHarness } from '../src/runner.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

function tempDir(t, prefix = 'icolink-lim-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const OK_DETECTION = {
  available: true, command: '/usr/bin/systemd-run', backend: 'systemd-run', note: '',
};
const NONE_DETECTION = {
  available: false, command: '', backend: '', note: '没有 systemd-run',
};

test('A-407 资源上限：归一化会夹紧，0 表示不限', () => {
  assert.deepEqual(normalizeResourceLimits({}), { memoryMb: 0, tasks: 0, cpuPercent: 0 });
  assert.equal(limitsRequested({}), false);
  assert.deepEqual(
    normalizeResourceLimits({ memoryMb: 512, tasks: 32, cpuPercent: 150 }),
    { memoryMb: 512, tasks: 32, cpuPercent: 150 },
  );
  // 负数与非法值都回落到 0；超上限被夹到边界。
  assert.deepEqual(
    normalizeResourceLimits({ memoryMb: -1, tasks: 'x', cpuPercent: 99999 }),
    { memoryMb: 0, tasks: 0, cpuPercent: 400 },
  );
});

test('A-407 资源上限：探测按平台给结论，没有后端时说明原因', () => {
  const linux = detectLimitBackend({ platform: 'linux', pathValue: '/usr/bin', exists: () => true });
  assert.equal(linux.available, true);
  assert.equal(linux.backend, 'systemd-run');

  const none = detectLimitBackend({ platform: 'linux', pathValue: '/usr/bin', exists: () => false });
  assert.equal(none.available, false);
  assert.match(none.note, /systemd-run/);

  const win = detectLimitBackend({ platform: 'win32', pathValue: 'C:\\Windows', exists: () => false });
  assert.equal(win.available, false);
  assert.match(win.note, /Job Object/);
});

test('A-407 资源上限：参数构造把三项限制拼成 -p，并原样承接命令', () => {
  const built = buildLimitedCommand({
    command: 'bwrap',
    args: ['--die-with-parent', '--', 'claude'],
    limits: { memoryMb: 512, tasks: 64, cpuPercent: 150 },
  });
  assert.ok(built);
  assert.equal(built.command, 'systemd-run');
  // 用 service（--wait --pipe）而不是 scope：cgroup 在 exec 之前就建好。
  assert.deepEqual(built.args.slice(0, 4), ['--user', '--quiet', '--wait', '--pipe']);
  assert.ok(built.args.includes('MemoryMax=512M'));
  assert.ok(built.args.includes('TasksMax=64'));
  assert.ok(built.args.includes('CPUQuota=150%'));
  // 第一个 `--` 是 systemd-run 的分隔符；原命令参数里也可能带 `--`，不能取最后一个。
  const at = built.args.indexOf('--');
  assert.deepEqual(built.args.slice(at + 1), ['bwrap', '--die-with-parent', '--', 'claude']);
});

test('A-407 资源上限：没要求或未知后端时不构造（调用方按不支持处理）', () => {
  assert.equal(buildLimitedCommand({ command: 'x', args: [], limits: {} }), null);
  assert.equal(buildLimitedCommand({ command: 'x', args: [], limits: { memoryMb: 1 }, backend: 'nope' }), null);
});

test('A-407 资源上限：运行时探测要做真实自检，不认「只是有二进制」', async () => {
  const { probeLimitRuntime } = await import('../src/sandbox/limits.js');
  const baseOptions = {
    platform: 'linux',
    pathValue: '/usr/bin',
    exists: () => true,
    nodePath: '/usr/bin/node',
  };
  // 1) 对照组成功、限额组失败 → 真的能限制。
  const enforced = await probeLimitRuntime({
    ...baseOptions,
    spawnImpl: (command, args) => (args.includes('MemoryMax=64M')
      ? { status: null, signal: 'SIGKILL', stdout: '' }
      : { status: 0, stdout: 'ALLOCATED 268435456' }),
  });
  assert.equal(enforced.runtime, true);
  assert.equal(enforced.scope, 'user');

  // 2) 限额组照样成功 → 限制没生效，必须报不可用（GitHub runner 的真实情况）。
  const ignored = await probeLimitRuntime({
    ...baseOptions,
    spawnImpl: () => ({ status: 0, stdout: 'ALLOCATED 268435456' }),
  });
  assert.equal(ignored.runtime, false);
  assert.match(ignored.note, /不生效|memory 控制器/);

  // 3) 用户级跑不起来、系统级可以 → 用系统级。
  const system = await probeLimitRuntime({
    ...baseOptions,
    spawnImpl: (command, args) => {
      const isUser = args.includes('--user');
      if (!args.includes('MemoryMax=64M')) {
        return isUser ? { status: 1, stdout: '' } : { status: 0, stdout: 'ALLOCATED 1' };
      }
      return isUser ? { status: 1, stdout: '' } : { status: 2, stdout: '' };
    },
  });
  assert.equal(system.runtime, true);
  assert.equal(system.scope, 'system');
});

test('A-407 资源上限：要求但不可用时拒绝；可用时进入 enforced', () => {
  const denied = resolveLimitsPolicy({ requested: { memoryMb: 256 }, probe: NONE_DETECTION });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /无法提供/);

  const enforced = resolveLimitsPolicy({ requested: { memoryMb: 256 }, probe: OK_DETECTION });
  assert.equal(enforced.ok, true);
  assert.equal(enforced.mode, 'enforced');
  assert.equal(enforced.backend, 'systemd-run');

  const off = resolveLimitsPolicy({ requested: {}, probe: NONE_DETECTION });
  assert.equal(off.mode, 'off');
  assert.equal(describeResourceLimits({ memoryMb: 512, cpuPercent: 50 }), '内存 512 MB · CPU 50%');
});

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

test('A-407 资源上限：要求上限却不可用时一个进程都不起', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    limitsPolicy: resolveLimitsPolicy({ requested: { memoryMb: 128 }, probe: NONE_DETECTION }),
  });
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'resource_limits_unavailable');
  assert.equal(fs.existsSync(marker), false);
});

test('A-407 资源上限：生效时用包装后的命令启动，并记录限制数值', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'ran.txt');
  const result = await executeHarness({
    harness: markerHarness(marker),
    prompt: 'hi',
    cwd: dir,
    limitsPolicy: resolveLimitsPolicy({ requested: { memoryMb: 128, tasks: 8 }, probe: OK_DETECTION }),
    // 注入：真实 systemd-run 会去要 cgroup 权限，这里只验证「命令被换掉了」。
    limitsBuild: () => ({
      command: process.execPath,
      args: ['-e', `console.log('LIMITED'); require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      backend: 'systemd-run',
      limits: { memoryMb: 128, tasks: 8, cpuPercent: 0 },
    }),
  });
  assert.equal(result.state, 'COMPLETED', result.error || '');
  assert.equal(result.limits.mode, 'enforced');
  assert.equal(result.limits.limits.memoryMb, 128);
  assert.equal(result.limits.limits.tasks, 8);
  assert.equal(fs.existsSync(marker), true, '包装后的命令要真的被执行');
});

test('A-407 编排层：设置要求上限且后端可用时，计划传给执行器', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-lim-orch-${randomUUID()}.json`));
  t.after(() => {
    try { fs.unlinkSync(store.file || ''); } catch { /* 忽略 */ }
  });
  const seen = [];
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir], resourceLimits: { memoryMb: 256 } },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    limitsProbe: () => OK_DETECTION,
    execute: async (options) => {
      seen.push(options.limitsPolicy);
      return {
        state: 'COMPLETED', reason: 'ok', output: '好了', exitCode: 0,
        durationMs: 3, error: '', truncated: false, stdinMode: true,
      };
    },
  });
  const started = await orchestrator.start({
    prompt: 'x', harnessIds: ['a'], mode: 'broadcast', cwd: dir,
  });
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mode, 'enforced');
  assert.equal(seen[0].limits.memoryMb, 256);
});

test('A-407 编排层：要求上限但本机不支持时 start() 直接 409', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-lim-orch2-${randomUUID()}.json`));
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    limitsProbe: () => NONE_DETECTION,
    execute: async () => {
      throw new Error('不该真的执行');
    },
  });
  await assert.rejects(
    () => orchestrator.start({
      prompt: 'x', harnessIds: ['a'], mode: 'broadcast', cwd: dir, resourceLimits: { memoryMb: 256 },
    }),
    (error) => error.status === 409 && error.code === 'resource_limits_unavailable',
  );
});
