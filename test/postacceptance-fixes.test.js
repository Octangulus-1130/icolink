import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { planDraft } from '../src/planner/index.js';
import { instantiateModule } from '../src/modules/registry.js';
import { expandComposites } from '../src/drafts/expand.js';
import {
  buildReviewPrompt,
  deriveReviewCriteria,
  parseReview,
  REVIEW_STATUS,
} from '../src/task-graph/review.js';
import { t, setLocale } from '../public/i18n.js';
import {
  MISSING_REVIEWER_TEXT,
  MISSING_VERIFIER_TEXT,
  SUBSET_INSUFFICIENT_TEXT,
} from '../src/planner/rules.js';
import { compileDraft } from '../src/drafts/compile.js';
import { normalizeDraft } from '../src/drafts/schema.js';
import { makeWarnings } from '../src/planner/warnings.js';

const ROSTER = [
  { id: 'alpha', name: 'Alpha', detected: true },
  { id: 'beta', name: 'Beta', detected: true },
  { id: 'gamma', name: 'Gamma', detected: true },
];

function fakeCore(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-postfix-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return {
    dir,
    audit: { append: () => {} },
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

function request(overrides = {}) {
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

function pushHarness(out, value) {
  if (Array.isArray(value)) {
    value.forEach((item) => pushHarness(out, item));
    return;
  }
  if (typeof value === 'string' && value) out.add(value);
  else if (value && typeof value === 'object' && typeof value.harnessId === 'string' && value.harnessId) {
    out.add(value.harnessId);
  }
}

const HARNESS_KEYS = [
  'assignedHarness',
  'reviewer',
  'reviewerHarness',
  'synthesizerHarness',
  'finalSynthesizer',
];
const HARNESS_LIST_KEYS = ['participants', 'sources', 'executors', 'fallbacks'];
const PARAMS_HARNESS_KEYS = [
  'harnessId',
  'makerHarness',
  'reviewerHarness',
  'fixerHarness',
  'verifierHarness',
  'plannerHarness',
  'synthesizerHarness',
  'finalSynthesizer',
  'primary',
];

function collectNodeRefs(out, node) {
  for (const key of HARNESS_KEYS) pushHarness(out, node[key]);
  pushHarness(out, node.participants);
  if (node.retryPolicy && typeof node.retryPolicy === 'object') {
    pushHarness(out, node.retryPolicy.fallbackHarness);
    pushHarness(out, node.retryPolicy.fallbackChain);
  }
  if (node.fanOut && typeof node.fanOut === 'object') pushHarness(out, node.fanOut.participants);
  if (node.params && typeof node.params === 'object') {
    for (const key of HARNESS_LIST_KEYS) pushHarness(out, node.params[key]);
    for (const key of PARAMS_HARNESS_KEYS) pushHarness(out, node.params[key]);
  }
}

function usedHarnesses(nodes) {
  const out = new Set();
  const stack = Array.isArray(nodes) ? [...nodes] : [];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    collectNodeRefs(out, node);
    if (Array.isArray(node.tasks)) stack.push(...node.tasks);
    if (Array.isArray(node.params?.body?.tasks)) stack.push(...node.params.body.tasks);
  }
  return [...out];
}

test('勾选子集：自动规划/模组只从已选集合补足执行者与复核者', async (t) => {
  const core = fakeCore(t);

  // 讨论需要 2 人，但只勾选 1 个：降级单任务 + 明确警告，不自动选 Beta/Gamma。
  const discuss = await planDraft(
    core,
    request({ prompt: '找 Alpha 和 Beta 讨论两轮达成共识', harnessIds: ['alpha'] }),
  );
  assert.equal(discuss.ok, true);
  assert.ok(
    discuss.draft.rationale.warnings.some((w) => w.code === 'selected_subset_insufficient'),
    JSON.stringify(discuss.draft.rationale.warnings),
  );
  assert.ok(discuss.draft.rationale.warnings.some((w) => w.text === SUBSET_INSUFFICIENT_TEXT));
  assert.deepEqual(usedHarnesses(discuss.draft.graph.tasks), ['alpha']);

  // 并行对比需要 2 个不同执行者，同样不放宽到集合外。
  const parallel = await planDraft(core, request({ prompt: '并行对比两版实现方案', harnessIds: ['alpha'] }));
  assert.equal(parallel.ok, true);
  assert.ok(parallel.draft.rationale.warnings.some((w) => w.code === 'selected_subset_insufficient'));
  assert.deepEqual(usedHarnesses(parallel.draft.graph.tasks), ['alpha']);

  // 计划-执行-复核：只勾选 1 个时保留计划/执行/总结并省略独立复核（警告说明，不自审）。
  const planOne = await planDraft(
    core,
    request({ prompt: '先计划，然后 Alpha 并行实现，独立复核后汇总', harnessIds: ['alpha'] }),
  );
  assert.equal(planOne.ok, true);
  assert.ok(
    planOne.draft.rationale.warnings.some((w) => w.code === 'selected_subset_missing_reviewer'),
    JSON.stringify(planOne.draft.rationale.warnings),
  );
  assert.ok(planOne.draft.rationale.warnings.some((w) => w.text === MISSING_REVIEWER_TEXT));
  assert.deepEqual(usedHarnesses(planOne.draft.graph.tasks), ['alpha']);
  assert.equal(
    planOne.draft.graph.tasks.some((n) => n.kind === 'review'),
    false,
  );

  // 复核循环：只勾选 1 个时降级单任务 + 不复用同 Harness 自审。
  const reviewOne = await planDraft(
    core,
    request({ prompt: '实现后独立复核，最多改两轮', harnessIds: ['alpha'] }),
  );
  assert.equal(reviewOne.ok, true);
  assert.ok(reviewOne.draft.rationale.warnings.some((w) => w.code === 'selected_subset_missing_reviewer'));
  assert.deepEqual(usedHarnesses(reviewOne.draft.graph.tasks), ['alpha']);

  // 测试-修复循环只勾选 1 个：不静默用同 Harness 自验。
  const testFixOne = await planDraft(
    core,
    request({ prompt: '测试修复循环直到通过', harnessIds: ['alpha'] }),
  );
  assert.equal(testFixOne.ok, true);
  assert.ok(testFixOne.draft.rationale.warnings.some((w) => w.code === 'selected_subset_missing_verifier'));
  assert.ok(testFixOne.draft.rationale.warnings.some((w) => w.text === MISSING_VERIFIER_TEXT));
  assert.deepEqual(usedHarnesses(testFixOne.draft.graph.tasks), ['alpha']);

  // 勾选 2 个子集：多节点模组所有节点都在子集内；点名集合外 Gamma 不会自动使用 Gamma。
  const two = await planDraft(
    core,
    request({
      prompt: '先计划，Alpha 和 Beta 并行实现，Gamma 独立测试后汇总',
      harnessIds: ['alpha', 'beta'],
    }),
  );
  assert.equal(two.ok, true);
  const usedTwo = usedHarnesses(two.draft.graph.tasks);
  assert.ok(usedTwo.length >= 2);
  assert.ok(
    usedTwo.every((id) => ['alpha', 'beta'].includes(id)),
    `越界：${usedTwo.join(',')}`,
  );
  assert.equal(usedTwo.includes('gamma'), false);

  // 未勾选（空数组）：从全部已探测可用 Harness 自动选择，保持旧行为。
  const all = await planDraft(core, request({ prompt: '让 Alpha 和 Beta 各写一版方案对比', harnessIds: [] }));
  assert.equal(all.ok, true);
  const usedAll = usedHarnesses(all.draft.graph.tasks);
  assert.ok(usedAll.includes('alpha') && usedAll.includes('beta'));
  assert.ok(usedAll.every((id) => ['alpha', 'beta', 'gamma'].includes(id)));

  // 能力硬淘汰在子集内仍生效：只勾选 alpha/beta 且 alpha 缺 vision，只能选 beta。
  const capable = await planDraft(
    core,
    request({
      prompt: '检查图片并写说明',
      harnessIds: ['alpha', 'beta'],
      requires: ['vision'],
      capabilityProfiles: {
        alpha: { entries: { vision: { value: false, source: 'declared' } } },
        beta: { entries: { vision: { value: true, source: 'probe' } } },
      },
    }),
  );
  assert.equal(capable.draft.graph.tasks[0].assignedHarness, 'beta');
});

test('子集边界：fan-out、loop、fallback 链与模组参数越界会被拒绝并回退', async (t) => {
  const core = fakeCore(t);
  const cases = [
    {
      moduleId: 'mod_fanout_map',
      paramsOverride: {
        participants: [{ harnessId: 'gamma' }, { harnessId: 'delta' }],
        items: ['a', 'b'],
      },
    },
    {
      moduleId: 'mod_test_fix_loop',
      paramsOverride: { fixerHarness: 'gamma', verifierHarness: 'delta' },
    },
    {
      moduleId: 'mod_fallback_chain',
      paramsOverride: { primary: 'gamma', fallbacks: ['delta'] },
    },
  ];
  for (const item of cases) {
    const res = await planDraft(
      core,
      request({
        prompt: '按给定模组执行任务',
        harnessIds: ['alpha'],
        moduleId: item.moduleId,
        paramsOverride: item.paramsOverride,
      }),
    );
    assert.equal(res.ok, true, item.moduleId);
    assert.equal(res.plan.mode, 'fallback', item.moduleId);
    assert.equal(res.plan.fallback?.reason, 'invalid_graph', item.moduleId);
    const used = usedHarnesses(res.draft.graph.tasks);
    assert.ok(
      used.every((id) => id === 'alpha'),
      `${item.moduleId} 越界：${used.join(',')}`,
    );
  }
});

test('草稿展开自动补复核/裁判时只从 defaults.harnesses 勾选集合内选择', (t) => {
  const core = fakeCore(t);
  const draft = normalizeDraft({
    id: 'drf_subsetexpand',
    title: '子集展开',
    prompt: '讨论并复核',
    source: 'auto-plan',
    graph: {
      tasks: [
        {
          id: 'panel1',
          kind: 'panel',
          title: '讨论',
          description: '讨论方案',
          dependencies: [],
          params: {
            topic: '评估方案',
            participants: [
              { harnessId: 'beta', role: 'proposer' },
              { harnessId: 'beta', role: 'red-team' },
            ],
            maxRounds: 1,
            minRounds: 1,
            consensus: { strategy: 'judge' },
          },
        },
        {
          id: 'task1',
          kind: 'agent',
          title: '执行',
          description: '完成任务',
          assignedHarness: 'beta',
          dependencies: [],
        },
        {
          id: 'review1',
          kind: 'review',
          title: '复核',
          description: '复核执行',
          dependencies: ['task1'],
          params: { targetId: 'task1', maxRevisions: 0, independence: 'different-harness' },
        },
      ],
    },
    defaults: { harnesses: ['beta', 'gamma'], synthesize: false },
  });
  const compiled = compileDraft(core, draft);
  const used = usedHarnesses(compiled.graph.tasks);
  assert.equal(used.includes('alpha'), false, `自动补足越界：${used.join(',')}`);
  assert.ok(used.includes('gamma'), `应在勾选集合内补足：${used.join(',')}`);
  assert.ok(compiled.graph.tasks.some((task) => task.reviewer === 'gamma'));

  // 非空默认集合与已安装集合交集为空：直接拒绝，绝不回退到全量可用集自动补人。
  const ghost = { ...draft, defaults: { ...draft.defaults, harnesses: ['ghost'] } };
  assert.throws(
    () => compileDraft(core, ghost),
    (error) => error?.status === 400 && error?.code === 'draft_harness_unknown',
  );
});

test('未勾选且仅 1 个 Harness：测试-修复不自验，警告映射可用', async (t) => {
  const core = fakeCore(t);
  const oneRoster = [{ id: 'alpha', name: 'Alpha', detected: true, enabled: true }];
  const res = await planDraft(
    core,
    request({ prompt: '测试修复循环直到通过', harnessIds: [], roster: oneRoster }),
  );
  assert.equal(res.ok, true);
  assert.equal(
    res.draft.graph.tasks.some((n) => n.kind === 'loop'),
    false,
  );
  assert.ok(
    res.draft.rationale.warnings.some((w) => w.code === 'planner_no_verifier'),
    JSON.stringify(res.draft.rationale.warnings),
  );
  assert.deepEqual(usedHarnesses(res.draft.graph.tasks), ['alpha']);
  const mapped = makeWarnings({ harnessIds: [], roster: oneRoster }, ['planner_no_verifier']);
  assert.equal(mapped[0].code, 'planner_no_verifier');
  assert.match(mapped[0].text, /独立验证/);

  const inst = instantiateModule(
    'mod_test_fix_loop',
    { fixerHarness: 'alpha' },
    { roster: oneRoster, harnessIds: ['alpha'] },
    'm1',
  );
  assert.equal(inst.ok, true, JSON.stringify(inst.problems));
  const loop = inst.nodes.find((n) => n.kind === 'loop');
  const verifierTask = loop.params.body.tasks.find((task) => task.id === 'test');
  assert.notEqual(verifierTask.assignedHarness, 'alpha', '不自动用同 Harness 验证');
});

test('字面量预警文案有中英文映射（计划卡内联警告可本地化）', () => {
  setLocale('zh');
  assert.equal(
    t('已选模型集合不足以组成并行/讨论，已降级为单任务；不会自动使用未勾选 Harness，可在计划卡手动改派。'),
    SUBSET_INSUFFICIENT_TEXT,
  );
  setLocale('en');
  assert.match(t(SUBSET_INSUFFICIENT_TEXT), /selected harnesses/i);
  assert.match(t(MISSING_REVIEWER_TEXT), /review/i);
  assert.match(t(MISSING_VERIFIER_TEXT), /verifier/i);
  setLocale('zh');
});

test('复核范围收敛：plan_execute_summary 的执行节点与复核提示只评审上游交付', () => {
  const workflowPrompt = '先计划，然后 Alpha 和 Beta 并行实现，独立复核后总结';
  const ctx = {
    prompt: workflowPrompt,
    title: '流程',
    roster: ROSTER,
    harnessIds: ['alpha', 'beta', 'gamma'],
  };
  const inst = instantiateModule(
    'mod_plan_execute_summary',
    {
      plannerHarness: 'alpha',
      executors: [{ harnessId: 'alpha' }, { harnessId: 'beta' }],
      reviewerHarness: 'gamma',
      summarize: true,
      synthesizerHarness: 'alpha',
      instruction: workflowPrompt,
    },
    ctx,
    'm1',
  );
  assert.equal(inst.ok, true, JSON.stringify(inst.problems));
  const exec1 = inst.nodes.find((n) => n.id === 'm1_exec1');
  assert.ok(exec1.description.includes('【本节点职责】'));
  assert.ok(exec1.description.includes('【复核范围】'));
  assert.ok(
    exec1.description.includes('不要把未执行的下游步骤、其他并行节点、最终汇总或整段流程要求当作本节点缺失'),
  );
  const reviewNode = inst.nodes.find((n) => n.kind === 'review');
  assert.ok(reviewNode.params.instruction.includes('只复核被复核节点'));
  assert.ok(reviewNode.params.instruction.includes('不要把未执行的下游步骤'));

  const expanded = expandComposites(inst.nodes, { harnessIds: ['alpha', 'beta', 'gamma'], problems: [] });
  assert.equal(expanded.problems.length, 0, JSON.stringify(expanded.problems));
  const reviewed = expanded.tasks.find((task) => task.id === 'm1_exec1');
  assert.equal(reviewed.reviewer, 'gamma');
  const prompt = buildReviewPrompt(reviewed, { output: '观点 A：只读方案可行。' });
  assert.ok(prompt.includes('## 评审范围'));
  assert.ok(prompt.includes('不要把未执行的下游步骤、其他并行节点、独立复核或最终汇总当作本节点缺失'));
  assert.ok(prompt.includes('只复核被复核节点'));
  assert.ok(prompt.includes(reviewed.description));
  const criteria = deriveReviewCriteria(reviewed, { artifacts: [] });
  assert.ok(criteria[0].check.includes('只按该节点职责核对任务要求'));

  // 类似 review 模组：默认复核说明同样收敛到被复核节点交付物。
  const rv = instantiateModule(
    'mod_review_revise',
    { makerHarness: 'alpha', reviewerHarness: 'beta', maxRevisions: 1, independence: 'different-harness' },
    ctx,
    'r1',
  );
  assert.equal(rv.ok, true);
  const rvReview = rv.nodes.find((n) => n.kind === 'review');
  assert.ok(rvReview.params.instruction.includes('只复核被复核节点'));
});

test('复核范围收敛不放宽安全语义：REJECT 仍是 REJECT、UNREVIEWED 仍不当 PASS', () => {
  assert.equal(
    parseReview('{"status":"REJECT","issues":[{"severity":"high","description":"缺少核心产出"}]}').status,
    REVIEW_STATUS.REJECT,
  );
  assert.equal(
    parseReview('{"status":"PASS","criteria":[],"issues":[]}').status,
    REVIEW_STATUS.REQUEST_CHANGES,
  );
  assert.equal(parseReview('not json').status, REVIEW_STATUS.UNREVIEWED);
  const task = {
    id: 't1',
    title: '执行 1',
    description: '【本节点职责】只完成执行 1 的产出；不要把下游当缺失。',
    reviewer: 'beta',
    reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
  };
  const prompt = buildReviewPrompt(task, { output: '只有一句观点' });
  assert.ok(prompt.includes('有可修的问题用 REQUEST_CHANGES；方向性错误用 REJECT'));
});
