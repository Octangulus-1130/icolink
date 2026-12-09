#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs, { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createCore } from '../src/core.js';
import { startMcpServer } from '../src/mcp.js';
import { MCP_ACTIONS, McpAuditLog, defaultMcpClient } from '../src/mcp-permissions.js';
import { renderTemplate } from '../src/workflows/schema.js';
import { validateTrigger } from '../src/triggers/schema.js';
import { inspectBranchWorkspaces, pruneBranchWorkspaces } from '../src/storage/branch-workspace.js';
// CLI 的 run 子命令只用到终态判断：等待循环和最终输出都跟着统一状态走，
// 否则命令行会一直等一个已经结束的运行（状态名改了，旧字符串比较永远为假）。
import { isTerminal } from '../src/status.js';
import { readAudit } from '../src/audit/query.js';
import { buildAuditExport } from '../src/audit/export.js';

/** 人类可读的字节数。只用于 CLI 输出，不做精确换算。 */
function formatBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALUE_FLAGS = new Set([
  'cwd', 'with', 'mode', 'rounds', 'timeout', 'plan-fallback', 'seconds', 'note', 'prompt', 'keep', 'days',
  // MCP 客户端管理（A-402）
  'client', 'name', 'harnesses', 'projects', 'modes', 'actions', 'roots', 'confirm',
  'max-active', 'rate', 'params', 'out',
  'every', 'paths', 'project', 'max-runs', 'min-interval', 'secret', 'debounce', 'type', 'reason',
  // 审计（A-410）
  'run', 'harness', 'outcome', 'q', 'format', 'from', 'to', 'limit',
]);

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
  icolink triggers list                     列出自动触发器
  icolink triggers add <workflowId> --name 名字 --type schedule|file|webhook|manual
                        [--every 900] [--paths a.txt,b/] [--debounce 30]
                        [--params '{"k":"v"}'] [--project prj_x] [--harnesses a,b]
                        [--max-runs 6] [--min-interval 60] [--secret 口令] [--disabled]
                                            新建触发器（默认启用）
  icolink triggers enable|disable <id>      启用 / 停用
  icolink triggers fire <id> [--reason 原因] 立刻触发一次并等它跑完
  icolink triggers rm <id>                  删除触发器
  icolink recover list                      列出被打断、可以恢复的运行
  icolink recover apply <runId> [--force]   恢复一次被打断的运行（--force 表示已确认）
  icolink recover drop <runId>              放弃恢复，保留失败记录
  icolink audit list                        最近的生命周期与决策记录
       [--type run|agent|tool|budget|perm|error|recovery] [--event run.end]
       [--run|--runId <runId>] [--harness|--harnessId claude] [--project <projectId>]
       [--outcome failed] [--q 关键词] [--from ISO] [--to ISO] [--limit 50] [--json]
  icolink audit export [--format jsonl|csv] [--out 文件]  导出（默认不覆盖）
       筛选参数与 list 相同；导出不受 --limit 影响（按时间范围全量，有字节闸）
  icolink audit status                      实际覆盖范围、写入错误
  icolink audit prune [--days 30] [--yes]   清理整月文件（默认只列出）
  icolink workflows list                    列出工作流模板
  icolink workflows show <id>               查看一份模板的完整 JSON
  icolink workflows run <id> [--params '{"k":"v"}'] [--with 甲,乙] [--cwd .]
                                            按模板启动一次运行
  icolink workflows save <runId> [--name 名字]  把一次运行的任务图保存为模板
  icolink workflows export <id> [--out 文件] 导出模板（省略 --out 打印到 stdout）
  icolink workflows import <文件>            导入模板
  icolink workflows copy <id>               复制模板
  icolink workflows rm <id>                 删除模板
  icolink mcp [--client <id>]               以 MCP stdio 服务运行（供其他 Agent 调用）
  icolink mcp-clients list                  列出已配置的 MCP 客户端与其权限
  icolink mcp-clients show <id>             查看一个客户端的完整权限
  icolink mcp-clients add <id> [选项]        新增/更新一个客户端
       [--name 显示名] [--harnesses claude,codex|*] [--projects prj_x,*]
       [--modes broadcast,lead] [--actions read,dispatch] [--roots 目录,目录]
       [--max-active 8] [--rate 30] [--confirm true|false]
  icolink mcp-clients remove <id>           删除一个客户端（default 不可删）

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

/** 把一个 --xxx 的取值解析成「`*` 或字符串数组」。不传返回 undefined（保持原值）。 */
function parseScope(value) {
  if (value === undefined) return undefined;
  // `--harnesses` 后面没给值：按「空清单」处理，不是「全部」。
  if (value === true) return [];
  if (String(value).trim() === '*') return '*';
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function scopeText(value, empty) {
  if (value === '*') return '全部';
  if (Array.isArray(value) && value.length) return value.join(', ');
  return empty;
}

function describeClient(client) {
  const actions = MCP_ACTIONS.filter((action) => client.actions?.[action]);
  return [
    `  Harness  ${scopeText(client.allow?.harnesses, '（无，不能调用任何 Harness）')}`,
    `  项目     ${scopeText(client.allow?.projects, '（仅无项目的运行）')}`,
    `  工作区   ${scopeText(client.allow?.workspaceRoots, '跟随全局')}`,
    `  模式     ${scopeText(client.allow?.modes, '（无）')}`,
    `  动作     ${actions.length ? actions.join(', ') : '（无）'}`,
    `  配额     同时 ${client.limits?.maxActiveRuns || '不限'} 个 · 每分钟 ${client.limits?.maxDispatchesPerMinute || '不限'} 次`,
    `  高风险   ${client.requireConfirm ? '需要 confirm: true' : '不额外确认'}`,
  ].join('\n');
}

/**
 * MCP 客户端的权限管理（A-402）。
 *
 * 权限写在 config.json 的 `mcp.clients` 里，但**只通过这个命令改**：
 * 每次变更都要进审计。让用户手改 JSON 也能生效，但那条路径记不下「谁在
 * 什么时候把只读改成了可写」——而这正是权限变更历史存在的意义。
 */
async function commandMcpClients(argv) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const audit = new McpAuditLog(path.join(path.dirname(core.config.file), 'mcp-audit.json'));
  const clients = core.config.mcpClients;

  if (action === 'list') {
    console.log('内置身份：default（未传 --client 时使用，权限与升级前一致）');
    if (!clients.length) {
      console.log('还没有配置任何独立的 MCP 客户端。');
      console.log('例如：icolink mcp-clients add work --harnesses claude,codex --modes broadcast,lead --actions read,dispatch');
      return;
    }
    for (const client of clients) {
      console.log('');
      console.log(`${client.id} — ${client.name}`);
      console.log(describeClient(client));
    }
    return;
  }

  if (action === 'show') {
    const id = String(rest[1] || '').trim().toLowerCase();
    if (id === 'default' || !id) {
      console.log('内置身份 default（未传 --client 时使用，不可修改）');
      console.log(describeClient(defaultMcpClient()));
      return;
    }
    const client = clients.find((item) => item.id === id);
    if (!client) {
      console.error(`找不到客户端 ${id || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    console.log(`${client.id} — ${client.name}`);
    console.log(describeClient(client));
    return;
  }

  if (action === 'add') {
    const id = String(rest[1] || '').trim().toLowerCase();
    if (!id) {
      console.error('用法：icolink mcp-clients add <id> [--harnesses a,b] [--actions read,dispatch]');
      process.exitCode = 1;
      return;
    }
    const current = clients.find((item) => item.id === id) || null;
    // `--roots` 的空值必须报错：空数组的语义是「跟随全局」，把它当成一次
    // 收紧操作写进去，结果是权限反而变大（例如想撤销某个目录却清空了清单）。
    // 先认 `*`：它表示「恢复跟随全局」，parseScope 会把它处理成字符串，
    // 不能落到下面的「空清单」检查里。
    const rootsIsWildcard = flags.roots === '*';
    if (flags.roots !== undefined && !rootsIsWildcard) {
      const given = parseScope(flags.roots);
      if (!Array.isArray(given) || !given.length) {
        console.error('--roots 需要一个或多个目录；要恢复「跟随全局」请用 --roots "*"');
        process.exitCode = 1;
        return;
      }
    }
    const rootsFlag = rootsIsWildcard ? '*' : parseScope(flags.roots);
    // 未指定的项保留原值：改个名字不该顺手把权限清空。
    const allow = {
      harnesses: parseScope(flags.harnesses) ?? current?.allow?.harnesses ?? [],
      projects: parseScope(flags.projects) ?? current?.allow?.projects ?? [],
      workspaceRoots: rootsFlag === '*' ? [] : (rootsFlag ?? current?.allow?.workspaceRoots ?? []),
      modes: parseScope(flags.modes) ?? current?.allow?.modes ?? [],
    };
    let actions;
    if (flags.actions !== undefined) {
      const list = parseScope(flags.actions);
      if (list !== '*') {
        // 拼错的动作名以前会被静默忽略，用户以为授了权、实际没有。
        const unknown = (Array.isArray(list) ? list : []).filter((item) => !MCP_ACTIONS.includes(item));
        if (unknown.length) {
          console.error(`未知动作：${unknown.join('、')}。可用：${MCP_ACTIONS.join('、')}`);
          process.exitCode = 1;
          return;
        }
      }
      actions = {};
      for (const item of MCP_ACTIONS) {
        actions[item] = list === '*' || (Array.isArray(list) && list.includes(item));
      }
    } else {
      // 新建时默认只读：dispatch 会启动本机 CLI，必须显式授予。
      actions = current?.actions || Object.fromEntries(MCP_ACTIONS.map((item) => [item, item === 'read']));
    }
    // 配额：不传就保留原值；新建时用默认（8 个活跃 / 每分钟 30 次）。
    const numeric = (raw, min, max, label) => {
      if (raw === undefined) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${label} 需要 ${min}–${max} 之间的整数`);
      }
      return Math.trunc(value);
    };
    let limits;
    try {
      const maxActive = numeric(flags['max-active'], 0, 64, '--max-active');
      const rate = numeric(flags.rate, 0, 600, '--rate');
      limits = {
        maxActiveRuns: maxActive ?? current?.limits?.maxActiveRuns ?? 8,
        maxDispatchesPerMinute: rate ?? current?.limits?.maxDispatchesPerMinute ?? 30,
      };
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
      return;
    }
    let requireConfirm = current?.requireConfirm || false;
    if (flags.confirm !== undefined) {
      requireConfirm = !(flags.confirm === 'false' || flags.confirm === false);
    }
    try {
      const { before, client } = core.config.upsertMcpClient({
        id,
        name: typeof flags.name === 'string' ? flags.name : (current?.name || id),
        allow,
        actions,
        limits,
        requireConfirm,
      });
      audit.recordChange({
        actor: 'cli',
        clientId: client.id,
        change: before ? 'update' : 'create',
        before,
        after: client,
      });
      console.log(`${before ? '已更新' : '已创建'} MCP 客户端 ${client.id} — ${client.name}`);
      console.log(describeClient(client));
      console.log('');
      console.log(`让客户端用这个身份启动：icolink mcp --client ${client.id}`);
      // 权限是每次调用时按文件 mtime 重读的，不需要重启进程。
      console.log('已在运行的 mcp 进程会在下一次调用时用上新权限。');
      if (audit.lastError) {
        console.error(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
    return;
  }

  if (action === 'remove') {
    const id = String(rest[1] || '').trim().toLowerCase();
    try {
      const { before } = core.config.removeMcpClient(id);
      audit.recordChange({ actor: 'cli', clientId: id, change: 'remove', before, after: null });
      console.log(`已删除 MCP 客户端 ${id}。用这个 id 新启动的 mcp 进程会拒绝启动；`
        + '已经在运行的进程会在下一次调用时被拒绝。');
      if (audit.lastError) {
        console.error(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
    return;
  }

  console.error(`未知子命令：${action}（可用：list / show / add / remove）`);
  process.exitCode = 1;
}

/** 自动触发器（A-405）。 */
async function commandTriggers(argv) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const harnessIds = () => core.config.mergeHarnesses().map(({ merged }) => merged.id);

  if (action === 'list') {
    const items = core.triggers.list((id) => core.workflows.get(id)?.name || '');
    if (!items.length) {
      console.log('还没有触发器。先用 icolink triggers add <模板 id> --name 名字 --type schedule 建一个。');
      return;
    }
    for (const item of items) {
      const state = item.enabled ? '已启用' : '已停用';
      const when = item.schedule
        ? `每 ${item.schedule.everySec} 秒`
        : (item.files ? `监听 ${item.files.paths.join('、')}` : '外部/手动');
      console.log(`${item.id}  ${item.name}  · ${state} · ${when}`);
      console.log(`  模板 ${item.workflowName || item.workflowId}`
        + `${item.lastRunAt ? ` · 上次 ${item.lastState || '已触发'} ${item.lastRunAt}` : ' · 还没跑过'}`);
      if (item.lastError) console.log(`  上次问题：${item.lastError}`);
    }
    return;
  }

  const id = rest[1];
  if (action !== 'add' && !id) {
    console.error(`用法：icolink triggers ${action} <id>`);
    process.exitCode = 1;
    return;
  }

  if (action === 'enable' || action === 'disable') {
    const result = core.triggers.setEnabled(id, action === 'enable');
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    core.triggerManager.refresh();
    console.log(`${action === 'enable' ? '已启用' : '已停用'} ${id}。`);
    return;
  }

  if (action === 'rm') {
    const result = core.triggers.remove(id);
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    core.triggerManager.refresh();
    console.log(`已删除 ${id}。`);
    return;
  }

  if (action === 'fire') {
    // 手动触发也要等它跑完：这个进程就是编排层，直接退出会把运行掐断。
    const result = await core.triggerManager.fire(id, {
      reason: typeof flags.reason === 'string' && flags.reason ? flags.reason : '命令行手动触发',
    });
    if (result.skipped) {
      console.error(`这次没有启动：${result.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(`已触发运行 ${result.run.id}，等待结束…`);
    const final = await waitForRun(core, result.run.id);
    console.log(`状态 ${final.state}${final.note ? ` · ${final.note}` : ''}`);
    return;
  }

  if (action === 'add') {
    const workflowId = rest[1];
    if (!workflowId) {
      console.error('用法：icolink triggers add <workflowId> --name 名字 --type schedule|file|webhook|manual');
      process.exitCode = 1;
      return;
    }
    let params = {};
    if (flags.params !== undefined) {
      try {
        params = JSON.parse(String(flags.params));
      } catch {
        console.error('--params 需要一段 JSON');
        process.exitCode = 1;
        return;
      }
    }
    const list = (value) => (typeof value === 'string'
      ? String(value).split(',').map((item) => item.trim()).filter(Boolean)
      : []);
    const num = (value, fallback) => {
      if (value === undefined) return fallback;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
    };
    const result = core.triggers.create({
      name: typeof flags.name === 'string' ? flags.name : '',
      workflowId,
      type: typeof flags.type === 'string' ? flags.type : 'manual',
      enabled: flags.disabled !== true,
      params,
      projectId: typeof flags.project === 'string' ? flags.project : '',
      cwd: typeof flags.cwd === 'string' ? flags.cwd : '',
      harnesses: list(flags.harnesses),
      schedule: { everySec: num(flags.every, 900) },
      files: { paths: list(flags.paths), debounceSec: num(flags.debounce, 30) },
      limits: {
        minIntervalSec: num(flags['min-interval'], 60),
        maxRunsPerHour: num(flags['max-runs'], 6),
      },
      secret: typeof flags.secret === 'string' ? flags.secret : '',
    }, {
      workflow: core.workflows.get(workflowId),
      harnessIds: harnessIds(),
      validate: (trigger, context) => validateTrigger(trigger, context),
    });
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(`已创建触发器 ${result.trigger.id} · ${result.trigger.name}`);
    console.log('定时与文件监听在桌面端运行时生效；命令行可以用 icolink triggers fire 立刻跑一次。');
    return;
  }

  console.error(`未知子命令：${action}（可用：list / add / enable / disable / fire / rm）`);
  process.exitCode = 1;
}

/**
 * 崩溃恢复（A-406）。
 *
 * 输出刻意写清「会重跑哪几个节点」：恢复不是「再跑一遍」，用户点下去之前
 * 应该知道哪些成果会复用、哪些会重做。
 */
/**
 * 审计（A-410）：不启动服务也能看日志。
 *
 * `prune` 默认只列出会删什么，`--yes` 才真删——「按 30 天清理」这条命令
 * 一旦默认执行，用户第一次跑就少了半年的记录。
 */
async function commandAudit(argv) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  // 只读/半只读命令不自动清理：`audit list` 不该顺手删掉它正要列出的证据，
  // `audit prune` 的 dry-run 也必须是「删之前」的状态；真正的 prune 由下面的
  // 显式调用执行（带用户给的 --days / --yes）。
  const core = createCore({ autoPruneAudit: false });
  const dir = core.audit?.dir || '';

  if (action === 'status') {
    const status = core.audit?.status?.() || {
      dir, files: 0, bytes: 0, retentionDays: 0, lastError: '', oldestAt: '', newestAt: '',
    };
    console.log(`目录：${status.dir || '(没有配置)'}`);
    console.log(`文件：${status.files} 个 · ${formatBytes(status.bytes)}`);
    console.log(`保留：${status.retentionDays} 天（0 = 永久）`);
    if (status.oldestAt) {
      console.log(`覆盖：${status.oldestAt.slice(0, 10)} → ${(status.newestAt || '').slice(0, 10)}`);
    } else {
      console.log('覆盖：（还没有记录）');
    }
    if (status.lastError) console.log(`写入错误：${status.lastError}`);
    if (core.store?.observerError) console.log(`观察者错误：${core.store.observerError}`);
    return;
  }

  if (action === 'prune') {
    const days = flags.days === undefined ? undefined : Number(flags.days);
    const dryRun = flags.yes !== true;
    const result = core.audit.prune({ days, dryRun });
    if (!result.removed.length) {
      console.log('没有需要清理的文件。');
      return;
    }
    console.log(dryRun ? '将要删除：' : '已删除：');
    for (const name of result.removed) console.log(`  ${name}`);
    console.log(`剩余 ${formatBytes(result.bytes)}`);
    if (dryRun) console.log('加 --yes 才会真的删。');
    return;
  }

  if (action === 'export') {
    const format = flags.format === 'csv' ? 'csv' : 'jsonl';
    const result = buildAuditExport(dir, {
      format,
      from: typeof flags.from === 'string' ? flags.from : '',
      to: typeof flags.to === 'string' ? flags.to : '',
      type: typeof flags.type === 'string' ? flags.type : '',
      event: typeof flags.event === 'string' ? flags.event : '',
      // CLI 习惯写 --run/--harness，HTTP 用 runId/harnessId；两种都收，
      // 少一个别名就多一次「参数没生效但我不知道」。
      runId: typeof flags.runId === 'string' ? flags.runId : (typeof flags.run === 'string' ? flags.run : ''),
      harnessId: typeof flags.harnessId === 'string' ? flags.harnessId : (typeof flags.harness === 'string' ? flags.harness : ''),
      projectId: typeof flags.projectId === 'string' ? flags.projectId : (typeof flags.project === 'string' ? flags.project : ''),
      outcome: typeof flags.outcome === 'string' ? flags.outcome : '',
      q: typeof flags.q === 'string' ? flags.q : '',
      // 与 /api/audit 同一套掩码：CLI 导出同样是数据离开这台机器的出口。
      home: core.audit?.home || '',
      roots: core.audit?.roots || [],
    });
    if (typeof flags.out === 'string' && flags.out) {
      // 不覆盖已有文件：导出的是一段历史，覆盖掉就找不回来。
      let target = flags.out;
      let index = 2;
      while (fs.existsSync(target)) {
        target = `${flags.out.replace(/(\.[^.]+)$/, '')}-${index}$1`;
        index += 1;
      }
      fs.writeFileSync(target, result.text, 'utf8');
      console.log(`已导出 ${result.lines} 条到 ${target}`);
      if (result.truncated) console.log('注意：触到上限，这份导出不是全量。');
      return;
    }
    process.stdout.write(result.text);
    return;
  }

  // 默认 list
  const result = readAudit(dir, {
    type: typeof flags.type === 'string' ? flags.type : '',
    event: typeof flags.event === 'string' ? flags.event : '',
    runId: typeof flags.runId === 'string' ? flags.runId : (typeof flags.run === 'string' ? flags.run : ''),
    harnessId: typeof flags.harnessId === 'string' ? flags.harnessId : (typeof flags.harness === 'string' ? flags.harness : ''),
    projectId: typeof flags.projectId === 'string' ? flags.projectId : (typeof flags.project === 'string' ? flags.project : ''),
    outcome: typeof flags.outcome === 'string' ? flags.outcome : '',
    q: typeof flags.q === 'string' ? flags.q : '',
    from: typeof flags.from === 'string' ? flags.from : '',
    to: typeof flags.to === 'string' ? flags.to : '',
    limit: Number(flags.limit) || 50,
  });
  if (!result.records.length) {
    console.log('没有匹配的审计记录。');
    return;
  }
  if (flags.json) {
    for (const record of result.records) console.log(JSON.stringify(record));
    return;
  }
  for (const record of result.records) {
    const scope = record.scope || {};
    const who = [scope.runId, scope.harnessId].filter(Boolean).join(' · ');
    const outcome = record.outcome ? ` [${record.outcome}]` : '';
    console.log(`${record.at}  ${record.event}${outcome}`);
    if (who) console.log(`  ${who}`);
    if (record.reason) console.log(`  ${record.reason}`);
    const detail = record.detail ? JSON.stringify(record.detail) : '';
    if (detail) console.log(`  ${detail.slice(0, 140)}`);
  }
  if (result.truncated) console.log(`（扫描到上限 ${result.scanned} 行，用 --from/--to 收窄范围）`);
  if (result.skipped) console.log(`（跳过 ${result.skipped} 行无法解析的记录）`);
  // 整份文件读不了与「坏行」分开说：整月记录消失时不能只显示「跳过 1 行」。
  if (result.unreadable) console.log(`（${result.unreadable} 个审计文件整份读不了：超过读取上限、不是普通文件或没有权限）`);
}

async function commandRecover(argv) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();

  if (action === 'list') {
    const entries = core.recovery.scan();
    if (!entries.length) {
      console.log('没有被打断的运行。');
      return;
    }
    for (const entry of entries) {
      const counts = entry.counts;
      console.log(`${entry.runId}  ${entry.action === 'auto' ? '[可自动恢复]' : '[需确认]'}`);
      console.log(`  ${String(entry.prompt || '').split('\n')[0].slice(0, 60)}`);
      console.log(`  复用 ${counts.reuse} · 待跑 ${counts.pending} · 中断 ${counts.interrupted}`
        + ` · 失败 ${counts.failed} · 阻塞 ${counts.blocked}`);
      console.log(`  原因：${entry.reason}`);
    }
    console.log('');
    console.log('恢复：icolink recover apply <runId>   放弃：icolink recover drop <runId>');
    return;
  }

  const runId = rest[1];
  if (!runId) {
    console.error(`用法：icolink recover ${action} <runId>`);
    process.exitCode = 1;
    return;
  }

  if (action === 'drop') {
    core.recovery.drop(runId);
    console.log(`已放弃恢复 ${runId}，检查点已删除。`);
    return;
  }

  if (action === 'apply') {
    try {
      const result = await core.recovery.recover(runId, {
        force: flags.force === true,
        reason: '命令行手动恢复',
      });
      if (result.needsConfirmation) {
        console.error(`需要确认：${result.error}`);
        console.error(`确认这一步可以重跑后再执行：icolink recover apply ${runId} --force`);
        process.exitCode = 1;
        return;
      }
      if (result.nothing) {
        console.log(`无需恢复：${result.plan.reason}`);
        return;
      }
      console.log(`已恢复为运行 ${result.run.id}`);
      console.log(`复用 ${result.plan.reuse.length} 个已完成节点，重跑 `
        + `${result.plan.interrupted.length + result.plan.failed.length + result.plan.pending.length} 个`);
      return;
    } catch (error) {
      console.error(error?.message || error);
      process.exitCode = 1;
      return;
    }
  }

  console.error(`未知子命令：${action}（可用：list / apply / drop）`);
  process.exitCode = 1;
}

/**
 * 工作流模板管理（A-403）。
 *
 * 与「从运行保存」互补：这里是「已有模板的查看/导入导出/运行」，
 * 保存模板走界面或 HTTP（POST /api/runs/:id/workflow）。
 */
async function commandWorkflows(argv) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();

  if (action === 'list') {
    const list = core.workflows.list();
    if (!list.length) {
      console.log('还没有工作流模板。可以先用一次运行跑通流程，再在界面里「保存为模板」。');
      return;
    }
    for (const item of list) {
      console.log(`${item.id}  ${item.name}  · v${item.version} · ${item.tasks} 个节点 · ${item.mode}`);
    }
    return;
  }

  if (action === 'show') {
    const template = core.workflows.get(rest[1]);
    if (!template) {
      console.error(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(template, null, 2));
    return;
  }

  if (action === 'save') {
    // 与界面/HTTP 的同一条路径：读原始记录，任务描述不被 publicGraph 截断。
    const runId = rest[1];
    const run = core.store.get(runId);
    if (!run) {
      console.error(`找不到这次运行：${runId || '(未指定)'}`);
      process.exitCode = 1;
      return;
    }
    const raw = core.store.storage?.readRun?.(runId) || run;
    // 与 HTTP 同一条路径：模板跑出来的运行带着设计图，优先用它，
    // 否则验证/条件/文件节点会被抹成普通任务。
    const design = raw?.design;
    const graph = design && Array.isArray(design.tasks) && design.tasks.length
      ? design
      : raw?.graph;
    if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
      console.error('这次运行没有任务图，无法保存为模板（广播/接力模式没有图）。');
      process.exitCode = 1;
      return;
    }
    const result = core.workflows.create({
      name: typeof flags.name === 'string' && flags.name.trim() ? flags.name : `运行 ${runId} 的流程`,
      description: String(run.prompt || '').slice(0, 200),
      defaults: {
        harnesses: run.harnessIds,
        mode: run.mode === 'resume' ? 'lead' : run.mode,
        rounds: run.rounds,
        synthesize: run.synthesize,
        timeoutSec: run.timeoutMs ? Math.round(run.timeoutMs / 1000) : 0,
        budget: run.budget ? { policy: run.budget.policy, limits: run.budget.limits } : null,
      },
      promptTemplate: String(run.prompt || ''),
      graph: { tasks: graph.tasks },
    }, { harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id) });
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(`已保存为 ${result.workflow.id} · ${result.workflow.name}`);
    console.log(`用 icolink workflows run ${result.workflow.id} 重跑`);
    return;
  }

  if (action === 'export') {
    const result = core.workflows.exportOne(rest[1]);
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    const body = JSON.stringify(result.document, null, 2);
    if (typeof flags.out === 'string' && flags.out) {
      fs.writeFileSync(flags.out, body, 'utf8');
      console.log(`已导出到 ${flags.out}`);
      return;
    }
    console.log(body);
    return;
  }

  if (action === 'import') {
    const file = rest[1];
    if (!file) {
      console.error('用法：icolink workflows import <文件>');
      process.exitCode = 1;
      return;
    }
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      console.error(`读取失败：${error?.message || error}`);
      process.exitCode = 1;
      return;
    }
    const result = core.workflows.importOne(raw, {
      harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id),
    });
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(`已导入 ${result.workflow.id} · ${result.workflow.name}${result.renamed ? '（id 冲突，已另起）' : ''}`);
    return;
  }

  if (action === 'copy' || action === 'rm') {
    const id = rest[1];
    if (!id) {
      console.error(`用法：icolink workflows ${action} <id>`);
      process.exitCode = 1;
      return;
    }
    const result = action === 'copy'
      ? core.workflows.copy(id, { harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id) })
      : core.workflows.remove(id);
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(action === 'copy'
      ? `已复制为 ${result.workflow.id} · ${result.workflow.name}`
      : `已删除 ${id}`);
    return;
  }

  if (action === 'run') {
    const template = core.workflows.get(rest[1]);
    if (!template) {
      console.error(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    let params = {};
    if (flags.params !== undefined) {
      try {
        params = JSON.parse(String(flags.params));
      } catch {
        console.error('--params 需要一段 JSON，例如 --params \'{"target":"登录模块"}\'');
        process.exitCode = 1;
        return;
      }
    }
    const rendered = renderTemplate(template, params, {
      // 子工作流在渲染阶段展开，模板库是唯一事实来源：CLI 也得给 resolve，
      // 否则「引用了存在的模板」会被当成「模板已删除」，命令直接失败。
      resolve: (id) => core.workflows.get(id),
    });
    if (!rendered.ok) {
      console.error(rendered.stage === 'expand'
        ? `子工作流无法展开：${rendered.problems.join('；')}`
        : `参数不合法：${rendered.problems.join('；')}`);
      process.exitCode = 1;
      return;
    }
    const harnessIds = typeof flags.with === 'string' && flags.with
      ? String(flags.with).split(',').map((item) => item.trim()).filter(Boolean)
      : rendered.harnessIds;
    if (!harnessIds.length) {
      console.error('这个模板没有默认 Harness，请用 --with 指定');
      process.exitCode = 1;
      return;
    }
    const run = await core.orchestrator.start({
      prompt: rendered.prompt,
      harnessIds,
      mode: rendered.mode,
      cwd: typeof flags.cwd === 'string' ? flags.cwd : undefined,
      rounds: rendered.rounds,
      synthesize: rendered.synthesize,
      timeoutMs: rendered.timeoutMs,
      budget: rendered.budget,
      graph: rendered.graph,
    });
    console.log(`  运行 ${run.id} · ${run.mode} · 模板 ${template.id} v${template.version}`);
    const final = await waitForRun(core, run.id);
    console.log('');
    console.log(`  状态 ${final.state}${final.outcome ? ` (${final.outcome})` : ''}${final.note ? ` · ${final.note}` : ''}`);
    for (const step of final.steps) {
      console.log('');
      console.log(`--- ${step.name} · ${step.state}${step.error ? ` · ${step.error}` : ''} ---`);
      console.log(String(step.output || '（无输出）').slice(0, 20000));
    }
    core.store.persist();
    return;
  }

  console.error(`未知子命令：${action}（可用：list / show / save / run / export / import / copy / rm）`);
  process.exitCode = 1;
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
  if (command === 'mcp-clients') return commandMcpClients(argv);
  if (command === 'workflows') return commandWorkflows(argv);
  if (command === 'recover') return commandRecover(argv);
  if (command === 'audit') return commandAudit(argv);
  if (command === 'triggers') return commandTriggers(argv);
  if (command === 'mcp') {
    const { flags } = parseArgs(argv);
    // 关键：区分「没提供」与「提供了但是空」。`--client=` 与 `ICOLINK_MCP_CLIENT=' '`
    // 如果都当成「没指定」，就会回落到读写全开的 default——用户以为自己配了
    // 一个受限身份，实际什么都没限制。
    const hasFlag = Object.hasOwn(flags, 'client');
    if (hasFlag && (typeof flags.client !== 'string' || !flags.client.trim())) {
      console.error('--client 需要一个客户端 id（不能为空）；先用 icolink mcp-clients list 查看');
      process.exitCode = 1;
      return;
    }
    const envId = process.env.ICOLINK_MCP_CLIENT;
    if (!hasFlag && envId !== undefined && !String(envId).trim()) {
      console.error('ICOLINK_MCP_CLIENT 已设置但为空；要么删掉它，要么填一个客户端 id');
      process.exitCode = 1;
      return;
    }
    // 环境变量是给「客户端配置里只能设 env、不方便改命令」的场景留的；
    // 命令行优先。
    const clientId = hasFlag ? flags.client.trim() : String(envId || '').trim();
    // MCP 也是长驻入口：启动时清一次过期审计（createCore 默认不再 prune，
  // 否则 `audit list` 这类只读命令会先删掉自己要列出的证据）。
  const mcpCore = createCore();
  try {
    mcpCore.audit?.prune?.();
  } catch {
    /* 清理失败不影响 MCP 启动 */
  }
  return startMcpServer({ core: mcpCore, clientId });
  }
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`启动失败：${error?.message || error}`);
  process.exitCode = 1;
});
