/**
 * P1-7：无任务图运行（广播 / 接力 / 圆桌）的失败步骤续跑。
 *
 * 行为约定：
 * - 只重跑失败 / 未完成 / 未执行的参与者，已完成成果复用；
 * - 结果合并回原运行记录：旧步骤标 supersededBy、新步骤带 retryOf，公开快照与
 *   终态判定只看最新尝试；预算用量继续累加；
 * - 幂等与并发：已完成无待重跑 → 409 nothing_to_rerun；重跑进行中 → 409；
 * - 取消继续生效；
 * - 有任务图的运行仍走原有 resume/retry/rerun 语义（本入口明确拒绝）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';
import { HttpError } from '../src/security.js';
import { buildStepResumePlan } from '../src/step-resume.js';
import { startServer } from '../src/server.js';
import { restoreBudget } from '../src/budget.js';
import { createCancelChannel } from '../src/cancel-channel.js';

const TEMP_DIRS = [];
function tempDir(prefix = 'icolink-step-resume-') {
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

function tempStore(t, dir) {
  const store = new Store(path.join(dir, `sessions-${randomUUID()}.json`));
  t.after(() => {
    try {
      store.persist();
    } catch {
      /* 忽略 */
    }
  });
  return store;
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
async function waitRun(store, id) {
  for (let i = 0; i < 600; i += 1) {
    const run = store.get(id);
    if (run && TERMINAL.has(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}
function fakeConfig(harnesses, roots) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}
const ok = (harness, output) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output,
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: false,
});
const failed = (harness, reason = 'empty_output') => ({
  state: 'FAILED',
  reason,
  output: '',
  exitCode: 0,
  durationMs: 3,
  error: '没有输出',
  truncated: false,
  stdinMode: false,
});

test('P1-7 计划：广播只列出失败/未完成参与者并复用已完成者', () => {
  const plan = buildStepResumePlan({
    id: 'run_plan0001',
    mode: 'broadcast',
    state: 'COMPLETED',
    outcome: 'partial',
    harnessIds: ['a', 'b'],
    steps: [
      { id: 'stp_a1', harnessId: 'a', name: '甲', state: 'FAILED', reason: 'empty_output', output: '' },
      { id: 'stp_b1', harnessId: 'b', name: '乙', state: 'COMPLETED', output: '完成' },
    ],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'broadcast');
  assert.deepEqual(
    plan.targets.map((item) => [item.harnessId, item.stepId, item.reason]),
    [['a', 'stp_a1', 'empty_output']],
  );
  assert.deepEqual(
    plan.reused.map((item) => item.harnessId),
    ['b'],
  );
});

test('P1-7 计划：接力从第一个未完成/未执行的参与者起重跑', () => {
  const plan = buildStepResumePlan({
    id: 'run_plan0002',
    mode: 'relay',
    state: 'FAILED',
    harnessIds: ['a', 'b', 'c'],
    steps: [
      { id: 'stp_a1', harnessId: 'a', state: 'COMPLETED', output: 'A' },
      { id: 'stp_b1', harnessId: 'b', state: 'FAILED', reason: 'exit_code', output: '' },
    ],
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.targets.map((item) => [item.harnessId, item.reason]),
    [
      ['b', 'exit_code'],
      ['c', 'not_started'],
    ],
  );
  assert.deepEqual(
    plan.reused.map((item) => item.harnessId),
    ['a'],
  );
});

test('P1-7 计划：圆桌只覆盖最后一轮的未完成参与者，并拒绝有任务图/不支持模式', () => {
  const plan = buildStepResumePlan({
    id: 'run_plan0003',
    mode: 'roundtable',
    state: 'CANCELLED',
    rounds: 3,
    harnessIds: ['a', 'b'],
    graph: null,
    steps: [
      { id: 'stp_r1a', harnessId: 'a', round: 1, state: 'COMPLETED', output: 'A1' },
      { id: 'stp_r1b', harnessId: 'b', round: 1, state: 'COMPLETED', output: 'B1' },
      { id: 'stp_r2a', harnessId: 'a', round: 2, state: 'COMPLETED', output: 'A2' },
      { id: 'stp_r2b', harnessId: 'b', round: 2, state: 'CANCELLED', reason: 'cancelled', output: '' },
    ],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.round, 2);
  assert.deepEqual(
    plan.targets.map((item) => [item.harnessId, item.round]),
    [['b', 2]],
  );
  assert.deepEqual(
    plan.reused.map((item) => item.harnessId),
    ['a'],
  );

  const graphPlan = buildStepResumePlan({
    id: 'run_plan0004',
    mode: 'broadcast',
    state: 'FAILED',
    graph: { tasks: [{ id: 't1', status: 'FAILED' }] },
    steps: [{ harnessId: 'a', state: 'FAILED' }],
  });
  assert.equal(graphPlan.ok, false);
  assert.equal(graphPlan.code, 'has_graph');

  const unsupported = buildStepResumePlan({
    id: 'run_plan0005',
    mode: 'lead',
    state: 'FAILED',
    steps: [{ harnessId: 'a', state: 'FAILED' }],
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'unsupported_mode');
});

test('P1-7 广播续跑：只重跑失败参与者并合并回原运行记录', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = [];
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness }) => {
      calls.push(`${phase}:${harness.id}`);
      if (phase === 1) {
        return harness.id === 'a' ? failed(harness) : ok(harness, '乙的产出');
      }
      return ok(harness, '甲的重跑产出');
    },
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  const first = await waitRun(store, started.id);
  assert.equal(first.state, 'COMPLETED');
  assert.equal(first.outcome, 'partial');
  const oldStepA = first.steps.find((step) => step.harnessId === 'a');
  assert.equal(oldStepA.state, 'FAILED');

  const plan = await orchestrator.stepResumePlanOf(first.id);
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.targets.map((item) => item.harnessId),
    ['a'],
  );

  phase = 2;
  calls = [];
  const startedRerun = await orchestrator.rerunIncompleteSteps(first.id);
  assert.equal(startedRerun.id, first.id, '必须合并回原运行记录');
  const done = await waitRun(store, first.id);
  assert.deepEqual(calls, ['2:a'], '只重跑失败参与者，不能重跑已完成者');
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.outcome, 'ok', '合并后终态与统计要按最新尝试判定');
  assert.equal(done.steps.length, 3, '旧步骤留档 + 新步骤追加');
  const superseded = done.steps.find((step) => step.id === oldStepA.id);
  const rerunStep = done.steps.find((step) => step.retryOf === oldStepA.id);
  assert.ok(superseded.supersededBy, '旧步骤要标记被哪一步替代');
  assert.equal(superseded.supersededBy, rerunStep.id);
  assert.equal(rerunStep.state, 'COMPLETED');
  assert.equal(rerunStep.output, '甲的重跑产出');
  const pub = publicRun(done);
  assert.equal(pub.steps.length, 2, '公开快照只显示最新尝试');
  assert.ok(pub.steps.every((step) => step.state === 'COMPLETED'));
  assert.equal(pub.failures.length, 0, '失败清单也要按最新尝试保持一致');

  await assert.rejects(
    () => orchestrator.rerunIncompleteSteps(first.id),
    (error) => error instanceof HttpError && error.code === 'nothing_to_rerun',
    '第二次调用幂等拒绝，不再重复消耗额度',
  );
});

test('P1-7 接力续跑：复用已完成棒次输出并只重跑后续参与者', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  let calls = [];
  let prompts = [];
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push(`${phase}:${harness.id}`);
      if (phase === 2) prompts.push({ id: harness.id, prompt });
      if (phase === 1) {
        if (harness.id === 'a') return ok(harness, 'A第一棒结论');
        return failed(harness, 'exit_code');
      }
      if (harness.id === 'b') return ok(harness, 'B第二棒结论');
      return ok(harness, 'C第三棒结论');
    },
  });
  const started = await orchestrator.start({
    prompt: '接力任务',
    harnessIds: ['a', 'b', 'c'],
    mode: 'relay',
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);
  const first = store.get(started.id);
  assert.equal(first.steps.length, 2, '第一棒完成后第二棒失败，第三棒未执行');

  const plan = await orchestrator.stepResumePlanOf(first.id);
  assert.deepEqual(
    plan.targets.map((item) => item.harnessId),
    ['b', 'c'],
  );

  phase = 2;
  calls = [];
  await orchestrator.rerunIncompleteSteps(first.id);
  const done = await waitRun(store, first.id);
  assert.deepEqual(calls, ['2:b', '2:c'], '已完成的 a 不能重跑');
  assert.match(prompts.find((item) => item.id === 'b')?.prompt || '', /A第一棒结论/);
  assert.match(prompts.find((item) => item.id === 'c')?.prompt || '', /B第二棒结论/);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.outcome, 'ok');
  assert.equal(publicRun(done).steps.length, 3);
});

test('P1-7 圆桌续跑：只重跑最后一轮失败参与者', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = [];
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push(`${phase}:${harness.id}:${harness && prompt.length ? 'p' : ''}`);
      if (phase === 1) {
        if (harness.id === 'a') return ok(harness, '[共识] 甲');
        return failed(harness, 'cancelled');
      }
      return ok(harness, '[共识] 乙重跑');
    },
  });
  const started = await orchestrator.start({
    prompt: '圆桌任务',
    harnessIds: ['a', 'b'],
    mode: 'roundtable',
    rounds: 1,
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);
  const first = store.get(started.id);
  const plan = await orchestrator.stepResumePlanOf(first.id);
  assert.equal(plan.ok, true);
  assert.equal(plan.round, 1);
  assert.deepEqual(
    plan.targets.map((item) => item.harnessId),
    ['b'],
  );
  phase = 2;
  calls = [];
  await orchestrator.rerunIncompleteSteps(first.id);
  const done = await waitRun(store, first.id);
  assert.deepEqual(calls, ['2:b:p']);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.outcome, 'ok');
});

test('P1-7 API：step-resume-plan 与 step-resume 需要令牌并合并回原运行', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    dataDir: dir,
    execute: async ({ harness }) => {
      if (phase === 1) return harness.id === 'a' ? failed(harness) : ok(harness, '乙完成');
      return ok(harness, '甲重跑完成');
    },
  });
  const started = await orchestrator.start({
    prompt: '接口测试',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);
  const token = 'step-resume-api-token';
  const core = {
    store,
    config: {
      settings: { workspaceRoots: [dir], maxConcurrent: 2 },
      listHarnessesAsync: async () => harnesses,
      findHarness: (id) => harnesses.find((item) => item.id === id) || null,
      runtimeSecrets: () => ({}),
    },
    orchestrator,
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const planUrl = `${base}/api/runs/${started.id}/step-resume-plan`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const anon = await fetch(planUrl);
  assert.equal(anon.status, 401);
  await anon.text();
  const planRes = await fetch(planUrl, { headers: auth });
  assert.equal(planRes.status, 200);
  const planData = await planRes.json();
  assert.equal(planData.plan.ok, true);
  assert.deepEqual(
    planData.plan.targets.map((item) => item.harnessId),
    ['a'],
  );
  phase = 2;
  const postRes = await fetch(`${base}/api/runs/${started.id}/step-resume`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({}),
  });
  assert.equal(postRes.status, 200);
  const postData = await postRes.json();
  assert.equal(postData.run.id, started.id);
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.outcome, 'ok');
});

test('P1-7 接力续跑：即使 run.synthesize 记录为 true 也不会额外触发汇总', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = [];
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push(`${phase}:${harness.id}:${prompt.includes('汇总者') ? 'synth' : 'step'}`);
      if (phase === 1) return harness.id === 'a' ? failed(harness) : ok(harness, 'x');
      return ok(harness, '重跑完成');
    },
  });
  const started = await orchestrator.start({
    prompt: '接力不汇总',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: true,
    cwd: dir,
  });
  await waitRun(store, started.id);
  const plan = await orchestrator.stepResumePlanOf(started.id);
  assert.equal(plan.synthesize.enabled, false, '接力模式不应展示/触发汇总');
  phase = 2;
  calls = [];
  await orchestrator.rerunIncompleteSteps(started.id);
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.synthesis, null);
  assert.ok(
    calls.every((item) => item.endsWith(':step')),
    '重跑不应调用汇总模型',
  );
  assert.ok(calls.length <= 2);
});

test('P1-7 硬件隔离不回退：重跑拒绝无确认的完全访问与无法维持的沙箱/资源上限', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harness = makeHarness('a', '甲');
  const baseConfig = () => ({
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
    findHarness: (id) => (id === harness.id ? harness : null),
    runtimeSecrets: () => ({}),
  });
  const makeFailedRun = (id, permission) => {
    const run = store.createRun({
      prompt: '隔离测试',
      mode: 'broadcast',
      cwd: dir,
      harnessIds: ['a'],
      ...(permission ? { permission } : {}),
    });
    store.updateRun(run.id, {
      state: 'COMPLETED',
      outcome: 'partial',
    });
    const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
    store.updateStep(run.id, step.id, {
      state: 'FAILED',
      reason: 'empty_output',
      output: '',
      error: '没有输出',
      ...(id === 'full'
        ? {}
        : {
            sandbox: { mode: 'enforced', mechanism: 'bwrap', allowNetwork: false },
            limits: { mode: 'enforced', backend: 'systemd-run', limits: { memoryMb: 256 } },
          }),
    });
    return run;
  };
  const orchestrator = new Orchestrator({
    store,
    config: baseConfig(),
    board: null,
    // 确定性模拟「本机没有可用沙箱/资源上限机制」，避免在装了 bwrap 的 Linux CI 上放行。
    sandboxProbe: () => ({
      platform: 'test',
      best: '',
      levels: [],
      note: '本机没有可用机制',
      mechanisms: [],
    }),
    limitsProbe: () => ({ available: false, runtime: false, note: '本机没有可用机制' }),
    execute: async ({ harness: h }) => ok(h, 'ok'),
  });
  const fullRun = makeFailedRun('full', {
    mode: 'full',
    roots: [dir],
    source: 'task',
    acknowledgedAt: '2026-12-24T00:00:00.000Z',
  });
  await assert.rejects(
    () => orchestrator.rerunIncompleteSteps(fullRun.id),
    (error) =>
      error instanceof HttpError &&
      ['full_access_disabled', 'full_access_unacknowledged'].includes(error.code),
    '完全访问运行重跑必须重新确认',
  );
  assert.notEqual(store.get(fullRun.id).state, 'RUNNING');

  const strictRun = makeFailedRun('strict');
  await assert.rejects(
    () => orchestrator.rerunIncompleteSteps(strictRun.id),
    (error) =>
      error instanceof HttpError &&
      ['sandbox_unavailable', 'resource_limits_unavailable'].includes(error.code),
    '原运行处于强制隔离/资源上限时，重跑不能静默降级',
  );
  assert.notEqual(store.get(strictRun.id).state, 'RUNNING');
});

test('P1-7 项目范围：已归档项目的运行拒绝原地重跑', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harness = makeHarness('a', '甲');
  const run = store.createRun({
    prompt: '项目归档',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
    projectId: 'prj_archived01',
  });
  store.updateRun(run.id, { state: 'COMPLETED', outcome: 'partial' });
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, { state: 'FAILED', reason: 'empty_output', error: '无', output: '' });
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    projects: {
      get: (id) => (id === 'prj_archived01' ? { id, archivedAt: '2026-12-24T00:00:00.000Z' } : null),
      rootsFor: () => [dir],
    },
    execute: async () => ok(harness, 'x'),
  });
  await assert.rejects(
    () => orchestrator.rerunIncompleteSteps(run.id),
    (error) => error instanceof HttpError && error.code === 'project_archived',
  );
  assert.notEqual(store.get(run.id).state, 'RUNNING');
});

test('P1-7 import 与预算恢复保留原上限和已消耗用量', async () => {
  const snapshot = {
    policy: 'stop',
    limits: { maxDurationMs: 600_000, maxOutputChars: 10_000 },
    elapsedMs: 120_000,
    steps: 3,
    usage: [
      { key: 'maxOutputChars', used: 500 },
      { key: 'maxAgents', used: 2 },
      { key: 'maxRounds', used: 1 },
      { key: 'maxConcurrent', used: 2 },
    ],
    tokens: { value: 1234, source: 'measured', note: 'tokens' },
    cost: { value: null, source: 'unknown', note: '' },
  };
  const budget = restoreBudget(snapshot, { now: () => 1_000_000 });
  const json = budget.toJSON();
  assert.equal(json.limits.maxDurationMs, 600_000);
  assert.equal(json.limits.maxOutputChars, 10_000);
  assert.equal(json.steps, 3);
  assert.ok(json.elapsedMs >= 120_000);
  assert.equal(json.tokens.value, 1234);
  assert.equal(json.tokens.source, 'measured');
  assert.equal(json.cost.source, 'unknown');
});

test('P1-7 原 owner 已退出的运行：原地重跑后 ownerPid 必须归当前进程，跨进程取消走通道而不是假取消', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harness = makeHarness('a', '甲');
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let phase = 1;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness], [dir]),
    board: null,
    dataDir: dir,
    execute: async ({ harness: h, signal }) => {
      if (phase === 1) return failed(h, 'empty_output');
      await Promise.race([
        gate,
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
      ]);
      return signal.aborted
        ? {
            state: 'CANCELLED',
            reason: 'cancelled',
            output: '',
            exitCode: 0,
            durationMs: 1,
            error: '已取消',
            truncated: false,
            stdinMode: false,
          }
        : ok(h, '完成');
    },
  });
  const started = await orchestrator.start({
    prompt: '旧 owner',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);
  // 模拟创建该运行的进程已经退出（新进程接手前 ownerPid 指向不存在的 pid）。
  store.get(started.id).ownerPid = 999_999_999;
  phase = 2;
  await orchestrator.rerunIncompleteSteps(started.id);
  const running = store.get(started.id);
  assert.equal(running.ownerPid, process.pid, '重跑必须把 ownerPid 改写成当前进程');
  // 另一个仍存活的进程持有记录时：请求方只能写通道标记，不能在本地假装已取消。
  const ownerPid = process.ppid;
  store.get(started.id).ownerPid = ownerPid;
  const ownerChannel = createCancelChannel({
    dataDir: dir,
    pid: ownerPid,
    token: 'e'.repeat(48),
  });
  ownerChannel.registerOwner();
  t.after(() => ownerChannel.disposeOwnerFile());
  const foreignResult = orchestrator.requestForeignCancel(started.id);
  assert.equal(foreignResult.requested, true);
  assert.equal(store.get(started.id).state, 'RUNNING', '跨进程取消请求不能直接改写状态');
  assert.equal(
    fs.existsSync(path.join(dir, 'cancel', `req-${started.id}.json`)),
    true,
    '应写入持久的本地取消标记',
  );
  fs.rmSync(path.join(dir, 'cancel', `req-${started.id}.json`), { force: true });
  ownerChannel.disposeOwnerFile();
  // 恢复当前进程为 owner 并验证通道能真正取消。
  store.get(started.id).ownerPid = process.pid;
  assert.equal(
    orchestrator.cancelChannel.requestCancel({ runId: started.id, ownerPid: process.pid }).ok,
    true,
  );
  orchestrator._pollCancelChannel();
  releaseGate();
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'CANCELLED');
});

test('P1-7 并发与取消：重跑期间拒绝并发请求，取消后终态保持 CANCELLED', async (t) => {
  const dir = tempDir();
  const store = tempStore(t, dir);
  const harness = makeHarness('a', '甲');
  let phase = 1;
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness], [dir]),
    board: null,
    execute: async ({ harness: h, signal }) => {
      if (phase === 1) return failed(h, 'empty_output');
      await Promise.race([
        gate,
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
      ]);
      if (signal.aborted) {
        return {
          state: 'CANCELLED',
          reason: 'cancelled',
          output: '',
          exitCode: 0,
          durationMs: 1,
          error: '已取消',
          truncated: false,
          stdinMode: false,
        };
      }
      return ok(h, '完成了');
    },
  });
  const started = await orchestrator.start({
    prompt: '取消测试',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);
  phase = 2;
  await orchestrator.rerunIncompleteSteps(started.id);
  await assert.rejects(
    () => orchestrator.rerunIncompleteSteps(started.id),
    (error) => error instanceof HttpError && ['run_active', 'step_rerun_in_progress'].includes(error.code),
    '重跑进行中必须拒绝并发请求',
  );
  // 等待新步骤已经进入运行中再取消
  for (let i = 0; i < 100; i += 1) {
    const run = store.get(started.id);
    if (run?.steps?.some((step) => !step.supersededBy && step.state === 'RUNNING')) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  orchestrator.cancel(started.id);
  releaseGate();
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'CANCELLED');
  assert.equal(done.cancelled, true);
});
