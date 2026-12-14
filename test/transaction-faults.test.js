/**
 * 事务故障注入审计（T03）。
 *
 * 这里每个用例都对应一个「进程在关键点退出 / 恢复本身失败」的现场，除了摆好磁盘
 * 状态，还尽量用**真实文件系统手段**制造失败：
 * - Windows：子进程占住目录 CWD → rename EPERM、rm EBUSY；
 * - POSIX：只读父目录 → 日志写不进、文件删不掉。
 *
 * 各平台只注入它真实支持的那几种，没注入的会 `t.diagnostic` 写明原因，不会假装通过。
 * 断电（掉电丢缓存）不在本文件的能力范围内，见 docs/operations.md「事务恢复」。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { installApp } from '../scripts/package-app.mjs';
import {
  RECOVERY_STATES,
  TXN_STATES,
  installDirectory,
  recoverTransaction,
  transactionFileFor,
} from '../src/transaction.js';
import { installStagedApp } from '../src/update.js';

const WIN = process.platform === 'win32';
const MINIMAL_EXPECT = {
  kind: 'restore',
  files: [{ path: 'marker.txt', size: 1, sha256: 'a'.repeat(32) + 'a'.repeat(32) }],
};

function forceRemove(dir) {
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* 不存在或本来就可写 */
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.isDirectory()) forceRemove(path.join(dir, entry.name));
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* 清理失败不该让已经跑完的用例变红 */
  }
}

function tempDir(t, prefix = 'icolink-txn-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => forceRemove(dir));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function makeVersion(dir, marker, rels = ['marker.txt', 'config.json']) {
  write(path.join(dir, rels[0]), marker);
  write(path.join(dir, rels[1]), `{"version":"${marker}"}\n`);
  return dir;
}

function expectOf(root, rels = ['marker.txt', 'config.json']) {
  return {
    kind: 'restore',
    files: rels.map((rel) => {
      const full = path.join(root, ...rel.split('/'));
      const data = fs.readFileSync(full);
      return {
        path: rel,
        size: fs.statSync(full).size,
        sha256: createHash('sha256').update(data).digest('hex'),
      };
    }),
  };
}

function seedJournal(target, fields = {}) {
  const journal = {
    version: 2,
    id: 'test',
    kind: 'restore',
    target,
    stage: `${target}.stage-test`,
    old: `${target}.old-test`,
    expect: MINIMAL_EXPECT,
    trash: [],
    state: TXN_STATES.PREPARED,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...fields,
  };
  const file = transactionFileFor(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
  return { journal, file };
}

function blockParent(dir) {
  if (WIN) return false;
  fs.chmodSync(dir, 0o500);
  return true;
}

function unblockParent(dir) {
  if (WIN) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* 目录可能已经不在 */
  }
}

/** 起一个占住目录的子进程：ready 文件出现才算占住，释放时等它真的退出。 */
async function holdCwd(t, dir) {
  const ready = path.join(os.tmpdir(), `icolink-hold-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const code = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ok'); setTimeout(() => {}, 60000);`;
  const holder = spawn(process.execPath, ['-e', code], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  t.after(() => {
    holder.kill();
    fs.rmSync(ready, { force: true });
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (fs.existsSync(ready)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  fs.rmSync(ready, { force: true });
  return async () => {
    holder.kill();
    await exited;
  };
}

/* ── T03 故障注入（真实文件系统） ─────────────────────── */

test('T03-F01 日志写入前退出：没有日志就当成没有事务', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  makeVersion(path.join(root, 'data.stage'), 'new');
  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.NONE);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T03-F02 日志写不进去（父目录只读）：拒绝开工，正式目录不动', (t) => {
  if (WIN) {
    t.diagnostic('Windows 上 chmod 不生效，本用例只在 POSIX 注入');
    return;
  }
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  assert.equal(blockParent(root), true);
  try {
    assert.throws(() => installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) }));
  } finally {
    unblockParent(root);
  }
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T03-F03 隔离失败（新目录校验不过且改不了名）：阻塞并保留日志', async (t) => {
  if (!WIN) {
    t.diagnostic('POSIX 上无法在不放弃日志写入的前提下阻止 rename，本用例只在 Windows 注入');
    return;
  }
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'tampered');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(makeVersion(path.join(root, 'expected'), 'expected')),
  });
  const release = await holdCwd(t, target);

  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.BLOCKED);
  assert.equal(fs.existsSync(transactionFileFor(target)), true, '现场与日志都要留下');
  assert.equal(read(path.join(target, 'marker.txt')), 'tampered', '改名失败时正式目录保持原样');
  release();
});

test('T03-F04 旧目录放回失败：阻塞并保留日志', async (t) => {
  if (!WIN) {
    t.diagnostic('POSIX 上 rename 只受父目录写权限影响，本用例只在 Windows 注入');
    return;
  }
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage: path.join(root, 'data.stage-gone'),
    old,
  });
  const release = await holdCwd(t, old);

  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.BLOCKED);
  assert.equal(fs.existsSync(transactionFileFor(target)), true);
  assert.equal(fs.existsSync(old), true, '旧目录不能被删');
  release();
});

test('T03-F05 删日志失败：事务仍算提交，但日志保留并可再次清理', (t) => {
  if (WIN) {
    t.diagnostic('Windows 上无法只阻止删除日志文件，本用例只在 POSIX 注入');
    return;
  }
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  seedJournal(target, {
    state: TXN_STATES.COMMITTED,
    stage: path.join(root, 'data.stage-gone'),
    old: path.join(root, 'data.old-gone'),
    expect: expectOf(target),
  });
  assert.equal(blockParent(root), true);
  let result;
  try {
    result = recoverTransaction(target);
  } finally {
    unblockParent(root);
  }
  assert.equal(result.state, RECOVERY_STATES.COMMITTED, '目录状态是对的，不能因为日志残留改判失败');
  assert.equal(fs.existsSync(transactionFileFor(target)), true, '日志删不掉就留着');
  assert.equal(recoverTransaction(target).state, RECOVERY_STATES.COMMITTED);
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '权限恢复后应能清掉');
});

test('T03-F06 旧事务未处理时开始新更新：拒绝，不覆盖旧日志', (t) => {
  const root = tempDir(t);
  const appDir = path.join(root, 'resources', 'app');
  write(path.join(appDir, 'package.json'), '{"version":"9.9.8"}\n');
  const file = transactionFileFor(appDir);
  write(file, '{ corrupted');
  const before = read(file);

  const stage = path.join(root, 'extracted');
  write(path.join(stage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(stage, 'src', 'server.js'), '// server\n');
  write(path.join(stage, 'bin', 'icolink.js'), '// cli\n');
  write(path.join(stage, 'public', 'app.js'), '// public\n');
  write(path.join(stage, 'desktop', 'main.js'), '// desktop\n');

  assert.throws(() => installStagedApp(stage, appDir), /未解决的事务/);
  assert.equal(read(file), before);
  assert.equal(read(path.join(appDir, 'package.json')), '{"version":"9.9.8"}\n');
});

/* ── 安装器仍然走同一套事务 ───────────────────────────── */

test('T03 安装器：正常增量安装不留暂存与旧目录', (t) => {
  const out = tempDir(t, 'icolink-install-');
  const app = makeVersion(path.join(out, 'resources', 'app'), 'old');
  const { app: installed, fingerprint } = installApp(out);

  assert.equal(installed, app);
  assert.ok(fs.existsSync(path.join(app, 'package.json')), '应用目录必须完整');
  assert.match(read(path.join(app, '.fingerprint')), new RegExp(fingerprint));
  const leftovers = fs
    .readdirSync(path.join(out, 'resources'))
    .filter((name) => name.startsWith('app.new-') || name.startsWith('app.old-'));
  assert.deepEqual(leftovers, []);
  assert.equal(fs.existsSync(transactionFileFor(app)), false);
});

test('T03 安装器：现有旧事务未处理时不覆盖日志', (t) => {
  const out = tempDir(t, 'icolink-install-');
  const app = path.join(out, 'resources', 'app');
  write(path.join(app, 'package.json'), '{"version":"9.9.8"}\n');
  const file = transactionFileFor(app);
  write(file, '{ corrupted');
  const before = read(file);

  assert.throws(() => installApp(out), /未解决的事务/);
  assert.equal(read(file), before);
  // 被拒绝时不能把刚展开的暂存目录留在资源目录里：它没有任何日志指向它。
  const leftovers = fs.readdirSync(path.join(out, 'resources')).filter((name) => name.startsWith('app.new-'));
  assert.deepEqual(leftovers, [], '安装器要收掉自己造的暂存目录');
});
