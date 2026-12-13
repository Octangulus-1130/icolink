/**
 * F-105：统一任务状态与错误处理。
 *
 * 被测对象：src/status.js 的状态机，以及 src/store.js 里唯一的状态写入入口
 * （#record / finishRun / adoptOrphanRuns / 旧会话读盘迁移）。
 * 现有测试文件里，store 的行为只在 orchestrator.test.js 末尾顺带验过一次
 * 退出原因落盘；没有专门压状态机、终态保护、失败清单或迁移的文件。
 *
 * 用户本轮指令原文：「B06、B07 先推进，完成后一起上传」「上面的未验证项也得做」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, publicRun } from '../src/store.js';
import { STATES, TASK_STATES, canTransition, isActive, isTerminal, normalizeState } from '../src/status.js';

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-status-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能没落盘 */
    }
    // P-301：分文件记录目录也要清理，否则每跑一次套件泄漏几个目录。
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 目录可能没建起来 */
    }
  });
  return { store: new Store(file), file };
}

function makeRun(store) {
  return store.createRun({
    prompt: '做点事',
    mode: 'broadcast',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
  });
}

/* ── 词表 ───────────────────────────────────────────── */

test('F-105 八种基础状态齐全，且只有四种终态', () => {
  assert.deepEqual([...TASK_STATES].sort(), [
    'CANCELLED',
    'COMPLETED',
    'FAILED',
    'PENDING',
    'QUEUED',
    'RETRYING',
    'RUNNING',
    'TIMED_OUT',
  ]);
  const terminal = TASK_STATES.filter((state) => isTerminal(state));
  assert.deepEqual(terminal.sort(), ['CANCELLED', 'COMPLETED', 'FAILED', 'TIMED_OUT']);
  for (const state of TASK_STATES) {
    assert.equal(isActive(state), !isTerminal(state), `${state} 的活跃/终态判定互相矛盾`);
  }
});

test('F-105 旧记录的小写状态能一次翻干净，认不出来的按失败处理', () => {
  const cases = {
    queued: 'QUEUED',
    running: 'RUNNING',
    ok: 'COMPLETED',
    done: 'COMPLETED',
    partial: 'COMPLETED',
    failed: 'FAILED',
    empty: 'FAILED',
    cancelled: 'CANCELLED',
    timeout: 'TIMED_OUT',
    retrying: 'RETRYING',
  };
  for (const [legacy, expected] of Object.entries(cases)) {
    assert.equal(normalizeState(legacy), expected, `${legacy} 的映射不对`);
  }
  // 大写状态本身也要认，读盘和内存走同一个函数。
  assert.equal(normalizeState('RUNNING'), 'RUNNING');
  assert.equal(normalizeState('timed_out'), 'TIMED_OUT');
  // 未知值不能当成「还在跑」，否则界面会永远等下去。
  assert.equal(normalizeState('weird'), 'FAILED');
  assert.equal(normalizeState(undefined), 'FAILED');
});

test('F-105 终态不许无条件跳回进行中', () => {
  for (const terminal of ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']) {
    for (const active of ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING']) {
      assert.equal(canTransition(terminal, active), false, `${terminal} → ${active} 不该被允许`);
    }
  }
  assert.equal(canTransition('RUNNING', 'COMPLETED'), true);
  assert.equal(canTransition('QUEUED', 'RUNNING'), true);
  assert.equal(canTransition('RUNNING', 'RUNNING'), true);
  assert.equal(canTransition(null, 'PENDING'), true);
  assert.equal(canTransition('RUNNING', 'NOT_A_STATE'), false);
});

/* ── 事件与终态保护 ─────────────────────────────────── */

test('F-105 每次状态变化都产生事件，序号连续且带 Harness', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  assert.equal(run.state, 'PENDING');
  assert.equal(run.events.length, 1);
  assert.equal(run.events[0].state, 'PENDING');

  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  assert.equal(step.state, 'PENDING');
  store.updateStep(run.id, step.id, { state: 'QUEUED', waitingOn: 'lane' });
  store.updateStep(run.id, step.id, { state: 'RUNNING' });
  store.updateStep(run.id, step.id, { state: 'COMPLETED', reason: 'ok' });

  const states = run.events.map((event) => event.state);
  assert.deepEqual(states, ['PENDING', 'PENDING', 'QUEUED', 'RUNNING', 'COMPLETED']);
  const seqs = run.events.map((event) => event.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5], '事件序号必须连续，不能跳号');
  const running = run.events.find((event) => event.state === 'RUNNING');
  assert.equal(running.kind, 'step');
  assert.equal(running.harnessId, 'a');
  assert.equal(running.name, '甲');
});

test('F-105 已收尾的运行不会被重新点亮成进行中', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  store.finishRun(run.id, 'COMPLETED', '跑完了', 'ok');
  const endedAt = run.endedAt;

  store.updateRun(run.id, { state: 'RUNNING' });
  assert.equal(run.state, 'COMPLETED', '终态被改回进行中了');
  const last = run.events[run.events.length - 1];
  assert.equal(last.rejected, true, '拒绝也要留下事件，不能静默忽略');
  assert.equal(last.attempted, 'RUNNING');
  assert.equal(last.state, 'COMPLETED');
  assert.equal(run.endedAt, endedAt, '被拒绝的回退不该改动结束时间');
});

test('F-105 单个 Agent 失败只进失败清单，不等于整个任务失败', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  const a = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  const b = store.addStep(run.id, { harnessId: 'b', name: '乙', monogram: '乙' });
  store.updateStep(run.id, a.id, { state: 'COMPLETED', reason: 'ok' });
  store.updateStep(run.id, b.id, { state: 'TIMED_OUT', reason: 'timeout_idle', error: '超时' });
  store.finishRun(run.id, 'COMPLETED', '', 'partial');

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'partial');
  assert.equal(run.failures.length, 1);
  assert.equal(run.failures[0].harnessId, 'b');
  assert.equal(run.failures[0].state, 'TIMED_OUT');
  assert.equal(run.failures[0].reason, 'timeout_idle');
});

test('F-105 全部步骤超时，任务本身是 TIMED_OUT 而不是笼统的失败', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  for (const id of ['a', 'b']) {
    const step = store.addStep(run.id, { harnessId: id, name: id, monogram: id });
    store.updateStep(run.id, step.id, { state: 'TIMED_OUT', reason: 'timeout_idle' });
  }
  store.finishRun(run.id, 'TIMED_OUT', '全超时');
  assert.equal(run.state, 'TIMED_OUT');
  // 超时的 run 没有 outcome：outcome 只描述「跑完了」的结果。
  assert.equal(run.outcome, null);
});

/* ── 数据库迁移与孤儿收敛 ───────────────────────────── */

test('F-105 旧会话文件能读：done/partial/empty 都翻成统一状态', (t) => {
  const file = path.join(os.tmpdir(), `icolink-status-legacy-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已删 */
    }
  });
  const base = {
    prompt: '旧任务',
    mode: 'broadcast',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
    createdAt: new Date().toISOString(),
  };
  const runs = [
    {
      ...base,
      id: 'run_legacy_ok01',
      status: 'done',
      steps: [{ id: 'stp_ok', harnessId: 'a', name: '甲', status: 'ok', reason: 'ok' }],
    },
    {
      ...base,
      id: 'run_legacy_pa02',
      status: 'partial',
      steps: [{ id: 'stp_empty', harnessId: 'a', name: '甲', status: 'empty' }],
    },
    { ...base, id: 'run_legacy_cn03', status: 'cancelled', steps: [] },
  ];
  fs.writeFileSync(file, JSON.stringify({ version: 1, runs }), 'utf8');

  const store = new Store(file);
  const ok = store.get('run_legacy_ok01');
  assert.equal(ok.state, 'COMPLETED');
  assert.equal(ok.outcome, 'ok');
  assert.equal(ok.steps[0].state, 'COMPLETED');

  const partial = store.get('run_legacy_pa02');
  assert.equal(partial.state, 'COMPLETED');
  assert.equal(partial.outcome, 'partial', 'partial 是结果，不是另一个状态');
  assert.equal(partial.steps[0].state, 'FAILED');
  assert.equal(partial.steps[0].reason, 'empty_output', '旧 empty 要补回结构化原因');
  assert.equal(partial.failures.length, 1);

  assert.equal(store.get('run_legacy_cn03').state, 'CANCELLED');
});

test('F-105 孤儿运行收敛时，整棵树都落到终态并留下事件', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, { state: 'RUNNING' });
  store.updateRun(run.id, { state: 'RUNNING' });
  // 把 ownerPid 改成一个不可能存在的进程，模拟上个进程留下的记录。
  run.ownerPid = 999_999;

  const adopted = store.adoptOrphanRuns();
  assert.deepEqual(adopted, [run.id]);
  assert.equal(run.state, 'FAILED');
  assert.equal(step.state, 'FAILED');
  assert.ok(step.endedAt, '孤儿收尾必须补结束时间');
  const last = run.events[run.events.length - 1];
  assert.equal(last.reason, 'orphan');
  assert.equal(last.state, 'FAILED');
});

/* ── 对外快照 ───────────────────────────────────────── */

test('F-105 快照只暴露统一状态，并带上失败清单与最近事件', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, { state: 'FAILED', reason: 'exit_code', error: '退出码 2' });
  store.finishRun(run.id, 'FAILED', '全挂了');
  const view = publicRun(store.get(run.id));

  assert.equal(view.state, 'FAILED');
  assert.equal(view.outcome, null);
  assert.equal(view.status, undefined, '对外快照不应再带旧 status 字段');
  assert.equal(view.steps[0].state, 'FAILED');
  assert.equal(view.steps[0].status, undefined);
  assert.equal(view.failures[0].error, '退出码 2');
  assert.ok(view.events.length >= 3);
  assert.ok(view.updatedAt);
  assert.equal(typeof view.retry, 'object');
});

test('F-105 取消请求本身不改写终态，只标记意图', (t) => {
  const { store } = tempStore(t);
  const run = makeRun(store);
  store.updateRun(run.id, { state: 'RUNNING' });
  store.updateRun(run.id, { cancelled: true, reason: 'cancel_requested' });
  assert.equal(run.state, 'RUNNING', '还没停下时不能提前宣判已停止');
  assert.equal(run.cancelled, true);
  assert.equal(STATES.CANCELLED, 'CANCELLED');
});
