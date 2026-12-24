import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';

/**
 * U01：`POST /api/workflows/preview` 必须与真正启动走同一套解析。
 *
 * 预演不再是前端自己推算：它调用 prepareWorkflowRun（只校验、不启动），
 * 所以「没有默认 Harness」「子工作流没展开」「参数不合法」这些在预演里
 * 看到的原因，就是点运行时收到的原因。
 */

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-preview-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function boot(t) {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const core = {
    workflows: store,
    projects: {
      get: () => null,
      rootsFor: (_project, roots) => roots,
      list: () => [],
    },
    // 预演只读这些；给出了 orchestrator 反而能证明它没被调用（见下面用例）。
    orchestrator: {
      start: () => {
        throw new Error('预演不能启动运行');
      },
    },
    config: {
      settings: { workspaceRoots: [dir], budget: {}, sandbox: { mode: 'off' } },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id } })),
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({ detected: [], missing: [] }),
    },
  };
  const token = 'preview-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, store, dir };
}

function preview(ctx, body) {
  return fetch(`${ctx.base}/api/workflows/preview`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('U01 预演接口：返回编译后的任务、模式与执行者候选，且不启动运行', async (t) => {
  const ctx = await boot(t);
  const response = await preview(ctx, {
    design: {
      name: '预览模板',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '分析', description: '分析需求' },
          {
            id: 'b',
            kind: 'agent',
            title: '实现',
            description: '实现模块',
            dependencies: ['a'],
          },
        ],
      },
    },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true, JSON.stringify(data.problems || []));
  assert.equal(data.plan.mode, 'lead', '有任务图就必须按 lead 执行，预演要说清');
  assert.deepEqual(
    data.plan.tasks.map((task) => task.id),
    ['a', 'b'],
  );
  assert.deepEqual(data.plan.harnessIds, ['workbuddy']);
  assert.equal(data.plan.tasks[0].harness, '', '没指定执行者的任务要留空，界面标自动分配');
  assert.ok(data.plan.sandbox, '预演要带实际沙箱结论');
});

test('U01 预演接口：没有默认 Harness 时给出与启动一致的原因', async (t) => {
  const ctx = await boot(t);
  const response = await preview(ctx, {
    design: {
      name: '无执行者',
      defaults: {},
      graph: { tasks: [{ id: 'a', kind: 'agent', title: '任务', description: '做事' }] },
    },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, false);
  assert.equal(data.code, 'workflow_harness_required');
  assert.match(data.problems.join('；'), /Harness/);
});

test('U01 预演接口：子工作流会真的展开成普通任务', async (t) => {
  const ctx = await boot(t);
  const child = ctx.store.create(
    normalizeTemplate({
      name: '子流程',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [{ id: 'x', kind: 'agent', title: '子步骤', description: '子任务' }],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(child.ok, true, child.error);

  const response = await preview(ctx, {
    design: {
      name: '父流程',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '准备', description: '准备' },
          { id: 's', kind: 'subflow', title: '子流程', dependencies: ['a'], templateId: child.workflow.id },
          { id: 'c', kind: 'agent', title: '收口', description: '收口', dependencies: ['s'] },
        ],
      },
    },
  });
  const data = await response.json();
  assert.equal(data.ok, true, JSON.stringify(data.problems || []));
  const ids = data.plan.tasks.map((task) => task.id);
  assert.ok(ids.includes('f1_x'), `预演必须包含展开后的子任务，实际 ${ids.join('、')}`);
  assert.equal(data.plan.subflows, 1);
  assert.deepEqual(data.plan.tasks.find((task) => task.id === 'c').dependencies, ['f1_x']);
});

test('U01 预演接口：必填参数没给时与启动报同一个错', async (t) => {
  const ctx = await boot(t);
  const response = await preview(ctx, {
    design: {
      name: '要参数',
      defaults: { harnesses: ['workbuddy'] },
      params: [{ name: 'topic', label: '主题', type: 'string', required: true }],
      graph: { tasks: [{ id: 'a', kind: 'agent', title: '任务', description: '做 {{topic}}' }] },
    },
  });
  const data = await response.json();
  assert.equal(data.ok, false);
  assert.equal(data.code, 'workflow_param_invalid');
  assert.match(data.problems.join('；'), /主题|topic/);
});
