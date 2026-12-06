/* 黑板前言的回归测试。
 *
 * 这段文字是直接拼进 prompt 的，写错一次就是整轮白跑 —— 线上真出现过：
 * WorkBuddy 只吐回一句「I'll re-check the board files right before answering…」
 * 就结束了这一轮，一个字都不给。那两个坑必须钉死：
 *
 *  1. 不许出现黑板目录的路径，也不许邀请 Agent 去读。黑板在
 *     settings.workspaceRoots 之外，沙箱会拒；工具全关的 Harness 连读的
 *     能力都没有。摆在眼前的路径会引诱工具型 Agent 反复换写法重试。
 *  2. 不许声称「别人的结论已经写进任务里」。广播、主管派活、圆桌第 1 轮都
 *     没有同伴产出，这句硬断言会和同一份 prompt 里的协作前言打架。
 *     所以只允许条件句。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Board, preambleText } from '../src/board.js';

test('前言不出现任何路径，也不邀请去读文件', () => {
  for (const peers of [[], ['DSH'], ['DSH', 'WorkBuddy']]) {
    const text = preambleText(peers);
    assert.ok(!text.includes('/'), `不该有路径分隔符：${text}`);
    assert.ok(!text.includes('\\'), `不该有反斜杠路径：${text}`);
    assert.ok(!text.includes('~'), `不该有 home 展开：${text}`);
    assert.ok(!text.includes('.icolink'), `不该提黑板目录：${text}`);
    assert.doesNotMatch(text, /读取|去读|查看|打开|读一下|看一下/, `不该邀请去读：${text}`);
  }
});

test('前言用条件句交代同伴产出，不给硬承诺', () => {
  const text = preambleText(['DSH']);
  // 现文案里一个「已经」都没有：这句一旦写成陈述句，就会和同一份 prompt 里的
  // 协作前言互相拆台（广播、派活、圆桌第 1 轮压根没有同伴产出）。
  assert.ok(!text.includes('已经'), `不该硬承诺同伴产出：${text}`);
  assert.ok(!text.includes('写在任务里'), `不该声称已写进任务：${text}`);
  assert.ok(text.includes('没给就是没有'), `应明确「没给就是没有」：${text}`);
});

test('前言明确不需要自己写文件', () => {
  assert.match(preambleText(['DSH']), /不需要你自己写任何文件/);
});

test('单独运行时说只有自己，且不出现空的并列名单', () => {
  const text = preambleText([]);
  assert.match(text, /目前只有你一个参与者/);
  assert.ok(!text.includes('、'), `不该留空名单占位：${text}`);
});

test('多人时按传入顺序点名并去重', () => {
  const text = preambleText(['DSH', 'WorkBuddy', 'DSH', '', null]);
  assert.match(text, /参与者共 3 人：你、DSH、WorkBuddy/);
  assert.equal((text.match(/DSH/g) || []).length, 1, '同名只该出现一次');
});

test('名单不给「加法」措辞：没有「还有」「另有」', () => {
  // 「同时参与的还有：X」会把已经算进人数里的人再追加一遍，读起来像多一个人。
  // 线上出现过两位参与者互相说「第三位还没输出」，就是这么来的。
  for (const peers of [['DSH'], ['DSH', 'WorkBuddy']]) {
    const text = preambleText(peers);
    assert.doesNotMatch(text, /还有|另有/, `名单不该用加法措辞：${text}`);
    assert.match(text, /名单之外没有其他参与者/);
  }
});

test('peers 传 undefined 不炸', () => {
  assert.doesNotThrow(() => preambleText(undefined));
  assert.match(preambleText(undefined), /目前只有你一个参与者/);
});

/* 上面都在测纯函数。真正把黑板目录拼进 prompt 的是 Board#preamble，
 * 所以还得有一条把类跑起来的用例 —— 否则把 state.dir 加回返回值，
 * 纯函数那几条照样全绿。 */

function tempBoard(t) {
  const root = path.join(os.tmpdir(), `icolink-board-${randomUUID()}`);
  const board = new Board({ root });
  t.after(() => {
    try {
      board.close('run_testu01');
    } catch {
      /* 没开过就算了 */
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { board, root };
}

test('Board#preamble 不带黑板目录：目录不能被写进 prompt', (t) => {
  const { board, root } = tempBoard(t);
  board.open('run_testu01', { prompt: '任务', cwd: os.tmpdir() });
  board.declare('run_testu01', { id: 'step_a1', harnessId: 'a', name: '甲' });
  board.declare('run_testu01', { id: 'step_b1', harnessId: 'b', name: '乙' });

  const text = board.preamble('run_testu01', { id: 'step_a1', harnessId: 'a', name: '甲' });
  assert.ok(!text.includes(root), `前言里出现了黑板目录：${text}`);
  assert.ok(!text.includes('/'), `前言里出现了路径分隔符：${text}`);
  assert.match(text, /你、乙/);
});

test('圆桌第 2 轮：同一个 harness 的新 step 不该把自己列成同伴', (t) => {
  const { board } = tempBoard(t);
  board.open('run_testu01', { prompt: '任务', cwd: os.tmpdir() });
  board.declare('run_testu01', { id: 'step_a1', harnessId: 'a', name: '甲', round: 1 });
  board.declare('run_testu01', { id: 'step_b1', harnessId: 'b', name: '乙', round: 1 });

  // 第 2 轮换了个新 stepId，但人还是甲。按 step 比会把自己算成同伴。
  const text = board.preamble('run_testu01', { id: 'step_a2', harnessId: 'a', name: '甲', round: 2 });
  assert.ok(!text.includes('甲'), `不该把自己列进同伴：${text}`);
  assert.match(text, /参与者共 2 人：你、乙/);
});
