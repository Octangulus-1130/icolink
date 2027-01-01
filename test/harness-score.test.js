import test from 'node:test';
import assert from 'node:assert/strict';

import { buildScorecard } from '../src/harness-score/build.js';
import {
  buildPolicy,
  DEFAULT_EMPIRICAL_SCORING,
  sanitizeEmpiricalScoring,
  parseSelection,
  bucketKeyOf,
} from '../src/harness-score/policy.js';
import { betaQuantile, betaInterval, decayFactor } from '../src/harness-score/math.js';
import { validateScoreQuery } from '../src/harness-score/service.js';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function task(overrides = {}) {
  return {
    id: 't1',
    title: '秘密标题不该出现在评分里',
    description: '秘密任务描述不该出现在评分里',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    requires: ['coding'],
    attempts: 1,
    reviews: [],
    artifacts: [],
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
    output: '秘密输出正文不该出现在评分里',
    durationMs: 100,
    usage: { tokens: 10, costUsd: 0.02, tokensSource: 'measured', costSource: 'measured' },
    ...overrides,
  };
}

function run(overrides = {}) {
  return {
    id: 'run_score0001',
    kind: 'run',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_ab12cd34',
    createdAt: iso(NOW - 2 * 3600_000),
    updatedAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    prompt: '秘密指令不该出现在评分里',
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
          expectedOutput: ['out.md'],
          artifacts: ['out.md'],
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

function cardOf(scores, harnessId) {
  return scores.harnesses.find((item) => item.harnessId === harnessId);
}

test('评分数学：Beta 分位数、可信区间与时间衰减', () => {
  assert.ok(Math.abs(betaQuantile(0.025, 1, 1) - 0.025) < 1e-6);
  assert.ok(Math.abs(betaQuantile(0.975, 1, 1) - 0.975) < 1e-6);
  const [lo, hi] = betaInterval(2, 2);
  assert.ok(lo > 0.05 && lo < 0.15, `lo=${lo}`);
  assert.ok(hi > 0.85 && hi < 0.95, `hi=${hi}`);
  assert.equal(decayFactor(0, 30), 1);
  assert.equal(decayFactor(30, 30), 0.5);
  assert.equal(decayFactor(60, 30), 0.25);
});

test('评分口径：默认权重、设置清洗与 assignInfluence 默认 assist（显式 off 保留）', () => {
  assert.equal(DEFAULT_EMPIRICAL_SCORING.assignInfluence, 'assist');
  assert.equal(buildPolicy().assignInfluence, 'assist');
  assert.deepEqual(buildPolicy().weights, {
    reliability: 0.24,
    quality: 0.28,
    review: 0.16,
    efficiency: 0.14,
    stability: 0.12,
    collaboration: 0.06,
  });
  const clean = sanitizeEmpiricalScoring({
    enabled: false,
    assignInfluence: 'auto',
    halfLifeDays: 999,
    thetaPrior: -3,
    resetAt: 'not-a-date',
    excludeHarnesses: ['codex', 'codex', '../bad', 'dsh'],
    evil: 'ignored',
  });
  assert.equal(clean.enabled, false);
  assert.equal(clean.assignInfluence, 'assist');
  assert.equal(clean.halfLifeDays, 180);
  assert.equal(clean.thetaPrior, 0.5);
  assert.equal(clean.resetAt, '');
  assert.deepEqual(clean.excludeHarnesses, ['codex', 'dsh']);
  assert.equal(Object.hasOwn(clean, 'evil'), false);
  assert.deepEqual(sanitizeEmpiricalScoring(null), DEFAULT_EMPIRICAL_SCORING);
  assert.equal(sanitizeEmpiricalScoring({ assignInfluence: 'off' }).assignInfluence, 'off');
  assert.equal(sanitizeEmpiricalScoring({ assignInfluence: 'assist' }).assignInfluence, 'assist');
  assert.equal(buildPolicy({ assignInfluence: 'off' }).assignInfluence, 'off');
  assert.equal(buildPolicy().alphas.review, 2);
  assert.equal(buildPolicy().alphas.reliability, 4);
});

test('单任务逐维手算一致：6 维、收缩、综合分与未知不为 0', () => {
  const scores = buildScorecard([fullRun()], { now: NOW, days: 30 });
  assert.equal(scores.schema, 1);
  assert.equal(scores.policyVersion, '1.0-batch1');
  assert.equal(scores.source.aggregate, 'derived');
  const card = cardOf(scores, 'alpha');
  assert.ok(card);
  assert.equal(card.bucketUsed, '*|*|*');
  assert.equal(card.fallbackFrom, '');
  // R: alpha=4 p0=0.5 y=1 n=1 -> 0.6
  assert.equal(card.dims.reliability.score, 0.6);
  assert.equal(card.dims.reliability.n, 1);
  assert.equal(card.dims.reliability.nEff, 1);
  assert.equal(card.dims.reliability.priorWeight, 0.8);
  assert.equal(card.dims.reliability.empiricalWeight, 0.2);
  assert.ok(card.dims.reliability.ci[0] < 0.6 && card.dims.reliability.ci[1] > 0.6);
  // Q: 4 个子分各 0.6，合成为 0.6
  assert.ok(Math.abs(card.dims.quality.score - 0.6) < 1e-6);
  assert.deepEqual(Object.keys(card.dims.quality.parts).sort(), [
    'quality_citations',
    'quality_confirm',
    'quality_deliverable',
    'quality_rule',
  ]);
  // V: alpha=2 p0=0.5 y=1 -> 2/3
  assert.ok(Math.abs(card.dims.review.score - 2 / 3) < 1e-3);
  // E: 单样本中位归一为 0.5，收缩后仍为 0.5
  assert.equal(card.dims.efficiency.score, 0.5);
  assert.equal(card.dims.efficiency.costIncluded, true);
  // S: 0.6
  assert.equal(card.dims.stability.score, 0.6);
  // C: handoff 未写交接块 y=0 -> (4*0.5+0)/5=0.4
  assert.equal(card.dims.collaboration.score, 0.4);
  const expected = 100 * (0.24 * 0.6 + 0.28 * 0.6 + 0.16 * (2 / 3) + 0.14 * 0.5 + 0.12 * 0.6 + 0.06 * 0.4);
  assert.ok(Math.abs(card.score - expected) < 0.1, `${card.score} vs ${expected}`);
  assert.ok(card.scoreLower < card.score && card.score < card.scoreUpper);
  assert.equal(card.confidence, 'insufficient'); // 有效样本 1 < 3，仅参考
  assert.equal(card.rankEligible, false);
  assert.equal(card.nTotal, 1);
  assert.equal(card.coverage, 1);
  // 隐私：无正文、标题、描述、路径
  const serialized = JSON.stringify(scores);
  for (const secret of ['秘密标题', '秘密任务描述', '秘密输出正文', '秘密指令', 'D:\\AI-works']) {
    assert.equal(serialized.includes(secret), false, `不应包含 ${secret}`);
  }
});

test('未知维度返回 null（不是 0 或 100）且综合分只对有效维度重归一化', () => {
  const r = run({
    mode: 'broadcast',
    graph: { tasks: [task({ requires: ['coding'] })] },
    steps: [],
  });
  const scores = buildScorecard([r], { now: NOW, days: 30 });
  const card = cardOf(scores, 'alpha');
  assert.equal(card.dims.reliability.score, 0.6);
  assert.equal(card.dims.quality.score, null);
  assert.equal(card.dims.quality.reason, 'no_quality_coverage');
  assert.equal(card.dims.review.score, null);
  assert.equal(card.dims.efficiency.score, null);
  assert.equal(card.dims.stability.score, null);
  assert.equal(card.dims.collaboration.score, null);
  assert.equal(card.score, 60);
  assert.ok(card.coverageNotes.includes('质量覆盖不完整'));
  assert.ok(card.coverageNotes.includes('样本不足，仅参考'));
});

test('时间衰减：30 天前半衰，有效样本与加权成功手算一致', () => {
  const recent = run({
    id: 'run_decay0001',
    mode: 'broadcast',
    createdAt: iso(NOW - 3600_000),
    updatedAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    graph: { tasks: [task({ status: 'COMPLETED', requires: ['coding'] })] },
  });
  const old = run({
    id: 'run_decay0002',
    mode: 'broadcast',
    createdAt: iso(NOW - 30 * 86400_000),
    updatedAt: iso(NOW - 30 * 86400_000),
    endedAt: iso(NOW - 30 * 86400_000),
    graph: { tasks: [task({ id: 't2', status: 'FAILED', requires: ['coding'] })] },
  });
  const scores = buildScorecard([recent, old], { now: NOW, days: 90 });
  const card = cardOf(scores, 'alpha');
  assert.equal(card.dims.reliability.n, 2);
  assert.ok(Math.abs(card.dims.reliability.nEff - 1.5) < 1e-3, `nEff=${card.dims.reliability.nEff}`);
  assert.ok(Math.abs(card.dims.reliability.score - 3 / 5.5) < 1e-3);
  assert.equal(card.nTotal, 2);

  // days=0 查看全期时不衰减
  const all = buildScorecard([recent, old], { now: NOW, days: 0 });
  const allCard = cardOf(all, 'alpha');
  assert.equal(allCard.dims.reliability.nEff, 2);
  assert.ok(Math.abs(allCard.dims.reliability.score - (2 + 1) / (4 + 2)) < 1e-3);
});

test('先验：少样本向能力画像收缩（proven/declared/unknown/无画像）', () => {
  const make = (profiles) =>
    buildScorecard(
      [
        run({
          mode: 'broadcast',
          graph: { tasks: [task({ requires: ['coding'] })] },
        }),
      ],
      { now: NOW, days: 30, capabilityProfiles: profiles, taskType: 'coding' },
    );
  const none = cardOf(make({}), 'alpha').dims.reliability;
  assert.equal(none.prior, 0.5);
  assert.equal(none.score, 0.6);
  const proven = cardOf(make({ alpha: { entries: { coding: { value: true, source: 'probe' } } } }), 'alpha')
    .dims.reliability;
  assert.equal(proven.prior, 0.535);
  assert.ok(Math.abs(proven.score - (4 * 0.535 + 1) / 5) < 1e-3);
  const declared = cardOf(
    make({ alpha: { entries: { coding: { value: true, source: 'declared' } } } }),
    'alpha',
  ).dims.reliability;
  assert.equal(declared.prior, 0.4883);
  const unknown = cardOf(
    make({ alpha: { entries: { coding: { value: null, source: 'unknown' } } } }),
    'alpha',
  ).dims.reliability;
  assert.equal(unknown.prior, 0.4708);
  const absent = cardOf(
    make({ alpha: { entries: { coding: { value: false, source: 'declared' } } } }),
    'alpha',
  ).dims.reliability;
  assert.equal(absent.prior, 0.325);
});

test('排除与单列：trial、取消、预算截断、BLOCKED、外部失败、needsHuman、旧记录', () => {
  const trial = run({
    id: 'run_trial0001',
    kind: 'trial',
    graph: { tasks: [task()] },
  });
  const onlyTrial = buildScorecard([trial], { now: NOW, days: 30 });
  assert.equal(onlyTrial.harnesses.length, 0);
  assert.ok(onlyTrial.notes.some((note) => note.includes('试运行已排除')));
  const withTrials = buildScorecard([trial], { now: NOW, days: 30, includeTrials: true });
  assert.equal(withTrials.trials.count, 1);
  assert.equal(withTrials.harnesses.length, 0);
  assert.ok(withTrials.trials.harnesses.some((item) => item.harnessId === 'alpha'));

  const cancelled = run({
    id: 'run_cancel001',
    mode: 'broadcast',
    graph: { tasks: [task({ status: 'CANCELLED' })] },
    steps: [step({ state: 'CANCELLED', reason: 'cancelled_by_user' })],
  });
  const cancelledScores = buildScorecard([cancelled], { now: NOW, days: 30, harnessId: 'alpha' });
  const cancelledCard = cardOf(cancelledScores, 'alpha');
  assert.equal(cancelledCard.dims.reliability.score, null);
  assert.equal(cancelledCard.score, null);
  assert.equal(cancelledScores.exclusions.userCancelled > 0, true);

  const budget = run({
    id: 'run_budget001',
    mode: 'broadcast',
    graph: { tasks: [task({ status: 'COMPLETED', skipped: true })] },
    steps: [step({ state: 'CANCELLED', reason: 'budget_degraded' })],
  });
  const budgetScores = buildScorecard([budget], { now: NOW, days: 30, harnessId: 'alpha' });
  assert.equal(budgetScores.exclusions.budgetTruncated > 0, true);
  assert.equal(cardOf(budgetScores, 'alpha').dims.reliability.score, null);

  const blocked = run({
    id: 'run_blocked01',
    mode: 'broadcast',
    graph: { tasks: [task({ status: 'BLOCKED' })] },
  });
  const blockedScores = buildScorecard([blocked], { now: NOW, days: 30, harnessId: 'alpha' });
  assert.equal(blockedScores.exclusions.blocked > 0, true);
  assert.equal(cardOf(blockedScores, 'alpha').dims.reliability.score, null);

  const external = run({
    id: 'run_ext000001',
    mode: 'broadcast',
    graph: {
      tasks: [task({ status: 'FAILED', history: [{ attempt: 1, kind: 'billing', retryable: true }] })],
    },
    steps: [step({ state: 'FAILED', output: '', failure: { kind: 'billing', retryable: false } })],
  });
  const externalScores = buildScorecard([external], { now: NOW, days: 30, harnessId: 'alpha' });
  assert.equal(externalScores.exclusions.envEvents > 0, true);
  assert.equal(cardOf(externalScores, 'alpha').dims.reliability.score, null);
  assert.equal(cardOf(externalScores, 'alpha').dims.stability.score, null);

  const human = run({
    id: 'run_human0001',
    mode: 'broadcast',
    graph: { tasks: [task({ status: 'COMPLETED', needsHuman: true })] },
  });
  const humanCard = cardOf(buildScorecard([human], { now: NOW, days: 30 }), 'alpha');
  assert.equal(humanCard.dims.reliability.n, 1);
  assert.ok(Math.abs(humanCard.dims.reliability.score - (4 * 0.5 + 0) / 5) < 1e-6);

  const legacy = {
    id: 'run_legacy001',
    projectId: 'prj_ab12cd34',
    state: 'completed',
    mode: 'broadcast',
    createdAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    steps: [{ id: 'stp_old', harnessId: 'beta', state: 'completed', output: 'ok' }],
  };
  const legacyScores = buildScorecard([legacy], { now: NOW, days: 30 });
  const legacyCard = cardOf(legacyScores, 'beta');
  assert.ok(legacyCard);
  assert.equal(legacyCard.dims.reliability.score, 0.6);
  assert.equal(legacyScores.exclusions.legacy, 1);
  assert.ok(legacyScores.notes.some((note) => note.includes('旧记录')));
});

test('复核维度：只认独立复核，经历 REQUEST_CHANGES 后 PASS=0.5；复核覆盖与未复核单列', () => {
  const changesThenPass = run({
    id: 'run_review001',
    mode: 'broadcast',
    graph: {
      tasks: [
        task({
          reviews: [
            { status: 'REQUEST_CHANGES', independenceOk: true },
            { status: 'PASS', independenceOk: true },
          ],
        }),
      ],
    },
  });
  const card = cardOf(buildScorecard([changesThenPass], { now: NOW, days: 30 }), 'alpha');
  // y=0.5, alpha=2 prior 0.5 -> (1+0.5)/(2+1)=0.5
  assert.equal(card.dims.review.score, 0.5);
  // C_fix: 经历变更后最终 PASS -> 1; 无 handoff（无步骤） => composite = 0.6*1 (fix) only? handoff absent -> renormalized weight fix=1
  assert.equal(card.dims.collaboration.parts.collab_fix.score, 0.6);
  assert.equal(card.dims.collaboration.score, 0.6);

  const unverified = run({
    id: 'run_review002',
    mode: 'broadcast',
    graph: {
      tasks: [
        task({
          id: 't2',
          reviews: [{ status: 'PASS', independenceOk: false }],
        }),
        task({
          id: 't3',
          assignedHarness: 'beta',
          reviews: [{ status: 'UNREVIEWED', independenceOk: false }],
          reviewer: 'beta',
        }),
      ],
    },
  });
  const unverifiedScores = buildScorecard([unverified], { now: NOW, days: 30 });
  assert.equal(cardOf(unverifiedScores, 'alpha').dims.review.score, null);
  assert.equal(cardOf(unverifiedScores, 'beta').dims.review.score, null);
  assert.equal(unverifiedScores.exclusions.unreviewed > 0, true);
});

test('稳定与效率：自身失败/解析降级/外部失败分桶，成本未知只用耗时', () => {
  const r = run({
    id: 'run_stable001',
    mode: 'broadcast',
    graph: { tasks: [task({ id: 't1' }), task({ id: 't2' })] },
    steps: [
      step({ id: 's1', taskId: 't1', state: 'COMPLETED', output: 'ok', durationMs: 200 }),
      step({
        id: 's2',
        taskId: 't1',
        state: 'COMPLETED',
        output: 'ok',
        durationMs: 100,
        parserUnknownEvents: 2,
        usage: { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' },
      }),
      step({
        id: 's3',
        taskId: 't2',
        state: 'FAILED',
        output: '',
        reason: 'empty_output',
        failure: { kind: 'empty_output', retryable: false },
        durationMs: 50,
      }),
    ],
  });
  const scores = buildScorecard([r], { now: NOW, days: 30 });
  const card = cardOf(scores, 'alpha');
  // S: y=1, 0.5, 0 => raw mean 0.5; alpha=4 prior 0.5 shrink 0.5
  assert.equal(card.dims.stability.n, 3);
  assert.ok(Math.abs(card.dims.stability.score - 0.5) < 1e-6);
  // E: 两个完成步；成本一测一未知；只有耗时参与 -> costIncluded false? measured cost of s1 is 0.02 + s2 unknown: cost histogram has s1 count 1 so costIncluded true (partial)
  assert.equal(card.dims.efficiency.score != null, true);
  assert.ok(card.dims.efficiency.ci[0] <= card.dims.efficiency.score);
  assert.ok(card.dims.efficiency.ci[1] >= card.dims.efficiency.score);
});

test('桶过滤与回退：(type,role) → (type,*) → (*,role) → (*,*)，并标注回退来源', () => {
  const r = run({
    id: 'run_bucket001',
    mode: 'broadcast',
    graph: { tasks: [task({ requires: ['writing'] })] },
  });
  const scores = buildScorecard([r], { now: NOW, days: 30, bucket: 'coding|maker' });
  const card = cardOf(scores, 'alpha');
  assert.ok(card);
  assert.equal(card.fallbackFrom, 'coding|*|maker');
  assert.equal(card.bucketUsed, '*|*|maker');
  assert.ok(card.fallbackFrom);
  assert.equal(card.dims.reliability.score, 0.6);

  const exact = buildScorecard([r], { now: NOW, days: 30, bucket: 'writing|maker' });
  assert.equal(cardOf(exact, 'alpha').fallbackFrom, '');
  assert.equal(cardOf(exact, 'alpha').bucketUsed, 'writing|*|maker');

  const wrongRole = buildScorecard([r], { now: NOW, days: 30, role: 'checker' });
  const fallbackAll = cardOf(wrongRole, 'alpha');
  assert.equal(fallbackAll.fallbackFrom, '*|*|checker');
  assert.equal(fallbackAll.bucketUsed, '*|*|*');
  assert.ok(fallbackAll.score != null);
  void bucketKeyOf;
});

test('参数校验：days/projectId/bucket/role/harnessId/includeTrials/source', () => {
  assert.equal(validateScoreQuery({ days: '30' }).ok, true);
  const badProject = validateScoreQuery({ projectId: 'bad' });
  assert.equal(badProject.ok, false);
  assert.equal(badProject.code, 'project_id_invalid');
  assert.equal(validateScoreQuery({ days: '-1' }).code, 'score_days_invalid');
  assert.equal(validateScoreQuery({ days: 'abc' }).code, 'score_days_invalid');
  assert.equal(validateScoreQuery({ days: '99999' }).code, 'score_days_invalid');
  assert.equal(validateScoreQuery({ bucket: 'a|b|c|d' }).code, 'score_bucket_invalid');
  assert.equal(validateScoreQuery({ role: 'hacker' }).code, 'score_role_invalid');
  assert.equal(validateScoreQuery({ harnessId: '../x' }).code, 'score_harness_invalid');
  assert.equal(validateScoreQuery({ includeTrials: 'maybe' }).code, 'score_include_trials_invalid');
  assert.equal(validateScoreQuery({ source: 'magic' }).code, 'score_source_invalid');
  assert.equal(
    validateScoreQuery({ projectId: 'prj_ab12cd34', source: 'aggregate' }).code,
    'score_aggregate_project_unsupported',
  );
  const selection = parseSelection({ bucket: 'coding|lead|maker' });
  assert.equal(selection.ok, true);
  assert.deepEqual(selection.selection, { taskType: 'coding', mode: 'lead', role: 'maker' });
});

test('版本漂移：版本串含空格/括号时同版本不折扣，换版本才 0.3', () => {
  const version = 'codex-cli 0.167.0-alpha.3.2';
  const baseRun = run({
    id: 'run_ver00001',
    mode: 'broadcast',
    graph: { tasks: [task({ requires: ['coding'] })] },
    steps: [],
  });
  const same = buildScorecard([baseRun], {
    now: NOW,
    days: 30,
    capabilityProfiles: { alpha: { version, entries: {} } },
  });
  const sameCard = cardOf(same, 'alpha');
  assert.equal(sameCard.dims.reliability.nEff, 1);
  assert.equal(same.exclusions.versionDiscounted, 0);
  assert.equal(sameCard.coverageNotes.includes('版本已变，历史折扣'), false);

  const oldRun = run({
    id: 'run_ver00002',
    mode: 'broadcast',
    harnessVersions: { alpha: 'old 1.0 (beta)' },
    graph: { tasks: [task({ requires: ['coding'] })] },
    steps: [],
  });
  const stale = buildScorecard([oldRun], {
    now: NOW,
    days: 30,
    capabilityProfiles: { alpha: { version, entries: {} } },
  });
  const staleCard = cardOf(stale, 'alpha');
  assert.ok(Math.abs(staleCard.dims.reliability.nEff - 0.3) < 1e-6);
  assert.equal(stale.exclusions.versionDiscounted > 0, true);
  assert.equal(staleCard.coverageNotes.includes('版本已变，历史折扣'), true);
});

test('无任务图模式：外部额度/鉴权/网络失败不计入可靠性失败；新运行不误标 legacy；重试不双计稳定性', () => {
  for (const kind of ['rate_limit', 'network', 'auth', 'billing', 'not_ready']) {
    const r = run({
      id: `run_env${kind.replace(/[^a-z]/g, '').slice(0, 6)}01`,
      mode: 'broadcast',
      graph: { tasks: [] },
      steps: [
        step({
          id: 'stp_1',
          taskId: '',
          state: 'FAILED',
          output: '',
          reason: kind,
          failure: { kind, retryable: false },
        }),
      ],
    });
    const scores = buildScorecard([r], { now: NOW, days: 30, harnessId: 'alpha' });
    const card = cardOf(scores, 'alpha');
    assert.equal(card.dims.reliability.score, null, kind);
    assert.equal(card.dims.stability.score, null, kind);
    assert.equal(scores.exclusions.envEvents, 1, kind);
    assert.equal(scores.exclusions.legacy, 0, `${kind} 新运行不应标 legacy`);
  }

  const modernBroadcast = run({
    id: 'run_modern001',
    mode: 'broadcast',
    graph: { tasks: [] },
    steps: [step({ id: 'stp_ok', taskId: '', state: 'COMPLETED', output: '完成' })],
    outcome: 'ok',
  });
  const modern = buildScorecard([modernBroadcast], { now: NOW, days: 30 });
  assert.equal(modern.exclusions.legacy, 0);
  assert.equal(
    modern.notes.some((note) => note.includes('旧记录')),
    false,
  );

  const retryFail = run({
    id: 'run_retry0001',
    mode: 'broadcast',
    graph: {
      tasks: [
        task({
          status: 'FAILED',
          reviews: [],
          history: [{ attempt: 1, harnessId: 'alpha', kind: 'empty_output', retryable: true }],
        }),
      ],
    },
    steps: [
      step({
        id: 'stp_retry',
        state: 'FAILED',
        output: '',
        reason: 'empty_output',
        failure: { kind: 'empty_output', retryable: true },
      }),
    ],
  });
  const retryScores = buildScorecard([retryFail], { now: NOW, days: 30 });
  const retryCard = cardOf(retryScores, 'alpha');
  assert.equal(retryCard.dims.stability.n, 1, '一次失败步骤只计一个稳定性样本');
  assert.ok(Math.abs(retryCard.dims.stability.score - 0.4) < 1e-6);
});

test('任务类型桶键：ASCII 标识符保留可读，自由文本（含中文短语）只存稳定短哈希', () => {
  const runWithType = (taskType) =>
    run({
      mode: 'broadcast',
      graph: {
        tasks: [task({ taskType, requires: [], status: 'COMPLETED' })],
      },
      steps: [],
    });
  const plain = buildScorecard([runWithType('coding')], { now: NOW, days: 30 });
  assert.equal(plain.buckets[0].taskType, 'coding');
  const dotted = buildScorecard([runWithType('data.science')], { now: NOW, days: 30 });
  assert.equal(dotted.buckets[0].taskType, 'data.science');
  assert.equal(cardOf(dotted, 'alpha').dims.reliability.score != null, true);
  const free = buildScorecard([runWithType('把秘密任务描述写进类型')], { now: NOW, days: 30 });
  assert.equal(free.buckets[0].taskType.startsWith('t_'), true);
  assert.equal(free.buckets[0].taskType.length, 14);
  assert.equal(JSON.stringify(free).includes('秘密任务描述'), false);
});
