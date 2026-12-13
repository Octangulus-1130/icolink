import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateNextRun } from '../public/trigger-status.js';

/**
 * C03-1：触发器状态面板要回答「下次大概什么时候跑」。
 *
 * 调度器本身只按间隔触发，没有持久化 nextAt；界面能算出的是
 * 「上次运行 + 间隔」的估计值。没跑过、被停用、非定时触发都不该
 * 编一个时间出来。
 */

const NOW = Date.parse('2026-12-09T20:00:00.000Z');

test('C03-1 定时触发：按上次运行 + 间隔估算，未到点不算过期', () => {
  const next = estimateNextRun(
    {
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 900 },
      lastRunAt: '2026-12-09T19:55:00.000Z',
    },
    NOW,
  );
  assert.equal(next.at, Date.parse('2026-12-09T20:10:00.000Z'));
  assert.equal(next.overdue, false);
});

test('C03-1 已过间隔：标记 overdue，界面可以写「等待下一次调度」', () => {
  const next = estimateNextRun(
    {
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 60 },
      lastRunAt: '2026-12-09T19:50:00.000Z',
    },
    NOW,
  );
  assert.equal(next.overdue, true);
});

test('C03-1 停用 / 非定时 / 没跑过：不编造下次时间', () => {
  assert.equal(
    estimateNextRun(
      {
        type: 'schedule',
        enabled: false,
        schedule: { everySec: 60 },
        lastRunAt: '2026-12-09T19:50:00.000Z',
      },
      NOW,
    ),
    null,
  );
  assert.equal(
    estimateNextRun(
      {
        type: 'file',
        enabled: true,
        schedule: null,
        lastRunAt: '2026-12-09T19:50:00.000Z',
      },
      NOW,
    ),
    null,
  );
  assert.equal(
    estimateNextRun(
      {
        type: 'schedule',
        enabled: true,
        schedule: { everySec: 60 },
      },
      NOW,
    ),
    null,
  );
});

test('C03-1 间隔非法：不返回负数或 NaN', () => {
  assert.equal(
    estimateNextRun(
      {
        type: 'schedule',
        enabled: true,
        schedule: { everySec: 0 },
        lastRunAt: '2026-12-09T19:50:00.000Z',
      },
      NOW,
    ),
    null,
  );
  assert.equal(estimateNextRun(null, NOW), null);
});
