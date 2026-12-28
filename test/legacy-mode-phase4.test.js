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

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-p4-legacy-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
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
    sandboxProbe: () => ({ best: '', mechanisms: [], note: 'no sandbox' }),
    config: {
      settings: {
        workspaceRoots: [dir, fs.realpathSync.native(os.tmpdir())],
        budget: { policy: 'stop', limits: {} },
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
        started.push({ input, options });
        return store.createRun(
          {
            prompt: input.prompt,
            kind: input.kind === 'trial' ? 'trial' : 'run',
            mode: input.mode || 'lead',
            cwd: input.cwd,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['alpha'],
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

async function boot(t, core, token = 'p4-legacy-token') {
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

test('旧四模式外部入口退场：mode 仅作兼容映射到内置普通模块草稿，未 confirm 不运行', async (t) => {
  const dir = tempDir(t);
  const { core, started } = makeCore(t, dir);
  const ctx = await boot(t, core);
  for (const mode of ['broadcast', 'relay', 'roundtable', 'discuss', 'lead']) {
    const planned = await ctx.req('POST', '/api/run', {
      prompt: `兼容模式 ${mode} 任务`,
      harnessIds: ['alpha', 'beta'],
      mode,
      cwd: dir,
    });
    assert.equal(planned.status, 202, `${mode}: ${JSON.stringify(planned.body)}`);
    assert.equal(planned.headers.get('x-icolink-deprecated'), 'legacy-run-api');
    assert.equal(planned.body.planned, true);
    assert.equal(planned.body.run, null);
    assert.match(planned.body.draft.id, /^drf_/);
    assert.ok(planned.body.draft.graph.tasks.length >= 1, mode);
    assert.equal(started.length, 0, `${mode} 未确认不得启动`);
  }
  const confirmed = await ctx.req('POST', '/api/run', {
    prompt: '确认后运行',
    harnessIds: ['alpha', 'beta'],
    mode: 'broadcast',
    cwd: dir,
    confirm: true,
  });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(started.length, 1);
  assert.equal(confirmed.body.run.draftId, confirmed.body.draft.id);
  // 旧 /api/runs/:id/turns 同样走确认门
  const runId = confirmed.body.run.id;
  const nextPlanned = await ctx.req('POST', `/api/runs/${runId}/turns`, { prompt: '追问', mode: 'relay' });
  assert.equal(nextPlanned.status, 202, JSON.stringify(nextPlanned.body));
  assert.equal(nextPlanned.headers.get('x-icolink-deprecated'), 'legacy-run-api');
  assert.equal(started.length, 1);
});

test('旧 triggers.json v1 数据兼容映射：列表可读、旧授权缺失拒绝触发、旧接口带 deprecated 头', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers, started } = makeCore(t, dir);
  const template = workflows.create(
    normalizeTemplate({
      name: '旧模板',
      defaults: { harnesses: ['alpha'] },
      promptTemplate: '执行',
      graph: {
        tasks: [{ id: 'a', kind: 'agent', title: '执行', description: '执行', assignedHarness: 'alpha' }],
      },
    }),
    { harnessIds: ['alpha', 'beta'] },
  ).workflow;
  // 模拟旧版本落盘的 v1 触发器记录（无 Phase 4 字段）
  const legacyRecord = {
    id: 'trg_legacy0001',
    name: '旧触发器',
    workflowId: template.id,
    type: 'manual',
    enabled: true,
    params: { a: '1' },
    schedule: { everySec: 900 },
    files: { paths: [], debounceSec: 30, recursive: true },
    limits: { minIntervalSec: 60, maxRunsPerHour: 6 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    stats: { lastRunAt: '', lastRunId: '', runs: [], failures: [], runTimes: [] },
  };
  fs.writeFileSync(path.join(dir, 'triggers.json'), JSON.stringify({ version: 1, triggers: [legacyRecord] }));
  triggers.load();
  const ctx = await boot(t, core);

  const list = await ctx.req('GET', '/api/automations');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const item = list.body.automations.find((a) => a.id === legacyRecord.id);
  assert.ok(item, '旧记录应映射到自动化列表');
  assert.equal(item.kind, 'automation');
  assert.equal(item.permissions.fullAccess, false);
  assert.equal(item.permissions.sandboxMode, 'inherit');
  assert.equal(item.graphPin, 'pinned');
  assert.equal(item.enabled, true);
  const legacyList = await ctx.req('GET', '/api/triggers');
  assert.equal(legacyList.headers.get('x-icolink-deprecated'), 'legacy-triggers');
  assert.ok(legacyList.body.triggers.some((a) => a.id === legacyRecord.id));

  // 旧记录没有授权版本绑定：触发必须被拒（不静默按 latest 跑）
  const fired = await ctx.req('POST', `/api/automations/${legacyRecord.id}/run`, { manual: true });
  assert.equal(fired.status, 409, JSON.stringify(fired.body));
  assert.match(fired.body.code || '', /automation_reauthorization_required/);
  assert.equal(started.length, 0);

  // 重新授权（PATCH confirm:true）后恢复可读可用
  const reauth = await ctx.req('PATCH', `/api/automations/${legacyRecord.id}`, {
    confirm: true,
    name: '旧触发器（重新授权）',
  });
  assert.equal(reauth.status, 200, JSON.stringify(reauth.body));
  assert.equal(reauth.body.automation.workflowVersion, 1);
  const okFire = await ctx.req('POST', `/api/automations/${legacyRecord.id}/run`, { manual: true });
  assert.equal(okFire.status, 201, JSON.stringify(okFire.body));
  assert.equal(started.length, 1);
  assert.equal(started[0].input.origin.kind, 'automation');
});

test('旧触发器 webhook/口令与限频兼容：旧路径仍要求口令、触发受限频', async (t) => {
  const dir = tempDir(t);
  const { core, workflows, triggers } = makeCore(t, dir);
  const template = workflows.create(
    normalizeTemplate({
      name: 'webhook 模板',
      defaults: { harnesses: ['alpha'] },
      promptTemplate: '执行',
      graph: {
        tasks: [{ id: 'a', kind: 'agent', title: '执行', description: '执行', assignedHarness: 'alpha' }],
      },
    }),
    { harnessIds: ['alpha', 'beta'] },
  ).workflow;
  const ctx = await boot(t, core);
  const created = await ctx.req('POST', '/api/triggers', {
    confirm: true,
    name: '外部事件',
    workflowId: template.id,
    type: 'webhook',
    secret: 's3cret-value',
    limits: { minIntervalSec: 0, maxRunsPerHour: 1 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.trigger.hasSecret, true);
  assert.equal(JSON.stringify(created.body).includes('s3cret-value'), false, '口令不回显');
  const id = created.body.trigger.id;
  const denied = await ctx.req('POST', `/api/triggers/${id}/fire`, { eventId: 'evt-1' });
  assert.equal(denied.status, 401);
  const fired = await ctx.req(
    'POST',
    `/api/triggers/${id}/fire`,
    { eventId: 'evt-1' },
    { 'x-icolink-trigger-secret': 's3cret-value' },
  );
  // 通过底层 fetch 补头需要重新发一次：上面 req 不支持自定义头，这里直接用 headers 对象替代
  void fired;
  const res = await fetch(`${ctx.base}/api/triggers/${id}/fire`, {
    method: 'POST',
    headers: { ...ctx.headers, 'x-icolink-trigger-secret': 's3cret-value' },
    body: JSON.stringify({ eventId: 'evt-2' }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  assert.equal(body.run.origin.triggerType, 'webhook');
  const second = await fetch(`${ctx.base}/api/triggers/${id}/fire`, {
    method: 'POST',
    headers: { ...ctx.headers, 'x-icolink-trigger-secret': 's3cret-value' },
    body: JSON.stringify({ eventId: 'evt-3' }),
  });
  assert.equal(second.status, 200);
  const skipped = await second.json();
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /小时|上限/);
  void triggers;
});
