/* `buildChildEnv` 是纯函数，但它是「子进程能看见什么」的唯一出口。
 *
 * 这里盯三件事：白名单之外不继承、点名透传才带、令牌删干净（含大小写变体）。
 * 每一条都是「漏了不会报错、只会在某天被发现」的类型。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildChildEnv,
  createByteBudget,
  dshProviderFrom,
  executeHarness,
  OUTPUT_LIMITS,
  providerOverlay,
} from '../src/runner.js';

function withEnv(patch, run) {
  const before = new Map();
  for (const key of Object.keys(patch)) {
    before.set(key, process.env[key]);
    process.env[key] = patch[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('白名单之外的环境变量不继承：随手 export 的东西不该流进每个 CLI', () => {
  withEnv({ ICOLINK_TEST_UNLISTED: 'leak' }, () => {
    const env = buildChildEnv({});
    assert.equal(env.ICOLINK_TEST_UNLISTED, undefined);
  });
});

test('点名透传才带过去', () => {
  withEnv({ ICOLINK_TEST_PASS: 'ok' }, () => {
    assert.equal(buildChildEnv({ passthrough: ['ICOLINK_TEST_PASS'] }).ICOLINK_TEST_PASS, 'ok');
    assert.equal(buildChildEnv({}).ICOLINK_TEST_PASS, undefined);
  });
});

test('NODE_OPTIONS / NODE_PATH 即使被点名也不透传', () => {
  withEnv({ NODE_OPTIONS: '--require ./evil.js', NODE_PATH: 'C:\\evil' }, () => {
    const env = buildChildEnv({ passthrough: ['NODE_OPTIONS', 'NODE_PATH'] });
    assert.equal(env.NODE_OPTIONS, undefined, '这句等于「每次 spawn 都执行一段代码」');
    assert.equal(env.NODE_PATH, undefined);
  });
});

test('令牌按大小写不敏感删除：Icolink_Token 这种写法也得消失', () => {
  withEnv({ Icolink_Token: 'secret-value' }, () => {
    const env = buildChildEnv({ passthrough: ['Icolink_Token'] });
    assert.equal(env.Icolink_Token, undefined);
  });
});

test('harness 预设 env 与本次注入覆盖同名系统变量', () => {
  withEnv({ ICOLINK_TEST_BASE: 'system' }, () => {
    const env = buildChildEnv({
      passthrough: ['ICOLINK_TEST_BASE'],
      harness: { env: { ICOLINK_TEST_BASE: 'preset' } },
      extraEnv: { ICOLINK_TEST_BASE: 'bridge' },
    });
    assert.equal(env.ICOLINK_TEST_BASE, 'bridge', '越靠后优先级越高');
  });
});

test('不传染 Electron 的 node 模式', () => {
  withEnv({ ELECTRON_RUN_AS_NODE: '1' }, () => {
    const env = buildChildEnv({ passthrough: ['ELECTRON_RUN_AS_NODE'] });
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  });
});

test('SEC-012：原始输出预算按流和总量分别计费', () => {
  // 单流维度：合计还很宽，但一条流自己超了。
  const perStream = createByteBudget({ streamLimit: 100, totalLimit: 1000 });
  assert.equal(perStream.add('out', 60), true);
  assert.equal(perStream.add('out', 50), false, '单流 110 > 100 应当拒绝');

  // 合计维度：两条流各自都没超，加起来超了。
  const perTotal = createByteBudget({ streamLimit: 1000, totalLimit: 100 });
  assert.equal(perTotal.add('out', 60), true);
  assert.equal(perTotal.add('err', 50), false, '合计 110 > 100 应当拒绝');

  // 0 字节的心跳块不该被算成越界。
  assert.equal(perTotal.add('out', 0), true);
});

test('SEC-012：默认预算是原始 8 MB、脱敏后 2 MB', () => {
  assert.equal(OUTPUT_LIMITS.chars, 2_000_000);
  assert.equal(OUTPUT_LIMITS.rawTotalBytes, 8 * 1024 * 1024);
  const budget = createByteBudget();
  assert.equal(budget.add('out', OUTPUT_LIMITS.rawTotalBytes), true, '刚好到上限仍算通过');
  assert.equal(budget.add('out', 1), false, '再多一个字节就拒绝');
});

test('SEC-012：原始输出超过预算时终止子进程，不进入脱敏器', { timeout: 60_000 }, async () => {
  // 私钥块之后的正文会被脱敏器整段丢弃，所以脱敏后的 2 MB 字符上限永远
  // 不会触发——这正是报告里的绕过路径：只有「脱敏前的字节预算」能拦住它。
  const script = [
    'process.stdout.write("-----BEGIN PRIVATE KEY-----\\n");',
    'process.stdout.write("A".repeat(9 * 1024 * 1024));',
  ].join('');
  const harness = {
    id: 'test-node',
    name: 'Test Node',
    monogram: 'TN',
    command: process.execPath,
    args: ['-e', script],
    promptMode: 'stdin',
    streamFormat: 'plain',
    timeoutMs: 20_000,
  };

  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });

  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'output_limit_raw');
  assert.match(result.error, /OUTPUT_LIMIT_EXCEEDED/);
  assert.match(result.error, /原始输出/);
  assert.equal(result.truncated, true);
  assert.ok(result.output.length < 256, `私钥正文不该进入 output，实际 ${result.output.length} 字`);
  assert.doesNotMatch(result.output, /AAAA/);
});

/* S-103：子进程生命周期。
 *
 * 这一组盯「进程结束之后到底发生了什么」：退出原因能不能结构化判断、
 * 清理会不会执行两遍、杀不掉时会不会把整个编排层一起拖死。
 */

function lifecycleHarness(script, patch = {}) {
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

function cleanupQuiet(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* 回归时子进程可能还占着目录：清理失败不该掩盖断言失败 */
  }
}

function runLifecycle(script, patch = {}, extra = {}) {
  return executeHarness({
    harness: lifecycleHarness(script, patch),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    ...extra,
  });
}

test('N15 spawn 前复核工作目录：授权失效时拒绝启动', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-cwd-guard-'));
  const marker = path.join(dir, 'started.txt');
  try {
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`;
    const result = await executeHarness({
      harness: lifecycleHarness(script),
      prompt: 'hi',
      cwd: dir,
      envPassthrough: [],
      // 模拟：授权之后目录被换成指向工作区外的链接。
      cwdGuard: () => {
        throw new Error('该目录不在允许的工作目录范围内');
      },
    });
    assert.equal(result.state, 'FAILED');
    assert.equal(result.reason, 'cwd_changed');
    assert.match(result.error, /工作目录授权已失效/);
    assert.equal(existsSync(marker), false, '复核失败时不能启动子进程');
  } finally {
    cleanupQuiet(dir);
  }
});

test('R04 工作目录复核只做一次，而且排在沙箱/资源上限结算之后', async () => {
  let calls = 0;
  const ok = await runLifecycle(
    'process.stdout.write("ok\\n")',
    {},
    {
      cwdGuard: () => {
        calls += 1;
      },
    },
  );
  assert.equal(ok.state, 'COMPLETED');
  assert.equal(calls, 1, '复核只能有一次：重复检查会让人以为有两道防线');

  let sandboxCalls = 0;
  const sandboxOff = await runLifecycle(
    'process.stdout.write("never\\n")',
    {},
    {
      cwdGuard: () => {
        sandboxCalls += 1;
      },
      // 要求沙箱但本机没有：结论在复核之前结算，所以复核根本不该被调用。
      sandbox: { policy: { ok: false, reason: '这台机器没有可用的沙箱' } },
    },
  );
  assert.equal(sandboxOff.reason, 'sandbox_unavailable');
  assert.equal(sandboxCalls, 0, '沙箱不可用时不该先做目录复核');

  let limitCalls = 0;
  const limitOff = await runLifecycle(
    'process.stdout.write("never\\n")',
    {},
    {
      cwdGuard: () => {
        limitCalls += 1;
      },
      limitsPolicy: { ok: false, reason: '本机没有可用的资源上限后端' },
    },
  );
  assert.equal(limitOff.reason, 'resource_limits_unavailable');
  assert.equal(limitCalls, 0, '资源上限不可用时不该先做目录复核');
});

test('R04 目录被换成指向工作区外的链接时，复核拦在 spawn 之前', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-cwd-swap-'));
  const work = path.join(root, 'work');
  const outside = path.join(root, 'outside');
  mkdirSync(work);
  mkdirSync(outside);
  const marker = path.join(outside, 'started.txt');
  try {
    // 授权时那是 work；执行前它被换成指向 outside 的链接。
    rmSync(work, { recursive: true, force: true });
    symlinkSync(outside, work, 'junction');

    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`;
    const result = await executeHarness({
      harness: lifecycleHarness(script),
      prompt: 'hi',
      cwd: work,
      envPassthrough: [],
      // orchestrator 的 #assertRunCwd 就是这条判断：realpath 必须等于授权时的路径。
      cwdGuard: () => {
        if (realpathSync(work) !== work) throw new Error('该目录不在允许的工作目录范围内');
      },
    });

    assert.equal(result.state, 'FAILED');
    assert.equal(result.reason, 'cwd_changed');
    assert.equal(existsSync(marker), false, '换过链接之后不能启动子进程');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('N17 跨 chunk 的 UTF-8 汉字不会被拆成替换字符', async () => {
  const script = [
    'const b = Buffer.from("中文测试", "utf8");',
    'process.stdout.write(b.subarray(0, 2));',
    'setTimeout(() => process.stdout.write(b.subarray(2)), 20);',
  ].join('');
  const result = await runLifecycle(script);
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output.trim(), '中文测试');
  assert.doesNotMatch(result.output, /\uFFFD/, '不能出现解码替换字符');
});

test('S-103 正常退出：reason 是 ok', async () => {
  const result = await runLifecycle('process.stdout.write("done\\n")');
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.reason, 'ok');
  assert.equal(result.exitCode, 0);
});

test('S-103 非零退出：reason 是 exit_code 而不是靠 error 文案猜', async () => {
  const result = await runLifecycle('process.exit(3)');
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'exit_code');
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /退出码 3/);
});

test('S-103 error 与 close 先后到达时只收敛一次，文案不被改写成「进程错误」', async () => {
  const result = await executeHarness({
    harness: lifecycleHarness('', {
      command: 'icolink-command-that-does-not-exist',
      args: [],
    }),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.reason, 'command_not_found');
  assert.match(result.error, /找不到命令/);
  // close 紧跟 error 到达。若它没有被 settled 挡住，文案会被覆盖成
  // 「进程错误」或「进程退出码 null」——这正是「重复触发状态完成逻辑」。
  assert.doesNotMatch(result.error, /进程错误|退出码/);
});

test('S-103 取消：reason 是 cancelled，不会被写成超时', async () => {
  const controller = new AbortController();
  const pending = runLifecycle(
    'setTimeout(() => {}, 60000)',
    {},
    {
      signal: controller.signal,
      timeoutMs: 20_000,
    },
  );
  setTimeout(() => controller.abort(), 120);
  const result = await pending;
  assert.equal(result.state, 'CANCELLED');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.error, '已取消');
});

/* ── T04：启动之前就被取消 ─────────────────────────────────
 *
 * 已经 abort 的 signal 不会因为新注册监听器而补发事件。原来 executeHarness
 * 只挂监听器、不查状态，于是「上游先取消、这一步后启动」会一路走到 spawn：
 * 子进程真的被拉起来，还占着 Harness lane 与全局槽位，直到超时或被杀。
 */

test('T04 预取消的 signal：返回 CANCELLED，子进程一次都不启动', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-preabort-'));
  const marker = path.join(dir, 'started.txt');
  let sandboxCalls = 0;
  let limitCalls = 0;
  let guardCalls = 0;
  try {
    const controller = new AbortController();
    controller.abort();

    const result = await executeHarness({
      harness: lifecycleHarness(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`),
      prompt: 'hi',
      cwd: dir,
      envPassthrough: [],
      signal: controller.signal,
      // 要求沙箱与资源上限：预取消时这两步都不该被构造。
      sandbox: { policy: { mode: 'enforced', mechanism: 'bwrap', ok: true } },
      sandboxBuild: () => {
        sandboxCalls += 1;
        return { command: 'bwrap', args: [], mechanism: 'bwrap', writableRoots: [] };
      },
      limitsPolicy: { mode: 'enforced', backend: 'systemd-run', limits: { memoryMb: 256 } },
      limitsBuild: () => {
        limitCalls += 1;
        return { command: 'systemd-run', args: [] };
      },
      cwdGuard: () => {
        guardCalls += 1;
      },
    });

    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.reason, 'cancelled');
    assert.equal(result.error, '已取消');
    assert.equal(result.exitCode, null);
    assert.equal(existsSync(marker), false, '预取消不能启动子进程');
    assert.equal(sandboxCalls, 0, '预取消不该构造沙箱启动参数');
    assert.equal(limitCalls, 0, '预取消不该包装资源上限');
    assert.equal(guardCalls, 0, '预取消不该再做目录复核');
    assert.ok(result.durationMs < 1000, `预取消应立即返回，实际 ${result.durationMs}ms`);
  } finally {
    cleanupQuiet(dir);
  }
});

test('T04 沙箱构造阶段被取消：不 spawn，取消不被「沙箱不可用」覆盖', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-abort-sandbox-'));
  const marker = path.join(dir, 'started.txt');
  try {
    const controller = new AbortController();
    const result = await executeHarness({
      harness: lifecycleHarness(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`),
      prompt: 'hi',
      cwd: dir,
      envPassthrough: [],
      signal: controller.signal,
      sandbox: { policy: { mode: 'enforced', mechanism: 'bwrap', ok: true } },
      // 边构造边取消，构造本身也失败：取消已经收敛，后来的失败不能覆盖它。
      sandboxBuild: () => {
        controller.abort();
        return null;
      },
    });
    assert.equal(result.state, 'CANCELLED', '取消优先于沙箱不可用');
    assert.equal(result.reason, 'cancelled');
    assert.equal(existsSync(marker), false, '构造阶段取消后不能再 spawn');
  } finally {
    cleanupQuiet(dir);
  }
});

test('T04 资源上限包装阶段被取消：不 spawn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-abort-limits-'));
  const marker = path.join(dir, 'started.txt');
  try {
    const controller = new AbortController();
    const result = await executeHarness({
      harness: lifecycleHarness(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`),
      prompt: 'hi',
      cwd: dir,
      envPassthrough: [],
      signal: controller.signal,
      limitsPolicy: { mode: 'enforced', backend: 'systemd-run', limits: { memoryMb: 256 } },
      limitsBuild: () => {
        controller.abort();
        return null;
      },
    });
    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.reason, 'cancelled');
    assert.equal(existsSync(marker), false, '包装阶段取消后不能再 spawn');
  } finally {
    cleanupQuiet(dir);
  }
});

test('T04 目录复核里被取消（复核本身通过）：仍然不 spawn', async () => {
  // 关键差别：前面的构造步骤是「先 abort、再返回 null」，那种情况本来就会
  // 提前 return。这里回调**成功返回**，代码会继续往下走——如果 spawn 之前
  // 不再看一眼 signal，子进程照样会被拉起来，而 Promise 早已以 CANCELLED
  // 收敛，没人再管这个进程。
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-abort-guard-'));
  const marker = path.join(dir, 'started.txt');
  try {
    const controller = new AbortController();
    const result = await executeHarness({
      harness: lifecycleHarness(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`),
      prompt: 'hi',
      cwd: dir,
      envPassthrough: [],
      signal: controller.signal,
      cwdGuard: () => {
        controller.abort();
      },
    });
    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.reason, 'cancelled');
    assert.equal(existsSync(marker), false, '取消之后绝不能再 spawn');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T04 运行中重复取消：只终止一次、只收尾一次', async () => {
  const controller = new AbortController();
  let kills = 0;
  const pending = runLifecycle(
    'setTimeout(() => {}, 60000)',
    {},
    {
      signal: controller.signal,
      timeoutMs: 20_000,
      // 数「终止」被发起几次：重复收尾会让 killTree 跑两遍，真实环境里
      // 第二遍是在同一棵已经被收掉的进程树上再 taskkill 一次。
      killTreeImpl: (child) => {
        kills += 1;
        try {
          child.kill('SIGKILL');
        } catch {
          /* 已经退出 */
        }
      },
    },
  );
  setTimeout(() => controller.abort(), 120);
  setTimeout(() => controller.abort(), 260);
  const result = await pending;
  assert.equal(result.state, 'CANCELLED');
  assert.equal(result.reason, 'cancelled');
  assert.equal(kills, 1, `终止只能发起一次，实际 ${kills} 次`);
});

test('S-103 超时：reason 是 timeout_idle，且不留孤立子进程', async () => {
  const result = await runLifecycle(
    'console.log("PID=" + process.pid); setTimeout(() => {}, 60000);',
    {},
    { timeoutMs: 1 },
  );
  assert.equal(result.state, 'TIMED_OUT', '超时必须是独立状态，不能和普通失败混在一起');
  assert.equal(result.reason, 'timeout_idle');
  const pid = Number((result.output.match(/PID=(\d+)/) || [])[1]);
  assert.ok(pid > 0, '子进程没有报出自己的 pid');
  let alive = true;
  try {
    // signal 0 只做存在性检查，不发信号。
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, `超时收尾后 pid ${pid} 仍然存活`);
});

test('T02 超时兜底期间用户取消：终态按取消算，不留下超时', { timeout: 40_000 }, async () => {
  const controller = new AbortController();
  let captured = null;
  let abortArmed = false;
  const pending = runLifecycle(
    'console.log("PID=" + process.pid); setTimeout(() => {}, 60000);',
    {},
    {
      signal: controller.signal,
      // 空闲上限最小 5 秒（见 runner 的 idleLimitMs）：这里要走「超时先触发、
      // 取消后到」的先后顺序，只能等这 5 秒。
      timeoutMs: 1,
      killGraceMs: 2_000,
      // 杀不掉：close 永远不会来，收尾只能靠宽限计时器。
      // 在超时终止真正发起之后再于宽限期内取消（不再用固定的 5.4 秒计时与
      // 空闲计时器赛跑：满负载时 spawn 抖动一点就会让取消先到，导致偶发翻车）。
      killTreeImpl: (child) => {
        captured = child;
        if (!abortArmed) {
          abortArmed = true;
          setTimeout(() => controller.abort(), 50);
        }
      },
    },
  );
  const result = await pending;
  const pid = Number((result.output.match(/PID=(\d+)/) || [])[1]);
  try {
    assert.equal(result.state, 'CANCELLED', '取消晚于超时也要按取消结算');
    assert.equal(result.reason, 'cancelled');
    assert.match(result.error, /随后用户取消/, '两个原因都要留在文案里，别只报一个');
  } finally {
    try {
      captured?.kill('SIGKILL');
    } catch {
      /* 已经退出 */
    }
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已经退出 */
      }
    }
  }
});

test('S-103 收尾只执行一次：无换行的最后一行不会重复进 output', async () => {
  const result = await runLifecycle('process.stdout.write("tail-without-newline")');
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, 'tail-without-newline');
});

/* ── T07：取消之后不留存活进程 ─────────────────────────── */

/**
 * 取消路径最终走 `killTree`：Windows 是 `taskkill /T`，POSIX 是杀进程组。
 * 只断言 state 等于 CANCELLED 是不够的——它只证明 Promise 收尾了，不证明进程没了。
 * 这里让子进程再派生一个孙进程，把两个 pid 写到文件里，取消后逐个查存在性。
 */
async function waitForFile(file, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(file)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForDeath(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('T07 运行中取消：子进程与它派生的孙进程都不留存活', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-cancel-tree-'));
  const pidFile = path.join(dir, 'pids.json');
  const script = [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, gpid: grand.pid }));`,
    'setTimeout(() => {}, 60000);',
  ].join(' ');
  try {
    const controller = new AbortController();
    const pending = runLifecycle(script, {}, { signal: controller.signal, timeoutMs: 30_000 });
    assert.equal(await waitForFile(pidFile), true, '子进程没有按时报出 pid');
    const { pid, gpid } = JSON.parse(readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0 && gpid > 0);

    controller.abort();
    const result = await pending;
    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.reason, 'cancelled');

    assert.equal(await waitForDeath(pid), true, `取消后子进程 ${pid} 仍存活`);
    assert.equal(await waitForDeath(gpid), true, `取消后孙进程 ${gpid} 仍存活，进程树没有收干净`);
  } finally {
    cleanupQuiet(dir);
  }
});

test(
  'S-103 参数不安全时收敛成 invalid_invocation，而不是抛异常',
  { skip: process.platform !== 'win32' ? '该分支只在 cmd.exe 包装路径上触发' : false },
  async () => {
    const result = await executeHarness({
      // .cmd 走 cmd.exe 包装，参数里出现换行无法安全转义，buildInvocation 会抛。
      harness: lifecycleHarness('', { command: 'C:\\definitely\\missing.cmd', args: ['bad\narg'] }),
      prompt: 'hi',
      cwd: process.cwd(),
      envPassthrough: [],
    });
    assert.equal(result.state, 'FAILED');
    assert.equal(result.reason, 'invalid_invocation');
    assert.match(result.error, /调用参数不合法/);
  },
);

/* ── dsh 的 provider 选择（GUI 用 westlake、icolink 用 deepseek-official 的回归）── */

function patchFile(lines) {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-provider-'));
  const file = path.join(dir, 'cordis.patch.yml');
  writeFileSync(file, lines.join(String.fromCharCode(10)), 'utf8');
  return { dir, file };
}

test('dsh provider：profile 只有一个 provider 时就用它，不落回 deepseek-official', (t) => {
  const { dir, file } = patchFile([
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      westlake:',
    '        apiKeyEnv: WESTLAKE_API_KEY',
    '        models:',
    '        - id: deepseek-flash',
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'westlake');
});

test('dsh provider：多个 provider 时选声明了该模型的那个', (t) => {
  const { dir, file } = patchFile([
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      official:',
    '        models:',
    '        - id: other-model',
    '      westlake:',
    '        models:',
    '        - id: deepseek-flash',
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'westlake');
});

test('dsh provider：profile 自己点名了 agent-default-model 就以它为准', (t) => {
  const { dir, file } = patchFile([
    '- id: agent-default-model',
    '  config:',
    '    provider: "westlake"',
    '    model: "deepseek-flash"',
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'westlake');
});

test('dsh provider：读不到 profile 时才回落', () => {
  const spec = {
    providerFrom: {
      file: 'C:/definitely-not-here.yml',
      id: 'agent-default-model',
      fallback: 'deepseek-official',
    },
  };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'deepseek-official');
});

test('dsh 接口地址：写进选中的 provider，而不是只改环境变量', (t) => {
  const { dir, file } = patchFile([
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      westlake:',
    '        apiKeyEnv: WESTLAKE_API_KEY',
    '        api: openai-completions',
    '        baseURL: https://old.example/v1',
    '        models:',
    '        - id: deepseek-flash',
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  const overlay = providerOverlay(spec, 'westlake', 'https://new.example/v1');
  assert.match(overlay, /id: llm-pi-ai/);
  assert.match(overlay, /westlake:/);
  assert.ok(overlay.includes('baseURL: "https://new.example/v1"'), '地址要写进 provider');
  assert.ok(!overlay.includes('old.example'), '旧地址必须被替换掉');
  assert.ok(overlay.includes('- id: deepseek-flash'), 'models 要整块保留，否则插件不激活');
});

test('dsh 接口地址：profile 没有 providers 段时不凭空造配置', (t) => {
  const { dir, file } = patchFile(['- id: agent-default-model', '  config:', '    provider: "westlake"']);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(providerOverlay(spec, 'westlake', 'https://new.example/v1'), '');
});

test('dsh 接口地址：provider 不在 profile 里时返回空串', (t) => {
  const { dir, file } = patchFile([
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      other:',
    '        apiKeyEnv: OTHER_KEY',
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(providerOverlay(spec, 'westlake', 'https://new.example/v1'), '');
});
