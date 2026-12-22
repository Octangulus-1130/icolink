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
import { waitForAclPins } from '../src/acl.js';

/**
 * 把文件换成同名目录。
 *
 * Windows 上刚删掉的文件可能还被 Defender/索引器短暂占着，mkdirSync 会拿到
 * 瞬时的 EPERM（CI 上偶发，同一台机器换个 Node 版本就过去了）。这不是被测
 * 行为的一部分，重试几百毫秒即可；不重试会让流水线因环境抖动变红。
 */
function replaceFileWithDir(target) {
  fs.rmSync(target);
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      fs.mkdirSync(target);
      return;
    } catch (error) {
      if (error?.code !== 'EPERM' || Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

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
  t.after(async () => {
    try {
      board.close('run_testu01');
    } catch {
      /* 没开过就算了 */
    }
    // Windows 的 ACL 收紧是后台 icacls 动作；不等它结束就删目录会撞上
    // EBUSY（文件被另一个进程占用）。
    await waitForAclPins();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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

test('Board#preamble 用 open 时给全的名单：未 declare 的同伴也要点名', (t) => {
  const { board } = tempBoard(t);
  const runId = 'run_testu01';
  board.open(runId, {
    prompt: '任务',
    cwd: os.tmpdir(),
    participants: [
      { harnessId: 'a', name: '甲' },
      { harnessId: 'b', name: '乙' },
      { harnessId: 'c', name: '丙' },
    ],
  });
  // 并发步骤里其他同伴还没来得及 declare：不能按已登记条目把人漏掉。
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });
  const first = board.preamble(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });
  assert.match(first, /参与者共 3 人：你、乙、丙/);
  assert.doesNotMatch(first, /目前只有你一个参与者/);

  board.declare(runId, { id: 'step_b1', harnessId: 'b', name: '乙' });
  const second = board.preamble(runId, { id: 'step_b1', harnessId: 'b', name: '乙' });
  assert.match(second, /参与者共 3 人：你、甲、丙/);

  // 圆桌第 2 轮 / 主管子任务：同一个 harness 换新 step 仍不把自己列成同伴。
  const again = board.preamble(runId, { id: 'step_a2', harnessId: 'a', name: '甲', round: 2 });
  assert.match(again, /参与者共 3 人：你、乙、丙/);
});

/* ── S-113：黑板目录的读取与写入边界 ───────────────────
 *
 * 黑板是「各 Agent 原始输出」的落盘点，同时也从磁盘读回来给面板看。
 * 两个方向都要防：读的时候不能顺着链接读到别的文件；写的时候不能顺着
 * 链接覆盖用户电脑上的其它文件。
 */

function makeDirLink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false;
    throw error;
  }
}

function makeFileLink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false;
    throw error;
  }
}

/**
 * 删掉一个目录链接。
 *
 * 不能用 `rmdirSync`：POSIX 上它只删**真目录**，碰到符号链接直接 ENOTDIR
 * （macOS / Linux 的 CI 就是这样在清理阶段挂掉的，而断言其实早就通过了）。
 * Windows 的 junction 又反过来——`unlinkSync` 删不掉，只能 `rmdirSync`。
 * 所以先试 unlink，失败再回落到 rmdir。
 */
function removeDirLink(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (
      error?.code === 'EPERM' ||
      error?.code === 'EACCES' ||
      error?.code === 'EISDIR' ||
      error?.code === 'EINVAL'
    ) {
      fs.rmdirSync(linkPath);
      return;
    }
    throw error;
  }
}

/** 运行目录里属于参与者的那些 .md（board.md 是汇总，不算）。 */
function entryFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md') && name !== 'board.md');
}

function outsideDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-board-out-'));
  t.after(async () => {
    await waitForAclPins();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return dir;
}

test('S-113 参与者文件被换成符号链接：不读内容，并给出明确原因', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu01';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });

  const dir = path.join(root, runId);
  const [file] = entryFiles(dir);
  const victim = path.join(outside, 'victim.txt');
  fs.writeFileSync(victim, 'TOP SECRET', 'utf8');
  fs.rmSync(path.join(dir, file));
  if (!makeFileLink(victim, path.join(dir, file))) {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }

  const snapshot = board.snapshot(runId);
  assert.equal(snapshot.entries[0].excerpt, '', '不能把链接目标的内容当成黑板内容');
  assert.match(snapshot.entries[0].problem, /符号链接/, '要说明为什么读不到，而不是静默留空');
  assert.ok(!JSON.stringify(snapshot).includes('TOP SECRET'), '外部文件内容不能进快照');
});

test('S-113 index.json 被换成符号链接：整份黑板按不可用处理，不解析外部文件', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu02';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });

  const dir = path.join(root, runId);
  const decoy = path.join(outside, 'decoy.json');
  fs.writeFileSync(decoy, JSON.stringify({ entries: [{ file: 'x', name: '伪造' }] }), 'utf8');
  fs.rmSync(path.join(dir, 'index.json'));
  if (!makeFileLink(decoy, path.join(dir, 'index.json'))) {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }

  // 用新实例强制走「从磁盘读回」那条路。
  const diskBoard = new Board({ root });
  assert.equal(diskBoard.snapshot(runId), null, '索引不可信时应当没有快照，而不是拿外部 JSON 顶替');
});

test('S-113 跑目录被换成 junction：从磁盘读回时拒绝', (t) => {
  const { root } = tempBoard(t);
  const runId = 'run_junc01';
  const outside = outsideDir(t);
  fs.mkdirSync(root, { recursive: true });
  if (!makeDirLink(outside, path.join(root, runId))) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  fs.writeFileSync(path.join(outside, 'index.json'), JSON.stringify({ entries: [] }), 'utf8');

  const diskBoard = new Board({ root });
  assert.equal(diskBoard.snapshot(runId), null, '跑目录本身是链接时，里面的「索引」不可信');
});

test('S-113 写 index.json 不跟随链接：链接被替换成普通文件，外部文件不变', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu03';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });

  const dir = path.join(root, runId);
  const victim = path.join(outside, 'victim.txt');
  fs.writeFileSync(victim, 'ORIGINAL', 'utf8');
  fs.rmSync(path.join(dir, 'index.json'));
  if (!makeFileLink(victim, path.join(dir, 'index.json'))) {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }

  // declare 会重写 index.json。
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIGINAL', '不能顺着链接改到外部文件');
  assert.equal(
    fs.lstatSync(path.join(dir, 'index.json')).isSymbolicLink(),
    false,
    '链接要被换成真正的索引文件',
  );
});

test('S-113 追加输出不跟随链接：链接被跳过，外部文件不变', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu04';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });

  const dir = path.join(root, runId);
  const [file] = entryFiles(dir);
  const victim = path.join(outside, 'victim.txt');
  fs.writeFileSync(victim, 'ORIGINAL', 'utf8');
  fs.rmSync(path.join(dir, file));
  if (!makeFileLink(victim, path.join(dir, file))) {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }

  board.append(runId, 'step_a1', 'SECRET OUTPUT');
  board.close(runId); // 触发一次 flush
  assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIGINAL', '追加不能写进链接目标');
});

/* 上面四条「换成链接」的用例在 Windows 上多半被跳过：建文件符号链接要管理员
 * 或开发者模式。同一道闸还有第二个分支 —— `!isFile()`，把文件换成目录就能
 * 触发，而建目录谁都能做。链接那条路测不到的时候，至少让这条分支有回归，
 * 不至于整块加固只靠跳过的用例背书。
 */

test('S-113 参与者文件被换成目录：不读内容，并说明不是普通文件', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu05';
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });

  const dir = path.join(root, runId);
  const [file] = entryFiles(dir);
  replaceFileWithDir(path.join(dir, file));

  const snapshot = board.snapshot(runId);
  assert.equal(snapshot.entries[0].excerpt, '', '目录不是黑板内容');
  assert.match(snapshot.entries[0].problem, /不是普通文件/, '要说明为什么读不到');
});

test('S-113 index.json 被换成目录：整份黑板按不可用处理', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu06';
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });

  const dir = path.join(root, runId);
  replaceFileWithDir(path.join(dir, 'index.json'));

  const diskBoard = new Board({ root });
  assert.equal(diskBoard.snapshot(runId), null, '索引不是普通文件时应当没有快照');
});

/* ── S-113（补充）：目录级检查与运行期替换 ───────────────
 *
 * 文件级的检查挡不住「目录被整个换掉」：run 目录换成 junction 之后，里面
 * 每个文件名都还正常，只是它们全都落在了别处。这一组用例盯的是目录本身，
 * 以及「不是只在初始化时查一次」这条要求。
 */

/** 把 linkPath 换成指向 target 的目录链接；返回还原函数，建不出来返回 null。 */
function swapToDirLink(target, linkPath) {
  fs.rmSync(linkPath, { recursive: true, force: true });
  if (!makeDirLink(target, linkPath)) return null;
  return () => {
    try {
      removeDirLink(linkPath);
    } catch {
      /* 已经被还原或删掉了 */
    }
    fs.mkdirSync(linkPath, { recursive: true });
  };
}

test('S-113 BOARD_ROOT 自身是符号链接：open 拒绝，不在外部建运行目录', (t) => {
  const root = path.join(os.tmpdir(), `icolink-board-${randomUUID()}`);
  const outside = outsideDir(t);
  const restore = swapToDirLink(outside, root);
  if (!restore) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  try {
    const board = new Board({ root });
    assert.equal(board.open('run_rootlink1', { prompt: '任务' }), null, '根目录是链接时不该开这张黑板');
    assert.deepEqual(fs.readdirSync(outside), [], '外部目录不能被建出运行目录');
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S-113 运行目录在 open 时已是 junction：拒绝开黑板，外部不落 index.json', async (t) => {
  const root = path.join(os.tmpdir(), `icolink-board-${randomUUID()}`);
  const outside = outsideDir(t);
  fs.mkdirSync(root, { recursive: true });
  const restore = swapToDirLink(outside, path.join(root, 'run_preexist1'));
  if (!restore) {
    t.skip('当前环境不允许创建目录链接');
    fs.rmSync(root, { recursive: true, force: true });
    return;
  }
  try {
    const board = new Board({ root });
    assert.equal(board.open('run_preexist1', { prompt: '任务' }), null, '已有的运行目录是链接时必须拒绝');
    assert.deepEqual(fs.readdirSync(outside), [], '外部目录不该出现 index.json');
  } finally {
    restore();
    await waitForAclPins();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('S-113 根目录在运行中被换成 junction：写入中止，外部无文件', async (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_rootswap1';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });
  // 后台 ACL 收紧会短暂占住目录，等它结束再换链接，否则 rename 会 EBUSY。
  await waitForAclPins();

  // 整棵根目录搬走，原位置换成指向外部的 junction —— 已经打开的黑板还在，
  // 内存里的 state.dir 也还是老路径，只有当场重验才能发现这件事。
  const moved = `${root}-moved`;
  fs.renameSync(root, moved);
  if (!makeDirLink(outside, root)) {
    fs.renameSync(moved, root);
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  try {
    board.declare(runId, { id: 'step_b1', harnessId: 'b', name: '乙' });
    board.append(runId, 'step_a1', 'LEAK-AFTER-SWAP');
    board.close(runId);
    assert.deepEqual(fs.readdirSync(outside), [], '根目录被换掉之后，任何写入都必须停手');
  } finally {
    removeDirLink(root);
    fs.renameSync(moved, root);
  }
});

test('S-113 运行目录在 open 后被换成 junction：declare 与 close 都不落到外部', async (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_dirswap1';
  const outside = outsideDir(t);
  board.open(runId, { prompt: '任务' });
  board.declare(runId, { id: 'step_a1', harnessId: 'a', name: '甲' });
  await waitForAclPins();

  const restore = swapToDirLink(outside, path.join(root, runId));
  if (!restore) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  try {
    board.declare(runId, { id: 'step_b1', harnessId: 'b', name: '乙' });
    board.append(runId, 'step_a1', 'LEAK-AFTER-SWAP');
    board.close(runId); // 触发 flush / render / writeIndex
    assert.deepEqual(fs.readdirSync(outside), [], '运行目录被换掉之后，任何写入都必须停手');
  } finally {
    restore();
  }
});

/* ── 黑板快照的参与者字段 ───────────────────────────────── */

test('黑板快照：实时与落盘快照都保留归一化后的 harnessId', (t) => {
  const { board, root } = tempBoard(t);
  const runId = 'run_testu09';
  board.open(runId, { prompt: '任务' });
  const longId = 'h'.repeat(80);
  board.declare(runId, { id: 'step_a1', harnessId: 'workbuddy', name: '甲' });
  board.declare(runId, { id: 'step_b1', harnessId: '  dsh  ', name: '乙' });
  board.declare(runId, { id: 'step_c1', harnessId: longId, name: '丙' });
  board.declare(runId, { id: 'step_d1', harnessId: { bad: true }, name: '丁' });

  const expected = ['workbuddy', 'dsh', longId.slice(0, 40), ''];
  const live = board.snapshot(runId);
  assert.deepEqual(
    live.entries.map((entry) => entry.harnessId),
    expected,
    '实时快照要带上 harnessId，并去掉空白、截断超长串、忽略非字符串',
  );

  board.close(runId);
  // 关闭后内存状态被清掉，必须从 index.json 读回，字段同样不能丢也不能变回原始脏值。
  const disk = new Board({ root }).snapshot(runId);
  assert.deepEqual(
    disk.entries.map((entry) => entry.harnessId),
    expected,
    '落盘再读回的快照同样保留归一化后的 harnessId',
  );
});
