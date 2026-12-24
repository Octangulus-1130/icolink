import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IdempotencyStore, fingerprintWorkflow } from '../src/mcp-idempotency.js';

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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('N19 拿到锁后要重读磁盘：锁前的陈旧查询不能覆盖已提交结果', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  const first = new IdempotencyStore(file);
  assert.equal(first.claim('task-race', 'hash-r').reserved, true);
  assert.equal(first.commit('task-race', 'run_done', 'hash-r').ok, true);

  const second = new IdempotencyStore(file);
  const original = second.lookup.bind(second);
  let calls = 0;
  // 模拟「锁前查不到、拿锁后另一个进程已经提交」的时序：第一次 lookup 返回
  // null，进入临界区后的第二次必须读到 replayed。
  second.lookup = (key, hash) => {
    calls += 1;
    return calls === 1 ? null : original(key, hash);
  };

  const result = second.claim('task-race', 'hash-r');
  assert.equal(calls, 2, '拿锁后必须再查一次');
  assert.equal(result.replayed, true);
  assert.equal(result.runId, 'run_done');
  assert.equal(second.pending.size, 0, '命中后不能留下 pending 占位');
});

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

test('C01-2 压缩窗口里不允许追加：锁被占用时拒绝写入，解锁后继续', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  // maxEntries 下限是 20，阈值 80：先写满 80 条，下一次追加触发压缩。
  const storeA = new IdempotencyStore(file, { maxEntries: 20, lockWaitMs: 20 });
  for (let index = 0; index < 80; index += 1) {
    storeA.remember(`task-a-${String(index).padStart(3, '0')}`, `run_a_${index}`, 'hash');
  }
  // maxEntries=20 时内存只留最近 20 条；触发压缩看的是累计行数（80 行）。
  assert.equal(storeA.size, 20);

  // 另一个进程在 A 压缩之前追加了一条：A 的整份重写不能把它抹掉。
  const storeB = new IdempotencyStore(file);
  assert.equal(storeB.remember('task-concurrent', 'run_b_01', 'hash').ok, true);

  // 压缩锁被别的进程占着：这时追加写进去的行只会留在旧 inode 上，rename
  // 之后必然消失。所以必须拒绝，而不是「先追加、等会儿再压」。
  const compactLock = `${file}.compact.lock`;
  fs.writeFileSync(compactLock, 'held-by-another-compactor');
  const blocked = storeA.remember('task-trigger', 'run_a_81', 'hash');
  assert.equal(blocked.ok, false, '压缩期间追加必须失败，不能写进马上被覆盖的文件');
  assert.match(String(blocked.error), /压缩/);
  assert.equal(fs.existsSync(compactLock), true, '别人的锁不能被我们删掉');
  const heldText = fs.readFileSync(file, 'utf8');
  assert.match(heldText, /task-concurrent/);
  assert.doesNotMatch(heldText, /task-trigger/, '被拒的那条不能偷偷写进文件');

  // 锁释放后继续：追加成功，并触发一次合并磁盘的压缩，三条都还在。
  fs.rmSync(compactLock, { force: true });
  assert.equal(storeA.remember('task-trigger', 'run_a_81', 'hash').ok, true);
  storeA.remember('task-after', 'run_a_82', 'hash');
  const finalText = fs.readFileSync(file, 'utf8');
  for (const key of ['task-concurrent', 'task-trigger', 'task-after']) {
    assert.match(finalText, new RegExp(key), `${key} 在压缩后不能丢`);
  }
  const reread = new IdempotencyStore(file);
  assert.equal(reread.lookup('task-concurrent', 'hash').runId, 'run_b_01');
  assert.equal(reread.lookup('task-trigger', 'hash').runId, 'run_a_81');
});

test('C01-2 同键锁：过期被接管后，旧进程不能删掉新持有者的锁', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  const store = new IdempotencyStore(file);
  const claimed = store.claim('task-lock-001', 'hash-a');
  assert.equal(claimed.reserved, true);
  const lock = `${file}.lock.task-lock-001`;
  assert.equal(fs.existsSync(lock), true);
  assert.ok(fs.readFileSync(lock, 'utf8').length > 0, '锁文件里要有所有权 token');

  // 模拟：A 停住超过 5 分钟，B 把锁当陈旧锁接管，重新写入自己的 token。
  fs.writeFileSync(lock, 'other-process:1:xyz');
  // A 恢复后 abort/commit：只该撤销自己的占位，不该替 B 解锁。
  store.abort('task-lock-001');
  assert.equal(fs.existsSync(lock), true, '旧进程不能删掉新持有者的锁');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'other-process:1:xyz');

  // 自己正常释放时仍然要删掉，否则同键会被自己的锁挡住。
  const fresh = new IdempotencyStore(path.join(dir, 'idem2.json'));
  assert.equal(fresh.claim('task-lock-002', 'hash-b').reserved, true);
  fresh.abort('task-lock-002');
  assert.equal(fs.existsSync(path.join(dir, 'idem2.json.lock.task-lock-002')), false);
});

test('D-03 工作流指纹：覆盖 workflowId/参数/版本/项目/cwd/Harness/预算，参数键顺序无关', (t) => {
  const base = {
    workflowId: 'wf_aaaaaaaa',
    version: 1,
    params: { target: '登录', mode: 'fast' },
    projectId: 'prj_abcdefgh',
    cwd: 'C:/work',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    budget: { policy: 'stop', limits: { maxDurationMs: 1000 } },
    timeoutMs: 600000,
  };
  const hash = fingerprintWorkflow(base);
  assert.equal(hash.length, 64);
  assert.equal(
    fingerprintWorkflow({ ...base, params: { mode: 'fast', target: '登录' } }),
    hash,
    '参数对象键顺序不同不应变成不同内容',
  );
  const changes = [
    { workflowId: 'wf_bbbbbbbb' },
    { version: 2 },
    { params: { target: '注册', mode: 'fast' } },
    { projectId: 'prj_zzzzzzzz' },
    { cwd: 'C:/other' },
    { harnessIds: ['a'] },
    { mode: 'broadcast' },
    { budget: { policy: 'continue', limits: { maxDurationMs: 1000 } } },
  ];
  for (const patch of changes) {
    assert.notEqual(
      fingerprintWorkflow({ ...base, ...patch }),
      hash,
      `${Object.keys(patch)[0]} 变化必须改变指纹`,
    );
  }
  // 同 key 不同内容在存储层判冲突；同内容复用。
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  const store = new IdempotencyStore(file);
  assert.equal(store.claim('wf-idem-0001', hash).reserved, true);
  assert.equal(store.commit('wf-idem-0001', 'run_wf0001', hash).ok, true);
  const reread = new IdempotencyStore(file);
  const hit = reread.lookup('wf-idem-0001', hash);
  assert.equal(hit.replayed, true);
  assert.equal(hit.runId, 'run_wf0001');
  const conflict = reread.lookup('wf-idem-0001', fingerprintWorkflow({ ...base, version: 2 }));
  assert.equal(conflict.conflict, true);
});

test('C01-2 压缩进程崩溃留下的锁：过期后能接管，不会永远挡住幂等写入', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'idem.json');
  const store = new IdempotencyStore(file, { lockWaitMs: 20 });
  const compactLock = `${file}.compact.lock`;
  fs.writeFileSync(compactLock, 'crashed-compactor');
  // 把锁改成 60 秒前：超过 10 秒的过期阈值，应当被接管。
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(compactLock, old, old);

  const result = store.remember('task-stale', 'run_stale', 'hash');
  assert.equal(result.ok, true, '崩溃留下的锁不能让写入一直失败');
  assert.equal(fs.existsSync(compactLock), false, '接管后要清掉这把锁');
  assert.equal(new IdempotencyStore(file).lookup('task-stale', 'hash').runId, 'run_stale');
});
