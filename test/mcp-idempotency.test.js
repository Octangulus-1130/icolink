import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IdempotencyStore } from '../src/mcp-idempotency.js';

/**
 * C01-2：幂等记录写不进去时不能冒充成功。
 *
 * 旧实现 #append 吞掉写盘异常、只记 lastError，claim/commit 仍然返回成功。
 * 磁盘满、目录不可写、文件被换成目录时，调用方会以为「已经记住这个键」，
 * 重试时又启动一轮 CLI——幂等保护在最需要它的时候失效。
 *
 * 另外压缩是「整份重写」，旧实现没有跨进程锁：A 进程压缩时会把 B 进程刚
 * 追加、还没被 A 读到的记录覆盖掉。这里用「持有压缩锁时跳过重写」来验证。
 */

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-idem-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('C01-2 幂等文件不可写时 claim 拒绝占位，且不留下锁', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  // 用同名目录让 appendFileSync 必然失败；比 chmod 在 Windows 上可靠。
  fs.mkdirSync(file);
  const store = new IdempotencyStore(file);

  const claim = store.claim('task-0001', 'hash-a');
  assert.equal(claim.reserved, undefined, '写不进去就不能说自己占位成功');
  assert.match(String(claim.error), /写入|磁盘/);
  assert.equal(store.lookup('task-0001', 'hash-a'), null);
  assert.equal(fs.existsSync(`${file}.lock.task-0001`), false, '失败必须释放跨进程锁');
});

test('C01-2 commit 写盘失败要返回 ok:false，但本进程内仍然复用同一个 runId', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  const store = new IdempotencyStore(file);
  assert.equal(store.claim('task-0002', 'hash-b').reserved, true);

  // claim 的 pending 行已经写进去了；把文件换成目录，提交时必然失败。
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);

  const commit = store.commit('task-0002', 'run_keep01', 'hash-b');
  assert.equal(commit.ok, false, '不能让调用方以为幂等记录已经落盘');
  assert.match(String(commit.error), /EISDIR|写入|磁盘/);
  // 运行已经起来了：本进程内仍然要认这个键，避免同进程重试再跑一轮。
  const hit = store.lookup('task-0002', 'hash-b');
  assert.equal(hit.replayed, true);
  assert.equal(hit.runId, 'run_keep01');
});

test('C01-2 压缩不与并发追加互相覆盖：锁被占用时跳过重写，解锁后仍保留两条', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  // maxEntries 下限是 20，阈值 80：先写满 80 条，下一次追加触发压缩。
  const storeA = new IdempotencyStore(file, { maxEntries: 20 });
  for (let index = 0; index < 80; index += 1) {
    storeA.remember(`task-a-${String(index).padStart(3, '0')}`, `run_a_${index}`, 'hash');
  }
  // maxEntries=20 时内存只留最近 20 条；触发压缩看的是累计行数（80 行）。
  assert.equal(storeA.size, 20);

  // 另一个进程在 A 压缩之前追加了一条：A 的整份重写不能把它抹掉。
  const storeB = new IdempotencyStore(file);
  assert.equal(storeB.remember('task-concurrent', 'run_b_01', 'hash').ok, true);

  // 压缩锁被占用：A 这次追加只追加，不重写。
  const compactLock = `${file}.compact.lock`;
  fs.writeFileSync(compactLock, 'held');
  assert.equal(storeA.remember('task-trigger', 'run_a_81', 'hash').ok, true);
  const heldText = fs.readFileSync(file, 'utf8');
  assert.match(heldText, /task-concurrent/);
  assert.match(heldText, /task-trigger/);

  // 锁释放后再次触发压缩：合并磁盘内容后重写，两条都还在。
  fs.rmSync(compactLock, { force: true });
  storeA.remember('task-after', 'run_a_82', 'hash');
  const finalText = fs.readFileSync(file, 'utf8');
  for (const key of ['task-concurrent', 'task-trigger', 'task-after']) {
    assert.match(finalText, new RegExp(key), `${key} 在压缩后不能丢`);
  }
  const reread = new IdempotencyStore(file);
  assert.equal(reread.lookup('task-concurrent', 'hash').runId, 'run_b_01');
  assert.equal(reread.lookup('task-trigger', 'hash').runId, 'run_a_81');
});
