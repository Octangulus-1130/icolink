import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { getDraft, applyDraftPatch, patchDraft, undoDraft } from '../src/drafts/service.js';
import { semanticHash } from '../src/drafts/hash.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-draft-p2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(t) {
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
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        starts.push({ input, options });
        return store.createRun(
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
          },
          { id: options.runId || options.id },
        );
      },
      cancel: (id) => {
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id);
      },
    },
  };
  return { core, dir, store, drafts, threads, starts, audits };
}

async function boot(t) {
  const made = makeCore(t);
  const token = 'draft-p2-token';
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

function blankGraph() {
  return {
    tasks: [
      {
        id: 'n1',
        kind: 'agent',
        title: '实现功能',
        description: '实现登录页',
        assignedHarness: 'alpha',
        dependencies: [],
      },
      {
        id: 'n2',
        kind: 'agent',
        title: '编写测试',
        description: '编写测试用例',
        assignedHarness: 'beta',
        dependencies: ['n1'],
      },
    ],
  };
}

async function createDraft(req, overrides = {}) {
  const res = await req('POST', '/api/drafts', {
    source: 'blank',
    title: '示例草稿',
    prompt: '先实现再测试',
    graph: blankGraph(),
    defaults: { harnesses: HARNESSES, budget: { policy: 'stop', limits: { maxCostUsd: 1 } } },
    ...overrides,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

test('HTTP apply-patch 自然语言：preview 不落盘、apply bump/历史/事件/审计、requestId 幂等、409 不覆盖', async (t) => {
  const { req, drafts, audits, starts, core } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;
  const tid = created.draft.threadId;

  // preview
  const preview = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'preview',
    instruction: '把 n1 换成 gamma',
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.ok, true);
  assert.equal(preview.body.applied, false);
  assert.equal(preview.body.revision, 1);
  assert.equal(preview.body.ops.length, 1);
  assert.equal(preview.body.ops[0].op, 'updateNode');
  assert.equal(preview.body.diff.impact.risk, 'low');
  assert.equal(preview.body.draftPreview.graph.tasks.find((n) => n.id === 'n1').assignedHarness, 'gamma');
  assert.equal(preview.body.impact.requiresRiskAck, false);
  assert.equal(drafts.get(id).revision, 1, 'preview 不落盘不 bump');
  assert.equal(getDraft(core, id).draft.graph.tasks[0].assignedHarness, 'alpha');

  // apply
  const applied = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成 gamma',
    requestId: 'req-nlp-0001',
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.ok, true);
  assert.equal(applied.body.applied, true);
  assert.equal(applied.body.revision, 2);
  assert.equal(applied.body.draft.graph.tasks.find((n) => n.id === 'n1').assignedHarness, 'gamma');
  assert.equal(applied.body.source, 'nl');
  assert.equal(drafts.get(id).history.at(-1).source, 'patch');
  assert.ok(audits.some((a) => a.event === 'draft.patch_applied' && a.detail.risk === 'low'));
  assert.ok(audits.some((a) => a.event === 'draft.patch_applied' && a.detail.source === 'nl'));
  const events = core.threadEvents.recent(tid, { afterSeq: 0 }).events.map((e) => e.type);
  assert.ok(events.includes('draft.patch_applied'));
  assert.ok(events.includes('draft.updated'));
  assert.ok(events.includes('graph.node') || events.includes('graph.snapshot'));

  // requestId 幂等：不重复 bump
  const replay = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    instruction: '把 n1 换成 beta',
    requestId: 'req-nlp-0001',
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.reused, true);
  assert.equal(replay.body.revision, 2);
  assert.equal(drafts.get(id).revision, 2);

  // 旧 baseRevision → 409 draft_stale，带 currentRevision/currentHash，不覆盖
  const stale = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成 beta',
    requestId: 'req-nlp-0002',
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'draft_stale');
  assert.equal(stale.body.currentRevision, 2);
  assert.match(stale.body.currentHash, /^[a-f0-9]{64}$/);
  assert.equal(drafts.get(id).graph.tasks.find((n) => n.id === 'n1').assignedHarness, 'gamma');
  assert.equal(starts.length, 0, '改图不启动运行');
});

test('HTTP apply-patch 结构化 ops：事务性、禁止字段、混合输入、校验失败不落盘', async (t) => {
  const { req, drafts, audits } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;

  // 第 2 个 op 失败 → 第 1 个不生效
  const tx = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [
      { op: 'updateNode', id: 'n1', patch: { title: '改名' } },
      { op: 'removeNode', id: 'missing' },
    ],
  });
  assert.equal(tx.status, 422);
  assert.equal(tx.body.code, 'patch_invalid');
  assert.equal(drafts.get(id).revision, 1);
  assert.equal(drafts.get(id).graph.tasks[0].title, '实现功能');
  assert.ok(audits.some((a) => a.event === 'draft.patch_rejected' && a.detail.code === 'patch_invalid'));
  assert.ok(!JSON.stringify(audits).includes('改名'), '审计不写入长文本/正文');

  const forbidden = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'updateNode', id: 'n1', patch: { fullAccess: true } }],
  });
  assert.equal(forbidden.status, 422);
  assert.equal(forbidden.body.code, 'patch_field_forbidden');

  const mixed = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'updateLayout', positions: {} }],
    instruction: '把 n1 换成 gamma',
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, 'patch_mixed_input');

  const unknown = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'setConfirmed', confirm: true }],
  });
  assert.equal(unknown.status, 422);
  assert.equal(unknown.body.code, 'patch_unsupported');

  const cycle = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'addEdge', from: 'n2', to: 'n1' }],
  });
  assert.equal(cycle.status, 422);
  assert.equal(drafts.get(id).revision, 1);

  const invalidNl = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成不存在',
  });
  assert.equal(invalidNl.status, 422);
  assert.equal(invalidNl.body.code, 'patch_unknown_harness');
  assert.ok(Array.isArray(invalidNl.body.candidates));
  assert.equal(drafts.get(id).revision, 1);
});

test('风险分级与 riskAck：high 需确认、预算显著提高/触发器/删多节点；medium 单删；low 单字段', async (t) => {
  const { req } = await boot(t);
  const created = await createDraft(req, {
    graph: {
      tasks: [
        ...blankGraph().tasks,
        {
          id: 'n3',
          kind: 'agent',
          title: '部署',
          description: '部署上线',
          assignedHarness: 'gamma',
          dependencies: ['n2'],
        },
      ],
    },
  });
  const id = created.draft.id;

  const remove2 = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'preview',
    ops: [
      { op: 'removeNode', id: 'n3', cascade: true },
      { op: 'removeNode', id: 'n2', cascade: true },
    ],
  });
  assert.equal(remove2.status, 200);
  assert.equal(remove2.body.impact.risk, 'high');
  assert.equal(remove2.body.impact.requiresRiskAck, true);
  assert.ok(remove2.body.impact.riskReasons.includes('removed_multiple_nodes'));

  const denied = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'removeNode', id: 'n3', cascade: true }],
    riskAck: false,
  });
  // 单删节点是 medium，无需 riskAck，可直接应用（验证低门槛）
  assert.equal(denied.status, 200, JSON.stringify(denied.body));
  assert.equal(denied.body.impact.risk, 'medium');
  assert.equal(denied.body.revision, 2);

  const highDenied = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    ops: [
      { op: 'removeNode', id: 'n2', cascade: true },
      {
        op: 'addNode',
        node: { id: 'x1', kind: 'agent', title: '新1', description: 'd', dependencies: ['n1'] },
      },
      {
        op: 'addNode',
        node: { id: 'x2', kind: 'agent', title: '新2', description: 'd', dependencies: ['n1'] },
      },
      {
        op: 'addNode',
        node: { id: 'x3', kind: 'agent', title: '新3', description: 'd', dependencies: ['n1'] },
      },
      {
        op: 'addNode',
        node: { id: 'x4', kind: 'agent', title: '新4', description: 'd', dependencies: ['n1'] },
      },
      {
        op: 'addNode',
        node: { id: 'x5', kind: 'agent', title: '新5', description: 'd', dependencies: ['n1'] },
      },
    ],
  });
  assert.equal(highDenied.status, 422);
  assert.equal(highDenied.body.code, 'patch_confirm_required');
  assert.equal(highDenied.body.impact.risk, 'high');
  const acked = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    ops: [
      {
        op: 'updateBudget',
        budget: { policy: 'stop', limits: { maxCostUsd: 5 } },
      },
    ],
  });
  assert.equal(acked.status, 422, '预算 1→5 超过 1.5 倍属于 high');
  assert.equal(acked.body.code, 'patch_confirm_required');
  const budgetAck = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    riskAck: true,
    ops: [{ op: 'updateBudget', budget: { policy: 'stop', limits: { maxCostUsd: 5 } } }],
  });
  assert.equal(budgetAck.status, 200, JSON.stringify(budgetAck.body));
  assert.equal(budgetAck.body.impact.risk, 'high');

  // 触发器属于 high（新增/修改/删除都需要 riskAck）
  const triggerPreview = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: budgetAck.body.revision,
    mode: 'preview',
    instruction: '加一个手动触发器',
  });
  assert.equal(triggerPreview.status, 200, JSON.stringify(triggerPreview.body));
  assert.equal(triggerPreview.body.impact.risk, 'high');
  assert.ok(triggerPreview.body.impact.riskReasons.includes('trigger_changed'));
  const triggerApplied = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: budgetAck.body.revision,
    mode: 'apply',
    instruction: '加一个手动触发器',
    riskAck: true,
  });
  assert.equal(triggerApplied.status, 200, JSON.stringify(triggerApplied.body));
  const removeTrigger = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: triggerApplied.body.revision,
    mode: 'preview',
    ops: [{ op: 'removeNode', id: 'trg1', cascade: true }],
  });
  assert.equal(removeTrigger.status, 200, JSON.stringify(removeTrigger.body));
  assert.equal(removeTrigger.body.impact.risk, 'high', '删除唯一 trigger 也必须 high');
  assert.ok(removeTrigger.body.impact.riskReasons.includes('trigger_changed'));
});

test('removeNode cascade 传递清理下游 verify/condition 引用，不留悬空依赖', async (t) => {
  const { req, drafts } = await boot(t);
  const created = await req('POST', '/api/drafts', {
    source: 'blank',
    prompt: '级联测试',
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: 'do a', assignedHarness: 'alpha' },
        {
          id: 'v',
          kind: 'verify',
          title: '验证',
          description: '验证 A',
          assignedHarness: 'beta',
          dependencies: ['a'],
        },
        {
          id: 'b',
          kind: 'agent',
          title: 'B',
          description: 'do b',
          assignedHarness: 'gamma',
          dependencies: ['v'],
        },
      ],
    },
    defaults: { harnesses: HARNESSES },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.draft.id;
  const res = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    riskAck: true,
    ops: [{ op: 'removeNode', id: 'a', cascade: true }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const tasks = drafts.get(id).graph.tasks;
  assert.equal(
    tasks.some((n) => n.id === 'a' || n.id === 'v'),
    false,
  );
  const b = tasks.find((n) => n.id === 'b');
  assert.deepEqual(b.dependencies, []);
});

test('确认失效语义：布局更新保持确认、语义改动失效、undo 失效；乐观并发与幂等', async (t) => {
  const { req, drafts, starts } = await boot(t);
  const a = await createDraft(req);
  const id = a.draft.id;

  const confirm = await req('POST', `/api/drafts/${id}/confirm`, { confirm: true, confirmedRevision: 1 });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  assert.equal(confirm.body.draft.status, 'confirmed');
  const hash1 = confirm.body.confirmation.hash;
  assert.equal(hash1, semanticHash(drafts.get(id)));

  // 纯布局改动：revision++ 但语义哈希不变、确认保持
  const layout = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'updateLayout', positions: { n1: { x: 120, y: 80 } } }],
  });
  assert.equal(layout.status, 200, JSON.stringify(layout.body));
  assert.equal(layout.body.revision, 2);
  assert.equal(layout.body.draft.status, 'confirmed');
  assert.equal(layout.body.draft.confirmedRevision, 1);
  assert.equal(layout.body.draft.confirmedHash, hash1);
  assert.equal(semanticHash(drafts.get(id)), hash1);

  // 语义改动使确认失效（即使还是旧确认 revision 也不能再 run）
  const semantic = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    instruction: '把 n1 换成 gamma',
  });
  assert.equal(semantic.status, 200, JSON.stringify(semantic.body));
  assert.equal(semantic.body.revision, 3);
  assert.equal(semantic.body.draft.confirmedRevision, null);
  assert.equal(semantic.body.draft.confirmedHash, null);
  assert.equal(semantic.body.draft.status, 'draft');
  const runOld = await req('POST', `/api/drafts/${id}/run`, {
    confirmedRevision: 1,
    confirm: true,
  });
  assert.equal(runOld.status, 409);
  assert.ok(['draft_stale', 'draft_unconfirmed'].includes(runOld.body.code));
  assert.equal(starts.length, 0);

  // 重新确认并运行（布局后的 revision 语义一致：确认 v2 记录仍可用 v2）
  const confirm2 = await req('POST', `/api/drafts/${id}/confirm`, { confirm: true, confirmedRevision: 3 });
  assert.equal(confirm2.status, 200, JSON.stringify(confirm2.body));
  const run = await req('POST', `/api/drafts/${id}/run`, { confirmedRevision: 3, confirm: true });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(starts.length, 1);
});

test('运行态边界：运行中只读 409、target:new-draft 另存新草稿并新 Turn、不改原运行', async (t) => {
  const { req, drafts, threads, starts, audits } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;
  const tid = created.draft.threadId;
  const run = await req('POST', `/api/drafts/${id}/run`, {
    confirmedRevision: 1,
    confirm: true,
  });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(starts.length, 1);

  const patch = await req('PATCH', `/api/drafts/${id}`, { baseRevision: 1, title: '改名' });
  assert.equal(patch.status, 409);
  assert.equal(patch.body.code, 'draft_running_readonly');

  const preview = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'preview',
    instruction: '加一步独立复核',
  });
  assert.equal(preview.status, 200, 'preview 允许基于运行快照预览');
  const apply = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '加一步独立复核',
  });
  assert.equal(apply.status, 409);
  assert.equal(apply.body.code, 'draft_running_readonly');

  const newDraft = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '加一步独立复核',
    target: 'new-draft',
    requestId: 'req-newdraft-0001',
  });
  assert.equal(newDraft.status, 201, JSON.stringify(newDraft.body));
  assert.equal(newDraft.body.ok, true);
  assert.equal(newDraft.body.applied, true);
  assert.equal(newDraft.body.impact.appliesToRun, false);
  assert.notEqual(newDraft.body.draft.id, id);
  assert.equal(newDraft.body.draft.revision, 1);
  assert.equal(newDraft.body.draft.derivedFromDraftId, id);
  assert.equal(newDraft.body.draft.source, 'run-snapshot');
  assert.equal(newDraft.body.draft.threadId, tid);
  assert.equal(drafts.get(id).revision, 1, '原草稿不被修改');
  assert.equal(drafts.get(id).consumedByRunId, run.body.run.id);
  const thread = threads.get(tid);
  assert.ok(thread.turns.length >= 2);
  assert.equal(thread.turns.at(-1).draftId, newDraft.body.draft.id);
  assert.equal(thread.turns.at(-1).turn, 2);
  assert.ok(audits.some((a) => a.event === 'draft.created'));

  // 同 requestId 重放返回同一新草稿
  const replay = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '加一步独立复核',
    target: 'new-draft',
    requestId: 'req-newdraft-0001',
  });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.body.reused, true);
  assert.equal(replay.body.draft.id, newDraft.body.draft.id);
});

test('PATCH /api/drafts/:id 与 apply-patch 统一管线：混合拒绝、统一风险/校验、invalid 半成品禁止确认', async (t) => {
  const { req, drafts } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;

  const mixed = await req('PATCH', `/api/drafts/${id}`, { baseRevision: 1, graph: blankGraph(), ops: [] });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, 'patch_mixed_input');

  const patchOps = await req('PATCH', `/api/drafts/${id}`, {
    baseRevision: 1,
    ops: [{ op: 'updateNode', id: 'n1', patch: { assignedHarness: 'gamma' } }],
  });
  assert.equal(patchOps.status, 200, JSON.stringify(patchOps.body));
  assert.equal(patchOps.body.changed, true);
  assert.equal(patchOps.body.diff.impact.risk, 'low');
  assert.equal(patchOps.body.draft.revision, 2);
  assert.equal(patchOps.body.draft.graph.tasks[0].assignedHarness, 'gamma');

  const stale = await req('PATCH', `/api/drafts/${id}`, { baseRevision: 1, title: 'x' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'draft_stale');

  // 高风险 PATCH 需要 riskAck
  const high = await req('PATCH', `/api/drafts/${id}`, {
    baseRevision: 2,
    riskAck: true,
    graph: {
      tasks: [
        {
          id: 'only',
          kind: 'agent',
          title: '只剩一个',
          description: 'd',
          assignedHarness: 'alpha',
        },
      ],
    },
  });
  // 替换整图（删 2 个节点）属于 high，riskAck 后允许应用
  assert.equal(high.status, 200, JSON.stringify(high.body));
  assert.equal(high.body.diff.impact.risk, 'high');

  // 不合法但非硬上限：默认保存并返回 validation.ok=false，确认时被拒
  const invalid = await req('PATCH', `/api/drafts/${id}`, {
    baseRevision: high.body.draft.revision,
    graph: {
      tasks: [{ id: 'a', kind: 'agent', title: 'A', description: 'd', dependencies: ['missing'] }],
    },
  });
  assert.equal(invalid.status, 200, JSON.stringify(invalid.body));
  assert.equal(invalid.body.validation.ok, false);
  assert.equal(invalid.body.draft.revision, 4);
  const confirm = await req('POST', `/api/drafts/${id}/confirm`, { confirm: true });
  assert.equal(confirm.status, 400);
  assert.ok(['draft_dangling_ref', 'draft_invalid'].includes(confirm.body.code));

  // strict 模式直接拒绝且不落盘
  const strict = await req('PATCH', `/api/drafts/${id}`, {
    baseRevision: 4,
    strict: true,
    graph: {
      tasks: [{ id: 'a', kind: 'agent', title: 'A', description: 'd', dependencies: ['missing'] }],
    },
  });
  assert.equal(strict.status, 400);
  assert.equal(drafts.get(id).revision, 4);
});

test('版本/撤销/差异/恢复/分叉/历史快照：单调 revision、确认失效、redo 与 404', async (t) => {
  const { req, drafts, audits } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;

  const r2 = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成 gamma',
    requestId: 'req-ver-0001',
  });
  assert.equal(r2.status, 200);
  const r3 = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    instruction: '把 n2 换成 gamma',
    requestId: 'req-ver-0002',
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.revision, 3);

  const history = await req('GET', `/api/drafts/${id}/history`);
  assert.equal(history.status, 200);
  assert.equal(history.body.currentRevision, 3);
  assert.ok(history.body.items.some((i) => i.revision === 1));
  assert.ok(history.body.items.some((i) => i.revision === 3 && i.current === true));
  const versions = await req('GET', `/api/drafts/${id}/versions`);
  assert.equal(versions.status, 200);
  assert.ok(Array.isArray(versions.body.versions));

  const v1 = await req('GET', `/api/drafts/${id}/history/1`);
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.equal(v1.body.draft.graph.tasks[0].assignedHarness, 'alpha');
  assert.equal((await req('GET', `/api/drafts/${id}/history/99`)).status, 404);

  const diff = await req('GET', `/api/drafts/${id}/diff?from=1&to=3`);
  assert.equal(diff.status, 200, JSON.stringify(diff.body));
  assert.equal(diff.body.from, 1);
  assert.equal(diff.body.to, 3);
  assert.equal(diff.body.diff.nodes.changed.length, 2);

  // 确认 v3 后 undo → 新 revision 4，确认失效
  await req('POST', `/api/drafts/${id}/confirm`, { confirm: true, confirmedRevision: 3 });
  const undo = await req('POST', `/api/drafts/${id}/undo`, { baseRevision: 3, toRevision: 1 });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(undo.body.revision, 4);
  assert.equal(undo.body.restoredFrom, 1);
  assert.equal(undo.body.draft.confirmedRevision, null);
  assert.equal(undo.body.draft.graph.tasks[0].assignedHarness, 'alpha');
  assert.equal(undo.body.draft.graph.tasks[1].assignedHarness, 'beta');
  assert.equal(drafts.get(id).history.at(-1).source, 'undo');
  assert.ok(audits.some((a) => a.event === 'draft.updated' && a.detail.source === 'undo'));

  // redo：恢复到 v3 内容形成新 v5
  const redo = await req('POST', `/api/drafts/${id}/undo`, { baseRevision: 4, toRevision: 3 });
  assert.equal(redo.status, 200, JSON.stringify(redo.body));
  assert.equal(redo.body.revision, 5);
  assert.equal(redo.body.draft.graph.tasks[0].assignedHarness, 'gamma');

  const badTo = await req('POST', `/api/drafts/${id}/undo`, { baseRevision: 5, toRevision: 9 });
  assert.equal(badTo.status, 400);
  assert.equal(badTo.body.code, 'draft_revision_invalid');

  const staleUndo = await req('POST', `/api/drafts/${id}/undo`, { baseRevision: 1 });
  assert.equal(staleUndo.status, 409);
  assert.equal(staleUndo.body.code, 'draft_stale');

  const fork = await req('POST', `/api/drafts/${id}/fork`, { baseRevision: 5 });
  assert.equal(fork.status, 201, JSON.stringify(fork.body));
  assert.notEqual(fork.body.draft.id, id);
  assert.equal(fork.body.draft.revision, 1);
  assert.equal(fork.body.draft.derivedFromDraftId, id);
  assert.equal(fork.body.draft.confirmedRevision, null);

  // 直接 service undo 也一致
  const direct = await undoDraft({ ...{ drafts } }, id, { baseRevision: 5 });
  assert.ok(direct.revision > 5);
});

test('计划重规划 /replan 与 apply-patch “重新规划”：预览不落盘、应用新 revision、绝不启动 run', async (t) => {
  const { req, drafts, starts } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;

  const preview = await req('POST', `/api/drafts/${id}/replan`, {
    baseRevision: 1,
    mode: 'preview',
    instruction: '拆成三个步骤',
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.ok, true);
  assert.equal(preview.body.applied, false);
  assert.equal(preview.body.revision, 1);
  assert.ok(preview.body.proposedDraft);
  assert.ok(preview.body.plan);
  assert.equal(starts.length, 0, '重规划不启动运行');
  assert.equal(drafts.get(id).revision, 1);

  const viaApply = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '重新规划一下',
  });
  assert.equal(viaApply.status, 200, JSON.stringify(viaApply.body));
  assert.equal(viaApply.body.applied, false);
  assert.equal(viaApply.body.ok, true);
  assert.ok(viaApply.body.proposedDraft);
  assert.equal(drafts.get(id).revision, 1, 'apply-patch 里的重规划只返回预览提案');

  const applied = await req('POST', `/api/drafts/${id}/replan`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '拆成三个步骤',
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.ok, true);
  assert.equal(applied.body.applied, true);
  assert.equal(applied.body.revision, 2);
  assert.equal(applied.body.draft.confirmedRevision, null);
  assert.equal(drafts.get(id).history.at(-1).source, 'replan');
  assert.equal(starts.length, 0);

  const newDraft = await req('POST', `/api/drafts/${id}/replan`, {
    baseRevision: 2,
    mode: 'apply',
    target: 'new-draft',
    instruction: '单任务即可',
  });
  assert.equal(newDraft.status, 201, JSON.stringify(newDraft.body));
  assert.equal(newDraft.body.created, true);
  assert.notEqual(newDraft.body.draft.id, id);
  assert.equal(newDraft.body.draft.derivedFromDraftId, id);
  assert.equal(drafts.get(id).revision, 2);
});

test('事务性 apply 与旧服务直接调用兼容：applyDraftPatch/patchDraft 不启动 run', async (t) => {
  const { core, req } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;
  const res = await applyDraftPatch(core, id, {
    baseRevision: 1,
    mode: 'apply',
    ops: [{ op: 'updateParticipant', nodeId: 'missing', action: 'add', harnessId: 'gamma' }],
  }).catch((e) => e);
  assert.equal(res.code, 'patch_invalid');
  const patched = await patchDraft(core, id, { baseRevision: 1, title: '新标题' });
  assert.equal(patched.changed, true);
  assert.equal(patched.draft.title, '新标题');
  assert.equal(patched.draft.revision, 2);
});
