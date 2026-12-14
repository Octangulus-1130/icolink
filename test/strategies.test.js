/**
 * 协作策略的单元测试（Batch 5）。
 *
 * 广播与接力从编排类里抽出来之后，可以用假的 runStep 直接验证流程：
 * 谁被调用、拿到的上下文、什么情况下提前收尾。这类断言以前只能通过
 * 「起一个真 Orchestrator + 假 runner」间接覆盖。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { runBroadcast, runRelay } from '../src/orchestrator/strategies.js';
import { STATES } from '../src/status.js';

const h = (id, name = id) => ({ id, name });

test('广播：同一句指令并发发给所有人，按需汇总', async () => {
  const calls = [];
  const results = await runBroadcast({
    harnesses: [h('a'), h('b')],
    prompt: '把结论写出来',
    synthesize: true,
    synthesizer: h('a'),
    runStep: async (harness, options) => {
      calls.push({ id: harness.id, prompt: options.prompt });
      return { state: STATES.COMPLETED, output: `${harness.id} 的结果` };
    },
    runSynthesis: async (author, list, prompt) => {
      calls.push({ synthesis: author.id, count: list.length, prompt });
    },
  });

  assert.deepEqual(calls.slice(0, 2), [
    { id: 'a', prompt: '把结论写出来' },
    { id: 'b', prompt: '把结论写出来' },
  ]);
  assert.equal(calls[2].synthesis, 'a');
  assert.equal(calls[2].count, 2, '汇总应看到全部参与者的结果');
  assert.equal(results.length, 2);
});

test('广播：只有一个参与者时不汇总', async () => {
  let synthesized = false;
  await runBroadcast({
    harnesses: [h('a')],
    prompt: 'p',
    synthesize: false,
    synthesizer: h('a'),
    runStep: async () => ({ state: STATES.COMPLETED, output: 'ok' }),
    runSynthesis: async () => {
      synthesized = true;
    },
  });
  assert.equal(synthesized, false);
});

test('接力：上一棒的产出进入下一棒的指令，最后一棒被标出来', async () => {
  const seen = [];
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '起点',
    runStep: async (harness, options) => {
      seen.push({ id: harness.id, prompt: options.prompt, isLast: options.isLast });
      return { state: STATES.COMPLETED, output: `${harness.id} 写的段落` };
    },
    onNote: () => assert.fail('不该写说明'),
    isCancelled: () => false,
  });

  assert.equal(seen.length, 2);
  assert.equal(seen[0].prompt, '起点');
  assert.equal(seen[0].isLast, false);
  assert.match(seen[1].prompt, /上一位参与者（甲）/, '第二棒要带上第一棒的名字');
  assert.match(seen[1].prompt, /a 写的段落/);
  assert.equal(seen[1].isLast, true);
});

test('接力：某一棒失败（含空产出）就停下，后面的棒不再跑', async () => {
  const ran = [];
  const notes = [];
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙'), h('c', '丙')],
    prompt: 'p',
    runStep: async (harness) => {
      ran.push(harness.id);
      // 空产出在编排层会落成 FAILED + empty_output，而不是一条空的 COMPLETED。
      if (harness.id === 'b') return { state: STATES.FAILED, reason: 'empty_output', output: '' };
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    onNote: (note) => notes.push(note),
    isCancelled: () => false,
  });
  assert.deepEqual(ran, ['a', 'b'], '失败之后不应再派下一棒');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /乙\s*没有产出/);
});

test('接力：失败态但被算作 COMPLETED 的空输出，不覆盖上一棒的上下文', async () => {
  const seen = [];
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙'), h('c', '丙')],
    prompt: 'p',
    runStep: async (harness, options) => {
      seen.push({ id: harness.id, prompt: options.prompt });
      if (harness.id === 'b') return { state: STATES.COMPLETED, output: '   ' };
      return { state: STATES.COMPLETED, output: '甲说的话' };
    },
    onNote: () => {},
    isCancelled: () => false,
  });
  assert.equal(seen.length, 3, 'COMPLETED 的空输出只影响上下文，不阻断接力');
  assert.match(seen[2].prompt, /上一位参与者（甲）/, '上一棒仍是真正有产出的那一位');
  assert.match(seen[2].prompt, /甲说的话/);
});

test('接力：预算用尽单独说明，不跟「跑挂」混在一起', async () => {
  const notes = [];
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: 'p',
    runStep: async (harness) => {
      if (harness.id === 'b') {
        return { state: STATES.FAILED, reason: 'budget_exceeded', output: '' };
      }
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    onNote: (note) => notes.push(note),
    isCancelled: () => false,
  });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /预算用尽/);
  assert.doesNotMatch(notes[0], /没有产出/);
});

test('接力：取消后不再派下一棒', async () => {
  let cancelled = false;
  const ran = [];
  await runRelay({
    harnesses: [h('a'), h('b'), h('c')],
    prompt: 'p',
    runStep: async (harness) => {
      ran.push(harness.id);
      cancelled = true; // 第一棒跑完用户点了停止
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    onNote: () => {},
    isCancelled: () => cancelled,
  });
  assert.deepEqual(ran, ['a']);
});

test('圆桌：轮数递减地把别人的发言喂进来，全员 [共识] 时提前收束', async () => {
  const rounds = [];
  const notes = [];
  const { runRoundtable } = await import('../src/orchestrator/strategies.js');
  await runRoundtable({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '讨论',
    rounds: 3,
    synthesize: false,
    synthesizer: h('a'),
    settings: {},
    runStep: async (harness, options) => {
      rounds.push({ id: harness.id, round: options.round, hasPeer: options.hasPeerOutput });
      // 第 1 轮各说各的，第 2 轮才收敛到 [共识]（标记必须在最后一行行尾）。
      const verdict = options.round === 1 ? '[待议]' : '[共识]';
      return { state: STATES.COMPLETED, output: `${harness.id} 的结论 ${verdict}` };
    },
    runSynthesis: async () => assert.fail('不该汇总'),
    budgetGate: null,
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: (note) => notes.push(note),
  });
  // 第 1 轮：两人都没有别人的发言；第 2 轮开始带上 peer
  assert.deepEqual(
    rounds.map((item) => [item.id, item.round, item.hasPeer]),
    [
      ['a', 1, false],
      ['b', 1, false],
      ['a', 2, true],
      ['b', 2, true],
    ],
    '第 1 轮没有共识，第 2 轮全员共识后应停下、不再跑第 3 轮',
  );
  assert.equal(notes.length, 1);
  assert.match(notes[0], /第 2 轮全员给出 \[共识\]/);
});

test('圆桌：轮次预算闸门拒绝时整场结束', async () => {
  let gated = 0;
  let ran = 0;
  const { runRoundtable } = await import('../src/orchestrator/strategies.js');
  await runRoundtable({
    harnesses: [h('a')],
    prompt: 'p',
    rounds: 3,
    synthesize: false,
    synthesizer: h('a'),
    settings: {},
    runStep: async () => {
      ran += 1;
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    runSynthesis: async () => {},
    budgetGate: async () => {
      gated += 1;
      return gated < 2 ? { action: 'continue' } : { action: 'stop' }; // 第二轮开跑前拒绝
    },
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });
  assert.equal(gated, 2, '每轮开跑前都要过一次闸门');
  assert.equal(ran, 1, '被拒绝之后不再派发');
});

test('R05 圆桌：预算降级后不再开新轮，把已有产出交给汇总收尾', async () => {
  let gated = 0;
  const rounds = [];
  const synthesized = [];
  const { runRoundtable } = await import('../src/orchestrator/strategies.js');
  await runRoundtable({
    harnesses: [h('a'), h('b')],
    prompt: '讨论',
    rounds: 4,
    synthesize: true,
    synthesizer: h('a'),
    settings: {},
    runStep: async (harness, options) => {
      rounds.push({ id: harness.id, round: options.round });
      return { state: STATES.COMPLETED, output: `${harness.id} 第 ${options.round} 轮` };
    },
    runSynthesis: async (author, list) => {
      synthesized.push({ author: author.id, count: list.length });
    },
    budgetGate: async () => {
      gated += 1;
      // 第 1 轮开跑前放行，第 2 轮开跑前降级。
      return gated < 2 ? { action: 'continue' } : { action: 'degrade' };
    },
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });

  assert.deepEqual(
    rounds.map((item) => item.round),
    [1, 1],
    '降级之后不再开第 2 轮',
  );
  assert.deepEqual(synthesized, [{ author: 'a', count: 2 }], '已有的一轮产出仍要收尾汇总');
});

test('R05 圆桌：降级发生在第一轮（还没有产出）时不汇总', async () => {
  let ran = 0;
  const { runRoundtable } = await import('../src/orchestrator/strategies.js');
  await runRoundtable({
    harnesses: [h('a')],
    prompt: '讨论',
    rounds: 3,
    synthesize: true,
    synthesizer: h('a'),
    settings: {},
    runStep: async () => {
      ran += 1;
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    runSynthesis: async () => assert.fail('没有产出时不该汇总'),
    budgetGate: async () => ({ action: 'degrade' }),
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });
  assert.equal(ran, 0, '降级在第一轮开跑前就生效');
});

test('R05 圆桌：停止策略不汇总（与降级区分开）', async () => {
  let gated = 0;
  let ran = 0;
  const { runRoundtable } = await import('../src/orchestrator/strategies.js');
  await runRoundtable({
    harnesses: [h('a')],
    prompt: '讨论',
    rounds: 3,
    synthesize: true,
    synthesizer: h('a'),
    settings: {},
    runStep: async () => {
      ran += 1;
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    runSynthesis: async () => assert.fail('停止策略不做汇总'),
    budgetGate: async () => {
      gated += 1;
      return gated < 2 ? { action: 'continue' } : { action: 'stop' };
    },
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });
  assert.equal(ran, 1);
});
