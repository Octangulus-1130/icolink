import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runTool, createQuota } from '../src/mcp-tools.js';
import { IdempotencyStore } from '../src/mcp-idempotency.js';
import { McpAuditLog, defaultMcpClient, sanitizeMcpClient } from '../src/mcp-permissions.js';
import { WorkflowStore } from '../src/workflows/store.js';

const textOf = (result) => result.content.map((item) => item.text).join('\n');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-wf-')));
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
      budget: { policy: 'stop', limits: { maxDurationMs: 600000 } },
    },
    promptTemplate: '处理 {{target}}',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '定位',
          description: '阅读 {{target}}',
          assignedHarness: 'a',
          expectedOutput: ['locate.md'],
        },
        {
          id: 't2',
          title: '修复',
          description: '修复 t1 的问题',
          assignedHarness: 'a',
          dependencies: ['t1'],
        },
      ],
    },
    ...overrides,
  };
}

function makeCore(t, { budget = {}, sandbox = { mode: 'off' }, startImpl = null } = {}) {
  const dir = tempDir(t);
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const runs = new Map();
  const started = [];
  const cancelled = [];
  const projects = new Map();
  const core = {
    workflows,
    config: {
      settings: { workspaceRoots: [dir], budget, sandbox },
      mergeHarnesses: () => ['a', 'b'].map((id) => ({ merged: { id } })),
      listHarnesses: () => ['a', 'b'].map((id) => ({ id, name: id, detected: true, version: '1.0.0' })),
    },
    projects: {
      get: (id) => projects.get(id) || null,
      rootsFor: (project, roots) => (project ? [project.cwd] : roots),
    },
    store: {
      storage: { maxRuns: 40 },
      get: (id) => runs.get(id) || null,
      list: () => [...runs.values()],
    },
    board: null,
    orchestrator: {
      start: async (input) => {
        if (startImpl) return startImpl(input, started, runs);
        started.push(input);
        const run = {
          id: `run_wf${String(started.length).padStart(4, '0')}`,
          state: 'RUNNING',
          outcome: null,
          mode: input.mode || 'lead',
          prompt: input.prompt,
          cwd: input.cwd,
          projectId: input.projectId || '',
          harnessIds: input.harnessIds || [],
          steps: [],
          synthesis: null,
          events: [{ seq: 1, at: '2026-12-23T00:00:00.000Z', kind: 'run', state: 'RUNNING' }],
          seq: 1,
          note: '',
          budget: { limits: input.budget?.limits || null, paused: false },
        };
        runs.set(run.id, run);
        return run;
      },
      cancel: (id) => {
        const run = runs.get(id);
        if (!run) throw Object.assign(new Error('找不到这次运行'), { code: 'run_missing' });
        cancelled.push(id);
        run.state = 'CANCELLED';
        run.note = '已请求停止';
        return run;
      },
    },
  };
  return { core, dir, workflowStore: workflows, runs, started, cancelled, projects };
}

function createWorkflow(core, overrides = {}) {
  const result = core.workflows.create(sample(overrides), { harnessIds: ['a', 'b'] });
  assert.equal(result.ok, true, result.error || '模板创建失败');
  return result.workflow;
}

function profileFor(workflowIds, overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    requireConfirm: false,
    ...overrides,
    allow: { ...base.allow, ...(overrides.allow || {}) },
    actions: {
      read: true,
      dispatch: true,
      cancel: true,
      budget: true,
      ...(overrides.actions || {}),
    },
    workflows: {
      ...base.workflows,
      read: true,
      run: true,
      requireConfirm: false,
      allowedIds: Array.isArray(workflowIds) ? workflowIds : [workflowIds],
      ...(overrides.workflows || {}),
    },
  };
}

test('D-01 workflows_list 只返回客户端白名单内的工作流，默认与旧配置被拒绝', async (t) => {
  const { core, started } = makeCore(t);
  const first = createWorkflow(core, { name: '可见模板' });
  const second = createWorkflow(core, { name: '隐藏模板' });
  const client = profileFor(first.id, { allow: { projects: '*' } });

  const listed = await runTool(core, 'icolink_workflows_list', {}, { profile: client });
  assert.equal(listed.isError, undefined, textOf(listed));
  const data = JSON.parse(textOf(listed));
  assert.deepEqual(
    data.workflows.map((item) => item.id),
    [first.id],
  );
  assert.equal(textOf(listed).includes(second.id), false, '不能泄露未授权工作流的存在');
  assert.equal(textOf(listed).includes('隐藏模板'), false);

  const deniedDefault = await runTool(core, 'icolink_workflows_list', {}, { profile: defaultMcpClient() });
  assert.equal(deniedDefault.isError, true);
  assert.match(textOf(deniedDefault), /workflow:read/);

  // 旧配置：有 read 动作但没有 workflows 字段，仍默认拒绝工作流读取。
  const legacy = sanitizeMcpClient({
    id: 'legacy',
    allow: { harnesses: '*', projects: '*', modes: '*' },
    actions: { read: true },
  });
  const deniedLegacy = await runTool(core, 'icolink_workflows_list', {}, { profile: legacy });
  assert.equal(deniedLegacy.isError, true);
  assert.match(textOf(deniedLegacy), /workflow:read/);
  assert.equal(started.length, 0);
});

test('D-01 workflow_preview 返回节点/执行者/预算/依赖且不启动、不写盘、不产生运行', async (t) => {
  const { core, dir, started } = makeCore(t, {
    budget: { policy: 'stop', limits: { maxDurationMs: 300000 } },
  });
  const wf = createWorkflow(core);
  const client = profileFor(wf.id);
  const before = fs.readdirSync(dir).sort();

  const result = await runTool(
    core,
    'icolink_workflow_preview',
    {
      workflowId: wf.id,
      params: { target: '登录' },
      budget: { policy: 'continue', limits: { maxDurationMs: 86400000 } },
    },
    { profile: client },
  );
  assert.equal(result.isError, undefined, textOf(result));
  const preview = JSON.parse(textOf(result));
  assert.equal(preview.ok, true);
  assert.equal(preview.plan.tasks.length, 2);
  assert.deepEqual(preview.plan.tasks[1].dependencies, ['t1']);
  assert.equal(preview.plan.tasks[0].harness, 'a');
  assert.equal(preview.plan.budget.limits.maxDurationMs, 300000, '预演预算也被全局上限夹紧');
  assert.equal(preview.plan.budget.policy, 'stop');
  assert.equal(started.length, 0, '预演不能启动 Harness');
  assert.deepEqual(fs.readdirSync(dir).sort(), before, '预演不能写盘');
});

test('D-01/D-04 workflow_preview 未授权、已删除、参数错误与越界权限均安全报错', async (t) => {
  const { core, started } = makeCore(t);
  const wf = createWorkflow(core);
  const other = createWorkflow(core, { name: '别的模板' });
  const client = profileFor(wf.id);

  const pick = (args, override) =>
    runTool(core, 'icolink_workflow_preview', args, { profile: override || client });

  const forbidden = await pick({ workflowId: other.id, params: { target: 'x' } });
  assert.equal(forbidden.isError, true);
  assert.match(textOf(forbidden), /不允许访问工作流/);
  assert.equal(textOf(forbidden).includes('别的模板'), false);

  const invalidId = await pick({ workflowId: '__proto__' });
  assert.equal(invalidId.isError, true);
  assert.match(textOf(invalidId), /workflowId/);

  const badParams = await pick({ workflowId: wf.id, params: 'not-object' });
  assert.equal(badParams.isError, true);
  assert.match(textOf(badParams), /params/);

  const missingParam = await pick({ workflowId: wf.id, params: {} });
  assert.equal(missingParam.isError, true);
  assert.match(textOf(missingParam), /缺少必填参数/);
  assert.equal(started.length, 0);

  const harnessDenied = await pick(
    { workflowId: wf.id, params: { target: 'x' } },
    profileFor(wf.id, { allow: { harnesses: ['b'] } }),
  );
  assert.equal(harnessDenied.isError, true);
  assert.match(textOf(harnessDenied), /Harness/);

  const otherDir = tempDir(t);
  const cwdDenied = await pick(
    { workflowId: wf.id, params: { target: 'x' }, cwd: otherDir },
    profileFor(wf.id, { allow: { workspaceRoots: [otherDir] } }),
  );
  assert.equal(cwdDenied.isError, true);

  core.workflows.remove(wf.id);
  const deleted = await pick({ workflowId: wf.id, params: { target: 'x' } });
  assert.equal(deleted.isError, true);
  assert.match(textOf(deleted), /已被删除|找不到/);
  assert.equal(started.length, 0);
});

test('D-01/D-03 workflow_run 复用正常入口：返回 runId，记录到运行与事件，预算不能抬高全局上限', async (t) => {
  const { core, dir, started } = makeCore(t, {
    budget: { policy: 'stop', limits: { maxDurationMs: 300000, maxRounds: 2 } },
  });
  const wf = createWorkflow(core);
  const audit = new McpAuditLog(path.join(dir, 'mcp-audit.json'));
  const client = profileFor(wf.id);

  const result = await runTool(
    core,
    'icolink_workflow_run',
    {
      confirm: true,
      workflowId: wf.id,
      params: { target: '登录超时' },
      budget: { policy: 'continue', limits: { maxDurationMs: 86_400_000, maxRounds: 12 } },
    },
    { profile: client, audit },
  );
  const text = textOf(result);
  assert.equal(result.isError, undefined, text);
  assert.match(text, /已提交工作流运行 run_wf0001/);
  assert.match(text, /icolink_get_run/);
  assert.equal(started.length, 1);
  assert.equal(started[0].mode, 'lead');
  assert.equal(started[0].projectId, '');
  assert.equal(started[0].budget.limits.maxDurationMs, 300000, '外部 Agent 不能提高全局预算上限');
  assert.equal(started[0].budget.limits.maxRounds, 2);
  assert.equal(started[0].budget.policy, 'stop');
  assert.ok(started[0].graph?.tasks?.length === 2, '必须走 prepare 生成的任务图');

  const got = await runTool(core, 'icolink_get_run', { runId: 'run_wf0001' }, { profile: client });
  assert.equal(got.isError, undefined, textOf(got));
  assert.match(textOf(got), /登录超时/);

  const events = JSON.parse(
    textOf(await runTool(core, 'icolink_get_events', { runId: 'run_wf0001' }, { profile: client })),
  );
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].kind, 'run');

  const recent = audit.recent({ calls: 10 });
  const call = recent.calls.find((item) => item.tool === 'icolink_workflow_run' && item.code === 'accepted');
  assert.ok(call, '审计要记录工作流运行成功');
  assert.equal(call.ok, true);
  assert.equal(call.action, 'workflow:run');
  assert.ok(recent.calls.some((item) => item.note === `workflow:${wf.id}`));
  assert.equal(JSON.stringify(recent.calls).includes('登录超时'), false, '审计不能复制工作流参数正文');
});

test('D-03 workflow_run 项目范围与越界检查在启动前拒绝', async (t) => {
  const { core, dir, started, projects } = makeCore(t);
  const wf = createWorkflow(core);
  projects.set('prj_abcdefgh', {
    id: 'prj_abcdefgh',
    cwd: dir,
    archivedAt: null,
  });
  const baseClient = profileFor(wf.id, { allow: { projects: ['prj_abcdefgh'] } });

  const noProject = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: baseClient },
  );
  assert.equal(noProject.isError, true);
  assert.match(textOf(noProject), /不属于任何项目|不允许访问项目/);
  assert.equal(started.length, 0);

  const otherProject = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_zzzzzzzz' },
    { profile: baseClient },
  );
  assert.equal(otherProject.isError, true);
  assert.match(textOf(otherProject), /不允许访问项目/);

  const ok = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_abcdefgh' },
    { profile: baseClient },
  );
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.equal(started.length, 1);
  assert.equal(started[0].projectId, 'prj_abcdefgh');
});

test('D-04 复审：preview/run 项目不匹配返回 project_forbidden 而非 workflow_missing', async (t) => {
  const { core, dir, started, projects } = makeCore(t);
  const wf = createWorkflow(core);
  projects.set('prj_aaaaaaaa', { id: 'prj_aaaaaaaa', cwd: dir, archivedAt: null });
  const client = profileFor(wf.id, { allow: { projects: ['prj_aaaaaaaa'] } });
  const entries = [];
  const audit = {
    recordCall: (entry) => {
      entries.push(entry);
      return { ok: true };
    },
  };

  const preview = await runTool(
    core,
    'icolink_workflow_preview',
    { workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_zzzzzzzz' },
    { profile: client, audit },
  );
  assert.equal(preview.isError, true);
  assert.match(textOf(preview), /不允许访问项目/);
  assert.doesNotMatch(textOf(preview), /找不到这个工作流/);
  assert.equal(entries.at(-1).code, 'project_forbidden');

  entries.length = 0;
  const previewNoProject = await runTool(
    core,
    'icolink_workflow_preview',
    { workflowId: wf.id, params: { target: 'x' } },
    { profile: client, audit },
  );
  assert.equal(previewNoProject.isError, true);
  assert.match(textOf(previewNoProject), /不允许访问项目|不属于任何项目/);
  assert.equal(entries.at(-1).code, 'project_forbidden');

  entries.length = 0;
  const runDenied = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_zzzzzzzz' },
    { profile: client, audit },
  );
  assert.equal(runDenied.isError, true);
  assert.match(textOf(runDenied), /不允许访问项目/);
  assert.equal(entries.at(-1).code, 'project_forbidden');
  assert.equal(started.length, 0);

  entries.length = 0;
  const ok = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_aaaaaaaa' },
    { profile: client, audit },
  );
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.equal(entries.at(-1).code, 'accepted');
  assert.equal(started.length, 1);
});

test('D-04 复审：workflows.projects 与 allow.projects 取交集，运行后可读取与取消', async (t) => {
  const { core, dir, started, projects } = makeCore(t);
  const wf = createWorkflow(core);
  projects.set('prj_aaaaaaaa', { id: 'prj_aaaaaaaa', cwd: dir, archivedAt: null });
  projects.set('prj_abcdefgh', { id: 'prj_abcdefgh', cwd: dir, archivedAt: null });
  const client = profileFor(wf.id, {
    allow: { projects: ['prj_aaaaaaaa', 'prj_abcdefgh'] },
    workflows: { projects: ['prj_abcdefgh'] },
  });

  const blocked = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_aaaaaaaa' },
    { profile: client },
  );
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /不允许访问项目/);
  assert.equal(started.length, 0);

  const ok = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_abcdefgh' },
    { profile: client },
  );
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.equal(started.length, 1);
  const runId = 'run_wf0001';

  const got = await runTool(
    core,
    'icolink_get_run',
    { runId, projectId: 'prj_abcdefgh' },
    { profile: client },
  );
  assert.equal(got.isError, undefined, textOf(got));
  const wrong = await runTool(
    core,
    'icolink_get_run',
    { runId, projectId: 'prj_aaaaaaaa' },
    { profile: client },
  );
  assert.equal(wrong.isError, true);
  const cancelled = await runTool(
    core,
    'icolink_cancel',
    { runId, projectId: 'prj_abcdefgh' },
    { profile: client },
  );
  assert.equal(cancelled.isError, undefined, textOf(cancelled));
  assert.equal(core.store.get(runId).state, 'CANCELLED');

  // workflows.projects 不能扩大 allow.projects。
  const cannotExpand = profileFor(wf.id, {
    allow: { projects: ['prj_aaaaaaaa'] },
    workflows: { projects: ['prj_abcdefgh'] },
  });
  const expanded = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' }, projectId: 'prj_abcdefgh' },
    { profile: cannotExpand },
  );
  assert.equal(expanded.isError, true);
  assert.match(textOf(expanded), /不允许访问项目/);
  assert.equal(started.length, 1);
});

test('D-03 workflow_run 未授权/已删除/缺确认/工作区/Harness/模式越界都安全失败', async (t) => {
  const { core, started } = makeCore(t);
  const wf = createWorkflow(core);
  const hidden = createWorkflow(core, { name: '未授权模板' });
  const client = profileFor(wf.id);

  const unauthorized = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: hidden.id, params: { target: 'x' } },
    { profile: client },
  );
  assert.equal(unauthorized.isError, true);
  assert.match(textOf(unauthorized), /不允许运行工作流/);

  const noRunPermission = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { workflows: { run: false } }) },
  );
  assert.equal(noRunPermission.isError, true);
  assert.match(textOf(noRunPermission), /workflow:run/);

  const noConfirm = await runTool(
    core,
    'icolink_workflow_run',
    { workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { workflows: { requireConfirm: true } }) },
  );
  assert.equal(noConfirm.isError, true);
  assert.match(textOf(noConfirm), /confirm: true/);

  const confirmOk = await runTool(
    core,
    'icolink_workflow_run',
    { workflowId: wf.id, params: { target: 'x' }, confirm: true },
    { profile: profileFor(wf.id, { workflows: { requireConfirm: true } }) },
  );
  assert.equal(confirmOk.isError, undefined, textOf(confirmOk));
  const firstRun = started.length;
  assert.equal(firstRun, 1);

  const modeDenied = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { allow: { modes: ['broadcast'] } }) },
  );
  assert.equal(modeDenied.isError, true);
  assert.match(textOf(modeDenied), /协作模式/);

  const otherDir = tempDir(t);
  const cwdDenied = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { allow: { workspaceRoots: [otherDir] } }) },
  );
  assert.equal(cwdDenied.isError, true);
  assert.match(textOf(cwdDenied), /不允许在工作目录/);

  const harnessDenied = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: profileFor(wf.id, { allow: { harnesses: ['b'] } }) },
  );
  assert.equal(harnessDenied.isError, true);
  assert.match(textOf(harnessDenied), /不允许调用 Harness/);

  core.workflows.remove(wf.id);
  const deleted = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: client },
  );
  assert.equal(deleted.isError, true);
  assert.match(textOf(deleted), /已被删除|找不到/);
  assert.equal(started.length, 1, '所有被拒绝的调用都不能启动运行');
});

test('D-03 幂等：同 key 同内容复用、不同参数/版本冲突、并发占位与配额拒绝回滚', async (t) => {
  const { core, dir, started, runs } = makeCore(t);
  const wf = createWorkflow(core);
  const client = profileFor(wf.id);
  const idempotency = new IdempotencyStore(path.join(dir, 'idem.json'));
  const ctx = { profile: client, idempotency };

  const args = {
    confirm: true,
    workflowId: wf.id,
    params: { target: '同内容' },
    idempotencyKey: 'wf-idem-0001',
  };
  const first = await runTool(core, 'icolink_workflow_run', args, ctx);
  const second = await runTool(core, 'icolink_workflow_run', args, ctx);
  assert.equal(first.isError, undefined, textOf(first));
  assert.equal(second.isError, undefined, textOf(second));
  assert.match(textOf(second), /同一个幂等键/);
  assert.match(textOf(second), /run_wf0001/);
  assert.equal(started.length, 1, '同键同内容不能重复启动');

  const conflict = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, ...args, params: { target: '不同内容' } },
    ctx,
  );
  assert.equal(conflict.isError, true);
  assert.match(textOf(conflict), /内容不同/);
  assert.equal(started.length, 1);

  // 并发：第一次命中占位还在 await start 时，同键第二次必须被告知处理中。
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const blockedCore = makeCore(t, {
    startImpl: async (input, list, localRuns) => {
      list.push(input);
      await gate;
      const run = {
        id: `run_wf${String(list.length).padStart(4, '0')}`,
        state: 'RUNNING',
        mode: input.mode,
        prompt: input.prompt,
        cwd: input.cwd,
        projectId: input.projectId || '',
        steps: [],
        events: [],
        seq: 0,
      };
      localRuns.set(run.id, run);
      return run;
    },
  });
  const wf2 = createWorkflow(blockedCore.core);
  const client2 = profileFor(wf2.id);
  const store2 = new IdempotencyStore(path.join(blockedCore.dir, 'idem2.json'));
  const concurrentArgs = {
    confirm: true,
    workflowId: wf2.id,
    params: { target: '并发' },
    idempotencyKey: 'wf-idem-concurrent',
  };
  const pending = runTool(blockedCore.core, 'icolink_workflow_run', concurrentArgs, {
    profile: client2,
    idempotency: store2,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const inflight = await runTool(blockedCore.core, 'icolink_workflow_run', concurrentArgs, {
    profile: client2,
    idempotency: store2,
  });
  assert.equal(inflight.isError, true);
  assert.match(textOf(inflight), /还在处理中/);
  assert.equal(blockedCore.started.length, 1);
  release();
  const finished = await pending;
  assert.equal(finished.isError, undefined, textOf(finished));

  // 配额：名额被占满时拒绝，并撤销幂等占位，名额释放后可重试。
  const limited = profileFor(wf.id, { limits: { maxActiveRuns: 1, maxDispatchesPerMinute: 60 } });
  const quota = createQuota(core);
  const quotaCtx = { profile: limited, idempotency, quota };
  const qArgs = {
    confirm: true,
    workflowId: wf.id,
    params: { target: '配额' },
    idempotencyKey: 'wf-idem-quota1',
  };
  const active = await runTool(core, 'icolink_workflow_run', qArgs, quotaCtx);
  assert.equal(active.isError, undefined, textOf(active));
  const rejected = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, ...qArgs, idempotencyKey: 'wf-idem-quota2' },
    quotaCtx,
  );
  assert.equal(rejected.isError, true);
  assert.match(textOf(rejected), /上限/);
  for (const run of runs.values()) run.state = 'COMPLETED';
  const retried = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, ...qArgs, idempotencyKey: 'wf-idem-quota2' },
    quotaCtx,
  );
  assert.equal(retried.isError, undefined, textOf(retried));
});

test('D-03 审计写入失败拒绝启动工作流；取消等待不等于取消任务', async (t) => {
  const { core, started } = makeCore(t);
  const wf = createWorkflow(core);
  const client = profileFor(wf.id);

  const failedAudit = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    { profile: client, audit: { recordCall: () => ({ ok: false, error: '磁盘已满' }) } },
  );
  assert.equal(failedAudit.isError, true);
  assert.match(textOf(failedAudit), /审计记录失败/);
  assert.match(textOf(failedAudit), /拒绝启动工作流/);
  assert.equal(started.length, 0, '审计失败不能静默放行');

  const throwingAudit = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: 'x' } },
    {
      profile: client,
      audit: {
        recordCall: () => {
          throw new Error('审计不可写');
        },
      },
    },
  );
  assert.equal(throwingAudit.isError, true);
  assert.match(textOf(throwingAudit), /审计记录失败/);
  assert.equal(started.length, 0);

  const waiting = await runTool(
    core,
    'icolink_workflow_run',
    { confirm: true, workflowId: wf.id, params: { target: '等待' }, wait: true },
    { profile: client, isCancelled: () => true },
  );
  assert.equal(waiting.isError, undefined, textOf(waiting));
  assert.match(textOf(waiting), /客户端取消了等待/);
  assert.match(textOf(waiting), /仍在后台继续/);
  assert.equal(started.length, 1);
  const runId = 'run_wf0001';
  assert.equal(core.store.get(runId).state, 'RUNNING', '取消等待不能停任务');

  const cancelled = await runTool(core, 'icolink_cancel', { runId }, { profile: client });
  assert.equal(cancelled.isError, undefined, textOf(cancelled));
  assert.equal(core.store.get(runId).state, 'CANCELLED');
});

test('D-01 既有查询 bug 回归：board_read 缺 board 不抛 TDZ，workspace_read 能格式化工作空间', async (t) => {
  const { core, runs } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: 'x', harnessIds: ['a'], cwd: os.tmpdir() });
  runs.set(run.id, run);
  const client = profileFor('wf_aaaaaaaa');
  const snapshot = {
    runId: run.id,
    projectId: '',
    state: 'COMPLETED',
    outcome: 'ok',
    frozenAt: null,
    stats: {
      tasks: { completed: 1, total: 1, failed: 0, blocked: 0 },
      files: { total: 0 },
      knowledge: { total: 0 },
    },
    files: [],
    outputs: [],
    knowledge: [],
    board: null,
  };
  core.workspaces = { read: () => snapshot };
  const board = await runTool(core, 'icolink_board_read', { runId: run.id }, { profile: client });
  assert.equal(board.isError, true);
  assert.match(textOf(board), /共享黑板未启用/);
  const workspace = await runTool(core, 'icolink_workspace_read', { runId: run.id }, { profile: client });
  assert.equal(workspace.isError, undefined, textOf(workspace));
  assert.match(textOf(workspace), /工作空间/);
  assert.match(textOf(workspace), new RegExp(run.id));
});
