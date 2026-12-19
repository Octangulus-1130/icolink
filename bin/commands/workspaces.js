/**
 * app / list / branch / prune-branches 子命令（Batch 3e 收口）。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createCore } from '../../src/core.js';
import { inspectBranchWorkspaces, pruneBranchWorkspaces } from '../../src/storage/branch-workspace.js';
import { isTerminal } from '../../src/status.js';
import { reportRun } from '../report-run.js';
import { waitForRun } from '../wait-run.js';
import { withWrite } from './lease.js';

function displayWidth(value) {
  let width = 0;
  for (const char of String(value || '')) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/.test(char)
      ? 2
      : 1;
  }
  return width;
}

function pad(value, width) {
  const text = String(value || '');
  const current = displayWidth(text);
  return current >= width ? text : text + ' '.repeat(width - current);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function resolveElectron() {
  const relative = {
    win32: ['electron.exe'],
    darwin: ['Electron.app', 'Contents', 'MacOS', 'Electron'],
    linux: ['electron'],
  }[process.platform] || ['electron'];
  const binary = path.join(ROOT, 'node_modules', 'electron', 'dist', ...relative);
  return existsSync(binary) ? binary : null;
}

export function commandApp(argv, { parseArgs }) {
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

export async function commandList(argv, { parseArgs }) {
  const { flags } = parseArgs(argv);
  const core = createCore();
  // 异步探测会在常见位置都没命中时补跑一次全机扫描，结果与桌面端一致。
  const list = await core.config.listHarnessesAsync();
  if (flags.json) {
    console.log(
      JSON.stringify(
        list.map((item) => ({
          id: item.id,
          name: item.name,
          command: item.command,
          detected: item.detected,
          version: item.version,
          authStatus: item.authStatus || 'none',
          authDetail: item.authDetail || '',
          note: item.note,
        })),
        null,
        2,
      ),
    );
    return;
  }
  console.log('');
  for (const item of list) {
    const scanCandidate = !item.detected && item.installSource === 'scan';
    const mark = item.detected ? (item.probeOk === false ? '!' : '✓') : '·';
    const version = !item.detected
      ? scanCandidate
        ? '待确认（扫描发现，可在详情页保存安装目录）'
        : '未安装'
      : item.probeOk === false
        ? `自检失败：${item.version || '--version 未通过'}`
        : item.version || '已安装';
    const auth =
      item.authStatus === 'missing'
        ? ' ⚠ 缺少凭据'
        : item.authStatus === 'conflict'
          ? ' ⚠ 凭据不一致'
          : item.authStatus === 'unknown'
            ? ' ⚠ 需登录'
            : '';
    console.log(`  ${mark} ${pad(item.name, 18)} ${pad(item.id, 12)} ${version}${auth}`);
    // 冲突要写清是哪两条不一致——只给一个「不一致」等于让用户自己去翻文件。
    if (item.authDetail) console.log(`      ${item.authDetail}`);
  }
  console.log('');
  console.log('  只列出本机已安装的才可用；未安装的在左栏点开详情，选择安装目录，或把启动命令改成绝对路径。');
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
export async function commandBranch(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink branch run_xxx --prompt "换个思路再做一遍"');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  // 分支会新建一次运行并写运行记录：整段持写入租约。
  return withWrite(core, 'CLI 分支', async () => {
    try {
      const run = await core.orchestrator.branchRun(runId, {
        prompt: flags.prompt ? String(flags.prompt) : '',
        harnessIds: flags.with
          ? String(flags.with)
              .split(',')
              .map((id) => id.trim())
              .filter(Boolean)
          : [],
        mode: flags.mode ? String(flags.mode) : '',
        rounds: flags.rounds,
        cwd: flags.cwd ? String(flags.cwd) : '',
        note: flags.note ? String(flags.note) : '',
      });
      console.log(`已创建分支：${run.id}（原运行 ${runId}）`);
      console.log(
        run.branchOf?.changes?.length
          ? `改动：${run.branchOf.changes.join('、')}`
          : '改动：无（按原参数重跑）',
      );
      reportRun(await waitForRun(core, run.id), run.id);
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  });
}

/**
 * 列出/清理历史分支工作区。
 *
 * 默认只列不删：分支目录里是 Agent 真写过的文件，不是纯缓存。用户确认后
 * 加 `--yes` 才删除；仍活跃的运行目录（非终态）会被保护。
 */
export async function commandPruneBranches(argv, { parseArgs }) {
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
    console.log(
      `共 ${plan.branches.length} 个；可清理 ${plan.removable.length} 个` +
        `（保留最近 ${keep} 个、只动早于 ${days} 天的）`,
    );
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
    console.log(
      `已删除 ${done.removed.length} 个` + `${done.failed.length ? `，失败 ${done.failed.length} 个` : ''}。`,
    );
    for (const item of done.failed) console.error(`  ${item.name}: ${item.reason}`);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

/**
 * MCP 客户端的权限管理（A-402）。
 *
 * 权限写在 config.json 的 `mcp.clients` 里，但**只通过这个命令改**：
 * 每次变更都要进审计。让用户手改 JSON 也能生效，但那条路径记不下「谁在
 * 什么时候把只读改成了可写」——而这正是权限变更历史存在的意义。
 */
