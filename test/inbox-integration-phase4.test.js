import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { compileDraft } from '../src/drafts/compile.js';
import { validateDraftGraph } from '../src/drafts/validate.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-p4-inbox-int-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('等待条件超时');
}

test('Inbox × 真实 Orchestrator 审批联动：inbox 派生产生 approval 项，resolve approve 后运行继续且不写 userDecision', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [{ id: 'alpha', name: 'alpha', monogram: 'al', detected: true, timeoutMs: 30000 }];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 30000,
      workspaceRoots: [dir],
      budget: { policy: 'stop', limits: {} },
      sandbox: { mode: 'off', allowNetwork: true },
    },
    mergeHarnesses: () => harnesses.map((h) => ({ merged: { ...h } })),
    findHarness: (id) => harnesses.find((h) => h.id === id) || null,
    capabilityProfiles: () => ({}),
    listHarnessesAsync: async () => [],
    runtimeSecrets: () => ({}),
  };
  const audits = [];
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    audit: { append: (r) => audits.push(r) },
    execute: async ({ harness }) => {
      calls.push(harness.id);
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '完成',
        exitCode: 0,
        durationMs: 2,
        error: '',
        truncated: false,
        stdinMode: false,
      };
    },
  });
  const draft = normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '审批流程',
    prompt: '发布流程',
    graph: {
      tasks: [
        {
          id: 'ap1',
          kind: 'approval',
          title: '人工确认',
          description: '确认发布',
          dependencies: [],
          approval: { when: 'before', prompt: '确认是否执行发布', timeoutMs: 120000, onTimeout: 'cancel' },
        },
        {
          id: 'release',
          kind: 'agent',
          title: '发布',
          description: '执行发布',
          assignedHarness: 'alpha',
          dependencies: ['ap1'],
        },
      ],
    },
    defaults: { harnesses: ['alpha'], synthesize: false },
  });
  assert.equal(validateDraftGraph(draft.graph.tasks, { harnessIds: ['alpha'] }).ok, true);
  const compiled = compileDraft({ config, workflows: null }, draft, {
    confirmedBy: 'local-user',
    confirmedAt: new Date().toISOString(),
    confirmedHash: 'd'.repeat(64),
  });
  const run = await orchestrator.start(compiled.startInput, { runId: 'run_inboxappr001' });
  await waitFor(
    () =>
      store.get(run.id)?.approvals?.some((a) => a.status === 'pending') &&
      orchestrator.approvals.has(run.id, 'ap1'),
  );
  const token = 'inbox-int-token';
  const core = {
    store,
    orchestrator,
    config,
    audit: { append: (r) => audits.push(r) },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const listRes = await fetch(`${base}/api/inbox`, { headers });
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  const item = list.items.find((i) => i.kind === 'approval' && i.runId === run.id && i.nodeId === 'ap1');
  assert.ok(item, JSON.stringify(list.items));
  assert.deepEqual(item.actions, ['approve', 'reject']);

  // 通过统一入口批准：真实 resolveApproval -> 运行继续完成
  const resolveRes = await fetch(`${base}/api/inbox/${encodeURIComponent(item.id)}/resolve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'approve', note: '同意发布' }),
  });
  assert.equal(resolveRes.status, 200, await resolveRes.clone().text());
  await waitFor(() => {
    const cur = store.get(run.id);
    return cur && TERMINAL.has(cur.state);
  });
  const final = store.get(run.id);
  assert.equal(final.state, 'COMPLETED', JSON.stringify(final.failures));
  assert.equal(final.userDecision, null, '审批不写 userDecision');
  assert.equal(final.approvals[0].status, 'approved');
  assert.equal(calls.length, 1, '批准后下游只执行一次');
  // 重复批准同动作幂等
  const replay = await fetch(`${base}/api/inbox/${encodeURIComponent(item.id)}/resolve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'approve' }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).reused, true);
  // 已解决项不再出现在 pending
  const after = await (await fetch(`${base}/api/inbox`, { headers })).json();
  assert.equal(
    after.items.some((i) => i.id === item.id),
    false,
  );
  // 审计有 inbox.resolved 与 approval.approved，且不含审批提示原文
  assert.ok(audits.some((a) => a.event === 'inbox.resolved'));
  assert.ok(audits.some((a) => a.event === 'approval.approved'));
  assert.equal(JSON.stringify(audits).includes('确认是否执行发布'), false);
});
