import test from 'node:test';
import assert from 'node:assert/strict';

import { participantCount } from '../public/run-views.js';

/**
 * 参与者人数口径：黑板条目按步骤/轮次/汇总登记，不能把条目数、
 * 重复的同一人、汇总卡或取消后残留的条目算成不同参与者。
 */

const entry = (stepId, harnessId, name, extra = {}) => ({
  stepId,
  harnessId,
  name,
  role: 'member',
  round: 1,
  status: 'ok',
  ...extra,
});

test('参与者计数：圆桌 2 人 2 轮 + 汇总共 5 条黑板条目，归档后仍只算 2 人', () => {
  const run = { mode: 'roundtable', state: 'COMPLETED', harnessIds: ['workbuddy', 'dsh'] };
  const entries = [
    entry('s1', 'workbuddy', 'WorkBuddy', { round: 1 }),
    entry('s2', 'dsh', 'DeepSeek Harness', { round: 1 }),
    entry('s3', 'workbuddy', 'WorkBuddy', { round: 2 }),
    entry('s4', 'dsh', 'DeepSeek Harness', { round: 2 }),
    entry('s5', 'workbuddy', 'WorkBuddy', { role: 'synthesis', label: '汇总' }),
  ];
  assert.equal(entries.length, 5);
  assert.equal(participantCount(run, entries), 2);
});

test('参与者计数：进行中与已取消只看参与者名单，不随已登记条目增减', () => {
  const running = { state: 'RUNNING', harnessIds: ['a', 'b', 'c'] };
  assert.equal(participantCount(running, []), 3, '刚开跑还没登记任何条目也算 3 人');
  assert.equal(
    participantCount(running, [entry('s1', 'a', 'A'), entry('s2', 'a', 'A')]),
    3,
    '跑了一部分条目不改变总人数',
  );

  const cancelled = { state: 'CANCELLED', harnessIds: ['a', 'b'] };
  const cancelledEntries = [
    entry('s1', 'a', 'A', { status: 'cancelled' }),
    entry('s2', 'b', 'B', { status: 'cancelled' }),
    entry('s3', 'a', 'A', { status: 'cancelled', round: 2 }),
  ];
  assert.equal(participantCount(cancelled, cancelledEntries), 2);
});

test('参与者计数：名单里的重复项、空白与非字符串只算一次', () => {
  const run = { harnessIds: ['a', 'a', ' b ', '', '   ', null, 42, { id: 'x' }, 'b'] };
  assert.equal(participantCount(run, []), 2);
});

test('参与者计数：老记录缺 harnessIds 时按 steps/synthesis 去重，重复轮次不叠加', () => {
  const run = {
    mode: 'roundtable',
    state: 'COMPLETED',
    steps: [
      { id: 's1', harnessId: 'a' },
      { id: 's2', harnessId: 'b' },
      { id: 's3', harnessId: 'a' },
      { id: 's4', harnessId: 'b' },
    ],
    synthesis: { id: 'syn', harnessId: 'a' },
  };
  assert.equal(participantCount(run), 2);
  assert.equal(participantCount({ synthesis: { harnessId: 'a' } }), 1, '只剩汇总作者也算 1 人');
});

test('参与者计数：连 steps 都没有时退回黑板条目，跳过汇总卡并按 harnessId 或名字去重', () => {
  const entries = [
    entry('s1', 'a', 'A'),
    entry('s2', 'b', 'B'),
    entry('s3', 'a', 'A', { round: 2 }),
    entry('s4', 'a', 'A', { role: 'synthesis', label: '汇总' }),
  ];
  assert.equal(participantCount({}, entries), 2);

  const nameOnly = [
    { name: 'WorkBuddy', role: 'member' },
    { name: 'DeepSeek', role: 'member' },
    { name: 'WorkBuddy', role: 'member' },
    { name: 'WorkBuddy', role: 'synthesis' },
  ];
  assert.equal(participantCount(null, nameOnly), 2, '没有 harnessId 时也能按名字去重');
  assert.equal(
    participantCount(null, [{ name: 'Summarizer', role: 'synthesis' }]),
    1,
    '只有汇总卡时至少把作者算一位',
  );
});

test('参与者计数：黑板回退混用 harnessId 与仅名字时不重复计数', () => {
  const mixed = [
    { harnessId: 'workbuddy', name: 'WorkBuddy', role: 'member' },
    { name: 'WorkBuddy', role: 'member', round: 2 },
    { harnessId: 'dsh', name: 'DeepSeek', role: 'member' },
  ];
  assert.equal(participantCount({}, mixed), 2, '只有名字的第 2 轮应归到同一人，不能算成第 3 人');

  // 同名对应多个 harnessId 时不能把两个不同的人合并掉；仅名字的条目单独算。
  const ambiguous = [
    { harnessId: 'a', name: '同名', role: 'member' },
    { harnessId: 'b', name: '同名', role: 'member' },
    { name: '同名', role: 'member' },
  ];
  assert.equal(participantCount({}, ambiguous), 3);
});

test('参与者计数：空输入、空名单和无效条目返回 0 且不抛错', () => {
  assert.equal(participantCount(), 0);
  assert.equal(participantCount(null, null), 0);
  assert.equal(participantCount({}, []), 0);
  assert.equal(participantCount({ harnessIds: [] }, [null, {}, { name: '  ' }]), 0);
});
