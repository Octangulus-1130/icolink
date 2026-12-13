import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDGET_POLICIES,
  RunBudget,
  humanMs,
  normalizeLimits,
  normalizePolicy,
  resolveLimits,
} from '../src/budget.js';

/** 可推的时钟：预算里所有时间判断都靠它，测试必须能精确控制。 */
function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
      return now;
    },
  };
}

test('O-210 未设上限时全部为 unset，判定是继续', () => {
  const budget = new RunBudget({ limits: {} });
  const rows = budget.usage();
  assert.equal(rows.length, 7);
  assert.ok(
    rows.every((row) => row.status === 'unset'),
    '没设上限的项不能被画成 ok 或超限',
  );
  assert.equal(budget.evaluate().action, 'continue');
});

test('O-210 写错的上限不能被当成「不限」或有效值', () => {
  const limits = normalizeLimits({
    maxRounds: true,
    maxAgents: 'abc',
    maxOutputChars: 0,
    maxDurationMs: -5,
    maxConcurrent: [2],
  });
  assert.equal(limits.maxRounds, null, 'true 不是轮数');
  assert.equal(limits.maxAgents, null, '非数字字符串不是人数');
  assert.equal(limits.maxOutputChars, null, '0 不是「不限」，是写错了');
  assert.equal(limits.maxDurationMs, null, '负数不是时长');
  assert.equal(limits.maxConcurrent, null, '数组不该被 Number() 悄悄转成 2');
});

test('O-210 越界上限夹到硬边界，整数项取整', () => {
  const limits = normalizeLimits({ maxRounds: 999, maxAgents: 3.9, maxDurationMs: 1 });
  assert.equal(limits.maxRounds, 12);
  assert.equal(limits.maxAgents, 3);
  assert.equal(limits.maxDurationMs, 10_000);
});

test('O-210 token 与费用默认是未知，不是 0', () => {
  const budget = new RunBudget({ limits: { maxTokens: 100_000 } });
  const rows = budget.usage();
  const tokens = rows.find((row) => row.key === 'maxTokens');
  assert.equal(tokens.used, null, '没有数据时用量必须是 null');
  assert.equal(tokens.source, 'unknown');
  assert.equal(tokens.status, 'unknown', '有上限但判断不了，不能标成 ok');
  assert.equal(budget.evaluate().action, 'continue', '未知不能当成超限');
  assert.deepEqual(budget.toJSON().unknown, ['maxTokens']);
});

test('O-210 估算用量必须自报是估算', () => {
  const budget = new RunBudget({ limits: { maxTokens: 1000 } });
  budget.noteUsage({ tokens: 1200, source: 'estimated' });
  const tokens = budget.usage().find((row) => row.key === 'maxTokens');
  assert.equal(tokens.source, 'estimated');
  assert.match(tokens.note, /估算/);
  assert.equal(tokens.status, 'exceeded');
});

test('O-210 实测用量超限按停止策略收场，并留下事件', () => {
  const budget = new RunBudget({ limits: { maxOutputChars: 2000 } });
  budget.noteStep({ outputChars: 1500, durationMs: 10, harnessId: 'a' });
  assert.equal(budget.evaluate().action, 'continue', '没超之前不该停');
  budget.noteStep({ outputChars: 900, durationMs: 10, harnessId: 'b' });
  const verdict = budget.evaluate();
  assert.equal(verdict.action, 'stop');
  assert.equal(verdict.breach.key, 'maxOutputChars');
  const events = budget.toJSON().events;
  assert.equal(events.length, 1, '超限必须留一条记录，不能静默突破');
  assert.equal(events[0].kind, 'stop');
  assert.match(events[0].detail, /2,400 \/ 2,000/);
});

test('O-210 ask 策略先暂停，授权后继续', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 10_000 }, policy: 'ask', now: c.now });
  c.advance(11_000);
  const paused = budget.evaluate();
  assert.equal(paused.action, 'pause');
  assert.equal(budget.paused, true);

  const granted = budget.grant({ maxDurationMs: 10_000 });
  assert.equal(granted.ok, true);
  assert.equal(budget.limits.maxDurationMs, 20_000, '授权是加，不是替换');
  assert.equal(budget.paused, false);
  assert.equal(budget.evaluate().action, 'continue');
});

test('O-210 授权时没给数就默认放宽一倍，不能点了继续却什么都不发生', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 10_000 }, policy: 'ask', now: c.now });
  c.advance(11_000);
  budget.evaluate();
  const granted = budget.grant({});
  assert.equal(granted.ok, true);
  assert.equal(budget.limits.maxDurationMs, 20_000);
});

test('O-210 拒绝授权等同停止', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 10_000 }, policy: 'ask', now: c.now });
  c.advance(11_000);
  budget.evaluate();
  const denied = budget.deny();
  assert.equal(denied.action, 'stop');
  assert.equal(budget.paused, false);
  assert.equal(budget.toJSON().events.at(-1).kind, 'stop');
});

test('O-210 degrade 收口：跳过汇总而不是中断', () => {
  const budget = new RunBudget({ limits: { maxOutputChars: 1000 }, policy: 'degrade' });
  budget.noteStep({ outputChars: 1200, durationMs: 5 });
  const verdict = budget.evaluate();
  assert.equal(verdict.action, 'degrade');
  assert.equal(verdict.changes.skipSynthesis, true);
  assert.equal(budget.toJSON().degraded.skipSynthesis, true);
});

test('O-210 degrade 碰上时长超限只能停，不能假装降级', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 10_000 }, policy: 'degrade', now: c.now });
  c.advance(11_000);
  const verdict = budget.evaluate();
  assert.equal(verdict.action, 'stop', '时长已经花掉了，切不掉');
  assert.match(verdict.note, /没有可降级/);
});

test('O-210 处置只决定一次，反复判定不刷日志', () => {
  const budget = new RunBudget({ limits: { maxOutputChars: 1000 } });
  budget.noteStep({ outputChars: 2000 });
  const first = budget.evaluate();
  const second = budget.evaluate();
  assert.equal(first, second);
  assert.equal(budget.toJSON().events.length, 1);
});

test('O-210 单步超时受剩余总时长约束', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 60_000 }, now: c.now });
  assert.equal(budget.stepTimeoutMs(300_000), 60_000);
  c.advance(50_000);
  assert.equal(budget.stepTimeoutMs(300_000), 10_000);
  // 剩余不足 1 秒时给 1 秒下限：立刻杀会连失败原因都留不下来。
  c.advance(9_500);
  assert.equal(budget.stepTimeoutMs(300_000), 1_000);
  // 没设总时长时原样返回。
  assert.equal(new RunBudget({}).stepTimeoutMs(1234), 1234);
});

test('O-210 并发按峰值判定，瞬时值漏采不算数', () => {
  const budget = new RunBudget({ limits: { maxConcurrent: 2 } });
  budget.setConcurrent(3);
  budget.setConcurrent(0);
  const row = budget.usage().find((item) => item.key === 'maxConcurrent');
  assert.equal(row.used, 3, '判定要用峰值');
  assert.equal(row.status, 'exceeded');
});

test('O-210 轮数超限可判定，Agent 数按去重计', () => {
  const budget = new RunBudget({ limits: { maxRounds: 2, maxAgents: 3 } });
  budget.noteRound(1);
  budget.noteRound(2);
  budget.noteAgents(['a', 'b']);
  budget.noteAgents(['b', 'c']);
  budget.noteAgents(['a']);
  assert.equal(budget.used.rounds, 2);
  assert.equal(budget.used.agents, 3, '同一个人重复报不能重复计数');
  assert.equal(budget.evaluate().action, 'continue');
  budget.noteRound(3);
  assert.equal(budget.evaluate().action, 'stop');
});

test('O-210 收尾冻结时长，之后时钟再走也不涨', () => {
  const c = clock();
  const budget = new RunBudget({ limits: { maxDurationMs: 100_000 }, now: c.now });
  c.advance(5_000);
  budget.finish();
  c.advance(60_000);
  assert.equal(budget.elapsedMs, 5_000);
});

test('O-210 设置与请求合并：请求覆盖已设项，不会凭空长出限制', () => {
  const merged = resolveLimits(
    { budget: { limits: { maxDurationMs: 60_000, maxRounds: 3 } } },
    { limits: { maxDurationMs: 120_000, maxAgents: 2 } },
  );
  assert.equal(merged.maxDurationMs, 120_000);
  assert.equal(merged.maxRounds, 3);
  assert.equal(merged.maxAgents, 2);
  assert.equal(merged.maxOutputChars, null);
});

test('O-210 策略与时长文案的边界', () => {
  assert.equal(normalizePolicy('ASK'), 'ask');
  assert.equal(normalizePolicy('瞎写'), 'stop');
  assert.equal(normalizePolicy(undefined, 'degrade'), 'degrade');
  assert.equal(humanMs(0), '0 秒');
  assert.equal(humanMs(45_000), '45 秒');
  assert.equal(humanMs(90_000), '1 分 30 秒');
  assert.equal(humanMs(3_600_000), '1 小时');
});

test('O-210 快照字段齐全，界面不必自己推导', () => {
  const budget = new RunBudget({
    limits: { maxOutputChars: 10_000, maxTokens: 5000 },
    policy: BUDGET_POLICIES.STOP,
  });
  budget.noteStep({ outputChars: 9000, durationMs: 100, harnessId: 'a' });
  const snap = budget.toJSON();
  assert.equal(snap.status, 'warning');
  assert.equal(snap.policy, 'stop');
  assert.equal(snap.steps, 1);
  assert.deepEqual(snap.unknown, ['maxTokens']);
  assert.equal(snap.tokens.value, null);
  assert.equal(typeof snap.elapsedMs, 'number');
  assert.ok(Array.isArray(snap.usage));
});
