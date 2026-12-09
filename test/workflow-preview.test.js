import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPreview } from '../public/workflow-preview.js';

/**
 * C04-1：运行前预演。
 *
 * 画布上「画了什么」与「跑起来会怎样」是两件事：条件节点不执行、复核节点
 * 由另一个人跑、某个 Harness 可能已经卸载。预演把这些摊开，用户再决定
 * 要不要真的花一次运行。
 */

const NODES = [
  {
    id: 'n1', kind: 'agent', title: '分析需求', assignedHarness: 'claude', dependencies: [], when: null,
  },
  {
    id: 'n2', kind: 'agent', title: '实现模块', assignedHarness: 'codex', dependencies: ['n1'], when: null,
  },
  {
    id: 'n3', kind: 'condition', title: '是否补测试', dependencies: ['n2'], condition: { op: 'contains', value: '需要测试' },
  },
  {
    id: 'n4', kind: 'verify', title: '质量检查', assignedHarness: 'claude', dependencies: ['n2'], reviewer: 'claude',
  },
  {
    id: 'n5', kind: 'agent', title: '补充测试', assignedHarness: 'missing', dependencies: ['n3'], when: null,
  },
];

const HARNESSES = [
  { id: 'claude', name: 'Claude', detected: true },
  { id: 'codex', name: 'Codex', detected: false },
  { id: 'missing', name: 'Missing', detected: false },
];

test('C04-1 预演区分可执行/条件/复核，并标出卸载的 Harness', () => {
  const preview = buildPreview({
    nodes: NODES,
    defaults: { harnesses: ['claude'], rounds: 3, mode: 'lead', budget: { policy: 'stop' } },
    harnesses: HARNESSES,
    sandbox: { available: true, mechanism: 'bwrap', readScope: 'restricted', mode: 'prefer' },
    maxConcurrent: 6,
  });

  assert.equal(preview.summary.total, 5);
  assert.equal(preview.summary.executable, 4);
  assert.equal(preview.summary.conditional, 1);
  assert.equal(preview.summary.reviewers, 1);
  // codex 与 missing 都探测为未安装：预演必须提前说，而不是跑到一半才报。
  assert.deepEqual(preview.summary.missingHarness.sort(), ['codex', 'missing']);
  assert.equal(preview.summary.sandbox.mechanism, 'bwrap');
  assert.equal(preview.summary.rounds, 3);
  // 条件节点自己的 dependencies 保留，下游才知道它挂在谁后面。
  const condition = preview.tasks.find((task) => task.id === 'n3');
  assert.equal(condition.conditional, true);
  assert.deepEqual(condition.dependencies, ['n2']);
});

test('C04-1 默认 Harness 回落到 defaults.harnesses[0]', () => {
  const preview = buildPreview({
    nodes: [{ id: 'n1', kind: 'agent', title: '任务', dependencies: [] }],
    defaults: { harnesses: ['claude'] },
    harnesses: HARNESSES,
  });
  assert.equal(preview.tasks[0].harness, 'claude');
  assert.equal(preview.tasks[0].harnessAvailable, true);
});

test('C04-1 并发不超过可执行节点数，也不超过全局上限', () => {
  const many = Array.from({ length: 10 }, (_, index) => ({
    id: `n${index + 1}`, kind: 'agent', title: `任务 ${index + 1}`, assignedHarness: 'claude', dependencies: [],
  }));
  const preview = buildPreview({
    nodes: many,
    defaults: { harnesses: ['claude'] },
    harnesses: HARNESSES,
    maxConcurrent: 4,
  });
  assert.equal(preview.summary.concurrency, 4);

  const few = buildPreview({
    nodes: many.slice(0, 2),
    defaults: { harnesses: ['claude'] },
    harnesses: HARNESSES,
    maxConcurrent: 6,
  });
  assert.equal(few.summary.concurrency, 2);
});
