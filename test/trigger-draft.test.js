import test from 'node:test';
import assert from 'node:assert/strict';

import { decideRefresh } from '../public/trigger-draft.js';

/**
 * C01-1：刷新列表不能覆盖未保存的草稿。
 *
 * 触发器视图每次打开都会 refresh()。旧实现在 refresh 末尾无条件
 * select(..., { keepDirty: true })，而 select 仍会把 dirty 置 false 并用
 * 服务端数据重填全部字段——用户切走再回来，改了一半的配置就没了。
 *
 * 这里把「刷新后表单怎么办」抽成纯函数：只有确定要换一条、且没有草稿时
 * 才回填。
 */

test('C01-1 有未保存改动且当前触发器还在：保留草稿，不回填表单', () => {
  const plan = decideRefresh({
    currentId: 'trg_aaaa1111',
    dirty: true,
    ids: ['trg_aaaa1111', 'trg_bbbb2222'],
    firstId: 'trg_aaaa1111',
  });
  assert.equal(plan.action, 'keep-current');
  assert.equal(plan.id, 'trg_aaaa1111');
});

test('C01-1 没有改动：按当前选中项回填，保持原有行为', () => {
  const plan = decideRefresh({
    currentId: 'trg_aaaa1111',
    dirty: false,
    ids: ['trg_aaaa1111'],
    firstId: 'trg_aaaa1111',
  });
  assert.equal(plan.action, 'select');
});

test('C01-1 正在编辑的触发器被删了：草稿留成新建，不静默清空', () => {
  const plan = decideRefresh({
    currentId: 'trg_gone0000',
    dirty: true,
    ids: ['trg_bbbb2222'],
    firstId: 'trg_bbbb2222',
  });
  assert.equal(plan.action, 'orphan-draft');
});

test('C01-1 正在编辑的触发器被删了且没有改动：退回第一条', () => {
  const plan = decideRefresh({
    currentId: 'trg_gone0000',
    dirty: false,
    ids: ['trg_bbbb2222'],
    firstId: 'trg_bbbb2222',
  });
  assert.equal(plan.action, 'select');
  assert.equal(plan.id, 'trg_bbbb2222');
});

test('C01-1 新建草稿未保存：刷新时保留，不被列表第一条替换', () => {
  const plan = decideRefresh({
    currentId: '',
    dirty: true,
    ids: ['trg_aaaa1111'],
    firstId: 'trg_aaaa1111',
  });
  assert.equal(plan.action, 'keep-draft');
});

test('C01-1 没有任何触发器且没有草稿：进入空表单', () => {
  const plan = decideRefresh({
    currentId: '',
    dirty: false,
    ids: [],
    firstId: '',
  });
  assert.equal(plan.action, 'new-draft');
});

test('C01-1 入参缺失不抛错：按空列表处理', () => {
  const plan = decideRefresh({});
  assert.equal(plan.action, 'new-draft');
});
