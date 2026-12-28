import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runTool } from '../src/mcp-tools.js';
import { defaultMcpClient } from '../src/mcp-permissions.js';
import { WorkflowStore } from '../src/workflows/store.js';

const textOf = (result) => result.content.map((item) => item.text).join('\n');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-wf-harness-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sample(overrides = {}) {
  return {
    name: '测试工作流',
    description: '定位并修复问题',
    params: [{ name: 'target', label: '目标', type: 'string', required: true, maxLength: 40 }],
    defaults: {
      harnesses: ['a'],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 600,
    },
    promptTemplate: '处理 {{target}}',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '定位',
          description: '阅读 {{target}}',
          assignedHarness: 'a',
        },
      ],
    },
    ...overrides,
  };
}

function makeCore(t) {
  const dir = tempDir(t);
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const runs = new Map();
  const started = [];
  const core = {
    workflows,
    config: {
      settings: { workspaceRoots: [dir], budget: {}, sandbox: { mode: 'off' } },
      mergeHarnesses: () => ['a', 'b'].map((id) => ({ merged: { id } })),
      listHarnesses: () => ['a', 'b'].map((id) => ({ id, name: id, detected: true, version: '1.0.0' })),
    },
    projects: { get: () => null, rootsFor: (_project, roots) => roots },
    store: { storage: { maxRuns: 40 }, get: (id) => runs.get(id) || null, list: () => [...runs.values()] },
    board: null,
    orchestrator: {
      start: async (input) => {
        started.push(input);
        const run = {
          id: `run_wf${String(started.length).padStart(4, '0')}`,
          state: 'RUNNING',
          mode: input.mode || 'lead',
          prompt: input.prompt,
          cwd: input.cwd,
          projectId: input.projectId || '',
          steps: [],
          events: [],
          seq: 0,
        };
        runs.set(run.id, run);
        return run;
      },
    },
  };
  return { core, started };
}

function createWorkflow(core, overrides = {}) {
  const result = core.workflows.create(sample(overrides), { harnessIds: ['a', 'b'] });
  assert.equal(result.ok, true, result.error || '模板创建失败');
  return result.workflow;
}

function profileFor(workflowId, overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    requireConfirm: false,
    ...overrides,
    allow: { ...base.allow, ...(overrides.allow || {}) },
    actions: { read: true, dispatch: true, cancel: true, budget: true, ...(overrides.actions || {}) },
    workflows: {
      ...base.workflows,
      read: true,
      run: true,
      requireConfirm: false,
      allowedIds: [workflowId],
      ...(overrides.workflows || {}),
    },
  };
}

test('D-04 复审：preview 显示 reviewer/fallbackHarness，并把它们纳入执行者白名单', async (t) => {
  const { core, started } = makeCore(t);
  const wf = createWorkflow(core, {
    defaults: {
      harnesses: ['a'],
      mode: 'lead',
      rounds: 1,
      synthesize: false,
      timeoutSec: 60,
    },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '实现',
          description: '做 {{target}}',
          assignedHarness: 'a',
          retryPolicy: { maxAttempts: 2, fallbackHarness: 'b' },
        },
        {
          id: 'v1',
          kind: 'verify',
          title: '复核',
          assignedHarness: 'b',
          dependencies: ['t1'],
          reviewPolicy: { maxRevisions: 1 },
        },
      ],
    },
  });
  const full = await runTool(
    core,
    'icolink_workflow_preview',
    { workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { allow: { harnesses: ['a', 'b'] } }) },
  );
  assert.equal(full.isError, undefined, textOf(full));
  const plan = JSON.parse(textOf(full)).plan;
  assert.equal(plan.tasks[0].reviewer, 'b');
  assert.equal(plan.tasks[0].fallbackHarness, 'b');
  assert.equal(plan.tasks[0].retryPolicy.fallbackHarness, 'b');

  const limited = profileFor(wf.id, { allow: { harnesses: ['a'] } });
  const previewDenied = await runTool(
    core,
    'icolink_workflow_preview',
    { workflowId: wf.id, params: { target: 'x' } },
    { profile: limited },
  );
  assert.equal(previewDenied.isError, true);
  assert.match(textOf(previewDenied), /不允许调用 Harness/);
  const runDenied = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: limited },
  );
  assert.equal(runDenied.isError, true);
  assert.match(textOf(runDenied), /不允许调用 Harness/);
  assert.equal(started.length, 0);
});
