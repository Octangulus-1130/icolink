/**
 * GraphView 纯投影（批次 1a）：任意运行（显式图/模板/主管/旧四模式/无图旧记录）
 * 统一成节点 + 边 + 状态 + 检查器摘要。只读派生，不含正文、不含绝对路径、有界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GRAPH_VIEW_LIMITS,
  buildGraphView,
  boundGraphView,
  graphViewBytes,
  diffGraphViews,
  slimRunForStream,
  splitChunkText,
} from '../src/graph-view.js';

const iso = '2026-12-27T00:00:00.000Z';

function baseRun(over = {}) {
  return {
    id: 'run_gv000001',
    threadId: 'run_gv000001',
    prompt: '请分析这个问题',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    harnessIds: ['workbuddy', 'dsh'],
    cwd: 'C:\\Users\\secret\\project',
    createdAt: iso,
    updatedAt: iso,
    startedAt: iso,
    endedAt: iso,
    steps: [],
    ...over,
  };
}

function step(over = {}) {
  return {
    id: 'stp_1',
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    role: 'maker',
    attempt: 1,
    round: 1,
    label: '分析',
    taskId: '',
    deliverable: true,
    state: 'COMPLETED',
    durationMs: 1200,
    ...over,
  };
}

test('GraphView：显式任务图包含节点/依赖边/状态/复核/finding/产物与节点↔step 映射', () => {
  const run = baseRun({
    mode: 'lead',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '取数',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 2,
          artifacts: ['C:\\Users\\secret\\project\\out\\report.md'],
          reviews: [
            {
              status: 'REQUEST_CHANGES',
              revision: 1,
              issues: [{ id: 'i1', severity: 'high', description: '缺少来源引用' }],
              summary: '需要补充依据',
            },
          ],
        },
        {
          id: 't2',
          title: '收口',
          status: 'FAILED',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
          attempts: 1,
          needsHuman: true,
          error: '退出码 1',
          reviews: [{ status: 'REJECT', revision: 0, issues: [] }],
        },
      ],
      nodeMap: { d1: ['t1'], d2: ['t2'] },
      progress: { completed: 1, failed: 1, total: 2 },
      ok: false,
    },
    design: {
      tasks: [
        { id: 'd1', kind: 'agent', title: '取数', assignedHarness: 'workbuddy', dependencies: [] },
        { id: 'd2', kind: 'verify', title: '复核', assignedHarness: 'dsh', dependencies: ['d1'] },
      ],
    },
    steps: [
      step({ id: 'stp_old', taskId: 't1', attempt: 1, state: 'FAILED', supersededBy: 'stp_new' }),
      step({ id: 'stp_new', taskId: 't1', attempt: 2, state: 'COMPLETED', durationMs: 800 }),
      step({
        id: 'stp_2',
        taskId: 't2',
        harnessId: 'dsh',
        role: 'verifier',
        state: 'FAILED',
        error: '退出码 1',
      }),
    ],
    artifacts: [],
  });
  const knowledge = [
    {
      id: 'k1',
      kind: 'review_finding',
      content: '产物缺少测试覆盖',
      status: 'open',
      taskId: 't2',
      severity: 'medium',
    },
    { id: 'k2', kind: 'claim', content: '不应出现无关条目', taskId: 'other' },
  ];
  const view = buildGraphView(run, { knowledge });

  assert.equal(view.runId, run.id);
  assert.equal(view.derivedFrom, 'design');
  assert.equal(view.legacy, false);
  assert.equal(view.state, 'COMPLETED');
  assert.equal(view.counts.total, 2);
  assert.equal(view.nodes.length, 2);
  assert.equal(
    view.edges.some((edge) => edge.from === 'd1' && edge.to === 'd2'),
    true,
  );
  const n1 = view.nodes.find((node) => node.id === 'd1');
  assert.equal(n1.title, '取数');
  assert.equal(n1.harnessId, 'workbuddy');
  assert.equal(n1.status, 'COMPLETED');
  assert.equal(n1.attempts, 2);
  assert.equal(n1.stepId, 'stp_new');
  assert.deepEqual(n1.stepIds, ['stp_old', 'stp_new']);
  assert.equal(n1.reviews.count, 1);
  assert.equal(n1.reviews.status, 'REQUEST_CHANGES');
  assert.equal(
    n1.findings.some((item) => /缺少来源引用/.test(item.text)),
    true,
  );
  assert.equal(n1.artifacts.items.length, 1);
  assert.equal(n1.artifacts.items[0].includes('secret'), false);
  assert.equal(/^[A-Za-z]:[\\/]/.test(n1.artifacts.items[0]), false);
  assert.equal(n1.position !== null, true);
  const n2 = view.nodes.find((node) => node.id === 'd2');
  assert.equal(n2.status, 'FAILED');
  assert.equal(n2.needsHuman, true);
  assert.equal(n2.stepId, 'stp_2');
  assert.equal(
    n2.findings.some((item) => /缺少测试覆盖/.test(item.text)),
    true,
  );
  assert.equal(
    n2.findings.some((item) => /无关条目/.test(item.text)),
    false,
  );
  assert.equal(n2.reviews.verdicts.includes('REJECT'), true);
  assert.deepEqual(view.stepMap, { stp_old: 'd1', stp_new: 'd1', stp_2: 'd2' });
});

test('GraphView：显式 run.graph（无 design）读取任务依赖与并行/汇合字段', () => {
  const run = baseRun({
    mode: 'lead',
    graph: {
      tasks: [
        { id: 'a', title: 'A', status: 'RUNNING', assignedHarness: 'workbuddy', dependencies: [] },
        { id: 'b', title: 'B', status: 'PENDING', assignedHarness: 'dsh', dependencies: ['a'] },
        {
          id: 'j',
          title: '汇合',
          status: 'PENDING',
          dependencies: ['a', 'b'],
          join: { mode: 'all', count: 2 },
        },
      ],
    },
    steps: [step({ id: 's_a', taskId: 'a', state: 'RUNNING' })],
  });
  const view = buildGraphView(run);
  assert.equal(view.derivedFrom, 'graph');
  assert.equal(view.nodes.length, 3);
  const a = view.nodes.find((n) => n.id === 'a');
  assert.equal(a.status, 'RUNNING');
  assert.equal(a.stepId, 's_a');
  const j = view.nodes.find((n) => n.id === 'j');
  assert.deepEqual(j.join, { mode: 'all', count: 2 });
  assert.ok(view.edges.some((e) => e.from === 'a' && e.to === 'j'));
  assert.ok(view.edges.some((e) => e.from === 'b' && e.to === 'j'));
  assert.ok(view.nodes.every((n) => Number.isInteger(n.layer)));
});

test('GraphView：旧广播模式（无 graph）推导并行成员节点 + 汇总节点', () => {
  const run = baseRun({
    mode: 'broadcast',
    graph: null,
    design: null,
    steps: [
      step({ id: 's1', harnessId: 'workbuddy', name: 'WorkBuddy', state: 'COMPLETED' }),
      step({ id: 's2', harnessId: 'dsh', name: 'DSH', state: 'FAILED', error: '超时' }),
    ],
    synthesis: { id: 'syn1', harnessId: 'workbuddy', name: 'WorkBuddy', state: 'COMPLETED', durationMs: 300 },
  });
  const view = buildGraphView(run);
  assert.equal(view.legacy, true);
  assert.equal(view.legacyMode, 'broadcast');
  assert.equal(view.derivedFrom, 'steps');
  assert.equal(view.nodes.length, 3);
  const s1 = view.nodes.find((n) => n.stepIds.includes('s1'));
  const s2 = view.nodes.find((n) => n.stepIds.includes('s2'));
  const syn = view.nodes.find((n) => n.role === 'synthesizer' || n.kind === 'summary');
  assert.ok(s1 && s2 && syn);
  assert.equal(view.edges.filter((e) => e.type === 'parallel').length, 2);
  assert.equal(
    view.edges.some((e) => e.from === s1.id && e.to === syn.id && e.type === 'summary'),
    true,
  );
  assert.equal(
    view.edges.some((e) => e.from === s2.id && e.to === syn.id && e.type === 'summary'),
    true,
  );
  assert.equal(JSON.stringify(view).includes('超时'), true);
  assert.equal(view.modeLabel.length > 0, true);
});

test('GraphView：旧接力模式推导链式顺序边', () => {
  const run = baseRun({
    mode: 'relay',
    steps: [
      step({ id: 'r1', harnessId: 'workbuddy', state: 'COMPLETED' }),
      step({ id: 'r2', harnessId: 'dsh', name: 'DSH', state: 'COMPLETED' }),
    ],
  });
  const view = buildGraphView(run);
  assert.equal(view.legacy, true);
  assert.equal(view.legacyMode, 'relay');
  assert.equal(view.nodes.length, 2);
  const seqEdges = view.edges.filter((e) => e.type === 'sequence');
  assert.equal(seqEdges.length, 1);
  assert.equal(seqEdges[0].from, view.nodes[0].id);
  assert.equal(seqEdges[0].to, view.nodes[1].id);
});

test('GraphView：旧圆桌模式按 round 分层，边带轮次', () => {
  const run = baseRun({
    mode: 'roundtable',
    rounds: 2,
    steps: [
      step({ id: 'r1a', harnessId: 'workbuddy', round: 1 }),
      step({ id: 'r1b', harnessId: 'dsh', round: 1, name: 'DSH' }),
      step({ id: 'r2a', harnessId: 'workbuddy', round: 2 }),
      step({ id: 'r2b', harnessId: 'dsh', round: 2, name: 'DSH' }),
    ],
    synthesis: { id: 'syn', harnessId: 'workbuddy', state: 'COMPLETED' },
  });
  const view = buildGraphView(run);
  assert.equal(view.legacyMode, 'roundtable');
  assert.equal(view.nodes.filter((n) => n.round === 1).length, 2);
  assert.equal(view.nodes.filter((n) => n.round === 2).length, 2);
  const roundEdges = view.edges.filter((e) => e.type === 'round');
  assert.ok(roundEdges.length >= 2);
  assert.ok(roundEdges.every((e) => e.label));
  const layers = view.nodes.map((n) => n.layer);
  assert.ok(layers.some((l) => l > 0));
});

test('GraphView：旧主管模式无 graph 时由步骤/角色推导规划、成员与汇总', () => {
  const run = baseRun({
    mode: 'lead',
    steps: [
      step({
        id: 'p1',
        harnessId: 'workbuddy',
        role: 'lead',
        deliverable: false,
        label: '规划',
        state: 'COMPLETED',
      }),
      step({ id: 'w1', harnessId: 'workbuddy', role: 'worker', label: '执行 A', taskId: 't1' }),
      step({ id: 'w2', harnessId: 'dsh', role: 'worker', label: '执行 B', taskId: 't2', name: 'DSH' }),
    ],
    synthesis: { id: 'syn', harnessId: 'workbuddy', state: 'COMPLETED' },
  });
  const view = buildGraphView(run);
  assert.equal(view.legacy, true);
  assert.equal(view.legacyMode, 'lead');
  const plan = view.nodes.find((n) => n.stepIds.includes('p1'));
  assert.equal(plan.role, 'lead');
  assert.equal(plan.deliverable, false);
  assert.ok(view.edges.some((e) => e.from === plan.id && e.type === 'dependency'));
});

test('GraphView：运行中/终态/取消/失败状态归一', () => {
  const running = buildGraphView(
    baseRun({
      state: 'RUNNING',
      graph: {
        tasks: [
          { id: 'a', status: 'RUNNING', dependencies: [] },
          { id: 'b', status: 'PENDING', dependencies: ['a'], skipped: true },
        ],
      },
    }),
  );
  assert.equal(running.state, 'RUNNING');
  const b = running.nodes.find((n) => n.id === 'b');
  assert.equal(b.status, 'SKIPPED');
  assert.equal(b.skipped, true);

  const cancelled = buildGraphView(
    baseRun({
      state: 'CANCELLED',
      cancelled: true,
      graph: {
        tasks: [
          { id: 'a', status: 'RUNNING' },
          { id: 'b', status: 'PENDING' },
        ],
      },
    }),
  );
  assert.equal(cancelled.state, 'CANCELLED');
  assert.ok(cancelled.nodes.every((n) => n.status === 'CANCELLED'));

  const failed = buildGraphView(
    baseRun({
      state: 'FAILED',
      graph: {
        tasks: [
          { id: 'a', status: 'FAILED', error: 'boom' },
          { id: 'b', status: 'BLOCKED' },
        ],
      },
    }),
  );
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.nodes.find((n) => n.id === 'a').status, 'FAILED');
  assert.equal(failed.nodes.find((n) => n.id === 'b').status, 'BLOCKED');
});

test('GraphView：审批/预算/同步摘要与运行 meta 字段有界', () => {
  const run = baseRun({
    state: 'RUNNING',
    budget: {
      policy: 'ask',
      paused: true,
      limits: { maxCostUsd: 5, maxTokens: 100000 },
      usage: { tokens: 1200, costUsd: 0.5 },
    },
    decisionGate: { pending: true, expiresAt: iso },
    graph: {
      tasks: [
        {
          id: 'a',
          title: '敏感',
          status: 'RUNNING',
          dependencies: [],
          approval: { required: true, pending: true, expiresAt: iso },
        },
      ],
    },
    steps: [
      step({
        id: 's1',
        taskId: 'a',
        state: 'RUNNING',
        usage: { tokens: { value: 100, source: 'measured' } },
      }),
    ],
  });
  const view = buildGraphView(run);
  const node = view.nodes[0];
  assert.equal(node.approval.pending, true);
  assert.equal(view.budget.paused, true);
  assert.equal(view.budget.policy, 'ask');
  assert.equal(view.decision.pending, true);
  assert.equal(view.state, 'RUNNING');
});

test('GraphView：不返回正文/原始输出/绝对路径，且 payload 有界', () => {
  const secretBody = 'BODY_SECRET_PAYLOAD_'.repeat(200);
  const abs = 'C:\\Users\\alice\\private\\secret.txt';
  const run = baseRun({
    prompt: secretBody,
    note: 'note泄露' + secretBody,
    graph: {
      tasks: Array.from({ length: 60 }, (_, i) => ({
        id: `t${i + 1}`,
        title: `任务 ${i + 1} ${'x'.repeat(100)}`,
        description: secretBody,
        status: 'COMPLETED',
        dependencies: i === 0 ? [] : [`t${i}`],
        artifacts: [abs, '/home/alice/secret.txt', 'out/ok.md'],
        error: abs,
        reviews: [
          {
            status: 'PASS',
            issues: Array.from({ length: 20 }, (_, _k) => ({ description: `${abs} ${secretBody}` })),
          },
        ],
      })),
      nodeMap: {},
    },
    steps: [
      step({
        id: 's1',
        taskId: 't1',
        output: secretBody,
        context: { injected: secretBody },
        error: abs,
      }),
    ],
  });
  const view = boundGraphView(buildGraphView(run));
  const text = JSON.stringify(view);
  assert.equal(text.includes(secretBody.slice(0, 80)), false, '不得包含输出/正文');
  assert.equal(text.includes('C:\\\\Users'), false, '不得包含 Windows 绝对路径');
  assert.equal(text.includes('/home/alice'), false, '不得包含 POSIX 绝对路径');
  assert.ok(view.nodes.length <= GRAPH_VIEW_LIMITS.maxNodes);
  assert.ok(view.edges.length <= GRAPH_VIEW_LIMITS.maxEdges);
  assert.ok(graphViewBytes(view) <= GRAPH_VIEW_LIMITS.maxBytes);
  for (const node of view.nodes) {
    assert.ok(node.findings.length <= GRAPH_VIEW_LIMITS.maxFindingsPerNode);
    assert.ok(node.artifacts.items.length <= GRAPH_VIEW_LIMITS.maxArtifactsPerNode);
  }
  assert.equal(Object.hasOwn(view.nodes[0], 'output'), false);
  assert.equal(Object.hasOwn(view.nodes[0], 'context'), false);
});

test('slimRunForStream 对 cwd/产物/材料等脱敏路径并硬限制 envPolicy 大对象', () => {
  const secretDir = 'C:\\Users\\alice\\private\\project';
  const envPolicy = {};
  for (let i = 0; i < 12; i += 1) {
    envPolicy[`H${i}`] = {
      passthrough: Array.from({ length: 32 }, () => 'ENV_NAME_'.repeat(10)),
      blocked: Array.from({ length: 32 }, () => 'BLOCKED_'.repeat(10)),
      highPrivilege: Array.from({ length: 32 }, () => 'HIGH_'.repeat(10)),
    };
  }
  const run = baseRun({
    cwd: secretDir,
    workspace: secretDir,
    state: 'RUNNING',
    envPolicy,
    artifacts: [{ path: `${secretDir}\\out\\report.md`, taskId: 't1', stepId: 's1' }],
    materials: [{ name: 'doc.md', path: `${secretDir}\\docs\\doc.md`, kind: 'file' }],
    graph: {
      tasks: [
        {
          id: 't1',
          title: 'A',
          status: 'RUNNING',
          dependencies: [],
          artifacts: [`${secretDir}\\out\\a.txt`],
          sharedArtifacts: [`${secretDir}\\out\\b.txt`],
        },
      ],
    },
    steps: [step({ id: 's1', taskId: 't1', state: 'RUNNING' })],
  });
  const slim = slimRunForStream(run);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ t: 'run', run: slim }), 'utf8') <=
      GRAPH_VIEW_LIMITS.streamSnapshotBytes,
  );
  const parsed = JSON.stringify(slim);
  assert.equal(parsed.includes('alice'), false, '不得包含用户绝对路径');
  assert.equal(parsed.includes('C:\\\\'), false, '不得包含 Windows 盘符绝对路径');
  assert.equal(slim.cwd, slim.cwd.replace(secretDir, ''));
  // 深层嵌套（>8 层）也不能绕过绝对路径脱敏。
  let deep = { default: `${secretDir}\\deep\\secret.txt` };
  for (let i = 0; i < 12; i += 1) deep = [deep];
  const nested = slimRunForStream(baseRun({ state: 'RUNNING', workflowSnapshot: { params: [deep] } }));
  assert.equal(JSON.stringify(nested).includes('alice'), false, '深层嵌套不得泄漏绝对路径');
});

test('GraphView：旧 schema 缺失字段（无 steps/无 graph/无 title）不抛错', () => {
  const view = buildGraphView({ id: 'run_old00001', state: 'COMPLETED', mode: 'broadcast' });
  assert.equal(view.runId, 'run_old00001');
  assert.equal(Array.isArray(view.nodes), true);
  assert.equal(view.nodes.length, 0);
  assert.equal(Array.isArray(view.edges), true);
  assert.equal(buildGraphView(null).nodes.length, 0);
});

test('GraphView：多尝试选当前步骤（跳过 superseded，优先最高 attempt/最新）', () => {
  const run = baseRun({
    graph: {
      tasks: [
        {
          id: 'a',
          title: 'A',
          status: 'COMPLETED',
          dependencies: [],
          artifacts: [],
          reviews: [],
          history: [{ attempt: 1 }, { attempt: 2 }],
        },
      ],
    },
    steps: [
      step({ id: 'sa1', taskId: 'a', attempt: 1, state: 'FAILED', startedAt: '2026-12-27T00:00:00.000Z' }),
      step({ id: 'sa2', taskId: 'a', attempt: 2, state: 'COMPLETED', startedAt: '2026-12-27T00:01:00.000Z' }),
      step({ id: 'sa3', taskId: 'a', attempt: 1, state: 'FAILED', supersededBy: 'sa2' }),
    ],
  });
  const view = buildGraphView(run);
  const node = view.nodes[0];
  assert.equal(node.stepId, 'sa2');
  assert.equal(node.attempts, 2);
  assert.deepEqual(node.stepIds, ['sa1', 'sa2', 'sa3']);
  assert.equal(view.stepMap.sa2, 'a');
});

test('GraphView：revision 覆盖完整内容（标题/发现变化都会换版本）', () => {
  const base = baseRun({
    graph: {
      tasks: [{ id: 'a', title: '原标题', status: 'RUNNING', dependencies: [], reviews: [] }],
    },
  });
  const v1 = buildGraphView(base);
  const v2 = buildGraphView(base);
  assert.equal(v1.revision, v2.revision);
  const v3 = buildGraphView({
    ...base,
    graph: { tasks: [{ id: 'a', title: '新标题', status: 'RUNNING', dependencies: [], reviews: [] }] },
  });
  assert.notEqual(v1.revision, v3.revision, '节点标题变化应改变 revision');
  const v4 = buildGraphView(base, {
    knowledge: [{ id: 'k1', kind: 'review_finding', content: '新发现', taskId: 'a' }],
  });
  assert.notEqual(v1.revision, v4.revision, 'finding 变化应改变 revision');
});

test('GraphView：旧接力重试尝试合并为同一节点（attempts 与 stepIds 历史）', () => {
  const run = baseRun({
    mode: 'relay',
    steps: [
      step({ id: 's1', harnessId: 'workbuddy', attempt: 1, state: 'FAILED' }),
      step({ id: 's2', harnessId: 'workbuddy', attempt: 2, state: 'COMPLETED' }),
      step({ id: 's3', harnessId: 'dsh', name: 'DSH', state: 'COMPLETED' }),
    ],
  });
  const view = buildGraphView(run);
  assert.equal(view.nodes.length, 2);
  const first = view.nodes.find((node) => node.harnessId === 'workbuddy');
  assert.equal(first.attempts, 2);
  assert.equal(first.stepId, 's2');
  assert.deepEqual(first.stepIds, ['s1', 's2']);
  assert.equal(view.edges.filter((e) => e.type === 'sequence').length, 1);
});

test('GraphView：boundGraphView 在最坏 32 节点满载输入下仍守住硬字节预算', () => {
  const abs = 'C:\\secret\\file.txt';
  const run = baseRun({
    state: 'RUNNING',
    budget: {
      policy: 'ask',
      paused: true,
      limits: { maxTokens: 999999, maxCostUsd: 99 },
      usage: { tokens: 12, costUsd: 1 },
    },
    graph: {
      tasks: Array.from({ length: 32 }, (_, i) => ({
        id: `t${i + 1}`,
        title: '长标题'.repeat(30),
        status: i === 0 ? 'FAILED' : 'RUNNING',
        assignedHarness: 'harness-with-a-long-name-'.repeat(2),
        dependencies: i ? [`t${i}`] : [],
        artifacts: Array.from({ length: 12 }, () => abs),
        error: abs.repeat(10),
        reviews: Array.from({ length: 8 }, () => ({
          status: 'REQUEST_CHANGES',
          summary: '复核摘要'.repeat(50),
          issues: Array.from({ length: 8 }, () => ({
            severity: 'high',
            description: '问题描述'.repeat(50),
          })),
        })),
        history: Array.from({ length: 8 }, () => ({ attempt: 1, reason: '原因'.repeat(100) })),
        approval: { required: true, pending: true, expiresAt: iso },
      })),
    },
    steps: Array.from({ length: 32 }, (_, i) =>
      step({ id: `s${i + 1}`, taskId: `t${i + 1}`, state: 'RUNNING', attempts: 3 }),
    ),
  });
  const view = boundGraphView(buildGraphView(run));
  assert.ok(graphViewBytes(view) <= GRAPH_VIEW_LIMITS.maxBytes, `超出预算：${graphViewBytes(view)}`);
  assert.ok(view.nodes.length <= GRAPH_VIEW_LIMITS.maxNodes);
  assert.ok(view.edges.length <= GRAPH_VIEW_LIMITS.maxEdges);
});

test('diffGraphViews 生成新增/变化节点增量，不变时不输出', () => {
  const run = baseRun({
    state: 'RUNNING',
    graph: {
      tasks: [
        { id: 'a', status: 'RUNNING', dependencies: [] },
        { id: 'b', status: 'PENDING', dependencies: ['a'] },
      ],
    },
  });
  const v1 = buildGraphView(run);
  const v2 = buildGraphView({
    ...run,
    state: 'RUNNING',
    graph: {
      tasks: [
        { id: 'a', status: 'COMPLETED', dependencies: [] },
        { id: 'b', status: 'RUNNING', dependencies: ['a'] },
      ],
    },
  });
  const delta = diffGraphViews(v1, v2);
  assert.deepEqual(delta.nodes.map((n) => n.id).sort(), ['a', 'b']);
  assert.equal(delta.structural, false);
  assert.equal(diffGraphViews(v2, v2).nodes.length, 0);
  assert.equal(diffGraphViews(null, v1).structural, true);
});

test('slimRunForStream 瘦身快照：32 节点/长输出/大上下文仍 ≤ 预算且不含正文', () => {
  const big = 'LONG_OUTPUT_BODY_'.repeat(5000);
  const run = baseRun({
    state: 'RUNNING',
    workflowSnapshot: { big },
    graph: {
      tasks: Array.from({ length: 32 }, (_, i) => ({
        id: `t${i + 1}`,
        title: `节点 ${i + 1}`,
        description: 'd'.repeat(200),
        status: 'RUNNING',
        assignedHarness: 'workbuddy',
        dependencies: i ? [`t${i}`] : [],
        artifacts: Array.from({ length: 12 }, (_, _k) => `out/file-${i}-${_k}.md`),
        reviews: Array.from({ length: 4 }, () => ({
          status: 'REQUEST_CHANGES',
          summary: 's'.repeat(400),
          issues: Array.from({ length: 8 }, () => ({ description: 'i'.repeat(300) })),
        })),
        history: Array.from({ length: 6 }, () => ({ attempt: 1, reason: 'r'.repeat(200) })),
        provenance: { note: 'p'.repeat(400) },
      })),
    },
    steps: Array.from({ length: 32 }, (_, i) =>
      step({
        id: `s${i + 1}`,
        taskId: `t${i + 1}`,
        output: big,
        thinking: big,
        error: 'e'.repeat(2000),
        context: { injected: big, sections: [big] },
        limits: { memoryMb: 512, cpus: 1, maxProcesses: 64 },
      }),
    ),
    events: Array.from({ length: 24 }, (_, i) => ({
      seq: i + 1,
      at: iso,
      kind: 'step',
      id: `s${i + 1}`,
      state: 'RUNNING',
      reason: 'r'.repeat(200),
    })),
    failures: Array.from({ length: 20 }, () => ({ id: 'x', error: 'retry_exhausted' })),
  });
  const slim = slimRunForStream(run);
  const text = JSON.stringify(slim);
  assert.equal(text.includes('LONG_OUTPUT_BODY_'), false);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ t: 'run', run: slim }), 'utf8') <=
      GRAPH_VIEW_LIMITS.streamSnapshotBytes,
  );
  assert.equal(slim.id, run.id);
  assert.equal(slim.state, 'RUNNING');
  assert.equal(slim.graph.tasks.length, 32);
  assert.equal(slim.graph.tasks[0].status, 'RUNNING');
  assert.equal(Array.isArray(slim.steps), true);
  assert.equal(slim.steps[0].id, 's1');
  assert.equal(slim.steps[0].outputLength, big.length);
});

test('slimRunForStream 保留旧前端字段并过滤被替代步骤', () => {
  const run = baseRun({
    state: 'RUNNING',
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '证据',
      },
    ],
    graph: {
      nodeMap: { d1: ['t1'] },
      tasks: [{ id: 't1', title: 'A', status: 'RUNNING', dependencies: [], taskType: 'agent' }],
    },
    steps: [
      step({ id: 'old', taskId: 't1', state: 'FAILED', supersededBy: 'new' }),
      step({ id: 'new', taskId: 't1', state: 'RUNNING', rawSaved: true, rawTruncated: true }),
    ],
  });
  const slim = slimRunForStream(run);
  assert.deepEqual(
    slim.steps.map((s) => s.id),
    ['new'],
  );
  assert.equal(slim.steps[0].rawTruncated, true);
  assert.equal(slim.citations[0].status, 'valid');
  assert.equal(slim.citations[0].valid, true);
  assert.deepEqual(slim.graph.nodeMap, { d1: ['t1'] });
  assert.equal(slim.graph.tasks[0].taskType, 'agent');
});

test('slimRunForStream 对超大 resumedFrom / 续跑上下文仍守住硬字节预算', () => {
  const bigText = '续跑上下文'.repeat(40);
  const run = baseRun({
    state: 'RUNNING',
    resumedFrom: {
      runId: 'run_prev0001',
      at: iso,
      tasks: Array.from({ length: 32 }, (_, i) => ({
        id: `t${i + 1}`,
        title: bigText,
        artifacts: Array.from({ length: 8 }, () => `out/${bigText}.md`),
      })),
      artifacts: Array.from({ length: 32 }, () => `out/${bigText}.md`),
    },
    dependsOn: [{ runId: 'run_dep0001', note: bigText }],
    crossProject: [{ shareId: 'shr_1', paths: Array.from({ length: 20 }, () => bigText) }],
    graph: { tasks: [{ id: 't1', title: 'A', status: 'RUNNING', dependencies: [] }] },
    steps: [step({ id: 's1', taskId: 't1', state: 'RUNNING' })],
  });
  const slim = slimRunForStream(run);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ t: 'run', run: slim }), 'utf8') <=
      GRAPH_VIEW_LIMITS.streamSnapshotBytes,
    `超预算：${Buffer.byteLength(JSON.stringify({ t: 'run', run: slim }), 'utf8')}`,
  );
  assert.equal(slim.id, run.id);
  assert.equal(slim.steps[0].id, 's1');
});

test('splitChunkText 按大小上限切分且不丢字符', () => {
  const text = '字'.repeat(20000) + 'abc';
  const parts = splitChunkText(text, 4096);
  assert.ok(parts.length > 3);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every((part) => Buffer.byteLength(part, 'utf8') <= 4096));
  assert.deepEqual(splitChunkText('', 100), []);
  assert.deepEqual(splitChunkText('short', 100), ['short']);
});

test('B02：真实 assignmentReasons 被有界投影到 GraphView，供检查器追踪派活依据', () => {
  const run = baseRun({
    mode: 'lead',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '分析',
          status: 'RUNNING',
          assignedHarness: 'dsh',
          dependencies: [],
          assignmentReasons: ['本机已实测确认它支持这项任务需要的全部能力', '当前有 1 个任务在跑'],
        },
      ],
      nodeMap: {},
    },
  });
  const view = buildGraphView(run);
  assert.deepEqual(view.nodes[0].assignmentReasons, [
    '本机已实测确认它支持这项任务需要的全部能力',
    '当前有 1 个任务在跑',
  ]);
});
