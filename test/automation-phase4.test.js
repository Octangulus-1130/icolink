import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { validateDraftGraph } from '../src/drafts/validate.js';

function tempDir(t, prefix = 'icolink-p4-auto-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function templateSample(overrides = {}) {
  return normalizeTemplate({
    name: '自动化模板',
    description: 'phase4 automation',
    defaults: { harnesses: ['alpha'], mode: 'lead', timeoutSec: 0, budget: null },
    promptTemplate: '执行 {{event.name}}',
    graph: {
      tasks: [{ id: 'a', kind: 'agent', title: '执行', description: '执行任务', assignedHarness: 'alpha' }],
    },
    ...overrides,
  });
}

function makeCore(t, dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  triggers.load();
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const started = [];
  const audits = [];
  const core = {
    store,
    workflows,
    triggers,
    drafts,
    threads,
    audit: { append: (r) => audits.push(r) },
    // 确定性沙箱探测：默认无机制；测试需要时覆盖 core.sandboxProbe。
    sandboxProbe: () => ({ best: '', mechanisms: [], note: 'test: no sandbox' }),
    config: {
      settings: {
        workspaceRoots: [dir, fs.realpathSync.native(os.tmpdir())],
        budget: { policy: 'stop', limits: { maxTokens: 5000, maxDurationMs: 600000 } },
        sandbox: { mode: 'off', allowNetwork: true },
      },
      mergeHarnesses: () => ['alpha', 'beta'].map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => ['alpha', 'beta'].map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => ({ id, name: id, detected: ['alpha', 'beta'].includes(id) }),
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        started.push({ input, options });
        const run = store.createRun(
          {
            prompt: input.prompt,
            kind: input.kind === 'trial' ? 'trial' : 'run',
            mode: input.mode || 'lead',
            cwd: input.cwd,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['alpha'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            graph: input.graph,
            design: input.design,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            graphVersion: input.graphVersion,
            origin: input.origin,
            automation: input.automation,
            workflowId: input.workflowId,
            workflowName: input.workflowName,
            workflowVersion: input.workflowVersion,
            workflowFingerprint: input.workflowFingerprint,
            workflowSnapshot: input.workflowSnapshot,
          },
          { id: options.runId || options.id },
        );
        return run;
      },
      cancel: (id) => {
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers, sandboxProbe: core.sandboxProbe });
  return { core, store, workflows, triggers, drafts, threads, started, audits };
}

async function boot(t, core, token = 'p4-auto-token') {
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, body: json };
  };
  return { base, req, headers };
}

test('trigger 节点 Phase4：支持 schedule/file/webhook/runComplete/mcp，仍拒绝 secret 与 github 门控', () => {
  const baseTask = { id: 'a', kind: 'agent', title: '执行', description: '做', assignedHarness: 'alpha' };
  for (const trigger of [
    {
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 300 },
      limits: { minIntervalSec: 60, maxRunsPerHour: 6 },
    },
    { type: 'file', enabled: true, files: { paths: ['a.txt'], debounceSec: 10, recursive: true } },
    { type: 'webhook', enabled: true },
    {
      type: 'runComplete',
      enabled: true,
      runComplete: { target: { automationId: 'trg_aaaaaaaa' }, onStates: ['COMPLETED'] },
    },
    { type: 'mcp', enabled: true },
    { type: 'manual', enabled: true, params: { name: 'x' }, permissions: { sandboxMode: 'required' } },
  ]) {
    const draft = normalizeDraft({
      id: newDraftId(),
      threadId: newThreadId(),
      turnId: newTurnId(),
      turn: 1,
      title: 't',
      prompt: 'p',
      graph: {
        tasks: [
          { id: 'trg', kind: 'trigger', title: '触发器', trigger, dependencies: [] },
          { ...baseTask, dependencies: ['trg'] },
        ],
      },
      defaults: { harnesses: ['alpha'] },
    });
    const check = validateDraftGraph(draft.graph.tasks, { harnessIds: ['alpha'] });
    assert.equal(check.ok, true, `${trigger.type}: ${JSON.stringify(check.problems)}`);
  }
  const secretTasks = [
    { id: 'trg', kind: 'trigger', trigger: { type: 'webhook', secret: 'x' } },
    { ...baseTask, dependencies: ['trg'] },
  ];
  const secretDraft = normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: 't',
    prompt: 'p',
    graph: { tasks: secretTasks },
    defaults: { harnesses: ['alpha'] },
  });
  const secretCheck = validateDraftGraph(secretDraft.graph.tasks, {
    harnessIds: ['alpha'],
    rawTasks: secretTasks,
  });
  assert.equal(secretCheck.ok, false);
  assert.ok(secretCheck.problems.some((p) => p.code === 'draft_invalid'));
  const githubDraft = normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: 't',
    prompt: 'p',
    graph: {
      tasks: [
        {
          id: 'trg',
          kind: 'trigger',
          title: '触发器',
          trigger: { type: 'github', enabled: true },
          dependencies: [],
        },
        { ...baseTask, dependencies: ['trg'] },
      ],
    },
    defaults: { harnesses: ['alpha'] },
  });
  assert.equal(
    validateDraftGraph(githubDraft.graph.tasks, { harnessIds: ['alpha'] }).code,
    'trigger_type_phase_gated',
  );
});

test('save-automation 合并预算/收件箱策略：不因请求体空 limits 丢弃节点与草稿默认预算', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers } = makeCore(t, dir);
  const template = workflows.create(templateSample(), { harnessIds: ['alpha'] });
  assert.equal(template.ok, true, JSON.stringify(template.error || template));
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '合并预算',
    templateId: template.workflow.id,
    cwd: dir,
  });
  assert.equal(threadRes.status, 201, JSON.stringify(threadRes.body));
  const draftId = threadRes.body.draft.id;
  const draft = core.drafts.get(draftId);
  draft.defaults = {
    ...(draft.defaults || {}),
    budget: { policy: 'degrade', limits: { maxDurationMs: 600000 } },
  };
  draft.graph = {
    ...(draft.graph || {}),
    tasks: [
      {
        id: 'trg',
        kind: 'trigger',
        title: '入口',
        trigger: {
          type: 'manual',
          enabled: false,
          budget: { policy: 'ask', limits: { maxTokens: 3000 } },
          inboxPolicy: { onApprovalTimeout: 'cancel', notifyOnFailure: true, approvalTimeoutMs: 120000 },
        },
        dependencies: [],
      },
      ...(draft.graph?.tasks || []).map((node) => ({
        ...node,
        dependencies:
          Array.isArray(node.dependencies) && node.dependencies.length ? node.dependencies : ['trg'],
      })),
    ],
  };
  core.drafts.put(draft);
  core.drafts.save();
  const saved = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '合并预算自动化',
    trigger: { type: 'manual', enabled: true, schedule: { everySec: 300 } },
    budget: { policy: 'stop', limits: {} },
    inboxPolicy: { onApprovalTimeout: 'complete', notifyOnFailure: true },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const stored = triggers.get(saved.body.automation.id);
  assert.equal(stored.budget.policy, 'stop');
  assert.equal(stored.budget.limits.maxDurationMs, 600000, '草稿默认预算不能丢');
  assert.equal(stored.budget.limits.maxTokens, 3000, '节点预算不能丢');
  assert.equal(stored.inboxPolicy.onApprovalTimeout, 'complete');
  assert.equal(stored.inboxPolicy.approvalTimeoutMs, 120000, '节点审批超时策略不能丢');
});

test('save-automation Phase4：非 manual 触发器+沙箱/预算策略保存；fullAccess 拒绝；版本 pin 重新授权', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, started, audits } = makeCore(t, dir);
  const template = workflows.create(templateSample(), { harnessIds: ['alpha', 'beta'] }).workflow;
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '定时巡检',
    templateId: template.id,
    cwd: dir,
  });
  assert.equal(threadRes.status, 201, JSON.stringify(threadRes.body));
  const draftId = threadRes.body.draft.id;

  const full = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '越权',
    fullAccess: true,
    trigger: { type: 'schedule', enabled: true, schedule: { everySec: 300 } },
  });
  assert.equal(full.status, 409);
  assert.equal(full.body.code, 'automation_full_access_forbidden');
  assert.equal(
    audits.some(
      (a) =>
        a.type === 'automation' &&
        a.event === 'automation.rejected' &&
        a.outcome === 'failed' &&
        a.detail?.code === 'automation_full_access_forbidden',
    ),
    true,
    '自动化拒绝完全访问也写失败审计',
  );

  const badSandbox = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '坏沙箱',
    trigger: { type: 'schedule', enabled: true, schedule: { everySec: 300 } },
    permissions: { sandboxMode: 'yolo' },
  });
  assert.equal(badSandbox.status, 400);
  assert.equal(badSandbox.body.code, 'automation_sandbox_invalid');

  const ok = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '定时巡检',
    trigger: {
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 300 },
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
    permissions: { sandboxMode: 'prefer' },
    budget: { policy: 'continue', limits: { maxTokens: 999999, maxDurationMs: 999999999 } },
    inboxPolicy: { notifyOnFailure: true, onApprovalTimeout: 'cancel' },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const id = ok.body.automation.id;
  const stored = triggers.get(id);
  assert.equal(stored.type, 'schedule');
  assert.equal(stored.schedule.everySec, 300);
  assert.equal(stored.permissions.fullAccess, false);
  assert.equal(stored.permissions.sandboxMode, 'prefer');
  assert.equal(stored.workflowVersion, 1);
  assert.ok(stored.workflowFingerprint);
  // 预算夹紧到全局上限（maxTokens 5000 / maxDurationMs 600000）
  assert.equal(stored.budget.limits.maxTokens, 5000);
  assert.equal(stored.budget.limits.maxDurationMs, 600000);
  assert.ok(audits.some((a) => a.event === 'automation.authorized'));

  // 模板新版本默认不自动跟随，需要重新授权
  const updated = workflows.update(
    ok.body.workflow.id,
    { description: 'v2' },
    { harnessIds: ['alpha', 'beta'] },
  );
  assert.equal(updated.workflow.version, 2);
  const staleFire = await core.triggerManager.fire(id, { manual: true, reason: '手动' });
  assert.equal(staleFire.skipped, true);
  assert.equal(staleFire.code, 'automation_reauthorization_required');
  assert.equal(started.length, 0);

  // /api/automations 列表/暂停/恢复/立即运行/历史
  const list = await ctx.req('GET', '/api/automations');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const item = list.body.automations.find((a) => a.id === id);
  assert.ok(item);
  assert.equal(item.kind, 'automation');
  assert.ok(item.status.nextRunAt, 'schedule 有 nextRunAt');
  const paused = await ctx.req('POST', `/api/automations/${id}/pause`, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(triggers.get(id).enabled, false);
  const resumeNoConfirm = await ctx.req('POST', `/api/automations/${id}/resume`, {});
  assert.equal(resumeNoConfirm.status, 400);
  const resumed = await ctx.req('POST', `/api/automations/${id}/resume`, { confirm: true });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(triggers.get(id).enabled, true);
  // resume 重新绑定最新模板版本
  assert.equal(triggers.get(id).workflowVersion, 2);

  const fired = await ctx.req('POST', `/api/automations/${id}/run`, { manual: true });
  assert.equal(fired.status, 201, JSON.stringify(fired.body));
  assert.equal(started.length, 1);
  assert.equal(started[0].input.origin.kind, 'automation');
  assert.equal(started[0].input.origin.triggerType, 'schedule');
  const run = core.store.get(fired.body.run.id);
  assert.equal(run.origin.kind, 'automation');
  assert.match(run.threadId, /^thr_/);
  assert.ok(run.draftId);
  assert.ok(core.threads.get(run.threadId), '触发运行生成普通 Thread');
  const afterFire = triggers.get(id);
  assert.equal(afterFire.stats.lastThreadId, run.threadId);
  assert.ok(afterFire.stats.threadIds.includes(run.threadId));
  const history = await ctx.req('GET', `/api/automations/${id}/history`);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.ok(history.body.threadIds.includes(run.threadId));
  assert.ok(history.body.runs.some((r) => r.runId === run.id));

  // 旧 /api/triggers 别名保持兼容
  const legacy = await ctx.req('GET', '/api/triggers');
  assert.equal(legacy.status, 200);
  assert.ok(Array.isArray(legacy.body.triggers));
  assert.equal(legacy.headers.get('x-icolink-deprecated'), 'legacy-triggers');
});

test('sandbox required 无机制 fail-closed 跳过并记录，不启动运行；manual 触发也受预算/限频/权限约束', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, started } = makeCore(t, dir);
  const template = workflows.create(templateSample(), { harnessIds: ['alpha', 'beta'] }).workflow;
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '隔离运行',
    templateId: template.id,
    cwd: dir,
  });
  const draftId = threadRes.body.draft.id;
  const saved = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '必须隔离',
    trigger: { type: 'manual', enabled: true, limits: { minIntervalSec: 0, maxRunsPerHour: 2 } },
    permissions: { sandboxMode: 'required' },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const id = saved.body.automation.id;
  const skipped = await core.triggerManager.fire(id, { manual: true, reason: '手动' });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.code, 'automation_sandbox_unavailable');
  assert.equal(started.length, 0);
  assert.equal(triggers.get(id).stats.lastSkipCode, 'automation_sandbox_unavailable');
  // 机制存在时允许运行
  core.sandboxProbe = () => ({
    best: 'bwrap',
    mechanisms: [{ id: 'bwrap', path: '/bin/bwrap' }],
    levels: ['filesystem'],
  });
  core.triggerManager = new TriggerManager({ core, store: triggers, sandboxProbe: core.sandboxProbe });
  const ok = await core.triggerManager.fire(id, { manual: true, reason: '手动' });
  assert.equal(ok.skipped, undefined, JSON.stringify(ok));
  assert.equal(started.length, 1);
});

test('触发事件变量白名单替换与注入防护：只替换白名单 key、值去控制字符/花括号/限长', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, started } = makeCore(t, dir);
  const template = workflows.create(
    templateSample({ promptTemplate: '处理 {{trigger.name}} 事件 {{event.name}} {{unknown.x}}' }),
    { harnessIds: ['alpha', 'beta'] },
  ).workflow;
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '变量测试',
    templateId: template.id,
    cwd: dir,
  });
  const saved = await ctx.req('POST', `/api/drafts/${threadRes.body.draft.id}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '巡检\n注入{{x}}',
    trigger: { type: 'manual', enabled: true, limits: { minIntervalSec: 0, maxRunsPerHour: 10 } },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const fired = await core.triggerManager.fire(saved.body.automation.id, {
    manual: true,
    reasonParams: { relative: 'sub/报告.txt' },
  });
  assert.equal(fired.skipped, undefined, JSON.stringify(fired));
  const prompt = started[0].input.prompt;
  assert.ok(prompt.includes('巡检 注入x'), prompt);
  assert.ok(prompt.includes('报告.txt'), prompt);
  assert.ok(prompt.includes('{{unknown.x}}'), '未知占位符保留原样不执行');
  assert.equal(prompt.includes('\n'), false, '控制字符/换行折叠');
});

test('runComplete 触发：终态触发、同上游 run 去重、防环深度≤3、限频、审计', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, store, started, audits } = makeCore(t, dir);
  const template = workflows.create(templateSample(), { harnessIds: ['alpha', 'beta'] }).workflow;
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '联动',
    templateId: template.id,
    cwd: dir,
  });
  const draftId = threadRes.body.draft.id;
  // 自触发自动化：runComplete 目标指向自己，靠深度与去重防环。
  const saved = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '完成后联动',
    trigger: {
      type: 'runComplete',
      enabled: true,
      runComplete: { target: {}, onStates: ['COMPLETED'] },
      limits: { minIntervalSec: 0, maxRunsPerHour: 20 },
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const id = saved.body.automation.id;
  core.triggerManager.start();
  t.after(() => core.triggerManager.stop());

  // 上游普通运行完成 → 触发一次
  const upstream = store.createRun({
    prompt: '上游',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['alpha'],
    projectId: '',
  });
  store.finishRun(upstream.id, 'COMPLETED', '', 'ok');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started.length, 1, 'runComplete 应触发一次');
  const firedRuns = store
    .list(10)
    .map((r) => store.get(r.id))
    .filter((r) => r && r.origin?.kind === 'automation');
  assert.equal(firedRuns.length, 1);
  const firedRun = firedRuns[0];
  assert.equal(firedRun.origin.triggerType, 'runComplete');
  assert.equal(firedRun.origin.automationId, id);
  assert.ok(audits.some((a) => a.event === 'automation.fired'));

  // 完成链上每个自动化运行：最多 3 层，再多一层被深度上限挡住
  for (let hop = 0; hop < 5; hop += 1) {
    const activeAuto = store
      .list(20)
      .map((r) => store.get(r.id))
      .find(
        (r) =>
          r &&
          r.origin?.kind === 'automation' &&
          !['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(r.state),
      );
    if (!activeAuto) break;
    store.finishRun(activeAuto.id, 'COMPLETED', '', 'ok');
    await new Promise((r) => setTimeout(r, 40));
  }
  const chain = store
    .list(20)
    .map((r) => store.get(r.id))
    .filter((r) => r && r.origin?.kind === 'automation');
  assert.equal(chain.length, 3, `最多 3 层自动链，实际 ${chain.length}`);
  const skipped = triggers.get(id).stats.lastSkipCode;
  assert.equal(skipped, 'automation_chain_depth');
  // 已完成的运行再次 finish 不会再次触发同一上游
  const countBefore = chain.length;
  store.finishRun(upstream.id, 'COMPLETED', '', 'ok');
  await new Promise((r) => setTimeout(r, 30));
  const after = store
    .list(20)
    .map((r) => store.get(r.id))
    .filter((r) => r && r.origin?.kind === 'automation');
  assert.equal(after.length, countBefore);
});

test('文件触发事件去重只在内存窗口内，不写入持久 eventKeys（重启后仍能再次触发）', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, started } = makeCore(t, dir);
  const template = workflows.create(templateSample(), { harnessIds: ['alpha', 'beta'] }).workflow;
  const ctx = await boot(t, core);
  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '文件监听',
    templateId: template.id,
    cwd: dir,
  });
  const saved = await ctx.req('POST', `/api/drafts/${threadRes.body.draft.id}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '文件变化',
    trigger: {
      type: 'file',
      enabled: true,
      files: { paths: ['a.txt'], debounceSec: 30, recursive: true },
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const id = saved.body.automation.id;
  const first = await core.triggerManager.fire(id, {
    reason: '文件变化',
    reasonCode: 'trigger_reason_file',
    eventKey: `file:${id}:${dir}:a.txt`,
    dedupeSec: 1,
    reasonParams: { path: dir, relative: 'a.txt' },
  });
  assert.equal(first.skipped, undefined, JSON.stringify(first));
  assert.equal(started.length, 1);
  assert.equal((triggers.get(id).stats.eventKeys || []).includes(`file:${id}:${dir}:a.txt`), false);
  // 模拟进程重启：新 manager 内存去重表为空，同一文件事件应能再次触发
  core.triggerManager = new TriggerManager({ core, store: triggers, sandboxProbe: core.sandboxProbe });
  const second = await core.triggerManager.fire(id, {
    reason: '文件变化',
    reasonCode: 'trigger_reason_file',
    eventKey: `file:${id}:${dir}:a.txt`,
    dedupeSec: 1,
    reasonParams: { path: dir, relative: 'a.txt' },
  });
  assert.equal(second.skipped, undefined, JSON.stringify(second));
  assert.equal(started.length, 2);
});
