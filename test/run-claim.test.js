/**
 * C5-1：原地重跑未完成步骤的跨进程 per-run 原子占位（R1）。
 *
 * 这里守的是：
 * - `<数据目录>/.run-claims/<runId>.json` 用 wx 原子创建，同一时刻只有一个持有者；
 * - 活 PID 的旧占位不被抢走；死 PID / 陈旧损坏文件可回收；刚创建的空/坏文件按占用处理；
 * - 释放校验 token，不误删别人的占位；目录/文件拒绝符号链接与非普通文件；
 * - 真实双进程同时 rerunIncompleteSteps 时只有一个进入计划并执行。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { acquireRunClaim, cleanupDeadClaims, releaseRunClaim } from '../src/run-claim.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { HttpError } from '../src/security.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAIM_MODULE = pathToFileURL(path.join(HERE, '..', 'src', 'run-claim.js')).href;
const STORE_MODULE = pathToFileURL(path.join(HERE, '..', 'src', 'store.js')).href;
const ORCH_MODULE = pathToFileURL(path.join(HERE, '..', 'src', 'orchestrator.js')).href;

function tempDir(t, prefix = 'icolink-claim-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
  return dir;
}

function claimPathOf(dataDir, runId) {
  return path.join(dataDir, '.run-claims', `${runId}.json`);
}

function writeJson(file, payload, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(payload), { encoding: 'utf8', mode });
}

function deadPid() {
  return 999_999_999;
}

function runModuleChild(source, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

test('C5-1 占位：原子创建/schema/权限，同一进程重复获取被拒，释放后可重新获取', (t) => {
  const dataDir = tempDir(t);
  const runId = 'run_claimbasic1';
  const first = acquireRunClaim({ dataDir, runId });
  assert.equal(first.ok, true, `首次获取应成功：${first.reason || ''}`);
  const file = claimPathOf(dataDir, runId);
  assert.equal(first.file, file);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.schema, 1);
  assert.equal(stored.runId, runId);
  assert.equal(stored.pid, process.pid);
  assert.equal(stored.token, first.token);
  assert.ok(Number.isFinite(Date.parse(stored.startedAt)));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o077, 0, '占位文件不能对组或其他用户开放');
  }

  const second = acquireRunClaim({ dataDir, runId, waitMs: 60 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'claim_held', '同一进程活着持有者也要拒绝第二次获取');
  assert.equal(second.holder?.pid, process.pid);

  const released = first.release();
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(fs.existsSync(file), false);
  const third = acquireRunClaim({ dataDir, runId });
  assert.equal(third.ok, true);
  third.release();
});

test('C5-1 占位：非法 runId 与符号链接数据目录/占位目录都拒绝', (t) => {
  const dataDir = tempDir(t);
  const bad = acquireRunClaim({ dataDir, runId: '../escape' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid_run_id');
  assert.equal(fs.existsSync(path.join(dataDir, '..', 'escape.json')), false);

  const linkParent = tempDir(t, 'icolink-claim-link-');
  const realBase = path.join(linkParent, 'real');
  fs.mkdirSync(realBase, { recursive: true, mode: 0o700 });
  const linkBase = path.join(linkParent, 'linked-data');
  fs.symlinkSync(realBase, linkBase, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = acquireRunClaim({ dataDir: linkBase, runId: 'run_claimlink01' });
  assert.equal(linked.ok, false, '数据目录本身是链接时不能把占位写到链接目标里');
  assert.equal(fs.existsSync(path.join(realBase, '.run-claims')), false);

  const outside = tempDir(t, 'icolink-claim-out-');
  const claimsLink = path.join(dataDir, '.run-claims');
  fs.symlinkSync(outside, claimsLink, process.platform === 'win32' ? 'junction' : 'dir');
  const viaLink = acquireRunClaim({ dataDir, runId: 'run_claimlink02' });
  assert.equal(viaLink.ok, false);
  assert.equal(fs.existsSync(path.join(outside, 'run_claimlink02.json')), false);
});

test('C5-1 占位：死 PID 可靠回收；活 PID 不被抢占；损坏/空文件新鲜时按占用处理', (t) => {
  const dataDir = tempDir(t);
  const claims = path.join(dataDir, '.run-claims');
  const now = Date.now();

  const deadId = 'run_claimdead01';
  writeJson(claimPathOf(dataDir, deadId), {
    schema: 1,
    runId: deadId,
    pid: deadPid(),
    token: 'a'.repeat(48),
    startedAt: new Date(now - 60_000).toISOString(),
  });
  const reclaimed = acquireRunClaim({ dataDir, runId: deadId });
  assert.equal(reclaimed.ok, true, `死 PID 占位应可回收：${reclaimed.reason || ''}`);
  const afterReclaim = JSON.parse(fs.readFileSync(claimPathOf(dataDir, deadId), 'utf8'));
  assert.equal(afterReclaim.pid, process.pid);
  assert.equal(afterReclaim.token, reclaimed.token);
  reclaimed.release();

  const liveId = 'run_claimlive01';
  const livePayload = {
    schema: 1,
    runId: liveId,
    pid: process.pid,
    token: 'b'.repeat(48),
    startedAt: new Date(now).toISOString(),
  };
  writeJson(claimPathOf(dataDir, liveId), livePayload);
  const live = acquireRunClaim({ dataDir, runId: liveId, waitMs: 60 });
  assert.equal(live.ok, false);
  assert.equal(live.reason, 'claim_held');
  assert.deepEqual(JSON.parse(fs.readFileSync(claimPathOf(dataDir, liveId), 'utf8')), livePayload);

  const freshId = 'run_claimfresh1';
  const freshFile = claimPathOf(dataDir, freshId);
  fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
  fs.writeFileSync(freshFile, '', { mode: 0o600 });
  const fresh = acquireRunClaim({ dataDir, runId: freshId, waitMs: 80 });
  assert.equal(fresh.ok, false);
  assert.equal(fresh.reason, 'claim_busy', '空文件 mtime 很新不能误判陈旧并抢走');
  assert.equal(fs.existsSync(freshFile), true);

  const brokenId = 'run_claimbroken';
  const brokenFile = claimPathOf(dataDir, brokenId);
  fs.writeFileSync(brokenFile, '{broken', { mode: 0o600 });
  const broken = acquireRunClaim({ dataDir, runId: brokenId, waitMs: 80 });
  assert.equal(broken.ok, false);
  assert.equal(broken.reason, 'claim_busy');
  assert.equal(fs.existsSync(brokenFile), true);

  const old = new Date(now - 120_000);
  fs.utimesSync(brokenFile, old, old);
  const stale = acquireRunClaim({ dataDir, runId: brokenId, waitMs: 120 });
  assert.equal(stale.ok, true, '超过新鲜窗口的损坏占位可回收');
  stale.release();
  const staleLeftovers = fs.readdirSync(claims).filter((name) => name.includes('.stale-'));
  assert.equal(staleLeftovers.length, 0, '回收后不应残留 .stale-* 临时文件');

  // takeover 守卫：活 PID 的标记阻止回收陈旧锁且不被删除；死 PID + 过期标记可回收后完成占位。
  const lockSeed = (runId) => {
    const lock = path.join(claims, `${runId}.lock`);
    writeJson(lock, { schema: 1, pid: deadPid(), token: 'e'.repeat(32), at: old.toISOString() });
    fs.utimesSync(lock, old, old);
    return { lock, fingerprint: createHash('sha256').update(fs.readFileSync(lock)).digest('hex') };
  };
  const guardedId = 'run_claimguard1';
  const guardedSeed = lockSeed(guardedId);
  const liveGuard = path.join(claims, `${guardedId}.take-${guardedSeed.fingerprint.slice(0, 16)}`);
  writeJson(liveGuard, {
    schema: 1,
    pid: process.pid,
    token: 'f'.repeat(32),
    at: new Date(now).toISOString(),
  });
  writeJson(claimPathOf(dataDir, guardedId), {
    schema: 1,
    runId: guardedId,
    pid: deadPid(),
    token: 'a'.repeat(48),
    startedAt: new Date(now).toISOString(),
  });
  const guardBlocked = acquireRunClaim({ dataDir, runId: guardedId, waitMs: 80 });
  assert.equal(guardBlocked.ok, false);
  assert.equal(guardBlocked.reason, 'claim_busy', '活 takeover 标记持有期间不能回收陈旧锁');
  assert.equal(fs.existsSync(guardedSeed.lock), true, '被标记保护的陈旧锁不能被搬走');
  assert.equal(fs.existsSync(liveGuard), true, '不能删除活持有者的 takeover 标记');

  const recoverId = 'run_claimguard2';
  const recoverSeed = lockSeed(recoverId);
  const deadGuard = path.join(claims, `${recoverId}.take-${recoverSeed.fingerprint.slice(0, 16)}`);
  writeJson(deadGuard, { schema: 1, pid: deadPid(), token: 'f'.repeat(32), at: old.toISOString() });
  fs.utimesSync(deadGuard, old, old);
  writeJson(claimPathOf(dataDir, recoverId), {
    schema: 1,
    runId: recoverId,
    pid: deadPid(),
    token: 'a'.repeat(48),
    startedAt: old.toISOString(),
  });
  const recovered = acquireRunClaim({ dataDir, runId: recoverId, waitMs: 400 });
  assert.equal(recovered.ok, true, `过期死 takeover 标记应可回收后取得占位：${recovered.reason || ''}`);
  assert.equal(fs.existsSync(deadGuard), false, '回收后不应残留 takeover 标记');
  assert.equal(fs.existsSync(recoverSeed.lock), false, '回收后不应残留短互斥锁');
  recovered.release();
});

test('C5-1 占位：释放校验 token，不误删别人的占位；非普通占位文件 fail-closed', (t) => {
  const dataDir = tempDir(t);
  const runId = 'run_claimtoken1';
  const owned = acquireRunClaim({ dataDir, runId });
  assert.equal(owned.ok, true);
  const file = claimPathOf(dataDir, runId);
  const other = {
    schema: 1,
    runId,
    pid: process.pid,
    token: 'c'.repeat(48),
    startedAt: new Date().toISOString(),
  };
  writeJson(file, other);
  const mismatch = releaseRunClaim({ dataDir, runId, token: owned.token });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'token_mismatch');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), other, 'token 不匹配不能删');
  const missing = releaseRunClaim({ dataDir, runId, token: 'd'.repeat(48) });
  assert.equal(missing.released, false);
  fs.rmSync(file, { force: true });

  // 占位位置是目录（非普通文件）时必须 fail-closed，不能当空位覆盖。
  const nonRegularId = 'run_claimdir001';
  const dirClaim = claimPathOf(dataDir, nonRegularId);
  fs.mkdirSync(dirClaim, { recursive: true });
  const refused = acquireRunClaim({ dataDir, runId: nonRegularId, waitMs: 60 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'claim_unsafe');

  // 文件符号链接（平台允许时）：拒绝，不跟随也不改动链接目标。
  const linkId = 'run_claimsyml01';
  const target = path.join(dataDir, 'outside-target.txt');
  fs.writeFileSync(target, 'do-not-touch', 'utf8');
  const linkClaim = claimPathOf(dataDir, linkId);
  try {
    fs.symlinkSync(target, linkClaim, 'file');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') {
      t.skip('当前环境不能创建文件符号链接');
      return;
    }
    throw error;
  }
  const symRefused = acquireRunClaim({ dataDir, runId: linkId, waitMs: 60 });
  assert.equal(symRefused.ok, false);
  assert.equal(symRefused.reason, 'claim_unsafe');
  assert.equal(fs.readFileSync(target, 'utf8'), 'do-not-touch');
});

test('C5-1 清理：启动清理只回收死占位，保留活占位', (t) => {
  const dataDir = tempDir(t);
  const liveId = 'run_claimkeep01';
  const deadId = 'run_claimclean1';
  const live = acquireRunClaim({ dataDir, runId: liveId });
  assert.equal(live.ok, true);
  writeJson(claimPathOf(dataDir, deadId), {
    schema: 1,
    runId: deadId,
    pid: deadPid(),
    token: 'e'.repeat(48),
    startedAt: new Date().toISOString(),
  });
  const oldMarkerTime = new Date(Date.now() - 120_000);
  const deadTake = path.join(dataDir, '.run-claims', `${liveId}.take-${'d'.repeat(16)}`);
  const liveTake = path.join(dataDir, '.run-claims', `${liveId}.take-${'c'.repeat(16)}`);
  writeJson(deadTake, {
    schema: 1,
    pid: deadPid(),
    token: 'f'.repeat(32),
    at: oldMarkerTime.toISOString(),
  });
  fs.utimesSync(deadTake, oldMarkerTime, oldMarkerTime);
  writeJson(liveTake, {
    schema: 1,
    pid: process.pid,
    token: 'f'.repeat(32),
    at: oldMarkerTime.toISOString(),
  });
  fs.utimesSync(liveTake, oldMarkerTime, oldMarkerTime);
  const result = cleanupDeadClaims({ dataDir });
  assert.equal(result.ok, true);
  assert.ok(result.removed >= 2, `应清理死占位与过期死 takeover 标记：${JSON.stringify(result)}`);
  assert.equal(fs.existsSync(claimPathOf(dataDir, deadId)), false);
  assert.equal(fs.existsSync(deadTake), false, '过期死 takeover 标记应被清理');
  assert.equal(fs.existsSync(liveTake), true, '活 PID 的 takeover 标记不能被启动清理删除');
  assert.equal(fs.existsSync(claimPathOf(dataDir, liveId)), true, '活占位不能被启动清理删掉');
  live.release();
});

test('C5-1 陈旧锁与陈旧占位并发回收：两进程只一个成功，不互删新占位', { timeout: 60_000 }, async (t) => {
  const dataDir = tempDir(t);
  const claims = path.join(dataDir, '.run-claims');
  fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
  const script = `
    import fs from 'node:fs';
    import { acquireRunClaim } from ${JSON.stringify(CLAIM_MODULE)};
    const [dataDir, runId, startFile] = process.argv.slice(1);
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(startFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const result = acquireRunClaim({ dataDir, runId, waitMs: 1200 });
    if (result.ok) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      const released = result.release();
      process.stdout.write(JSON.stringify({ ok: true, token: result.token, released }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ ok: false, reason: result.reason }) + '\\n');
    }
  `;
  for (let round = 0; round < 2; round += 1) {
    const runId = `run_stalelock${round}`;
    const old = new Date(Date.now() - 120_000).toISOString();
    writeJson(claimPathOf(dataDir, runId), {
      schema: 1,
      runId,
      pid: deadPid(),
      token: 'a'.repeat(48),
      startedAt: old,
    });
    // 模拟持锁进程崩溃：锁文件里的 PID 已死。
    writeJson(path.join(claims, `${runId}.lock`), {
      schema: 1,
      pid: deadPid(),
      token: 'b'.repeat(32),
      at: old,
    });
    const startFile = path.join(dataDir, `go-stale-${round}`);
    const args = [dataDir, runId, startFile];
    const first = runModuleChild(script, args);
    const second = runModuleChild(script, args);
    await new Promise((resolve) => setTimeout(resolve, 120));
    fs.writeFileSync(startFile, 'go', 'utf8');
    const results = await Promise.all([first, second]);
    for (const item of results) assert.equal(item.code, 0, item.stderr);
    const parsed = results.map((item) => JSON.parse(item.stdout.split('\n').pop()));
    const winners = parsed.filter((item) => item.ok);
    assert.equal(winners.length, 1, `陈旧锁+陈旧占位并发回收只能一个成功：${JSON.stringify(parsed)}`);
    const loser = parsed.find((item) => !item.ok);
    assert.ok(['claim_held', 'claim_busy'].includes(loser.reason), `失败原因：${loser.reason}`);
    assert.equal(winners[0].released?.ok, true, '赢家应能释放自己的占位，不能被后来者换走');
    assert.equal(fs.existsSync(claimPathOf(dataDir, runId)), false, '占位应在释放后删除');
    assert.equal(fs.existsSync(path.join(claims, `${runId}.lock`)), false, '短互斥锁不应残留');
  }
});

test('C5-1 跨进程：真实两个子进程同时获取只一方成功', { timeout: 60_000 }, async (t) => {
  const dataDir = tempDir(t);
  const runId = 'run_claimrace01';
  const startFile = path.join(dataDir, 'go');
  const script = `
    import fs from 'node:fs';
    import { acquireRunClaim } from ${JSON.stringify(CLAIM_MODULE)};
    const [dataDir, runId, startFile] = process.argv.slice(1);
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(startFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const result = acquireRunClaim({ dataDir, runId, waitMs: 600 });
    if (result.ok) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const released = result.release();
      process.stdout.write(JSON.stringify({ ok: true, token: result.token, released }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ ok: false, reason: result.reason }) + '\\n');
    }
  `;
  const first = runModuleChild(script, [dataDir, runId, startFile]);
  const second = runModuleChild(script, [dataDir, runId, startFile]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  fs.writeFileSync(startFile, 'go', 'utf8');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const parsed = [JSON.parse(a.stdout), JSON.parse(b.stdout)];
  assert.equal(parsed.filter((item) => item.ok).length, 1, `必须只有一个赢家：${JSON.stringify(parsed)}`);
  const loser = parsed.find((item) => !item.ok);
  assert.equal(loser.reason, 'claim_held');
  assert.equal(fs.existsSync(claimPathOf(dataDir, runId)), false, '花名册应在释放后删除');
});

function seedFailedRun(dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '跨进程重跑演练',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
    synthesize: false,
  });
  store.updateRun(run.id, {
    state: 'FAILED',
    outcome: null,
    note: '没有输出',
    ownerPid: deadPid(),
    steps: [
      {
        id: 'stp_fail0001',
        harnessId: 'a',
        name: '甲',
        monogram: '甲',
        state: 'FAILED',
        reason: 'empty_output',
        output: '',
        error: '没有输出',
      },
    ],
  });
  store.persist();
  return { store, runId: run.id };
}

function rerunChildScript() {
  return `
    import fs from 'node:fs';
    import path from 'node:path';
    import { Store } from ${JSON.stringify(STORE_MODULE)};
    import { Orchestrator } from ${JSON.stringify(ORCH_MODULE)};
    const [dir, runId, goFile, enteredFile, releaseFile] = process.argv.slice(1);
    const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60000 };
    const store = new Store(path.join(dir, 'sessions.json'));
    let calls = 0;
    const orchestrator = new Orchestrator({
      store,
      config: {
        settings: { maxConcurrent: 2, defaultTimeoutMs: 60000, workspaceRoots: [dir] },
        findHarness: (id) => (id === 'a' ? harness : null),
        runtimeSecrets: () => ({}),
      },
      board: null,
      dataDir: dir,
      execute: async ({ signal }) => {
        calls += 1;
        fs.appendFileSync(enteredFile, String(process.pid) + '\\n');
        const deadline = Date.now() + 20000;
        while (!fs.existsSync(releaseFile) && Date.now() < deadline) {
          if (signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return signal.aborted
          ? { state: 'CANCELLED', reason: 'cancelled', output: '', exitCode: 0, durationMs: 1, error: '已取消', truncated: false, stdinMode: false }
          : { state: 'COMPLETED', reason: 'ok', output: '重跑完成', exitCode: 0, durationMs: 1, error: '', truncated: false, stdinMode: false };
      },
    });
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(goFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    let outcome = { ok: true };
    try {
      await orchestrator.rerunIncompleteSteps(runId);
    } catch (error) {
      outcome = { ok: false, code: error?.code || '', message: error?.message || String(error) };
    }
    for (let i = 0; i < 1000; i += 1) {
      const run = store.get(runId);
      if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    process.stdout.write(JSON.stringify({ ...outcome, calls, state: store.get(runId)?.state || '' }) + '\\n');
  `;
}

test(
  'C5-1 跨进程重跑：持有占位时另一进程 409 且不进入 plan/执行；完成后释放占位',
  { timeout: 60_000 },
  async (t) => {
    const dir = tempDir(t);
    const { store, runId } = seedFailedRun(dir);
    const goFile = path.join(dir, 'go-1');
    const enteredFile = path.join(dir, 'entered-1');
    const releaseFile = path.join(dir, 'release-1');
    const pending = runModuleChild(rerunChildScript(), [dir, runId, goFile, enteredFile, releaseFile]);
    fs.writeFileSync(goFile, 'go', 'utf8');
    try {
      for (let i = 0; i < 600 && !fs.existsSync(enteredFile); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fs.existsSync(enteredFile), true, '子进程应已进入执行');
      assert.equal(fs.existsSync(claimPathOf(dir, runId)), true, '重跑期间应存在跨进程占位');

      let planCalls = 0;
      let parentCalls = 0;
      const parent = new Orchestrator({
        store,
        config: {
          settings: { maxConcurrent: 2, defaultTimeoutMs: 60000, workspaceRoots: [dir] },
          findHarness: (id) => (id === 'a' ? { id: 'a', name: '甲', detected: true } : null),
          runtimeSecrets: () => ({}),
        },
        board: null,
        dataDir: dir,
        execute: async () => {
          parentCalls += 1;
          return {
            state: 'COMPLETED',
            reason: 'ok',
            output: '不该跑到这里',
            exitCode: 0,
            durationMs: 1,
            error: '',
            truncated: false,
            stdinMode: false,
          };
        },
      });
      const originalPlan = parent.stepResumePlanOf.bind(parent);
      parent.stepResumePlanOf = async (...args) => {
        planCalls += 1;
        return originalPlan(...args);
      };
      await assert.rejects(
        () => parent.rerunIncompleteSteps(runId),
        (error) => error instanceof HttpError && error.code === 'step_rerun_in_progress',
        '另一个进程持有占位时必须 409 step_rerun_in_progress',
      );
      assert.equal(planCalls, 0, '占位失败时不能进入 stepResumePlanOf');
      assert.equal(parentCalls, 0, '占位失败时不能执行任何步骤');

      fs.writeFileSync(releaseFile, 'go', 'utf8');
      const result = await pending;
      assert.equal(result.code, 0, result.stderr);
      const outcome = JSON.parse(result.stdout.split('\n').pop());
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      assert.equal(outcome.calls, 1);
      assert.equal(outcome.state, 'COMPLETED');
      for (let i = 0; i < 200 && fs.existsSync(claimPathOf(dir, runId)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fs.existsSync(claimPathOf(dir, runId)), false, '重跑结束后必须释放占位');
    } finally {
      fs.writeFileSync(releaseFile, 'go', 'utf8');
    }
  },
);

test('C5-1 跨进程竞态：两进程同时 rerunIncompleteSteps 只有一个进入执行', { timeout: 60_000 }, async (t) => {
  for (let round = 0; round < 2; round += 1) {
    const dir = tempDir(t, `icolink-claim-race${round}-`);
    const { runId } = seedFailedRun(dir);
    const goFile = path.join(dir, 'go');
    const enteredFile = path.join(dir, 'entered');
    const releaseFile = path.join(dir, 'release');
    const script = rerunChildScript();
    const args = [dir, runId, goFile, enteredFile, releaseFile];
    const a = runModuleChild(script, args);
    const b = runModuleChild(script, args);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(goFile, 'go', 'utf8');
    fs.writeFileSync(releaseFile, 'go', 'utf8');
    const results = await Promise.all([a, b]);
    for (const item of results) assert.equal(item.code, 0, item.stderr);
    const parsed = results.map((item) => JSON.parse(item.stdout.split('\n').pop()));
    const winners = parsed.filter((item) => item.ok && item.calls > 0);
    assert.equal(winners.length, 1, `只能有一个进程真正执行：${JSON.stringify(parsed)}`);
    assert.equal(winners[0].state, 'COMPLETED');
    const loser = parsed.find((item) => !item.ok);
    assert.ok(loser, `应有一个失败者：${JSON.stringify(parsed)}`);
    assert.equal(loser.calls, 0, '失败者不能执行步骤');
    assert.ok(
      ['step_rerun_in_progress', 'run_active'].includes(loser.code),
      `失败码应是并发拒绝：${loser.code}`,
    );
    const lines = fs.readFileSync(enteredFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `只有一个进程进入执行，实际：${JSON.stringify(lines)}`);
    assert.equal(fs.existsSync(claimPathOf(dir, runId)), false, '结束后不应残留占位');
  }
});
