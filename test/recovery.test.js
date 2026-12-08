import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store } from '../src/store.js';
import {
  CheckpointStore, RecoveryManager, buildCheckpoint, planRecovery,
} from '../src/recovery.js';

function tempDir(t, prefix = 'icolink-rec-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function task(id, status, extra = {}) {
  return {
    id,
    title: id,
    status,
    dependencies: [],
    artifacts: [],
    attempts: 0,
    error: '',
    needsHuman: false,
    skipped: false,
    conditionEvaluated: false,
    when: null,
    outputDigest: '',
    recoverySafe: false,
    ...extra,
  };
}

function checkpoint(tasks, extra = {}) {
  return {
    schema: 1,
    runId: 'run_test0001',
    prompt: '看一次',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
    updatedAt: new Date().toISOString(),
    recovery: null,
    tasks,
    ...extra,
  };
}

/* ── 判定 ─────────────────────────────────────────────── */

test('A-406 判定：全部完成没有可恢复的部分', () => {
  const plan = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'COMPLETED')]));
  assert.equal(plan.action, 'nothing');
  assert.deepEqual(plan.reuse, ['a', 'b']);
});

test('A-406 判定：还有未开始的节点就能自动继续', () => {
  const plan = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'PENDING')]));
  assert.equal(plan.action, 'auto');
  assert.deepEqual(plan.reuse, ['a']);
  assert.deepEqual(plan.pending, ['b']);
});

test('A-406 判定：中断时正在执行的节点默认要人确认（可能已写盘）', () => {
  const plan = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'RUNNING'), task('c', 'PENDING')]));
  assert.equal(plan.action, 'manual');
  assert.deepEqual(plan.interrupted, ['b']);
  assert.match(plan.reason, /正在执行/);
});

test('A-406 判定：标了「可安全重跑」的中断节点允许自动恢复', () => {
  const plan = planRecovery(checkpoint([
    task('a', 'COMPLETED'),
    task('b', 'RUNNING', { recoverySafe: true }),
    task('c', 'PENDING'),
  ]));
  assert.equal(plan.action, 'auto');
  assert.deepEqual(plan.interrupted, ['b']);
});

test('A-406 判定：中断前已失败 / 被阻塞的节点需要人确认', () => {
  const failed = planRecovery(checkpoint([task('a', 'FAILED'), task('b', 'PENDING')]));
  assert.equal(failed.action, 'manual');
  assert.match(failed.reason, /已经失败/);

  const blocked = planRecovery(checkpoint([task('a', 'BLOCKED')]));
  assert.equal(blocked.action, 'manual');
});

test('A-406 判定：已经自动恢复过一次的，再崩就转人工', () => {
  const plan = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'PENDING')], {
    recovery: { attempt: 1, state: 'resumed' },
  }));
  assert.equal(plan.action, 'manual');
  assert.match(plan.reason, /已经自动恢复过 1 次/);
});

test('A-406 判定：还没拆解出任务的运行无从恢复', () => {
  const plan = planRecovery(checkpoint([]));
  assert.equal(plan.action, 'nothing');
  assert.match(plan.reason, /还没拆解/);
});

/* ── 检查点 ───────────────────────────────────────────── */

test('A-406 检查点：落盘、读回、删除，且不复制完整输出', (t) => {
  const dir = tempDir(t);
  const store = new CheckpointStore(dir);
  const run = {
    id: 'run_test0001',
    prompt: '做点事',
    cwd: dir,
    mode: 'lead',
    harnessIds: ['a'],
    createdAt: new Date().toISOString(),
  };
  const snapshot = {
    tasks: [{
      id: 'a', title: 'A', status: 'COMPLETED', output: '很长很长的输出'.repeat(200), artifacts: ['x.md'],
    }],
    nodeMap: { a: ['a'] },
    progress: { completed: 1 },
  };
  const written = store.write(run, snapshot);
  assert.equal(written.tasks[0].artifacts.length, 1);
  assert.equal(written.tasks[0].outputDigest.length <= 120, true, '只留摘要');

  const read = store.read('run_test0001');
  assert.equal(read.runId, 'run_test0001');
  assert.equal(read.tasks[0].status, 'COMPLETED');
  assert.deepEqual(read.nodeMap, { a: ['a'] });
  assert.equal(JSON.stringify(read).includes('很长很长的输出'.repeat(200)), false, '完整输出不进检查点');

  assert.equal(store.list().length, 1);
  assert.equal(store.remove('run_test0001'), true);
  assert.equal(store.read('run_test0001'), null);
  assert.equal(store.list().length, 0);
});

test('A-406 检查点：超过上限时只保留最近的', (t) => {
  const dir = tempDir(t);
  const store = new CheckpointStore(dir);
  for (let index = 0; index < 6; index += 1) {
    store.write({ id: `run_keep${index}`, cwd: dir, harnessIds: ['a'] }, {
      tasks: [task('a', 'PENDING')],
    });
  }
  assert.equal(store.list().length, 6);
  const removed = store.prune(3);
  assert.equal(removed, 3);
  assert.equal(store.list().length, 3);
});

test('A-406 检查点：设计图与恢复次数随检查点保留', () => {
  const cp = buildCheckpoint({
    id: 'run_test0001',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
    design: { tasks: [{ id: 'a', kind: 'agent' }] },
    recovery: { attempt: 1 },
  }, { tasks: [task('a', 'RUNNING', { recoverySafe: true })] });
  assert.equal(cp.design.tasks[0].kind, 'agent');
  assert.equal(cp.recovery.attempt, 1);
  assert.equal(cp.tasks[0].recoverySafe, true);
});

/* ── 恢复执行 ─────────────────────────────────────────── */

function fakeOrchestrator() {
  const calls = [];
  const fake = {
    calls,
    // 由 setup 注入：假编排层要读真实的运行记录，验证检查点有没有回灌。
    store: null,
    resumeRun: async (parentRunId, options) => {
      const parent = fake.store.get(parentRunId);
      calls.push({
        parentRunId,
        note: options.note,
        recovery: options.recovery,
        // 续跑计划实际看到的状态：用来验证检查点有没有回灌。
        statuses: Object.fromEntries((parent.graph?.tasks || []).map((item) => [item.id, item.status])),
        nodeMap: parent.graph?.nodeMap,
      });
      return { id: 'run_child0001', state: 'RUNNING' };
    },
  };
  return fake;
}

function setup(t) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  const orchestrator = fakeOrchestrator();
  orchestrator.store = store;
  const recovery = new RecoveryManager({ store, orchestrator, checkpoints });
  return {
    dir, store, checkpoints, orchestrator, recovery,
  };
}

test('A-406 恢复：节点状态先回灌，已完成的不重跑', async (t) => {
  const { store, checkpoints, orchestrator, recovery } = setup(t);
  const run = store.createRun({ prompt: '做点事', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, {
    tasks: [task('a', 'COMPLETED', { artifacts: ['out.md'] }), task('b', 'PENDING')],
    nodeMap: { a: ['a'], b: ['b'] },
  });

  const result = await recovery.recover(run.id, { reason: '测试' });
  assert.equal(result.ok, true);
  assert.equal(result.run.id, 'run_child0001');
  // 续跑看到的是检查点里的状态，而不是「什么都没跑」。
  assert.equal(orchestrator.calls[0].statuses.a, 'COMPLETED');
  assert.equal(orchestrator.calls[0].statuses.b, 'PENDING');
  assert.equal(orchestrator.calls[0].recovery.attempt, 1);
  assert.deepEqual(orchestrator.calls[0].recovery.reused, ['a']);
  // 检查点移交：父运行的不再出现在可恢复列表里。
  assert.equal(checkpoints.read(run.id), null);
});

test('A-406 恢复：中断的节点默认拦下来，force 才继续', async (t) => {
  const { store, checkpoints, orchestrator, recovery } = setup(t);
  const run = store.createRun({ prompt: '做点事', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, {
    tasks: [task('a', 'COMPLETED'), task('b', 'RUNNING'), task('c', 'PENDING')],
  });

  const blocked = await recovery.recover(run.id);
  assert.equal(blocked.needsConfirmation, true);
  assert.match(blocked.error, /正在执行/);
  assert.equal(orchestrator.calls.length, 0, '没确认就不能启动');
  assert.equal(checkpoints.read(run.id) !== null, true, '检查点要留着，用户随时可以确认');
  // 结论写进运行记录，界面上能看到「等人确认」。
  assert.equal(store.get(run.id).recovery.state, 'manual');
  assert.deepEqual(store.get(run.id).recovery.blocked, ['b']);

  const forced = await recovery.recover(run.id, { force: true });
  assert.equal(forced.ok, true);
  assert.equal(orchestrator.calls[0].recovery.forced, true);
  assert.deepEqual(orchestrator.calls[0].recovery.rerun, ['b']);
});

test('A-406 恢复：恢复后运行记录写上原因与次数，并产生一条事件', async (t) => {
  const { store, checkpoints, recovery } = setup(t);
  const run = store.createRun({ prompt: '做点事', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'PENDING')] });

  await recovery.recover(run.id, { reason: '进程被杀了' });
  const after = store.get(run.id);
  assert.equal(after.recovery.state, 'resumed');
  assert.equal(after.recovery.reason, '进程被杀了');
  assert.equal(after.recovery.attempt, 1);
  assert.equal(after.recovery.childRunId, 'run_child0001');
  const events = after.events.filter((item) => item.kind === 'recovery');
  assert.equal(events.length, 1, '恢复是安全事件，必须进事件流');
  assert.equal(events[0].detail, '进程被杀了');
});

test('A-406 恢复：没有可继续的部分时收尾并删检查点', async (t) => {
  const { store, checkpoints, recovery } = setup(t);
  const run = store.createRun({ prompt: '做点事', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'COMPLETED')] });

  const result = await recovery.recover(run.id);
  assert.equal(result.nothing, true);
  assert.equal(store.get(run.id).recovery.state, 'nothing');
  assert.equal(checkpoints.read(run.id), null);
});

test('A-406 扫描：孤儿收尾的运行仍可恢复，正常结束的不会出现', (t) => {
  const { store, checkpoints, recovery } = setup(t);
  const crashed = store.createRun({ prompt: '崩了', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(crashed, { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')] });

  const finished = store.createRun({ prompt: '跑完了', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(finished, { tasks: [task('a', 'COMPLETED')] });

  // 模拟「进程重开」：ownerPid 不再是活着的进程，启动时收敛成失败。
  store.get(crashed.id).ownerPid = 0;
  store.get(finished.id).ownerPid = 0;
  store.adoptOrphanRuns();

  const entries = recovery.scan();
  assert.equal(entries.length, 1, '只有还有未完成节点的才出现在列表里');
  assert.equal(entries[0].runId, crashed.id);
  assert.equal(entries[0].action, 'auto');
  assert.equal(entries[0].needsConfirmation, false);
  // 正常结束那条的检查点是陈旧数据，扫描时清掉。
  assert.equal(checkpoints.read(finished.id), null);
});

test('A-406 放弃：删检查点并把结论记在运行上', (t) => {
  const { store, checkpoints, recovery } = setup(t);
  const run = store.createRun({ prompt: '崩了', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'PENDING')] });
  store.get(run.id).ownerPid = 0;
  store.adoptOrphanRuns();

  recovery.drop(run.id, { reason: '不要了' });
  assert.equal(checkpoints.read(run.id), null);
  assert.equal(store.get(run.id).recovery.state, 'dropped');
  assert.equal(store.get(run.id).recovery.reason, '不要了');
});

/* ── HTTP ─────────────────────────────────────────────── */

async function boot(t, dir) {
  const { startServer } = await import('../src/server.js');
  const { WorkflowStore } = await import('../src/workflows/store.js');
  const store = new Store(path.join(dir, 'sessions.json'));
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  const orchestrator = fakeOrchestrator();
  orchestrator.store = store;
  const recovery = new RecoveryManager({ store, orchestrator, checkpoints });
  const core = {
    store,
    recovery,
    checkpoints,
    workflows: new WorkflowStore(path.join(dir, 'workflows.json')),
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => [],
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    orchestrator: { start: async () => ({}) },
  };
  const token = 'rec-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    auth: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    store,
    checkpoints,
  };
}

test('A-406 HTTP：列表只报告，恢复要显式 POST，未确认返回 409', async (t) => {
  const dir = tempDir(t);
  const {
    base, auth, store, checkpoints,
  } = await boot(t, dir);
  const run = store.createRun({ prompt: '被打断', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'COMPLETED'), task('b', 'RUNNING'), task('c', 'PENDING')] });

  const list = await fetch(`${base}/api/recovery`, { headers: auth });
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0].runId, run.id);
  assert.equal(body.entries[0].needsConfirmation, true);
  assert.deepEqual(body.entries[0].blockedTasks, ['b']);

  // 列表本身不创建运行。
  assert.equal(store.get(run.id).state, 'PENDING');

  const denied = await fetch(`${base}/api/recovery/${run.id}`, {
    method: 'POST', headers: auth, body: JSON.stringify({}),
  });
  assert.equal(denied.status, 409);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.code, 'recovery_needs_confirmation');
  assert.match(deniedBody.error, /正在执行/);

  const forced = await fetch(`${base}/api/recovery/${run.id}`, {
    method: 'POST', headers: auth, body: JSON.stringify({ force: true, reason: '确认过了' }),
  });
  assert.equal(forced.status, 201);
  const forcedBody = await forced.json();
  assert.equal(forcedBody.run.id, 'run_child0001');
  assert.equal(forcedBody.plan.reuse.length, 1);
});

test('A-406 HTTP：放弃恢复会删掉检查点', async (t) => {
  const dir = tempDir(t);
  const {
    base, auth, store, checkpoints,
  } = await boot(t, dir);
  const run = store.createRun({ prompt: '被打断', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'PENDING')] });

  const response = await fetch(`${base}/api/recovery/${run.id}`, { method: 'DELETE', headers: auth });
  assert.equal(response.status, 200);
  assert.equal(checkpoints.read(run.id), null);
  assert.equal(store.get(run.id).recovery.state, 'dropped');
});
