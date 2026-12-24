/* 批次 C 第一波：C-01 模板元数据 + C-05 三份高价值示例。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WORKFLOW_EXAMPLES, prepareExampleGraph, prepareExampleTemplate } from '../public/examples.js';
import { normalizeTemplate, renderTemplate, validateTemplate } from '../src/workflows/schema.js';
import { previewWorkflowRun } from '../src/workflows/launch.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-c01c05-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function metaSample(overrides = {}) {
  return {
    name: '带元数据的模板',
    description: '说明',
    domain: 'analysis',
    requiredCapabilities: ['tools', 'jsonOutput'],
    expectedDeliverables: ['report.md'],
    acceptanceCriteria: ['证据可追溯'],
    riskLevel: 'high',
    recommendedHarnesses: ['workbuddy'],
    reviewPolicy: { required: true, independence: 'different-provider', maxRevisions: 2 },
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [{ id: 'a', title: 'A', description: '做 A', assignedHarness: 'workbuddy' }],
    },
    ...overrides,
  };
}

test('C-01 元数据：normalizeTemplate 保留有界字段并为旧模板补默认', () => {
  const template = normalizeTemplate(metaSample());
  assert.equal(template.domain, 'analysis');
  assert.deepEqual(template.requiredCapabilities, ['tools', 'jsonOutput']);
  assert.deepEqual(template.expectedDeliverables, ['report.md']);
  assert.deepEqual(template.acceptanceCriteria, ['证据可追溯']);
  assert.equal(template.riskLevel, 'high');
  assert.deepEqual(template.recommendedHarnesses, ['workbuddy']);
  assert.deepEqual(template.reviewPolicy, {
    required: true,
    independence: 'different-provider',
    maxRevisions: 2,
  });

  const legacy = normalizeTemplate({
    name: '旧模板',
    graph: { tasks: [{ id: 'a', title: 'A', description: '做 A' }] },
  });
  assert.equal(legacy.description, '');
  assert.equal(legacy.domain, '');
  assert.deepEqual(legacy.requiredCapabilities, []);
  assert.deepEqual(legacy.expectedDeliverables, []);
  assert.deepEqual(legacy.acceptanceCriteria, []);
  assert.equal(legacy.riskLevel, 'medium');
  assert.deepEqual(legacy.recommendedHarnesses, []);
  assert.deepEqual(legacy.reviewPolicy, {
    required: false,
    independence: 'different-harness',
    maxRevisions: 1,
  });
  assert.equal(validateTemplate(legacy, { harnessIds: HARNESSES }).ok, true);
});

test('C-01 元数据：非法值被安全归一化或明确拒绝', () => {
  const normalized = normalizeTemplate(
    metaSample({
      riskLevel: 'extreme',
      requiredCapabilities: ['tools', '../evil', 'a b', 'tools'],
      expectedDeliverables: '不是数组',
      acceptanceCriteria: Array.from({ length: 20 }, (_, i) => `标准 ${i}`),
      recommendedHarnesses: ['workbuddy', 'bad/harness', 42],
      reviewPolicy: { required: true, independence: 'nope', maxRevisions: 99 },
      domain: 'x'.repeat(100),
    }),
  );
  assert.equal(normalized.riskLevel, 'medium', '未知风险等级回落默认');
  assert.deepEqual(normalized.requiredCapabilities, ['tools'], '非法 token 被丢弃并去重');
  assert.deepEqual(normalized.expectedDeliverables, []);
  assert.equal(normalized.acceptanceCriteria.length, 12, '数量有上限');
  assert.deepEqual(normalized.recommendedHarnesses, ['workbuddy']);
  assert.equal(normalized.domain.length, 60, '长度有上限');
  assert.equal(normalized.reviewPolicy.maxRevisions, 8);
  assert.equal(normalized.reviewPolicy.independence, 'different-harness');

  // 直接绕过归一化传入非法值时，校验明确报错。
  const problems = validateTemplate(
    {
      ...metaSample(),
      riskLevel: 'extreme',
      requiredCapabilities: ['../evil'],
      acceptanceCriteria: 'not-array',
      reviewPolicy: { independence: 'nope' },
    },
    { harnessIds: HARNESSES },
  );
  assert.equal(problems.ok, false);
  assert.match(problems.problems.join('；'), /风险等级/);
  assert.match(problems.problems.join('；'), /不安全的标识/);
  assert.match(problems.problems.join('；'), /验收标准必须是字符串数组/);
});

test('C-01 元数据：保存/读取/更新/复制/导入导出保留字段', async (t) => {
  const { WorkflowStore } = await import('../src/workflows/store.js');
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  const store = new WorkflowStore(file);
  const created = store.create(metaSample(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const id = created.workflow.id;
  assert.equal(created.workflow.riskLevel, 'high');
  assert.deepEqual(created.workflow.reviewPolicy, {
    required: true,
    independence: 'different-provider',
    maxRevisions: 2,
  });

  const reloaded = new WorkflowStore(file);
  reloaded.load();
  assert.equal(reloaded.get(id).domain, 'analysis');
  assert.deepEqual(reloaded.get(id).requiredCapabilities, ['tools', 'jsonOutput']);

  const updated = store.update(
    id,
    {
      domain: 'research',
      reviewPolicy: { required: true, independence: 'different-family', maxRevisions: 1 },
    },
    { harnessIds: HARNESSES },
  );
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.workflow.domain, 'research');
  assert.equal(updated.workflow.reviewPolicy.independence, 'different-family');

  const copied = store.copy(id, { harnessIds: HARNESSES });
  assert.equal(copied.ok, true);
  assert.equal(copied.workflow.domain, 'research');
  assert.deepEqual(copied.workflow.acceptanceCriteria, ['证据可追溯']);

  const exported = store.exportOne(id);
  assert.equal(exported.ok, true);
  assert.equal(exported.document.workflow.riskLevel, 'high');
  const imported = store.importOne(exported.document, { harnessIds: HARNESSES });
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.workflow.domain, 'research');
  assert.deepEqual(imported.workflow.expectedDeliverables, ['report.md']);
});

test('C-05 三份高价值示例：存在、带元数据、参数有效且能通过 schema 校验', () => {
  const ids = ['multi-perspective-analysis', 'adversarial-review', 'research-evidence-check'];
  for (const id of ids) {
    const example = WORKFLOW_EXAMPLES.find((item) => item.id === id);
    assert.ok(example, `缺少示例 ${id}`);
    assert.ok(example.domain);
    assert.ok(example.riskLevel);
    assert.ok(Array.isArray(example.requiredCapabilities));
    assert.ok(example.expectedDeliverables.length > 0);
    assert.ok(example.acceptanceCriteria.length > 0);
    assert.ok(Array.isArray(example.recommendedHarnesses));
    assert.ok(example.reviewPolicy && example.reviewPolicy.required === true);
    assert.ok(Array.isArray(example.params) && example.params.length > 0);
    for (const param of example.params) {
      assert.ok(param.name && param.type && param.label, `${id} 参数要有名字/类型/标签`);
      assert.notEqual(param.default, undefined, `${id}/${param.name} 要有默认值便于预演`);
    }
    for (const locale of ['zh', 'en']) {
      const template = normalizeTemplate(prepareExampleTemplate(example, 'workbuddy', locale));
      const verdict = validateTemplate(template, { harnessIds: ['workbuddy'] });
      assert.equal(verdict.ok, true, `${id}/${locale}: ${verdict.problems?.join('；')}`);
      assert.equal(template.riskLevel, example.riskLevel);
      assert.equal(template.acceptanceCriteria.length, example.acceptanceCriteria.length);
      assert.equal(template.defaults.harnesses[0], 'workbuddy');
      assert.ok(template.name);
      assert.ok(template.description);
      if (locale === 'en') {
        for (const node of template.graph.tasks) {
          if (node.kind === 'agent' || node.kind === 'verify') {
            assert.doesNotMatch(node.description, /[\u4e00-\u9fff]/, `${id} 英文节点仍残留中文`);
          }
        }
      }
      const rendered = renderTemplate(template, {});
      assert.equal(rendered.ok, true, `${id}/${locale} 渲染失败：${rendered.problems?.join('；')}`);
      assert.ok(rendered.graph.tasks.length >= 3);
    }
  }
});

test('C-05 三份高价值示例：结构覆盖多视角、反方审查与证据核查，并可运行预演', (t) => {
  const dir = tempDir(t);
  const core = {
    config: {
      settings: { workspaceRoots: [dir], sandbox: {}, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    workflows: { get: () => null },
  };
  const expectation = {
    'multi-perspective-analysis': { joins: 1, verifies: 1, parallel: ['tech', 'user', 'biz'] },
    'adversarial-review': { joins: 0, verifies: 1, chain: ['design', 'challenge', 'revise'] },
    'research-evidence-check': { joins: 1, verifies: 1, inputs: ['src'] },
  };
  for (const [id, want] of Object.entries(expectation)) {
    const example = WORKFLOW_EXAMPLES.find((item) => item.id === id);
    const tasks = example.graph.tasks;
    assert.equal(tasks.filter((item) => item.kind === 'join').length, want.joins, `${id} 汇合数量`);
    assert.equal(tasks.filter((item) => item.kind === 'verify').length, want.verifies, `${id} 复核数量`);
    if (want.parallel) {
      const join = tasks.find((item) => item.kind === 'join');
      assert.deepEqual([...join.dependencies].sort(), [...want.parallel].sort());
    }
    if (want.chain) {
      const byId = new Map(tasks.map((item) => [item.id, item]));
      assert.ok(byId.get(want.chain[1]).dependencies.includes(want.chain[0]));
      assert.ok(byId.get(want.chain[2]).dependencies.includes(want.chain[1]));
    }
    if (want.inputs) {
      assert.ok(tasks.some((item) => item.kind === 'input' && want.inputs.includes(item.id)));
    }
    const template = normalizeTemplate(prepareExampleTemplate(example, 'workbuddy', 'zh'));
    const preview = previewWorkflowRun(core, template, {});
    assert.equal(preview.ok, true, `${id} 预演失败：${preview.problems?.join('；')}`);
    assert.ok(preview.plan.tasks.length >= 3);
    assert.equal(preview.plan.workflowVersion, 1);
    assert.match(preview.plan.workflowFingerprint, /^[a-f0-9]{64}$/);
  }
});

test('C-05 旧示例兼容：旧三份示例仍存在，prepareExampleGraph 行为不变', () => {
  for (const id of ['parallel-review', 'verify-loop', 'conditional']) {
    const example = WORKFLOW_EXAMPLES.find((item) => item.id === id);
    assert.ok(example, `旧示例 ${id} 被删除了`);
    const graph = prepareExampleGraph(example, 'dsh');
    const verify = graph.tasks.find((item) => item.kind === 'verify');
    if (verify) assert.equal(verify.assignedHarness, 'dsh');
    for (const task of graph.tasks) {
      assert.equal('titleEn' in task, false);
      assert.equal('descriptionEn' in task, false);
    }
  }
});
