import test from 'node:test';
import assert from 'node:assert/strict';

import { WORKFLOW_EXAMPLES, exampleText, prepareExampleGraph } from '../public/examples.js';
import { normalizeTemplate, validateTemplate } from '../src/workflows/schema.js';

/**
 * UI-06 示例模板：界面上点一下就会 POST 成真模板，所以这里必须先证明
 * 三份图都能过服务端同一套归一化与校验——否则用户点「使用」只会拿到 400。
 */

test('UI-06 示例模板：三份都能通过 normalizeTemplate + validateTemplate', () => {
  assert.ok(WORKFLOW_EXAMPLES.length >= 3);
  for (const example of WORKFLOW_EXAMPLES) {
    const text = exampleText(example);
    assert.ok(text.name, `${example.id} 需要名字`);
    const template = normalizeTemplate({
      name: text.name,
      description: text.description,
      graph: prepareExampleGraph(example, 'workbuddy'),
    });
    // 示例不绑定具体执行者：按本机可用的来。校验时给一台「有 Harness」的机器。
    const checked = validateTemplate(template, { harnessIds: ['workbuddy'] });
    assert.equal(checked.ok, true, `${example.id}: ${checked.problems?.join('；')}`);
  }
});

test('UI-06 示例模板：id 唯一，节点 id 在各自图内唯一', () => {
  const ids = new Set();
  for (const example of WORKFLOW_EXAMPLES) {
    assert.equal(ids.has(example.id), false, `重复的示例 id：${example.id}`);
    ids.add(example.id);
    const nodes = example.graph.tasks.map((item) => item.id);
    assert.equal(new Set(nodes).size, nodes.length, `${example.id} 节点 id 重复`);
  }
});

test('UI-06 示例模板：并行评审真的用了汇合，条件分支两侧都接上', () => {
  const parallel = WORKFLOW_EXAMPLES.find((item) => item.id === 'parallel-review');
  const join = parallel.graph.tasks.find((item) => item.kind === 'join');
  assert.equal(join.joinMode, 'all');
  assert.deepEqual([...join.dependencies].sort(), ['a', 'b']);

  const conditional = WORKFLOW_EXAMPLES.find((item) => item.id === 'conditional');
  const branches = conditional.graph.tasks.filter((item) => item.branch);
  assert.deepEqual(branches.map((item) => item.branch.matches).sort(), [false, true]);
  for (const node of branches) assert.equal(node.branch.ref, 'c');
});

test('UI-06 示例模板：验证节点在创建时补上本机执行者', () => {
  const verify = WORKFLOW_EXAMPLES.find((item) => item.id === 'verify-loop');
  const prepared = prepareExampleGraph(verify, 'dsh');
  const verifyNode = prepared.tasks.find((item) => item.kind === 'verify');
  assert.equal(verifyNode.assignedHarness, 'dsh');
  // 原始定义不被改动：同一份示例可以给不同机器反复用。
  assert.equal(verify.graph.tasks.find((item) => item.kind === 'verify').assignedHarness, undefined);
});

test('UI-06 示例模板：英文界面取英文，未知语言回中文，不会返回空串', () => {
  const first = WORKFLOW_EXAMPLES[0];
  assert.equal(exampleText(first, 'en').name, first.name.en);
  assert.equal(exampleText(first, 'zh').name, first.name.zh);
  assert.equal(exampleText(first, 'fr').name, first.name.zh);
  assert.equal(exampleText(null).name, '');
});

test('UI-06 示例模板：英文界面连节点标题与说明也取英文，不残留 *En 字段', () => {
  for (const example of WORKFLOW_EXAMPLES) {
    const zh = prepareExampleGraph(example, 'workbuddy', 'zh');
    const en = prepareExampleGraph(example, 'workbuddy', 'en');
    for (let index = 0; index < zh.tasks.length; index += 1) {
      const zhTask = zh.tasks[index];
      const enTask = en.tasks[index];
      const source = example.graph.tasks[index];
      assert.equal(zhTask.title, source.title);
      if (source.titleEn) {
        assert.equal(enTask.title, source.titleEn, `${example.id}/${source.id} 英文标题`);
        assert.notEqual(enTask.title, source.title);
      }
      if (source.descriptionEn) {
        assert.equal(enTask.description, source.descriptionEn, `${example.id}/${source.id} 英文说明`);
      }
      for (const task of [zhTask, enTask]) {
        assert.equal('titleEn' in task, false, '提交给服务端的图不应带辅助字段');
        assert.equal('descriptionEn' in task, false, '提交给服务端的图不应带辅助字段');
      }
    }
  }
});
