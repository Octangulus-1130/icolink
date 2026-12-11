/**
 * 汇总选人与换人重试的单元测试（Batch 5）。
 *
 * runSynthesis 从编排类里抽出来之后，可以用假的 attempt 直接验证：
 * 谁被点名、失败后换谁、状态写了几次、note 什么时候恢复。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { runSynthesis } from '../src/orchestrator/synthesis.js';
import { synthesisCandidates } from '../src/orchestrator/prompts.js';
import { STATES } from '../src/status.js';

const h = (id, name = id) => ({ id, name, monogram: id[0].toUpperCase() });
const ok = (harnessId, output = '有内容') => ({
  harnessId,
  state: STATES.COMPLETED,
  output,
});

function harness(overrides = {}) {
  const patches = [];
  return {
    patches,
    deps: {
      synthesizer: h('a', '甲'),
      results: [ok('a'), ok('b')],
      harnesses: [h('a', '甲'), h('b', '乙')],
      task: '总结一下',
      getNote: () => '主管没有给出可解析的分工',
      updateRun: (patch) => patches.push(patch),
      attempt: async () => ({ state: STATES.COMPLETED, output: '答案' }),
      ...overrides,
    },
  };
}

test('汇总：预算降级要求跳过时不调用任何模型', async () => {
  let called = 0;
  const { patches, deps } = harness({
    skipSynthesis: true,
    attempt: async () => {
      called += 1;
      return null;
    },
  });
  const result = await runSynthesis(deps);
  assert.equal(result, null);
  assert.equal(called, 0);
  assert.match(patches[0].note, /跳过最终汇总/);
});

test('汇总：没有可用产出就明确收尾，不硬调', async () => {
  let called = 0;
  const { patches, deps } = harness({
    results: [{ harnessId: 'a', state: STATES.FAILED, output: '报错文字' }, ok('b', '   ')],
    attempt: async () => {
      called += 1;
      return null;
    },
  });
  const result = await runSynthesis(deps);
  assert.equal(result, null);
  assert.equal(called, 0);
  assert.match(patches[0].note, /没有可汇总的有效产出/);
});

test('汇总：第一个跑空就换人，状态写成 RETRYING 并记下来回', async () => {
  const seen = [];
  const { patches, deps } = harness({
    attempt: async (author) => {
      seen.push(author.id);
      if (author.id === 'a') return { state: STATES.FAILED, error: '超时', reason: 'timeout' };
      return { state: STATES.COMPLETED, output: '第二个人给的答案' };
    },
  });
  const result = await runSynthesis(deps);
  assert.deepEqual(seen, ['a', 'b'], '点名的先试，失败后换下一个');
  assert.equal(result.output, '第二个人给的答案');
  const retry = patches.find((patch) => patch.state === STATES.RETRYING);
  assert.ok(retry, '换人期间必须离开 RUNNING，否则界面显示「输出中」却不动');
  assert.equal(retry.retry.from, '甲');
  assert.equal(retry.retry.to, '乙');
  assert.match(retry.note, /换人重试/);
  // 成功后把 note 恢复成原文，别把模式写的说明抹掉
  assert.equal(patches.at(-1).note, '主管没有给出可解析的分工');
});

test('汇总：用户取消就停，不再换人', async () => {
  const seen = [];
  const { patches, deps } = harness({
    attempt: async (author) => {
      seen.push(author.id);
      return { state: STATES.CANCELLED };
    },
  });
  const result = await runSynthesis(deps);
  assert.deepEqual(seen, ['a'], '取消不是故障，不换人');
  assert.equal(result.state, STATES.CANCELLED);
  assert.match(patches.at(-1).note, /汇总已取消/);
});

test('汇总：全部失败时把原因追加到已有 note 后面', async () => {
  const { patches, deps } = harness({
    attempt: async () => ({ state: STATES.FAILED, error: '限流' }),
  });
  await runSynthesis(deps);
  const last = patches.at(-1);
  assert.match(last.note, /主管没有给出可解析的分工/, '保留原有说明');
  assert.match(last.note, /汇总失败：限流/);
  assert.match(last.note, /试了 2 个 Harness/);
});

test('候选顺序：点名的排第一，只有真发过言的人能当候选', () => {
  const roster = [h('a'), h('b'), h('c')];
  const order = synthesisCandidates(h('c'), new Set(['a', 'c']), roster).map((item) => item.id);
  assert.deepEqual(order, ['c', 'a'], '点名者在前，其余按名单顺序');
  assert.ok(!order.includes('b'), '没发过言的人不该被叫来汇总别人的话');

  // 只点名不把他算进「发过言」是不生效的：主管模式里必须由调用方显式把主管
  // 的拆解加进 spoken，否则点名的汇总者会被静默换成 worker。
  const silentPick = synthesisCandidates(h('c'), new Set(['a']), roster).map((item) => item.id);
  assert.deepEqual(silentPick, ['a'], '没发过言的人即使被点名也不当候选');
});
