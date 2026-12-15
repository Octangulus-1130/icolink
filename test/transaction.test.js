/**
 * 目录替换的事务日志（T01 / T02 / T03）。
 *
 * 这里测的不是「rename 会不会成功」，而是**进程在两次 rename 之间被杀、以及恢复
 * 本身失败之后**，系统是否还留着可识别的现场。三个原则贯穿全文件：
 *
 * 1. 每个崩溃点都用「手工摆好目录 + 写一份 v2 日志」复现，断言恢复动作与磁盘结果；
 * 2. 恢复失败必须**保留日志**——blocked / invalid 时新事务不得覆盖旧日志；
 * 3. 校验不能只凭「目录存在」：恢复按文件清单（大小 + SHA-256），更新按应用指纹。
 *
 * 故障注入用真实文件系统手段，不用 mock：
 * - Windows：子进程把 CWD 放在目标目录里，rename 得 EPERM、rm 得 EBUSY；
 * - POSIX：只读子目录让 rm -r 失败；只读父目录让 rename / 写日志失败。
 * 每个平台只注入它真实支持的那几种，矩阵里会标明「未在本平台注入」。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeAppFingerprint } from '../scripts/app-fingerprint.mjs';
import { appFingerprint } from '../src/app-fingerprint.js';
import {
  RECOVERY_STATES,
  TXN_STATES,
  inspectTransaction,
  installDirectory,
  recoverTransaction,
  transactionFileFor,
} from '../src/transaction.js';
import { installStagedApp } from '../src/update.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WIN = process.platform === 'win32';
/** 形状合法的最小描述符：只让日志「可校验」，不承诺文件真的存在。 */
const MINIMAL_EXPECT = {
  kind: 'restore',
  files: [{ path: 'marker.txt', size: 1, sha256: 'a'.repeat(64) }],
};

/* ── 基础设施 ─────────────────────────────────────────── */

/** 递归把权限改回来再删：POSIX 上只读子目录会让 rm 失败，与注册顺序无关。 */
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

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 造一个「版本目录」：一个标记文件 + 一个真实文件，便于确认换的是哪一份。 */
function makeVersion(dir, marker, rels = ['marker.txt', 'config.json']) {
  write(path.join(dir, rels[0]), marker);
  write(path.join(dir, rels[1]), `{"version":"${marker}"}\n`);
  return dir;
}

/** 按目录里现在的真实内容生成 restore 校验描述符。 */
function expectOf(root, rels = ['marker.txt', 'config.json']) {
  return {
    kind: 'restore',
    files: rels.map((rel) => {
      const full = path.join(root, ...rel.split('/'));
      return { path: rel, size: fs.statSync(full).size, sha256: sha256File(full) };
    }),
  };
}

/** 写一份 v2 日志。默认字段够大多数场景直接用。 */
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

/**
 * 起一个「占住目录」的子进程。
 *
 * 不能用固定 sleep：CI 或全量并行时子进程 300 ms 内没起来是常事，于是「本该删不掉」
 * 的目录被删掉了，用例变成偶发红。也不能靠「试着 rename 一下」来探测——探测本身会
 * 把目录改名，子进程正好在这时 `chdir`/继承 cwd 就会失败。
 *
 * 这里让子进程把 cwd 设好之后写一个 ready 文件：文件出现 = 目录已经被占住。
 * 释放时等它真的退出（exit 事件），进程没了句柄才真的放开。
 */
async function startDirHolder(t, dir) {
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

/**
 * 让目录「动不了」：Windows 用子进程占住 CWD（rename EPERM / rm EBUSY），
 * POSIX 用只读子目录（rm -r EACCES）。只影响删除，不影响同父目录写日志。
 *
 * @returns {Promise<() => Promise<void>>} 解除占用
 */
async function blockRemoval(t, dir) {
  if (WIN) return startDirHolder(t, dir);
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'x'), 'x');
  fs.chmodSync(locked, 0o500);
  return async () => {
    try {
      fs.chmodSync(locked, 0o700);
    } catch {
      /* 目录可能已经被清理 */
    }
  };
}

/** 子进程占住 CWD，阻止 rename / 删除。Windows 专用。 */
async function holdCwd(t, dir) {
  return startDirHolder(t, dir);
}

/* ── 基本路径 ─────────────────────────────────────────── */

test('T01 正常替换：新目录就位、旧目录清掉、日志删除', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');

  const result = installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) });

  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(stage), false, '暂存目录应被换走');
  assert.equal(fs.existsSync(result.old), false, '旧目录应被清掉');
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '完成后不留日志');
  assert.deepEqual(result.pendingCleanup, []);
  assert.equal(inspectTransaction(target).state, RECOVERY_STATES.NONE);
});

test('T01 全新目录：没有旧目录也能换入，不产生旧的残留', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'fresh');
  const stage = makeVersion(path.join(root, 'fresh.stage'), 'new');

  const result = installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) });

  assert.equal(read(path.join(target, 'config.json')), '{"version":"new"}\n');
  assert.equal(result.cleared, true);
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 校验不通过：回滚到旧内容，坏的那份改名留证，日志删除', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'broken');
  const expect = expectOf(stage);
  expect.files[0].sha256 = 'b'.repeat(64); // 内容与描述符对不上

  assert.throws(() => installDirectory({ target, stage, kind: 'restore', expect }), /校验不通过/);

  assert.equal(read(path.join(target, 'marker.txt')), 'old', '失败后必须回到旧内容');
  const failed = fs.readdirSync(root).filter((name) => name.startsWith('data.failed-'));
  assert.equal(failed.length, 1, '坏的那份应改名保留');
  assert.equal(read(path.join(root, failed[0], 'marker.txt')), 'broken');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T02 校验描述符不合法时，不写日志就拒绝', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');

  assert.throws(
    () => installDirectory({ target, stage, kind: 'restore', expect: { kind: 'restore', files: [] } }),
    /描述符不合法/,
  );
  assert.throws(
    () =>
      installDirectory({
        target,
        stage,
        kind: 'restore',
        expect: { kind: 'restore', files: [{ path: '../evil', size: 1, sha256: 'a'.repeat(64) }] },
      }),
    /描述符不合法/,
  );
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '拒绝时不能留下日志');
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

/* ── 恢复结果状态 ─────────────────────────────────────── */

test('T01 无日志时恢复返回 none，什么都不动', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  assert.deepEqual(recoverTransaction(target), {
    state: RECOVERY_STATES.NONE,
    action: 'none',
    journal: null,
    journalFile: '',
    target,
    reason: '',
    problems: [],
    pendingCleanup: [],
  });
});

test('T01 崩溃在换名之前（stage 在、old 不在）：丢弃暂存目录，正式目录不动', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  seedJournal(target, { state: TXN_STATES.PREPARED, stage, old: `${target}.old-never` });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '还没开始换名，正式目录必须原样');
  assert.equal(fs.existsSync(stage), false, '未开始的暂存目录直接丢弃');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 崩溃在 OLD_MOVED、stage 可信：继续换名并提交', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, { state: TXN_STATES.OLD_MOVED, stage, old, expect: expectOf(stage) });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.COMMITTED);
  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 崩溃在 OLD_MOVED、stage 内容不可信：不安装，回滚并隔离暂存目录', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage'), 'tampered');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  const expect = expectOf(stage);
  expect.files[1].size = 999; // 暂存目录与描述符不符
  seedJournal(target, { state: TXN_STATES.OLD_MOVED, stage, old, expect });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '不可信的暂存目录不能被装上去');
  assert.equal(fs.existsSync(stage), false, '不可信的暂存目录要改名隔离');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 崩溃在 NEW_INSTALLED、内容校验通过：提交并删旧目录', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.COMMITTED);
  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(old), false);
});

test('T01 崩溃在 NEW_INSTALLED、内容被改过：回滚到旧目录', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'tampered');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(makeVersion(path.join(root, 'expected'), 'expected')),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
  const failed = fs.readdirSync(root).filter((name) => name.startsWith('data.failed-'));
  assert.equal(failed.length, 1, '坏的那份必须留证');
});

test('T01 旧目录删不掉：保留日志与正式目录，记录待清理；解除后可重试', async (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.VERIFIED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target),
  });
  const release = await blockRemoval(t, old);

  const first = recoverTransaction(target);
  assert.equal(first.state, RECOVERY_STATES.RECOVERED, '删除失败不能报告为已提交');
  assert.deepEqual(first.pendingCleanup, [old]);
  assert.equal(read(path.join(target, 'marker.txt')), 'new', '正式目录必须保留');
  const kept = JSON.parse(read(transactionFileFor(target)));
  assert.equal(kept.state, TXN_STATES.VERIFIED, '日志要留在「已验证但待清理」的状态');

  // 解除占用后重试：这一次应当真正提交。
  await release();
  const second = recoverTransaction(target);
  assert.equal(second.state, RECOVERY_STATES.COMMITTED);
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 三个目录都不在：PREPARED 清残片，OLD_MOVED 判 blocked', (t) => {
  const root = tempDir(t);
  const preparedTarget = path.join(root, 'prepared');
  seedJournal(preparedTarget, {
    state: TXN_STATES.PREPARED,
    stage: path.join(root, 'prepared.stage-gone'),
    old: path.join(root, 'prepared.old-gone'),
  });
  const prepared = recoverTransaction(preparedTarget);
  assert.equal(prepared.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(fs.existsSync(transactionFileFor(preparedTarget)), false);

  const movedTarget = path.join(root, 'moved');
  const { file } = seedJournal(movedTarget, {
    state: TXN_STATES.OLD_MOVED,
    stage: path.join(root, 'moved.stage-gone'),
    old: path.join(root, 'moved.old-gone'),
  });
  const moved = recoverTransaction(movedTarget);
  assert.equal(moved.state, RECOVERY_STATES.BLOCKED, '现场缺失不能当成没事发生');
  assert.equal(fs.existsSync(file), true, '日志必须保留');
});

test('T01 连续恢复幂等：第一次提交，第二次是 none', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.VERIFIED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target),
  });

  assert.equal(recoverTransaction(target).state, RECOVERY_STATES.COMMITTED);
  assert.equal(recoverTransaction(target).state, RECOVERY_STATES.NONE);
});

/* ── 日志校验 ─────────────────────────────────────────── */

test('T01 日志损坏：判 invalid，目录不动，日志保留', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const file = transactionFileFor(target);
  write(file, '{ not json');

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.INVALID);
  assert.match(result.problems.join('；'), /不是合法 JSON/);
  assert.equal(fs.existsSync(file), true, '损坏的日志不能被当成「没有事务」删掉');
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T01 日志 target 与当前目标不匹配：拒绝恢复，日志保留', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const other = makeVersion(path.join(root, 'other'), 'other');
  const { file } = seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    target: other,
    stage: path.join(root, 'other.stage-gone'),
    old: path.join(root, 'other.old-gone'),
    expect: expectOf(other),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.INVALID);
  assert.match(result.problems.join('；'), /不一致/);
  assert.equal(fs.existsSync(file), true);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T01 日志把 stage 指向目标目录之外：判 invalid，不碰任何目录', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const elsewhere = tempDir(t, 'icolink-elsewhere-');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage: path.join(elsewhere, 'stage'),
    old: `${target}.old-x`,
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.INVALID);
  assert.match(result.problems.join('；'), /同一目录/);
  assert.equal(fs.existsSync(file), true);
});

test('T01 v1 恢复日志缺少可校验信息：判 invalid；v1 更新日志可以继续', (t) => {
  const root = tempDir(t);
  const restoreTarget = makeVersion(path.join(root, 'restore'), 'old');
  write(
    transactionFileFor(restoreTarget),
    JSON.stringify({
      version: 1,
      id: 'v1',
      kind: 'restore',
      target: restoreTarget,
      stage: `${restoreTarget}.stage-gone`,
      old: `${restoreTarget}.old-gone`,
      state: TXN_STATES.NEW_INSTALLED,
      expect: { files: 2 },
    }),
  );
  const restore = recoverTransaction(restoreTarget);
  assert.equal(restore.state, RECOVERY_STATES.INVALID);
  assert.match(restore.problems.join('；'), /旧版事务日志/);

  const updateTarget = path.join(root, 'update');
  write(path.join(updateTarget, 'package.json'), '{"version":"9.9.9"}\n');
  const fingerprint = appFingerprint(updateTarget);
  write(
    transactionFileFor(updateTarget),
    JSON.stringify({
      version: 1,
      id: 'v1',
      kind: 'update',
      target: updateTarget,
      stage: `${updateTarget}.stage-gone`,
      old: `${updateTarget}.old-gone`,
      state: TXN_STATES.NEW_INSTALLED,
      expect: { fingerprint },
    }),
  );
  const update = recoverTransaction(updateTarget);
  assert.equal(update.state, RECOVERY_STATES.COMMITTED, '指纹足够完成 v1 更新事务');
  assert.equal(fs.existsSync(transactionFileFor(updateTarget)), false);
});

/* ── 新事务的阻断 ─────────────────────────────────────── */

test('T01 目标上有 invalid 日志时，新事务被拒绝且不写新日志', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  write(transactionFileFor(target), '{ broken');

  assert.throws(
    () => installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) }),
    /未解决的事务/,
  );
  assert.equal(read(transactionFileFor(target)), '{ broken', '损坏的日志同样不能被覆盖');
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
  assert.equal(fs.existsSync(stage), true);
});

test('T01 目标上有 blocked 现场时，新事务被拒绝且旧日志一字未改', async (t) => {
  if (!WIN) {
    t.diagnostic('POSIX 上该现场仍可回滚；blocked 分支只在 Windows 注入，回滚路径见下一条');
    return;
  }
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'tampered');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  const { file } = seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(makeVersion(path.join(root, 'expected'), 'expected')),
  });
  const release = await holdCwd(t, target);

  const blocked = recoverTransaction(target);
  assert.equal(blocked.state, RECOVERY_STATES.BLOCKED);
  const before = read(file);
  assert.throws(
    () => installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) }),
    /未解决的事务/,
  );
  assert.equal(read(file), before, '旧日志不允许被新事务覆盖');
  assert.equal(fs.existsSync(stage), true, '被拒绝时不能动新暂存目录');
  release();
});

test('T01 可自动解决的老事务不会拦住新事务', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'tampered');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(makeVersion(path.join(root, 'expected'), 'expected')),
  });
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');

  const result = installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) });

  assert.equal(read(path.join(result.target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T01 提交成功后可以立刻开新事务；回滚成功后也可以', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'v1');
  const old = makeVersion(path.join(root, 'data.old-x'), 'v0');
  seedJournal(target, {
    state: TXN_STATES.VERIFIED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target),
  });
  assert.equal(recoverTransaction(target).state, RECOVERY_STATES.COMMITTED);

  const first = makeVersion(path.join(root, 'data.stage'), 'v2');
  installDirectory({ target, stage: first, kind: 'restore', expect: expectOf(first) });
  assert.equal(read(path.join(target, 'marker.txt')), 'v2');

  const bad = makeVersion(path.join(root, 'data.stage2'), 'bad');
  const expect = expectOf(bad);
  expect.files[0].sha256 = 'c'.repeat(64);
  assert.throws(() => installDirectory({ target, stage: bad, kind: 'restore', expect }));
  const next = makeVersion(path.join(root, 'data.stage3'), 'v3');
  installDirectory({ target, stage: next, kind: 'restore', expect: expectOf(next) });
  assert.equal(read(path.join(target, 'marker.txt')), 'v3');
});

/* ── T02 校验器 ───────────────────────────────────────── */

test('T02 恢复目标里文件被替换（大小不变）：回滚，不认「目录存在」', (t) => {
  const root = tempDir(t);
  const expected = makeVersion(path.join(root, 'expected'), 'right');
  const target = makeVersion(path.join(root, 'data'), 'wrong'); // 同样长度
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(expected),
  });

  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T02 恢复目标里文件丢失：回滚', (t) => {
  const root = tempDir(t);
  const expected = makeVersion(path.join(root, 'expected'), 'right');
  const target = makeVersion(path.join(root, 'data'), 'right');
  fs.rmSync(path.join(target, 'config.json'));
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(expected),
  });

  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('T02 恢复目标里文件变成符号链接：回滚（平台不支持时跳过）', (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-secret-');
  const secret = path.join(outside, 'secret.txt');
  write(secret, 'abcdef');
  const target = path.join(root, 'data');
  fs.mkdirSync(target, { recursive: true });
  try {
    fs.symlinkSync(secret, path.join(target, 'marker.txt'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) {
      t.diagnostic('当前环境不允许创建文件符号链接，跳过链接用例');
      return;
    }
    throw error;
  }
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: { kind: 'restore', files: [{ path: 'marker.txt', size: 6, sha256: 'a'.repeat(64) }] },
  });

  const result = recoverTransaction(target);
  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '链接不能被当成有效恢复结果');
});

test('T02 旧恢复事务被新更新事务发现：按旧事务自己的清单收尾', (t) => {
  const root = tempDir(t);
  const appDir = path.join(root, 'resources', 'app');
  makeVersion(appDir, 'restored');
  const old = makeVersion(path.join(root, 'resources', 'app.old-x'), 'old-app');
  seedJournal(appDir, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'resources', 'app.stage-gone'),
    old,
    expect: expectOf(appDir),
  });

  const stage = path.join(root, 'extracted');
  write(path.join(stage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(stage, 'src', 'server.js'), '// server\n');
  write(path.join(stage, 'bin', 'icolink.js'), '// cli\n');
  write(path.join(stage, 'public', 'app.js'), '// public\n');
  write(path.join(stage, 'desktop', 'main.js'), '// desktop\n');

  const { fingerprint } = installStagedApp(stage, appDir);
  assert.equal(read(path.join(appDir, '.fingerprint')).trim(), fingerprint);
  assert.equal(fs.existsSync(old), false, '旧事务的旧目录应按它自己的规则清理');
  assert.equal(fs.existsSync(transactionFileFor(appDir)), false);
  assert.equal(fs.existsSync(appDir), true);
});

test('T02 旧更新事务的指纹对不上：先按旧规则回滚，再允许新恢复', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'current');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  seedJournal(target, {
    kind: 'update',
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: { kind: 'update', fingerprint: 'd'.repeat(64) },
  });

  const prior = recoverTransaction(target);
  assert.equal(prior.state, RECOVERY_STATES.ROLLED_BACK, '旧更新事务按它自己的指纹回滚');

  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const result = installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) });
  assert.equal(read(path.join(result.target, 'marker.txt')), 'new');
});

/* ── 两份指纹实现必须一致 ─────────────────────────────── */

test('T02 运行时指纹与构建脚本指纹在仓库根上算出的值一致', () => {
  assert.equal(appFingerprint(ROOT), computeAppFingerprint(ROOT));
});

/* ── 现场不一致：唯一副本与残留 ───────────────────────── */

test('T01 正式目录与旧目录都不在：只剩暂存目录时不得丢弃（唯一副本）', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'only-copy');
  const old = path.join(root, 'data.old-test'); // 从未存在
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage,
    old,
    expect: expectOf(stage),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.BLOCKED, '没有可回滚的旧目录时不能当成回滚成功');
  assert.equal(fs.existsSync(stage), true, '暂存目录可能是仅剩的一份数据，必须保留');
  assert.equal(read(path.join(stage, 'marker.txt')), 'only-copy');
  assert.equal(fs.existsSync(file), true, '日志必须保留，否则下次无从判断');
  assert.match(result.problems.join('；'), /现场与事务记录不一致/);

  // 再调一次：仍停在同一处，不能再做任何删除（不能「第二次就当成没事了」）。
  const again = recoverTransaction(target);
  assert.equal(again.state, RECOVERY_STATES.BLOCKED);
  assert.equal(fs.existsSync(stage), true);
  assert.equal(fs.existsSync(file), true);
});

test('T01 旧目录位置被普通文件占住：同样判 blocked，不动任何路径', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'only-copy');
  const old = path.join(root, 'data.old-test');
  fs.writeFileSync(old, 'not-a-directory');
  const { file } = seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage,
    old,
    expect: expectOf(stage),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.BLOCKED);
  assert.equal(read(old), 'not-a-directory', '占住旧目录位置的东西不能被动');
  assert.equal(fs.existsSync(stage), true);
  assert.equal(fs.existsSync(file), true);
});

test('T01 回滚已落盘、只差清日志：仍丢弃暂存目录并收尾（不误判成 blocked）', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'restored-old');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'never-installed');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED, // 崩在「旧目录已放回、状态还没写」之间
    stage,
    old: path.join(root, 'data.old-test'),
    expect: expectOf(stage),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'restored-old', '正式目录必须原样保留');
  assert.equal(fs.existsSync(stage), false, '没能生效的暂存副本丢弃，不装上去');
  assert.equal(fs.existsSync(file), false);
});

test('T01 blocked 现场拒绝新事务（跨平台，不依赖占用目录）', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'only-copy');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage,
    old: path.join(root, 'data.old-test'),
    expect: expectOf(stage),
  });
  const before = read(file);
  const fresh = makeVersion(path.join(root, 'data.stage-new'), 'new');

  assert.throws(
    () => installDirectory({ target, stage: fresh, kind: 'restore', expect: expectOf(fresh) }),
    /未解决的事务/,
  );
  assert.equal(read(file), before, '旧日志不允许被覆盖');
  assert.equal(read(path.join(stage, 'marker.txt')), 'only-copy', '旧暂存目录也不能被动');
  assert.equal(fs.existsSync(fresh), true, '被拒绝时不能动新的暂存目录');
});

test('T01 暂存目录无法隔离：回滚成功但日志保留，下一次恢复再清残留', async (t) => {
  if (!WIN) {
    t.diagnostic('POSIX 上 rename 只受父目录写权限影响，本用例只在 Windows 注入');
    return;
  }
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'tampered');
  const old = makeVersion(path.join(root, 'data.old-test'), 'old');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage,
    old,
    expect: expectOf(makeVersion(path.join(root, 'expected'), 'expected')), // 与 stage 不符
  });
  const release = await holdCwd(t, stage); // 让 stage → stage.failed-* 改名失败

  const first = recoverTransaction(target);
  assert.equal(first.state, RECOVERY_STATES.RECOVERED, '回滚成功但残留没清掉，不能报 rolled_back');
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '旧目录必须已经放回');
  assert.equal(fs.existsSync(stage), true, '隔离失败时残留仍在');
  assert.equal(fs.existsSync(file), true, '日志必须保留，把残留记在案上');
  assert.deepEqual(first.pendingCleanup, [stage]);

  await release();
  const second = recoverTransaction(target);
  assert.equal(second.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(fs.existsSync(stage), false, '解除占用后应把残留清掉');
  assert.equal(fs.existsSync(file), false);
});

test('T01 日志把 trash 指向目标目录之外：判 invalid，不执行删除', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const victim = makeVersion(path.join(root, 'victim'), 'keep-me');
  const { file } = seedJournal(target, {
    state: TXN_STATES.COMMITTED,
    trash: [victim],
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.INVALID, '被改过的日志不能拿来当删除指令');
  assert.equal(fs.existsSync(victim), true);
  assert.equal(read(path.join(victim, 'marker.txt')), 'keep-me');
  assert.equal(fs.existsSync(file), true);
});

test('T02 暂存目录里多出清单外的文件：拒绝安装，回滚并隔离', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'new');
  const old = makeVersion(path.join(root, 'data.old-test'), 'old');
  fs.writeFileSync(path.join(stage, 'extra-injected.txt'), 'not-in-the-backup');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage,
    old,
    expect: expectOf(stage, ['marker.txt', 'config.json']), // 清单里没有 extra 那一份
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK, '清单外的内容不能被一起装上');
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
  assert.equal(fs.existsSync(path.join(target, 'extra-injected.txt')), false);
  assert.equal(fs.existsSync(stage), false, '不可信的暂存目录要隔离走');
  assert.equal(fs.existsSync(file), false);
});

test('T02 正式目录里多出清单外的目录：判不符，回滚', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  fs.mkdirSync(path.join(target, 'rogue'));
  fs.writeFileSync(path.join(target, 'rogue', 'payload.txt'), 'payload');
  const old = makeVersion(path.join(root, 'data.old-test'), 'old');
  seedJournal(target, {
    state: TXN_STATES.NEW_INSTALLED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target, ['marker.txt', 'config.json']),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.ROLLED_BACK);
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '只有清单内文件才是「恢复成功」');
});

test('T02 清单内文件与祖先目录都在时，严格比对不会误伤正常恢复', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  const old = makeVersion(path.join(root, 'data.old-test'), 'old');
  // 带子目录的清单：恢复结果里允许存在「祖先目录」，只有多出来的条目才算异常。
  write(path.join(target, 'artifacts', 'a.json'), '{"a":1}\n');
  seedJournal(target, {
    state: TXN_STATES.VERIFIED,
    stage: path.join(root, 'data.stage-gone'),
    old,
    expect: expectOf(target, ['marker.txt', 'config.json', 'artifacts/a.json']),
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.COMMITTED);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('T09 日志里的 trash 指向同前缀兄弟目录（.bak）：判 invalid，不删除', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  // 用户自己的备份目录，名字只是碰巧以「目标名.」开头。
  const userBackup = makeVersion(path.join(root, 'data.bak'), 'user-data');
  const { file } = seedJournal(target, {
    state: TXN_STATES.COMMITTED,
    trash: [userBackup],
  });

  const result = recoverTransaction(target);

  assert.equal(result.state, RECOVERY_STATES.INVALID, '删除指令只能来自事务自己生成的名字');
  assert.match(result.problems.join('；'), /不是事务自己生成的目录名/);
  assert.equal(fs.existsSync(userBackup), true, '用户的备份目录不能被删');
  assert.equal(read(path.join(userBackup, 'marker.txt')), 'user-data');
  assert.equal(fs.existsSync(file), true, '日志保留，交人工确认');
});

test('T01 传入别处目标的 prior 不能跳过恢复：blocked 现场照样拦', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage-test'), 'only-copy');
  const { file } = seedJournal(target, {
    state: TXN_STATES.OLD_MOVED,
    stage,
    old: path.join(root, 'data.old-test'),
    expect: expectOf(stage),
  });
  const fresh = makeVersion(path.join(root, 'data.stage-new'), 'new');
  const elsewhere = { state: RECOVERY_STATES.NONE, target: path.join(root, 'other') };

  assert.throws(
    () =>
      installDirectory({
        target,
        stage: fresh,
        kind: 'restore',
        expect: expectOf(fresh),
        prior: elsewhere,
      }),
    /未解决的事务/,
  );
  assert.equal(fs.existsSync(file), true);
  assert.equal(read(file).includes(TXN_STATES.OLD_MOVED), true, '旧日志不能被新事务覆盖');
});
