/**
 * C4：决定闸门自动超时。
 * 覆盖配置清洗/兼容、等待器定时器与竞态、cancel/complete 两种策略、
 * 不伪造 userDecision、旧记录/孤儿语义及设置页静态接线。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DECISION_GATE_TIMEOUT_DEFAULT,
  DECISION_GATE_TIMEOUT_MAX,
  DECISION_GATE_TIMEOUT_MIN,
  createDecisionGates,
  sanitizeDecisionGate,
} from '../src/decision-gate.js';
import { ConfigStore } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function tempDir(t, prefix = 'icolink-gate-timeout-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 30_000 };
}
function fakeConfig(harnesses, roots, decisionGate) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 30_000, workspaceRoots: roots, decisionGate },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}
const okStep = (_harness, output = '完成') => ({
  state: 'COMPLETED',
  reason: 'ok',
  output,
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: false,
});
const failedStep = (_harness) => ({
  state: 'FAILED',
  reason: 'error',
  output: '',
  exitCode: 1,
  durationMs: 3,
  error: '失败',
  truncated: false,
  stdinMode: false,
});

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('条件没有在预期时间内满足');
}

test('C4 配置清洗：默认 30 分钟/cancel，夹紧 1 分钟–7 天，0=不限，非法回落', (t) => {
  assert.equal(DECISION_GATE_TIMEOUT_DEFAULT, 1_800_000);
  assert.equal(DECISION_GATE_TIMEOUT_MIN, 60_000);
  assert.equal(DECISION_GATE_TIMEOUT_MAX, 604_800_000);
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json');
  const config = new ConfigStore(file, path.join(dir, 'capabilities.json'));
  assert.deepEqual(config.settings.decisionGate, {
    enabled: false,
    timeoutMs: 1_800_000,
    onTimeout: 'cancel',
  });

  config.updateSettings({ decisionGate: { enabled: true } });
  assert.deepEqual(config.settings.decisionGate, {
    enabled: true,
    timeoutMs: 1_800_000,
    onTimeout: 'cancel',
  });
  config.updateSettings({ decisionGate: { enabled: true, timeoutMs: 0 } });
  assert.equal(config.settings.decisionGate.timeoutMs, 0);
  config.updateSettings({ decisionGate: { enabled: true, timeoutMs: 1 } });
  assert.equal(config.settings.decisionGate.timeoutMs, 60_000);
  config.updateSettings({ decisionGate: { enabled: true, timeoutMs: 999_999_999 } });
  assert.equal(config.settings.decisionGate.timeoutMs, 604_800_000);
  config.updateSettings({ decisionGate: { enabled: true, timeoutMs: 120_000, onTimeout: 'complete' } });
  assert.equal(config.settings.decisionGate.timeoutMs, 120_000);
  assert.equal(config.settings.decisionGate.onTimeout, 'complete');
  config.updateSettings({ decisionGate: { enabled: true, timeoutMs: -5, onTimeout: 'bogus' } });
  assert.equal(config.settings.decisionGate.timeoutMs, 1_800_000);
  assert.equal(config.settings.decisionGate.onTimeout, 'cancel');
  config.updateSettings({ decisionGate: { enabled: 'yes' } });
  assert.equal(config.settings.decisionGate.enabled, false);

  // 旧配置只有 enabled:true，加载后自动获得默认 30 分钟超时与 cancel 策略。
  const legacyFile = path.join(dir, 'legacy.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, settings: { decisionGate: { enabled: true } } }));
  const legacy = new ConfigStore(legacyFile, path.join(dir, 'legacy-cap.json'));
  assert.deepEqual(legacy.settings.decisionGate, {
    enabled: true,
    timeoutMs: 1_800_000,
    onTimeout: 'cancel',
  });
});

test('C4 闸门快照清洗：新字段白名单、旧记录缺字段保持兼容', () => {
  const raw = sanitizeDecisionGate({
    required: true,
    pending: true,
    requestedAt: '2026-12-25T00:00:00.000Z',
    timeoutMs: 120_000,
    timeoutAction: 'complete',
    expiresAt: '2026-12-25T00:02:00.000Z',
    timedOut: true,
    evil: 'drop',
  });
  assert.equal(raw.timeoutMs, 120_000);
  assert.equal(raw.timeoutAction, 'complete');
  assert.equal(raw.expiresAt, '2026-12-25T00:02:00.000Z');
  assert.equal(raw.timedOut, true);
  assert.equal('evil' in raw, false);
  const legacy = sanitizeDecisionGate({
    required: true,
    pending: true,
    requestedAt: '2026-12-24T00:00:00.000Z',
  });
  assert.equal(legacy.pending, true);
  assert.equal(legacy.timedOut, false);
  assert.equal(legacy.timeoutAction, '');
  assert.equal(legacy.expiresAt, '');
  const bogus = sanitizeDecisionGate({
    timeoutMs: -3,
    timeoutAction: 'auto-accept',
    expiresAt: 'not-a-date',
  });
  assert.equal(bogus.timeoutMs, 0);
  assert.equal(bogus.timeoutAction, '');
  assert.equal(bogus.expiresAt, '');
});

test('C4 等待器：timer unref、超时取消/按原判定、用户决定先到与幂等清理', async () => {
  const timers = [];
  let cleared = [];
  const gates = createDecisionGates({
    schedule: (fn, ms) => {
      let unrefCalled = false;
      const handle = {
        fn,
        ms,
        unref() {
          unrefCalled = true;
        },
      };
      handle.wasUnref = () => unrefCalled;
      timers.push(handle);
      return handle;
    },
    cancelSchedule: (handle) => {
      cleared.push(handle);
      handle.cancelled = true;
    },
  });
  const cancelledPromise = gates.wait('run_timeout001', { timeoutMs: 1000, onTimeout: 'cancel' });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].wasUnref(), true, 'timer 必须 unref');
  assert.equal(timers[0].ms, 1000);
  timers[0].fn();
  const cancelledResult = await cancelledPromise;
  assert.equal(cancelledResult.timedOut, true);
  assert.equal(cancelledResult.cancelled, true);
  assert.equal(cancelledResult.decision, '');
  assert.equal(cancelledResult.timeoutAction, 'cancel');
  assert.equal(gates.resolve('run_timeout001', { decision: 'accepted' }), null, '超时后 resolve 返回 null');
  gates.finish('run_timeout001');
  assert.ok(cleared.includes(timers[0]), 'finish 清理 timer');

  for (const action of ['complete']) {
    cleared = [];
    const pending = gates.wait('run_timeout002', { timeoutMs: 500, onTimeout: action });
    const timer = timers[timers.length - 1];
    timer.fn();
    const result = await pending;
    assert.equal(result.timedOut, true);
    assert.equal(result.cancelled, false);
    assert.equal(result.decision, '');
    assert.equal(result.timeoutAction, 'complete');
    gates.finish('run_timeout002');
    assert.ok(cleared.includes(timer));
  }

  cleared = [];
  const raced = gates.wait('run_timeout003', { timeoutMs: 1000, onTimeout: 'cancel' });
  const raceTimer = timers[timers.length - 1];
  const done = gates.resolve('run_timeout003', { decision: 'accepted', note: '先到' });
  assert.ok(cleared.includes(raceTimer), '用户决定先到必须清 timer');
  assert.deepEqual(await raced, { decision: 'accepted', note: '先到' });
  raceTimer.fn();
  assert.equal(gates.resolve('run_timeout003', { decision: 'rejected' }), null);
  gates.finish('run_timeout003', { state: 'COMPLETED' });
  assert.equal((await done).state, 'COMPLETED');

  // timeoutMs=0 不创建定时器
  const before = timers.length;
  cleared = [];
  const unlimited = gates.wait('run_timeout004', { timeoutMs: 0, onTimeout: 'cancel' });
  assert.equal(timers.length, before);
  gates.resolve('run_timeout004', { cancelled: true });
  await unlimited;
  assert.ok(cleared.length === 0, 'timeoutMs=0 无定时器可清理');

  // 非法 timeoutMs（NaN/负数/字符串）按防御性默认 30 分钟处理，不能静默变成不限时。
  for (const [label, bad] of [
    ['NaN', NaN],
    ['负数', -5],
    ['字符串', 'bogus'],
  ]) {
    cleared = [];
    const name = `run_timeout005_${label}`;
    const defended = gates.wait(name, { timeoutMs: bad, onTimeout: 'cancel' });
    const defendedTimer = timers[timers.length - 1];
    assert.equal(timers.length > 0 && defendedTimer?.ms, 1_800_000, `${label} 应回落默认 30 分钟定时器`);
    assert.equal(defendedTimer.wasUnref(), true);
    gates.resolve(name, { cancelled: true });
    await defended;
    assert.ok(cleared.includes(defendedTimer), `${label} 定时器在 resolve 后清理`);
  }
});

test('C4 编排超时 cancel：进入 CANCELLED、pending=false/timedOut=true、不伪造 userDecision', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true, timeoutMs: 30, onTimeout: 'cancel' }),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_timeout001',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.state === 'CANCELLED');
  const run = store.get(started.id);
  assert.equal(run.state, 'CANCELLED');
  assert.equal(run.userDecision == null, true, '超时不能伪造用户确认');
  assert.equal(run.decisionGate.pending, false);
  assert.equal(run.decisionGate.timedOut, true);
  assert.equal(run.decisionGate.cancelled, true);
  assert.equal(run.decisionGate.decision, '');
  assert.equal(run.decisionGate.timeoutMs, 30);
  assert.equal(run.decisionGate.timeoutAction, 'cancel');
  assert.ok(run.decisionGate.expiresAt);
  assert.ok(run.decisionGate.resolvedAt);
  assert.match(run.note, /超时/);
  assert.ok(run.noteParts.some((part) => part.code === 'decision_gate_timeout_cancel'));
  assert.equal(orchestrator.resolveDecisionGate(started.id, { decision: 'accepted' }), null);
});

test('C4 编排超时 complete：按原 verdict 收尾、不写 userDecision、note 含结构化说明', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true, timeoutMs: 30, onTimeout: 'complete' }),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_timeout002',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.state === 'COMPLETED');
  const run = store.get(started.id);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.userDecision == null, true);
  assert.equal(run.decisionGate.pending, false);
  assert.equal(run.decisionGate.timedOut, true);
  assert.equal(run.decisionGate.cancelled, false);
  assert.equal(run.decisionGate.timeoutAction, 'complete');
  assert.match(run.note, /超时/);
  assert.match(run.note, /未记录用户确认/);
  assert.match(run.note, /按原判定/);
  assert.ok(run.noteParts.some((part) => part.code === 'decision_gate_timeout_complete'));

  // 原判定是 FAILED 时同样按原判定收尾，不被超时策略改成 COMPLETED。
  const failing = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true, timeoutMs: 30, onTimeout: 'complete' }),
    board: null,
    execute: async ({ harness }) => failedStep(harness),
  });
  const failedRun = await failing.start({
    prompt: '会失败',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_timeout003',
    cwd: dir,
  });
  await waitFor(() => ['FAILED', 'COMPLETED'].includes(store.get(failedRun.id)?.state));
  assert.equal(store.get(failedRun.id).state, 'FAILED');
  assert.equal(store.get(failedRun.id).userDecision == null, true);
  assert.equal(store.get(failedRun.id).decisionGate.timedOut, true);
});

test('C4 编排快照防御：超大 timeoutMs 夹紧到 7 天上限，取消路径语义不变', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true, timeoutMs: 10 ** 12, onTimeout: 'cancel' }),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '超时上限',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_timeout005',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.decisionGate?.pending === true);
  const gate = store.get(started.id).decisionGate;
  assert.equal(gate.timeoutMs, 604_800_000, '快照 timeoutMs 必须夹紧到 7 天');
  assert.ok(Date.parse(gate.expiresAt) <= Date.now() + 604_800_000 + 5_000, 'expiresAt 同步夹紧');
  // 未夹紧时 Node 会把 >2^31-1 的 setTimeout 压成 ~1ms 立即超时；夹紧后必须仍在等待。
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(store.get(started.id).decisionGate.pending, true, '7 天内的 run 不能被立即超时');
  assert.notEqual(store.get(started.id).state, 'CANCELLED');
  await orchestrator.cancel(started.id);
  await waitFor(() => store.get(started.id)?.state === 'CANCELLED');
  const run = store.get(started.id);
  assert.equal(run.decisionGate.timedOut, false, '手动取消不算超时');
  assert.equal(run.userDecision == null, true);
});

test('C4 编排竞态：超时前用户决定仍记录确认；超时后不能覆盖终态', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { enabled: true, timeoutMs: 120, onTimeout: 'cancel' }),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '竞态',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    workflowId: 'wf_timeout004',
    cwd: dir,
  });
  await waitFor(() => store.get(started.id)?.decisionGate?.pending === true);
  const finalRun = await orchestrator.resolveDecisionGate(started.id, {
    decision: 'accepted',
    note: '及时确认',
  });
  assert.equal(finalRun.state, 'COMPLETED');
  assert.equal(finalRun.userDecision.decision, 'accepted');
  assert.equal(finalRun.decisionGate.timedOut, false);
  await new Promise((resolve) => setTimeout(resolve, 180));
  const later = store.get(started.id);
  assert.equal(later.state, 'COMPLETED');
  assert.equal(later.decisionGate.pending, false);
  assert.equal(later.decisionGate.timedOut, false);
  assert.equal(later.userDecision.decision, 'accepted');
});

test('C4 设置页静态接线与文案：超时分钟输入、超时动作下拉及英文映射存在', () => {
  const html = read('public/index.html');
  for (const needle of [
    'id="set-decision-timeout"',
    'id="set-decision-timeout-action"',
    'value="cancel"',
    'value="complete"',
  ]) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  const ui = read('public/app/ui.js');
  assert.match(ui, /setDecisionTimeout/);
  assert.match(ui, /setDecisionTimeoutAction/);
  const settings = read('public/app/controllers/settings.js');
  assert.match(settings, /timeoutMs/);
  assert.match(settings, /onTimeout/);
  const i18n = read('public/i18n.js');
  for (const key of [
    '决定等待超时（分钟）',
    '超时后取消运行',
    '超时后按原判定收尾',
    '等待用户决定超时（{minutes} 分钟），已自动取消运行',
    '等待用户决定超时（{minutes} 分钟），未记录用户确认，按原判定收尾',
  ]) {
    assert.ok(i18n.includes(key), `i18n.js 缺少中文键：${key}`);
  }
});
