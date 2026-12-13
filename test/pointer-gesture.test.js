import test from 'node:test';
import assert from 'node:assert/strict';

import { activeGestureCount, beginPointerGesture, cancelPointerGestures } from '../public/pointer-gesture.js';

/**
 * C01-3：指针手势必须有统一的结束路径。
 *
 * 旧的画布代码只监听 pointermove / pointerup。触控被系统手势打断、窗口失焦、
 * 设备断开时浏览器发的是 pointercancel，拖动状态与 window 上的监听器都留在
 * 原地；下一次 pointermove 还会继续改节点位置。这里用一个最小的假事件源
 * 验证生命周期：四种结束来源都要清理监听器，且只回调一次。
 */

function fakeTarget(name = 'target') {
  const handlers = new Map();
  return {
    name,
    addEventListener(type, fn) {
      const list = handlers.get(type) || [];
      list.push(fn);
      handlers.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = handlers.get(type) || [];
      handlers.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    dispatch(type, event = {}) {
      for (const fn of [...(handlers.get(type) || [])]) fn({ type, ...event });
    },
    count(type) {
      return (handlers.get(type) || []).length;
    },
    total() {
      let sum = 0;
      for (const list of handlers.values()) sum += list.length;
      return sum;
    },
  };
}

test('C01-3 pointermove 正常转发，pointerup 结束并清空全部监听', () => {
  const target = fakeTarget();
  const moves = [];
  let ended = 0;
  beginPointerGesture({
    moveTarget: target,
    keyTarget: target,
    onMove: (event) => moves.push(event.x),
    onEnd: () => {
      ended += 1;
    },
  });
  assert.equal(target.count('pointermove'), 1);
  assert.equal(target.count('pointerup'), 1);
  assert.equal(target.count('pointercancel'), 1);
  assert.equal(target.count('lostpointercapture'), 1);
  assert.equal(target.count('keydown'), 1);

  target.dispatch('pointermove', { x: 1 });
  target.dispatch('pointermove', { x: 2 });
  target.dispatch('pointerup');
  assert.deepEqual(moves, [1, 2]);
  assert.equal(ended, 1);
  assert.equal(target.total(), 0, '结束后不能留下任何监听器');
  assert.equal(activeGestureCount(), 0);
});

test('C01-3 pointercancel 走取消路径：不触发 onEnd，只回调一次 onCancel', () => {
  const target = fakeTarget();
  let ended = 0;
  const reasons = [];
  beginPointerGesture({
    moveTarget: target,
    keyTarget: target,
    onEnd: () => {
      ended += 1;
    },
    onCancel: (reason) => reasons.push(reason),
  });
  target.dispatch('pointercancel');
  target.dispatch('pointerup');
  target.dispatch('pointercancel');
  assert.equal(ended, 0, '系统打断不是一次正常结束');
  assert.deepEqual(reasons, ['pointercancel']);
  assert.equal(target.total(), 0);
});

test('C01-3 拖动中按 Escape 取消，并清空监听', () => {
  const target = fakeTarget();
  const reasons = [];
  beginPointerGesture({
    moveTarget: target,
    keyTarget: target,
    onCancel: (reason) => reasons.push(reason),
  });
  target.dispatch('keydown', { key: 'Enter' });
  target.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual(reasons, ['escape']);
  assert.equal(target.total(), 0);
});

test('C01-3 lostpointercapture 只在捕获元素匹配时结束', () => {
  const target = fakeTarget();
  const captured = fakeTarget('captured');
  const reasons = [];
  const gesture = beginPointerGesture({
    moveTarget: target,
    keyTarget: target,
    captureTarget: captured,
    onCancel: (reason) => reasons.push(reason),
  });
  target.dispatch('lostpointercapture', { target: fakeTarget('other') });
  assert.equal(gesture.active, true, '别的元素的 capture 丢失与本次手势无关');
  target.dispatch('lostpointercapture', { target: captured });
  assert.deepEqual(reasons, ['lostpointercapture']);
  assert.equal(gesture.active, false);
});

test('C01-3 显式 cancel 与视图切换：所有活跃手势一起收掉，且可重复调用', () => {
  const first = fakeTarget();
  const second = fakeTarget();
  const reasons = [];
  const a = beginPointerGesture({
    moveTarget: first,
    keyTarget: first,
    onCancel: (reason) => reasons.push(`a:${reason}`),
  });
  beginPointerGesture({
    moveTarget: second,
    keyTarget: second,
    onCancel: (reason) => reasons.push(`b:${reason}`),
  });
  assert.equal(activeGestureCount(), 2);

  a.cancel();
  a.cancel();
  assert.equal(first.total(), 0);
  assert.equal(activeGestureCount(), 1);

  assert.equal(cancelPointerGestures('view-close'), 0);
  assert.deepEqual(reasons, ['a:manual', 'b:view-close']);
  assert.equal(second.total(), 0);
});
