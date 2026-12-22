/**
 * P-310：Agent 性能统计。
 *
 * 这组测试的核心不是「算得对不对」，而是**不知道的时候有没有说实话**：
 * 没有复核记录时通过率必须是 null（不是 100%），没有费用数据时费用必须
 * 是 unknown（不是 0），时间范围为空时 overall 必须标记 insufficient。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { UNTYPED, buildStats, resolveRange } from '../src/stats.js';

const NOW = Date.parse('2026-12-08T04:00:00.000Z');

function run(overrides = {}) {
  return {
    id: 'run_stats0001',
    projectId: 'prj_ab12cd34',
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-07T04:00:00.000Z',
    startedAt: '2026-12-07T04:00:00.000Z',
    endedAt: '2026-12-07T04:01:00.000Z',
    prompt: '这段指令不该出现在统计里',
    graph: { tasks: [] },
    steps: [],
    budget: {},
    ...overrides,
  };
}

function task(overrides = {}) {
  return {
    id: 'task-001',
    title: '任务标题不该出现在统计里',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    attempts: 1,
    requires: ['code'],
    reviews: [],
    artifacts: [],
    ...overrides,
  };
}

function step(overrides = {}) {
  return {
    id: 'stp_01',
    harnessId: 'alpha',
    state: 'COMPLETED',
    durationMs: 100,
    reason: '',
    output: '这段输出不该出现在统计里',
    ...overrides,
  };
}

test('P-310 没有运行记录时不编造比率', () => {
  const stats = buildStats([], { days: 30, now: NOW });
  assert.equal(stats.insufficient, true);
  assert.equal(stats.overall.runs.total, 0);
  assert.equal(stats.overall.tasks.successRate, null);
  assert.equal(stats.overall.reviewer.passRate, null);
  assert.equal(stats.overall.execution.avgDurationMs, null);
  assert.equal(stats.overall.tokens.known, false);
  assert.equal(stats.overall.cost.known, false);
});

test('P-310 从真实记录聚合任务、复核、超时与资源', () => {
  const first = run({
    graph: {
      tasks: [
        task({
          id: 'task-001',
          status: 'COMPLETED',
          attempts: 2,
          reviews: [{ status: 'PASS', independenceOk: true }],
        }),
        task({ id: 'task-002', status: 'FAILED', assignedHarness: 'beta', attempts: 1, requires: ['code'] }),
      ],
    },
    steps: [
      step({ harnessId: 'alpha', durationMs: 100, output: 'abc' }),
      step({ harnessId: 'beta', durationMs: 300, reason: '执行超时', output: 'de' }),
    ],
    budget: {
      tokens: { value: 100 },
      cost: { value: 0.01 },
    },
  });
  const second = run({
    id: 'run_stats0002',
    createdAt: '2026-12-01T04:00:00.000Z',
    startedAt: '2026-12-01T04:00:00.000Z',
    endedAt: '2026-12-01T04:00:30.000Z',
    graph: { tasks: [task({ id: 'task-003', requires: [], assignedHarness: 'alpha' })] },
    steps: [step({ harnessId: 'alpha', durationMs: 50, output: 'xy' })],
    budget: {},
  });

  const stats = buildStats([first, second], { days: 30, now: NOW });
  assert.equal(stats.insufficient, false);
  assert.equal(stats.overall.runs.total, 2);
  assert.equal(stats.overall.runs.avgDurationMs, (60_000 + 30_000) / 2);
  assert.equal(stats.overall.tasks.total, 3);
  assert.equal(stats.overall.tasks.completed, 2);
  assert.equal(stats.overall.tasks.failed, 1);
  assert.equal(stats.overall.tasks.successRate, 2 / 3);
  assert.equal(stats.overall.tasks.retries, 1);
  assert.equal(stats.overall.reviewer.reviewed, 1);
  assert.equal(stats.overall.reviewer.passRate, 1);
  assert.equal(stats.overall.execution.steps, 3);
  assert.equal(stats.overall.execution.timeouts, 1);
  assert.equal(stats.overall.execution.timeoutRate, 1 / 3);
  assert.equal(stats.overall.execution.avgDurationMs, (100 + 300 + 50) / 3);
  assert.equal(stats.overall.execution.avgOutputChars, (3 + 2 + 2) / 3);
  assert.equal(stats.overall.tokens.known, true);
  assert.equal(stats.overall.tokens.value, 100);
  assert.equal(stats.overall.cost.known, true);
  assert.equal(stats.overall.cost.value, 0.01);

  const alpha = stats.byHarness.find((item) => item.harnessId === 'alpha');
  assert.equal(alpha.tasks.total, 2);
  assert.equal(alpha.execution.steps, 2);
  const beta = stats.byHarness.find((item) => item.harnessId === 'beta');
  assert.equal(beta.tasks.failed, 1);

  const code = stats.byTaskType.find((item) => item.type === 'code');
  assert.equal(code.tasks.total, 2);
  const untyped = stats.byTaskType.find((item) => item.type === UNTYPED);
  assert.equal(untyped.tasks.total, 1);

  // 隐私：统计里不能出现指令、任务标题或输出正文。
  const serialized = JSON.stringify(stats);
  assert.equal(serialized.includes('这段指令不该出现在统计里'), false);
  assert.equal(serialized.includes('任务标题不该出现在统计里'), false);
  assert.equal(serialized.includes('这段输出不该出现在统计里'), false);
});

test('P-310 按时间范围与项目筛选，范围外的不参与', () => {
  const recent = run({ projectId: 'prj_ab12cd34' });
  const old = run({
    id: 'run_stats0003',
    projectId: 'prj_ab12cd34',
    createdAt: '2026-10-01T04:00:00.000Z',
    startedAt: '2026-10-01T04:00:00.000Z',
    endedAt: '2026-10-01T04:01:00.000Z',
  });
  const otherProject = run({
    id: 'run_stats0004',
    projectId: 'prj_ffffffffffffffff',
    createdAt: '2026-12-07T04:00:00.000Z',
  });

  const last7 = buildStats([recent, old, otherProject], { days: 7, now: NOW });
  assert.equal(last7.overall.runs.total, 2, '7 天窗口内包含另一个项目的那次');

  const scoped = buildStats([recent, old, otherProject], {
    days: 7,
    now: NOW,
    projectId: 'prj_ab12cd34',
  });
  assert.equal(scoped.overall.runs.total, 1);
  assert.equal(scoped.projectId, 'prj_ab12cd34');

  const all = buildStats([recent, old, otherProject], { days: 0, now: NOW });
  assert.equal(all.overall.runs.total, 3, 'days=0 表示不限时间');
});

test('P-310 复核记录不完整时通过率为未知，而不是 100%', () => {
  const stats = buildStats(
    [
      run({
        graph: {
          tasks: [task({ reviews: [] }), task({ id: 'task-002', reviews: [{ status: 'UNREVIEWED' }] })],
        },
      }),
    ],
    { days: 30, now: NOW },
  );
  assert.equal(stats.overall.reviewer.reviewed, 0);
  assert.equal(stats.overall.reviewer.passRate, null);
});

test('P-310 独立复核统计：只有显式 independenceOk===true 的 PASS 才算通过', () => {
  const stats = buildStats(
    [
      run({
        graph: {
          tasks: [
            task({ id: 'task-001', status: 'COMPLETED', reviews: [{ status: 'PASS' }] }),
            task({
              id: 'task-002',
              status: 'COMPLETED',
              reviews: [{ status: 'PASS', independenceOk: false }],
            }),
            task({
              id: 'task-003',
              status: 'COMPLETED',
              reviews: [{ status: 'PASS', independenceOk: 'yes' }],
            }),
            task({
              id: 'task-004',
              status: 'COMPLETED',
              reviews: [{ status: 'PASS', independenceOk: true }],
            }),
            task({
              id: 'task-005',
              status: 'COMPLETED',
              reviews: [{ status: 'REQUEST_CHANGES', independenceOk: true }],
            }),
            task({
              id: 'task-006',
              status: 'FAILED',
              reviews: [{ status: 'REQUEST_CHANGES' }],
            }),
          ],
        },
      }),
    ],
    { days: 30, now: NOW },
  );
  assert.equal(stats.overall.reviewer.reviewed, 2, '只有带显式独立性确认的记录计入复核');
  assert.equal(stats.overall.reviewer.passed, 1);
  assert.equal(stats.overall.reviewer.passRate, 0.5);
  assert.equal(stats.overall.reviewer.unverified, 4, '旧记录/伪造记录按未验证计数');
});

test('P-310 时间范围解析：days=0 不限，显式 from 优先', () => {
  const unlimited = resolveRange({ days: 0 }, NOW);
  assert.equal(unlimited.fromMs, null);
  assert.equal(unlimited.to, '2026-12-08T04:00:00.000Z');

  const explicit = resolveRange({ from: '2026-12-01T00:00:00.000Z', days: 7 }, NOW);
  assert.equal(explicit.from, '2026-12-01T00:00:00.000Z');
});
