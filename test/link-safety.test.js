/**
 * 链接安全（T09 复审发现的三处缺陷）。
 *
 * 共同点：**路径字符串看起来在数据目录里，实际指向别处**。
 *
 * - 目标目录是链接：`stat` 会跟进去，恢复会把链接目标当成正式数据、通过校验，
 *   再把真实的旧副本删掉（实测报 committed）。现在按「现场不一致」处理：blocked。
 * - 清理 old / trash 时遇到链接：`rm -rf` 在 Windows 上会穿过 junction 删掉目标里
 *   的内容。现在只摘链接本身。
 * - 同一数据目录的「链接写法」与「真实写法」：名册按路径分键，会得到两份互不相干
 *   的租约，互斥失效。现在统一按真实路径分键。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBackup, restoreBackup } from '../src/backup.js';
import { DataDirBusyError, acquireMaintenanceLease, acquireWriteLease } from '../src/data-lease.js';
import {
  RECOVERY_STATES,
  TXN_STATES,
  installDirectory,
  recoverTransaction,
  transactionFileFor,
} from '../src/transaction.js';

const WIN = process.platform === 'win32';

function tempDir(t, prefix = 'icolink-link-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 建目录链接：Windows 用 junction（不需要管理员），POSIX 用符号链接。 */
function linkDir(link, target) {
  if (WIN) {
    execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'pipe' });
    return;
  }
  fs.symlinkSync(target, link, 'dir');
}

/** 摘掉链接本身（不碰目标）。 */
function dropLink(link) {
  try {
    fs.rmdirSync(link);
  } catch {
    try {
      fs.unlinkSync(link);
    } catch {
      /* 已经不在 */
    }
  }
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex');
}

function seedJournal(target, fields) {
  const journal = {
    version: 2,
    id: 'link-test',
    kind: 'restore',
    target,
    stage: `${target}.stage-x`,
    old: `${target}.old-x`,
    expect: { kind: 'restore', files: [{ path: 'marker.txt', size: 4, sha256: sha('data') }] },
    trash: [],
    state: TXN_STATES.PREPARED,
    startedAt: new Date().toISOString(),
    ...fields,
  };
  fs.mkdirSync(path.dirname(transactionFileFor(target)), { recursive: true });
  fs.writeFileSync(transactionFileFor(target), `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
  return journal;
}

test('T09 目标目录是链接：恢复不得据此提交，旧副本与日志都留下', (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-link-out-');
  const content = 'outside';
  write(path.join(outside, 'marker.txt'), content);
  const target = path.join(root, 'data');
  linkDir(target, outside);
  t.after(() => dropLink(target));
  const old = path.join(root, 'data.old-x');
  write(path.join(old, 'marker.txt'), 'old');

  // 描述符与链接目标里的内容完全一致——旧实现会据此判「新目录有效」。
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    old,
    expect: { kind: 'restore', files: [{ path: 'marker.txt', size: content.length, sha256: sha(content) }] },
  });

  const result = recoverTransaction(target);

  assert.notEqual(result.state, RECOVERY_STATES.COMMITTED, '不能把链接目标当成正式数据提交');
  assert.equal(result.state, RECOVERY_STATES.BLOCKED);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true, '链接本身不能被当成目录换掉');
  assert.equal(fs.existsSync(old), true, '真实的旧副本必须留下');
  assert.equal(fs.existsSync(transactionFileFor(target)), true, '日志必须留下');
  assert.equal(fs.readFileSync(path.join(outside, 'marker.txt'), 'utf8'), content, '链接目标不能被改');
});

test('T09 清理旧目录遇到链接：只摘链接，不删链接目标里的内容', (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-link-out-');
  write(path.join(outside, 'keep.txt'), 'keep');
  const target = path.join(root, 'data');
  write(path.join(target, 'marker.txt'), 'data');
  const trashLink = path.join(root, 'data.old-x');
  linkDir(trashLink, outside);
  t.after(() => dropLink(trashLink));

  // ROLLED_BACK + trash：恢复会把 trash 里记的路径删掉。
  const journal = seedJournal(target, { state: TXN_STATES.ROLLED_BACK, trash: [trashLink] });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(fs.existsSync(trashLink), false, '链接本身应被摘掉');
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true, '链接目标里的文件绝不能被删');
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '清干净后才删日志');
  void journal;
});

test('T09 暂存目录是链接：拒绝安装，不做任何换名', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  write(path.join(target, 'marker.txt'), 'old');
  const outside = tempDir(t, 'icolink-link-out-');
  write(path.join(outside, 'config.json'), '{"v":1}\n');
  const stage = path.join(root, 'data.stage');
  linkDir(stage, outside);
  t.after(() => dropLink(stage));

  assert.throws(
    () =>
      installDirectory({
        target,
        stage,
        kind: 'restore',
        expect: { kind: 'restore', files: [{ path: 'marker.txt', size: 3, sha256: sha('old') }] },
      }),
    /暂存目录不存在或不完整/,
  );
  assert.equal(fs.readFileSync(path.join(target, 'marker.txt'), 'utf8'), 'old', '正式目录不动');
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '没有开始事务，不该留日志');
});

test('T09 同一数据目录的链接写法与真实写法互斥', (t) => {
  const real = tempDir(t, 'icolink-link-real-');
  const host = tempDir(t, 'icolink-link-host-');
  const link = path.join(host, 'data');
  linkDir(link, real);
  t.after(() => dropLink(link));

  const maintenance = acquireMaintenanceLease(link, '备份');
  try {
    assert.throws(
      () => acquireWriteLease(real, '写进程'),
      (error) => error instanceof DataDirBusyError,
      '同一个目录换个写法也必须被维护租约挡住',
    );
  } finally {
    maintenance.release();
  }

  // 反过来同样要成立。
  const writer = acquireWriteLease(real, '写进程');
  try {
    assert.throws(() => acquireMaintenanceLease(link, '恢复'), DataDirBusyError);
  } finally {
    writer.release();
  }
});

test('T09 数据目录是链接：备份与恢复都能走通，链接本身保留', async (t) => {
  const real = tempDir(t, 'icolink-link-real-');
  write(path.join(real, 'config.json'), '{"v":1}\n');
  const host = tempDir(t, 'icolink-link-host-');
  const link = path.join(host, 'data');
  linkDir(link, real);
  t.after(() => dropLink(link));

  const outDir = path.join(tempDir(t, 'icolink-link-out-'), 'bk');
  await createBackup({ dataDir: link, outDir });
  await restoreBackup({ backupDir: outDir, dataDir: link, backupRoot: path.join(tempDir(t), 'root') });

  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '恢复的是链接指向的真实目录，链接要保留');
  assert.equal(fs.readFileSync(path.join(real, 'config.json'), 'utf8'), '{"v":1}\n');
});
