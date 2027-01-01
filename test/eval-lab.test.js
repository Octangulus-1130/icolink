import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EVAL_CATEGORIES,
  EVAL_LIMITS,
  EVAL_POLICY_VERSION,
  EVAL_TASK_SET_VERSION,
  REVIEW_EXPECTATIONS,
  buildEvalReport,
  canonicalStringify,
  getEvalTaskSet,
  listEvalTasks,
  normalizeTaskSet,
  renderEvalReportText,
} from '../src/eval-lab/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const FIXTURE = path.join(ROOT, 'docs', 'evals', 'example-fixture.json');
const EXAMPLE_REPORT = path.join(ROOT, 'docs', 'evals', 'example-report.json');
const TASK_ID = 'code-review-null-guard';
const SECRET = 'sk-eval-secret-1234567890abcdefXYZ';
const PRIVATE_PATH = 'C:\\Users\\alice\\private\\notes.txt';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-eval-lab-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, ICOLINK_HOME: dir, CONDUCTOR_HOME: dir },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function result(overrides = {}) {
  return {
    taskId: TASK_ID,
    mode: 'single_model',
    harness: 'alpha',
    routing: 'baseline',
    state: 'COMPLETED',
    outcome: 'ok',
    durationMs: 1000,
    quality: { verdict: 'ok' },
    reviews: [{ status: 'PASS', independenceOk: true }],
    findings: { fixed: 2, open: 1, reopened: 0, acceptedRisk: 0, waived: 0, missed: 1 },
    citations: { required: 4, provided: 4, supported: 3 },
    usage: {
      tokens: { value: 100, source: 'measured' },
      cost: { value: 0.01, source: 'measured' },
    },
    budget: { status: 'within' },
    finalVerdict: 'accept',
    ...overrides,
  };
}

function dataset(results, extra = {}) {
  return {
    schema: 1,
    synthetic: true,
    taskSetVersion: EVAL_TASK_SET_VERSION,
    results,
    ...extra,
  };
}

test('4C 任务集：6–8 个合成任务覆盖六类能力，元数据和边界齐全', () => {
  const set = getEvalTaskSet();
  assert.equal(set.taskSetVersion, EVAL_TASK_SET_VERSION);
  assert.ok(set.tasks.length >= 6 && set.tasks.length <= EVAL_LIMITS.maxTasks);
  const categories = new Set(set.tasks.map((task) => task.category));
  for (const category of EVAL_CATEGORIES) assert.ok(categories.has(category), `缺少类别 ${category}`);
  const ids = new Set();
  for (const task of set.tasks) {
    assert.match(task.id, /^[a-z0-9][a-z0-9-]{2,40}$/);
    assert.equal(ids.has(task.id), false, `任务 id 重复：${task.id}`);
    ids.add(task.id);
    assert.ok(task.title.length > 0 && task.title.length <= EVAL_LIMITS.maxTitle);
    assert.ok(task.prompt.length > 0 && task.prompt.length <= EVAL_LIMITS.maxPrompt);
    assert.ok(task.deliverable.length > 0 && task.deliverable.length <= EVAL_LIMITS.maxDeliverable);
    assert.ok(Array.isArray(task.rubric) && task.rubric.length >= 1);
    assert.ok(task.rubric.length <= EVAL_LIMITS.maxRubricItems);
    for (const item of task.rubric) {
      assert.ok(item.id && item.criterion);
      assert.ok(['rule', 'human', 'auto'].includes(item.method));
      assert.ok(Number.isFinite(item.weight) && item.weight > 0);
    }
    assert.ok(Array.isArray(task.requiredCapabilities) && task.requiredCapabilities.length > 0);
    assert.ok(REVIEW_EXPECTATIONS.includes(task.reviewExpectation));
  }
  const text = JSON.stringify(set);
  assert.equal(text.includes('sk-'), false);
  assert.equal(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(text), false);
  assert.equal(normalizeTaskSet(set).issues.length, 0);
  const listed = listEvalTasks();
  assert.equal(listed.taskSetVersion, EVAL_TASK_SET_VERSION);
  assert.equal(listed.policyVersion, EVAL_POLICY_VERSION);
  assert.equal(listed.tasks.length, set.tasks.length);
  assert.ok(listed.categories.every((row) => row.count > 0));
});

test('4C 任务集校验：非法/重复/缺字段/超界任务跳过并统计，不抛错', () => {
  const longTitle = '长'.repeat(500);
  const normalized = normalizeTaskSet({
    taskSetVersion: 'bad version!',
    tasks: [
      null,
      {},
      {
        id: 'ok-task',
        title: longTitle,
        category: 'code_review_bugfix',
        prompt: 'p'.repeat(EVAL_LIMITS.maxPrompt + 50),
        deliverable: 'd',
        rubric: [{ id: 'r1', criterion: 'c', method: 'rule', weight: 1 }],
        requiredCapabilities: ['code-review'],
        reviewExpectation: 'required_independent',
      },
      {
        id: 'ok-task',
        title: '重复任务',
        category: 'code_review_bugfix',
        prompt: 'p',
        deliverable: 'd',
        rubric: [{ id: 'r1', criterion: 'c', method: 'rule', weight: 1 }],
        requiredCapabilities: ['code-review'],
        reviewExpectation: 'required_independent',
      },
      {
        id: 'bad-cat-task',
        title: '类别非法',
        category: 'not_a_category',
        prompt: 'p',
        deliverable: 'd',
        rubric: [{ id: 'r1', criterion: 'c', method: 'rule', weight: 1 }],
        requiredCapabilities: ['x'],
        reviewExpectation: 'required_independent',
      },
      {
        id: 'no-rubric-task',
        title: '缺少标准',
        category: 'independent_review',
        prompt: 'p',
        deliverable: 'd',
        rubric: [],
        requiredCapabilities: ['x'],
        reviewExpectation: 'required_independent',
      },
    ],
  });
  assert.equal(normalized.taskSetVersion, 'unknown');
  assert.equal(normalized.tasks.length, 1);
  assert.equal(normalized.tasks[0].id, 'ok-task');
  assert.ok(normalized.tasks[0].title.length <= EVAL_LIMITS.maxTitle);
  assert.ok(normalized.tasks[0].prompt.length <= EVAL_LIMITS.maxPrompt);
  assert.ok(normalized.skipped >= 4);
  const codes = new Map(normalized.issues.map((item) => [item.code, item.count]));
  for (const code of [
    'invalid_task_set_version',
    'invalid_task',
    'invalid_task_category',
    'duplicate_task_id',
    'missing_rubric',
  ]) {
    assert.ok(codes.get(code) >= 1, `缺少校验计数 ${code}`);
  }
});

test('4C 指标：成功率/耗时/质量/独立复核/finding/引用/预算/费用三态聚合准确', () => {
  const results = [
    result(),
    result({
      durationMs: 2000,
      quality: { verdict: 'attention' },
      reviews: [{ status: 'PASS', independenceOk: false }],
      findings: { fixed: 1, open: 0, reopened: 1, acceptedRisk: 0, waived: 0, missed: 0 },
      citations: { required: 2, provided: 1, supported: 1 },
      usage: {
        tokens: { value: 50, source: 'estimated' },
        cost: { value: 0.02, source: 'estimated' },
      },
      budget: { status: 'degraded' },
      finalVerdict: 'accept_with_notes',
    }),
    result({
      state: 'FAILED',
      outcome: 'failed',
      durationMs: 3000,
      quality: { verdict: 'defective' },
      reviews: [
        { status: 'PASS', independenceOk: true },
        { status: 'REQUEST_CHANGES', independenceOk: true },
      ],
      findings: undefined,
      citations: undefined,
      usage: undefined,
      budget: { status: 'exceeded' },
      finalVerdict: 'reject',
    }),
  ];
  const report = buildEvalReport({ dataset: dataset(results), now: Date.parse('2027-01-02T00:00:00Z') });
  const row = report.byTask.find((item) => item.id === TASK_ID);
  assert.ok(row);
  const summary = row.summary;
  assert.equal(summary.results, 3);
  assert.equal(summary.successCount, 2);
  assert.equal(summary.successRate, 0.6667);
  assert.equal(summary.stateCounts.COMPLETED, 2);
  assert.equal(summary.stateCounts.FAILED, 1);
  assert.equal(summary.durationMs.avg, 2000);
  assert.equal(summary.durationMs.median, 2000);
  assert.equal(summary.durationMs.max, 3000);
  assert.equal(summary.durationMs.unknownRuns, 0);
  assert.deepEqual(summary.quality, { ok: 1, attention: 1, defective: 1, unknown: 0, okRate: 0.3333 });
  assert.equal(summary.reviews.reviewed, 2);
  assert.equal(summary.reviews.passed, 1);
  assert.equal(summary.reviews.requestChanges, 1);
  assert.equal(summary.reviews.unverified, 1);
  assert.equal(summary.reviews.passRate, 0.5);
  assert.equal(summary.findings.availableRuns, 2);
  assert.equal(summary.findings.unknownRuns, 1);
  assert.equal(summary.findings.fixed, 3);
  assert.equal(summary.findings.missed, 1);
  assert.equal(summary.findings.fixedRate, 0.5);
  assert.equal(summary.citations.availableRuns, 2);
  assert.equal(summary.citations.required, 6);
  assert.equal(summary.citations.provided, 5);
  assert.equal(summary.citations.supported, 4);
  assert.equal(summary.citations.citationRate, 0.8333);
  assert.equal(summary.citations.evidenceCoverage, 0.6667);
  assert.equal(summary.tokens.known, true);
  assert.equal(summary.tokens.value, 150);
  assert.equal(summary.tokens.source, 'mixed');
  assert.equal(summary.tokens.measuredRuns, 1);
  assert.equal(summary.tokens.estimatedRuns, 1);
  assert.equal(summary.tokens.unknownRuns, 1);
  assert.equal(summary.cost.known, true);
  assert.equal(summary.cost.value, 0.03);
  assert.equal(summary.cost.source, 'mixed');
  assert.equal(summary.cost.currency, 'USD');
  assert.equal(summary.efficiency.basis, 'duration_and_cost');
  assert.equal(summary.efficiency.costIncluded, true);
  assert.equal(summary.efficiency.avgDurationMs, 2000);
  assert.equal(summary.efficiency.avgCostUsd, 0.015);
  assert.equal(summary.budget.known, 3);
  assert.equal(summary.budget.within, 1);
  assert.equal(summary.budget.degraded, 1);
  assert.equal(summary.budget.exceeded, 1);
  assert.equal(summary.budget.exceededRate, 0.3333);
  assert.equal(summary.finalVerdict.accept, 1);
  assert.equal(summary.finalVerdict.acceptWithNotes, 1);
  assert.equal(summary.finalVerdict.reject, 1);
  assert.equal(summary.finalVerdict.acceptRate, 0.6667);
  assert.equal(report.readOnly, true);
  assert.equal(report.changesApplied, false);
  assert.equal(report.modelCalls, false);
  assert.equal(report.synthetic, true);
  assert.equal(report.taskSetVersion, EVAL_TASK_SET_VERSION);
  assert.equal(report.policyVersion, EVAL_POLICY_VERSION);
});

test('4C 费用三态：未知不编 0，学校 API 费用未知且效率仅耗时；旧 measured $0 误报降级', () => {
  const school = dataset([
    result({
      harness: 'school-api',
      usage: {
        tokens: { value: 1200, source: 'measured' },
        cost: { value: null, source: 'unknown' },
      },
      durationMs: 1500,
    }),
    result({
      harness: 'school-api',
      usage: undefined,
      durationMs: 2500,
    }),
  ]);
  const report = buildEvalReport({ dataset: school, now: 1_800_000_000_000 });
  const summary = report.summary;
  assert.equal(summary.tokens.known, true);
  assert.equal(summary.tokens.value, 1200);
  assert.equal(summary.tokens.measuredRuns, 1);
  assert.equal(summary.tokens.unknownRuns, 1);
  assert.equal(summary.cost.known, false);
  assert.equal(summary.cost.value, null);
  assert.equal(summary.cost.source, 'unknown');
  assert.equal(summary.cost.measuredRuns, 0);
  assert.equal(summary.cost.unknownRuns, 2);
  assert.match(summary.cost.note, /费用未知/);
  assert.equal(summary.efficiency.basis, 'duration_only');
  assert.equal(summary.efficiency.durationOnly, true);
  assert.equal(summary.efficiency.costIncluded, false);
  assert.equal(summary.efficiency.avgCostUsd, null);
  assert.match(summary.efficiency.note, /费用未知/);

  const legacy = buildEvalReport({
    dataset: dataset([
      result({
        usage: {
          tokens: { value: 100, source: 'measured', note: 'Harness 回报的 token 用量' },
          cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
        },
      }),
    ]),
    now: 1_800_000_000_000,
  });
  assert.equal(legacy.summary.cost.known, false);
  assert.equal(legacy.summary.cost.value, null);
  assert.equal(legacy.summary.cost.legacyZeroCostRuns, 1);
  assert.ok(legacy.validation.issues.some((item) => item.code === 'legacy_zero_cost'));
  assert.equal(legacy.summary.efficiency.basis, 'duration_only');
});

test('4C 对比：样本不足明确 insufficient_data / unknown，不编增益结论；路由不可区分不编造', () => {
  const results = [
    result({ mode: 'single_model', routing: 'baseline' }),
    result({
      mode: 'single_model',
      routing: 'baseline',
      state: 'FAILED',
      outcome: 'failed',
      finalVerdict: 'revise',
    }),
    result({ mode: 'consensus', routing: 'scored', harness: 'multi' }),
  ];
  const report = buildEvalReport({ dataset: dataset(results), now: 1_800_000_000_000 });
  const consensus = report.comparisons.consensusVsSingle;
  assert.equal(consensus.status, 'insufficient_data');
  assert.equal(consensus.reason, 'min_samples_not_met');
  assert.equal(consensus.deltas, null);
  assert.equal(consensus.unknown, true);
  const consensusAdvice = report.recommendations.find((item) => item.comparison === 'consensusVsSingle');
  assert.equal(consensusAdvice.direction, 'unknown');
  assert.equal(consensusAdvice.reason, 'min_samples_not_met');
  assert.equal(consensusAdvice.quantified, null);

  const noRouting = buildEvalReport({
    dataset: dataset([result({ mode: 'single_model', routing: undefined })]),
    now: 1_800_000_000_000,
  });
  assert.equal(noRouting.comparisons.scoringRoutingVsBaseline.status, 'insufficient_data');
  assert.equal(noRouting.comparisons.scoringRoutingVsBaseline.reason, 'no_data');
  assert.equal(noRouting.comparisons.scoringRoutingVsBaseline.deltas, null);
  const routingAdvice = noRouting.recommendations.find(
    (item) => item.comparison === 'scoringRoutingVsBaseline',
  );
  assert.equal(routingAdvice.direction, 'unknown');
});

test('4C 对比：样本足够时共识 vs 单模型 / 评分路由 vs 基线给出量化差值与增益/收缩方向', () => {
  const baseline = [
    result({ mode: 'single_model', routing: 'baseline', durationMs: 3000, harness: 'alpha' }),
    result({
      mode: 'single_model',
      routing: 'baseline',
      state: 'FAILED',
      outcome: 'failed',
      durationMs: 3200,
      harness: 'beta',
      finalVerdict: 'revise',
    }),
    result({
      mode: 'single_model',
      routing: 'baseline',
      state: 'FAILED',
      outcome: 'failed',
      durationMs: 3400,
      harness: 'beta',
      finalVerdict: 'reject',
    }),
  ];
  const consensus = [
    result({ mode: 'consensus', routing: 'scored', harness: 'multi', durationMs: 1500 }),
    result({ mode: 'consensus', routing: 'scored', harness: 'multi', durationMs: 1700 }),
    result({ mode: 'consensus', routing: 'scored', harness: 'multi', durationMs: 1600 }),
  ];
  const report = buildEvalReport({
    dataset: dataset([...baseline, ...consensus]),
    now: 1_800_000_000_000,
  });
  const cmp = report.comparisons.consensusVsSingle;
  assert.equal(cmp.status, 'sufficient');
  assert.equal(cmp.available, true);
  assert.equal(cmp.arms.baseline.records, 3);
  assert.equal(cmp.arms.treatment.records, 3);
  assert.equal(cmp.deltas.successRate, 0.6667);
  assert.equal(cmp.deltas.avgDurationMs, -1600);
  assert.equal(cmp.deltas.reviewPassRate, 0);
  const advice = report.recommendations.find((item) => item.comparison === 'consensusVsSingle');
  assert.equal(advice.direction, 'gain');
  assert.equal(advice.code, 'consensus_gain');
  assert.equal(advice.metric, 'successRate');
  assert.equal(advice.delta, 0.6667);
  assert.equal(advice.quantified.delta, 0.6667);

  const routing = report.comparisons.scoringRoutingVsBaseline;
  assert.equal(routing.status, 'sufficient');
  assert.equal(routing.deltas.successRate, 0.6667);
  const routingAdvice = report.recommendations.find((item) => item.comparison === 'scoringRoutingVsBaseline');
  assert.equal(routingAdvice.direction, 'gain');
  assert.equal(routingAdvice.code, 'scoring_routing_gain');

  const shrink = buildEvalReport({
    dataset: dataset([
      result({ mode: 'single_model', routing: 'baseline' }),
      result({ mode: 'single_model', routing: 'baseline' }),
      result({ mode: 'single_model', routing: 'baseline' }),
      result({ mode: 'consensus', routing: 'scored', state: 'FAILED', outcome: 'failed' }),
      result({ mode: 'consensus', routing: 'scored', state: 'FAILED', outcome: 'failed' }),
      result({ mode: 'consensus', routing: 'scored', state: 'FAILED', outcome: 'failed' }),
    ]),
    now: 1_800_000_000_000,
  });
  const shrinkAdvice = shrink.recommendations.find((item) => item.comparison === 'consensusVsSingle');
  assert.equal(shrinkAdvice.direction, 'shrink');
  assert.equal(shrinkAdvice.code, 'consensus_shrink_signal');
  assert.equal(shrinkAdvice.delta, -1);
});

test('4C 确定性：同输入同哈希，顺序/忽略字段不影响；生成时间变化不改变结果哈希', () => {
  const fixture = dataset([
    result({ extraPrompt: 'ignored', prompt: SECRET, output: '正文不该输出', cwd: PRIVATE_PATH }),
    result({
      mode: 'consensus',
      harness: 'multi',
      routing: 'scored',
      raw: { nested: SECRET },
      path: PRIVATE_PATH,
    }),
  ]);
  const reportA = buildEvalReport({ dataset: fixture, now: 1_800_000_000_000 });
  const reportB = buildEvalReport({
    dataset: { ...fixture, results: [...fixture.results].reverse() },
    now: 1_800_000_001_000,
  });
  assert.equal(reportA.inputDigest, reportB.inputDigest);
  assert.equal(reportA.contentHash, reportB.contentHash);
  assert.match(reportA.contentHash, /^[a-f0-9]{64}$/);
  assert.match(reportA.inputDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(reportA.generatedAt, reportB.generatedAt);
  assert.equal(reportA.generatedAt, new Date(1_800_000_000_000).toISOString());

  const text = JSON.stringify(reportA);
  for (const needle of [SECRET, PRIVATE_PATH, '正文不该输出', 'ignored']) {
    assert.equal(text.includes(needle), false, `报告不应包含 ${needle}`);
  }
  assert.equal(text.includes('"prompt"'), false);
  assert.equal(text.includes('"output"'), false);
  assert.equal(text.includes('"cwd"'), false);
  assert.equal(text.includes('"raw"'), false);

  const changed = buildEvalReport({
    dataset: { ...fixture, synthetic: false },
    now: 1_800_000_000_000,
  });
  assert.equal(changed.synthetic, false);
  assert.notEqual(changed.contentHash, reportA.contentHash);
  assert.equal(canonicalStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test('4C 坏/旧数据兼容：非法记录与缺字段不抛错，跳过/未知计数有界，不泄露秘密与路径', () => {
  const results = [
    null,
    42,
    {},
    { taskId: 'unknown-task' },
    {
      taskId: TASK_ID,
      harness: { id: SECRET },
      mode: 'weird-mode',
      routing: 'mystery',
      state: 'BROKEN',
      outcome: SECRET,
      durationMs: EVAL_LIMITS.maxDurationMs + 1,
      quality: { verdict: 'amazing' },
      reviews: [{ status: 'WHATEVER', independenceOk: true }, null],
      findings: { fixed: -3, missed: 99_999 },
      citations: { required: 2, provided: 5, supported: 4 },
      usage: {
        tokens: { value: 9_999_999_999_999, source: 'measured' },
        cost: { value: -1, source: 'measured' },
      },
      budget: { status: 'nonsense' },
      finalVerdict: 'maybe',
      prompt: SECRET,
      output: '秘密正文',
      cwd: PRIVATE_PATH,
    },
    {
      taskId: TASK_ID,
      harness: 'beta',
    },
  ];
  const report = buildEvalReport({ dataset: { results }, now: 1_800_000_000_000 });
  assert.equal(report.synthetic, false);
  assert.equal(report.validation.recordsTotal, results.length);
  assert.equal(report.validation.recordsAccepted, 2);
  assert.equal(report.validation.recordsSkipped, 4);
  const skipped = new Map(report.validation.skippedCodes.map((item) => [item.code, item.count]));
  assert.equal(skipped.get('invalid_record'), 2);
  assert.equal(skipped.get('missing_task_id'), 1);
  assert.equal(skipped.get('unknown_task'), 1);
  const issues = new Map(report.validation.issues.map((item) => [item.code, item.count]));
  for (const code of [
    'invalid_harness',
    'invalid_mode',
    'invalid_routing',
    'invalid_state',
    'invalid_outcome',
    'duration_out_of_range',
    'invalid_quality',
    'invalid_review_status',
    'invalid_findings',
    'citations_inconsistent',
    'tokens_out_of_range',
    'invalid_cost',
    'invalid_budget',
    'invalid_final_verdict',
  ]) {
    assert.ok(issues.get(code) >= 1, `缺少校验计数 ${code}`);
  }
  const text = JSON.stringify(report);
  for (const needle of [SECRET, PRIVATE_PATH, '秘密正文']) {
    assert.equal(text.includes(needle), false, `报告不应包含 ${needle}`);
  }
  assert.equal(/NaN|Infinity/.test(text), false);
  assert.equal(report.summary.results, 2);
  assert.equal(report.summary.cost.known, false);
  assert.equal(report.summary.cost.value, null);
  assert.equal(report.summary.tokens.known, false);
  assert.equal(report.summary.tokens.value, null);
  assert.equal(report.summary.citations.required, 2);
  assert.equal(report.summary.citations.provided, 2);
  assert.equal(report.summary.citations.supported, 2);
  assert.equal(report.summary.findings.fixed, 0);
  assert.equal(report.summary.findings.missed, 1000);

  const huge = dataset(
    Array.from({ length: EVAL_LIMITS.maxResults + 2 }, () => ({
      taskId: TASK_ID,
      mode: 'single_model',
      harness: 'alpha',
      state: 'COMPLETED',
      outcome: 'ok',
    })),
  );
  const capped = buildEvalReport({ dataset: huge, now: 1_800_000_000_000 });
  assert.equal(capped.validation.recordsAccepted, EVAL_LIMITS.maxResults);
  assert.equal(capped.validation.skippedCodes.find((item) => item.code === 'result_limit_exceeded').count, 2);
  assert.equal(capped.validation.truncated, true);
});

test('4C 人类摘要：有界、含关键口径（含 synthetic 与未知/样本不足），不失真', () => {
  const report = buildEvalReport({
    dataset: dataset([
      result({
        usage: {
          tokens: { value: 100, source: 'measured' },
          cost: { value: null, source: 'unknown' },
        },
      }),
    ]),
    now: 1_800_000_000_000,
  });
  const text = renderEvalReportText(report);
  assert.equal(typeof text, 'string');
  assert.ok(text.length <= 20_000);
  assert.match(text, /评测实验室|任务集/);
  assert.match(text, /合成|synthetic/);
  assert.match(text, /成功率/);
  assert.match(text, /费用未知/);
  assert.match(text, /insufficient_data|样本不足/);
  assert.equal(text.includes(SECRET), false);
});

test('4C 示例 fixture 与报告：明确 synthetic 标记，可复现同哈希且无敏感信息', () => {
  assert.ok(fs.existsSync(FIXTURE), '缺少 docs/evals/example-fixture.json');
  assert.ok(fs.existsSync(EXAMPLE_REPORT), '缺少 docs/evals/example-report.json');
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const expected = JSON.parse(fs.readFileSync(EXAMPLE_REPORT, 'utf8'));
  assert.equal(fixture.synthetic, true);
  assert.equal(expected.synthetic, true);
  assert.equal(expected.readOnly, true);
  assert.equal(expected.changesApplied, false);
  assert.equal(expected.modelCalls, false);
  assert.equal(expected.taskSetVersion, EVAL_TASK_SET_VERSION);
  assert.equal(expected.policyVersion, EVAL_POLICY_VERSION);
  assert.ok(fixture.results.length >= 6 && fixture.results.length <= EVAL_LIMITS.maxResults);
  const built = buildEvalReport({
    dataset: fixture,
    now: Date.parse('2027-01-02T00:00:00.000Z'),
  });
  assert.equal(built.contentHash, expected.contentHash);
  assert.equal(built.inputDigest, expected.inputDigest);
  assert.equal(built.synthetic, true);
  assert.equal(built.comparisons.consensusVsSingle.status, 'sufficient');
  assert.equal(built.comparisons.scoringRoutingVsBaseline.status, 'sufficient');
  assert.ok(built.byHarness.some((row) => row.id === 'school-api' && row.summary.cost.known === false));
  const rawFixtureText = fs.readFileSync(FIXTURE, 'utf8');
  assert.equal(rawFixtureText.includes('sk-'), false);
  assert.equal(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(rawFixtureText), false);
  assert.equal(rawFixtureText.includes('"prompt"'), false);
});

test('4C 离线边界：eval-lab 与 CLI 不引用 core/runner/网络/子进程，测试不触真实调用', () => {
  const files = [
    'src/eval-lab/tasks.js',
    'src/eval-lab/hash.js',
    'src/eval-lab/validate.js',
    'src/eval-lab/metrics.js',
    'src/eval-lab/compare.js',
    'src/eval-lab/report.js',
    'src/eval-lab/summary.js',
    'src/eval-lab/index.js',
    'bin/commands/eval.js',
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const forbidden of [
      "from '../core.js'",
      "from '../../src/core.js'",
      'orchestrator',
      'child_process',
      'node:http',
      'node:https',
      'node:net',
      'fetch(',
    ]) {
      assert.equal(source.includes(forbidden), false, `${file} 不应包含 ${forbidden}`);
    }
  }
  const evalCommand = fs.readFileSync(path.join(ROOT, 'bin/commands/eval.js'), 'utf8');
  assert.equal(evalCommand.includes('createCore'), false);
  assert.match(evalCommand, /不启动 Harness/);
  const report = buildEvalReport({
    dataset: dataset([result()]),
    now: 1_800_000_000_000,
  });
  assert.equal(report.modelCalls, false);
  assert.equal(report.readOnly, true);
});

test('4C CLI：eval list/report --json 纯 JSON、错误走 stderr、不写数据目录/不取写租约', (t) => {
  const dir = tempDir(t);
  const listed = runCli(dir, ['eval', 'list', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stderr, '');
  const listJson = JSON.parse(listed.stdout);
  assert.equal(listJson.taskSetVersion, EVAL_TASK_SET_VERSION);
  assert.equal(listJson.policyVersion, EVAL_POLICY_VERSION);
  assert.ok(listJson.tasks.length >= 6);
  assert.equal(fs.readdirSync(dir).length, 0, 'eval list 不应写数据目录');

  const reportRun = runCli(dir, ['eval', 'report', '--input', FIXTURE, '--json']);
  assert.equal(reportRun.status, 0, reportRun.stderr);
  assert.equal(reportRun.stderr, '');
  const report = JSON.parse(reportRun.stdout);
  const expected = JSON.parse(fs.readFileSync(EXAMPLE_REPORT, 'utf8'));
  assert.equal(report.contentHash, expected.contentHash);
  assert.equal(report.inputDigest, expected.inputDigest);
  assert.equal(report.synthetic, true);
  assert.equal(report.readOnly, true);
  assert.equal(fs.readdirSync(dir).length, 0, 'eval report 不应写数据目录或取写租约');

  const human = runCli(dir, ['eval', 'report', '--input', FIXTURE]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /评测实验室|任务集/);
  assert.match(human.stdout, /成功率/);
  assert.equal(fs.readdirSync(dir).length, 0);

  const missing = runCli(dir, ['eval', 'report', '--json']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout.trim(), '');
  assert.match(missing.stderr, /--input/);

  const notFound = runCli(dir, ['eval', 'report', '--input', path.join(dir, 'nope.json'), '--json']);
  assert.equal(notFound.status, 1);
  assert.equal(notFound.stdout.trim(), '');
  assert.ok(notFound.stderr.trim().length > 0);

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{not json', 'utf8');
  const badJson = runCli(dir, ['eval', 'report', '--input', badFile, '--json']);
  assert.equal(badJson.status, 1);
  assert.equal(badJson.stdout.trim(), '');
  assert.match(badJson.stderr, /JSON/);
  fs.rmSync(badFile, { force: true });

  const unknown = runCli(dir, ['eval', 'bogus']);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout.trim(), '');

  const help = runCli(dir, ['eval', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /eval list/);
  assert.match(help.stdout, /eval report/);
  assert.match(help.stdout, /不调用模型|不启动 Harness/);

  const cliHelp = runCli(dir, ['help']);
  assert.equal(cliHelp.status, 0, cliHelp.stderr);
  assert.match(cliHelp.stdout, /icolink eval list/);
});
