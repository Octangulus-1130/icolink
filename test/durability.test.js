/**
 * 目录项持久性（T08）。
 *
 * `fsync` 一个文件只保证「文件内容 + 它自己的元数据」落盘，**不包括父目录里那条
 * 目录项**。事务日志的原子替换是「临时文件 + fsync + rename」，两次目录 rename
 * （`target → old`、`stage → target`）同理——所以真正要补的是父目录同步。
 *
 * 这里盯三件事：
 * 1. 每次关键 rename 之后，紧跟着必须有一次父目录同步；
 * 2. 同步真的失败（EIO 一类）时，不许继续删旧目录、不许删日志；
 * 3. 平台不支持目录同步时（Windows、部分网络盘）显式降级，不能装作断电安全。
 *
 * **能力边界**：这些用例只证明调用顺序与失败策略。断电后磁盘缓存是否真的丢了，
 * 普通单元测试模拟不出来——能证明断电安全的是文件系统故障注入或虚拟机。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { syncDirectory } from '../src/durability.js';
import {
  RECOVERY_STATES,
  installDirectory,
  recoverTransaction,
  transactionFileFor,
} from '../src/transaction.js';

const WIN = process.platform === 'win32';

function tempDir(t, prefix = 'icolink-durability-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function makeVersion(dir, marker) {
  write(path.join(dir, 'marker.txt'), marker);
  write(path.join(dir, 'config.json'), `{"version":"${marker}"}\n`);
  return dir;
}

function expectOf(root) {
  return {
    kind: 'restore',
    files: ['marker.txt', 'config.json'].map((rel) => {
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

/** 记录文件系统调用顺序的注入点；只有它来自测试，判定逻辑一条不少。 */
function recordingOps(seq, overrides = {}) {
  return {
    openSync: (file, ...rest) => {
      seq.push(`open:${path.basename(file)}`);
      return fs.openSync(file, ...rest);
    },
    writeSync: (fd, payload) => {
      seq.push('write');
      return fs.writeSync(fd, payload);
    },
    fsyncSync: (fd) => {
      seq.push('fsync');
      return fs.fsyncSync(fd);
    },
    closeSync: (fd) => {
      seq.push('close');
      return fs.closeSync(fd);
    },
    renameSync: (from, to) => {
      seq.push(`rename:${path.basename(from)}→${path.basename(to)}`);
      return fs.renameSync(from, to);
    },
    rmSync: (target, options) => {
      seq.push(`rm:${path.basename(target)}`);
      return fs.rmSync(target, options);
    },
    dirSync: (dir) => {
      seq.push(`dirsync:${path.basename(dir)}`);
      return { ok: true, supported: true, level: 'fsync-dir', reason: '' };
    },
    ...overrides,
  };
}

test('T08 日志写入顺序：写临时文件 → fsync → 改名 → 同步父目录', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const seq = [];
  const parent = path.basename(root);

  installDirectory({
    target,
    stage,
    kind: 'restore',
    expect: expectOf(stage),
    deps: recordingOps(seq),
  });

  // 父目录同步必须排在换名之后：它同步的是「目录项」，换名之前没有新名字可同步。
  const first = seq.slice(seq.indexOf('open:data.txn.json.tmp'));
  assert.deepEqual(first.slice(0, 6), [
    'open:data.txn.json.tmp',
    'write',
    'fsync',
    'close',
    'rename:data.txn.json.tmp→data.txn.json',
    `dirsync:${parent}`,
  ]);
});

test('T08 每次关键 rename 之后都紧跟着父目录同步', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const seq = [];

  installDirectory({
    target,
    stage,
    kind: 'restore',
    expect: expectOf(stage),
    deps: recordingOps(seq),
  });

  const renames = seq.filter((item) => item.startsWith('rename:'));
  assert.ok(renames.length >= 3, `至少要换名三次（日志、old、新目录）：${renames.join(' | ')}`);
  for (let index = 0; index < seq.length; index += 1) {
    if (!seq[index].startsWith('rename:')) continue;
    assert.match(seq[index + 1] || '', /^dirsync:/, `${seq[index]} 之后没有同步父目录`);
  }
});

test('T08 目录同步真的失败：中止事务，旧目录与日志都还在', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  let calls = 0;
  const ops = recordingOps([], {
    // 第 5 次是「暂存目录换名到正式位置」之后的那次同步。
    dirSync: () => {
      calls += 1;
      if (calls === 5) return { ok: false, supported: true, level: 'unknown', reason: 'EIO: 模拟磁盘错误' };
      return { ok: true, supported: true, level: 'fsync-dir', reason: '' };
    },
  });

  assert.throws(
    () => installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage), deps: ops }),
    /父目录同步失败/,
  );

  const journal = JSON.parse(read(transactionFileFor(target)));
  assert.equal(fs.existsSync(journal.old), true, '同步失败后绝不能删旧目录');
  assert.equal(fs.existsSync(transactionFileFor(target)), true, '日志必须保留');

  // 现场仍然可以按常规恢复流程收尾。
  const recovered = recoverTransaction(target);
  assert.equal(recovered.state, RECOVERY_STATES.COMMITTED);
  assert.equal(fs.existsSync(journal.old), false);
  assert.equal(read(path.join(target, 'marker.txt')), 'new');
});

test('T08 日志文件 fsync 失败：不动任何目录，也不留 .tmp', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const seq = [];
  const ops = recordingOps(seq, {
    fsyncSync: () => {
      throw Object.assign(new Error('EIO: 模拟日志 fsync 失败'), { code: 'EIO' });
    },
  });

  assert.throws(
    () => installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage), deps: ops }),
    /fsync/i,
  );

  const renames = seq.filter((item) => item.startsWith('rename:'));
  assert.deepEqual(renames, [], '日志没落盘之前不能开始换名');
  assert.equal(read(path.join(target, 'marker.txt')), 'old', '正式目录必须原样');
  assert.equal(fs.existsSync(stage), true, '暂存目录不能被消费');
  assert.equal(fs.existsSync(transactionFileFor(target)), false, '没有事务日志');
  assert.equal(fs.existsSync(`${transactionFileFor(target)}.tmp`), false, '不能留下半个临时文件');
});

test('T08 平台不支持目录同步时：显式降级，事务照常完成', (t) => {
  const root = tempDir(t);
  const target = makeVersion(path.join(root, 'data'), 'old');
  const stage = makeVersion(path.join(root, 'data.stage'), 'new');
  const ops = {
    dirSync: () => ({ ok: false, supported: false, level: 'fsync-only', reason: 'EINVAL: 模拟不支持' }),
  };

  const result = installDirectory({
    target,
    stage,
    kind: 'restore',
    expect: expectOf(stage),
    deps: ops,
  });

  assert.equal(read(path.join(target, 'marker.txt')), 'new');
  assert.equal(result.cleared, true);
  assert.equal(result.durability.degraded, true, '必须如实报告降级');
  assert.equal(result.durability.level, 'fsync-only');
  assert.match(result.durability.reason, /EINVAL/);
});

test('T08 目录同步能力：POSIX 真同步，Windows 明确只到文件级', (t) => {
  const dir = tempDir(t);
  const sync = syncDirectory(dir);
  if (WIN) {
    assert.equal(sync.supported, false, 'Windows 没有可用的目录 fsync');
    assert.equal(sync.level, 'fsync-only');
  } else {
    // 极少数文件系统（网络盘、部分容器）不支持目录 fsync：那也必须是「显式降级」，
    // 不能把「做不到」当成「做到了」。
    assert.equal(sync.supported === false || sync.ok === true, true, `目录同步结论异常：${sync.reason}`);
    assert.match(sync.level, /^fsync-(dir|only)$/);
  }

  // 事务结果里也要如实带上这个档位。
  const target = makeVersion(path.join(dir, 'data'), 'old');
  const stage = makeVersion(path.join(dir, 'data.stage'), 'new');
  const result = installDirectory({ target, stage, kind: 'restore', expect: expectOf(stage) });
  assert.equal(result.durability.level, WIN ? 'fsync-only' : 'fsync-dir');
  assert.equal(result.durability.degraded, false);
});
