/**
 * P1-2：跨进程取消的本地显式通道。
 *
 * 安全边界：
 * - 只在数据目录下的 cancel/ 读写，runId / pid 严格白名单，拒绝链接与超限文件；
 * - 请求方必须读取持有进程登记的 owner 通道令牌，标记内容与持有进程不匹配/过期一律 fail-closed；
 * - 持有进程只处理自己拥有的活动 run，处理一次即消费标记。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCancelChannel } from '../src/cancel-channel.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { HttpError } from '../src/security.js';
import { startServer } from '../src/server.js';

const TEMP_DIRS = [];
function tempDir(prefix = 'icolink-cancel-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

const RUN_ID = 'run_cancel0001';

test('P1-2 取消通道：登记持有进程并写入/消费一次取消标记', (t) => {
  const dataDir = tempDir();
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const owner = createCancelChannel({
    dataDir,
    pid: 424242,
    token: 'a'.repeat(48),
    now: () => now,
  });
  t.after(() => owner.disposeOwnerFile());
  owner.registerOwner();
  const ownerFile = path.join(dataDir, 'cancel', 'owner-424242.json');
  assert.equal(fs.existsSync(ownerFile), true);

  const requester = createCancelChannel({ dataDir, pid: 424243, now: () => now });
  const requested = requester.requestCancel({ runId: RUN_ID, ownerPid: 424242 });
  assert.equal(requested.ok, true);
  const marker = path.join(dataDir, 'cancel', `req-${RUN_ID}.json`);
  assert.equal(fs.existsSync(marker), true);

  const handled = [];
  const first = owner.poll({ ownedRunIds: [RUN_ID], onCancel: (id) => handled.push(id) });
  assert.deepEqual(first.handled, [RUN_ID]);
  assert.deepEqual(handled, [RUN_ID]);
  assert.equal(fs.existsSync(marker), false, '处理一次后必须消费掉标记');
  const second = owner.poll({ ownedRunIds: [RUN_ID], onCancel: (id) => handled.push(id) });
  assert.deepEqual(second.handled, []);
  assert.deepEqual(handled, [RUN_ID]);
});

test('P1-2 取消通道 fail-closed：令牌错误、字段不匹配、过期、畸形与超限都拒绝', (t) => {
  const dataDir = tempDir();
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const owner = createCancelChannel({
    dataDir,
    pid: 424242,
    token: 'b'.repeat(48),
    now: () => now,
  });
  t.after(() => owner.disposeOwnerFile());
  owner.registerOwner();
  const dir = path.join(dataDir, 'cancel');
  const marker = path.join(dir, `req-${RUN_ID}.json`);
  const base = {
    schema: 1,
    runId: RUN_ID,
    ownerPid: 424242,
    requesterPid: 424243,
    token: 'b'.repeat(48),
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
  };

  const expectRejected = (payload, label, expectedReason = '') => {
    fs.writeFileSync(marker, typeof payload === 'string' ? payload : JSON.stringify(payload), {
      mode: 0o600,
    });
    const handled = [];
    const result = owner.poll({ ownedRunIds: [RUN_ID], onCancel: (id) => handled.push(id) });
    assert.deepEqual(handled, [], label);
    assert.equal(result.handled.length, 0, label);
    assert.ok(result.rejected.length >= 1, label);
    if (expectedReason) assert.equal(result.rejected[0]?.reason, expectedReason, label);
    assert.equal(fs.existsSync(marker), false, `${label}：拒绝后也要清掉坏标记`);
  };

  expectRejected({ ...base, token: 'c'.repeat(48) }, '令牌不匹配', 'token_mismatch');
  expectRejected({ ...base, ownerPid: 999 }, 'ownerPid 不匹配', 'owner_mismatch');
  expectRejected({ ...base, runId: 'run_other0001' }, 'runId 不匹配', 'run_mismatch');
  expectRejected(
    {
      ...base,
      requestedAt: new Date(now - 10_000).toISOString(),
      expiresAt: new Date(now - 1).toISOString(),
    },
    '过期',
    'expired',
  );
  expectRejected(
    {
      ...base,
      requestedAt: new Date(now + 600_000).toISOString(),
      expiresAt: new Date(now + 660_000).toISOString(),
    },
    '时间在未来',
    'future',
  );
  expectRejected('{not json', '畸形 JSON', 'corrupt');
  expectRejected('x'.repeat(4096), '超过大小上限', 'too_large');

  // 持有者回调明确拒绝（不拥有该 run）：不消费标记、不算 handled、不算成功。
  fs.writeFileSync(marker, JSON.stringify(base), { mode: 0o600 });
  const refused = owner.poll({
    ownedRunIds: [RUN_ID],
    onCancel: () => false,
  });
  assert.deepEqual(refused.handled, []);
  assert.equal(refused.rejected[0]?.reason, 'not_accepted');
  assert.equal(fs.existsSync(marker), true, '未接受的标记要保留给真正的持有者处理');
  fs.rmSync(marker, { force: true });

  // 非自己拥有的 runId：不读也不消费别人的标记。
  fs.writeFileSync(marker, JSON.stringify({ ...base, runId: 'run_other0001' }));
  const handled = [];
  const result = owner.poll({ ownedRunIds: ['run_other0002'], onCancel: (id) => handled.push(id) });
  assert.deepEqual(handled, []);
  assert.deepEqual(result.handled, []);
  assert.equal(fs.existsSync(marker), true, '不属于自己的标记不处理');
});

test('P1-2 取消通道：非法 runId 与未登记 owner 通道都拒绝', (t) => {
  const dataDir = tempDir();
  const owner = createCancelChannel({ dataDir, pid: 424242, token: 'd'.repeat(48) });
  t.after(() => owner.disposeOwnerFile());
  const requester = createCancelChannel({ dataDir, pid: 424243 });
  assert.equal(requester.requestCancel({ runId: '../escape', ownerPid: 424242 }).ok, false);
  assert.equal(requester.requestCancel({ runId: RUN_ID, ownerPid: 0 }).ok, false);
  assert.equal(
    requester.requestCancel({ runId: RUN_ID, ownerPid: 424242 }).reason,
    'owner_channel_missing',
    '没有登记 owner 通道时必须失败',
  );
  owner.registerOwner();
  fs.writeFileSync(
    path.join(dataDir, 'cancel', 'owner-424242.json'),
    JSON.stringify({ schema: 1, pid: 424242, token: 'not-hex' }),
  );
  assert.equal(requester.requestCancel({ runId: RUN_ID, ownerPid: 424242 }).reason, 'owner_channel_invalid');
});

test('P1-2 编排层：请求方把取消标记写给持有进程，持有进程轮询后本地取消', async (t) => {
  const dataDir = tempDir();
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const roots = [dataDir];
  const harnesses = [
    { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 },
    { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 },
  ];
  const config = {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    dataDir,
    execute: async ({ harness, signal }) => {
      await Promise.race([
        gate,
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
      ]);
      return {
        state: signal.aborted ? 'CANCELLED' : 'COMPLETED',
        reason: signal.aborted ? 'cancelled' : 'ok',
        output: signal.aborted ? '' : `${harness.name} 完成`,
        exitCode: 0,
        durationMs: 1,
        error: signal.aborted ? '已取消' : '',
        truncated: false,
        stdinMode: false,
      };
    },
  });
  const run = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dataDir,
  });
  t.after(() => {
    try {
      orchestrator.cancelChannel?.disposeOwnerFile?.();
      orchestrator.cancelPoller?.stop?.({ dispose: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
  // 等待 run 进入运行中
  for (let i = 0; i < 100 && store.get(run.id)?.state !== 'RUNNING'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // 同进程内也走「持有进程收到跨进程标记」的通道：请求方使用另一 pid 写标记。
  assert.equal(orchestrator.cancelChannel.requestCancel({ runId: run.id, ownerPid: process.pid }).ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'cancel', `req-${run.id}.json`)), true);
  orchestrator._pollCancelChannel();
  release();
  for (
    let i = 0;
    i < 200 && !['CANCELLED', 'COMPLETED', 'FAILED'].includes(store.get(run.id)?.state);
    i += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const done = store.get(run.id);
  assert.equal(done.state, 'CANCELLED', '持有进程轮询到标记后必须取消运行');
});

test('P1-2 编排层：requestForeignCancel 在无 owner 通道时 fail-closed，不假装取消', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const roots = [dir];
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
      findHarness: (id) => (id === harness.id ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    dataDir: dir,
    execute: async () => ({
      state: 'COMPLETED',
      reason: 'ok',
      output: 'x',
      exitCode: 0,
      durationMs: 1,
      error: '',
      truncated: false,
      stdinMode: false,
    }),
  });
  const run = store.createRun({
    prompt: 'x',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  // 模拟另一个仍存活的进程持有：用当前进程的父进程号，且不登记 owner 通道。
  run.ownerPid = process.ppid;
  assert.throws(
    () => orchestrator.requestForeignCancel(run.id),
    (error) => error instanceof HttpError && error.code === 'cancel_channel_unavailable',
  );
  assert.equal(store.get(run.id).state, 'RUNNING', '失败时不能改运行状态');
  assert.equal(
    orchestrator.cancelChannel && fs.existsSync(path.join(dir, 'cancel', `req-${run.id}.json`)),
    false,
  );
});

test('P1-2 取消路由：另一进程持有的运行返回 202 并标记 cancelRequested', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '接口', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  store.updateRun(run.id, { state: 'RUNNING' });
  const fakeOrchestrator = {
    queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    cancel: () => {
      throw new HttpError(409, '另一个进程持有', 'run_owned_elsewhere');
    },
    requestForeignCancel: () => ({ run: store.get(run.id), requested: true, ownerPid: 424242 }),
  };
  const token = 'cancel-api-token';
  const core = {
    store,
    config: { settings: { workspaceRoots: [] }, listHarnessesAsync: async () => [] },
    orchestrator: fakeOrchestrator,
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const res = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 202);
  const data = await res.json();
  assert.equal(data.cancelRequested, true);
  assert.equal(data.run.id, run.id);
});
