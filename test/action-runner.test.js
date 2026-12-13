import test from 'node:test';
import assert from 'node:assert/strict';

import { createActionRunner, noteBackgroundError } from '../public/app/action-runner.js';

/**
 * H2：用户操作必须有失败反馈，后台刷新必须留诊断。
 *
 * 这两条是纯函数，不需要 DOM；`notify` / `errorText` 用替身注入，断言
 * 文案里同时出现「哪件事」与「为什么」。
 */

function fakeContext() {
  const calls = [];
  return {
    calls,
    notify: (message, tone) => calls.push({ message, tone }),
    errorText: (error) => error.message,
  };
}

test('H2 runUiAction：失败时 toast 带动作名与原因', async () => {
  const ctx = fakeContext();
  const runAction = createActionRunner(ctx);
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => warns.push(args);
  try {
    await runAction(
      () => {
        throw new Error('磁盘已满');
      },
      { label: '保存项目' },
    );
  } finally {
    console.warn = original;
  }

  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].tone, 'error');
  assert.match(ctx.calls[0].message, /保存项目/);
  assert.match(ctx.calls[0].message, /磁盘已满/);
  assert.equal(warns.length, 1, '原始错误应留在控制台');
  assert.match(String(warns[0][1]?.message), /磁盘已满/);
});

test('H2 runUiAction：成功时不打扰用户', async () => {
  const ctx = fakeContext();
  const runAction = createActionRunner(ctx);
  await runAction(async () => 'ok', { label: '保存项目' });
  assert.equal(ctx.calls.length, 0);
});

test('H2 runUiAction：没给动作名时用通用文案，不吞错', async () => {
  const ctx = fakeContext();
  const runAction = createActionRunner(ctx);
  await runAction(() => Promise.reject(new Error('连接被拒绝')));
  assert.equal(ctx.calls.length, 1);
  assert.match(ctx.calls[0].message, /操作失败/);
  assert.match(ctx.calls[0].message, /连接被拒绝/);
});

test('H2 noteBackgroundError：只写诊断，不弹 toast', () => {
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => warns.push(args);
  try {
    noteBackgroundError('历史刷新', new Error('超时'));
  } finally {
    console.warn = original;
  }
  assert.equal(warns.length, 1);
  assert.match(String(warns[0][0]), /历史刷新/);
  assert.match(String(warns[0][1]?.message), /超时/);
});
