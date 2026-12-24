/* 批次 C 第一波：C-03 运行溯源（隐藏前置）+ 按工作流/版本统计 + 用户确认。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store, publicRun } from '../src/store.js';
import { WORKFLOW_EXAMPLES, prepareExampleTemplate } from '../public/examples.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { prepareWorkflowRun } from '../src/workflows/launch.js';
import { sanitizeWorkflowAttribution, workflowAttributionOf } from '../src/workflows/run-meta.js';
import { MIN_WORKFLOW_SAMPLE, UNATTRIBUTED_WORKFLOW, buildStats } from '../src/stats.js';

const NOW = Date.parse('2026-12-08T04:00:00.000Z');
const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-c03meta-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function run(overrides = {}) {
  return {
    id: 'run_c03stats01',
    projectId: '',
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-07T04:00:00.000Z',
    startedAt: '2026-12-07T04:00:00.000Z',
    endedAt: '2026-12-07T04:01:00.000Z',
    graph: { tasks: [] },
    steps: [],
    budget: {},
    ...overrides,
  };
}

function task(overrides = {}) {
  return {
    id: 't1',
    status: 'COMPLETED',
    assignedHarness: 'workbuddy',
    attempts: 1,
    requires: ['code'],
    reviews: [],
    ...overrides,
  };
}

test('C-03 隐藏前置：从模板启动时记录 workflowId/名称/版本/指纹/快照', (t) => {
  const dir = tempDir(t);
  const template = normalizeTemplate({
    ...prepareExampleTemplate(WORKFLOW_EXAMPLES[0], 'workbuddy', 'zh'),
  });
  template.id = 'wf_abcdef12';
  template.version = 3;
  const core = {
    config: {
      settings: { workspaceRoots: [dir], budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    workflows: { get: () => null },
  };
  const prepared = prepareWorkflowRun(core, template, {});
  assert.equal(prepared.workflowId, 'wf_abcdef12');
  assert.equal(prepared.workflowName, template.name);
  assert.equal(prepared.workflowVersion, 3);
  assert.match(prepared.workflowFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(prepared.workflowSnapshot.id, 'wf_abcdef12');
  assert.equal(prepared.workflowSnapshot.version, 3);
  assert.equal(prepared.workflowSnapshot.riskLevel, template.riskLevel);
  assert.equal(prepared.meta.workflowId, 'wf_abcdef12');
  assert.equal(prepared.meta.workflowVersion, 3);
  assert.equal(prepared.meta.workflowFingerprint, prepared.workflowFingerprint);

  const store = new Store(path.join(dir, 'sessions.json'));
  const created = store.createRun({
    prompt: '任务',
    mode: 'lead',
    harnessIds: ['workbuddy'],
    cwd: dir,
    projectId: '',
    workflowId: prepared.workflowId,
    workflowName: prepared.workflowName,
    workflowVersion: prepared.workflowVersion,
    workflowFingerprint: prepared.workflowFingerprint,
    workflowSnapshot: prepared.workflowSnapshot,
  });
  assert.equal(created.workflowId, 'wf_abcdef12');
  assert.equal(created.workflowVersion, 3);
  assert.equal(created.workflowSnapshot.name, template.name);
  store.updateRun(created.id, { state: 'COMPLETED', outcome: 'ok' });
  store.persist();

  // 落盘再读：旧/新字段都要保留，其余脱敏逻辑不变。
  const reloaded = new Store(path.join(dir, 'sessions.json'));
  const loaded = reloaded.ensureRun(created.id);
  assert.equal(loaded.workflowId, 'wf_abcdef12');
  assert.equal(loaded.workflowName, template.name);
  assert.equal(loaded.workflowVersion, 3);
  assert.equal(loaded.workflowFingerprint, prepared.workflowFingerprint);
  assert.equal(loaded.workflowSnapshot.version, 3);

  const pub = publicRun(loaded);
  assert.equal(pub.workflowId, 'wf_abcdef12');
  assert.equal(pub.workflowVersion, 3);
  assert.equal(pub.workflow.name, template.name);
  assert.equal(pub.workflowSnapshot.fingerprint, prepared.workflowFingerprint);

  // 派生运行（恢复/重试/分支）沿用归属。
  const inherited = workflowAttributionOf(loaded);
  assert.equal(inherited.workflowId, 'wf_abcdef12');
  assert.equal(inherited.workflowVersion, 3);
  assert.equal(inherited.workflowFingerprint, prepared.workflowFingerprint);
});

test('C-03 隐藏前置：旧运行缺字段可读，非法值被清空不伪装归属', () => {
  const legacy = sanitizeWorkflowAttribution({});
  assert.deepEqual(legacy, {
    workflowId: '',
    workflowName: '',
    workflowVersion: null,
    workflowFingerprint: '',
    workflow: null,
    workflowSnapshot: null,
  });
  const bad = sanitizeWorkflowAttribution({
    workflowId: '../evil',
    workflowName: 'x',
    workflowVersion: 2,
  });
  assert.equal(bad.workflowId, '');
  assert.equal(bad.workflowName, '');
  assert.equal(bad.workflowVersion, null);
  const unknownVersion = sanitizeWorkflowAttribution({ workflowId: 'wf_abcdef12', workflowVersion: 0 });
  assert.equal(unknownVersion.workflowId, 'wf_abcdef12');
  assert.equal(unknownVersion.workflowVersion, null);
});

test('C-03 统计：按 workflowId 与版本分组，不同版本不混合，旧运行归未归属', () => {
  const v1Complete = run({
    id: 'run_wfv1a',
    workflowId: 'wf_abcdef12',
    workflowName: '研究流程',
    workflowVersion: 1,
    state: 'COMPLETED',
    graph: {
      tasks: [
        task({
          id: 't1',
          attempts: 2,
          reviews: [
            { status: 'REQUEST_CHANGES', revision: 0 },
            { status: 'PASS', revision: 1, independenceOk: true },
          ],
        }),
      ],
    },
    steps: [{ harnessId: 'workbuddy', state: 'COMPLETED', durationMs: 100, output: 'secret' }],
    budget: { tokens: { value: 120 }, cost: { value: 0.02 } },
    userDecision: 'accepted',
  });
  const v1Failed = run({
    id: 'run_wfv1b',
    workflowId: 'wf_abcdef12',
    workflowName: '研究流程',
    workflowVersion: 1,
    state: 'FAILED',
    graph: {
      tasks: [
        task({
          id: 't2',
          status: 'FAILED',
          attempts: 1,
          reviewer: 'dsh',
          reviews: [],
        }),
      ],
    },
    steps: [],
    budget: {},
    userDecision: { decision: 'rejected' },
  });
  const v2 = run({
    id: 'run_wfv2a',
    workflowId: 'wf_abcdef12',
    workflowName: '研究流程',
    workflowVersion: 2,
    state: 'COMPLETED',
    graph: { tasks: [task({ id: 't3', status: 'COMPLETED' })] },
    steps: [],
    budget: {},
  });
  const legacy = run({
    id: 'run_legacy1',
    state: 'COMPLETED',
    graph: { tasks: [task({ id: 't4' })] },
    steps: [],
    budget: {},
  });
  const stats = buildStats([v1Complete, v1Failed, v2, legacy], { days: 0, now: NOW });
  assert.equal(stats.byWorkflow.length, 2, '一个工作流 + 一个未归属分组');

  const workflow = stats.byWorkflow.find((item) => item.workflowId === 'wf_abcdef12');
  assert.equal(workflow.workflowName, '研究流程');
  assert.equal(workflow.versions.length, 2, '版本分开，不混算');
  assert.equal(workflow.insufficient, false);

  const v1Row = workflow.versions.find((row) => row.version === 1);
  assert.equal(v1Row.runs.total, 2);
  assert.equal(v1Row.runs.successRate, 0.5);
  assert.equal(v1Row.runs.avgDurationMs, 60_000);
  assert.equal(v1Row.tasks.completionRate, 0.5);
  assert.equal(v1Row.tasks.taskCompletionRate, 0.5);
  assert.equal(v1Row.revisions.avgPerTask, 0.5);
  assert.equal(v1Row.tasks.retries, 1);
  assert.equal(v1Row.reviewer.unreviewed, 1, '声明复核者但没有复核记录按未复核');
  assert.equal(v1Row.resources.tokens.known, true);
  assert.equal(v1Row.resources.tokens.value, 120);
  assert.equal(v1Row.resources.cost.value, 0.02);
  assert.equal(v1Row.userConfirmation.accepted, 1);
  assert.equal(v1Row.userConfirmation.rejected, 1);
  assert.equal(v1Row.userConfirmation.acceptanceRate, 0.5);
  assert.equal(v1Row.insufficient, true, '两次运行仍少于最小样本数');
  assert.match(v1Row.note, /样本不足/);
  assert.equal(v1Row.sample.min, MIN_WORKFLOW_SAMPLE);

  const v2Row = workflow.versions.find((row) => row.version === 2);
  assert.equal(v2Row.runs.total, 1);
  assert.equal(v2Row.runs.successRate, 1, '版本 2 单独计算，不混入版本 1');
  assert.equal(v2Row.resources.tokens.known, false, '没有回报 Token 时必须未知');
  assert.equal(v2Row.resources.tokens.value, null);
  assert.doesNotMatch(JSON.stringify(v2Row.resources), /output|secret/);

  const unattributed = stats.byWorkflow.find((item) => item.unattributed === true);
  assert.equal(unattributed.workflowName, UNATTRIBUTED_WORKFLOW);
  assert.equal(unattributed.versions[0].workflowId, '');
  assert.equal(unattributed.versions[0].version, null);
  assert.equal(unattributed.versions[0].versionKnown, false);
  assert.equal(stats.byWorkflowVersion.length, 3, '平铺列表也按工作流+版本分开');
});

test('C-03 统计：用户确认记录可以从运行字段与接口状态归一化', () => {
  const stats = buildStats(
    [
      run({ id: 'run_d1', userDecision: { decision: 'accepted' } }),
      run({ id: 'run_d2', userDecision: 'modified' }),
      run({ id: 'run_d3', userDecision: { result: 'reject' } }),
      run({ id: 'run_d4' }),
    ],
    { days: 0, now: NOW },
  );
  const row = stats.byWorkflowVersion[0];
  assert.equal(row.userConfirmation.accepted, 1);
  assert.equal(row.userConfirmation.modified, 1);
  assert.equal(row.userConfirmation.rejected, 1);
  assert.equal(row.userConfirmation.total, 3);
  assert.equal(row.userConfirmation.known, true);
  assert.equal(row.userConfirmation.acceptanceRate, 1 / 3);
  const empty = buildStats([run({ id: 'run_d5' })], { days: 0, now: NOW });
  assert.equal(empty.byWorkflowVersion[0].userConfirmation.known, false);
  assert.equal(empty.byWorkflowVersion[0].userConfirmation.acceptanceRate, null);
});
