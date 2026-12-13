import test from 'node:test';
import assert from 'node:assert/strict';

import { explainNode } from '../public/node-explain.js';

/**
 * UI-05：节点说明要回答「它会怎么走」，不是重复一句类型名。
 *
 * 条件节点最容易看错：用户看到 contains 与一个输入框，却不知道哪条线算
 * 成立；汇合节点则容易把 quorum 的「够数」理解成「全部」。这里把配置
 * 归一化成稳定的 code + 参数，界面再翻译。
 */

test('UI-05 条件节点：带上游名、运算与匹配值', () => {
  const info = explainNode(
    { kind: 'condition', condition: { op: 'notContains', value: '失败' }, dependencies: ['a'] },
    { upstream: [{ id: 'a', title: '代码审查' }] },
  );
  assert.equal(info.code, 'condition');
  assert.equal(info.params.source, '代码审查');
  assert.equal(info.params.op, 'notContains');
  assert.equal(info.params.value, '失败');
});

test('UI-05 条件节点：上游或匹配值缺失时不编造内容', () => {
  const info = explainNode({ kind: 'condition' }, { upstream: [] });
  assert.equal(info.params.source, '');
  assert.equal(info.params.op, 'contains');
  assert.equal(info.params.value, '');
});

test('UI-05 汇合：all / any 的「N」是实际上游数，不是配置里的 0', () => {
  const upstream = ['甲', '乙', '丙'];
  assert.equal(explainNode({ kind: 'join', joinMode: 'all' }, { upstream }).code, 'join-all');
  assert.equal(explainNode({ kind: 'join', joinMode: 'all' }, { upstream }).params.count, 3);
  assert.equal(explainNode({ kind: 'join', joinMode: 'any' }, { upstream }).code, 'join-any');
  assert.equal(explainNode({ kind: 'join', joinMode: 'any' }, { upstream }).params.count, 3);
});

test('UI-05 汇合 quorum：至少 2，负数/NaN 不产生「至少 0 个」', () => {
  const upstream = ['甲', '乙', '丙'];
  for (const asked of [1, 0, -5, Number.NaN, 'x']) {
    const info = explainNode({ kind: 'join', joinMode: 'quorum', joinCount: asked }, { upstream });
    assert.equal(info.code, 'join-quorum');
    assert.equal(info.params.count, 2, String(asked));
  }
  const three = explainNode({ kind: 'join', joinMode: 'quorum', joinCount: 3 }, { upstream });
  assert.equal(three.params.count, 3);
});

test('UI-05 汇合：上游名单原样带回，供界面写「来自谁」', () => {
  const info = explainNode(
    { kind: 'join', joinMode: 'all' },
    {
      upstream: [{ id: 'a', title: '审查' }, '构建', { id: 'c' }],
    },
  );
  assert.deepEqual(info.params.upstream, ['审查', '构建', 'c']);
});

test('UI-05 其它节点：返回稳定 code，不冒充条件/汇合', () => {
  assert.equal(explainNode({ kind: 'agent' }).code, 'agent');
  assert.equal(explainNode({ kind: 'verify' }).code, 'verify');
  assert.equal(explainNode({ kind: 'subflow', templateId: 'wf_x' }).params.template, 'wf_x');
  assert.equal(explainNode({ kind: 'input', files: ['a.md', 'b.md'] }).params.files, 2);
  assert.equal(explainNode({ kind: 'output', files: ['r.md'] }).code, 'output');
  assert.equal(explainNode(null), null);
});
