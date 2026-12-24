import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store } from '../src/store.js';
import { CheckpointStore, RecoveryManager, buildCheckpoint, planRecovery } from '../src/recovery.js';

function tempDir(t, prefix = 'icolink-rec-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
  const plan = planRecovery(
    checkpoint([task('a', 'COMPLETED'), task('b', 'RUNNING', { recoverySafe: true }), task('c', 'PENDING')]),
  );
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
  const plan = planRecovery(
    checkpoint([task('a', 'COMPLETED'), task('b', 'PENDING')], {
      recovery: { attempt: 1, state: 'resumed' },
    }),
  );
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
    tasks: [
      {
        id: 'a',
        title: 'A',
        status: 'COMPLETED',
        output: '很长很长的输出'.repeat(200),
        artifacts: ['x.md'],
      },
    ],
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
    store.write(
      { id: `run_keep${index}`, cwd: dir, harnessIds: ['a'] },
      {
        tasks: [task('a', 'PENDING')],
      },
    );
  }
  assert.equal(store.list().length, 6);
  const removed = store.prune(3);
  assert.equal(removed, 3);
  assert.equal(store.list().length, 3);
});

test('A-406 检查点：设计图与恢复次数随检查点保留', () => {
  const cp = buildCheckpoint(
    {
      id: 'run_test0001',
      cwd: os.tmpdir(),
      harnessIds: ['a'],
      design: { tasks: [{ id: 'a', kind: 'agent' }] },
      recovery: { attempt: 1 },
    },
    { tasks: [task('a', 'RUNNING', { recoverySafe: true })] },
  );
  assert.equal(cp.design.tasks[0].kind, 'agent');
  assert.equal(cp.recovery.attempt, 1);
  assert.equal(cp.tasks[0].recoverySafe, true);
});

/* ── 恢复执行 ─────────────────────────────────────────── */

function fakeOrchestrator() {
  const calls = [];
  const running = new Set();
  const fake = {
    calls,
    running,
    // 由 setup 注入：假编排层要读真实的运行记录，验证检查点有没有回灌。
    store: null,
    isRunning: (id) => running.has(id),
    resumeRun: async (parentRunId, options) => {
      const parent = fake.store.get(parentRunId);
      calls.push({
        parentRunId,
        note: options.note,
        recovery: options.recovery,
        // 续跑计划实际看到的状态：用来验证检查点有没有回灌。
        statuses: Object.fromEntries((parent.graph?.tasks || []).map((item) => [item.id, item.status])),
        tasks: parent.graph?.tasks || [],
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
    dir,
    store,
    checkpoints,
    orchestrator,
    recovery,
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
  // 正常结束那条的检查点不该出现在列表里；但扫描是**纯读**，不能顺手删它
  // ——GET /api/recovery 有写副作用时，A 进程刷新一次就可能删掉 B 正要处理的
  // 那份。清理交给 prune / drop。
  assert.notEqual(checkpoints.read(finished.id), null, '扫描不应删除检查点');
  const after = store.get(finished.id);
  assert.equal(after.recovery, null, '扫描也不该改运行记录');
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
  const { base, auth, store, checkpoints } = await boot(t, dir);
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
    method: 'POST',
    headers: auth,
    body: JSON.stringify({}),
  });
  assert.equal(denied.status, 409);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.code, 'recovery_needs_confirmation');
  assert.match(deniedBody.error, /正在执行/);

  const forced = await fetch(`${base}/api/recovery/${run.id}`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ force: true, reason: '确认过了' }),
  });
  assert.equal(forced.status, 201);
  const forcedBody = await forced.json();
  assert.equal(forcedBody.run.id, 'run_child0001');
  assert.equal(forcedBody.plan.reuse.length, 1);
});

test('A-406 HTTP：放弃恢复会删掉检查点', async (t) => {
  const dir = tempDir(t);
  const { base, auth, store, checkpoints } = await boot(t, dir);
  const run = store.createRun({ prompt: '被打断', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'PENDING')] });

  const response = await fetch(`${base}/api/recovery/${run.id}`, { method: 'DELETE', headers: auth });
  assert.equal(response.status, 200);
  assert.equal(checkpoints.read(run.id), null);
  assert.equal(store.get(run.id).recovery.state, 'dropped');
});

test('A-406 恢复：本进程正在跑的运行不会被当成「被打断」', async (t) => {
  const { store, checkpoints, recovery, orchestrator } = setup(t);
  const run = store.createRun({ prompt: '正在跑', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')] });

  // 关键：ownerPid 就是当前进程，且控制器还在 —— 这就是「正在跑」。
  orchestrator.running.add(run.id);
  assert.equal(recovery.scan().length, 0, '不能列进可恢复列表');
  await assert.rejects(() => recovery.recover(run.id), /还在本进程里执行/);
  assert.equal(orchestrator.calls.length, 0);
  assert.notEqual(checkpoints.read(run.id), null, '检查点不能被删');
});

test('A-406 恢复：检查点补齐续跑需要的描述与复核策略', async (t) => {
  const { store, checkpoints, recovery, orchestrator } = setup(t);
  const run = store.createRun({ prompt: 'x', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  checkpoints.write(run, {
    tasks: [
      task('a', 'PENDING', {
        description: '照这份说明做事，别只看标题',
        reviewer: 'r1',
        reviewPolicy: { maxRevisions: 2 },
        retryPolicy: { maxAttempts: 3, fallbackHarness: 'b' },
        requires: ['node'],
        expectedOutput: ['out.md'],
      }),
    ],
  });

  await recovery.recover(run.id, { reason: '测试' });
  const seen = orchestrator.calls[0].tasks[0];
  assert.match(seen.description, /照这份说明/, '描述不能丢：续跑拿它当执行指令');
  assert.equal(seen.reviewer, 'r1');
  assert.equal(seen.reviewPolicy.maxRevisions, 2);
  assert.equal(seen.retryPolicy.maxAttempts, 3);
  assert.deepEqual(seen.requires, ['node']);
  assert.deepEqual(seen.expectedOutput, ['out.md']);
});

test('A-406 恢复：畸形检查点不让列表整体失败', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  fs.mkdirSync(checkpoints.dir, { recursive: true });
  fs.writeFileSync(
    path.join(checkpoints.dir, 'run_bad00001.json'),
    JSON.stringify({
      schema: 1,
      runId: 'run_bad00001',
      tasks: [null, 'x', { id: 'a', status: 'PENDING' }],
    }),
  );
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  // 把检查点改挂到真实运行上，确认坏条目被跳过而不是抛错。
  fs.writeFileSync(
    path.join(checkpoints.dir, `${run.id}.json`),
    JSON.stringify({
      schema: 1,
      runId: run.id,
      tasks: [null, 'x', { id: 'a', status: 'PENDING' }],
      harnessIds: ['a'],
    }),
  );
  const recovery = new RecoveryManager({
    store,
    orchestrator: fakeOrchestrator(),
    checkpoints,
  });
  const entries = recovery.scan();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].counts.pending, 1, '坏条目被跳过，好的仍然统计');
});

/* ── autoResume 开关（README 曾说「还没接线」） ─────────── */

test('A-406 autoResume 没打开时什么都不做，并且说清是「没跑」而不是「跑了 0 个」', async () => {
  const recovery = new RecoveryManager({
    store: {},
    orchestrator: fakeOrchestrator(),
    checkpoints: {},
    autoResume: false,
  });
  const result = await recovery.maybeAutoRecover();
  assert.deepEqual(result, { skipped: true, done: [] });
});

test('A-406 autoResume 打开后只自动续跑 action=auto 的条目，需要确认的不动', async () => {
  const recovery = new RecoveryManager({
    store: {},
    orchestrator: fakeOrchestrator(),
    checkpoints: {},
    autoResume: true,
  });
  const scanned = [
    { runId: 'run_auto000001', action: 'auto' },
    { runId: 'run_manual0001', action: 'manual' },
    { runId: 'run_nothing01', action: 'nothing' },
  ];
  const recovered = [];
  // 只替掉扫描与恢复两个边界：这条用例要钉的是「谁被自动跑」，不是恢复内部。
  recovery.scan = () => scanned;
  recovery.recover = async (runId) => {
    recovered.push(runId);
    return { ok: true, run: { id: `child_${runId}` } };
  };

  const result = await recovery.maybeAutoRecover({ limit: 3 });
  assert.equal(result.skipped, false);
  assert.deepEqual(recovered, ['run_auto000001'], 'manual / nothing 不能被自动开跑');
  assert.equal(result.done.length, 1);
  assert.equal(result.done[0].ok, true);
});

test('A-406 自动恢复按 limit 截断，不会一次把历史攒下的全部放出来', async () => {
  const recovery = new RecoveryManager({
    store: {},
    orchestrator: fakeOrchestrator(),
    checkpoints: {},
    autoResume: true,
  });
  recovery.scan = () =>
    Array.from({ length: 5 }, (_, index) => ({
      runId: `run_auto00000${index}`,
      action: 'auto',
    }));
  const recovered = [];
  recovery.recover = async (runId) => {
    recovered.push(runId);
    return { ok: true, run: { id: `child_${runId}` } };
  };
  await recovery.maybeAutoRecover({ limit: 2 });
  assert.equal(recovered.length, 2);
});

/* ── 跨进程安全（审计 B20 第 1、2 条） ───────────────────── */

function diskOnlyStore(run) {
  const calls = [];
  return {
    get: () => null,
    storage: { readRun: (id) => (run && id === run.id ? run : null) },
    finishRun: (...args) => calls.push(['finishRun', ...args]),
    updateRun: (...args) => calls.push(['updateRun', ...args]),
    setRecovery: (...args) => calls.push(['setRecovery', ...args]),
    calls,
  };
}

test('A-406 恢复：运行只存在于磁盘时也能恢复，不删检查点', async (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  const runId = 'run_disk0001';
  const run = {
    id: runId,
    state: 'FAILED',
    cancelled: false,
    cwd: os.tmpdir(),
    prompt: 'x',
    harnessIds: ['a'],
    recovery: null,
  };
  const store = diskOnlyStore(run);
  checkpoints.write(run, {
    tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')],
    progress: null,
  });
  const resumed = [];
  const orchestrator = {
    resumeRun: async (id) => {
      resumed.push(id);
      return { id: 'run_child0001', state: 'QUEUED' };
    },
  };
  const recovery = new RecoveryManager({ store, orchestrator, checkpoints });
  const result = await recovery.recover(runId, { reason: '另一个进程创建' });

  assert.equal(result.ok, true);
  assert.deepEqual(resumed, [runId], '应当真的走到续跑，而不是报 run_missing');
  assert.equal(
    fs.existsSync(path.join(checkpoints.dir, `${runId}.json`)),
    false,
    '恢复成功后清理检查点是预期行为',
  );
});

test('A-406 恢复：运行彻底找不到时只报 404，绝不删检查点', async (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  const runId = 'run_disk0002';
  checkpoints.write(
    { id: runId, state: 'FAILED', cwd: os.tmpdir() },
    {
      tasks: [task('a', 'PENDING')],
      progress: null,
    },
  );
  const store = diskOnlyStore(null);
  const recovery = new RecoveryManager({
    store,
    orchestrator: {
      resumeRun: async () => {
        throw new Error('不该被调用');
      },
    },
    checkpoints,
  });
  await assert.rejects(
    () => recovery.recover(runId),
    (error) => error.status === 404 && error.code === 'run_missing',
  );
  assert.equal(
    fs.existsSync(path.join(checkpoints.dir, `${runId}.json`)),
    true,
    '找不到运行不等于检查点作废：删了会让「列表里能看见」变成「点下去就毁」',
  );
});

test('A-406 跨进程恢复锁：另一个进程恢复中时，本进程拿到 409', async (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  const runId = 'run_lock0001';
  const run = {
    id: runId,
    state: 'FAILED',
    cancelled: false,
    cwd: os.tmpdir(),
    prompt: 'x',
    harnessIds: ['a'],
    recovery: null,
  };
  checkpoints.write(run, { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')], progress: null });

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const makeManager = () =>
    new RecoveryManager({
      store: diskOnlyStore(run),
      orchestrator: {
        resumeRun: async () => {
          await gate;
          return { id: 'run_child0002', state: 'QUEUED' };
        },
      },
      checkpoints,
    });
  const first = makeManager();
  const second = makeManager();

  const inflight = first.recover(runId, { reason: '进程 A' });
  // 等锁文件真的落地（recover 是异步的，但加锁在第一个 await 之前完成）。
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(
    () => second.recover(runId, { reason: '进程 B' }),
    (error) => error.status === 409 && error.code === 'recovery_in_progress',
  );
  release();
  await inflight;
  // 锁释放后应当可以再次恢复（此时运行已被恢复，plan 为 nothing 或被清理）。
  await assert.rejects(
    () =>
      second.recover(runId).catch((error) => {
        throw error;
      }),
    (error) => error.status === 404 || error.status === 409,
    '第二次恢复要么已完成（404），要么仍被判定进行中（409）',
  );
});

/* ── 审计 B20 第 6、8、10、11 条 ─────────────────────────── */

test('A-406 恢复失败会把 attempt 写回检查点，自动恢复不再无限重试', async (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  const runId = 'run_fail0001';
  const run = {
    id: runId,
    state: 'FAILED',
    cancelled: false,
    cwd: os.tmpdir(),
    prompt: 'x',
    harnessIds: ['a'],
    recovery: null,
  };
  checkpoints.write(run, { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')], progress: null });
  const recovery = new RecoveryManager({
    store: diskOnlyStore(run),
    orchestrator: {
      resumeRun: async () => {
        throw new Error('执行者都卸载了');
      },
    },
    checkpoints,
  });
  await assert.rejects(() => recovery.recover(runId), /执行者都卸载了/);
  const patched = checkpoints.read(runId);
  assert.equal(patched.recovery?.attempt, 1, '失败也要记一次尝试');
  // 失败一次后，自动恢复的门槛立刻降到「转人工」。
  const plan = planRecovery(patched, { maxAutoAttempts: 1 });
  assert.equal(plan.action, 'manual');
});

test('A-406 检查点裁剪：受保护的（待恢复）不会被数量闸删掉', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  for (const id of ['run_prune1', 'run_prune2', 'run_prune3']) {
    checkpoints.write(
      { id, state: 'FAILED', cwd: os.tmpdir() },
      {
        tasks: [task('a', 'PENDING')],
        progress: null,
      },
    );
  }
  // 最早写入的那份最旧；保护它之后，max=1 也不能删它。
  const oldest = checkpoints.list().slice(-1)[0];
  checkpoints.protect(oldest.runId);
  checkpoints.prune(1);
  assert.notEqual(checkpoints.read(oldest.runId), null, '受保护的检查点必须留下');
});

test('A-406 检查点写失败会留下 degraded 信号，不再静默降级', (t) => {
  const parent = tempDir(t);
  // 目录位置被一个普通文件占住：mkdir 必然失败。
  const dir = path.join(parent, 'checkpoints');
  fs.writeFileSync(dir, 'not a dir');
  const checkpoints = new CheckpointStore(dir);
  const out = checkpoints.write(
    { id: 'run_deg0001', state: 'FAILED', cwd: os.tmpdir() },
    {
      tasks: [task('a', 'PENDING')],
      progress: null,
    },
  );
  assert.ok(out, '调用方仍拿到检查点对象（不打断运行）');
  assert.ok(checkpoints.degraded, '必须留下降级原因');
});

test('A-406 跨进程：ensureRun 把磁盘运行装进内存，写路径才成立', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const first = new Store(file);
  // 先建第二个 Store（此时磁盘上还没有这条运行），再让第一个进程创建它：
  // 这正是「服务端先启动、另一个进程后建运行」的场景。
  const second = new Store(file);
  const run = first.createRun({ prompt: '另一个进程', mode: 'lead', cwd: os.tmpdir(), harnessIds: ['a'] });
  first.persist();
  assert.equal(second.get(run.id), null);
  const loaded = second.ensureRun(run.id);
  assert.ok(loaded, '应当能从磁盘读回来');
  assert.equal(loaded.id, run.id);
  assert.equal(second.get(run.id)?.prompt, '另一个进程', '读回后要进内存，updateRun 才有对象可写');
});
test('A-406 检查点裁剪：受保护项占用预算，总量不超上限', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(dir);
  for (const id of ['run_budget1', 'run_budget2', 'run_budget3', 'run_budget4']) {
    checkpoints.write(
      { id, state: 'FAILED', cwd: os.tmpdir() },
      {
        tasks: [task('a', 'PENDING')],
        progress: null,
      },
    );
    // 让 mtime 有先后：后面的更新，裁剪时应保留更新的。
    const full = path.join(checkpoints.dir, `${id}.json`);
    const stamp = new Date(Date.now() + Number(id.slice(-1)) * 1000);
    fs.utimesSync(full, stamp, stamp);
  }
  checkpoints.protect('run_budget4');
  const removed = checkpoints.prune(2);
  // 4 份、上限 2、一个受保护：删掉两份最旧的未保护项，剩「受保护 + 最新一份」。
  assert.equal(removed, 2);
  assert.notEqual(checkpoints.read('run_budget4'), null, '受保护项必须留下');
  assert.equal(checkpoints.list().length, 2, '总量应回到上限');
});

test('恢复计划：每一条原因都带稳定 code 与参数（A-10 收尾）', () => {
  const allDone = planRecovery(checkpoint([task('a', 'COMPLETED')]));
  assert.equal(allDone.reasonCode, 'recovery_nothing_to_resume');
  const pending = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'PENDING')]));
  assert.equal(pending.reasonCode, 'recovery_resume_pending');
  assert.deepEqual(pending.reasonParams, { total: 1, pending: 1 });
  const unsafe = planRecovery(checkpoint([task('a', 'RUNNING')]));
  assert.equal(unsafe.reasonCode, 'recovery_unsafe_tasks');
  assert.deepEqual(unsafe.reasonParams, { tasks: ['a'] });
  const attempts = planRecovery(checkpoint([task('a', 'COMPLETED'), task('b', 'PENDING')]), {
    maxAutoAttempts: 1,
  });
  assert.equal(attempts.reasonCode, 'recovery_resume_pending', '首次恢复未达上限');
});
