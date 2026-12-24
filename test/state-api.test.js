import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';

/**
 * H1：`/api/state` 是界面每 3 秒轮询一次的列表接口，必须发 `publicRun` 投影。
 *
 * 原始 `RunRecord` 里 `steps[].output` 单步上限 2 MB，40 条运行一起发会把
 * 每次轮询变成几十 MB 的 JSON。正文另有两条通道：运行中的 chunk 事件与
 * `/api/runs/:id/steps/:stepId/output` 按需读取。
 */

const OUTPUT = 'TOP-SECRET-OUTPUT '.repeat(600);

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-state-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function fakeRun(id) {
  return {
    id,
    prompt: '整理一下这次改动',
    projectId: '',
    cwd: '',
    harnessIds: ['claude'],
    state: 'COMPLETED',
    mode: 'lead',
    note: '',
    rounds: 1,
    synthesize: false,
    synthesizerId: null,
    timeoutMs: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    events: [],
    steps: [
      {
        id: 'stp_1',
        harnessId: 'claude',
        name: '第一个执行者',
        state: 'COMPLETED',
        role: 'member',
        output: OUTPUT,
      },
    ],
    synthesis: null,
  };
}

async function boot(t, runs, summaries = null) {
  const dir = tempDir(t);
  const token = 'state-api-token';
  const core = {
    store: {
      // 生产里的 list() 返回摘要行（没有 steps）；get() 才拿完整记录。
      // 测试默认让 list 返回完整记录，专门用 summaries 参数模拟摘要形态。
      list: () => summaries || runs,
      get: (id) => runs.find((run) => run.id === id) || null,
      file: path.join(dir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [], autoResume: false },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token };
}

test('H1 /api/state 发 publicRun：带 outputLength，不带 steps[].output', async (t) => {
  const run = fakeRun('run_state01');
  const { base, token } = await boot(t, [run]);

  const response = await fetch(`${base}/api/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const data = JSON.parse(text);

  assert.equal(data.runs.length, 1);
  assert.equal(data.runs[0].id, run.id);
  assert.equal(data.runs[0].steps[0].outputLength, OUTPUT.length);
  assert.equal('output' in data.runs[0].steps[0], false, '投影里不应再带正文');
  assert.equal(text.includes('TOP-SECRET-OUTPUT'), false, '响应体里不应出现正文');
});

test('H1 /api/state 对摘要行先取完整记录，保留步骤元数据', async (t) => {
  const full = fakeRun('run_state03');
  const summary = {
    id: full.id,
    mode: full.mode,
    projectId: full.projectId,
    state: full.state,
    outcome: full.outcome || null,
    createdAt: full.createdAt,
    updatedAt: full.createdAt,
    endedAt: null,
    prompt: '整理一下这次改动',
    title: '整理一下这次改动',
    harnessIds: ['claude'],
    stepCount: 1,
  };
  const { base, token } = await boot(t, [full], [summary]);

  const response = await fetch(`${base}/api/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const data = JSON.parse(text);

  assert.equal(data.runs[0].steps.length, 1, '摘要行必须按 id 取回完整记录再投影');
  assert.equal(data.runs[0].steps[0].outputLength, OUTPUT.length);
  assert.equal(text.includes('TOP-SECRET-OUTPUT'), false, '投影后仍不能带正文');
});

test('H1 /api/state 仍然需要令牌', async (t) => {
  const { base } = await boot(t, [fakeRun('run_state02')]);
  const response = await fetch(`${base}/api/state`);
  assert.equal(response.status, 401);
});
