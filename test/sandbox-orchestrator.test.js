/* 沙箱在编排层的接线（A-407）。
 *
 * 盯三件事：
 *   1. 设置里要求隔离但本机没有机制 → **start() 直接拒绝**，不留一条假装跑过的记录；
 *   2. 策略生效 → 计划传给执行器，且只读目录里带上工作区根与 .git；
 *   3. 完全访问 → 绕过沙箱，但结论里写明「未隔离」，不能让人以为两层都开了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-sbx-orch-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能没落盘 */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 可能没建 */
    }
  });
  return new Store(file);
}

const HARNESS = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };

function fakeConfig(roots, settings = {}) {
  return {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      ...settings,
    },
    findHarness: (id) => (id === HARNESS.id ? HARNESS : null),
    runtimeSecrets: () => ({}),
  };
}

const OK_STEP = {
  state: 'COMPLETED',
  reason: 'ok',
  output: '好了',
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: true,
};

async function waitRun(store, id) {
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('A-407 设置要求隔离但本机没有机制：start() 直接 409，且不创建可续跑的计划', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(roots, { sandbox: { mode: 'required' } }),
    board: null,
    // 确定性模拟「本机没有机制」，不依赖跑测试的机器装没装 bwrap。
    sandboxProbe: () => ({
      platform: 'test',
      best: '',
      levels: [],
      note: '本机没有可用机制',
      mechanisms: [],
    }),
    execute: async () => OK_STEP,
  });

  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: 'x',
        harnessIds: ['a'],
        mode: 'broadcast',
        cwd: roots[0],
      }),
    (error) => error.status === 409 && error.code === 'sandbox_unavailable',
  );
  const [run] = store.list(5);
  assert.ok(run, '应当留下一条失败记录，而不是什么都没有');
  assert.equal(store.get(run.id).state, 'FAILED');
  assert.equal(orchestrator.sandboxPlans.size, 0, '被拒绝的运行不该残留沙箱计划');
});

test('A-407 策略生效：计划传给执行器，只读目录含工作区根与 .git', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(roots, { sandbox: { mode: 'required', allowNetwork: false } }),
    board: null,
    sandboxProbe: () => ({
      platform: 'test',
      best: 'bwrap',
      levels: ['filesystem', 'network', 'process'],
      note: '',
      mechanisms: [],
    }),
    execute: async (options) => {
      seen.push(options.sandbox);
      return OK_STEP;
    },
  });

  const started = await orchestrator.start({
    prompt: 'x',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd: roots[0],
  });
  await waitRun(store, started.id);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].policy.mode, 'enforced');
  assert.equal(seen[0].policy.mechanism, 'bwrap');
  assert.equal(seen[0].policy.allowNetwork, false);
  assert.ok(seen[0].readOnlyRoots.includes(roots[0]), '工作区根要只读挂进去');
  // cwd 会被规范化（macOS 的 /var → /private/var、Windows 的 8.3 短路径），
  // 所以这里比 realpath 而不是字符串直等：直等会在 CI 上假红。
  const gitRoot = seen[0].readOnlyRoots.find((item) => item.endsWith(`${path.sep}.git`));
  assert.ok(gitRoot, '.git 也要只读挂进去');
  assert.equal(
    fs.realpathSync.native(path.dirname(gitRoot)),
    fs.realpathSync.native(roots[0]),
    '.git 应当挂在本次运行的工作目录下',
  );
  assert.equal(orchestrator.sandboxPlans.size, 0, '运行结束后计划要释放');
});

test('A-407 完全访问绕过沙箱，但结论写明「未隔离」', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(roots, {
      sandbox: { mode: 'required' },
      allowFullAccess: true,
    }),
    board: null,
    // 即使本机有机制，完全访问也不该套沙箱。
    sandboxProbe: () => ({
      platform: 'test',
      best: 'bwrap',
      levels: ['filesystem'],
      note: '',
      mechanisms: [],
    }),
    execute: async (options) => {
      seen.push(options.sandbox);
      return OK_STEP;
    },
  });

  const started = await orchestrator.start({
    prompt: 'x',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd: roots[0],
    // 完全访问是单次申请：设置里允许 + 本次显式确认，两件缺一不可。
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  await waitRun(store, started.id);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].policy.mode, 'off');
  assert.match(seen[0].policy.reason, /完全访问/);
  assert.match(seen[0].policy.reason, /未隔离/);
});
