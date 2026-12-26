#!/usr/bin/env node
/**
 * C6-E 沙箱/资源限制真机边界最小非破坏核对（默认针对当前机器；本批在 Windows 执行）。
 *
 * 只在临时 ICOLINK_HOME 下做：探测本机沙箱/资源限额能力，验证 Windows 上没有可用系统级
 * 机制时 `required` 沙箱与非 0 资源上限都会拒绝启动且不裸跑假 Harness；`prefer` 如实
 * 记录未隔离原因；`off` 运行记录的沙箱结论是 off/未强制；推荐安全基线在无资源后端平台
 * 保持资源上限为 0。需要管理员/改用户环境的真机项（Job Object、AppContainer、Linux
 * systemd/bwrap、macOS sandbox-exec）不在本脚本范围，如实列为未验证。
 */

/* eslint-disable max-lines-per-function, complexity -- 边界核对按场景顺序执行，线性结构便于核对拒绝路径。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

function assertTempSafe(candidate) {
  const tempRoot = norm(os.tmpdir());
  const value = norm(candidate);
  if (!value.startsWith(`${tempRoot}${path.sep}`)) {
    throw new Error(`路径不在临时目录的子目录内：${candidate}`);
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  for (const item of [
    home && path.join(home, '.icolink'),
    home && path.join(home, 'icolink-backups'),
    path.join(os.homedir(), '.icolink'),
    'D:\\Apps\\icolink',
  ]
    .filter(Boolean)
    .map(norm)) {
    if (value === item || value.startsWith(`${item}${path.sep}`)) {
      throw new Error(`禁止访问真实目录：${candidate}`);
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`边界核对断言失败：${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

async function main() {
  const startedAt = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-boundaries-drill-'));
  const rootReal = realOf(root);
  assertTempSafe(rootReal);
  const homeDir = path.join(rootReal, 'home');
  const workspace = path.join(rootReal, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  process.env.ICOLINK_HOME = homeDir;
  process.env.CONDUCTOR_HOME = homeDir;
  let failed = null;
  const report = {
    kind: 'icolink-boundaries-drill',
    temporary: true,
    realUserDataTouched: false,
    startedAt: new Date(startedAt).toISOString(),
    platform: process.platform,
    node: process.version,
    notVerified: [
      'Windows Job Object / AppContainer（需要 Win32 API 或管理员/改用户环境，本项目不引入原生依赖）',
      'Linux bwrap / systemd-run 资源限额真机',
      'macOS sandbox-exec 与 Developer ID 真机',
    ],
  };
  try {
    const { probeSandbox } = await import('../src/sandbox/probe.js');
    const { resolveSandboxPolicy } = await import('../src/sandbox/policy.js');
    const { resolveLimitsPolicy } = await import('../src/sandbox/limits.js');
    const { applyBaseline, RECOMMENDED_RESOURCE_LIMITS } = await import('../src/safety-baseline.js');
    const { createCore } = await import('../src/core.js');
    const probe = probeSandbox();
    report.probe = {
      platform: probe.platform,
      best: probe.best,
      levels: probe.levels,
      note: probe.note,
      mechanisms: probe.mechanisms.map((item) => ({
        id: item.id,
        available: item.available,
        buildable: item.buildable,
        trusted: item.trusted,
      })),
    };
    const requiredPolicy = resolveSandboxPolicy({
      requested: { mode: 'required', allowNetwork: false },
      probe,
    });
    const preferPolicy = resolveSandboxPolicy({
      requested: { mode: 'prefer', allowNetwork: true },
      probe,
    });
    const limitsPolicy = resolveLimitsPolicy({
      requested: { memoryMb: 64, tasks: 16, cpuPercent: 25 },
    });
    const baseline = applyBaseline(
      {
        sandbox: { mode: 'off', allowNetwork: true },
        resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
        allowFullAccess: true,
        budget: { policy: 'stop', limits: {} },
      },
      { limitsSupported: false, now: '2026-12-26T00:00:00.000Z' },
    );
    report.policies = {
      required: { ok: requiredPolicy.ok, mode: requiredPolicy.mode, reason: requiredPolicy.reason },
      prefer: { ok: preferPolicy.ok, mode: preferPolicy.mode, reason: preferPolicy.reason },
      limits: { ok: limitsPolicy.ok, mode: limitsPolicy.mode, reason: limitsPolicy.reason },
      baselineResourceLimits: baseline.patch?.resourceLimits || null,
      baselineSandbox: baseline.patch?.sandbox || null,
    };
    assert(
      (baseline.patch?.resourceLimits?.memoryMb || 0) === 0 &&
        (baseline.patch?.resourceLimits?.tasks || 0) === 0 &&
        (baseline.patch?.resourceLimits?.cpuPercent || 0) === 0,
      '推荐安全基线在无资源后端平台必须保持资源上限为 0',
    );
    assert(baseline.patch?.sandbox?.mode === 'prefer', '推荐安全基线应使用 prefer 沙箱模式');
    assert(RECOMMENDED_RESOURCE_LIMITS.memoryMb > 0, '推荐资源上限常量应如实给出非 0 建议值');
    if (process.platform === 'win32') {
      assert(probe.best === '', 'Windows 上不应宣称存在可用的系统级沙箱机制');
      assert(requiredPolicy.ok === false, 'Windows 上 required 沙箱必须被拒绝');
      assert(preferPolicy.ok === true && preferPolicy.mode === 'off', 'prefer 在无机制时应如实退回未隔离');
      assert(limitsPolicy.ok === false, 'Windows 上非 0 资源上限必须被拒绝');
    }

    const marker = path.join(rootReal, 'harness-executed.txt');
    const fakeScript = path.join(rootReal, 'boundary-fake.mjs');
    fs.writeFileSync(
      fakeScript,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }",
        "let input = ''; for await (const chunk of process.stdin) input += chunk;",
        `fs.writeFileSync(${JSON.stringify(marker)}, 'executed');`,
        "console.log('BOUNDARY_OK ' + input.length);",
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o600 },
    );

    const scenario = async (name, settingsPatch, runIt) => {
      const dir = path.join(rootReal, name);
      const ws = path.join(dir, 'ws');
      fs.mkdirSync(ws, { recursive: true, mode: 0o700 });
      const configFile = path.join(dir, 'config.json');
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          version: 1,
          settings: {
            workspaceRoots: [ws],
            maxConcurrent: 2,
            defaultHarnessConcurrency: 1,
            defaultTimeoutMs: 15_000,
            ...settingsPatch,
          },
          secrets: {},
          custom: [
            {
              id: 'custom_fake',
              name: 'Boundary Fake',
              command: process.execPath,
              args: [fakeScript],
              versionArgs: [fakeScript, '--version'],
              promptTransport: 'stdin',
              timeoutMs: 15_000,
            },
          ],
          overrides: {},
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const core = createCore({
        configFile,
        sessionsFile: path.join(dir, 'sessions.json'),
        boardRoot: path.join(dir, 'board'),
        capabilitiesFile: path.join(dir, 'capabilities.json'),
      });
      await core.config.listHarnessesAsync().catch(() => {});
      try {
        return await runIt(core, ws);
      } finally {
        try {
          core.orchestrator.cancelPoller?.stop?.({ dispose: true });
        } catch {
          /* 清理失败不影响结论 */
        }
      }
    };

    // 场景 1/2：Windows 上 required 沙箱与非 0 资源上限都拒绝启动且不裸跑假 Harness。
    if (process.platform === 'win32') {
      fs.rmSync(marker, { force: true });
      const noSandbox = await scenario(
        'required-sandbox',
        {
          sandbox: { mode: 'required', allowNetwork: false },
          resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
        },
        async (core, ws) => {
          try {
            await core.orchestrator.start({
              prompt: 'boundary required',
              harnessIds: ['custom_fake'],
              mode: 'broadcast',
              synthesize: false,
              cwd: ws,
            });
            return { rejected: false };
          } catch (error) {
            return {
              rejected: true,
              code: error?.code || '',
              status: error?.status || 0,
              message: String(error?.message || ''),
            };
          }
        },
      );
      await sleep(100);
      assert(
        noSandbox.rejected === true && noSandbox.code === 'sandbox_unavailable',
        `required 沙箱应 409 sandbox_unavailable：${JSON.stringify(noSandbox)}`,
      );
      assert(!fs.existsSync(marker), 'required 沙箱拒绝启动时不能执行假 Harness');

      fs.rmSync(marker, { force: true });
      const noLimits = await scenario(
        'resource-limits',
        {
          sandbox: { mode: 'off', allowNetwork: true },
          resourceLimits: { memoryMb: 64, tasks: 16, cpuPercent: 25 },
        },
        async (core, ws) => {
          try {
            await core.orchestrator.start({
              prompt: 'boundary limits',
              harnessIds: ['custom_fake'],
              mode: 'broadcast',
              synthesize: false,
              cwd: ws,
            });
            return { rejected: false };
          } catch (error) {
            return {
              rejected: true,
              code: error?.code || '',
              status: error?.status || 0,
              message: String(error?.message || ''),
            };
          }
        },
      );
      await sleep(100);
      assert(
        noLimits.rejected === true && noLimits.code === 'resource_limits_unavailable',
        `非 0 资源上限应 409 resource_limits_unavailable：${JSON.stringify(noLimits)}`,
      );
      assert(!fs.existsSync(marker), '资源上限拒绝启动时不能执行假 Harness');
      report.windowsRefusals = { sandbox: noSandbox.code, resourceLimits: noLimits.code };
    }

    // 场景 3：sandbox off 正常运行并记录真实沙箱结论（未隔离、非 enforced）。
    fs.rmSync(marker, { force: true });
    const offRun = await scenario(
      'sandbox-off',
      {
        sandbox: { mode: 'off', allowNetwork: true },
        resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
      },
      async (core, ws) => {
        const run = await core.orchestrator.start({
          prompt: 'boundary off',
          harnessIds: ['custom_fake'],
          mode: 'broadcast',
          synthesize: false,
          cwd: ws,
        });
        for (let i = 0; i < 600; i += 1) {
          const current = core.store.get(run.id);
          if (current && TERMINAL.has(current.state)) {
            return {
              state: current.state,
              sandboxEnforced: current.sandboxEnforced === true,
              stepSandbox: current.steps?.[0]?.sandbox || null,
              stepLimits: current.steps?.[0]?.limits || null,
            };
          }
          await sleep(20);
        }
        return { state: 'TIMEOUT' };
      },
    );
    assert(offRun.state === 'COMPLETED', `off 模式假 Harness 应完成：${JSON.stringify(offRun)}`);
    assert(offRun.sandboxEnforced === false, 'off 模式不能把 sandboxEnforced 写成 true');
    assert(
      offRun.stepSandbox?.mode === 'off' || offRun.stepSandbox?.mode === undefined,
      `off 模式步骤沙箱结论应如实为 off：${JSON.stringify(offRun.stepSandbox)}`,
    );
    assert(fs.existsSync(marker), 'off 模式正常运行应执行假 Harness');
    report.offRun = offRun;

    report.durationMs = Date.now() - startedAt;
    report.ok = true;
  } catch (error) {
    failed = error;
    report.ok = false;
    report.error = String(error?.message || error);
  } finally {
    if (!process.argv.includes('--keep')) {
      try {
        assertTempSafe(rootReal);
        fs.rmSync(rootReal, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        report.cleanupWarning = '临时目录未能完全清理';
        report.keptAt = rootReal;
      }
    } else {
      report.keptAt = rootReal;
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`边界核对脚本异常：${error?.message || error}`);
  process.exitCode = 1;
});
