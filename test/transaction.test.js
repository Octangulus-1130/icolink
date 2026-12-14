/**
 * 目录替换的事务日志（R03）。
 *
 * 这组用例不测「rename 会不会成功」，测的是**进程在两次 rename 之间被杀之后
 * 会发生什么**：日志状态只是提示，事实以磁盘为准。每个崩溃点都用「手工摆好
 * 目录 + 写一份日志」复现，然后要求恢复动作是确定的：
 *
 * - 能继续就继续（stage 还在 → 换到位）；
 * - 不能继续就回滚（stage 没了 → 旧目录放回去）；
 * - 新目录校验不通过 → 回滚并保留坏的那份（`.failed-*`）；
 * - 旧目录在新目录确认可用之前，一份都不能少。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { installApp } from '../scripts/package-app.mjs';
import { installStagedApp } from '../src/update.js';
import {
  TXN_STATES,
  installDirectory,
  pendingTransaction,
  recoverTransaction,
  transactionFileFor,
} from '../src/transaction.js';

function tempDir(t, prefix = 'icolink-txn-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

/** 造一个「版本目录」：一个标记文件 + 一个真实文件，便于确认换的是哪一份。 */
function makeVersion(dir, marker) {
  write(path.join(dir, 'marker.txt'), marker);
  write(path.join(dir, 'config.json'), `{"version":"${marker}"}\n`);
  return dir;
}

/** 写一份指定状态的日志，模拟崩溃现场。 */
function writeJournal(target, state, { stage, old }) {
  const file = transactionFileFor(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 1,
        id: 'test',
        kind: 'restore',
        target,
        stage,
        old,
        expect: null,
        state,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return file;
}

test('正常替换：新目录就位、旧目录清掉、日志删除', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');

  const result = installDirectory({ target, stage, kind: 'restore' });

  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(stage), false, '暂存目录应被换走');
  assert.equal(fs.existsSync(result.old), false, '旧目录应被清掉');
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '完成后不留日志');
  assert.equal(pendingTransaction(target), null);
});

test('目标不存在（全新目录）时直接换入，不产生旧目录', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'fresh');
  const stage = makeVersion(path.join(root, 'fresh.stage'), 'new');

  const result = installDirectory({ target, stage });

  assert.equal(read(path.join(target, 'config.json')), '{"version":"new"}\n');
  assert.equal(result.cleared, true);
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('崩溃在 OLD_MOVED、stage 还在：恢复时继续换名（roll-forward）', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  writeJournal(target, TXN_STATES.OLD_MOVED, { stage, old });

  const result = recoverTransaction(target);

  assert.equal(result.action, 'roll-forward');
  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(old), false, '新目录可用后旧目录才清');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('崩溃在 OLD_MOVED、stage 已不在：恢复时把旧目录放回（rollback）', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'data');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  writeJournal(target, TXN_STATES.OLD_MOVED, { stage: path.join(root, 'gone'), old });

  const result = recoverTransaction(target);

  assert.equal(result.action, 'rollback');
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '旧目录必须回到正式位置');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('崩溃在 NEW_INSTALLED：新目录可用就收尾，旧目录才被删', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'new');
  const old = makeVersion(path.join(root, 'data.old-x'), 'old');
  writeJournal(target, TXN_STATES.NEW_INSTALLED, { stage: path.join(root, 'gone'), old });

  const result = recoverTransaction(target);

  assert.equal(result.action, 'commit');
  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(fs.existsSync(old), false);
});

test('崩溃在 PREPARED（还没换名）：正式目录不动，日志清掉', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  writeJournal(target, TXN_STATES.PREPARED, { stage, old: path.join(root, 'data.old-none') });

  const result = recoverTransaction(target);

  // 事实是「正式目录在、旧目录不在」：按已完成的残留处理，正式内容保持原样。
  assert.equal(result.action, 'cleanup');
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('校验不通过：回滚到旧内容，坏的那份改名留证', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'broken');

  assert.throws(
    () =>
      installDirectory({
        target,
        stage,
        verify: (dir) => read(path.join(dir, 'marker.txt')) === 'expected',
      }),
    /校验不通过/,
  );

  assert.equal(read(path.join(target, 'marker.txt')), 'old', '失败后必须回到旧内容');
  const failed = fs.readdirSync(root).filter((name) => name.startsWith('data.failed-'));
  assert.equal(failed.length, 1, '坏的那份应改名保留');
  assert.equal(read(path.join(root, failed[0], 'marker.txt')), 'broken');
  assert.equal(fs.existsSync(transactionFileFor(target)), false);
});

test('verify 抛错按「没通过」处理，同样回滚', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');

  assert.throws(
    () =>
      installDirectory({
        target,
        stage,
        verify: () => {
          throw new Error('指纹算不出来');
        },
      }),
    /校验不通过/,
  );
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('拒绝跨目录的暂存目录（rename 不是原子的）', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(tempDir(t), 'elsewhere'), 'new');
  assert.throws(() => installDirectory({ target, stage }), /同一目录/);
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('拒绝不存在的暂存目录', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  assert.throws(() => installDirectory({ target, stage: path.join(root, 'nope') }), /暂存目录不存在/);
});

test('没有日志时 recoverTransaction 是空操作', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  assert.deepEqual(recoverTransaction(target), { recovered: false, action: 'none', state: '' });
  assert.equal(read(path.join(target, 'marker.txt')), 'old');
});

test('R03 更新安装：上次崩在两次 rename 之间，下一次安装能自愈', (t) => {
  const root = tempDir(t);
  const appDir = path.join(root, 'resources', 'app');
  // 崩溃现场：app 不在，旧目录还在，日志停在 OLD_MOVED。
  const old = makeVersion(path.join(root, 'resources', 'app.old-x'), 'old');
  writeJournal(appDir, TXN_STATES.OLD_MOVED, {
    stage: path.join(root, 'resources', 'app.new-gone'),
    old,
  });

  const stage = path.join(root, 'extracted');
  write(path.join(stage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(stage, 'src', 'server.js'), '// server\n');
  write(path.join(stage, 'bin', 'icolink.js'), '// cli\n');
  write(path.join(stage, 'public', 'app.js'), '// public\n');
  write(path.join(stage, 'desktop', 'main.js'), '// desktop\n');

  installStagedApp(stage, appDir);

  assert.match(read(path.join(appDir, 'package.json')), /9\.9\.9/);
  assert.equal(fs.existsSync(transactionFileFor(appDir)), false, '安装完成后不留日志');
  const leftovers = fs
    .readdirSync(path.join(root, 'resources'))
    .filter((name) => name.startsWith('app.old-') || name.startsWith('app.new-'));
  assert.deepEqual(leftovers, [], '成功安装后不留暂存/旧目录');
});

test('R03 安装器：app 缺失时不会先删掉唯一一份旧目录', (t) => {
  const out = tempDir(t, 'icolink-install-');
  // 崩溃后留下的旧应用：没有日志（旧版本构建留下的现场），只剩这一份。
  const stray = makeVersion(path.join(out, 'resources', 'app.old-1700000000000'), 'only-old-version');

  const { app } = installApp(out);

  assert.equal(fs.existsSync(path.join(app, 'package.json')), true, '新版本必须装上');
  assert.equal(
    fs.existsSync(stray),
    true,
    '没有日志证明旧目录没用时，不允许无条件删除（那可能是唯一还能启动的一份）',
  );
  assert.equal(read(path.join(stray, 'marker.txt')), 'only-old-version');
});

test('R03 安装器：正常增量安装不留暂存与旧目录', (t) => {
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
