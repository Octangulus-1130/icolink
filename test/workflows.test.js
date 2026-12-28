import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import {
  normalizeTemplate,
  renderTemplate,
  validateParams,
  validateTemplate,
} from '../src/workflows/schema.js';

function tempDir(t, prefix = 'icolink-wf-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const HARNESSES = ['workbuddy', 'dsh'];

function sample(overrides = {}) {
  return {
    name: '修 bug 的固定流程',
    description: '定位 → 修复 → 复核',
    params: [{ name: 'target', label: '目标模块', type: 'string', required: true, maxLength: 40 }],
    defaults: {
      harnesses: ['workbuddy'],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 600,
      budget: { policy: 'stop', limits: { maxDurationMs: 600000 } },
    },
    promptTemplate: '排查 {{target}} 的问题',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '定位',
          description: '阅读 {{target}}，找到失败点',
          assignedHarness: 'workbuddy',
          expectedOutput: ['定位.md'],
        },
        {
          id: 't2',
          title: '修复',
          description: '根据 t1 的定位修复',
          assignedHarness: 'workbuddy',
          dependencies: ['t1'],
        },
      ],
    },
    ...overrides,
  };
}

function fakeCore(t, dir) {
  const started = [];
  const runs = new Map();
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const core = {
    workflows: store,
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      // server 启动时会预热一次探测；假 core 给个空实现，别让它去 spawn。
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: {
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
    },
    orchestrator: {
      start: async (input) => {
        started.push(input);
        const run = {
          id: `run_wf${String(started.length).padStart(4, '0')}`,
          state: 'RUNNING',
          mode: input.mode,
          prompt: input.prompt,
          cwd: input.cwd,
          harnessIds: input.harnessIds,
          projectId: input.projectId || '',
          graph: input.graph || null,
          // 走真实的落盘形状：编排层会把设计图挂在运行上。
          design: input.design || null,
        };
        runs.set(run.id, run);
        return run;
      },
    },
  };
  return { core, started, runs, store };
}

async function boot(t, core) {
  const token = 'wf-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { base, auth };
}

test('A-403 模板模型：归一化只保留设计字段，参数按类型收敛', () => {
  const template = normalizeTemplate({
    ...sample(),
    params: [
      { name: 'target', type: 'string', required: true, maxLength: 40 },
      { name: 'depth', type: 'enum', options: ['浅', '深'], default: '浅' },
      { name: 'retries', type: 'number', default: 2 },
      { name: 'dry', type: 'boolean', default: false },
      { name: 'bad name!', type: 'string' },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '定位',
          description: '看 {{target}}',
          status: 'COMPLETED',
          output: '某次运行的输出',
          attempts: 3,
        },
      ],
    },
  });
  assert.equal(template.params.length, 4, '非法参数名被丢弃');
  assert.equal(template.graph.tasks[0].status, undefined, '模板不保存运行时状态');
  assert.equal(template.graph.tasks[0].output, undefined);
  assert.equal(template.graph.tasks[0].attempts, undefined);
});

test('A-403 模板校验：拒绝不存在的 Harness、悬空依赖与空图', () => {
  const badHarness = normalizeTemplate(
    sample({
      defaults: { harnesses: ['ghost'] },
    }),
  );
  const verdict = validateTemplate(badHarness, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /默认 Harness 不存在：ghost/);

  const dangling = normalizeTemplate(
    sample({
      graph: {
        tasks: [
          {
            id: 't1',
            title: 'a',
            description: '做点什么',
            dependencies: ['nope'],
          },
        ],
      },
    }),
  );
  const second = validateTemplate(dangling, { harnessIds: HARNESSES });
  assert.equal(second.ok, false);
  assert.match(second.problems.join('；'), /nope/);

  const empty = normalizeTemplate({ name: '空', graph: { tasks: [] } });
  assert.match(validateTemplate(empty, { harnessIds: HARNESSES }).problems.join('；'), /任务图是空的/);
});

test('A-403 参数校验：必填、数字、枚举、格式', () => {
  const params = normalizeTemplate(
    sample({
      params: [
        { name: 'target', type: 'string', required: true },
        { name: 'depth', type: 'enum', options: ['浅', '深'] },
        { name: 'retries', type: 'number' },
        { name: 'slug', type: 'string', pattern: '^[a-z-]+$' },
      ],
    }),
  ).params;

  const missing = validateParams(params, {});
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /缺少必填参数/);

  const badNumber = validateParams(params, { target: 'x', retries: '很多' });
  assert.match(badNumber.problems.join('；'), /需要数字/);

  const badEnum = validateParams(params, { target: 'x', depth: '中' });
  assert.match(badEnum.problems.join('；'), /只能是/);

  const badPattern = validateParams(params, { target: 'x', slug: 'Bad Slug' });
  assert.match(badPattern.problems.join('；'), /不符合格式要求/);

  const ok = validateParams(params, { target: 'x', depth: '深', retries: 2, slug: 'good-slug' });
  assert.equal(ok.ok, true);
  assert.equal(ok.values.retries, 2);
});

test('A-403 渲染：占位符替换、有图强制 lead、默认值透传', () => {
  const template = normalizeTemplate(sample());
  const rendered = renderTemplate(template, { target: '登录模块' });
  assert.equal(rendered.ok, true);
  assert.equal(rendered.mode, 'lead');
  assert.equal(rendered.harnessIds[0], 'workbuddy');
  assert.equal(rendered.timeoutMs, 600000);
  assert.equal(rendered.budget.policy, 'stop');
  assert.match(rendered.prompt, /登录模块/);
  assert.match(rendered.graph.tasks[0].description, /登录模块/);
});

test('A-403 存储：写盘失败要回滚内存，不能留下「当前可见、重启消失」', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  const { atomicWriteJson } = await import('../src/util.js');
  let fail = false;
  const store = new WorkflowStore(file, {
    // 注入写盘失败：磁盘满 / 目录只读 / Windows 上被杀软挡住 rename 都是这一类。
    writeJson: (...args) => {
      if (fail) throw new Error('磁盘只读');
      return atomicWriteJson(...args);
    },
  });

  const created = store.create(sample(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const id = created.workflow.id;
  assert.equal(store.update(id, { name: '改名' }, { harnessIds: HARNESSES }).ok, true);

  fail = true;
  const updated = store.update(id, { name: '改坏了' }, { harnessIds: HARNESSES });
  assert.equal(updated.ok, false);
  assert.equal(updated.code, 'workflow_save_failed');
  assert.equal(store.get(id).name, '改名', '更新失败不能把新名字留在内存里');

  const removed = store.remove(id);
  assert.equal(removed.ok, false);
  assert.ok(store.get(id), '删除失败要把模板放回去');
  assert.equal(store.list().length, 1);

  const copied = store.copy(id, { harnessIds: HARNESSES });
  assert.equal(copied.ok, false);
  assert.equal(store.list().length, 1, '复制失败不能多出一个只在内存里的副本');

  const exported = store.exportOne(id);
  const imported = store.importOne(exported.document, { harnessIds: HARNESSES });
  assert.equal(imported.ok, false, '导入同样不能只在内存里成功');
  assert.equal(store.list().length, 1);

  fail = false;
  const reloaded = new WorkflowStore(file);
  reloaded.load();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.get(id).name, '改名', '磁盘上仍是最后一次成功写入的值');
});

test('A-403 存储：创建、版本自增、复制、删除、导入导出', (t) => {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));

  const created = store.create(sample(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true);
  assert.match(created.workflow.id, /^wf_[a-z0-9]{8,16}$/);
  assert.equal(created.workflow.version, 1);

  const updated = store.update(created.workflow.id, { name: '改过名' }, { harnessIds: HARNESSES });
  assert.equal(updated.ok, true);
  assert.equal(updated.workflow.version, 2, '每次更新版本 +1');
  assert.equal(updated.workflow.name, '改过名');

  const copied = store.copy(created.workflow.id, { harnessIds: HARNESSES });
  assert.equal(copied.ok, true);
  assert.notEqual(copied.workflow.id, created.workflow.id);
  assert.match(copied.workflow.name, /副本/);
  assert.equal(copied.workflow.version, 1);

  const exported = store.exportOne(created.workflow.id);
  assert.equal(exported.ok, true);
  assert.equal(exported.document.schema, 'icolink.workflow/1');

  const imported = store.importOne(exported.document, { harnessIds: HARNESSES });
  assert.equal(imported.ok, true);
  assert.equal(imported.renamed, true, 'id 冲突时另起一个，不覆盖');
  assert.notEqual(imported.workflow.id, created.workflow.id);

  assert.equal(store.list().length, 3);
  assert.equal(store.remove(created.workflow.id).ok, true);
  assert.equal(store.get(created.workflow.id), null);
});

test('A-403 存储：损坏的文件先备份，再按空表启动', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  fs.writeFileSync(file, '{ 这不是 JSON');
  const store = new WorkflowStore(file);
  const loaded = store.load();
  assert.equal(loaded.blocked, false, '能备份就不算 blocked');
  assert.equal(loaded.repaired, true);
  assert.equal(store.list().length, 0);
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1, '原文件要留一份备份');
});

test('A-403 HTTP：创建模板并在启动时渲染参数、透传默认值', async (t) => {
  const dir = tempDir(t);
  const { core, started } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);

  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sample()),
  });
  assert.equal(created.status, 201);
  const { workflow } = await created.json();
  assert.match(workflow.id, /^wf_/);

  const runResponse = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { target: '登录模块' }, confirm: true }),
  });
  assert.equal(runResponse.status, 201);
  const { run } = await runResponse.json();
  assert.equal(run.mode, 'lead');
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].harnessIds, ['workbuddy']);
  assert.equal(started[0].timeoutMs, 600000);
  assert.equal(started[0].budget.policy, 'stop');
  assert.match(started[0].graph.tasks[0].description, /登录模块/);
  assert.match(started[0].prompt, /登录模块/);
});

test('A-403 HTTP：缺必填参数返回 400，不创建运行', async (t) => {
  const dir = tempDir(t);
  const { core, started } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sample()),
  });
  const { workflow } = await created.json();

  const response = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: {}, confirm: true }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'workflow_param_invalid');
  assert.match(body.error, /目标模块/);
  assert.equal(started.length, 0, '参数不合法不能先跑起来');
});

test('A-403 HTTP：引用不存在的 Harness 时保存被拒', async (t) => {
  const dir = tempDir(t);
  const { core } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  const response = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sample({ defaults: { harnesses: ['ghost'] } })),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'workflow_invalid');
  assert.match(body.error, /ghost/);
});

test('A-403 HTTP：复制、导出、导入、删除', async (t) => {
  const dir = tempDir(t);
  const { core } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sample()),
  });
  const { workflow } = await created.json();

  const copied = await fetch(`${base}/api/workflows/${workflow.id}/copy`, { method: 'POST', headers: auth });
  assert.equal(copied.status, 201);

  const exported = await fetch(`${base}/api/workflows/${workflow.id}/export`, { headers: auth });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition') || '', /workflow-/);
  const document = await exported.json();
  assert.equal(document.schema, 'icolink.workflow/1');

  const imported = await fetch(`${base}/api/workflows/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(document),
  });
  assert.equal(imported.status, 201);
  const importedBody = await imported.json();
  assert.equal(importedBody.renamed, true);

  const removed = await fetch(`${base}/api/workflows/${workflow.id}`, { method: 'DELETE', headers: auth });
  assert.equal(removed.status, 200);
  const list = await (await fetch(`${base}/api/workflows`, { headers: auth })).json();
  assert.equal(list.workflows.length, 2);
});

test('A-403 HTTP：从运行的任务图保存为模板，描述不被 200 字截断', async (t) => {
  const dir = tempDir(t);
  const { core, runs } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  const longText = '很长的任务描述'.repeat(60); // 480 字，超过 publicGraph 的 200 字上限

  runs.set('run_wfseed001', {
    id: 'run_wfseed001',
    state: 'COMPLETED',
    mode: 'lead',
    prompt: '原始指令',
    cwd: dir,
    harnessIds: ['workbuddy'],
    rounds: 2,
    synthesize: true,
    timeoutMs: 600000,
    budget: { policy: 'stop', limits: { maxDurationMs: 600000 } },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '定位',
          description: longText,
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
      ],
    },
  });

  const response = await fetch(`${base}/api/runs/run_wfseed001/workflow`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: '来自运行' }),
  });
  assert.equal(response.status, 201);
  const { workflow } = await response.json();
  assert.equal(workflow.name, '来自运行');
  assert.equal(workflow.graph.tasks[0].description.length, longText.length);
  assert.equal(workflow.defaults.harnesses[0], 'workbuddy');
});

test('A-403 HTTP：没有任务图的运行不能保存为模板', async (t) => {
  const dir = tempDir(t);
  const { core, runs } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  runs.set('run_wfseed002', {
    id: 'run_wfseed002',
    state: 'COMPLETED',
    mode: 'broadcast',
    prompt: 'x',
    cwd: dir,
    harnessIds: ['workbuddy'],
    graph: null,
  });
  const response = await fetch(`${base}/api/runs/run_wfseed002/workflow`, {
    method: 'POST',
    headers: auth,
    body: '{}',
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'run_without_graph');
});

test('A-404 HTTP：模板跑出来的运行存回模板，节点类型与分支不丢', async (t) => {
  const dir = tempDir(t);
  const { core } = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);

  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      name: '带分支的流程',
      // 声明参数：没有 params 时 {target} 不会被替换，断言就测不到渲染。
      params: [{ name: 'target', label: '目标模块', type: 'string', required: true }],
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          {
            id: 'a',
            kind: 'agent',
            title: '实现',
            description: '做 {{target}}',
            assignedHarness: 'workbuddy',
          },
          {
            id: 'c1',
            kind: 'condition',
            title: '是否通过',
            condition: { op: 'contains', value: 'PASS' },
            dependencies: ['a'],
          },
          {
            id: 'b',
            kind: 'agent',
            title: '发布',
            description: '发布',
            assignedHarness: 'workbuddy',
            dependencies: ['c1'],
            branch: { ref: 'c1', matches: true },
          },
          {
            id: 'd',
            kind: 'agent',
            title: '返工',
            description: '返工',
            assignedHarness: 'workbuddy',
            dependencies: ['c1'],
            branch: { ref: 'c1', matches: false },
          },
          {
            id: 'o1',
            kind: 'output',
            title: '报告',
            files: ['report.md'],
            dependencies: ['b'],
          },
        ],
      },
    }),
  });
  assert.equal(created.status, 201);
  const { workflow } = await created.json();

  const runResponse = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { target: '登录模块' }, confirm: true }),
  });
  assert.equal(runResponse.status, 201);
  const { run } = await runResponse.json();

  // 运行图是编译产物：里面没有 kind，条件变成了 when。
  const compiled = run.graph.tasks;
  assert.equal(
    compiled.some((task) => task.kind === undefined),
    true,
  );
  assert.equal(compiled.find((task) => task.id === 'b').when.negate, false);

  const saved = await fetch(`${base}/api/runs/${run.id}/workflow`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: '从运行存回来' }),
  });
  assert.equal(saved.status, 201);
  const { workflow: roundTrip } = await saved.json();

  const kinds = new Map(roundTrip.graph.tasks.map((node) => [node.id, node.kind]));
  assert.equal(kinds.get('c1'), 'condition', '条件节点不能退化成普通任务');
  assert.equal(kinds.get('o1'), 'output');
  assert.deepEqual(
    roundTrip.graph.tasks.find((node) => node.id === 'b').branch,
    { ref: 'c1', matches: true },
    '分支归属要原样回来',
  );
  assert.match(
    roundTrip.graph.tasks.find((node) => node.id === 'a').description,
    /登录模块/,
    '存回来的是渲染后的说明，不是带 {{target}} 的模板原文',
  );
});
