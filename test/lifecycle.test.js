/* B01：子进程完整生命周期回归。
 *
 * runner.test.js 已经盯住了「单条流超限」「取消 / 超时 / 退出码」这些主路径。
 * 这里补的是它没有覆盖到的几段：
 *   - stdout 与 stderr 共用一份原始字节预算，不是各算各的；
 *   - 超限终止后整棵进程树（含孙进程）都要退出，而不只是直接子进程；
 *   - killTree 在两个平台上的失败分支都要如实上报，不能被静默吞掉；
 *   - kill 一直不生效时，kill_timeout 兜底必须 resolve，否则编排层持有的
 *     lane 与全局槽位永久泄漏；
 *   - 超时结束后全局信号量与 Harness lane 必须归还。
 *
 * 真实进程只在当前 Windows 环境跑过。POSIX 的 kill 分支用注入替身验证了
 * 逻辑，但没有在 Linux 实机上执行 —— 这一点在验收报告里单独标明。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { executeHarness, killTree } from '../src/runner.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

function nodeHarness(script, patch = {}) {
  return {
    id: 'lifecycle',
    name: '生命周期',
    monogram: 'LC',
    command: process.execPath,
    args: ['-e', script],
    promptMode: 'stdin',
    streamFormat: 'plain',
    ...patch,
  };
}

function runHarness(script, extra = {}, patch = {}) {
  return executeHarness({
    harness: nodeHarness(script, patch),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    ...extra,
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pids, timeoutMs = 5_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pids.every((pid) => !isAlive(pid));
}

/** 用例失败时的兜底清理：不能让测试自己留下 60 秒的僵尸进程。 */
function forceKill(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    /* 已经退出 */
  }
}

function fakeChild(pid = 4242) {
  return {
    pid,
    exitCode: null,
    signalCode: null,
    kill() {
      this.killed = true;
    },
  };
}

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

async function waitRun(store, id) {
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(id);
    if (run && TERMINAL_STATES.has(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('B01 stdout 与 stderr 合计超预算即终止，单条流本身并未超限', { timeout: 60_000 }, async () => {
  // 每条流各 4.5 MB（都低于 8 MB 的单流上限），合计 9 MB 超过 8 MB 总量。
  // 正文放在私钥块之后：脱敏器会整段丢弃，2 MB 字符上限永远轮不到，
  // 只有「跨流合计的原始字节预算」能拦住它 —— 这正是要压的那条缝。
  const half = 4.5 * 1024 * 1024;
  const script = [
    `const half = ${Math.floor(half)};`,
    'process.stdout.write("-----BEGIN PRIVATE KEY-----\\n");',
    'process.stderr.write("-----BEGIN PRIVATE KEY-----\\n");',
    'process.stdout.write("A".repeat(half));',
    'process.stderr.write("B".repeat(half));',
    'setTimeout(() => {}, 10000);',
  ].join('');

  const result = await runHarness(script);

  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'output_limit_raw', '应当是跨流合计触发，而不是单流或字符上限');
  assert.equal(result.truncated, true);
  assert.ok(result.output.length < 256, `脱敏后的正文不该留在 output，实际 ${result.output.length} 字`);
  assert.doesNotMatch(result.output, /AAAA|BBBB/);
});

test('B01 输出超限终止后子进程与孙进程都退出', { timeout: 60_000 }, async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
    'process.stdout.write(`PIDS=${process.pid},${grand.pid}\\n`);',
    'process.stdout.write("A".repeat(9 * 1024 * 1024));',
    'setTimeout(() => {}, 10000);',
  ].join('');

  const result = await runHarness(script);
  const match = result.output.match(/PIDS=(\d+),(\d+)/);
  assert.ok(match, `没有拿到进程号：${result.output.slice(0, 200)}`);
  const pids = [Number(match[1]), Number(match[2])];

  try {
    assert.equal(result.state, 'FAILED');
    assert.match(result.reason, /output_limit_(raw|chars)/);
    const dead = await waitDead(pids);
    const alive = pids.filter((pid) => isAlive(pid));
    assert.equal(dead, true, `终止后仍有进程存活：${alive.join(',')}`);
  } finally {
    pids.forEach(forceKill);
  }
});

test('B01 killTree：taskkill 启动失败与非零退出如实上报，找不到进程不算失败', () => {
  const win = { isWindows: true };

  // 1. spawn 同步抛错
  let report = '';
  killTree(
    fakeChild(),
    (message) => {
      report = message;
    },
    {
      ...win,
      spawnImpl() {
        throw new Error('EACCES');
      },
    },
  );
  assert.match(report, /taskkill 无法启动.*EACCES/);

  // 2. spawn 返回的对象异步报 error
  report = '';
  const faulty = new EventEmitter();
  killTree(
    fakeChild(),
    (message) => {
      report = message;
    },
    { ...win, spawnImpl: () => faulty },
  );
  faulty.emit('error', new Error('spawn ENOENT'));
  assert.match(report, /taskkill 无法启动.*ENOENT/);

  // 3. taskkill 非零退出（128 之外）
  report = '';
  const failing = new EventEmitter();
  killTree(
    fakeChild(),
    (message) => {
      report = message;
    },
    { ...win, spawnImpl: () => failing },
  );
  failing.emit('close', 5);
  assert.match(report, /taskkill 退出码 5/);

  // 4. 128 = 进程已经没了，不算终止失败
  report = '';
  const gone = new EventEmitter();
  killTree(
    fakeChild(),
    (message) => {
      report = message;
    },
    { ...win, spawnImpl: () => gone },
  );
  gone.emit('close', 128);
  assert.equal(report, '');

  // 5. 子进程已经退出时根本不该再起 taskkill
  let spawned = 0;
  killTree({ pid: 1, exitCode: 0, signalCode: null }, () => {}, {
    ...win,
    spawnImpl() {
      spawned += 1;
      return new EventEmitter();
    },
  });
  assert.equal(spawned, 0);
});

test('B01 killTree：POSIX 先收进程组，失败再退到单进程，两边都失败才上报', () => {
  const posix = { isWindows: false };

  // 1. 进程组能收掉
  const calls = [];
  killTree(fakeChild(321), () => assert.fail('收掉了就不该上报'), {
    ...posix,
    killImpl(pid, signalName) {
      calls.push([pid, signalName]);
    },
  });
  assert.deepEqual(calls, [[-321, 'SIGKILL']]);

  // 2. 进程组失败，单进程成功：不上报
  const child = fakeChild(322);
  let fellBack = false;
  child.kill = (signalName) => {
    fellBack = signalName === 'SIGKILL';
  };
  let report = '';
  killTree(
    child,
    (message) => {
      report = message;
    },
    {
      ...posix,
      killImpl() {
        throw new Error('ESRCH group');
      },
    },
  );
  assert.equal(fellBack, true);
  assert.equal(report, '');

  // 3. 两边都失败：把进程组的错误报上去
  const doomed = fakeChild(323);
  doomed.kill = () => {
    throw new Error('EPERM single');
  };
  report = '';
  killTree(
    doomed,
    (message) => {
      report = message;
    },
    {
      ...posix,
      killImpl() {
        throw new Error('ESRCH group');
      },
    },
  );
  assert.match(report, /ESRCH group/);
});

test('B01 kill 一直不生效：kill_timeout 兜底 resolve 并带上残留进程号', { timeout: 20_000 }, async () => {
  const controller = new AbortController();
  const script = 'console.log("PID=" + process.pid); setTimeout(() => {}, 60000);';
  let seenPid = '';
  let aborted = false;
  // 等子进程确实把 PID 打出来后再取消（固定 150ms 在满负载下可能早于首次输出，
  // 取消收尾会拿不到 pid 导致偶发失败）；5 秒兜底保证即使没看到输出也能收尾。
  const fallback = setTimeout(() => controller.abort(), 5_000);
  const pending = runHarness(script, {
    signal: controller.signal,
    timeoutMs: 20_000,
    // 模拟 taskkill 根本没杀掉进程：close 永远不会来。
    killTreeImpl: () => {},
    killGraceMs: 200,
    onChunk: (text) => {
      seenPid += text;
      if (!aborted && seenPid.includes('PID=')) {
        aborted = true;
        clearTimeout(fallback);
        setTimeout(() => controller.abort(), 50);
      }
    },
  });
  const result = await pending;
  clearTimeout(fallback);
  const pid = Number((result.output.match(/PID=(\d+)/) || [])[1]);

  try {
    assert.ok(pid > 0, '没有拿到子进程号');
    // 取消就是取消：终止命令失败不该把这一次改写成「执行失败」。
    // 否则同一次用户操作会得到两种结论——进程恰好退出是 CANCELLED，
    // 靠兜底收尾是 FAILED，而用户看到的是「它跑挂了」。
    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.reason, 'cancelled', 'kill 不生效时必须走兜底，不能一直挂着');
    assert.match(result.error, /0\.2 秒内没有退出/);
    assert.match(result.error, new RegExp(`pid ${pid}`));
  } finally {
    forceKill(pid);
  }
});

test('B01 超时后全局信号量与 Harness lane 归还，排队任务能继续', { timeout: 20_000 }, async (t) => {
  // 会话文件放进独立子目录，而不是直接落在 %TEMP% 根下：
  // atomicWriteJson 会给文件所在目录排一次 ACL 收紧，对公共临时目录做这件事
  // 既越界又慢（那里条目多，icacls 可能十几秒才返回）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-lifecycle-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 已经清掉 */
    }
  });
  const store = new Store(path.join(dir, 'sessions.json'));
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60 };
  const config = {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [os.tmpdir()] },
    findHarness: (id) => (id === 'a' ? harness : null),
    runtimeSecrets: () => ({}),
  };
  let entered = 0;
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ prompt, timeoutMs }) => {
      entered += 1;
      // 两个 start 的入队顺序不保证，不能按「第几个进来」判断是哪一棒；
      // 按任务正文区分，结果才稳定。
      const timesOut = prompt.includes('SLOW-MARKER');
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 80)));
      return timesOut
        ? {
            state: 'TIMED_OUT',
            reason: 'timeout_idle',
            output: '',
            exitCode: null,
            durationMs: 80,
            error: '超时（0 秒没有新输出）',
            truncated: false,
            stdinMode: false,
          }
        : {
            state: 'COMPLETED',
            reason: 'ok',
            output: '第二棒跑完了',
            exitCode: 0,
            durationMs: 5,
            error: '',
            truncated: false,
            stdinMode: false,
          };
    },
  });

  const first = await orchestrator.start({
    prompt: 'SLOW-MARKER',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  const second = await orchestrator.start({
    prompt: 'FAST-MARKER',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: os.tmpdir(),
  });
  const [firstRun, secondRun] = await Promise.all([waitRun(store, first.id), waitRun(store, second.id)]);

  assert.equal(firstRun.state, 'TIMED_OUT');
  assert.equal(entered, 2, '第一棒超时后第二棒没有拿到槽位');
  assert.equal(secondRun.state, 'COMPLETED', '槽位没有归还，排队任务无法跑完');
  assert.equal(secondRun.outcome, 'ok');
  assert.equal(secondRun.steps[0].state, 'COMPLETED', '第二棒应当真正跑完，而不是被记为失败');
  assert.equal(orchestrator.sem.active, 0, '全局槽位没有归还');
  assert.equal(orchestrator.sem.queue.length, 0, '全局队列还有等待者');
  // Harness 级 lane 是 F-104 才有的结构。这段属于 B01 的槽位回归，不能
  // 假设它一定存在；存在时一并盯住，不存在时只验全局信号量。
  const lane = orchestrator.harnessSems?.get?.('a');
  if (lane) {
    assert.equal(lane.active, 0, 'Harness lane 没有归还');
    assert.equal(lane.queue.length, 0, 'lane 队列还有等待者');
  }
});

test('运行中的任务图在第一个任务开始后就能读到', { timeout: 20_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-graph-live-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 已经清掉 */
    }
  });
  const store = new Store(path.join(dir, 'sessions.json'));
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = false;
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    execute: async () => {
      entered = true;
      await gate;
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '做完了',
        exitCode: 0,
        durationMs: 5,
        error: '',
        truncated: false,
        stdinMode: false,
      };
    },
  });

  const run = await orchestrator.start({
    prompt: '运行中看图',
    harnessIds: ['a'],
    mode: 'lead',
    synthesize: false,
    cwd: dir,
    graph: { tasks: [{ id: 't1', title: '第一步', description: '做一件慢事' }] },
    // 设计节点 n1 对应运行时任务 t1：画布靠它把状态贴回节点。
    nodeMap: { n1: ['t1'] },
  });

  for (let index = 0; index < 400 && !entered; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(entered, true, '任务没有开始执行');

  // 这一步是真实回归：图以前只在收尾时落盘，运行中读到的 graph 是 null，
  // 画布整段运行都显示「未运行」，任务列表也只能看到已完成的 step。
  const live = store.get(run.id);
  assert.equal(live.graph?.tasks?.[0]?.status, 'RUNNING');
  assert.deepEqual(live.graph?.nodeMap?.n1, ['t1']);

  release();
  const done = await waitRun(store, run.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.graph?.tasks?.[0]?.status, 'COMPLETED');
});
