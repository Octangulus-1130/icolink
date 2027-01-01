import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizeTaskGraph, sanitizeStoredRun } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';
import { MAX_TASK_HISTORY } from '../src/store/task-history.js';
import { normalizeStepUsage } from '../src/usage-normalize.js';
import { finishStep } from '../src/orchestrator/step-finish.js';
import { Store } from '../src/store.js';
import { ConfigStore } from '../src/config.js';
import { Orchestrator, assignmentScoresFor } from '../src/orchestrator.js';
import { ScoreLedger } from '../src/harness-score/ledger.js';
import { createTaskReviewer, createQualityReviewer } from '../src/orchestrator/lead-review.js';
import { participantCount } from '../public/run-views.js';

function tmpDir(t, prefix = 'icolink-instr-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('task.history 有界持久化（≤8 条、脱敏截断）并同步公开快照；旧记录兼容', () => {
  const secret = 'sk-hist-secret-1234567890abcdef';
  const history = Array.from({ length: 12 }, (_, i) => ({
    attempt: i + 1,
    revision: i,
    harnessId: `worker${i}`,
    error: `错误 ${i} ${'长'.repeat(300)} ${secret}`,
    kind: 'timeout',
    retryable: true,
    reason: 'timeout',
    at: '2026-12-27T10:00:00.000Z',
  }));
  const graph = sanitizeTaskGraph({
    tasks: [
      { id: 't1', status: 'FAILED', title: '标题', history, taskType: 'coding' },
      { id: 't2', status: 'COMPLETED' },
    ],
  });
  assert.equal(graph.tasks[0].history.length, MAX_TASK_HISTORY);
  assert.equal(graph.tasks[0].history[0].attempt, 5, '保留最近 8 条');
  for (const entry of graph.tasks[0].history) {
    assert.ok(entry.error.length <= 120);
    assert.equal(entry.error.includes(secret), false);
    assert.deepEqual(Object.keys(entry).sort(), [
      'at',
      'attempt',
      'error',
      'harnessId',
      'kind',
      'reason',
      'retryable',
      'revision',
    ]);
  }
  assert.equal(graph.tasks[0].taskType, 'coding');
  assert.deepEqual(graph.tasks[1].history, []);

  const pub = publicRun({ id: 'run_hist0001', graph, steps: [], mode: 'lead', state: 'COMPLETED' });
  assert.equal(pub.graph.tasks[0].history.length, MAX_TASK_HISTORY);
  assert.equal(pub.graph.tasks[0].taskType, 'coding');
  assert.equal(pub.graph.tasks[1].history.length, 0);
  assert.equal(JSON.stringify(pub).includes(secret), false);
  const legacy = publicRun({
    id: 'run_legacy01',
    graph: { tasks: [{ id: 'old', status: 'COMPLETED' }] },
    steps: [],
  });
  assert.deepEqual(legacy.graph.tasks[0].history, []);
});

test('步骤级 usage 三态：normalize、updateStep、落盘清洗与公开快照', (t) => {
  assert.deepEqual(normalizeStepUsage({ tokens: 12, costUsd: 0.0123, source: 'measured' }), {
    tokens: 12,
    costUsd: 0.0123,
    tokensSource: 'measured',
    costSource: 'measured',
  });
  assert.deepEqual(normalizeStepUsage({ tokens: null, costUsd: null, source: 'unknown' }), {
    tokens: null,
    costUsd: null,
    tokensSource: 'unknown',
    costSource: 'unknown',
  });
  const est = normalizeStepUsage({ tokens: 50, costUsd: 0.5, source: 'measured', costSource: 'estimated' });
  assert.equal(est.costSource, 'estimated');
  const bogus = normalizeStepUsage({ tokens: 'abc', costUsd: -1, source: 'measured' });
  assert.equal(bogus.tokens, null);
  assert.equal(bogus.costUsd, null);
  assert.equal(bogus.tokensSource, 'unknown');
  assert.equal(bogus.costSource, 'unknown');
  const huge = normalizeStepUsage({ tokens: 1e15, costUsd: 1e9, source: 'measured', costSource: 'measured' });
  assert.equal(huge.tokens, null);
  assert.equal(huge.costUsd, null);
  assert.equal(huge.tokensSource, 'unknown');
  assert.equal(huge.costSource, 'unknown');

  const dir = tmpDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '测试 usage',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['alpha'],
  });
  const step = store.addStep(run.id, { harnessId: 'alpha', name: '甲', role: 'maker' });
  store.updateStep(run.id, step.id, {
    state: 'COMPLETED',
    output: 'ok',
    durationMs: 50,
    usage: { tokens: 123, costUsd: 0.045, tokensSource: 'measured', costSource: 'estimated' },
  });
  const updated = store.get(run.id).steps.find((item) => item.id === step.id);
  assert.deepEqual(updated.usage, {
    tokens: 123,
    costUsd: 0.045,
    tokensSource: 'measured',
    costSource: 'estimated',
  });
  const sanitized = sanitizeStoredRun(JSON.parse(JSON.stringify(store.get(run.id))));
  assert.deepEqual(sanitized.steps[0].usage, updated.usage);
  const pub = publicRun(sanitized);
  assert.deepEqual(pub.steps[0].usage, updated.usage);
  // 旧步骤没有 usage 时不凭空补字段
  const oldStepPub = publicRun({
    id: 'run_oldstep01',
    steps: [{ id: 'stp_old', harnessId: 'alpha', state: 'COMPLETED' }],
  });
  assert.equal(Object.hasOwn(oldStepPub.steps[0], 'usage'), false);
});

test('finishStep 把 Harness 回报的用量写入步骤（不编造，预算逻辑不变）', (t) => {
  const dir = tmpDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '测试 finishStep usage',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['alpha'],
  });
  const step = store.addStep(run.id, { harnessId: 'alpha', name: '甲', role: 'maker' });
  const result = {
    state: 'COMPLETED',
    reason: 'ok',
    output: '完成',
    exitCode: 0,
    durationMs: 10,
    error: '',
    usage: { tokens: 42, costUsd: 0.03, source: 'measured', costSource: 'measured' },
  };
  finishStep({
    runId: run.id,
    step,
    harness: { id: 'alpha', name: '甲' },
    taskId: '',
    label: '',
    result,
    stderrText: '',
    store,
    board: null,
    budget: null,
    collectKnowledge: () => {},
    syncBudget: () => {},
    stopForBudget: () => {},
  });
  const stored = store.get(run.id).steps.find((item) => item.id === step.id);
  assert.deepEqual(stored.usage, {
    tokens: 42,
    costUsd: 0.03,
    tokensSource: 'measured',
    costSource: 'measured',
  });

  const noUsageStep = store.addStep(run.id, { harnessId: 'alpha', name: '甲', role: 'maker' });
  finishStep({
    runId: run.id,
    step: noUsageStep,
    harness: { id: 'alpha', name: '甲' },
    taskId: '',
    label: '',
    result: { ...result, usage: undefined },
    stderrText: '',
    store,
    board: null,
    budget: null,
    collectKnowledge: () => {},
    syncBudget: () => {},
    stopForBudget: () => {},
  });
  const storedNo = store.get(run.id).steps.find((item) => item.id === noUsageStep.id);
  assert.deepEqual(storedNo.usage, {
    tokens: null,
    costUsd: null,
    tokensSource: 'unknown',
    costSource: 'unknown',
  });
});

test('角色标签：复核 checker、质量评审 verifier、汇总 synthesizer；读取兼容旧角色', async (t) => {
  const reviewRoles = [];
  const reviewer = createTaskReviewer({
    roster: [
      { id: 'r1', name: '复核者' },
      { id: 'w1', name: '执行者' },
    ],
    runStep: async (_harness, options) => {
      reviewRoles.push(options.role);
      return {
        state: 'COMPLETED',
        output: JSON.stringify({ status: 'PASS', issues: [], criteria: [], summary: '' }),
      };
    },
  });
  await reviewer(
    { id: 't1', title: '任务', reviewer: 'r1', reviewPolicy: { independence: 'different-harness' } },
    { executorId: 'w1', output: '结果', artifacts: [] },
  );
  assert.equal(reviewRoles[0], 'checker');

  const qualityRoles = [];
  const qualityReviewer = createQualityReviewer({
    roster: [{ id: 'q1', name: '评审' }],
    runStep: async (_harness, options) => {
      qualityRoles.push(options.role);
      return { state: 'COMPLETED', output: JSON.stringify({ score: 5, verdict: 'ok' }) };
    },
  });
  await qualityReviewer('总结');
  assert.equal(qualityRoles[0], 'verifier');

  const dir = tmpDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '汇总角色', mode: 'broadcast', cwd: dir, harnessIds: ['alpha'] });
  const synthesis = store.setSynthesis(run.id, { harnessId: 'alpha', name: '甲', monogram: '甲' });
  assert.equal(synthesis.role, 'synthesizer');
  assert.equal(publicRun(store.get(run.id)).synthesis.role, 'synthesizer');
  // 汇总角色在参与者统计里仍被识别为汇总（兼容旧 synthesis），不计入执行者人数
  assert.equal(participantCount(null, [{ harnessId: 'a', name: 'A', role: 'synthesizer' }]), 1);
  assert.equal(
    participantCount(null, [
      { harnessId: 'a', name: 'A', role: 'synthesizer' },
      { harnessId: 'b', name: 'B', role: 'maker' },
    ]),
    1,
  );
  // 旧记录 member/worker 仍可读取
  const old = sanitizeStoredRun({
    id: 'run_oldrole01',
    state: 'COMPLETED',
    steps: [{ id: 'stp_1', harnessId: 'alpha', role: 'worker', state: 'COMPLETED' }],
  });
  assert.equal(old.steps[0].role, 'worker');
});

test('设置 empiricalScoring 严格白名单与默认 assist（显式 off 保留、旧配置一次性迁移）', (t) => {
  const dir = tmpDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  assert.deepEqual(config.settings.empiricalScoring, {
    enabled: true,
    assignInfluence: 'assist',
    halfLifeDays: 30,
    thetaPrior: 4,
    resetAt: '',
    excludeHarnesses: [],
    explorationRate: 0,
  });
  config.updateSettings({
    empiricalScoring: {
      enabled: 'false',
      assignInfluence: 'auto',
      halfLifeDays: '10',
      thetaPrior: true,
      resetAt: 'not-date',
      excludeHarnesses: ['codex', 'codex', '../evil', 'dsh'],
      extra: 'dropped',
    },
  });
  assert.deepEqual(config.settings.empiricalScoring, {
    enabled: true,
    assignInfluence: 'assist',
    halfLifeDays: 30,
    thetaPrior: 4,
    resetAt: '',
    excludeHarnesses: ['codex', 'dsh'],
    explorationRate: 0,
  });
  config.updateSettings({
    empiricalScoring: {
      enabled: false,
      assignInfluence: 'off',
      halfLifeDays: 5,
      thetaPrior: 99,
      resetAt: '2026-12-27T00:00:00.000Z',
    },
  });
  assert.deepEqual(config.settings.empiricalScoring, {
    enabled: false,
    assignInfluence: 'off',
    halfLifeDays: 7,
    thetaPrior: 12,
    resetAt: '2026-12-27T00:00:00.000Z',
    excludeHarnesses: [],
    explorationRate: 0,
  });
  // v1 旧配置里被强制写死的 off 是旧默认值，加载时一次性迁移为 assist；
  // v2 配置里用户显式保存的 off 原样保留。
  const legacyDir = tmpDir(t, 'icolink-instr-legacy-');
  const legacyFile = path.join(legacyDir, 'config.json');
  fs.writeFileSync(
    legacyFile,
    JSON.stringify({ version: 1, settings: { empiricalScoring: { enabled: true, assignInfluence: 'off' } } }),
  );
  const legacy = new ConfigStore(legacyFile, path.join(legacyDir, 'capabilities.json'));
  assert.equal(legacy.settings.empiricalScoring.assignInfluence, 'assist');
  assert.equal(JSON.parse(fs.readFileSync(legacyFile, 'utf8')).version, 2);
  const explicitOffFile = path.join(legacyDir, 'config-off.json');
  fs.writeFileSync(
    explicitOffFile,
    JSON.stringify({ version: 2, settings: { empiricalScoring: { enabled: true, assignInfluence: 'off' } } }),
  );
  const explicitOff = new ConfigStore(explicitOffFile, path.join(legacyDir, 'capabilities.json'));
  assert.equal(explicitOff.settings.empiricalScoring.assignInfluence, 'off');
});

test('B05：assist 默认读取评分卡并按任务类别缓存，off/关闭时不读历史与账本', () => {
  let reads = 0;
  const core = {
    store: { historyRuns: () => ({ runs: [], degraded: false }) },
    config: {
      settings: { empiricalScoring: { enabled: true, assignInfluence: 'assist' } },
      capabilityProfiles: () => ({}),
    },
    scoreLedger: {
      read: () => {
        reads += 1;
        return { ok: true, stats: new Map(), meta: { updatedAt: '' } };
      },
    },
  };
  const cache = new Map();
  assignmentScoresFor(core, { settings: core.config.settings, cache });
  assignmentScoresFor(core, { settings: core.config.settings, cache });
  assert.equal(reads, 1, '同一任务类别在本次运行内只读一次评分卡');
  reads = 0;
  const cached = { alpha: { scoreLower: 82, confidence: 'stable' } };
  assert.equal(
    assignmentScoresFor(core, { settings: core.config.settings, cache: new Map([['', cached]]) }),
    cached,
  );
  assert.equal(reads, 0, '命中缓存时不再读取');
  const off = assignmentScoresFor(core, {
    settings: { empiricalScoring: { enabled: true, assignInfluence: 'off' } },
  });
  assert.deepEqual(off, {});
  assert.equal(reads, 0, 'off 时完全不读历史/账本');
  const disabled = assignmentScoresFor(core, {
    settings: { empiricalScoring: { enabled: false, assignInfluence: 'assist' } },
  });
  assert.deepEqual(disabled, {});
  assert.equal(reads, 0, '关闭评分时不读历史/账本');
});

function benchOrchestrator(t, { execute, scoreLedger, settings = {} }) {
  const dir = tmpDir(t, 'icolink-instr-run-');
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [{ id: 'alpha', name: '甲', monogram: '甲', detected: true, timeoutMs: 10_000 }];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 10_000,
      workspaceRoots: [dir],
      empiricalScoring: { enabled: true, assignInfluence: 'off' },
      ...settings,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
  const orchestrator = new Orchestrator({ store, config, board: null, execute, scoreLedger });
  return { dir, store, orchestrator };
}

test('编排收尾写入聚合账本；写失败不影响运行收尾；关闭展示不写', async (t) => {
  const ok = () => ({
    state: 'COMPLETED',
    reason: 'ok',
    output: '完成结果',
    exitCode: 0,
    durationMs: 8,
    error: '',
    usage: { tokens: 11, costUsd: 0.02, source: 'measured', costSource: 'measured' },
  });
  const dataDir = tmpDir(t, 'icolink-instr-data-');
  const ledger = new ScoreLedger({ dataDir });
  const env = benchOrchestrator(t, { execute: async () => ok(), scoreLedger: ledger });
  const started = await env.orchestrator.start({
    cwd: env.dir,
    harnessIds: ['alpha'],
    prompt: '测试账本写入',
    mode: 'broadcast',
    synthesize: false,
  });
  for (let i = 0; i < 200; i += 1) {
    const run = env.store.get(started.id);
    if (run && run.state === 'COMPLETED' && ledger.read().meta.processedRuns > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const read = ledger.read();
  assert.equal(read.meta.processedRuns, 1);
  assert.equal(read.stats.get('alpha')?.has('未标注|broadcast|maker'), true);
  assert.equal(fs.readFileSync(ledger.file, 'utf8').includes('完成结果'), false);

  // 写入抛错：运行仍正常 COMPLETED
  const brokenLedger = {
    recordRun: () => {
      throw new Error('ledger down');
    },
  };
  const env2 = benchOrchestrator(t, { execute: async () => ok(), scoreLedger: brokenLedger });
  const started2 = await env2.orchestrator.start({
    cwd: env2.dir,
    harnessIds: ['alpha'],
    prompt: '账本坏了也要收尾',
    mode: 'broadcast',
    synthesize: false,
  });
  for (let i = 0; i < 200; i += 1) {
    const run = env2.store.get(started2.id);
    if (run && run.state === 'COMPLETED') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(env2.store.get(started2.id).state, 'COMPLETED');

  // 关闭评分展示：不写账本
  let calls = 0;
  const spyLedger = {
    recordRun: () => {
      calls += 1;
    },
  };
  const env3 = benchOrchestrator(t, {
    execute: async () => ok(),
    scoreLedger: spyLedger,
    settings: { empiricalScoring: { enabled: false, assignInfluence: 'off' } },
  });
  const started3 = await env3.orchestrator.start({
    cwd: env3.dir,
    harnessIds: ['alpha'],
    prompt: '关闭展示',
    mode: 'broadcast',
    synthesize: false,
  });
  for (let i = 0; i < 200; i += 1) {
    const run = env3.store.get(started3.id);
    if (run && run.state === 'COMPLETED') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 0);
});
