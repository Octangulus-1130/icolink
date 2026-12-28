import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';

function tempDir(t, prefix = 'icolink-p4-inbox-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(t, dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  triggers.load();
  const calls = { decision: [], budget: [], approval: [], knowledge: [] };
  const audits = [];
  const knowledgeByRun = new Map();
  const core = {
    store,
    triggers,
    audit: { append: (r) => audits.push(r) },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: { maxTokens: 1000, maxDurationMs: 60000 } },
      },
      mergeHarnesses: () => ['alpha'].map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      resolveDecisionGate: async (runId, payload) => {
        calls.decision.push({ runId, payload });
        store.updateRun(runId, {
          decisionGate: {
            ...(store.get(runId)?.decisionGate || {}),
            pending: false,
            decision: payload.decision,
          },
        });
        store.finishRun(runId, 'COMPLETED', '', 'ok');
        return store.get(runId);
      },
      grantBudget: (runId, limits) => {
        calls.budget.push({ runId, action: 'grant', limits });
        store.updateRun(runId, { budget: { ...(store.get(runId)?.budget || {}), paused: false } });
        return { applied: true, run: store.get(runId) };
      },
      denyBudget: (runId, reason) => {
        calls.budget.push({ runId, action: 'deny', reason });
        store.finishRun(runId, 'CANCELLED', reason || 'deny', null);
        return { stopped: true, run: store.get(runId) };
      },
      resolveApproval: (runId, nodeId, decision, note) => {
        calls.approval.push({ runId, nodeId, decision, note });
        const list = (store.get(runId)?.approvals || []).map((a) =>
          a.nodeId === nodeId
            ? { ...a, status: decision === 'approve' ? 'approved' : 'rejected', decision, note }
            : a,
        );
        store.updateRun(runId, { approvals: list });
        return { reused: false, approval: list.find((a) => a.nodeId === nodeId), run: store.get(runId) };
      },
      knowledgeOf: (runId) => knowledgeByRun.get(runId) || null,
      reviewKnowledge: (runId, body) => {
        calls.knowledge.push({ runId, ...body });
        const space = knowledgeByRun.get(runId);
        const entry = space?.entries?.find((e) => e.id === body.id);
        if (!entry) return null;
        entry.conflictState = 'resolved';
        entry.status = 'resolved';
        return { ...entry };
      },
    },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return { core, store, triggers, calls, audits, knowledgeByRun };
}

async function boot(t, core, token = 'p4-inbox-token') {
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

function seedAll(ctx, dir) {
  const { store, triggers, knowledgeByRun } = ctx;
  const active = store.createRun({
    prompt: '需要决定的任务 SECRET_BODY_SHOULD_NOT_LEAK',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['alpha'],
  });
  // decision gate（活跃）
  store.updateRun(active.id, {
    decisionGate: {
      required: true,
      pending: true,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
      timeoutMs: 600000,
      timeoutAction: 'cancel',
    },
  });
  const budgetRun = store.createRun({ prompt: '预算等待', mode: 'lead', cwd: dir, harnessIds: ['alpha'] });
  store.updateRun(budgetRun.id, {
    budget: {
      policy: 'ask',
      limits: { maxTokens: 100, maxDurationMs: 1000 },
      paused: true,
      used: { tokens: 101 },
    },
  });
  const approvalRun = store.createRun({ prompt: '审批等待', mode: 'lead', cwd: dir, harnessIds: ['alpha'] });
  store.updateRun(approvalRun.id, {
    approvals: [
      {
        nodeId: 'ap1',
        when: 'before',
        prompt: '确认继续',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        timeoutMs: 600000,
        timeoutAction: 'cancel',
      },
    ],
  });
  const reviewRun = store.createRun({
    prompt: '待人工复核',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['alpha'],
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '写代码',
          description: 'SECRET_BODY_SHOULD_NOT_LEAK',
          assignedHarness: 'alpha',
          status: 'COMPLETED',
          needsHuman: true,
        },
      ],
    },
  });
  store.finishRun(reviewRun.id, 'COMPLETED', '', 'ok');
  const conflictRun = store.createRun({ prompt: '知识冲突', mode: 'lead', cwd: dir, harnessIds: ['alpha'] });
  store.finishRun(conflictRun.id, 'COMPLETED', '', 'ok');
  knowledgeByRun.set(conflictRun.id, {
    entries: [
      {
        id: 'knowledge-1',
        kind: 'decision',
        type: 'decision',
        content: 'SECRET_BODY_SHOULD_NOT_LEAK',
        status: 'draft',
        conflictState: 'open',
      },
    ],
  });
  // 自动化失败
  const created = triggers.create(
    {
      name: '失败自动化',
      workflowId: 'wf_aaaaaaaa',
      type: 'manual',
      enabled: true,
      automationVersion: 2,
      workflowVersion: 1,
      workflowFingerprint: 'a'.repeat(64),
      permissions: { fullAccess: false, sandboxMode: 'inherit' },
      authorizedBy: 'local-user',
      authorizedAt: new Date().toISOString(),
    },
    {
      workflow: { id: 'wf_aaaaaaaa', version: 1, name: 'wf' },
      harnessIds: ['alpha'],
      validate: () => ({ ok: true, problems: [] }),
    },
  );
  assert.equal(created.ok, true);
  triggers.recordRun(created.trigger.id, { runId: 'run_failed0001', reason: '定时' });
  triggers.recordOutcome(created.trigger.id, {
    runId: 'run_failed0001',
    state: 'FAILED',
    error: '执行失败 SECRET_BODY_SHOULD_NOT_LEAK',
  });
  return {
    active: active.id,
    budgetRun: budgetRun.id,
    approvalRun: approvalRun.id,
    reviewRun: reviewRun.id,
    conflictRun: conflictRun.id,
    automationId: created.trigger.id,
  };
}

test('Inbox 派生：六类待处理项、计数、过滤、无敏感正文、限频/鉴权', async (t) => {
  const dir = tempDir(t);
  const ctx = makeCore(t, dir);
  const seeded = seedAll(ctx, dir);
  const http = await boot(t, ctx.core);

  const anon = await fetch(`${http.base}/api/inbox`);
  assert.equal(anon.status, 401);

  const list = await http.req('GET', '/api/inbox');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const kinds = new Set(list.body.items.map((i) => i.kind));
  for (const kind of [
    'decision',
    'budget',
    'approval',
    'review_human',
    'knowledge_conflict',
    'automation_failure',
  ]) {
    assert.ok(kinds.has(kind), `missing kind ${kind}: ${JSON.stringify([...kinds])}`);
  }
  assert.ok(list.body.countsByKind.decision >= 1);
  assert.equal(typeof list.body.pending, 'number');
  assert.equal(
    list.body.items.some((i) => i.runId === seeded.active),
    true,
  );
  assert.equal(JSON.stringify(list.body).includes('SECRET_BODY_SHOULD_NOT_LEAK'), false, '不得输出敏感正文');

  // 过滤 kind 与 projectId
  const onlyBudget = await http.req('GET', '/api/inbox?kind=budget');
  assert.equal(onlyBudget.status, 200);
  assert.equal(
    onlyBudget.body.items.every((i) => i.kind === 'budget'),
    true,
  );
  const badProject = await http.req('GET', '/api/inbox?projectId=bad');
  assert.equal(badProject.status, 400);
  const otherProject = await http.req('GET', '/api/inbox?projectId=prj_aaaaaaaa');
  assert.equal(otherProject.status, 200);
  assert.equal(otherProject.body.items.length, 0);

  // 分页有界
  const page = await http.req('GET', '/api/inbox?limit=1');
  assert.equal(page.body.items.length, 1);
  assert.ok(page.body.nextCursor);
});

test('Inbox 处置：决定/预算/审批/知识冲突/忽略分发既有服务，幂等、防伪、过期 409、审计、不伪造 userDecision', async (t) => {
  const dir = tempDir(t);
  const ctx = makeCore(t, dir);
  const seeded = seedAll(ctx, dir);
  const http = await boot(t, ctx.core);
  const list = (await http.req('GET', '/api/inbox')).body.items;
  const find = (kind, runId) => list.find((i) => i.kind === kind && i.runId === runId);
  const decisionItem = find('decision', seeded.active);
  assert.ok(decisionItem);
  const budgetItem = find('budget', seeded.budgetRun);
  assert.ok(budgetItem);
  const approvalItem = find('approval', seeded.approvalRun);
  assert.ok(approvalItem);
  const knowledgeItem = find('knowledge_conflict', seeded.conflictRun);
  assert.ok(knowledgeItem);
  const failureItem = find('automation_failure', 'run_failed0001');
  assert.ok(failureItem);

  // 决定：accept -> 调用 resolveDecisionGate；重复相同动作幂等；不同动作 409
  const dec = await http.req('POST', `/api/inbox/${decisionItem.id}/resolve`, {
    action: 'accept',
    note: '同意',
  });
  assert.equal(dec.status, 200, JSON.stringify(dec.body));
  assert.equal(ctx.calls.decision.length, 1);
  assert.equal(ctx.calls.decision[0].payload.decision, 'accepted');
  assert.equal(ctx.store.get(seeded.active).userDecision, null, '决定闸门不伪造 userDecision');
  const decReplay = await http.req('POST', `/api/inbox/${decisionItem.id}/resolve`, { action: 'accept' });
  assert.equal(decReplay.status, 200, JSON.stringify(decReplay.body));
  assert.equal(decReplay.body.reused, true);
  assert.equal(ctx.calls.decision.length, 1);
  const decConflict = await http.req('POST', `/api/inbox/${decisionItem.id}/resolve`, { action: 'reject' });
  assert.equal(decConflict.status, 409);

  // 预算：grant 限额被全局上限夹紧
  const grant = await http.req('POST', `/api/inbox/${budgetItem.id}/resolve`, {
    action: 'grant',
    limits: { maxTokens: 99999999, maxDurationMs: 99999999 },
  });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  assert.equal(ctx.calls.budget.length, 1);
  assert.equal(ctx.calls.budget[0].action, 'grant');
  assert.equal(ctx.calls.budget[0].limits.maxTokens, 1000);
  assert.equal(ctx.calls.budget[0].limits.maxDurationMs, 60000);

  // 审批：approve 调用 resolveApproval，不写 userDecision
  const approve = await http.req('POST', `/api/inbox/${approvalItem.id}/resolve`, {
    action: 'approve',
    note: '好',
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  assert.equal(ctx.calls.approval.length, 1);
  assert.equal(ctx.calls.approval[0].decision, 'approve');
  assert.equal(ctx.store.get(seeded.approvalRun).userDecision, null);

  // 知识冲突：resolve 调用 reviewKnowledge
  const kr = await http.req('POST', `/api/inbox/${knowledgeItem.id}/resolve`, { action: 'resolve' });
  assert.equal(kr.status, 200, JSON.stringify(kr.body));
  assert.equal(ctx.calls.knowledge.length, 1);
  assert.equal(ctx.calls.knowledge[0].id, 'knowledge-1');

  // 通知类忽略
  const ign = await http.req('POST', `/api/inbox/${failureItem.id}/resolve`, { action: 'ignore' });
  assert.equal(ign.status, 200, JSON.stringify(ign.body));
  const after = await http.req('GET', '/api/inbox');
  assert.equal(
    after.body.items.some((i) => i.id === failureItem.id),
    false,
    '已忽略通知不再待处理',
  );
  const all = await http.req('GET', '/api/inbox?state=all');
  assert.equal(
    all.body.items.some((i) => i.id === failureItem.id),
    true,
  );
  // 阻塞项不能 ignore
  const badIgnore = await http.req('POST', `/api/inbox/${decisionItem.id}/resolve`, { action: 'ignore' });
  assert.equal(badIgnore.status, 400);

  // 伪造 itemId 拒绝
  const forged = await http.req('POST', '/api/inbox/decision:run_deadbeef:xyz/resolve', { action: 'accept' });
  assert.ok([400, 404].includes(forged.status));
  const forgedKind = await http.req('POST', '/api/inbox/approval:run_x:nope/resolve', { action: 'approve' });
  assert.ok([400, 404].includes(forgedKind.status));
  // 动作不合法
  const badAction = await http.req('POST', `/api/inbox/${decisionItem.id}/resolve`, { action: 'delete' });
  assert.ok([400, 409].includes(badAction.status));

  // 审计记录存在且不含敏感正文
  assert.ok(ctx.audits.some((a) => a.event === 'inbox.resolved'));
  assert.equal(JSON.stringify(ctx.audits).includes('SECRET_BODY_SHOULD_NOT_LEAK'), false);

  // 过期 decision 项 → 409 inbox_item_expired
  const expiredRun = ctx.store.createRun({
    prompt: '过期决定',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['alpha'],
  });
  ctx.store.updateRun(expiredRun.id, {
    decisionGate: {
      required: true,
      pending: true,
      expiresAt: new Date(Date.now() - 60000).toISOString(),
      timeoutMs: 60000,
      timeoutAction: 'cancel',
    },
  });
  const list2 = await http.req('GET', '/api/inbox?state=all');
  const expiredItem = list2.body.items.find((i) => i.kind === 'decision' && i.runId === expiredRun.id);
  assert.ok(expiredItem);
  assert.equal(expiredItem.state, 'expired');
  const resolveExpired = await http.req('POST', `/api/inbox/${expiredItem.id}/resolve`, { action: 'accept' });
  assert.equal(resolveExpired.status, 409);
  assert.equal(resolveExpired.body.code, 'inbox_item_expired');
});
