import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MODES, loginSpec } from './registry.js';
import { NETWORK_BEHAVIOR } from './network.js';
import { probeSandbox } from './sandbox/probe.js';
import { HIGH_PRIVILEGE_ENV } from './runner.js';
import { HttpError, SECURITY_HEADERS, hostAllowed, originAllowed } from './security.js';
import { defaultExportDir } from './export.js';
import { sendJson } from './http/response.js';
import { createAuditRoutes } from './routes/audit.js';
import { createExportRoutes } from './routes/export.js';
import { createGitRoutes } from './routes/git.js';
import { createTriggerRoutes } from './routes/triggers.js';
import { createInboxRoutes } from './routes/inbox.js';
import { createRecoveryRoutes } from './routes/recovery.js';
import { createWorkflowRoutes } from './routes/workflows.js';
import { createStatsRoutes } from './routes/stats.js';
import { createHarnessScoresRoutes } from './routes/harness-scores.js';
import { createWorkspaceRoutes } from './routes/workspace.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createHarnessRoutes } from './routes/harnesses.js';
import { createArtifactRoutes } from './routes/artifacts.js';
import { createShareRoutes } from './routes/shares.js';
import { createUpdateRoutes } from './routes/updates.js';
import { createUploadRoutes } from './routes/uploads.js';
import { createRunRoutes } from './routes/runs.js';
import { createThreadRoutes } from './routes/threads.js';
import { createDraftRoutes } from './routes/drafts.js';
import { createHistoryRoutes } from './routes/history.js';
import { createKnowledgeRoutes } from './routes/knowledge.js';
import { createDoctorRoutes } from './routes/doctor.js';
import { createDiagnosticsRoutes } from './routes/diagnostics.js';
import { createAppLogger } from './app-log.js';
import { createUpdateChecker } from './update-checker.js';
import { checkForUpdate } from './update.js';
import { encodeRunCursor } from './history-search.js';
import { isTerminal } from './status.js';
import { createMcpClientRoutes } from './routes/mcp-clients.js';
import { createProjectRoutes } from './routes/projects.js';
import { createBudgetRoutes } from './routes/budget.js';
import { safeEqual, HOME_DATA_DIR } from './util.js';
import { acquireWriteLease } from './data-lease.js';
import { publicRun } from './store/public-shape.js';
import { APP_ROOT, APP_VERSION } from './appinfo.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** 只认这几张静态资源，路径完全由服务端决定，不接受任何用户输入拼接。 */
export const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  // Batch 4：主入口按业务拆出的控制器，以及共用的小模块。白名单式静态路由
  // 每加一个模块都得记一处，漏一个整页就不执行——测试会兜住。
  ['/app/action-runner.js', ['app/action-runner.js', 'text/javascript; charset=utf-8']],
  ['/app/dom.js', ['app/dom.js', 'text/javascript; charset=utf-8']],
  ['/markdown.js', ['markdown.js', 'text/javascript; charset=utf-8']],
  ['/evidence-view.js', ['evidence-view.js', 'text/javascript; charset=utf-8']],
  ['/app/ui.js', ['app/ui.js', 'text/javascript; charset=utf-8']],
  ['/app/session-list.js', ['app/session-list.js', 'text/javascript; charset=utf-8']],
  ['/app/shell.js', ['app/shell.js', 'text/javascript; charset=utf-8']],
  ['/workflows/canvas.js', ['workflows/canvas.js', 'text/javascript; charset=utf-8']],
  ['/workflows/canvas-events.js', ['workflows/canvas-events.js', 'text/javascript; charset=utf-8']],
  ['/workflows/templates.js', ['workflows/templates.js', 'text/javascript; charset=utf-8']],
  ['/workflows/runtime.js', ['workflows/runtime.js', 'text/javascript; charset=utf-8']],
  ['/workflows/toolbar.js', ['workflows/toolbar.js', 'text/javascript; charset=utf-8']],
  ['/workflows/editor-dom.js', ['workflows/editor-dom.js', 'text/javascript; charset=utf-8']],
  ['/workflows/editor-state.js', ['workflows/editor-state.js', 'text/javascript; charset=utf-8']],
  ['/workflows/editor-history.js', ['workflows/editor-history.js', 'text/javascript; charset=utf-8']],
  ['/workflows/editor-lifecycle.js', ['workflows/editor-lifecycle.js', 'text/javascript; charset=utf-8']],
  ['/workflows/fields.js', ['workflows/fields.js', 'text/javascript; charset=utf-8']],
  ['/workflows/geometry.js', ['workflows/geometry.js', 'text/javascript; charset=utf-8']],
  ['/workflows/edges.js', ['workflows/edges.js', 'text/javascript; charset=utf-8']],
  ['/workflows/minimap.js', ['workflows/minimap.js', 'text/javascript; charset=utf-8']],
  ['/workflows/node-card.js', ['workflows/node-card.js', 'text/javascript; charset=utf-8']],
  ['/workflows/footer-state.js', ['workflows/footer-state.js', 'text/javascript; charset=utf-8']],
  ['/workflows/status.js', ['workflows/status.js', 'text/javascript; charset=utf-8']],
  ['/workflows/inspector.js', ['workflows/inspector.js', 'text/javascript; charset=utf-8']],
  ['/workflows/template-panel.js', ['workflows/template-panel.js', 'text/javascript; charset=utf-8']],
  ['/workflows/history-panel.js', ['workflows/history-panel.js', 'text/javascript; charset=utf-8']],
  ['/workflows/test-panel.js', ['workflows/test-panel.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/run-stream.js', ['app/controllers/run-stream.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/plan-card.js', ['app/controllers/plan-card.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/plan-card-view.js',
    ['app/controllers/plan-card-view.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/plan-card-model.js', ['app/plan-card-model.js', 'text/javascript; charset=utf-8']],
  ['/app/patch-diff.js', ['app/patch-diff.js', 'text/javascript; charset=utf-8']],
  ['/app/draft-edit-model.js', ['app/draft-edit-model.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/patch-card-view.js',
    ['app/controllers/patch-card-view.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/chat-edit.js', ['app/controllers/chat-edit.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/draft-edit.js', ['app/controllers/draft-edit.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/draft-history.js',
    ['app/controllers/draft-history.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/draft-stream.js', ['app/controllers/draft-stream.js', 'text/javascript; charset=utf-8']],
  ['/app/channel-summary.js', ['app/channel-summary.js', 'text/javascript; charset=utf-8']],
  ['/app/format.js', ['app/format.js', 'text/javascript; charset=utf-8']],
  ['/app/quality-details.js', ['app/quality-details.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/artifacts.js', ['app/controllers/artifacts.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/workspace.js', ['app/controllers/workspace.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/audit.js', ['app/controllers/audit.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/scores.js', ['app/controllers/scores.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/projects.js', ['app/controllers/projects.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/harnesses.js', ['app/controllers/harnesses.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/settings.js', ['app/controllers/settings.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/planner-onboarding.js',
    ['app/controllers/planner-onboarding.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/working-dir.js', ['app/controllers/working-dir.js', 'text/javascript; charset=utf-8']],
  ['/app/settings-nav.js', ['app/settings-nav.js', 'text/javascript; charset=utf-8']],
  ['/project-scope.js', ['project-scope.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/export.js', ['app/controllers/export.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/composer.js', ['app/controllers/composer.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/budget.js', ['app/controllers/budget.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/run-actions.js', ['app/controllers/run-actions.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/decision.js', ['app/controllers/decision.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/doctor.js', ['app/controllers/doctor.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/thread-context.js',
    ['app/controllers/thread-context.js', 'text/javascript; charset=utf-8'],
  ],
  ['/output-viewer.js', ['output-viewer.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/guide.js', ['app/controllers/guide.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/channels.js', ['app/controllers/channels.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/evidence.js', ['app/controllers/evidence.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/evidence-panels.js',
    ['app/controllers/evidence-panels.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/materials.js', ['app/controllers/materials.js', 'text/javascript; charset=utf-8']],
  // P1-1 / P1-1a：知识库检索与两次运行对比。
  ['/app/controllers/knowledge.js', ['app/controllers/knowledge.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/compare.js', ['app/controllers/compare.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/run-view.js', ['app/controllers/run-view.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  // B06 把进度计算拆成了独立模块，app.js 里有 `import ... from './progress.js'`，
  // 但这里漏登记：浏览器拿到 404 后整个 app.js 都不会执行，界面永远停在
  // 「正在连接本地服务」。白名单式静态路由的代价，就是每加一个模块都得记两处。
  ['/progress.js', ['progress.js', 'text/javascript; charset=utf-8']],
  // A-404：编辑器拆成「纯模型 + DOM」两个模块，同样要登记。
  ['/workflows.js', ['workflows.js', 'text/javascript; charset=utf-8']],
  // A-405：触发器视图与编辑器一样是独立模块。
  ['/triggers.js', ['triggers.js', 'text/javascript; charset=utf-8']],
  ['/triggers-view.js', ['triggers-view.js', 'text/javascript; charset=utf-8']],
  ['/triggers-controller.js', ['triggers-controller.js', 'text/javascript; charset=utf-8']],
  // Batch 6：触发器视图拆出的格式化、向导与测试结果三个模块。
  ['/triggers-format.js', ['triggers-format.js', 'text/javascript; charset=utf-8']],
  ['/trigger-test-view.js', ['trigger-test-view.js', 'text/javascript; charset=utf-8']],
  ['/workflow-model.js', ['workflow-model.js', 'text/javascript; charset=utf-8']],
  ['/node-explain.js', ['node-explain.js', 'text/javascript; charset=utf-8']],
  ['/examples.js', ['examples.js', 'text/javascript; charset=utf-8']],
  // C03–C05：视图与交互继续拆模块，静态表必须同步；漏一个整页就不执行。
  ['/run-views.js', ['run-views.js', 'text/javascript; charset=utf-8']],
  ['/trigger-draft.js', ['trigger-draft.js', 'text/javascript; charset=utf-8']],
  ['/trigger-status.js', ['trigger-status.js', 'text/javascript; charset=utf-8']],
  ['/trigger-health.js', ['trigger-health.js', 'text/javascript; charset=utf-8']],
  ['/pointer-gesture.js', ['pointer-gesture.js', 'text/javascript; charset=utf-8']],
  ['/workflow-preview.js', ['workflow-preview.js', 'text/javascript; charset=utf-8']],
  // UI-04：错误诊断是独立模块。白名单漏一个，整个 app.js 都不会执行。
  ['/diagnostics.js', ['diagnostics.js', 'text/javascript; charset=utf-8']],
  // P0-1：原始输出安全查看器（本地按需读取、纯文本渲染）。
  ['/raw-output.js', ['raw-output.js', 'text/javascript; charset=utf-8']],
  // UI-01：未保存三选一被视图与编辑器共用，同样要登记。
  ['/unsaved.js', ['unsaved.js', 'text/javascript; charset=utf-8']],
  // UI-01：危险操作确认也共用同一个 dialog。
  ['/confirm.js', ['confirm.js', 'text/javascript; charset=utf-8']],
  // 全语言：服务端错误码的英文文案。
  ['/error-i18n.js', ['error-i18n.js', 'text/javascript; charset=utf-8']],
  // 批次 1a：常驻双视窗 / store / 只读运行画布 / 检查器 / 命令面板。
  ['/styles/workbench.css', ['styles/workbench.css', 'text/css; charset=utf-8']],
  ['/styles/workbench-inspector.css', ['styles/workbench-inspector.css', 'text/css; charset=utf-8']],
  ['/styles/redesign.css', ['styles/redesign.css', 'text/css; charset=utf-8']],
  ['/styles/wb-workflow.css', ['styles/wb-workflow.css', 'text/css; charset=utf-8']],
  ['/styles/r3.css', ['styles/r3.css', 'text/css; charset=utf-8']],
  ['/styles/r4.css', ['styles/r4.css', 'text/css; charset=utf-8']],
  ['/styles/r5.css', ['styles/r5.css', 'text/css; charset=utf-8']],
  ['/styles/r5-drawers.css', ['styles/r5-drawers.css', 'text/css; charset=utf-8']],
  ['/styles/r5-knowledge.css', ['styles/r5-knowledge.css', 'text/css; charset=utf-8']],
  ['/styles/f1.css', ['styles/f1.css', 'text/css; charset=utf-8']],
  ['/styles/f2.css', ['styles/f2.css', 'text/css; charset=utf-8']],
  ['/styles/f3.css', ['styles/f3.css', 'text/css; charset=utf-8']],
  ['/styles/g1.css', ['styles/g1.css', 'text/css; charset=utf-8']],
  ['/styles/g4.css', ['styles/g4.css', 'text/css; charset=utf-8']],
  ['/styles/g5.css', ['styles/g5.css', 'text/css; charset=utf-8']],
  ['/styles/v3.css', ['styles/v3.css', 'text/css; charset=utf-8']],
  ['/app/approval-model.js', ['app/approval-model.js', 'text/javascript; charset=utf-8']],
  ['/app/ask-user-model.js', ['app/ask-user-model.js', 'text/javascript; charset=utf-8']],
  ['/app/activity-model.js', ['app/activity-model.js', 'text/javascript; charset=utf-8']],
  ['/app/approval-service.js', ['app/approval-service.js', 'text/javascript; charset=utf-8']],
  ['/app/inbox-model.js', ['app/inbox-model.js', 'text/javascript; charset=utf-8']],
  ['/app/blackboard-model.js', ['app/blackboard-model.js', 'text/javascript; charset=utf-8']],
  ['/app/finding-status.js', ['app/finding-status.js', 'text/javascript; charset=utf-8']],
  ['/app/trigger-model.js', ['app/trigger-model.js', 'text/javascript; charset=utf-8']],
  ['/app/automation-model.js', ['app/automation-model.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/approval-cards.js',
    ['app/controllers/approval-cards.js', 'text/javascript; charset=utf-8'],
  ],
  [
    '/app/controllers/ask-user-cards.js',
    ['app/controllers/ask-user-cards.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/inbox.js', ['app/controllers/inbox.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/collab-timeline.js',
    ['app/controllers/collab-timeline.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/controllers/steer.js', ['app/controllers/steer.js', 'text/javascript; charset=utf-8']],
  [
    '/app/controllers/blackboard-summary.js',
    ['app/controllers/blackboard-summary.js', 'text/javascript; charset=utf-8'],
  ],
  ['/app/drawer.js', ['app/drawer.js', 'text/javascript; charset=utf-8']],
  ['/app/store/store.js', ['app/store/store.js', 'text/javascript; charset=utf-8']],
  ['/app/store/entities.js', ['app/store/entities.js', 'text/javascript; charset=utf-8']],
  ['/app/store/selectors.js', ['app/store/selectors.js', 'text/javascript; charset=utf-8']],
  ['/app/store/sync.js', ['app/store/sync.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/workbench.js', ['app/controllers/workbench.js', 'text/javascript; charset=utf-8']],
  ['/app/controllers/wb-edit.js', ['app/controllers/wb-edit.js', 'text/javascript; charset=utf-8']],
  ['/app/graph-patch.js', ['app/graph-patch.js', 'text/javascript; charset=utf-8']],
  ['/workflows/operators.js', ['workflows/operators.js', 'text/javascript; charset=utf-8']],
  ['/app/graph/model.js', ['app/graph/model.js', 'text/javascript; charset=utf-8']],
  ['/app/graph/graph-canvas.js', ['app/graph/graph-canvas.js', 'text/javascript; charset=utf-8']],
  ['/app/graph/node-inspector.js', ['app/graph/node-inspector.js', 'text/javascript; charset=utf-8']],
  ['/app/graph/command-palette.js', ['app/graph/command-palette.js', 'text/javascript; charset=utf-8']],
  ['/app/graph/palette-actions.js', ['app/graph/palette-actions.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml; charset=utf-8']],
]);

export function generateToken() {
  return randomBytes(24).toString('base64url');
}

/**
 * 沙箱能力的对外摘要（A-407）。
 *
 * 只暴露「能不能用、用的哪个、能覆盖哪些维度」，不暴露可执行文件路径
 * （那属于本机布局，界面不需要）。探测每次现算：装完 bwrap 不必重启服务。
 */
function sandboxSummary() {
  const probe = probeSandbox();
  return {
    available: Boolean(probe.best),
    mechanism: probe.best || '',
    levels: probe.levels,
    // bwrap 有命名空间，读是白名单；sandbox-exec 只 deny 写，读是 allow default。
    // 界面必须能区分「限制写入」与「限制读取」，否则会把它当成硬隔离。
    readScope: probe.readScope || '',
    note: probe.note,
    noteEn: probe.noteEn || '',
  };
}

/**
 * /api/state 的最近运行快照（P1-1a）：仍然只发 publicRun 投影，并带上最后一页
 * 的游标，侧栏「加载更多」与搜索继续走 GET /api/runs。
 */
function stateRunsPayload(core, settings) {
  const runs = core.store.list(40).map((summary) => {
    const full = typeof core.store.get === 'function' ? core.store.get(summary.id) : null;
    return publicRun(full || summary);
  });
  // 游标锚定「已返回的终态记录里最旧的一条」：list() 会优先放入未结束运行，
  // 若用列表最后一条（可能是很旧的活跃运行）当游标，会跳过被省略的较新终态记录。
  const terminal = runs.filter((run) => isTerminal(run.state));
  const anchor = terminal.length ? terminal[terminal.length - 1] : null;
  return {
    runs,
    runsCursor: anchor ? encodeRunCursor(anchor) : '',
    history: {
      initialShown: runs.length,
      retentionRuns: Number(settings.historyRetentionRuns) || 0,
    },
  };
}

function publicAuth(harness, auth) {
  return {
    // 下面几项只用于界面呈现，不参与任何执行决策。
    authStatus: harness.authStatus || 'none',
    authMode: auth?.mode || 'none',
    // login 型已检测到的凭据来源：secret / env / config / credential；其余为空串。
    authSource: harness.authSource || '',
    authHint: auth?.hint || '',
    // env 型是必需凭据；login 型列的是可选的 API Key 变量名（留空沿用 CLI 自身配置）。
    needsKey: Array.isArray(auth?.envKeys) ? auth.envKeys : [],
    // 只有账号授权型、且本机确实找到了可执行文件，才给「打开登录终端」。
    loginAvailable: auth?.mode === 'login' && Boolean(harness.resolvedCommand),
  };
}

function publicBridge(harness) {
  return {
    baseUrlVia: harness.baseUrlVia || '',
    bridgeSuggested: harness.bridgeSuggested !== false,
    bridgeMode: harness.bridgeMode || 'auto',
    bridgeReason: harness.bridgeReason || '',
    bridgeAuto: harness.bridgeAuto === true,
    // 协议转译：applies 决定有没有这个开关，bridge 是当前开着没有。
    // 端点地址（带一次性令牌）不往外发，界面只需要知道走没走转译。
    bridgeApplies: Boolean(harness.bridgeApplies),
    bridge: Boolean(harness.bridge),
    promptTransport: harness.promptTransport === 'stdin' ? 'stdin' : 'argv',
    // 旧字段保留给还没更新的调用方；新代码只看 promptTransport。
    promptMode: harness.promptTransport === 'stdin' ? 'stdin' : 'arg',
  };
}

function publicLaunch(harness) {
  return {
    timeoutMs: harness.timeoutMs,
    command: harness.command,
    // 详情页要显示真正会被执行的那条路径，而不是预设里的短名字。
    resolvedCommand: harness.resolvedCommand || '',
    // 走安装目录定位的预设（WorkBuddy / DSH）另有入口脚本，比运行时路径更能说明问题。
    resolvedEntry: harness.resolvedEntry || '',
    args: Array.isArray(harness.args) ? harness.args : [],
    // 详情页编辑的是模板：args 已经被 {root}/{entry} 填成了真实路径，
    // 绝对路径里有空格，在表单里往返一次就会被空格拆散，所以另给一份原件。
    commandTemplate: harness.commandTemplate || harness.command || '',
    argTemplate: Array.isArray(harness.argTemplate)
      ? harness.argTemplate
      : Array.isArray(harness.args)
        ? harness.args
        : [],
    launchOverridden: Boolean(harness.launchOverridden),
  };
}

/** 这个 Harness 被授权透传的环境变量名与黑名单。只有名字，没有值。 */
function publicEnv(harness) {
  return {
    envPassthrough: Array.isArray(harness.envPassthrough) ? harness.envPassthrough : [],
    envBlocked: Array.isArray(harness.envBlocked) ? harness.envBlocked : [],
  };
}

/**
 * `/api/state` 的 Harness 投影：只给界面要用的那部分，密钥与凭据引用一概不出。
 *
 * @param {import('./types.js').HarnessProfile} harness
 */
function publicHarness(harness) {
  const auth = harness.auth || null;
  return {
    id: harness.id,
    name: harness.name,
    monogram: harness.monogram,
    detected: harness.detected,
    probeOk: harness.probeOk !== false,
    // 凭据冲突的一句话说明（多条引用指向不同密钥）。空串表示没有冲突。
    authDetail: harness.authDetail || '',
    authDetailKeys: Array.isArray(harness.authDetailKeys) ? harness.authDetailKeys : [],
    authUsesStore: Boolean(harness.authUsesStore),
    version: harness.version,
    enabled: harness.enabled,
    note: harness.note,
    experimental: Boolean(harness.experimental),
    custom: Boolean(harness.custom),
    // 输出流格式（plain / claude-json / dsh-json）：详情页据此说明解析降级提示。
    streamFormat: ['claude-json', 'dsh-json'].includes(harness.streamFormat) ? harness.streamFormat : 'plain',
    model: harness.model || '',
    // 配的模型名会不会真被用上。为 false 时前端禁用输入框、状态行改写
    // 「由 Harness 自己决定」；这种 Harness 的 model 已在 listHarnesses 里清空。
    modelApplies: harness.modelApplies !== false,
    // 模型名靠预设的 modelArgs 按次追加（codex / cursor / qwen / opencode）。
    modelViaFlag: Boolean(harness.modelArgs),
    // 模型名靠一份 --patch overlay 落地（dsh）。界面据此解释「改了会写到哪里」。
    modelViaPatch: Boolean(harness.modelPatch),
    // 自定义接口地址：baseUrlEnv 为空表示这个 CLI 没有可用的地址开关。
    baseUrl: harness.baseUrl || '',
    baseUrlEnv: harness.baseUrlEnv || '',
    modelEnv: harness.modelEnv || '',
    installRoot: harness.resolvedRoot || '',
    // 用户手选的安装目录（没选过为空串）。详情页据此展示，并允许清空恢复自动查找。
    installDir: harness.installDir || '',
    // 安装位置的来源：user / preset / scan（自动扫描锁定，与其它来源同等可用）。
    installSource: harness.installSource || '',
    // missingHint 是中文整句（向后兼容）；英文界面用稳定的 missingCode + 根目录
    // 列表在前端按当前语言拼句，不依赖穷举磁盘路径的翻译表。
    missingHint: harness.missingHint || '',
    missingCode: harness.missingCode || '',
    missingRoots: Array.isArray(harness.missingRoots) ? harness.missingRoots : [],
    // 能力自检的统计。只给数字，完整画像走 /api/harnesses/:id/capabilities。
    capabilitySummary: harness.capabilitySummary || null,
    // P1-5：列表与详情都据此展示「已验证版本 / 版本已变化建议自检 / 本地探测版本 / 未知版本」。
    compatibility: harness.compatibility || harness.capabilitySummary?.compatibility || null,
    ...publicAuth(harness, auth),
    ...publicBridge(harness),
    ...publicLaunch(harness),
    ...publicEnv(harness),
  };
}

/* ── 登录终端 ───────────────────────────────────────────── */

/**
 * cmd.exe 只有一层可用的引号：整段包双引号。
 * 双引号本身没法可靠转义（`""` 在 cmd 里的行为取决于后续解析），遇到就直接拒绝，
 * 不去猜。`%` 在引号内仍会展开变量，所以在批处理里要写成 `%%`。
 */
function cmdQuote(value) {
  const text = String(value);
  if (/["\r\n\0]/.test(text)) {
    throw new HttpError(400, '命令里含有无法安全转义的字符', 'unsafe_login_cmd');
  }
  if (!/[\s&|<>^()%!]/.test(text)) return text;
  return `"${text.replace(/%/g, '%%')}"`;
}

/** POSIX：单引号包住，内部单引号用 '\'' 断开再拼接。 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 起一个和本进程脱钩的子进程，并等到它真的被创建出来。 */
function spawnDetached(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', reject);
  });
}

/**
 * 生成登录脚本。
 *
 * 抽成纯函数是为了能直接检查引号结果——真跑一次会弹出终端窗口，
 * 不适合放进自动化验证里。
 */
export function buildLoginScript(spec, cwd, platform = process.platform) {
  if (platform === 'win32') {
    const lines = ['@echo off', 'chcp 65001 >nul'];
    if (spec.runAsNode) lines.push('set "ELECTRON_RUN_AS_NODE=1"');
    for (const [key, value] of Object.entries(spec.env || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      const text = String(value)
        .replace(/["\r\n]/g, '')
        .replace(/%/g, '%%');
      lines.push(`set "${key}=${text}"`);
    }
    lines.push(`cd /d ${cmdQuote(cwd)}`);
    lines.push([spec.command, ...spec.args].map(cmdQuote).join(' '));
    lines.push('echo.');
    lines.push('echo 完成登录后可以直接关闭这个窗口，回到 icolink 点「重新检测」。');
    return { kind: 'cmd', text: `${lines.join('\r\n')}\r\n` };
  }
  // POSIX：命令行走单引号，别拿 Windows 的规则套上去。
  // 环境变量用 `VAR=值 命令` 的前缀形式，和 Windows 那份 set 一一对应；
  // 打包后的 mac/linux 版本同样靠 ELECTRON_RUN_AS_NODE 才能跑 js 入口。
  const env = { ...(spec.env || {}) };
  if (spec.runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
  const prefix = Object.entries(env)
    .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && value != null)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(' ');
  const line = [spec.command, ...spec.args].map(shellQuote).join(' ');
  return { kind: 'sh', text: `cd ${shellQuote(cwd)} && ${prefix ? `${prefix} ` : ''}${line}` };
}

export function buildMacLoginScript(spec, cwd) {
  const base = buildLoginScript(spec, cwd, 'darwin').text;
  return [
    '#!/bin/sh',
    base,
    'echo',
    "echo '完成登录后可以直接关闭这个窗口，回到 icolink 点「重新检测」。'",
    'exec "${SHELL:-/bin/zsh}" -l',
    '',
  ].join('\n');
}

/**
 * 在真实终端里打开 CLI 的登录流程。
 *
 * 为什么必须开窗口：OAuth 与设备码都要把授权链接交给浏览器、再等回调，
 * 服务端后台进程既看不到提示也接不住交互。写一个临时脚本再 `start` 它，
 * 可以避开 cmd 那一层引号嵌套（命令里有中文路径和空格）。
 */
async function openLoginTerminal(harness, cwd) {
  const spec = loginSpec(harness);
  if (!spec) throw new HttpError(400, '这个 Harness 不需要账号登录', 'no_login');

  if (process.platform === 'win32') {
    const script = buildLoginScript(spec, cwd, 'win32');
    // 文件名带随机后缀：避免同一秒内连点两次时两次写入同一个脚本。
    const scriptPath = path.join(os.tmpdir(), `icolink-login-${randomBytes(6).toString('hex')}.cmd`);
    // 登录脚本进的是系统临时目录，同机其他用户可能读得到。
    // 现在内容不含密钥，但 preset 的 env 一旦带上敏感值就会变成落盘点，
    // 所以从一开始就按 0600 写。
    await writeFile(scriptPath, script.text, { encoding: 'utf8', mode: 0o600 });

    // 不要加 /s：它会让 cmd 按「整行只剩一层引号」的规则重新切词，
    // 而这里的 start "title" 本身就要靠引号分区，加了反而容易解析错。
    await spawnDetached(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', `start "icolink Login" cmd.exe /k "${scriptPath}"`],
      { windowsHide: false, windowsVerbatimArguments: true },
    );
    return;
  }

  // macOS：写一个 0700 的 .command 脚本，交给 /usr/bin/open -a Terminal 打开。
  // 不再经 AppleScript 拼字符串（转义规则不同，且首次会弹「控制
  // Terminal.app」的自动化授权；拒绝后静默失败）。终端执行完脚本后 `exec
  // $SHELL -l` 保留窗口看结果。
  if (process.platform === 'darwin') {
    const scriptPath = path.join(os.tmpdir(), `icolink-login-${randomBytes(6).toString('hex')}.command`);
    await writeFile(scriptPath, buildMacLoginScript(spec, cwd), {
      encoding: 'utf8',
      mode: 0o700,
      flag: 'wx',
    });
    // 登录脚本用完即删：Terminal 读取/执行脚本只需很短时间，延迟一段时间后清理，
    // 避免扩展后的登录环境变量长期留在临时目录里（Windows 脚本保持旧行为）。
    // 定时器在 spawn 之前就挂好：`/usr/bin/open` 启动失败时也要清掉这个 0700 文件。
    const cleanupTimer = setTimeout(() => {
      unlink(scriptPath).catch(() => {});
    }, 5 * 60_000);
    cleanupTimer.unref?.();
    try {
      await spawnDetached('/usr/bin/open', ['-a', 'Terminal', scriptPath]);
    } catch (error) {
      clearTimeout(cleanupTimer);
      await unlink(scriptPath).catch(() => {});
      throw error;
    }
    return;
  }

  const script = buildLoginScript(spec, cwd).text;

  // Linux：没有统一入口，按常见终端依次尝试。
  const candidates = [
    ['x-terminal-emulator', ['-e', 'bash', '-lc', `${script}; exec bash`]],
    ['gnome-terminal', ['--', 'bash', '-lc', `${script}; exec bash`]],
    ['konsole', ['-e', 'bash', '-lc', `${script}; exec bash`]],
    ['xterm', ['-e', 'bash', '-lc', `${script}; exec bash`]],
  ];
  for (const [command, args] of candidates) {
    try {
      await spawnDetached(command, args);
      return;
    } catch {
      /* 换下一个终端 */
    }
  }
  throw new HttpError(501, '没有找到可用的终端程序，请在手动终端里运行登录命令', 'no_terminal');
}

/**
 * 只读列一层目录（共享表单的「选择文件/目录」用）。
 *
 * 纯 Web 没有原生文件选择器，能做的是把「项目工作目录里有什么」如实列出来：
 * - 只读，不返回文件内容，也不接受写操作；
 * - 路径必须落在项目自己的根目录里（authorizeCwd 解析真实路径后再判）；
 * - 链接一律跳过：链接可能指到根外，展开展示等于把边界交给攻击者；
 * - `.icolink` 是内部目录（上传、会话），不列出来，避免被误共享；
 * - 一次最多 400 条，超出明确告诉调用方「还有更多」。
 */

/**
 * 这个 core 的数据目录。
 *
 * 优先用 store 的落盘索引，其次会话文件；都没有时退回 `HOME_DATA_DIR`——
 * 与 MCP 侧同一套判断。测试里的假 core 只带 `get()`，退回默认目录比「不登记」
 * 更安全：宁可多登记一份，也不要给出一条「因为找不到路径所以跳过」的口子。
 */
function dataDirOf(core) {
  const indexFile = core?.store?.storage?.indexFile;
  if (typeof indexFile === 'string' && indexFile) return path.dirname(indexFile);
  const sessionFile = core?.store?.file;
  if (typeof sessionFile === 'string' && sessionFile) return path.dirname(sessionFile);
  return HOME_DATA_DIR;
}

/**
 * 登记数据目录的写入租约；失败即**拒绝启动**。
 *
 * 以前这里失败只写一行日志就继续跑：名册上少了这个进程，备份会以为目录空闲，
 * 在服务写盘的同时复制出一份混合快照。租约拿不到只有两种原因——维护租约正在
 * 备份/恢复，或者名册目录不可写；两种都不该「先跑起来再说」。
 */
function acquireServerLease(core) {
  const dataDir = dataDirOf(core);
  try {
    return acquireWriteLease(dataDir, '桌面服务');
  } catch (error) {
    if (error?.code === 'DATA_DIR_BUSY') throw error;
    throw new Error(`无法登记数据目录 ${dataDir}：${error?.message || error}`);
  }
}

/**
 * 自动恢复（A-406）：只有设置里显式打开了 `autoResume` 才跑，且只动
 * `action === 'auto'` 的条目——需要人工确认的那些不会自己开跑。
 * 不 await：恢复要起子进程，让它和首屏探测并行，窗口先能被打开。
 */
function startAutoRecovery(core) {
  if (core.config.settings.autoResume !== true) return;
  Promise.resolve(core.recovery?.maybeAutoRecover?.())
    .then((result) => {
      if (result && !result.skipped && result.done?.length) {
        const ok = result.done.filter((item) => item.ok).length;
        console.log(`[icolink] 自动恢复：${ok}/${result.done.length} 次运行已续跑`);
      }
    })
    .catch((error) => console.error('[icolink] 自动恢复失败：', error?.message || error));
}

/**
 * 开始监听并等到端口真的绑上。
 *
 * 抽出来只为一件事：让 `startServer` 里的租约「取 → try → 失败归还」保持一目了然。
 */
function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      resolve(address && typeof address === 'object' ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * 启动本地服务。
 * 绑定 127.0.0.1，端口默认由系统分配；令牌只在主进程内交给窗口，
 * 通过 URL fragment 传递，既不打印也不落盘。
 */
// eslint-disable-next-line complexity, max-lines-per-function -- 服务装配与启动顺序集中在此
export async function startServer({ core, token, port = 0, host = '127.0.0.1', runtime = null }) {
  let boundPort = port;
  // 导出是唯一会把「整份产物」读进内存的动作。同时跑两个就是在赌内存；
  // 这里单飞，第二个请求拿到 429，等第一个结束再来。
  let exportInFlight = false;

  /**
   * 更新能力由外壳注入：打包运行时知道 resources/app 在哪、怎么重启；
   * 纯 Node / 开发目录则只能走 git。这里的默认值保证即使没人注入，
   * 「检查更新」仍然可用，只是「应用更新」会明确报不支持。
   */
  const appRuntime = {
    packaged: runtime?.packaged === true,
    version: APP_VERSION,
    appRoot: runtime?.appRoot || APP_ROOT,
    appDir: runtime?.appDir || '',
    restart: typeof runtime?.restart === 'function' ? runtime.restart : null,
    // 必须是显式的 true：没人注入 runtime（纯 Node、测试）时既没有重启能力，
    // 也不知道 appDir 在哪，此时「应用更新」应当立刻报不支持，而不是跑完
    // git pull 才让「restart 是空的」这件事在用户面前暴露。
    canUpdate: runtime?.canUpdate === true,
  };

  // P2-4：打包版（或显式开启）把服务端关键事件写入滚动日志文件；
  // 开发模式 / 测试默认不启用，避免重复混乱。日志默认脱敏、限额轮转。
  const dataDir = dataDirOf(core);
  const logWanted =
    runtime?.packaged === true || runtime?.logFile === true || process.env.ICOLINK_APP_LOG === '1';
  if (!core.appLog && logWanted) {
    try {
      core.appLog = createAppLogger({ dataDir, enabled: true });
    } catch {
      core.appLog = null;
    }
  }
  const logEvent = (level, scope, message) => {
    try {
      core.appLog?.log?.(level, scope, message);
    } catch {
      /* 日志失败不能影响请求处理 */
    }
  };

  // P1-4：应用内自动检查更新（可关闭、失败静默、不自动安装）。只在桌面入口显式
  // 要求或注入 checker 时启用；测试/纯 Node 入口默认不触网。
  let ownedUpdateChecker = null;
  if (!core.updateChecker && runtime?.updateChecker) core.updateChecker = runtime.updateChecker;
  if (!core.updateChecker && runtime?.autoUpdateCheck === true) {
    const startupDelay = Number(runtime?.updateCheckStartupDelayMs);
    ownedUpdateChecker = createUpdateChecker({
      currentVersion: APP_VERSION,
      // 可注入检查函数（测试不发真实网络）；生产默认走 update.js 的 GitHub Releases 检查。
      check:
        typeof runtime?.checkUpdate === 'function'
          ? runtime.checkUpdate
          : (version) => checkForUpdate(version),
      ...(Number.isFinite(startupDelay) && startupDelay >= 0 ? { startupDelayMs: startupDelay } : {}),
      enabled: () => core.config?.settings?.autoCheckUpdates !== false,
      onResult: (state) => {
        if (state?.hasUpdate && state.latest?.version) {
          logEvent('info', 'update', `发现新版本 ${state.latest.version}（仅提示，不自动安装）`);
        }
      },
    });
    core.updateChecker = ownedUpdateChecker;
  }
  const getUpdateChecker = () => ownedUpdateChecker || core.updateChecker || runtime?.updateChecker || null;

  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    handle(req, res)
      .catch((error) => {
        const status = error instanceof HttpError ? error.status : 500;
        const message = error instanceof HttpError ? error.message : '服务内部错误';
        if (!(error instanceof HttpError)) {
          console.error('[icolink] 未处理异常：', error?.message || error);
          logEvent('error', 'http', `未处理异常 ${error?.name || 'Error'}：${error?.message || error}`);
        }
        if (!res.headersSent && !res.destroyed) {
          // 只有 HttpError 的 code 是给用户看的；其余异常的 code 是 Node 的
          // 系统错误码（ENOENT/EACCES…），回给前端等于免费提供本机环境情报。
          const code = error instanceof HttpError ? error.code : 'internal';
          const extra =
            error instanceof HttpError && error.extra && typeof error.extra === 'object' ? error.extra : {};
          sendJson(res, status, { error: message, code, ...extra });
        } else if (!res.writableEnded && !res.destroyed) {
          // 上传超时 / 客户端断开之后连接已经没了：再 end 一次只会抛
          // ERR_STREAM_WRITE_AFTER_END，把真正的原因盖掉。
          res.end();
        }
      })
      .finally(() => {
        const target = String(req.url || '/').split('?')[0];
        const line = `[icolink] ${req.method} ${target} ${res.statusCode} ${Date.now() - startedAt}ms`;
        console.log(line);
        // 清空日志这一请求本身不再写回一条新日志：否则用户点了清空后立刻又多出一个文件。
        if (target !== '/api/logs/clear') {
          logEvent('info', 'http', `${req.method} ${target} ${res.statusCode} ${Date.now() - startedAt}ms`);
        }
      });
  });

  // Node 默认 requestTimeout 是 5 分钟。上传 64 MB 或某个接口短暂卡顿都可能
  // 撞上这条默认值；真正的上限由各接口自己的体积/超时控制负责。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.timeout = 0;

  /** 导出单飞：同一时刻只允许一个导出，避免两个包同时把内存打满。 */
  async function withExportLock(task) {
    if (exportInFlight) {
      throw new HttpError(429, '已有导出正在进行，请等它完成后再试', 'export_busy');
    }
    exportInFlight = true;
    try {
      return await task();
    } finally {
      exportInFlight = false;
    }
  }

  // 路由模块只拿到它们真正需要的东西：core 与导出锁。安全校验仍在 handle。
  const auditRoutes = createAuditRoutes({ core, withExportLock });
  const exportRoutes = createExportRoutes({ core, withExportLock });
  const gitRoutes = createGitRoutes({ core });
  const triggerRoutes = createTriggerRoutes({ core });
  const inboxRoutes = createInboxRoutes({ core });
  const recoveryRoutes = createRecoveryRoutes({ core });
  const workflowRoutes = createWorkflowRoutes({ core });
  const statsRoutes = createStatsRoutes({ core });
  const harnessScoresRoutes = createHarnessScoresRoutes({ core });
  const workspaceRoutes = createWorkspaceRoutes({ core });
  const settingsRoutes = createSettingsRoutes({ core, publicHarness });
  const harnessRoutes = createHarnessRoutes({ core, publicHarness, openLoginTerminal });
  const artifactRoutes = createArtifactRoutes({ core });
  const shareRoutes = createShareRoutes({ core });
  const updateRoutes = createUpdateRoutes({ appRuntime, getChecker: getUpdateChecker });
  const uploadRoutes = createUploadRoutes({ core });
  const runRoutes = createRunRoutes({ core });
  const threadRoutes = createThreadRoutes({ core });
  const draftRoutes = createDraftRoutes({ core });
  const historyRoutes = createHistoryRoutes({ core });
  const knowledgeRoutes = createKnowledgeRoutes({ core });
  const doctorRoutes = createDoctorRoutes({ core });
  const diagnosticsRoutes = createDiagnosticsRoutes({ core, appRuntime });
  const mcpClientRoutes = createMcpClientRoutes({ core });
  const projectRoutes = createProjectRoutes({ core, withExportLock });
  const budgetRoutes = createBudgetRoutes({ core });

  function requireToken(req) {
    const header = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const provided = match
      ? match[1].trim()
      : String(req.headers['x-icolink-token'] || req.headers['x-conductor-token'] || '').trim();
    if (!provided || !safeEqual(provided, token)) {
      throw new HttpError(401, '缺少或无效的启动令牌', 'unauthorized');
    }
  }

  // 领域路由按顺序尝试，命中即返回。顺序有意义：具体的先于泛化的，
  // 例如 exportRoutes 要在 runRoutes 之前，避免 /api/runs/:id/export 被泛化路由截走。
  const DOMAIN_ROUTES = [
    auditRoutes,
    exportRoutes,
    gitRoutes,
    triggerRoutes,
    inboxRoutes,
    recoveryRoutes,
    workflowRoutes,
    statsRoutes,
    harnessScoresRoutes,
    workspaceRoutes,
    settingsRoutes,
    harnessRoutes,
    artifactRoutes,
    shareRoutes,
    updateRoutes,
    uploadRoutes,
    historyRoutes,
    knowledgeRoutes,
    doctorRoutes,
    diagnosticsRoutes,
    budgetRoutes,
    draftRoutes,
    threadRoutes,
    runRoutes,
    mcpClientRoutes,
    projectRoutes,
  ];

  async function handle(req, res) {
    if (!hostAllowed(req.headers.host, boundPort)) {
      throw new HttpError(403, '拒绝非本机 Host 的请求', 'bad_host');
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // 静态资源不需要令牌：页面本身不含任何数据，拿到令牌前它只会显示连接提示。
    if (method === 'GET' && STATIC_FILES.has(pathname)) {
      const [file, type] = STATIC_FILES.get(pathname);
      const body = await readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Content-Length': body.length,
      });
      res.end(body);
      return;
    }

    if (!pathname.startsWith('/api/')) {
      throw new HttpError(404, '找不到该地址', 'not_found');
    }

    requireToken(req);

    // health 也要令牌：否则本机任意进程都能靠它探出「icolink 正在这个端口上跑」，
    // 为后续猜测和打击面筛选提供免费信号。它没有任何需要匿名可达的理由。
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD' && !originAllowed(req.headers.origin, boundPort)) {
      throw new HttpError(403, '拒绝跨站请求', 'bad_origin');
    }

    for (const route of DOMAIN_ROUTES) {
      if (await route(req, res, { url, pathname, method })) return;
    }

    if (pathname === '/api/state' && method === 'GET') {
      const settings = core.config.settings;
      const stateRuns = stateRunsPayload(core, settings);
      sendJson(res, 200, {
        harnesses: (await core.config.listHarnessesAsync()).map(publicHarness),
        settings,
        secrets: core.config.secretsSummary(),
        modes: MODES,
        // 项目列表（P-309）。归档的也一起给：管理界面要能取消归档，
        // 而侧栏项目分组需要按 projectId 把会话归组并给归档项目打标。
        projects: core.projects ? core.projects.list({ includeArchived: true }) : [],
        // 高权限变量清单由 runner 唯一维护，界面拿这份去标红，不各自抄一份。
        highPrivilegeEnv: [...HIGH_PRIVILEGE_ENV],
        // 必须是 publicRun 投影，不能直接发原始记录：steps[].output 单步上限
        // 正文走 chunk 事件与 /api/runs/:id/steps/:stepId/output 按需读取；
        // 下一页历史游标与保留策略说明（P1-1a）随快照给出。
        runs: stateRuns.runs,
        runsCursor: stateRuns.runsCursor,
        history: stateRuns.history,
        defaults: {
          cwd: settings.workspaceRoots[0],
          // 导出默认落点（P-307）：界面把它显示出来，用户不必去猜文件在哪。
          exportDir: defaultExportDir(path.dirname(core.store.file)),
        },
        // 转译层是不是真的在听。它起不来时界面要能看出来，
        // 否则用户只会看到「开关开着，CLI 还是走原来的地址」。
        bridge: { running: Boolean(core.bridge?.running) },
        // 网络行为台账（P-312）：设置页直接渲染这一份，不再由前端另抄一遍。
        // 台账在 src/network.js，test/network.test.js 会核对它和真实 fetch 调用点
        // 是否对得上——这条接口是把「文档」和「界面」绑在同一份数据上的那根线。
        network: { behavior: NETWORK_BEHAVIOR },
        // 系统级沙箱的能力（A-407）：只报「本机有什么」，不报「已启用」。
        // 界面据此决定要不要显示「沙箱」这一档，以及为什么不可用。
        sandbox: sandboxSummary(),
        // 审计健康（A-410）：写失败是「看起来记了、其实没记」的最坏形态，
        // 界面要能读到 writable/lastError，而不是只显示「还没有记录」。
        // status() 每次都会 readdir + 逐文件 stat，只算一次。
        audit: (() => {
          const status = core.audit?.status?.() || {};
          return {
            writable: status.writable !== false,
            lastError: status.lastError || '',
          };
        })(),
        // 版本号的唯一来源是 package.json；界面在设置页展示它，
        // 更新检查也用它当基线。packaged 决定「应用更新」走哪条路径。
        app: {
          version: APP_VERSION,
          packaged: appRuntime.packaged,
          updateEnabled: appRuntime.canUpdate,
          autoCheckUpdates: settings.autoCheckUpdates !== false,
        },
        update: (() => {
          const checker = getUpdateChecker();
          if (checker && typeof checker.status === 'function') return checker.status();
          return {
            enabled: false,
            checking: false,
            hasUpdate: false,
            current: APP_VERSION,
            latest: null,
            checkedAt: '',
            nextCheckAt: '',
            error: '',
            autoInstall: false,
          };
        })(),
      });
      return;
    }

    throw new HttpError(404, '找不到该接口', 'not_found');
  }

  // 登记必须**早于监听**：HTTP 一起来就会有写请求，而备份可能正在这个窗口里
  // 复制目录。触发器与自动恢复也在登记之后才启动，它们同样会写盘。
  // 拿不到租约（维护中 / 名册不可写）就直接失败，不做「先跑起来再说」。
  const serverLease = acquireServerLease(core);
  try {
    boundPort = await listenOnce(server, port, host);
  } catch (error) {
    // 监听失败时进程不会返回实例，close() 也就永远不会被调用：租约在这里还回去。
    serverLease.release();
    throw error;
  }

  const url = `http://127.0.0.1:${boundPort}/#t=${token}`;
  logEvent('info', 'server', `服务已启动 v${APP_VERSION} packaged=${appRuntime.packaged} port=${boundPort}`);
  try {
    getUpdateChecker()?.start?.();
  } catch {
    /* 自动更新检查失败不能影响服务启动 */
  }

  // 触发器（A-405）在常驻服务里才启动：一次性 CLI 命令不走 startServer，
  // 也就不会在别人的终端里排上定时器。
  try {
    core.triggerManager?.start?.();
  } catch (error) {
    console.error('[icolink] 触发器没有启动：', error?.message || error);
  }

  // 审计清理（A-410）挪到常驻入口：createCore 被只读命令共用，默认不再 prune；
  // 长驻服务启动后清一次，之后靠 AuditLog.append 里的运行期节流清理。
  try {
    core.audit?.prune?.();
  } catch (error) {
    console.error('[icolink] 审计清理没有完成：', error?.message || error);
  }

  // 先把探测跑起来再说。窗口要等前端加载完才会来问 /api/state，这段时间
  // 正好够十次 `--version` 并发跑完；等它真的问过来时缓存已经热了，
  // 首屏不必为「装没装 CLI」多等一次。
  // 结果是同一个 in-flight promise，前端那次请求不会因此多跑一遍子进程。
  const preheat = core.config.listHarnessesAsync().catch(() => {
    /* 预热失败不影响服务；请求时还会再试 */
  });

  // 自动恢复（A-406）：只有设置里显式打开了 `autoResume` 才跑，且只动
  // `action === 'auto'` 的条目——需要人工确认的那些不会自己开跑。
  // 编排层用同步 findHarness（读预热好的扫描缓存），所以等预热完成后再跑；
  // 不 await：恢复要起子进程，别挡住窗口返回。
  preheat.then(() => startAutoRecovery(core));

  return {
    server,
    port: boundPort,
    url,
    // 转译层的监听要跟着 HTTP 服务一起收，否则关窗后还挂着一个端口。
    async close() {
      // 定时器与文件监听跟着服务一起收：留着它们会在关窗后继续起运行。
      try {
        core.triggerManager?.stop?.();
      } catch {
        /* 停不下来也要把服务关掉 */
      }
      try {
        ownedUpdateChecker?.stop?.();
      } catch {
        /* 停止定时器失败也要把服务关掉 */
      }
      serverLease.release();
      const closed = new Promise((resolve) => server.close(resolve));
      // keep-alive 连接不会因为 close() 自己断开：Node 20 上实测会把关闭
      // 一直挂到超时（CI 的 windows-latest · node 20 因此卡满 20 分钟）。
      // 关服务时主动收掉所有连接，再等 close 回调。
      server.closeAllConnections?.();
      await Promise.all([closed, core.bridge?.close?.() ?? Promise.resolve()]);
    },
  };
}
