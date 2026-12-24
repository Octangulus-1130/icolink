/**
 * P1-1：知识空间持久化、持久化检索与知识 API。
 *
 * 目标：
 * - 知识条目按运行落盘（有界、脱敏），进程重启后仍可读；
 * - 搜索必须显式带范围（项目 / 工作区 / 运行 / 话题），默认隔离不跨项目泄漏；
 * - 运行超过 20 次、进程重启后 GET /api/runs/:id/knowledge 不再 404；
 * - 保留策略按 maxRuns 裁剪最旧文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  KNOWLEDGE_KEEP_RUNS,
  KNOWLEDGE_MAX_ENTRIES_PER_RUN,
  KnowledgeStore,
  sanitizeKnowledgeEntry,
} from '../src/knowledge-store.js';
import { ENTRY_TYPES, STAGE, VERIFICATION } from '../src/knowledge.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';

const SECRET = 'sk-knowledge-1234567890abcdef';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-knowledge-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));
  return dir;
}

function snapshotWith(content, extra = {}) {
  return {
    entries: [
      {
        id: 'knowledge-001',
        type: ENTRY_TYPES.FACT,
        content,
        sourceHarness: 'dsh',
        sourceTask: 't1',
        verification: VERIFICATION.PENDING,
        stage: STAGE.DRAFT,
        references: [],
        createdAt: '2026-12-20T10:00:00.000Z',
        updatedAt: '2026-12-20T10:00:00.000Z',
        ...extra,
      },
    ],
  };
}

test('P1-1 KnowledgeStore：落盘后重新打开仍能读到条目与统计', (t) => {
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const saved = store.saveRun(
    {
      runId: 'run_know0001',
      projectId: 'prj_ab12cd34',
      workspace: path.join(dir, 'proj-a'),
      threadId: 'run_know0001',
      title: '检查项目架构',
      mode: 'broadcast',
      createdAt: '2026-12-20T10:00:00.000Z',
    },
    snapshotWith('项目使用 Electron 管理窗口'),
  );
  assert.equal(saved, true);

  const reopened = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const record = reopened.getRun('run_know0001');
  assert.ok(record);
  assert.equal(record.entries.length, 1);
  assert.equal(record.entries[0].content, '项目使用 Electron 管理窗口');
  assert.equal(record.counts.total, 1);
  assert.equal(record.projectId, 'prj_ab12cd34');
  assert.equal(record.title, '检查项目架构');
});

test('P1-1 KnowledgeStore：落盘前脱敏，文件与返回值都不含密钥', (t) => {
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  store.saveRun(
    { runId: 'run_know0002', projectId: '', workspace: '', createdAt: '2026-12-20T10:00:00.000Z' },
    snapshotWith(`token = ${SECRET}`),
  );
  const file = path.join(dir, 'knowledge', 'run_know0002.json');
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes(SECRET), false, '落盘文件里不能出现原始密钥');
  const record = new KnowledgeStore({ root: path.join(dir, 'knowledge') }).getRun('run_know0002');
  assert.equal(JSON.stringify(record).includes(SECRET), false);
  assert.match(record.entries[0].content, /已隐藏/);

  const sanitized = sanitizeKnowledgeEntry({ id: 'knowledge-002', content: `key ${SECRET}` });
  assert.equal(JSON.stringify(sanitized).includes(SECRET), false);
});

test('P1-1 KnowledgeStore：搜索默认要求范围，按项目/工作区/关键词/运行过滤且不串项目', (t) => {
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const base = { createdAt: '2026-12-20T10:00:00.000Z', mode: 'broadcast', threadId: '' };
  store.saveRun(
    {
      ...base,
      runId: 'run_know0011',
      projectId: 'prj_aaaaaaaa11111111',
      workspace: path.join(dir, 'a'),
      title: '项目 A 的结论',
    },
    snapshotWith('项目 A 用 SQLite 存储'),
  );
  store.saveRun(
    {
      ...base,
      runId: 'run_know0012',
      projectId: 'prj_bbbbbbbb22222222',
      workspace: path.join(dir, 'b'),
      title: '项目 B 的结论',
    },
    snapshotWith('项目 B 用 PostgreSQL 存储'),
  );

  const noScope = store.search({});
  assert.equal(noScope.scopeRequired, true, '没有范围时不能返回全库知识');
  assert.equal(noScope.entries.length, 0);

  const projectA = store.search({ projectId: 'prj_aaaaaaaa11111111' });
  assert.equal(projectA.scopeRequired, undefined);
  assert.equal(projectA.entries.length, 1);
  assert.equal(projectA.entries[0].content, '项目 A 用 SQLite 存储');
  assert.equal(projectA.entries[0].origin.runId, 'run_know0011');
  assert.equal(JSON.stringify(projectA).includes('PostgreSQL'), false);

  const workspaceB = store.search({ workspace: path.join(dir, 'b') });
  assert.equal(workspaceB.entries.length, 1);
  assert.match(workspaceB.entries[0].content, /PostgreSQL/);

  const keyword = store.search({ projectId: 'prj_aaaaaaaa11111111', query: 'sqlite' });
  assert.equal(keyword.entries.length, 1);
  const miss = store.search({ projectId: 'prj_aaaaaaaa11111111', query: 'postgres' });
  assert.equal(miss.entries.length, 0);

  const byRun = store.search({ runId: 'run_know0012' });
  assert.equal(byRun.entries.length, 1);
  assert.match(byRun.entries[0].content, /PostgreSQL/);

  const byType = store.search({ projectId: 'prj_aaaaaaaa11111111', type: 'failure' });
  assert.equal(byType.entries.length, 0);
});

test('P1-1 KnowledgeStore：游标分页不重不漏，时间过滤生效', (t) => {
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  for (let i = 1; i <= 5; i += 1) {
    store.saveRun(
      {
        runId: `run_knowpage${String(i).padStart(2, '0')}`,
        projectId: 'prj_aaaaaaaa11111111',
        workspace: '',
        createdAt: `2026-12-1${i}T10:00:00.000Z`,
      },
      {
        entries: [
          {
            id: 'knowledge-001',
            type: 'fact',
            content: `分页条目 ${i}`,
            createdAt: `2026-12-1${i}T10:00:00.000Z`,
            updatedAt: `2026-12-1${i}T10:00:00.000Z`,
          },
        ],
      },
    );
  }
  const first = store.search({ projectId: 'prj_aaaaaaaa11111111', limit: 2 });
  assert.equal(first.entries.length, 2);
  assert.ok(first.nextCursor);
  assert.equal(first.total, 5);
  const second = store.search({
    projectId: 'prj_aaaaaaaa11111111',
    limit: 2,
    cursor: first.nextCursor,
  });
  assert.equal(second.entries.length, 2);
  const third = store.search({
    projectId: 'prj_aaaaaaaa11111111',
    limit: 2,
    cursor: second.nextCursor,
  });
  assert.equal(third.entries.length, 1);
  assert.equal(third.nextCursor, null);
  const ids = [...first.entries, ...second.entries, ...third.entries].map((item) => item.content);
  assert.equal(new Set(ids).size, 5);

  const ranged = store.search({
    projectId: 'prj_aaaaaaaa11111111',
    from: '2026-12-14T00:00:00.000Z',
    to: '2026-12-15T23:59:59.000Z',
  });
  assert.deepEqual(ranged.entries.map((item) => item.content).sort(), ['分页条目 4', '分页条目 5']);

  const bad = store.search({ projectId: 'prj_aaaaaaaa11111111', cursor: 'not-a-cursor' });
  assert.equal(bad.badCursor, true);
});

test('P1-1 KnowledgeStore：保留策略按 maxRuns 清理最旧运行，单运行条数有上限', (t) => {
  assert.equal(KNOWLEDGE_KEEP_RUNS >= 200, true);
  assert.equal(KNOWLEDGE_MAX_ENTRIES_PER_RUN, 200);
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge'), maxRuns: 3 });
  for (let i = 1; i <= 5; i += 1) {
    store.saveRun(
      {
        runId: `run_knowprune${i}`,
        projectId: 'prj_aaaaaaaa11111111',
        workspace: '',
        createdAt: `2026-12-1${i}T10:00:00.000Z`,
      },
      snapshotWith(`条目 ${i}`),
    );
  }
  const files = fs.readdirSync(path.join(dir, 'knowledge')).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 3, '只保留最近 3 个运行知识文件');
  assert.equal(store.getRun('run_knowprune1'), null);
  assert.equal(store.getRun('run_knowprune2'), null);
  assert.ok(store.getRun('run_knowprune5'));

  const many = snapshotWith('x').entries[0];
  const over = Array.from({ length: 230 }, (_, index) => ({ ...many, id: `knowledge-${index + 1}` }));
  store.saveRun(
    {
      runId: 'run_knowbig001',
      projectId: 'prj_aaaaaaaa11111111',
      workspace: '',
      createdAt: '2026-12-20T10:00:00.000Z',
    },
    { entries: over },
  );
  const big = store.getRun('run_knowbig001');
  assert.equal(big.entries.length, KNOWLEDGE_MAX_ENTRIES_PER_RUN);

  assert.equal(store.removeRun('run_knowbig001'), true);
  assert.equal(store.getRun('run_knowbig001'), null);
  assert.throws(() => store.saveRun({ runId: '../escape' }, snapshotWith('x')));
});

test('P1-1 编排器：知识落盘，重启后 knowledgeOf 与 reviewKnowledge 仍可用', async (t) => {
  const dir = tmpDir(t);
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const harnesses = [{ id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 }];
  const makeOrch = (knowledgeStore) =>
    new Orchestrator({
      store: new Store(path.join(dir, 'sessions.json')),
      config: {
        settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [workspace] },
        findHarness: (id) => harnesses.find((item) => item.id === id) || null,
        runtimeSecrets: () => ({}),
      },
      knowledgeStore,
      execute: async ({ harness }) => ({
        state: 'COMPLETED',
        exitCode: 0,
        output: '```knowledge\n{"type":"fact","content":"持久化后的知识条目"}\n```',
        durationMs: 5,
        harnessId: harness.id,
        name: harness.name,
        monogram: harness.monogram,
      }),
    });
  const store1 = new Store(path.join(dir, 'sessions.json'));
  const knowledgeRoot = path.join(dir, 'knowledge');
  const orch1 = new Orchestrator({
    store: store1,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [workspace] },
      findHarness: (id) => harnesses.find((item) => item.id === id) || null,
      runtimeSecrets: () => ({}),
    },
    knowledgeStore: new KnowledgeStore({ root: knowledgeRoot }),
    execute: async () => ({
      state: 'COMPLETED',
      exitCode: 0,
      output: '```knowledge\n{"type":"fact","content":"持久化后的知识条目"}\n```',
      durationMs: 5,
    }),
  });
  const started = await orch1.start({
    prompt: '记一条知识',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: workspace,
    projectId: '',
    workspace,
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const run = store1.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const saved = new KnowledgeStore({ root: knowledgeRoot }).getRun(started.id);
  assert.ok(saved, '运行结束后知识条目已落盘');
  assert.equal(saved.entries[0].content, '持久化后的知识条目');

  // 模拟重启：新 Store + 新 Orchestrator（内存里没有任何知识空间）
  const restarted = makeOrch(new KnowledgeStore({ root: knowledgeRoot }));
  const restored = restarted.knowledgeOf(started.id);
  assert.ok(restored, '重启后 knowledgeOf 应读回持久化结果');
  assert.equal(restored.counts.total, 1);
  assert.equal(restored.entries[0].content, '持久化后的知识条目');

  const verified = restarted.reviewKnowledge(started.id, { id: 'knowledge-001', action: 'verify' });
  assert.equal(verified.verification, VERIFICATION.VERIFIED);
  assert.equal(restarted.knowledgeOf(started.id).counts.confirmed, 1);
  const afterRestart = new KnowledgeStore({ root: knowledgeRoot }).getRun(started.id);
  assert.equal(afterRestart.entries[0].verification, VERIFICATION.VERIFIED, '核验结果也要落盘');
});

async function bootServer(t, core) {
  const server = await startServer({ core, token: 'knowledge-token', port: 0 });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

test('P1-1 HTTP：GET /api/runs/:id/knowledge 在重启后返回持久化知识，GET /api/knowledge 校验范围与分页', async (t) => {
  const dir = tmpDir(t);
  const knowledge = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  knowledge.saveRun(
    {
      runId: 'run_knowapi1',
      projectId: 'prj_aaaaaaaa11111111',
      workspace: path.join(dir, 'ws'),
      threadId: 'run_knowapi1',
      title: '接口测试运行',
      createdAt: '2026-12-20T10:00:00.000Z',
    },
    snapshotWith('接口层的知识内容'),
  );
  const run = {
    id: 'run_knowapi1',
    prompt: '接口测试',
    state: 'COMPLETED',
    mode: 'broadcast',
    steps: [],
    synthesis: null,
    createdAt: '2026-12-20T10:00:00.000Z',
  };
  const core = {
    store: {
      list: () => [run],
      get: (id) => (id === run.id ? run : null),
      file: path.join(dir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    knowledge,
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
    orchestrator: {
      knowledgeOf: (runId) => {
        const record = knowledge.getRun(runId);
        return record ? { entries: record.entries, counts: record.counts } : null;
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 1 }, lanes: [] }),
    },
  };
  const base = await bootServer(t, core);
  const auth = { Authorization: 'Bearer knowledge-token' };

  const anonymous = await fetch(`${base}/api/runs/${run.id}/knowledge`);
  assert.equal(anonymous.status, 401);

  const runKnowledge = await fetch(`${base}/api/runs/${run.id}/knowledge`, { headers: auth });
  assert.equal(runKnowledge.status, 200);
  const runBody = await runKnowledge.json();
  assert.equal(runBody.knowledge.counts.total, 1);
  assert.equal(runBody.knowledge.entries[0].content, '接口层的知识内容');

  const missingRun = await fetch(`${base}/api/runs/run_knowmiss9/knowledge`, { headers: auth });
  assert.equal(missingRun.status, 404);

  const noScope = await fetch(`${base}/api/knowledge`, { headers: auth });
  assert.equal(noScope.status, 400);
  const noScopeBody = await noScope.json();
  assert.equal(noScopeBody.error?.code || noScopeBody.code, 'knowledge_scope_required');

  const badProject = await fetch(`${base}/api/knowledge?projectId=bad`, { headers: auth });
  assert.equal(badProject.status, 400);
  const badType = await fetch(`${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&type=nope`, {
    headers: auth,
  });
  assert.equal(badType.status, 400);
  const badCursor = await fetch(`${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&cursor=notbase64!`, {
    headers: auth,
  });
  assert.equal(badCursor.status, 400);

  const scoped = await fetch(
    `${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&query=${encodeURIComponent('知识')}`,
    { headers: auth },
  );
  assert.equal(scoped.status, 200);
  const scopedBody = await scoped.json();
  assert.equal(scopedBody.entries.length, 1);
  assert.equal(scopedBody.entries[0].origin.runId, run.id);
  assert.equal(scopedBody.scope.projectId, 'prj_aaaaaaaa11111111');
  assert.equal(scopedBody.retention.knowledgeRuns, KNOWLEDGE_KEEP_RUNS);
  assert.ok(scopedBody.retention.boardRuns >= 1);

  const forbiddenScope = await fetch(`${base}/api/knowledge?projectId=prj_bbbbbbbb22222222`, {
    headers: auth,
  });
  assert.equal(forbiddenScope.status, 200);
  const forbiddenBody = await forbiddenScope.json();
  assert.equal(forbiddenBody.entries.length, 0, '别的项目查不到这个项目的知识');
});
