/**
 * P1-1a：两次运行对比（纯函数 + HTTP 接口）。
 *
 * 必须覆盖：
 * - 状态/结果、失败清单、耗时、步骤、Token 与费用的差异；
 * - 未知值显示 null（不把 unknown 当 0，旧 measured $0 误报按 unknown）；
 * - 结论文本行级差异，超长输入有界并标记 truncated；
 * - GET /api/runs/:id/compare/:otherId 鉴权与 404。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compareRuns } from '../src/run-compare.js';
import { startServer } from '../src/server.js';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-compare-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function run(id, overrides = {}) {
  return {
    id,
    projectId: 'prj_aaaaaaaa11111111',
    mode: 'broadcast',
    kind: 'run',
    state: 'COMPLETED',
    outcome: 'ok',
    prompt: '做一次任务',
    note: '',
    workspace: '/ws/a',
    harnessIds: ['a', 'b'],
    createdAt: '2026-12-20T10:00:00.000Z',
    startedAt: '2026-12-20T10:00:00.000Z',
    endedAt: '2026-12-20T10:01:00.000Z',
    steps: [
      { id: 's1', harnessId: 'a', state: 'COMPLETED', durationMs: 1000, output: 'a' },
      { id: 's2', harnessId: 'b', state: 'COMPLETED', durationMs: 3000, output: 'b' },
    ],
    graph: { tasks: [] },
    synthesis: { output: '第一行\n第二行\n第三行' },
    budget: {
      tokens: { value: 1000, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0.02, source: 'measured', note: 'Harness 回报的费用' },
    },
    ...overrides,
  };
}

test('P1-1a compareRuns：状态/失败/耗时/步骤/用量与结论差异', () => {
  const left = run('run_cmp00001');
  const right = run('run_cmp00002', {
    id: 'run_cmp00002',
    state: 'FAILED',
    outcome: null,
    endedAt: '2026-12-20T10:03:00.000Z',
    steps: [
      { id: 's1', harnessId: 'a', state: 'COMPLETED', durationMs: 2000, output: 'a' },
      {
        id: 's2',
        harnessId: 'b',
        state: 'FAILED',
        durationMs: 5000,
        reason: 'timeout',
        error: '超时',
        output: '',
      },
    ],
    failures: [{ stepId: 's2', harnessId: 'b', state: 'FAILED', reason: 'timeout', error: '超时' }],
    synthesis: { output: '第一行\n第二行改了\n第三行\n新增一行' },
    budget: {
      tokens: { value: 2500, source: 'estimated', note: '按字符数估算' },
      cost: { value: 0.05, source: 'estimated', note: '按单价估算，不是账单金额' },
    },
  });
  const result = compareRuns(left, right);

  assert.equal(result.left.id, left.id);
  assert.equal(result.right.id, right.id);
  assert.equal(result.status.equal, false);
  assert.deepEqual(result.status.left, { state: 'COMPLETED', outcome: 'ok' });
  assert.deepEqual(result.status.right, { state: 'FAILED', outcome: null });

  assert.equal(result.duration.leftMs, 60_000);
  assert.equal(result.duration.rightMs, 180_000);
  assert.equal(result.duration.deltaMs, 120_000);

  assert.equal(result.steps.left.total, 2);
  assert.equal(result.steps.left.completed, 2);
  assert.equal(result.steps.left.failed, 0);
  assert.equal(result.steps.left.totalDurationMs, 4000);
  assert.equal(result.steps.right.failed, 1);
  assert.equal(result.steps.right.completed, 1);
  assert.equal(result.steps.right.totalDurationMs, 7000);

  assert.equal(result.failures.equal, false);
  assert.equal(result.failures.left.length, 0);
  assert.equal(result.failures.right.length, 1);
  assert.equal(result.failures.right[0].stepId, 's2');

  assert.equal(result.tokens.left.value, 1000);
  assert.equal(result.tokens.right.value, 2500);
  assert.equal(result.tokens.delta, 1500);
  assert.equal(result.tokens.deltaSource, 'estimated');
  assert.equal(result.cost.left.value, 0.02);
  assert.equal(result.cost.right.value, 0.05);
  assert.equal(result.cost.delta, 0.03);
  assert.equal(result.cost.deltaSource, 'estimated');

  assert.equal(result.conclusion.equal, false);
  assert.equal(result.conclusion.truncated, false);
  assert.ok(result.conclusion.lines.some((line) => line.op === '-' && line.text === '第二行'));
  assert.ok(result.conclusion.lines.some((line) => line.op === '+' && line.text === '第二行改了'));
  assert.ok(result.conclusion.lines.some((line) => line.op === '+' && line.text === '新增一行'));
  assert.equal(result.conclusion.added, 2);
  assert.equal(result.conclusion.removed, 1);
});

test('P1-1a compareRuns：未知值保持 null，不把 unknown 或旧 $0 误报当 0', () => {
  const left = run('run_cmp00003', {
    endedAt: null,
    budget: {
      tokens: { value: null, source: 'unknown', note: '' },
      cost: { value: null, source: 'unknown', note: '' },
    },
    synthesis: null,
    steps: [],
  });
  const right = run('run_cmp00004', {
    endedAt: null,
    budget: {
      tokens: { value: 300, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
    },
    synthesis: null,
    steps: [],
  });
  const result = compareRuns(left, right);
  assert.equal(result.duration.leftMs, null);
  assert.equal(result.duration.rightMs, null);
  assert.equal(result.duration.deltaMs, null);
  assert.equal(result.tokens.left.value, null);
  assert.equal(result.tokens.left.source, 'unknown');
  assert.equal(result.tokens.right.value, 300);
  assert.equal(result.tokens.delta, null);
  assert.equal(result.tokens.deltaSource, 'unknown');
  assert.equal(result.cost.right.value, null, '旧 measured 0 + token 注记应按 unknown');
  assert.equal(result.cost.right.source, 'unknown');
  assert.equal(result.cost.delta, null);
  assert.equal(result.conclusion.equal, true);
  assert.equal(result.conclusion.added, 0);
  assert.equal(result.conclusion.removed, 0);
});

test('P1-1a compareRuns：标题、工作区与失败详情统一脱敏', () => {
  const secret = 'sk-compare-1234567890abcdef';
  const left = run('run_cmpsec01', {
    title: `标题 ${secret}`,
    workspace: `/ws/${secret}`,
    failures: [
      { stepId: 's1', harnessId: 'a', state: 'FAILED', reason: `reason ${secret}`, error: `err ${secret}` },
    ],
  });
  const right = run('run_cmpsec02', {
    failures: [
      { stepId: 's2', harnessId: 'b', state: 'FAILED', reason: `r2 ${secret}`, error: `e2 ${secret}` },
    ],
  });
  const result = compareRuns(left, right);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false, '对比结果不能泄露未脱敏的密钥');
  assert.match(result.left.title, /已隐藏/);
  assert.match(result.failures.right[0].error, /已隐藏/);
});

test('P1-1a compareRuns：结论差异有界，超长时标记 truncated', () => {
  const bigLeft = Array.from({ length: 600 }, (_, i) => `left-${i}`).join('\n');
  const bigRight = Array.from({ length: 600 }, (_, i) => `right-${i}`).join('\n');
  const result = compareRuns(
    run('run_cmp00005', { synthesis: { output: bigLeft } }),
    run('run_cmp00006', { synthesis: { output: bigRight } }),
  );
  assert.equal(result.conclusion.equal, false);
  assert.equal(result.conclusion.truncated, true);
  assert.ok(result.conclusion.lines.length <= 400, '差异行数必须有界');
});

async function boot(t, core) {
  const server = await startServer({ core, token: 'compare-token', port: 0 });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

test('P1-1a HTTP：GET /api/runs/:id/compare/:otherId 鉴权、返回差异与 404', async (t) => {
  const dir = tmpDir(t);
  const left = run('run_cmpapi01');
  const right = run('run_cmpapi02', { state: 'FAILED', endedAt: '2026-12-20T10:02:00.000Z' });
  const byId = { [left.id]: left, [right.id]: right };
  const core = {
    store: {
      get: (id) => byId[id] || null,
      readSanitized: (id) => byId[id] || null,
      list: () => [],
      file: path.join(dir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const base = await boot(t, core);
  const auth = { Authorization: 'Bearer compare-token' };

  const anonymous = await fetch(`${base}/api/runs/${left.id}/compare/${right.id}`);
  assert.equal(anonymous.status, 401);

  const ok = await fetch(`${base}/api/runs/${left.id}/compare/${right.id}`, { headers: auth });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.left.id, left.id);
  assert.equal(body.right.id, right.id);
  assert.equal(body.status.equal, false);
  assert.equal(body.duration.deltaMs, 60_000);

  const missing = await fetch(`${base}/api/runs/${left.id}/compare/run_missing9`, { headers: auth });
  assert.equal(missing.status, 404);
});
