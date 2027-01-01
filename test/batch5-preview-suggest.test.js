/**
 * 批次 5：模板预演自动分配理由 + requiredCapabilities/domain 接入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeTemplate, renderTemplate } from '../src/workflows/schema.js';
import { previewWorkflowRun } from '../src/workflows/launch.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-b5wf-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(dir, { profiles = {}, settings = {} } = {}) {
  return {
    config: {
      settings: {
        workspaceRoots: [dir],
        sandbox: { mode: 'off' },
        budget: {},
        empiricalScoring: { enabled: false },
        ...settings,
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      findHarness: (id) => ({ id, name: id, detected: true }),
      capabilityProfiles: () => profiles,
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    workflows: { get: () => null },
  };
}

function sample(overrides = {}) {
  return normalizeTemplate({
    name: '批次5 预演模板',
    defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '自动任务', description: '做事' },
        { id: 'b', kind: 'agent', title: '指定任务', description: '做事', assignedHarness: 'dsh' },
      ],
    },
    ...overrides,
  });
}

test('批次5 预演：留空执行者给出建议 harness 与理由，显式执行者保持 explicit', (t) => {
  const dir = tempDir(t);
  const profiles = {
    workbuddy: { entries: { tools: { value: true, source: 'probe' } } },
    dsh: { entries: { tools: { value: false, source: 'preset' } } },
  };
  const core = makeCore(dir, { profiles });
  const template = sample({ requiredCapabilities: ['tools'], domain: 'coding' });
  const preview = previewWorkflowRun(core, template, {});
  assert.equal(preview.ok, true, JSON.stringify(preview.problems || []));
  const auto = preview.plan.tasks.find((task) => task.id === 'a');
  const explicit = preview.plan.tasks.find((task) => task.id === 'b');
  assert.equal(auto.harness, '', '预演不改变原始 harness 字段');
  assert.equal(auto.assignment.status, 'suggested');
  assert.equal(auto.assignment.suggestedHarness, 'workbuddy');
  assert.ok(auto.assignment.reasons.length > 0);
  assert.equal(explicit.assignment.status, 'explicit');
  assert.equal(explicit.assignment.suggestedHarness, '');
});

test('批次5 预演：无能力画像时明确提示需指定执行者，不伪造建议', (t) => {
  const dir = tempDir(t);
  const core = makeCore(dir, { profiles: {} });
  const preview = previewWorkflowRun(core, sample(), {});
  assert.equal(preview.ok, true);
  const auto = preview.plan.tasks.find((task) => task.id === 'a');
  assert.equal(auto.assignment.status, 'needs_harness');
  assert.equal(auto.assignment.suggestedHarness, '');
  assert.equal(auto.assignment.warning, 'no_profile');
  assert.deepEqual(auto.assignment.reasons, []);
});

test('批次5 预演：requiredCapabilities 作为能力硬约束，全部明确不支持时不给候选并告警', (t) => {
  const dir = tempDir(t);
  const profiles = {
    workbuddy: { entries: { tools: { value: false, source: 'preset' } } },
    dsh: { entries: { tools: { value: false, source: 'preset' } } },
  };
  const core = makeCore(dir, { profiles });
  const template = sample({ requiredCapabilities: ['tools'], domain: 'coding' });
  const preview = previewWorkflowRun(core, template, {});
  assert.equal(preview.ok, true);
  const auto = preview.plan.tasks.find((task) => task.id === 'a');
  assert.equal(auto.assignment.status, 'needs_harness');
  assert.equal(auto.assignment.warning, 'no_candidate');
  assert.equal(auto.assignment.suggestedHarness, '');
});

test('批次5 模板编译：requiredCapabilities 合入节点 requires，domain 记为 taskType；缺省保持旧结果', () => {
  const withMeta = sample({ requiredCapabilities: ['tools'], domain: 'coding' });
  const rendered = renderTemplate(withMeta, {});
  assert.equal(rendered.ok, true);
  const auto = rendered.graph.tasks.find((task) => task.id === 'a');
  assert.ok(auto.requires.includes('tools'));
  assert.equal(auto.taskType, 'coding');

  const legacy = sample();
  const legacyRendered = renderTemplate(legacy, {});
  assert.equal(legacyRendered.ok, true);
  const legacyAuto = legacyRendered.graph.tasks.find((task) => task.id === 'a');
  assert.deepEqual(legacyAuto.requires, []);
  assert.equal('taskType' in legacyAuto, false, '没有 domain 的旧模板不新增字段');
});
