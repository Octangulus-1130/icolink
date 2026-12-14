/**
 * T-102：四种协作模式的集成回归。
 *
 * 全部用真实 Store + 注入的假执行器跑完整编排，不 mock 编排函数本身：
 * 这样「谁被执行了、顺序如何、最终状态是什么」都由真实代码路径决定。
 * 覆盖广播 5 项、接力 5 项、圆桌 6 项、主管 9 项。
 *
 * 现有 orchestrator.test.js 只覆盖汇总重试循环和少量纯函数，没有按模式
 * 逐项压过；这是 T-102 要求的补充，不是重复。
 *
 * 用户本轮指令原文：「B06、B07 先推进，完成后一起上传」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

const SYNTH_MARK = '你是这次协作的汇总者';
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-modes-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能没落盘 */
    }
    // P-301 之后每条运行单独落一个文件，清理时也要带走这个目录。
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 目录可能没建起来 */
    }
  });
  return new Store(file);
}

function fakeConfig(harnesses, roots) {
  return {
    settings: { maxConcurrent: 4, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

async function waitRun(store, id) {
  for (let index = 0; index < 600; index += 1) {
    const run = store.get(id);
    if (run && TERMINAL.has(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

/** 造一次真实运行：Store、Orchestrator、等待收尾都由这里统一处理。 */
function bench(t, { harnesses, execute, maxConcurrent = 4 }) {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute,
  });
  if (maxConcurrent !== 4) orchestrator.sem.setLimit(maxConcurrent);
  return {
    store,
    roots,
    async run(input) {
      const started = await orchestrator.start({
        cwd: roots[0],
        harnessIds: harnesses.map((item) => item.id),
        ...input,
      });
      return waitRun(store, started.id);
    },
  };
}

const ok = (harness, text = `${harness.name} 的产出`) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: text,
  exitCode: 0,
  durationMs: 4,
  error: '',
  truncated: false,
  stdinMode: false,
});

const failed = (harness, extra = {}) => ({
  state: 'FAILED',
  reason: 'exit_code',
  output: '',
  exitCode: 2,
  durationMs: 4,
  error: '退出码 2',
  truncated: false,
  stdinMode: false,
  ...extra,
});

const timedOut = () => ({
  state: 'TIMED_OUT',
  reason: 'timeout_idle',
  output: '',
  exitCode: null,
  durationMs: 50,
  error: '超时（30 秒没有新输出）',
  truncated: false,
  stdinMode: false,
});

const empty = () => ({
  state: 'FAILED',
  reason: 'empty_output',
  output: '',
  exitCode: 0,
  durationMs: 4,
  error: '没有输出',
  truncated: false,
  stdinMode: false,
});

/* ── 广播 ───────────────────────────────────────────── */

test('T-102 广播：正常并行执行，三份产出都落到 COMPLETED', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const seen = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      seen.push(harness.id);
      return ok(harness);
    },
  });
  const run = await env.run({ prompt: '做点事', mode: 'broadcast', synthesize: false });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'ok');
  assert.equal(run.steps.length, 3);
  assert.deepEqual(
    run.steps.map((step) => step.state),
    ['COMPLETED', 'COMPLETED', 'COMPLETED'],
  );
  assert.deepEqual(seen.sort(), ['a', 'b', 'c']);
  assert.deepEqual(run.failures, []);
});

test('T-102 广播：单个 Harness 失败，任务仍是 COMPLETED + partial', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => (harness.id === 'b' ? failed(harness) : ok(harness)),
  });
  const run = await env.run({ prompt: '做点事', mode: 'broadcast', synthesize: false });

  assert.equal(run.state, 'COMPLETED', '一个人挂了不该把整次任务判成失败');
  assert.equal(run.outcome, 'partial');
  assert.equal(run.failures.length, 1);
  assert.equal(run.failures[0].harnessId, 'b');
  assert.equal(run.failures[0].reason, 'exit_code');
  assert.equal(run.steps.find((step) => step.harnessId === 'a').state, 'COMPLETED');
});

test('T-102 广播：多个 Harness 超时，超时是独立状态而不是普通失败', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => (harness.id === 'c' ? ok(harness) : timedOut()),
  });
  const run = await env.run({ prompt: '做点事', mode: 'broadcast', synthesize: false });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'partial');
  const timeouts = run.failures.filter((item) => item.state === 'TIMED_OUT');
  assert.equal(timeouts.length, 2);
  assert.deepEqual(timeouts.map((item) => item.harnessId).sort(), ['a', 'b']);
});

test('T-102 广播：只有一份成功时，汇总只拿这一份，不把报错当答案', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  let synthPrompt = '';
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (prompt.includes(SYNTH_MARK)) {
        synthPrompt = prompt;
        return ok(harness, '合并后的结论');
      }
      if (harness.id === 'a') return ok(harness, '唯一可用产出-7f21');
      return failed(harness, { error: '报错正文-f91c' });
    },
  });
  const run = await env.run({ prompt: '做点事', mode: 'broadcast', synthesize: true });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'partial');
  assert.match(synthPrompt, /唯一可用产出-7f21/);
  assert.doesNotMatch(synthPrompt, /报错正文-f91c/, '失败步骤的 error 不该进汇总材料');
  assert.equal(run.synthesis.state, 'COMPLETED');
});

test('T-102 广播：汇总者失败会换人重试，并留下 RETRYING 事件', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (!prompt.includes(SYNTH_MARK)) return ok(harness);
      if (harness.id === 'a') return empty();
      return ok(harness, '第二个人给的结论');
    },
  });
  const run = await env.run({
    prompt: '做点事',
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'a',
  });

  assert.equal(run.synthesis.state, 'COMPLETED');
  assert.equal(run.synthesis.attempt, 2);
  assert.equal(run.retry.fromId, 'a');
  assert.equal(run.retry.toId, 'b');
  assert.ok(
    run.events.some((event) => event.state === 'RETRYING' && event.reason === 'synthesis_retry'),
    '换人重试必须是一个可见状态，不能只是 note 里的一句话',
  );
});

/* ── 接力 ───────────────────────────────────────────── */

test('T-102 接力：上一棒产出确实传进下一棒，最后一棒不再汇总', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const calls = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      calls.push({ id: harness.id, prompt });
      return ok(harness, `第${harness.id}棒产出`);
    },
  });
  const run = await env.run({ prompt: '接力做点事', mode: 'relay', synthesize: true });

  assert.deepEqual(
    calls.map((item) => item.id),
    ['a', 'b', 'c'],
    '接力必须按名单顺序执行',
  );
  assert.match(calls[1].prompt, /第a棒产出/, '第二棒没看到第一棒的产出');
  assert.match(calls[2].prompt, /第b棒产出/, '第三棒没看到第二棒的产出');
  assert.equal(run.synthesis, null, '接力最后一棒就是成品，不该再跑汇总');
  assert.equal(run.state, 'COMPLETED');
});

test('T-102 接力：中间环节失败就停住，后面的人不再被启动', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const called = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      called.push(harness.id);
      return harness.id === 'b' ? failed(harness) : ok(harness);
    },
  });
  const run = await env.run({ prompt: '接力做点事', mode: 'relay', synthesize: false });

  assert.deepEqual(called, ['a', 'b'], '第三棒不该在第二棒失败后继续跑');
  assert.equal(run.steps.length, 2);
  assert.match(run.note, /接力在这里停下/);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'partial');
});

test('T-102 接力：中间环节超时同样中止，原因记为 TIMED_OUT', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const called = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      called.push(harness.id);
      return harness.id === 'b' ? timedOut() : ok(harness);
    },
  });
  const run = await env.run({ prompt: '接力做点事', mode: 'relay', synthesize: false });

  assert.deepEqual(called, ['a', 'b']);
  assert.equal(run.failures[0].state, 'TIMED_OUT');
  assert.equal(run.outcome, 'partial');
});

test('T-102 接力：输出为空时停下，并说明是「没有产出」', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => (harness.id === 'b' ? empty() : ok(harness)),
  });
  const run = await env.run({ prompt: '接力做点事', mode: 'relay', synthesize: false });

  assert.match(run.note, /没有产出/);
  assert.equal(run.failures[0].reason, 'empty_output');
  assert.equal(run.state, 'COMPLETED');
});

test('T-102 接力：参与者名单按运行快照，换配置不串到已完成的运行', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => ok(harness),
  });
  const first = await env.run({ prompt: '第一次', mode: 'relay', synthesize: false });
  assert.deepEqual(first.harnessIds, ['a', 'b']);

  // 换掉配置里的第二棒，再跑一次。旧运行是历史记录，不能跟着变。
  harnesses[1] = makeHarness('c', '丙');
  const second = await env.run({ prompt: '第二次', mode: 'relay', synthesize: false });

  assert.deepEqual(first.harnessIds, ['a', 'b']);
  assert.deepEqual(second.harnessIds, ['a', 'c']);
  assert.deepEqual(
    first.steps.map((step) => step.harnessId),
    ['a', 'b'],
  );
  assert.deepEqual(
    second.steps.map((step) => step.harnessId),
    ['a', 'c'],
  );
});

/* ── 圆桌 ───────────────────────────────────────────── */

test('T-102 圆桌：全员在最后一行给出 [共识]，第一轮就收束', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = 0;
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      calls += 1;
      return ok(harness, '结论\n[共识]');
    },
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 4,
    synthesize: false,
  });

  assert.equal(calls, 2, '全员共识后不该继续跑第 2 轮');
  assert.equal(run.steps.length, 2);
  assert.match(run.note, /第 1 轮全员给出 \[共识\]/);
});

test('T-102 圆桌：部分同意时按最大轮数继续', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = 0;
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      calls += 1;
      return ok(harness, harness.id === 'a' ? '结论\n[共识]' : '结论\n[待议]');
    },
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
  });

  assert.equal(calls, 4);
  assert.equal(run.steps.length, 4);
  assert.equal(run.note, '', '没达成共识就不该写「提前结束」');
});

test('T-102 圆桌：全员异议时跑满轮数', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => ok(harness, '结论\n[待议]'),
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
  });

  assert.equal(run.steps.length, 4);
  assert.deepEqual([...new Set(run.steps.map((step) => step.round))], [1, 2]);
});

test('T-102 圆桌：有人超时就不算全员共识，即使其余人同意', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  let calls = 0;
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      calls += 1;
      if (harness.id === 'b') return timedOut();
      return ok(harness, '结论\n[共识]');
    },
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
  });

  assert.equal(calls, 4, '缺席者不能让别人更容易凑成共识');
  assert.equal(run.steps.length, 4);
  assert.equal(run.outcome, 'partial');
  assert.equal(run.failures.length, 2, '每一轮的超时都要留下记录');
});

test('T-102 圆桌：正文提到 [共识]、最后一行却是 [待议]，不能提前结束', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => ok(harness, '前面大家都提到过 [共识]。\n最终结论：仍然分歧\n[待议]'),
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
  });

  assert.equal(run.steps.length, 4, '只看最后结论，正文里的标记不作数');
});

test('T-102 圆桌：最大轮数 12 时轮次编号与步数完全一致', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => ok(harness, '结论\n[待议]'),
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 12,
    synthesize: false,
  });

  assert.equal(run.rounds, 12);
  assert.equal(run.steps.length, 24);
  const rounds = [...new Set(run.steps.map((step) => step.round))].sort((a, b) => a - b);
  assert.deepEqual(rounds, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(Math.max(...run.steps.map((step) => step.round)), run.rounds);
});

test('R05 圆桌预算降级：不再开新轮、不是取消、按降级计划跳过汇总', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const calls = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      calls.push({ id: harness.id, synth: String(prompt || '').includes(SYNTH_MARK) });
      // 每人 600 字：第 1 轮结束时累计 1200 字，超过 1000 的上限。
      return ok(harness, `${harness.name}：${'论'.repeat(596)}`);
    },
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 4,
    synthesize: true,
    budget: { policy: 'degrade', limits: { maxOutputChars: 1000 } },
  });

  assert.equal(calls.length, 2, '第 1 轮跑完就降级，不再开第 2 轮');
  assert.equal(run.steps.length, 2);
  assert.ok(!run.cancelled, '降级不是取消');
  assert.equal(
    calls.filter((item) => item.synth).length,
    0,
    'maxOutputChars 的降级计划要求跳过汇总，策略层必须照办',
  );
  assert.match(String(run.note), /预算用尽/);
  assert.match(String(run.note), /跳过最终汇总/);
});

test('R05 圆桌预算停止：标记取消，不再派发也不汇总', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const calls = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      calls.push({ id: harness.id, synth: String(prompt || '').includes(SYNTH_MARK) });
      return ok(harness, `${harness.name}：${'论'.repeat(596)}`);
    },
  });
  const run = await env.run({
    prompt: '讨论一下',
    mode: 'roundtable',
    rounds: 4,
    synthesize: true,
    budget: { policy: 'stop', limits: { maxOutputChars: 1000 } },
  });

  assert.equal(run.cancelled, true, '停止策略要标记取消');
  assert.equal(calls.filter((item) => item.synth).length, 0, '停止之后不能再起汇总');
  assert.match(String(run.note), /停止策略/);
});

/* ── 主管 ───────────────────────────────────────────── */

const plan = (tasks) => `这是分工：\n${JSON.stringify({ subtasks: tasks })}\n完毕`;

test('T-102 主管：合法分工按人分组执行，主管自己收口', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const workerCalls = [];
  const synthCalls = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(
          harness,
          plan([
            { harness: 'b', title: '数据部分', instruction: '统计一下 7f21' },
            { harness: 'c', title: '结论部分', instruction: '写成一段话 7f21' },
          ]),
        );
      }
      if (prompt.includes(SYNTH_MARK)) {
        synthCalls.push(harness.id);
        return ok(harness, '主管合并后的答案');
      }
      workerCalls.push({ id: harness.id, prompt });
      return ok(harness, `${harness.name} 完成`);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: true });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'ok');
  assert.deepEqual(workerCalls.map((item) => item.id).sort(), ['b', 'c']);
  assert.match(workerCalls.find((item) => item.id === 'b').prompt, /统计一下 7f21/);
  assert.equal(run.synthesis.state, 'COMPLETED');
  assert.deepEqual(synthCalls, ['a'], '主管既拆解又收口，不该换人');
});

test('T-102 主管：缺执行者字段时整份分工被拒，默认停止而不是广播', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const called = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(
          harness,
          plan([
            { title: '漏了执行者', instruction: '不该被静默分给第一个人' },
            { harness: 'b', title: '正常项', instruction: '这个可以跑' },
          ]),
        );
      }
      called.push({ id: harness.id, prompt });
      return ok(harness);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: false });

  assert.match(run.note, /两次都没给出合法的任务图/, '必须说清为什么没按分工跑');
  assert.match(run.note, /缺少执行者/);
  // 默认停止：一个 worker 都不该被叫起来。旧版在这里广播，编程任务里
  // 会让多个 Agent 并发改同一批文件。
  assert.deepEqual(called.map((item) => item.id).sort(), []);
  assert.equal(run.state, 'FAILED');
});

test('T-102 主管：不存在的 Harness 不会被猜成某个人', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙')];
  const called = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(harness, plan([{ harness: 'ghost', title: '幽灵', instruction: 'x 3c11' }]));
      }
      called.push(harness.id);
      return ok(harness);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: false });

  assert.match(run.note, /找不到执行者「ghost」/);
  assert.deepEqual(called, [], '默认停止，不该把这个任务派给任何人');
  assert.equal(run.state, 'FAILED');
});

test('T-102 主管：重复子任务照单执行，不静默去重', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙')];
  const workerCalls = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(
          harness,
          plan([
            { harness: 'b', title: '同一件事', instruction: '重复的任务 5d0a' },
            { harness: 'b', title: '同一件事', instruction: '重复的任务 5d0a' },
          ]),
        );
      }
      workerCalls.push(prompt);
      return ok(harness);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: false });

  assert.equal(workerCalls.length, 2, '两条相同的子任务都要执行');
  assert.equal(run.steps.filter((step) => step.role === 'worker').length, 2);
});

test('T-102 主管：循环依赖被识别出来，不会把队列挂死', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const called = [];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        // 用真实 id 写出环：t1 等 t2，t2 又等 t1。旧版会以「不支持 dependsOn」
        // 整份拒掉；现在依赖是合法的，必须靠环检测拦下来。
        return ok(
          harness,
          plan([
            { id: 't1', harness: 'b', title: 'B', instruction: 'B 依赖 C', dependencies: ['t2'] },
            { id: 't2', harness: 'c', title: 'C', instruction: 'C 依赖 B', dependencies: ['t1'] },
          ]),
        );
      }
      called.push(harness.id);
      return ok(harness);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: false });

  assert.match(run.note, /循环依赖/, '必须明确指出是环，而不是含糊地说分工不合法');
  // 最重要的事实：环不会让队列永远等下去；默认停止，也不广播给 worker。
  assert.equal(TERMINAL.has(run.state), true);
  assert.equal(run.state, 'FAILED');
  assert.deepEqual(called.sort(), [], '规划被拒时不该悄悄改成广播');
});

test('T-102 主管：单个子任务失败，其余结果仍然汇总', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(
          harness,
          plan([
            { harness: 'b', title: '会失败', instruction: '失败项 1a2b' },
            { harness: 'c', title: '会成功', instruction: '成功项 3c4d' },
          ]),
        );
      }
      if (prompt.includes(SYNTH_MARK)) return ok(harness, '汇总了成功项');
      return harness.id === 'b' ? failed(harness) : ok(harness, '成功项产出');
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: true });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'partial');
  assert.equal(run.failures.length, 1);
  assert.equal(run.failures[0].harnessId, 'b');
  assert.equal(run.synthesis.state, 'COMPLETED', '一个人失败不该让汇总整段丢掉');
});

test('T-102 主管：子任务失败不会静默重跑（当前不支持子任务级重试）', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙')];
  let attempts = 0;
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(harness, plan([{ harness: 'b', title: '唯一项', instruction: '只该跑一次 9e8f' }]));
      }
      attempts += 1;
      return failed(harness);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: false });

  // 这条不是「希望如此」，而是把现状钉住：没有重试就不能偷偷重跑一遍，
  // 否则有副作用的子任务会被执行两次。真要支持重试，得先有次数与幂等约定。
  assert.equal(attempts, 1, '子任务被静默重跑了');
  assert.equal(run.steps.find((step) => step.role === 'worker').state, 'FAILED');
  assert.equal(run.state, 'FAILED', '唯一子任务失败，整次任务没有可用产出');
});

test('T-102 主管：汇总者失败时换 worker 重试，主管的拆解仍算发过言', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(harness, plan([{ harness: 'b', title: '执行', instruction: '干活 2b3c' }]));
      }
      if (prompt.includes(SYNTH_MARK)) {
        return harness.id === 'a' ? empty() : ok(harness, 'worker 代打的汇总');
      }
      return ok(harness, 'worker 产出');
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: true });

  assert.equal(run.synthesis.state, 'COMPLETED');
  assert.equal(run.synthesis.attempt, 2);
  assert.equal(run.synthesis.harnessId, 'b');
  assert.equal(run.retry.fromId, 'a');
});

test('T-102 主管：全部子任务成功时，状态与产出都对得上', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a' && prompt.includes('拆解')) {
        return ok(
          harness,
          plan([
            { harness: 'b', title: 'B', instruction: 'B 的活 7a1' },
            { harness: 'c', title: 'C', instruction: 'C 的活 7a2' },
            { harness: 'b', title: 'B2', instruction: 'B 的第二件活 7a3' },
          ]),
        );
      }
      if (prompt.includes(SYNTH_MARK)) return ok(harness, '最终答案');
      return ok(harness, `${harness.name} 的产出`);
    },
  });
  const run = await env.run({ prompt: '整体任务', mode: 'lead', synthesize: true });

  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.outcome, 'ok');
  const workers = run.steps.filter((step) => step.role === 'worker');
  assert.equal(workers.length, 3);
  assert.equal(workers.filter((step) => step.harnessId === 'b').length, 2, '同一人的两件事要各留一条记录');
  assert.equal(run.failures.length, 0);
});
