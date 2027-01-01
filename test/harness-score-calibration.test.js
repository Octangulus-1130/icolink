import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CALIBRATION_SCHEMA,
  buildCalibration,
  summarizeHoldoutGroups,
} from '../src/harness-score/calibration.js';
import { DIMENSION_KEYS } from '../src/harness-score/policy.js';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const SECRET_PROMPT = '秘密指令-不要出现在校准报告 sk-proj-1234567890abcdef';
const SECRET_OUTPUT = '秘密输出正文-不要出现在校准报告';
const SECRET_TITLE = '秘密任务标题';
const SECRET_PATH = 'D:/AI-works/secret-project/out.md';

function task(overrides = {}) {
  return {
    id: 't1',
    title: SECRET_TITLE,
    description: '秘密任务描述',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    requires: ['coding'],
    attempts: 1,
    reviews: [{ status: 'PASS', independenceOk: true }],
    artifacts: ['out.md'],
    expectedOutput: ['out.md'],
    history: [],
    ...overrides,
  };
}

function step(overrides = {}) {
  return {
    id: 'stp_1',
    harnessId: 'alpha',
    taskId: 't1',
    role: 'maker',
    deliverable: true,
    state: 'COMPLETED',
    output: `${SECRET_OUTPUT} | ${SECRET_PATH}`,
    durationMs: 120,
    usage: { tokens: 10, costUsd: 0.02, tokensSource: 'measured', costSource: 'measured' },
    ...overrides,
  };
}

function run(overrides = {}) {
  return {
    id: 'run_cal00001',
    kind: 'run',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_ab12cd34',
    prompt: SECRET_PROMPT,
    createdAt: iso(NOW - 2 * 3600_000),
    updatedAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    graph: { tasks: [] },
    steps: [],
    ...overrides,
  };
}

function fullRun(overrides = {}) {
  return run({
    graph: {
      tasks: [
        task({
          reviews: [{ status: 'PASS', independenceOk: true }],
        }),
      ],
    },
    steps: [step()],
    quality: { verdict: 'ok' },
    citations: [{ valid: true }],
    userDecision: { decision: 'accepted' },
    ...overrides,
  });
}

function auditRecord(overrides = {}) {
  return {
    taskId: 't1',
    bucket: 'coding|lead|maker',
    role: 'maker',
    policyVersion: '1.0-batch1',
    at: iso(NOW - 3600_000),
    override: '',
    chosen: 'alpha',
    exploration: false,
    reasonCode: '',
    candidateCount: 2,
    rejectedCount: 0,
    fallbackFrom: '',
    candidates: [],
    ...overrides,
  };
}

function explorationRun(index, { exploration, status = 'COMPLETED', reviews, policyVersion }) {
  const taskId = `t${index}`;
  return fullRun({
    id: `run_expl${String(index).padStart(5, '0')}`,
    mode: 'lead',
    state: status === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
    graph: {
      tasks: [
        task({
          id: taskId,
          assignedHarness: index % 2 === 0 ? 'alpha' : 'beta',
          status,
          reviews: reviews ?? [{ status: 'PASS', independenceOk: true }],
          assignmentAudit: [
            auditRecord({
              taskId,
              exploration,
              chosen: index % 2 === 0 ? 'alpha' : 'beta',
              reasonCode: exploration ? 'exploration_sample' : '',
              ...(policyVersion === undefined ? {} : { policyVersion }),
            }),
          ],
        }),
      ],
    },
    steps: [step({ taskId, harnessId: index % 2 === 0 ? 'alpha' : 'beta' })],
  });
}

test('校准：零样本/非法输入不抛错，未知保持 unknown 不估算', () => {
  const empty = buildCalibration([], { now: NOW, days: 30 });
  assert.equal(empty.schema, CALIBRATION_SCHEMA);
  assert.equal(empty.readOnly, true);
  assert.equal(empty.changesApplied, false);
  assert.equal(empty.samples.overall.unknown, true);
  assert.equal(empty.samples.overall.harnessesWithSamples, 0);
  assert.equal(empty.samples.overall.nEff, null);
  assert.equal(empty.samples.overall.qualityCoverage, null);
  assert.equal(empty.samples.overall.reviewCoverage, null);
  assert.equal(empty.exploration.available, false);
  assert.equal(empty.exploration.totalAssignments, 0);
  assert.equal(empty.exploration.explorationRatio, null);
  assert.equal(empty.holdout.available, false);
  assert.match(empty.holdout.note, /无留出样本/);
  assert.equal(empty.costCoverage.observations, 0);
  assert.equal(empty.costCoverage.unknownRate, null, '未知费用占比不能写成 0');
  assert.equal(empty.costCoverage.durationOnlyRate, null);

  const junk = buildCalibration([null, 1, 'x', [], { id: 'bad' }, { graph: null }], {
    now: NOW,
    days: 'oops',
    bucket: 'bad|%|x',
    role: 'nope',
    projectId: 'bad',
  });
  assert.equal(junk.schema, CALIBRATION_SCHEMA);
  assert.equal(junk.readOnly, true);
  assert.equal(junk.samples.overall.unknown, true);
  // 请求单个不存在的 Harness 时如实显示 unknown，而不是补 0 分
  const ghost = buildCalibration([fullRun()], { now: NOW, days: 30, harnessId: 'ghost' });
  assert.equal(ghost.samples.byHarness.length, 1);
  assert.equal(ghost.samples.byHarness[0].harnessId, 'ghost');
  assert.equal(ghost.samples.byHarness[0].unknown, true);
  assert.equal(ghost.samples.byHarness[0].nEff, null);
  assert.equal(ghost.samples.byHarness[0].score, null);
  const ghostDims = ghost.priorVsEmpirical.harnesses[0].dims;
  assert.equal(ghostDims.length, DIMENSION_KEYS.length);
  assert.equal(
    ghostDims.every((dim) => dim.known === false),
    true,
  );
});

test('校准：样本充足度、先验vs实证权重、收缩区间与旧记录缺失如实标注', () => {
  const runs = [
    fullRun({ id: 'run_cal00001' }),
    fullRun({ id: 'run_cal00002' }),
    fullRun({ id: 'run_cal00003' }),
    fullRun({
      id: 'run_cal00004',
      graph: {
        tasks: [task({ id: 't2', assignedHarness: 'beta', reviews: [], artifacts: [], expectedOutput: [] })],
      },
      steps: [step({ id: 'stp_2', harnessId: 'beta', taskId: 't2' })],
      quality: undefined,
      citations: undefined,
      userDecision: undefined,
    }),
    // 旧记录：缺角色/缺质量/缺复核
    {
      id: 'run_legacy99',
      projectId: 'prj_ab12cd34',
      state: 'completed',
      mode: 'broadcast',
      createdAt: iso(NOW - 3600_000),
      endedAt: iso(NOW - 3600_000),
      prompt: SECRET_PROMPT,
      steps: [{ id: 'stp_old', harnessId: 'gamma', state: 'completed', output: 'ok' }],
    },
  ];
  const cal = buildCalibration(runs, { now: NOW, days: 30, projectId: 'prj_ab12cd34' });
  assert.equal(cal.scope.projectId, 'prj_ab12cd34');
  assert.equal(cal.samples.overall.unknown, false);
  assert.ok(cal.samples.overall.harnesses >= 3);
  assert.ok(cal.samples.overall.harnessesWithSamples >= 3);
  assert.equal(cal.samples.overall.dimensionsTotal, DIMENSION_KEYS.length);
  assert.equal(
    cal.samples.overall.confidenceCounts.insufficient +
      cal.samples.overall.confidenceCounts.preliminary +
      cal.samples.overall.confidenceCounts.stable,
    cal.samples.byHarness.length,
  );
  assert.equal(typeof cal.samples.overall.qualityCoverage, 'number');
  assert.equal(typeof cal.samples.overall.reviewCoverage, 'number');

  const alpha = cal.samples.byHarness.find((item) => item.harnessId === 'alpha');
  assert.ok(alpha);
  assert.equal(alpha.unknown, false);
  assert.ok(alpha.nEff > 0);
  assert.equal(alpha.qualityCovered, true);
  assert.equal(alpha.reviewCovered, true);
  assert.equal(alpha.dimensionsObserved >= 4, true);
  assert.equal(Array.isArray(alpha.dimensionsMissing), true);
  assert.equal(['stable', 'preliminary', 'insufficient'].includes(alpha.confidence), true);

  const beta = cal.samples.byHarness.find((item) => item.harnessId === 'beta');
  assert.ok(beta);
  assert.equal(beta.qualityCovered, false);
  assert.equal(beta.reviewCovered, false);
  assert.ok(beta.dimensionsMissing.some((dim) => dim.key === 'quality'));
  assert.ok(beta.dimensionsMissing.some((dim) => dim.key === 'review'));
  assert.equal(typeof beta.dimensionsMissing[0].reason, 'string');
  assert.ok(beta.dimensionsMissing[0].reason.length > 0);

  assert.ok(Array.isArray(cal.samples.byBucket));
  assert.ok(cal.samples.byBucket.length >= 1);
  assert.equal(typeof cal.samples.byBucket[0].bucket, 'string');
  assert.equal(cal.samples.policyVersion, cal.policyVersion);

  const prior = cal.priorVsEmpirical.harnesses.find((item) => item.harnessId === 'alpha');
  assert.ok(prior);
  assert.equal(prior.dims.length, DIMENSION_KEYS.length);
  const reliability = prior.dims.find((dim) => dim.key === 'reliability');
  assert.equal(reliability.known, true);
  assert.ok(Math.abs(reliability.priorWeight + reliability.empiricalWeight - 1) < 1e-3);
  assert.ok(reliability.score != null);
  assert.ok(Math.abs(prior.score - 50) < 60);
  assert.equal(prior.scoreLower <= prior.score, true);
  assert.equal(prior.scoreUpper >= prior.score, true);
  assert.equal(typeof prior.smallSample, 'object');
  assert.equal(prior.smallSample.overAmplified !== undefined, true);
  assert.match(cal.priorVsEmpirical.note, /不会自动/);
  assert.equal(cal.policy.policyVersion, cal.policyVersion);

  // 旧记录按 unknown/legacy 提示，不估算缺失字段
  const text = JSON.stringify(cal);
  for (const secret of [
    SECRET_PROMPT,
    SECRET_OUTPUT,
    SECRET_TITLE,
    SECRET_PATH,
    '秘密任务描述',
    'sk-proj-',
  ]) {
    assert.equal(text.includes(secret), false, `校准报告不应包含敏感内容：${secret}`);
  }
  assert.match(text, /1\.0-batch1/);
  assert.ok(cal.notes.length >= 1);
});

test('校准：探索采样统计、结果分类、同桶对照与选择偏差提示', () => {
  const runs = [];
  let index = 1;
  // 同桶 coding|lead|maker：6 条探索（4 成功、1 失败、1 被复核拒绝）+ 6 条非探索（5 成功、1 失败）
  for (let i = 0; i < 6; i += 1) {
    const reviews =
      i === 5 ? [{ status: 'REJECT', independenceOk: true }] : [{ status: 'PASS', independenceOk: true }];
    const status = i === 4 ? 'FAILED' : 'COMPLETED';
    runs.push(explorationRun(index++, { exploration: true, status, reviews }));
  }
  for (let i = 0; i < 6; i += 1) {
    const status = i === 5 ? 'FAILED' : 'COMPLETED';
    runs.push(explorationRun(index++, { exploration: false, status }));
  }
  // 待验证：任务非终态
  runs.push(
    fullRun({
      id: 'run_expl00100',
      graph: {
        tasks: [
          task({
            id: 't100',
            status: 'RUNNING',
            assignedHarness: 'alpha',
            requires: ['writing'],
            assignmentAudit: [
              auditRecord({
                taskId: 't100',
                bucket: 'writing|lead|maker',
                exploration: true,
                chosen: 'alpha',
              }),
            ],
          }),
        ],
      },
      steps: [],
    }),
  );
  const cal = buildCalibration(runs, { now: NOW, days: 30 });
  assert.equal(cal.exploration.available, true);
  assert.equal(cal.exploration.totalAssignments, 13);
  assert.equal(cal.exploration.explorationCount, 7);
  assert.ok(Math.abs(cal.exploration.explorationRatio - 7 / 13) < 1e-3);
  assert.equal(cal.exploration.outcomes.rejected, 1);
  assert.equal(cal.exploration.outcomes.success >= 9, true);
  assert.equal(cal.exploration.outcomes.failed, 2);
  assert.equal(cal.exploration.outcomes.pendingVerification, 1);
  assert.equal(cal.exploration.explorationOutcomes.rejected, 1);
  assert.equal(cal.exploration.explorationOutcomes.pendingVerification, 1);
  assert.equal(cal.exploration.comparison.available, true);
  assert.equal(cal.exploration.comparison.buckets.length >= 1, true);
  const bucket = cal.exploration.comparison.buckets.find((item) => item.bucket === 'coding|lead|maker');
  assert.ok(bucket);
  assert.equal(bucket.exploratory.n, 6);
  assert.equal(bucket.nonExploratory.n, 6);
  assert.equal(typeof bucket.delta, 'number');
  assert.match(cal.exploration.comparison.selectionBiasWarning, /选择偏差/);
  assert.equal(cal.exploration.byBucket.length >= 1, true);
  assert.equal(
    cal.exploration.policyVersions.some((item) => item.policyVersion === '1.0-batch1'),
    true,
  );
  assert.equal(cal.exploration.note.length > 0, true);
});

test('校准：探索样本不足/缺失明确说明；assignment.decided 事件可回退统计；缺 policyVersion 归 unknown', () => {
  // 只有 1 条探索样本：样本不足，不给对照结论
  const sparse = [
    explorationRun(1, { exploration: true }),
    explorationRun(2, { exploration: false }),
    explorationRun(3, { exploration: false }),
  ];
  const sparseCal = buildCalibration(sparse, { now: NOW, days: 30 });
  assert.equal(sparseCal.exploration.explorationCount, 1);
  assert.equal(sparseCal.exploration.comparison.available, false);
  assert.equal(sparseCal.exploration.comparison.reason, 'insufficient_samples');
  assert.equal(sparseCal.exploration.comparison.buckets.length, 0);

  // 没有探索样本
  const none = [explorationRun(1, { exploration: false }), explorationRun(2, { exploration: false })];
  const noneCal = buildCalibration(none, { now: NOW, days: 30 });
  assert.equal(noneCal.exploration.available, true);
  assert.equal(noneCal.exploration.explorationCount, 0);
  assert.equal(noneCal.exploration.comparison.available, false);
  assert.equal(noneCal.exploration.comparison.reason, 'no_exploration_samples');
  assert.match(noneCal.exploration.note, /未发现探索样本|没有探索样本|暂无探索样本/);

  // 旧记录没有 assignmentAudit：回退读取 assignment.decided 事件，缺 policyVersion 记 unknown
  const eventRun = fullRun({
    id: 'run_event0001',
    events: [
      {
        seq: 1,
        at: iso(NOW - 3600_000),
        kind: 'task',
        code: 'assignment.decided',
        taskId: 't1',
        harnessId: 'alpha',
        role: 'lead',
        action: 'auto',
        reason: 'exploration_sample',
        exploration: true,
        reasonCode: 'exploration_sample',
      },
    ],
  });
  const eventCal = buildCalibration([eventRun], { now: NOW, days: 30 });
  assert.equal(eventCal.exploration.available, true);
  assert.equal(eventCal.exploration.totalAssignments, 1);
  assert.equal(eventCal.exploration.explorationCount, 1);
  assert.equal(eventCal.exploration.outcomes.success, 1);
  assert.equal(
    eventCal.exploration.policyVersions.some((item) => item.policyVersion === 'unknown'),
    true,
  );
});

test('校准：留出对照分离 trial 与正式运行，无 trial 明确说明；纯函数可复用', () => {
  const formal = fullRun({ id: 'run_formal001' });
  const formalFailed = fullRun({
    id: 'run_formal002',
    state: 'FAILED',
    outcome: null,
    graph: { tasks: [task({ id: 't2', status: 'FAILED', reviews: [] })] },
    steps: [step({ taskId: 't2', state: 'FAILED', output: '', usage: null })],
  });
  const trial = fullRun({
    id: 'run_trial0001',
    kind: 'trial',
    graph: {
      tasks: [
        task({
          id: 'tt1',
          assignedHarness: 'alpha',
          assignmentAudit: [auditRecord({ taskId: 'tt1', exploration: false })],
        }),
      ],
    },
    steps: [step({ taskId: 'tt1' })],
  });

  const noTrial = buildCalibration([formal, formalFailed], { now: NOW, days: 30 });
  assert.equal(noTrial.holdout.available, false);
  assert.equal(noTrial.holdout.trialCount, 0);
  assert.equal(noTrial.holdout.trial, null);
  assert.equal(noTrial.holdout.formal.runs, 2);
  assert.equal(noTrial.holdout.formal.successRate, 0.5);
  assert.match(noTrial.holdout.note, /无留出样本/);
  assert.match(noTrial.holdout.note, /额度|显式/);
  assert.equal(noTrial.holdout.requiredAction, 'explicit_user_initiated_trial_with_budget');
  assert.equal(noTrial.exploration.totalAssignments, 0, 'trial 的派活审计不混入正式探索统计');

  const withTrial = buildCalibration([formal, formalFailed, trial], { now: NOW, days: 30 });
  assert.equal(withTrial.holdout.available, true);
  assert.equal(withTrial.holdout.trialCount, 1);
  assert.equal(withTrial.holdout.formal.runs, 2);
  assert.equal(withTrial.holdout.trial.runs, 1);
  assert.equal(withTrial.holdout.trial.successRate, 1);
  assert.equal(withTrial.holdout.trial.qualityCoverage, 1);
  assert.equal(Array.isArray(withTrial.holdout.comparison), true);
  assert.equal(withTrial.holdout.comparison.length >= 2, true);
  const metric = withTrial.holdout.comparison.find((item) => item.metric === 'successRate');
  assert.ok(metric);
  assert.equal(metric.formal, 0.5);
  assert.equal(metric.trial, 1);
  assert.equal(metric.delta, 0.5);
  // trial 仍不进入正式评分样本：byHarness 不以 trial 造分
  const trialOnly = buildCalibration([trial], { now: NOW, days: 30 });
  assert.equal(trialOnly.samples.overall.unknown, true);
  assert.equal(trialOnly.holdout.trialCount, 1);

  const groups = summarizeHoldoutGroups([formal, formalFailed, trial], { now: NOW, days: 30 });
  assert.equal(groups.available, true);
  assert.equal(groups.formal.runs, 2);
  assert.equal(groups.trial.runs, 1);
  assert.equal(groups.selector, 'run.kind === "trial"');
  assert.equal(groups.comparison.length >= 2, true);
});

test('校准：费用未知覆盖（学校 API 不返回计价）与效率仅耗时占比，未知不当 0', () => {
  const unknownCostSteps = [
    step({
      id: 's1',
      taskId: 't1',
      durationMs: 100,
      usage: { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' },
    }),
    step({
      id: 's2',
      taskId: 't1',
      durationMs: 200,
      usage: { tokens: 10, costUsd: 0.01, tokensSource: 'measured', costSource: 'estimated' },
    }),
  ];
  const mixed = fullRun({
    id: 'run_cost00001',
    steps: unknownCostSteps,
    graph: { tasks: [task(), task({ id: 't2' })] },
  });
  const cal = buildCalibration([mixed], { now: NOW, days: 30 });
  assert.equal(cal.costCoverage.available, true);
  assert.equal(cal.costCoverage.observations, 2);
  assert.equal(cal.costCoverage.measured, 0);
  assert.equal(cal.costCoverage.estimated, 1);
  assert.equal(cal.costCoverage.unknown, 1);
  assert.equal(cal.costCoverage.unknownRate, 0.5);
  assert.equal(cal.costCoverage.efficiencyHarnesses, 1);
  assert.equal(cal.costCoverage.durationOnlyHarnesses, 0);
  assert.match(cal.costCoverage.note, /费用|计价/);

  const unknownOnly = fullRun({
    id: 'run_cost00002',
    steps: [
      step({
        id: 's3',
        taskId: 't1',
        durationMs: 90,
        usage: { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' },
      }),
    ],
  });
  const cal2 = buildCalibration([unknownOnly], { now: NOW, days: 30 });
  assert.equal(cal2.costCoverage.unknownRate, 1);
  assert.equal(cal2.costCoverage.efficiencyHarnesses, 1);
  assert.equal(cal2.costCoverage.durationOnlyHarnesses, 1);
  assert.equal(cal2.costCoverage.durationOnlyRate, 1);
  assert.match(cal2.costCoverage.note, /仅用耗时|耗时/);

  const noSteps = buildCalibration([fullRun({ id: 'run_cost00003', steps: [] })], {
    now: NOW,
    days: 30,
  });
  assert.equal(noSteps.costCoverage.available, false);
  assert.equal(noSteps.costCoverage.unknownRate, null);
  assert.match(noSteps.costCoverage.note, /未知/);
});

test('校准：倾向性提示（旧记录/账本状态/排除项/探索配置）与只读建议，数组字符串有界', () => {
  const legacy = {
    id: 'run_legacy77',
    projectId: 'prj_ab12cd34',
    state: 'completed',
    mode: 'broadcast',
    createdAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    steps: [{ id: 'stp_old', harnessId: 'alpha', state: 'completed', output: 'ok' }],
  };
  const cal = buildCalibration([legacy], {
    now: NOW,
    days: 30,
    empiricalScoring: { excludeHarnesses: ['beta'], explorationRate: 0.1 },
    capabilityProfiles: { alpha: { version: '2.0.0' } },
    ledgerData: { stale: true, meta: { stale: true, updatedAt: iso(NOW - 9000_000) }, behind: true },
  });
  const codes = new Set(cal.bias.map((item) => item.code));
  assert.equal(codes.has('legacy_records'), true);
  assert.equal(codes.has('ledger_stale'), true);
  assert.equal(codes.has('ledger_behind'), true);
  assert.equal(codes.has('excluded_harnesses'), true);
  assert.equal(codes.has('exploration_no_decisions'), true);
  assert.equal(
    cal.advice.some((item) => item.code === 'no_auto_weight_change'),
    true,
  );
  assert.ok(cal.bias.every((item) => ['info', 'warn'].includes(item.level)));
  assert.ok(cal.bias.every((item) => typeof item.text === 'string' && item.text.length <= 160));
  assert.ok(cal.advice.every((item) => typeof item.text === 'string' && item.text.length <= 160));
  assert.ok(cal.notes.every((item) => typeof item === 'string' && item.length <= 160));
  assert.ok(cal.bias.length <= 16);
  assert.ok(cal.advice.length <= 16);

  // 大量 Harness / 长文本：列表与字符串有界
  const manyRuns = [];
  for (let i = 0; i < 45; i += 1) {
    const harnessId = `h${String(i).padStart(3, '0')}`;
    manyRuns.push(
      fullRun({
        id: `run_many${String(i).padStart(4, '0')}`,
        graph: {
          tasks: [
            task({
              id: `t${i}`,
              assignedHarness: harnessId,
              assignmentAudit: [
                auditRecord({
                  taskId: `t${i}`,
                  chosen: harnessId,
                  bucket: `coding|lead|maker`,
                  policyVersion: 'v'.repeat(120),
                }),
              ],
            }),
          ],
        },
        steps: [step({ harnessId, taskId: `t${i}` })],
      }),
    );
  }
  const bounded = buildCalibration(manyRuns, { now: NOW, days: 30 });
  assert.ok(bounded.samples.byHarness.length <= 32);
  assert.ok(bounded.priorVsEmpirical.harnesses.length <= 32);
  assert.ok(bounded.exploration.byBucket.length <= 16);
  assert.ok(bounded.exploration.policyVersions.length <= 16);
  assert.ok(bounded.notes.length <= 16);
  const serialized = JSON.stringify(bounded);
  assert.ok(serialized.length < 200_000, `校准响应过大：${serialized.length}`);
});
