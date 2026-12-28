import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planDraft, estimateFromNodes } from '../src/planner/index.js';
import { getModule, instantiateModule, listModules, validateModuleParams } from '../src/modules/registry.js';
import { validateDraftGraph } from '../src/drafts/validate.js';
import { expandComposites } from '../src/drafts/expand.js';
import { compileDraft } from '../src/drafts/compile.js';
import { normalizeDraft, newDraftId } from '../src/drafts/schema.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { Store } from '../src/store.js';

const ROSTER = [
  { id: 'alpha', name: 'Alpha', detected: true },
  { id: 'beta', name: 'Beta', detected: true },
  { id: 'gamma', name: 'Gamma', detected: true },
];

function fakeCore(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-plan3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const audits = [];
  const store = new Store(path.join(dir, 'sessions.json'));
  return {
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
        planner: { llm: { enabled: 'off' } },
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
}

function baseRequest(overrides = {}) {
  return {
    prompt: '写一个简短总结',
    harnessIds: ['alpha'],
    roster: ROSTER,
    capabilityProfiles: {},
    target: { projectId: '', cwd: '', workspace: '' },
    settings: { planner: { llm: { enabled: 'off', timeoutMs: 45000 } } },
    ...overrides,
  };
}

function compileCore(core) {
  return { config: core.config, workflows: null };
}

test('模组库 Phase 3：≥14 个参数化模组、schema/params/ports/version、全部实例化可校验可编译', (t) => {
  const core = fakeCore(t);
  const modules = listModules({ phase: 3 });
  assert.ok(modules.length >= 14, `expected >=14 modules, got ${modules.length}`);
  const expected = [
    'mod_single_task',
    'mod_parallel_compare',
    'mod_review_revise',
    'mod_panel_discuss',
    'mod_plan_execute_summary',
    'mod_broadcast',
    'mod_relay',
    'mod_discussion_until',
    'mod_test_fix_loop',
    'mod_research_cite',
    'mod_research_synth',
    'mod_approval_gate',
    'mod_approval_flow',
    'mod_trigger_flow',
    'mod_fallback_chain',
    'mod_fanout_map',
    'mod_transform_pipeline',
  ];
  for (const id of expected) {
    const mod = getModule(id);
    assert.ok(mod, `missing module ${id}`);
    assert.match(mod.id, /^mod_[a-z][a-z0-9_]{2,39}$/);
    assert.ok(mod.name && mod.description && mod.category && mod.phase <= 3);
    assert.ok((mod.version || 1) >= 1);
    assert.ok(mod.params && typeof mod.params === 'object');
    assert.ok(mod.ports && Array.isArray(mod.ports.inputs) && Array.isArray(mod.ports.outputs));
    assert.equal(validateModuleParams(id, { nope: 1 }).ok, false, `${id} should reject unknown param`);
    const inst = instantiateModule(
      id,
      {},
      {
        prompt: '为项目写一份方案',
        title: '测试计划',
        roster: ROSTER,
        harnessIds: ['alpha', 'beta', 'gamma'],
      },
      'm1',
    );
    assert.equal(inst.ok, true, `${id}: ${JSON.stringify(inst.problems)}`);
    assert.ok(inst.nodes.length >= 1, id);
    const draft = normalizeDraft({
      id: newDraftId(),
      title: id,
      prompt: '为项目写一份方案',
      graph: { tasks: inst.nodes },
      defaults: { harnesses: ['alpha', 'beta', 'gamma'], synthesize: false },
    });
    const check = validateDraftGraph(draft.graph.tasks, { harnessIds: ['alpha', 'beta', 'gamma'] });
    assert.equal(check.ok, true, `${id} invalid: ${JSON.stringify(check.problems)}`);
    const compiled = compileDraft(compileCore(core), draft, {});
    assert.ok(compiled.graph.tasks.length >= 1, `${id} compile empty`);
    assert.ok(compiled.graph.tasks.length <= 32, `${id} over 32 tasks`);
  }
});

test('模组参数与语义：relay 完整交接契约、test_fix loop、research 引用、fallback 链、approval、trigger、fan-out、transform', (t) => {
  const core = fakeCore(t);
  const baseCtx = { prompt: '主题任务', title: 'T', roster: ROSTER, harnessIds: ['alpha', 'beta', 'gamma'] };

  // relay 完整交接契约字段
  const relay = instantiateModule(
    'mod_relay',
    {
      order: [{ harnessId: 'alpha' }, { harnessId: 'beta' }],
      handoffContract: true,
      objective: '交付接口文档',
      deliverable: 'diff 与测试报告',
      boundaries: '只改 src/api',
      roles: [{ name: '实现者' }, { name: '复核者' }],
    },
    baseCtx,
    'r1',
  );
  assert.equal(relay.ok, true, JSON.stringify(relay.problems));
  assert.equal(relay.nodes.length, 2);
  const relayDesc = relay.nodes[0].description;
  for (const word of ['角色', '目标', '交付物', '边界', '交付接口文档', 'diff 与测试报告', '只改 src/api']) {
    assert.ok(relayDesc.includes(word), `relay description missing ${word}`);
  }
  assert.deepEqual(relay.nodes[1].dependencies, [relay.nodes[0].id]);

  // test_fix_loop 参数化与展开
  const tf = instantiateModule(
    'mod_test_fix_loop',
    { maxIterations: 3, verifierHarness: 'gamma', fixerHarness: 'beta', testInstruction: '运行 npm test' },
    baseCtx,
    'tf1',
  );
  assert.equal(tf.ok, true, JSON.stringify(tf.problems));
  const loop = tf.nodes[0];
  assert.equal(loop.kind, 'loop');
  assert.equal(loop.params.maxIterations, 3);
  assert.equal(loop.params.until.refId, 'test');
  assert.equal(loop.params.until.value, 'PASS');
  assert.equal(loop.params.body.tasks.length, 2);
  const tfDraft = normalizeDraft({
    id: newDraftId(),
    title: 'tf',
    prompt: '测试修复',
    graph: { tasks: tf.nodes },
    defaults: { harnesses: ['alpha', 'beta', 'gamma'], synthesize: false },
  });
  const tfExp = expandComposites(tfDraft.graph.tasks, {
    harnessIds: ['alpha', 'beta', 'gamma'],
    problems: [],
  });
  assert.equal(tfExp.problems.length, 0, JSON.stringify(tfExp.problems));
  assert.equal(tfExp.tasks.filter((n) => n.kind === 'agent').length, 6);
  assert.equal(tfExp.tasks.find((n) => n.id === 'tf1_loop_r2_fix').when.value, 'PASS');
  // 越界参数拒绝
  assert.equal(validateModuleParams('mod_test_fix_loop', { maxIterations: 9 }).ok, false);

  // research 多来源调研 + 引用合成
  const research = instantiateModule(
    'mod_research_cite',
    {
      sources: [{ harnessId: 'alpha' }, { harnessId: 'beta' }],
      requireCitations: true,
      synthesizerHarness: 'gamma',
    },
    baseCtx,
    'rs1',
  );
  assert.equal(research.ok, true);
  const parallel = research.nodes[0];
  assert.equal(parallel.kind, 'parallel');
  assert.equal(parallel.params.participants.length, 2);
  assert.equal(parallel.params.aggregate, true);
  assert.ok(parallel.params.instruction.includes('引用'));
  assert.ok(parallel.params.participants[0].prompt.includes('引用'));

  // fallback_chain 多级 fallbackChain
  const fb = instantiateModule(
    'mod_fallback_chain',
    { primary: 'alpha', fallbacks: ['beta', 'gamma'] },
    baseCtx,
    'fb1',
  );
  assert.equal(fb.ok, true);
  const fbNode = fb.nodes[0];
  assert.equal(fbNode.assignedHarness, 'alpha');
  assert.deepEqual(fbNode.retryPolicy.fallbackChain, ['beta', 'gamma']);
  assert.equal(fbNode.retryPolicy.maxAttempts, 3);
  const fbDraft = normalizeDraft({
    id: newDraftId(),
    title: 'fb',
    prompt: 'x',
    graph: { tasks: fb.nodes },
    defaults: { harnesses: ['alpha', 'beta', 'gamma'], synthesize: false },
  });
  const fbCompiled = compileDraft(compileCore(core), fbDraft, {});
  assert.deepEqual(fbCompiled.graph.tasks[0].retryPolicy.fallbackChain, ['beta', 'gamma']);

  // approval_gate / approval_flow
  const appr = instantiateModule(
    'mod_approval_gate',
    { prompt: '确认上线', timeoutMs: 60000, onTimeout: 'complete', when: 'after' },
    baseCtx,
    'ap1',
  );
  assert.equal(appr.ok, true);
  assert.equal(appr.nodes[0].kind, 'approval');
  assert.equal(appr.nodes[0].approval.timeoutMs, 60000);
  assert.equal(appr.nodes[0].approval.onTimeout, 'complete');
  const flow = instantiateModule('mod_approval_flow', { prompt: '确认', harnessId: 'beta' }, baseCtx, 'af1');
  assert.equal(flow.ok, true);
  assert.equal(flow.nodes[0].kind, 'approval');
  assert.ok(flow.nodes[1].dependencies.includes(flow.nodes[0].id));
  assert.equal(flow.nodes[1].assignedHarness, 'beta');

  // trigger_flow 占位（非 manual 警告且仍 manual 安全占位）
  const trigFlow = instantiateModule(
    'mod_trigger_flow',
    { trigger: { type: 'schedule', enabled: true }, bodyModuleId: 'mod_single_task' },
    baseCtx,
    'tr1',
  );
  assert.equal(trigFlow.ok, true, JSON.stringify(trigFlow.problems));
  assert.ok(trigFlow.warnings.includes('trigger_non_manual_phase4'));
  const trig = trigFlow.nodes.find((n) => n.kind === 'trigger');
  assert.equal(trig.trigger.type, 'manual');
  assert.ok(trigFlow.nodes.some((n) => n.kind === 'agent' && n.dependencies.includes(trig.id)));
  assert.equal(validateModuleParams('mod_trigger_flow', { bodyModuleId: 'mod_trigger_flow' }).ok, false);

  // fanout_map items / transform_pipeline
  const fo = instantiateModule(
    'mod_fanout_map',
    { items: ['a', 'b', 'c'], itemVar: 'item', maxItems: 2 },
    baseCtx,
    'fo1',
  );
  assert.equal(fo.ok, true);
  assert.equal(fo.nodes[0].kind, 'fan-out');
  assert.deepEqual(fo.nodes[0].fanOut.items, ['a', 'b', 'c']);
  const tr = instantiateModule(
    'mod_transform_pipeline',
    { outputs: [{ name: 'summary', template: '{{inputs}}' }], writeKnowledge: true },
    baseCtx,
    'tp1',
  );
  assert.equal(tr.ok, true);
  assert.equal(tr.nodes[0].kind, 'transform');
  assert.equal(tr.nodes[0].transform.writeKnowledge, true);
  const tpDraft = normalizeDraft({
    id: newDraftId(),
    title: 'tp',
    prompt: 'x',
    graph: { tasks: tr.nodes },
    defaults: { harnesses: ['alpha'], synthesize: false },
  });
  assert.equal(validateDraftGraph(tpDraft.graph.tasks, { harnessIds: ['alpha'] }).ok, true);
  const tpCompiled = compileDraft(compileCore(core), tpDraft, {});
  assert.equal(estimateFromNodes(tpDraft.graph.tasks, { harnessIds: ['alpha'] }).minAgentCalls, 0);
  assert.equal(tpCompiled.graph.tasks.length, 1);
});

test('Planner 组合与短指令确定性编译：测试修复、调研引用、until 讨论、人工确认、fan-out、多模组组合与解释', async (t) => {
  const core = fakeCore(t);
  const cases = [
    { prompt: '测试修复循环直到通过', expectRule: 'test_fix_loop', expectModule: 'mod_test_fix_loop' },
    {
      prompt: '多来源调研并引用合成这份方案',
      expectRule: 'research_cite',
      expectModule: 'mod_research_cite',
    },
    {
      prompt: '找 Alpha 和 Beta 讨论直到达成共识',
      expectRule: 'discuss_rounds',
      expectModule: 'mod_panel_discuss',
    },
    { prompt: '先人工确认再执行发布', expectRule: 'approval_flow', expectModule: 'mod_approval_flow' },
    { prompt: '按列表并行映射 [a,b,c]', expectRule: 'fanout_map', expectModule: 'mod_fanout_map' },
    {
      prompt: '让 Alpha 和 Beta 各写一版方案对比',
      expectRule: 'parallel_compare',
      expectModule: 'mod_parallel_compare',
    },
    { prompt: '实现后独立复核，最多改两轮', expectRule: 'review_loop', expectModule: 'mod_review_revise' },
  ];
  for (const item of cases) {
    const res = await planDraft(
      core,
      baseRequest({
        prompt: item.prompt,
        harnessIds: [],
        capabilityProfiles: {},
      }),
    );
    assert.equal(res.ok, true, item.prompt);
    assert.equal(res.plan.ruleId, item.expectRule, `${item.prompt}: ${JSON.stringify(res.plan.moduleIds)}`);
    assert.ok(res.plan.moduleIds.includes(item.expectModule), item.prompt);
    assert.equal(res.plan.estimates.planningCalls, 0, '短指令确定性不调用规划 LLM');
    assert.equal(core.plannerCalls?.global || 0, 0);
    // 产出的草稿合法、可编译、节点/步骤预算有界
    const check = validateDraftGraph(res.draft.graph.tasks, { harnessIds: ['alpha', 'beta', 'gamma'] });
    assert.equal(check.ok, true, `${item.prompt}: ${JSON.stringify(check.problems)}`);
    const compiled = compileDraft(compileCore(core), { ...res.draft, id: newDraftId() }, {});
    assert.ok(compiled.graph.tasks.length >= 1 && compiled.graph.tasks.length <= 32, item.prompt);
    // 解释：rationale 含模块/估算/分配理由，且不泄露需求正文
    const rationale = res.draft.rationale;
    assert.ok(rationale && rationale.summary, item.prompt);
    assert.ok(rationale.reasons.length >= 1);
    assert.ok(
      rationale.reasons.some((r) => r.code === 'estimate_budget'),
      '估算解释缺少',
    );
    assert.ok(rationale.assignment.length >= 1, `${item.prompt} 缺少分配解释`);
    assert.ok(JSON.stringify(rationale).includes('预计调用'));
    if (item.expectRule === 'discuss_rounds') {
      const panel = res.draft.graph.tasks.find((n) => n.kind === 'panel');
      assert.equal(panel.params.consensus.strategy, 'until');
      assert.equal(panel.params.consensus.untilField, 'continue');
    }
    if (item.expectRule === 'approval_flow') {
      assert.ok(res.draft.graph.tasks.some((n) => n.kind === 'approval'));
      assert.ok(res.draft.graph.tasks.some((n) => n.kind === 'agent'));
    }
    if (item.expectRule === 'test_fix_loop') {
      assert.ok(res.draft.graph.tasks.some((n) => n.kind === 'loop'));
    }
  }

  // 确定性：同输入同图/同解释（时间戳除外）
  const r1 = await planDraft(core, baseRequest({ prompt: '测试修复循环直到通过', harnessIds: [] }));
  const r2 = await planDraft(core, baseRequest({ prompt: '测试修复循环直到通过', harnessIds: [] }));
  assert.deepEqual(r1.draft.graph.tasks, r2.draft.graph.tasks);
  assert.deepEqual(r1.draft.rationale.modules, r2.draft.rationale.modules);
  assert.deepEqual(r1.plan.complexity, r2.plan.complexity);

  // 敏感正文不进入 rationale；planMode:'single' 强制单任务
  const secret = 'SECRET_BODY_9f3a2b 测试修复循环直到通过';
  const sensitive = await planDraft(core, baseRequest({ prompt: secret, harnessIds: [] }));
  assert.equal(JSON.stringify(sensitive.draft.rationale).includes('SECRET_BODY_9f3a2b'), false);
  const single = await planDraft(
    core,
    baseRequest({ prompt: '让 Alpha 和 Beta 讨论两轮找共识', planMode: 'single' }),
  );
  assert.equal(single.plan.ruleId, 'single');
  assert.equal(single.draft.graph.tasks.length, 1);
  assert.equal(single.draft.graph.tasks[0].kind, 'agent');
});

test('Planner 能力硬约束与评分建议：ABSENT 能力被淘汰、scores 只作 suggest 解释不改写用户指定', async (t) => {
  const core = fakeCore(t);
  const capabilityProfiles = {
    alpha: { entries: { vision: { value: false, source: 'declared' } } },
    beta: { entries: { vision: { value: true, source: 'probe' } } },
    gamma: { entries: { vision: { value: true, source: 'declared' } } },
  };
  const res = await planDraft(
    core,
    baseRequest({
      prompt: '检查图片并写说明',
      harnessIds: [],
      requires: ['vision'],
      capabilityProfiles,
      scores: { alpha: { score: 72 }, beta: { score: 60 } },
    }),
  );
  assert.equal(res.ok, true);
  const task = res.draft.graph.tasks[0];
  assert.notEqual(task.assignedHarness, 'alpha', 'ABSENT 能力必须硬淘汰');
  assert.ok(['beta', 'gamma'].includes(task.assignedHarness));
  assert.ok(res.draft.rationale.reasons.some((r) => r.code === 'score_suggest' && /suggest/.test(r.text)));
  assert.ok(res.draft.rationale.reasons.some((r) => /评分建议/.test(r.text)));

  // 用户指定不被评分改写（suggest）
  const user = await planDraft(
    core,
    baseRequest({
      prompt: '写一个简短总结',
      harnessIds: ['gamma'],
      capabilityProfiles,
      scores: { alpha: { score: 99 } },
    }),
  );
  assert.equal(user.draft.graph.tasks[0].assignedHarness, 'gamma');
  assert.ok(user.draft.rationale.assignment[0].why.includes('用户指定'));

  // 不直接运行：start 桩被调用即失败（本测试全程没有触发）
  assert.equal(core.store.list().length, 0);
});
