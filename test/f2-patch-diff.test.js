/* Phase F2 纯模型测试：对话改图差异人话渲染 / 意图路由 / 候选处理 / 请求幂等键。 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setLocale } from '../public/i18n.js';
import {
  describeDiff,
  impactLine,
  riskLabel,
  requiresRiskAck,
  routeComposerInput,
  isNotEditInstruction,
  buildCandidateChips,
  resolveCandidate,
  parseUnknownHarnessRef,
  makeRequestId,
  formatTokenBudget,
  candidateNeedsClear,
} from '../public/app/patch-diff.js';

const MODELS = [
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'dsh', name: 'DeepSeek Harness' },
];

function draftWith(tasks, budget = null) {
  return {
    id: 'drf_abcdef123456',
    revision: 1,
    title: '测试草稿',
    prompt: '写一份方案',
    graph: { tasks },
    defaults: { budget, harnesses: ['workbuddy', 'dsh'] },
  };
}

test('F2 patch-diff：执行者变更渲染成人话', () => {
  setLocale('zh');
  const diff = {
    nodes: {
      added: [],
      removed: [],
      changed: [
        {
          id: 'n1',
          kind: 'agent',
          title: '执行 1',
          before: { assignedHarness: 'workbuddy' },
          after: { assignedHarness: 'dsh' },
          fields: ['assignedHarness'],
        },
      ],
    },
    edges: { added: [], removed: [] },
    budget: { before: null, after: null },
    params: { before: [], after: [] },
  };
  const items = describeDiff({ diff, models: MODELS });
  assert.equal(items.length, 1);
  assert.match(items[0].text, /执行 1/);
  assert.match(items[0].text, /WorkBuddy/);
  assert.match(items[0].text, /DeepSeek Harness/);
  assert.match(items[0].text, /→/);
  assert.equal(items[0].kind, 'executor');
  assert.equal(items[0].nodeId, 'n1');
});

test('F2 patch-diff：新增独立复核节点、删除节点与连线', () => {
  const diff = {
    nodes: {
      added: [{ id: 'r1', kind: 'review', title: '独立复核' }],
      removed: [{ id: 'old1', kind: 'agent', title: '旧任务' }],
      changed: [],
    },
    edges: {
      added: [['n2', 'n3']],
      removed: [['n0', 'n4']],
    },
    budget: { before: null, after: null },
  };
  const items = describeDiff({ diff, models: MODELS });
  const texts = items.map((item) => item.text);
  assert.ok(texts.some((text) => /新增独立复核节点/.test(text) && /独立复核/.test(text)));
  assert.ok(texts.some((text) => /删除任务节点/.test(text) && /旧任务/.test(text)));
  assert.ok(texts.some((text) => /连线/.test(text) && /→/.test(text)));
  assert.equal(items[0].kind, 'add');
  assert.equal(items[0].nodeId, 'r1');
});

test('F2 patch-diff：预算 100k → 150k、策略与费用变化', () => {
  const diff = {
    nodes: { added: [], removed: [], changed: [] },
    edges: { added: [], removed: [] },
    budget: {
      before: { policy: 'stop', limits: { maxTokens: 100000, maxCostUsd: 2 } },
      after: { policy: 'ask', limits: { maxTokens: 150000, maxCostUsd: 3 } },
    },
  };
  const items = describeDiff({ diff });
  const texts = items.map((item) => item.text);
  assert.ok(texts.includes('预算：100k → 150k'));
  assert.ok(texts.some((text) => text.includes('$2') && text.includes('$3')));
  assert.ok(texts.some((text) => text.includes('停止') && text.includes('询问')));
  assert.equal(formatTokenBudget(100000), '100k');
  assert.equal(formatTokenBudget(1500), '1.5k');
  assert.equal(formatTokenBudget(800), '800');
});

test('F2 patch-diff：参数/标题/提示词/复核者变更与未知字段兜底', () => {
  const diff = {
    nodes: {
      added: [],
      removed: [],
      changed: [
        {
          id: 'p1',
          kind: 'panel',
          title: '讨论',
          before: { title: '讨论', params: { maxRounds: 2, consensus: { strategy: 'all', quorum: 0 } } },
          after: { title: '圆桌讨论', params: { maxRounds: 3, consensus: { strategy: 'judge', quorum: 0 } } },
          fields: ['title', 'params', 'weirdField'],
        },
        {
          id: 'n2',
          kind: 'agent',
          title: '写代码',
          before: { description: '旧指令' },
          after: { description: '新指令' },
          fields: ['description'],
        },
      ],
    },
    edges: { added: [], removed: [] },
    budget: { before: null, after: null },
  };
  const items = describeDiff({ diff });
  const texts = items.map((item) => item.text);
  assert.ok(texts.some((text) => text.includes('轮数') && text.includes('2') && text.includes('3')));
  assert.ok(texts.some((text) => text.includes('共识策略') && text.includes('裁判判定')));
  assert.ok(texts.some((text) => text.includes('圆桌讨论')));
  assert.ok(texts.some((text) => text.includes('提示词')));
  // 未知字段不抛错且仍有兜底描述，不输出 JSON 原文
  assert.ok(texts.some((text) => /圆桌讨论/.test(text) && /修改/.test(text)));
  assert.ok(!texts.some((text) => text.includes('{')));
});

test('F2 patch-diff：未知 op 用兜底文案，不铺原始 JSON', () => {
  const ops = [{ op: 'addReview', targetId: 'n1' }, { op: 'mysteryOp' }];
  const items = describeDiff({ diff: null, ops });
  const texts = items.map((item) => item.text);
  assert.ok(texts.some((text) => /复核/.test(text)));
  assert.ok(texts.some((text) => /其他改动/.test(text) && /mysteryOp/.test(text)));
});

test('F2 patch-diff：预计影响、风险等级与高风险确认判断', () => {
  const impact = {
    nodesAdded: 1,
    nodesRemoved: 0,
    nodesChanged: 2,
    agentCallsBefore: 2,
    agentCallsAfter: 3,
    risk: 'high',
    riskReasons: [],
  };
  const line = impactLine(impact);
  assert.match(line, /新增 1 节点/);
  assert.match(line, /修改 2 节点/);
  assert.match(line, /调用 2 → 3/);
  assert.equal(requiresRiskAck('high'), true);
  assert.equal(requiresRiskAck('medium'), false);
  assert.equal(requiresRiskAck('low'), false);
  assert.equal(riskLabel('high'), '高风险');
  assert.equal(riskLabel('medium'), '中风险');
  assert.equal(riskLabel('low'), '低风险');
  assert.equal(impactLine({}), '');
});

test('F2 patch-diff：输入路由（默认改图预览 / 强制前缀 / replan / 无草稿普通消息）', () => {
  assert.deepEqual(routeComposerInput('把执行者换成 DeepSeek', { hasDraft: true }), {
    mode: 'preview',
    instruction: '把执行者换成 DeepSeek',
    forced: false,
  });
  assert.deepEqual(routeComposerInput('继续帮我写一下发布说明', { hasDraft: true }).mode, 'preview');
  assert.deepEqual(routeComposerInput('继续帮我写一下发布说明', { hasDraft: false }).mode, 'message');
  assert.deepEqual(routeComposerInput('/改图 加一步独立复核', { hasDraft: true }), {
    mode: 'patch',
    instruction: '加一步独立复核',
    forced: true,
  });
  assert.deepEqual(routeComposerInput('/flow 加个讨论/圆桌', { hasDraft: true }), {
    mode: 'patch',
    instruction: '加个讨论/圆桌',
    forced: true,
  });
  assert.deepEqual(routeComposerInput('/replan', { hasDraft: true }), {
    mode: 'replan',
    instruction: '',
    forced: true,
  });
  assert.deepEqual(routeComposerInput('/replan 换一个更简单的方案', { hasDraft: true }), {
    mode: 'replan',
    instruction: '换一个更简单的方案',
    forced: true,
  });
  assert.equal(routeComposerInput('  /改图   把预算减半  ', { hasDraft: true }).instruction, '把预算减半');
  assert.equal(routeComposerInput('', { hasDraft: true }).mode, 'preview');
});

test('F2 patch-diff：not_edit_instruction 识别与环境音回退判定', () => {
  assert.equal(isNotEditInstruction({ code: 'patch_unsupported', reason: 'not_edit_instruction' }), true);
  assert.equal(isNotEditInstruction({ code: 'patch_unsupported' }), false);
  assert.equal(isNotEditInstruction({ code: 'patch_ambiguous' }), false);
  assert.equal(isNotEditInstruction(null), false);
});

test('F2 patch-diff：歧义候选与未知 Harness 候选（≤8、带目标节点/角色/名称）', () => {
  const draft = draftWith([
    { id: 'n1', kind: 'agent', title: '执行 1' },
    { id: 'n2', kind: 'agent', title: '执行 2' },
    { id: 'p1', kind: 'panel', title: '圆桌讨论' },
  ]);
  const ambiguous = buildCandidateChips(
    {
      code: 'patch_ambiguous',
      candidates: [
        { nodeId: 'n1', title: '执行 1', kind: 'agent' },
        { nodeId: 'n2', title: '执行 2', kind: 'agent' },
        { nodeId: 'p1', title: '圆桌讨论', kind: 'panel', role: 'proposer' },
      ],
    },
    { draft },
  );
  assert.equal(ambiguous.length, 3);
  assert.equal(ambiguous[0].kind, 'node');
  assert.equal(ambiguous[0].nodeId, 'n1');
  assert.equal(ambiguous[0].label, '执行 1');
  assert.match(ambiguous[0].meta, /任务/);
  assert.match(ambiguous[2].meta, /讨论\/圆桌/);
  assert.match(ambiguous[2].meta, /proposer/);

  const unknown = buildCandidateChips(
    {
      code: 'patch_unknown_harness',
      message: '无法识别 Harness：「Claude Code」',
      candidates: [
        { harnessId: 'workbuddy', name: 'WorkBuddy' },
        { harnessId: 'dsh', name: 'DeepSeek Harness' },
      ],
    },
    { draft, models: MODELS },
  );
  assert.equal(unknown.length, 2);
  assert.equal(unknown[0].kind, 'harness');
  assert.equal(unknown[0].label, 'WorkBuddy');
  assert.equal(unknown[1].harnessId, 'dsh');

  const many = buildCandidateChips({
    code: 'patch_ambiguous',
    candidates: Array.from({ length: 12 }, (_, index) => ({ nodeId: `n${index}`, title: `节点${index}` })),
  });
  assert.equal(many.length, 8);
  assert.equal(candidateNeedsClear(unknown[0]), true);
  assert.equal(candidateNeedsClear(null), false);
});

test('F2 patch-diff：候选解析用于重新预览（节点设 selectedNodeId；未知 Harness 替换原词）', () => {
  const error = {
    code: 'patch_unknown_harness',
    message: '无法识别 Harness：「Claude Code」',
    serverMessage: '无法识别 Harness：「Claude Code」',
  };
  assert.equal(parseUnknownHarnessRef(error, '把执行者换成 Claude Code'), 'Claude Code');
  const resolved = resolveCandidate({
    instruction: '把执行者换成 Claude Code',
    selectedNodeId: '',
    candidate: { kind: 'harness', harnessId: 'dsh', name: 'DeepSeek Harness', label: 'DeepSeek Harness' },
    error,
    models: MODELS,
  });
  assert.equal(resolved.instruction, '把执行者换成 DeepSeek Harness');
  assert.equal(resolved.label, 'DeepSeek Harness');

  const nodeResolved = resolveCandidate({
    instruction: '把它换成 DeepSeek',
    selectedNodeId: '',
    candidate: { kind: 'node', nodeId: 'n2', label: '执行 2' },
    models: MODELS,
  });
  assert.equal(nodeResolved.selectedNodeId, 'n2');
  assert.equal(nodeResolved.instruction, '把它换成 DeepSeek');

  const cleared = candidateNeedsClear({ kind: 'node', nodeId: 'n2', label: '执行 2' });
  assert.equal(cleared, true);

  setLocale('en');
  try {
    assert.equal(riskLabel('high'), 'High risk');
    const enItems = describeDiff({
      diff: {
        nodes: { added: [], removed: [], changed: [] },
        edges: { added: [], removed: [] },
        budget: {
          before: { policy: 'stop', limits: { maxTokens: 100000 } },
          after: { policy: 'stop', limits: { maxTokens: 150000 } },
        },
      },
    });
    assert.ok(enItems.some((item) => item.text === 'Budget: 100k → 150k'));
    assert.ok(!enItems.some((item) => /[\u4e00-\u9fff]/.test(item.text)));
  } finally {
    setLocale('zh');
  }
});

test('F2 patch-diff：requestId 幂等键合法且不重复', () => {
  const a = makeRequestId();
  const b = makeRequestId();
  assert.notEqual(a, b);
  for (const id of [a, b]) {
    assert.match(id, /^[A-Za-z0-9_.:-]{8,128}$/);
  }
});
