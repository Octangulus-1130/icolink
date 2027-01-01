#!/usr/bin/env node
import process from 'node:process';
import { createCore } from '../src/core.js';
import { startMcpServer } from '../src/mcp.js';
// CLI 的 run 子命令只用到终态判断：等待循环和最终输出都跟着统一状态走，
// 否则命令行会一直等一个已经结束的运行（状态名改了，旧字符串比较永远为假）。
import { commandBudget } from './commands/budget.js';
import { commandRecover } from './commands/recover.js';
import { commandTriggers } from './commands/triggers.js';
import { commandAutomations } from './commands/automations.js';
import { commandInbox } from './commands/inbox.js';
import { commandNodes } from './commands/nodes.js';
import { commandAudit } from './commands/audit.js';
import { commandMcpClients } from './commands/mcp-clients.js';
import { commandWorkflows } from './commands/workflows.js';
import { commandDrafts, commandThreads } from './commands/drafts.js';
import { commandRun, commandResume } from './commands/run.js';
import { commandApp, commandBranch, commandList, commandPruneBranches } from './commands/workspaces.js';
import { commandBackup, commandRestore } from './commands/backup.js';
import { commandDoctor } from './commands/doctor.js';
import { commandRuns } from './commands/runs.js';
import { commandStats } from './commands/stats.js';
import { commandScores } from './commands/scores.js';
import { commandKnowledge } from './commands/knowledge.js';
import { commandDiagnostics } from './commands/diagnostics.js';
import { commandCompat } from './commands/compat.js';
import { commandEval } from './commands/eval.js';
import { waitForRun } from './wait-run.js';

const VALUE_FLAGS = new Set([
  'cwd',
  'with',
  'mode',
  'rounds',
  'timeout',
  'plan-fallback',
  'seconds',
  'note',
  'prompt',
  'keep',
  'days',
  'ids',
  // MCP 客户端管理（A-402）
  'client',
  'name',
  'harnesses',
  'projects',
  'modes',
  'actions',
  'workflow-actions',
  'workflow-ids',
  'workflow-projects',
  'workflow-confirm',
  'roots',
  'confirm',
  'max-active',
  'rate',
  'params',
  'out',
  'every',
  'paths',
  'project',
  'max-runs',
  'min-interval',
  'secret',
  'debounce',
  'type',
  'reason',
  // 审计（A-410）
  'run',
  'harness',
  'outcome',
  'q',
  'format',
  'from',
  'to',
  'limit',
  // 阶段 D 只读子命令与模板检索/版本管理
  'query',
  'domain',
  'risk',
  'tag',
  'category',
  'version',
  'days',
  'workspace',
  'thread',
  'threadId',
  'runId',
  'projectId',
  'type',
  'stage',
  'verification',
  'cursor',
  'includeTrials',
  // Harness 评分筛选
  'bucket',
  'role',
  'mode',
  'source',
  'harnessId',
  'revision',
  'file',
  // Phase 2 草稿改图/版本 CLI
  'instruction',
  'text',
  'selected',
  'target',
  'request-id',
  'rev',
  'plan-mode',
  'module',
  // Phase 4 自动化/收件箱/节点
  'sandbox',
  'action',
  'decision',
  'item',
  'node',
  'event-id',
  'harness',
  'kind',
  'state',
  'limits',
  'content',
  'automation',
  'states',
  'budget',
  'filter',
  'workflow',
  'input',
]);

const HELP = `icolink · 本地多 Harness 协作台

用法
  icolink app [--dev]                       以桌面应用方式启动（默认）
  icolink list [--json]                     列出本机 Harness 及安装状态
  icolink compat matrix [--json]            只读兼容矩阵：版本/能力证据计数/解析降级/诊断指引
  icolink eval list [--json]                只读列出本地评测实验室固化任务集（合成数据，不执行模型）
  icolink eval report --input <fixture.json> [--json]  读取离线结果 fixture 生成可复现基准报告（不联网/不写运行）
  icolink doctor [--json]                   体检：数据目录、配置、Harness、备份、磁盘、触发器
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
  icolink automations list|show|add|enable|disable|pause|resume|run|test|history|rm
                                            自动化总览与操作（triggers 兼容别名保留）
  icolink inbox list [--kind ...] [--state pending|all] [--json]
  icolink inbox resolve <itemId> --action ... [--note ...] --yes
  icolink nodes approve|reject|rerun|reassign|steer <runId> <nodeId> --confirm [--note ...] [--json]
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
  icolink backup [--out 目录] [--json]      备份 ~/.icolink（配置、运行、工作流、触发器、审计）
  icolink restore <备份目录> --yes          从备份恢复（先退出应用；当前数据会自动保留一份）
  icolink workflows list [--query 词] [--domain 领域] [--risk low|medium|high] [--tag 标签] [--json]
                                            列出工作流模板（可检索/筛选）
  icolink workflows show <id>               查看一份模板的完整 JSON
  icolink workflows examples [--query 词] [--category 分类] [--domain 领域] [--risk ...] [--tag ...] [--json]
                                            列出内置示例（只读静态，不创建模板）
  icolink workflows run <id> [--params '{"k":"v"}'] [--with 甲,乙] [--cwd .]
                                            按模板启动一次运行
  icolink workflows test <id> [--params '{"k":"v"}']  模拟测试（不启动真实 Harness/stats 隔离）
  icolink workflows trial <id> [--params '{"k":"v"}'] 真实 Harness 试运行（kind=trial，不计入正式统计）
  icolink workflows save <runId> [--name 名字]  把一次运行的任务图保存为模板
  icolink workflows export <id> [--out 文件] 导出模板（省略 --out 打印到 stdout）
  icolink workflows import <文件>            导入模板
  icolink workflows history <id> [--json]    查看版本历史（含版本备注/恢复来源）
  icolink workflows compare <id> [--from N] [--to N] [--json]  对比两个版本
  icolink workflows preview <id|文件> [--params '{"k":"v"}'] [--json]  预演设计图（不落盘、不启动）
  icolink workflows restore <id> --version N [--note "备注"] [--json]
                                            从旧版本恢复为新版本（不改写历史）
  icolink workflows copy <id>               复制模板
  icolink workflows rm <id>                 删除模板
  icolink runs list [--query 词] [--project prj_x] [--mode M] [--from ISO] [--to ISO]
                    [--limit N] [--cursor C] [--includeTrials] [--json]  只读列出/搜索历史运行
  icolink runs show <runId> [--json]        只读查看一次运行（脱敏，不回显密钥/敏感正文）
  icolink runs compare <runIdA> <runIdB> [--json]  只读对比两次运行
  icolink runs compare --ids <a,b,c[,d]> [--matrix] [--json]  只读并排对比 2–4 次运行（矩阵/任务对齐/产物 diff/同题族）
  icolink stats [--days 30] [--from ISO] [--to ISO] [--project prj_x] [--json]
                                            只读统计（与 /api/stats 同源）
  icolink scores [--harness id] [--bucket key] [--role maker|checker|verifier|synthesizer|lead]
                 [--mode lead] [--days N] [--from ISO] [--to ISO] [--project prj_x]
                 [--source auto|derived|aggregate] [--includeTrials 0|1] [--json]
                                            只读 Harness 实证评分卡（仅展示，不影响派活）
  icolink scores explain <harness> [--bucket key] [--role ...] [--days N] [--json]
                                            只读评分解释（维度公式/先验与实证权重/样本摘要）
  icolink scores calibration|calibrate [--harness id] [--bucket key] [--role ...] [--mode ...]
                 [--days N] [--from ISO] [--to ISO] [--project prj_x] [--json]
                                            只读校准/评估报告（样本充足度/先验vs实证/探索/留出/费用未知）
  icolink knowledge search --run <runId>|--project <prj_x>|--workspace <目录>|--thread <runId>
                    [--query 词] [--type ...] [--stage draft|confirmed]
                    [--verification ...] [--from ISO] [--to ISO] [--limit N] [--json]
                                            只读知识检索（必须指定范围）
  icolink knowledge list <runId> [--json]   只读列出某次运行的知识条目
  icolink diagnostics [--out 文件] [--json] 本地生成脱敏诊断包（不上传）
  icolink mcp [--client <id>]               以 MCP stdio 服务运行（供其他 Agent 调用）
  icolink mcp-clients list                  列出已配置的 MCP 客户端与其权限
  icolink mcp-clients show <id>             查看一个客户端的完整权限
  icolink mcp-clients add <id> [选项]        新增/更新一个客户端
       [--name 显示名] [--harnesses claude,codex|*] [--projects prj_x,*]
       [--modes broadcast,lead] [--actions read,dispatch,workflow:read,workflow:run]
       [--workflow-actions workflow:read,workflow:run] [--workflow-ids wf_x,wf_y]
       [--workflow-projects prj_x,*] [--workflow-confirm true|false]
       [--roots 目录,目录] [--max-active 8] [--rate 30] [--confirm true|false]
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

/**
 * 桌面应用入口。electron.exe 是 GUI 子系统程序，从快捷方式拉起不会闪控制台，
 * 这里只负责把它从 npm 安装的位置找出来并送进项目根目录。
 */
// eslint-disable-next-line complexity -- 命令行子命令分发表，线性条件集中维护。
async function main() {
  const [command = 'app', ...argv] = process.argv.slice(2);
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (command === 'app') return commandApp(argv, { parseArgs });
  if (command === 'list') return commandList(argv, { parseArgs });
  if (command === 'compat') return commandCompat(argv, { parseArgs });
  if (command === 'eval') return commandEval(argv, { parseArgs });
  if (command === 'doctor') return commandDoctor(argv, { parseArgs });
  if (command === 'run') return commandRun(argv, { parseArgs });
  if (command === 'branch') return commandBranch(argv, { parseArgs });
  if (command === 'resume') return commandResume(argv, { parseArgs });
  if (command === 'budget') return commandBudget(argv, { parseArgs });
  if (command === 'prune-branches') return commandPruneBranches(argv, { parseArgs });
  if (command === 'mcp-clients') return commandMcpClients(argv, { parseArgs });
  if (command === 'workflows') return commandWorkflows(argv, { parseArgs });
  if (command === 'drafts') return commandDrafts(argv, { parseArgs });
  if (command === 'threads') return commandThreads(argv, { parseArgs });
  if (command === 'runs') return commandRuns(argv, { parseArgs });
  if (command === 'stats') return commandStats(argv, { parseArgs });
  if (command === 'scores') return commandScores(argv, { parseArgs });
  if (command === 'knowledge') return commandKnowledge(argv, { parseArgs });
  if (command === 'diagnostics') return commandDiagnostics(argv, { parseArgs });
  if (command === 'recover') return commandRecover(argv, { parseArgs });
  if (command === 'audit') return commandAudit(argv, { parseArgs });
  if (command === 'backup') return commandBackup(argv, { parseArgs });
  if (command === 'restore') return commandRestore(argv, { parseArgs });
  if (command === 'triggers') {
    const sub = argv[0] || 'list';
    if (['show', 'pause', 'resume', 'test', 'history', 'run', 'cancel-last', 'update'].includes(sub)) {
      return commandAutomations(argv, { parseArgs, waitForRun });
    }
    return commandTriggers(argv, { parseArgs, waitForRun });
  }
  if (command === 'automations') return commandAutomations(argv, { parseArgs, waitForRun });
  if (command === 'inbox') return commandInbox(argv, { parseArgs });
  if (command === 'nodes') return commandNodes(argv, { parseArgs });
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
    // MCP 工具派活走同步 findHarness；先让探测（含全机扫描）填好进程内缓存。
    await mcpCore.config.listHarnessesAsync().catch(() => {});
    return startMcpServer({ core: mcpCore, clientId });
  }
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`启动失败：${error?.message || error}`);
  process.exitCode = 1;
});
