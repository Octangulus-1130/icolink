import test from 'node:test';
import assert from 'node:assert/strict';

import { applyGraphOps } from '../src/graph-patch/index.js';
import { draftGraphView } from '../src/drafts/compile.js';

function draftWithTrigger() {
  return {
    schema: 1,
    id: 'drf_abcdef123456',
    revision: 1,
    defaults: { budget: null },
    graph: {
      tasks: [
        { id: 'trg1', kind: 'trigger', title: '手动触发', trigger: { type: 'manual', enabled: false } },
        {
          id: 't1',
          kind: 'agent',
          title: '执行',
          description: 'do',
          assignedHarness: 'workbuddy',
          dependencies: ['trg1'],
        },
      ],
    },
  };
}

test('F3 后端最小修复：GraphPatch updateTrigger 允许 trigger.permissions.sandboxMode 并仍拒绝越权字段', () => {
  const draft = draftWithTrigger();
  const ok = applyGraphOps(draft, [
    {
      op: 'updateTrigger',
      nodeId: 'trg1',
      trigger: {
        type: 'file',
        enabled: true,
        files: { paths: ['src/'] },
        params: { target: 'release' },
        permissions: { sandboxMode: 'required' },
      },
    },
  ]);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const triggerNode = ok.tasks.find((node) => node.id === 'trg1');
  assert.equal(triggerNode.trigger.type, 'file');
  assert.equal(triggerNode.trigger.enabled, true);
  assert.deepEqual(triggerNode.trigger.files.paths, ['src/']);
  assert.deepEqual(triggerNode.trigger.params, { target: 'release' });
  assert.equal(triggerNode.trigger.permissions.sandboxMode, 'required');
  assert.equal(triggerNode.trigger.permissions.fullAccess, false);

  const full = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { permissions: { fullAccess: true } } },
  ]);
  assert.equal(full.ok, false);
  const secret = applyGraphOps(draft, [{ op: 'updateTrigger', nodeId: 'trg1', trigger: { secret: 'x' } }]);
  assert.equal(secret.ok, false);
  const unknown = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { permissions: { evil: true } } },
  ]);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'patch_field_forbidden');
  const badSandbox = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { permissions: { sandboxMode: 'loose' } } },
  ]);
  assert.equal(badSandbox.ok, false);
  const github = applyGraphOps(draft, [{ op: 'updateTrigger', nodeId: 'trg1', trigger: { type: 'github' } }]);
  assert.equal(github.ok, false);
  const protoParam = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: JSON.parse('{"__proto__":"x"}') } },
  ]);
  assert.equal(protoParam.ok, false);
  const badKey = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: { '1bad': 'x' } } },
  ]);
  assert.equal(badKey.ok, false);
  const secretParam = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: { secret: 'abc' } } },
  ]);
  assert.equal(secretParam.ok, false);
  const fullParam = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: { fullAccess: 'x' } } },
  ]);
  assert.equal(fullParam.ok, false);
  const longParam = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: { note: 'x'.repeat(201) } } },
  ]);
  assert.equal(longParam.ok, false);
  const badNumberParam = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { params: { n: Infinity } } },
  ]);
  assert.equal(badNumberParam.ok, false);

  const nestedSecret = applyGraphOps(draft, [
    {
      op: 'updateTrigger',
      nodeId: 'trg1',
      trigger: { runComplete: { secret: 'leak', permissions: { fullAccess: true } } },
    },
  ]);
  assert.equal(nestedSecret.ok, false);
  assert.equal(nestedSecret.code, 'patch_field_forbidden');
  const nestedTarget = applyGraphOps(draft, [
    {
      op: 'updateTrigger',
      nodeId: 'trg1',
      trigger: { runComplete: { target: { fullAccess: true } } },
    },
  ]);
  assert.equal(nestedTarget.ok, false);
  const badStates = applyGraphOps(draft, [
    { op: 'updateTrigger', nodeId: 'trg1', trigger: { runComplete: { onStates: ['EVIL'] } } },
  ]);
  assert.equal(badStates.ok, false);
  const goodRunComplete = applyGraphOps(draft, [
    {
      op: 'updateTrigger',
      nodeId: 'trg1',
      trigger: {
        type: 'runComplete',
        runComplete: { target: { runId: 'run_abcd' }, onStates: ['COMPLETED'] },
      },
    },
  ]);
  assert.equal(goodRunComplete.ok, true, JSON.stringify(goodRunComplete));
  assert.deepEqual(goodRunComplete.tasks.find((node) => node.id === 'trg1').trigger.runComplete, {
    target: { runId: 'run_abcd' },
    onStates: ['COMPLETED'],
  });
});

test('F3 后端：draftGraphView 投影 trigger 属性但不包含 secret', () => {
  const draft = draftWithTrigger();
  const node = draft.graph.tasks[0];
  node.trigger = {
    ...node.trigger,
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 300 },
    permissions: { fullAccess: true, sandboxMode: 'prefer' },
    secret: 'should-not-leak',
    params: { target: 'release' },
  };
  const view = draftGraphView(draft);
  const trg = view.nodes.find((item) => item.id === 'trg1');
  assert.ok(trg);
  assert.equal(trg.kind, 'trigger');
  assert.equal(trg.trigger.type, 'schedule');
  assert.equal(trg.trigger.enabled, true);
  assert.equal(trg.trigger.schedule.everySec, 300);
  assert.equal(trg.trigger.permissions.fullAccess, false);
  assert.equal(trg.trigger.permissions.sandboxMode, 'prefer');
  assert.equal('secret' in trg.trigger, false);
  assert.equal(JSON.stringify(view).includes('should-not-leak'), false);

  // 未归一化原始对象也不得经投影泄漏嵌套 secret/fullAccess 或敏感参数
  node.trigger = {
    ...node.trigger,
    params: { safe: 'ok', secret: 'param-secret', fullAccess: 'x' },
    runComplete: {
      secret: 'nested-secret',
      permissions: { fullAccess: true },
      target: { runId: 'run_abcd', evil: 'x' },
      onStates: ['COMPLETED', 'EVIL'],
    },
  };
  const rawView = draftGraphView(draft);
  const rawTrg = rawView.nodes.find((item) => item.id === 'trg1');
  const rawJson = JSON.stringify(rawTrg);
  assert.deepEqual(rawTrg.trigger.params, { safe: 'ok' });
  assert.equal(rawJson.includes('param-secret'), false);
  assert.equal(rawJson.includes('nested-secret'), false);
  assert.equal(rawJson.includes('fullAccess":true'), false);
  assert.deepEqual(rawTrg.trigger.runComplete, {
    target: { runId: 'run_abcd' },
    onStates: ['COMPLETED'],
  });

  // 负数/越界 schedule、debounce、limits 投影时夹紧到允许范围
  node.trigger = {
    ...node.trigger,
    schedule: { everySec: -5 },
    files: { paths: ['src/'], debounceSec: -2 },
    limits: { minIntervalSec: -1, maxRunsPerHour: -3 },
  };
  const clampedTrg = draftGraphView(draft).nodes.find((item) => item.id === 'trg1');
  assert.equal(clampedTrg.trigger.schedule.everySec, 60);
  assert.equal(clampedTrg.trigger.files.debounceSec, 0);
  assert.equal(clampedTrg.trigger.limits.minIntervalSec, 0);
  assert.equal(clampedTrg.trigger.limits.maxRunsPerHour, 1);
});

test('F3 模板编辑器模型：trigger 节点往返保留 trigger 属性且去除 secret', async () => {
  const { nodesFromTemplate, nodesToTasks } = await import('../public/workflow-model.js');
  const template = {
    graph: {
      tasks: [
        {
          id: 'trg1',
          kind: 'trigger',
          title: '入口',
          trigger: {
            type: 'schedule',
            enabled: true,
            schedule: { everySec: 600 },
            permissions: { fullAccess: false, sandboxMode: 'inherit' },
            secret: 'x',
          },
        },
      ],
    },
  };
  const nodes = nodesFromTemplate(template);
  assert.equal(nodes[0].kind, 'trigger');
  assert.equal(nodes[0].trigger.type, 'schedule');
  const tasks = nodesToTasks(nodes);
  assert.equal(tasks[0].kind, 'trigger');
  assert.equal(tasks[0].trigger.schedule.everySec, 600);
  assert.equal('secret' in tasks[0].trigger, false);
  assert.equal(tasks[0].trigger.permissions.fullAccess, false);
  assert.equal('fullAccess' in tasks[0].trigger, false);

  const hostile = nodesToTasks([
    {
      ...nodes[0],
      trigger: {
        ...nodes[0].trigger,
        secret: 'leak',
        permissions: { fullAccess: true, sandboxMode: 'prefer' },
      },
    },
  ]);
  assert.equal(JSON.stringify(hostile).includes('leak'), false);
  assert.equal(hostile[0].trigger.permissions.fullAccess, false);
  assert.equal(hostile[0].trigger.permissions.sandboxMode, 'prefer');
});
