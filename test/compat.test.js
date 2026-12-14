import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCompatArgs, pickHarnesses, summarizeRun } from '../scripts/compat-harnesses.mjs';

test('兼容性：解析 --only / --timeout / --plan', () => {
  assert.deepEqual(parseCompatArgs(['--plan']), { plan: true });
  assert.deepEqual(parseCompatArgs(['--only', 'claude,codex', '--timeout', '60']), {
    only: 'claude,codex',
    timeout: '60',
  });
  assert.deepEqual(parseCompatArgs(['--yes', '--json']), { yes: true, json: true });
});

test('兼容性：只保留已检测到且命中 --only 的 Harness', () => {
  const list = [
    { id: 'claude', detected: true },
    { id: 'codex', detected: false },
    { id: 'gemini', detected: true },
  ];
  assert.deepEqual(
    pickHarnesses(list).map((item) => item.id),
    ['claude', 'gemini'],
  );
  assert.deepEqual(
    pickHarnesses(list, 'gemini').map((item) => item.id),
    ['gemini'],
  );
  assert.deepEqual(pickHarnesses(list, 'codex'), []);
});

test('兼容性：运行摘要带状态、失败分类与耗时', () => {
  const summary = summarizeRun({
    state: 'FAILED',
    startedAt: '2026-12-14T00:00:00.000Z',
    endedAt: '2026-12-14T00:00:05.000Z',
    steps: [{ harnessId: 'claude', error: 'rate limit', output: 'abc' }],
  });
  assert.equal(summary.state, 'FAILED');
  assert.equal(summary.durationMs, 5000);
  assert.equal(summary.error, 'rate limit');
  assert.equal(summary.outputChars, 3);
});

test('兼容性：没有运行记录时明确报 NO_RUN', () => {
  assert.equal(summarizeRun(null).state, 'NO_RUN');
  assert.equal(summarizeRun(null).failure, 'no_run');
});
