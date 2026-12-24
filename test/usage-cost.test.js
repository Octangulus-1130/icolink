/**
 * P1-3a：费用三态（measured / estimated / unknown）。
 *
 * 回归背景：只有 Token、没有价格数据时，旧实现会把 cost 写成
 * `{ value: 0, source: 'measured' }`，界面显示成确定的 $0.0000。
 * 这里同时钉住：
 * - noteUsage / addUsage 在 null 用量下不得退化成 0；
 * - sanitizeBudget 读取旧记录时能识别「只有 Token 回报」的误报 0；
 * - 统计按 measured / estimated / unknown 三态计数，三者不混在一起。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { RunBudget } from '../src/budget.js';
import { sanitizeBudget } from '../src/store/sanitizers.js';
import { buildStats } from '../src/stats.js';

const NOW = Date.parse('2026-12-24T04:00:00.000Z');

test('P1-3a noteUsage：只有 Token、没有价格时 cost 保持 unknown，不写 measured 0', () => {
  const budget = new RunBudget({ limits: {} });
  budget.noteUsage({ tokens: 300, costUsd: null, source: 'measured', note: 'Harness 回报的 token 用量' });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, 300);
  assert.equal(snap.tokens.source, 'measured');
  assert.equal(snap.cost.value, null);
  assert.equal(snap.cost.source, 'unknown');
  const costRow = snap.usage.find((row) => row.key === 'maxCostUsd');
  assert.equal(costRow.used, null);
  assert.equal(costRow.source, 'unknown');
  assert.equal(costRow.text, '未知');
});

test('P1-3a noteUsage：null / 空串用量不被 Number(null) 变成 0', () => {
  const budget = new RunBudget({ limits: {} });
  budget.noteUsage({ tokens: null, costUsd: null, source: 'measured' });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, null);
  assert.equal(snap.tokens.source, 'unknown');
  assert.equal(snap.cost.value, null);
  assert.equal(snap.cost.source, 'unknown');
});

test('P1-3a addUsage：累加只有 token 的步骤后 cost 仍是 unknown', () => {
  const budget = new RunBudget({ limits: {} });
  budget.addUsage({ tokens: 120, costUsd: null, source: 'measured', note: 'DSH 回报的 token 用量' });
  budget.addUsage({ tokens: 80, costUsd: null, source: 'measured' });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, 200);
  assert.equal(snap.tokens.source, 'measured');
  assert.equal(snap.cost.value, null);
  assert.equal(snap.cost.source, 'unknown');
});

test('P1-3a addUsage：显式费用保持 measured，估算费用保持 estimated', () => {
  const measured = new RunBudget({ limits: {} });
  measured.addUsage({ tokens: 100, costUsd: 0.02, source: 'measured' });
  assert.equal(measured.toJSON().cost.value, 0.02);
  assert.equal(measured.toJSON().cost.source, 'measured');

  const estimated = new RunBudget({ limits: {} });
  estimated.addUsage({ tokens: 100, costUsd: null, source: 'measured' });
  estimated.addUsage({ tokens: 100, costUsd: 0.03, source: 'estimated' });
  assert.equal(estimated.toJSON().cost.source, 'estimated');
  assert.equal(estimated.toJSON().cost.value, 0.03);
});

test('P1-3a sanitizeBudget：旧记录 cost=0 measured + token 注记修正为 unknown', () => {
  const legacy = sanitizeBudget({
    policy: 'stop',
    limits: {},
    tokens: { value: 898523, source: 'measured', note: 'Harness 回报的 token 用量' },
    cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
    usage: [
      {
        key: 'maxTokens',
        label: 'Token 用量',
        unit: 'token',
        limit: null,
        used: 898523,
        source: 'measured',
        status: 'unset',
        note: 'Harness 回报的 token 用量',
        text: '898,523',
      },
      {
        key: 'maxCostUsd',
        label: '费用',
        unit: 'USD',
        limit: null,
        used: 0,
        source: 'measured',
        status: 'unset',
        note: 'Harness 回报的 token 用量',
        text: '$0.0000',
      },
    ],
  });
  assert.equal(legacy.tokens.value, 898523);
  assert.equal(legacy.tokens.source, 'measured');
  assert.equal(legacy.cost.value, null);
  assert.equal(legacy.cost.source, 'unknown');
  assert.match(legacy.cost.note, /Token/);
  const costRow = legacy.usage.find((row) => row.key === 'maxCostUsd');
  assert.equal(costRow.used, null);
  assert.equal(costRow.source, 'unknown');
  assert.equal(costRow.text, '未知');
});

test('P1-3a 真实回报 $0 带费用注记，reload 后仍保留 measured', () => {
  const budget = new RunBudget({ limits: {} });
  budget.addUsage({
    tokens: 100,
    costUsd: 0,
    source: 'measured',
    note: 'Harness 回报的 token 用量',
    costNote: 'Harness 回报的费用',
  });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, 100);
  assert.equal(snap.cost.value, 0);
  assert.equal(snap.cost.source, 'measured');
  assert.equal(snap.cost.note, 'Harness 回报的费用');
  const reloaded = sanitizeBudget(snap);
  assert.equal(reloaded.cost.value, 0);
  assert.equal(reloaded.cost.source, 'measured');
});

test('P1-3a sanitizeBudget：真正回报 $0 的费用仍保留 measured', () => {
  const explicit = sanitizeBudget({
    policy: 'stop',
    limits: {},
    tokens: { value: 10, source: 'measured', note: 'Harness 回报的 token 用量' },
    cost: { value: 0, source: 'measured', note: 'Harness 回报的费用' },
  });
  assert.equal(explicit.cost.value, 0);
  assert.equal(explicit.cost.source, 'measured');
});

function runRecord(id, budget, extra = {}) {
  return {
    id,
    projectId: 'prj_ab12cd34',
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-23T04:00:00.000Z',
    startedAt: '2026-12-23T04:00:00.000Z',
    endedAt: '2026-12-23T04:01:00.000Z',
    graph: { tasks: [] },
    steps: [],
    budget,
    ...extra,
  };
}

test('P1-3a 统计：费用三态区分 measured / estimated / unknown，旧 0 元误报不计入已知', () => {
  const stats = buildStats(
    [
      runRecord('run_cost0001', {
        tokens: { value: 100, source: 'measured', note: 'Harness 回报的 token 用量' },
        cost: { value: 0.02, source: 'measured', note: 'Harness 回报的费用' },
      }),
      runRecord('run_cost0002', {
        tokens: { value: 200, source: 'measured', note: 'Harness 回报的 token 用量' },
        cost: { value: 0.05, source: 'estimated', note: '按单价估算，不是账单金额' },
      }),
      runRecord('run_cost0003', {
        tokens: { value: 300, source: 'measured', note: 'Harness 回报的 token 用量' },
        cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
      }),
      runRecord('run_cost0004', {
        tokens: { value: null, source: 'unknown', note: '该 CLI 没有回报 token 用量' },
        cost: { value: null, source: 'unknown', note: '没有用量数据，无法计算费用' },
      }),
    ],
    { days: 30, now: NOW },
  );
  const cost = stats.overall.cost;
  assert.equal(cost.known, true);
  assert.equal(cost.value, 0.07, '只累加 measured 与 estimated，不把旧 0 元误报算进去');
  assert.equal(cost.measuredRuns, 1);
  assert.equal(cost.estimatedRuns, 1);
  assert.equal(cost.unknownRuns, 2, '旧 measured 0 + token 注记按 unknown 计');
  assert.equal(cost.source, 'mixed');
  assert.equal(cost.runsWithData, 2);
  assert.equal(stats.overall.tokens.measuredRuns, 3);
  assert.equal(stats.overall.tokens.unknownRuns, 1);
  assert.equal(stats.overall.tokens.source, 'measured');

  const workflowRow = stats.byWorkflowVersion[0];
  assert.equal(workflowRow.resources.cost.measuredRuns, 1);
  assert.equal(workflowRow.resources.cost.estimatedRuns, 1);
  assert.equal(workflowRow.resources.cost.unknownRuns, 2);
});
