/* 批次 C 第一波：C-04 版本历史与对比。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { STATIC_FILES, startServer } from '../src/server.js';
import { WorkflowStore, WORKFLOW_HISTORY_LIMIT } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { compareRunsByVersion, compareTemplates } from '../src/workflows/versioning.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-c04-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sample(overrides = {}) {
  return {
    name: '流程',
    description: 'v1',
    domain: 'engineering',
    riskLevel: 'medium',
    requiredCapabilities: ['tools'],
    expectedDeliverables: ['v1.md'],
    acceptanceCriteria: ['第一版验收'],
    recommendedHarnesses: ['workbuddy'],
    reviewPolicy: { required: false, independence: 'different-harness', maxRevisions: 1 },
    defaults: {
      harnesses: ['workbuddy'],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 600,
      budget: { policy: 'stop', limits: { maxDurationMs: 600000 } },
    },
    params: [{ name: 'target', label: '目标', type: 'string', default: 'a', maxLength: 40 }],
    promptTemplate: '处理 {{target}}',
    graph: {
      tasks: [
        {
          id: 'a',
          kind: 'agent',
          title: '任务 A',
          description: '做 {{target}}',
          assignedHarness: 'workbuddy',
        },
      ],
    },
    ...overrides,
  };
}

function boot(t, core) {
  return startServer({ core, token: 'c04-token', port: 0 }).then((server) => {
    t.after(() => server.close());
    return {
      base: `http://127.0.0.1:${server.port}`,
      auth: { Authorization: 'Bearer c04-token', 'content-type': 'application/json' },
    };
  });
}

test('C-04 历史：创建/更新保存版本快照，含版本号/时间/指纹/快照', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  const store = new WorkflowStore(file);
  const created = store.create(sample(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const id = created.workflow.id;
  const history1 = store.historyOf(id);
  assert.equal(history1.length, 1);
  assert.equal(history1[0].version, 1);
  assert.match(history1[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(history1[0].snapshot.name, '流程');
  assert.ok(history1[0].createdAt);
  assert.ok(history1[0].updatedAt);

  const updated = store.update(
    id,
    {
      name: '流程二代',
      params: [
        { name: 'target', label: '目标', type: 'string', default: 'b', maxLength: 80 },
        { name: 'extra', label: '附加', type: 'boolean', default: true },
      ],
      defaults: {
        harnesses: ['dsh'],
        mode: 'lead',
        rounds: 3,
        synthesize: true,
        timeoutSec: 1200,
        budget: { policy: 'ask', limits: { maxDurationMs: 1200000, maxTokens: 5000 } },
      },
      reviewPolicy: { required: true, independence: 'different-provider', maxRevisions: 2 },
      riskLevel: 'high',
      graph: {
        tasks: [
          {
            id: 'a',
            kind: 'agent',
            title: '任务 A',
            description: '做 {{target}}',
            assignedHarness: 'dsh',
          },
          {
            id: 'b',
            kind: 'agent',
            title: '任务 B',
            description: '复核',
            assignedHarness: 'workbuddy',
            dependencies: ['a'],
            reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
          },
        ],
      },
    },
    { harnessIds: HARNESSES },
  );
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.workflow.version, 2);

  const history2 = store.historyOf(id);
  assert.equal(history2.length, 2);
  assert.deepEqual(
    history2.map((item) => item.version),
    [1, 2],
  );
  assert.notEqual(history2[0].fingerprint, history2[1].fingerprint);
  assert.equal(history2[0].snapshot.name, '流程', '旧版本快照不被新保存覆盖');
  assert.equal(history2[1].snapshot.name, '流程二代');

  // 历史版本与当前模板是隔离的：改快照不会改 Store。
  const snapshot = store.getVersion(id, 1);
  snapshot.snapshot.name = '篡改';
  assert.equal(store.getVersion(id, 1).snapshot.name, '流程');
  assert.equal(store.get(id).name, '流程二代');
});

test('C-04 历史：旧 templates.json 没有 history 也能加载并回填当前版本', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  const legacy = {
    version: 1,
    workflows: [
      {
        id: 'wf_legacy12',
        name: '旧模板',
        description: '旧数据',
        version: 4,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-02-01T00:00:00.000Z',
        params: [],
        defaults: { harnesses: ['workbuddy'], mode: 'lead', rounds: 2, synthesize: true, timeoutSec: 0 },
        promptTemplate: '',
        graph: {
          tasks: [{ id: 'a', title: 'A', description: '做', assignedHarness: 'workbuddy' }],
        },
      },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const store = new WorkflowStore(file);
  store.load();
  const template = store.get('wf_legacy12');
  assert.ok(template);
  assert.equal(template.riskLevel, 'medium', '缺 C-01 元数据给默认');
  assert.equal(template.updatedAt, '2026-02-01T00:00:00.000Z', '旧记录时间不被加载改写');
  const history = store.historyOf('wf_legacy12');
  assert.equal(history.length, 1);
  assert.equal(history[0].version, 4);
  assert.equal(history[0].snapshot.name, '旧模板');
});

test('C-04 历史：版本数有界保留，始终保留最新版本', (t) => {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(sample(), { harnessIds: HARNESSES });
  const id = created.workflow.id;
  const rounds = WORKFLOW_HISTORY_LIMIT + 3;
  for (let index = 0; index < rounds; index += 1) {
    const result = store.update(id, { name: `版本 ${index + 2}` }, { harnessIds: HARNESSES });
    assert.equal(result.ok, true, result.error);
  }
  const history = store.historyOf(id);
  assert.equal(history.length, WORKFLOW_HISTORY_LIMIT);
  assert.equal(history.at(-1).version, rounds + 1);
  assert.equal(history.at(-1).snapshot.name, `版本 ${rounds + 1}`);
});

test('C-04 对比：节点、依赖、复核策略、参数、预算、执行者与元数据差异', () => {
  const before = normalizeTemplate(sample(), { id: 'wf_compare12', version: 1 });
  const after = normalizeTemplate(
    sample({
      name: '流程二代',
      riskLevel: 'high',
      reviewPolicy: { required: true, independence: 'different-provider', maxRevisions: 2 },
      params: [
        { name: 'target', type: 'string', default: 'b' },
        { name: 'extra', type: 'number', default: 1 },
      ],
      promptTemplate: '处理 {{target}} 和新目标',
      defaults: {
        harnesses: ['dsh'],
        mode: 'lead',
        rounds: 3,
        synthesize: false,
        timeoutSec: 1200,
        budget: { policy: 'ask', limits: { maxDurationMs: 1200000, maxTokens: 5000 } },
      },
      graph: {
        tasks: [
          {
            id: 'a',
            kind: 'agent',
            title: '任务 A2',
            description: '做 {{target}}',
            assignedHarness: 'dsh',
            reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
          },
          {
            id: 'b',
            kind: 'agent',
            title: '任务 B',
            description: '复核',
            assignedHarness: 'workbuddy',
            dependencies: ['a'],
            reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
          },
        ],
      },
    }),
    { id: 'wf_compare12', version: 2 },
  );
  const diff = compareTemplates(before, after);
  assert.equal(diff.changed, true);
  assert.equal(diff.unchanged, false);
  assert.equal(diff.from.version, 1);
  assert.equal(diff.to.version, 2);
  assert.deepEqual(diff.nodes.addedIds, ['b']);
  assert.deepEqual(diff.nodes.changedIds.sort(), ['a']);
  assert.deepEqual(diff.dependencies.addedPairs, ['b->a']);
  assert.equal(diff.reviewPolicy.changed, true);
  assert.equal(diff.reviewPolicy.from.required, false);
  assert.equal(diff.reviewPolicy.to.required, true);
  assert.equal(
    diff.reviewPolicy.nodeChanges.some((item) => item.id === 'a'),
    true,
  );
  assert.deepEqual(diff.params.addedNames, ['extra']);
  assert.deepEqual(diff.params.changedNames, ['target']);
  assert.equal(diff.inputs.promptTemplate.changed, true);
  assert.equal(diff.budget.changed, true);
  assert.equal(diff.budget.policy.changed, true);
  assert.equal(diff.budget.limits.changed.maxTokens.from, null);
  assert.equal(diff.budget.limits.changed.maxTokens.to, 5000);
  assert.equal(diff.budget.limits.changed.maxDurationMs.from, 600000);
  assert.equal(diff.executors.changed, true);
  assert.deepEqual(diff.executors.defaultHarnesses.added, ['dsh']);
  assert.deepEqual(diff.executors.defaultHarnesses.removed, ['workbuddy']);
  assert.equal(diff.metadata.changed, true);
  assert.equal(diff.metadata.changes.riskLevel.from, 'medium');
  assert.equal(diff.metadata.changes.riskLevel.to, 'high');

  const same = compareTemplates(before, before);
  assert.equal(same.unchanged, true);
  assert.equal(same.changed, false);
});

test('C-04 已有运行按版本对比：不同版本不混在一起', () => {
  const runs = [
    {
      id: 'run_v1a',
      workflowId: 'wf_compare12',
      workflowVersion: 1,
      state: 'COMPLETED',
      createdAt: '2026-12-01T00:00:00.000Z',
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:01:00.000Z',
      graph: { tasks: [] },
      steps: [],
      budget: {},
    },
    {
      id: 'run_v2a',
      workflowId: 'wf_compare12',
      workflowVersion: 2,
      state: 'FAILED',
      createdAt: '2026-12-02T00:00:00.000Z',
      startedAt: '2026-12-02T00:00:00.000Z',
      endedAt: '2026-12-02T00:01:00.000Z',
      graph: { tasks: [] },
      steps: [],
      budget: {},
    },
  ];
  const result = compareRunsByVersion(runs, { workflowId: 'wf_compare12', from: 1, to: 2 });
  assert.equal(result.mixed, false);
  assert.equal(result.from.runs, 1);
  assert.equal(result.from.overall.runs.successRate, 1);
  assert.equal(result.to.runs, 1);
  assert.equal(result.to.overall.runs.successRate, 0);
  assert.equal(result.from.insufficient, true);
});

test('C-04 版本对比在 Store 上可调用，缺版本时明确报错', (t) => {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(sample(), { harnessIds: HARNESSES });
  const id = created.workflow.id;
  assert.equal(store.compare(id, 1, 1).ok, true);
  assert.equal(store.compare(id, 1, 1).diff.unchanged, true);
  const missing = store.compare(id, 9, 1);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'workflow_version_missing');
});

test('C-04 HTTP：历史/对比端点返回快照与差异，旧模板升级不改变历史运行', async (t) => {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const historyRuns = [
    {
      id: 'run_hist0001',
      workflowId: 'wf_http0001',
      workflowVersion: 1,
      state: 'COMPLETED',
      createdAt: '2026-12-01T00:00:00.000Z',
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:01:00.000Z',
      graph: { tasks: [] },
      steps: [],
      budget: {},
    },
  ];
  const started = [];
  const core = {
    workflows: store,
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: {
      historyRuns: () => ({ runs: historyRuns, degraded: false }),
      list: () => historyRuns,
      get: () => null,
      storage: { readRun: () => null },
    },
    orchestrator: {
      start: async (input) => {
        started.push(input);
        return {
          id: `run_http000${started.length}`,
          state: 'RUNNING',
          graph: input.graph,
          design: input.design,
        };
      },
    },
  };
  const { base, auth } = await boot(t, core);

  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sample()),
  });
  const { workflow } = await created.json();
  assert.match(workflow.id, /^wf_/);

  // 用真实的历史 id 关联运行结果。
  historyRuns[0].workflowId = workflow.id;
  const patched = await fetch(`${base}/api/workflows/${workflow.id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ name: '流程二代', riskLevel: 'high' }),
  });
  assert.equal(patched.status, 200);

  const historyResponse = await fetch(`${base}/api/workflows/${workflow.id}/history`, { headers: auth });
  assert.equal(historyResponse.status, 200);
  const historyBody = await historyResponse.json();
  assert.equal(historyBody.currentVersion, 2);
  assert.equal(historyBody.versions.length, 2);
  assert.equal(historyBody.history.length, 2);

  const compareResponse = await fetch(`${base}/api/workflows/${workflow.id}/compare?from=1&to=2`, {
    headers: auth,
  });
  assert.equal(compareResponse.status, 200);
  const body = await compareResponse.json();
  assert.equal(body.from, 1);
  assert.equal(body.to, 2);
  assert.equal(body.diff.changed, true);
  assert.equal(body.diff.metadata.changes.name.to, '流程二代');
  assert.equal(body.runs.mixed, false);
  assert.equal(body.runs.from.runs, 1, '版本 1 的运行只计入版本 1');
  assert.equal(body.runs.to.runs, 0);

  // 版本对比不会改写任何历史运行。
  assert.equal(historyRuns[0].workflowVersion, 1);
  assert.equal(historyRuns[0].state, 'COMPLETED');

  const badVersion = await fetch(`${base}/api/workflows/${workflow.id}/compare?from=1&to=9`, {
    headers: auth,
  });
  assert.equal(badVersion.status, 404);
  assert.equal((await badVersion.json()).code, 'workflow_version_missing');
});

test('C-04 UI 静态：模板面板有元数据入口，版本历史面板已登记', () => {
  assert.ok(STATIC_FILES.has('/workflows/history-panel.js'));
  const panel = fs.readFileSync(new URL('../public/workflows/template-panel.js', import.meta.url), 'utf8');
  assert.match(panel, /模板元数据/);
  assert.match(panel, /验收标准/);
  assert.match(panel, /renderHistorySection/);
  const history = fs.readFileSync(new URL('../public/workflows/history-panel.js', import.meta.url), 'utf8');
  assert.match(history, /\/api\/workflows\/\$\{current\.id\}\/history/);
  assert.match(history, /\/compare\?from=/);
});
