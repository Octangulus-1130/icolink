#!/usr/bin/env node
/**
 * C6-D 合成压力演练（只在临时 ICOLINK_HOME + 临时工作区运行，不消耗模型额度）。
 *
 * 用仓库真实的 createCore / Orchestrator / runner，但把 Harness 指向本地假脚本：
 * - 多会话并行（12 个运行，全局并发 4、同 Harness 并发 2）；
 * - 长输出（超过 stepOutputLimitChars 触发 output-spills 落盘）；
 * - 事件落盘开启（events persist=on，条数/字节有界）；
 * - 跨进程取消通道触发取消挂起步骤（含孙进程），取消后进程树必须清理干净；
 * - 结束后检查无活跃控制器/信号/预算/占位泄漏、无未处理 rejection、事件与溢出文件
 *   大小有界、内存增长在宽松阈值内、重启后历史记录可读。
 */

/* eslint-disable max-lines-per-function, complexity -- 压力演练按场景顺序执行，线性结构便于核对泄漏与进程清理断言。 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const KEEP = process.argv.includes('--keep');
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

function realOf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function norm(target) {
  const value = realOf(target);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function assertTempSafe(candidate, label) {
  const tempRoot = norm(os.tmpdir());
  const value = norm(candidate);
  if (!value.startsWith(`${tempRoot}${path.sep}`)) {
    throw new Error(`${label} 不在临时目录的子目录内：${candidate}`);
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const forbidden = [
    home && path.join(home, '.icolink'),
    home && path.join(home, 'icolink-backups'),
    path.join(os.homedir(), '.icolink'),
    path.join(os.homedir(), 'icolink-backups'),
    'D:\\Apps\\icolink',
  ]
    .filter(Boolean)
    .map((item) => norm(item));
  for (const item of forbidden) {
    if (value === item || value.startsWith(`${item}${path.sep}`)) {
      throw new Error(`${label} 落在禁止的真实目录下：${candidate}`);
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`压力演练断言失败：${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writePrivate(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
}

function dirSize(dir) {
  let total = 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = dirSize(full);
        total += sub.bytes;
        count += sub.files;
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
        count += 1;
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return { bytes: total, files: count };
}

async function waitFor(predicate, timeoutMs, label, interval = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await sleep(interval);
  }
}

async function main() {
  const startedAt = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-stress-drill-'));
  const rootReal = realOf(root);
  assertTempSafe(rootReal, '压力演练根目录');
  const dataDir = path.join(rootReal, 'data');
  const workspace = path.join(rootReal, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  process.env.ICOLINK_HOME = dataDir;
  process.env.CONDUCTOR_HOME = dataDir;
  process.env.ICOLINK_APP_LOG = '0';
  const pidLog = path.join(rootReal, 'harness-pids.log');
  const fakeScript = path.join(rootReal, 'stress-fake-harness.mjs');
  writePrivate(
    fakeScript,
    [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      "if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }",
      "let input = '';",
      'for await (const chunk of process.stdin) input += chunk;',
      `const pidLog = ${JSON.stringify(pidLog)};`,
      'try { fs.appendFileSync(pidLog, `${process.pid}\\n`); } catch {}',
      "if (input.includes('HANG_CANCEL')) {",
      '  const match = /PIDFILE:([^\\n]+)/.exec(input);',
      "  const pidFile = match ? match[1].trim() : '';",
      "  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
      '  if (pidFile) fs.writeFileSync(pidFile, `${process.pid}\\n${child.pid}\\n`);',
      "  console.log('HARNESS_READY');",
      '  await new Promise((resolve) => setTimeout(resolve, 60000));',
      '  process.exit(0);',
      '}',
      "if (input.includes('LONG_OUTPUT')) {",
      "  const chunk = 'L'.repeat(2000) + '\\n';",
      '  for (let i = 0; i < 160; i += 1) {',
      '    process.stdout.write(chunk);',
      '    if (i % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 4));',
      '  }',
      "  process.stdout.write('LONG_DONE\\n');",
      '  process.exit(0);',
      '}',
      'await new Promise((resolve) => setTimeout(resolve, 15));',
      'console.log(`STRESS_OK ${input.length}`);',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify(
      {
        version: 1,
        settings: {
          workspaceRoots: [workspace],
          maxConcurrent: 4,
          defaultHarnessConcurrency: 2,
          harnessConcurrency: { custom_fake: 2 },
          defaultTimeoutMs: 30_000,
          stepOutputLimitChars: 100_000,
          events: { persist: 'on', maxEventsPerRun: 200, maxBytesPerRun: 256 * 1024 },
          locale: 'zh',
          theme: 'system',
        },
        secrets: {},
        custom: [
          {
            id: 'custom_fake',
            name: 'Stress Fake',
            command: process.execPath,
            args: [fakeScript],
            versionArgs: [fakeScript, '--version'],
            promptTransport: 'stdin',
            timeoutMs: 30_000,
          },
        ],
        overrides: {},
      },
      null,
      2,
    ),
    { encoding: 'utf8', mode: 0o600 },
  );

  let unhandled = 0;
  let uncaught = 0;
  const onUnhandled = () => {
    unhandled += 1;
  };
  const onUncaught = () => {
    uncaught += 1;
  };
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUncaught);
  const report = {
    kind: 'icolink-stress-drill',
    temporary: true,
    realUserDataTouched: false,
    startedAt: new Date(startedAt).toISOString(),
    platform: process.platform,
    node: process.version,
  };
  let failed = null;
  try {
    const { createCore } = await import('../src/core.js');
    const { pidAlive } = await import('../src/store.js');
    const { monitorEventLoopDelay } = await import('node:perf_hooks');
    const core = createCore();
    await core.config.listHarnessesAsync().catch(() => {});
    const harness = core.config.findHarness('custom_fake');
    assert(harness && harness.detected !== false, '临时配置里的假 Harness 应可被识别');
    const orchestrator = core.orchestrator;
    const store = core.store;
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();
    const memorySamples = [];
    const sampleMemory = () => {
      const usage = process.memoryUsage();
      memorySamples.push({ rss: usage.rss, heapUsed: usage.heapUsed });
    };
    sampleMemory();
    const sampler = setInterval(sampleMemory, 40);
    sampler.unref();

    const startRun = (prompt, extra = {}) =>
      orchestrator.start({
        prompt,
        harnessIds: ['custom_fake'],
        mode: 'broadcast',
        synthesize: false,
        cwd: workspace,
        timeoutMs: 30_000,
        ...extra,
      });
    const waitRun = (runId, timeoutMs = 30_000) =>
      waitFor(
        () => {
          const run = store.get(runId);
          return run && TERMINAL.has(run.state) ? run : null;
        },
        timeoutMs,
        `运行 ${runId} 结束`,
      );

    // 场景 1：12 个运行并行（含 1 个长输出）。
    const parallelStart = Date.now();
    const prompts = [];
    for (let i = 0; i < 11; i += 1) prompts.push(`并行压力会话 ${i}`);
    prompts.push('LONG_OUTPUT 长输出压力会话');
    const startedRuns = [];
    for (const prompt of prompts) {
      const run = await startRun(prompt);
      startedRuns.push(run);
    }
    const finished = await Promise.all(startedRuns.map((run) => waitRun(run.id, 60_000)));
    assert(finished.length === 12, '应有 12 条运行结束');
    assert(
      finished.every((run) => run.state === 'COMPLETED'),
      `并行运行应全部完成：${JSON.stringify(finished.map((run) => run.state))}`,
    );
    const longRun = finished.find((run) => run.id === startedRuns[11].id);
    const longStep = (longRun.steps || [])[0] || {};
    assert(Number(longStep.outputSpilledChars) > 0, '长输出应触发溢出落盘计数');
    const spillDir = path.join(dataDir, 'output-spills');
    const spillSizes = dirSize(spillDir);
    assert(spillSizes.files >= 1, '应存在长输出溢出文件');
    assert(spillSizes.bytes <= 4 * 1024 * 1024 + 1024 * 1024, '长输出溢出文件应有界');
    assert(
      String(longStep.output || '').length >= 90_000 && String(longStep.output || '').length <= 140_000,
      `展示文本应被软上限截断到约 100k：实际 ${String(longStep.output || '').length}`,
    );
    const spillText = fs.readFileSync(
      path.join(
        spillDir,
        fs.readdirSync(spillDir).find((name) => name.endsWith('.txt')),
      ),
      'utf8',
    );
    assert(spillText.includes('LONG_DONE'), '溢出落盘文件应保留超出展示上限的末尾内容');
    report.parallel = {
      ms: Date.now() - parallelStart,
      runs: finished.length,
      completed: finished.filter((run) => run.state === 'COMPLETED').length,
      longOutputSpilledChars: Number(longStep.outputSpilledChars) || 0,
      spillFiles: spillSizes.files,
      spillBytes: spillSizes.bytes,
    };

    // 场景 2：跨进程取消通道触发取消挂起步骤（含孙进程）。
    const pidFile = path.join(rootReal, 'hang-pids.txt');
    const hangStart = Date.now();
    const hangRun = await startRun(`HANG_CANCEL PIDFILE:${pidFile}`);
    await waitFor(() => fs.existsSync(pidFile), 15_000, '挂起步骤写入 PID 文件');
    const hangPids = fs
      .readFileSync(pidFile, 'utf8')
      .split(/\r?\n/)
      .map((item) => Number(item.trim()))
      .filter((item) => Number.isInteger(item) && item > 0);
    assert(hangPids.length >= 2, `应记录父进程与孙进程 PID：${JSON.stringify(hangPids)}`);
    await waitFor(
      () => {
        const run = store.get(hangRun.id);
        return run && !TERMINAL.has(run.state) && run.state === 'RUNNING';
      },
      10_000,
      '取消前运行进入 RUNNING',
    );
    const requested = orchestrator.cancelChannel.requestCancel({
      runId: hangRun.id,
      ownerPid: process.pid,
    });
    assert(requested.ok === true, `取消通道应接受请求：${requested.reason || ''}`);
    const polled = orchestrator._pollCancelChannel();
    assert(polled.handled.includes(hangRun.id), '取消通道应在持有进程轮询时交付取消');
    const cancelledRun = await waitRun(hangRun.id, 20_000);
    assert(cancelledRun.state === 'CANCELLED', `取消后终态应为 CANCELLED，实际 ${cancelledRun.state}`);
    assert(cancelledRun.cancelled === true, '取消标记应保留');
    await waitFor(() => hangPids.every((pid) => !pidAlive(pid)), 10_000, '取消后父/孙进程全部退出');
    report.cancel = {
      ms: Date.now() - hangStart,
      state: cancelledRun.state,
      pids: hangPids.length,
      allPidsDead: true,
    };

    // 场景 3：再来一轮 12 个突发运行（背靠背）。
    const burstStart = Date.now();
    const burstRuns = [];
    for (let i = 0; i < 12; i += 1) burstRuns.push(await startRun(`突发会话 ${i}`));
    const burstDone = await Promise.all(burstRuns.map((run) => waitRun(run.id, 60_000)));
    assert(
      burstDone.every((run) => run.state === 'COMPLETED'),
      '突发运行应全部完成',
    );
    await sleep(150);
    clearInterval(sampler);
    loopDelay.disable();
    sampleMemory();
    const allRunIds = [...startedRuns.map((run) => run.id), hangRun.id, ...burstRuns.map((run) => run.id)];
    const pidEntries = fs
      .readFileSync(pidLog, 'utf8')
      .split(/\r?\n/)
      .map((item) => Number(item.trim()))
      .filter((item) => Number.isInteger(item) && item > 0);
    await waitFor(
      () => pidEntries.every((pid) => !pidAlive(pid)),
      10_000,
      '全部假 Harness 进程退出（无孤儿）',
    );

    // 事件落盘：文件存在且条数/字节有界。
    const eventsDir = path.join(dataDir, 'runs', 'events');
    let eventFiles = 0;
    let maxEventLines = 0;
    let maxEventBytes = 0;
    for (const runId of allRunIds) {
      const file = path.join(eventsDir, `${runId}.jsonl`);
      if (!fs.existsSync(file)) continue;
      eventFiles += 1;
      const raw = fs.readFileSync(file, 'utf8');
      const bytes = Buffer.byteLength(raw, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      maxEventBytes = Math.max(maxEventBytes, bytes);
      maxEventLines = Math.max(maxEventLines, lines.length);
      assert(lines.length <= 200, `单 run 事件条数应有界，实际 ${lines.length}`);
      assert(bytes <= 256 * 1024 + 4096, `单 run 事件字节应有界，实际 ${bytes}`);
      for (const line of lines) JSON.parse(line);
    }
    assert(eventFiles >= 12, `事件落盘应生成文件，实际 ${eventFiles}`);

    // 无泄漏检查：活跃集合/控制器/信号/预算/知识/队列/占位。
    const queue = orchestrator.queueStats();
    assert(orchestrator.activeRunIds.size === 0, 'activeRunIds 应清空');
    assert(orchestrator.controllers.size === 0, 'controllers 应清空');
    assert(orchestrator.runSignals.size === 0, 'runSignals 应清空');
    assert(orchestrator.budgets.size === 0, 'budgets 应清空');
    assert(orchestrator.stepRerunning.size === 0, 'stepRerunning 应清空');
    assert(orchestrator.stepRerunClaims.size === 0, 'stepRerunClaims 应清空');
    assert(orchestrator.knowledge.size <= 20, 'knowledge 映射应有界');
    assert(queue.global.active === 0 && queue.global.waiting === 0, '全局并发队列应空闲');
    assert(unhandled === 0, `不应有未处理 rejection：${unhandled}`);
    assert(uncaught === 0, `不应有未捕获异常：${uncaught}`);

    // 日志与体积有界。
    const sessionsSize = fs.statSync(path.join(dataDir, 'sessions.json')).size;
    const auditSizes = dirSize(path.join(dataDir, 'audit'));
    const runsSizes = dirSize(path.join(dataDir, 'runs'));
    assert(sessionsSize <= 2 * 1024 * 1024, 'sessions.json 索引应保持有界');
    assert(auditSizes.bytes <= 32 * 1024 * 1024, '审计目录应有界');
    assert(runsSizes.bytes <= 64 * 1024 * 1024, 'runs 目录应有界');
    const appLog = path.join(dataDir, 'logs', 'app.log');
    const appLogBytes = fs.existsSync(appLog) ? fs.statSync(appLog).size : 0;
    assert(appLogBytes <= 1024 * 1024, '应用日志单文件应 <= 1 MB');

    // 内存与事件循环延迟（宽松阈值，避免 CI 抖动误报；数值如实记录）。
    const rssValues = memorySamples.map((item) => item.rss);
    const heapValues = memorySamples.map((item) => item.heapUsed);
    const rssPeak = Math.max(...rssValues);
    const heapPeak = Math.max(...heapValues);
    const rssGrowth = rssPeak - rssValues[0];
    assert(rssGrowth < 400 * 1024 * 1024, `RSS 峰值增长过大：${Math.round(rssGrowth / 1024 / 1024)} MB`);
    const loopMaxMs = Number(loopDelay.max) / 1e6;

    // 等价重启：重新加载 Store 能读回全部运行与终态。
    const { Store } = await import('../src/store.js');
    const reloaded = new Store(path.join(dataDir, 'sessions.json'));
    const reloadedRuns = reloaded.historyRuns({ limit: 100 }).runs || [];
    assert(reloadedRuns.length >= allRunIds.length, '重启后应能读回全部运行记录');
    for (const runId of allRunIds) {
      const restored = reloadedRuns.find((item) => item.id === runId);
      assert(restored && TERMINAL.has(restored.state), `重启后 ${runId} 应保留终态`);
    }
    const doctorRun = spawnSync(
      process.execPath,
      [path.join(ROOT, 'bin', 'icolink.js'), 'doctor', '--json'],
      {
        cwd: ROOT,
        env: { ...process.env, ICOLINK_HOME: dataDir, CONDUCTOR_HOME: dataDir },
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      },
    );
    let doctorPass = false;
    try {
      const parsed = JSON.parse(doctorRun.stdout);
      doctorPass = parsed.ok === true && !(parsed.checks || []).some((item) => item.level === 'fail');
      report.doctor = {
        ok: parsed.ok === true,
        checks: (parsed.checks || []).length,
        failures: (parsed.checks || []).filter((item) => item.level === 'fail').length,
      };
    } catch {
      report.doctor = { ok: false, parseError: (doctorRun.stderr || '').slice(0, 120) };
    }
    assert(doctorPass, '压力演练后的临时数据应通过 doctor（无 fail 项）');

    report.burst = {
      ms: Date.now() - burstStart,
      runs: burstDone.length,
      completed: burstDone.filter((run) => run.state === 'COMPLETED').length,
    };
    report.events = {
      files: eventFiles,
      maxLines: maxEventLines,
      maxBytes: maxEventBytes,
    };
    report.processes = { recorded: pidEntries.length, orphans: 0 };
    report.leaks = {
      activeRunIds: orchestrator.activeRunIds.size,
      controllers: orchestrator.controllers.size,
      runSignals: orchestrator.runSignals.size,
      budgets: orchestrator.budgets.size,
      stepReruns: orchestrator.stepRerunning.size,
      stepRerunClaims: orchestrator.stepRerunClaims.size,
      unhandled,
      uncaught,
    };
    report.sizes = {
      sessionsJsonBytes: sessionsSize,
      auditBytes: auditSizes.bytes,
      runsBytes: runsSizes.bytes,
      appLogBytes,
      spillBytes: spillSizes.bytes,
    };
    report.memory = {
      samples: memorySamples.length,
      rssStartMb: Math.round(rssValues[0] / 1024 / 1024),
      rssPeakMb: Math.round(rssPeak / 1024 / 1024),
      heapPeakMb: Math.round(heapPeak / 1024 / 1024),
      rssGrowthMb: Math.round(rssGrowth / 1024 / 1024),
    };
    report.eventLoopDelayMaxMs = Number.isFinite(loopMaxMs) ? Math.round(loopMaxMs * 10) / 10 : null;
    report.reload = { runsReadable: reloadedRuns.length };
    report.durationMs = Date.now() - startedAt;
    report.ok = true;
  } catch (error) {
    failed = error;
    report.ok = false;
    report.error = String(error?.message || error);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    process.off('uncaughtException', onUncaught);
    if (KEEP) {
      report.keptAt = rootReal;
    } else {
      try {
        assertTempSafe(rootReal, '清理根目录');
        fs.rmSync(rootReal, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        report.cleanupWarning = '临时目录未能完全清理，请按 keptAt 手工检查';
        report.keptAt = rootReal;
      }
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`压力演练脚本异常：${error?.message || error}`);
  process.exitCode = 1;
});
