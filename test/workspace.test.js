/**
 * P-308：共享工作空间。
 *
 * 要守住的不是「能不能列出文件」，而是三件事：
 *
 *   1. 聚合：任务、文件、成果归属、知识、黑板在同一份视图里，且统计对得上；
 *   2. 冻结：运行结束后第一份快照定下来，之后不再被当前文件改写；
 *   3. 归档：只改 archived 标记，不改历史事实；不存在的条目不能被凭空归档。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WORKSPACE_SCHEMA, WorkspaceStore, buildWorkspace, collectWorkspace } from '../src/workspace.js';

function tempDir(t, prefix = 'icolink-workspace-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sampleRun(overrides = {}) {
  return {
    id: 'run_demo0001',
    projectId: 'prj_ab12cd34',
    title: '一次协作',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: '/tmp/workspace',
    graph: {
      tasks: [
        {
          id: 'task-001',
          title: '调研',
          status: 'COMPLETED',
          assignedHarness: 'alpha',
          attempts: 1,
          artifacts: ['notes.md'],
        },
        {
          id: 'task-002',
          title: '实现',
          status: 'FAILED',
          assignedHarness: 'beta',
          attempts: 2,
          artifacts: [],
        },
      ],
    },
    ...overrides,
  };
}

function sampleArtifacts() {
  return [
    {
      artifactId: 'art_aaaaaaaaaaaaaaaa',
      scope: 'input',
      name: 'brief.md',
      path: '/tmp/workspace/brief.md',
      size: 12,
      mediaType: 'text/markdown',
      sha256: 'a'.repeat(64),
      sourceHarness: '',
      taskId: '',
      versions: [],
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      artifactId: 'art_bbbbbbbbbbbbbbbb',
      scope: 'output',
      name: 'notes.md',
      path: '/tmp/workspace/notes.md',
      size: 34,
      mediaType: 'text/markdown',
      sha256: 'b'.repeat(64),
      sourceHarness: 'alpha',
      taskId: 'task-001',
      versions: [{ sha256: 'c'.repeat(64), size: 30, updatedAt: '2026-12-07T00:00:00.000Z' }],
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
  ];
}

function sampleKnowledge() {
  return [
    {
      id: 'knowledge-001',
      type: 'conclusion',
      content: '接口用 REST，不用 GraphQL',
      stage: 'confirmed',
      verification: 'verified',
      sourceHarness: 'alpha',
      sourceTask: 'task-001',
      references: [],
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      id: 'knowledge-002',
      type: 'failure',
      content: '旧方案在 Windows 上失败',
      stage: 'draft',
      verification: 'pending',
      sourceHarness: 'beta',
      sourceTask: 'task-002',
      references: ['knowledge-001'],
      createdAt: '2026-12-08T00:00:01.000Z',
      updatedAt: '2026-12-08T00:00:01.000Z',
    },
  ];
}

test('P-308 工作空间聚合任务、文件、成果归属、知识与黑板', () => {
  const snapshot = buildWorkspace({
    run: sampleRun(),
    artifacts: sampleArtifacts(),
    knowledge: [
      ...sampleKnowledge(),
      {
        ...sampleKnowledge()[0],
        id: 'knowledge-003',
        content: '密钥 sk-abcdefghijklmnopqrstuvwx 不该出现在快照里',
      },
    ],
    board: {
      entries: [
        { name: 'alpha', label: '调研', status: 'done', chars: 1200 },
        { name: 'beta', label: '实现', status: 'failed', chars: 800 },
      ],
    },
  });

  assert.equal(snapshot.schema, WORKSPACE_SCHEMA);
  assert.equal(snapshot.live, true);
  assert.equal(snapshot.frozenAt, '');
  assert.equal(snapshot.tasks.length, 2);
  assert.deepEqual(snapshot.stats.tasks, {
    total: 2,
    completed: 1,
    failed: 1,
    blocked: 0,
    running: 0,
    other: 0,
  });
  assert.equal(snapshot.stats.files.total, 2);
  assert.equal(snapshot.stats.files.input, 1);
  assert.equal(snapshot.stats.files.output, 1);
  assert.equal(snapshot.stats.knowledge.total, 3);
  assert.equal(snapshot.stats.knowledge.confirmed, 2);
  assert.equal(snapshot.files.find((file) => file.name === 'notes.md').versions.length, 1);

  const alpha = snapshot.outputs.find((item) => item.harnessId === 'alpha');
  assert.equal(alpha.taskCount, 1);
  assert.equal(alpha.fileCount, 1);
  const beta = snapshot.outputs.find((item) => item.harnessId === 'beta');
  assert.equal(beta.taskCount, 1);

  assert.equal(snapshot.board.chars, 2000);
  // 知识内容里的密钥不能进快照（界面与 MCP 都会读它）。
  assert.equal(JSON.stringify(snapshot).includes('sk-abcdefghijklmnopqrstuvwx'), false);
  assert.equal(JSON.stringify(snapshot).includes('[已隐藏:OpenAI 密钥]'), true);
});

test('P-308 冻结幂等：第二次冻结不会覆盖第一次的事实', (t) => {
  const dir = tempDir(t);
  const store = new WorkspaceStore(dir);
  const run = sampleRun();
  const first = store.freeze(run.id, buildWorkspace({ run, artifacts: sampleArtifacts() }));
  assert.equal(first.created, true);
  assert.ok(first.snapshot.frozenAt);

  const second = store.freeze(
    run.id,
    buildWorkspace({
      run: sampleRun({ state: 'FAILED', outcome: null }),
      artifacts: [],
    }),
  );
  assert.equal(second.created, false);
  assert.equal(second.snapshot.state, 'COMPLETED', '已冻结的快照不能被后一次调用改写');
  assert.equal(second.snapshot.files.length, 2);

  assert.equal(store.read(run.id).runId, run.id);
  assert.equal(store.read('run_notfound'), null);
});

test('P-308 归档只改标记：条目必须存在，历史事实不变', (t) => {
  const dir = tempDir(t);
  const store = new WorkspaceStore(dir);
  const run = sampleRun();
  store.freeze(
    run.id,
    buildWorkspace({
      run,
      artifacts: sampleArtifacts(),
      knowledge: sampleKnowledge(),
    }),
  );

  const archived = store.archive(run.id, {
    kind: 'files',
    id: 'art_bbbbbbbbbbbbbbbb',
    archived: true,
  });
  assert.ok(archived);
  assert.equal(archived.files.find((file) => file.artifactId === 'art_bbbbbbbbbbbbbbbb').archived, true);
  assert.equal(
    archived.files.find((file) => file.artifactId === 'art_bbbbbbbbbbbbbbbb').sha256,
    'b'.repeat(64),
  );
  assert.equal(archived.stats.files.archived, 1);
  assert.equal(archived.frozenAt, store.read(run.id).frozenAt, '归档不能改冻结时间');

  const knowledge = store.archive(run.id, {
    kind: 'knowledge',
    id: 'knowledge-002',
    archived: true,
  });
  assert.equal(knowledge.knowledge.find((entry) => entry.id === 'knowledge-002').archived, true);

  assert.equal(
    store.archive(run.id, { kind: 'files', id: 'art_ffffffffffffffff' }),
    null,
    '不存在的条目不能被归档',
  );
  assert.equal(store.archive(run.id, { kind: 'wrong', id: 'x' }), null);
});

test('P-308 运行结束后第一次访问就冻结，之后不再重新登记产出', async (t) => {
  const dir = tempDir(t);
  const store = new WorkspaceStore(dir);
  const calls = [];
  const core = {
    workspaces: store,
    artifacts: {
      indexRun: async (run) => {
        calls.push(run.id);
      },
      list: () => sampleArtifacts(),
    },
    orchestrator: { knowledgeOf: () => ({ entries: sampleKnowledge() }) },
    board: { snapshot: () => ({ entries: [{ name: 'alpha', chars: 10 }] }) },
  };
  const run = sampleRun();

  const first = await collectWorkspace(core, run, { freeze: true });
  assert.equal(first.frozen, true);
  assert.equal(first.created, true);
  assert.equal(calls.length, 1);

  const second = await collectWorkspace(core, run, { freeze: true });
  assert.equal(second.frozen, true);
  assert.equal(second.created, false);
  assert.equal(calls.length, 1, '冻结之后再访问不能重新扫描产出');
  assert.deepEqual(second.workspace, first.workspace);
});

test('P-308 运行中的视图是实时的，不落盘', async (t) => {
  const dir = tempDir(t);
  const store = new WorkspaceStore(dir);
  const core = {
    workspaces: store,
    artifacts: { indexRun: async () => {}, list: () => [] },
    orchestrator: { knowledgeOf: () => null },
    board: { snapshot: () => null },
  };
  const run = sampleRun({ state: 'RUNNING', outcome: null });
  const result = await collectWorkspace(core, run, { freeze: true });
  assert.equal(result.frozen, false);
  assert.equal(result.workspace.live, true);
  assert.equal(store.read(run.id), null, '运行中不应该产生冻结文件');
});
