/**
 * F-106：进度反馈的数据口径。
 *
 * 被测对象是 public/progress.js：状态计数、当前轮次、重试上下文。
 * 这里不测 DOM（项目没有浏览器测试环境），但把「界面上会显示什么数」
 * 的计算从渲染里剥出来，至少保证数字本身不会骗人。
 *
 * 现有测试里没有覆盖进度统计的文件。
 * 用户指令原文：「B06、B07 先推进，完成后一起上传」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { progressOf } from '../public/progress.js';

const step = (state, round = 1, extra = {}) => ({ state, round, ...extra });

test('F-106 按状态分别统计完成、执行、等待，不把终态失败算进等待', () => {
  const progress = progressOf({
    rounds: 1,
    steps: [
      step('COMPLETED'),
      step('COMPLETED'),
      step('RUNNING'),
      step('RETRYING'),
      step('QUEUED'),
      step('PENDING'),
      step('FAILED'),
      step('TIMED_OUT'),
      step('CANCELLED'),
    ],
  });

  assert.equal(progress.total, 9);
  assert.equal(progress.completed, 2);
  // 重试中也算「在执行」：那一刻确实没有别的进程，但它是进行中的工作。
  assert.equal(progress.running, 2);
  assert.equal(progress.waiting, 2);
  // 结局不影响计数：失败的人既不是完成，也不是在跑或在等。
  assert.equal(progress.completed + progress.running + progress.waiting, 6);
});

test('F-106 轮次取已出现的最大轮，且不超过配置上限', () => {
  const mid = progressOf({
    rounds: 6,
    steps: [step('COMPLETED', 1), step('COMPLETED', 2), step('RUNNING', 3)],
  });
  assert.equal(mid.round, 3);
  assert.equal(mid.rounds, 6);

  // 历史记录被手工改坏时也不能报出第 99 轮。
  const clamped = progressOf({ rounds: 4, steps: [step('COMPLETED', 99)] });
  assert.equal(clamped.round, 4);
  assert.equal(clamped.rounds, 4);

  const empty = progressOf({ rounds: 4, steps: [] });
  assert.equal(empty.round, 1);
  assert.equal(empty.total, 0);
});

test('F-106 只有真的在换人重试时才给出重试上下文', () => {
  const retrying = progressOf({
    state: 'RETRYING',
    retry: { from: '甲', to: '乙' },
    steps: [step('RUNNING')],
  });
  assert.deepEqual(retrying.retry, { from: '甲', to: '乙' });

  const running = progressOf({
    state: 'RUNNING',
    retry: { from: '甲', to: '乙' },
    steps: [step('RUNNING')],
  });
  assert.equal(running.retry, null, '已经回到 RUNNING 就不该再显示「正在重试」');

  const halfBaked = progressOf({ state: 'RETRYING', retry: { from: '甲' }, steps: [] });
  assert.equal(halfBaked.retry, null, '缺目标时宁可不显示，也不要说「换 undefined 重试」');
});

test('F-106 不提供百分比：没有可靠分母就不猜', () => {
  const progress = progressOf({
    rounds: 2,
    steps: [step('COMPLETED', 1), step('RUNNING', 1)],
  });
  assert.equal(Object.hasOwn(progress, 'percent'), false);
  assert.equal(Object.hasOwn(progress, 'progress'), false);
  // 允许字段就是这些：多一个「大概到哪了」的字段迟早会被拿去画进度条。
  assert.deepEqual(
    Object.keys(progress).sort(),
    ['completed', 'round', 'rounds', 'running', 'total', 'updatedAt', 'waiting', 'retry'].sort(),
  );
});

test('F-106 缺字段的运行不会把进度算崩', () => {
  const progress = progressOf({});
  assert.equal(progress.total, 0);
  assert.equal(progress.round, 1);
  assert.equal(progress.rounds, 1);
  assert.equal(progress.retry, null);
  assert.equal(progress.updatedAt, '');
  assert.equal(progressOf(null).total, 0);
});
