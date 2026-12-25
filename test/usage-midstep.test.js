/**
 * P1-3 阶段 A1：更多 Harness 的 usage 解析与步骤中途熔断。
 *
 * 守住的边界：
 * - 纯文本输出只解析可靠格式（Codex `tokens used`、Aider 页脚），分片任意切分结果一致；
 * - 无价格不编造费用（保持 unknown），有 Aider 自报费用标 estimated；
 * - runner 在 onUsage 返回 stop 时立刻终止长步骤（不等待步骤自然结束）；
 * - 编排层流式入账不重复计数，按 stop / ask / degrade 现有语义落地；
 * - 没有 usage 数据时绝不触发熔断。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { createUsageScanner, usageSupportFor } from '../src/usage-parser.js';
import { executeHarness } from '../src/runner.js';
import { Orchestrator } from '../src/orchestrator.js';
import { finalVerdict } from '../src/orchestrator/final-verdict.js';
import { Store } from '../src/store.js';
import { ProjectUsageStore } from '../src/project-usage.js';

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-budget-mid-${randomUUID()}.json`);
  t.after(() => {
    for (const target of [file, `${file}.usage.json`]) {
      try {
        fs.unlinkSync(target);
      } catch {
        /* 文件可能还没落盘 */
      }
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 目录可能没建起来 */
    }
  });
  return new Store(file);
}

function nodeHarness(patch = {}) {
  return {
    id: 'test-plain',
    name: '测试 CLI',
    monogram: 'TP',
    command: process.execPath,
    args: ['-e', 'process.stdout.write("ok")'],
    promptTransport: 'stdin',
    streamFormat: 'plain',
    timeoutMs: 20_000,
    ...patch,
  };
}

function scriptHarness(id, script, patch = {}) {
  return nodeHarness({
    id,
    name: id,
    args: ['-e', script],
    ...patch,
  });
}

test('A1 usage scanner：Codex `tokens used` 两行格式与单行格式，分片一致', () => {
  const text = 'OpenAI Codex v0.1\nanswer\nhook: Stop\ntokens used\n1,694\n';
  for (const size of [1, 3, 17, text.length]) {
    const calls = [];
    const scanner = createUsageScanner('codex', { onUsage: (info) => calls.push(info) });
    for (let index = 0; index < text.length; index += size) scanner.push(text.slice(index, index + size));
    scanner.flush();
    assert.equal(calls.length, 1, `分片 ${size} 只上报一次`);
    assert.equal(calls[0].tokens, 1694);
    assert.equal(calls[0].costUsd, null);
    assert.equal(calls[0].source, 'measured');
  }
  const single = [];
  const scanner = createUsageScanner('codex', { onUsage: (info) => single.push(info) });
  scanner.push('tokens used: 2,500\n');
  scanner.flush();
  assert.equal(single.at(-1).tokens, 2500);
});

test('A1 usage scanner：Aider 页脚解析 Token 与 session 费用（费用标 estimated）', () => {
  const text = 'Aider v0.80\n完成\nTokens: 6.6k sent, 176 received.\nCost: $0.02 message, $0.03 session.\n';
  for (const size of [1, 5, 23, text.length]) {
    const calls = [];
    const scanner = createUsageScanner('aider', { onUsage: (info) => calls.push(info) });
    for (let index = 0; index < text.length; index += size) scanner.push(text.slice(index, index + size));
    scanner.flush();
    const last = calls.at(-1);
    assert.equal(last.tokens, 6776);
    assert.equal(last.costUsd, 0.03);
    assert.equal(last.source, 'measured');
    assert.equal(last.costSource, 'estimated');
    assert.match(last.costNote, /估算|账单/);
  }
  // 真实 Aider 输出把 Token 与费用打在**同一行**，并可能带千分位 / request 字样。
  const combined =
    'Aider v0.80\n完成\nTokens: 12,345 sent, 678 received. Cost: $0.02 request, $0.05 session.\n';
  for (const size of [1, 7, combined.length]) {
    const calls = [];
    const scanner = createUsageScanner('aider', { onUsage: (info) => calls.push(info) });
    for (let index = 0; index < combined.length; index += size) {
      scanner.push(combined.slice(index, index + size));
    }
    scanner.flush();
    const last = calls.at(-1);
    assert.equal(last.tokens, 13023);
    assert.equal(last.costUsd, 0.05);
    assert.equal(last.costSource, 'estimated');
  }
});

test('A1 usage scanner：超长行/乱码不崩溃、不触发误报，之后仍可解析有效行', () => {
  const calls = [];
  const scanner = createUsageScanner('codex', { onUsage: (info) => calls.push(info) });
  scanner.push(`${'x'.repeat(100_000)}\n`);
  scanner.push('tokens used\nnot-a-number\n');
  scanner.push('tokens used\n42\n');
  scanner.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tokens, 42);
});

test('A1 runner：Codex 纯文本回报 Token，不回报费用（cost 保持 unknown）；正文里的同名行不算数', async () => {
  const harness = scriptHarness(
    'codex',
    'process.stdout.write("answer with tokens used\\n42\\n"); process.stderr.write("answer\\ntokens used\\n1,694\\n");',
  );
  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.usage.tokens, 1694);
  assert.equal(result.usage.source, 'measured');
  assert.equal(result.usage.costUsd, null);
  assert.equal(result.usage.costSource, 'unknown');
});

test('A1 runner：Aider 纯文本回报 Token 与估算费用', async () => {
  const harness = scriptHarness(
    'aider',
    'process.stdout.write("完成\\nTokens: 6.6k sent, 176 received.\\nCost: $0.02 message, $0.03 session.\\n");',
  );
  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.usage.tokens, 6776);
  assert.equal(result.usage.source, 'measured');
  assert.equal(result.usage.costUsd, 0.03);
  assert.equal(result.usage.costSource, 'estimated');
});

test('A1 runner 中途熔断：usage 超限回调返回 stop 时立即终止长步骤', async () => {
  const script = `
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', usage: { input_tokens: 80, output_tokens: 40 }, content: [{ type: 'text', text: '开始\\n' }] }
    }) + '\\n');
    setTimeout(() => { process.stdout.write('太晚了\\n'); }, 10000);
  `;
  const harness = nodeHarness({
    id: 'workbuddy',
    name: 'WorkBuddy',
    args: ['-e', script],
    streamFormat: 'claude-json',
  });
  const seen = [];
  const startedAt = Date.now();
  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    onUsage: (info) => {
      seen.push(info);
      if (Number(info.tokens) > 100) {
        return {
          stop: true,
          action: 'stop',
          reason: 'budget_exceeded',
          error: '预算用尽（Token 用量 120 / 100 token），已终止当前步骤',
        };
      }
      return undefined;
    },
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(seen.length >= 1);
  assert.equal(result.state, 'CANCELLED');
  assert.equal(result.reason, 'budget_exceeded');
  assert.match(result.error, /预算用尽/);
  assert.equal(result.usage.tokens, 120);
  assert.ok(elapsed < 4000, `应在返回 stop 后立即终止，实际耗时 ${elapsed}ms`);
});

test('A1 runner 不误杀：没有 usage 上报时不触发熔断', async () => {
  const harness = scriptHarness('gemini', 'setTimeout(() => process.stdout.write("正常完成\\n"), 200);', {
    args: ['-e', 'setTimeout(() => process.stdout.write("正常完成\\n"), 200);'],
  });
  let calls = 0;
  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    onUsage: () => {
      calls += 1;
      return { stop: true, reason: 'budget_exceeded', error: '不该触发' };
    },
  });
  assert.equal(calls, 0, '没有 usage 数据时不能调用预算判定');
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.output, /正常完成/);
});

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots, extra = {}) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots, ...extra },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

async function waitRun(store, id, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = store.get(id);
    if (run && TERMINAL_STATES.has(run.state)) return run;
    if (Date.now() > deadline) throw new Error('运行没有在预期时间内结束');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('A1 编排层流式熔断（stop）：只计增量不重复入账，运行取消且落审计备注', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('dsh', 'DSH')];
  const calls = [];
  const usageStore = new ProjectUsageStore(`${store.file}.usage.json`);
  let seenStop = null;

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    projectUsage: usageStore,
    execute: async ({ onUsage }) => {
      calls.push('start');
      const first = onUsage({ tokens: 200, costUsd: null, source: 'measured' });
      calls.push(first ? 'stop-first' : 'continue-first');
      const second = onUsage({ tokens: 300, costUsd: null, source: 'measured' });
      seenStop = second || null;
      calls.push('after-second');
      // 模拟 runner 收到 stop 后立即终止并返回 CANCELLED。
      return {
        state: 'CANCELLED',
        reason: second?.reason || 'budget_exceeded',
        error: second?.error || '预算用尽',
        output: '',
        exitCode: null,
        durationMs: 20,
        truncated: false,
        stdinMode: false,
        usage: { tokens: 300, costUsd: null, source: 'measured', costSource: 'unknown', note: '' },
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '长步骤',
    harnessIds: ['dsh'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'stop', limits: { maxTokens: 250 } },
  });
  const run = await waitRun(store, started.id);

  assert.ok(seenStop?.stop, '超过预算后必须给 runner 返回 stop');
  assert.equal(seenStop.reason, 'budget_exceeded');
  assert.equal(calls.includes('after-second'), true);
  assert.equal(run.cancelled, true);
  assert.equal(run.budget.decision?.action, 'stop');
  assert.match(String(run.note || ''), /预算用尽/);
  assert.equal(run.budget.tokens.value, 300, '流式 200 + 增量 100，不能重复加总成 500/800');
  const step = run.steps[0];
  assert.equal(step.state, 'CANCELLED');
  assert.equal(step.reason, 'budget_exceeded');
  assert.match(String(step.error || ''), /预算用尽/);

  const ledger = usageStore.summary('prj_default0000', { now: Date.now() });
  assert.equal(ledger.month.tokens.value, 300, '项目累计按运行记录一次');
});

test('A1 编排层流式熔断（degrade）：及时标记降级、不打断当前步骤，阻止新任务与汇总', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('dsh', 'DSH')];
  let stopAction = 'none';
  let synthCalled = false;

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ onUsage, prompt }) => {
      if (String(prompt || '').includes('汇总')) {
        synthCalled = true;
        return {
          state: 'COMPLETED',
          reason: 'ok',
          output: '汇总',
          exitCode: 0,
          durationMs: 5,
          error: '',
          truncated: false,
          stdinMode: false,
        };
      }
      const directive = onUsage({ tokens: 500, costUsd: null, source: 'measured' });
      stopAction = directive?.action || 'continued';
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '已有部分产出',
        exitCode: 0,
        durationMs: 20,
        error: '',
        truncated: false,
        stdinMode: false,
        usage: { tokens: 500, costUsd: null, source: 'measured', costSource: 'unknown', note: '' },
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '长步骤降级',
    harnessIds: ['dsh'],
    mode: 'broadcast',
    synthesize: true,
    cwd: roots[0],
    budget: { policy: 'degrade', limits: { maxTokens: 100 } },
  });
  const run = await waitRun(store, started.id);

  assert.equal(stopAction, 'continued', '降级不打断眼前正在跑的长步骤');
  assert.equal(run.cancelled, false, '降级不是取消');
  assert.equal(run.budget.decision?.action, 'degrade');
  assert.equal(run.budget.degraded?.skipSynthesis, true);
  assert.match(String(run.note || ''), /预算用尽/);
  assert.match(String(run.note || ''), /跳过最终汇总|已有产出/);
  assert.equal(synthCalled, false, '降级必须跳过最终汇总');
  assert.equal(run.budget.tokens.value, 500, '流式入账 500，结束后不重复累加');
  assert.equal(run.state, 'COMPLETED', '已产出的步骤不能因降级被判失败');
});

test('A1 最终判定：降级中止的步骤已有产出时记部分完成而不是失败', () => {
  const verdict = finalVerdict({
    run: {
      cancelled: false,
      steps: [
        {
          state: 'CANCELLED',
          reason: 'budget_degraded',
          output: '部分产出',
          deliverable: true,
        },
      ],
    },
  });
  assert.equal(verdict.state, 'COMPLETED');
  assert.equal(verdict.outcome, 'partial');
  const empty = finalVerdict({
    run: {
      cancelled: false,
      steps: [{ state: 'CANCELLED', reason: 'budget_degraded', output: '', deliverable: true }],
    },
  });
  assert.equal(empty.state, 'FAILED');
});

test('A1 编排层流式熔断（ask）：暂停等授权，授权后继续', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('dsh', 'DSH')];
  const ref = { runId: '' };
  let usageDirective = null;

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ onUsage }) => {
      usageDirective = onUsage({ tokens: 300, costUsd: null, source: 'measured' });
      return {
        state: 'CANCELLED',
        reason: usageDirective?.reason || 'budget_paused',
        error: usageDirective?.error || '预算用尽，等待授权',
        output: '',
        exitCode: null,
        durationMs: 20,
        truncated: false,
        stdinMode: false,
        usage: { tokens: 300, costUsd: null, source: 'measured', costSource: 'unknown', note: '' },
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '长步骤等授权',
    harnessIds: ['dsh'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'ask', limits: { maxTokens: 100 } },
  });
  ref.runId = started.id;
  // 等待进入暂停态（execute 在 start 之后异步开跑）。
  let run = null;
  for (let i = 0; i < 200; i += 1) {
    run = store.get(ref.runId);
    if (run?.budget?.paused === true || TERMINAL_STATES.has(run?.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(usageDirective?.stop, true);
  assert.equal(usageDirective?.action, 'pause');
  assert.equal(run.budget.paused, true);
  assert.equal(run.state, 'RUNNING');
  const granted = orchestrator.grantBudget(ref.runId, { maxTokens: 500 });
  assert.ok(granted.applied.length > 0);
  const done = await waitRun(store, ref.runId);
  assert.equal(done.cancelled, false);
  assert.equal(done.budget.tokens.value, 300);
});

test('A1 编排层：流式 ask 暂停期间用户取消，不会永久挂起且记为用户取消', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('dsh', 'DSH')];
  const ref = { runId: '' };
  let usageDirective = null;
  let releaseStart;
  const startedReady = new Promise((resolve) => {
    releaseStart = resolve;
  });

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ onUsage }) => {
      await startedReady;
      usageDirective = onUsage({ tokens: 300, costUsd: null, source: 'measured' });
      // 模拟用户在暂停挂起后立刻点停止：cancel() 会 settle 清掉等待者，
      // 随后 runner 才带着 budget_paused 收尾。修复前这里会再建 waiter 永久挂起。
      orchestrator.cancel(ref.runId);
      return {
        state: 'CANCELLED',
        reason: usageDirective?.reason || 'budget_paused',
        error: usageDirective?.error || '预算用尽，等待授权',
        output: '',
        exitCode: null,
        durationMs: 20,
        truncated: false,
        stdinMode: false,
        usage: { tokens: 300, costUsd: null, source: 'measured', costSource: 'unknown', note: '' },
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '暂停后取消',
    harnessIds: ['dsh'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'ask', limits: { maxTokens: 100 } },
  });
  ref.runId = started.id;
  releaseStart();
  const done = await waitRun(store, started.id, 2000);

  assert.equal(usageDirective?.action, 'pause');
  assert.equal(done.state, 'CANCELLED');
  assert.equal(done.cancelled, true);
  assert.equal(done.steps?.[0]?.reason, 'cancelled_by_user', '用户取消不能被误写成预算用尽');
});

test('A1 汇总同样接入流式熔断与剩余超时夹紧，且用量不重复入账', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let synthesisSeen = null;
  let synthTimeout = 0;

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt, onUsage, timeoutMs }) => {
      if (String(prompt || '').includes('你是这次协作的汇总者')) {
        synthTimeout = Number(timeoutMs) || 0;
        const first = onUsage({ tokens: 500, costUsd: null, source: 'measured' });
        const second = onUsage({ tokens: 1500, costUsd: null, source: 'measured' });
        synthesisSeen = second || { action: first?.action || 'continue' };
        return {
          state: 'CANCELLED',
          reason: second?.reason || 'budget_exceeded',
          error: second?.error || '预算用尽，已终止当前步骤',
          output: '',
          exitCode: null,
          durationMs: 20,
          truncated: false,
          stdinMode: false,
          usage: { tokens: 1500, costUsd: null, source: 'measured', costSource: 'unknown', note: '' },
        };
      }
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: `${harness.name} 的产出`,
        exitCode: 0,
        durationMs: 10,
        error: '',
        truncated: false,
        stdinMode: false,
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '汇总也要守预算',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'a',
    cwd: roots[0],
    budget: { policy: 'stop', limits: { maxTokens: 1000, maxDurationMs: 10_000 } },
  });
  const run = await waitRun(store, started.id);

  assert.equal(synthesisSeen?.stop, true, '汇总流式超限也必须让 runner 立刻终止');
  assert.equal(synthesisSeen?.reason, 'budget_exceeded');
  assert.ok(synthTimeout > 0 && synthTimeout <= 10_000, '汇总超时也要受剩余总时长预算夹紧');
  assert.equal(run.cancelled, true);
  assert.equal(run.synthesis.state, 'CANCELLED');
  assert.equal(run.synthesis.reason, 'budget_exceeded');
  assert.equal(run.budget.tokens.value, 1500, '汇总用量按增量入账，不重复乘二');
  assert.match(String(run.note || ''), /预算用尽/);
});

test('A1 编排层没有 usage 数据时不触发熔断', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('gemini', 'Gemini')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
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
      usage: { tokens: null, costUsd: null, source: 'unknown', costSource: 'unknown', note: '' },
    }),
  });
  const started = await orchestrator.start({
    prompt: '没有 usage',
    harnessIds: ['gemini'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'stop', limits: { maxTokens: 1 } },
  });
  const run = await waitRun(store, started.id);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.cancelled, false);
  assert.equal(run.budget.unknown.includes('maxTokens'), true);
  assert.equal(usageSupportFor(harnesses[0]).tokens, 'none');
});
