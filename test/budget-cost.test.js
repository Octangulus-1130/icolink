/**
 * P1-3 成本可控闭环（阶段 A1）：项目/工作区预算、周月累计、运行前参考与三态口径。
 *
 * 这一组全部是纯逻辑与存储层：
 * - 项目预算归一化与向后兼容（旧项目没有 budget 字段）；
 * - 设置 + 项目默认 + 本次请求的优先级（不破坏单次 run 预算语义）；
 * - 周/月累计账本持久化、有界、按项目隔离、未知不写成 0；
 * - 历史同类运行参考区间（无数据时明确空状态，不编造）；
 * - 更多 Harness 的 usage 能力标注（不回报的明确不可控）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ProjectStore, sanitizeProject, sanitizeProjectBudget } from '../src/projects.js';
import {
  pickBudgetProject,
  resolveEffectiveBudget,
  scopeKeyForProject,
  buildHistoryReference,
  buildPreflightPayload,
} from '../src/budget-preflight.js';
import { ProjectUsageStore, weekKeyOf, monthKeyOf, remainingFromBucket } from '../src/project-usage.js';
import { writeJsonDurable } from '../src/storage/session-files.js';
import { BUDGET_POLICIES, RunBudget } from '../src/budget.js';
import { usageSupportFor, summarizeUsageSupport } from '../src/usage-parser.js';

function tempDir(t, prefix = 'icolink-budget-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const NOW = Date.parse('2026-12-25T04:00:00.000Z');

test('A1 sanitizeProjectBudget：归一化 7 项上限，非法值保持 null，旧项目兼容默认值', () => {
  const legacy = sanitizeProjectBudget(undefined);
  assert.equal(legacy.policy, 'stop');
  assert.equal(legacy.limits.maxTokens, null);
  assert.equal(legacy.limits.maxCostUsd, null);

  const normal = sanitizeProjectBudget({
    policy: 'ASK',
    limits: {
      maxTokens: '5000',
      maxCostUsd: 0.25,
      maxDurationMs: 60_000,
      maxRounds: 3,
      maxAgents: 0,
      maxOutputChars: true,
      maxConcurrent: 99,
    },
  });
  assert.equal(normal.policy, 'ask');
  assert.equal(normal.limits.maxTokens, 5000);
  assert.equal(normal.limits.maxCostUsd, 0.25);
  assert.equal(normal.limits.maxDurationMs, 60_000);
  assert.equal(normal.limits.maxRounds, 3);
  assert.equal(normal.limits.maxAgents, null);
  assert.equal(normal.limits.maxOutputChars, null);
  assert.equal(normal.limits.maxConcurrent, 12);
});

test('A1 项目存储：旧项目读回带默认 budget；新建/更新 budget 会持久化', (t) => {
  const base = tempDir(t);
  const file = path.join(base, 'projects.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema: 1,
      projects: [
        {
          id: 'prj_olddata001',
          name: '旧项目',
          cwd: base,
          allowedRoots: [base],
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    }),
  );
  const store = new ProjectStore(file, { globalRoots: () => [base] });
  const loaded = store.load();
  const old = loaded.projects.find((item) => item.id === 'prj_olddata001');
  assert.equal(old.budget.policy, 'stop');
  assert.equal(old.budget.limits.maxTokens, null);

  const created = store.create(
    {
      name: '带预算',
      cwd: base,
      allowedRoots: [base],
      budget: { policy: 'degrade', limits: { maxTokens: 1234, maxCostUsd: 0.5 } },
    },
    { globalRoots: [base] },
  );
  assert.equal(created.ok, true);
  assert.equal(created.project.budget.policy, 'degrade');
  assert.equal(created.project.budget.limits.maxTokens, 1234);
  assert.equal(created.project.budget.limits.maxCostUsd, 0.5);

  const updated = store.update(
    created.project.id,
    { budget: { policy: 'ask', limits: { maxDurationMs: 30_000 } } },
    { globalRoots: [base] },
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.project.budget.policy, 'ask');
  assert.equal(updated.project.budget.limits.maxDurationMs, 30_000);
  assert.equal(updated.project.budget.limits.maxTokens, null, '整对象替换而不是残留旧上限');

  const again = new ProjectStore(file, { globalRoots: () => [base] });
  const reopened = again.load().projects.find((item) => item.id === created.project.id);
  assert.deepEqual(reopened.budget, updated.project.budget);

  // 旧的 sanitizeProject 仍要接受没有 budget 的记录。
  const bare = sanitizeProject({ id: 'prj_ab12cd34', name: '裸项目' });
  assert.equal(bare.budget.policy, 'stop');
});

test('A1 生效预算优先级：请求 > 项目默认 > 全局设置，策略同样逐级回落', () => {
  const settings = {
    budget: {
      policy: 'stop',
      limits: { maxDurationMs: 60_000, maxTokens: 1000, maxRounds: 2 },
    },
  };
  const project = {
    budget: { policy: 'ask', limits: { maxTokens: 500, maxCostUsd: 1 } },
  };
  const resolved = resolveEffectiveBudget({
    settings,
    project,
    request: { policy: 'degrade', limits: { maxCostUsd: 2 } },
  });
  assert.equal(resolved.policy, 'degrade');
  assert.equal(resolved.limits.maxDurationMs, 60_000, '项目没写的项沿用全局设置');
  assert.equal(resolved.limits.maxTokens, 500, '项目默认覆盖全局');
  assert.equal(resolved.limits.maxCostUsd, 2, '本次请求覆盖项目');
  assert.equal(resolved.limits.maxRounds, 2);
  assert.equal(resolved.sources.maxDurationMs, 'settings');
  assert.equal(resolved.sources.maxTokens, 'project');
  assert.equal(resolved.sources.maxCostUsd, 'request');
  const pinnedBudget = new RunBudget({
    limits: resolved.limits,
    policy: resolved.policy,
    projectId: 'prj_ab12cd34',
  });
  assert.equal(pinnedBudget.toJSON().projectId, 'prj_ab12cd34', '起跑时把预算所属项目钉进账本快照');

  const noProject = resolveEffectiveBudget({
    settings,
    project: { budget: { policy: 'degrade', limits: {} } },
    request: { limits: { maxTokens: 2000 } },
  });
  assert.equal(noProject.policy, 'stop', '项目没有任何上限时不能拿它的策略覆盖全局');
  assert.equal(noProject.limits.maxTokens, 2000);
  assert.equal(noProject.limits.maxDurationMs, 60_000);

  // 与旧 resolveLimits 完全一致：两处都没写就是不限制。
  const empty = resolveEffectiveBudget({ settings: { budget: {} }, project: null, request: {} });
  assert.equal(empty.policy, 'stop');
  assert.deepEqual(Object.values(empty.limits), [null, null, null, null, null, null, null]);
});

test('A1 项目选择与作用域：显式项目 > 同工作目录项目 > 默认项目（工作区）', (t) => {
  const base = tempDir(t);
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const projectStore = new ProjectStore(path.join(base, 'projects.json'), {
    globalRoots: () => [base],
  });
  const def = projectStore.ensureDefault();
  const named = projectStore.create(
    { name: '命名项目', cwd: work, allowedRoots: [work], budget: { limits: { maxTokens: 9 } } },
    { globalRoots: [base] },
  ).project;

  assert.equal(
    pickBudgetProject(projectStore, { projectId: named.id, cwd: base }).id,
    named.id,
    '显式项目优先',
  );
  assert.equal(
    pickBudgetProject(projectStore, { cwd: work }).id,
    named.id,
    '未显式指定时按工作目录匹配项目默认预算',
  );
  assert.equal(pickBudgetProject(projectStore, { cwd: base }).id, def.id);
  assert.equal(pickBudgetProject(null, {}), null);

  assert.equal(scopeKeyForProject(named.id), `project:${named.id}`);
  assert.equal(scopeKeyForProject(''), `project:${def.id}`);
  assert.equal(scopeKeyForProject('bad id'), `project:${def.id}`);
});

test('A1 周/月累计账本：持久化、按项目隔离、区分未知、同 run 幂等', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'project-usage.json');
  const store = new ProjectUsageStore(file);
  const at = NOW;
  assert.equal(weekKeyOf(at), '2026-W52');
  assert.equal(monthKeyOf(at), '2026-12');

  store.recordRun({
    runId: 'run_costA001',
    projectId: 'prj_aaaaaaaa',
    at,
    tokens: { value: 1200, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 30_000,
    steps: 2,
  });
  store.recordRun({
    runId: 'run_costA001',
    projectId: 'prj_aaaaaaaa',
    at,
    tokens: { value: 1200, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 30_000,
    steps: 2,
  });
  store.recordRun({
    runId: 'run_costA002',
    projectId: 'prj_aaaaaaaa',
    at: at + 60_000,
    tokens: { value: 800, source: 'estimated' },
    cost: { value: 0.04, source: 'estimated' },
    durationMs: 12_000,
    steps: 1,
  });
  store.recordRun({
    runId: 'run_costB001',
    projectId: 'prj_bbbbbbbb',
    at,
    tokens: { value: 50, source: 'measured' },
    cost: { value: 0.01, source: 'measured' },
    durationMs: 1_000,
    steps: 1,
  });
  // 没有回报 token / 费用的运行只计入次数，不能把未知伪装成 0。
  store.recordRun({
    runId: 'run_costA003',
    projectId: 'prj_aaaaaaaa',
    at,
    tokens: { value: null, source: 'unknown' },
    cost: { value: null, source: 'unknown' },
    durationMs: 5_000,
    steps: 1,
  });

  const summary = store.summary('prj_aaaaaaaa', { now: at });
  assert.equal(summary.scopeKey, 'project:prj_aaaaaaaa');
  assert.equal(summary.week.runs, 3);
  assert.equal(summary.week.durationMs, 47_000);
  assert.equal(summary.week.steps, 4);
  assert.equal(summary.week.tokens.value, 2000);
  assert.equal(summary.week.tokens.source, 'mixed');
  assert.equal(summary.week.tokens.measuredRuns, 1);
  assert.equal(summary.week.tokens.estimatedRuns, 1);
  assert.equal(summary.week.tokens.unknownRuns, 1);
  assert.equal(summary.week.cost.value, 0.04);
  assert.equal(summary.week.cost.source, 'estimated');
  assert.equal(summary.month.key, '2026-12');
  assert.equal(summary.month.runs, 3);

  const other = store.summary('prj_bbbbbbbb', { now: at });
  assert.equal(other.week.tokens.value, 50, '项目之间必须隔离');
  assert.equal(other.week.tokens.measuredRuns, 1);

  const onlyUnknown = store.summary('prj_cccccccc', { now: at });
  assert.equal(onlyUnknown.week.runs, 0);
  assert.equal(onlyUnknown.week.tokens.value, null);
  assert.equal(onlyUnknown.week.tokens.source, 'unknown');
  assert.equal(onlyUnknown.week.cost.value, null);

  // 重启后从磁盘读回同一份。
  const again = new ProjectUsageStore(file);
  const reloaded = again.summary('prj_aaaaaaaa', { now: at });
  assert.equal(reloaded.week.tokens.value, 2000);
  assert.equal(reloaded.week.cost.value, 0.04);
  assert.equal(reloaded.month.runs, 3);
});

test('A1 周/月累计账本：跨周跨月分桶，历史桶有界（最多保留 16 周 / 12 月）', (t) => {
  const dir = tempDir(t);
  const store = new ProjectUsageStore(path.join(dir, 'project-usage.json'));
  const start = Date.parse('2026-01-05T00:00:00.000Z');
  for (let index = 0; index < 30; index += 1) {
    store.recordRun({
      runId: `run_week${String(index).padStart(4, '0')}`,
      projectId: 'prj_aaaaaaaa',
      at: start + index * 7 * 24 * 60 * 60 * 1000,
      tokens: { value: 10, source: 'measured' },
      cost: { value: null, source: 'unknown' },
      durationMs: 1000,
      steps: 1,
    });
  }
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'project-usage.json'), 'utf8'));
  const scope = raw.scopes['project:prj_aaaaaaaa'];
  assert.ok(Object.keys(scope.weeks).length <= 16, '周桶必须有界');
  assert.ok(Object.keys(scope.months).length <= 12, '月桶必须有界');
  const summary = store.summary('prj_aaaaaaaa', { now: start + 29 * 7 * 24 * 60 * 60 * 1000 });
  assert.equal(summary.week.tokens.value, 10, '最新一周单独一个桶');
  assert.equal(summary.week.runs, 1);
});

test('A1 周/月累计账本：多实例/多进程写入在锁内重读合并，不互相覆盖；读端感知文件更新', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'project-usage.json');
  const first = new ProjectUsageStore(file);
  const second = new ProjectUsageStore(file);
  // first 虽然已经读过旧快照，但写入前会重读合并 second 的记录。
  assert.equal(first.summary('prj_aaaaaaaa', { now: NOW }).week.runs, 0);
  assert.equal(
    second.recordRun({
      runId: 'run_lock0001',
      projectId: 'prj_aaaaaaaa',
      at: NOW,
      tokens: { value: 100, source: 'measured' },
      cost: { value: null, source: 'unknown' },
      durationMs: 1000,
      steps: 1,
    }),
    true,
  );
  assert.equal(first.summary('prj_aaaaaaaa', { now: NOW }).week.runs, 1, '读端看到另一实例的写入');
  assert.equal(
    first.recordRun({
      runId: 'run_lock0002',
      projectId: 'prj_aaaaaaaa',
      at: NOW,
      tokens: { value: 200, source: 'measured' },
      cost: { value: null, source: 'unknown' },
      durationMs: 1000,
      steps: 1,
    }),
    true,
  );
  const merged = second.summary('prj_aaaaaaaa', { now: NOW });
  assert.equal(merged.week.runs, 2, '两次写入都要保留');
  assert.equal(merged.week.tokens.value, 300);
  assert.equal(first.recordRun({ runId: 'run_lock0001', projectId: 'prj_aaaaaaaa', at: NOW }), false);
});

test('A1 周/月累计账本：写失败完整回滚（seen/桶/新 scope），重试能补记', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'project-usage.json');
  let fail = false;
  const store = new ProjectUsageStore(file, {
    now: () => NOW,
    write: (target, value) => {
      if (fail) throw new Error('disk_full');
      writeJsonDurable(target, value);
    },
  });
  const entry = (runId, value, projectId = 'prj_aaaaaaaa') => ({
    runId,
    projectId,
    at: NOW,
    tokens: { value, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 10,
    steps: 1,
  });
  assert.equal(store.recordRun(entry('run_rb000001', 10)), true);
  fail = true;
  assert.throws(() => store.recordRun(entry('run_rb000002', 20)), /disk_full/);
  assert.throws(() => store.recordRun(entry('run_rb000003', 30, 'prj_bbbbbbbb')), /disk_full/);
  let summary = store.summary('prj_aaaaaaaa', { now: NOW });
  assert.equal(summary.week.runs, 1, '失败的一次不能提前计入');
  assert.equal(summary.week.tokens.value, 10);
  assert.equal(store.summary('prj_bbbbbbbb', { now: NOW }).week.runs, 0, '新 scope 失败不能留下空壳');
  fail = false;
  assert.equal(store.recordRun(entry('run_rb000002', 20)), true, '重试不能被回滚前的 seen 当重复');
  assert.equal(store.recordRun(entry('run_rb000003', 30, 'prj_bbbbbbbb')), true);
  summary = store.summary('prj_aaaaaaaa', { now: NOW });
  assert.equal(summary.week.runs, 2);
  assert.equal(summary.week.tokens.value, 30);
  assert.equal(store.summary('prj_bbbbbbbb', { now: NOW }).week.tokens.value, 30);
  const reopened = new ProjectUsageStore(file).summary('prj_aaaaaaaa', { now: NOW });
  assert.equal(reopened.week.runs, 2);
});

test('A1 周期剩余：按上限减累计；不可得保持未知，不虚构 0', () => {
  const measured = {
    tokens: { value: 400, source: 'measured', measuredRuns: 1, estimatedRuns: 0, unknownRuns: 0 },
    cost: { value: 0.5, source: 'measured', measuredRuns: 1, estimatedRuns: 0, unknownRuns: 0 },
    durationMs: 20_000,
  };
  const result = remainingFromBucket(measured, {
    maxTokens: 1000,
    maxCostUsd: 1,
    maxDurationMs: 30_000,
  });
  assert.equal(result.maxTokens.remaining, 600);
  assert.equal(result.maxTokens.status, 'ok');
  assert.equal(result.maxCostUsd.remaining, 0.5);
  assert.equal(result.maxCostUsd.status, 'ok');
  assert.equal(result.maxDurationMs.remaining, 10_000);

  const unknown = remainingFromBucket(
    {
      tokens: { value: null, source: 'unknown', measuredRuns: 0, estimatedRuns: 0, unknownRuns: 2 },
      cost: { value: null, source: 'unknown', measuredRuns: 0, estimatedRuns: 0, unknownRuns: 2 },
      durationMs: 50_000,
    },
    { maxTokens: 1000, maxCostUsd: 1, maxDurationMs: 10_000 },
  );
  assert.equal(unknown.maxTokens.remaining, null);
  assert.equal(unknown.maxTokens.status, 'unknown');
  assert.equal(unknown.maxCostUsd.remaining, null);
  assert.equal(unknown.maxDurationMs.remaining, 0, '超出后扣到 0');
  assert.equal(unknown.maxDurationMs.status, 'exhausted');

  const unset = remainingFromBucket(measured, {});
  assert.equal(unset.maxTokens.remaining, null);
  assert.equal(unset.maxTokens.status, 'unset');
});

test('A1 更多 Harness 的 usage 能力：claude-json / dsh / codex / aider / 不可控', () => {
  const workbuddy = usageSupportFor({ id: 'workbuddy', name: 'WorkBuddy', streamFormat: 'claude-json' });
  assert.equal(workbuddy.tokens, 'measured');
  assert.equal(workbuddy.cost, 'measured');
  assert.equal(workbuddy.controllable.tokens, true);
  assert.equal(workbuddy.controllable.cost, true);

  const dsh = usageSupportFor({ id: 'dsh', name: 'DSH', streamFormat: 'dsh-json' });
  assert.equal(dsh.tokens, 'measured');
  assert.equal(dsh.cost, 'none');
  assert.equal(dsh.controllable.tokens, true);
  assert.equal(dsh.controllable.cost, false);

  const codex = usageSupportFor({ id: 'codex', name: 'Codex', streamFormat: 'plain' });
  assert.equal(codex.tokens, 'measured');
  assert.equal(codex.cost, 'none');

  const aider = usageSupportFor({ id: 'aider', name: 'Aider', streamFormat: 'plain' });
  assert.equal(aider.tokens, 'measured');
  assert.equal(aider.cost, 'estimated');

  const gemini = usageSupportFor({ id: 'gemini', name: 'Gemini', streamFormat: 'plain' });
  assert.equal(gemini.tokens, 'none');
  assert.equal(gemini.cost, 'none');
  assert.equal(gemini.controllable.tokens, false);

  const summary = summarizeUsageSupport([
    { id: 'dsh', name: 'DSH', streamFormat: 'dsh-json' },
    { id: 'gemini', name: 'Gemini', streamFormat: 'plain' },
  ]);
  assert.equal(summary.tokens, 'partial');
  assert.equal(summary.cost, 'none');
  assert.deepEqual(
    summary.uncontrollable.map((item) => item.harnessId),
    ['dsh', 'gemini'],
  );
});

test('A1 历史同类运行参考：区间只来自可得字段，无历史明确为空', () => {
  const runs = [
    {
      id: 'run_hist0001',
      projectId: 'prj_aaaaaaaa',
      harnessIds: ['codex'],
      mode: 'broadcast',
      state: 'COMPLETED',
      createdAt: '2026-12-20T00:00:00.000Z',
      startedAt: '2026-12-20T00:00:00.000Z',
      endedAt: '2026-12-20T00:00:30.000Z',
      budget: {
        tokens: { value: 1000, source: 'measured' },
        cost: { value: null, source: 'unknown' },
      },
    },
    {
      id: 'run_hist0002',
      projectId: 'prj_aaaaaaaa',
      harnessIds: ['codex'],
      mode: 'broadcast',
      state: 'COMPLETED',
      createdAt: '2026-12-21T00:00:00.000Z',
      startedAt: '2026-12-21T00:00:00.000Z',
      endedAt: '2026-12-21T00:01:00.000Z',
      budget: {
        tokens: { value: 5000, source: 'estimated' },
        cost: { value: 0.05, source: 'estimated' },
      },
    },
    {
      id: 'run_hist0003',
      projectId: 'prj_bbbbbbbb',
      harnessIds: ['gemini'],
      mode: 'broadcast',
      state: 'COMPLETED',
      createdAt: '2026-12-21T00:00:00.000Z',
      startedAt: '2026-12-21T00:00:00.000Z',
      endedAt: '2026-12-21T00:05:00.000Z',
      budget: {},
    },
  ];
  const ref = buildHistoryReference(runs, {
    harnessIds: ['codex'],
    projectId: 'prj_aaaaaaaa',
    mode: 'broadcast',
  });
  assert.equal(ref.sampleCount, 2);
  assert.equal(ref.disclaimer, 'history_reference_only');
  assert.deepEqual(ref.durationMs, {
    min: 30_000,
    median: 45_000,
    max: 60_000,
    count: 2,
  });
  assert.equal(ref.tokens.min, 1000);
  assert.equal(ref.tokens.max, 5000);
  assert.equal(ref.tokens.knownRuns, 2);
  assert.equal(ref.tokens.estimatedRuns, 1);
  assert.equal(ref.costUsd.min, 0.05);
  assert.equal(ref.costUsd.max, 0.05);
  assert.equal(ref.costUsd.unknownRuns, 1);

  const none = buildHistoryReference(runs, {
    harnessIds: ['opencode'],
    projectId: 'prj_zzzzzzzz',
    mode: 'relay',
  });
  assert.equal(none.sampleCount, 0);
  assert.equal(none.emptyReason, 'no_similar_runs');
  assert.equal(none.durationMs, null);
  assert.equal(none.tokens, null);
  assert.equal(none.costUsd, null);
});

test('A1 预检载荷：预算上限、不可控项、累计与剩余、历史参考一起给出', (t) => {
  const dir = tempDir(t);
  const usage = new ProjectUsageStore(path.join(dir, 'project-usage.json'));
  usage.recordRun({
    runId: 'run_prev0001',
    projectId: 'prj_default0000',
    at: NOW - 3_600_000,
    tokens: { value: 2000, source: 'measured' },
    cost: { value: 0.02, source: 'measured' },
    durationMs: 40_000,
    steps: 1,
  });
  const project = {
    id: 'prj_default0000',
    name: '默认项目',
    budget: { policy: 'stop', limits: { maxTokens: 10_000, maxCostUsd: 1 } },
  };
  const runs = [
    {
      id: 'run_prev0001',
      projectId: 'prj_default0000',
      harnessIds: ['dsh', 'gemini'],
      mode: 'broadcast',
      state: 'COMPLETED',
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      startedAt: new Date(NOW - 3_600_000).toISOString(),
      endedAt: new Date(NOW - 3_560_000).toISOString(),
      budget: {
        tokens: { value: 2000, source: 'measured' },
        cost: { value: 0.02, source: 'measured' },
      },
    },
  ];
  const payload = buildPreflightPayload({
    settings: { budget: { policy: 'stop', limits: { maxDurationMs: 300_000 } } },
    project,
    harnesses: [
      { id: 'dsh', name: 'DSH', streamFormat: 'dsh-json' },
      { id: 'gemini', name: 'Gemini', streamFormat: 'plain' },
    ],
    usageStore: usage,
    runs,
    input: {
      harnessIds: ['dsh', 'gemini'],
      projectId: '',
      cwd: dir,
      mode: 'broadcast',
    },
    now: NOW,
  });
  assert.equal(payload.budget.limits.maxTokens, 10_000);
  assert.equal(payload.budget.limits.maxCostUsd, 1);
  assert.equal(payload.budget.limits.maxDurationMs, 300_000);
  assert.equal(payload.budget.policy, 'stop');
  assert.equal(payload.budget.sources.maxTokens, 'project');
  assert.equal(payload.budget.sources.maxDurationMs, 'settings');
  assert.equal(payload.budget.scope.projectId, 'prj_default0000');
  assert.equal(payload.usageSupport.length, 2);
  assert.equal(payload.usageSupportControllable.tokens, 'partial');
  assert.equal(payload.usageSupportControllable.cost, 'none');
  assert.equal(payload.usage.week.tokens.value, 2000);
  assert.equal(payload.usage.month.runs, 1);
  assert.equal(payload.usage.remaining.month.maxTokens.remaining, 8000);
  assert.equal(payload.usage.remaining.month.maxCostUsd.remaining, 0.98);
  assert.equal(payload.history.sampleCount, 1);
  assert.equal(payload.history.disclaimer, 'history_reference_only');
});

test('A1 RunBudget：tokens/cost 各自三态，degrade 对 Token/费用生效而不是误判 stop', () => {
  const budget = new RunBudget({ limits: { maxTokens: 100 } });
  budget.addUsage({
    tokens: 50,
    costUsd: 0.2,
    source: 'measured',
    costSource: 'estimated',
    note: 'tokens',
    costNote: 'cost',
  });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, 50);
  assert.equal(snap.tokens.source, 'measured');
  assert.equal(snap.cost.value, 0.2);
  assert.equal(snap.cost.source, 'estimated');

  const degradeTokens = new RunBudget({
    limits: { maxTokens: 100 },
    policy: BUDGET_POLICIES.DEGRADE,
  });
  degradeTokens.addUsage({ tokens: 150, source: 'measured' });
  const verdict = degradeTokens.evaluate();
  assert.equal(verdict.action, 'degrade');
  assert.equal(verdict.changes.skipSynthesis, true);
  assert.equal(verdict.changes.stopNewRounds, true);
  assert.equal(verdict.changes.reason, '跳过最终汇总，直接用已有产出收尾');

  const degradeCost = new RunBudget({
    limits: { maxCostUsd: 1 },
    policy: BUDGET_POLICIES.DEGRADE,
  });
  degradeCost.addUsage({ tokens: null, costUsd: 1.5, source: 'measured', costSource: 'measured' });
  assert.equal(degradeCost.evaluate().action, 'degrade');

  // boolean / 数组不能被 Number() 隐式转成 1 / 0.5 记进账本。
  const strict = new RunBudget({ limits: { maxTokens: 100, maxCostUsd: 1 } });
  strict.addUsage({ tokens: true, costUsd: [0.5], source: 'measured' });
  assert.equal(strict.toJSON().tokens.value, null);
  assert.equal(strict.toJSON().tokens.source, 'unknown');
  assert.equal(strict.toJSON().cost.value, null);
  assert.equal(strict.toJSON().cost.source, 'unknown');
});
