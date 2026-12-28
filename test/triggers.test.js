import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { Store } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { normalizeTrigger, triggerSummary, validateTrigger, TRIGGER_LIMITS } from '../src/triggers/schema.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-trg-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function template(overrides = {}) {
  return {
    name: '每日巡检',
    defaults: { harnesses: ['workbuddy'] },
    params: [{ name: 'target', type: 'string', default: '登录模块' }],
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '看一遍',
          description: '检查 {{target}}',
          assignedHarness: 'workbuddy',
        },
      ],
    },
    ...overrides,
  };
}

/** 假编排层：只把运行记进 store，不真的起进程。 */
function fakeOrchestrator(store) {
  const started = [];
  return {
    started,
    async start(input) {
      started.push(input);
      const run = store.createRun({
        prompt: input.prompt,
        mode: input.mode,
        cwd: input.cwd,
        harnessIds: input.harnessIds,
        projectId: input.projectId || '',
        graph: input.graph,
      });
      store.updateRun(run.id, { state: 'RUNNING' });
      return store.get(run.id);
    },
    cancel(runId) {
      store.finishRun(runId, 'CANCELLED', '手动取消');
      return store.get(runId);
    },
  };
}

function setup(t) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = workflows.create(template(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const orchestrator = fakeOrchestrator(store);
  const core = {
    store,
    workflows,
    triggers,
    orchestrator,
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: { maxDurationMs: 300_000 } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      // server 启动时会预热一次探测；假 core 给个空实现，别让它去 spawn。
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
  };
  const manager = new TriggerManager({ core, store: triggers });
  core.triggerManager = manager;
  return {
    dir,
    store,
    workflows,
    triggers,
    manager,
    core,
    orchestrator,
    workflowId: created.workflow.id,
  };
}

const validate = (trigger, context) => validateTrigger(trigger, context);

/* ── 模型 ─────────────────────────────────────────────── */

test('A-405 模型：默认值收敛，类型与时间间隔有边界', () => {
  const trigger = normalizeTrigger({ name: '  夜里跑  ', workflowId: 'wf_abcdefgh' });
  assert.equal(trigger.name, '夜里跑');
  assert.equal(trigger.type, 'manual');
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.schedule.everySec, 900);
  assert.equal(trigger.limits.minIntervalSec, 60);
  assert.equal(trigger.limits.maxRunsPerHour, 6);

  const tooFast = normalizeTrigger({ schedule: { everySec: 5 } });
  assert.equal(tooFast.schedule.everySec, TRIGGER_LIMITS.scheduleMinSec, '低于下限要夹住');

  const unknownType = normalizeTrigger({ type: 'cron' });
  assert.equal(unknownType.type, 'manual', '认不出的类型按手动处理');

  const badParams = normalizeTrigger({
    params: { __proto__: 'x', ok: 1, list: [1, 2], text: 'x' },
  });
  assert.equal(Object.hasOwn(badParams.params, '__proto__'), false);
  assert.equal(badParams.params.list, undefined, '非标量参数不收');
  assert.equal(badParams.params.text, 'x');
});

test('A-405 模型：缺名字、缺模板、文件触发没路径、执行者不存在都被拒', () => {
  const ok = validateTrigger(normalizeTrigger({ name: 'x', workflowId: 'wf_abcdefgh' }), {
    workflow: {},
    harnessIds: HARNESSES,
  });
  assert.equal(ok.ok, true, ok.problems.join('；'));

  const missing = validateTrigger(normalizeTrigger({ workflowId: 'wf_abcdefgh' }), {
    workflow: {},
    harnessIds: HARNESSES,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join('；'), /需要一个名字/);

  const noWorkflow = validateTrigger(normalizeTrigger({ name: 'x', workflowId: 'wf_abcdefgh' }), {
    workflow: null,
    harnessIds: HARNESSES,
  });
  assert.equal(noWorkflow.ok, false);
  assert.match(noWorkflow.problems.join('；'), /模板不存在/);

  const fileTrigger = validateTrigger(
    normalizeTrigger({
      name: 'x',
      workflowId: 'wf_abcdefgh',
      type: 'file',
    }),
    { workflow: {}, harnessIds: HARNESSES },
  );
  assert.equal(fileTrigger.ok, false);
  assert.match(fileTrigger.problems.join('；'), /至少一个路径/);

  const unknownHarness = validateTrigger(
    normalizeTrigger({
      name: 'x',
      workflowId: 'wf_abcdefgh',
      harnesses: ['ghost'],
    }),
    { workflow: {}, harnessIds: HARNESSES },
  );
  assert.equal(unknownHarness.ok, false);
  assert.match(unknownHarness.problems.join('；'), /执行者不存在/);
});

test('A-405 模型：摘要带上次结果，不带参数与预算', () => {
  const trigger = normalizeTrigger(
    {
      name: 'x',
      workflowId: 'wf_abcdefgh',
      params: { a: 1 },
      stats: { lastState: 'FAILED', lastError: '炸了' },
    },
    { id: 'trg_abcdefgh' },
  );
  const summary = triggerSummary(trigger, '每日巡检');
  assert.equal(summary.workflowName, '每日巡检');
  assert.equal(summary.lastState, 'FAILED');
  assert.equal(summary.lastError, '炸了');
  assert.equal('budget' in summary, false);
});

/* ── 存储 ─────────────────────────────────────────────── */

test('A-405 存储：创建、开关、删除，统计不会被局部更新清空', (t) => {
  const { triggers, workflowId } = setup(t);
  const created = triggers.create(
    { name: '定时巡检', workflowId, type: 'schedule' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(created.ok, true, created.error);
  const id = created.trigger.id;
  assert.match(id, /^trg_/);

  triggers.recordRun(id, { runId: 'run_x', reason: '定时' });
  assert.equal(triggers.get(id).stats.lastRunId, 'run_x');

  // 只改名字：运行统计必须留着，否则「上次跑成没成」会凭空消失。
  const renamed = triggers.update(
    id,
    { name: '改了名' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(triggers.get(id).stats.lastRunId, 'run_x');
  assert.equal(triggers.get(id).name, '改了名');

  triggers.setEnabled(id, false);
  assert.equal(triggers.get(id).enabled, false);
  assert.equal(triggers.list()[0].enabled, false);

  assert.equal(triggers.remove(id).ok, true);
  assert.equal(triggers.get(id), null);
});

test('A-405 存储：绑定不存在的模板拒绝创建', (t) => {
  const { triggers } = setup(t);
  const result = triggers.create(
    { name: 'x', workflowId: 'wf_zzzzzzzz' },
    {
      workflow: null,
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'trigger_invalid');
});

test('A-405 存储：损坏文件先备份再按空表启动', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  fs.writeFileSync(file, '{ 不是 JSON');
  const store = new TriggerStore(file);
  store.load();
  assert.equal(store.all().length, 0);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes('.corrupt-')),
    true,
  );
});

/* ── 触发执行 ─────────────────────────────────────────── */

test('A-405 触发：跑起来、记下原因与运行 id', async (t) => {
  const { triggers, manager, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    { name: '手动巡检', workflowId, type: 'manual' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  const id = created.trigger.id;

  const result = await manager.fire(id, { reason: '手动触发' });
  assert.equal(result.skipped, undefined);
  assert.match(result.run.id, /^run_/);
  assert.equal(orchestrator.started.length, 1);
  // 模板参数被渲染进任务描述：触发器存的是参数，不是渲染后的文本。
  assert.match(orchestrator.started[0].graph.tasks[0].description, /登录模块/);

  const after = triggers.get(id);
  assert.equal(after.stats.lastRunId, result.run.id);
  assert.equal(after.stats.lastReason, '手动触发');
  assert.equal(after.stats.runs.length, 1);
});

test('A-405 触发：同一事件在去抖窗口内只跑一次', async (t) => {
  const { triggers, manager, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    {
      name: '文件触发',
      workflowId,
      type: 'file',
      files: { paths: ['a.txt'], debounceSec: 60 },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  const id = created.trigger.id;

  const first = await manager.fire(id, { reason: '文件变化', eventKey: 'file:1' });
  assert.equal(first.skipped, undefined);
  const second = await manager.fire(id, { reason: '文件变化', eventKey: 'file:1' });
  assert.equal(second.skipped, true);
  assert.match(second.reason, /去抖窗口/);
  assert.equal(orchestrator.started.length, 1, '第二次不能再起一轮');
});

test('A-405 触发：最小间隔与每小时次数两道闸', async (t) => {
  const { triggers, manager, workflowId } = setup(t);
  const tight = triggers.create(
    {
      name: '严格',
      workflowId,
      type: 'manual',
      limits: { minIntervalSec: 120, maxRunsPerHour: 1 },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  const id = tight.trigger.id;

  assert.equal((await manager.fire(id)).skipped, undefined);
  const second = await manager.fire(id);
  assert.equal(second.skipped, true);
  // 最小间隔与每小时上限都成立；先命中的是间隔检查。
  assert.match(second.reason, /不足 120 秒|达到上限 1/);
  assert.equal(triggers.get(id).stats.lastState, 'SKIPPED', '被拦下也要留下原因');
});

test('A-405 触发：模板失效时不动进程，把原因写回触发器', async (t) => {
  const { triggers, manager, workflows, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    { name: 'x', workflowId, type: 'manual' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  workflows.remove(workflowId);

  const result = await manager.fire(created.trigger.id);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /已经不存在/);
  assert.equal(orchestrator.started.length, 0, '校验没过就不能启动');
  assert.equal(triggers.get(created.trigger.id).stats.lastState, 'SKIPPED');
  assert.equal(result.reasonCode, 'trigger_template_missing');
  assert.equal(triggers.get(created.trigger.id).stats.lastSkipCode, 'trigger_template_missing');
  assert.deepEqual(triggers.get(created.trigger.id).stats.lastSkipParams, { templateId: workflowId });
});

test('A-405 触发：模板引用了已卸载的执行者，触发被拒', async (t) => {
  const { dir, store } = setup(t);
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const core = {
    store,
    workflows,
    orchestrator: fakeOrchestrator(store),
    config: {
      settings: { workspaceRoots: [dir] },
      // 只剩一个 Harness：模板里的 dsh 已经「卸载」。
      mergeHarnesses: () => [{ merged: { id: 'workbuddy' } }],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
  };
  const created = workflows.create(
    template({
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          {
            id: 't1',
            kind: 'agent',
            title: 'x',
            description: 'x',
            assignedHarness: 'dsh',
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);

  const localTriggers = new TriggerStore(path.join(dir, 'triggers2.json'));
  const localManager = new TriggerManager({ core, store: localTriggers });
  const trigger = localTriggers.create(
    { name: 'x', workflowId: created.workflow.id },
    {
      workflow: created.workflow,
      harnessIds: HARNESSES,
      validate,
    },
  );
  const result = await localManager.fire(trigger.trigger.id);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /执行者不存在/);
});

test('A-405 触发：运行失败写回触发器，并进失败环', async (t) => {
  const { triggers, manager, workflowId, store } = setup(t);
  const created = triggers.create(
    { name: '会失败', workflowId },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  const id = created.trigger.id;

  const result = await manager.fire(id, { reason: '定时' });
  const runId = result.run.id;
  // 订阅已经挂上，现在把运行收成失败。
  store.finishRun(runId, 'FAILED', '执行者超时');
  // 回写推到下一轮事件循环：finishRun 先写状态、后写 note，同步读会拿到
  // 「失败但没有原因」。
  await new Promise((resolve) => setImmediate(resolve));

  const after = triggers.get(id);
  assert.equal(after.stats.lastState, 'FAILED');
  assert.match(after.stats.lastError, /执行者超时/);
  assert.equal(after.stats.failures.length, 1, '失败要留下可以给界面看的记录');
  assert.equal(after.stats.failures[0].runId, runId);
});

test('A-405 触发：手动取消最近一次运行', async (t) => {
  const { triggers, manager, workflowId, store } = setup(t);
  const created = triggers.create(
    { name: '可取消', workflowId },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  const result = await manager.fire(created.trigger.id);
  const cancelled = manager.cancelLast(created.trigger.id);
  assert.equal(cancelled.run.state, 'CANCELLED');
  assert.equal(store.get(result.run.id).state, 'CANCELLED');
});

test('A-405 触发：没跑过就取消会明确报错', (t) => {
  const { triggers, manager, workflowId } = setup(t);
  const created = triggers.create(
    { name: 'x', workflowId },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.throws(() => manager.cancelLast(created.trigger.id), /还没有跑过/);
});

test('A-405 触发：预算只能比全局更严', async (t) => {
  const { triggers, manager, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    {
      name: '大预算',
      workflowId,
      budget: { policy: 'degrade', limits: { maxDurationMs: 86_400_000 } },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  await manager.fire(created.trigger.id);
  // 全局是 stop / 5 分钟：触发器不能把它放宽。
  assert.equal(orchestrator.started[0].budget.policy, 'stop');
  assert.equal(orchestrator.started[0].budget.limits.maxDurationMs, 300_000);
});

/* ── HTTP ─────────────────────────────────────────────── */

async function boot(t) {
  const { startServer } = await import('../src/server.js');
  const env = setup(t);
  const token = 'trg-token';
  const server = await startServer({ core: env.core, token, port: 0 });
  t.after(() => server.close());
  return {
    ...env,
    base: `http://127.0.0.1:${server.port}`,
    auth: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  };
}

test('A-405 HTTP：创建、列出、停用、删除', async (t) => {
  const { base, auth, workflowId } = await boot(t);

  const created = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      confirm: true,
      name: '外部事件',
      workflowId,
      type: 'webhook',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    }),
  });
  assert.equal(created.status, 201);
  const { trigger } = await created.json();
  assert.match(trigger.id, /^trg_/);

  const list = await fetch(`${base}/api/triggers`, { headers: auth });
  const body = await list.json();
  assert.equal(body.triggers.length, 1);
  assert.equal(body.triggers[0].workflowName, '每日巡检', '列表要带模板名');
  assert.equal(body.triggers[0].status.armed, true);
  assert.equal(body.running, true, '服务起来后调度器应当在跑');

  const disabled = await fetch(`${base}/api/triggers/${trigger.id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 200);
  const afterDisable = await (await fetch(`${base}/api/triggers`, { headers: auth })).json();
  assert.equal(afterDisable.triggers[0].enabled, false);
  assert.equal(afterDisable.triggers[0].status.armed, false, '停用之后不该再被执行');

  const removed = await fetch(`${base}/api/triggers/${trigger.id}`, { method: 'DELETE', headers: auth });
  assert.equal(removed.status, 200);
  assert.equal((await (await fetch(`${base}/api/triggers`, { headers: auth })).json()).triggers.length, 0);
});

test('A-405 HTTP：外部事件入口要带对口令，同一 eventId 只跑一次', async (t) => {
  const { base, auth, workflowId, orchestrator } = await boot(t);
  const created = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      confirm: true,
      name: '外部事件',
      workflowId,
      type: 'webhook',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    }),
  });
  const { trigger } = await created.json();

  const denied = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ reason: '外部' }),
  });
  assert.equal(denied.status, 401);
  assert.equal(orchestrator.started.length, 0, '口令不对不能启动');

  const headers = { ...auth, 'x-icolink-trigger-secret': 's3cret' };
  const fired = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reason: '外部事件', eventId: 'evt-1' }),
  });
  assert.equal(fired.status, 201);
  assert.equal(orchestrator.started.length, 1);

  const again = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reason: '外部事件', eventId: 'evt-1' }),
  });
  assert.equal(again.status, 200);
  const againBody = await again.json();
  assert.equal(againBody.skipped, true, '同一个 eventId 不能重复触发');
  assert.equal(orchestrator.started.length, 1);
});

test('A-405 HTTP：桌面端人工触发不被口令挡住，外部调用仍然要口令', async (t) => {
  const { base, auth, workflowId, orchestrator } = await boot(t);
  const created = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      confirm: true,
      name: '有口令也能手动跑',
      workflowId,
      type: 'webhook',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    }),
  });
  const { trigger } = await created.json();

  // 桌面端：Bearer 令牌 + manual 标记，不带口令头。
  const manual = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ reason: '桌面端手动触发', manual: true }),
  });
  assert.equal(manual.status, 201, '设了口令的触发器在界面上必须点得动');
  assert.equal(orchestrator.started.length, 1);

  // 外部调用：不带 manual，仍然要被口令挡住。
  const external = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ reason: '外部事件' }),
  });
  assert.equal(external.status, 401);
  assert.equal(orchestrator.started.length, 1);
});

test('A-405 HTTP：触发器响应不回传口令，但参数值要带回界面', async (t) => {
  const { base, auth, workflowId } = await boot(t);
  const created = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      confirm: true,
      name: '参数与口令',
      workflowId,
      type: 'webhook',
      secret: 's3cret',
      params: { target: '登录模块' },
    }),
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.deepEqual(createdBody.trigger.params, { target: '登录模块' }, '参数值要回来，否则编辑时框是空的');
  assert.equal(createdBody.trigger.hasSecret, true);
  assert.equal(JSON.stringify(createdBody).includes('s3cret'), false, '创建响应不能回传明文');

  const patched = await fetch(`${base}/api/triggers/${createdBody.trigger.id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ name: '改个名', confirm: true }),
  });
  const patchedBody = await patched.json();
  assert.equal(JSON.stringify(patchedBody).includes('s3cret'), false, '更新响应也不能回传明文');
  assert.equal(patchedBody.trigger.hasSecret, true, '口令仍然保留');

  const listed = await (await fetch(`${base}/api/triggers`, { headers: auth })).json();
  const item = listed.triggers.find((row) => row.id === createdBody.trigger.id);
  assert.deepEqual(item.params, { target: '登录模块' });
  assert.equal(JSON.stringify(listed).includes('s3cret'), false, '列表摘要不能带明文');
});

test('A-405 HTTP：非 webhook 类型不校验 webhook 口令', async (t) => {
  const { base, auth, workflowId } = await boot(t);
  const created = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      confirm: true,
      name: '手动类型带口令',
      workflowId,
      type: 'manual',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    }),
  });
  const { trigger } = await created.json();
  const fired = await fetch(`${base}/api/triggers/${trigger.id}/fire`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ reason: '外部事件' }),
  });
  assert.equal(fired.status, 201, '口令只保护 webhook 入口，不是全局口令');
});

test('A-405 HTTP：权限不足的模板不能创建触发器', async (t) => {
  const { base, auth } = await boot(t);
  const response = await fetch(`${base}/api/triggers`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ confirm: true, name: 'x', workflowId: 'wf_zzzzzzzz', type: 'manual' }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'trigger_invalid');
  assert.match(body.error, /模板不存在/);
});

test('A-405 触发：停用之后外部事件也叫不动', async (t) => {
  const { triggers, manager, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    { name: '停用的', workflowId, type: 'webhook' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  triggers.setEnabled(created.trigger.id, false);

  const result = await manager.fire(created.trigger.id);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /已停用/);
  assert.equal(orchestrator.started.length, 0);
});

test('A-405 口令只写：摘要不带明文，编辑不清空，clearSecret 才清除', (t) => {
  const { triggers, workflows, workflowId } = setup(t);
  const created = triggers.create(
    {
      name: '有口令',
      workflowId,
      type: 'webhook',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  assert.equal(created.ok, true, created.error);

  const summary = triggerSummary(created.trigger, '每日巡检');
  assert.equal(summary.hasSecret, true, '摘要只回答有没有设');
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'secret'), false, '摘要不能带明文');

  // 前端编辑时口令栏永远是空的：空串必须表示「保持原值」。
  const renamed = triggers.update(
    created.trigger.id,
    { name: '改名', secret: '' },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(triggers.get(created.trigger.id).secret, 's3cret', '改个名字不能把口令清掉');

  // 完全不传 secret（CLI / 第三方客户端）也一样。
  triggers.update(
    created.trigger.id,
    { name: '再改名' },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(triggers.get(created.trigger.id).secret, 's3cret');

  // 只有显式的 clearSecret 才清除。
  triggers.update(
    created.trigger.id,
    { clearSecret: true },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(triggers.get(created.trigger.id).secret, '');
  assert.equal(triggerSummary(triggers.get(created.trigger.id)).hasSecret, false);
});

test('A-405 触发：停用后人工触发能跑一次，外部事件仍然不动', async (t) => {
  const { triggers, manager, workflows, workflowId, orchestrator } = setup(t);
  const created = triggers.create(
    {
      name: '停用但要临时跑',
      workflowId,
      type: 'webhook',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  triggers.setEnabled(created.trigger.id, false);

  const auto = await manager.fire(created.trigger.id);
  assert.equal(auto.skipped, true);

  const manual = await manager.fire(created.trigger.id, { manual: true, reason: '桌面端手动触发' });
  assert.equal(manual.skipped, undefined, '人工触发是显式操作，不该被开关挡住');
  assert.equal(orchestrator.started.length, 1);
  assert.equal(triggers.get(created.trigger.id).enabled, false, '跑一次不能顺手把触发器启用');

  const checks = await manager.test(created.trigger.id);
  assert.ok(
    checks.checks.some((item) => /已停用/.test(item.label) && /人工/.test(item.detail)),
    '测试结果要说明「自动不跑、人工可以」',
  );
});

test('A-405 文件监听：默认递归，显式关闭后要落盘并出现在摘要里', (t) => {
  const { triggers, workflows, workflowId } = setup(t);
  const created = triggers.create(
    {
      name: '递归默认',
      workflowId,
      type: 'file',
      files: { paths: ['src'], debounceSec: 30 },
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  assert.equal(created.trigger.files.recursive, true, '默认递归：用户写 src/ 期待整棵树');

  const off = triggers.update(
    created.trigger.id,
    { files: { paths: ['src'], debounceSec: 30, recursive: false } },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(off.ok, true, off.error);
  assert.equal(triggers.get(created.trigger.id).files.recursive, false);
  assert.equal(triggerSummary(triggers.get(created.trigger.id)).files.recursive, false);
});

test('A-405 触发：模板自带的预算也要按全局设置夹紧', async (t) => {
  const { dir, store, triggers, manager } = setup(t);
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = workflows.create(
    template({
      // 一份被导入的模板可以带一份很宽的预算。
      defaults: {
        harnesses: ['workbuddy'],
        budget: { policy: 'degrade', limits: { maxDurationMs: 86_400_000 } },
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);

  const started = [];
  const core = {
    store,
    workflows,
    triggers,
    orchestrator: {
      async start(input) {
        started.push(input);
        const run = store.createRun({
          prompt: input.prompt,
          mode: input.mode,
          cwd: input.cwd,
          harnessIds: input.harnessIds,
        });
        store.updateRun(run.id, { state: 'RUNNING' });
        return store.get(run.id);
      },
      cancel: () => null,
    },
    config: {
      settings: { workspaceRoots: [dir], budget: { policy: 'stop', limits: { maxDurationMs: 300_000 } } },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
    },
    projects: { get: () => null, rootsFor: () => [dir] },
  };
  const localManager = new TriggerManager({ core, store: triggers });
  const trigger = triggers.create(
    { name: '用模板预算', workflowId: created.workflow.id },
    {
      workflow: created.workflow,
      harnessIds: HARNESSES,
      validate,
    },
  );
  await localManager.fire(trigger.trigger.id);
  assert.equal(started[0].budget.policy, 'stop', '模板不能把 degrade 带上');
  assert.equal(started[0].budget.limits.maxDurationMs, 300_000, '24 小时被压回 5 分钟');
  assert.equal(manager.running, false);
});

/* ── 审计 B20 第 3、4、5、7 条 ───────────────────────────── */

test('A-405 配置热重载：CLI 停用后服务端读到新值，写回不复活', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const service = new TriggerStore(file);
  const cli = new TriggerStore(file);
  service.load();
  cli.load();

  const created = cli.create(
    { name: '外部建的', workflowId: 'wf_abcdefgh', type: 'manual' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(service.reloadIfChanged(), true, '文件变了要重载');
  assert.equal(service.get(created.trigger.id)?.name, '外部建的');

  cli.setEnabled(created.trigger.id, false);
  assert.equal(service.reloadIfChanged(), true);
  assert.equal(service.get(created.trigger.id).enabled, false, 'CLI 的停用要生效');

  // 服务端随后写一次（记录一次运行），不能把停用覆盖回 true。
  service.recordRun(created.trigger.id, { runId: 'run_keep0001', at: new Date().toISOString() });
  const fresh = new TriggerStore(file);
  fresh.load();
  assert.equal(fresh.get(created.trigger.id).enabled, false, '写回不能复活已停用的触发器');
});

test('A-405 每小时上限不再被 10 条展示环封顶', async (t) => {
  const { triggers, manager, workflowId } = setup(t);
  const created = triggers.create(
    {
      name: '高频',
      workflowId,
      type: 'manual',
      limits: { minIntervalSec: 0, maxRunsPerHour: 12 },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  const id = created.trigger.id;
  const now = Date.now();
  for (let index = 0; index < 11; index += 1) {
    triggers.recordRun(id, {
      runId: `run_seed000${index}`,
      at: new Date(now - (index + 1) * 1000).toISOString(),
    });
  }
  // 展示环只留 10 条，但小时计数有 11 条；上限 12 时第 12 次必须放行。
  assert.equal(triggers.get(id).stats.runs.length, 10);
  const result = await manager.fire(id);
  assert.equal(result.skipped, undefined, `不该被误判成达到上限：${result.reason || ''}`);
});

test('A-405 监听路径越界：不挂监听，并把原因写回触发器', (t) => {
  const { triggers, manager, workflowId, dir } = setup(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-trg-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const relative = path.relative(dir, outside);
  const created = triggers.create(
    {
      name: '越界监听',
      workflowId,
      type: 'file',
      files: { paths: [relative] },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  assert.equal(created.ok, true, created.error);

  manager.start();
  try {
    const after = triggers.get(created.trigger.id);
    assert.match(after.stats.lastError, /不在授权的工作区范围内/);
  } finally {
    manager.stop();
  }
});
/* ── 复核第二轮：结算回写、跨进程读入、空范围 ───────────── */

test('A-405 结算回写不复活 CLI 的停用（recordOutcome 也先对齐磁盘）', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const service = new TriggerStore(file);
  const cli = new TriggerStore(file);
  service.load();
  cli.load();
  const created = cli.create(
    { name: 'x', workflowId: 'wf_abcdefgh', type: 'manual' },
    {
      workflow: {},
      harnessIds: HARNESSES,
      validate,
    },
  );
  cli.setEnabled(created.trigger.id, false);
  // 服务端没显式 reload，直接走运行结束的结算回写。
  service.recordOutcome(created.trigger.id, { runId: 'run_x', state: 'COMPLETED' });
  const fresh = new TriggerStore(file);
  fresh.load();
  assert.equal(fresh.get(created.trigger.id)?.enabled, false, '结算回写不能复活已停用的触发器');
});

test('B05 启动时对账：父运行已终态且已恢复，触发器改跟子运行', (t) => {
  const { store, triggers, manager, workflowId } = setup(t);
  const created = triggers.create(
    { name: '恢复对账', workflowId, type: 'manual' },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  assert.equal(created.ok, true, created.error);
  const id = created.trigger.id;

  const parent = store.createRun({
    prompt: '父运行',
    mode: 'broadcast',
    harnessIds: HARNESSES,
    cwd: path.dirname(triggers.file),
  });
  const child = store.createRun({
    prompt: '恢复出来的子运行',
    mode: 'broadcast',
    harnessIds: HARNESSES,
    cwd: path.dirname(triggers.file),
  });
  store.finishRun(child.id, 'COMPLETED', '完成', 'ok');
  store.setRecovery(parent.id, {
    state: 'resumed',
    reason: '进程退出后恢复',
    childRunId: child.id,
    at: new Date().toISOString(),
  });
  store.finishRun(parent.id, 'FAILED', '父运行失败');
  triggers.recordRun(id, { runId: parent.id, reason: 'manual' });
  assert.equal(triggers.get(id).stats.lastRunId, parent.id);

  manager.start();
  try {
    const after = triggers.get(id);
    assert.equal(after.stats.lastRunId, child.id, '应指向恢复出来的子运行');
    assert.equal(after.stats.lastState, 'COMPLETED', '父运行失败不能盖住子运行结局');
    assert.equal(after.stats.lastError, '');
    assert.equal(after.stats.failures[0]?.runId, parent.id, '父运行失败仍要留在失败环');
  } finally {
    manager.stop();
  }
});

test('B06 两个进程同时创建触发器不会互相覆盖', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const moduleUrl = new URL('../src/triggers/store.js', import.meta.url).href;
  const runChild = (name) =>
    new Promise((resolve, reject) => {
      const code = `
        import { TriggerStore } from ${JSON.stringify(moduleUrl)};
        const store = new TriggerStore(${JSON.stringify(file)});
        await new Promise((resolve) => setTimeout(resolve, 30));
        const result = store.create(
          { name: ${JSON.stringify(name)}, workflowId: 'wf_abcdefgh', type: 'manual' },
          { harnessIds: [], validate: () => ({ ok: true }) },
        );
        process.exit(result.ok ? 0 : 2);
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('exit', (codeValue) => {
        if (codeValue === 0) resolve();
        else reject(new Error(`子进程失败（${codeValue}）：${stderr}`));
      });
    });

  await Promise.all([runChild('并发甲'), runChild('并发乙'), runChild('并发丙')]);
  const fresh = new TriggerStore(file);
  const names = fresh
    .all()
    .map((item) => item.name)
    .sort();
  assert.deepEqual(names, ['并发丙', '并发乙', '并发甲'].sort(), '三个进程的创建都要保留');
});

test('N04 持锁进程已退出时立即回收锁，不按 mtime 空等', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.on('exit', resolve));
  fs.writeFileSync(`${file}.lock`, String(child.pid));

  const store = new TriggerStore(file, { lockWaitMs: 800 });
  const started = Date.now();
  const result = store.create(
    { name: '回收死锁', workflowId: 'wf_abcdefgh', type: 'manual' },
    { harnessIds: [], validate: () => ({ ok: true }) },
  );
  assert.equal(result.ok, true, result.error);
  assert.ok(Date.now() - started < 600, '持锁进程已退出，应立即回收而不是等超时');
});

test('N04 活着的持锁进程不会被 mtime 误判为陈旧', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);

  const store = new TriggerStore(file, { lockWaitMs: 150 });
  assert.throws(
    () =>
      store.create(
        { name: '不该抢锁', workflowId: 'wf_abcdefgh', type: 'manual' },
        { harnessIds: [], validate: () => ({ ok: true }) },
      ),
    /另一个进程/,
    '活锁即使 mtime 很旧也不能被删',
  );
  assert.equal(fs.existsSync(lock), true, '活锁文件要保留');
});

test('N04 读不出 PID 时才退回 mtime 兜底', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'not-a-pid');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);

  const store = new TriggerStore(file, { lockWaitMs: 800, unknownStaleMs: 1000 });
  const result = store.create(
    { name: '兜底回收', workflowId: 'wf_abcdefgh', type: 'manual' },
    { harnessIds: [], validate: () => ({ ok: true }) },
  );
  assert.equal(result.ok, true, result.error);
});

test('N04 持锁 PID 被复用时，超过最大持有时间可回收', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'triggers.json');
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);

  const store = new TriggerStore(file, { lockWaitMs: 800, maxHoldMs: 1000 });
  const result = store.create(
    { name: 'PID 复用回收', workflowId: 'wf_abcdefgh', type: 'manual' },
    { harnessIds: [], validate: () => ({ ok: true }) },
  );
  assert.equal(result.ok, true, result.error);
});

test('A-405 没有可用工作区范围时不挂监听', (t) => {
  const { triggers, workflowId, store, dir } = setup(t);
  const core = {
    store,
    workflows: { get: () => ({}), list: () => [] },
    config: { settings: { workspaceRoots: [], budget: { policy: 'stop', limits: {} } } },
    orchestrator: { start: async () => ({ id: 'run_none' }) },
  };
  const manager = new TriggerManager({ core, store: triggers });
  core.triggerManager = manager;
  // 没有项目、全局工作区也为空：roots 为空，监听必须拒绝而不是放行。
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  const created = triggers.create(
    {
      name: '空范围',
      workflowId,
      type: 'file',
      cwd: dir,
      files: { paths: ['a.txt'] },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  manager.start();
  try {
    assert.match(triggers.get(created.trigger.id).stats.lastError, /没有可用的工作区范围/);
  } finally {
    manager.stop();
  }
});

/* ── 复核第三轮：定时锚点、保护预算、设置接线 ───────────── */

test('A-405 定时触发用计划时刻，且下一拍不会被自己的启动耗时拦下', async (t) => {
  const { triggers, workflows, store, orchestrator, workflowId } = setup(t);
  const created = triggers.create(
    {
      name: '每分钟',
      workflowId,
      type: 'schedule',
      schedule: { everySec: 60 },
      limits: { minIntervalSec: 60, maxRunsPerHour: 10 },
    },
    { workflow: {}, harnessIds: HARNESSES, validate },
  );
  assert.equal(created.ok, true, created.error);

  const handles = [];
  const manager = new TriggerManager({
    store: triggers,
    core: {
      store,
      workflows,
      orchestrator,
      config: {
        settings: { workspaceRoots: [path.dirname(triggers.file)], budget: { policy: 'stop', limits: {} } },
        mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      },
      projects: { get: () => null, rootsFor: () => [] },
    },
    setIntervalImpl: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      handles.push(handle);
      return handle;
    },
    clearIntervalImpl: (handle) => {
      if (handle) handle.cleared = true;
    },
  });
  const realNow = Date.now;
  const base = Math.floor(realNow() / 60000) * 60000;
  let clock = base + 10;
  Date.now = () => clock;
  try {
    manager.start();
    const timer = handles.find((handle) => handle.ms === 60000);
    assert.ok(timer, '应当有一个 60 秒定时器');
    await timer.fn();
    for (let index = 0; index < 100 && !triggers.get(created.trigger.id).stats.lastRunAt; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(
      triggers.get(created.trigger.id).stats.lastRunAt,
      new Date(base).toISOString(),
      JSON.stringify(triggers.get(created.trigger.id).stats),
    );

    // 下一拍：真实耗时只加 5ms，不该被「不足 60 秒」拦下。
    clock = base + 60000 + 5;
    await timer.fn();
    for (let index = 0; index < 100; index += 1) {
      const after = triggers.get(created.trigger.id);
      if (after.stats.lastRunAt === new Date(base + 60000).toISOString()) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const final = triggers.get(created.trigger.id);
    assert.equal(final.stats.lastRunAt, new Date(base + 60000).toISOString(), '第二拍应当真的跑了');
    assert.equal(final.stats.lastState, 'RUNNING');
  } finally {
    Date.now = realNow;
    manager.stop();
  }
});

/* ── U03 测试触发：只校验、不启动 ─────────────────────── */

test('U03 测试触发：返回检查清单与运行计划，且不创建运行、不记触发', async (t) => {
  const { triggers, manager, core, workflows, workflowId } = setup(t);
  const created = triggers.create(
    { name: '测试用', workflowId, type: 'manual' },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  assert.equal(created.ok, true, created.error);

  const result = await manager.test(created.trigger.id);
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.ok(result.plan, '测试要给出运行计划（任务数/执行者/模式）');
  assert.ok(result.plan.tasks.length >= 1);
  assert.ok(result.checks.some((item) => item.level === 'ok' && /权限与模板/.test(item.label)));
  // 不启动：编排层一次都没被调用，触发器也没被记成「跑过」。
  assert.equal(core.orchestrator.started.length, 0);
  assert.equal(triggers.get(created.trigger.id).stats.lastRunAt, '');
});

test('U03 测试触发：模板被删后给出与真实触发一致的原因', async (t) => {
  const { triggers, manager, workflows, workflowId } = setup(t);
  const created = triggers.create(
    { name: '模板没了', workflowId },
    {
      workflow: workflows.get(workflowId),
      harnessIds: HARNESSES,
      validate,
    },
  );
  workflows.remove(workflowId);
  const result = await manager.test(created.trigger.id);
  assert.equal(result.ok, false);
  assert.ok(result.checks.some((item) => item.level === 'error' && /模板/.test(item.label)));
  assert.equal(result.plan, null);
});

test('U03 测试触发：文件监听路径要落在授权根内，缺失路径明确报错', async (t) => {
  const { dir, triggers, manager, workflows, workflowId } = setup(t);
  fs.writeFileSync(path.join(dir, 'watch.txt'), 'x');
  const okTrigger = triggers.create(
    {
      name: '盯文件',
      workflowId,
      type: 'file',
      files: { paths: ['watch.txt'], debounceSec: 5 },
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  assert.equal(okTrigger.ok, true, okTrigger.error);
  const okResult = await manager.test(okTrigger.trigger.id);
  assert.equal(okResult.ok, true, JSON.stringify(okResult.checks));
  assert.ok(okResult.checks.some((item) => item.level === 'ok' && /监听路径 watch\.txt/.test(item.label)));

  const badTrigger = triggers.create(
    {
      name: '盯不存在的',
      workflowId,
      type: 'file',
      files: { paths: ['missing.txt'], debounceSec: 5 },
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  assert.equal(badTrigger.ok, true, badTrigger.error);
  const badResult = await manager.test(badTrigger.trigger.id);
  assert.equal(badResult.ok, false);
  assert.ok(badResult.checks.some((item) => item.level === 'error' && /不存在|不可访问/.test(item.detail)));
});

test('U03 测试触发：webhook 口令状态与最近事件都要说出来', async (t) => {
  const { triggers, manager, workflows, workflowId } = setup(t);
  const secured = triggers.create(
    {
      name: '有口令',
      workflowId,
      type: 'webhook',
      secret: 's3cret',
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  const securedResult = await manager.test(secured.trigger.id);
  assert.ok(securedResult.checks.some((item) => /webhook 口令/.test(item.label) && item.level === 'ok'));
  assert.ok(
    securedResult.checks.some((item) => /最近一次事件/.test(item.label) && /还没有收到/.test(item.detail)),
  );

  const open = triggers.create(
    {
      name: '没口令',
      workflowId,
      type: 'webhook',
    },
    { workflow: workflows.get(workflowId), harnessIds: HARNESSES, validate },
  );
  const openResult = await manager.test(open.trigger.id);
  assert.ok(openResult.checks.some((item) => /webhook 口令/.test(item.label) && item.level === 'warn'));
});
