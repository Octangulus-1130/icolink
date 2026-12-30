import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { planDraft } from '../src/planner/index.js';
import { scoreComplexity, THRESHOLDS } from '../src/planner/complexity.js';
import { parsePlannerJson, expandPlanBlocks } from '../src/planner/parse.js';
import { getModule, instantiateModule, listModules, validateModuleParams } from '../src/modules/registry.js';
import { validateDraftGraph } from '../src/drafts/validate.js';
import { expandComposites } from '../src/drafts/expand.js';
import { createThreadWithPlan, patchDraft, applyDraftPatch, undoDraft } from '../src/drafts/service.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

const ROSTER = [
  { id: 'alpha', name: 'Alpha', detected: true },
  { id: 'beta', name: 'Beta', detected: true },
  { id: 'gamma', name: 'Gamma', detected: true },
];

function fakeCore(t, { llmCall = null } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-plan-p1-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const audits = [];
  const store = new Store(path.join(dir, 'sessions.json'));
  const core = {
    dir,
    store,
    drafts,
    threads,
    audits,
    audit: { append: (r) => audits.push(r) },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      },
      mergeHarnesses: () => ROSTER.map((r) => ({ merged: { ...r } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async () => {
        throw new Error('planner must not start runs');
      },
    },
  };
  if (llmCall) core.__plannerLlmCall = llmCall;
  return core;
}

function baseRequest(overrides = {}) {
  return {
    prompt: '写一个简短总结',
    harnessIds: ['alpha'],
    roster: ROSTER,
    capabilityProfiles: {},
    target: { projectId: '', cwd: '', workspace: '' },
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
    ...overrides,
  };
}

test('复杂度判定：信号累加、阈值与强制模式', () => {
  const simple = scoreComplexity('帮我写一段说明', { roster: ROSTER, harnessIds: ['alpha'] });
  assert.equal(simple.level, 'simple');
  assert.ok(simple.score <= THRESHOLDS.simpleMax);
  const discuss = scoreComplexity('让 Alpha 和 Beta 讨论两轮找共识', {
    roster: ROSTER,
    harnessIds: ['alpha', 'beta'],
  });
  assert.ok(discuss.score >= 4);
  assert.equal(discuss.level, 'complex');
  const mod = scoreComplexity('并行对比两版实现方案', { roster: ROSTER, harnessIds: ['alpha'] });
  assert.equal(mod.level, 'module');
  const forced = scoreComplexity('随便', { roster: ROSTER, moduleId: 'mod_single_task' });
  assert.equal(forced.level, 'module');
  assert.equal(forced.forced, 'module');
});

test('Planner 快路径：单任务/讨论/并行/复核/计划执行/旧模式映射均不调用 LLM', async (t) => {
  let calls = 0;
  const core = fakeCore(t, {
    llmCall: async () => {
      calls += 1;
      return { ok: true, text: '{}' };
    },
  });
  const cases = [
    { prompt: '写一个简短总结', harnessIds: ['alpha'], expectRule: 'single', expectMode: 'fast-path' },
    {
      prompt: '让 Alpha 和 Beta 讨论两轮找共识',
      harnessIds: [],
      expectRule: 'discuss_rounds',
      expectMode: 'module',
    },
    {
      prompt: '让 Alpha 和 Beta 各写一版方案对比',
      harnessIds: [],
      expectRule: 'parallel_compare',
      expectMode: 'module',
    },
    {
      prompt: 'Alpha 实现后让 Beta 独立复核，最多改两轮',
      harnessIds: [],
      expectRule: 'review_loop',
      expectMode: 'module',
    },
    {
      prompt: '先计划，Alpha 和 Beta 并行实现，Gamma 独立测试后汇总',
      harnessIds: [],
      expectRule: 'plan_parallel_review',
      expectMode: 'module',
    },
    { prompt: '让不存在的人复核', harnessIds: [], expectRule: 'review_loop', expectMode: 'module' },
  ];
  for (const item of cases) {
    const res = await planDraft(core, baseRequest({ prompt: item.prompt, harnessIds: item.harnessIds }));
    assert.equal(res.ok, true);
    assert.equal(res.plan.ruleId, item.expectRule, `${item.prompt} -> ${JSON.stringify(res.plan)}`);
    assert.equal(res.plan.mode, item.expectMode);
    assert.equal(res.plan.llm, null);
    assert.equal(res.plan.estimates.planningCalls, 0);
    assert.equal(res.draft.graph.tasks.length >= 1, true);
    const check = validateDraftGraph(res.draft.graph.tasks, { harnessIds: ['alpha', 'beta', 'gamma'] });
    assert.equal(check.ok, true, `${item.prompt}: ${JSON.stringify(check.problems)}`);
  }
  // 讨论计划：panel 块 + 黑板强制说明 + 确定性
  const panel = await planDraft(
    core,
    baseRequest({ prompt: '让 Alpha 和 Beta 讨论两轮找共识，让 Gamma 复核后总结', harnessIds: [] }),
  );
  const panelBlock = panel.draft.graph.tasks.find((n) => n.kind === 'panel');
  assert.ok(panelBlock, JSON.stringify(panel.draft.graph.tasks));
  assert.equal(panelBlock.params.maxRounds, 2);
  assert.equal(panelBlock.params.participants.length, 2);
  assert.ok(panelBlock.params.participants.every((p) => p.harnessId));
  assert.equal(panel.draft.rationale.modules[0], 'mod_panel_discuss');
  assert.equal(panel.draft.rationale.estimates.minAgentCalls >= 4, true);
  assert.equal(panel.plan.llm, null);
  assert.equal(calls, 0, '快路径不调用 LLM');
  // 确定性
  const again = await planDraft(
    core,
    baseRequest({ prompt: '让 Alpha 和 Beta 讨论两轮找共识，让 Gamma 复核后总结', harnessIds: [] }),
  );
  assert.deepEqual(again.draft.graph, panel.draft.graph);
  // 未知名称自动补足并 warning
  const unknown = await planDraft(
    core,
    baseRequest({ prompt: '讨论两轮找共识后总结', harnessIds: ['alpha'] }),
  );
  assert.ok(
    unknown.draft.rationale.warnings.some((w) =>
      [
        'harness_auto_filled',
        'token_unresolved',
        'selected_subset_insufficient',
        'selected_subset_missing_reviewer',
      ].includes(w.code),
    ),
  );
  // planMode single 强制单节点
  const forced = await planDraft(
    core,
    baseRequest({ prompt: '让 Alpha 和 Beta 讨论两轮找共识', harnessIds: [], planMode: 'single' }),
  );
  assert.equal(forced.plan.mode, 'fast-path');
  assert.equal(forced.plan.ruleId, 'single');
  assert.equal(forced.draft.graph.tasks.length, 1);
});

test('Planner 模组实例化：首批 6 个 + mod_relay 均过校验并可编译', () => {
  for (const id of [
    'mod_single_task',
    'mod_parallel_compare',
    'mod_review_revise',
    'mod_panel_discuss',
    'mod_plan_execute_summary',
    'mod_broadcast',
    'mod_relay',
  ]) {
    assert.ok(getModule(id), id);
    const bad = validateModuleParams(id, { nope: 1 });
    assert.equal(bad.ok, false, `${id} 应拒绝未知字段`);
  }
  assert.equal(listModules().length >= 7, true);
  const ctx = { prompt: '实现功能', roster: ROSTER, harnessIds: [] };
  for (const id of [
    'mod_parallel_compare',
    'mod_review_revise',
    'mod_panel_discuss',
    'mod_plan_execute_summary',
    'mod_broadcast',
    'mod_relay',
  ]) {
    const inst = instantiateModule(id, {}, ctx, 'm1');
    assert.equal(inst.ok, true, `${id}: ${inst.problems?.join(';')}`);
    assert.ok(inst.nodes.length >= 1);
    const check = validateDraftGraph(inst.nodes, { harnessIds: ['alpha', 'beta', 'gamma'] });
    assert.equal(check.ok, true, `${id}: ${JSON.stringify(check.problems)}`);
    const exp = expandComposites(inst.nodes, { harnessIds: ['alpha', 'beta', 'gamma'], problems: [] });
    assert.equal(exp.problems.length, 0, `${id}: ${JSON.stringify(exp.problems)}`);
    assert.ok(exp.tasks.some((n) => n.kind === 'agent'));
  }
  // panel 模组 → panel 节点 → 展开等价
  const panel = instantiateModule(
    'mod_panel_discuss',
    { topic: 'T', maxRounds: 1, participants: [{ harnessId: 'alpha' }, { harnessId: 'beta' }] },
    ctx,
    'm1',
  );
  assert.equal(panel.nodes[0].kind, 'panel');
  const expanded = expandComposites(panel.nodes, { harnessIds: ['alpha', 'beta'], problems: [] });
  assert.equal(expanded.tasks.filter((n) => n.kind === 'agent').length, 3, '2 参与者 + 1 主持人');
  // 模组输出校验失败（无可用 harness 的 panel 仍可由 autoAssign 处理）
  const single = instantiateModule('mod_single_task', { harnessId: 'beta' }, ctx, 'm1');
  assert.equal(single.nodes[0].assignedHarness, 'beta');
  assert.equal(single.nodes[0].id, 'm1_task');
});

test('Planner LLM：仅一次调用、成功生成计划、审计且不创建 run', async (t) => {
  let calls = 0;
  const llmOutput = JSON.stringify({
    title: '架构对比与重构方案',
    summary: '先对比两版架构，再给出实施方案并独立复核',
    rationale: { summary: '并行对比两版实现后汇总，再独立复核', reasons: ['需求要求对比与复核'] },
    nodes: [
      {
        id: 'n1',
        kind: 'agent',
        title: '对比两版架构',
        description: '分别梳理两版架构的优缺点、改动范围与风险。',
        assignedHarness: 'alpha',
        dependencies: [],
      },
      {
        id: 'n2',
        kind: 'agent',
        title: '起草重构实施方案',
        description: '根据对比结论给出分阶段重构步骤与验收标准。',
        assignedHarness: 'beta',
        dependencies: ['n1'],
      },
      {
        id: 'n3',
        kind: 'agent',
        title: '独立复核方案',
        description: '独立检查方案是否覆盖风险与验收点，指出遗漏。',
        assignedHarness: 'gamma',
        dependencies: ['n2'],
      },
    ],
  });
  const core = fakeCore(t, {
    llmCall: async () => {
      calls += 1;
      return {
        ok: true,
        text: `\`\`\`json\n${llmOutput}\n\`\`\``,
        usage: { tokens: 120, costUsd: 0.01, source: 'measured', costSource: 'measured' },
        durationMs: 12,
      };
    },
  });
  const request = baseRequest({
    prompt:
      '先调研对比两版架构并规划完整实现，再独立复核、讨论两轮找共识，让 alpha beta gamma 一起，完整实现重构',
    harnessIds: [],
  });
  const result = await planDraft(core, request);
  assert.equal(calls, 1, '最多调用一次');
  assert.equal(result.ok, true);
  assert.equal(result.plan.mode, 'llm', JSON.stringify(result.plan));
  assert.equal(result.plan.llm.harnessId, 'alpha');
  assert.equal(result.plan.llm.attempts, 1);
  assert.equal(result.plan.llm.usage.tokens, 120);
  assert.equal(result.plan.llm.usage.tokensSource, 'measured');
  assert.equal(result.draft.planner.mode, 'llm');
  assert.equal(result.draft.planner.fallback, null);
  assert.equal(result.draft.graph.tasks.length, 3, '复杂任务生成 3 步具体计划');
  assert.ok(result.draft.graph.tasks.every((n) => n.title && !n.title.includes('先调研对比两版架构')));
  const audit = core.audits.find((a) => a.event === 'planner.planned');
  assert.ok(audit);
  assert.equal(audit.type, 'planner');
  assert.equal(audit.detail.mode, 'llm');
  assert.equal(audit.detail.harnessId, 'alpha');
  assert.equal(JSON.stringify(audit).includes('调研对比'), false, '审计不含 prompt 正文');
  assert.equal(core.store.list().length, 0, '规划不创建 run');
});

test('Planner LLM 失败/非法/超时/关闭：失败重试一次后回退通用多步草稿并说明原因', async (t) => {
  const prompt =
    '先调研对比两版架构并规划完整实现，再独立复核、讨论两轮找共识，让 alpha beta gamma 一起，完整实现重构';
  const scenarios = [
    {
      name: 'invalid',
      expectCalls: 2,
      call: async () => ({ ok: true, text: 'not json' }),
      expect: 'invalid_output',
    },
    {
      name: 'illegal-block',
      expectCalls: 2,
      call: async () => ({
        ok: true,
        text: JSON.stringify({ blocks: [{ moduleId: 'mod_missing', params: {} }] }),
      }),
      expect: 'invalid_output',
    },
    {
      name: 'throw',
      expectCalls: 2,
      call: async () => {
        throw new Error('boom');
      },
      expect: 'error',
    },
    {
      name: 'timeout',
      expectCalls: 1,
      call: async () => ({ ok: false, code: 'timeout', message: '超时' }),
      expect: 'timeout',
    },
  ];
  for (const item of scenarios) {
    let calls = 0;
    const core = fakeCore(t, {
      llmCall: async (args) => {
        calls += 1;
        return item.call(args);
      },
    });
    const res = await planDraft(core, baseRequest({ prompt, harnessIds: [] }));
    assert.equal(
      calls,
      item.expectCalls,
      `${item.name} ${item.expectCalls === 1 ? '超时不自动重试（避免超过请求超时）' : '失败重试一次后回退（连续失败）'}`,
    );
    assert.equal(res.ok, true);
    assert.equal(res.plan.mode, 'fallback', `${item.name}: ${JSON.stringify(res.plan)}`);
    assert.equal(res.plan.fallback.from, 'llm');
    assert.equal(res.plan.fallback.reason, item.expect);
    assert.equal(res.draft.planner.mode, 'fast-path');
    assert.equal(res.draft.planner.fallback.reason, item.expect);
    assert.ok(res.draft.graph.tasks.length >= 3 && res.draft.graph.tasks.length <= 7, '复杂回退为通用多步');
    assert.equal(res.draft.graph.tasks[0].kind, 'agent');
    assert.notEqual(
      `${res.draft.graph.tasks[0].title} ${res.draft.graph.tasks[0].description}`,
      prompt,
      '回退不把原话当唯一节点',
    );
    assert.ok(res.draft.rationale.warnings.some((w) => w.code === 'planner_fallback'));
    assert.ok(res.draft.rationale.warnings.some((w) => /通用多步/.test(w.text)));
  }
  // enabled:'off' 完全不调用
  let offCalls = 0;
  const coreOff = fakeCore(t, {
    llmCall: async () => {
      offCalls += 1;
      return { ok: true, text: '{}' };
    },
  });
  const off = await planDraft(
    coreOff,
    baseRequest({
      prompt,
      harnessIds: [],
      settings: { planner: { llm: { enabled: 'off' } } },
    }),
  );
  assert.equal(offCalls, 0);
  assert.notEqual(off.plan.mode, 'llm');
  // 解析器拒绝原型键与非法 JSON
  const parsed = parsePlannerJson('{"title":"x","__proto__":{"polluted":true},"tasks":[]}');
  assert.equal(parsed.ok, true);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(parsePlannerJson('no json here').ok, false);
  assert.equal(parsePlannerJson('[' + '{"a":1},'.repeat(100) + '{"a":1}]').ok, false);
  const blocks = expandPlanBlocks(
    { blocks: [{ moduleId: 'mod_single_task', params: { instruction: 'x' } }] },
    { prompt: 'p', roster: ROSTER, harnessIds: [] },
  );
  assert.equal(blocks.ok, true);
  assert.throws(() =>
    expandPlanBlocks({ blocks: [{ moduleId: 'mod_single_task', params: { nope: 1 } }] }, { harnessIds: [] }),
  );
});

test('PATCH / apply-patch / undo：乐观并发、diff、风险确认与 fork/abandon', async (t) => {
  const core = fakeCore(t);
  core.orchestrator.start = async () => {
    throw new Error('no run');
  };
  const created = await createThreadWithPlan(core, {
    prompt: '让 Alpha 和 Beta 并行对比两版实现',
    harnessIds: [],
    cwd: core.dir,
  });
  const id = created.draft.id;
  assert.equal(created.draft.revision, 1);
  // baseRevision 冲突
  await assert.rejects(
    () => patchDraft(core, id, { baseRevision: 99, title: 'x' }),
    (e) => e.code === 'draft_stale' && e.extra?.currentRevision === 1,
  );
  // preview 不落盘
  const preview = await applyDraftPatch(core, id, {
    mode: 'preview',
    baseRevision: 1,
    ops: [{ op: 'updateLayout', positions: { m1_parallel: { x: 50, y: 60 } } }],
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  assert.equal((await core.drafts.get(id)).revision, 1);
  // 禁止字段
  await assert.rejects(
    () =>
      applyDraftPatch(core, id, {
        mode: 'apply',
        baseRevision: 1,
        ops: [{ op: 'updateNode', id: 'm1_parallel', patch: { fullAccess: true } }],
      }),
    (e) => e.code === 'patch_field_forbidden',
  );
  // 删除一个节点/新增节点：medium/low 风险 apply
  const add = await applyDraftPatch(core, id, {
    mode: 'apply',
    baseRevision: 1,
    ops: [
      {
        op: 'addNode',
        node: {
          id: 'extra',
          kind: 'agent',
          title: '额外',
          description: '做额外的事',
          assignedHarness: 'alpha',
        },
      },
      { op: 'addEdge', from: 'm1_parallel', to: 'extra' },
    ],
    requestId: 'req-apply-0001',
  });
  assert.equal(add.ok, true, JSON.stringify(add));
  assert.equal(add.revision, 2);
  assert.ok(add.diff.nodes.added.some((n) => n.id === 'extra'));
  assert.equal(add.appliedOps.length, 2);
  // requestId 幂等
  const replay = await applyDraftPatch(core, id, {
    mode: 'apply',
    baseRevision: 2,
    ops: [{ op: 'addNode', node: { id: 'other', kind: 'agent', title: 'o', description: 'o' } }],
    requestId: 'req-apply-0001',
  });
  assert.equal(replay.reused, true);
  assert.equal((await core.drafts.get(id)).revision, 2);
  // 非法 ops 事务性：第一条不生效
  await assert.rejects(
    () =>
      applyDraftPatch(core, id, {
        mode: 'apply',
        baseRevision: 2,
        ops: [
          { op: 'updateNode', id: 'extra', patch: { title: '改了' } },
          { op: 'removeNode', id: 'missing' },
        ],
      }),
    (e) => e.code === 'patch_invalid',
  );
  assert.equal(core.drafts.get(id).graph.tasks.find((n) => n.id === 'extra').title, '额外');
  // undo 恢复上一 revision（新 revision，确认失效）
  const undo = await undoDraft(core, id, { baseRevision: 2 });
  assert.equal(undo.revision, 3);
  assert.equal(undo.restoredFrom, 1);
  assert.equal(
    undo.draft.graph.tasks.some((n) => n.id === 'extra'),
    false,
  );
  // fork 新草稿
  const server = await startServer({ core, token: 'fork-token', port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: 'Bearer fork-token', 'Content-Type': 'application/json' };
  const forkRes = await fetch(`${base}/api/drafts/${id}/fork`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(forkRes.status, 201);
  const forked = await forkRes.json();
  assert.notEqual(forked.draft.id, id);
  assert.equal(forked.draft.derivedFromDraftId, id);
  assert.equal(forked.draft.revision, 1);
  assert.equal(forked.draft.confirmedHash, null);
  // abandon 不可再 confirm/run
  const abandonRes = await fetch(`${base}/api/drafts/${forked.draft.id}/abandon`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ baseRevision: forked.draft.revision }),
  });
  assert.equal(abandonRes.status, 200);
  const confirmRes = await fetch(`${base}/api/drafts/${forked.draft.id}/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(confirmRes.status, 409);
  assert.equal((await confirmRes.json()).code, 'draft_abandoned');
});
