/* O-208 模型评审接入执行流程（v1.2 未完成项之一）。
 *
 * 规则校验只回答「缺没缺东西」，回答不了「有没有真的覆盖用户要求、有没有自相
 * 矛盾」。这一层以前只有提示词和解析函数，没有接进流程，`modelReview` 恒为 null。
 *
 * 接进来的原则：
 * 1. 由调用方注入（用哪个 Harness 是编排层的决定），不注入就保持 null；
 * 2. 评审挂掉不影响结论——它是附加信息，不该把规则判过的结果翻成失败。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeGraph } from '../src/task-graph/schema.js';
import { runGraph } from '../src/task-graph/executor.js';

function graph() {
  return normalizeGraph({
    tasks: [
      { id: 'a', description: '做 A', expectedOutput: ['a.md'] },
      { id: 'b', description: '做 B', dependencies: ['a'] },
    ],
  });
}

// 任务 a 声明了 expectedOutput，执行结果就必须真的带上它，否则规则层会判
// defective——那条断言想钉的是「模型评审不改结论」，不是「规则判得对」。
const okExecute = async (task) => ({
  ok: true,
  output: `${task.id} 的产出`,
  artifacts: task.id === 'a' ? ['a.md'] : [],
});

test('O-208 注入了 qualityReview 时，评审结果进报告但不改结论', async () => {
  const seen = [];
  const result = await runGraph(graph(), {
    execute: okExecute,
    quality: true,
    qualityReview: async (summary) => {
      seen.push(summary);
      return {
        coversRequest: false,
        contradictions: ['a 与 b 的时间口径不一致'],
        actionable: '需要统一口径',
        notes: '',
      };
    },
  });

  assert.equal(seen.length, 1, '评审只该调用一次');
  assert.equal(seen[0].results.length, 2, '评审要拿到每个任务的结果');
  assert.deepEqual(seen[0].results.map((item) => item.id).sort(), ['a', 'b']);
  assert.equal(result.quality.modelReview.coversRequest, false);
  assert.deepEqual(result.quality.modelReview.contradictions, ['a 与 b 的时间口径不一致']);
  // 关键：结论只由规则决定，模型评审说了不算。
  assert.equal(result.quality.verdict, 'ok');
});

test('B03 强制复核 UNREVIEWED 不能当作完成或质量 OK', async () => {
  const result = await runGraph(
    normalizeGraph({
      tasks: [{ id: 'a', description: '做 A', reviewer: 'reviewer-1' }],
    }),
    {
      execute: async () => ({ ok: true, output: '产出', artifacts: [] }),
      review: async () => ({
        status: 'UNREVIEWED',
        issues: [],
        raw: '没有独立的复核者',
      }),
      quality: true,
    },
  );
  const task = result.graph.tasks.find((item) => item.id === 'a');
  assert.equal(task.status, 'FAILED', '未完成复核不能进入 COMPLETED');
  assert.equal(task.needsHuman, true, '未复核要留给人看');
  assert.equal(result.stats.completed, 0);
  assert.equal(result.stats.reviewUnreviewed, 1);
  assert.notEqual(result.quality.verdict, 'ok', '质量结论不能把未复核判成 OK');
  assert.ok(
    result.quality.ruleChecks.checks.some((check) => check.id === 'unreviewed_review'),
    '质量报告要有明确的未复核错误项',
  );
});

test('O-208 评审抛错时静默降级为 null，收尾不受影响', async () => {
  const result = await runGraph(graph(), {
    execute: okExecute,
    quality: true,
    qualityReview: async () => {
      throw new Error('模型挂了');
    },
  });
  assert.equal(result.quality.modelReview, null);
  assert.equal(result.ok, true, '评审失败不该让整次运行变成失败');
});

test('O-208 不注入 qualityReview 时保持 null（默认不为它付钱）', async () => {
  const result = await runGraph(graph(), { execute: okExecute, quality: true });
  assert.equal(result.quality.modelReview, null);
});

test('O-208 quality=false 时根本不跑评审', async () => {
  let called = 0;
  const result = await runGraph(graph(), {
    execute: okExecute,
    quality: false,
    qualityReview: async () => {
      called += 1;
      return { coversRequest: true };
    },
  });
  assert.equal(called, 0);
  assert.equal(result.quality, null);
});
