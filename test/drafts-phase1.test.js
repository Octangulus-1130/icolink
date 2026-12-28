import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { semanticHash } from '../src/drafts/hash.js';
import { validateDraftGraph, validateRawDraft } from '../src/drafts/validate.js';
import { expandComposites } from '../src/drafts/expand.js';
import { compileDraft } from '../src/drafts/compile.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-draft-p1-')));
  if (t && typeof t.after === 'function') {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  }
  return dir;
}

function makeCore(t, { startImpl = null } = {}) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const starts = [];
  const audits = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
    audit: { append: (record) => audits.push(record) },
    config: {
      settings: { workspaceRoots: [dir], budget: { policy: 'stop', limits: {} } },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        starts.push({ input, options });
        if (startImpl) return startImpl(input, options, store);
        const run = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode,
            cwd: input.cwd,
            projectId: input.projectId || '',
            workspace: input.workspace,
            harnessIds: input.harnessIds || [],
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
            parentRunId: input.parentRunId,
            synthesize: input.synthesize,
          },
          { id: options.runId || options.id },
        );
        return run;
      },
      cancel: (id) => {
        const run = store.get(id);
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id) || run;
      },
    },
  };
  return { core, dir, store, drafts, threads, starts, audits };
}

async function boot(t, options = {}) {
  const made = makeCore(t, options);
  const token = 'draft-p1-token';
  const server = await startServer({ core: made.core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: auth,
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
  return { ...made, base, auth, req };
}

function samplePanelDraft(overrides = {}) {
  return normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '讨论计划',
    prompt: '讨论方案',
    graph: {
      tasks: [
        {
          id: 'panel1',
          kind: 'panel',
          title: '方案评审',
          description: '',
          dependencies: [],
          params: {
            topic: '评估方案 A/B',
            participants: [
              { harnessId: 'alpha', role: 'proposer' },
              { harnessId: 'beta', role: 'red-team' },
            ],
            maxRounds: 2,
            minRounds: 1,
            consensus: { strategy: 'all' },
          },
        },
      ],
    },
    defaults: { harnesses: ['alpha', 'beta'], synthesize: true },
    ...overrides,
  });
}

test('草稿图校验与复合块展开：panel/parallel/review/loop/aggregate/trigger', () => {
  const panel = samplePanelDraft();
  const check = validateDraftGraph(panel.graph.tasks, { harnessIds: HARNESSES });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const expanded = expandComposites(panel.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(expanded.problems.length, 0, JSON.stringify(expanded.problems));
  const agents = expanded.tasks.filter((n) => n.kind === 'agent');
  // 2 participants * 2 rounds + 2 hosts = 6 (+1 join design node)
  assert.equal(agents.length, 6);
  const r2p1 = expanded.tasks.find((n) => n.id === 'panel1_r2_p1');
  assert.ok(r2p1, '第二轮参与者 id 固定为 blockId_r2_p1');
  assert.equal(r2p1.when.op, 'notContains');
  assert.equal(r2p1.when.value, 'CONTINUE: false');
  assert.equal(r2p1.when.ref, 'panel1_r1_h');
  assert.ok(r2p1.dependencies.includes('panel1_r1_h'));
  const host = expanded.tasks.find((n) => n.id === 'panel1_r1_h');
  assert.match(host.description, /knowledge/);
  assert.match(host.description, /CONTINUE:/);
  const join = expanded.tasks.find((n) => n.id === 'panel1_join');
  assert.equal(join.kind, 'join');
  assert.equal(join.joinMode, 'any');
  // 确定性：同输入同输出
  const again = expandComposites(panel.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.deepEqual(again.tasks, expanded.tasks);

  const loop = normalizeDraft({
    graph: {
      tasks: [
        {
          id: 'loop1',
          kind: 'loop',
          title: '修订循环',
          params: {
            maxIterations: 2,
            minIterations: 1,
            until: { refId: 'rev', op: 'contains', value: 'PASS', negate: true },
            body: {
              tasks: [
                { id: 'work', kind: 'agent', title: '改', description: '修订实现', assignedHarness: 'alpha' },
                {
                  id: 'rev',
                  kind: 'agent',
                  title: '查',
                  description: '检查并输出 PASS',
                  assignedHarness: 'beta',
                  dependencies: ['work'],
                },
              ],
            },
          },
        },
      ],
    },
  });
  const loopCheck = validateDraftGraph(loop.graph.tasks, { harnessIds: HARNESSES });
  assert.equal(loopCheck.ok, true, JSON.stringify(loopCheck.problems));
  const loopExp = expandComposites(loop.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(loopExp.problems.length, 0);
  assert.ok(loopExp.tasks.find((n) => n.id === 'loop1_r1_work'));
  assert.ok(loopExp.tasks.find((n) => n.id === 'loop1_r2_rev'));
  const r2work = loopExp.tasks.find((n) => n.id === 'loop1_r2_work');
  assert.equal(r2work.when.value, 'PASS');
  assert.equal(r2work.when.negate, true);

  const combo = normalizeDraft({
    graph: {
      tasks: [
        { id: 'impl', kind: 'agent', title: '实现', description: '写代码', assignedHarness: 'alpha' },
        {
          id: 'rev',
          kind: 'review',
          title: '复核',
          dependencies: ['impl'],
          params: { targetId: 'impl', reviewerHarness: 'beta', maxRevisions: 2 },
        },
        {
          id: 'par',
          kind: 'parallel',
          title: '并行',
          params: { participants: [{ harnessId: 'alpha' }, { harnessId: 'beta' }], aggregate: true },
        },
        {
          id: 'agg',
          kind: 'aggregate',
          title: '汇总',
          dependencies: ['par'],
          params: { mode: 'any', synthesizerHarness: 'gamma' },
        },
        {
          id: 'trg',
          kind: 'trigger',
          title: '手动',
          trigger: { type: 'manual' },
        },
        { id: 'tail', kind: 'agent', title: '收尾', description: '收尾', dependencies: ['agg', 'trg'] },
      ],
    },
  });
  // trigger 必须无入边且有出边 -> 这里 tail 依赖 trg 合法
  const comboCheck = validateDraftGraph(combo.graph.tasks, { harnessIds: HARNESSES });
  assert.equal(comboCheck.ok, true, JSON.stringify(comboCheck.problems));
  const comboExp = expandComposites(combo.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(comboExp.problems.length, 0, JSON.stringify(comboExp.problems));
  const impl = comboExp.tasks.find((n) => n.id === 'impl');
  assert.equal(impl.reviewer, 'beta');
  assert.equal(impl.reviewPolicy.maxRevisions, 2);
  assert.equal(impl.reviewPolicy.independenceExplicit, true);
  assert.ok(!comboExp.tasks.some((n) => n.kind === 'trigger'), 'trigger 不进入编译设计图');
  assert.ok(comboExp.tasks.some((n) => n.id === 'agg_join' && n.kind === 'join'));
  const tail = comboExp.tasks.find((n) => n.id === 'tail');
  assert.ok(tail.dependencies.includes('agg'), '下游依赖重定向到 aggregate 出口');
});

test('草稿校验错误码：未知 kind、复合/逻辑节点参数边界、空图、环、悬空、保留 id', () => {
  const cases = [
    [{ id: 'a', kind: 'mystery' }, 'draft_node_kind_invalid'],
    [{ id: 'a', kind: 'switch' }, 'switch_no_cases'],
    [{ id: 'a', kind: 'approval', approval: { timeoutMs: 1 } }, 'approval_timeout_invalid'],
    [{ id: 'a', kind: 'fan-out' }, 'fanout_item_invalid'],
    [{ id: 'a', kind: 'transform' }, 'transform_template_invalid'],
    [{ id: 'a', kind: 'trigger', trigger: { type: 'schedule' } }, 'trigger_type_phase_gated'],
    [{ id: '__start', kind: 'agent', description: 'x' }, 'draft_id_reserved'],
    [{ id: 'bad id', kind: 'agent', description: 'x' }, 'draft_id_invalid'],
    [{ id: 'a', kind: 'agent', description: 'x', dependencies: ['missing'] }, 'draft_dangling_ref'],
    [{ id: 'a', kind: 'agent', description: 'x', dependencies: ['a'] }, 'draft_self_loop'],
    [
      [
        { id: 'a', kind: 'agent', description: 'x', dependencies: ['b'] },
        { id: 'b', kind: 'agent', description: 'x', dependencies: ['a'] },
      ],
      'draft_cycle',
    ],
  ];
  for (const [raw, code] of cases) {
    const list = Array.isArray(raw) ? raw : [raw];
    const draft = normalizeDraft({ graph: { tasks: list } });
    const res = validateDraftGraph(draft.graph.tasks, { harnessIds: HARNESSES, rawTasks: list });
    assert.equal(res.ok, false, `expected ${code}`);
    assert.equal(res.code, code, JSON.stringify(res.problems));
  }
  assert.equal(validateDraftGraph([], {}).code, 'draft_empty');
  const many = Array.from({ length: 33 }, (_, i) => ({ id: `n${i}`, kind: 'agent', description: 'x' }));
  assert.equal(
    validateDraftGraph(normalizeDraft({ graph: { tasks: many } }).graph.tasks, {}).code,
    'draft_too_many_nodes',
  );
  const rawPanel = normalizeDraft({
    graph: {
      tasks: [
        {
          id: 'panel1',
          kind: 'panel',
          params: {
            topic: 't',
            participants: [{ harnessId: 'alpha' }],
            maxRounds: 2,
          },
        },
      ],
    },
  });
  const bad = validateRawDraft({
    graph: {
      tasks: [
        {
          id: 'panel1',
          kind: 'panel',
          params: { topic: 't', participants: [{ harnessId: 'alpha' }], maxRounds: 9 },
        },
      ],
    },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.code === 'panel_participants_invalid'));
  assert.ok(bad.problems.some((p) => p.code === 'panel_rounds_invalid'));
  assert.equal(rawPanel.graph.tasks[0].kind, 'panel');
});

test('草稿编译：map panel 到 orchestrator.start 入参（不启动进程）', () => {
  const { core } = makeCore();
  const draft = samplePanelDraft();
  const compiled = compileDraft(core, draft, {
    confirmedBy: 'local-user',
    confirmedHash: 'a'.repeat(64),
    confirmedAt: new Date().toISOString(),
  });
  assert.equal(compiled.startInput.mode, 'lead');
  assert.deepEqual(compiled.startInput.harnessIds.sort(), ['alpha', 'beta']);
  assert.equal(compiled.startInput.synthesize, false, '含讨论块不再额外自动汇总');
  assert.equal(compiled.startInput.draftId, draft.id);
  assert.equal(compiled.startInput.draftRevision, 1);
  assert.equal(compiled.startInput.origin.kind, 'user');
  assert.equal(compiled.graph.tasks.length, 6);
  assert.ok(
    compiled.design.tasks.every((t) =>
      ['agent', 'verify', 'condition', 'input', 'output', 'join', 'subflow'].includes(t.kind),
    ),
  );
  assert.ok(Array.isArray(compiled.nodeMap.panel1));
});

test('POST /api/threads 只创建草稿不启动 run；计划卡数据完整', async (t) => {
  const ctx = await boot(t);
  const res = await ctx.req('POST', '/api/threads', {
    prompt: '写一个简短总结',
    harnessIds: ['alpha'],
    cwd: ctx.dir,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(ctx.starts.length, 0, '绝不创建 run');
  assert.equal(ctx.store.list().length, 0);
  assert.match(res.body.thread.id, /^thr_[a-z0-9]{12}$/);
  assert.match(res.body.turn.id, /^trn_[a-z0-9]{12}$/);
  assert.match(res.body.draft.id, /^drf_[a-z0-9]{12}$/);
  assert.equal(res.body.draft.status, 'draft');
  assert.equal(res.body.draft.revision, 1);
  assert.equal(res.body.graphView.mode, 'draft');
  assert.equal(res.body.plan.planner.mode, 'fast-path');
  assert.ok(res.body.draft.graph.tasks.length >= 1);
  assert.ok(res.body.draft.rationale.estimates.minAgentCalls >= 1);
  const events = ctx.core.threadEvents.recent(res.body.thread.id);
  assert.ok(events.events.some((e) => e.type === 'draft.updated'));
  assert.ok(events.events.some((e) => e.type === 'plan.updated'));
  // GET /api/threads/:id 扩展形状
  const get = await ctx.req('GET', `/api/threads/${res.body.thread.id}`);
  assert.equal(get.status, 200);
  assert.equal(get.body.draft.id, res.body.draft.id);
  assert.equal(get.body.threadId, res.body.thread.id);
  assert.equal(get.body.graphView.mode, 'draft');
  assert.ok(Array.isArray(get.body.turns));
  // 续写新 Turn：旧未消费草稿自动放弃
  const turn2 = await ctx.req('POST', `/api/threads/${res.body.thread.id}/turns`, {
    prompt: '再补充一版',
    harnessIds: ['alpha'],
  });
  assert.equal(turn2.status, 201, JSON.stringify(turn2.body));
  assert.equal(turn2.body.turn.turn, 2);
  assert.equal(turn2.body.draft.revision, 1);
  assert.equal(ctx.starts.length, 0);
  const oldDraft = await ctx.req('GET', `/api/drafts/${res.body.draft.id}`);
  assert.equal(oldDraft.body.draft.status, 'abandoned');
});

test('确认门：run 强校验 confirm/revision/hash；一步确认运行；重跑；审计与 run 新字段', async (t) => {
  const ctx = await boot(t);
  const created = await ctx.req('POST', '/api/threads', {
    prompt: '实现登录页',
    harnessIds: ['alpha'],
    cwd: ctx.dir,
  });
  const draftId = created.body.draft.id;

  const noConfirm = await ctx.req('POST', `/api/drafts/${draftId}/run`, { confirmedRevision: 1 });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, 'confirm_required');
  assert.equal(ctx.starts.length, 0);

  const badRev = await ctx.req('POST', `/api/drafts/${draftId}/run`, { confirmedRevision: 0, confirm: true });
  assert.equal(badRev.status, 400);
  assert.equal(badRev.body.code, 'draft_revision_invalid');

  const stale = await ctx.req('POST', `/api/drafts/${draftId}/run`, { confirmedRevision: 2, confirm: true });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'draft_stale');
  assert.equal(stale.body.currentRevision, 1);
  assert.match(stale.body.currentHash, /^[a-f0-9]{64}$/);

  // confirm 只记录不运行；幂等重复 confirm
  const confirmed = await ctx.req('POST', `/api/drafts/${draftId}/confirm`, {
    confirm: true,
    confirmedRevision: 1,
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.confirmation.reused, false);
  assert.equal(confirmed.body.draft.status, 'confirmed');
  const again = await ctx.req('POST', `/api/drafts/${draftId}/confirm`, {
    confirm: true,
    confirmedRevision: 1,
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.confirmation.reused, true);
  assert.equal(ctx.starts.length, 0, 'confirm 不运行');

  // 语义修改使确认失效；旧 revision 运行 -> draft_stale
  const patch = await ctx.req('PATCH', `/api/drafts/${draftId}`, {
    baseRevision: 1,
    title: '实现登录页（修订）',
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.draft.revision, 2);
  assert.equal(patch.body.draft.status, 'draft');
  assert.equal(patch.body.draft.confirmedRevision, null);
  const oldRun = await ctx.req('POST', `/api/drafts/${draftId}/run`, { confirmedRevision: 1, confirm: true });
  assert.equal(oldRun.status, 409);
  assert.equal(oldRun.body.code, 'draft_stale');

  // 布局修改也让 revision++，但语义哈希不变、确认保持有效
  const beforeHash = semanticHash((await ctx.req('GET', `/api/drafts/${draftId}`)).body.draft);
  await ctx.req('POST', `/api/drafts/${draftId}/confirm`, { confirm: true, confirmedRevision: 2 });
  const layout = await ctx.req('PATCH', `/api/drafts/${draftId}`, {
    baseRevision: 2,
    ops: [{ op: 'updateLayout', positions: { m1_task: { x: 120, y: 80 } } }],
  });
  assert.equal(layout.status, 200, JSON.stringify(layout.body));
  assert.equal(layout.body.draft.revision, 3);
  assert.equal(layout.body.draft.status, 'confirmed', '纯布局不使确认失效');
  assert.equal(semanticHash(layout.body.draft), beforeHash);

  // 旧 confirmedRevision=2 哈希一致仍可运行（record.revision <= current revision）
  const ran = await ctx.req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: 2,
    confirm: true,
    idempotencyKey: 'idem-key-0001',
  });
  assert.equal(ran.status, 201, JSON.stringify(ran.body));
  assert.equal(ctx.starts.length, 1);
  const run = ran.body.run;
  assert.match(run.id, /^run_/);
  assert.equal(run.draftId, draftId);
  assert.equal(run.draftRevision, 3);
  assert.equal(run.confirmedBy, 'local-user');
  assert.match(run.confirmedHash, /^[a-f0-9]{64}$/);
  assert.equal(run.graphVersion, 1);
  assert.equal(run.origin.kind, 'user');
  assert.equal(run.threadId, created.body.thread.id);
  assert.equal(run.turn, 1);
  assert.equal(ran.body.draft.status, 'consumed');
  assert.ok(ran.body.confirmation.hash);
  assert.equal(ctx.starts[0].options.runId, run.id, '确认门预分配 runId');

  // 幂等同 key 返回首次结果 200 reused
  const replay = await ctx.req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: 2,
    confirm: true,
    idempotencyKey: 'idem-key-0001',
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.reused, true);
  assert.equal(replay.body.run.id, run.id);
  assert.equal(ctx.starts.length, 1);

  // 活跃 run：重复 run -> turn_run_active；PATCH -> draft_running_readonly
  const activeRun = await ctx.req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: 3,
    confirm: true,
  });
  assert.ok([409].includes(activeRun.status));
  assert.ok(['turn_run_active', 'draft_already_consumed'].includes(activeRun.body.code));
  const readonly = await ctx.req('PATCH', `/api/drafts/${draftId}`, { baseRevision: 3, title: 'x' });
  assert.equal(readonly.status, 409);
  assert.equal(readonly.body.code, 'draft_running_readonly');

  // 终态后未带 rerun -> draft_already_consumed；带 rerun -> 新 Turn + 新 run
  ctx.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const consumed = await ctx.req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: 3,
    confirm: true,
  });
  assert.equal(consumed.status, 409);
  assert.equal(consumed.body.code, 'draft_already_consumed');
  assert.equal(consumed.body.runId, run.id);
  const rerun = await ctx.req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: 3,
    confirm: true,
    rerun: true,
  });
  assert.equal(rerun.status, 201, JSON.stringify(rerun.body));
  assert.equal(rerun.body.run.origin.kind, 'rerun');
  assert.equal(rerun.body.run.parentRunId, run.id);
  assert.equal(rerun.body.run.turn, 2);
  assert.equal(rerun.body.turn.turn, 2);
  assert.equal(ctx.starts.length, 2);

  // 审计包含关键事件且无正文
  const events = ctx.audits.map((a) => a.event);
  assert.ok(events.includes('draft.created'));
  assert.ok(events.includes('draft.confirmed'));
  assert.ok(events.includes('run.started'));
  assert.equal(JSON.stringify(ctx.audits).includes('实现登录页'), false, '审计不含 prompt 正文');
});

test('并发保护：并行两个 /run 仅一个启动；同 thread 活跃 run 阻止新轮运行', async (t) => {
  const ctx = await boot(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const made = ctx;
  // 替换 orchestrator.start 为慢启动，模拟并发窗口
  made.core.orchestrator.start = async (input, options = {}) => {
    made.starts.push({ input, options });
    await gate;
    const run = made.store.createRun(
      {
        prompt: input.prompt,
        mode: 'lead',
        cwd: input.cwd,
        harnessIds: input.harnessIds,
        threadId: input.thread?.id,
        turn: input.thread?.turn,
        draftId: input.draftId,
        draftRevision: input.draftRevision,
        confirmedBy: input.confirmedBy,
        confirmedAt: input.confirmedAt,
        confirmedHash: input.confirmedHash,
        origin: input.origin,
      },
      { id: options.runId || options.id },
    );
    return run;
  };
  const created = await ctx.req('POST', '/api/threads', {
    prompt: '并发任务',
    harnessIds: ['alpha'],
    cwd: ctx.dir,
  });
  const id = created.body.draft.id;
  const first = ctx.req('POST', `/api/drafts/${id}/run`, { confirmedRevision: 1, confirm: true });
  const second = ctx.req('POST', `/api/drafts/${id}/run`, { confirmedRevision: 1, confirm: true });
  // 等第二个请求先返回 409（第一个仍在 orchestrator.start 里等 gate）
  const early = await Promise.race([
    second.then((r) => ({ which: 'second', r })),
    first.then((r) => ({ which: 'first', r })),
  ]);
  assert.equal(early.r.status, 409, JSON.stringify(early));
  release();
  const [a, b] = await Promise.all([first, second]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], JSON.stringify([a.body, b.body]));
  const conflict = a.status === 409 ? a : b;
  assert.ok(['turn_run_active', 'draft_locked'].includes(conflict.body.code));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ctx.starts.length, 1, '只启动一次');
});

test('旧 API 兼容：/api/run 无 confirm 返回 202 草稿不启动；带 confirm 走同一门', async (t) => {
  const ctx = await boot(t);
  const planned = await ctx.req('POST', '/api/run', {
    prompt: '旧接口任务',
    harnessIds: ['alpha'],
    mode: 'broadcast',
    cwd: ctx.dir,
  });
  assert.equal(planned.status, 202, JSON.stringify(planned.body));
  assert.equal(planned.headers.get('x-icolink-deprecated'), 'legacy-run-api');
  assert.equal(planned.body.planned, true);
  assert.equal(planned.body.confirmRequired, true);
  assert.equal(planned.body.run, null);
  assert.equal(ctx.starts.length, 0);
  assert.ok(planned.body.draft.id);

  const confirmed = await ctx.req('POST', '/api/run', {
    prompt: '旧接口任务',
    harnessIds: ['alpha'],
    mode: 'broadcast',
    cwd: ctx.dir,
    confirm: true,
  });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.headers.get('x-icolink-deprecated'), 'legacy-run-api');
  assert.ok(confirmed.body.run.id);
  assert.equal(ctx.starts.length, 1);
});

test('草稿存储边界：损坏备份、历史文件名白名单、超限与链接拒绝', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'drafts.json');
  fs.writeFileSync(file, '{broken json');
  const store = new DraftStore(file, { dataDir: dir });
  const loaded = store.load();
  assert.equal(loaded.drafts.length, 0);
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('drafts.json.corrupt-')));
  const draft = store.create({
    graph: { tasks: [{ id: 'a', kind: 'agent', title: 't', description: 'x' }] },
  });
  assert.match(draft.id, /^drf_[a-z0-9]{12}$/);
  assert.equal(store.list().length, 1);
  // 历史文件名白名单：非法 draftId / revision 拒绝
  assert.throws(() => store.readHistory('../evil', 1), /草稿 id/);
  assert.throws(() => store.readHistory(draft.id, 0), /版本号/);
  // 历史快照与裁剪（最多 10）
  for (let rev = 1; rev <= 12; rev += 1) {
    store.writeHistory(
      { ...draft, revision: rev },
      { at: new Date().toISOString(), source: 'manual', summary: `v${rev}` },
    );
  }
  const files = store.listHistoryFiles(draft.id);
  assert.ok(files.length <= 10);
  assert.ok(
    files.some((f) => f.revision === 1),
    '保留 r1',
  );
  assert.ok(files.some((f) => f.revision === 12));
  // 单草稿 128KB 上限
  const huge = normalizeDraft({
    graph: {
      tasks: [
        {
          id: 'big',
          kind: 'agent',
          title: 'big',
          description: 'x'.repeat(4000),
          expectedOutput: Array(16).fill('y'.repeat(200)),
        },
      ],
    },
    prompt: 'p'.repeat(8000),
    rationale: {
      summary: 's',
      reasons: Array(8).fill({ code: 'x', text: 'r'.repeat(200) }),
      warnings: [],
      assignment: [],
    },
  });
  // 通过添加大量文本触发 >128KB 的原始存储边界（单节点描述/文本字段本身上限受控时走 store 检查）
  const oversized = {
    ...huge,
    id: newDraftId(),
    graph: {
      tasks: Array.from({ length: 32 }, (_, i) => ({
        id: `n${i}`,
        kind: 'agent',
        title: 't',
        description: 'z'.repeat(4000),
        expectedLines: [],
      })),
    },
  };
  const bigStore = new DraftStore(path.join(dir, 'big-drafts.json'), { dataDir: dir });
  bigStore.load();
  assert.throws(
    () => bigStore.put(oversized),
    (error) => error.code === 'draft_too_large',
  );
  // 越界路径（dataDir 外）拒绝
  const outsideStore = new DraftStore(
    path.join(os.tmpdir(), `icolink-outside-${Date.now()}`, 'drafts.json'),
    { dataDir: dir },
  );
  assert.throws(
    () => outsideStore.load(),
    (error) => error.code === 'draft_store_blocked',
  );
  // 符号链接拒绝（平台支持时）
  try {
    const target = path.join(dir, 'real-drafts.json');
    fs.writeFileSync(target, JSON.stringify({ schema: 1, drafts: [] }));
    const link = path.join(dir, 'link-drafts.json');
    fs.symlinkSync(target, link, 'file');
    const linkStore = new DraftStore(link, { dataDir: dir });
    assert.throws(
      () => linkStore.load(),
      (error) => error.code === 'draft_store_blocked',
    );
  } catch (error) {
    if (error?.code !== 'draft_store_blocked') {
      // Windows 无符号链接权限时跳过该断言
      if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) throw error;
    }
  }
});
