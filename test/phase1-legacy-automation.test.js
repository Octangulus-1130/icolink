import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';
import { readSanitizedRun } from '../src/store/sanitizers.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { createBackup, restoreBackup, verifyBackup } from '../src/backup.js';

function tempDir(t, prefix = 'icolink-p1-legacy-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function templateSample(overrides = {}) {
  return normalizeTemplate({
    name: '简单模板',
    description: 'legacy workflow run',
    defaults: {
      harnesses: ['workbuddy'],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 0,
      budget: null,
    },
    promptTemplate: '执行模板任务',
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '执行', description: '执行模板任务', assignedHarness: 'workbuddy' },
      ],
    },
    ...overrides,
  });
}

function makeCore(t, dir, { withDrafts = true } = {}) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const started = [];
  const audits = [];
  const core = {
    store,
    workflows,
    triggers,
    audit: { append: (r) => audits.push(r) },
    config: {
      settings: {
        workspaceRoots: [dir, fs.realpathSync.native(os.tmpdir())],
        budget: { policy: 'stop', limits: {} },
      },
      mergeHarnesses: () => ['workbuddy', 'dsh'].map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => ['workbuddy', 'dsh'].map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => ({ id, name: id, detected: ['workbuddy', 'dsh'].includes(id) }),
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
            workspace: input.workspace,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['workbuddy'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            continuedFrom: input.thread?.previousRunId,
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
  if (withDrafts) {
    core.drafts = new DraftStore(path.join(dir, 'drafts.json'));
    core.drafts.load();
    core.threads = new ThreadStore(path.join(dir, 'threads.json'));
    core.threads.load();
  }
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return { core, store, workflows, triggers, started, audits, dir };
}

async function boot(t, core) {
  const token = 'p1-legacy-token';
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
  return { base, token, headers, req };
}

test('旧数据兼容：旧 run 读取补默认字段，不重写旧文件；GET /api/threads/:id 旧线程合并', async (t) => {
  const dir = tempDir(t);
  const { core, store } = makeCore(t, dir);
  const old = store.createRun({
    prompt: '旧广播运行',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy', 'dsh'],
    synthesize: true,
  });
  const step = store.addStep(old.id, { harnessId: 'workbuddy', name: 'WorkBuddy', label: '回答' });
  store.appendOutput(old.id, step.id, '旧回答');
  store.finishRun(old.id, 'COMPLETED', '', 'ok');
  store.persist();
  const runFile = store.storage.runPath(old.id);
  const raw = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  // 模拟旧版本落盘记录：没有 Phase 1 新增字段。
  for (const key of [
    'draftId',
    'draftRevision',
    'confirmedBy',
    'confirmedAt',
    'confirmedHash',
    'graphVersion',
    'origin',
  ]) {
    delete raw[key];
  }
  fs.writeFileSync(runFile, JSON.stringify(raw, null, 2));
  const beforeRaw = fs.readFileSync(runFile, 'utf8');
  assert.equal('draftId' in raw, false, '旧记录本来就没有新字段');
  const sanitized = readSanitizedRun(new Store(store.file), old.id);
  const pub = publicRun(sanitized);
  assert.equal(pub.draftId, null);
  assert.equal(pub.draftRevision, null);
  assert.equal(pub.confirmedBy, null);
  assert.equal(pub.confirmedAt, null);
  assert.equal(pub.confirmedHash, null);
  assert.equal(pub.graphVersion, null);
  assert.deepEqual(pub.origin, { kind: 'user' });
  assert.equal(fs.readFileSync(runFile, 'utf8'), beforeRaw, '读取旧记录不得重写文件');
  // 旧 workflows.json / triggers.json 存在时不主动重写
  fs.writeFileSync(path.join(dir, 'workflows.json'), JSON.stringify({ version: 1, workflows: [] }));
  fs.writeFileSync(path.join(dir, 'triggers.json'), JSON.stringify({ version: 1, triggers: [] }));
  const wfBefore = fs.readFileSync(path.join(dir, 'workflows.json'), 'utf8');
  const trBefore = fs.readFileSync(path.join(dir, 'triggers.json'), 'utf8');
  const ctx = await boot(t, core);
  const res = await ctx.req('GET', `/api/threads/${old.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.threadId, old.id);
  assert.equal(res.body.draft, null);
  assert.equal(res.body.thread ?? null, null);
  assert.equal(res.body.turns.length, 1);
  assert.equal(res.body.turns[0].runId, old.id);
  assert.equal(res.body.graphView.mode, 'broadcast');
  assert.equal(fs.readFileSync(path.join(dir, 'workflows.json'), 'utf8'), wfBefore);
  assert.equal(fs.readFileSync(path.join(dir, 'triggers.json'), 'utf8'), trBefore);
});

test('旧 API 工作流：/run 与 /trial 无 confirm 返回 202 草稿；confirm 运行并带模板溯源', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, started } = makeCore(t, dir);
  const created = workflows.create(templateSample(), { harnessIds: ['workbuddy', 'dsh'] });
  assert.equal(created.ok, true);
  const template = created.workflow;
  const ctx = await boot(t, core);
  const planned = await ctx.req('POST', `/api/workflows/${template.id}/run`, { params: {} });
  assert.equal(planned.status, 202, JSON.stringify(planned.body));
  assert.equal(planned.headers.get('x-icolink-deprecated'), 'legacy-workflow-run');
  assert.equal(planned.body.planned, true);
  assert.equal(planned.body.run, null);
  assert.match(planned.body.draft.id, /^drf_/);
  assert.equal(started.length, 0);
  const trialPlanned = await ctx.req('POST', `/api/workflows/${template.id}/trial`, { params: {} });
  assert.equal(trialPlanned.status, 202);
  assert.equal(started.length, 0);

  const ran = await ctx.req('POST', `/api/workflows/${template.id}/run`, { params: {}, confirm: true });
  assert.equal(ran.status, 201, JSON.stringify(ran.body));
  assert.equal(ran.headers.get('x-icolink-deprecated'), 'legacy-workflow-run');
  assert.equal(started.length, 1);
  assert.equal(started[0].input.workflowId, template.id);
  assert.equal(started[0].input.workflowVersion, 1);
  assert.match(started[0].input.workflowFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(started[0].input.workflowSnapshot.name, template.name);
  assert.equal(ran.body.run.workflowId, template.id);
  assert.ok(ran.body.run.draftId);

  const trial = await ctx.req('POST', `/api/workflows/${template.id}/trial`, { params: {}, confirm: true });
  assert.equal(trial.status, 201, JSON.stringify(trial.body));
  assert.equal(trial.body.trial, true);
  assert.equal(trial.body.run.kind, 'trial');
  assert.equal(started.length, 2);
  assert.equal(started[1].input.kind, 'trial');
});

test('自动化预授权：save-automation 绑定版本/fullAccess 强制 false；触发运行 origin=automation；模板变更需重新授权', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, started, audits } = makeCore(t, dir);
  const created = workflows.create(templateSample(), { harnessIds: ['workbuddy', 'dsh'] });
  const template = created.workflow;
  const ctx = await boot(t, core);

  const threadRes = await ctx.req('POST', '/api/threads', {
    prompt: '每日巡检',
    templateId: template.id,
    cwd: dir,
  });
  assert.equal(threadRes.status, 201, JSON.stringify(threadRes.body));
  const draftId = threadRes.body.draft.id;

  const noConfirm = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    name: '巡检自动化',
    trigger: { type: 'manual', enabled: true },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, 'confirm_required');

  const full = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '巡检自动化',
    fullAccess: true,
    trigger: { type: 'manual', enabled: true },
  });
  assert.equal(full.status, 409);
  assert.equal(full.body.code, 'automation_full_access_forbidden');

  const fileType = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    confirm: true,
    name: '巡检自动化',
    trigger: { type: 'file', enabled: true },
  });
  assert.equal(fileType.status, 400);
  assert.equal(fileType.body.code, 'trigger_type_phase_gated');

  const ok = await ctx.req('POST', `/api/drafts/${draftId}/save-automation`, {
    baseRevision: 1,
    name: '巡检自动化',
    confirm: true,
    trigger: { type: 'manual', enabled: true, limits: { minIntervalSec: 0, maxRunsPerHour: 10 } },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.automation.authorizedBy, 'local-user');
  assert.equal(ok.body.workflow.version, 1);
  const automationId = ok.body.automation.id;
  const stored = triggers.get(automationId);
  assert.equal(stored.workflowVersion, 1);
  assert.match(stored.workflowFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(stored.permissions.fullAccess, false);
  assert.equal(stored.authorizedBy, 'local-user');
  assert.ok(audits.some((a) => a.event === 'automation.authorized'));

  const fired = await core.triggerManager.fire(automationId, { manual: true, reason: '手动触发' });
  assert.equal(fired.skipped, undefined, JSON.stringify(fired));
  assert.equal(started.length, 1);
  assert.equal(started[0].input.origin.kind, 'automation');
  assert.equal(started[0].input.origin.automationId, automationId);
  assert.equal(started[0].input.origin.triggerType, 'manual');
  assert.ok(audits.some((a) => a.event === 'automation.fired'));
  const firedRun = core.store.get(fired.run.id);
  assert.equal(firedRun.origin.kind, 'automation');
  assert.equal(firedRun.automation.id, automationId);

  const automationWorkflowId = ok.body.workflow.id;
  // 修改自动化绑定的模板生成新版本：旧自动化绑定旧版本，默认不自动跟随，需要重新授权。
  const updated = workflows.update(
    automationWorkflowId,
    { description: 'v2 修改' },
    { harnessIds: ['workbuddy', 'dsh'] },
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.workflow.version, 2);
  const staleFire = await core.triggerManager.fire(automationId, { manual: true, reason: '手动触发' });
  assert.equal(staleFire.skipped, true, JSON.stringify(staleFire));
  assert.equal(staleFire.code, 'automation_reauthorization_required', JSON.stringify(staleFire));
  assert.equal(started.length, 1, '版本不一致不允许触发');
  // 重新授权（PATCH workflowVersion）后可触发
  const patched = triggers.update(
    automationId,
    { workflowVersion: 2, workflowFingerprint: updated.workflow.fingerprint || '' },
    {
      workflow: updated.workflow,
      harnessIds: ['workbuddy', 'dsh'],
      validate: () => ({ ok: true, problems: [] }),
    },
  );
  assert.equal(patched.ok, true);
  const refired = await core.triggerManager.fire(automationId, { manual: true, reason: '手动触发' });
  assert.equal(refired.skipped, undefined, JSON.stringify(refired));
  assert.equal(started.length, 2);
});

test('备份/恢复包含 drafts.json / threads.json / drafts/history；恢复后草稿可读', async (t) => {
  const dataDir = tempDir(t, 'icolink-p1-backup-data-');
  const outDir = path.join(tempDir(t, 'icolink-p1-backup-out-'), 'out');
  const restoreDir = path.join(tempDir(t, 'icolink-p1-backup-restore-'), 'fresh');
  const drafts = new DraftStore(path.join(dataDir, 'drafts.json'));
  drafts.load();
  const draft = drafts.create({
    graph: { tasks: [{ id: 'a', kind: 'agent', title: 'A', description: '做 A' }] },
  });
  drafts.writeHistory(draft, {
    at: new Date().toISOString(),
    source: 'planner',
    summary: '初始',
    hash: 'a'.repeat(64),
  });
  const threads = new ThreadStore(path.join(dataDir, 'threads.json'));
  threads.load();
  const thread = threads.create({ title: '会话', turns: [] });
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{"version":1}');
  fs.writeFileSync(path.join(dataDir, 'sessions.json'), '{"runs":[]}');

  const { manifest } = await createBackup({ dataDir, outDir, version: '2.5.0' });
  const paths = manifest.files.map((item) => item.path);
  assert.ok(paths.includes('drafts.json'));
  assert.ok(paths.includes('threads.json'));
  assert.ok(paths.some((p) => p.startsWith(`drafts/history/${draft.id}/r1.json`)));
  const checked = await verifyBackup(outDir);
  assert.equal(checked.ok, true);
  const restored = await restoreBackup({ backupDir: outDir, dataDir: restoreDir });
  assert.equal(restored.restored >= 5, true);
  const reloaded = new DraftStore(path.join(restoreDir, 'drafts.json'));
  const loaded = reloaded.load();
  assert.equal(loaded.drafts.length, 1);
  assert.equal(loaded.drafts[0].id, draft.id);
  assert.equal(reloaded.readHistory(draft.id, 1).draft.graph.tasks[0].id, 'a');
  const restoredThreads = new ThreadStore(path.join(restoreDir, 'threads.json'));
  assert.equal(restoredThreads.load().threads[0].id, thread.id);
  await fsp.rm(outDir, { recursive: true, force: true });
});
