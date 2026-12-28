import path from 'node:path';
import os from 'node:os';
import { CONFIG_FILE, ConfigStore } from './config.js';
import { Store } from './store.js';
import { AuditLog } from './audit/log.js';
import { createAuditSink } from './audit/from-store.js';
import { Board } from './board.js';
import { Orchestrator } from './orchestrator.js';
import { createBridge } from './bridge.js';
import { ArtifactManager } from './artifacts/manager.js';
import { KnowledgeStore } from './knowledge-store.js';
import { ProjectStore } from './projects.js';
import { ProjectUsageStore } from './project-usage.js';
import { ScoreLedger } from './harness-score/ledger.js';
import { ProjectShareStore } from './projects/shares.js';
import { WorkspaceStore } from './workspace.js';
import { WorkflowStore } from './workflows/store.js';
import { CheckpointStore, RecoveryManager } from './recovery.js';
import { TriggerStore } from './triggers/store.js';
import { TriggerManager } from './triggers/manager.js';
import { DraftStore, ThreadStore } from './drafts/store.js';
import { isTerminal } from './status.js';
import { readSanitizedRun } from './store/sanitizers.js';
import { HOME_DATA_DIR } from './util.js';
import { cleanupDeadClaims } from './run-claim.js';

/** C5-1：启动时顺手清掉崩溃遗留的死亡重跑占位（活占位不动；目录不存在不创建）。 */
function cleanupStaleRunClaims(sessionsFile) {
  try {
    cleanupDeadClaims({ dataDir: path.dirname(sessionsFile) });
  } catch {
    /* 占位清理失败不阻断启动；下一次获取重跑时仍按 PID 回收 */
  }
}

/** HTTP 服务、MCP 服务与 CLI 共用同一套装配，避免三处各写一遍。 */
export function createCore({
  configFile = CONFIG_FILE,
  sessionsFile = path.join(HOME_DATA_DIR, 'sessions.json'),
  boardRoot,
  // 能力画像单独可注入：测试和冒烟不该往真实的 ~/.icolink 里写探测结果。
  capabilitiesFile,
  // 启动时是否顺手清一次过期审计。**默认 false**：createCore 被所有只读命令
  // 共用，`audit list` 不该在打印清单前先删证据；长驻入口（HTTP/MCP 服务）
  // 监听成功后各自调用一次 audit.prune()。
  autoPruneAudit = false,
} = {}) {
  const config = new ConfigStore(configFile, capabilitiesFile);
  // 转换层与配置互相需要：它要问 config「这个 Harness 的上游是哪个地址」，
  // config 又要能问它「本机端点是什么」。用闭包把两边接上，谁都不持有对方。
  const bridge = createBridge({ getUpstream: (id) => config.bridgeUpstream(id) });
  config.attachBridge(bridge);
  // 现在就起来：等编排层要发车时再去 listen，第一次运行会赶上「还没端上」的窗口。
  // 端口由系统分配、只听回环，监听本身也 unref 过，不会拖住一次性命令。
  bridge.start().catch((error) => {
    console.error('[icolink] 协议转换层没能启动：', error?.message || error);
  });

  // 保留策略（P-301）来自设置：以前是写死的 40 条，用户改不动，
  // 统计也就永远只能看到最近 40 条。改设置之后由 server 层调 store.setRetention。
  const store = new Store(sessionsFile, {
    maxRuns: config.settings.historyRetentionRuns,
    eventsSettings: () => config.settings.events,
  });
  // 审计流（A-410）必须在 adoptOrphanRuns **之前**挂上：孤儿收尾本身
  // 就是要审计的事件（「上次崩在中途」是整份日志里最该留下的一条）。
  // 挂晚一步，这条记录就只能在这次启动里看着内存里的 run 发呆。
  const audit = new AuditLog(path.join(path.dirname(sessionsFile), 'audit'), {
    retentionDays: config.settings.auditRetentionDays,
    home: os.homedir(),
    roots: config.settings.workspaceRoots,
  });
  store.observer = createAuditSink({ audit });
  if (autoPruneAudit) {
    try {
      // 启动时清一次：保留策略改了要生效、超期文件也不该等到月底才走。
      audit.prune();
    } catch (error) {
      console.warn('[icolink] 审计清理没有完成：', error?.message || error);
    }
  }
  // 项目（P-309）与运行记录同一个数据目录。项目是配置，整份读写；
  // 全局工作区根由 config 提供，项目只能在其中收窄。
  const projects = new ProjectStore(path.join(path.dirname(sessionsFile), 'projects.json'), {
    globalRoots: () => config.settings.workspaceRoots,
  });
  try {
    projects.ensureDefault();
  } catch (error) {
    // 项目文件损坏且无法备份时不阻断启动：没有项目仍能跑「未指定项目」的运行。
    console.warn('[icolink] 项目列表没有初始化：', error?.message || error);
  }
  // P1-3 阶段 A1：项目/工作区周月累计账本（与运行记录同目录，独立文件有界持久化）。
  const projectUsage = new ProjectUsageStore(path.join(path.dirname(sessionsFile), 'project-usage.json'));
  // 批次 1b：Harness 评分聚合账本（<数据目录>/scores/aggregate.json，只存计数/加权和，无正文）。
  const scoreLedger = new ScoreLedger({ dataDir: path.dirname(sessionsFile) });
  // 跨项目共享（A-409）：显式授权单独一份文件。默认没有任何共享；
  // 运行要读别的项目数据，必须逐条引用这里建好的授权。
  const projectShares = new ProjectShareStore(path.join(path.dirname(sessionsFile), 'project-shares.json'), {
    projects,
    globalRoots: () => config.settings.workspaceRoots,
  });
  try {
    projectShares.load();
  } catch (error) {
    console.warn('[icolink] 跨项目共享授权没有加载：', error?.message || error);
  }
  // 上次退出时还没跑完的运行，这一次不可能还活着：控制器都在旧进程里，
  // 新进程内存中一个都没有。可它落盘的 status 仍是 running/queued，界面上会
  // 一直在「运行中」，发送按钮永远解锁不了，点停止也救不回来（cancel 只写 note，
  // 因为那一步的状态还是 running）。进程启动时统一收敛掉，是唯一能自愈的时机。
  // 注意：页面重载（切换语言）不会走到这里，所以 restoreActiveRun 不受影响。
  store.adoptOrphanRuns('上次退出时这次运行没有收尾');
  cleanupStaleRunClaims(sessionsFile);

  const board = new Board(boardRoot ? { root: boardRoot } : {});
  // 知识条目持久化目录（P1-1）：<数据目录>/knowledge，与运行记录同目录，
  // 默认保留最近 200 次，路径与大小都有硬上限。
  const knowledgeStore = new KnowledgeStore(path.join(path.dirname(sessionsFile), 'knowledge'));
  // 工作空间快照（P-308）与运行记录同目录：一次运行一份，冻结后只读。
  const workspaces = new WorkspaceStore(path.join(path.dirname(sessionsFile), 'workspaces'));
  // 产物索引与运行记录放在同一个数据目录下：索引只存元数据，文件仍在用户的
  // 工作区里。resolveRoots 每次重新读配置——删掉一个工作区之后，旧产物的
  // 预览要立刻被拒绝；只有那次运行确实被授予完全访问时，它的 cwd 才例外。
  const artifacts = new ArtifactManager({
    file: path.join(path.dirname(sessionsFile), 'artifacts', 'index.json'),
    resolveRoots: () => config.settings.workspaceRoots,
    // 返回那条运行被授权的 cwd，而不是布尔值：产物层需要知道「加哪个根」，
    // 只给 true 就只能去信索引里的 root——那是一个可被手工改写的字段。
    // 同时要求「完全访问」这个能力开关仍然开着：关掉之后连旧运行也不再放行。
    isRunRootAllowed: (runId) => {
      // 内存里只留最近 40 条运行；超过窗口的历史运行要从磁盘记录补读，
      // 否则它会「索引还在、产物全部 403」——一个很难解释的静默失效。
      const run = readSanitizedRun(store, runId);
      if (!run || run.permission?.mode !== 'full') return '';
      if (config.settings.allowFullAccess !== true) return '';
      return run.cwd || '';
    },
    // 传函数：用户在设置里改了保留天数，下次 prune 立刻生效，不必重启。
    retentionDays: () => config.settings.artifactRetentionDays,
  });
  // 启动时按保留策略裁一次索引。只删元数据，不碰任何文件。
  // 保护只覆盖「还没跑完」的运行：已经结束的运行如果仍然被保护，
  // 30 天的保留策略对最近 40 条永远不会生效。
  try {
    artifacts.prune({
      protectedRunIds: [...store.runs.values()].filter((run) => !isTerminal(run.state)).map((run) => run.id),
    });
  } catch (error) {
    // 索引写在只读目录 / 磁盘满不该让整个应用起不来。元数据可以重建，
    // 启动失败不行。
    console.warn('[icolink] 产物索引没有按保留策略裁剪：', error?.message || error);
  }

  // 工作流模板（A-403）与运行记录同目录，但独立文件：模板是配置，不是历史。
  const workflows = new WorkflowStore(path.join(path.dirname(sessionsFile), 'workflows.json'));
  try {
    const loaded = workflows.load();
    if (loaded.blocked) {
      console.warn('[icolink] 工作流模板文件无法读写，本次以空表运行');
    }
  } catch (error) {
    console.warn('[icolink] 工作流模板没有加载：', error?.message || error);
  }

  // 检查点（A-406）与运行记录同目录，但独立成目录：崩溃时 sessions.json
  // 可能正写着，检查点必须能独立、原子地更新；跑完也就该删，不占历史空间。
  const checkpoints = new CheckpointStore(path.join(path.dirname(sessionsFile), 'checkpoints'));
  const orchestrator = new Orchestrator({
    store,
    config,
    board,
    bridge,
    projects,
    checkpoints,
    // A-409：跨项目共享授权必须装配进编排层，否则所有 imports 都会被当成
    // 「跨项目共享没有初始化」而 409。
    projectShares,
    // B-01/B-02：产物索引注入编排层，校验产物引用时复用其已记录 sha256，
    // 不重新扫描整棵文件树；其它未注入时编排层会从运行产物路径安全推导。
    artifacts,
    // P1-1：知识条目持久化；重启后知识查询与人工核验从磁盘恢复。
    knowledgeStore,
    // P1-2：跨进程取消标记通道与运行记录同目录。
    dataDir: path.dirname(sessionsFile),
    projectUsage,
    scoreLedger,
    audit,
  });
  // 恢复执行者：默认不自动开跑（一个只读命令不该启动一队 CLI），只提供
  // 「识别 + 一键恢复」。开关来自设置（`autoResume`），由常驻服务在监听成功后
  // 读一次；一次性 CLI 命令不走那条路，也就不会替用户起进程。
  const recovery = new RecoveryManager({
    store,
    orchestrator,
    checkpoints,
    autoResume: config.settings.autoResume === true,
    // 次数来自设置：确定性失败（执行者全卸载之类）不该每次启动都重试一遍。
    maxAutoAttempts: config.settings.maxAutoAttempts,
  });
  // 触发器（A-405）：配置一份独立文件；调度器在这里创建但不自动启动——
  // 由 startServer 在监听成功后调 start()，一次性 CLI 命令不会排上定时器。
  const triggers = new TriggerStore(path.join(path.dirname(sessionsFile), 'triggers.json'));
  try {
    triggers.load();
  } catch (error) {
    console.warn('[icolink] 触发器没有加载：', error?.message || error);
  }

  // Phase 1：草稿与线程独立文件（原子写 + 锁 + 0600 + 拒链接）；旧数据不迁移。
  const drafts = new DraftStore(path.join(path.dirname(sessionsFile), 'drafts.json'));
  try {
    const loaded = drafts.load();
    if (loaded.blocked) console.warn('[icolink] 草稿存储文件无法读写，本次以空表运行');
  } catch (error) {
    console.warn('[icolink] 草稿存储没有加载：', error?.message || error);
  }
  const threads = new ThreadStore(path.join(path.dirname(sessionsFile), 'threads.json'));
  try {
    const loaded = threads.load();
    if (loaded.blocked) console.warn('[icolink] 线程存储文件无法读写，本次以空表运行');
  } catch (error) {
    console.warn('[icolink] 线程存储没有加载：', error?.message || error);
  }

  const core = {
    config,
    store,
    board,
    orchestrator,
    bridge,
    artifacts,
    knowledge: knowledgeStore,
    projects,
    projectUsage,
    scoreLedger,
    workspaces,
    workflows,
    checkpoints,
    recovery,
    triggers,
    drafts,
    threads,
    audit,
    projectShares,
  };
  // 调度器要读 core 里的模板与编排层，而 core 又要把它挂出去：先建对象再挂，
  // 避免两边互相构造。
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return core;
}
