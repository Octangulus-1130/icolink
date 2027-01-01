import test from 'node:test';
import assert from 'node:assert/strict';

import { joinView, planView } from '../public/workflow-preview.js';

/**
 * U01：预演改用服务端执行计划。
 *
 * 前端不再自己推算「有几个任务、谁执行、什么模式」——那份计划来自真正启动
 * 用的 prepareWorkflowRun。这里只验证视图模型的整理规则：自动分配、条件、
 * 汇合、子工作流展开数都要如实保留。
 */

test('U01 预演视图：服务端计划原样转成行，自动分配与条件/汇合都标出来', () => {
  const view = planView({
    mode: 'lead',
    harnessIds: ['claude', 'codex'],
    cwd: 'C:/work',
    projectId: 'prj_aaaa1111',
    subflows: 1,
    budget: { policy: 'stop' },
    sandbox: {
      ok: true,
      mode: 'off',
      mechanism: '',
      readScope: '',
      allowNetwork: true,
      reason: '',
    },
    tasks: [
      {
        id: 'f1_a',
        title: '子任务 A',
        harness: 'claude',
        dependencies: [],
        join: null,
        when: null,
      },
      {
        id: 'b',
        title: '收口',
        harness: '',
        dependencies: ['f1_a'],
        join: { mode: 'quorum', count: 2 },
        when: { ref: 'f1_a', op: 'contains', value: 'ok' },
      },
    ],
  });

  assert.equal(view.summary.total, 2);
  assert.equal(view.summary.conditional, 1);
  assert.equal(view.summary.joins, 1);
  assert.equal(view.summary.autoAssigned, 1);
  assert.equal(view.summary.mode, 'lead');
  assert.deepEqual(view.summary.harnessIds, ['claude', 'codex']);
  assert.equal(view.summary.subflows, 1);
  assert.equal(view.summary.budget.policy, 'stop');

  const auto = view.tasks.find((row) => row.id === 'b');
  assert.equal(auto.autoAssign, true, '没写执行者的任务要标成自动分配');
  assert.deepEqual(auto.join, { mode: 'quorum', count: 2 });
  assert.equal(auto.when.ref, 'f1_a');
});

test('U01 joinView：any/all 不带数量，quorum 带数量', () => {
  assert.deepEqual(joinView({ mode: 'any', count: 1 }), { label: '任一成功', count: 0 });
  assert.deepEqual(joinView({ mode: 'quorum', count: 2 }), { label: '够数即可', count: 2 });
  assert.deepEqual(joinView({ mode: 'all', count: 0 }), { label: '全部成功', count: 0 });
  assert.equal(joinView(null), null);
});

test('U01 planView：字段缺失或整份计划为空时不抛错', () => {
  const empty = planView(null);
  assert.deepEqual(empty.tasks, []);
  assert.equal(empty.summary.total, 0);
  assert.deepEqual(empty.summary.harnessIds, []);
  assert.equal(empty.summary.subflows, 0);
});

test('批次5 planView：自动分配建议与理由原样转成行，便于预演展开查看依据', () => {
  const view = planView({
    mode: 'lead',
    harnessIds: ['workbuddy', 'dsh'],
    tasks: [
      {
        id: 'a',
        title: '自动任务',
        harness: '',
        dependencies: [],
        join: null,
        when: null,
        assignment: {
          status: 'suggested',
          suggestedHarness: 'workbuddy',
          reasons: ['本机已实测确认它支持这项任务需要的全部能力', '另有 1 个候选，按分数排序'],
          warning: '',
        },
      },
      {
        id: 'b',
        title: '无画像任务',
        harness: '',
        dependencies: [],
        join: null,
        when: null,
        assignment: { status: 'needs_harness', suggestedHarness: '', reasons: [], warning: 'no_profile' },
      },
    ],
  });
  const suggested = view.tasks.find((row) => row.id === 'a');
  assert.equal(suggested.autoAssign, true);
  assert.equal(suggested.assignment.status, 'suggested');
  assert.equal(suggested.assignment.suggestedHarness, 'workbuddy');
  assert.equal(suggested.assignment.reasons[0], '本机已实测确认它支持这项任务需要的全部能力');
  const missing = view.tasks.find((row) => row.id === 'b');
  assert.equal(missing.assignment.status, 'needs_harness');
  assert.equal(missing.assignment.warning, 'no_profile');
  assert.equal(view.summary.autoSuggested, 1);
});
