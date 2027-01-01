/**
 * 费用/计价“未知”口径加固回归。
 *
 * 背景：接入不返回计价的 OpenAI 兼容 API（例如学校 API）时，响应可能只有 token
 * 用量，也可能连 usage 都缺。这里守住：
 * - 解析/归一化：缺失、null、空串、空白、非法值 → unknown/null，绝不写成 0 或 estimated；
 * - 预算：maxCostUsd 遇未知不误判超限/不限，不阻断 token/时长限制；真实 $0 仍保留 measured；
 * - 评分：成本未知只用耗时，不把未知当 0 参与成本直方图或扣分/加分；
 * - 对比/统计/报告/导出/公共投影/前端：未知显示人话，不显示 $0，不计算虚假 delta。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDshJsonParser, createStreamParser } from '../src/parsers.js';
import { executeHarness } from '../src/runner.js';
import { normalizeStepUsage } from '../src/usage-normalize.js';
import { RunBudget, normalizeCostMeasure } from '../src/budget.js';
import { buildPreflightPayload, buildHistoryReference } from '../src/budget-preflight.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';
import { buildScorecard, deriveStatsFromRuns } from '../src/harness-score/build.js';
import { compareRuns } from '../src/run-compare.js';
import { buildCompareMatrix } from '../src/run-compare-matrix.js';
import { buildStats } from '../src/stats.js';
import { renderRunHtmlReport } from '../src/report-html.js';
import { renderReport } from '../src/export.js';
import { summarizeUsage } from '../src/graph-view/common.js';
import { formatRun } from '../src/mcp-tools.js';
import { budgetRowNote, budgetRowValue, fmtCost, fmtTokens } from '../public/app/controllers/budget.js';
import { costValueText, deltaText, moneyText } from '../public/app/controllers/compare.js';
import { setLocale, t } from '../public/i18n.js';

const NOW = Date.parse('2026-12-28T04:00:00.000Z');

function claudeEvent(extra = {}) {
  return {
    type: 'result',
    result: 'ok',
    usage: { input_tokens: 100, output_tokens: 50 },
    ...extra,
  };
}

function collectClaudeUsage(event) {
  const calls = [];
  const parser = createStreamParser('claude-json', { onUsage: (usage) => calls.push(usage) });
  parser.push(`${JSON.stringify(event)}\n`);
  parser.flush();
  return calls;
}

test('claude-json：API 不返回费用时 cost 保持 unknown/null（不是 0 / estimated）', () => {
  const variants = [
    { name: '缺失 total_cost_usd', event: claudeEvent() },
    { name: 'null', event: claudeEvent({ total_cost_usd: null }) },
    { name: '空串', event: claudeEvent({ total_cost_usd: '' }) },
    { name: '空白串', event: claudeEvent({ total_cost_usd: '   ' }) },
    { name: '非法文本', event: claudeEvent({ total_cost_usd: 'not-a-number' }) },
    { name: '布尔值', event: claudeEvent({ total_cost_usd: true }) },
  ];
  for (const { name, event } of variants) {
    const calls = collectClaudeUsage(event);
    assert.ok(calls.length >= 1, `${name}: 只返回 token 时仍要上报 token，不能整份丢掉`);
    const last = calls.at(-1);
    assert.equal(last.tokens, 150, `${name}: token 记为 measured`);
    assert.equal(last.source, 'measured');
    assert.equal(last.costUsd, null, `${name}: 费用未知必须是 null`);
    assert.equal(last.costSource, 'unknown');
    assert.match(String(last.costNote), /API 未返回计价/);
  }

  // 显式数值 0 是真实回报 $0，保留 measured（与缺失/空串区分）。
  const zero = collectClaudeUsage(claudeEvent({ total_cost_usd: 0 })).at(-1);
  assert.equal(zero.costUsd, 0);
  assert.equal(zero.costSource, 'measured');
  assert.equal(zero.costNote, 'Harness 回报的费用');
});

test('claude-json：usage 缺失或字段全空时不伪造 0 token / 0 费用', () => {
  const noUsage = collectClaudeUsage({ type: 'result', result: 'ok' });
  assert.equal(noUsage.length, 0, '没有 usage 就不上报，tokens/cost 保持未知');

  const calls = [];
  const parser = createStreamParser('claude-json', { onUsage: (u) => calls.push(u) });
  parser.push(
    `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm-empty',
        usage: { input_tokens: null, output_tokens: '', cache_read_input_tokens: '  ' },
        content: [{ type: 'text', text: 'hi' }],
      },
    })}\n`,
  );
  parser.flush();
  assert.equal(calls.length, 0, '空/非法 usage 不能变成 measured 0');
});

test('DSH step_end 只回报 token：cost 仍未知并带诚实说明', () => {
  const calls = [];
  const parser = createDshJsonParser({ onUsage: (u) => calls.push(u) });
  parser.push(
    `${JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 12, outputTokens: 8 } })}\n`,
  );
  parser.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tokens, 20);
  assert.equal(calls[0].source, 'measured');
  assert.equal(calls[0].costUsd, null);
  assert.equal(calls[0].costSource, 'unknown');
  assert.match(String(calls[0].costNote), /API 未返回计价/);
});

test('normalizeStepUsage：严格解析空串/非法值，尊重显式 unknown 与旧记录兼容', () => {
  for (const bad of [null, undefined, '', '   ', true, [], {}, 'abc']) {
    const view = normalizeStepUsage({
      tokens: bad,
      costUsd: bad,
      tokensSource: 'measured',
      costSource: 'measured',
    });
    assert.equal(view.tokens, null, `tokens=${JSON.stringify(bad)}`);
    assert.equal(view.costUsd, null, `cost=${JSON.stringify(bad)}`);
    assert.equal(view.tokensSource, 'unknown');
    assert.equal(view.costSource, 'unknown');
  }
  const explicitUnknown = normalizeStepUsage({
    tokens: 120,
    tokensSource: 'measured',
    costUsd: 0,
    source: 'measured',
    costSource: 'unknown',
  });
  assert.equal(explicitUnknown.tokens, 120);
  assert.equal(explicitUnknown.costUsd, null, '显式 costSource=unknown 不能被回退成 measured');
  assert.equal(explicitUnknown.costSource, 'unknown');

  const explicitZero = normalizeStepUsage({
    tokens: 120,
    tokensSource: 'measured',
    costUsd: 0,
    costSource: 'measured',
    source: 'measured',
  });
  assert.equal(explicitZero.costUsd, 0);
  assert.equal(explicitZero.costSource, 'measured');

  const legacyTokenOnlyZero = normalizeStepUsage({
    tokens: 120,
    tokensSource: 'measured',
    costUsd: 0,
    source: 'measured',
  });
  assert.equal(legacyTokenOnlyZero.tokens, 120);
  assert.equal(legacyTokenOnlyZero.costUsd, null, '旧版只有 token 时的 measured 0 误报按 unknown');
  assert.equal(legacyTokenOnlyZero.costSource, 'unknown');

  const legacyPositiveCost = normalizeStepUsage({
    tokens: 120,
    costUsd: 0.0123,
    source: 'measured',
  });
  assert.equal(legacyPositiveCost.costUsd, 0.0123);
  assert.equal(legacyPositiveCost.costSource, 'measured');
});

function claudeHarness(script) {
  return {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    command: process.execPath,
    args: ['-e', script],
    promptTransport: 'stdin',
    streamFormat: 'claude-json',
    timeoutMs: 20_000,
  };
}

test('runner：真实 claude-json 不返回 cost 时 usage 保留 token 且费用未知', async () => {
  const noCost = await executeHarness({
    harness: claudeHarness(
      `process.stdout.write(JSON.stringify({type:'result',result:'ok',usage:{input_tokens:100,output_tokens:50}})+'\\n')`,
    ),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(noCost.state, 'COMPLETED');
  assert.equal(noCost.usage.tokens, 150);
  assert.equal(noCost.usage.source, 'measured');
  assert.equal(noCost.usage.costUsd, null);
  assert.equal(noCost.usage.costSource, 'unknown');
  assert.match(String(noCost.usage.costNote), /API 未返回计价/);

  const emptyCost = await executeHarness({
    harness: claudeHarness(
      `process.stdout.write(JSON.stringify({type:'result',result:'ok',usage:{input_tokens:10,output_tokens:5},total_cost_usd:''})+'\\n')`,
    ),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(emptyCost.usage.tokens, 15);
  assert.equal(emptyCost.usage.costUsd, null, '空串费用不能变成 $0');
  assert.equal(emptyCost.usage.costSource, 'unknown');

  const noUsage = await executeHarness({
    harness: claudeHarness(
      `process.stdout.write(JSON.stringify({type:'result',result:'ok',usage:{input_tokens:null,output_tokens:''}})+'\\n')`,
    ),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(noUsage.usage.tokens, null);
  assert.equal(noUsage.usage.source, 'unknown');
  assert.equal(noUsage.usage.costUsd, null);
  assert.equal(noUsage.usage.costSource, 'unknown');
});

test('预算：maxCostUsd 遇未知费用不误判超限/无限，也不阻断 Token 与时长限制', () => {
  let clock = 1_000_000;
  const budget = new RunBudget({
    limits: { maxTokens: 100, maxCostUsd: 1, maxDurationMs: 10_000 },
    now: () => clock,
  });
  const snap0 = budget.toJSON();
  assert.ok(snap0.unknown.includes('maxCostUsd'));
  assert.equal(snap0.cost.value, null);
  assert.equal(snap0.cost.source, 'unknown');
  assert.match(snap0.cost.note, /API 未返回计价/);
  const costRow0 = snap0.usage.find((row) => row.key === 'maxCostUsd');
  assert.equal(costRow0.status, 'unknown');
  assert.equal(costRow0.text, '未知', '有费用上限但费用未知时不能显示 $0.0000 / $limit');
  assert.equal(costRow0.noteCode, 'cost_unknown_pricing');
  assert.equal(budget.evaluate().action, 'continue', '未知费用不能被误判为超限');

  budget.addUsage({ tokens: 50, costUsd: null, source: 'measured', note: 'Token 用量' });
  const snap1 = budget.toJSON();
  assert.equal(snap1.tokens.value, 50);
  assert.equal(snap1.cost.value, null);
  assert.equal(snap1.cost.source, 'unknown');
  assert.match(snap1.cost.note, /API 未返回计价/);
  assert.equal(budget.evaluate().action, 'continue');

  budget.addUsage({ tokens: 60, costUsd: null, source: 'measured' });
  const verdict = budget.evaluate();
  assert.equal(verdict.action, 'stop');
  assert.equal(verdict.breach.key, 'maxTokens', 'token 上限仍正常工作，且不会被未知费用抢占');

  let clock2 = 5_000_000;
  const durationBudget = new RunBudget({
    limits: { maxCostUsd: 1, maxDurationMs: 10_000 },
    now: () => clock2,
  });
  clock2 += 11_000;
  const durationVerdict = durationBudget.evaluate();
  assert.equal(durationVerdict.action, 'stop');
  assert.equal(durationVerdict.breach.key, 'maxDurationMs');

  // 显式 unknown 数值不能伪造 measured；真实 measured $0 仍保留。
  const explicitUnknown = new RunBudget({ limits: { maxCostUsd: 1 } });
  explicitUnknown.addUsage({ tokens: 10, costUsd: 0, source: 'measured', costSource: 'unknown' });
  assert.equal(explicitUnknown.toJSON().cost.value, null);
  assert.equal(explicitUnknown.toJSON().cost.source, 'unknown');
  explicitUnknown.addUsage({ tokens: 10, costUsd: 0, source: 'measured', costSource: 'measured' });
  assert.equal(explicitUnknown.toJSON().cost.value, 0);
  assert.equal(explicitUnknown.toJSON().cost.source, 'measured');

  const unknownNote = new RunBudget({ limits: {} });
  unknownNote.noteUsage({ tokens: 300, costUsd: 0, source: 'unknown' });
  assert.equal(unknownNote.toJSON().tokens.value, null);
  assert.equal(unknownNote.toJSON().cost.value, null);
  assert.equal(unknownNote.toJSON().cost.source, 'unknown');
});

test('旧记录兼容：normalizeCostMeasure 与历史参考对未知费用保持 null/unknown', () => {
  const legacy = normalizeCostMeasure(
    { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
    { value: 120, source: 'measured', note: 'Harness 回报的 token 用量' },
  );
  assert.equal(legacy.value, null);
  assert.equal(legacy.source, 'unknown');
  assert.equal(legacy.legacyZeroCost, true);

  const explicitZero = normalizeCostMeasure({ value: 0, source: 'measured', note: 'Harness 回报的费用' });
  assert.equal(explicitZero.value, 0);
  assert.equal(explicitZero.source, 'measured');

  const missing = normalizeCostMeasure(undefined, { value: 100, source: 'measured' });
  assert.equal(missing.value, null);
  assert.equal(missing.source, 'unknown');
  assert.match(missing.note, /API 未返回计价/);

  const ref = buildHistoryReference(
    [
      {
        id: 'run_histu001',
        projectId: 'prj_aaaaaaaa',
        harnessIds: ['workbuddy'],
        mode: 'broadcast',
        state: 'COMPLETED',
        createdAt: '2026-12-20T00:00:00.000Z',
        startedAt: '2026-12-20T00:00:00.000Z',
        endedAt: '2026-12-20T00:00:30.000Z',
        budget: {
          tokens: { value: 1000, source: 'measured', note: 'Harness 回报的 token 用量' },
          cost: { value: null, source: 'unknown' },
        },
      },
    ],
    { harnessIds: ['workbuddy'], projectId: 'prj_aaaaaaaa' },
  );
  assert.equal(ref.costUsd, null);
  assert.equal(ref.costUnknownRuns, 1);
  assert.equal(ref.tokens.knownRuns, 1);

  const preflight = buildPreflightPayload({
    settings: { budget: { policy: 'stop', limits: { maxCostUsd: 2 } } },
    harnesses: [{ id: 'workbuddy', name: 'WorkBuddy', streamFormat: 'claude-json' }],
    input: { harnessIds: ['workbuddy'] },
    now: NOW,
  });
  assert.equal(preflight.budget.limits.maxCostUsd, 2);
  assert.equal(preflight.usage.month.cost.value, null);
  assert.equal(preflight.usage.month.cost.source, 'unknown');
  assert.match(preflight.usage.month.cost.note, /API 未返回计价/);
  assert.equal(preflight.usage.remaining.month.maxCostUsd.remaining, null);
  assert.equal(preflight.usage.remaining.month.maxCostUsd.status, 'unknown');
});

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cost-unknown-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function fakeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
async function waitRun(store, id, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = store.get(id);
    if (run && TERMINAL.has(run.state)) return run;
    if (Date.now() > deadline) throw new Error('运行没有在预期时间内结束');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('编排层：费用未知设置 maxCostUsd 不误停，token 限制照常生效；真实 $0 仍记 measured', async (t) => {
  const dir = tmpDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [fakeHarness('dsh', 'DSH')];
  const baseUsage = {
    tokens: 120,
    costUsd: null,
    source: 'measured',
    costSource: 'unknown',
    costNote: '费用未知（API 未返回计价）',
  };
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async () => ({
      state: 'COMPLETED',
      reason: 'ok',
      output: '完成',
      exitCode: 0,
      durationMs: 10,
      error: '',
      truncated: false,
      stdinMode: false,
      usage: baseUsage,
    }),
  });

  const okRun = await waitRun(
    store,
    (
      await orchestrator.start({
        prompt: '未知费用不误停',
        harnessIds: ['dsh'],
        mode: 'broadcast',
        synthesize: false,
        cwd: dir,
        budget: { policy: 'stop', limits: { maxTokens: 1000, maxCostUsd: 1 } },
      })
    ).id,
  );
  assert.equal(okRun.state, 'COMPLETED');
  assert.equal(okRun.cancelled, false);
  assert.equal(okRun.budget.cost.value, null);
  assert.equal(okRun.budget.cost.source, 'unknown');
  assert.match(okRun.budget.cost.note, /API 未返回计价/);
  assert.ok(okRun.budget.unknown.includes('maxCostUsd'));
  assert.equal(okRun.steps[0].usage.tokens, 120);
  assert.equal(okRun.steps[0].usage.costUsd, null);
  assert.equal(okRun.steps[0].usage.costSource, 'unknown');

  const tokenRun = await waitRun(
    store,
    (
      await orchestrator.start({
        prompt: 'token 限制仍生效',
        harnessIds: ['dsh'],
        mode: 'broadcast',
        synthesize: false,
        cwd: dir,
        budget: { policy: 'stop', limits: { maxTokens: 100, maxCostUsd: 1 } },
      })
    ).id,
  );
  assert.equal(tokenRun.cancelled, true);
  assert.equal(tokenRun.budget.decision?.action, 'stop');
  assert.equal(tokenRun.budget.decision?.breach?.key, 'maxTokens');
  assert.equal(tokenRun.budget.cost.value, null);
  assert.equal(tokenRun.budget.cost.source, 'unknown');

  const zeroOrchestrator = new Orchestrator({
    store: new Store(path.join(dir, 'sessions-zero.json')),
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ onUsage }) => {
      const directive = onUsage({
        tokens: 5,
        costUsd: 0,
        source: 'measured',
        costSource: 'measured',
        costNote: 'Harness 回报的费用',
      });
      assert.equal(directive, undefined);
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '完成',
        exitCode: 0,
        durationMs: 10,
        error: '',
        truncated: false,
        stdinMode: false,
        usage: {
          tokens: 5,
          costUsd: 0,
          source: 'measured',
          costSource: 'measured',
          costNote: 'Harness 回报的费用',
        },
      };
    },
  });
  const zeroStore = zeroOrchestrator.store;
  const zeroRun = await waitRun(
    zeroStore,
    (
      await zeroOrchestrator.start({
        prompt: '真实 $0',
        harnessIds: ['dsh'],
        mode: 'broadcast',
        synthesize: false,
        cwd: dir,
        budget: { policy: 'stop', limits: { maxCostUsd: 1 } },
      })
    ).id,
  );
  assert.equal(zeroRun.state, 'COMPLETED');
  assert.equal(zeroRun.budget.cost.value, 0, '真实 reported $0 不能被当作未知吞掉');
  assert.equal(zeroRun.budget.cost.source, 'measured');
  assert.equal(zeroRun.budget.tokens.value, 5);
  assert.equal(zeroRun.budget.tokens.source, 'measured');
});

function scoringStep(id, taskId, durationMs, usage, harnessId = 'alpha') {
  return {
    id,
    taskId,
    harnessId,
    role: 'maker',
    deliverable: true,
    state: 'COMPLETED',
    output: 'ok',
    durationMs,
    ...(usage ? { usage } : {}),
  };
}

function scoringRun(id, createdAt, steps, harnessId = 'alpha') {
  const at = new Date(createdAt).toISOString();
  return {
    id,
    state: 'COMPLETED',
    outcome: 'ok',
    mode: 'broadcast',
    createdAt: at,
    startedAt: at,
    updatedAt: at,
    endedAt: new Date(createdAt + 5000).toISOString(),
    harnessIds: [harnessId],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          status: 'COMPLETED',
          assignedHarness: harnessId,
          attempts: 1,
          reviews: [{ status: 'PASS', independenceOk: true }],
          artifacts: [],
        },
      ],
    },
    steps,
    quality: { verdict: 'ok' },
  };
}

function cardOf(scores, harnessId) {
  return (scores.harnesses || []).find((card) => card.harnessId === harnessId);
}

test('评分：成本未知只用耗时，不把未知当 0 进入成本直方图或扣分/加分', () => {
  const stepsUnknown = [
    scoringStep('s1', 't1', 100, {
      tokens: 50,
      tokensSource: 'measured',
      costUsd: null,
      costSource: 'unknown',
    }),
    scoringStep('s2', 't1', 300, {
      tokens: 80,
      tokensSource: 'measured',
      costUsd: null,
      costSource: 'unknown',
    }),
  ];
  const stepsBaseline = [scoringStep('s1', 't1', 100), scoringStep('s2', 't1', 300)];
  const stepsLegacyZero = [
    scoringStep('s1', 't1', 100, { tokens: 50, tokensSource: 'measured', costUsd: 0, source: 'measured' }),
    scoringStep('s2', 't1', 300, { tokens: 80, tokensSource: 'measured', costUsd: 0, source: 'measured' }),
  ];
  const baseAt = NOW - 3600_000;
  const unknownScores = buildScorecard([scoringRun('run_score0001', baseAt, stepsUnknown)], {
    now: NOW,
    days: 30,
  });
  const baselineScores = buildScorecard([scoringRun('run_score0002', baseAt, stepsBaseline)], {
    now: NOW,
    days: 30,
  });
  const legacyScores = buildScorecard([scoringRun('run_score0003', baseAt, stepsLegacyZero)], {
    now: NOW,
    days: 30,
  });
  const unknownCard = cardOf(unknownScores, 'alpha');
  const baselineCard = cardOf(baselineScores, 'alpha');
  const legacyCard = cardOf(legacyScores, 'alpha');
  assert.equal(unknownCard.dims.efficiency.score != null, true);
  assert.equal(unknownCard.dims.efficiency.costIncluded, false);
  assert.equal(unknownCard.dims.efficiency.costCoverage, 0);
  assert.ok(unknownCard.coverageNotes.includes('成本未知，仅用耗时'));
  assert.equal(
    unknownCard.dims.efficiency.score,
    baselineCard.dims.efficiency.score,
    '未知费用必须与无费用字段的纯耗时口径完全一致',
  );
  assert.equal(
    legacyCard.dims.efficiency.score,
    baselineCard.dims.efficiency.score,
    '旧记录仅 token 的 measured $0 误报不能参与成本评分',
  );
  assert.equal(legacyCard.dims.efficiency.costIncluded, false);
  assert.equal(unknownScores.exclusions.costMissing >= 2, true);

  const derived = deriveStatsFromRuns([scoringRun('run_score0004', baseAt, stepsUnknown)], {
    now: NOW,
    versions: {},
  });
  let costEntries = 0;
  for (const buckets of derived.stats.values()) {
    for (const bucket of buckets.values()) {
      costEntries += bucket.eff.costM.size + bucket.eff.costE.size;
    }
  }
  assert.equal(costEntries, 0, '成本未知不能写入任何成本直方图档位');

  // 有实测费用时，便宜的成本效率分应明显高于昂贵成本（档位必须按真实档位值归一化）。
  const cheap = scoringRun(
    'run_score0005',
    baseAt,
    [
      scoringStep(
        's1',
        't1',
        100,
        { tokens: 10, tokensSource: 'measured', costUsd: 0.01, costSource: 'measured' },
        'cheap',
      ),
    ],
    'cheap',
  );
  const expensive = scoringRun(
    'run_score0006',
    baseAt + 1000,
    [
      scoringStep(
        's1',
        't1',
        100,
        { tokens: 10, tokensSource: 'measured', costUsd: 100_000, costSource: 'measured' },
        'expensive',
      ),
    ],
    'expensive',
  );
  const measuredScores = buildScorecard([cheap, expensive], { now: NOW, days: 30 });
  const cheapCard = cardOf(measuredScores, 'cheap');
  const expensiveCard = cardOf(measuredScores, 'expensive');
  assert.equal(cheapCard.dims.efficiency.costIncluded, true);
  assert.equal(expensiveCard.dims.efficiency.costIncluded, true);
  assert.ok(
    cheapCard.dims.efficiency.score > expensiveCard.dims.efficiency.score + 0.02,
    `${cheapCard.dims.efficiency.score} vs ${expensiveCard.dims.efficiency.score}`,
  );
});

function compareRun(id, budget) {
  const at = '2026-12-20T10:00:00.000Z';
  return {
    id,
    projectId: 'prj_aaaaaaaa11111111',
    mode: 'broadcast',
    kind: 'run',
    state: 'COMPLETED',
    outcome: 'ok',
    prompt: '做一次任务',
    note: '',
    cwd: '/ws/a',
    workspace: '/ws/a',
    harnessIds: ['workbuddy'],
    createdAt: at,
    startedAt: at,
    endedAt: '2026-12-20T10:01:00.000Z',
    steps: [],
    graph: { tasks: [] },
    synthesis: { output: '结论' },
    budget,
  };
}

test('对比/矩阵/统计/报告/导出/公共投影：费用未知统一显示未知（API 未返回计价），不显示 $0', () => {
  const unknownBudget = {
    tokens: { value: 1200, source: 'measured', note: 'Harness 回报的 token 用量' },
    cost: { value: null, source: 'unknown', note: '费用未知（API 未返回计价）' },
  };
  const measuredBudget = {
    tokens: { value: 1500, source: 'measured', note: 'Harness 回报的 token 用量' },
    cost: { value: 0.02, source: 'measured', note: 'Harness 回报的费用' },
  };
  const left = compareRun('run_cmpu0001', unknownBudget);
  const right = compareRun('run_cmpu0002', measuredBudget);
  const cmp = compareRuns(left, right);
  assert.equal(cmp.tokens.left.value, 1200);
  assert.equal(cmp.tokens.left.source, 'measured');
  assert.equal(cmp.cost.left.value, null);
  assert.equal(cmp.cost.left.source, 'unknown');
  assert.equal(cmp.cost.delta, null, '任一侧未知不计算虚假 delta');
  assert.equal(cmp.cost.deltaSource, 'unknown');
  assert.equal(compareRuns(left, right).tokens.delta, 300);

  const matrix = buildCompareMatrix([left, right]);
  assert.equal(matrix.runs[0].tokens.value, 1200);
  assert.equal(matrix.runs[0].cost.value, null);
  assert.equal(matrix.runs[0].cost.source, 'unknown');
  assert.match(matrix.runs[0].cost.note, /API 未返回计价/);

  const stats = buildStats([left], { days: 30, now: NOW });
  assert.equal(stats.overall.tokens.known, true);
  assert.equal(stats.overall.tokens.value, 1200);
  assert.equal(stats.overall.cost.known, false);
  assert.equal(stats.overall.cost.value, null);
  assert.match(stats.overall.cost.note, /API 未返回计价/);

  const html = renderRunHtmlReport({ run: left, artifacts: [], exportedAt: '2026-12-28T00:00:00.000Z' });
  assert.ok(html.includes('未知（API 未返回计价）'), 'HTML 报告要显示未知费用人话');
  assert.ok(html.includes('1,200（实测）'));
  assert.equal(html.includes('$0'), false, 'HTML 报告不能把未知费用显示成 $0');

  const md = renderReport({
    run: left,
    artifacts: [],
    knowledge: [],
    exportedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.match(md, /费用：未知（API 未返回计价）/);
  assert.match(md, /Token 用量：1,200（实测）/);
  assert.equal(md.includes('$0'), false);

  const legacyPub = publicRun({
    ...left,
    budget: {
      tokens: { value: 1200, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
      usage: [
        {
          key: 'maxCostUsd',
          label: '费用',
          unit: 'USD',
          limit: null,
          used: 0,
          source: 'measured',
          status: 'unset',
          note: 'Harness 回报的 token 用量',
          text: '$0.0000',
        },
      ],
    },
  });
  assert.equal(legacyPub.budget.cost.value, null);
  assert.equal(legacyPub.budget.cost.source, 'unknown');
  const legacyCostRow = legacyPub.budget.usage.find((row) => row.key === 'maxCostUsd');
  assert.equal(legacyCostRow.used, null);
  assert.equal(legacyCostRow.source, 'unknown');
  assert.equal(legacyCostRow.text, '未知');

  const measuredZeroPub = publicRun({
    ...left,
    budget: {
      tokens: { value: 10, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0, source: 'measured', note: 'Harness 回报的费用' },
    },
  });
  assert.equal(measuredZeroPub.budget.cost.value, 0);
  assert.equal(measuredZeroPub.budget.cost.source, 'measured');

  const mcp = formatRun(left);
  assert.match(mcp, /费用 未知（API 未返回计价）/);
  assert.match(mcp, /Token 1200（实测）/);
  assert.equal(mcp.includes('$0'), false);

  const usageUnknown = summarizeUsage({
    tokens: null,
    costUsd: null,
    source: 'measured',
    costSource: 'unknown',
  });
  assert.equal(Object.hasOwn(usageUnknown, 'tokens'), false, '公共图投影不能把 null 用量变成 0');
  assert.equal(Object.hasOwn(usageUnknown, 'costUsd'), false);
  assert.equal(usageUnknown.costSource, 'unknown');
  const usageTokensOnly = summarizeUsage({
    tokens: { value: 120, source: 'measured' },
    costUsd: 0,
    source: 'measured',
    costSource: 'unknown',
  });
  assert.equal(usageTokensOnly.tokens, 120);
  assert.equal(Object.hasOwn(usageTokensOnly, 'costUsd'), false);
});

test('前端文案：费用未知显示未知（API 未返回计价），fmt/money/delta 不把 null 显示成 0', () => {
  setLocale('zh');
  const costRow = {
    key: 'maxCostUsd',
    label: '费用',
    limit: 1.5,
    used: null,
    source: 'unknown',
    status: 'unknown',
    note: '',
    text: '未知',
  };
  assert.equal(budgetRowValue(costRow), '未知（API 未返回计价）');
  assert.equal(budgetRowNote(costRow), '费用未知（API 未返回计价）');
  assert.equal(fmtCost(null), '未知');
  assert.equal(fmtCost(''), '未知');
  assert.equal(fmtTokens(null), '未知');
  assert.equal(fmtTokens('  '), '未知');
  assert.equal(costValueText({ value: null, source: 'unknown', note: '' }), '未知（API 未返回计价）');
  assert.equal(moneyText(null), '未知');
  assert.equal(moneyText(''), '未知');
  assert.equal(moneyText(0), '$0');
  assert.equal(deltaText(null, moneyText), '未知');

  setLocale('en');
  assert.equal(t('未知（API 未返回计价）'), 'Unknown (API did not report pricing)');
  assert.equal(t('费用未知（API 未返回计价）'), 'Cost unknown (API did not report pricing)');
  assert.match(
    t('使用不返回计价的 API（如学校 API）时费用显示未知（API 未返回计价），可用 Token/时长上限控制成本。'),
    /Token or duration/,
  );
  setLocale('zh');
});
