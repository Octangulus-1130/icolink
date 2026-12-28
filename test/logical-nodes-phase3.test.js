import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { validateDraftGraph } from '../src/drafts/validate.js';
import { expandComposites, expandModuleCalls } from '../src/drafts/expand.js';
import { compileDraft, draftGraphView } from '../src/drafts/compile.js';
import { evaluateTransform, extractList } from '../src/drafts/transform.js';
import { estimateFromNodes } from '../src/planner/index.js';
import { matchOutput, extractOutputField } from '../src/task-graph/condition.js';
import { expandDesign } from '../src/workflows/schema.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function compileCore() {
  return {
    config: {
      settings: { budget: { policy: 'stop', limits: {} } },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
    },
    workflows: null,
  };
}

function draftOf(tasks, extra = {}) {
  return normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: 'Phase3 逻辑节点',
    prompt: '验证逻辑节点',
    graph: { tasks },
    defaults: { harnesses: HARNESSES, synthesize: false },
    ...extra,
  });
}

function validateTasks(tasks) {
  const draft = draftOf(tasks);
  return validateDraftGraph(draft.graph.tasks, { harnessIds: HARNESSES, rawTasks: tasks });
}

test('switch 多分支：校验、展开为 condition+branch、字段/数值/默认比较与手搭等价编译', () => {
  const tasks = [
    {
      id: 'n1',
      kind: 'agent',
      title: '评分',
      description: '给出分数',
      assignedHarness: 'alpha',
      dependencies: [],
    },
    {
      id: 'sw',
      kind: 'switch',
      title: '按分数分流',
      description: '',
      dependencies: ['n1'],
      switch: {
        on: { ref: 'n1', field: 'score' },
        cases: [
          { id: 'high', op: 'gte', value: '80', to: ['pass'] },
          { id: 'mid', op: 'contains', value: 'ok', to: ['ok'] },
        ],
        defaultTo: ['fail'],
      },
    },
    {
      id: 'pass',
      kind: 'agent',
      title: '通过',
      description: '通过处理',
      assignedHarness: 'beta',
      dependencies: ['sw'],
    },
    {
      id: 'ok',
      kind: 'agent',
      title: '待定',
      description: '人工跟进',
      assignedHarness: 'beta',
      dependencies: ['sw'],
    },
    {
      id: 'fail',
      kind: 'agent',
      title: '失败',
      description: '失败处理',
      assignedHarness: 'gamma',
      dependencies: ['sw'],
    },
  ];
  const check = validateTasks(tasks);
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const draft = draftOf(tasks);
  const expanded = expandComposites(draft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(expanded.problems.length, 0, JSON.stringify(expanded.problems));
  assert.ok(!expanded.tasks.some((n) => n.kind === 'switch'));
  const conds = expanded.tasks.filter((n) => n.kind === 'condition');
  assert.equal(conds.length, 3);
  assert.ok(conds.some((c) => c.id === 'sw_c1' && c.condition.op === 'gte' && c.condition.field === 'score'));
  const def = conds.find((c) => c.id === 'sw_cdef');
  assert.ok(def && def.condition.op === 'noneOf' && def.condition.cases.length === 2);
  const pass = expanded.tasks.find((n) => n.id === 'pass');
  assert.deepEqual(pass.branch, { ref: 'sw_c1', matches: true });
  assert.ok(pass.dependencies.includes('sw_c1'));
  const fail = expanded.tasks.find((n) => n.id === 'fail');
  assert.equal(fail.branch.ref, 'sw_cdef');

  const compiled = compileDraft(compileCore(), draft);
  const byId = new Map(compiled.graph.tasks.map((t) => [t.id, t]));
  assert.equal(byId.get('pass').when.field, 'score');
  assert.equal(byId.get('pass').when.op, 'gte');
  assert.equal(byId.get('pass').when.negate, false);
  assert.equal(byId.get('fail').when.op, 'noneOf');
  assert.equal(byId.get('fail').when.cases.length, 2);

  // 手搭等价：与 switch 展开出的普通 condition/agent 图编译结果一致
  const manualDraft = draftOf(expanded.tasks);
  const manualCompiled = compileDraft(compileCore(), manualDraft);
  const normalizeTask = (t) => [
    t.id,
    [...t.dependencies].sort(),
    t.when?.op,
    t.when?.field || '',
    t.when?.negate,
    t.assignedHarness,
  ];
  assert.deepEqual(
    compiled.graph.tasks.map(normalizeTask).sort(),
    manualCompiled.graph.tasks.map(normalizeTask).sort(),
  );

  // 条件求值：字段提取 + 数值 + noneOf
  const out = '分析完成。\n{"score": 92, "summary": "good"}';
  assert.equal(matchOutput(out, { op: 'gte', value: '80', field: 'score' }), true);
  assert.equal(matchOutput(out, { op: 'lt', value: '80', field: 'score' }), false);
  assert.equal(
    matchOutput(out, { op: 'noneOf', field: 'score', cases: [{ op: 'gte', value: '80' }] }),
    false,
  );
  // 数值比较缺失/空/非数字时必须不成立（lt/lte 不能 fail-open）
  assert.equal(matchOutput(out, { op: 'lt', value: '10', field: 'missing' }), false);
  assert.equal(matchOutput(out, { op: 'lte', value: '10', field: 'missing' }), false);
  assert.equal(matchOutput('   ', { op: 'lt', value: '10' }), false);
  assert.equal(matchOutput('abc', { op: 'lte', value: '10' }), false);
  assert.equal(matchOutput('{"missing":""}', { op: 'lt', value: '10', field: 'missing' }), false);
  assert.equal(
    matchOutput(out, {
      op: 'noneOf',
      field: 'score',
      cases: [
        { op: 'gte', value: '95' },
        { op: 'contains', value: 'never' },
      ],
    }),
    true,
  );
  assert.equal(extractOutputField('score: 88\nnotes: ok', 'score'), '88');
  assert.equal(extractOutputField(out, 'score'), '92');
  // 原型键被拒绝
  assert.equal(extractOutputField(out, '__proto__'), '');
});

test('switch 校验错误：无分支、非法引用、非法算子、目标缺失/重复、超上限', () => {
  const agent = { id: 'n1', kind: 'agent', description: 'x', dependencies: [] };
  assert.equal(
    validateTasks([agent, { id: 'sw', kind: 'switch', dependencies: ['n1'], switch: {} }]).code,
    'switch_no_cases',
  );
  assert.equal(
    validateTasks([
      agent,
      {
        id: 'sw',
        kind: 'switch',
        dependencies: ['n1'],
        switch: { on: { ref: 'n1' }, cases: [{ op: 'between', value: 'x', to: ['b'] }] },
      },
      { id: 'b', kind: 'agent', description: 'y', dependencies: ['sw'] },
    ]).code,
    'switch_op_invalid',
  );
  assert.equal(
    validateTasks([
      agent,
      {
        id: 'sw',
        kind: 'switch',
        dependencies: ['n1'],
        switch: { on: { ref: 'missing' }, cases: [{ op: 'equals', value: 'x', to: ['b'] }] },
      },
      { id: 'b', kind: 'agent', description: 'y', dependencies: ['sw'] },
    ]).code,
    'switch_ref_invalid',
  );
  assert.equal(
    validateTasks([
      agent,
      { id: 'sw', kind: 'switch', dependencies: ['n1'], switch: { cases: [{ op: 'equals', value: 'x' }] } },
    ]).code,
    'switch_target_invalid',
  );
  const nine = Array.from({ length: 9 }, (_, i) => ({ op: 'equals', value: String(i) }));
  assert.equal(
    validateTasks([agent, { id: 'sw', kind: 'switch', dependencies: ['n1'], switch: { cases: nine } }]).code,
    'switch_no_cases',
  );
});

test('fan-out/map：参与者/列表展开为并行普通任务、over 运行期有界展开元数据与上限', () => {
  const participants = ['alpha', 'beta', 'gamma'].map((harnessId) => ({ harnessId, title: harnessId }));
  const tasks = [
    { id: 'plan', kind: 'agent', description: '给出计划', assignedHarness: 'alpha', dependencies: [] },
    {
      id: 'fo',
      kind: 'fan-out',
      title: '并行实现',
      description: '按 {{item}} 实现并验证',
      dependencies: ['plan'],
      fanOut: { participants, itemVar: 'item', maxItems: 8 },
    },
  ];
  const check = validateTasks(tasks);
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const draft = draftOf(tasks);
  const expanded = expandComposites(draft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(expanded.problems.length, 0, JSON.stringify(expanded.problems));
  const children = expanded.tasks.filter((n) => n.id.startsWith('fo_i'));
  assert.equal(children.length, 3);
  for (const child of children) {
    assert.deepEqual(child.dependencies, ['plan']);
    assert.ok(child.assignedHarness);
  }
  const compiled = compileDraft(compileCore(), draft);
  assert.equal(compiled.graph.tasks.filter((t) => t.id.startsWith('fo_i')).length, 3);

  // 列表项展开：itemVar 替换
  const itemDraft = draftOf([
    {
      id: 'map1',
      kind: 'fan-out',
      title: '列表映射',
      description: '处理 {{item}}',
      dependencies: [],
      fanOut: { items: ['a', 'b'], itemVar: 'item' },
    },
  ]);
  const itemExp = expandComposites(itemDraft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(itemExp.problems.length, 0);
  const itemChildren = itemExp.tasks.filter((n) => n.id.startsWith('map1_i'));
  assert.ok(itemChildren.some((n) => n.description.includes('处理 a')));
  assert.ok(itemChildren.some((n) => n.description.includes('处理 b')));

  // over 运行期动态展开：保留 fanOut 元数据 + 依赖上游
  const overTasks = [
    { id: 'src', kind: 'agent', description: '输出列表', assignedHarness: 'alpha', dependencies: [] },
    {
      id: 'dyn',
      kind: 'fan-out',
      title: '动态映射',
      description: '处理 {{item}}',
      dependencies: ['src'],
      fanOut: { over: 'items', itemVar: 'item', maxItems: 4 },
    },
  ];
  assert.equal(validateTasks(overTasks).ok, true);
  const overDraft = draftOf(overTasks);
  const overCompiled = compileDraft(compileCore(), overDraft);
  const dyn = overCompiled.graph.tasks.find((t) => t.id === 'dyn');
  assert.equal(dyn.fanOut.over, 'items');
  assert.equal(dyn.fanOut.maxItems, 4);
  assert.equal(dyn.fanOut.itemVar, 'item');

  // 上限与参数错误
  assert.equal(
    validateTasks([
      {
        id: 'big',
        kind: 'fan-out',
        description: 'x',
        fanOut: { items: Array.from({ length: 17 }, (_, i) => `i${i}`) },
      },
    ]).code,
    'fanout_too_large',
  );
  assert.equal(
    validateTasks([{ id: 'e', kind: 'fan-out', description: 'x', dependencies: [] }]).code,
    'fanout_item_invalid',
  );
  assert.deepEqual(extractList('{"items":["a","b","c"]}', 'items'), ['a', 'b', 'c']);
});

test('transform 模板变换：白名单校验、安全拒绝、确定性求值与资源上限', () => {
  const good = {
    id: 'tf1',
    kind: 'transform',
    title: '汇总字段',
    description: '字段变换',
    dependencies: ['n1'],
    transform: {
      outputs: [
        { name: 'summary', template: '前情：{{inputs}}\n参数：{{params.topic}}\n上游：{{steps.n1.summary}}' },
        { name: 'score', template: '{{steps.n1.score}}' },
      ],
      writeKnowledge: true,
    },
  };
  const tasks = [
    { id: 'n1', kind: 'agent', description: '分析', assignedHarness: 'alpha', dependencies: [] },
    good,
  ];
  assert.equal(validateTasks(tasks).ok, true, JSON.stringify(validateTasks(tasks).problems));
  const draft = draftOf(tasks);
  const compiled = compileDraft(compileCore(), draft, { params: { topic: '架构' } });
  const tfTask = compiled.graph.tasks.find((t) => t.id === 'tf1');
  assert.equal(tfTask.transform.outputs.length, 2);
  const result = evaluateTransform(good.transform, {
    params: { topic: '架构' },
    inputs: '上游输出文本',
    steps: { n1: { output: '完成\n{"summary":"ok","score":8}' } },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.outputs.summary, '前情：上游输出文本\n参数：架构\n上游：ok');
  assert.equal(result.outputs.score, '8');
  const est = estimateFromNodes(draft.graph.tasks, { harnessIds: HARNESSES });
  assert.equal(est.minAgentCalls, 1, 'transform 不调用 Harness');
  assert.equal(est.maxAgentCalls >= 1, true);

  const unsafe = [
    [{ name: 'x', template: '{{__proto__.polluted}}' }],
    [{ name: 'x', template: '{{process.env.SECRET}}' }],
    [{ name: 'x', template: '${process.exit(1)}' }],
    [{ name: 'x', template: 'eval(1)' }],
    [{ name: 'x', template: '{{params.x' }],
    [{ name: '1bad', template: '{{inputs}}' }],
  ];
  for (const outputs of unsafe) {
    const chk = validateTasks([
      { id: 'n1', kind: 'agent', description: '分析', assignedHarness: 'alpha', dependencies: [] },
      { ...good, id: 'tf1', dependencies: ['n1'], transform: { outputs } },
    ]);
    assert.equal(chk.ok, false, JSON.stringify(outputs));
    assert.ok(
      ['transform_unsafe_expression', 'transform_template_invalid'].includes(chk.code),
      `${chk.code} for ${JSON.stringify(outputs)}`,
    );
  }
  const badEval = evaluateTransform(
    { outputs: [{ name: 'x', template: '{{__proto__.x}}' }] },
    { params: {} },
  );
  assert.equal(badEval.ok, false);
  assert.equal(badEval.code, 'transform_unsafe_expression');
  // 原型污染参数不可读
  const proto = evaluateTransform(
    { outputs: [{ name: 'x', template: '{{params.constructor.name}}' }] },
    { params: { safe: 1 } },
  );
  assert.equal(proto.ok, false);
  // 总输出超限（8 个输出各 4000 字占位符）
  const bigSteps = { n1: { output: 'x'.repeat(5000) } };
  const bigOutputs = Array.from({ length: 8 }, (_, i) => ({
    name: `o${i}`,
    template: '{{steps.n1.output}}',
  }));
  const tooBig = evaluateTransform({ outputs: bigOutputs }, { steps: bigSteps });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'transform_too_large');
  // 模板长度/数量校验
  const tooMany = Array.from({ length: 9 }, (_, i) => ({ name: `o${i}`, template: 'x' }));
  assert.equal(
    validateTasks([good, { ...good, id: 'tf9', transform: { outputs: tooMany } }].slice(1)).code,
    'transform_template_invalid',
  );
});

test('subflow/module-call：模组参数校验与一层展开、未知/嵌套/参数映射', () => {
  const tasks = [
    {
      id: 'call1',
      kind: 'subflow',
      title: '调用复核模组',
      dependencies: [],
      moduleId: 'mod_review_revise',
      params: { makerHarness: 'alpha', reviewerHarness: 'beta', maxRevisions: 2 },
    },
  ];
  assert.equal(validateTasks(tasks).ok, true, JSON.stringify(validateTasks(tasks).problems));
  const draft = draftOf(tasks);
  const compiled = compileDraft(compileCore(), draft);
  const agents = compiled.graph.tasks.map((t) => t.id);
  assert.ok(agents.some((id) => id.startsWith('call1_impl')));
  assert.equal(compiled.graph.tasks.find((t) => t.id === 'call1_impl').reviewer, 'beta');
  assert.equal(compiled.graph.tasks.find((t) => t.id === 'call1_impl').reviewPolicy.maxRevisions, 2);

  // 未知模组 / 非法参数
  const unknown = draftOf([{ id: 's', kind: 'subflow', dependencies: [], moduleId: 'mod_missing_x' }]);
  assert.equal(
    validateTasks([{ id: 's', kind: 'subflow', dependencies: [], moduleId: 'mod_missing_x' }]).ok,
    true,
    '校验层只验证形状',
  );
  assert.throws(() => compileDraft(compileCore(), unknown), /模块调用失败|模组/);
  const badParams = draftOf([
    {
      id: 's',
      kind: 'subflow',
      dependencies: [],
      moduleId: 'mod_review_revise',
      params: { maxRevisions: 99 },
    },
  ]);
  assert.throws(() => compileDraft(compileCore(), badParams));

  // 空模块 id 校验错误
  assert.equal(validateTasks([{ id: 's', kind: 'subflow', dependencies: [] }]).code, 'draft_invalid');

  // 模板 subflow 参数映射与占位符渲染（一层）
  const childTemplate = {
    id: 'wf_abcdef12',
    name: '子模板',
    params: [
      { name: 'topic', type: 'string', required: true, maxLength: 100 },
      { name: 'rounds', type: 'number', default: 1 },
    ],
    graph: {
      tasks: [
        {
          id: 'sub_task',
          kind: 'agent',
          title: '处理 {{topic}}',
          description: '主题 {{topic}}',
          assignedHarness: 'alpha',
          dependencies: [],
        },
      ],
    },
  };
  const mapped = expandDesign(
    [
      {
        id: 'call2',
        kind: 'subflow',
        templateId: 'wf_abcdef12',
        title: '调用子模板',
        dependencies: [],
        params: { topic: '{{mainTopic}}', rounds: 2 },
      },
    ],
    { resolve: () => childTemplate, values: { mainTopic: '迁移方案' }, checkParams: true },
  );
  assert.equal(mapped.problems.length, 0, JSON.stringify(mapped.problems));
  const sub = mapped.tasks.find((t) => t.id.endsWith('_sub_task'));
  assert.ok(sub && sub.description.includes('迁移方案'));

  // 模组嵌套限制：只允许一层
  const nested = expandModuleCalls([
    { id: 'a', kind: 'subflow', moduleId: 'mod_trigger_flow', params: { bodyModuleId: 'mod_single_task' } },
  ]);
  assert.equal(nested.problems.length, 0, JSON.stringify(nested.problems));
  assert.ok(nested.tasks.some((t) => t.kind === 'trigger'));
});

test('approval 设计节点：字段边界、上限、编译保留运行时元数据、draft GraphView 标记', () => {
  const tasks = [
    { id: 'n1', kind: 'agent', description: '准备', assignedHarness: 'alpha', dependencies: [] },
    {
      id: 'ap1',
      kind: 'approval',
      title: '人工确认',
      dependencies: ['n1'],
      approval: { when: 'after', prompt: '确认是否发布', timeoutMs: 120000, onTimeout: 'complete' },
    },
    { id: 'n2', kind: 'agent', description: '发布', assignedHarness: 'beta', dependencies: ['ap1'] },
  ];
  const check = validateTasks(tasks);
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const draft = draftOf(tasks);
  const compiled = compileDraft(compileCore(), draft);
  const ap = compiled.graph.tasks.find((t) => t.id === 'ap1');
  assert.equal(ap.approval.when, 'after');
  assert.equal(ap.approval.prompt, '确认是否发布');
  assert.equal(ap.approval.timeoutMs, 120000);
  assert.equal(ap.approval.onTimeout, 'complete');
  assert.deepEqual(compiled.graph.tasks.find((t) => t.id === 'n2').dependencies, ['ap1']);
  const view = draftGraphView(draft);
  assert.equal(view.nodes.find((n) => n.id === 'ap1').kind, 'approval');
  assert.equal(view.nodes.find((n) => n.id === 'ap1').approval.required, true);

  // 边界：超时下限/上限
  assert.equal(
    validateTasks([{ id: 'a', kind: 'approval', approval: { timeoutMs: 59999 } }]).code,
    'approval_timeout_invalid',
  );
  assert.equal(
    validateTasks([{ id: 'a', kind: 'approval', approval: { timeoutMs: 604800001 } }]).code,
    'approval_timeout_invalid',
  );
  // after 必须指向被确认任务
  assert.equal(
    validateTasks([{ id: 'a', kind: 'approval', approval: { when: 'after', prompt: 'x' } }]).code,
    'approval_target_invalid',
  );
  // 每图最多 8 个
  const nine = Array.from({ length: 9 }, (_, i) => ({
    id: `ap${i}`,
    kind: 'approval',
    dependencies: [],
    approval: { prompt: '确认' },
  }));
  assert.equal(validateTasks(nine).code, 'approval_limit_exceeded');
  // agent 形态携带 approval/transform/fanOut 元数据时同样执行边界/安全校验
  assert.equal(
    validateTasks([{ id: 'a', kind: 'agent', description: 'x', approval: { timeoutMs: 1 } }]).code,
    'approval_timeout_invalid',
  );
  assert.equal(
    validateTasks([
      {
        id: 'a',
        kind: 'agent',
        description: 'x',
        transform: { outputs: [{ name: 's', template: '{{__proto__.x}}' }] },
      },
    ]).code,
    'transform_unsafe_expression',
  );
  assert.equal(
    validateTasks([{ id: 'a', kind: 'agent', description: 'x', fanOut: { maxItems: 2 } }]).code,
    'fanout_item_invalid',
  );
});

test('loop 展开支持 until.field 结构化字段早停；面板 maxRounds 展开与手搭普通图同构', () => {
  const tasks = [
    { id: 'n1', kind: 'agent', description: '开始', assignedHarness: 'alpha', dependencies: [] },
    {
      id: 'loop1',
      kind: 'loop',
      title: '迭代',
      dependencies: ['n1'],
      params: {
        maxIterations: 3,
        minIterations: 1,
        until: { refId: 'check', op: 'equals', value: 'false', negate: true, field: 'continue' },
        body: {
          tasks: [
            {
              id: 'work',
              kind: 'agent',
              title: '修复',
              description: '修',
              assignedHarness: 'beta',
              dependencies: [],
            },
            {
              id: 'check',
              kind: 'agent',
              title: '检查',
              description: '查',
              assignedHarness: 'gamma',
              dependencies: ['work'],
            },
          ],
        },
      },
    },
  ];
  assert.equal(validateTasks(tasks).ok, true, JSON.stringify(validateTasks(tasks).problems));
  const draft = draftOf(tasks);
  const expanded = expandComposites(draft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(expanded.problems.length, 0, JSON.stringify(expanded.problems));
  const r2work = expanded.tasks.find((n) => n.id === 'loop1_r2_work');
  assert.ok(r2work);
  assert.equal(r2work.when.field, 'continue');
  assert.equal(r2work.when.op, 'equals');
  assert.equal(r2work.when.negate, true);
  const compiled = compileDraft(compileCore(), draft);
  assert.equal(compiled.graph.tasks.filter((t) => t.id.startsWith('loop1_r')).length, 6);

  // panel 展开与手搭同构
  const panelDraft = draftOf([
    {
      id: 'p1',
      kind: 'panel',
      title: '圆桌',
      params: {
        topic: '方案取舍',
        participants: [
          { harnessId: 'alpha', role: 'proposer' },
          { harnessId: 'beta', role: 'red-team' },
        ],
        maxRounds: 2,
        minRounds: 1,
        consensus: { strategy: 'until', untilField: 'continue' },
      },
    },
  ]);
  const panelExp = expandComposites(panelDraft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(panelExp.problems.length, 0);
  const r1Participants = panelExp.tasks.filter((n) => n.id.startsWith('p1_r1_p'));
  assert.equal(r1Participants.length, 2);
  assert.equal(panelExp.tasks.find((n) => n.id === 'p1_r1_h').dependencies.length, 2);
  const r2 = panelExp.tasks.find((n) => n.id === 'p1_r2_p1');
  assert.equal(r2.when.field, 'continue');
  assert.equal(r2.when.op, 'equals');
  assert.equal(r2.when.negate, true);
  // 手搭普通图（同样的 agent 节点）与 panel 展开图编译结果等价
  const manualDraft = draftOf(panelExp.tasks);
  const a = compileDraft(compileCore(), panelDraft);
  const b = compileDraft(compileCore(), manualDraft);
  const shape = (g) =>
    g.graph.tasks.map((t) => ({
      id: t.id,
      deps: [...t.dependencies].sort(),
      when: t.when
        ? {
            ref: t.when.ref,
            op: t.when.op,
            value: t.when.value,
            field: t.when.field || '',
            negate: t.when.negate,
          }
        : null,
      harness: t.assignedHarness,
    }));
  assert.deepEqual(shape(a), shape(b));
});

test('变换与 fan-out 运行期执行：不调用 Harness 的确定性输出、动态列表有界展开、黑板写入', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-p3-logic-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = HARNESSES.map((id) => ({
    id,
    name: id,
    monogram: id.slice(0, 2),
    detected: true,
    timeoutMs: 60000,
  }));
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60000,
      workspaceRoots: [dir],
      budget: { policy: 'stop', limits: {} },
    },
    mergeHarnesses: () => harnesses.map((h) => ({ merged: { ...h } })),
    findHarness: (id) => harnesses.find((h) => h.id === id) || null,
    runtimeSecrets: () => ({}),
  };
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push({ id: harness.id, prompt });
      if (prompt.includes('内部产出')) {
        return {
          state: 'COMPLETED',
          reason: 'ok',
          output: '```json\n{"items":["a","b","c"]}\n```\n完成',
          exitCode: 0,
          durationMs: 2,
          error: '',
        };
      }
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: `done ${harness.id}\n{"summary":"摘要","score":7}`,
        exitCode: 0,
        durationMs: 2,
        error: '',
      };
    },
  });
  const draft = normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '逻辑节点运行',
    prompt: '处理列表并变换',
    params: [{ name: 'topic', type: 'string', default: '默认主题' }],
    graph: {
      tasks: [
        {
          id: 'src',
          kind: 'agent',
          title: '输出列表',
          description: '内部产出 JSON 列表 {"items":["a","b","c"]}',
          assignedHarness: 'alpha',
          dependencies: [],
        },
        {
          id: 'map',
          kind: 'fan-out',
          title: '动态映射',
          description: '处理 {{item}}',
          dependencies: ['src'],
          fanOut: { over: 'items', itemVar: 'item', maxItems: 2 },
        },
        {
          id: 'tf',
          kind: 'transform',
          title: '确定性汇总',
          description: '模板变换',
          dependencies: ['src', 'map'],
          transform: {
            outputs: [
              {
                name: 'summary',
                template: '主题={{params.topic}}|{{steps.src.summary}}|map={{steps.map.output}}',
              },
            ],
            writeKnowledge: true,
          },
        },
      ],
    },
    defaults: { harnesses: HARNESSES, synthesize: false },
    target: { projectId: '', cwd: dir, workspace: dir },
  });
  const compiled = compileDraft({ config, workflows: null }, draft, {
    confirmedBy: 'local-user',
    confirmedAt: new Date().toISOString(),
    confirmedHash: 'c'.repeat(64),
  });
  const run = await orchestrator.start(compiled.startInput, { runId: 'run_phase3logic1' });
  for (let i = 0; i < 1000; i += 1) {
    const cur = store.get(run.id);
    if (cur && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(cur.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const final = store.get(run.id);
  assert.equal(final.state, 'COMPLETED', JSON.stringify(final.failures));
  const tasks = final.graph.tasks;
  const mapTask = tasks.find((x) => x.id === 'map');
  assert.equal(mapTask.status, 'COMPLETED');
  // 动态列表最多 maxItems=2 项 → harness 调用：src 1 次 + map 2 次 = 3 次，transform 不调用
  assert.equal(calls.length, 3, JSON.stringify(calls.map((c) => c.prompt.slice(0, 30))));
  assert.ok(calls.some((c) => c.prompt.includes('处理 a')));
  assert.ok(calls.some((c) => c.prompt.includes('处理 b')));
  assert.equal(
    calls.some((c) => c.prompt.includes('处理 c')),
    false,
  );
  const tf = tasks.find((x) => x.id === 'tf');
  assert.equal(tf.status, 'COMPLETED');
  assert.ok(String(tf.outputDigest || '').includes('主题=默认主题'), tf.outputDigest);
  assert.ok(String(tf.outputDigest || '').includes('摘要'), tf.outputDigest);
  const knowledge = orchestrator.knowledgeOf(final.id);
  const entries = Array.isArray(knowledge) ? knowledge : knowledge.entries || [];
  assert.ok(entries.some((e) => e.kind === 'evidence' && /transform tf/.test(e.content)));
});
