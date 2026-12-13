import test from 'node:test';
import assert from 'node:assert/strict';

import { decideRefresh, watchFormEdits } from '../public/trigger-draft.js';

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

test('C01-1 dirty 跟踪用表单级委托：input 与 change 都算，解绑后不再回调', () => {
  const handlers = new Map();
  const form = {
    addEventListener(type, fn) {
      handlers.set(type, [...(handlers.get(type) || []), fn]);
    },
    removeEventListener(type, fn) {
      handlers.set(
        type,
        (handlers.get(type) || []).filter((item) => item !== fn),
      );
    },
    dispatch(type) {
      for (const fn of handlers.get(type) || []) fn();
    },
  };
  let calls = 0;
  const off = watchFormEdits(form, () => {
    calls += 1;
  });
  // 工作流下拉框只会发 change：只绑 input 的旧实现漏掉的正是这一条。
  form.dispatch('change');
  form.dispatch('input');
  assert.equal(calls, 2);
  off();
  form.dispatch('change');
  assert.equal(calls, 2, '解绑后不能再回调');
});

test('C01-1 watchFormEdits 对不存在的表单是空操作', () => {
  const off = watchFormEdits(null, () => {
    throw new Error('不该被调用');
  });
  assert.equal(typeof off, 'function');
  off();
});
