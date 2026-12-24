/**
 * P1-6（批次 3）：用户确认的服务端校验、可选工作流决定闸门与「需修改」返工追踪。
 * 覆盖：
 * - 服务端校验：只有已完成正式运行（或正在等待用户决定闸门的运行）才能记录确认；
 * - 决策闸门默认关闭，开启后工作流运行在最终完成前等待用户决定；
 * - 拒绝 / 取消 / 接受都能收尾且不会留下悬挂的 Promise；
 * - 「需修改」后可以发起可追踪的返工运行（父运行记录 reworkRunId）；
 * - HTTP 入口返回清晰的状态码与可读文案。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canRecordDecision, createDecisionGates, decisionGateApplies } from '../src/decision-gate.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(prefix = 'icolink-decide-gate-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
const dirs = [];
test.after(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

function tempStore(t, dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  t.after(() => {
    try {
      store.persist();
    } catch {
      /* 忽略 */
    }
  });
  return store;
}

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 30_000 };
}
function fakeConfig(harnesses, roots, decisionGate = { enabled: false }) {
  return {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 30_000,
      workspaceRoots: roots,
      decisionGate,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}
const okStep = (harness, output = '完成') => ({
  state: 'COMPLETED',
  reason: 'ok',
  output,
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: false,
});

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('条件没有在预期时间内满足');
}

/* ── 纯逻辑：服务端校验规则 ─────────────────────────────── */

test('P1-6 服务端确认规则：终态正式运行可记，运行中/试运行拒绝并给出明确文案', () => {
  assert.equal(canRecordDecision(null).ok, false);
  const running = canRecordDecision({ state: 'RUNNING', kind: 'run' });
  assert.equal(running.ok, false);
  assert.equal(running.status, 409);
  assert.equal(running.code, 'decision_run_not_finished');
  assert.match(running.error, /已完成/);

  const trial = canRecordDecision({ state: 'COMPLETED', kind: 'trial' });
  assert.equal(trial.ok, false);
  assert.equal(trial.status, 409);
  assert.equal(trial.code, 'decision_trial_not_allowed');
  assert.match(trial.error, /试运行/);

  assert.equal(canRecordDecision({ state: 'COMPLETED', kind: 'run' }).ok, true);
  assert.equal(canRecordDecision({ state: 'FAILED', kind: 'run' }).ok, true);

  const pendingGate = canRecordDecision({
    state: 'RUNNING',
    kind: 'run',
    decisionGate: { required: true, pending: true },
  });
  assert.equal(pendingGate.ok, true);
  assert.equal(pendingGate.gated, true);
  // 进程崩溃收尾后如果残留 pending=true，也不能把终态运行当成仍在等闸门。
  const stale = canRecordDecision({
    state: 'FAILED',
    kind: 'run',
    decisionGate: { required: true, pending: true },
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.gated, false);
  assert.equal(
    decisionGateApplies({ kind: 'run', workflowId: 'wf_1' }, { decisionGate: { enabled: true } }),
    true,
  );
  assert.equal(
    decisionGateApplies({ kind: 'trial', workflowId: 'wf_1' }, { decisionGate: { enabled: true } }),
    false,
  );
  assert.equal(
    decisionGateApplies({ kind: 'run', workflowId: '' }, { decisionGate: { enabled: true } }),
    false,
  );
  assert.equal(
    decisionGateApplies({ kind: 'run', workflowId: 'wf_1' }, { decisionGate: { enabled: false } }),
    false,
  );
});

test('P1-6 决策闸门等待器：等待/叫醒/收尾是幂等且不会泄漏', async () => {
  const gates = createDecisionGates();
  const waiting = gates.wait('run_gate0001');
  assert.equal(gates.has('run_gate0001'), true);
  const done = gates.resolve('run_gate0001', { decision: 'accepted', note: '可以' });
  const result = await waiting;
  assert.deepEqual(result, { decision: 'accepted', note: '可以' });
  gates.finish('run_gate0001', { id: 'run_gate0001', state: 'COMPLETED' });
  assert.deepEqual(await done, { id: 'run_gate0001', state: 'COMPLETED' });
  assert.equal(gates.has('run_gate0001'), false);
  assert.equal(gates.resolve('run_gate0001', { cancelled: true }), null);
  // 防御性：即使没有任何 resolve 调用，finish 也要把 wait() 叫醒，避免永久挂起。
  const orphanWait = gates.wait('run_gate0002');
  assert.equal(gates.finish('run_gate0002', { id: 'run_gate0002' }), true);
  assert.deepEqual(await orphanWait, { cancelled: true });
  assert.equal(gates.has('run_gate0002'), false);
});

/* ── 编排集成：默认关闭保持兼容；开启后等待决定 ───────────── */

test('P1-6 决策闸门默认关闭：普通运行与工作流运行照旧直接完成', async (t) => {
  const dir = tempDir();
  dirs.push(dir);
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_default',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.state === 'COMPLETED');
  assert.equal(store.get(started.id).decisionGate, undefined);
});

test('P1-6 决策闸门开启：工作流运行停在等待决定，接受后按最终判定收尾', async (t) => {
  const dir = tempDir();
  dirs.push(dir);
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true }),
    board: null,
    execute: async ({ harness }) => okStep(harness, '工作流产出'),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_gate00001',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.decisionGate?.pending === true);
  const pending = store.get(started.id);
  assert.equal(pending.state, 'RUNNING');
  assert.equal(canRecordDecision(pending).ok, true);
  const finalRun = await orchestrator.resolveDecisionGate(started.id, {
    decision: 'accepted',
    note: '结论可用',
  });
  assert.equal(finalRun.state, 'COMPLETED');
  assert.equal(finalRun.decisionGate.pending, false);
  assert.equal(finalRun.userDecision.decision, 'accepted');
  assert.equal(finalRun.userDecision.note, '结论可用');
  assert.equal(finalRun.outcome, 'ok');
});

test('P1-6 决策闸门开启：拒绝记录决定并收尾，取消会叫醒等待中的闸门', async (t) => {
  const dir = tempDir();
  dirs.push(dir);
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true }),
    board: null,
    execute: async ({ harness }) => okStep(harness, '产出'),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_gate00002',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.decisionGate?.pending === true);
  const rejected = await orchestrator.resolveDecisionGate(started.id, {
    decision: 'rejected',
    note: '不符合要求',
  });
  assert.equal(rejected.state, 'COMPLETED');
  assert.equal(rejected.userDecision.decision, 'rejected');

  const second = await orchestrator.start({
    prompt: '再来一次',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_gate00003',
    cwd: dir,
  });
  await waitFor(() => store.get(second.id)?.decisionGate?.pending === true);
  orchestrator.cancel(second.id);
  await waitFor(() => ['CANCELLED', 'FAILED'].includes(store.get(second.id)?.state));
  assert.equal(store.get(second.id).state, 'CANCELLED');
  // 等待者已经收尾：再 resolve 不应抛错，也不应改写已结束运行。
  assert.equal(orchestrator.resolveDecisionGate(second.id, { decision: 'accepted' }), null);
});

test('P1-6 崩溃重启后残留的决定闸门由孤儿收尾清掉 pending', () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = store.createRun({
    prompt: '崩溃前等待决定',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: dir,
    workflowId: 'wf_crash0001',
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  store.updateRun(run.id, {
    decisionGate: { required: true, pending: true, requestedAt: '2026-12-24T00:00:00.000Z' },
  });
  store.get(run.id).createdAt = new Date(0).toISOString();
  store.persist();
  const reloaded = new Store(file);
  const adopted = reloaded.adoptOrphanRuns('上次退出时没有收尾');
  assert.ok(adopted.includes(run.id));
  const adoptedRun = reloaded.get(run.id);
  assert.equal(adoptedRun.state, 'FAILED');
  assert.equal(adoptedRun.decisionGate.pending, false);
  assert.equal(canRecordDecision(adoptedRun).gated, false);
});

/* ── HTTP：服务端校验、闸门提交与返工入口 ─────────────────── */

function fakeRun(overrides = {}) {
  return {
    id: 'run_decide0001',
    kind: 'run',
    workflowId: 'wf_0001',
    prompt: '确认接口测试',
    mode: 'broadcast',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
    state: 'COMPLETED',
    outcome: 'ok',
    steps: [],
    events: [],
    graph: { tasks: [] },
    createdAt: '2026-12-24T00:00:00.000Z',
    endedAt: '2026-12-24T00:01:00.000Z',
    ...overrides,
  };
}

async function boot(t, core) {
  const server = await startServer({ core, token: 'decision-token', port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    headers: { Authorization: 'Bearer decision-token', 'content-type': 'application/json' },
  };
}

test('P1-6 HTTP：运行中与试运行的确认请求被服务端拒绝，且不改写记录', async (t) => {
  const runs = new Map();
  const running = fakeRun({ id: 'run_running001', state: 'RUNNING', endedAt: null });
  const trial = fakeRun({ id: 'run_trial00001', kind: 'trial' });
  runs.set(running.id, running);
  runs.set(trial.id, trial);
  let updates = 0;
  const core = {
    config: {
      settings: { workspaceRoots: [os.tmpdir()], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [os.tmpdir()], list: () => [] },
    workflows: { get: () => null },
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    store: {
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
      list: () => [...runs.values()],
      historyRuns: () => ({ runs: [...runs.values()], degraded: false }),
      updateRun: (id, patch) => {
        updates += 1;
        const run = runs.get(id);
        if (!run) return null;
        Object.assign(run, patch);
        return run;
      },
    },
  };
  const { base, headers } = await boot(t, core);

  for (const [run, code] of [
    [running, 'decision_run_not_finished'],
    [trial, 'decision_trial_not_allowed'],
  ]) {
    const response = await fetch(`${base}/api/runs/${run.id}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'accepted', note: '' }),
    });
    assert.equal(response.status, 409, run.id);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.match(body.error, /确认|试运行/);
  }
  assert.equal(updates, 0, '被拒绝的请求不能改写运行记录');
  assert.equal(running.userDecision, undefined);
  assert.equal(trial.userDecision, undefined);
});

test('P1-6 HTTP：闸门等待中提交决定交给编排层并回传最终运行', async (t) => {
  const run = fakeRun({
    id: 'run_gatehttp01',
    state: 'RUNNING',
    endedAt: null,
    decisionGate: { required: true, pending: true, requestedAt: '2026-12-24T00:00:00.000Z' },
  });
  const resolved = [];
  const finalRun = {
    ...run,
    state: 'COMPLETED',
    endedAt: '2026-12-24T00:02:00.000Z',
    decisionGate: { ...run.decisionGate, pending: false },
    userDecision: { decision: 'accepted', note: '好', at: '2026-12-24T00:02:00.000Z' },
  };
  const core = {
    config: {
      settings: { workspaceRoots: [os.tmpdir()], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [os.tmpdir()], list: () => [] },
    workflows: { get: () => null },
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      resolveDecisionGate: async (id, payload) => {
        resolved.push([id, payload]);
        return finalRun;
      },
    },
    store: {
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [run],
      historyRuns: () => ({ runs: [run], degraded: false }),
      updateRun: () => run,
    },
  };
  const { base, headers } = await boot(t, core);
  const response = await fetch(`${base}/api/runs/${run.id}/decision`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'accepted', note: '好' }),
  });
  assert.equal(response.status, 200);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0][0], run.id);
  assert.equal(resolved[0][1].decision, 'accepted');
  assert.equal(resolved[0][1].note, '好');
  const body = await response.json();
  assert.equal(body.run.state, 'COMPLETED');
  assert.equal(body.run.userDecision.decision, 'accepted');
});

test('P1-6 HTTP：返工入口同样受限频保护，超过每分钟上限返回 429', async (t) => {
  const run = fakeRun({ id: 'run_reworklimit1', state: 'COMPLETED' });
  const core = {
    config: {
      settings: { workspaceRoots: [os.tmpdir()], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [os.tmpdir()], list: () => [] },
    workflows: { get: () => null },
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      continueThread: async () => {
        throw new Error('不应该真的启动返工');
      },
    },
    store: {
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [run],
      historyRuns: () => ({ runs: [run], degraded: false }),
      updateRun: () => run,
    },
  };
  const { base, headers } = await boot(t, core);
  let limited = null;
  for (let i = 0; i < 21; i += 1) {
    const response = await fetch(`${base}/api/runs/${run.id}/rework`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const body = await response.json();
    if (response.status === 429) {
      limited = body;
      break;
    }
  }
  assert.ok(limited, '第 21 次请求应被限流');
  assert.equal(limited.code, 'rate_limited');
});

test('P1-6 HTTP：需修改的运行可以发起并追踪返工，重复发起被拒绝', async (t) => {
  const parent = fakeRun({
    id: 'run_rework0001',
    state: 'COMPLETED',
    userDecision: { decision: 'modified', note: '第二段请改写', at: '2026-12-24T00:02:00.000Z' },
  });
  const child = fakeRun({
    id: 'run_rework0002',
    threadId: parent.id,
    turn: 2,
    continuedFrom: parent.id,
    state: 'RUNNING',
    endedAt: null,
  });
  const runs = new Map([[parent.id, parent]]);
  const continued = [];
  let nextChild = child;
  const core = {
    config: {
      settings: { workspaceRoots: [os.tmpdir()], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [os.tmpdir()], list: () => [] },
    workflows: { get: () => null },
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      continueThread: async (id, input) => {
        continued.push([id, input]);
        runs.set(nextChild.id, nextChild);
        return nextChild;
      },
    },
    store: {
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
      list: () => [...runs.values()],
      historyRuns: () => ({ runs: [...runs.values()], degraded: false }),
      updateRun: (id, patch) => {
        const run = runs.get(id);
        if (!run) return null;
        Object.assign(run, patch);
        return run;
      },
    },
  };
  const { base, headers } = await boot(t, core);

  const response = await fetch(`${base}/api/runs/${parent.id}/rework`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.run.id, child.id);
  assert.equal(body.parent.id, parent.id);
  assert.equal(parent.reworkRunId, child.id);
  assert.equal(continued[0][0], parent.id);
  assert.match(continued[0][1].prompt, /第二段请改写/);

  const again = await fetch(`${base}/api/runs/${parent.id}/rework`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'rework_exists');

  // 未标记「需修改」的运行不能发起返工。
  const plain = fakeRun({ id: 'run_rework0003', state: 'COMPLETED' });
  runs.set(plain.id, plain);
  const notModified = await fetch(`${base}/api/runs/${plain.id}/rework`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(notModified.status, 409);
  assert.equal((await notModified.json()).code, 'rework_not_modified');
});
