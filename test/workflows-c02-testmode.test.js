/* 批次 C 第二波：C-02 工作流模拟测试模式 + 真实 Harness 试运行隔离。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer, STATIC_FILES } from '../src/server.js';
import { HttpError } from '../src/security.js';
import { Store, publicRun } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { simulateWorkflow, fixedTestInputs } from '../src/workflows/simulate.js';
import { compareDeliverables, compareRunDeliverables } from '../src/workflows/deliverables.js';
import { buildStats } from '../src/stats.js';

const HARNESSES = ['workbuddy', 'dsh'];
const NOW = Date.now() + 86_400_000;

function tempDir(t, prefix = 'icolink-c02-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function templateOf(overrides = {}) {
  return normalizeTemplate({
    name: '测试流程',
    description: 'C-02 模拟测试',
    expectedDeliverables: ['out.md', 'missing.md'],
    defaults: { harnesses: ['workbuddy'] },
    params: [
      { name: 'topic', label: '主题', type: 'string', required: true, maxLength: 40 },
      { name: 'depth', label: '深度', type: 'enum', options: ['quick', 'deep'], default: 'quick' },
    ],
    promptTemplate: '处理 {{topic}}（{{depth}}）',
    graph: {
      tasks: [
        { id: 'a', title: '第一步', description: '做 {{topic}}', expectedOutput: ['a.md'] },
        {
          id: 'b',
          title: '第二步',
          description: '接着做 {{topic}}',
          dependencies: ['a'],
          expectedOutput: ['out.md'],
        },
      ],
    },
    ...overrides,
  });
}

function graphTemplate(tasks, extra = {}) {
  return normalizeTemplate({
    name: '图测试',
    defaults: { harnesses: ['workbuddy'] },
    graph: { tasks },
    ...extra,
  });
}

test('C-02 模拟：参数替换、固定测试输入、文件输入输出与交付物对比', async () => {
  const template = templateOf({
    graph: {
      tasks: [
        { id: 'i1', kind: 'input', title: '输入文件', files: ['spec.md'] },
        {
          id: 'a',
          title: '第一步',
          description: '读 {{topic}}',
          dependencies: ['i1'],
          expectedOutput: ['a.md'],
        },
        {
          id: 'b',
          title: '第二步',
          description: '用 {{topic}} 与 {{depth}} 汇总',
          dependencies: ['a'],
          expectedOutput: ['out.md'],
        },
      ],
    },
  });
  const result = await simulateWorkflow({ workflows: { get: () => null } }, template, {});
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(result.kind, 'simulation');
  assert.equal(result.simulated, true);
  assert.equal(result.realHarnessesUsed, false);
  assert.equal(result.verifiedRealModel, false);
  assert.match(result.note, /不代表真实模型/);
  assert.equal(result.params.topic, 'test', '必填无默认值参数自动补固定测试输入');
  assert.deepEqual(result.autoFilled, ['topic']);
  assert.equal(result.params.depth, 'quick');
  assert.match(result.prompt, /处理 test（quick）/);
  const first = result.tasks.find((task) => task.id === 'a');
  assert.match(first.description, /读 test/);
  assert.deepEqual(first.inputArtifacts, ['spec.md'], '文件输入节点要进入下游 inputArtifacts');
  assert.deepEqual(result.declaredInputs, ['spec.md']);

  // 显式参数覆盖固定输入。
  const custom = await simulateWorkflow({ workflows: { get: () => null } }, template, {
    params: { topic: '登录模块', depth: 'deep' },
  });
  assert.equal(custom.ok, true);
  assert.equal(custom.params.topic, '登录模块');
  assert.match(custom.prompt, /登录模块（deep）/);

  // 交付物：a.md/out.md 满足，missing.md 缺失；可复现缺失路径。
  assert.deepEqual(result.deliverables.satisfied, ['out.md', 'a.md']);
  assert.deepEqual(result.deliverables.missing, ['missing.md']);
  assert.equal(result.deliverables.complete, false);
  assert.equal(result.deliverables.expectedCount, 3);
  assert.equal(result.deliverables.satisfiedCount, 2);
  const missingActual = await simulateWorkflow({ workflows: { get: () => null } }, template, {
    params: { topic: 'x' },
    artifacts: { a: [] },
  });
  assert.equal(missingActual.ok, true);
  assert.ok(missingActual.deliverables.missing.includes('a.md'));
  assert.ok(missingActual.deliverables.missing.includes('missing.md'));

  assert.deepEqual(fixedTestInputs(templateOf(), {}).values.topic, 'test');
});

test('C-02 模拟：依赖、条件分支 when、汇合 all/any/quorum 与跳过', async () => {
  const core = { workflows: { get: () => null } };
  const branch = graphTemplate(
    [
      { id: 'r', title: '审查', description: '输出结论', expectedOutput: ['r.md'] },
      {
        id: 'c',
        kind: 'condition',
        title: '通过了吗',
        dependencies: ['r'],
        condition: { op: 'contains', value: '通过' },
      },
      {
        id: 'p',
        title: '发布',
        description: '发布',
        dependencies: ['c'],
        branch: { ref: 'c', matches: true },
        expectedOutput: ['p.md'],
      },
      {
        id: 'f',
        title: '返工',
        description: '返工',
        dependencies: ['c'],
        branch: { ref: 'c', matches: false },
        expectedOutput: ['f.md'],
      },
    ],
    {},
  );
  const branchResult = await simulateWorkflow(core, branch, {});
  assert.equal(branchResult.ok, true);
  const byId = (result) => new Map(result.tasks.map((task) => [task.id, task]));
  assert.equal(byId(branchResult).get('p').status, 'COMPLETED');
  assert.equal(byId(branchResult).get('f').skipped, true, '条件不成立一侧要跳过');

  // 输出改为不含“通过”时走另一侧（用 outputs 覆盖固定输出）。
  const otherSide = await simulateWorkflow(core, branch, {
    outcomes: { r: 'ok' },
    outputs: { r: '[模拟输出] 未满足条件' },
  });
  assert.equal(otherSide.ok, true);
  assert.equal(byId(otherSide).get('p').skipped, true);
  assert.equal(byId(otherSide).get('f').status, 'COMPLETED');

  const joinGraph = (mode, count) =>
    graphTemplate([
      { id: 'a', title: 'A', description: 'A', expectedOutput: ['a.md'] },
      { id: 'b', title: 'B', description: 'B', expectedOutput: ['b.md'] },
      { id: 'c', title: 'C', description: 'C', expectedOutput: ['c.md'] },
      {
        id: 'j',
        kind: 'join',
        title: '汇合',
        dependencies: ['a', 'b', 'c'],
        joinMode: mode,
        joinCount: count,
      },
      { id: 'd', title: '汇总', description: 'D', dependencies: ['j'], expectedOutput: ['d.md'] },
    ]);
  const allFail = await simulateWorkflow(core, joinGraph('all', 0), { outcomes: { a: 'fail' } });
  assert.equal(allFail.ok, false);
  assert.equal(byId(allFail).get('a').status, 'FAILED');
  assert.equal(byId(allFail).get('d').status, 'BLOCKED', 'all 缺一条成功就阻断下游');

  const anyOk = await simulateWorkflow(core, joinGraph('any', 0), { outcomes: { a: 'fail' } });
  assert.equal(anyOk.ok, false, '失败任务仍让整体标为不成功');
  assert.equal(byId(anyOk).get('d').status, 'COMPLETED', 'any 只要一条成功就继续');
  assert.ok(anyOk.tasks.some((task) => task.join?.mode === 'any'));

  const quorumOk = await simulateWorkflow(core, joinGraph('quorum', 2), { outcomes: { a: 'fail' } });
  assert.equal(byId(quorumOk).get('d').status, 'COMPLETED', 'quorum 2/3 但实际 2 条成功（b/c）就要继续');
  assert.ok(quorumOk.tasks.some((task) => task.join?.mode === 'quorum'));
});

test('C-02 模拟：失败 / 超时 / 抛错 / 复核修订路径可复现', async () => {
  const core = { workflows: { get: () => null } };
  const template = graphTemplate([
    { id: 'a', title: 'A', description: 'A', expectedOutput: ['a.md'] },
    { id: 'b', title: 'B', description: 'B', dependencies: ['a'], expectedOutput: ['b.md'] },
  ]);
  const failed = await simulateWorkflow(core, template, { outcomes: { a: 'fail' } });
  assert.equal(failed.ok, false);
  const failTask = failed.tasks.find((task) => task.id === 'a');
  assert.equal(failTask.status, 'FAILED');
  assert.match(failTask.error, /模拟失败/);
  assert.equal(failed.tasks.find((task) => task.id === 'b').status, 'BLOCKED');
  assert.equal(failed.finalState, 'FAILED');

  const timedOut = await simulateWorkflow(core, template, { timeoutTaskId: 'a' });
  assert.match(timedOut.tasks.find((task) => task.id === 'a').error, /模拟超时/);
  const errored = await simulateWorkflow(core, template, { errorTaskId: 'a' });
  assert.match(errored.tasks.find((task) => task.id === 'a').error, /模拟执行错误/);

  const reviewed = graphTemplate([
    { id: 'x', title: '交付', description: '写结果', expectedOutput: ['x.md'] },
    {
      id: 'v',
      kind: 'verify',
      title: '独立复核',
      description: '检查',
      dependencies: ['x'],
      assignedHarness: 'dsh',
    },
  ]);
  const rework = await simulateWorkflow(core, reviewed, { outcomes: { x: 'request_changes' } });
  assert.equal(rework.ok, true, '要求修改一次后第二版通过');
  const x = rework.tasks.find((task) => task.id === 'x');
  assert.equal(x.attachments, undefined);
  assert.equal(x.reviews.length, 2);
  assert.equal(x.reviews[0].status, 'REQUEST_CHANGES');
  assert.equal(x.reviews[1].status, 'PASS');
  assert.equal(rework.stats.revised, 1);

  const rejected = await simulateWorkflow(core, reviewed, { outcomes: { x: 'reject' } });
  assert.equal(rejected.ok, false);
  assert.match(rejected.tasks.find((task) => task.id === 'x').error, /REJECT|拒绝/);
  const unreviewed = await simulateWorkflow(core, reviewed, { outcomes: { x: 'unreviewed' } });
  assert.equal(unreviewed.ok, false);
  assert.ok(unreviewed.stats.reviewUnreviewed >= 1);
});

test('C-02 模拟：非法输入安全失败，且不写正式 run / 不调 orchestrator', async () => {
  const template = graphTemplate([
    { id: 'a', title: 'A', description: 'A', expectedOutput: ['a.md'] },
    { id: 'b', title: 'B', description: 'B', expectedOutput: ['b.md'] },
  ]);
  let touched = false;
  const core = {
    workflows: { get: () => null },
    store: {
      createRun: () => {
        touched = true;
        throw new Error('模拟测试不能创建正式 run');
      },
    },
    orchestrator: {
      start: () => {
        touched = true;
        throw new Error('模拟测试不能启动真实 Harness');
      },
    },
  };
  const badOutcome = await simulateWorkflow(core, template, { outcomes: { a: 'explode' } });
  assert.equal(badOutcome.ok, false);
  assert.equal(badOutcome.code, 'simulation_input_invalid');
  assert.equal(badOutcome.realHarnessesUsed, false);
  const badShape = await simulateWorkflow(core, template, { outcomes: ['fail'] });
  assert.equal(badShape.ok, false);
  assert.equal(badShape.code, 'simulation_input_invalid');
  const badArtifacts = await simulateWorkflow(core, template, { artifacts: { a: 'not-array' } });
  assert.equal(badArtifacts.ok, false);
  const tooMany = await simulateWorkflow(core, template, {
    outcomes: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`n${i}`, 'fail'])),
  });
  assert.equal(tooMany.ok, false);

  const good = await simulateWorkflow(core, template, {});
  assert.equal(good.ok, true);
  assert.equal(touched, false, '模拟过程零 store/orchestrator 调用');
  assert.equal(core.store.list, undefined, '没有读取正式运行列表');

  const paramsTemplate = normalizeTemplate({
    name: '参数校验',
    defaults: { harnesses: ['workbuddy'] },
    params: [{ name: 'count', type: 'number', required: true }],
    graph: { tasks: [{ id: 'a', title: 'A', description: 'A' }] },
  });
  const badParam = await simulateWorkflow(core, paramsTemplate, { params: { count: '不是数字' } });
  assert.equal(badParam.ok, false);
  assert.equal(badParam.code, 'workflow_param_invalid');
  const missingTemplate = await simulateWorkflow(core, null, {});
  assert.equal(missingTemplate.ok, false);
  assert.equal(missingTemplate.code, 'workflow_missing');
});

test('C-02 试运行隔离：run.kind=trial 不进正式列表/统计，publicRun 带标记', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const formal = store.createRun({
    prompt: '正式运行',
    mode: 'lead',
    harnessIds: ['workbuddy'],
    cwd: dir,
  });
  store.updateRun(formal.id, { state: 'COMPLETED', outcome: 'ok' });
  const trial = store.createRun({
    prompt: '试运行',
    mode: 'lead',
    harnessIds: ['workbuddy'],
    cwd: dir,
    kind: 'trial',
  });
  store.updateRun(trial.id, { state: 'COMPLETED', outcome: 'ok' });
  store.persist();

  assert.equal(trial.kind, 'trial');
  assert.equal(publicRun(trial).kind, 'trial');
  assert.equal(publicRun(trial).trial, true);
  assert.equal(publicRun(formal).kind, 'run');
  assert.equal(publicRun(formal).trial, false);
  assert.deepEqual(
    store.list(20).map((item) => item.id),
    [formal.id],
    '默认正式运行列表不含 trial',
  );
  assert.deepEqual(
    new Set(store.list(20, { includeTrials: true }).map((item) => item.id)),
    new Set([formal.id, trial.id]),
  );

  const reloaded = new Store(file);
  assert.equal(reloaded.ensureRun(trial.id).kind, 'trial', '落盘/读取保留 trial 标记');
  const history = reloaded.historyRuns();
  assert.ok(
    history.runs.some((run) => run.id === trial.id),
    '历史读取仍能拿到 trial 供隔离统计过滤',
  );

  const stats = buildStats(history.runs, { days: 0, now: NOW });
  assert.equal(stats.overall.runs.total, 1, '试运行不计入正式统计');
  assert.equal(stats.overall.runs.completed, 1);
  assert.equal(stats.excludedTrials, 1);
  assert.equal(stats.trials.count, 1);
  assert.equal(stats.trials.excluded, true);
  assert.ok(stats.byHarness.every((row) => row.runs === undefined));
  assert.equal(
    stats.byWorkflow.reduce((sum, row) => sum + row.totalRuns, 0),
    1,
    '按工作流统计也只算正式运行',
  );

  const onlyTrial = buildStats([{ ...publicRun(trial), id: 'run_trialonly1' }], {
    days: 0,
    now: NOW,
  });
  assert.equal(onlyTrial.insufficient, true);
  assert.equal(onlyTrial.overall.runs.total, 0);
  assert.equal(onlyTrial.excludedTrials, 1);
});

test('C-02 交付物对比：模板级与节点级预期产物分别显示满足/缺失', () => {
  const result = compareDeliverables({
    expectedDeliverables: ['final.md', 'report.md'],
    tasks: [
      {
        id: 'a',
        title: 'A',
        status: 'COMPLETED',
        expectedOutput: ['a.md', 'shared.md'],
        artifacts: ['a.md'],
      },
      {
        id: 'b',
        title: 'B',
        status: 'COMPLETED',
        expectedOutput: ['report.md', 'shared.md'],
        artifacts: ['report.md', 'shared.md', 'extra.txt'],
      },
      { id: 'c', title: 'C', status: 'FAILED', expectedOutput: ['c.md'], artifacts: [] },
    ],
  });
  assert.deepEqual(result.templateExpected, ['final.md', 'report.md']);
  assert.deepEqual(result.missing, ['final.md', 'c.md']);
  assert.deepEqual(result.satisfied, ['report.md', 'a.md', 'shared.md']);
  assert.deepEqual(result.extra, ['extra.txt']);
  assert.equal(result.complete, false);
  const taskA = result.byTask.find((task) => task.taskId === 'a');
  assert.equal(taskA.complete, false);
  assert.deepEqual(taskA.missing, ['shared.md']);
  assert.equal(result.byTask.find((task) => task.taskId === 'b').complete, true);

  const run = {
    workflowSnapshot: { expectedDeliverables: ['report.md'] },
    graph: {
      tasks: [
        { id: 'b', title: 'B', status: 'COMPLETED', expectedOutput: ['report.md'], artifacts: ['report.md'] },
      ],
    },
  };
  assert.equal(compareRunDeliverables(run).complete, true);
});

function fakeWorkflowCore(t, overrides = {}) {
  const dir = tempDir(t);
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const runs = new Map();
  const started = [];
  const calls = { simulate: 0 };
  const core = {
    workflows: store,
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: { maxRuns: 3 } },
        sandbox: { mode: 'off' },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({ detected: [], missing: [] }),
    },
    projects: {
      get: (id) => (id === 'prj_abcdefgh' ? { id, cwd: dir, roots: [dir] } : null),
      rootsFor: () => [dir],
      list: () => [],
    },
    store: {
      get: (id) => runs.get(id) || null,
      list: () => [...runs.values()],
      historyRuns: () => ({ runs: [...runs.values()] }),
      storage: { readRun: (id) => runs.get(id) || null },
    },
    orchestrator: {
      start: async (input) => {
        for (const id of Array.isArray(input.harnessIds) ? input.harnessIds : []) {
          if (!HARNESSES.includes(id)) {
            throw new HttpError(400, `存在无法识别的 Harness：${id}`, 'harness_unknown');
          }
        }
        started.push(input);
        const run = {
          id: `run_c02trial0${started.length}`,
          state: 'RUNNING',
          mode: input.mode,
          prompt: input.prompt,
          cwd: input.cwd,
          harnessIds: input.harnessIds,
          projectId: input.projectId || '',
          graph: input.graph || null,
          design: input.design || null,
          workflowId: input.workflowId || '',
          workflowSnapshot: input.workflowSnapshot || null,
          kind: input.kind || 'run',
        };
        runs.set(run.id, run);
        return run;
      },
    },
    ...overrides,
  };
  return { core, dir, store, started, runs, calls };
}

async function boot(t, core) {
  const server = await startServer({ core, token: 'c02-token', port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    auth: { Authorization: 'Bearer c02-token', 'content-type': 'application/json' },
  };
}

function sampleTemplate(overrides = {}) {
  return {
    name: '可测试流程',
    description: 'C-02 API',
    expectedDeliverables: ['out.md'],
    defaults: {
      harnesses: ['workbuddy'],
      budget: { policy: 'stop', limits: { maxDurationMs: 999999999 } },
    },
    params: [{ name: 'topic', label: '主题', type: 'string', required: true, default: '默认主题' }],
    promptTemplate: '任务 {{topic}}',
    graph: {
      tasks: [
        { id: 'a', title: 'A', description: '做 {{topic}}', expectedOutput: ['a.md'] },
        { id: 'b', title: 'B', description: '汇总', dependencies: ['a'], expectedOutput: ['out.md'] },
      ],
    },
    ...overrides,
  };
}

test('C-02 HTTP：模拟测试接口不启动 Harness、不创建运行，可复现失败', async (t) => {
  const { core, started } = fakeWorkflowCore(t);
  const { base, auth } = await boot(t, core);
  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sampleTemplate()),
  });
  const { workflow } = await created.json();
  assert.equal(created.status, 201);

  const response = await fetch(`${base}/api/workflows/${workflow.id}/test`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(result.kind, 'simulation');
  assert.equal(result.realHarnessesUsed, false);
  assert.equal(result.workflowId, workflow.id);
  assert.match(result.params.topic, /默认主题/);
  assert.equal(result.deliverables.complete, true);
  assert.equal(result.tasks.length, 2);
  assert.equal(started.length, 0, '模拟测试不能调用 orchestrator.start');

  const failed = await fetch(`${base}/api/workflows/${workflow.id}/test`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ outcomes: { a: 'fail' } }),
  });
  const failedBody = await failed.json();
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.tasks.find((task) => task.id === 'a').status, 'FAILED');

  const bad = await fetch(`${base}/api/workflows/${workflow.id}/test`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ outcomes: { a: 'nonsense' } }),
  });
  assert.equal(bad.status, 200);
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.code, 'simulation_input_invalid');

  assert.equal((await fetch(`${base}/api/workflows/${workflow.id}/test`, { headers: auth })).status, 405);
});

test('C-02 HTTP：真实试运行标记 trial、走既有边界并可从结果接口查看交付物', async (t) => {
  const { core, store, started, runs } = fakeWorkflowCore(t);
  const { base, auth } = await boot(t, core);
  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sampleTemplate()),
  });
  const { workflow } = await created.json();

  const trialResponse = await fetch(`${base}/api/workflows/${workflow.id}/trial`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: '试运行主题' }, confirm: true }),
  });
  assert.equal(trialResponse.status, 201, await trialResponse.clone().text());
  const trialBody = await trialResponse.json();
  assert.equal(trialBody.trial, true);
  assert.equal(trialBody.run.kind, 'trial');
  assert.equal(trialBody.run.trial, true);
  assert.equal(trialBody.run.workflowId, workflow.id);
  assert.equal(started.length, 1);
  assert.equal(started[0].kind, 'trial', '试运行通过既有 launch 入口并标记 kind');
  assert.equal(started[0].projectId, '');
  assert.equal(started[0].design.tasks.length, 2);
  assert.ok(started[0].budget.limits);
  assert.ok(String(trialBody.note).includes('不进入正式'));

  // 试运行不进入正式列表。
  assert.equal(
    store.list(20).some((item) => item.id === trialBody.run.id),
    false,
  );

  // 结果接口：归属/种类都对才返回，并附带交付物对比。
  const run = runs.get(trialBody.run.id);
  run.kind = 'trial';
  run.workflowId = workflow.id;
  run.graph = {
    tasks: [
      { id: 'a', expectedOutput: ['a.md'], artifacts: ['a.md'], status: 'COMPLETED' },
      { id: 'b', expectedOutput: ['out.md'], artifacts: ['out.md'], status: 'COMPLETED' },
    ],
  };
  const resultResponse = await fetch(`${base}/api/workflows/${workflow.id}/trial/${trialBody.run.id}`, {
    headers: auth,
  });
  assert.equal(resultResponse.status, 200);
  const resultBody = await resultResponse.json();
  assert.equal(resultBody.trial, true);
  assert.equal(resultBody.deliverables.complete, true);
  assert.equal(resultBody.deliverables.satisfiedCount, 2);

  const wrongWorkflow = await fetch(`${base}/api/workflows/wf_00000000/trial/${trialBody.run.id}`, {
    headers: auth,
  });
  assert.equal(wrongWorkflow.status, 404);

  // /run 显式 trial:true 也标记为 trial；普通 /run 仍是正式 run。
  const viaRun = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: 'x' }, trial: true, confirm: true }),
  });
  assert.equal(viaRun.status, 201);
  const viaRunBody = await viaRun.json();
  assert.equal(viaRunBody.run.kind, 'trial');
  if (runs.has(viaRunBody.run.id)) runs.get(viaRunBody.run.id).kind = 'trial';

  const formalRun = await fetch(`${base}/api/workflows/${workflow.id}/run`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: 'x' }, confirm: true }),
  });
  const formalBody = await formalRun.json();
  assert.equal(formalBody.run.kind, 'run');
  if (runs.has(formalBody.run.id)) runs.get(formalBody.run.id).kind = 'run';

  // 非 trial 运行不能当作试运行读取结果。
  const notTrial = await fetch(`${base}/api/workflows/${workflow.id}/trial/${formalBody.run.id}`, {
    headers: auth,
  });
  assert.equal(notTrial.status, 400);
  assert.equal((await notTrial.json()).code, 'run_not_trial');
});

test('C-02 HTTP：试运行拒绝非法模板/Harness/项目，不绕过既有闸门', async (t) => {
  const { core, started } = fakeWorkflowCore(t);
  const { base, auth } = await boot(t, core);

  const badHarness = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sampleTemplate({ defaults: { harnesses: ['ghost'] } })),
  });
  assert.equal(badHarness.status, 400);
  assert.equal(started.length, 0);

  const created = await fetch(`${base}/api/workflows`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(sampleTemplate()),
  });
  const { workflow } = await created.json();
  const badProject = await fetch(`${base}/api/workflows/${workflow.id}/trial`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: 'x' }, projectId: 'prj_zzzzzzzz', confirm: true }),
  });
  assert.equal(badProject.status, 404);
  assert.equal((await badProject.json()).code, 'project_missing');

  const badOverride = await fetch(`${base}/api/workflows/${workflow.id}/trial`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: 'x' }, harnesses: ['ghost'], confirm: true }),
  });
  assert.equal(badOverride.status, 400);
  assert.equal(started.length, 0, '非法输入不能先启动试运行');

  const archived = await fetch(`${base}/api/workflows/${workflow.id}/trial`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ params: { topic: 'x' }, projectId: 'prj_abcdefgh', confirm: true }),
  });
  assert.equal(archived.status, 201);
  assert.equal(started.length, 1);
  assert.equal(started[0].kind, 'trial');
});

test('C-02 UI 静态：测试/试运行入口与结果面板已登记', () => {
  assert.ok(STATIC_FILES.has('/workflows/test-panel.js'));
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="wf-test"/);
  assert.match(html, /id="wf-trial"/);
  assert.match(html, /id="wf-test-dialog"/);
  assert.match(html, /data-i18n="试运行"/);
  const runtime = fs.readFileSync(new URL('../public/workflows/runtime.js', import.meta.url), 'utf8');
  assert.match(runtime, /\/api\/workflows\/\$\{state\.current\.id\}\/test/);
  assert.match(runtime, /\/api\/workflows\/\$\{state\.current\.id\}\/trial/);
  assert.match(runtime, /refreshTrialResult/);
  const toolbar = fs.readFileSync(new URL('../public/workflows/toolbar.js', import.meta.url), 'utf8');
  assert.match(toolbar, /dom\.test\?\.addEventListener/);
  assert.match(toolbar, /dom\.trial\?\.addEventListener/);
});
