import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { createApprovalRuntime, normalizeApprovalTimeout } from '../src/approval-runtime.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { compileDraft } from '../src/drafts/compile.js';
import { validateDraftGraph } from '../src/drafts/validate.js';
import { publicRun } from '../src/store.js';
import { sanitizeStoredRun } from '../src/store/sanitizers.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

function tempDir(t, prefix = 'icolink-approval-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function okStep(output = '完成') {
  return {
    state: 'COMPLETED',
    reason: 'ok',
    output,
    exitCode: 0,
    durationMs: 2,
    error: '',
    truncated: false,
    stdinMode: false,
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('等待条件超时');
}

async function waitTerminal(store, runId) {
  await waitFor(() => {
    const run = store.get(runId);
    return run && TERMINAL.has(run.state);
  });
  return store.get(runId);
}

function approvalDraft({ onTimeout = 'cancel', timeoutMs = 120000, when = 'before' } = {}) {
  const tasks = [
    {
      id: 'ap1',
      kind: 'approval',
      title: '人工确认',
      description: '确认发布',
      dependencies: when === 'after' ? ['prep'] : [],
      approval: { when, prompt: '确认是否执行发布', timeoutMs, onTimeout },
    },
    ...(when === 'after'
      ? [
          {
            id: 'prep',
            kind: 'agent',
            title: '准备',
            description: '准备发布内容',
            assignedHarness: 'alpha',
            dependencies: [],
          },
        ]
      : []),
    {
      id: 'release',
      kind: 'agent',
      title: '发布',
      description: '执行发布',
      assignedHarness: 'alpha',
      dependencies: [when === 'after' ? 'prep' : 'ap1', ...(when === 'after' ? ['ap1'] : [])],
    },
  ];
  return normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '审批流程',
    prompt: '发布流程',
    graph: { tasks },
    defaults: { harnesses: ['alpha'], synthesize: false },
  });
}

function setup(t, { onTimeout = 'cancel', timeoutMs = 120000, when = 'before' } = {}) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [{ id: 'alpha', name: 'alpha', monogram: 'al', detected: true, timeoutMs: 30000 }];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 30000,
      workspaceRoots: [dir],
      budget: { policy: 'stop', limits: {} },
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
      return okStep('发布完成');
    },
  });
  const draft = approvalDraft({ onTimeout, timeoutMs, when });
  const check = validateDraftGraph(draft.graph.tasks, { harnessIds: ['alpha'] });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const compiled = compileDraft({ config, workflows: null }, draft, {
    confirmedBy: 'local-user',
    confirmedAt: new Date().toISOString(),
    confirmedHash: 'd'.repeat(64),
  });
  return { dir, store, config, audits, calls, orchestrator, draft, compiled };
}

test('approval 运行时原子等待器：超时 unref、先到先得、幂等清理、取消/结束唤醒', async () => {
  assert.equal(normalizeApprovalTimeout(0), 1_800_000);
  assert.equal(normalizeApprovalTimeout(10), 60_000);
  assert.equal(normalizeApprovalTimeout(99_999_999_999), 604_800_000);

  const timers = [];
  let timerUnref = false;
  let cleared = 0;
  const runtime = createApprovalRuntime({
    schedule: (fn, ms) => {
      const timer = {
        fn,
        ms,
        unref() {
          timerUnref = true;
        },
      };
      timers.push(timer);
      return timer;
    },
    cancelSchedule: (timer) => {
      if (!timer.cleared) cleared += 1;
      timer.cleared = true;
    },
  });
  const timeoutPromise = runtime.wait('run_a', 'ap1', { timeoutMs: 1234, onTimeout: 'complete' });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1234);
  assert.equal(timerUnref, true);
  timers[0].fn();
  const timeoutOutcome = await timeoutPromise;
  assert.deepEqual(timeoutOutcome, {
    decision: 'timeout',
    note: '',
    timedOut: true,
    timeoutAction: 'complete',
  });
  assert.equal(runtime.has('run_a', 'ap1'), false);
  assert.equal(cleared >= 1, true);
  const lateResolve = runtime.resolve('run_a', 'ap1', { decision: 'approve' });
  assert.equal(lateResolve.ok, false);
  assert.equal(lateResolve.reason, 'not_pending');

  const p = runtime.wait('run_b', 'ap1', { timeoutMs: 0 });
  const first = runtime.resolve('run_b', 'ap1', { decision: 'approve', note: 'LGTM' });
  assert.equal(first.ok, true);
  const second = runtime.resolve('run_b', 'ap1', { decision: 'reject' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'not_pending');
  assert.deepEqual(await p, { decision: 'approve', note: 'LGTM', timedOut: false, cancelled: false });

  const p2 = runtime.wait('run_c', 'ap1', { timeoutMs: 0 });
  const r2 = runtime.wait('run_c', 'ap2', { timeoutMs: 0 });
  assert.equal(runtime.cancelRun('run_c'), 2);
  assert.equal((await p2).cancelled, true);
  assert.equal((await r2).cancelled, true);
  assert.equal(runtime.size(), 0);
  const p3 = runtime.wait('run_d', 'ap1', { timeoutMs: 0 });
  assert.equal(runtime.finishRun('run_d'), 1);
  assert.equal((await p3).cancelled, true);
  assert.equal(runtime.size(), 0);
});

test('approval HTTP：走鉴权/请求校验、批准后任务继续、幂等重放、冲突拒绝、不写 userDecision、审计', async (t) => {
  const ctx = setup(t);
  const token = 'approval-token';
  const core = {
    store: ctx.store,
    orchestrator: ctx.orchestrator,
    config: ctx.config,
    audit: { append: (r) => ctx.audits.push(r) },
    projects: { get: () => null, rootsFor: () => [ctx.dir], list: () => [] },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const post = async (url, body, auth = true) => {
    const res = await fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const run = await ctx.orchestrator.start(ctx.compiled.startInput, { runId: 'run_approval001' });
  await waitFor(() => {
    const cur = ctx.store.get(run.id);
    return (
      cur?.approvals?.some((a) => a.status === 'pending') && ctx.orchestrator.approvals.has(run.id, 'ap1')
    );
  });
  const pending = ctx.store.get(run.id).approvals[0];
  assert.equal(pending.status, 'pending');
  assert.equal(pending.nodeId, 'ap1');
  assert.equal(pending.timeoutAction, 'cancel');
  assert.ok(pending.requestedAt && pending.expiresAt);
  assert.equal(Date.parse(pending.expiresAt) > Date.parse(pending.requestedAt), true);

  // 未鉴权 401
  const noAuth = await post('/api/runs/run_approval001/nodes/ap1/approve', {}, false);
  assert.equal(noAuth.status, 401);
  // 写操作必须 POST：GET 不得触发批准（防止 CSRF/误触），审批必须保持 pending
  for (const url of [
    '/api/runs/run_approval001/nodes/ap1/approve',
    '/api/runs/run_approval001/approvals/ap1/approve',
  ]) {
    const getApprove = await fetch(base + url, { headers: { Authorization: `Bearer ${token}` } });
    assert.ok([404, 405].includes(getApprove.status), `GET ${url} -> ${getApprove.status}`);
  }
  assert.equal(ctx.store.get(run.id).approvals[0].status, 'pending', 'GET 不得改变审批状态');
  assert.equal(ctx.orchestrator.approvals.has(run.id, 'ap1'), true, '等待器仍在等待');
  // 备注超长 400
  const longNote = await post('/api/runs/run_approval001/nodes/ap1/approve', { note: 'x'.repeat(201) });
  assert.equal(longNote.status, 400);
  // 不存在的节点 409
  const missing = await post('/api/runs/run_approval001/nodes/nope/approve', {});
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'approval_not_pending');

  // 批准
  const approved = await post('/api/runs/run_approval001/nodes/ap1/approve', { note: '同意发布' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.ok, true);
  assert.equal(approved.body.reused, false);
  assert.equal(approved.body.approval.status, 'approved');
  assert.equal(approved.body.approval.note, '同意发布');
  assert.equal(approved.body.run.approvals[0].status, 'approved');
  // 幂等重放批准
  const replay = await post('/api/runs/run_approval001/nodes/ap1/approve', { note: '同意发布' });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reused, true);
  // 反悔拒绝 → 409 approval_already_decided
  const flip = await post('/api/runs/run_approval001/nodes/ap1/reject', {});
  assert.equal(flip.status, 409);
  assert.equal(flip.body.code, 'approval_already_decided');

  const final = await waitTerminal(ctx.store, run.id);
  assert.equal(final.state, 'COMPLETED', JSON.stringify(final.failures));
  assert.equal(ctx.calls.length, 1, '批准后下游任务只执行一次');
  assert.equal(final.userDecision, null, 'approval 不写 userDecision');
  assert.equal(final.graph.tasks.find((t) => t.id === 'ap1').status, 'COMPLETED');
  // 审计事件存在且不含提示正文
  const events = ctx.audits.map((a) => a.event);
  assert.ok(events.includes('approval.requested'));
  assert.ok(events.includes('approval.approved'));
  const approvedAudit = ctx.audits.find((a) => a.event === 'approval.approved');
  assert.equal(approvedAudit.detail.hasNote, true);
  assert.equal(JSON.stringify(approvedAudit).includes('确认是否执行发布'), false);

  // GET approvals
  const getRes = await fetch(`${base}/api/runs/run_approval001/approvals`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(getRes.status, 200);
  const list = await getRes.json();
  assert.equal(list.approvals[0].status, 'approved');
  // 别名路径也支持
  const alias = await post('/api/runs/run_approval001/approvals/ap1/approve', {});
  assert.equal(alias.status, 200);
  assert.equal(alias.body.reused, true);
  // publicRun 白名单带 approvals
  assert.equal(publicRun(final).approvals[0].status, 'approved');
});

test('approval 拒绝/取消/超时 cancel 与 complete：不伪造批准、不写 userDecision、超时后拒绝批准', async (t) => {
  // 1) 拒绝
  const rejectCtx = setup(t);
  const r1 = await rejectCtx.orchestrator.start(rejectCtx.compiled.startInput, { runId: 'run_approval002' });
  await waitFor(() => rejectCtx.orchestrator.approvals.has(r1.id, 'ap1'));
  const rejected = rejectCtx.orchestrator.resolveApproval(r1.id, 'ap1', 'reject', '风险太高');
  assert.equal(rejected.approval.status, 'rejected');
  const finalReject = await waitTerminal(rejectCtx.store, r1.id);
  assert.equal(finalReject.state, 'FAILED');
  assert.equal(rejectCtx.calls.length, 0, '拒绝后下游任务不能执行');
  assert.equal(finalReject.userDecision, null);
  assert.equal(
    rejectCtx.store.get(r1.id).graph.tasks.find((task) => task.id === 'release').status,
    'BLOCKED',
  );
  assert.ok(rejectCtx.audits.some((a) => a.event === 'approval.rejected'));

  // 2) 用户取消运行
  const cancelCtx = setup(t);
  const r2 = await cancelCtx.orchestrator.start(cancelCtx.compiled.startInput, { runId: 'run_approval003' });
  await waitFor(() => cancelCtx.orchestrator.approvals.has(r2.id, 'ap1'));
  cancelCtx.orchestrator.cancel(r2.id);
  const finalCancel = await waitTerminal(cancelCtx.store, r2.id);
  assert.equal(finalCancel.state, 'CANCELLED');
  const cancelAp = cancelCtx.store.get(r2.id).approvals[0];
  assert.equal(cancelAp.status, 'cancelled');
  assert.notEqual(cancelAp.decision, 'approved');
  assert.equal(cancelCtx.calls.length, 0);
  assert.equal(finalCancel.userDecision, null);

  // 3) 超时 cancel（注入极短超时）
  const timeoutCancel = setup(t, { onTimeout: 'cancel' });
  const origWait = timeoutCancel.orchestrator.approvals.wait;
  timeoutCancel.orchestrator.approvals.wait = (runId, nodeId, options) =>
    origWait(runId, nodeId, { ...options, timeoutMs: 5 });
  const r3 = await timeoutCancel.orchestrator.start(timeoutCancel.compiled.startInput, {
    runId: 'run_approval004',
  });
  const finalTimeout = await waitTerminal(timeoutCancel.store, r3.id);
  assert.notEqual(finalTimeout.state, 'COMPLETED');
  assert.equal(finalTimeout.approvals[0].status, 'expired');
  assert.equal(finalTimeout.approvals[0].decision, 'timeout_cancel');
  assert.equal(finalTimeout.approvals[0].decidedBy, 'timeout');
  assert.equal(timeoutCancel.calls.length, 0);
  assert.equal(finalTimeout.userDecision, null);
  assert.throws(
    () => timeoutCancel.orchestrator.resolveApproval(r3.id, 'ap1', 'approve'),
    (err) => err.code === 'approval_expired',
  );

  // 4) 超时 complete：继续但不伪造 approved
  const timeoutComplete = setup(t, { onTimeout: 'complete' });
  const origWait2 = timeoutComplete.orchestrator.approvals.wait;
  timeoutComplete.orchestrator.approvals.wait = (runId, nodeId, options) =>
    origWait2(runId, nodeId, { ...options, timeoutMs: 5 });
  const r4 = await timeoutComplete.orchestrator.start(timeoutComplete.compiled.startInput, {
    runId: 'run_approval005',
  });
  const finalComplete = await waitTerminal(timeoutComplete.store, r4.id);
  assert.equal(finalComplete.state, 'COMPLETED', JSON.stringify(finalComplete.failures));
  assert.equal(finalComplete.approvals[0].status, 'expired');
  assert.equal(finalComplete.approvals[0].decision, 'timeout_complete');
  assert.notEqual(finalComplete.approvals[0].decision, 'approved');
  assert.equal(finalComplete.userDecision, null);
  assert.equal(timeoutComplete.calls.length, 1);
  assert.ok(timeoutComplete.audits.some((a) => a.event === 'approval.timeout'));

  // 5) 竞态：先超时后到的批准被拒绝，不覆盖结果
  const race = setup(t);
  const origWait3 = race.orchestrator.approvals.wait;
  race.orchestrator.approvals.wait = (runId, nodeId, options) =>
    origWait3(runId, nodeId, { ...options, timeoutMs: 5 });
  const r5 = await race.orchestrator.start(race.compiled.startInput, { runId: 'run_approval006' });
  await waitFor(() => race.store.get(r5.id)?.approvals?.[0]?.decidedBy === 'timeout');
  assert.throws(
    () => race.orchestrator.resolveApproval(r5.id, 'ap1', 'approve'),
    (err) => ['approval_expired', 'approval_not_pending'].includes(err.code),
  );
  const finalRace = await waitTerminal(race.store, r5.id);
  assert.notEqual(finalRace.approvals[0].status, 'approved');
  assert.equal(race.calls.length, 0);
});

test('approval after 模式：上游完成后才请求确认；跨进程持有者与重启孤儿绝不自动批准', async (t) => {
  const ctx = setup(t, { when: 'after' });
  const run = await ctx.orchestrator.start(ctx.compiled.startInput, { runId: 'run_approval007' });
  await waitFor(() => ctx.orchestrator.approvals.has(run.id, 'ap1'));
  assert.equal(ctx.calls.length, 1, 'after 模式先执行被确认任务');
  const pendingRun = ctx.store.get(run.id);
  assert.equal(pendingRun.approvals[0].when, 'after');
  // 模拟另一个存活进程持有该运行
  pendingRun.ownerPid = process.ppid;
  assert.throws(
    () => ctx.orchestrator.resolveApproval(run.id, 'ap1', 'approve'),
    (err) => err.code === 'approval_pending_external',
  );
  pendingRun.ownerPid = process.pid;
  ctx.orchestrator.resolveApproval(run.id, 'ap1', 'approve');
  const final = await waitTerminal(ctx.store, run.id);
  assert.equal(final.state, 'COMPLETED');
  assert.equal(ctx.calls.length, 2);

  // 重启孤儿：活跃 run 的 pending approval 在持有进程死亡后不能批准，且标记 orphaned
  const orphanDir = tempDir(t, 'icolink-approval-orphan-');
  const orphanStore = new Store(path.join(orphanDir, 'sessions.json'));
  const orphan = orphanStore.createRun({
    prompt: '孤儿审批',
    mode: 'lead',
    harnessIds: ['alpha'],
    cwd: orphanDir,
    approvals: [
      {
        nodeId: 'ap9',
        when: 'before',
        prompt: '确认',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        timeoutMs: 60000,
        timeoutAction: 'cancel',
      },
    ],
  });
  orphan.ownerPid = 999999; // 不存在的 PID
  const restarted = new Orchestrator({
    store: orphanStore,
    config: { ...ctx.config, settings: { ...ctx.config.settings, workspaceRoots: [orphanDir] } },
    board: null,
  });
  assert.throws(
    () => restarted.resolveApproval(orphan.id, 'ap9', 'approve'),
    (err) => err.code === 'approval_orphaned',
  );
  const orphanAfter = orphanStore.get(orphan.id);
  assert.equal(orphanAfter.approvals[0].status, 'orphaned');
  assert.equal(orphanAfter.approvals[0].decision, 'orphan_interrupted');
  assert.notEqual(orphanAfter.approvals[0].status, 'approved');

  // 进程重启收尾（adoptOrphanRuns）也会把 pending approval 标记 orphaned，而非保持 pending/approved
  const orphan2 = orphanStore.createRun({
    prompt: '重启孤儿',
    mode: 'lead',
    harnessIds: ['alpha'],
    cwd: orphanDir,
    approvals: [
      {
        nodeId: 'ap10',
        when: 'before',
        prompt: '确认',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        timeoutMs: 60000,
        timeoutAction: 'cancel',
      },
    ],
  });
  orphan2.ownerPid = 999998;
  orphan2.createdAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const adopted = orphanStore.adoptOrphanRuns('上次退出时没有收尾');
  assert.ok(adopted.includes(orphan2.id));
  const finalOrphan = orphanStore.get(orphan2.id);
  assert.notEqual(finalOrphan.state, 'COMPLETED');
  assert.equal(finalOrphan.approvals[0].status, 'orphaned');
  assert.equal(finalOrphan.approvals[0].decision, 'orphan_interrupted');
  assert.equal(finalOrphan.userDecision || null, null);
  // 读取终态旧记录：pending 也投影为 orphaned
  const sanitized = sanitizeStoredRun({
    ...finalOrphan,
    state: 'COMPLETED',
    approvals: [{ ...finalOrphan.approvals[0], status: 'pending', decision: '' }],
  });
  assert.equal(sanitized.approvals[0].status, 'orphaned');
  assert.equal(sanitized.approvals[0].decision, 'orphan_interrupted');
});
