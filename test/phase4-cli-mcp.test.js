import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runTool, TOOLS } from '../src/mcp-tools.js';
import { defaultMcpClient, MCP_TOOL_ACTIONS } from '../src/mcp-permissions.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { createAutomation } from '../src/automations/service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');

function tempDir(t, prefix = 'icolink-p4-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function setupCli(t) {
  const dataDir = tempDir(t, 'icolink-p4-cli-');
  const ws = tempDir(t, 'icolink-p4-ws-');
  const script = path.join(dataDir, 'fake-harness.mjs');
  fs.writeFileSync(
    script,
    'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }\n' +
      'let input = ""; process.stdin.on("data", (d) => { input += d; });\n' +
      'process.stdin.on("end", () => { console.log("fake-ok"); });\n',
  );
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      settings: { workspaceRoots: [ws], maxConcurrent: 2, defaultTimeoutMs: 10_000 },
      secrets: {},
      custom: [
        {
          id: 'custom_fake',
          name: 'Fake',
          command: process.execPath,
          args: [script],
          versionArgs: [script, '--version'],
          promptTransport: 'stdin',
          timeoutMs: 10_000,
        },
      ],
      overrides: {},
    }),
  );
  const workflows = new WorkflowStore(path.join(dataDir, 'workflows.json'));
  const template = workflows.create(
    normalizeTemplate({
      name: 'CLI 自动化模板',
      description: 'p4',
      defaults: { harnesses: ['custom_fake'] },
      promptTemplate: '执行任务',
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '执行', description: '执行任务', assignedHarness: 'custom_fake' },
        ],
      },
    }),
    { harnessIds: ['custom_fake'] },
  );
  assert.equal(template.ok, true, template.error);
  const env = { ...process.env, ICOLINK_HOME: dataDir, CONDUCTOR_HOME: dataDir };
  const cli = (args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
  return { dataDir, ws, cli, workflowId: template.workflow.id };
}

test('CLI Phase4：threads list/show、drafts create、automations 全套、inbox、nodes 确认门与 --json', (t) => {
  const { dataDir, ws, cli, workflowId } = setupCli(t);
  // drafts create 只建草稿不运行
  const created = cli(['drafts', 'create', '写一个简短说明', '--with', 'custom_fake', '--cwd', ws, '--json']);
  assert.equal(created.status, 0, created.stderr);
  const cbody = JSON.parse(created.stdout);
  const threadId = cbody.thread.id;
  assert.match(cbody.draft.id, /^drf_/);
  assert.equal(
    fs.existsSync(path.join(dataDir, 'runs'))
      ? fs.readdirSync(path.join(dataDir, 'runs')).filter((n) => n.endsWith('.json')).length
      : 0,
    0,
  );

  const threads = cli(['threads', 'list', '--json']);
  assert.equal(threads.status, 0, threads.stderr);
  const tbody = JSON.parse(threads.stdout);
  assert.ok(tbody.threads.some((x) => x.id === threadId));
  const shown = cli(['threads', 'show', threadId, '--json']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).thread.id, threadId);

  // automations add/list/show/pause/resume/test/history/rm
  const added = cli([
    'automations',
    'add',
    workflowId,
    '--name',
    'CLI 巡检',
    '--type',
    'schedule',
    '--every',
    '300',
    '--sandbox',
    'prefer',
    '--json',
  ]);
  assert.equal(added.status, 0, added.stderr);
  const a = JSON.parse(added.stdout).automation;
  assert.match(a.id, /^trg_/);
  assert.equal(a.kind, 'automation');
  assert.equal(a.permissions.sandboxMode, 'prefer');
  assert.equal(a.permissions.fullAccess, false);

  const list = cli(['automations', 'list', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const lb = JSON.parse(list.stdout);
  assert.ok(lb.automations.some((x) => x.id === a.id));
  const show = cli(['automations', 'show', a.id, '--json']);
  assert.equal(show.status, 0, show.stderr);
  assert.equal(JSON.parse(show.stdout).automation.type, 'schedule');
  const pause = cli(['automations', 'pause', a.id, '--json']);
  assert.equal(pause.status, 0, pause.stderr);
  assert.equal(JSON.parse(pause.stdout).automation.enabled, false);
  const resume = cli(['automations', 'resume', a.id, '--json']);
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(JSON.parse(resume.stdout).automation.enabled, true);
  const tested = cli(['automations', 'test', a.id, '--json']);
  assert.equal(tested.status, 0, tested.stderr);
  assert.equal(typeof JSON.parse(tested.stdout).ok, 'boolean');
  const history = cli(['automations', 'history', a.id, '--json']);
  assert.equal(history.status, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout).runs, []);
  // 旧 triggers list 兼容别名
  const legacyList = cli(['triggers', 'list']);
  assert.equal(legacyList.status, 0, legacyList.stderr);
  const rm = cli(['automations', 'rm', a.id, '--json']);
  assert.equal(rm.status, 0, rm.stderr);
  assert.equal(JSON.parse(rm.stdout).ok, true);

  // inbox list 空队列仍可读；resolve 必须显式 --yes
  const inbox = cli(['inbox', 'list', '--json']);
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.deepEqual(JSON.parse(inbox.stdout).items, []);
  const noYes = cli(['inbox', 'resolve', 'decision:run_abcdefgh', '--action', 'accept', '--json']);
  assert.equal(noYes.status, 2);
  const forged = cli(['inbox', 'resolve', 'bogus_id', '--action', 'accept', '--yes', '--json']);
  assert.notEqual(forged.status, 0);

  // nodes 写操作必须显式 --confirm
  const noConfirm = cli(['nodes', 'approve', 'run_abcdefgh', 'n1', '--json']);
  assert.equal(noConfirm.status, 2);
  const badNode = cli(['nodes', 'rerun', 'run_missing0001', 'n1', '--confirm', '--json']);
  assert.notEqual(badNode.status, 0);
});

function makeCore(t) {
  const dir = tempDir(t, 'icolink-p4-mcp-');
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  triggers.load();
  const audits = [];
  const calls = { start: [], decision: 0, approve: [], rerun: [], reassign: [], steer: [] };
  const core = {
    dir,
    store,
    drafts,
    threads,
    workflows,
    triggers,
    audit: { append: (r) => audits.push(r) },
    sandboxProbe: () => ({ best: '', mechanisms: [], note: 'no sandbox' }),
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: { maxTokens: 1000 } },
        planner: { llm: { enabled: 'off' } },
        sandbox: { mode: 'off', allowNetwork: true },
      },
      mergeHarnesses: () => ['alpha', 'beta'].map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnesses: () => ['alpha', 'beta'].map((id) => ({ id, name: id, detected: true })),
      listHarnessesAsync: async () => ['alpha', 'beta'].map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => (['alpha', 'beta'].includes(id) ? { id, name: id, detected: true } : null),
      capabilityProfiles: () => ({}),
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        calls.start.push({ input, options });
        return store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode || 'lead',
            cwd: input.cwd,
            harnessIds: input.harnessIds || ['alpha'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            origin: input.origin,
            automation: input.automation,
            workflowId: input.workflowId,
            workflowVersion: input.workflowVersion,
            draftId: input.draftId,
            confirmedBy: input.confirmedBy,
            confirmedHash: input.confirmedHash,
          },
          { id: options.runId || options.id },
        );
      },
      resolveDecisionGate: async (runId) => {
        calls.decision += 1;
        store.finishRun(runId, 'COMPLETED', '', 'ok');
        return store.get(runId);
      },
      resolveApproval: (runId, nodeId, decision, note) => {
        calls.approve.push({ runId, nodeId, decision, note });
        return {
          reused: false,
          approval: { nodeId, status: decision === 'approve' ? 'approved' : 'rejected' },
          run: store.get(runId),
        };
      },
      rerunTask: async (runId, nodeId, opts) => {
        calls.rerun.push({ runId, nodeId, opts });
        return store.createRun({
          prompt: 'rerun',
          mode: 'lead',
          cwd: dir,
          harnessIds: ['alpha'],
          parentRunId: runId,
        });
      },
      reassignNode: (runId, nodeId, harnessId) => {
        calls.reassign.push({ runId, nodeId, harnessId });
        return { run: store.get(runId), nodeId, harnessId };
      },
      steerNode: (runId, nodeId, text) => {
        calls.steer.push({ runId, nodeId, text });
        return { run: store.get(runId), steer: { id: 'steer_1', nodeId, text, status: 'queued' } };
      },
    },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers, sandboxProbe: core.sandboxProbe });
  return { core, dir, store, workflows, triggers, drafts, threads, calls, audits };
}

function profileFor(overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    requireConfirm: false,
    ...overrides,
    allow: { harnesses: '*', projects: '*', modes: '*', ...(overrides.allow || {}) },
    actions: { read: true, dispatch: true, cancel: true, budget: true, ...(overrides.actions || {}) },
  };
}

const textOf = (result) => result.content.map((item) => item.text).join('\n');

test('MCP Phase4：工具注册/权限映射/只读工具与高权限确认门', async (t) => {
  const names = TOOLS.map((x) => x.name);
  for (const n of [
    'icolink_threads_list',
    'icolink_thread_get',
    'icolink_automations_list',
    'icolink_automations_fire',
    'icolink_inbox_list',
    'icolink_inbox_resolve',
    'icolink_nodes_decide',
    'icolink_nodes_rerun',
    'icolink_nodes_reassign',
    'icolink_nodes_steer',
    'icolink_draft_run',
    'icolink_draft_update',
  ]) {
    assert.ok(names.includes(n), `缺少工具 ${n}`);
    assert.ok(MCP_TOOL_ACTIONS[n], `缺少权限映射 ${n}`);
  }
  const { core, threads, store } = makeCore(t);
  const profile = profileFor();
  threads.create({ title: '会话 A', turns: [] });
  const tl = await runTool(core, 'icolink_threads_list', {}, { profile });
  assert.equal(tl.isError, undefined, textOf(tl));
  assert.equal(JSON.parse(textOf(tl)).count, 1);

  const created = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_threads_create',
        { prompt: 'MCP 测试', harnesses: ['alpha'], cwd: core.dir },
        { profile },
      ),
    ),
  );
  const tg = await runTool(core, 'icolink_thread_get', { threadId: created.thread.id }, { profile });
  assert.equal(tg.isError, undefined, textOf(tg));
  assert.equal(JSON.parse(textOf(tg)).thread.id, created.thread.id);
  // draft_update / draft_run 别名实际可达（不是 tool_unknown）
  const aliasUpdate = await runTool(
    core,
    'icolink_draft_update',
    { draftId: created.draft.id, baseRevision: 1, title: '别名改名' },
    { profile },
  );
  assert.equal(aliasUpdate.isError, undefined, textOf(aliasUpdate));
  assert.equal(JSON.parse(textOf(aliasUpdate)).draft.title, '别名改名');
  const aliasRunNoConfirm = await runTool(
    core,
    'icolink_draft_run',
    { draftId: created.draft.id, confirm: false },
    { profile },
  );
  assert.equal(aliasRunNoConfirm.isError, true);
  assert.match(textOf(aliasRunNoConfirm), /confirm/);
  assert.doesNotMatch(textOf(aliasRunNoConfirm), /unknown/i);

  const al = await runTool(core, 'icolink_automations_list', {}, { profile });
  assert.equal(al.isError, undefined, textOf(al));
  assert.deepEqual(JSON.parse(textOf(al)).automations, []);

  const il = await runTool(core, 'icolink_inbox_list', {}, { profile });
  assert.equal(il.isError, undefined, textOf(il));

  // 只读客户端不能调用高权限写工具
  const readOnly = profileFor({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  for (const [tool, args] of [
    ['icolink_automations_fire', { automationId: 'trg_aaaaaaaa', confirm: true }],
    ['icolink_inbox_resolve', { itemId: 'decision:run_abcdefgh', action: 'accept', confirm: true }],
    ['icolink_nodes_decide', { runId: 'run_abcdefgh', nodeId: 'n1', decision: 'approve', confirm: true }],
  ]) {
    const denied = await runTool(core, tool, args, { profile: readOnly });
    assert.equal(denied.isError, true, tool);
    assert.match(textOf(denied), /dispatch/);
  }
  // 缺 confirm 拒绝
  for (const [tool, args] of [
    ['icolink_automations_fire', { automationId: 'trg_aaaaaaaa' }],
    ['icolink_inbox_resolve', { itemId: 'decision:run_abcdefgh', action: 'accept' }],
    ['icolink_nodes_decide', { runId: 'run_abcdefgh', nodeId: 'n1', decision: 'approve' }],
    ['icolink_nodes_rerun', { runId: 'run_abcdefgh', nodeId: 'n1' }],
    ['icolink_nodes_reassign', { runId: 'run_abcdefgh', nodeId: 'n1', harnessId: 'beta' }],
    ['icolink_nodes_steer', { runId: 'run_abcdefgh', nodeId: 'n1', text: 'hi' }],
  ]) {
    const noConfirm = await runTool(core, tool, args, { profile });
    assert.equal(noConfirm.isError, true, tool);
    assert.match(textOf(noConfirm), /confirm/);
  }
  void store;
});

// eslint-disable-next-line max-lines-per-function -- 单个端到端用例覆盖多个 MCP 工具的范围/幂等/回归断言
test('MCP Phase4：automations_fire 幂等、inbox_resolve 范围/处置、nodes 工具与项目范围', async (t) => {
  const { core, workflows, store, calls } = makeCore(t);
  const template = workflows.create(
    normalizeTemplate({
      name: 'MCP 自动化模板',
      defaults: { harnesses: ['alpha'] },
      promptTemplate: '执行',
      graph: {
        tasks: [{ id: 'a', kind: 'agent', title: '执行', description: '执行', assignedHarness: 'alpha' }],
      },
    }),
    { harnessIds: ['alpha', 'beta'] },
  ).workflow;
  const baseProfile = profileFor();
  const profile = {
    ...baseProfile,
    workflows: {
      ...baseProfile.workflows,
      read: true,
      run: true,
      allowedIds: [template.id],
      projects: null,
      requireConfirm: false,
    },
  };
  const automation = createAutomation(core, {
    confirm: true,
    name: 'MCP 自动化',
    workflowId: template.id,
    type: 'mcp',
    trigger: { enabled: true, limits: { minIntervalSec: 0, maxRunsPerHour: 10 } },
    enabled: true,
    limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
  });
  const aid = automation.automation.id;
  const fired = await runTool(
    core,
    'icolink_automations_fire',
    { automationId: aid, eventId: 'mcp-evt-0001', confirm: true, manual: true },
    { profile },
  );
  assert.equal(fired.isError, undefined, textOf(fired));
  const fbody = JSON.parse(textOf(fired));
  assert.equal(fbody.ok, true);
  assert.equal(calls.start.length, 1);
  const again = await runTool(
    core,
    'icolink_automations_fire',
    { automationId: aid, eventId: 'mcp-evt-0001', confirm: true, manual: true },
    { profile },
  );
  assert.equal(again.isError, undefined, textOf(again));
  assert.equal(JSON.parse(textOf(again)).reused, true);
  assert.equal(calls.start.length, 1, '同一 eventId 不重复触发');
  // 模式范围：仅允许 relay 的客户端不能触发 lead 自动化
  const modeRestricted = {
    ...profile,
    allow: { ...profile.allow, modes: ['relay'] },
  };
  const modeDenied = await runTool(
    core,
    'icolink_automations_fire',
    { automationId: aid, eventId: 'mcp-evt-0002', confirm: true, manual: true },
    { profile: modeRestricted },
  );
  assert.equal(modeDenied.isError, true, textOf(modeDenied));
  assert.match(textOf(modeDenied), /mode_forbidden|不允许使用协作模式/);
  assert.equal(calls.start.length, 1);

  // 子工作流展开后的执行者同样受限：child 使用 beta，仅允许 alpha 的客户端不能触发
  const child = workflows.create(
    normalizeTemplate({
      name: '子模板 beta',
      defaults: { harnesses: ['beta'] },
      promptTemplate: '子任务',
      graph: {
        tasks: [{ id: 'c1', kind: 'agent', title: '子任务', description: '子任务', assignedHarness: 'beta' }],
      },
    }),
    { harnessIds: ['alpha', 'beta'] },
  ).workflow;
  const parentResult = workflows.create(
    normalizeTemplate({
      name: '父模板',
      defaults: { harnesses: ['alpha'] },
      promptTemplate: '父任务',
      graph: {
        tasks: [
          { id: 's1', kind: 'subflow', title: '调用子模板', description: '调用', templateId: child.id },
          {
            id: 'a1',
            kind: 'agent',
            title: '汇总',
            description: '汇总',
            assignedHarness: 'alpha',
            dependencies: ['s1'],
          },
        ],
      },
    }),
    { harnessIds: ['alpha', 'beta'] },
  );
  assert.equal(parentResult.ok, true, parentResult.error);
  const parent = parentResult.workflow;
  const parentAutomation = createAutomation(core, {
    confirm: true,
    name: '父自动化',
    workflowId: parent.id,
    type: 'mcp',
    trigger: { enabled: true, limits: { minIntervalSec: 0, maxRunsPerHour: 10 } },
    enabled: true,
    limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
  });
  const alphaOnly = {
    ...profile,
    allow: { ...profile.allow, harnesses: ['alpha'] },
    workflows: { ...profile.workflows, allowedIds: [parent.id] },
  };
  const childHarnessDenied = await runTool(
    core,
    'icolink_automations_fire',
    { automationId: parentAutomation.automation.id, eventId: 'mcp-evt-0003', confirm: true, manual: true },
    { profile: alphaOnly },
  );
  assert.equal(childHarnessDenied.isError, true, textOf(childHarnessDenied));
  assert.match(textOf(childHarnessDenied), /harness_forbidden|不允许调用 Harness/);
  assert.equal(calls.start.length, 1);

  // 收件箱：决策闸门由 MCP 处置，要求范围与确认
  const run = store.createRun({
    prompt: '决策',
    mode: 'lead',
    cwd: core.dir,
    harnessIds: ['alpha'],
    projectId: 'prj_aaaaaaaa',
  });
  store.updateRun(run.id, {
    decisionGate: {
      required: true,
      pending: true,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
      timeoutMs: 600000,
    },
  });
  const list = await runTool(core, 'icolink_inbox_list', { projectId: 'prj_aaaaaaaa' }, { profile });
  assert.equal(list.isError, undefined, textOf(list));
  const items = JSON.parse(textOf(list)).items;
  const decision = items.find((i) => i.kind === 'decision' && i.runId === run.id);
  assert.ok(decision);
  // 受限项目客户端拒绝
  const restricted = profileFor({ allow: { harnesses: '*', projects: ['prj_bbbbbbbb'], modes: '*' } });
  const denied = await runTool(
    core,
    'icolink_inbox_resolve',
    { itemId: decision.id, action: 'accept', confirm: true },
    { profile: restricted },
  );
  assert.equal(denied.isError, true, textOf(denied));
  assert.match(textOf(denied), /project_forbidden|不允许访问项目/);
  const resolved = await runTool(
    core,
    'icolink_inbox_resolve',
    { itemId: decision.id, action: 'accept', confirm: true, note: 'ok' },
    { profile },
  );
  assert.equal(resolved.isError, undefined, textOf(resolved));
  assert.equal(calls.decision, 1);
  assert.equal(store.get(run.id).userDecision, null);
  const replay = await runTool(
    core,
    'icolink_inbox_resolve',
    { itemId: decision.id, action: 'accept', confirm: true },
    { profile },
  );
  assert.equal(JSON.parse(textOf(replay)).reused, true);
  assert.equal(calls.decision, 1);

  // 节点工具：审批/重跑/改派/插话，范围校验与分发
  const live = store.createRun({ prompt: '活运行', mode: 'lead', cwd: core.dir, harnessIds: ['alpha'] });
  store.updateRun(live.id, {
    approvals: [
      {
        nodeId: 'ap1',
        when: 'before',
        prompt: '确认',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        timeoutMs: 600000,
        timeoutAction: 'cancel',
      },
    ],
  });
  const decided = await runTool(
    core,
    'icolink_nodes_decide',
    { runId: live.id, nodeId: 'ap1', decision: 'approve', confirm: true, note: '好' },
    { profile },
  );
  assert.equal(decided.isError, undefined, textOf(decided));
  assert.equal(calls.approve.length, 1);
  assert.equal(calls.approve[0].decision, 'approve');
  const rerun = await runTool(
    core,
    'icolink_nodes_rerun',
    { runId: live.id, nodeId: 'n1', confirm: true, note: '重试' },
    { profile },
  );
  assert.equal(rerun.isError, undefined, textOf(rerun));
  assert.equal(calls.rerun.length, 1);
  const reassign = await runTool(
    core,
    'icolink_nodes_reassign',
    { runId: live.id, nodeId: 'n1', harnessId: 'beta', confirm: true },
    { profile },
  );
  assert.equal(reassign.isError, undefined, textOf(reassign));
  assert.equal(calls.reassign[0].harnessId, 'beta');
  // 不允许的 Harness
  const restrictedHarness = profileFor({ allow: { harnesses: ['alpha'], projects: '*', modes: '*' } });
  const badHarness = await runTool(
    core,
    'icolink_nodes_reassign',
    { runId: live.id, nodeId: 'n1', harnessId: 'beta', confirm: true },
    { profile: restrictedHarness },
  );
  assert.equal(badHarness.isError, true);
  assert.match(textOf(badHarness), /harness_forbidden|不允许调用 Harness/);
  const steer = await runTool(
    core,
    'icolink_nodes_steer',
    { runId: live.id, nodeId: 'n1', text: '注意边界', confirm: true },
    { profile },
  );
  assert.equal(steer.isError, undefined, textOf(steer));
  assert.equal(calls.steer.length, 1);
});
