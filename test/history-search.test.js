/**
 * P1-1a：运行历史分页搜索（纯函数 + HTTP 接口）。
 *
 * 覆盖：
 * - 查询参数校验（projectId / mode / from / to / cursor / limit 上限）；
 * - 搜索字段：标题 / prompt / 备注 / 结论 / 知识 / 产物名；大小写不敏感；
 * - 游标分页不重不漏、默认排除试运行、按 createdAt + id 稳定排序；
 * - GET /api/runs（令牌、参数错误码、响应结构与保留说明）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  decodeRunCursor,
  encodeRunCursor,
  filterAndPageRuns,
  parseRunListQuery,
} from '../src/history-search.js';
import { startServer } from '../src/server.js';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-history-')));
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
    prompt: '整理一下项目结构',
    title: '整理一下项目结构',
    note: '',
    cwd: '/ws/a',
    workspace: '/ws/a',
    harnessIds: ['a'],
    createdAt: '2026-12-20T10:00:00.000Z',
    startedAt: '2026-12-20T10:00:00.000Z',
    endedAt: '2026-12-20T10:01:00.000Z',
    steps: [],
    graph: { tasks: [] },
    synthesis: null,
    ...overrides,
  };
}

test('P1-1a 游标：编码可解码，非法游标返回 null', () => {
  const cursor = encodeRunCursor({ id: 'run_cur00001', createdAt: '2026-12-20T10:00:00.000Z' });
  assert.equal(typeof cursor, 'string');
  const decoded = decodeRunCursor(cursor);
  assert.deepEqual(decoded, { createdAt: '2026-12-20T10:00:00.000Z', id: 'run_cur00001' });
  assert.equal(decodeRunCursor(''), null);
  assert.equal(decodeRunCursor('not-base64!'), null);
  assert.equal(decodeRunCursor(Buffer.from('{"x":1}').toString('base64url')), null);
});

test('P1-1a 查询参数：校验并给出明确错误码', () => {
  const ok = parseRunListQuery(
    new URL(
      'http://x/api/runs?query=hello&projectId=prj_aaaaaaaa11111111&mode=relay&from=2026-12-01&to=2026-12-31&limit=10',
    ),
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.filters.query, 'hello');
  assert.equal(ok.filters.mode, 'relay');
  assert.equal(ok.filters.limit, 10);
  assert.ok(ok.filters.fromMs < ok.filters.toMs);

  const qAlias = parseRunListQuery(new URL('http://x/api/runs?q=abc&limit=50'));
  assert.equal(qAlias.filters.query, 'abc');
  assert.equal(qAlias.filters.limit, 50);

  const cases = [
    ['?projectId=bad', 'project_id_invalid'],
    ['?mode=BAD MODE', 'mode_invalid'],
    ['?from=not-a-date', 'time_filter_invalid'],
    ['?to=not-a-date', 'time_filter_invalid'],
    ['?from=2026-12-31&to=2026-12-01', 'time_filter_invalid'],
    ['?limit=0', 'limit_invalid'],
    ['?limit=51', 'limit_invalid'],
    ['?limit=abc', 'limit_invalid'],
    ['?cursor=notbase64!', 'bad_cursor'],
  ];
  for (const [query, code] of cases) {
    const result = parseRunListQuery(new URL(`http://x/api/runs${query}`));
    assert.equal(result.ok, false, `${query} 应该失败`);
    assert.equal(result.error.code, code, `${query} 错误码`);
  }
});

test('P1-1a 搜索：命中标题/prompt/备注/结论/知识/产物名，大小写不敏感', () => {
  const knowledgeCalls = [];
  const runs = [
    run('run_hit00001', { prompt: '修复 CI 流水线失败', note: '备注里有特殊词 ALPHA-KEY' }),
    run('run_hit00002', {
      prompt: '实现功能',
      synthesis: { output: '最终结论：使用 SQLite 做持久化' },
    }),
    run('run_hit00003', {
      prompt: '普通任务',
      graph: { tasks: [{ id: 't1', artifacts: ['dist/Report.Final.md'] }] },
    }),
    run('run_hit00004', { prompt: '看知识' }),
  ];
  const opts = {
    knowledgeTextOf: (id) => {
      knowledgeCalls.push(id);
      return id === 'run_hit00004' ? '知识条目：端口默认 5173' : '';
    },
  };

  const byPrompt = filterAndPageRuns(runs, { query: 'ci 流水线' }, opts);
  assert.equal(byPrompt.total, 1);
  assert.equal(byPrompt.items[0].run.id, 'run_hit00001');
  assert.ok(byPrompt.items[0].matches.some((m) => m.field === 'prompt'));

  const byNote = filterAndPageRuns(runs, { query: 'alpha-key' }, opts);
  assert.equal(byNote.items[0].run.id, 'run_hit00001');
  assert.ok(byNote.items[0].matches.some((m) => m.field === 'note'));

  const byConclusion = filterAndPageRuns(runs, { query: 'sqlite' }, opts);
  assert.equal(byConclusion.items[0].run.id, 'run_hit00002');
  assert.ok(byConclusion.items[0].matches.some((m) => m.field === 'conclusion'));

  const byArtifact = filterAndPageRuns(runs, { query: 'report.final' }, opts);
  assert.equal(byArtifact.items[0].run.id, 'run_hit00003');
  assert.ok(byArtifact.items[0].matches.some((m) => m.field === 'artifact'));

  const byKnowledge = filterAndPageRuns(runs, { query: '5173' }, opts);
  assert.equal(byKnowledge.items[0].run.id, 'run_hit00004');
  assert.ok(byKnowledge.items[0].matches.some((m) => m.field === 'knowledge'));
  assert.ok(knowledgeCalls.includes('run_hit00004'));
});

test('P1-1a 过滤与分页：项目/模式/时间/试运行排除，游标不重不漏', () => {
  const runs = [
    run('run_page0005', { createdAt: '2026-12-20T10:05:00.000Z' }),
    run('run_page0004', { createdAt: '2026-12-20T10:04:00.000Z', mode: 'relay' }),
    run('run_page0003', { createdAt: '2026-12-20T10:03:00.000Z', projectId: 'prj_bbbbbbbb22222222' }),
    run('run_page0002', { createdAt: '2026-12-20T10:02:00.000Z', kind: 'trial' }),
    run('run_page0001', { createdAt: '2026-12-20T10:01:00.000Z' }),
  ];
  const filters = parseRunListQuery(new URL('http://x/api/runs?limit=2')).filters;
  const first = filterAndPageRuns(runs, filters);
  assert.deepEqual(
    first.items.map((item) => item.run.id),
    ['run_page0005', 'run_page0004'],
  );
  assert.equal(first.total, 4, 'trial 默认不参与');
  assert.ok(first.nextCursor);
  const second = filterAndPageRuns(runs, { ...filters, cursor: first.nextCursor });
  assert.deepEqual(
    second.items.map((item) => item.run.id),
    ['run_page0003', 'run_page0001'],
  );
  assert.equal(second.nextCursor, null);

  const strict = filterAndPageRuns(runs, {
    ...filters,
    projectId: 'prj_aaaaaaaa11111111',
    mode: 'relay',
    fromMs: Date.parse('2026-12-20T10:00:00.000Z'),
    toMs: Date.parse('2026-12-20T10:10:00.000Z'),
    limit: 10,
  });
  assert.deepEqual(
    strict.items.map((item) => item.run.id),
    ['run_page0004'],
  );

  const trials = filterAndPageRuns(runs, { ...filters, includeTrials: true, limit: 10 });
  assert.ok(trials.items.some((item) => item.run.id === 'run_page0002'));
});

async function boot(t, core) {
  const server = await startServer({ core, token: 'history-token', port: 0 });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

test('P1-1a HTTP：/api/state 的 runsCursor 锚定已返回的最旧终态，避免跳过被省略的较新运行', async (t) => {
  const dir = tmpDir(t);
  const olderTerminal = run('run_cursor001', {
    state: 'COMPLETED',
    createdAt: '2026-12-19T10:00:00.000Z',
  });
  const newestTerminal = run('run_cursor002', {
    state: 'COMPLETED',
    createdAt: '2026-12-20T10:00:00.000Z',
  });
  const oldActive = run('run_cursor003', {
    state: 'RUNNING',
    createdAt: '2026-01-01T10:00:00.000Z',
    endedAt: null,
  });
  const core = {
    store: {
      // 模拟 list() 优先放入旧活跃运行，导致两条终态里只返回了较新的一条。
      list: () => [newestTerminal, oldActive],
      get: (id) => [newestTerminal, oldActive].find((item) => item.id === id) || null,
      historyRuns: () => ({
        runs: [newestTerminal, olderTerminal, oldActive],
        degraded: false,
        reason: '',
      }),
      file: path.join(dir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    orchestrator: { knowledgeOf: () => null, queueStats: () => ({}) },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const base = await boot(t, core);
  const auth = { Authorization: 'Bearer history-token' };
  const stateRes = await fetch(`${base}/api/state`, { headers: auth });
  assert.equal(stateRes.status, 200);
  const stateBody = await stateRes.json();
  assert.equal(stateBody.runsCursor, encodeRunCursor(newestTerminal));
  const next = await fetch(`${base}/api/runs?limit=10&cursor=${encodeURIComponent(stateBody.runsCursor)}`, {
    headers: auth,
  });
  const nextBody = await next.json();
  const ids = nextBody.runs.map((item) => item.id);
  assert.ok(ids.includes('run_cursor001'), '被首屏省略的较新终态记录必须能在下一页找到');
  assert.equal(ids.includes('run_cursor002'), false, '已返回的较新终态不重复');
});

test('P1-1a HTTP：GET /api/runs 鉴权、搜索、分页、错误码与保留说明', async (t) => {
  const dir = tmpDir(t);
  const historyRuns = [
    run('run_http0002', {
      prompt: '排查构建失败',
      createdAt: '2026-12-22T10:00:00.000Z',
      synthesis: { output: '原因是缺少依赖' },
      steps: [{ id: 's1', output: '', state: 'COMPLETED' }],
    }),
    run('run_http0001', {
      prompt: '写发布说明',
      createdAt: '2026-12-21T10:00:00.000Z',
      projectId: 'prj_bbbbbbbb22222222',
    }),
    run('run_http0003', {
      prompt: '周末实验',
      createdAt: '2026-12-20T10:00:00.000Z',
      mode: 'relay',
    }),
  ];
  const core = {
    store: {
      historyRuns: () => ({ runs: historyRuns, degraded: false, reason: '' }),
      list: () => [],
      get: () => null,
      file: path.join(dir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    knowledge: { getRun: () => null },
    orchestrator: { knowledgeOf: () => null, queueStats: () => ({}) },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const base = await boot(t, core);
  const auth = { Authorization: 'Bearer history-token' };

  const anonymous = await fetch(`${base}/api/runs`);
  assert.equal(anonymous.status, 401);

  const all = await fetch(`${base}/api/runs?limit=2`, { headers: auth });
  assert.equal(all.status, 200);
  const allBody = await all.json();
  assert.equal(allBody.runs.length, 2);
  assert.equal(allBody.runs[0].id, 'run_http0002');
  assert.ok(allBody.nextCursor);
  assert.equal(allBody.total, 3);
  assert.equal(allBody.scanned, 3);
  assert.equal(allBody.retention.retentionRuns, 40);
  assert.equal('steps' in allBody.runs[0], true, '返回 publicRun 投影（不含 steps[].output）');
  assert.equal('output' in allBody.runs[0].steps[0], false);

  const next = await fetch(`${base}/api/runs?limit=2&cursor=${encodeURIComponent(allBody.nextCursor)}`, {
    headers: auth,
  });
  const nextBody = await next.json();
  assert.deepEqual(
    nextBody.runs.map((item) => item.id),
    ['run_http0003'],
  );

  const byKeyword = await fetch(`${base}/api/runs?query=${encodeURIComponent('构建失败')}`, {
    headers: auth,
  });
  const byKeywordBody = await byKeyword.json();
  assert.equal(byKeywordBody.runs.length, 1);
  assert.equal(byKeywordBody.runs[0].id, 'run_http0002');
  assert.ok(Array.isArray(byKeywordBody.runs[0].matches));
  assert.ok(byKeywordBody.runs[0].matches.some((m) => m.field === 'prompt'));

  const byConclusion = await fetch(`${base}/api/runs?query=${encodeURIComponent('缺少依赖')}`, {
    headers: auth,
  });
  const byConclusionBody = await byConclusion.json();
  assert.equal(byConclusionBody.runs[0].id, 'run_http0002');

  const byProject = await fetch(`${base}/api/runs?projectId=prj_bbbbbbbb22222222`, { headers: auth });
  const byProjectBody = await byProject.json();
  assert.deepEqual(
    byProjectBody.runs.map((item) => item.id),
    ['run_http0001'],
  );

  const bad = await fetch(`${base}/api/runs?limit=51`, { headers: auth });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.error?.code || badBody.code, 'limit_invalid');
});
