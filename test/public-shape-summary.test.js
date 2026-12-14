import test from 'node:test';
import assert from 'node:assert/strict';

import { publicRun } from '../src/store/public-shape.js';

const summary = {
  id: 'run_test',
  prompt: '测试摘要',
  harnessIds: ['dsh'],
  state: 'COMPLETED',
  mode: 'broadcast',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:01.000Z',
};

test('摘要记录没有 steps 时 publicRun 返回空步骤而不是抛错', () => {
  const view = publicRun(summary);
  assert.deepEqual(view.steps, []);
  assert.deepEqual(view.harnessIds, ['dsh']);
});

test('摘要记录缺少 harnessIds 时返回空数组', () => {
  const view = publicRun({ ...summary, harnessIds: undefined });
  assert.deepEqual(view.harnessIds, []);
});

test('events/failures 不是数组时按空数组投影', () => {
  const view = publicRun({ ...summary, events: {}, failures: {} });
  assert.deepEqual(view.events, []);
  assert.deepEqual(view.failures, []);
});
