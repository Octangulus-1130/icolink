/**
 * A-01 独立复核策略与身份记录。
 *
 * 钉住四件事：
 * 1. reviewPolicy.independence 白名单与旧模板默认兼容；
 * 2. 执行者不能复核自己；显式点名不满足独立性时直接 UNREVIEWED，不静默换人；
 * 3. different-provider / different-family 在缺少可靠元数据时记 unknown 并 fail-closed；
 * 4. 复核身份/策略/失败原因经过快照、落盘清洗、检查点、续跑、工作流与提示词不丢。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_REVIEW_INDEPENDENCE,
  REVIEW_INDEPENDENCE,
  REVIEW_STATUS,
  checkIndependence,
  normalizeReviewIndependence,
  pickReviewer,
  reviewIdentity,
  sanitizeReviewHistory,
  sanitizeReviewRecord,
  selectReviewer,
} from '../src/task-graph/review.js';
import { normalizeGraph, normalizeTask } from '../src/task-graph/schema.js';
import { TaskGraph } from '../src/task-graph/graph.js';
import { runGraph } from '../src/task-graph/executor.js';
import { createTaskReviewer } from '../src/orchestrator/lead-review.js';
import { STATES } from '../src/status.js';
import { sanitizeDesignGraph, sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { buildCheckpoint } from '../src/recovery.js';
import { buildResumePlan } from '../src/task-graph/resume.js';
import { compileWorkflowTasks, normalizeTemplate, validateTemplate } from '../src/workflows/schema.js';
import { withSeededMaterial } from '../src/orchestrator/prompts.js';
import { publicRun } from '../src/store/public-shape.js';
import { createNode, nodesFromTemplate, nodesToTasks } from '../public/workflow-model.js';

const completedStep = (output) => ({ state: STATES.COMPLETED, output });

test('A-01 策略白名单：合法值保留，非法/缺失回落默认', () => {
  assert.deepEqual([...REVIEW_INDEPENDENCE], ['different-harness', 'different-provider', 'different-family']);
  assert.equal(DEFAULT_REVIEW_INDEPENDENCE, 'different-harness');
  for (const value of REVIEW_INDEPENDENCE) {
    assert.equal(normalizeReviewIndependence(value), value);
  }
  assert.equal(normalizeReviewIndependence(undefined), 'different-harness');
  assert.equal(normalizeReviewIndependence(''), 'different-harness');
  assert.equal(normalizeReviewIndependence('same-model'), 'different-harness');
  assert.equal(normalizeReviewIndependence({ evil: true }), 'different-harness');

  const legacy = normalizeTask({ id: 'a', description: 'x' });
  assert.equal(legacy.reviewPolicy.independence, 'different-harness', '旧任务缺字段保持兼容');
  const explicit = normalizeTask({
    id: 'a',
    description: 'x',
    reviewPolicy: { maxRevisions: 2, independence: 'different-provider' },
  });
  assert.deepEqual(explicit.reviewPolicy, {
    maxRevisions: 2,
    independence: 'different-provider',
  });
  const invalid = normalizeTask({
    id: 'a',
    description: 'x',
    reviewPolicy: { maxRevisions: 1, independence: 'whatever' },
  });
  assert.equal(invalid.reviewPolicy.independence, 'different-harness', '非法值不能放行');
});

test('A-01 选人：自动挑不同 Harness，没有独立候选时返回空', () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  assert.equal(pickReviewer({}, roster, 'a'), 'b');
  assert.equal(pickReviewer({}, [{ id: 'a' }], 'a'), null, '自己审自己不算复核');
  assert.equal(pickReviewer({}, [], 'a'), null);
  const selected = selectReviewer({ reviewer: 'b' }, roster, 'a');
  assert.equal(selected.ok, true);
  assert.equal(selected.reviewerId, 'b');
  assert.equal(selected.explicit, true);
  assert.equal(selected.executorHarnessId, 'a');
  assert.equal(selected.reviewerHarnessId, 'b');
  assert.equal(selected.policy, 'different-harness');
});

test('A-01 选人：显式指定执行者本人或名单外的人时不静默换人', () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  const self = selectReviewer({ reviewer: 'a' }, roster, 'a');
  assert.equal(self.ok, false);
  assert.equal(self.reviewerId, null, '不能悄悄改用 b');
  assert.equal(self.reviewerHarnessId, '', '被拒候选不能留下 reviewer harness 身份');
  assert.equal(self.reviewerModel, 'unknown');
  assert.equal(self.reviewerProvider, 'unknown');
  assert.equal(self.reasonCode, 'self_review');
  assert.match(self.reason, /不能复核自己的产出/);
  assert.equal(pickReviewer({ reviewer: 'a' }, roster, 'a'), null);

  const missing = selectReviewer({ reviewer: 'ghost' }, roster, 'a');
  assert.equal(missing.ok, false);
  assert.equal(missing.reviewerId, null);
  assert.equal(missing.reasonCode, 'explicit_reviewer_missing');
  assert.match(missing.reason, /不在本次参与者名单中/);
});

test('A-01 独立性：different-provider/family 记 unknown 并 fail-closed，不猜元数据', () => {
  const misleading = [
    { id: 'claude-opus', name: 'Anthropic Claude Opus', model: 'claude-opus-4' },
    { id: 'openai-codex', name: 'OpenAI GPT Codex' },
  ];
  const identity = reviewIdentity(misleading[0]);
  assert.equal(identity.provider, 'unknown');
  assert.equal(identity.family, 'unknown');
  assert.equal(identity.model, 'claude-opus-4', '显式 model 可记录');

  for (const policy of ['different-provider', 'different-family']) {
    const check = checkIndependence({
      executorId: 'claude-opus',
      reviewerId: 'openai-codex',
      policy,
      roster: misleading,
    });
    assert.equal(check.ok, false, `${policy} 缺少元数据时必须不通过`);
    assert.equal(check.policy, policy);
    assert.equal(check.reasonCode, 'metadata_unknown');
    assert.equal(check.executorProvider, 'unknown');
    assert.equal(check.reviewerFamily, 'unknown');
    assert.match(check.reason, /unknown/);

    const selection = selectReviewer(
      { reviewer: 'openai-codex', reviewPolicy: { independence: policy } },
      misleading,
      'claude-opus',
    );
    assert.equal(selection.ok, false);
    assert.equal(selection.reviewerId, null);
    assert.equal(selection.reasonCode, 'metadata_unknown');
  }
});

test('A-01 独立性：different-harness 用实际 Harness ID 比较', () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  const same = checkIndependence({ executorId: 'a', reviewerId: 'a', roster });
  assert.equal(same.ok, false);
  assert.equal(same.reasonCode, 'self_review');
  const unknownExecutor = checkIndependence({ executorId: '', reviewerId: 'b', roster });
  assert.equal(unknownExecutor.ok, false);
  assert.equal(unknownExecutor.reasonCode, 'executor_unknown');
  const diff = checkIndependence({ executorId: 'a', reviewerId: 'b', roster });
  assert.equal(diff.ok, true);
  assert.equal(diff.executorHarnessId, 'a');
  assert.equal(diff.reviewerHarnessId, 'b');
});

test('A-01 复核回调：身份/策略完整写入 verdict，不满足策略时不调用模型', async () => {
  const roster = [{ id: 'a' }, { id: 'b', model: 'some-model' }];
  let calls = 0;
  const review = createTaskReviewer({
    roster,
    runStep: async () => {
      calls += 1;
      return completedStep('{"status":"PASS","issues":[]}');
    },
  });
  const ok = await review(
    { id: 't1', title: '做 A', description: '做 A', reviewer: 'b' },
    { executorId: 'a', previousReview: '', output: '成果', artifacts: [] },
  );
  assert.equal(calls, 1);
  assert.equal(ok.status, REVIEW_STATUS.PASS);
  assert.equal(ok.executorId, 'a');
  assert.equal(ok.reviewerId, 'b');
  assert.equal(ok.executorHarnessId, 'a');
  assert.equal(ok.reviewerHarnessId, 'b');
  assert.equal(ok.executorProvider, 'unknown');
  assert.equal(ok.reviewerModel, 'some-model');
  assert.equal(ok.policy, 'different-harness');
  assert.equal(ok.independenceOk, true);

  calls = 0;
  const self = await review(
    { id: 't1', title: '做 A', description: '做 A', reviewer: 'a' },
    { executorId: 'a', previousReview: '', output: '成果', artifacts: [] },
  );
  assert.equal(calls, 0, '独立性不通过不能启动复核调用');
  assert.equal(self.status, REVIEW_STATUS.UNREVIEWED);
  assert.equal(self.independenceOk, false);
  assert.match(self.reason, /不能复核自己的产出/);

  calls = 0;
  const provider = await review(
    {
      id: 't1',
      title: '做 A',
      description: '做 A',
      reviewer: 'b',
      reviewPolicy: { independence: 'different-provider' },
    },
    { executorId: 'a', previousReview: '', output: '成果', artifacts: [] },
  );
  assert.equal(calls, 0);
  assert.equal(provider.status, REVIEW_STATUS.UNREVIEWED);
  assert.equal(provider.policy, 'different-provider');
  assert.match(provider.reason, /unknown/);
});

test('A-01 复核回调：复核进程失败与非法 JSON 仍明确 UNREVIEWED', async () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  const failed = createTaskReviewer({
    roster,
    runStep: async () => ({ state: STATES.FAILED, error: '进程退出码 1' }),
  });
  const task = { id: 't1', title: '做 A', description: '做 A', reviewer: 'b' };
  const result = await failed(task, {
    executorId: 'a',
    previousReview: '',
    output: '成果',
    artifacts: [],
  });
  assert.equal(result.status, REVIEW_STATUS.UNREVIEWED);
  assert.equal(result.reviewerId, 'b', '实际复核者身份仍保留');
  assert.match(result.reason, /进程退出码 1/);

  const badJson = createTaskReviewer({
    roster,
    runStep: async () => completedStep('不是 JSON'),
  });
  const parsed = await badJson(task, {
    executorId: 'a',
    previousReview: '',
    output: '成果',
    artifacts: [],
  });
  assert.equal(parsed.status, REVIEW_STATUS.UNREVIEWED);
  assert.match(parsed.reason, /没有输出 JSON/);
});

test('A-01 调度集成：不同 Harness 通过并持久化完整复核记录', async () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  const graph = normalizeGraph({
    tasks: [
      {
        id: 't1',
        title: '写报告',
        description: '写一份报告',
        assignedHarness: 'a',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
      },
    ],
  });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '报告正文' }),
    review: createTaskReviewer({
      roster,
      runStep: async () => completedStep('{"status":"PASS","issues":[]}'),
    }),
  });
  const task = result.graph.get('t1');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(result.ok, true);
  assert.equal(task.reviews.length, 1);
  const record = task.reviews[0];
  assert.equal(record.status, 'PASS');
  assert.equal(record.executorId, 'a');
  assert.equal(record.reviewerId, 'b');
  assert.equal(record.executorHarnessId, 'a');
  assert.equal(record.reviewerHarnessId, 'b');
  assert.equal(record.executorProvider, 'unknown');
  assert.equal(record.reviewerProvider, 'unknown');
  assert.equal(record.executorFamily, 'unknown');
  assert.equal(record.reviewerFamily, 'unknown');
  assert.equal(record.executorModel, 'unknown');
  assert.equal(record.reviewerModel, 'unknown');
  assert.equal(record.policy, 'different-harness');
  assert.equal(record.independenceOk, true);
  assert.equal(record.requestedReviewer, 'b');

  const saved = sanitizeTaskGraph(result.graph.snapshot());
  assert.equal(saved.tasks[0].reviews[0].reviewerId, 'b');
  assert.equal(saved.tasks[0].reviews[0].independenceOk, true);
});

test('A-01 调度集成：显式执行者本人与 provider 策略都走 UNREVIEWED，不显示通过', async () => {
  const roster = [{ id: 'a' }, { id: 'b' }];
  const graph = normalizeGraph({
    tasks: [
      {
        id: 't1',
        title: '写报告',
        description: '写一份报告',
        assignedHarness: 'a',
        reviewer: 'a',
        reviewPolicy: { maxRevisions: 1 },
      },
      {
        id: 't2',
        title: '另一个任务',
        description: '做 B',
        assignedHarness: 'a',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 1, independence: 'different-family' },
      },
    ],
  });
  let calls = 0;
  const result = await runGraph(graph, {
    concurrency: 1,
    execute: async () => ({ ok: true, output: '成果' }),
    review: createTaskReviewer({
      roster,
      runStep: async () => {
        calls += 1;
        return completedStep('{"status":"PASS","issues":[]}');
      },
    }),
  });
  assert.equal(calls, 0, '两种不满足独立性的情况都不该调用复核模型');
  for (const task of result.graph.tasks) {
    assert.equal(task.status, 'FAILED');
    assert.equal(task.needsHuman, true);
    assert.equal(task.reviews.length, 1);
    assert.equal(task.reviews[0].status, 'UNREVIEWED');
    assert.equal(task.reviews[0].independenceOk, false);
    assert.ok(task.reviews[0].reason, '失败原因必须可读');
  }
  assert.equal(result.graph.get('t1').reviews[0].reviewerId, '');
  assert.equal(result.graph.get('t1').reviews[0].reviewerHarnessId, '', '失败记录不保留被拒候选身份');
  assert.equal(result.graph.get('t1').reviews[0].reviewerModel, 'unknown');
  assert.equal(result.graph.get('t2').reviews[0].policy, 'different-family');
  assert.match(result.graph.get('t1').reviews[0].reason, /不能复核自己的产出/);
  assert.match(result.graph.get('t2').reviews[0].reason, /unknown/);
  assert.equal(result.ok, false);
  assert.ok(
    result.quality.reasonItems.some((item) => item.id === 'unreviewed_review'),
    'UNREVIEWED 必须进入质量报告的硬错误项',
  );
});

test('A-01 调度防线：回调声称 PASS 但独立性未通过时强制 UNREVIEWED', async () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: '做 A', reviewer: 'b' }],
  });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '成果' }),
    review: async () => ({ status: 'PASS', independenceOk: false, issues: [] }),
  });
  const task = result.graph.get('a');
  assert.equal(task.status, 'FAILED');
  assert.equal(task.reviews[0].status, 'UNREVIEWED');
  assert.equal(task.reviews[0].independenceOk, false);
});

test('A-01 回调：roster 用 harnessId/worker 形状也能查找复核者（L-4）', async () => {
  const roster = [{ harnessId: 'a' }, { harnessId: 'b' }];
  const calls = [];
  const review = createTaskReviewer({
    roster,
    runStep: async (worker) => {
      calls.push(worker.harnessId);
      return completedStep('{"status":"PASS","issues":[]}');
    },
  });
  const verdict = await review(
    { id: 't1', title: '做 A', description: '做 A', reviewer: 'b' },
    { executorId: 'a', previousReview: '', output: '成果', artifacts: [] },
  );
  assert.deepEqual(calls, ['b'], '找到的复核者必须真的被调用');
  assert.equal(verdict.status, REVIEW_STATUS.PASS);
  assert.equal(verdict.reviewerId, 'b');
  assert.equal(verdict.independenceOk, true);

  const workerShape = createTaskReviewer({
    roster: [{ id: 'a' }, { worker: { id: 'c' } }],
    runStep: async () => completedStep('{"status":"PASS","issues":[]}'),
  });
  const escaped = await workerShape(
    { id: 't1', title: '做 A', description: '做 A', reviewer: 'c' },
    { executorId: 'a', previousReview: '', output: '成果', artifacts: [] },
  );
  assert.equal(escaped.status, REVIEW_STATUS.PASS);
  assert.equal(escaped.reviewerId, 'c');
});

test('A-01 记录清洗：顶层共享 provider 不回填、未知状态归 UNREVIEWED（L-3/L2）', () => {
  const forged = sanitizeReviewRecord({
    revision: 0,
    status: 'PASS',
    provider: 'anthropic',
    family: 'claude',
    issues: [],
  });
  assert.equal(forged.executorProvider, 'unknown');
  assert.equal(forged.reviewerProvider, 'unknown');
  assert.equal(forged.executorFamily, 'unknown');
  assert.equal(forged.reviewerFamily, 'unknown');
  assert.equal(forged.status, 'PASS');

  for (const status of ['COMPLETED', 'OK', 'approved', '']) {
    assert.equal(sanitizeReviewRecord({ status }).status, 'UNREVIEWED', `${status} 不是白名单状态`);
  }
  assert.equal(sanitizeReviewRecord({ status: 'request_changes' }).status, 'REQUEST_CHANGES');
});

test('安全 L4：复核记录脱敏且公开形状不暴露 raw/outputDigest', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const record = sanitizeReviewRecord({
    revision: 0,
    status: 'REQUEST_CHANGES',
    reviewerId: 'b',
    reason: `原因 ${secret}`,
    raw: `原始输出 ${secret}`,
    outputDigest: `摘要 ${secret}`,
    summary: `总结 ${secret}`,
    issues: [
      {
        id: 'issue-001',
        severity: 'high',
        description: `描述 ${secret}`,
        evidence: [`证据 ${secret}`],
        suggestion: `建议 ${secret}`,
      },
    ],
    criteria: [{ name: '检查项', status: 'FAIL', reason: `理由 ${secret}` }],
    unverified: [`未验证 ${secret}`],
  });
  const text = JSON.stringify(record);
  assert.equal(text.includes(secret), false, '所有文本字段都要脱敏');
  assert.match(record.issues[0].description, /\[已隐藏/);

  const saved = sanitizeTaskGraph({
    tasks: [
      {
        id: 'a',
        title: `任务 ${secret}`,
        description: `描述 ${secret}`,
        error: `错误 ${secret}`,
        output: `摘要 ${secret}`,
        status: 'FAILED',
        reviews: [record],
      },
    ],
  });
  assert.equal(JSON.stringify(saved).includes(secret), false);
  assert.match(saved.tasks[0].outputDigest, /\[已隐藏/);
  const oldDigest = sanitizeTaskGraph({
    tasks: [{ id: 'old', outputDigest: `旧摘要 ${secret}` }],
  });
  assert.equal(JSON.stringify(oldDigest).includes(secret), false, '旧记录 outputDigest 也要脱敏');
  assert.match(oldDigest.tasks[0].outputDigest, /\[已隐藏/);
  const pub = publicRun({
    id: 'run_sec1',
    prompt: 'x',
    state: 'FAILED',
    harnessIds: ['a'],
    steps: [],
    graph: {
      tasks: [
        {
          id: 'a',
          title: `任务 ${secret}`,
          description: `描述 ${secret}`,
          error: `错误 ${secret}`,
          outputDigest: `摘要 ${secret}`,
          status: 'FAILED',
          reviews: [record],
        },
      ],
    },
  });
  assert.equal(JSON.stringify(pub).includes(secret), false);
  assert.match(pub.graph.tasks[0].outputDigest, /\[已隐藏/);
  assert.match(pub.graph.tasks[0].description, /\[已隐藏/);
  const pubReview = pub.graph.tasks[0].reviews[0];
  assert.equal('raw' in pubReview, false, '公开形状移除 raw');
  assert.equal('outputDigest' in pubReview, false, '公开形状移除每 review outputDigest');
  assert.equal(pubReview.reviewerId, 'b');
  assert.match(pubReview.issues[0].description, /\[已隐藏/);
});

test('验证节点模板校验：复核 harness 不得与上游相同（security L5）', () => {
  const same = normalizeTemplate({
    name: '同 Harness 复核',
    graph: {
      tasks: [
        { id: 't1', kind: 'agent', title: '实现', description: '实现', assignedHarness: 'dsh' },
        {
          id: 'v1',
          kind: 'verify',
          title: '复核',
          description: '复核',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
        },
      ],
    },
  });
  const rejected = validateTemplate(same, { harnessIds: ['dsh'] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.problems.join('；'), /同一个 Harness/);

  const distinct = normalizeTemplate({
    name: '不同 Harness 复核',
    graph: {
      tasks: [
        { id: 't1', kind: 'agent', title: '实现', description: '实现', assignedHarness: 'workbuddy' },
        {
          id: 'v1',
          kind: 'verify',
          title: '复核',
          description: '复核',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
        },
      ],
    },
  });
  const accepted = validateTemplate(distinct, { harnessIds: ['workbuddy', 'dsh'] });
  assert.equal(accepted.ok, true, accepted.problems.join('；'));
  // 上游没指定执行者时不在保存阶段误杀（执行时再按实际执行者校验）。
  const unassigned = normalizeTemplate({
    name: '未指定上游',
    graph: {
      tasks: [
        { id: 't1', kind: 'agent', title: '实现', description: '实现' },
        {
          id: 'v1',
          kind: 'verify',
          title: '复核',
          description: '复核',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
        },
      ],
    },
  });
  assert.equal(validateTemplate(unassigned, { harnessIds: ['dsh'] }).ok, true);
});

test('A-01 策略透传：snapshot / 落盘 / 检查点 / 续跑 / 工作流 / 提示词不丢 independence', () => {
  const normalized = normalizeGraph({
    tasks: [
      {
        id: 't1',
        title: '任务',
        description: '做点事',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 2, independence: 'different-provider' },
      },
    ],
  });
  const graph = new TaskGraph(normalized);
  const snap = graph.snapshot();
  assert.equal(snap.tasks[0].reviewPolicy.independence, 'different-provider');

  const stored = sanitizeTaskGraph({ tasks: snap.tasks });
  assert.equal(stored.tasks[0].reviewPolicy.independence, 'different-provider');

  const design = sanitizeDesignGraph({
    tasks: [
      {
        id: 'n1',
        kind: 'agent',
        title: '任务',
        description: '做点事',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
      },
    ],
  });
  assert.equal(design.tasks[0].reviewPolicy.independence, 'different-family');

  const checkpoint = buildCheckpoint(
    { id: 'run_x1', prompt: 'x', cwd: '/tmp', mode: 'lead', harnessIds: ['a', 'b'] },
    { tasks: snap.tasks, progress: null },
  );
  assert.equal(checkpoint.tasks[0].reviewPolicy.independence, 'different-provider');

  // 旧模板没有 independence：画布模型读入时补默认，写回时不丢新策略。
  const legacyNodes = nodesFromTemplate({
    graph: { tasks: [{ id: 'n1', kind: 'agent', title: '任务', reviewPolicy: { maxRevisions: 2 } }] },
  });
  assert.equal(legacyNodes[0].reviewPolicy.independence, 'different-harness');
  const defaultNode = createNode('agent');
  assert.equal(defaultNode.reviewPolicy.independence, 'different-harness');
  const providerNodes = nodesFromTemplate({
    graph: {
      tasks: [
        {
          id: 'n1',
          kind: 'agent',
          title: '任务',
          reviewPolicy: { maxRevisions: 2, independence: '  Different-Provider ' },
        },
      ],
    },
  });
  assert.equal(providerNodes[0].reviewPolicy.independence, 'different-provider');
  assert.equal(nodesToTasks(providerNodes)[0].reviewPolicy.independence, 'different-provider');
  const weirdNodes = nodesFromTemplate({
    graph: { tasks: [{ id: 'n1', kind: 'agent', title: '任务', reviewPolicy: { independence: 'weird' } }] },
  });
  assert.equal(weirdNodes[0].reviewPolicy.independence, 'different-harness');

  const resumed = buildResumePlan({
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          description: '做点事',
          status: 'FAILED',
          assignedHarness: 'a',
          reviewer: 'b',
          reviewPolicy: { maxRevisions: 2, independence: 'different-provider' },
          // 旧版本留下的复核记录：续跑不能当成当前结论复用。
          reviews: [{ revision: 0, status: 'PASS' }],
        },
      ],
    },
    steps: [],
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.tasks[0].reviewPolicy.independence, 'different-provider');
  assert.equal(resumed.tasks[0].reviews, undefined, '过期复核结果不能带进续跑任务');
  const promptTask = withSeededMaterial(resumed.tasks[0]);
  assert.equal(promptTask.reviewPolicy.independence, 'different-provider');

  const template = normalizeTemplate({
    name: '复核流程',
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '实现',
          description: '实现功能',
          assignedHarness: 'a',
          reviewPolicy: { maxRevisions: 1, independence: 'different-provider' },
        },
        {
          id: 'v1',
          kind: 'verify',
          title: '验证',
          description: '验证实现',
          assignedHarness: 'b',
          dependencies: ['t1'],
          reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
        },
      ],
    },
  });
  const agent = template.graph.tasks.find((task) => task.id === 't1');
  assert.equal(agent.reviewPolicy.independence, 'different-provider');
  const verify = template.graph.tasks.find((task) => task.id === 'v1');
  assert.equal(verify.reviewPolicy.independence, 'different-family');
  const compiled = compileWorkflowTasks(template.graph.tasks);
  assert.equal(compiled.tasks[0].reviewPolicy.independence, 'different-family', '验证节点策略下发');
});

test('A-01 持久化：复核记录经快照与落盘保留完整字段且限量，旧记录可读', () => {
  const record = sanitizeReviewRecord({
    revision: 1,
    status: 'REQUEST_CHANGES',
    executorId: 'a',
    reviewerId: 'b',
    executorHarnessId: 'a',
    reviewerHarnessId: 'b',
    executorProvider: 'unknown',
    reviewerProvider: 'unknown',
    executorFamily: 'unknown',
    reviewerFamily: 'unknown',
    executorModel: 'unknown',
    reviewerModel: 'm1',
    policy: 'different-harness',
    independenceOk: true,
    requestedReviewer: 'b',
    reason: '检查项未通过',
    issues: [
      {
        id: 'issue-001',
        severity: 'high',
        description: '缺少边界处理',
        evidence: ['src/a.js:10'],
        suggestion: '补测试',
      },
    ],
    criteria: [{ name: '边界条件', status: 'FAIL', reason: '未覆盖' }],
    summary: '还需要一版',
    unverified: ['外部接口行为'],
    approvedArtifacts: ['out/a.md'],
    raw: 'raw',
    at: '2026-12-21T00:00:00.000Z',
    outputDigest: '第一版输出',
  });
  const graph = new TaskGraph(
    normalizeGraph({
      tasks: [
        {
          id: 't1',
          title: '任务',
          description: '做点事',
          reviewer: 'b',
          reviewPolicy: { maxRevisions: 1 },
        },
      ],
    }),
  );
  graph.get('t1').reviews.push(record);
  const snap = graph.snapshot();
  const saved = sanitizeTaskGraph(snap);
  const checkpoint = buildCheckpoint(
    { id: 'run_y1', prompt: 'x', cwd: '/tmp', mode: 'lead', harnessIds: ['a', 'b'] },
    { tasks: snap.tasks, progress: null },
  );
  assert.equal(checkpoint.tasks[0].reviews[0].reviewerId, 'b', '检查点也要保留复核身份');
  assert.equal(checkpoint.tasks[0].reviews[0].criteria[0].status, 'FAIL');
  const got = saved.tasks[0].reviews[0];
  for (const source of [snap.tasks[0].reviews[0], got]) {
    assert.equal(source.revision, 1);
    assert.equal(source.status, 'REQUEST_CHANGES');
    assert.equal(source.executorId, 'a');
    assert.equal(source.reviewerId, 'b');
    assert.equal(source.executorHarnessId, 'a');
    assert.equal(source.reviewerHarnessId, 'b');
    assert.equal(source.reviewerModel, 'm1');
    assert.equal(source.policy, 'different-harness');
    assert.equal(source.independenceOk, true);
    assert.equal(source.reason, '检查项未通过');
    assert.equal(source.issues[0].id, 'issue-001');
    assert.deepEqual(source.issues[0].evidence, ['src/a.js:10']);
    assert.equal(source.criteria[0].status, 'FAIL');
    assert.equal(source.summary, '还需要一版');
    assert.deepEqual(source.unverified, ['外部接口行为']);
  }

  // 旧运行/旧记录形状：不能崩，也不能补造已独立验证。
  const legacy = sanitizeTaskGraph({
    tasks: [
      {
        id: 'old',
        title: '旧任务',
        status: 'COMPLETED',
        reviews: [{ revision: 0, status: 'PASS' }],
      },
    ],
  });
  assert.equal(legacy.tasks[0].reviewPolicy.independence, 'different-harness');
  const oldReview = legacy.tasks[0].reviews[0];
  assert.equal(oldReview.status, 'PASS');
  assert.equal(oldReview.policy, 'unknown');
  assert.equal(oldReview.independenceOk, false);
  assert.equal(oldReview.executorProvider, 'unknown');
  assert.equal(oldReview.reviewerModel, 'unknown');
  assert.deepEqual(oldReview.issues, []);
  assert.deepEqual(oldReview.criteria, []);

  const publicGraph = publicRun({
    id: 'run_legacy',
    prompt: 'x',
    state: 'COMPLETED',
    harnessIds: ['a'],
    steps: [],
    graph: saved,
  });
  assert.equal(publicGraph.graph.tasks[0].reviews[0].reviewerId, 'b');
  assert.equal(publicGraph.graph.tasks[0].reviews[0].policy, 'different-harness');
});

test('A-01 记录上限：条数与字段长度都被截断，保留最近复核', () => {
  const many = Array.from({ length: 12 }, (_, index) => ({
    revision: index,
    status: 'REQUEST_CHANGES',
    issues: Array.from({ length: 15 }, (_, j) => ({
      description: `问题 ${j}`,
      suggestion: '改',
      evidence: ['a', 'b', 'c'],
    })),
    criteria: Array.from({ length: 15 }, () => ({
      name: '检查项',
      status: 'FAIL',
      reason: '未通过',
    })),
    unverified: Array.from({ length: 15 }, () => '未验证'),
    summary: '摘要',
    raw: '原始',
  }));
  const history = sanitizeReviewHistory(many);
  assert.equal(history.length, 8);
  assert.equal(history.at(-1).revision, 11, '保留最近的记录，不能丢掉当前结论');
  assert.equal(history[0].revision, 4);

  const bulky = Array.from({ length: 8 }, (_, index) => ({
    revision: index,
    status: index === 7 ? 'PASS' : 'REQUEST_CHANGES',
    independenceOk: index === 7,
    issues: Array.from({ length: 8 }, (_, j) => ({
      description: `${'长'.repeat(600)}-${j}`,
      suggestion: '建'.repeat(600),
      evidence: ['证'.repeat(600), '据'.repeat(600), '三'.repeat(600)],
    })),
    criteria: Array.from({ length: 8 }, () => ({
      name: '检'.repeat(200),
      status: 'FAIL',
      reason: '原'.repeat(600),
    })),
    unverified: Array.from({ length: 10 }, () => '未'.repeat(600)),
    summary: '摘'.repeat(900),
    raw: '原'.repeat(900),
  }));
  const bounded = sanitizeReviewHistory(bulky);
  assert.ok(bounded.length >= 1);
  assert.equal(bounded.at(-1).revision, 7, '最新版本与状态不能丢');
  assert.equal(bounded.at(-1).status, 'PASS');
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= 24_000, '历史字节数有界');
  const one = bounded.at(-1);
  assert.ok(one.issues.length <= 8);
  assert.ok(one.issues.every((item) => item.description.length <= 300));
  assert.ok(one.issues.every((item) => item.evidence.length <= 2));
  assert.ok(one.issues.every((item) => item.evidence.every((entry) => entry.length <= 160)));
  assert.ok(one.criteria.length <= 8);
  assert.ok(one.criteria.every((item) => item.name.length <= 80));
  assert.ok(one.criteria.every((item) => item.reason.length <= 200));
  assert.ok(one.unverified.length <= 6);
  assert.ok(one.summary.length <= 400);
  assert.ok(one.raw.length <= 300);
});
