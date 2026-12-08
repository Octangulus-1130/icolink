#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createCore } from '../src/core.js';
import { startMcpServer } from '../src/mcp.js';
import { inspectBranchWorkspaces, pruneBranchWorkspaces } from '../src/storage/branch-workspace.js';
// CLI 的 run 子命令只用到终态判断：等待循环和最终输出都跟着统一状态走，
// 否则命令行会一直等一个已经结束的运行（状态名改了，旧字符串比较永远为假）。
import { isTerminal } from '../src/status.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALUE_FLAGS = new Set(['cwd', 'with', 'mode', 'rounds', 'timeout', 'plan-fallback', 'seconds', 'note', 'prompt', 'keep', 'days']);

const HELP = `icolink · 本地多 Harness 协作台

用法
  icolink app [--dev]                       以桌面应用方式启动（默认）
  icolink list [--json]                     列出本机 Harness 及安装状态
  icolink run "<指令>" --with claude,codex  直接用命令行发起一次协作
                        [--mode broadcast|roundtable|relay|lead]
                        [--cwd .] [--rounds 4] [--timeout 600]
                        [--no-synthesize]
                        [--plan-fallback stop|broadcast]
  icolink resume <runId> [--with 甲,乙] [--note "补充说明"]  从历史运行继续未完成的任务
  icolink branch <runId> [--prompt "新指令"] [--with 甲,乙] [--mode lead] [--rounds 4]
                                            从历史运行分出一支（原运行只读）
  icolink budget <runId> --grant [--seconds 600]  预算用尽挂起时授权继续
                        [--deny]                  或直接停止
  icolink prune-branches [目录] [--keep 20] [--days 30] [--yes]
                                            列出/清理历史分支工作区（默认只列，不删）
  icolink mcp                               以 MCP stdio 服务运行（供其他 Agent 调用）

选项
  --dev       打开开发者工具，保留默认菜单
  --json      机器可读输出
`;

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (VALUE_FLAGS.has(body) && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      flags[body] = argv[index + 1];
      index += 1;
      continue;
    }
    flags[body] = true;
  }
  return { flags, rest };
}

function displayWidth(value) {
  let width = 0;
  for (const char of String(value || '')) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/.test(char) ? 2 : 1;
  }
  return width;
}

function pad(value, width) {
  const text = String(value || '');
  const current = displayWidth(text);
  return current >= width ? text : text + ' '.repeat(width - current);
}

/**
 * 桌面应用入口。electron.exe 是 GUI 子系统程序，从快捷方式拉起不会闪控制台，
 * 这里只负责把它从 npm 安装的位置找出来并送进项目根目录。
 */
function resolveElectron() {
  const relative = {
    win32: ['electron.exe'],
    darwin: ['Electron.app', 'Contents', 'MacOS', 'Electron'],
    linux: ['electron'],
  }[process.platform] || ['electron'];
  const binary = path.join(ROOT, 'node_modules', 'electron', 'dist', ...relative);
  return existsSync(binary) ? binary : null;
}

function commandApp(argv) {
  const { flags } = parseArgs(argv);
  const binary = resolveElectron();
  if (!binary) {
    console.error('还没装桌面运行时。先在项目目录执行：npm install');
    process.exitCode = 1;
    return;
  }
  const args = [ROOT];
  if (flags.dev) args.push('--dev');
  // 从 Electron 的 node 模式里再拉起 GUI，会被这个开关带成纯 Node；NODE_OPTIONS
  // 里的 shim 同理只对 Node 有意义。两者都清掉再启动。
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(binary, args, { detached: true, stdio: 'ignore', windowsHide: false, env });
  child.unref();
  console.log('  已启动 icolink 桌面应用。');
}

async function commandList(argv) {
  const { flags } = parseArgs(argv);
  const core = createCore();
  const list = core.config.listHarnesses();
  if (flags.json) {
    console.log(JSON.stringify(list.map((item) => ({
      id: item.id,
      name: item.name,
      command: item.command,
      detected: item.detected,
      version: item.version,
      authStatus: item.authStatus || 'none',
      authDetail: item.authDetail || '',
      note: item.note,
    })), null, 2));
    return;
  }
  console.log('');
  for (const item of list) {
    const mark = item.detected ? (item.probeOk === false ? '!' : '✓') : '·';
    const version = !item.detected
      ? '未安装'
      : (item.probeOk === false ? `自检失败：${item.version || '--version 未通过'}` : (item.version || '已安装'));
    const auth = item.authStatus === 'missing'
      ? ' ⚠ 缺少凭据'
      : (item.authStatus === 'conflict'
        ? ' ⚠ 凭据不一致'
        : (item.authStatus === 'unknown' ? ' ⚠ 需登录' : ''));
    console.log(`  ${mark} ${pad(item.name, 18)} ${pad(item.id, 12)} ${version}${auth}`);
    // 冲突要写清是哪两条不一致——只给一个「不一致」等于让用户自己去翻文件。
    if (item.authDetail) console.log(`      ${item.authDetail}`);
  }
  console.log('');
  console.log('  只列出本机已安装的才可用；未安装的在左栏点开详情，把启动命令改成绝对路径。');
  console.log('  缺凭据的 Harness 能启动但会被模型服务拒绝，按提示补齐后再用。');
  console.log('');
}

/**
 * 授权或拒绝一次「预算用尽」的运行。
 *
 * 命令行没有交互式提示：运行挂起后，用户是在另一个终端里看到它停住的。
 * 所以做成一个显式的子命令，而不是让 `run` 在后面等输入。
 */
/**
 * 从历史运行继续未完成的任务。
 *
 * 先打印「复用几个、重跑几个」再开跑：续跑最容易让人误以为「什么都没重做」，
 * 把范围说清楚，用户才知道这次会花多少。
 */
/** 从历史运行分出一支：可改指令、执行者、模式与轮数，原运行不动。 */
async function commandBranch(argv) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink branch run_xxx --prompt "换个思路再做一遍"');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  try {
    const run = await core.orchestrator.branchRun(runId, {
      prompt: flags.prompt ? String(flags.prompt) : '',
      harnessIds: flags.with ? String(flags.with).split(',').map((id) => id.trim()).filter(Boolean) : [],
      mode: flags.mode ? String(flags.mode) : '',
      rounds: flags.rounds,
      cwd: flags.cwd ? String(flags.cwd) : '',
      note: flags.note ? String(flags.note) : '',
    });
    console.log(`已创建分支：${run.id}（原运行 ${runId}）`);
    console.log(run.branchOf?.changes?.length
      ? `改动：${run.branchOf.changes.join('、')}`
      : '改动：无（按原参数重跑）');
    reportRun(await waitForRun(core, run.id), run.id);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

/**
 * 列出/清理历史分支工作区。
 *
 * 默认只列不删：分支目录里是 Agent 真写过的文件，不是纯缓存。用户确认后
 * 加 `--yes` 才删除；仍活跃的运行目录（非终态）会被保护。
 */
async function commandPruneBranches(argv) {
  const { flags, rest } = parseArgs(argv);
  const cwd = rest[0] || process.cwd();
  const keep = Math.max(1, Math.min(500, Math.trunc(Number(flags.keep) || 20)));
  const days = Math.max(0, Math.min(3650, Math.trunc(Number(flags.days) || 30)));
  const core = createCore();
  const protect = [];
  for (const item of core.store.list(500)) {
    const run = core.store.get(item.id);
    if (run?.cwd && !isTerminal(run.state)) protect.push(run.cwd);
  }
  try {
    const plan = await inspectBranchWorkspaces(cwd, { keep, maxAgeDays: days, protect });
    console.log(`分支工作区：${plan.base}`);
    console.log(`共 ${plan.branches.length} 个；可清理 ${plan.removable.length} 个`
      + `（保留最近 ${keep} 个、只动早于 ${days} 天的）`);
    for (const item of plan.removable.slice(0, 20)) {
      console.log(`  ${item.name}  ${new Date(item.mtimeMs).toISOString().slice(0, 10)}`);
    }
    if (plan.removable.length > 20) console.log(`  …另有 ${plan.removable.length - 20} 个`);
    if (!plan.removable.length) return;
    if (!flags.yes) {
      console.log('未删除。确认无误后加 --yes 再执行。');
      return;
    }
    const done = await pruneBranchWorkspaces(cwd, { keep, maxAgeDays: days, protect });
    console.log(`已删除 ${done.removed.length} 个`
      + `${done.failed.length ? `，失败 ${done.failed.length} 个` : ''}。`);
    for (const item of done.failed) console.error(`  ${item.name}: ${item.reason}`);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

/**
 * 等到运行结束（或预算挂起）再返回。
 *
 * 提交完就退出会把「进程还活着」当成「任务还在跑」：预算等授权时等的是一个
 * 没有句柄的 Promise，进程会直接结束，运行留在 RUNNING，下次启动被当孤儿收掉。
 */
async function waitForRun(core, runId, timeoutMs = 30 * 60 * 1000) {
  const started = Date.now();
  const terminal = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
  while (Date.now() - started < timeoutMs) {
    const run = core.store.get(runId);
    if (!run) return null;
    if (terminal.has(run.state)) return run;
    // 预算挂起要交还控制权：继续等下去只会等到超时，用户也不知道该去授权。
    if (run.budget?.paused) return run;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return core.store.get(runId);
}

function reportRun(run, runId) {
  if (!run) {
    console.error(`运行 ${runId} 已不在本地记录里（可能被保留策略清理）。`);
    process.exitCode = 1;
    return;
  }
  if (run.budget?.paused) {
    // 等授权只发生在发起它的进程里，别处 `budget --grant` 会拿到 404。
    // 与其给一条用户执行不了的命令，不如把事实说清楚。
    console.log(`运行 ${run.id} 因预算用尽停在等授权，且只存在于本进程；`
      + '命令行无法跨进程授权，请在桌面应用的运行页处理，或调高预算上限后重跑。');
    return;
  }
  console.log(`状态：${run.state}${run.outcome ? `（${run.outcome}）` : ''}`);
  if (run.note) console.log(`说明：${run.note}`);
}

async function commandResume(argv) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink resume run_xxx');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  try {
    const plan = await core.orchestrator.resumePlanOf(runId);
    if (!plan.ok) {
      console.error(`不能续跑：${plan.summary}`);
      process.exitCode = 1;
      return;
    }
    console.log(plan.summary);
    const run = await core.orchestrator.resumeRun(runId, {
      harnessIds: flags.with ? String(flags.with).split(',').map((id) => id.trim()).filter(Boolean) : [],
      note: flags.note ? String(flags.note) : '',
    });
    console.log(`已提交续跑：${run.id}（原运行 ${runId}）`);
    reportRun(await waitForRun(core, run.id), run.id);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

async function commandBudget(argv) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink budget run_xxx --grant');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  const grant = flags.grant === true || flags.grant === '';
  const deny = flags.deny === true || flags.deny === '';
  if (!grant && !deny) {
    console.error('需要 --grant 或 --deny 之一。');
    process.exitCode = 1;
    return;
  }
  try {
    const seconds = Number(flags.seconds);
    const limits = grant && Number.isFinite(seconds) && seconds > 0
      ? { maxDurationMs: Math.round(seconds) * 1000 }
      : {};
    const result = grant
      ? core.orchestrator.grantBudget(runId, limits)
      : core.orchestrator.denyBudget(runId, '命令行选择停止');
    console.log(grant
      ? `已授权继续：${result.applied?.join('；') || '预算已放宽'}`
      : '已停止这次运行。');
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

async function commandRun(argv) {
  const { flags, rest } = parseArgs(argv);
  const prompt = rest[0];
  if (!prompt) {
    console.error('缺少指令。示例：icolink run "梳理这个模块的耦合点" --with claude,codex');
    process.exitCode = 1;
    return;
  }
  const ids = String(flags.with || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!ids.length) {
    console.error('缺少 --with，例如 --with claude,codex。先用 icolink list 查看可用项。');
    process.exitCode = 1;
    return;
  }

  const core = createCore();
  const run = await core.orchestrator.start({
    prompt,
    harnessIds: ids,
    mode: flags.mode || 'broadcast',
    cwd: flags.cwd || process.cwd(),
    rounds: flags.rounds,
    synthesize: flags['no-synthesize'] ? false : true,
    timeoutMs: flags.timeout ? Number(flags.timeout) * 1000 : undefined,
    // 规划失败后是否退回广播。默认 stop：编程任务里广播可能让多个 Agent
    // 并发改同一批文件，要不要退化由用户显式决定。
    planFallback: flags['plan-fallback'] === 'broadcast' ? 'broadcast' : 'stop',
  });

  console.log(`  运行 ${run.id} · ${run.mode} · ${run.harnessIds.join(', ')}`);
  const labels = new Map();
  core.store.subscribe(run.id, (event) => {
    if (event.t !== 'run' || !event.run) return;
    for (const step of event.run.steps) {
      const key = `${step.id}`;
      const round = Number(step.round) > 1 ? ` · 第 ${step.round} 轮` : '';
      const line = `${step.name} · ${step.label || step.role}${round}`;
      if (labels.get(key) !== step.state) {
        labels.set(key, step.state);
        console.log(`  ${line} → ${step.state}`);
      }
    }
  });

  const deadline = Date.now() + (flags.timeout ? Number(flags.timeout) * 1000 : 1_800_000);
  let final = core.store.get(run.id);
  while (Date.now() < deadline && final && !isTerminal(final.state)) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    final = core.store.get(run.id);
  }

  console.log('');
  console.log(`  状态 ${final.state}${final.outcome ? ` (${final.outcome})` : ''}${final.note ? ` · ${final.note}` : ''}`);
  for (const step of final.steps) {
    console.log('');
    console.log(`--- ${step.name} · ${step.state}${step.error ? ` · ${step.error}` : ''} ---`);
    console.log(String(step.output || '（无输出）').slice(0, 20000));
  }
  if (final.synthesis) {
    console.log('');
    console.log(`=== 汇总 · ${final.synthesis.name} · ${final.synthesis.state} ===`);
    console.log(String(final.synthesis.output || '（无汇总）').slice(0, 20000));
  }
  core.store.persist();
}

async function main() {
  const [command = 'app', ...argv] = process.argv.slice(2);
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (command === 'app') return commandApp(argv);
  if (command === 'list') return commandList(argv);
  if (command === 'run') return commandRun(argv);
  if (command === 'branch') return commandBranch(argv);
  if (command === 'resume') return commandResume(argv);
  if (command === 'budget') return commandBudget(argv);
  if (command === 'prune-branches') return commandPruneBranches(argv);
  if (command === 'mcp') return startMcpServer({ core: createCore() });
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`启动失败：${error?.message || error}`);
  process.exitCode = 1;
});
