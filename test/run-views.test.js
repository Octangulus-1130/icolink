import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTaskRows,
  buildTimelineRows,
  mergeTimelineRows,
  overviewCounts,
  overviewStats,
  overviewBuckets,
  OVERVIEW_KIND_TEXT,
} from '../public/run-views.js';

/**
 * C03-2：运行详情从「只有对话」扩成任务视图与时间线。
 *
 * 数据整理必须是纯函数：任务图、步骤、事件三份数据各有各的形状，
 * 渲染层不该再自己猜。这里固定两条保证：
 * - 任务行 = 任务图 + 对应步骤（耗时、错误、stepId）；
 * - 时间线按时间升序，没有事件时用步骤时间兜底，不能空着。
 */

const RUN = {
  createdAt: '2026-12-09T10:00:00.000Z',
  endedAt: '2026-12-09T10:02:00.000Z',
  graph: {
    tasks: [
      {
        id: 't1',
        title: '分析需求',
        status: 'COMPLETED',
        assignedHarness: 'claude',
        dependencies: [],
        attempts: 1,
        artifacts: [{ path: 'a.md' }],
        skipped: false,
      },
      {
        id: 't2',
        title: '实现模块',
        status: 'FAILED',
        assignedHarness: 'codex',
        dependencies: ['t1'],
        attempts: 2,
        error: '命令失败',
        needsHuman: true,
      },
      {
        id: 't3',
        title: '补充测试',
        status: 'PENDING',
        assignedHarness: 'codex',
        dependencies: ['t2'],
        skipped: true,
      },
    ],
  },
  steps: [
    {
      id: 's1',
      taskId: 't1',
      harnessId: 'claude',
      state: 'COMPLETED',
      durationMs: 1200,
      startedAt: '2026-12-09T10:00:05.000Z',
      endedAt: '2026-12-09T10:00:06.200Z',
    },
    {
      id: 's2',
      taskId: 't2',
      harnessId: 'codex',
      state: 'FAILED',
      durationMs: 800,
      error: '退出码 1',
      startedAt: '2026-12-09T10:00:10.000Z',
    },
  ],
  events: [
    {
      seq: 2,
      at: '2026-12-09T10:00:10.000Z',
      kind: 'step',
      id: 's2',
      name: '实现模块',
      harnessId: 'codex',
      state: 'RUNNING',
    },
    {
      seq: 1,
      at: '2026-12-09T10:00:05.000Z',
      kind: 'step',
      id: 's1',
      name: '分析需求',
      harnessId: 'claude',
      state: 'RUNNING',
    },
  ],
};

test('C03-2 任务行合并任务图与步骤：耗时、错误、产物数、重试都取到', () => {
  const rows = buildTaskRows(RUN);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['t1', 't2', 't3'],
  );

  assert.equal(rows[0].state, 'COMPLETED');
  assert.equal(rows[0].harness, 'claude');
  assert.equal(rows[0].durationMs, 1200);
  assert.equal(rows[0].artifactCount, 1);
  assert.equal(rows[0].stepId, 's1');

  assert.equal(rows[1].attempts, 2);
  assert.equal(rows[1].error, '命令失败');
  assert.equal(rows[1].needsHuman, true);
  assert.deepEqual(rows[1].dependencies, ['t1']);

  assert.equal(rows[2].skipped, true);
});

test('U02 任务行保留汇合策略与人工处理标记：界面据此决定能否点击、显示什么', () => {
  const rows = buildTaskRows({
    graph: {
      tasks: [
        {
          id: 'a',
          title: 'A',
          status: 'COMPLETED',
          dependencies: [],
          join: null,
        },
        {
          id: 'b',
          title: 'B',
          status: 'PENDING',
          dependencies: ['a'],
          join: { mode: 'quorum', count: 2 },
          needsHuman: true,
        },
      ],
    },
    steps: [{ id: 's1', taskId: 'a', state: 'COMPLETED' }],
  });
  assert.equal(rows[0].join, null);
  const b = rows.find((row) => row.id === 'b');
  assert.deepEqual(b.join, { mode: 'quorum', count: 2 });
  assert.equal(b.needsHuman, true);
  // b 没有对应的 step：界面不能把它画成「点了有反应」的按钮。
  assert.equal(b.stepId, '');
});

test('U02 没有任务图时兜底行没有汇合策略', () => {
  const rows = buildTaskRows({
    steps: [{ id: 's1', harnessId: 'a', state: 'COMPLETED', deliverable: true }],
  });
  assert.equal(rows[0].join, null);
});

test('C03-2 没有任务图（广播/接力）：用交付步骤兜底，不显示排产步骤', () => {
  const rows = buildTaskRows({
    steps: [
      { id: 's1', harnessId: 'a', state: 'COMPLETED', deliverable: true, durationMs: 10 },
      { id: 's2', harnessId: 'a', state: 'COMPLETED', deliverable: false, durationMs: 5 },
      { id: 's3', harnessId: 'b', state: 'FAILED', error: 'x', deliverable: true },
    ],
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].stepId, 's1');
  assert.equal(rows[1].state, 'FAILED');
  assert.equal(rows[1].error, 'x');
});

test('C03-2 时间线按时间升序，同毫秒按 seq 排', () => {
  const rows = buildTimelineRows(RUN);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['s1', 's2'],
  );
  assert.equal(rows[0].state, 'RUNNING');
});

test('U02 没有事件时用步骤时间兜底，不能让时间线空着', () => {
  const rows = buildTimelineRows({
    steps: [
      { id: 's2', harnessId: 'b', state: 'FAILED', endedAt: '2026-12-09T10:01:00.000Z', error: 'x' },
      { id: 's1', harnessId: 'a', state: 'COMPLETED', startedAt: '2026-12-09T10:00:00.000Z' },
    ],
  });
  assert.deepEqual(
    rows.map((row) => row.id),
    ['s1', 's2'],
  );
  assert.equal(rows[1].state, 'FAILED');
});

test('U02 时间线合并：按 at+seq 升序，重复事件用新快照覆盖', () => {
  const older = [
    {
      at: '2026-12-09T10:00:01.000Z',
      seq: 1,
      kind: 'step',
      id: 's1',
      name: 'A',
      harnessId: '',
      state: 'RUNNING',
      reason: '',
    },
  ];
  const incoming = [
    {
      at: '2026-12-09T10:00:01.000Z',
      seq: 1,
      kind: 'step',
      id: 's1',
      name: 'A',
      harnessId: '',
      state: 'COMPLETED',
      reason: '',
    },
    {
      at: '2026-12-09T10:00:02.000Z',
      seq: 2,
      kind: 'step',
      id: 's2',
      name: 'B',
      harnessId: '',
      state: 'RUNNING',
      reason: '',
    },
  ];
  const merged = mergeTimelineRows(older, incoming);
  assert.deepEqual(
    merged.map((row) => row.seq),
    [1, 2],
    '按时间升序、不重复',
  );
  assert.equal(merged[0].state, 'COMPLETED', '重复事件以新快照为准');
});

test('U02 时间线合并：空输入与非法输入不抛错', () => {
  assert.deepEqual(mergeTimelineRows(null, undefined), []);
  assert.deepEqual(mergeTimelineRows([], []), []);
});

test('UI-04 运行概况分桶：状态桶互斥求和等于总数，待人工是子集', () => {
  const rows = [
    { state: 'COMPLETED' },
    { state: 'FAILED' },
    { state: 'FAILED', needsHuman: true },
    { state: 'TIMED_OUT' },
    { state: 'SKIPPED' },
    { state: 'BLOCKED' },
    { state: 'BLOCKED', needsHuman: true },
    { state: 'RUNNING' },
    { state: 'PENDING', needsHuman: true },
  ];
  const counts = overviewCounts(rows);
  assert.deepEqual(counts, {
    done: 1,
    failed: 3,
    skipped: 1,
    blocked: 2,
    active: 2,
    waiting: 3,
    other: 0,
    total: 9,
  });
  const stateSum =
    counts.done + counts.failed + counts.skipped + counts.blocked + counts.active + counts.other;
  assert.equal(stateSum, counts.total, '状态桶之和应等于总任务数');
  assert.ok(counts.waiting <= counts.total, '待人工是子集，不能超过总数');
});

test('UI-04 运行概况分桶：空输入与未知状态不炸', () => {
  assert.deepEqual(overviewCounts(null), {
    done: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
    active: 0,
    waiting: 0,
    other: 0,
    total: 0,
  });
  const counts = overviewCounts([{ state: 'CANCELLED' }, { state: undefined }]);
  assert.equal(counts.total, 2);
  assert.equal(counts.failed, 0);
  assert.equal(counts.other, 2, '未知状态进 other，不能静默丢掉');
  assert.equal(
    counts.done + counts.failed + counts.skipped + counts.blocked + counts.active + counts.other,
    counts.total,
  );
});

test('UI-04 条件分支跳过：COMPLETED + skipped 必须进跳过桶', () => {
  // 执行器把条件不成立的任务 complete() 掉，原始数据可能是
  // { status: 'COMPLETED', skipped: true }；只看 status 会算成已完成。
  const rows = buildTaskRows({
    graph: {
      tasks: [
        { id: 'a', title: '成立分支', status: 'COMPLETED' },
        { id: 'b', title: '不成立分支', status: 'COMPLETED', skipped: true, needsHuman: true },
        { id: 'c', title: '普通跳过', status: 'SKIPPED' },
      ],
    },
  });
  assert.equal(rows[1].state, 'SKIPPED', '任务行也要按跳过显示');
  assert.equal(rows[1].needsHuman, false, '已跳过的任务不再要求人工');

  const counts = overviewCounts(rows);
  assert.equal(counts.done, 1);
  assert.equal(counts.skipped, 2);
  assert.equal(counts.waiting, 0);
  assert.equal(
    counts.done + counts.failed + counts.skipped + counts.blocked + counts.active + counts.other,
    counts.total,
  );
});

test('UI-04 概况统计与堆叠段：只输出非零项、顺序固定、总数恒在', () => {
  const counts = { done: 2, failed: 1, skipped: 0, blocked: 0, active: 1, waiting: 1, other: 0, total: 4 };
  assert.deepEqual(overviewStats(counts), [
    { kind: 'ok', value: 2 },
    { kind: 'failed', value: 1 },
    { kind: 'active', value: 1 },
    { kind: 'total', value: 4 },
  ]);
  assert.deepEqual(overviewBuckets(counts), [
    { kind: 'ok', value: 2 },
    { kind: 'failed', value: 1 },
    { kind: 'active', value: 1 },
  ]);
  // 每个 kind 都能在文案表里查到：界面按当前语言 t()，不能漏键。
  for (const { kind } of overviewStats(counts)) assert.ok(OVERVIEW_KIND_TEXT[kind]);
  for (const { kind } of overviewBuckets(counts)) assert.ok(OVERVIEW_KIND_TEXT[kind]);

  const empty = overviewCounts([]);
  assert.deepEqual(overviewStats(empty), [{ kind: 'total', value: 0 }]);
  assert.deepEqual(overviewBuckets(empty), []);
});
