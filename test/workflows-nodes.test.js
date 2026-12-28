import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import {
  compileWorkflowTasks,
  normalizeTemplate,
  renderTemplate,
  validateTemplate,
} from '../src/workflows/schema.js';
import { evaluateCondition, matchOutput } from '../src/task-graph/condition.js';
import { descendantsOf, planResumeWithCheck } from '../src/task-graph/resume.js';
import { normalizeGraph } from '../src/task-graph/schema.js';
import { Store } from '../src/store.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-wfn-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 一张覆盖五种节点的图：输入 → 实现 → 验证 → 条件 → 两条分支。 */
function branchSample(overrides = {}) {
  return {
    name: '带分支的流程',
    description: '输入 → 实现 → 验证 → 条件分支',
    params: [{ name: 'target', type: 'string', required: true }],
    defaults: { harnesses: ['workbuddy', 'dsh'] },
    promptTemplate: '处理 {{target}}',
    graph: {
      tasks: [
        { id: 'load', kind: 'input', title: '输入', files: ['spec.md'], dependencies: [] },
        {
          id: 't1',
          kind: 'agent',
          title: '实现',
          description: '实现 {{target}}',
          assignedHarness: 'workbuddy',
          dependencies: ['load'],
        },
        {
          id: 'v1',
          kind: 'verify',
          title: '复核',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
          reviewPolicy: { maxRevisions: 2 },
        },
        { id: 'out', kind: 'output', title: '产出', files: ['report.md'], dependencies: ['t1'] },
        {
          id: 'c1',
          kind: 'condition',
          title: '是否通过',
          condition: { op: 'contains', value: 'PASS' },
          dependencies: ['t1'],
        },
        {
          id: 't2',
          kind: 'agent',
          title: '继续',
          description: '进入下一步',
          assignedHarness: 'workbuddy',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
        {
          id: 't3',
          kind: 'agent',
          title: '修复',
          description: '修掉问题',
          assignedHarness: 'workbuddy',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: false },
        },
      ],
    },
    ...overrides,
  };
}

test('A-404 编译：验证变复核者、条件变 when、文件节点变输入产出清单', () => {
  const template = normalizeTemplate(branchSample());
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, true, verdict.problems.join('；'));

  const compiled = compileWorkflowTasks(template.graph.tasks);
  const byId = new Map(compiled.tasks.map((task) => [task.id, task]));

  assert.equal(byId.size, 3, '只有 agent 节点会进入执行图');
  const t1 = byId.get('t1');
  assert.equal(t1.reviewer, 'dsh', '验证节点成为上游任务的复核者');
  assert.equal(t1.reviewPolicy.maxRevisions, 2);
  assert.deepEqual(t1.inputArtifacts, ['spec.md'], '输入节点的文件进入下游任务');
  assert.deepEqual(t1.expectedOutput, ['report.md'], '产出节点的文件进入上游任务的期望产出');
  assert.match(t1.description, /spec\.md/);
  assert.match(t1.description, /report\.md/);

  const t2 = byId.get('t2');
  assert.deepEqual(t2.dependencies, ['t1'], '条件节点自身不执行，依赖收敛到被检查的任务');
  assert.equal(t2.when.ref, 't1');
  assert.equal(t2.when.op, 'contains');
  assert.equal(t2.when.negate, false);

  const t3 = byId.get('t3');
  assert.equal(t3.when.negate, true, '「不成立」一侧是同一个条件的取反');

  // 状态映射：验证节点没有自己的任务，指向被验证的任务；条件指向两条分支。
  assert.deepEqual(compiled.nodeMap.v1, ['t1']);
  assert.deepEqual([...compiled.nodeMap.c1].sort(), ['t2', 't3']);
  assert.deepEqual(compiled.nodeMap.load, []);
});

test('A-404 编译：旧模板（无 kind）仍按任务处理，并保留直接条件', () => {
  const template = normalizeTemplate({
    name: '旧模板',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', title: '一', description: '做一', assignedHarness: 'workbuddy' },
        {
          id: 'b',
          title: '二',
          description: '做二',
          assignedHarness: 'workbuddy',
          dependencies: ['a'],
          when: { ref: 'a', op: 'contains', value: 'OK' },
        },
      ],
    },
  });
  assert.equal(template.graph.tasks[0].kind, 'agent');
  const compiled = compileWorkflowTasks(template.graph.tasks);
  assert.equal(compiled.tasks[1].when.value, 'OK');
  assert.equal(compiled.tasks[1].when.negate, false);
});

test('A-404 校验：条件没有分支、验证两个上游、文件节点缺文件都被拒', () => {
  const noBranch = normalizeTemplate(branchSample());
  noBranch.graph.tasks = noBranch.graph.tasks.filter((node) => node.id !== 't2' && node.id !== 't3');
  const first = validateTemplate(noBranch, { harnessIds: HARNESSES });
  assert.equal(first.ok, false);
  assert.match(first.problems.join('；'), /还没有连出任何分支/);

  const twoUpstream = normalizeTemplate(branchSample());
  twoUpstream.graph.tasks.find((node) => node.id === 'v1').dependencies = ['t1', 't2'];
  const second = validateTemplate(twoUpstream, { harnessIds: HARNESSES });
  assert.match(second.problems.join('；'), /只能连一个要验证的任务/);

  const noFiles = normalizeTemplate(branchSample());
  noFiles.graph.tasks.find((node) => node.id === 'load').files = [];
  const third = validateTemplate(noFiles, { harnessIds: HARNESSES });
  assert.match(third.problems.join('；'), /还没有填写文件/);

  const wrongKind = normalizeTemplate({
    name: '错类型',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'i1', kind: 'input', title: '输入', files: ['a.md'] },
        {
          id: 'c1',
          kind: 'condition',
          title: '条件',
          condition: { op: 'contains', value: 'x' },
          dependencies: ['i1'],
        },
        {
          id: 't1',
          kind: 'agent',
          title: '任务',
          description: '做事',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
      ],
    },
  });
  const fourth = validateTemplate(wrongKind, { harnessIds: HARNESSES });
  assert.match(fourth.problems.join('；'), /上游必须是任务节点/);
});

test('A-404 条件求值：四种比较、取反、级联跳过与无法求值', () => {
  assert.equal(matchOutput('结果 PASS', { op: 'contains', value: 'PASS' }), true);
  assert.equal(matchOutput('结果 FAIL', { op: 'contains', value: 'PASS' }), false);
  assert.equal(matchOutput('结果 FAIL', { op: 'notContains', value: 'PASS' }), true);
  assert.equal(matchOutput('  PASS ', { op: 'equals', value: 'PASS' }), true);
  assert.equal(matchOutput('v1.2.3', { op: 'matches', value: '^v\\d+' }), true);
  assert.equal(matchOutput('结果 PASS', { op: 'contains', value: 'PASS', negate: true }), false);
  assert.equal(matchOutput('结果 FAIL', { op: 'contains', value: 'PASS', negate: true }), true);

  const graph = new Map([['a', { id: 'a', status: 'COMPLETED', output: 'PASS', dependencies: [] }]]);
  const get = (id) => graph.get(id) || null;

  const run = { id: 't', dependencies: ['a'], when: { ref: 'a', op: 'contains', value: 'PASS' } };
  assert.equal(evaluateCondition(run, get).action, 'run');
  const skip = { id: 'u', dependencies: ['a'], when: { ref: 'a', op: 'contains', value: 'NOPE' } };
  assert.equal(evaluateCondition(skip, get).action, 'skip');
  assert.match(evaluateCondition(skip, get).reason, /条件不成立/);

  // 上游被跳过：下游无条件跟着跳过。
  assert.equal(evaluateCondition({ id: 'v', dependencies: ['t2'] }, get, new Set(['t2'])).action, 'skip');
  // 条件引用的任务不存在：失败，而不是安静跳过。
  assert.equal(
    evaluateCondition({ id: 'w', dependencies: [], when: { ref: 'ghost', op: 'contains', value: 'x' } }, get)
      .action,
    'fail',
  );
  // 引用存在但没成功。
  graph.set('c', { id: 'c', status: 'FAILED', output: '', dependencies: [] });
  assert.equal(
    evaluateCondition({ id: 'z', dependencies: ['c'], when: { ref: 'c', op: 'contains', value: 'x' } }, get)
      .action,
    'fail',
  );
});

test('A-404 渲染：参数替换覆盖节点描述、文件与条件值', () => {
  const template = normalizeTemplate({
    name: '渲染',
    defaults: { harnesses: ['workbuddy'] },
    params: [{ name: 'target', type: 'string', required: true }],
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '实现',
          description: '实现 {{target}}',
          assignedHarness: 'workbuddy',
          dependencies: ['i1'],
        },
        { id: 'i1', kind: 'input', title: '输入', files: ['{{target}}.md'], dependencies: [] },
        {
          id: 'c1',
          kind: 'condition',
          title: '条件',
          condition: { op: 'contains', value: '{{target}} 通过' },
          dependencies: ['t1'],
        },
        {
          id: 't2',
          kind: 'agent',
          title: '下一步',
          description: '继续',
          assignedHarness: 'workbuddy',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
      ],
    },
  });
  const rendered = renderTemplate(template, { target: '登录模块' });
  assert.equal(rendered.ok, true);
  const t1 = rendered.graph.tasks.find((task) => task.id === 't1');
  assert.match(t1.description, /登录模块/);
  assert.match(t1.description, /登录模块\.md/, '输入节点的文件名也做替换');
  const t2 = rendered.graph.tasks.find((task) => task.id === 't2');
  assert.equal(t2.when.value, '登录模块 通过');
});

test('A-404 重跑计划：descendantsOf 带上全部下游，demote 让它们真正重跑', async () => {
  const run = {
    id: 'run_rerun001',
    graph: {
      tasks: [
        { id: 'a', title: 'A', description: 'a', status: 'COMPLETED', dependencies: [], artifacts: [] },
        { id: 'b', title: 'B', description: 'b', status: 'COMPLETED', dependencies: ['a'], artifacts: [] },
        { id: 'c', title: 'C', description: 'c', status: 'COMPLETED', dependencies: ['b'], artifacts: [] },
        { id: 'd', title: 'D', description: 'd', status: 'COMPLETED', dependencies: ['a'], artifacts: [] },
      ],
    },
    steps: [],
  };
  assert.deepEqual(descendantsOf(run.graph.tasks, ['b']).sort(), ['b', 'c']);
  assert.deepEqual(descendantsOf(run.graph.tasks, ['a']).sort(), ['a', 'b', 'c', 'd']);

  const { plan } = await planResumeWithCheck(run, { demote: ['b', 'c'], exists: async () => true });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.tasks.map((task) => task.id).sort(), ['b', 'c'], '被降级的节点重新执行');
  assert.deepEqual(plan.completed.map((item) => item.id).sort(), ['a', 'd'], '其他已完成节点继续复用');
});

test('A-404 HTTP：带分支的模板启动时透传 when、reviewer 与 nodeMap', async (t) => {
  const dir = tempDir(t);
  const started = [];
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const core = {
    workflows: store,
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: { get: () => null, storage: { readRun: () => null } },
    orchestrator: {
      start: async (input) => {
        started.push(input);
        return {
          id: 'run_wfnode01',
          state: 'RUNNING',
          mode: input.mode,
          graph: input.graph,
        };
      },
    },
  };
  const token = 'wf-node-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(branchSample()),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { workflow } = await created.json();

  const response = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { target: '登录模块' }, confirm: true }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(started.length, 1);
  const graph = started[0].graph;
  const t1 = graph.tasks.find((task) => task.id === 't1');
  assert.equal(t1.reviewer, 'dsh');
  const t3 = graph.tasks.find((task) => task.id === 't3');
  assert.equal(t3.when.negate, true);
  assert.deepEqual(graph.nodeMap.v1, ['t1']);
});

test('A-404 HTTP：重跑节点调用编排层并返回新运行', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const core = {
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => [],
      listHarnessesAsync: async () => [],
    },
    store: {
      get: (id) =>
        id === 'run_rerun001'
          ? {
              id,
              state: 'COMPLETED',
              projectId: '',
              cwd: dir,
            }
          : null,
      storage: { readRun: () => null },
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    orchestrator: {
      rerunTask: async (runId, taskId, options) => {
        calls.push({ runId, taskId, options });
        return {
          id: 'run_rerun002',
          state: 'QUEUED',
          projectId: '',
          cwd: dir,
          steps: [],
          harnessIds: [],
        };
      },
    },
  };
  const token = 'wf-rerun-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const response = await fetch(`${base}/api/runs/run_rerun001/tasks/t2/rerun`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ note: '换个思路' }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json();
  assert.equal(body.run.id, 'run_rerun002');
  assert.deepEqual(calls, [
    { runId: 'run_rerun001', taskId: 't2', options: { note: '换个思路', harnessIds: [] } },
  ]);
});

test('A-404 执行图能通过任务图校验：条件引用了正确的依赖', () => {
  const template = normalizeTemplate(branchSample());
  const compiled = compileWorkflowTasks(template.graph.tasks);
  const graph = normalizeGraph({ tasks: compiled.tasks });
  assert.equal(graph.tasks.find((task) => task.id === 't2').when.ref, 't1');
  assert.ok(graph.tasks.find((task) => task.id === 't2').dependencies.includes('t1'));
});

test('A-404 续跑：条件已在上游决定时，成立的节点不再带条件，不成立的节点不执行', async () => {
  const run = {
    id: 'run_cond0001',
    steps: [],
    graph: {
      tasks: [
        {
          id: 'a',
          title: 'A',
          description: 'a',
          status: 'COMPLETED',
          output: '结果 PASS',
          dependencies: [],
          artifacts: [],
        },
        {
          id: 'b',
          title: 'B',
          description: 'b',
          status: 'COMPLETED',
          conditionEvaluated: true,
          dependencies: ['a'],
          when: {
            ref: 'a',
            op: 'contains',
            value: 'PASS',
            negate: false,
          },
          artifacts: [],
        },
        {
          id: 'c',
          title: 'C',
          description: 'c',
          status: 'COMPLETED',
          // 父运行里它是被条件跳过的一侧。
          skipped: true,
          conditionEvaluated: true,
          dependencies: ['a'],
          when: {
            ref: 'a',
            op: 'contains',
            value: 'FAIL',
            negate: false,
          },
          artifacts: [],
        },
      ],
    },
  };

  // 重跑 B：条件成立，但新图里没有 A，条件应在计划阶段判定并清空。
  const first = await planResumeWithCheck(run, { demote: ['b'], exists: async () => true });
  assert.equal(first.plan.ok, true, first.plan.problems.map((item) => item.detail).join('；'));
  assert.deepEqual(
    first.plan.tasks.map((task) => task.id),
    ['b'],
  );
  assert.equal(first.plan.tasks[0].when, null);

  // 重跑 C：条件不成立，不执行；计划直接说明没有可执行的部分。
  const second = await planResumeWithCheck(run, { demote: ['c'], exists: async () => true });
  assert.equal(second.plan.ok, false);
  assert.match(second.plan.problems[0].detail, /条件不成立/);
  assert.deepEqual(second.plan.skipped, ['c']);

  // 重跑条件上游：跳过的分支要复活并重新求值，不能被永久钉在 skipped。
  const revive = await planResumeWithCheck(run, {
    demote: ['a', 'b', 'c'],
    exists: async () => true,
  });
  assert.equal(revive.plan.ok, true, revive.plan.problems.map((item) => item.detail).join('；'));
  assert.deepEqual(revive.plan.tasks.map((item) => item.id).sort(), ['a', 'b', 'c']);
  assert.equal(revive.plan.tasks.find((item) => item.id === 'c').when.ref, 'a');

  // FAILED 但没有求值记录（例如分配不到执行者）：不猜，要求连同上游一起重跑。
  const fresh = {
    id: 'run_cond0002',
    steps: [],
    graph: {
      tasks: [
        {
          id: 'a',
          title: 'A',
          description: 'a',
          status: 'COMPLETED',
          output: 'PASS',
          dependencies: [],
          artifacts: [],
        },
        {
          id: 'd',
          title: 'D',
          description: 'd',
          status: 'FAILED',
          dependencies: ['a'],
          when: {
            ref: 'a',
            op: 'contains',
            value: 'PASS',
            negate: false,
          },
          artifacts: [],
        },
      ],
    },
  };
  const third = await planResumeWithCheck(fresh, { demote: ['d'], exists: async () => true });
  assert.equal(third.plan.ok, false);
  assert.match(third.plan.problems.map((item) => item.detail).join('；'), /没有条件求值记录/);
});

test('A-404 上限：9 个任务的设计图能保存和启动（不落进规划路径的 8 个上限）', () => {
  const tasks = Array.from({ length: 9 }, (_, index) => ({
    id: `t${index + 1}`,
    kind: 'agent',
    title: `第 ${index + 1} 步`,
    description: `做第 ${index + 1} 件事`,
    assignedHarness: 'workbuddy',
    dependencies: index ? [`t${index}`] : [],
  }));
  const template = normalizeTemplate({
    name: '九步流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: { tasks },
  });
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, true, verdict.problems.join('；'));
  const rendered = renderTemplate(template, {});
  assert.equal(rendered.ok, true);
  assert.equal(rendered.graph.tasks.length, 9);
});

test('A-404 校验：空任务说明不会被文件节点「补」成合法', () => {
  const template = normalizeTemplate({
    name: '空说明',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'i1', kind: 'input', title: '输入', files: ['a.md'], dependencies: [] },
        {
          id: 't1',
          kind: 'agent',
          title: '任务',
          description: '',
          assignedHarness: 'workbuddy',
          dependencies: ['i1'],
        },
      ],
    },
  });
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /还没有任务说明/);
});

test('A-404 文件节点：显式清空 files 后不会被旧字段复活', () => {
  const template = normalizeTemplate({
    name: '清空文件',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        {
          id: 'i1',
          kind: 'input',
          title: '输入',
          files: [],
          inputArtifacts: ['old.md'],
          dependencies: [],
        },
      ],
    },
  });
  assert.deepEqual(template.graph.tasks[0].files, []);
});

test('A-404 条件格式：缺 ref 的 when 被拒绝，不静默变成无条件执行', () => {
  const template = normalizeTemplate({
    name: '坏条件',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '任务',
          description: '做点事',
          assignedHarness: 'workbuddy',
          when: { value: 'PASS' },
        },
      ],
    },
  });
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /执行条件缺少上游任务/);
});

test('A-404 分支汇合：同时依赖两条分支的任务被拒绝，而不是静默跳过', () => {
  const template = normalizeTemplate({
    name: '汇合',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: '做 A', assignedHarness: 'workbuddy' },
        {
          id: 'c1',
          kind: 'condition',
          title: '条件',
          condition: { op: 'contains', value: 'PASS' },
          dependencies: ['a'],
        },
        {
          id: 'b',
          kind: 'agent',
          title: 'B',
          description: '成立时',
          assignedHarness: 'workbuddy',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
        {
          id: 'd',
          kind: 'agent',
          title: 'D',
          description: '不成立时',
          assignedHarness: 'workbuddy',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: false },
        },
        {
          id: 'e',
          kind: 'agent',
          title: '汇合',
          description: '两边都做完',
          assignedHarness: 'workbuddy',
          dependencies: ['b', 'd'],
        },
      ],
    },
  });
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /要合流请插一个汇合节点/);
});

test('A-404 设计图随运行落盘：重开数据目录后仍能还原节点类型与分支', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = store.createRun({
    prompt: '模板运行',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    graph: {
      tasks: [
        { id: 'a', title: '实现', description: '做', status: 'COMPLETED' },
        {
          id: 'b',
          title: '发布',
          description: '发',
          status: 'COMPLETED',
          when: { ref: 'a', op: 'contains', value: 'PASS' },
        },
      ],
      nodeMap: { c1: ['b'] },
    },
    design: {
      tasks: [
        { id: 'a', kind: 'agent', title: '实现', description: '做', position: { x: 1, y: 2 } },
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
          description: '发',
          dependencies: ['c1'],
          branch: { ref: 'c1', matches: true },
        },
      ],
      nodeMap: { a: ['a'], c1: ['b'], b: ['b'] },
    },
  });
  store.persist();

  const again = new Store(file);
  const reloaded = again.get(run.id);
  assert.ok(reloaded?.design, '设计图要落盘');
  assert.equal(reloaded.design.tasks.length, 3);
  assert.equal(reloaded.design.tasks.find((node) => node.id === 'c1').kind, 'condition');
  assert.deepEqual(reloaded.design.tasks.find((node) => node.id === 'b').branch, {
    ref: 'c1',
    matches: true,
  });
  assert.deepEqual(reloaded.design.tasks.find((node) => node.id === 'a').position, { x: 1, y: 2 });
  assert.deepEqual(reloaded.design.nodeMap, { a: ['a'], c1: ['b'], b: ['b'] });
});

test('A-404 设计图清洗：普通运行不带设计图，坏数据被丢弃', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const plain = store.createRun({ prompt: 'x', mode: 'lead', cwd: dir, harnessIds: ['workbuddy'] });
  assert.equal(plain.design, null, '普通运行不占这份体积');

  const broken = store.createRun({
    prompt: 'y',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    design: { tasks: [{ kind: 'agent' }, null, 'x'] },
  });
  assert.equal(broken.design, null, '没有 id 的节点不算设计图');
});

test('A-406 模板编译：可安全重跑标记传到执行任务上', () => {
  const template = normalizeTemplate({
    name: '恢复标记',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        {
          id: 'a',
          kind: 'agent',
          title: '只读核对',
          description: '核对',
          assignedHarness: 'workbuddy',
          recoverySafe: true,
        },
        {
          id: 'b',
          kind: 'agent',
          title: '写文件',
          description: '写',
          assignedHarness: 'workbuddy',
          dependencies: ['a'],
        },
      ],
    },
  });
  const rendered = renderTemplate(template, {});
  assert.equal(rendered.ok, true);
  const map = new Map(rendered.graph.tasks.map((task) => [task.id, task]));
  assert.equal(map.get('a').recoverySafe, true);
  assert.equal(map.get('b').recoverySafe, false, '没勾的默认不允许自动重跑');
});
