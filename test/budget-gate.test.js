/**
 * 预算闸门的单元测试（Batch 5）。
 *
 * 闸门从编排类里抽出来之后，可以用真的 RunBudget + 假 store 直接验证三种处置：
 * stop / degrade / ask（挂起等授权）。以前这些只能通过跑完整运行来观察。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createBudgetGate } from '../src/orchestrator/budget-gate.js';
import { BUDGET_POLICIES, RunBudget } from '../src/budget.js';
import { STATES } from '../src/status.js';

function harness({ policy = BUDGET_POLICIES.STOP, limits = {} } = {}) {
  const runs = new Map();
  const patches = [];
  const aborted = [];
  const runAborted = [];
  const store = {
    get: (id) => runs.get(id) || null,
    updateRun: (id, patch) => {
      patches.push(patch);
      const current = runs.get(id) || { id, state: STATES.RUNNING };
      runs.set(id, { ...current, ...patch });
      return runs.get(id);
    },
  };
  const budgets = new Map();
  runs.set('r1', { id: 'r1', state: STATES.RUNNING });
  budgets.set('r1', new RunBudget({ limits, policy, now: () => 0 }));
  const gate = createBudgetGate({
    budgets,
    store,
    controllersFor: () => [{ abort: () => aborted.push(1) }],
    abortRun: (id) => runAborted.push(id),
  });
  return { gate, runs, patches, aborted, runAborted, budgets };
}

test('闸门：没设预算时直接放行', async () => {
  const { gate } = harness();
  assert.deepEqual(await gate.gate('r1'), { action: 'continue' });
});

test('闸门：degrade 只收口，不标记取消', async () => {
  const { gate, runs, patches, budgets } = harness({
    policy: BUDGET_POLICIES.DEGRADE,
    limits: { maxOutputChars: 1000 },
  });
  budgets.get('r1').noteStep({ outputChars: 5000, durationMs: 10, harnessId: 'a' });
  assert.deepEqual(await gate.gate('r1'), { action: 'degrade' }, '降级要真的不再开新任务');
  assert.equal(runs.get('r1').cancelled, undefined, 'degrade 不是取消');
  const degradePatch = patches.find((patch) => /预算用尽/.test(patch.note || ''));
  assert.ok(degradePatch, '要留下一条「预算用尽」的说明');
  assert.equal(degradePatch.noteParts?.[0]?.code, 'budget_degraded');
  assert.ok(degradePatch.noteParts[0].params.actions.includes('skip_synthesis'));
});

test('闸门：stop 标记取消并 abort 在跑的控制器', async () => {
  const { gate, runs, aborted, runAborted, budgets } = harness({ limits: { maxOutputChars: 1000 } });
  budgets.get('r1').noteStep({ outputChars: 5000, durationMs: 10, harnessId: 'a' });
  assert.deepEqual(await gate.gate('r1'), { action: 'stop' });
  assert.equal(runs.get('r1').cancelled, true);
  assert.equal(runs.get('r1').reason, 'budget_exceeded');
  assert.equal(aborted.length, 1, '已经开跑的进程必须被中止');
  assert.deepEqual(runAborted, ['r1'], '任务图级信号也要中止，否则调度器会继续派发');
});

test('闸门：ask 挂起等授权，grant 之后放行', async () => {
  const { gate, budgets, runs } = harness({ policy: BUDGET_POLICIES.ASK, limits: { maxOutputChars: 1000 } });
  budgets.get('r1').noteStep({ outputChars: 5000, durationMs: 10, harnessId: 'a' });
  const pending = gate.gate('r1');
  // 让 pause 先执行到挂起
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runs.get('r1').cancelled, undefined, '等待授权期间不能被判成取消');
  const result = gate.grant('r1', { maxOutputChars: 9000 });
  assert.ok(result.applied.length > 0);
  assert.deepEqual(await pending, { action: 'continue' }, '授权后闸门应放行');
});

test('闸门：流式 pause 已提前挂起而运行已取消时，gate 不新建 waiter、立即返回 stop', async () => {
  const { gate, budgets, runs } = harness({ policy: BUDGET_POLICIES.ASK, limits: { maxTokens: 100 } });
  const budget = budgets.get('r1');
  budget.addUsage({ tokens: 300, source: 'measured' });
  const decision = budget.evaluate();
  // 模拟流式守卫提前调用 pause 创建 waiter。
  const early = gate.pause('r1', decision);
  // 用户随后取消：cancel() 会落取消标记并 settle 清掉 waiter。
  runs.set('r1', { ...runs.get('r1'), cancelled: true, reason: 'cancel_requested' });
  gate.settle('r1', false);
  await early;
  let timer = null;
  const guarded = await Promise.race([
    gate.gate('r1'),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('gate 在新 waiter 上永久挂起')), 300);
    }),
  ]);
  clearTimeout(timer);
  assert.deepEqual(guarded, { action: 'stop' });
  assert.equal(runs.get('r1').reason, 'cancel_requested', '取消原因不能被预算暂停覆盖');
});

test('闸门：ask 挂起时用户取消 → settle 后闸门返回 stop', async () => {
  const { gate, budgets } = harness({ policy: BUDGET_POLICIES.ASK, limits: { maxOutputChars: 1000 } });
  budgets.get('r1').noteStep({ outputChars: 5000, durationMs: 10, harnessId: 'a' });
  const pending = gate.gate('r1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(gate.settle('r1', false), true, '有等待者时 settle 应命中');
  assert.deepEqual(await pending, { action: 'stop' });
  assert.equal(gate.settle('r1', false), false, '重复 settle 是空操作');
});

test('闸门：deny 等同停止', () => {
  const { gate, budgets, runs, aborted } = harness({
    policy: BUDGET_POLICIES.ASK,
    limits: { maxOutputChars: 1000 },
  });
  budgets.get('r1').noteStep({ outputChars: 5000, durationMs: 10, harnessId: 'a' });
  void gate.gate('r1');
  const result = gate.deny('r1', '不追加');
  assert.equal(result.stopped, true);
  assert.equal(runs.get('r1').cancelled, true);
  assert.equal(aborted.length, 1);
});

test('闸门：ask 授权仍不足时继续暂停，不假装停止；补足后放行', async () => {
  const { gate, runs, budgets } = harness({
    policy: BUDGET_POLICIES.ASK,
    limits: { maxTokens: 100 },
  });
  const budget = budgets.get('r1');
  budget.addUsage({ tokens: 300, source: 'measured' });
  const pending = gate.gate('r1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runs.get('r1').cancelled, undefined);
  // 只加 100：上限变成 200，但已用 300 仍超限，必须重新挂起等待。
  gate.grant('r1', { maxTokens: 100 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runs.get('r1').cancelled, undefined, '授权不足不能把运行标成已取消');
  assert.equal(budget.paused, true);
  // 再补 200：上限 400 > 300，闸门放行。
  gate.grant('r1', { maxTokens: 200 });
  assert.deepEqual(await pending, { action: 'continue' });
});

test('闸门：运行已结束就不能再授权', () => {
  const { gate, runs } = harness({ policy: BUDGET_POLICIES.ASK, limits: { maxOutputChars: 1000 } });
  runs.set('r1', { id: 'r1', state: STATES.COMPLETED, paused: false });
  assert.throws(() => gate.grant('r1', {}), /已经结束/);
});
