/**
 * GraphView / Threads 只读路由（批次 1a）：
 * 令牌、Host、项目范围、参数校验、只读限频、无正文/无绝对路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { startServer } from '../src/server.js';

const TOKEN = 'graph-api-token-0123456789';

function makeRun(id, over = {}) {
  return {
    id,
    threadId: id,
    prompt: '请检查部署',
    mode: 'lead',
    cwd: 'C:\\Users\\alice\\private',
    projectId: 'prj_abcdefgh',
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:10.000Z',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '取数',
          status: 'COMPLETED',
          dependencies: [],
          assignedHarness: 'workbuddy',
          artifacts: ['C:\\Users\\alice\\private\\out\\report.md'],
          reviews: [{ status: 'PASS', issues: [] }],
        },
        { id: 't2', title: '收口', status: 'RUNNING', dependencies: ['t1'], assignedHarness: 'dsh' },
      ],
    },
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        output: 'SECRET_OUTPUT_BODY_XYZ',
        error: 'C:\\Users\\alice\\private\\boom.txt',
        durationMs: 100,
      },
      { id: 's2', taskId: 't2', harnessId: 'dsh', state: 'RUNNING' },
    ],
    ...over,
  };
}

async function boot(t, { runs = [], projects = null } = {}) {
  const map = new Map(runs.map((run) => [run.id, run]));
  const core = {
    store: {
      get: (id) => map.get(id) || null,
      runsOfThread: (threadId) => [...map.values()].filter((run) => (run.threadId || run.id) === threadId),
    },
    orchestrator: {
      knowledgeOf: (id) => (id === 'run_thread02' ? { entries: [] } : null),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
    projects: projects || {
      get: (id) => (id === 'prj_abcdefgh' ? { id, cwd: 'C:\\Users\\alice\\private', roots: [] } : null),
      rootsFor: () => ['C:\\Users\\alice\\private'],
    },
    config: {
      settings: { workspaceRoots: ['C:\\Users\\alice\\private'] },
      listHarnessesAsync: async () => [],
    },
  };
  const server = await startServer({ core, token: TOKEN, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${TOKEN}` };
  return { base, auth, core };
}

test('GET /api/runs/:id/graph 需要令牌；返回统一 GraphView 且无正文/无绝对路径', async (t) => {
  const run = makeRun('run_graph0001');
  const { base, auth } = await boot(t, { runs: [run] });

  const anon = await fetch(`${base}/api/runs/${run.id}/graph`);
  assert.equal(anon.status, 401);

  const badToken = await fetch(`${base}/api/runs/${run.id}/graph`, {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  assert.equal(badToken.status, 401);

  const res = await fetch(`${base}/api/runs/${run.id}/graph`, { headers: auth });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /application\/json/);
  const data = await res.json();
  assert.ok(data.graphView);
  assert.equal(data.graphView.runId, run.id);
  assert.equal(data.graphView.nodes.length, 2);
  assert.equal(data.graphView.derivedFrom, 'graph');
  const text = JSON.stringify(data);
  assert.equal(text.includes('SECRET_OUTPUT_BODY_XYZ'), false, '不得返回输出正文');
  assert.equal(text.includes('C:\\\\Users'), false, '不得返回绝对路径');
  const etag = res.headers.get('etag');
  assert.ok(etag);
  const cached = await fetch(`${base}/api/runs/${run.id}/graph`, {
    headers: { ...auth, 'If-None-Match': etag },
  });
  assert.equal(cached.status, 304);
  // 标题/内容变化后旧 ETag 必须失效（不能因 revision 覆盖不全返回陈旧 304）。
  run.prompt = '新的问题标题';
  run.graph.tasks[0].title = '新的节点标题';
  const changed = await fetch(`${base}/api/runs/${run.id}/graph`, {
    headers: { ...auth, 'If-None-Match': etag },
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
  assert.equal((await changed.json()).graphView.nodes[0].title, '新的节点标题');
});

test('GET /api/runs/:id/graph 参数校验、404 与项目范围', async (t) => {
  const run = makeRun('run_graph0002');
  const { base, auth } = await boot(t, { runs: [run] });

  const missing = await fetch(`${base}/api/runs/run_missing01/graph`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'run_missing');

  const badProject = await fetch(`${base}/api/runs/${run.id}/graph?projectId=bad!`, { headers: auth });
  assert.equal(badProject.status, 400);
  assert.equal((await badProject.json()).code, 'project_id_invalid');

  const mismatch = await fetch(`${base}/api/runs/${run.id}/graph?projectId=prj_zzzzzzzz`, {
    headers: auth,
  });
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json()).code, 'project_scope_denied');

  const ok = await fetch(`${base}/api/runs/${run.id}/graph?projectId=prj_abcdefgh`, { headers: auth });
  assert.equal(ok.status, 200);

  // 不是合法运行 id 的路径直接不匹配路由 -> 404
  const invalidId = await fetch(`${base}/api/runs/x/graph`, { headers: auth });
  assert.equal(invalidId.status, 404);
});

test('GET /api/runs/:id/graph 只读限频返回 429', async (t) => {
  const run = makeRun('run_graph0003');
  const { base, auth } = await boot(t, { runs: [run] });
  let lastStatus = 0;
  let lastBody = null;
  for (let i = 0; i < 140; i += 1) {
    const res = await fetch(`${base}/api/runs/${run.id}/graph`, { headers: auth });
    lastStatus = res.status;
    if (res.status === 429) {
      lastBody = await res.json();
      break;
    }
    await res.arrayBuffer();
  }
  assert.equal(lastStatus, 429);
  assert.equal(lastBody.code, 'rate_limited');
});

test('旧模式的 graph 路由返回推导视图并尊重已有路由', async (t) => {
  const run = makeRun('run_legacy001', {
    mode: 'broadcast',
    graph: null,
    design: null,
    projectId: '',
    steps: [
      { id: 's1', harnessId: 'workbuddy', name: 'WorkBuddy', state: 'COMPLETED', output: 'HIDDEN' },
      { id: 's2', harnessId: 'dsh', name: 'DSH', state: 'RUNNING', output: 'HIDDEN' },
    ],
    synthesis: { id: 'syn', harnessId: 'workbuddy', state: 'COMPLETED' },
  });
  const { base, auth } = await boot(t, { runs: [run] });
  const res = await fetch(`${base}/api/runs/${run.id}/graph`, { headers: auth });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.graphView.legacy, true);
  assert.equal(data.graphView.legacyMode, 'broadcast');
  assert.ok(data.graphView.nodes.length >= 2);
  assert.equal(JSON.stringify(data).includes('HIDDEN'), false);

  // 既有 GET /api/runs/:id 形状不变
  const legacy = await fetch(`${base}/api/runs/${run.id}`, { headers: auth });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.run.id, run.id);
  assert.equal(Array.isArray(legacyBody.run.steps), true);
});

test('GET /api/threads/:id 返回回合列表与选中回合 GraphView；参数/范围校验', async (t) => {
  const first = makeRun('run_thread0001', {
    threadId: 'run_thread0001',
    turn: 1,
    state: 'COMPLETED',
    updatedAt: '2026-12-27T00:00:10.000Z',
  });
  const second = makeRun('run_thread0002', {
    threadId: 'run_thread0001',
    turn: 2,
    state: 'RUNNING',
    updatedAt: '2026-12-27T00:05:00.000Z',
    graph: { tasks: [{ id: 't9', title: '第二轮', status: 'RUNNING', dependencies: [] }] },
    steps: [{ id: 's9', taskId: 't9', harnessId: 'workbuddy', state: 'RUNNING' }],
  });
  const { base, auth } = await boot(t, { runs: [first, second] });

  const anon = await fetch(`${base}/api/threads/run_thread0001`);
  assert.equal(anon.status, 401);

  const missing = await fetch(`${base}/api/threads/run_missing01`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'thread_missing');

  const res = await fetch(`${base}/api/threads/run_thread0001`, { headers: auth });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.threadId, 'run_thread0001');
  assert.equal(data.latestTurn, 2);
  assert.equal(data.turns.length, 2);
  assert.equal(data.turns[0].runId, 'run_thread0001');
  assert.equal(data.turns[0].turn, 1);
  assert.equal(data.turns[1].state, 'RUNNING');
  assert.equal(data.selectedRunId, 'run_thread0002');
  assert.equal(data.graphView.runId, 'run_thread0002');
  assert.equal(JSON.stringify(data).includes('SECRET_OUTPUT_BODY_XYZ'), false);
  assert.equal(JSON.stringify(data).includes('C:\\\\Users'), false);

  const turn1 = await fetch(`${base}/api/threads/run_thread0001?turn=1`, { headers: auth });
  assert.equal(turn1.status, 200);
  const turn1Data = await turn1.json();
  assert.equal(turn1Data.selectedRunId, 'run_thread0001');
  assert.equal(turn1Data.graphView.runId, 'run_thread0001');

  for (const bad of ['abc', '0', '10000', '1.5']) {
    const resBad = await fetch(`${base}/api/threads/run_thread0001?turn=${bad}`, { headers: auth });
    assert.equal(resBad.status, 400, `turn=${bad}`);
    assert.equal((await resBad.json()).code, 'turn_invalid');
  }
  const noTurn = await fetch(`${base}/api/threads/run_thread0001?turn=9`, { headers: auth });
  assert.equal(noTurn.status, 404);
  assert.equal((await noTurn.json()).code, 'turn_missing');

  const badProject = await fetch(`${base}/api/threads/run_thread0001?projectId=bad!`, { headers: auth });
  assert.equal(badProject.status, 400);

  const mismatch = await fetch(`${base}/api/threads/run_thread0001?projectId=prj_zzzzzzzz`, {
    headers: auth,
  });
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json()).code, 'project_scope_denied');

  const okProject = await fetch(`${base}/api/threads/run_thread0001?projectId=prj_abcdefgh`, {
    headers: auth,
  });
  assert.equal(okProject.status, 200);
});
