import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WorkflowStore } from '../src/workflows/store.js';
import { KnowledgeStore } from '../src/knowledge-store.js';
import { ENTRY_TYPES, STAGE, VERIFICATION } from '../src/knowledge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-cli-d-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, ICOLINK_HOME: dir, CONDUCTOR_HOME: dir },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function seedWorkflows(dir) {
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(
    {
      name: '登录修复流程',
      description: '定位登录并修复',
      domain: 'engineering',
      riskLevel: 'medium',
      tags: ['登录', 'review'],
      defaults: { harnesses: ['workbuddy'], mode: 'lead', rounds: 2, synthesize: true },
      promptTemplate: '修复 {{target}}',
      params: [{ name: 'target', label: '目标', type: 'string', default: '登录' }],
      graph: {
        tasks: [
          { id: 'a', title: '定位', description: '定位问题', assignedHarness: 'workbuddy' },
          {
            id: 'b',
            title: '修复',
            description: '修复问题',
            assignedHarness: 'workbuddy',
            dependencies: ['a'],
          },
        ],
      },
    },
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const updated = store.update(
    created.workflow.id,
    { name: '登录修复流程 v2' },
    { harnessIds: HARNESSES, note: '第二版' },
  );
  assert.equal(updated.ok, true, updated.error);
  return created.workflow.id;
}

function seedRuns(dir) {
  const now = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const legacy = {
    version: 1,
    runs: [
      {
        id: 'run_cli00001',
        prompt: '修复登录问题 sk-legacy-secret-1234567890abcdef',
        title: '修复登录',
        mode: 'lead',
        kind: 'run',
        cwd: dir,
        workspace: dir,
        harnessIds: ['workbuddy'],
        state: 'COMPLETED',
        outcome: 'ok',
        createdAt: now,
        updatedAt: now,
        endedAt: now,
        steps: [
          {
            id: 'stp_1',
            harnessId: 'workbuddy',
            name: '实现',
            state: 'COMPLETED',
            output: '完成登录修复，输出见 out/result.md token=sk-legacy-secret-1234567890abcdef',
          },
        ],
        synthesis: { output: '最终结论：登录问题已修复' },
      },
      {
        id: 'run_cli00002',
        prompt: '研究证据核查',
        title: '证据核查',
        mode: 'lead',
        kind: 'run',
        cwd: dir,
        workspace: dir,
        harnessIds: ['dsh'],
        state: 'FAILED',
        outcome: null,
        createdAt: now,
        updatedAt: now,
        endedAt: now,
        steps: [],
      },
    ],
  };
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(legacy), 'utf8');
  const knowledge = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  knowledge.saveRun(
    {
      runId: 'run_cli00001',
      projectId: '',
      workspace: dir,
      threadId: 'run_cli00001',
      title: '修复登录',
      mode: 'lead',
      createdAt: now,
    },
    {
      entries: [
        {
          id: 'knowledge-001',
          type: ENTRY_TYPES.FACT,
          content: '项目架构使用 Node 标准库，token=sk-knowledge-secret-1234567890abcdef',
          sourceHarness: 'workbuddy',
          sourceTask: 'a',
          verification: VERIFICATION.PENDING,
          stage: STAGE.DRAFT,
          references: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
    },
  );
}

test('D3/D4 CLI 只读：workflows examples/list/history/compare/preview 与 restore', (t) => {
  const dir = tempDir(t);
  const id = seedWorkflows(dir);

  const examples = runCli(dir, ['workflows', 'examples', '--category', 'research', '--json']);
  assert.equal(examples.status, 0, examples.stderr);
  const examplesJson = JSON.parse(examples.stdout);
  assert.ok(Array.isArray(examplesJson.examples));
  assert.ok(examplesJson.examples.length >= 1);
  assert.ok(examplesJson.examples.every((item) => item.category === 'research'));

  const humanExamples = runCli(dir, ['workflows', 'examples', '--query', '反方']);
  assert.equal(humanExamples.status, 0, humanExamples.stderr);
  assert.match(humanExamples.stdout, /反方/);

  const list = runCli(dir, ['workflows', 'list', '--query', '登录', '--tag', '登录', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const listJson = JSON.parse(list.stdout);
  assert.equal(listJson.workflows.length, 1);
  assert.equal(listJson.workflows[0].id, id);

  const badList = runCli(dir, ['workflows', 'list', '--risk', 'extreme']);
  assert.notEqual(badList.status, 0);

  const history = runCli(dir, ['workflows', 'history', id, '--json']);
  assert.equal(history.status, 0, history.stderr);
  const historyJson = JSON.parse(history.stdout);
  assert.equal(historyJson.workflowId, id);
  assert.deepEqual(
    historyJson.versions.map((item) => item.version),
    [1, 2],
  );

  const compare = runCli(dir, ['workflows', 'compare', id, '--from', '1', '--to', '2', '--json']);
  assert.equal(compare.status, 0, compare.stderr);
  const compareJson = JSON.parse(compare.stdout);
  assert.equal(compareJson.from, 1);
  assert.equal(compareJson.to, 2);
  assert.ok(compareJson.diff);

  const restore = runCli(dir, ['workflows', 'restore', id, '--version', '1', '--note', 'CLI 恢复']);
  assert.equal(restore.status, 0, restore.stderr);
  const history2 = runCli(dir, ['workflows', 'history', id, '--json']);
  const versions = JSON.parse(history2.stdout).versions;
  assert.equal(versions.at(-1).version, 3);
  assert.equal(versions.at(-1).note, 'CLI 恢复');
  assert.match(versions.at(-1).source, /restore:v1/);

  const designFile = path.join(dir, 'design.json');
  fs.writeFileSync(
    designFile,
    JSON.stringify({
      name: '临时预演',
      domain: 'engineering',
      defaults: { harnesses: ['workbuddy'] },
      graph: { tasks: [{ id: 'a', title: '做 A', description: '完成 A' }] },
    }),
    'utf8',
  );
  const preview = runCli(dir, ['workflows', 'preview', designFile, '--params', '{}', '--json']);
  assert.equal(preview.status, 0, preview.stderr);
  const previewJson = JSON.parse(preview.stdout);
  assert.equal(previewJson.ok, true);
  assert.equal(previewJson.plan.workflowName, '临时预演');
});

test('D4 CLI 只读：runs list/show/compare、stats、knowledge search/list', (t) => {
  const dir = tempDir(t);
  seedRuns(dir);

  const list = runCli(dir, ['runs', 'list', '--query', '登录', '--limit', '5', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const listJson = JSON.parse(list.stdout);
  assert.equal(listJson.runs.length, 1);
  assert.equal(listJson.runs[0].id, 'run_cli00001');
  assert.equal(listJson.filters.query, '登录');
  assert.equal(listJson.retention.retentionRuns >= 1, true);

  const show = runCli(dir, ['runs', 'show', 'run_cli00001', '--json']);
  assert.equal(show.status, 0, show.stderr);
  const showJson = JSON.parse(show.stdout);
  assert.equal(showJson.id, 'run_cli00001');
  assert.equal(showJson.state, 'COMPLETED');
  assert.equal(show.stdout.includes('sk-legacy-secret'), false);

  const showHuman = runCli(dir, ['runs', 'show', 'run_cli00001']);
  assert.equal(showHuman.status, 0, showHuman.stderr);
  assert.match(showHuman.stdout, /run_cli00001/);
  assert.equal(showHuman.stdout.includes('sk-legacy-secret'), false);

  const missing = runCli(dir, ['runs', 'show', 'run_missing99']);
  assert.notEqual(missing.status, 0);

  const compare = runCli(dir, ['runs', 'compare', 'run_cli00001', 'run_cli00002', '--json']);
  assert.equal(compare.status, 0, compare.stderr);
  const compareJson = JSON.parse(compare.stdout);
  assert.equal(compareJson.left.id, 'run_cli00001');
  assert.equal(compareJson.right.id, 'run_cli00002');
  assert.equal(compareJson.status.equal, false);

  const stats = runCli(dir, ['stats', '--days', '7', '--json']);
  assert.equal(stats.status, 0, stats.stderr);
  const statsJson = JSON.parse(stats.stdout);
  assert.equal(statsJson.stats.overall.runs.total, 2);
  assert.equal(statsJson.stats.overall.runs.completed, 1);
  assert.ok(statsJson.stats.source);

  const statsHuman = runCli(dir, ['stats', '--days', '7']);
  assert.equal(statsHuman.status, 0, statsHuman.stderr);
  assert.match(statsHuman.stdout, /运行/);

  const badProject = runCli(dir, ['stats', '--project', 'bad']);
  assert.notEqual(badProject.status, 0);

  const knowledge = runCli(dir, [
    'knowledge',
    'search',
    '--run',
    'run_cli00001',
    '--query',
    '架构',
    '--json',
  ]);
  assert.equal(knowledge.status, 0, knowledge.stderr);
  const knowledgeJson = JSON.parse(knowledge.stdout);
  assert.equal(knowledgeJson.entries.length, 1);
  assert.equal(knowledge.stdout.includes('sk-knowledge-secret'), false);

  const knowledgeList = runCli(dir, ['knowledge', 'list', 'run_cli00001', '--json']);
  assert.equal(knowledgeList.status, 0, knowledgeList.stderr);
  const knowledgeListJson = JSON.parse(knowledgeList.stdout);
  assert.equal(knowledgeListJson.total, 1);

  const noScope = runCli(dir, ['knowledge', 'search', '--query', '架构']);
  assert.notEqual(noScope.status, 0);
  assert.match(noScope.stderr, /范围/);
});

test('D4 CLI 只读：diagnostics 输出 JSON 与 --out，帮助列出新命令', (t) => {
  const dir = tempDir(t);
  const diagnostics = runCli(dir, ['diagnostics', '--json']);
  assert.equal(diagnostics.status, 0, diagnostics.stderr);
  const bundle = JSON.parse(diagnostics.stdout);
  assert.equal(bundle.localOnly, true);
  assert.equal(bundle.uploaded, false);

  const outFile = path.join(dir, 'diag.json');
  const written = runCli(dir, ['diagnostics', '--out', outFile, '--json']);
  assert.equal(written.status, 0, written.stderr);
  const writtenJson = JSON.parse(written.stdout);
  assert.equal(writtenJson.written, true);
  assert.equal(fs.existsSync(outFile), true);
  const fileBundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(fileBundle.localOnly, true);

  const help = runCli(dir, ['help']);
  assert.equal(help.status, 0, help.stderr);
  for (const word of ['runs list', 'runs show', 'runs compare', 'stats', 'knowledge', 'diagnostics']) {
    assert.match(help.stdout, new RegExp(word));
  }
  assert.match(help.stdout, /workflows examples/);
  assert.match(help.stdout, /workflows history/);
  assert.match(help.stdout, /workflows compare/);
  assert.match(help.stdout, /workflows restore/);
});
