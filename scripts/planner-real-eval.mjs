#!/usr/bin/env node
/* eslint-disable complexity -- 真实评测脚本按参数、模式与输出格式线性分派，集中核对边界。 */
/**
 * G4.1 真实规划评测（显式开启，不会默认消耗任何额度）。
 *
 * 默认不运行任何真实模型：必须显式传 `--real`；本脚本最多只做一次真实规划，
 * 不创建 run、不触碰 ~/.icolink（全部状态与工作目录都在系统临时目录，结束清理）。
 * 本机 dsh 使用自己的凭据库，只读调用；自有 API 的 Key 只从显式指定的环境变量读取。
 *
 * 用法示例：
 *   node scripts/planner-real-eval.mjs --real --source local --harness dsh \
 *     --dsh-dir "D:\Apps\Deepseek Harness" --timeout 75000
 *   node scripts/planner-real-eval.mjs --real --source api --api-provider deepseek \
 *     --api-model deepseek-chat --api-key-env DEEPSEEK_API_KEY --timeout 60000
 *
 * 本机 dsh headless profile 若缺少默认模型/凭据读取（dsh 会直接退出 1），可显式传
 * `--dsh-patch <临时patch.yml>`（例如指定 agent-default-model 并按其 README 恢复凭据读取），
 * 不修改 ~/.dsh。其它参数：--prompt <text> --api-base-url <url> --json --allow-fallback
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAFETY_FLAG = '--real';

function parseArgs(argv) {
  const out = {
    real: false,
    source: 'local',
    harness: 'dsh',
    dshDir: process.env.DSH_HOME || '',
    dshPatch: '',
    prompt: '帮我继续设计你们现在所在的这个软件的优化计划',
    timeoutMs: 75_000,
    apiProvider: 'deepseek',
    apiBaseUrl: '',
    apiModel: '',
    apiKeyEnv: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 需要一个值`);
      i += 1;
      return value;
    };
    if (arg === SAFETY_FLAG) out.real = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--source') out.source = next();
    else if (arg === '--harness') out.harness = next();
    else if (arg === '--dsh-dir') out.dshDir = next();
    else if (arg === '--dsh-patch') out.dshPatch = next();
    else if (arg === '--prompt') out.prompt = next();
    else if (arg === '--timeout') out.timeoutMs = Number(next());
    else if (arg === '--api-provider') out.apiProvider = next();
    else if (arg === '--api-base-url') out.apiBaseUrl = next();
    else if (arg === '--api-model') out.apiModel = next();
    else if (arg === '--api-key-env') out.apiKeyEnv = next();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!Number.isFinite(out.timeoutMs)) out.timeoutMs = 75_000;
  out.timeoutMs = Math.max(1000, Math.min(120_000, Math.round(out.timeoutMs)));
  if (!['local', 'api'].includes(out.source)) throw new Error('--source 只能是 local 或 api');
  return out;
}

function ensureExplicitReal(args) {
  if (args.real) return;
  process.stderr.write(
    [
      '这是真实模型评测脚本，默认不执行（避免误耗 Harness/API 额度）。',
      '确认要用真实模型跑一次极小规划测试时，请加 --real，并自行确认额度与目标模型：',
      '  node scripts/planner-real-eval.mjs --real --source local --harness dsh --dsh-dir "<DeepSeek Harness 安装目录>"',
      '  node scripts/planner-real-eval.mjs --real --source api --api-provider deepseek --api-model deepseek-chat --api-key-env DEEPSEEK_API_KEY',
      '',
    ].join('\n'),
  );
  process.exit(2);
}

function cleanupDir(dir) {
  if (!dir) return;
  try {
    const resolved = path.resolve(dir);
    const tempRoot = path.resolve(os.tmpdir());
    if (
      resolved.toLowerCase().startsWith(`${tempRoot.toLowerCase()}${path.sep}`) &&
      /^icolink-real-eval-[A-Za-z0-9_-]+$/.test(path.basename(resolved))
    ) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    }
  } catch {
    /* 清理临时目录尽力而为 */
  }
}

async function resolveDshHarness(args) {
  const { PRESETS, inspectHarnessAsync } = await import('../src/registry.js');
  const preset = PRESETS.find((item) => item.id === args.harness);
  if (!preset) throw new Error(`registry 里没有名为 ${args.harness} 的模型预设`);
  const candidate =
    args.source === 'local' && args.harness === 'dsh'
      ? {
          ...preset,
          ...(args.dshDir
            ? { installDir: args.dshDir }
            : fs.existsSync('D:\\Apps\\Deepseek Harness')
              ? { installDir: 'D:\\Apps\\Deepseek Harness' }
              : {}),
        }
      : preset;
  const inspected = await inspectHarnessAsync(candidate, { secrets: {} });
  if (!inspected.detected) {
    throw new Error(
      `未检测到可用的 ${args.harness}：请确认已安装并通过 --dsh-dir 指定安装目录（当前 ${args.dshDir || '未指定'}）`,
    );
  }
  // 可选临时 patch overlay（不修改 ~/.dsh）：例如为 headless profile 指定默认 provider/model
  // 或按其 README 恢复读取本机凭据库。只把 --patch 插在 headless 之后、--json 之前。
  if (args.source === 'local' && args.harness === 'dsh' && args.dshPatch) {
    const patchFile = path.resolve(args.dshPatch);
    if (!fs.existsSync(patchFile)) throw new Error(`--dsh-patch 文件不存在：${patchFile}`);
    const list = Array.isArray(inspected.args) ? [...inspected.args] : [];
    const headlessAt = list.indexOf('headless');
    if (headlessAt === -1) throw new Error('dsh 预设参数里没有 headless，无法插入 --patch');
    if (!list.includes('--patch')) list.splice(headlessAt + 1, 0, '--patch', patchFile);
    return { ...inspected, args: list };
  }
  return inspected;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      '用法：node scripts/planner-real-eval.mjs --real [--source local|api] [--prompt ...] [--timeout 75000] [--json]\n',
    );
    return;
  }
  ensureExplicitReal(args);

  // 隔离 icolink 自己的数据目录；不读写 ~/.icolink 的真实配置/会话。
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-real-eval-')));
  const dataDir = path.join(root, 'data');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  process.env.ICOLINK_HOME = dataDir;

  const startedAt = Date.now();
  let result;
  try {
    const { planDraft } = await import('../src/planner/index.js');
    const { sanitizePlannerApiConfig } = await import('../src/planner/api.js');
    const harness = args.source === 'local' ? await resolveDshHarness(args) : null;
    const apiKey = args.source === 'api' && args.apiKeyEnv ? process.env[args.apiKeyEnv] || '' : '';
    if (args.source === 'api') {
      if (!args.apiBaseUrl || !args.apiModel) {
        throw new Error('API 模式需要 --api-base-url 与 --api-model');
      }
      if (!args.apiKeyEnv || !apiKey) {
        throw new Error('API 模式需要 --api-key-env，且对应环境变量已设置（不会写入磁盘）');
      }
    }
    const audits = [];
    const plannerSettings = {
      llm: {
        enabled: 'auto',
        source: args.source,
        harnessId: args.source === 'local' ? args.harness : '',
        timeoutMs: args.timeoutMs,
        totalTimeoutMs: args.timeoutMs,
        ...(args.source === 'api'
          ? {
              api: sanitizePlannerApiConfig({
                provider: args.apiProvider,
                baseUrl: args.apiBaseUrl,
                model: args.apiModel,
                timeoutMs: Math.min(args.timeoutMs, 60_000),
              }),
            }
          : {}),
      },
      classifier: { enabled: true, timeoutMs: 10_000 },
    };
    const core = {
      config: {
        settings: {
          workspaceRoots: [cwd],
          budget: { policy: 'stop', limits: {} },
          sandbox: { mode: 'off' },
          planner: plannerSettings,
        },
        plannerApiKey: () => apiKey,
        mergeHarnesses: () => (harness ? [{ merged: harness }] : []),
        capabilityProfiles: () => ({}),
        runtimeSecrets: () => ({}),
        listHarnessesAsync: async () => (harness ? [harness] : []),
      },
      audit: { append: (record) => audits.push(record) },
      projects: { get: () => null, rootsFor: () => [cwd], list: () => [] },
      orchestrator: {
        start: async () => {
          throw new Error('planner-real-eval 只做规划，绝不创建 run');
        },
      },
    };
    const planned = await planDraft(core, {
      prompt: args.prompt,
      harnessIds: [],
      roster: harness ? [{ id: harness.id, name: harness.name || harness.id, detected: true }] : [],
      capabilityProfiles: {},
      target: { projectId: '', cwd, workspace: '' },
      settings: plannerSettings,
      deadlineAt: Date.now() + args.timeoutMs,
    });
    const steps = planned.draft.graph.tasks.map((node) => ({
      id: node.id,
      kind: node.kind || 'agent',
      title: node.title,
      description: node.description,
      assignedHarness: node.assignedHarness || '',
      dependencies: node.dependencies || [],
    }));
    const durationMs = planned.plan?.llm?.durationMs || Date.now() - startedAt;
    result = {
      real: true,
      source: args.source,
      harness: args.harness,
      prompt: args.prompt,
      ok: planned.ok === true && planned.plan.mode === 'llm',
      mode: planned.plan.mode,
      fallback: planned.plan.fallback,
      title: planned.draft.title,
      stepCount: steps.length,
      within2to8: steps.length >= 2 && steps.length <= 8,
      steps,
      rationale: planned.draft.rationale,
      warnings: planned.draft.rationale?.warnings || [],
      llm: planned.plan.llm,
      usage: planned.plan.llm?.usage || null,
      durationMs,
      totalWallMs: Date.now() - startedAt,
      within75s: Date.now() - startedAt <= 75_000,
      isolatedCwd: cwd,
      dataDir,
      apiKeyProvided: Boolean(apiKey),
      audits: audits.map((item) => ({
        event: item.event,
        outcome: item.outcome,
        detail: item.detail,
      })),
    };
  } catch (error) {
    result = {
      real: true,
      source: args.source,
      harness: args.harness,
      prompt: args.prompt,
      ok: false,
      error: String(error?.message || error).slice(0, 300),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    cleanupDir(root);
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `真实规划评测（${result.source}${result.harness ? `/${result.harness}` : ''}）：${result.ok ? '成功产出计划' : '未成功/已回退'}`,
        `耗时：${result.durationMs} ms（总耗时 ${result.totalWallMs || result.durationMs} ms）`,
        `模式：${result.mode || 'n/a'}${result.fallback ? `（回退 ${result.fallback.reason || ''}：${result.fallback.message || ''}）` : ''}`,
        `步骤数：${result.stepCount ?? 0}（范围内：${result.within2to8 ? '是' : '否'}）`,
        `用量：${result.usage ? JSON.stringify(result.usage) : '未知/未返回'}`,
        ...(Array.isArray(result.steps)
          ? result.steps.map(
              (step, index) =>
                `  ${index + 1}. ${step.title} — ${step.description}（${step.assignedHarness || '未指定'}）`,
            )
          : []),
        ...(result.error ? [`错误：${result.error}`] : []),
        '',
      ].join('\n'),
    );
  }
  process.exit(result.ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack || error)}\n`);
  process.exit(1);
});
