/* 文件监听的递归能力（A-405 的边界之一）。
 *
 * README 曾把「目录监听不递归」写成边界，但它其实是产品缺口：用户写
 * `watch .` 期待的是整棵树。真实原因在实现里——Node 的
 * `fs.watch(dir, { recursive: true })` 只在 macOS/Windows 可用，Linux 会抛
 * ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，所以必须有回退实现。
 *
 * 这一组测试盯两件事：
 * 1. 递归真的生效（子目录里的变化能被看到），两条实现路径都要成立；
 * 2. 回退实现有边界，超了要**说出来**，不能静默少监听。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WATCH_LIMITS, createManualWatcher, createPathWatcher } from '../src/triggers/watch.js';

/**
 * 建临时目录，并按**正确顺序**登记清理：先关监听，再删目录。
 *
 * 顺序反了会出两种毛病：Windows 上「目录还被 watcher 挂着」时删除可能拿到
 * ENOTEMPTY（CI 与本机都偶发红过）；极端情况下删除会卡住，整个测试进程退不出去。
 * 清理本身也绝不抛：清理失败不该让已经跑完的用例变红，剩下的交给系统临时目录。
 */
function setup(t, prefix = 'icolink-watch-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const closers = [];
  t.after(async () => {
    for (const close of closers.splice(0)) {
      try {
        await close();
      } catch {
        /* 监听可能自己已经关了 */
      }
    }
    // 关掉之后给系统一点时间释放目录句柄，再删。
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* 删不掉就留给系统临时目录，不影响断言 */
    }
  });
  return { dir, track: (close) => closers.push(close) };
}

/** 轮询等待：fs.watch 的事件是异步的，CI 上偶尔慢，给足窗口而不是死等固定时长。 */
async function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    if (check()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * 等内核把 watch 真正挂上再写文件。
 *
 * macOS 的 FSEvents 在 watch 刚创建时可能还没生效：紧接着的第一次写入会被
 * 丢掉（CI 的 macOS 作业红过一次）。这不是实现的问题，是测试的时序假设。
 */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

test('A-405 递归监听：子目录里的文件变化能被看到', async (t) => {
  const { dir: root, track } = setup(t);
  const nested = path.join(root, 'src', 'deep');
  fs.mkdirSync(nested, { recursive: true });

  const seen = [];
  const watcher = createPathWatcher(root, { onFile: (relative) => seen.push(relative) });
  track(() => watcher.close());
  await settle();

  fs.writeFileSync(path.join(nested, 'a.txt'), 'x');
  const hit = await waitFor(() => seen.some((item) => item.includes('a.txt')));
  assert.ok(hit, `子目录变化应当触发，实际收到：${JSON.stringify(seen)}`);
  // 相对路径里应当能看出它在深层目录，而不是被压成裸文件名。
  assert.ok(
    seen.some((item) => item.includes('deep') && item.includes('a.txt')),
    `事件应带相对路径，实际：${JSON.stringify(seen)}`,
  );
});

test('A-405 递归监听：新建子目录后往里写也能抓到', async (t) => {
  const { dir: root, track } = setup(t);
  const seen = [];
  const watcher = createPathWatcher(root, { onFile: (relative) => seen.push(relative) });
  track(() => watcher.close());

  const fresh = path.join(root, 'created-later');
  fs.mkdirSync(fresh);
  // 给回退实现补挂监听留一点时间，再写文件。
  await new Promise((resolve) => setTimeout(resolve, 150));
  fs.writeFileSync(path.join(fresh, 'b.txt'), 'x');
  const hit = await waitFor(() => seen.some((item) => item.includes('b.txt')));
  assert.ok(hit, `新目录里的文件变化应当触发，实际收到：${JSON.stringify(seen)}`);
});

test('A-405 单文件目标：直接盯文件也能触发（实际盯父目录）', async (t) => {
  const { dir: root, track } = setup(t);
  const file = path.join(root, 'one.txt');
  fs.writeFileSync(file, 'a');

  const seen = [];
  const watcher = createPathWatcher(file, { onFile: (relative) => seen.push(relative) });
  track(() => watcher.close());
  assert.equal(watcher.kind, 'file');
  await settle();

  fs.writeFileSync(file, 'b');
  const hit = await waitFor(() => seen.length > 0);
  assert.ok(hit, '单文件监听应当触发');
});

test('A-405 单文件目标：编辑器式保存（写临时文件再 rename）也能触发', async (t) => {
  // macOS 上文件级 fs.watch 不可靠，而 rename 会换 inode：盯着旧节点会在第一次
  // 保存后失效。实现改成盯父目录 + 按名过滤，这条用例钉住那个行为。
  const { dir: root, track } = setup(t);
  const file = path.join(root, 'doc.md');
  fs.writeFileSync(file, 'v1');

  const seen = [];
  const watcher = createPathWatcher(file, { onFile: (relative) => seen.push(relative) });
  track(() => watcher.close());
  await settle();

  const staging = path.join(root, '.doc.md.swp');
  fs.writeFileSync(staging, 'v2');
  fs.renameSync(staging, file);

  const hit = await waitFor(() => seen.length > 0);
  assert.ok(hit, `rename 覆盖也应当触发，实际收到：${JSON.stringify(seen)}`);
  // 中间态文件名不该被当成目标文件上报。
  assert.equal(
    seen.every((item) => item !== '.doc.md.swp'),
    true,
  );
});

test('A-405 recursive:false 时退回只盯根目录，且形态可辨认', (t) => {
  const { dir: root, track } = setup(t);
  fs.mkdirSync(path.join(root, 'sub'));
  const watcher = createPathWatcher(root, { recursive: false, onFile: () => {} });
  track(() => watcher.close());
  assert.equal(watcher.kind, 'flat');
  assert.equal(watcher.dirs, 1);
});

test('A-405 回退实现的边界要报出来：目录数超限时回调 onSkip，而不是静默少听', (t) => {
  const { dir: root, track } = setup(t);
  for (let index = 0; index < 4; index += 1) fs.mkdirSync(path.join(root, `d${index}`));

  const skipped = [];
  // 强制上限为 1：无论走原生递归还是回退，都把上限压到最小来验证「有没有上报」。
  // 原生递归不按目录计数（一个 watcher 覆盖整棵树），所以用 recursive:false 的
  // 分母没有意义——这里直接测回退路径：把 maxDirs 设成 1 并强制 manual。
  const watcher = createPathWatcher(root, {
    onFile: () => {},
    onSkip: (info) => skipped.push(info),
    limits: { maxDirs: 1, maxDepth: 1 },
  });
  track(() => watcher.close());

  if (watcher.kind === 'native') {
    // Windows/macOS 走原生递归：一个 watcher 就够，本来就不受目录数限制。
    assert.equal(watcher.truncated, false);
    assert.equal(skipped.length, 0, '原生递归不需要报截断');
    return;
  }
  assert.ok(watcher.truncated, '回退路径应当标记被截断');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /只监听了前 \d+ 个目录/);
});

test('A-405 监听上限是导出常量，便于上层展示', () => {
  assert.equal(typeof WATCH_LIMITS.maxDirs, 'number');
  assert.ok(WATCH_LIMITS.maxDirs >= 64);
  assert.ok(WATCH_LIMITS.maxDepth >= 4);
});

/* ── 回退实现（Linux 上真正跑的就是这条） ───────────────── */

test('A-405 回退实现：逐个真实子目录挂监听，嵌套变化同样能触发', async (t) => {
  const { dir: root, track } = setup(t);
  const nested = path.join(root, 'pkg', 'inner');
  fs.mkdirSync(nested, { recursive: true });

  const seen = [];
  const watcher = createManualWatcher(root, { onFile: (relative) => seen.push(relative) });
  track(() => watcher.close());
  assert.equal(watcher.kind, 'manual');
  assert.ok(watcher.dirs >= 3, `应当逐级挂上（root/pkg/inner），实际 ${watcher.dirs}`);
  // 回退实现也是 fs.watch：macOS 刚挂上时第一次写入可能丢，等它落定再写。
  await settle();

  fs.writeFileSync(path.join(nested, 'c.txt'), 'x');
  const hit = await waitFor(() => seen.some((item) => item.includes('c.txt')));
  assert.ok(hit, `回退实现也要能看到深层变化，实际：${JSON.stringify(seen)}`);
  assert.ok(
    seen.some((item) => item.includes('inner')),
    '相对路径应当带层级',
  );
});

test('A-405 回退实现：目录数超限时标记 truncated 并回调 onSkip', (t) => {
  const { dir: root, track } = setup(t);
  for (let index = 0; index < 3; index += 1) fs.mkdirSync(path.join(root, `d${index}`));

  const skipped = [];
  const watcher = createManualWatcher(root, {
    onFile: () => {},
    onSkip: (info) => skipped.push(info),
    limits: { maxDirs: 1 },
  });
  track(() => watcher.close());

  assert.ok(watcher.truncated, '超限必须标记');
  assert.equal(watcher.dirs, 1);
  assert.equal(skipped.length, 1, '截断要报一次，不能静默');
  assert.match(skipped[0].reason, /只监听了前 1 个目录/);
});

test('A-405 回退实现：不跟随符号链接目录', (t) => {
  const { dir: root, track } = setup(t);
  const { dir: outside } = setup(t, 'icolink-watch-outside-');
  try {
    fs.symlinkSync(outside, path.join(root, 'linkdir'), 'junction');
  } catch {
    t.skip('当前环境不允许建目录链接（需要提权或开发者模式）');
    return;
  }
  const watcher = createManualWatcher(root, { onFile: () => {} });
  track(() => watcher.close());
  // 只该挂 root 自己（除非 root 下还有真实子目录）。
  assert.equal(watcher.dirs, 1, '符号链接目录不能被当成子目录挂上去');
});
