/**
 * 终态判定的矩阵测试（Batch 5）。
 *
 * 规则写在 src/orchestrator/final-verdict.js 顶部；这里逐格钉住，
 * 尤其是三处容易反直觉的地方：主管拆解不算交付物、全跳过的分支不是失败、
 * 任务图结论优先于 step 状态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { finalVerdict } from '../src/orchestrator/final-verdict.js';
import { OUTCOMES, STATES } from '../src/status.js';

const step = (state, extra = {}) => ({ state, deliverable: true, ...extra });
const run = (steps, extra = {}) => ({ steps, cancelled: false, note: '', ...extra });

test('全员成功：COMPLETED + ok', () => {
  const verdict = finalVerdict({ run: run([step(STATES.COMPLETED), step(STATES.COMPLETED)]) });
  assert.equal(verdict.state, STATES.COMPLETED);
  assert.equal(verdict.outcome, OUTCOMES.OK);
});

test('部分失败：COMPLETED + partial', () => {
  const verdict = finalVerdict({
    run: run([step(STATES.COMPLETED), step(STATES.FAILED)]),
  });
  assert.equal(verdict.state, STATES.COMPLETED);
  assert.equal(verdict.outcome, OUTCOMES.PARTIAL);
});

test('全员失败：FAILED，没有 outcome', () => {
  const verdict = finalVerdict({ run: run([step(STATES.FAILED), step(STATES.FAILED)]) });
  assert.equal(verdict.state, STATES.FAILED);
  assert.equal(verdict.outcome, null);
});

test('全员超时：TIMED_OUT 而不是笼统的 FAILED', () => {
  const verdict = finalVerdict({ run: run([step(STATES.TIMED_OUT)]) });
  assert.equal(verdict.state, STATES.TIMED_OUT);
});

test('超时里混了失败：只能算 FAILED', () => {
  const verdict = finalVerdict({ run: run([step(STATES.TIMED_OUT), step(STATES.FAILED)]) });
  assert.equal(verdict.state, STATES.FAILED);
});

test('用户取消优先于其它判定', () => {
  const verdict = finalVerdict({
    run: run([step(STATES.CANCELLED)], { cancelled: true }),
  });
  assert.equal(verdict.state, STATES.CANCELLED);
});

test('主管的拆解不算交付物：三个 worker 全挂仍是 FAILED', () => {
  const verdict = finalVerdict({
    run: run([
      step(STATES.COMPLETED, { deliverable: false }), // 拆解任务
      step(STATES.FAILED),
      step(STATES.FAILED),
    ]),
  });
  assert.equal(verdict.state, STATES.FAILED, '不能因为拆解成功就报「部分完成」');
});

test('只有非交付物时退回看全部 step', () => {
  const verdict = finalVerdict({
    run: run([step(STATES.COMPLETED, { deliverable: false })]),
  });
  assert.equal(verdict.state, STATES.COMPLETED);
});

test('全部因条件不成立跳过：COMPLETED + ok，并留一句说明', () => {
  const verdict = finalVerdict({
    run: run([], {
      graph: { tasks: [{ skipped: true, status: 'COMPLETED' }] },
    }),
  });
  assert.equal(verdict.state, STATES.COMPLETED);
  assert.equal(verdict.outcome, OUTCOMES.OK);
  assert.match(verdict.note, /条件不成立/);
});

test('已经没有 note 时不覆盖用户看到的那句话', () => {
  const verdict = finalVerdict({
    run: run([], { note: '预算用尽', graph: { tasks: [{ skipped: true, status: 'COMPLETED' }] } }),
  });
  assert.equal(verdict.note, '', '已有说明比「全部跳过」更该保留');
});

test('任务图全失败：step 成功也要判 FAILED', () => {
  const verdict = finalVerdict({
    run: run([step(STATES.COMPLETED)]),
    graphOutcome: { ok: false, allFailed: true },
  });
  assert.equal(verdict.state, STATES.FAILED);
});

test('任务图部分失败：降为 partial', () => {
  const verdict = finalVerdict({
    run: run([step(STATES.COMPLETED)]),
    graphOutcome: { ok: false, allFailed: false },
  });
  assert.equal(verdict.state, STATES.COMPLETED);
  assert.equal(verdict.outcome, OUTCOMES.PARTIAL);
});
