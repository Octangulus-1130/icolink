import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTEXT_ACTIONS,
  DEFAULT_INPUT_CHARS,
  buildTaskContext,
  describeContextStats,
  resolveContextBudget,
  summarizeText,
} from '../src/context-budget.js';

test('O-211 输入预算：Harness 自己的 > 全局 > 默认，且说清来源', () => {
  const own = resolveContextBudget({ harness: { inputBudgetChars: 8000 }, settings: { context: { inputChars: 12_000 } } });
  assert.equal(own.chars, 8000);
  assert.equal(own.source, 'harness');

  const shared = resolveContextBudget({ harness: {}, settings: { context: { inputChars: 12_000 } } });
  assert.equal(shared.chars, 12_000);
  assert.equal(shared.source, 'settings');

  const fallback = resolveContextBudget({});
  assert.equal(fallback.chars, DEFAULT_INPUT_CHARS);
  assert.equal(fallback.source, 'default', '默认值不是实测值，来源必须说清');
  assert.match(fallback.note, /没有上下文窗口信息/);
});

test('O-211 写错的预算值不被采纳', () => {
  const budget = resolveContextBudget({ harness: { inputBudgetChars: 0 }, settings: { context: { inputChars: -5 } } });
  assert.equal(budget.source, 'default');
});

test('O-211 长文本摘要保留首尾，并写清省略多少、原文在哪', () => {
  const text = `开头约束：必须用 3 个章节。\n${'中间内容'.repeat(500)}\n结尾证据：见 attachments/report.csv`;
  const result = summarizeText(text, { limit: 400, head: 200, ref: '黑板 01-codex.md' });
  assert.equal(result.action, CONTEXT_ACTIONS.SUMMARY);
  assert.ok(result.text.length <= 460, '摘要要真的变短');
  assert.match(result.text, /开头约束/);
  assert.match(result.text, /结尾证据/);
  assert.match(result.text, /省略 \d+ 字/);
  assert.match(result.text, /原文见 黑板 01-codex\.md/, '必须能追溯原文');
  assert.equal(result.from, text.length);
});

test('O-211 短文本不摘要', () => {
  const result = summarizeText('很短的一段', { limit: 100 });
  assert.equal(result.action, null);
  assert.equal(result.text, '很短的一段');
});

test('O-211 有成品文件时传引用而不是内容', () => {
  const output = '很长的实现说明'.repeat(300);
  const { text, stats } = buildTaskContext({
    upstream: [{ id: 't1', title: '实现登录', output, artifacts: ['.icolink/out/login.md'] }],
    budgetChars: 4000,
    refOf: (item) => `${item.artifacts?.[0] || ''}`,
  });
  assert.match(text, /产出文件：\.icolink\/out\/login\.md/);
  assert.match(text, /请直接读取/);
  assert.ok(text.length < output.length, '引用比原文短');
  const action = stats.actions.find((item) => item.action === CONTEXT_ACTIONS.REFERENCE);
  assert.ok(action, '引用动作要留痕');
  assert.equal(action.from, output.length);
});

test('O-211 完全相同的产出只发一次', () => {
  const same = '两个人都给了同一段结论'.repeat(20);
  const { text, stats } = buildTaskContext({
    upstream: [
      { id: 't1', title: '甲', output: same },
      { id: 't2', title: '乙', output: same },
    ],
    budgetChars: 10_000,
  });
  assert.equal(text.split(same).length - 1, 1, '同一段内容只应出现一次');
  assert.match(text, /与「t1：甲」相同/);
  assert.equal(stats.actions.filter((item) => item.action === CONTEXT_ACTIONS.DEDUPE).length, 1);
});

test('O-211 预算紧张时压缩上游，低优先级历史先丢', () => {
  const big = 'x'.repeat(3000);
  const { text, stats } = buildTaskContext({
    upstream: [{ id: 't1', title: '上游', output: big }],
    history: [{ id: 'old', title: '旧记录', output: 'y'.repeat(3000) }],
    budgetChars: 1200,
  });
  const summary = stats.actions.find((item) => item.action === CONTEXT_ACTIONS.SUMMARY || item.action === CONTEXT_ACTIONS.TRUNCATE);
  assert.ok(summary, '上游放不下要摘要，不能整段照抄');
  const dropped = stats.actions.find((item) => item.action === CONTEXT_ACTIONS.DROP);
  assert.ok(dropped, '预算已被上游用完之后，历史不该再挤进来');
  assert.equal(dropped.source, 'old');
  assert.match(text, /预算不足/);
});

test('O-211 预算足够时原样保留，不产生任何压缩动作', () => {
  const { text, stats } = buildTaskContext({
    upstream: [{ id: 't1', title: '上游', output: '结论：可以发布。' }],
    budgetChars: 4000,
  });
  assert.match(text, /结论：可以发布。/);
  assert.deepEqual(stats.actions, []);
  assert.equal(stats.usedChars, '结论：可以发布。'.length);
});

test('O-211 压缩统计能说成人话', () => {
  const { stats } = buildTaskContext({
    upstream: [
      { id: 't1', output: 'a'.repeat(2000) },
      { id: 't2', output: 'a'.repeat(2000) },
    ],
    budgetChars: 800,
  });
  const line = describeContextStats(stats);
  assert.match(line, /上下文/);
  assert.match(line, /字/);
  assert.match(describeContextStats(null), /^$/);
});
