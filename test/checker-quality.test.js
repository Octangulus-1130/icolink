/**
 * C3 checker 质量度量（离线派生、有界、旧记录缺失为未知，不新增调用）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveRunCheckerMetrics, checkerReferenceForRuns } from '../src/harness-score/checker-quality.js';
import { buildScorecard } from '../src/harness-score/build.js';

function task(over = {}) {
  return {
    id: 't1',
    title: '任务',
    description: '做点事',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    dependencies: [],
    requires: ['coding'],
    artifacts: [],
    reviews: [],
    ...over,
  };
}

function run(over = {}) {
  return {
    id: 'run_checker001',
    kind: 'run',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-10T00:00:00.000Z',
    endedAt: '2026-12-10T00:01:00.000Z',
    steps: [],
    graph: { tasks: [] },
    ...over,
  };
}

test('C3 checker 指标：旧记录缺 reviewerHarnessId/findings 时为未知，不估算', () => {
  const old = run({
    graph: {
      tasks: [
        task({
          reviews: [{ revision: 0, status: 'PASS', reviewerId: 'b', independenceOk: true, issues: [] }],
        }),
      ],
    },
  });
  const metrics = deriveRunCheckerMetrics(old);
  assert.equal(metrics.legacyReviews, 1);
  assert.equal(metrics.checkers.length, 0);
  assert.equal(metrics.unknown, true);

  const ref = checkerReferenceForRuns([old], 'b');
  assert.equal(ref.harnessId, 'b');
  assert.equal(ref.unknown, true);
  assert.equal(ref.effectiveFindings, null);
  assert.equal(ref.missedEvents, null);
  assert.equal(ref.reviewedTasks, 0);
});

test('C3 checker 指标：有效 finding 数与漏检事件（用户改判/返工/verifier 失败）离线派生', () => {
  const known = run({
    id: 'run_checker002',
    userDecision: { decision: 'rejected', at: '2026-12-10T00:02:00.000Z', note: '' },
    reworkRunId: 'run_child00001',
    quality: { verdict: 'defective', ruleChecks: { checks: [], errors: 1, warnings: 0 } },
    graph: {
      tasks: [
        task({
          id: 't1',
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'b',
              independenceOk: true,
              findings: [
                {
                  id: 'f1',
                  severity: 'high',
                  status: 'verified',
                  raisedByHarnessId: 'b',
                  description: '真实问题',
                },
                {
                  id: 'f2',
                  severity: 'medium',
                  status: 'fixed',
                  raisedByHarnessId: 'b',
                  description: '已修',
                },
                {
                  id: 'f3',
                  severity: 'low',
                  status: 'open',
                  raisedByHarnessId: 'b',
                  description: '未修',
                },
              ],
              issues: [],
            },
          ],
        }),
        task({
          id: 't2',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              checkerRole: 'checker',
              reviewerHarnessId: 'c',
              independenceOk: true,
              findings: [],
              issues: [],
            },
          ],
        }),
      ],
    },
  });
  const metrics = deriveRunCheckerMetrics(known);
  const b = metrics.checkers.find((item) => item.harnessId === 'b');
  assert.ok(b);
  assert.equal(b.reviewedTasks, 1);
  assert.equal(b.passedTasks, 1);
  assert.equal(b.effectiveFindings, 2, 'verified + fixed 计为有效 finding');
  assert.equal(b.missedEvents, 3);
  assert.deepEqual(b.missedByType, { user_decision: 1, rework: 1, verifier_failed: 1 });

  const ref = checkerReferenceForRuns([known], 'b');
  assert.equal(ref.unknown, false);
  assert.equal(ref.reviewedTasks, 1);
  assert.equal(ref.passedTasks, 1);
  assert.equal(ref.effectiveFindings, 2);
  assert.equal(ref.missedEvents, 3);
  assert.equal(ref.missedByType.user_decision, 1);
  assert.equal(ref.sampleRuns, 1);

  // 未通过（仅 REQUEST_CHANGES）的 checker 不背漏检事件
  const refC = checkerReferenceForRuns([known], 'c');
  assert.equal(refC.reviewedTasks, 1);
  assert.equal(refC.passedTasks, 0);
  assert.equal(refC.missedEvents, 0);
});

test('C3 checker 指标：无任何复核样本时未知；有已知样本但无 finding 元数据时有效 finding 未知', () => {
  const none = checkerReferenceForRuns([run({ graph: { tasks: [task()] } })], 'b');
  assert.equal(none.unknown, true);
  assert.equal(none.effectiveFindings, null);
  assert.equal(none.missedEvents, null);

  const legacyFindings = run({
    graph: {
      tasks: [
        task({
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'b',
              independenceOk: true,
              issues: [],
              // 没有 findings 数组 → 有效 finding 未知
            },
          ],
        }),
      ],
    },
  });
  const ref = checkerReferenceForRuns([legacyFindings], 'b');
  assert.equal(ref.unknown, false);
  assert.equal(ref.reviewedTasks, 1);
  assert.equal(ref.effectiveFindings, null, '缺失 findings 元数据 → 未知，不估算 0');
  assert.equal(ref.missedEvents, 0);
});

test('C3 checker 参考仅轻量展示：评分卡含 checkerReference 且不改变既有分数/维度桶', () => {
  const base = run({
    id: 'run_checker003',
    graph: {
      tasks: [
        task({
          status: 'COMPLETED',
          output: '',
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'b',
              independenceOk: true,
              findings: [{ id: 'f1', status: 'verified', raisedByHarnessId: 'b', description: 'x' }],
              issues: [],
            },
          ],
        }),
      ],
    },
  });
  const scores = buildScorecard([base], { now: Date.parse('2026-12-11T00:00:00.000Z'), days: 30 });
  const alpha = scores.harnesses.find((item) => item.harnessId === 'alpha');
  assert.ok(alpha);
  assert.ok(alpha.checkerReference, '评分卡附带 checker 参考');
  assert.equal(alpha.checkerReference.harnessId, 'alpha');
  assert.equal(alpha.checkerReference.unknown, true, 'alpha 未做 checker（b 才是 reviewer）');
  assert.equal(typeof alpha.score, 'number');
  // 评分卡只暴露计数/比例/未知，不泄露 finding 描述
  assert.equal(JSON.stringify(scores).includes('"x"'), false);
  assert.equal(Object.hasOwn(alpha.dims, 'checker'), false, '不新增主导排序的维度');
});
