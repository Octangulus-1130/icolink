/* icolink · 协作台前端
   零依赖、零构建。动态文本一律走 textContent，不拼 HTML 字符串。 */

import { getLocale, localizeDom, setLocale, t } from './i18n.js';
import { explainFailure, shortFailureText } from './diagnostics.js';
import { progressOf } from './progress.js';
import {
  buildTaskRows, buildTimelineRows, mergeTimelineRows, overviewCounts,
} from './run-views.js';
import { joinView } from './workflow-preview.js';
import { createWorkflowEditor } from './workflows.js';
import { createTriggersView } from './triggers.js';
import { askUnsaved, bindUnsavedDialog } from './unsaved.js';
import { askConfirm, bindConfirmDialog } from './confirm.js';
import { localizeApiError } from './error-i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TOKEN_KEY = 'icolink.token';
const CWD_KEY = 'icolink.cwd';
// 项目选择（P-309）：下次打开还停在上次那个项目，而不是每次回到「全部」。
const PROJECT_KEY = 'icolink.project';
const SIDEBAR_KEY = 'icolink.sidebar';
const LOCALE_KEY = 'icolink.locale';
const THEME_KEY = 'icolink.theme';
// 快速开始（UI-06）：完成或主动跳过都记一笔，之后只在设置里重新打开。
const ONBOARD_KEY = 'icolink.onboarded';
// 环境摘要只在第一次发现风险时自动展开，之后尊重用户自己的折叠。
// 放在模块顶部：refreshComposer 在初始化阶段就会跑，晚于函数定义的 let 会 TDZ。
let envAutoOpened = false;
// 与 src/status.js 的 TERMINAL_STATES 保持一致。服务端是唯一权威，
// 这里只用于「还要不要继续接流」这类本地判断。
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const MAX_RENDER = 400_000;
// 与服务端 GET /api/runs/:id 的单步截断保持一致：接回运行中的协作时，
// 拿回来的只有这么多，超了就要在卡片里标一句，别让中间那段凭空消失。
const RESTORE_LIMIT = 6000;
const MAX_SELECT = 8;

const RUN_TEXT = {
  PENDING: '准备中',
  QUEUED: '已排队',
  RUNNING: '进行中',
  RETRYING: '正在重试',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
};

const STEP_TEXT = {
  PENDING: '待启动',
  QUEUED: '排队',
  RUNNING: '输出中',
  RETRYING: '重试中',
  COMPLETED: '完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
};

const ROLE_TEXT = { lead: '主管', worker: '执行', member: '参与' };

/**
 * 运行标题上的状态词。
 *
 * 部分完成不是一个独立状态（统一状态里只有 COMPLETED），它是跑完之后的结果。
 * 把它拼在显示层，而不是让服务端再造一个状态，前后端就不会互相矛盾。
 */
const runText = (state, outcome) => {
  if (state === 'COMPLETED') return t(outcome === 'partial' ? '部分完成' : '已完成');
  return t(RUN_TEXT[state] || state);
};
/** 错误文案统一从这里过一道：服务端给的是中文原句，英文模式按整句查 EN 表。
 *  查不到（例如带路径的插值句）就原样显示，不硬翻成半截英文。 */
const errText = (error) => t(error?.message || error || '');
const stepText = (state, reason) => {
  // 「失败」和「一个字都没吐」是两种排查方向，状态字段相同，原因不同。
  if (state === 'FAILED' && reason === 'empty_output') return t('无输出');
  return t(STEP_TEXT[state] || state);
};
const roleText = (role) => t(ROLE_TEXT[role] || role);

/** 状态 → 样式钩子。CSS 用的是小写语义名，不直接吃大写状态。 */
function stateTone(state, reason = '') {
  if (state === 'COMPLETED') return 'ok';
  if (state === 'RUNNING' || state === 'RETRYING') return 'running';
  if (state === 'TIMED_OUT') return 'timed-out';
  if (state === 'CANCELLED') return 'cancelled';
  if (state === 'FAILED') return reason === 'empty_output' ? 'empty' : 'failed';
  return 'queued';
}

const ui = {
  window: document.getElementById('window'),
  sidebar: document.getElementById('sidebar'),
  scrim: document.getElementById('scrim'),
  hideSidebar: document.getElementById('hide-sidebar'),
  showSidebar: document.getElementById('show-sidebar'),
  modeList: document.getElementById('mode-list'),
  harnessList: document.getElementById('harness-list'),
  harnessMore: document.getElementById('harness-more'),
  harnessNote: document.getElementById('harness-note'),
  refreshHarness: document.getElementById('refresh-harness'),
  addHarness: document.getElementById('add-harness'),
  historyList: document.getElementById('history-list'),
  connBar: document.getElementById('conn-bar'),
  connState: document.getElementById('conn-state'),
  openSettings: document.getElementById('open-settings'),
  // 工作流编辑器（A-404）：入口不随运行变化，永远可见。
  // 目的地导航（会话 / 工作流 / 触发器）
  navSessions: document.getElementById('nav-sessions'),
  navWorkflows: document.getElementById('nav-workflows'),
  navTriggers: document.getElementById('nav-triggers'),
  navRecoveryBadge: document.getElementById('nav-recovery-badge'),
  viewWorkflows: document.getElementById('view-workflows'),
  viewTriggers: document.getElementById('view-triggers'),
  sideSessions: document.getElementById('side-sessions'),
  sideWorkflows: document.getElementById('side-workflows'),
  sideTriggers: document.getElementById('side-triggers'),
  runTitle: document.getElementById('run-title'),
  runSubtitle: document.getElementById('run-subtitle'),
  runProgress: document.getElementById('run-progress'),
  budgetStrip: document.getElementById('budget-strip'),
  selectionChip: document.getElementById('selection-chip'),
  boardBtn: document.getElementById('board-btn'),
  boardCount: document.getElementById('board-count'),
  artifactsBtn: document.getElementById('artifacts-btn'),
  artifactsCount: document.getElementById('artifacts-count'),
  artifactsDialog: document.getElementById('artifacts-dialog'),
  artifactsSub: document.getElementById('artifacts-sub'),
  artifactList: document.getElementById('artifact-list'),
  artifactsEmpty: document.getElementById('artifacts-empty'),
  closeArtifacts: document.getElementById('close-artifacts'),
  artifactsDone: document.getElementById('artifacts-done'),
  // 输入材料（A-408）
  materialsBtn: document.getElementById('materials-btn'),
  materialsCount: document.getElementById('materials-count'),
  materialsDialog: document.getElementById('materials-dialog'),
  materialsSub: document.getElementById('materials-sub'),
  materialList: document.getElementById('material-list'),
  materialsEmpty: document.getElementById('materials-empty'),
  materialNote: document.getElementById('material-note'),
  materialText: document.getElementById('material-text'),
  materialImage: document.getElementById('material-image'),
  closeMaterials: document.getElementById('close-materials'),
  materialsDone: document.getElementById('materials-done'),
  // 项目（P-309）
  projectSelect: document.getElementById('project-select'),
  projectNew: document.getElementById('project-new'),
  projectEdit: document.getElementById('project-edit'),
  projectDialog: document.getElementById('project-dialog'),
  projectTitle: document.getElementById('project-title'),
  projectSub: document.getElementById('project-sub'),
  projectName: document.getElementById('project-name'),
  projectCwd: document.getElementById('project-cwd'),
  projectRoots: document.getElementById('project-roots'),
  projectHarness: document.getElementById('project-harness'),
  projectMode: document.getElementById('project-mode'),
  projectNote: document.getElementById('project-note'),
  projectHint: document.getElementById('project-hint'),
  projectArchive: document.getElementById('project-archive'),
  projectExport: document.getElementById('project-export'),
  projectCancel: document.getElementById('project-cancel'),
  projectSave: document.getElementById('project-save'),
  closeProject: document.getElementById('close-project'),
  // 跨项目共享（C02）
  projectShares: document.getElementById('project-shares'),
  shareOutgoing: document.getElementById('share-outgoing'),
  shareIncoming: document.getElementById('share-incoming'),
  shareTarget: document.getElementById('share-target'),
  sharePaths: document.getElementById('share-paths'),
  shareNote: document.getElementById('share-note'),
  shareBrowse: document.getElementById('share-browse'),
  sharePicker: document.getElementById('share-picker'),
  sharePickerUp: document.getElementById('share-picker-up'),
  sharePickerPath: document.getElementById('share-picker-path'),
  sharePickerList: document.getElementById('share-picker-list'),
  sharePickerClose: document.getElementById('share-picker-close'),
  sharePickerAddDir: document.getElementById('share-picker-add-dir'),
  sharePickerAddFiles: document.getElementById('share-picker-add-files'),
  sharePickerHint: document.getElementById('share-picker-hint'),
  shareCreate: document.getElementById('share-create'),
  sharePreview: document.getElementById('share-preview'),
  sharePreviewResult: document.getElementById('share-preview-result'),
  shareAllowWrap: document.getElementById('share-allow-wrap'),
  shareAllow: document.getElementById('share-allow-sensitive'),
  shareHint: document.getElementById('share-hint'),
  statsBtn: document.getElementById('stats-btn'),
  // 工作空间（P-308）
  workspaceBtn: document.getElementById('workspace-btn'),
  // 注意：`workspaceDialog` 这个名字在下半段已经被「本次工作目录」对话框占用，
  // 两个同名对话框会让 showSheet 打开错的那一个。这里必须用独立键名。
  sharedWsDialog: document.getElementById('shared-workspace-dialog'),
  workspaceSub: document.getElementById('workspace-sub'),
  wsStats: document.getElementById('ws-stats'),
  wsTasks: document.getElementById('ws-tasks'),
  wsFiles: document.getElementById('ws-files'),
  wsOutputs: document.getElementById('ws-outputs'),
  wsKnowledge: document.getElementById('ws-knowledge'),
  wsBoard: document.getElementById('ws-board'),
  wsRefresh: document.getElementById('ws-refresh'),
  wsFreeze: document.getElementById('ws-freeze'),
  wsDone: document.getElementById('ws-done'),
  closeWorkspace: document.getElementById('close-workspace'),
  // 导出（P-307）
  exportBtn: document.getElementById('export-btn'),
  exportDialog: document.getElementById('export-dialog'),
  exportSub: document.getElementById('export-sub'),
  exportIncludes: document.getElementById('export-includes'),
  exportDir: document.getElementById('export-dir'),
  exportNote: document.getElementById('export-note'),
  exportCancel: document.getElementById('export-cancel'),
  exportGo: document.getElementById('export-go'),
  closeExport: document.getElementById('close-export'),
  // 统计（P-310）
  statsDialog: document.getElementById('stats-dialog'),
  statsSub: document.getElementById('stats-sub'),
  statsDays: document.getElementById('stats-days'),
  statsBody: document.getElementById('stats-body'),
  tabStats: document.getElementById('tab-stats'),
  tabAudit: document.getElementById('tab-audit'),
  statsPanel: document.getElementById('stats-panel'),
  auditPanel: document.getElementById('audit-panel'),
  auditDays: document.getElementById('audit-days'),
  auditType: document.getElementById('audit-type'),
  auditQ: document.getElementById('audit-q'),
  auditBody: document.getElementById('audit-body'),
  auditMore: document.getElementById('audit-more'),
  auditNote: document.getElementById('audit-note'),
  auditExport: document.getElementById('audit-export'),
  statsDone: document.getElementById('stats-done'),
  closeStats: document.getElementById('close-stats'),
  // 正文预览（P-306）：附件 chip 与产出行都从这里打开。
  artifactDialog: document.getElementById('artifact-dialog'),
  artifactTitle: document.getElementById('artifact-title'),
  artifactSub: document.getElementById('artifact-sub'),
  artifactFacts: document.getElementById('artifact-facts'),
  artifactNote: document.getElementById('artifact-note'),
  artifactText: document.getElementById('artifact-text'),
  artifactPager: document.getElementById('artifact-pager'),
  artifactRange: document.getElementById('artifact-range'),
  artifactPrev: document.getElementById('artifact-prev'),
  artifactNext: document.getElementById('artifact-next'),
  artifactDownload: document.getElementById('artifact-download'),
  closeArtifact: document.getElementById('close-artifact'),
  artifactDone: document.getElementById('artifact-done'),
  resumeBtn: document.getElementById('resume-btn'),
  resumeDialog: document.getElementById('resume-dialog'),
  resumeSummary: document.getElementById('resume-summary'),
  resumeGo: document.getElementById('resume-go'),
  resumeCancel: document.getElementById('resume-cancel'),
  closeResume: document.getElementById('close-resume'),
  recoveryBar: document.getElementById('recovery-bar'),
  recoveryText: document.getElementById('recovery-text'),
  recoveryApply: document.getElementById('recovery-apply'),
  recoveryDrop: document.getElementById('recovery-drop'),
  saveTemplateBtn: document.getElementById('save-template-btn'),
  saveTemplateDialog: document.getElementById('save-template-dialog'),
  saveTemplateForm: document.getElementById('save-template-form'),
  saveTemplateName: document.getElementById('save-template-name'),
  branchBtn: document.getElementById('branch-btn'),
  branchDialog: document.getElementById('branch-dialog'),
  branchPrompt: document.getElementById('branch-prompt'),
  branchMode: document.getElementById('branch-mode'),
  branchGo: document.getElementById('branch-go'),
  branchCancel: document.getElementById('branch-cancel'),
  closeBranch: document.getElementById('close-branch'),
  stopBtn: document.getElementById('stop-btn'),
  newBtn: document.getElementById('new-btn'),
  stage: document.getElementById('stage'),
  emptyState: document.getElementById('empty-state'),
  emptyModeName: document.getElementById('empty-mode-name'),
  // 快速开始（UI-06）
  onboardCard: document.getElementById('onboard-card'),
  onboardStart: document.getElementById('onboard-start'),
  onboardDismiss: document.getElementById('onboard-dismiss'),
  onboardReopen: document.getElementById('onboard-reopen'),
  onboardDialog: document.getElementById('onboard'),
  onboardProgress: document.getElementById('onboard-progress'),
  onboardSteps: document.getElementById('onboard-steps'),
  onboardCwd: document.getElementById('onboard-cwd'),
  onboardCwdNote: document.getElementById('onboard-cwd-note'),
  onboardDefaultCwd: document.getElementById('onboard-default-cwd'),
  onboardHarnessList: document.getElementById('onboard-harness-list'),
  onboardHarnessNote: document.getElementById('onboard-harness-note'),
  onboardRedetect: document.getElementById('onboard-redetect'),
  onboardSandbox: document.getElementById('onboard-sandbox'),
  onboardSandboxNote: document.getElementById('onboard-sandbox-note'),
  onboardSamples: document.getElementById('onboard-samples'),
  onboardNote: document.getElementById('onboard-note'),
  onboardPrev: document.getElementById('onboard-prev'),
  onboardNext: document.getElementById('onboard-next'),
  onboardFinish: document.getElementById('onboard-finish'),
  onboardSkip: document.getElementById('onboard-skip'),
  onboardClose: document.getElementById('onboard-close'),
  // 帮助（UI-06）
  openHelp: document.getElementById('open-help'),
  helpDialog: document.getElementById('help-dialog'),
  helpClose: document.getElementById('help-close'),
  helpOnboard: document.getElementById('help-onboard'),
  helpSettings: document.getElementById('help-settings'),
  emptyModeDesc: document.getElementById('empty-mode-desc'),
  channels: document.getElementById('channels'),
  runViews: document.getElementById('run-views'),
  runTasks: document.getElementById('run-tasks'),
  // 运行概况（UI-04）
  runOverview: document.getElementById('run-overview'),
  roCounts: document.getElementById('ro-counts'),
  roState: document.getElementById('ro-state'),
  roProgress: document.getElementById('ro-progress'),
  roProgressNote: document.getElementById('ro-progress-note'),
  roHuman: document.getElementById('ro-human'),
  roProblem: document.getElementById('ro-problem'),
  roProblemKind: document.getElementById('ro-problem-kind'),
  roProblemTitle: document.getElementById('ro-problem-title'),
  roProblemHelp: document.getElementById('ro-problem-help'),
  roTechnical: document.getElementById('ro-technical'),
  roTechnicalText: document.getElementById('ro-technical-text'),
  roActions: document.getElementById('ro-actions'),
  roTasks: document.getElementById('ro-tasks'),
  roArtifacts: document.getElementById('ro-artifacts'),
  // 执行环境摘要（UI-04）
  envSummary: document.getElementById('env-summary'),
  envBrief: document.getElementById('env-brief'),
  envFlag: document.getElementById('env-flag'),
  envGrid: document.getElementById('env-grid'),
  envWarnings: document.getElementById('env-warnings'),
  runTimeline: document.getElementById('run-timeline'),
  runTimelineNote: document.getElementById('run-timeline-note'),
  runTimelineMore: document.getElementById('run-timeline-more'),
  synthesis: document.getElementById('synthesis'),
  synthMeta: document.getElementById('synth-meta'),
  copySynth: document.getElementById('copy-synth'),
  synthBody: document.getElementById('synth-body'),
  modeHint: document.getElementById('mode-hint'),
  prompt: document.getElementById('prompt'),
  cwdBtn: document.getElementById('cwd-btn'),
  cwdLabel: document.getElementById('cwd-label'),
  composer: document.getElementById('composer'),
  attachBtn: document.getElementById('attach-btn'),
  attachPicker: document.getElementById('attach-picker'),
  attachMenu: document.getElementById('attach-menu'),
  attachInput: document.getElementById('attach-input'),
  attachDirInput: document.getElementById('attach-dir-input'),
  attachList: document.getElementById('attach-list'),
  synthField: document.getElementById('synth-field'),
  synthToggle: document.getElementById('synth-toggle'),
  synthByField: document.getElementById('synth-by-field'),
  synthBy: document.getElementById('synth-by'),
  fullAccessField: document.getElementById('full-access-field'),
  fullAccessToggle: document.getElementById('full-access-toggle'),
  roundsField: document.getElementById('rounds-field'),
  roundsInput: document.getElementById('rounds-input'),
  sendBtn: document.getElementById('send-btn'),
  sendLabel: document.getElementById('send-label'),
  boot: document.getElementById('boot'),
  bootTitle: document.getElementById('boot-title'),
  bootCopy: document.getElementById('boot-copy'),
  bootActions: document.getElementById('boot-actions'),
  settingsDialog: document.getElementById('settings-dialog'),
  setSearch: document.getElementById('set-search'),
  setAdvanced: document.getElementById('set-advanced'),
  setSearchNote: document.getElementById('set-search-note'),
  // 未保存修改（UI-01）：三选一，不用 window.confirm 的两选一。
  unsavedDialog: document.getElementById('unsaved-dialog'),
  unsavedTitle: document.getElementById('unsaved-title'),
  unsavedMessage: document.getElementById('unsaved-message'),
  unsavedSave: document.getElementById('unsaved-save'),
  unsavedDiscard: document.getElementById('unsaved-discard'),
  unsavedCancel: document.getElementById('unsaved-cancel'),
  settingsForm: document.getElementById('settings-form'),
  setLocale: document.getElementById('set-locale'),
  setTheme: document.getElementById('set-theme'),
  setHistory: document.getElementById('set-history'),
  setRetention: document.getElementById('set-retention'),
  setArtifactDays: document.getElementById('set-artifact-days'),
  setSynth: document.getElementById('set-synth'),
  setConcurrent: document.getElementById('set-concurrent'),
  setBudgetDuration: document.getElementById('set-budget-duration'),
  setBudgetRounds: document.getElementById('set-budget-rounds'),
  setBudgetAgents: document.getElementById('set-budget-agents'),
  setBudgetOutput: document.getElementById('set-budget-output'),
  setBudgetConcurrent: document.getElementById('set-budget-concurrent'),
  setBudgetPolicy: document.getElementById('set-budget-policy'),
  setHarnessConcurrent: document.getElementById('set-harness-concurrent'),
  setTimeout: document.getElementById('set-timeout'),
  setAllowFullAccess: document.getElementById('set-allow-full-access'),
  setAutoResume: document.getElementById('set-auto-resume'),
  setSandboxMode: document.getElementById('set-sandbox-mode'),
  setSandboxNetwork: document.getElementById('set-sandbox-network'),
  sandboxCapability: document.getElementById('sandbox-capability'),
  // MCP 客户端权限（C02）
  mcpClientList: document.getElementById('mcp-client-list'),
  mcpClientId: document.getElementById('mcp-client-id'),
  mcpClientName: document.getElementById('mcp-client-name'),
  mcpClientHarnesses: document.getElementById('mcp-client-harnesses'),
  mcpClientProjects: document.getElementById('mcp-client-projects'),
  mcpClientModes: document.getElementById('mcp-client-modes'),
  mcpClientHarnessesPick: document.getElementById('mcp-client-harnesses-pick'),
  mcpClientProjectsPick: document.getElementById('mcp-client-projects-pick'),
  mcpClientModesPick: document.getElementById('mcp-client-modes-pick'),
  // 权限范围选择器（UI-05）
  scopePicker: document.getElementById('scope-picker'),
  scopePickerTitle: document.getElementById('scope-picker-title'),
  scopePickerSub: document.getElementById('scope-picker-sub'),
  scopePickerSearch: document.getElementById('scope-picker-search'),
  scopePickerAllWrap: document.getElementById('scope-picker-all-wrap'),
  scopePickerAll: document.getElementById('scope-picker-all'),
  scopePickerList: document.getElementById('scope-picker-list'),
  scopePickerNote: document.getElementById('scope-picker-note'),
  scopePickerClear: document.getElementById('scope-picker-clear'),
  scopePickerCancel: document.getElementById('scope-picker-cancel'),
  scopePickerApply: document.getElementById('scope-picker-apply'),
  scopePickerClose: document.getElementById('scope-picker-close'),
  mcpClientRead: document.getElementById('mcp-client-read'),
  mcpClientDispatch: document.getElementById('mcp-client-dispatch'),
  mcpClientCancel: document.getElementById('mcp-client-cancel'),
  mcpClientBudget: document.getElementById('mcp-client-budget'),
  mcpClientWorkspaceRoots: document.getElementById('mcp-client-workspace-roots'),
  mcpClientMaxActive: document.getElementById('mcp-client-max-active'),
  mcpClientMaxPerMinute: document.getElementById('mcp-client-max-per-minute'),
  mcpClientConfirm: document.getElementById('mcp-client-confirm'),
  mcpClientSave: document.getElementById('mcp-client-save'),
  mcpClientReset: document.getElementById('mcp-client-reset'),
  mcpClientHint: document.getElementById('mcp-client-hint'),
  legacyEnvRow: document.getElementById('legacy-env-row'),
  legacyEnvNote: document.getElementById('legacy-env-note'),
  clearLegacyEnv: document.getElementById('clear-legacy-env'),
  settingsVersion: document.getElementById('settings-version'),
  aboutVersion: document.getElementById('about-version'),
  checkUpdate: document.getElementById('check-update'),
  applyUpdate: document.getElementById('apply-update'),
  updateNote: document.getElementById('update-note'),
  networkList: document.getElementById('network-list'),
  boardDialog: document.getElementById('board-dialog'),
  boardSub: document.getElementById('board-sub'),
  boardBody: document.getElementById('board-body'),
  boardPath: document.getElementById('board-path'),
  closeBoard: document.getElementById('close-board'),
  boardDone: document.getElementById('board-done'),
  copyBoard: document.getElementById('copy-board'),
  addDialog: document.getElementById('add-dialog'),
  addForm: document.getElementById('add-form'),
  addName: document.getElementById('add-name'),
  addCommand: document.getElementById('add-command'),
  addArgs: document.getElementById('add-args'),
  addTimeout: document.getElementById('add-timeout'),
  addNote: document.getElementById('add-note'),
  addSubmit: document.getElementById('add-submit'),
  addCancel: document.getElementById('add-cancel'),
  harnessDialog: document.getElementById('harness-dialog'),
  harnessForm: document.getElementById('harness-form'),
  hdTile: document.getElementById('hd-tile'),
  hdTitle: document.getElementById('harness-detail-title'),
  hdSub: document.getElementById('hd-sub'),
  hdStatus: document.getElementById('hd-status'),
  hdAuthGroup: document.getElementById('hd-auth-group'),
  hdAuthBody: document.getElementById('hd-auth-body'),
  hdCommand: document.getElementById('hd-command'),
  hdArgs: document.getElementById('hd-args'),
  hdPromptMode: document.getElementById('hd-prompt-mode'),
  hdArgvWarn: document.getElementById('hd-argv-warn'),
  hdEnvPassthrough: document.getElementById('hd-env-passthrough'),
  hdEnvBlocked: document.getElementById('hd-env-blocked'),
  hdEnvWarn: document.getElementById('hd-env-warn'),
  hdTimeout: document.getElementById('hd-timeout'),
  hdAdv: document.getElementById('hd-adv'),
  hdModel: document.getElementById('hd-model'),
  hdModelManual: document.getElementById('hd-model-manual'),
  hdModelNote: document.getElementById('hd-model-note'),
  hdModelRefresh: document.getElementById('hd-model-refresh'),
  hdBaseUrl: document.getElementById('hd-baseurl'),
  hdBaseUrlField: document.getElementById('hd-baseurl-field'),
  hdBaseUrlNote: document.getElementById('hd-baseurl-note'),
  hdBridgeMode: document.getElementById('hd-bridge-mode'),
  hdBridgeField: document.getElementById('hd-bridge-field'),
  hdBridgeNote: document.getElementById('hd-bridge-note'),
  hdNote: document.getElementById('hd-note'),
  hdReset: document.getElementById('hd-reset'),
  hdRemove: document.getElementById('hd-remove'),
  hdRecheck: document.getElementById('hd-recheck'),
  // 能力自检（O-203 / O-204）：由 renderCapabilities() 写入，
  // 事件在文件末尾与 hdRecheck 同一处绑定。
  hdCaps: document.getElementById('hd-caps'),
  hdCapsNote: document.getElementById('hd-caps-note'),
  hdCapsProbe: document.getElementById('hd-caps-probe'),
  hdSelfCheck: document.getElementById('hd-self-check'),
  qualityBtn: document.getElementById('quality-btn'),
  qualityDialog: document.getElementById('quality-dialog'),
  qualitySub: document.getElementById('quality-sub'),
  qualityBody: document.getElementById('quality-body'),
  closeQuality: document.getElementById('close-quality'),
  qualityDone: document.getElementById('quality-done'),
  hdSave: document.getElementById('hd-save'),
  workspaceDialog: document.getElementById('workspace-dialog'),
  workspaceForm: document.getElementById('workspace-form'),
  wsCwd: document.getElementById('ws-cwd'),
  wsRoots: document.getElementById('ws-roots'),
  wsNote: document.getElementById('ws-note'),
  wsSave: document.getElementById('ws-save'),
  settingsNote: document.getElementById('settings-note'),
  saveSettings: document.getElementById('save-settings'),
};

const state = {
  token: '',
  harnesses: [],
  modes: [],
  settings: null,
  secrets: {},
  runs: [],
  // 协议转译层是否在听；详情页据此解释「勾了但没生效」。
  bridge: null,
  // 应用自身：版本号来自服务端 package.json；packaged 决定更新走哪条路径。
  app: null,
  // 本机沙箱能力（A-407）：只说明「有什么、能限制什么」，不代表已启用。
  sandbox: null,
  // 最近一次检查更新的结果（只保存在内存里，关窗即忘）。
  update: null,
  // 可恢复的运行（A-406）：启动时扫一次，恢复/忽略之后重扫。
  recoveryEntries: [],
  selected: new Set(),
  // 未安装的 Harness 默认不出现在侧栏，点列表下方那行才展开。
  showMissing: false,
  mode: 'broadcast',
  rounds: 4,
  synthesize: true,
  // 本次任务是否申请完全访问。只存在内存里，发送成功即清空。
  fullAccess: false,
  // 高权限环境变量清单：由 /api/state 下发，与 runner.js 共用同一份。
  highPrivilegeEnv: [],
  // 指定由谁汇总；空串表示自动（第一个真正发过言的人）。
  synthesizerId: '',
  historyLimit: 12,
  cwd: '',
  run: null,
  currentRunId: null,
  // 打开续跑确认框时记住是哪一次运行：确认按钮不带 id，别从界面反查。
  resumeId: null,
  // 真正在跑的那个会话。它和 state.run（正在看的那个）必须分开：翻历史时
  // state.run 会变，但运行本身不会因此停下。发消息按钮、停止按钮、窗口标题
  // 都要盯着这个，否则「在看哪个」和「在跑哪个」一混，就会出现
  // 「翻了一眼历史，结果又能再发一条」。
  liveRunId: null,
  historyTimer: null,
  // 每次重起/停掉历史轮询都换一个代号，用来丢弃在途的过期请求。
  watchSeq: 0,
  // 连点两条历史时用它作废前一次请求：后点的赢，先点的回来也不许再渲染。
  loadSeq: 0,
  // 同上：详情页切到另一个 Harness 时，上一个的模型清单回来也不许再填进去。
  modelSeq: 0,
  // 能力检测请求的序号：切到别的 Harness 后，回来的旧结果必须丢掉，
  // 否则面板上会显示上一个 CLI 的能力。
  capsSeq: 0,
  // 已经落到磁盘上的附件：[{ name, size, path }]。发送时把路径拼进指令，
  // 让 Harness 直接用相对/绝对路径读，而不是把文件内容塞进提示词。
  attachments: [],
  // 当前打开的产物预览：{ id, data }。data 是 /api/artifacts/:id/preview
  // 返回的一页。它不落盘、也不进历史——预览是临时的，关掉对话框就该丢。
  preview: null,
  // 项目（P-309）：projectId 为空表示「全部运行」。
  projects: [],
  projectId: '',
  projectDraft: '',
  // 共享路径选择器（U04 尾项）：只读浏览项目目录，{path,parent,entries,picked}。
  sharePicker: null,
  // 工作空间（P-308）最近一次拉到的快照；导出（P-307）的目标与默认目录。
  workspace: null,
  exportTarget: null,
  exportDir: '',
  busy: false,
  settled: false,
  cancelPending: false,
  // 预算授权的请求在飞时按钮要禁用：连点两次会追加两次额度，
  // 而用户以为自己只点了一次。
  budgetPending: false,
  stream: null,
  pollTimer: null,
  // 任务中心（C03-2）：对话之外的两个视图。
  runView: 'chat',
  // 时间线分页（U02）：快照只有最近 24 条，更早的按 seq 游标取。
  timelineRunId: '',
  timelineRows: [],
  timelineCursor: null,
  timelineKept: 0,
  timelineCapped: false,
  timelineLoading: false,
  channels: new Map(),
  synth: null,
  synthOpened: false,
  synthTouched: false,
  board: null,
  boardOpen: false,
  boardTimer: null,
  // 详情面板正在编辑哪个 Harness；null 表示面板是关的。
  detailId: null,
};

/* ── 小工具 ─────────────────────────────────────────────── */

function elem(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name, className = 'ico') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value === undefined || value === null ? '' : value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '';
  // 不到一秒的步骤显示「0 秒」会让人以为是计时坏了。
  if (value < 1000) return t('不到 1 秒');
  const total = Math.round(value / 1000);
  if (total < 60) return t('{n} 秒', { n: total });
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return t('{m} 分 {s} 秒', { m: minutes, s: String(seconds).padStart(2, '0') });
  return t('{h} 时 {m} 分', { h: Math.floor(minutes / 60), m: minutes % 60 });
}

function relativeTime(iso) {
  const at = Date.parse(String(iso || ''));
  if (!Number.isFinite(at)) return '';
  const diff = Date.now() - at;
  if (diff < 45_000) return t('刚刚');
  if (diff < 3_600_000) return t('{n} 分钟前', { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t('{n} 小时前', { n: Math.floor(diff / 3_600_000) });
  const date = new Date(at);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function firstLine(text) {
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function basename(value) {
  const parts = String(value || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(value || '');
}

function insidePath(child, parent) {
  const norm = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const target = norm(child);
  const root = norm(parent);
  if (!target || !root) return false;
  return target === root || target.startsWith(`${root}\\`);
}

function trimVersion(value) {
  const text = String(value || '').trim();
  return text.length > 34 ? `${text.slice(0, 33)}…` : text;
}

const prefs = {
  get(key, fallback) {
    try {
      const value = window.localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  },
};

function sessionGet(key) {
  try {
    return window.sessionStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function sessionSet(key, value) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    /* 忽略 */
  }
}

/* ── 提示条 ─────────────────────────────────────────────── */

let toastHost = null;

function ensureToastHost() {
  if (toastHost && toastHost.isConnected) return toastHost;
  toastHost = elem('div', 'toasts');
  toastHost.setAttribute('aria-live', 'polite');
  document.body.append(toastHost);
  return toastHost;
}

function toast(message, tone = 'info') {
  const text = String(message || '').trim();
  if (!text) return;
  const node = elem('div', 'toast', text);
  if (tone === 'error') {
    node.classList.add('is-error');
    node.setAttribute('role', 'alert');
  }
  ensureToastHost().append(node);
  const timer = window.setTimeout(() => node.remove(), tone === 'error' ? 6000 : 3200);
  node.addEventListener('click', () => {
    window.clearTimeout(timer);
    node.remove();
  });
}

/* ── 令牌与网络 ─────────────────────────────────────────── */

function readToken() {
  const match = /(?:^#|&)t=([A-Za-z0-9_-]{16,128})/.exec(String(window.location.hash || ''));
  if (match) {
    sessionSet(TOKEN_KEY, match[1]);
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      /* 忽略 */
    }
    return match[1];
  }
  return sessionGet(TOKEN_KEY);
}

function setConn(online) {
  ui.connState.classList.toggle('is-offline', !online);
  ui.connState.title = online ? t('本地服务已连接') : t('本地服务已断开');
  // 只在断开时露出来。连接正常是默认状态，不该常驻在侧栏最底边 ——
  // 那是最容易被窗口边缘和任务栏遮住的位置。
  ui.connBar.hidden = online;
}

function showBoot(title, copy, withActions) {
  ui.bootTitle.textContent = title;
  ui.bootCopy.textContent = copy;
  ui.bootActions.hidden = !withActions;
  ui.boot.hidden = false;
  ui.window.hidden = true;
}

function hideBoot() {
  ui.boot.hidden = true;
  ui.window.hidden = false;
}

async function api(path, options = {}, attempt = 0) {
  const method = options.method || 'GET';
  const hasBody = options.body !== undefined;
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${state.token}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    });
  } catch {
    // 浏览器可能复用了一条服务端已回收的连接，只读请求重试一次即可。
    if (method === 'GET' && attempt === 0) return api(path, options, 1);
    setConn(false);
    const error = new Error(t('连不上本地服务，进程可能已经退出了'));
    error.code = 'offline';
    throw error;
  }
  setConn(true);
  if (response.status === 401) {
    showBoot(t('令牌已失效'), t('关掉窗口重新打开 icolink。'), true);
    const error = new Error(t('令牌已失效'));
    error.code = 'unauthorized';
    throw error;
  }
  if (!response.ok) {
    let message = t('请求失败（{status}）', { status: response.status });
    let code = 'http';
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string') message = data.error;
      if (data && typeof data.code === 'string') code = data.code;
    } catch {
      /* 响应不是 JSON */
    }
    // 服务端给的是稳定 code + 具体中文：英文界面按 code 说英文，中文界面保留
    // 服务端那句最具体的说明。原文留在 serverMessage 里供技术详情使用。
    const error = new Error(localizeApiError(code, message));
    error.code = code;
    error.serverMessage = message;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

/* ── 状态落地 ───────────────────────────────────────────── */

function applyState(data) {
  state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
  state.modes = Array.isArray(data.modes) && data.modes.length
    ? data.modes
    : [{ id: 'broadcast', name: '广播', hint: '同一指令同时发给所有 Harness。' }];
  state.settings = data.settings || {
    maxConcurrent: 6,
    defaultTimeoutMs: 300_000,
    workspaceRoots: [],
    locale: 'zh',
    theme: 'system',
    historyLimit: 12,
    artifactRetentionDays: 30,
    synthesizeByDefault: true,
  };
  state.secrets = data.secrets && typeof data.secrets === 'object' ? data.secrets : {};
  state.runs = Array.isArray(data.runs) ? data.runs : [];
  // 项目（P-309）：恢复上次选择；项目已被删除/归档时回到「全部运行」，
  // 而不是让侧栏停在一个不存在的 id 上筛出空列表。
  state.projects = Array.isArray(data.projects) ? data.projects : [];
  if (!state.exportDir) state.exportDir = data.defaults?.exportDir || '';
  const savedProject = prefs.get(PROJECT_KEY, '');
  if (!state.projectId && savedProject && state.projects.some((project) => project.id === savedProject)) {
    state.projectId = savedProject;
  }
  if (state.projectId && !state.projects.some((project) => project.id === state.projectId)) {
    state.projectId = '';
  }
  renderProjects();
  // 首屏也走这条路径，别只在 refreshState 里写：否则第一次打开详情页时
  // state.bridge 还是 null，转译层没起来也会显示成正常运行。
  state.bridge = data.bridge || state.bridge;
  // 网络行为台账（P-312）必须在这里也接一次：设置页可能在 refreshState
  // 之前就打开，漏了这一行，网络清单会是一个空列表——而页面看起来完全正常。
  state.network = data.network || state.network;
  state.app = data.app || state.app;
  state.sandbox = data.sandbox || state.sandbox;
  state.historyLimit = clampInt(state.settings.historyLimit, 4, 40, 12);
  // 「新会话默认」只在没有正在编辑的会话时套用，免得刷新状态把用户的手动切换覆盖掉。
  if (!state.run) {
    state.synthesize = state.settings.synthesizeByDefault !== false;
    ui.synthToggle.checked = state.synthesize;
  }

  const roots = Array.isArray(state.settings.workspaceRoots) ? state.settings.workspaceRoots : [];
  const savedCwd = prefs.get(CWD_KEY, '');
  if (savedCwd && roots.some((root) => insidePath(savedCwd, root))) state.cwd = savedCwd;
  else state.cwd = roots[0] || (data.defaults && data.defaults.cwd) || '';

  const known = new Set(state.harnesses.map((item) => item.id));
  state.selected = new Set([...state.selected].filter((id) => known.has(id)));
  pruneSelection();

  if (!state.selected.size) {
    const visible = state.harnesses.filter((item) => item.detected);
    // 缺凭据的先不自动勾上：勾了也发不出去，只会让人以为坏了。
    const preferred = visible.filter((item) => item.enabled !== false && item.authStatus !== 'missing');
    const pool = preferred.length ? preferred : visible;
    state.selected = new Set(pool.slice(0, MAX_SELECT).map((item) => item.id));
  }

  if (!state.modes.some((mode) => mode.id === state.mode)) state.mode = state.modes[0].id;
}

/** 列表或检测结果变了之后，把不再能跑的 id 从勾选里摘掉。 */
function pruneSelection() {
  // 未安装/自检失败的可以留在列表里供配置，但不能继续占着勾选名额：
  // 否则一按发送后端就是 400 harness_missing，用户根本看不出哪里错了。
  const usable = new Set(
    state.harnesses
      .filter((item) => item.detected && item.probeOk !== false)
      .map((item) => item.id),
  );
  state.selected = new Set([...state.selected].filter((id) => usable.has(id)));
}

async function refreshState() {
  const data = await api('/api/state');
  state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
  state.runs = Array.isArray(data.runs) ? data.runs : state.runs;
  state.settings = data.settings || state.settings;
  state.highPrivilegeEnv = Array.isArray(data.highPrivilegeEnv)
    ? data.highPrivilegeEnv.filter((name) => typeof name === 'string')
    : state.highPrivilegeEnv;
  state.secrets = data.secrets || state.secrets;
  state.bridge = data.bridge || state.bridge;
  // 网络行为台账（P-312）：服务端给什么就渲染什么，前端不另抄一份。
  state.network = data.network || state.network;
  state.app = data.app || state.app;
  state.sandbox = data.sandbox || state.sandbox;
  pruneSelection();
  return data;
}

/* ── 渲染：模式 ─────────────────────────────────────────── */

// 早期版本单列过「讨论」模式，语义已并进圆桌，历史记录要能照样显示。
const LEGACY_MODE_NAMES = { discuss: '圆桌' };
const LEGACY_MODE_IDS = { discuss: 'roundtable' };

function normalizeModeId(id) {
  return LEGACY_MODE_IDS[id] || id;
}

function modeName(id) {
  const found = state.modes.find((mode) => mode.id === id);
  return found ? t(found.name) : t(LEGACY_MODE_NAMES[id] || id);
}

function setMode(id) {
  if (!state.modes.some((mode) => mode.id === id)) return;
  state.mode = id;
  const buttons = ui.modeList.querySelectorAll('.mode');
  for (const button of buttons) {
    const active = button.dataset.mode === id;
    button.setAttribute('aria-checked', String(active));
    button.tabIndex = active ? 0 : -1;
  }
  refreshComposer();
}

function renderModes() {
  const frag = document.createDocumentFragment();
  for (const mode of state.modes) {
    const button = elem('button', 'mode', t(mode.name));
    button.type = 'button';
    button.dataset.mode = mode.id;
    button.setAttribute('role', 'radio');
    const active = mode.id === state.mode;
    button.setAttribute('aria-checked', String(active));
    button.tabIndex = active ? 0 : -1;
    button.title = t(mode.hint || '');
    button.addEventListener('click', () => setMode(mode.id));
    button.addEventListener('keydown', onModeKeydown);
    frag.append(button);
  }
  ui.modeList.replaceChildren(frag);
}

function onModeKeydown(event) {
  const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const buttons = [...ui.modeList.querySelectorAll('.mode')];
  if (!buttons.length) return;
  const current = buttons.findIndex((button) => button.dataset.mode === state.mode);
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
  const next = buttons[(current + step + buttons.length) % buttons.length];
  if (next) {
    setMode(next.dataset.mode);
    next.focus();
  }
}

/* ── 渲染：Harness 列表 ─────────────────────────────────── */

/**
 * 侧栏名字下面那行小字：这一轮实际跑哪个模型。
 * 版本号和登录态曾经占着这一行，现在版本号收进 title、登录态交给右侧那个颜色点，
 * 小字只留模型名；阻塞状态（缺凭据/待登录/自检失败）仍然直接显示，
 * 否则用户看不出为什么这个 Harness 勾了也拿不到结果。
 */
/**
 * 「当前用哪个模型」的唯一说法。侧栏小字和状态行都从这里取，
 * 同一个字段在两处给出互相矛盾的说法比不说更糟。
 */
function modelLabel(harness) {
  if (harness.modelApplies === false) return t('由 Harness 自己决定');
  const model = String(harness.model || '').trim();
  if (model) return model;
  // 有模型环境变量但没填时，CLI 会用自己的默认值；靠 {model} 替换的那类
  // 则会把空值原样塞进参数，这时候说「默认模型」是错的。
  return harness.modelEnv ? t('默认模型') : t('未指定');
}

function harnessMeta(harness) {
  if (!harness.detected) return t('未安装 · 找不到命令');
  const model = modelLabel(harness);
  if (harness.probeOk === false) return t('{model} · 自检失败', { model });
  if (harness.authStatus === 'missing') return t('{model} · 缺凭据', { model });
  if (harness.authStatus === 'conflict') return t('{model} · 凭据不一致', { model });
  if (harness.authMode === 'login' && harness.authStatus !== 'ready') {
    return t('{model} · 待登录', { model });
  }
  return model;
}

/** 协作目录里只放这台机器上真正能跑的东西；自定义的例外，否则填错路径就再也改不回来。 */
function visibleHarnesses() {
  return state.harnesses.filter((harness) => (
    harness.detected || harness.custom || state.showMissing
  ));
}

function renderHarnesses() {
  const visible = visibleHarnesses();
  const frag = document.createDocumentFragment();

  for (const harness of visible) {
    const available = Boolean(harness.detected) && harness.probeOk !== false;
    const needsAuth = available && harness.authStatus === 'missing';
    const needsFix = available && harness.authStatus === 'conflict';
    const needsLogin = available && harness.authMode === 'login' && harness.authStatus !== 'ready';
    const li = elem('li', 'harness');
    li.dataset.id = harness.id;
    if (!available) li.classList.add('is-unavailable');
    if (needsAuth) li.classList.add('needs-key');

    // 勾选和「打开配置」分成两个热区：点方框是让不让他参与协作，
    // 点名字/图标才是配置它。混在一个 label 里会互相抢点击。
    const pick = elem('label', 'harness-pick');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = harness.id;
    input.checked = state.selected.has(harness.id);
    input.disabled = !available;
    input.setAttribute('aria-label', available
      ? t('让 {name} 参与协作', { name: harness.name })
      : t('{name}（未安装）', { name: harness.name }));
    input.addEventListener('change', () => {
      if (input.checked) {
        if (state.selected.size >= MAX_SELECT) {
          input.checked = false;
          toast(t('一次最多协调 {n} 个 Harness。', { n: MAX_SELECT }), 'error');
          return;
        }
        state.selected.add(harness.id);
      } else {
        state.selected.delete(harness.id);
      }
      refreshComposer();
    });
    const box = elem('span', 'box');
    box.append(icon('i-check'));
    pick.append(input, box);

    const main = elem('button', 'harness-main');
    main.type = 'button';
    // 小字让给了模型名，版本号退到悬停提示里。
    const version = trimVersion(harness.version);
    main.title = version
      ? t('{name} · {version} · 打开配置', { name: harness.name, version })
      : t('{name} · 打开配置', { name: harness.name });
    const tile = elem('span', 'tile', harness.monogram || String(harness.name || '?').slice(0, 2));

    const body = elem('span', 'harness-body');
    const name = elem('span', 'h-name', harness.name);
    if (harness.custom) name.append(elem('span', 'tag', t('自定义')));
    if (harness.experimental) name.append(elem('span', 'tag', t('实验')));
    const meta = elem('span', 'h-meta', harnessMeta(harness));
    // 冲突时鼠标悬停能看到具体是哪两条引用不一致，而不是只看到一个黄点。
    if (harness.authDetail) meta.title = harness.authDetail;
    body.append(name, meta);

    const dot = elem('span', 'dot');
    if (available) dot.classList.add((harness.probeOk === false || needsAuth || needsLogin || needsFix) ? 'warn' : 'ok');

    main.append(tile, body, dot);
    main.addEventListener('click', () => openHarness(harness.id));

    li.append(pick, main);
    frag.append(li);
  }

  if (!visible.length) {
    const empty = elem('li', 'harness-empty');
    empty.append(
      elem('strong', '', t('没有检测到已安装的 Harness')),
      elem('span', '', t('先安装一个 CLI，或点右上角的 + 添加自定义 Harness。')),
    );
    frag.append(empty);
  }

  ui.harnessList.replaceChildren(frag);
  renderHarnessNote();
}

function renderHarnessNote() {
  const total = visibleHarnesses();
  const installed = total.filter((harness) => harness.detected).length;
  const blocked = total.filter((harness) => harness.detected && harness.authStatus === 'missing').length;
  // 统计只算本机真装了的：未安装的 authStatus 一律是 none，
  // 不加 detected 这个条件会把它们算成「待登录」。
  const login = total.filter((harness) => (
    harness.detected && harness.authMode === 'login' && harness.authStatus !== 'ready'
  )).length;
  const failed = total.filter((harness) => harness.detected && harness.probeOk === false).length;
  if (!installed) {
    ui.harnessNote.textContent = t('本机没有可用的 Harness。');
  } else {
    // 「N 个已安装」数一眼就知道，不再占一行；这行只留需要动手处理的情况。
    const bits = [];
    if (blocked) bits.push(t('{n} 个缺凭据', { n: blocked }));
    if (login) bits.push(t('{n} 个待登录', { n: login }));
    if (failed) bits.push(t('{n} 个自检失败', { n: failed }));
    ui.harnessNote.textContent = bits.join(' · ');
  }
  ui.harnessNote.hidden = !ui.harnessNote.textContent;
  ui.harnessNote.title = t('只显示本机已安装的 Harness；点名字可以配置它。');

  // 未安装的折叠成一行入口：默认不占地方，但需要时能找回来。
  const missing = state.harnesses.filter((harness) => !harness.detected && !harness.custom).length;
  ui.harnessMore.hidden = missing === 0;
  if (missing) {
    ui.harnessMore.textContent = state.showMissing
      ? t('收起未安装的 {n} 个', { n: missing })
      : t('另有 {n} 个未安装 · 显示', { n: missing });
    ui.harnessMore.setAttribute('aria-expanded', String(state.showMissing));
  }
}

/* ── 渲染：历史 ─────────────────────────────────────────── */

function renderHistory() {
  // 项目筛选只影响侧栏列表；「全部运行」仍能看到未归属项目的历史。
  const source = state.projectId
    ? state.runs.filter((run) => run.projectId === state.projectId)
    : state.runs;
  const items = source.slice(0, state.historyLimit || 12);
  if (!items.length) {
    ui.historyList.replaceChildren(elem(
      'li',
      'history-empty',
      state.projectId ? t('这个项目还没有会话') : t('还没有会话'),
    ));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const run of items) {
    const li = elem('li');
    const button = elem('button', 'history');
    button.type = 'button';
    if (run.id === state.currentRunId) button.classList.add('is-current');
    // 正在跑的那一条要认得出来：翻到别的会话时，它是唯一能点回去的地方。
    if (run.id === state.liveRunId) button.classList.add('is-live');

    const dot = elem('span', 'dot');
    if (run.state === 'COMPLETED' && run.outcome !== 'partial') dot.classList.add('ok');
    else if (run.state === 'COMPLETED' || !TERMINAL.has(run.state)) dot.classList.add('warn');

    button.append(
      dot,
      elem('span', 'h-mode', modeName(run.mode)),
      // 标题是服务端按规则概括出来的（去客套、去语气词、取第一句），
      // 原句只进 tooltip：侧栏要的是一眼能分辨的短标签，不是一句话。
      elem('span', 'h-prompt', run.title || firstLine(run.prompt) || t('（无指令）')),
      elem('span', 'h-meta', relativeTime(run.createdAt)),
    );
    button.title = `${runText(run.state, run.outcome)} · ${run.prompt || ''}`;
    button.addEventListener('click', () => {
      loadRun(run.id).catch((error) => toast(errText(error), 'error'));
    });
    li.append(button);
    frag.append(li);
  }
  ui.historyList.replaceChildren(frag);
}

/**
 * 把一个 run 的最新状态并进 state.runs。
 *
 * 新起的会话必须当场进列表：原来只有 /api/state 才会把新会话带回来，而它只在
 * 发起和结束时各取一次，于是整个运行期间侧栏里根本看不到这次会话 ——
 * 「运行中也能看到最近记录」这件事从第一步就不成立。
 * 已经存在的按原位更新，不挪到最前面：创建时间不会变，挪了反而打乱顺序。
 */
function rememberRun(run) {
  if (!run || !run.id) return;
  const index = state.runs.findIndex((item) => item.id === run.id);
  if (index === -1) state.runs.unshift(run);
  else state.runs[index] = { ...state.runs[index], ...run };
}

/* ── 指令台状态 ─────────────────────────────────────────── */

function selectedHarnesses() {
  return state.harnesses.filter((harness) => state.selected.has(harness.id));
}

/**
 * 有没有会话在跑。看 liveRunId 而不是 state.run：翻历史时屏幕上那个是存档，
 * 不是它在跑。用 state.run 判断会让「翻一眼历史」把发送按钮解锁，进而能并发
 * 再起一次协作。
 */
function isRunActive() {
  return Boolean(state.liveRunId);
}

function canSend() {
  return Boolean(state.token)
    && !state.busy
    && !isRunActive()
    && state.selected.size > 0
    && selectedHarnesses().some((harness) => harness.authStatus !== 'missing')
    && ui.prompt.value.trim().length > 0;
}

/** 选中了但没有凭据的 Harness：能启动，但一定会被模型服务拒绝。 */
function authBlocked() {
  return selectedHarnesses().filter((harness) => harness.authStatus === 'missing');
}

/**
 * 只有全都没凭据时才拦发送；只要还有能跑的就放行，
 * 免得一个还没登录的 WorkBuddy 把整批协作卡死。
 */
function blockedNote(blocked) {
  if (!blocked.length) return '';
  return t('{names} 尚未就绪，这一轮可能拿不到结果。', { names: blocked.map((item) => item.name).join('、') });
}

/**
 * 指令台上方那一行：只说「现在挡住你的事」，不再复述模式机制——
 * 模式怎么跑已经用大字号写在窗口中央，两处重复只会让界面处处是字。
 * 一切正常时返回空串，整行不占高度。
 */
function composerHint() {
  // 有会话在跑时，最该说清楚的是「为什么发不出去」。正看着它的话上面标题已经写着
  // 运行中，不必重复；翻到别处时才需要解释，并顺手指出回哪儿。
  if (isRunActive() && (!state.run || state.run.id !== state.liveRunId)) {
    return t('另一个会话还在运行：可以先停止它，或者在最近记录里点回那一条。');
  }
  const count = selectedHarnesses().length;
  const blocked = authBlocked();
  if (!count) return t('先在左侧勾选参与协作的 Harness。');
  if (blocked.length === count) {
    // authHint 是一整句说明，塞进「先补齐 …」里读不通；这里只认真正的凭据名。
    const allLogin = blocked.every((item) => !item.needsKey?.length && item.authMode === 'login');
    const allEnv = blocked.every((item) => item.needsKey?.length);
    if (allEnv) {
      const keys = [...new Set(blocked.map((item) => item.needsKey[0]))];
      if (keys.length === 1) return t('选中的 {n} 个都还没就绪，先补齐 {key}。', { n: count, key: keys[0] });
      return t('选中的 {n} 个都还没就绪，先补齐各自的凭据。', { n: count });
    }
    // 混合认证方式时不能拿第一个人代表所有人：登录完它，另一个缺 key 的仍然跑不了。
    if (allLogin) return t('选中的 {n} 个都还没登录，先在详情页完成登录。', { n: count });
    return t('选中的 {n} 个都还没就绪，先在详情页完成配置。', { n: count });
  }
  return blockedNote(blocked);
}

function syncRunControls() {
  const active = isRunActive();
  ui.stopBtn.hidden = !active;
  ui.stopBtn.disabled = state.cancelPending;
  // 侧栏那个「新建会话」恒定占位，只按「有没有会话可清空」开关，
  // 免得它一会儿出现一会儿消失，把下面的最近记录顶来顶去。
  ui.newBtn.disabled = !state.run;

  const participants = state.run ? state.run.steps.length + (state.run.synthesis ? 1 : 0) : 0;
  ui.boardBtn.hidden = participants === 0;
  if (participants) ui.boardCount.textContent = String(participants);

  document.title = active ? `● ${t('icolink · 协作台')}` : t('icolink · 协作台');
}

/**
 * 空状态中央显示当前协作模式：名字给到最大字号，下面一句话说清它怎么跑。
 * 任务一开始 `#empty-state` 就整体隐藏，所以这段描述天然只在「还没开始时」出现。
 */
/* ── 首次使用向导（UI-06） ───────────────────────────────
   不自动弹模态：首次进入只在空状态里放一张卡片，点开才走四步。
   每一步都可以跳过——没配沙箱、没建项目也能先跑一条简单任务。 */

const ONBOARD_SAMPLES = [
  {
    id: 'explore',
    title: '先看看这个目录',
    desc: '让一个执行者读目录、总结项目；空目录就写一份 README。',
    prompt: '在当前工作目录里列出文件，用 5 句话总结这个项目是做什么的；如果目录是空的，就创建 README.md 写一段简介。',
  },
  {
    id: 'multi',
    title: '试一次多执行者协作',
    desc: '两个执行者各自描述项目结构，汇总者对比共同点与差异。',
    prompt: '让两个执行者分别用三句话描述当前目录的项目结构，最后由汇总者列出两者的共同点与差异。',
  },
  {
    id: 'none',
    title: '先不运行',
    desc: '直接进入界面，之后自己写第一条指令。',
    prompt: '',
  },
];

const onboardState = { step: 1, sandboxMode: 'off', sample: 'explore' };

function onboardSamples() {
  return ONBOARD_SAMPLES.map((item) => ({
    ...item,
    title: t(item.title),
    desc: t(item.desc),
    prompt: item.prompt ? t(item.prompt) : '',
  }));
}

/** 首次使用的入口只在「真的什么都没有」时出现：有项目或有历史就不再打扰。 */
function renderOnboardCard() {
  if (!ui.onboardCard) return;
  const done = prefs.get(ONBOARD_KEY, '') === 'done';
  const firstRun = !state.projects.length && !state.runs.length;
  ui.onboardCard.hidden = done || !firstRun;
}

function onboardStatus(item) {
  if (!item.detected) return { tone: 'off', text: t('未检测到') };
  if (item.authStatus === 'missing') return { tone: 'warn', text: t('缺凭据') };
  if (item.authStatus === 'conflict') return { tone: 'warn', text: t('凭据不一致') };
  if (item.authStatus === 'ready') return { tone: 'ok', text: t('可用') };
  return { tone: 'ok', text: t('已检测到') };
}

function renderOnboardHarnesses() {
  if (!ui.onboardHarnessList) return;
  ui.onboardHarnessList.replaceChildren();
  if (!state.harnesses.length) {
    const li = document.createElement('li');
    li.className = 'onboard-harness is-off';
    li.textContent = t('还没有检测到任何执行者。');
    ui.onboardHarnessList.append(li);
  }
  for (const item of state.harnesses) {
    const status = onboardStatus(item);
    const li = document.createElement('li');
    li.className = `onboard-harness is-${status.tone}`;
    const dot = document.createElement('span');
    dot.className = 'onboard-harness-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = item.name || item.id;
    const small = document.createElement('small');
    small.textContent = `${item.id} · ${status.text}`;
    text.append(strong, small);
    li.append(dot, text);
    ui.onboardHarnessList.append(li);
  }
  const usable = state.harnesses.filter(
    (item) => item.detected && item.probeOk !== false && item.authStatus !== 'missing',
  ).length;
  ui.onboardHarnessNote.textContent = usable
    ? t('{n} 个可用。', { n: usable })
    : t('还没有可用执行者：可以先去 Harness 详情页登录，再回来重新检测；也可以跳过，之后再配。');
}

function renderOnboardSandbox() {
  for (const radio of ui.onboardSandbox?.querySelectorAll('input[name="onboard-sandbox"]') || []) {
    radio.checked = radio.value === onboardState.sandboxMode;
    radio.closest('.wiz-card')?.classList.toggle('is-picked', radio.checked);
  }
  const info = state.sandbox || {};
  if (!ui.onboardSandboxNote) return;
  ui.onboardSandboxNote.textContent = info.available
    ? t('本机可用机制：{mechanism}。它限制的是文件写入范围，读取与网络取决于机制。', {
      mechanism: info.mechanism || 'sandbox',
    })
    : t('本机没有可用的系统级沙箱：选「强制」会拒绝启动，「优先」会退回未隔离运行。');
}

function renderOnboardSamples() {
  if (!ui.onboardSamples) return;
  ui.onboardSamples.replaceChildren();
  for (const sample of onboardSamples()) {
    const label = document.createElement('label');
    label.className = 'wiz-card onboard-sample';
    if (onboardState.sample === sample.id) label.classList.add('is-picked');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'onboard-sample';
    radio.value = sample.id;
    radio.checked = onboardState.sample === sample.id;
    radio.addEventListener('change', () => {
      onboardState.sample = sample.id;
      for (const card of ui.onboardSamples.querySelectorAll('.onboard-sample')) {
        card.classList.toggle('is-picked', card.querySelector('input')?.checked === true);
      }
      updateOnboardFinishLabel();
    });
    const strong = document.createElement('strong');
    strong.textContent = sample.title;
    const small = document.createElement('small');
    small.textContent = sample.desc;
    label.append(radio, strong, small);
    ui.onboardSamples.append(label);
  }
}

function updateOnboardFinishLabel() {
  if (!ui.onboardFinish) return;
  ui.onboardFinish.textContent = onboardState.sample === 'none'
    ? t('完成')
    : t('完成并填入任务');
}

function renderOnboardStep() {
  if (!ui.onboardDialog) return;
  const step = onboardState.step;
  if (ui.onboardProgress) {
    ui.onboardProgress.textContent = t('第 {current} / {total} 步', { current: step, total: 4 });
  }
  for (const section of ui.onboardDialog.querySelectorAll('[data-onboard-step]')) {
    section.hidden = Number(section.dataset.onboardStep) !== step;
  }
  for (const item of ui.onboardSteps?.querySelectorAll('li') || []) {
    const value = Number(item.dataset.step);
    item.classList.toggle('is-current', value === step);
    item.classList.toggle('is-done', value < step);
  }
  if (ui.onboardPrev) ui.onboardPrev.hidden = step === 1;
  if (ui.onboardNext) {
    ui.onboardNext.hidden = step === 4;
    ui.onboardNext.textContent = step === 3 ? t('下一步：确认') : t('下一步');
  }
  if (ui.onboardFinish) ui.onboardFinish.hidden = step !== 4;
  if (step === 2) renderOnboardHarnesses();
  if (step === 3) renderOnboardSandbox();
  if (step === 4) {
    renderOnboardSamples();
    updateOnboardFinishLabel();
  }
}

function openOnboarding() {
  if (!ui.onboardDialog) return;
  onboardState.step = 1;
  onboardState.sandboxMode = state.settings?.sandbox?.mode || 'off';
  onboardState.sample = 'explore';
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  if (ui.onboardCwd) ui.onboardCwd.value = state.cwd || roots[0] || '';
  if (ui.onboardCwdNote) {
    ui.onboardCwdNote.textContent = t('留空表示沿用当前目录；之后可以在输入框左侧的目录按钮里随时更换。');
  }
  if (ui.onboardNote) ui.onboardNote.textContent = '';
  renderOnboardStep();
  if (typeof ui.onboardDialog.showModal === 'function') ui.onboardDialog.showModal();
  else ui.onboardDialog.setAttribute('open', '');
  // 打开后把焦点放到第一步的输入框：默认焦点会落在右上角关闭按钮上。
  ui.onboardCwd?.focus();
}

function closeOnboarding() {
  if (!ui.onboardDialog) return;
  if (typeof ui.onboardDialog.close === 'function') ui.onboardDialog.close();
  else ui.onboardDialog.removeAttribute('open');
}

/** 跳过与完成都记一笔：卡片不再出现，但设置里可以随时重新打开。 */
function markOnboarded() {
  prefs.set(ONBOARD_KEY, 'done');
  renderOnboardCard();
}

function skipOnboarding() {
  markOnboarded();
  closeOnboarding();
}

async function finishOnboarding() {
  const cwd = String(ui.onboardCwd?.value || '').trim();
  const roots = Array.isArray(state.settings?.workspaceRoots)
    ? [...state.settings.workspaceRoots]
    : [];
  let nextRoots = roots;
  if (cwd && !roots.some((root) => insidePath(cwd, root))) {
    if (roots.length >= 8) {
      onboardState.step = 1;
      ui.onboardCwdNote.textContent = t('允许目录最多 8 个，先在工作空间里删一个再添加。');
      renderOnboardStep();
      return false;
    }
    nextRoots = [...roots, cwd];
  }
  const currentMode = state.settings?.sandbox?.mode || 'off';
  const patch = {};
  if (nextRoots.join('\n') !== roots.join('\n')) patch.workspaceRoots = nextRoots;
  if (onboardState.sandboxMode !== currentMode) {
    patch.sandbox = { ...(state.settings?.sandbox || {}), mode: onboardState.sandboxMode };
  }

  ui.onboardFinish.disabled = true;
  if (ui.onboardNote) ui.onboardNote.textContent = '';
  try {
    if (Object.keys(patch).length) {
      const data = await api('/api/settings', { method: 'PATCH', body: patch });
      state.settings = data.settings || state.settings;
    }
    const savedRoots = Array.isArray(state.settings?.workspaceRoots)
      ? state.settings.workspaceRoots
      : [];
    if (cwd) {
      if (savedRoots.some((root) => insidePath(cwd, root))) state.cwd = cwd;
      else {
        // 服务端会丢掉不存在/过宽的目录：回到第一步说清楚，而不是假装保存成功。
        onboardState.step = 1;
        ui.onboardCwdNote.textContent = t('这个目录不存在或不在允许范围内，换一个再试。');
        renderOnboardStep();
        return false;
      }
    }
    prefs.set(CWD_KEY, state.cwd || '');
    markOnboarded();
    const sample = onboardSamples().find((item) => item.id === onboardState.sample);
    if (sample?.prompt) {
      ui.prompt.value = sample.prompt;
      autosizePrompt();
    }
    refreshComposer();
    closeOnboarding();
    if (sample?.prompt) {
      ui.prompt.focus();
      toast(t('快速开始完成。确认执行者后点「发送」才会真正启动。'));
    } else {
      toast(t('快速开始完成。'));
    }
    return true;
  } catch (error) {
    if (ui.onboardNote) ui.onboardNote.textContent = errText(error);
    return false;
  } finally {
    ui.onboardFinish.disabled = false;
  }
}

/* ── 帮助（UI-06） ─────────────────────────────────────── */

function openHelp() {
  if (!ui.helpDialog) return;
  if (typeof ui.helpDialog.showModal === 'function') ui.helpDialog.showModal();
  else ui.helpDialog.setAttribute('open', '');
}

function closeHelp() {
  if (!ui.helpDialog) return;
  if (typeof ui.helpDialog.close === 'function') ui.helpDialog.close();
  else ui.helpDialog.removeAttribute('open');
}

/** `?` 只在非输入场景触发；F1 任何时候都开。 */
function isTypingTarget(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    || target?.isContentEditable === true;
}

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  const asked = event.key === 'F1'
    || (event.key === '?' && !isTypingTarget(event.target));
  if (!asked) return;
  event.preventDefault();
  if (ui.helpDialog?.open) closeHelp();
  else openHelp();
});

function renderEmpty() {
  if (state.run) return;
  const mode = state.modes.find((item) => item.id === state.mode) || state.modes[0];
  if (!mode) return;
  ui.emptyModeName.textContent = t(mode.name);
  ui.emptyModeDesc.textContent = t(mode.hint || '');
  ui.emptyModeDesc.hidden = !mode.hint;
  renderOnboardCard();
}

/* ── 附件：选文件 / 选文件夹 / 拖进来 ─────────────────────── */

/**
 * 上传走 multipart，不能复用 api()：那里会强制 Content-Type: application/json，
 * 把浏览器自动生成的 boundary 顶掉，服务端就再也切不出文件段了。
 */
async function apiUpload(form) {
  const response = await fetch('/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.token}` },
    body: form,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(localizeApiError(
      data?.code,
      data?.message || data?.error || t('上传失败（{status}）', { status: response.status }),
    ));
  }
  return data;
}

/* 抽取状态 → 界面文案（P-305）。空串表示不需要提示：`text` 本来就无需抽取。 */
const EXTRACT_STATUS_TEXT = {
  extracted: '已转文本',
  unsupported: '未提取',
  empty: '未抽出正文',
  timeout: '解析超时',
  crashed: '解析失败',
  busy: '解析排队已满',
  too_large: '超过解析上限',
  deadline: '超出本批解析预算',
  write_failed: '正文副本未写成',
  cancelled: '解析已取消',
  // OCR 的四种结局要分开显示：用户需要知道「没引擎」「跑空」「超时」
  // 与「不需要抽取」是四件事，否则只会觉得文件坏了。
  ocr_unavailable: '未装 OCR 引擎',
  ocr_empty: 'OCR 未识别出文字',
  ocr_timeout: 'OCR 超时',
  ocr_failed: 'OCR 失败',
  ocr_budget: '本次 OCR 张数已用完',
};

function extractLabel(status) {
  const key = EXTRACT_STATUS_TEXT[status];
  return key ? t(key) : '';
}

/** 体积格式化：只在预览面板与产出行用，够读就行，不做精确换算。 */
function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 打开产物预览。
 *
 * 附件 chip 与产出行共用这一条路径：它们都只有一个 artifactId，
 * 不知道也不该知道文件在哪、有多大、能不能读——那些由服务端验证。
 */
async function openArtifactPreview(artifactId) {
  if (!artifactId) return;
  state.preview = { id: artifactId, data: null };
  ui.artifactTitle.textContent = t('正在读取…');
  ui.artifactSub.textContent = '';
  ui.artifactFacts.replaceChildren();
  ui.artifactNote.hidden = true;
  ui.artifactText.hidden = true;
  ui.artifactText.textContent = '';
  ui.artifactPager.hidden = true;
  if (ui.artifactDownload) ui.artifactDownload.disabled = true;
  showSheet(ui.artifactDialog);
  await loadArtifactPage(0);
}

async function loadArtifactPage(offset) {
  const preview = state.preview;
  if (!preview) return;
  try {
    const data = await api(`/api/artifacts/${encodeURIComponent(preview.id)}/preview?offset=${Math.max(0, offset)}&limit=20000`);
    preview.data = data;
    renderArtifactPreview();
  } catch (error) {
    if (ui.artifactDownload) ui.artifactDownload.disabled = true;
    ui.artifactTitle.textContent = t('读不出这个产物');
    ui.artifactFacts.replaceChildren();
    ui.artifactNote.hidden = false;
    ui.artifactNote.textContent = errText(error);
    ui.artifactText.hidden = true;
    ui.artifactPager.hidden = true;
  }
}

/**
 * 下载原件（U04 尾项）。
 *
 * 预览只读文件头部 2 MB；「预览窗口到此为止」之后必须有一条能拿到全文的路。
 * 走 fetch 而不是 <a href>：下载接口要 Bearer 令牌，普通链接带不上。
 */
async function downloadArtifact() {
  const preview = state.preview;
  if (!preview?.id) return;
  const button = ui.artifactDownload;
  if (button) button.disabled = true;
  try {
    const response = await fetch(`/api/artifacts/${encodeURIComponent(preview.id)}/download`, {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: 'no-store',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(localizeApiError(data.code, data.error || t('下载失败')));
    }
    const blob = await response.blob();
    const name = String(preview.data?.artifact?.name || preview.data?.artifact?.path || 'artifact')
      .split(/[\\/]/).pop() || 'artifact';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name.replace(/[\\/:*?"<>|]+/g, '_');
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    toast(error?.message || errText(error), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

function artifactFact(label, value, mono = false) {
  const row = elem('div', 'artifact-fact');
  row.append(elem('dt', '', label));
  row.append(elem('dd', mono ? 'is-mono' : '', value));
  return row;
}

/** 二进制 / 抽不出正文时，把「为什么」说清楚，而不是只显示一个空框。 */
function binaryReason(reason) {
  const key = {
    unsupported: '这类文件不做文本抽取（图片、压缩包或未知二进制）。',
    empty: '解析跑完了，但没有可信正文（可能是扫描件或编码字体）。',
    timeout: '解析超时，正文没有抽出来。',
    crashed: '解析线程崩溃，正文没有抽出来。',
    too_large: '文件超过单份解析上限，没有抽取。',
    deadline: '这一批附件的解析预算已用完。',
    busy: '解析队列已满，稍后重新上传可以再试。',
    write_failed: '正文抽出来了，但副本没有写成。',
    cancelled: '解析被取消。',
    ocr_unavailable: '本机没有 OCR 引擎，图片按原文件交给支持图片输入的 Harness。',
    ocr_empty: 'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）。',
    ocr_timeout: 'OCR 超时，正文没有抽出来。',
    ocr_failed: 'OCR 引擎出错，正文没有抽出来。',
    ocr_budget: '本次上传的 OCR 张数已用完，这张按原文件传递。',
    extracted: '可读副本已不存在；原件是二进制，无法按文本预览。',
    binary: '这是二进制文件，无法按文本预览。',
  }[reason] || '这是二进制文件，无法按文本预览。';
  return t(key);
}

function renderArtifactPreview() {
  const data = state.preview?.data;
  if (!data?.artifact) return;
  const item = data.artifact;
  // 原件能读到才允许下载：binary / 读取失败时留给上面的错误分支处理。
  if (ui.artifactDownload) ui.artifactDownload.disabled = false;
  const scopeText = { input: '输入材料', output: '任务产出', final: '最终交付' }[item.scope] || '任务产出';
  ui.artifactTitle.textContent = item.name;
  ui.artifactSub.textContent = item.path;

  const facts = [
    artifactFact(t('类型'), item.mediaType || '—'),
    artifactFact(t('大小'), formatBytes(item.size) || '—'),
    artifactFact(t('归属'), t(scopeText)),
  ];
  if (item.taskId) facts.push(artifactFact(t('任务'), item.taskId));
  if (item.sourceHarness) {
    facts.push(artifactFact(t('执行者'), harnessById(item.sourceHarness)?.name || item.sourceHarness));
  }
  if (item.extractStatus) facts.push(artifactFact(t('解析状态'), extractLabel(item.extractStatus) || item.extractStatus));
  if (item.sha256) {
    facts.push(artifactFact(t('SHA-256'), `${item.sha256.slice(0, 16)}…`, true));
  } else if (item.hashSkipped) {
    facts.push(artifactFact(t('SHA-256'), t('文件过大，未计算')));
  }
  if (item.duplicateOf) facts.push(artifactFact(t('重复文件'), t('与另一条产物的内容相同')));
  facts.push(artifactFact(t('路径'), item.path, true));
  ui.artifactFacts.replaceChildren(...facts);

  if (data.kind === 'binary') {
    ui.artifactText.hidden = true;
    ui.artifactPager.hidden = true;
    ui.artifactNote.hidden = false;
    ui.artifactNote.textContent = binaryReason(data.reason);
    return;
  }

  ui.artifactNote.hidden = data.kind !== 'extracted';
  if (data.kind === 'extracted') {
    ui.artifactNote.textContent = t('下面是抽取出的正文；原件仍在磁盘上，Harness 读的是原件。');
  }
  ui.artifactText.hidden = false;
  ui.artifactText.textContent = data.text || '';
  const total = Number(data.total) || 0;
  ui.artifactPager.hidden = total === 0;
  const from = total ? data.offset + 1 : 0;
  const to = data.offset + (data.text || '').length;
  // partial 表示服务端只读了文件头部：这时 total 不是全文长度，不能写成「共 N 字」。
  // 窗口读完了还要再说一句「到此为止」——只把「下一页」变灰，看起来像全文结束。
  ui.artifactRange.textContent = data.partial
    ? (data.windowExhausted
      ? t('第 {from}–{to} 字 · 只预览了前 {size}，预览窗口到此为止；全文请下载原件', {
        from, to, size: formatBytes(data.fileBytes),
      })
      : t('第 {from}–{to} 字 · 文件较大，只读了前 {size}', {
        from, to, size: formatBytes(data.fileBytes),
      }))
    : t('第 {from}–{to} 字，共 {total} 字', { from, to, total });
  ui.artifactPrev.disabled = !data.offset;
  ui.artifactNext.disabled = data.nextOffset == null;
}

function renderAttachments() {
  if (!ui.attachList) return;
  ui.attachList.hidden = state.attachments.length === 0;
  ui.attachList.replaceChildren(...state.attachments.map((item) => {
    const chip = document.createElement('span');
    chip.className = 'attach-chip';
    // 磁盘路径比文件名有用得多：出问题时用户要能自己去找这个文件。
    chip.title = item.path;
    if (item.artifactId) {
      chip.classList.add('is-openable');
      chip.setAttribute('role', 'button');
      chip.tabIndex = 0;
      const open = () => {
        openArtifactPreview(item.artifactId).catch((error) => toast(errText(error), 'error'));
      };
      chip.addEventListener('click', open);
      chip.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      });
    }
    const name = document.createElement('span');
    name.className = 'attach-chip-name';
    name.textContent = item.name;
    chip.append(name);
    // 抽取状态必须让用户看见：读不出内容时，他要能分清是「没抽出来」
    // 还是「抽出来了但 Harness 没用」，而不是对着一份文档猜。
    const label = extractLabel(item.textStatus);
    if (label && item.textStatus !== 'text') {
      const note = elem('span', 'attach-chip-note', label);
      note.title = item.mediaType ? t('类型：{type}', { type: item.mediaType }) : '';
      if (item.textStatus !== 'extracted') note.classList.add('is-muted');
      chip.append(note);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', t('移除附件'));
    remove.title = t('移除附件');
    remove.textContent = '×';
    remove.addEventListener('click', (event) => {
      // chip 本身现在也是「打开预览」的按钮，点删除不能顺手把预览打开。
      event.stopPropagation();
      state.attachments = state.attachments.filter((one) => one.path !== item.path);
      renderAttachments();
    });
    chip.append(remove);
    return chip;
  }));
}

/**
 * 把文件上传到当前工作目录，成功后挂成 chip。
 *
 * 选完立刻上传，而不是等点发送才传：拖一个几十 MB 的包进来，如果等到发送那一步
 * 才发现传不上去，中间那段时间界面是零反馈的。代价是用户最终没发送就会留下
 * 孤儿文件——它们都落在 <cwd>/.icolink/uploads/ 下，不会散在工作目录里。
 */
async function uploadFiles(fileList) {
  const files = [...(fileList || [])].filter((item) => item && item.name);
  if (!files.length || !ui.attachList) return;
  ui.attachList.hidden = false;
  const busy = document.createElement('span');
  busy.className = 'attach-chip is-pending';
  busy.textContent = files.length > 1
    ? t('正在上传 {n} 个文件…', { n: files.length })
    : t('正在上传 {name}…', { name: files[0].name });
  ui.attachList.append(busy);
  try {
    const form = new FormData();
    // 字段顺序无所谓，但 cwd 必须带上：服务端要靠它走工作区白名单后才落盘。
    for (const file of files) form.append('file', file, file.name);
    form.append('cwd', state.cwd || '');
    const data = await apiUpload(form);
    state.attachments.push(...(data.files || []));
    if (data.skipped) {
      const reasons = data.skippedReasons || {};
      const why = [
        reasons.tooMany ? t('超出数量上限 {n} 个', { n: reasons.tooMany }) : '',
        reasons.tooLarge ? t('超过单文件大小上限 {n} 个', { n: reasons.tooLarge }) : '',
        reasons.unsafeName ? t('文件名不合法 {n} 个', { n: reasons.unsafeName }) : '',
      ].filter(Boolean).join('、');
      toast(
        why
          ? t('有 {n} 个文件没有上传：{why}', { n: data.skipped, why })
          : t('有 {n} 个文件没有上传。', { n: data.skipped }),
        'error',
      );
    }
  } catch (error) {
    toast(errText(error), 'error');
  } finally {
    busy.remove();
    renderAttachments();
  }
}

/* 「附件」按钮 = 文件 / 文件夹二选一。
 *
 * 浏览器的两个选择器互斥：`multiple` 只能选文件，`webkitdirectory` 只能选目录，
 * 没有一种能同时选两者。所以按钮弹出一个小菜单，选完立刻收起——并排摆两个
 * 同权重的按钮会让「附件」和「文件夹」看起来是两件事，其实是一件事。 */
function setAttachMenu(open) {
  if (!ui.attachMenu || !ui.attachBtn) return;
  ui.attachMenu.hidden = !open;
  ui.attachBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.attachPicker?.classList.toggle('is-open', open);
  if (open) ui.attachMenu.querySelector('button')?.focus();
}

function bindAttachments() {
  ui.attachBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAttachMenu(ui.attachMenu?.hidden !== false);
  });
  ui.attachMenu?.addEventListener('click', (event) => {
    const item = event.target.closest('[data-act]');
    if (!item) return;
    setAttachMenu(false);
    // 菜单收起后再开选择器：某些平台上对话框会抢焦点，先收菜单才不会留个残影。
    if (item.dataset.act === 'dir') ui.attachDirInput?.click();
    else ui.attachInput?.click();
  });
  // 点别处、按 Esc、窗口失焦都要收：菜单悬在输入框上方，赖着不走会挡住正文。
  document.addEventListener('click', (event) => {
    if (!ui.attachPicker?.contains(event.target)) setAttachMenu(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && ui.attachMenu?.hidden === false) {
      setAttachMenu(false);
      ui.attachBtn?.focus();
    }
    // 模态打开时全局快捷键让位：Esc 先关对话框（浏览器默认行为），
    // ⌘1/2/3 也不该把对话框背后的视图切走。
    if (document.querySelector('dialog[open]')) return;
    // ⌘1/2/3 切目的地。输入框里也认：这三个键在任何应用里都不该输入数字。
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const target = { '1': 'sessions', '2': 'workflows', '3': 'triggers' }[event.key];
      if (target) {
        event.preventDefault();
        setView(target);
      }
    }
    // 在工作流里按 Esc = 返回会话（先问未保存的改动）。
    if (event.key === 'Escape' && document.body.dataset.view === 'workflows') {
      const target = event.target;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (workflowEditor?.close()) event.preventDefault();
    }
  });
  window.addEventListener('blur', () => setAttachMenu(false));

  // 选完必须清空 value：否则连着选同一个文件，change 不会再次触发。
  ui.attachInput?.addEventListener('change', () => {
    uploadFiles(ui.attachInput.files);
    ui.attachInput.value = '';
  });
  ui.attachDirInput?.addEventListener('change', () => {
    uploadFiles(ui.attachDirInput.files);
    ui.attachDirInput.value = '';
  });

  // 拖拽：整窗接收。用 dragenter 计数而不是 dragleave 直接关，是因为
  // 鼠标划过子元素时会先触发一次 leave，直接关会让高亮一闪一闪。
  let depth = 0;
  const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
  const highlight = (on) => ui.composer?.classList.toggle('is-dropping', on);
  window.addEventListener('dragenter', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth += 1;
    highlight(true);
  });
  window.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    // 不拦掉这个，Electron 会把文件当导航目标直接打开。
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!carriesFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) highlight(false);
  });
  window.addEventListener('drop', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    highlight(false);
    uploadFiles(event.dataTransfer?.files);
  });
}

function envPair(label, value) {
  const wrap = elem('div', 'env-pair');
  wrap.append(elem('dt', '', label), elem('dd', '', value));
  return wrap;
}

/**
 * 执行环境摘要（UI-04）。
 *
 * 说的是「这一次实际会以什么权限跑」，不是设置页里选了什么：
 * 例如设置要求强制沙箱但本机没有机制，这里必须显示「会被拒绝」而不是「已隔离」。
 */
function renderEnvSummary() {
  if (!ui.envGrid) return;
  const settings = state.settings || {};
  const project = state.projects.find((item) => item.id === state.projectId) || null;
  const harnesses = selectedHarnesses();
  const undetected = harnesses.filter((item) => item.detected === false);
  const sandbox = settings.sandbox || {};
  const best = state.sandbox?.best || '';
  const mode = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  const warnings = [];

  let isolation = t('未启用');
  if (mode === 'required') {
    isolation = best ? t('强制 · {mechanism}', { mechanism: best }) : t('强制 · 本机不可用');
    if (!best) warnings.push(t('设置要求强制沙箱，但本机没有可用机制：启动会被拒绝，而不是裸跑。'));
  } else if (mode === 'prefer') {
    isolation = best ? t('优先 · {mechanism}', { mechanism: best }) : t('优先 · 本机不可用');
    if (!best) warnings.push(t('设置优先沙箱，但本机没有可用机制：这次会按未隔离运行。'));
  }
  if (state.fullAccess) warnings.push(t('本次勾选了完全访问：会绕过工作区限制与沙箱，跑完即失效。'));
  if (undetected.length) {
    warnings.push(t('这些执行者未检测到：{list}', { list: undetected.map((item) => item.id).join('、') }));
  }
  if (!state.cwd) warnings.push(t('还没有选择工作目录：发送前会要求选择。'));

  const roots = (project?.allowedRoots || []).length
    ? project.allowedRoots
    : (settings.workspaceRoots || []);
  const budget = settings.budget?.limits || {};
  const budgetParts = [];
  if (Number(budget.maxDurationMs) > 0) {
    budgetParts.push(t('{m} 分钟', { m: Math.round(Number(budget.maxDurationMs) / 60000) }));
  }
  const network = (mode === 'off' || !best)
    ? t('沙箱未启用，不受控')
    : (sandbox.allowNetwork === false ? t('禁止') : t('允许'));
  const modeName = state.modes.find((item) => item.id === state.mode)?.name || state.mode;

  const facts = [
    [t('项目'), project?.name || t('全部运行')],
    [t('工作目录'), state.cwd || t('未选择')],
    [t('执行者'), harnesses.length ? harnesses.map((item) => item.name || item.id).join(' + ') : t('未选择')],
    [t('协作模式'), String(modeName)],
    [t('工作区限制'), roots.length ? t('{n} 个根目录', { n: roots.length }) : t('跟随全局')],
    [t('系统级沙箱'), isolation],
    [t('网络访问'), network],
    [t('完全访问'), state.fullAccess ? t('是') : t('否')],
    [t('任务预算'), budgetParts.length ? budgetParts.join(' · ') : t('未设置上限')],
    [t('最大并发'), String(settings.maxConcurrent || 6)],
  ];
  ui.envGrid.replaceChildren(...facts.map(([label, value]) => envPair(label, value)));
  ui.envWarnings.replaceChildren(...warnings.map((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    return li;
  }));
  ui.envWarnings.hidden = warnings.length === 0;
  if (ui.envFlag) {
    ui.envFlag.hidden = warnings.length === 0;
    ui.envFlag.textContent = warnings.length ? t('{n} 条提醒', { n: warnings.length }) : '';
  }
  if (ui.envBrief) {
    ui.envBrief.textContent = [
      project?.name || t('全部运行'),
      harnesses.length ? t('{n} 个执行者', { n: harnesses.length }) : t('未选执行者'),
      isolation,
    ].join(' · ');
  }
  // 有风险时自动展开一次；用户自己收起后不再抢回焦点。
  if (warnings.length && !envAutoOpened) {
    ui.envSummary.open = true;
    envAutoOpened = true;
  }
}

function refreshComposer() {
  const count = selectedHarnesses().length;  const effectiveSynth = state.synthesize && count > 1;

  ui.selectionChip.textContent = count ? t('已选 {n}', { n: count }) : t('未选择');
  const hint = composerHint();
  ui.modeHint.textContent = hint;
  ui.modeHint.hidden = !hint;
  ui.cwdLabel.textContent = state.cwd ? (state.cwd.length <= 26 ? state.cwd : basename(state.cwd)) : t('选择目录');
  ui.cwdBtn.title = state.cwd || t('选择工作目录');

  const needsRounds = state.mode === 'roundtable';
  ui.roundsField.hidden = !needsRounds;
  if (needsRounds) ui.roundsInput.value = String(state.rounds);

  // 接力的最后一棒就是成品，服务端不会再跑一次汇总，所以这个开关对它没有意义。
  ui.synthField.hidden = state.mode === 'relay';

  ui.synthToggle.checked = effectiveSynth;
  ui.synthToggle.disabled = count < 2;
  renderSynthBy(effectiveSynth, count);

  // 完全访问只对本次任务有效：设置里允许才会露出这个开关，勾选状态存在
  // state 里而不写回 settings；发送成功后自动清掉，下一条任务从关闭开始。
  const allowFull = state.settings?.allowFullAccess === true;
  ui.fullAccessField.hidden = !allowFull;
  if (!allowFull) state.fullAccess = false;
  ui.fullAccessToggle.checked = allowFull && state.fullAccess === true;

  ui.sendBtn.disabled = !canSend();
  ui.sendLabel.textContent = state.busy ? t('发送中…') : (isRunActive() ? t('运行中') : t('发送'));

  renderEnvSummary();
  renderEmpty();
  syncRunControls();
}

/**
 * 「由谁汇总」下拉。
 *
 * 默认留空＝自动（第一个真正发过言的参与者），因为用户多半不关心是谁收口；
 * 但圆桌里各家风格差得远，想指定一个更稳的收口人也该给得出来。
 *
 * 选项只在「选中的 Harness 变了」时重建：每次 refreshComposer 都重建会把
 * 用户刚点下的选择清回自动。
 */
function renderSynthBy(enabled, count) {
  const usable = enabled && count > 1 && state.mode !== 'relay';
  ui.synthByField.hidden = !usable;
  if (!usable) return;

  const list = selectedHarnesses();
  const key = list.map((harness) => harness.id).join(',');
  if (ui.synthBy.dataset.key !== key) {
    ui.synthBy.dataset.key = key;
    const frag = document.createDocumentFragment();
    const auto = elem('option', null, t('自动'));
    auto.value = '';
    frag.append(auto);
    for (const harness of list) {
      const option = elem('option', null, harness.name);
      option.value = harness.id;
      frag.append(option);
    }
    ui.synthBy.replaceChildren(frag);
  }

  // 指定的那个人被取消勾选时回落到自动，别把一个不在场的人写进请求。
  if (state.synthesizerId && !list.some((harness) => harness.id === state.synthesizerId)) {
    state.synthesizerId = '';
  }
  ui.synthBy.value = state.synthesizerId;
}

/* ── 舞台：频道卡片 ─────────────────────────────────────── */

function atBottom(element) {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 48;
}

function setPlaceholder(pre, text) {
  pre.textContent = text;
  pre.classList.add('is-placeholder');
  pre.dataset.placeholder = '1';
}

function createChannel(step) {
  const root = elem('article', 'channel');
  const head = elem('header', 'ch-head');
  const tile = elem('span', 'tile', step.monogram || '··');
  const box = elem('div', 'ch-id');
  const title = elem('h3', null, step.name || step.harnessId || 'Harness');
  const sub = elem('p', null, t('参与'));
  box.append(title, sub);

  const status = elem('span', 'status');
  const statusText = elem('span', null, t(STEP_TEXT.PENDING));
  status.append(elem('span', 'dot'), statusText);
  status.dataset.state = 'queued';

  // 只有真的收到过子代理消息才亮出来，避免每张卡都挂一个无意义的标签。
  const subTag = elem('span', 'tag tag-sub', t('含子代理'));
  subTag.hidden = true;
  box.append(subTag);

  head.append(tile, box, status);

  const body = elem('div', 'ch-body');
  // 跟随输出直到用户主动上翻。程序写 scrollTop 触发的 scroll 事件 isTrusted 为 false，
  // 所以这里能干净地区分「用户滚动」和「我们自己滚动」。
  const follow = { value: true };
  body.addEventListener('scroll', (event) => {
    if (!event.isTrusted) return;
    follow.value = atBottom(body);
  }, { passive: true });
  const pre = elem('pre', 'is-placeholder', t('等待启动…'));
  pre.dataset.placeholder = '1';
  body.append(pre);

  const foot = elem('footer', 'ch-foot');
  const duration = elem('span', null, '—');
  const download = elem('button', 'mini', t('下载全文'));
  download.type = 'button';
  download.disabled = true;
  download.addEventListener('click', () => downloadStepOutput(step, download));
  const copy = elem('button', 'mini', t('复制'));
  copy.type = 'button';
  copy.disabled = true;
  copy.addEventListener('click', () => copyText(pre.textContent, copy));
  foot.append(duration, elem('span', 'spacer'), download, copy);

  root.append(head, body, foot);

  return {
    root,
    status,
    statusText,
    sub,
    subTag,
    pre,
    duration,
    download,
    copy,
    body,
    follow,
    raf: 0,
    error: null,
    chars: 0,
    trimmed: false,
  };
}

function syncChannel(step) {
  let channel = state.channels.get(step.id);
  if (!channel) {
    channel = createChannel(step);
    state.channels.set(step.id, channel);
    ui.channels.append(channel.root);
  }
  // 任务视图点一行要能滚到对应卡片：id 挂在根节点上，不靠文本匹配。
  channel.root.dataset.stepId = step.id;

  const key = step.state || 'PENDING';
  const tone = stateTone(key, step.reason);
  channel.root.dataset.state = tone;
  channel.status.dataset.state = tone;
  channel.statusText.textContent = stepText(key, step.reason);

  const bits = [];
  if (step.role && ROLE_TEXT[step.role]) bits.push(roleText(step.role));
  if (Number(step.round) > 1) bits.push(t('第 {n} 轮', { n: step.round }));
  if (step.label) bits.push(step.label);
  // 排队要说清在等谁。两种队列都写「排队」时，用户没法判断是正常排队还是卡住。
  if (key === 'QUEUED' && step.waitingOn === 'lane') {
    // 再补一个队长：只有「在等」而没有「前面还有几个人」时，用户无从判断
    // 是刚排上还是已经等了十分钟。这个数字包含自己。
    const lane = state.run?.queue?.lanes?.find((item) => item.id === step.harnessId);
    bits.push(lane && lane.waiting > 1
      ? t('等同一 Harness 收工') + t('（该 Harness {n} 个排队）', { n: lane.waiting })
      : t('等同一 Harness 收工'));
  } else if (key === 'QUEUED' && step.waitingOn === 'slot') bits.push(t('等全局并发槽'));
  channel.sub.textContent = bits.join(' · ') || t('参与');

  const ms = Number(step.durationMs);
  if (key === 'RUNNING' && (!Number.isFinite(ms) || ms < 1000)) channel.duration.textContent = t('正在计时');
  else if (Number.isFinite(ms)) channel.duration.textContent = formatDuration(ms);
  else channel.duration.textContent = '—';

  if (!channel.chars) {
    if (key === 'PENDING' || key === 'QUEUED') setPlaceholder(channel.pre, t('等待启动…'));
    else if (key === 'RUNNING' || key === 'RETRYING') setPlaceholder(channel.pre, t('正在启动…'));
    else if (key === 'FAILED' && step.reason === 'empty_output') setPlaceholder(channel.pre, t('这个 Harness 没有返回内容。'));
    else if (key === 'FAILED') setPlaceholder(channel.pre, t('没有拿到输出。'));
    else if (key === 'TIMED_OUT') setPlaceholder(channel.pre, t('超时后被终止，没有留下完整输出。'));
    else if (key === 'CANCELLED') setPlaceholder(channel.pre, t('已停止。'));
  }

  if (step.error && (key === 'FAILED' || key === 'TIMED_OUT' || key === 'CANCELLED')) {
    // 原始报错照旧显示，另起一行给分类结论：「鉴权失败：检查密钥」比
    // 一整段 JSON 更能让人知道下一步做什么。
    const hint = step.failure && step.failure.reason ? `\n${step.failure.reason}` : '';
    showChannelError(channel, `${step.error}${hint}`);
  } else {
    clearChannelError(channel);
  }

  // 收尾时补一帧到底：流式输出很快，最后一次 rAF 可能被终态更新抢先。
  if (channel.follow.value && TERMINAL.has(key)) {
    if (channel.raf) {
      cancelAnimationFrame(channel.raf);
      channel.raf = 0;
    }
    requestAnimationFrame(() => {
      channel.body.scrollTop = channel.body.scrollHeight;
    });
  }

  channel.copy.disabled = !channel.chars;
  channel.download.disabled = !channel.chars;
  return channel;
}

/**
 * 圆桌会给每个参与者产出多轮卡片。列数按参与者数量固定，
 * 这样第 1 轮和第 2 轮能上下对齐，而不是被 auto-fit 打散成 4+2。
 * 但固定的列数不能超过窗口放得下的数量，否则会横向溢出把最后一列切掉。
 */
function syncChannelLayout(run) {
  if (!run) return;
  const participants = new Set((run.steps || []).map((step) => step.harnessId)).size;
  const MIN_CARD = 240;
  const GAP = 12;
  const width = ui.channels.clientWidth || 0;
  const fit = Math.max(1, Math.floor((width + GAP) / (MIN_CARD + GAP)));
  const cols = Math.min(participants, fit);
  if (run.mode === 'roundtable' && cols > 1) {
    ui.channels.style.setProperty('--cols', String(cols));
  } else {
    ui.channels.style.removeProperty('--cols');
  }
}

function showChannelError(channel, message) {
  const text = String(message || t('未知错误'));
  if (channel.error) {
    const span = channel.error.querySelector('span');
    if (span) span.textContent = text;
    return;
  }
  const note = elem('p', 'err-note');
  note.append(icon('i-alert'), elem('span', null, text));
  channel.root.insertBefore(note, channel.root.lastElementChild);
  channel.error = note;
}

function clearChannelError(channel) {
  if (!channel.error) return;
  channel.error.remove();
  channel.error = null;
}

function appendChunk(stepId, text, stream) {
  const channel = state.channels.get(stepId);
  if (!channel || !text) return;
  if (stream === 'sub') channel.subTag.hidden = false;
  if (channel.pre.dataset.placeholder === '1') {
    channel.pre.textContent = '';
    channel.pre.classList.remove('is-placeholder');
    delete channel.pre.dataset.placeholder;
  }
  if (channel.chars >= MAX_RENDER) return;

  const room = MAX_RENDER - channel.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  channel.chars += slice.length;

  const stick = channel.follow.value;
  channel.pre.append(document.createTextNode(slice));
  if (channel.chars >= MAX_RENDER && !channel.trimmed) {
    channel.trimmed = true;
    channel.pre.append(document.createTextNode(`\n\n${t('…（界面只保留前 40 万字符，完整输出见会话文件）')}`));
  }
  // 同步写 scrollTop 会在快速流式输出时掉队（布局还没更新），改用 rAF 合并到下一帧。
  if (stick) {
    if (channel.raf) cancelAnimationFrame(channel.raf);
    channel.raf = requestAnimationFrame(() => {
      channel.raf = 0;
      channel.body.scrollTop = channel.body.scrollHeight;
    });
  }
  channel.copy.disabled = false;
  channel.download.disabled = false;
}

function replaceChannelText(stepId, text) {
  const channel = state.channels.get(stepId);
  if (!channel) return;
  channel.pre.textContent = '';
  channel.pre.classList.remove('is-placeholder');
  delete channel.pre.dataset.placeholder;
  channel.chars = 0;
  channel.trimmed = false;
  appendChunk(stepId, text || '');
}

/* ── 舞台：汇总 ─────────────────────────────────────────── */

function syncSynthesis(run) {
  const item = run.synthesis;
  if (!item) {
    ui.synthesis.hidden = true;
    return;
  }
  ui.synthesis.hidden = false;

  // 汇总换人重试时会换一个新的 synthesis id。输出缓冲必须跟着清空：
  // 否则上一个 Harness 半途留下的残字会粘在新结论的最前面，读起来像同一段。
  if (!state.synth || state.synth.id !== item.id) {
    state.synth = { id: item.id, chars: 0, placeholder: true };
    ui.synthBody.textContent = t('正在整理…');
    ui.synthBody.classList.add('is-placeholder');
  }

  const bits = [];
  if (item.name) bits.push(item.name);
  bits.push(item.state ? stepText(item.state, item.reason) : t('汇总'));
  // 汇总跑空会换人重试。换过就得说出来，否则用户只看到名字变了，以为是认错人。
  if (Number(item.attempt) > 1) bits.push(t('第 {n} 次尝试', { n: item.attempt }));
  if (Number.isFinite(Number(item.durationMs))) bits.push(formatDuration(item.durationMs));
  ui.synthMeta.textContent = bits.join(' · ');

  const done = TERMINAL.has(item.state);
  // 卡片已经排到第二行时（圆桌多轮）不自动展开汇总，否则会把多出来的那一行压成一条缝。
  // 汇总条本身还在，用户点一下就能展开。
  const oneRow = (run.steps || []).length <= 3;
  if (item.state === 'COMPLETED' && done && oneRow && !state.synthOpened && !state.synthTouched) {
    ui.synthesis.open = true;
    state.synthOpened = true;
  }
  if (!state.synth.chars && done && item.state !== 'COMPLETED') {
    ui.synthBody.textContent = item.error || t('没有可汇总的产出。');
    ui.synthBody.classList.add('is-placeholder');
    state.synth.placeholder = true;
    // 点停止时汇总通常刚启动、一个字都没有。这时展开空面板只会挤占频道区。
    if (item.state === 'CANCELLED' && !state.synthTouched) ui.synthesis.open = false;
  }
  if (item.error && item.state === 'COMPLETED') ui.synthMeta.textContent += ` · ${item.error}`;
  ui.copySynth.disabled = !state.synth.chars;
}

function appendSynth(text) {
  if (!text) return;
  // 带上当前这次汇总的 id：applyRun 一定先于第一段字符到达，所以这里读得到。
  // 有了 id，syncSynthesis 才能分辨「同一趟汇总的后续字符」和「换人重试的第一段字符」。
  if (!state.synth) state.synth = { id: state.run?.synthesis?.id, chars: 0, placeholder: true };
  if (state.synth.placeholder) {
    ui.synthBody.textContent = '';
    ui.synthBody.classList.remove('is-placeholder');
    state.synth.placeholder = false;
  }
  if (state.synth.chars >= MAX_RENDER) return;
  const room = MAX_RENDER - state.synth.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  state.synth.chars += slice.length;
  ui.synthBody.append(document.createTextNode(slice));
  ui.copySynth.disabled = false;
  if (ui.synthesis.open) {
    if (state.synthRaf) cancelAnimationFrame(state.synthRaf);
    state.synthRaf = requestAnimationFrame(() => {
      state.synthRaf = 0;
      ui.synthBody.scrollTop = ui.synthBody.scrollHeight;
    });
  }
}

/* ── 运行快照 ───────────────────────────────────────────── */

/**
 * 运行进度条文字。
 *
 * 只报能数出来的东西：完成几个、在跑几个、在等几个、第几轮、什么时候更新的、
 * 正在换谁重试。这里没有百分比，也不打算造一个——多 Agent 一次调用的耗时
 * 取决于模型和工具，没有可靠分母，任何百分比都是猜的。
 */
function runProgressText(run) {
  const progress = progressOf(run);
  const bits = [];
  if (progress.completed) bits.push(t('已完成 {n}', { n: progress.completed }));
  if (progress.running) bits.push(t('执行中 {n}', { n: progress.running }));
  if (progress.waiting) bits.push(t('等待中 {n}', { n: progress.waiting }));
  if (progress.rounds > 1 || progress.round > 1) {
    bits.push(t('第 {n}/{total} 轮', { n: progress.round, total: progress.rounds }));
  }
  if (progress.retry) bits.push(t('换 {name} 重试', { name: progress.retry.to }));
  // 全局队伍：本地的「等待中 N」只数得到这次任务自己，看不出前面还压着什么。
  // 只给数字，不给预计时间 —— 模型跑多久没人能提前算出来，编一个就是骗人。
  const queue = run.queue?.global;
  if (queue && (queue.active || queue.waiting)) {
    bits.push(t('全局 {active}/{limit} 运行', { active: queue.active, limit: queue.limit }));
    if (queue.waiting) bits.push(t('全局 {n} 排队', { n: queue.waiting }));
  }
  if (progress.updatedAt) bits.push(t('{time}更新', { time: relativeTime(progress.updatedAt) }));
  return bits.join(' · ');
}

/* ── 运行级动作：产出 / 续跑 / 分支 ───────────────────── */

/** 续跑的前提：看的是存档、且这次运行有任务图。 */
function canResumeRun() {
  const run = state.run;
  return Boolean(run) && !isRunActive() && Array.isArray(run.graph?.tasks) && run.graph.tasks.length > 0;
}

/** 任何存档都能分出一支——分支本来就是为了换参数重跑。 */
function canBranchRun() {
  return Boolean(state.run) && !isRunActive();
}

/** 先用运行快照里的路径占位，避免点开面板时先看到一片空白。 */
function artifactRowsFromRun(run) {
  const items = Array.isArray(run.artifacts) ? run.artifacts : [];
  return items.map((item) => ({
    path: item.path,
    taskId: item.taskId,
    harnessId: item.harnessId,
    shared: item.shared === true,
  }));
}

function renderArtifactRows(rows) {
  ui.artifactList.replaceChildren();
  ui.artifactsEmpty.hidden = rows.length > 0;
  for (const item of rows) {
    const row = elem('li', 'artifact');
    if (item.artifactId) {
      row.classList.add('is-openable');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const open = () => {
        openArtifactPreview(item.artifactId).catch((error) => toast(errText(error), 'error'));
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      });
    }
    // 文件类型单独成一个小标签，长路径仍然完整显示并允许折行。
    const base = String(item.path || '').split(/[\\/]/).pop() || '';
    const ext = base.includes('.') ? base.split('.').pop().toUpperCase().slice(0, 5) : '';
    if (ext) row.append(elem('span', 'artifact-kind', ext));
    const path = elem('code', 'artifact-path', item.path);
    path.title = item.path;
    const meta = [];
    if (item.taskId) meta.push(t('任务 {id}', { id: item.taskId }));
    if (item.harnessId) meta.push(harnessById(item.harnessId)?.name || item.harnessId);
    if (item.missing) meta.push(t('文件已不在'));
    else if (item.size != null) meta.push(formatBytes(item.size));
    row.append(path, elem('span', 'artifact-meta', meta.join(' · ')));
    // 共享不能只用颜色表示：加一枚文字标签，色盲与灰度下也读得出来。
    if (item.shared) row.append(elem('span', 'tag', t('共享')));
    ui.artifactList.append(row);
  }
}

/**
 * 产出面板。
 *
 * 快照里的 `run.artifacts` 只有相对路径；大小、类型、哈希与 artifactId
 * 要按需登记（GET /api/runs/:id/artifacts）。所以先渲染快照、再换成
 * 索引结果：慢一步也比「点开是空的」好。索引不可用时保留快照——
 * 用户至少还能看到产出在哪。
 */
async function openArtifacts() {
  const run = state.run;
  if (!run) return;
  const fallback = artifactRowsFromRun(run);
  renderArtifactRows(fallback);
  ui.artifactsSub.textContent = fallback.length ? t('{n} 个文件', { n: fallback.length }) : '';
  showSheet(ui.artifactsDialog);

  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/artifacts`);
    const indexed = (Array.isArray(data.artifacts) ? data.artifacts : []).map((item) => ({
      path: item.path,
      artifactId: item.artifactId,
      taskId: item.taskId,
      harnessId: item.sourceHarness,
      shared: item.shared === true,
      size: item.size,
    }));
    // 运行记录里有、磁盘上已经没有的路径也要列出来，并标明原因：
    // 静默消失会让人以为任务根本没产出过这个文件。
    const known = new Set(indexed.map((item) => item.path));
    const missing = (Array.isArray(data.skipped) ? data.skipped : [])
      .filter((item) => item.reason === 'missing' && !known.has(item.path))
      .map((item) => ({ path: item.path, missing: true }));
    const rows = indexed.length || missing.length ? [...indexed, ...missing] : fallback;
    renderArtifactRows(rows);
    ui.artifactsSub.textContent = rows.length ? t('{n} 个文件', { n: rows.length }) : '';
  } catch {
    // 索引不可用：保留快照里的路径列表，不把整个面板变成错误页。
  }
}

/* ── 输入材料（A-408） ─────────────────────────────────── */

/** 材料状态的界面文案。状态码来自 src/materials.js，这里只负责说出来。 */
function materialStatusText(item) {
  switch (item?.status) {
    case 'text': return t('文本');
    case 'extracted': return t('已抽取 {n} 字', { n: item.textChars || 0 });
    case 'image': return t('图片（未做 OCR）');
    case 'unsupported': return t('未做文本抽取');
    case 'empty': return t('没有可信正文');
    case 'too_large': return t('超出解析预算');
    case 'failed': return t('解析失败');
    case 'missing': return t('文件已不在');
    case 'outside': return t('不在工作目录');
    default: return item?.status || t('未知状态');
  }
}

function renderMaterialRows(run) {
  const list = Array.isArray(run?.materials) ? run.materials : [];
  ui.materialList.replaceChildren(...list.map((item) => {
    const row = elem('li', 'artifact is-openable');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    const name = elem('code', 'artifact-path', `${item.id} · ${item.name || ''}`);
    name.title = item.path || item.name || '';
    const meta = elem('span', 'artifact-meta', [materialStatusText(item), item.reason].filter(Boolean).join(' · '));
    row.append(name, meta);
    const open = () => { openMaterialText(run, item).catch((error) => toast(errText(error), 'error')); };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      open();
    });
    return row;
  }));
  ui.materialsEmpty.hidden = list.length > 0;
  ui.materialsSub.textContent = list.length ? t('{n} 份材料', { n: list.length }) : '';
}

function clearMaterialPreview() {
  if (!ui.materialImage) return;
  const url = ui.materialImage.dataset.url;
  if (url) {
    try { URL.revokeObjectURL(url); } catch { /* 已经释放 */ }
    delete ui.materialImage.dataset.url;
  }
  ui.materialImage.removeAttribute('src');
  ui.materialImage.hidden = true;
}

/** 按份拉正文：运行快照里只有引用，正文在磁盘上按需读。 */
async function openMaterialText(run, item) {
  ui.materialNote.hidden = true;
  ui.materialText.hidden = true;
  ui.materialText.textContent = '';
  clearMaterialPreview();
  // 图片先按原始文件预览；OCR 抽出正文时再往下走，两种信息都保留。
  if (item.mediaCategory === 'image' && ui.materialImage) {
    try {
      const blob = await apiBlob(`/api/runs/${encodeURIComponent(run.id)}/materials/${encodeURIComponent(item.id)}/raw`);
      const url = URL.createObjectURL(blob);
      ui.materialImage.src = url;
      ui.materialImage.dataset.url = url;
      ui.materialImage.alt = item.name || '';
      ui.materialImage.hidden = false;
      ui.materialNote.textContent = t('按原始文件预览；识别状态见上面的条目。');
      ui.materialNote.hidden = false;
    } catch (error) {
      ui.materialNote.textContent = errText(error);
      ui.materialNote.hidden = false;
    }
    if (item.status !== 'extracted') return;
  }
  const data = await api(`/api/runs/${encodeURIComponent(run.id)}/materials/${encodeURIComponent(item.id)}/text`);
  if (data?.reason) {
    ui.materialNote.textContent = data.reason;
    ui.materialNote.hidden = false;
  }
  if (data?.text) {
    ui.materialText.textContent = data.text;
    ui.materialText.hidden = false;
    if (data.truncated) {
      ui.materialNote.textContent = t('只显示前 {n} 字。', { n: data.text.length });
      ui.materialNote.hidden = false;
    }
  }
}

function openMaterials() {
  const run = state.run;
  if (!run) return;
  renderMaterialRows(run);
  ui.materialNote.hidden = true;
  ui.materialText.hidden = true;
  ui.materialText.textContent = '';
  clearMaterialPreview();
  showSheet(ui.materialsDialog);
}

/* ── 项目（P-309） ────────────────────────────────────── */

/** 默认项目的名字是服务端写死的中文；显示时按语言翻一次，不改存档。 */
const projectLabel = (project) => {
  // 只有「还叫默认项目」时才用翻译后的固定名。用户改过名之后，下拉里必须
  // 显示他改的名字，否则编辑对话框写着新名字、列表还叫默认项目。
  if (project?.id === 'prj_default0000' && (!project.name || project.name === '默认项目')) {
    return t('默认项目');
  }
  return project?.name || '';
};

function renderProjects() {
  if (!ui.projectSelect) return;
  const options = [new Option(t('全部运行'), '')];
  for (const project of state.projects) {
    const label = project.archivedAt
      ? `${projectLabel(project)}${t('（已归档）')}`
      : projectLabel(project);
    const option = new Option(label, project.id);
    if (project.archivedAt) option.disabled = true;
    options.push(option);
  }
  ui.projectSelect.replaceChildren(...options);
  ui.projectSelect.value = state.projectId || '';
}

/** 切换项目：带出它的默认目录、执行者与模式；历史列表跟着筛。 */
function applyProjectSelection(projectId) {
  state.projectId = projectId || '';
  prefs.set(PROJECT_KEY, state.projectId);
  const project = state.projects.find((item) => item.id === state.projectId);
  if (project) {
    if (project.cwd) {
      state.cwd = project.cwd;
      prefs.set(CWD_KEY, state.cwd);
    }
    if (Array.isArray(project.defaultHarnessIds) && project.defaultHarnessIds.length) {
      const usable = new Set(
        state.harnesses
          .filter((item) => item.detected && item.probeOk !== false)
          .map((item) => item.id),
      );
      const ids = project.defaultHarnessIds.filter((id) => usable.has(id));
      if (ids.length) state.selected = new Set(ids.slice(0, MAX_SELECT));
      renderHarnesses();
    }
    if (project.defaultMode) setMode(project.defaultMode);
  }
  refreshComposer();
  renderProjects();
  renderHistory();
}

/** 把共享路径压成相对项目工作目录的短形式；不是子路径就原样显示。 */
function sharePathLabel(file, cwd) {
  const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const base = norm(cwd);
  const target = norm(file);
  if (!base) return target;
  const prefix = `${base.toLowerCase()}/`;
  return target.toLowerCase().startsWith(prefix) ? target.slice(prefix.length) : target;
}

function projectNameOf(id) {
  const project = state.projects.find((item) => item.id === id);
  return project?.name || id;
}

function renderShareList(listEl, shares, { direction, project }) {
  if (!listEl) return;
  if (!Array.isArray(shares) || !shares.length) {
    const li = document.createElement('li');
    li.className = 'share-empty';
    li.textContent = t('还没有共享。');
    listEl.replaceChildren(li);
    return;
  }
  const rows = shares.slice(0, 20).map((share) => {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'share-main';
    const otherId = direction === 'outgoing' ? share.toProjectId : share.fromProjectId;
    const title = document.createElement('strong');
    title.textContent = direction === 'outgoing'
      ? t('共享给 {name}', { name: projectNameOf(otherId) })
      : t('来自 {name}', { name: projectNameOf(otherId) });
    const paths = document.createElement('span');
    paths.className = 'share-paths';
    // 用户看到的是「自己项目里的哪个文件」，不是 C:\… 的绝对路径。
    const sourceCwd = direction === 'outgoing'
      ? project?.cwd
      : (state.projects.find((item) => item.id === share.fromProjectId)?.cwd || '');
    paths.textContent = (share.paths || [])
      .map((file) => sharePathLabel(file, sourceCwd))
      .join('、') || t('只读');
    main.append(title, paths);
    li.append(main);
    // 只让授权方撤销：接受方没有「退回」权限，撤销是数据主人的决定。
    if (direction === 'outgoing') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-quiet btn-sm';
      button.textContent = t('撤销');
      button.addEventListener('click', () => revokeShare(share, project));
      li.append(button);
    }
    return li;
  });
  listEl.replaceChildren(...rows);
}

async function renderProjectShares(project) {
  if (!ui.projectShares) return;
  if (!project?.id) {
    ui.projectShares.hidden = true;
    return;
  }
  ui.projectShares.hidden = false;
  const targets = state.projects.filter((item) => item.id !== project.id && !item.archivedAt);
  ui.shareTarget.replaceChildren(...targets.map((item) => new Option(item.name || item.id, item.id)));
  ui.shareCreate.disabled = targets.length === 0;
  ui.shareHint.textContent = targets.length ? '' : t('没有其他可用项目可共享。');
  try {
    const data = await api(`/api/projects/${encodeURIComponent(project.id)}/shares`);
    renderShareList(ui.shareOutgoing, data.outgoing || [], { direction: 'outgoing', project });
    renderShareList(ui.shareIncoming, data.incoming || [], { direction: 'incoming', project });
  } catch (error) {
    ui.shareHint.textContent = errText(error);
  }
}

function shareInputPaths() {
  return String(ui.sharePaths.value || '')
    .split('\n').map((line) => line.trim()).filter(Boolean);
}

/* ── 共享路径选择器（U04 尾项）────────────────────────────
 * 纯 Web 没有原生文件选择器：服务端只读列一层目录，这里做导航与多选。
 * 选择只写进「共享路径」文本框，不直接创建授权——预检与建立共享仍走原来的路。
 */

function resetSharePicker() {
  state.sharePicker = null;
  if (ui.sharePicker) ui.sharePicker.hidden = true;
}

function sharePickerNote(text) {
  if (ui.sharePickerHint) ui.sharePickerHint.textContent = text || '';
}

async function loadShareDir(relative = '') {
  if (!state.projectDraft) return;
  sharePickerNote(t('正在读取目录…'));
  try {
    const data = await api(`/api/projects/${encodeURIComponent(state.projectDraft)}/browse?path=${encodeURIComponent(relative || '')}`);
    state.sharePicker = {
      path: typeof data.path === 'string' ? data.path : '',
      parent: data.parent === null || typeof data.parent === 'string' ? data.parent : null,
      entries: Array.isArray(data.entries) ? data.entries : [],
      picked: new Set(),
      truncated: data.truncated === true,
    };
  } catch (error) {
    state.sharePicker = null;
    sharePickerNote(errText(error));
  }
  renderSharePicker();
}

function renderSharePicker() {
  if (!ui.sharePicker || ui.sharePicker.hidden) return;
  const picker = state.sharePicker;
  ui.sharePickerList.replaceChildren();
  ui.sharePickerUp.disabled = !picker || picker.parent == null;
  ui.sharePickerAddDir.disabled = !picker;
  ui.sharePickerAddFiles.disabled = !picker || picker.picked.size === 0;
  ui.sharePickerPath.textContent = picker?.path ? `/${picker.path}` : t('项目根目录');
  if (!picker) return;
  if (!picker.entries.length) {
    const li = document.createElement('li');
    li.className = 'share-picker-empty';
    li.textContent = t('这个目录是空的');
    ui.sharePickerList.append(li);
  }
  for (const entry of picker.entries) {
    const li = document.createElement('li');
    li.className = 'share-picker-item';
    if (entry.type === 'dir') {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'share-picker-name';
      open.textContent = entry.name;
      open.title = t('打开目录');
      open.addEventListener('click', () => { loadShareDir(entry.path).catch(() => {}); });
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn btn-quiet btn-sm';
      add.textContent = t('加入');
      add.addEventListener('click', () => addSharePath(entry.path));
      li.append(open, add);
    } else {
      const label = document.createElement('label');
      label.className = 'share-picker-name';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = picker.picked.has(entry.path);
      box.addEventListener('change', () => {
        if (box.checked) picker.picked.add(entry.path);
        else picker.picked.delete(entry.path);
        ui.sharePickerAddFiles.disabled = picker.picked.size === 0;
      });
      const name = document.createElement('span');
      name.textContent = entry.name;
      label.append(box, name);
      const size = document.createElement('span');
      size.className = 'share-picker-size';
      size.textContent = formatBytes(entry.size);
      li.append(label, size);
    }
    ui.sharePickerList.append(li);
  }
  if (picker.truncated) {
    const li = document.createElement('li');
    li.className = 'share-picker-empty';
    li.textContent = t('目录条目超过 400 个，只列了前 400 个。');
    ui.sharePickerList.append(li);
  }
  sharePickerNote(t('只读浏览：选中后只写入共享路径，建立授权仍要预检。'));
}

function addSharePath(relative) {
  const value = String(relative || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const existing = shareInputPaths();
  const target = value || '.';
  if (existing.includes(target)) {
    sharePickerNote(t('这个路径已经在列表里了'));
    return;
  }
  if (existing.length >= 8) {
    sharePickerNote(t('一次最多共享 8 个路径'));
    return;
  }
  ui.sharePaths.value = [...existing, target].join('\n');
  clearSharePreview();
  sharePickerNote(t('已加入 {n} 个路径', { n: existing.length + 1 }));
}

async function openSharePicker() {
  if (!state.projectDraft) return;
  ui.sharePicker.hidden = false;
  state.sharePicker = null;
  renderSharePicker();
  await loadShareDir('');
}

function clearSharePreview() {
  if (!ui.sharePreviewResult) return;
  ui.sharePreviewResult.hidden = true;
  ui.sharePreviewResult.replaceChildren();
  if (ui.shareAllowWrap) ui.shareAllowWrap.hidden = true;
  if (ui.shareAllow) ui.shareAllow.checked = false;
}

/** 预检结果：规范路径、类型、大小，以及目录里的疑似凭据文件。 */
function renderSharePreview(data) {
  if (!ui.sharePreviewResult) return;
  const frag = document.createDocumentFragment();
  const summary = document.createElement('p');
  summary.className = 'field-note';
  summary.textContent = t('{from} → {to}：{n} 个路径（预检只读，不会创建授权）', {
    from: projectNameOf(data.fromProjectId),
    to: projectNameOf(data.toProjectId),
    n: Array.isArray(data.paths) ? data.paths.length : 0,
  });
  frag.append(summary);

  const list = document.createElement('ul');
  list.className = 'share-list';
  for (const item of data.paths || []) {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'share-main';
    const name = document.createElement('strong');
    name.textContent = item.path;
    const meta = document.createElement('span');
    meta.className = 'share-paths';
    meta.textContent = item.type === 'dir'
      ? t('目录')
      : t('文件 · {size}', { size: formatBytes(item.size) });
    main.append(name, meta);
    li.append(main);
    list.append(li);
  }
  frag.append(list);

  for (const warning of data.warnings || []) {
    const note = document.createElement('p');
    note.className = 'field-note is-warning';
    note.textContent = t('目录 {path} 里有疑似凭据文件：{list}', {
      path: warning.path,
      list: (warning.files || []).join('、'),
    }) + (warning.truncated
      ? t('（只扫描了前 {n} 项，可能还有更多）', { n: warning.scanned })
      : '');
    frag.append(note);
  }
  ui.sharePreviewResult.replaceChildren(frag);
  ui.sharePreviewResult.hidden = false;
  // 目录里有疑似凭据：创建前必须显式勾选。默认拒绝比「只警告」更接近
  // 「凭据不扩散」的承诺。
  const needsConfirmation = data.requiresSensitiveConfirmation === true;
  if (ui.shareAllowWrap) ui.shareAllowWrap.hidden = !needsConfirmation;
  if (ui.shareAllow && !needsConfirmation) ui.shareAllow.checked = false;
  if (ui.shareCreate) ui.shareCreate.disabled = needsConfirmation;
}

async function previewShare() {
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project?.id) return;
  const toProjectId = ui.shareTarget.value;
  const paths = shareInputPaths();
  if (!toProjectId) {
    ui.shareHint.textContent = t('先选一个目标项目。');
    return;
  }
  if (!paths.length) {
    ui.shareHint.textContent = t('至少写一个共享路径。');
    return;
  }
  ui.sharePreview.disabled = true;
  ui.shareHint.textContent = '';
  try {
    const data = await api(`/api/projects/${encodeURIComponent(project.id)}/shares/preview`, {
      method: 'POST',
      body: { toProjectId, paths },
    });
    renderSharePreview(data);
  } catch (error) {
    clearSharePreview();
    ui.shareHint.textContent = errText(error);
  } finally {
    ui.sharePreview.disabled = false;
  }
}

async function createShare() {
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project?.id) return;
  const toProjectId = ui.shareTarget.value;
  const paths = shareInputPaths();
  if (!toProjectId) {
    ui.shareHint.textContent = t('先选一个目标项目。');
    return;
  }
  if (!paths.length) {
    ui.shareHint.textContent = t('至少写一个共享路径。');
    return;
  }
  // 预检发现目录里有疑似凭据时，必须勾选确认才能创建。
  if (ui.shareAllowWrap && !ui.shareAllowWrap.hidden && ui.shareAllow?.checked !== true) {
    ui.shareHint.textContent = t('目录里有疑似凭据文件，先勾选确认再建立共享。');
    return;
  }
  ui.shareCreate.disabled = true;
  ui.shareHint.textContent = '';
  try {
    await api(`/api/projects/${encodeURIComponent(project.id)}/shares`, {
      method: 'POST',
      body: {
        toProjectId,
        paths,
        note: ui.shareNote.value.trim(),
        allowSensitive: ui.shareAllow?.checked === true,
      },
    });
    ui.sharePaths.value = '';
    ui.shareNote.value = '';
    clearSharePreview();
    toast(t('已建立共享'));
    await renderProjectShares(project);
  } catch (error) {
    ui.shareHint.textContent = errText(error);
  } finally {
    // 需要确认时保持禁用，别让「刚失败又变可点」看起来像已经放行。
    ui.shareCreate.disabled = Boolean(
      ui.shareAllowWrap && !ui.shareAllowWrap.hidden && ui.shareAllow?.checked !== true,
    );
  }
}

async function revokeShare(share, project) {
  const name = projectNameOf(share.toProjectId);
  const ok = await askConfirm({
    title: t('撤销共享'),
    message: t('撤销对「{name}」的共享？', { name }),
    detail: t('正在使用它的运行会被取消；已经产生的产物不会回滚。'),
    confirmLabel: t('撤销共享'),
    danger: true,
  });
  if (!ok) return;
  try {
    const data = await api(`/api/shares/${encodeURIComponent(share.id)}`, { method: 'DELETE' });
    const canceled = Array.isArray(data.canceledRuns) ? data.canceledRuns.length : 0;
    // 别的进程持有的运行取消不了：服务端会把它放进 cancelFailed。只报
    // 「已撤销」会把「没停下来」说成「停下来了」，权限撤销后更不能这样。
    const failed = Array.isArray(data.cancelFailed) ? data.cancelFailed.length : 0;
    toast(t('已撤销共享'));
    await renderProjectShares(project);
    if (failed) {
      ui.shareHint.textContent = t('撤销已生效，但有 {count} 个运行没能取消，请在运行列表里手动停止。', { count: failed });
    } else if (canceled) {
      ui.shareHint.textContent = t('撤销后取消的运行：{count} 个', { count: canceled });
    }
  } catch (error) {
    ui.shareHint.textContent = errText(error);
  }
}

function openProjectDialog(projectId = '') {
  const project = projectId ? state.projects.find((item) => item.id === projectId) : null;
  state.projectDraft = project?.id || '';
  clearSharePreview();
  resetSharePicker();
  ui.projectTitle.textContent = project ? t('编辑项目') : t('新建项目');
  ui.projectSub.textContent = project
    ? project.archivedAt ? t('已归档：历史仍可查，但不能发起新运行。') : t('项目之间不共享文件与历史。')
    : t('给这个项目一个独立的工作目录和默认执行者。');
  ui.projectName.value = project?.name || '';
  ui.projectCwd.value = project?.cwd || state.cwd || '';
  ui.projectRoots.value = (project?.allowedRoots || []).join('\n');
  ui.projectNote.value = project?.note || '';
  ui.projectHint.textContent = '';

  const harnessOptions = state.harnesses.map((item) => {
    const option = new Option(item.name || item.id, item.id);
    option.selected = (project?.defaultHarnessIds || []).includes(item.id);
    if (!item.detected) option.disabled = true;
    return option;
  });
  ui.projectHarness.replaceChildren(...harnessOptions);

  ui.projectMode.replaceChildren(...state.modes.map((mode) => new Option(t(mode.name), mode.id)));
  ui.projectMode.value = project?.defaultMode || state.mode;

  // 新建时没有可归档/导出的东西；归档后按钮变成「取消归档」。
  ui.projectArchive.hidden = !project;
  ui.projectArchive.textContent = project?.archivedAt ? t('取消归档') : t('归档项目');
  ui.projectExport.hidden = !project || Boolean(project.archivedAt);
  showSheet(ui.projectDialog);
  // 共享只对已保存的项目有意义；新建时没有 fromProjectId 可挂。
  if (project) renderProjectShares(project);
  else if (ui.projectShares) ui.projectShares.hidden = true;
}

async function saveProject() {
  const payload = {
    name: ui.projectName.value.trim(),
    cwd: ui.projectCwd.value.trim(),
    allowedRoots: ui.projectRoots.value
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    defaultHarnessIds: [...ui.projectHarness.selectedOptions].map((option) => option.value),
    defaultMode: ui.projectMode.value,
    note: ui.projectNote.value.trim(),
  };
  ui.projectSave.disabled = true;
  try {
    const data = state.projectDraft
      ? await api(`/api/projects/${encodeURIComponent(state.projectDraft)}`, { method: 'PATCH', body: payload })
      : await api('/api/projects', { method: 'POST', body: payload });
    const project = data.project;
    const at = state.projects.findIndex((item) => item.id === project.id);
    if (at === -1) state.projects.push(project);
    else state.projects[at] = project;
    hideSheet(ui.projectDialog);
    applyProjectSelection(project.id);
    toast(t('项目已保存'));
  } catch (error) {
    ui.projectHint.textContent = errText(error);
  } finally {
    ui.projectSave.disabled = false;
  }
}

async function toggleProjectArchive() {
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project) return;
  const archived = !project.archivedAt;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(project.id)}/archive`, {
      method: 'POST',
      body: { archived },
    });
    Object.assign(project, data.project);
    if (archived && state.projectId === project.id) {
      state.projectId = '';
      prefs.set(PROJECT_KEY, '');
    }
    openProjectDialog(project.id);
    renderProjects();
    renderHistory();
    toast(archived ? t('项目已归档') : t('项目已恢复'));
  } catch (error) {
    ui.projectHint.textContent = errText(error);
  }
}

/* ── 共享工作空间（P-308） ────────────────────────────── */

async function openWorkspaceView() {
  const run = state.run;
  if (!run) return;
  ui.workspaceSub.textContent = run.title || run.id;
  ui.wsStats.textContent = t('正在读取…');
  ui.wsTasks.replaceChildren();
  ui.wsFiles.replaceChildren();
  ui.wsOutputs.replaceChildren();
  ui.wsKnowledge.replaceChildren();
  ui.wsBoard.textContent = '';
  showSheet(ui.sharedWsDialog);
  await loadWorkspace();
}

async function loadWorkspace() {
  const run = state.run;
  if (!run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/workspace`);
    state.workspace = data.workspace;
    renderWorkspace(data);
  } catch (error) {
    ui.wsStats.textContent = errText(error);
  }
}

function wsItem(children) {
  const item = elem('li', 'ws-item');
  item.append(...children);
  return item;
}

function wsArchiveButton(kind, id, archived) {
  const button = elem('button', 'mini', archived ? t('取消归档') : t('归档'));
  button.type = 'button';
  button.addEventListener('click', () => {
    archiveWorkspaceEntry(kind, id, !archived).catch((error) => toast(errText(error), 'error'));
  });
  return button;
}

function renderWorkspace({ workspace, frozen }) {
  if (!workspace) return;
  const stats = workspace.stats || {};
  const taskStats = stats.tasks || {};
  const fileStats = stats.files || {};
  const knowledgeStats = stats.knowledge || {};
  ui.workspaceSub.textContent = workspace.frozenAt
    ? t('已冻结 · {time}', { time: relativeTime(workspace.frozenAt) })
    : t('实时视图（运行未结束）');
  ui.wsStats.textContent = t(
    '{done}/{total} 个任务完成 · {files} 个文件 · {knowledge} 条知识',
    {
      done: taskStats.completed || 0,
      total: taskStats.total || 0,
      files: fileStats.total || 0,
      knowledge: knowledgeStats.total || 0,
    },
  );
  ui.wsFreeze.hidden = Boolean(workspace.frozenAt);
  ui.wsFreeze.disabled = workspace.live === true;

  ui.wsTasks.replaceChildren(...(workspace.tasks || []).map((task) => wsItem([
    // 任务状态和运行状态共用一套取值，但界面上要显示中文；直接贴 COMPLETED
    // 只会让用户去猜这个英文单词在协作上下文里是什么意思。
    elem('span', 'tag', task.status ? runText(task.status) : '?'),
    elem('span', 'ws-title', task.title || task.id),
    elem('span', 'ws-meta', [
      task.harnessId ? harnessById(task.harnessId)?.name || task.harnessId : '',
      task.attempts > 1 ? t('尝试 {n} 次', { n: task.attempts }) : '',
    ].filter(Boolean).join(' · ')),
  ])));
  if (!workspace.tasks?.length) ui.wsTasks.append(elem('li', 'ws-empty', t('还没有任务记录。')));

  ui.wsFiles.replaceChildren(...(workspace.files || []).map((file) => wsItem([
    elem('code', 'ws-path', file.path),
    elem('span', 'ws-meta', [
      formatBytes(file.size),
      file.harnessId ? harnessById(file.harnessId)?.name || file.harnessId : '',
      file.archived ? t('已归档') : '',
    ].filter(Boolean).join(' · ')),
    wsArchiveButton('files', file.artifactId, file.archived),
  ])));
  if (!workspace.files?.length) ui.wsFiles.append(elem('li', 'ws-empty', t('还没有登记到文件。')));

  ui.wsOutputs.replaceChildren(...(workspace.outputs || []).map((item) => wsItem([
    elem('span', 'ws-title', item.harnessId ? harnessById(item.harnessId)?.name || item.harnessId : t('未分配')),
    elem('span', 'ws-meta', t('{tasks} 个任务 · {files} 个文件', {
      tasks: item.taskCount || 0,
      files: item.fileCount || 0,
    })),
  ])));
  if (!workspace.outputs?.length) ui.wsOutputs.append(elem('li', 'ws-empty', t('还没有成果归属。')));

  ui.wsKnowledge.replaceChildren(...(workspace.knowledge || []).map((entry) => wsItem([
    elem('span', 'tag', `${entry.type} / ${entry.stage}`),
    elem('span', 'ws-title', entry.content),
    elem('span', 'ws-meta', entry.sourceHarness ? harnessById(entry.sourceHarness)?.name || entry.sourceHarness : ''),
    wsArchiveButton('knowledge', entry.id, entry.archived),
  ])));
  if (!workspace.knowledge?.length) ui.wsKnowledge.append(elem('li', 'ws-empty', t('这次运行没有沉淀知识条目。')));

  ui.wsBoard.textContent = workspace.board?.entries?.length
    ? t('黑板：{n} 条 · {chars} 字', {
      n: workspace.board.entries.length,
      chars: workspace.board.chars || 0,
    })
    : t('这次运行没有黑板记录。');
}

async function freezeWorkspace() {
  const run = state.run;
  if (!run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/workspace/freeze`, { method: 'POST', body: {} });
    state.workspace = data.workspace;
    renderWorkspace(data);
    toast(data.created ? t('已冻结快照') : t('这份快照之前已经冻结'));
  } catch (error) {
    toast(errText(error), 'error');
  }
}

async function archiveWorkspaceEntry(kind, id, archived) {
  const run = state.run;
  if (!run) return;
  const data = await api(`/api/runs/${encodeURIComponent(run.id)}/workspace/archive`, {
    method: 'POST',
    body: { kind, id, archived },
  });
  state.workspace = data.workspace;
  renderWorkspace({ workspace: data.workspace, frozen: true });
}

/* ── 导出（P-307） ────────────────────────────────────── */

const EXPORT_ITEMS = [
  ['report', 'Markdown 报告'],
  ['json', 'JSON 结构化数据'],
  ['records', '完整任务记录'],
  ['inputs', '输入材料引用'],
  ['artifacts', '生成附件打包'],
  ['knowledge', '知识条目'],
];

function renderExportIncludes(selected) {
  const frag = document.createDocumentFragment();
  for (const [value, label] of EXPORT_ITEMS) {
    const wrap = elem('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    input.dataset.include = value;
    input.checked = selected.includes(value);
    wrap.append(input, elem('span', '', t(label)));
    frag.append(wrap);
  }
  ui.exportIncludes.replaceChildren(frag);
}

function openExportDialog(target) {
  state.exportTarget = target;
  ui.exportSub.textContent = target.kind === 'project'
    ? t('项目：{name}', { name: target.name })
    : t('运行：{id}', { id: target.id });
  renderExportIncludes(EXPORT_ITEMS.map(([value]) => value));
  ui.exportDir.value = state.exportDir || '';
  ui.exportNote.textContent = '';
  showSheet(ui.exportDialog);
}

async function doExport() {
  const target = state.exportTarget;
  if (!target) return;
  const include = [...ui.exportIncludes.querySelectorAll('input[data-include]')]
    .filter((input) => input.checked)
    .map((input) => input.value);
  if (!include.length) {
    toast(t('至少选择要导出的内容。'), 'error');
    return;
  }
  ui.exportGo.disabled = true;
  ui.exportNote.textContent = t('正在打包…');
  try {
    const endpoint = target.kind === 'project'
      ? `/api/projects/${encodeURIComponent(target.id)}/export`
      : `/api/runs/${encodeURIComponent(target.id)}/export`;
    const data = await api(endpoint, {
      method: 'POST',
      body: { include, dir: ui.exportDir.value.trim() },
    });
    if (ui.exportDir.value.trim()) state.exportDir = ui.exportDir.value.trim();
    ui.exportNote.textContent = t('已导出：{path}（{size}）', {
      path: data.path,
      size: formatBytes(data.bytes),
    });
    toast(t('导出完成'));
  } catch (error) {
    ui.exportNote.textContent = errText(error);
  } finally {
    ui.exportGo.disabled = false;
  }
}

/* ── 统计（P-310） ────────────────────────────────────── */

function pctText(value) {
  return value == null ? t('未知') : `${Math.round(value * 100)}%`;
}

function durationText(value) {
  if (value == null) return t('未知');
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
}

function statsTable(title, headers, rows) {
  const wrap = elem('section', 'stats-section');
  wrap.append(elem('h3', 'ws-heading', title));
  const table = elem('table', 'stats-table');
  const head = elem('thead');
  const headRow = elem('tr');
  for (const header of headers) headRow.append(elem('th', '', header));
  head.append(headRow);
  const body = elem('tbody');
  for (const row of rows) {
    const tr = elem('tr');
    for (const cell of row) tr.append(elem('td', '', cell));
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function renderStats(stats) {
  if (!stats) return;
  ui.statsSub.textContent = stats.range?.from
    ? t('{from} 至 {to}', { from: stats.range.from.slice(0, 10), to: stats.range.to.slice(0, 10) })
    : t('全部时间');
  if (stats.insufficient) {
    ui.statsBody.replaceChildren(elem('p', 'hint', t('所选范围内没有运行记录，暂时无法统计。')));
    return;
  }
  const overall = stats.overall || {};
  const tasks = overall.tasks || {};
  const execution = overall.execution || {};
  const reviewer = overall.reviewer || {};
  const runs = overall.runs || {};
  const cards = elem('div', 'stats-cards');
  const card = (label, value) => {
    const box = elem('div', 'stats-card');
    box.append(elem('span', 'stats-label', label), elem('strong', 'stats-value', value));
    return box;
  };
  cards.append(
    card(t('运行次数'), String(runs.total || 0)),
    card(t('任务成功率'), pctText(tasks.successRate)),
    card(t('平均单步耗时'), durationText(execution.avgDurationMs)),
    card(t('超时比例'), pctText(execution.timeoutRate)),
    card(t('任务重试'), String(tasks.retries || 0)),
    card(t('复核通过率'), pctText(reviewer.passRate)),
    card(t('Token 用量'), overall.tokens?.known ? String(overall.tokens.value) : t('未知')),
    card(t('费用'), overall.cost?.known ? `$${overall.cost.value}` : t('未知')),
  );

  const harnessRows = (stats.byHarness || []).map((item) => [
    item.harnessId ? harnessById(item.harnessId)?.name || item.harnessId : t('未分配'),
    String(item.tasks.total || 0),
    String(item.tasks.completed || 0),
    String(item.tasks.failed || 0),
    pctText(item.tasks.successRate),
    durationText(item.execution.avgDurationMs),
    pctText(item.execution.timeoutRate),
    pctText(item.reviewer.passRate),
  ]);
  const typeRows = (stats.byTaskType || []).map((item) => [
    // 服务端把没有类型的任务归到「未标注」这个哨兵值上；它同样是给人看的文案，
    // 英文界面不该出现中文。
    t(item.type || '未标注'),
    String(item.tasks.total || 0),
    String(item.tasks.completed || 0),
    String(item.tasks.failed || 0),
    pctText(item.tasks.successRate),
    durationText(item.execution.avgDurationMs),
    String(item.tasks.retries || 0),
  ]);

  ui.statsBody.replaceChildren(
    cards,
    statsTable(t('按 Harness 比较'), [
      t('Harness'), t('任务'), t('完成'), t('失败'), t('成功率'), t('平均耗时'), t('超时次数'), t('复核'),
    ], harnessRows),
    statsTable(t('按任务类型'), [
      t('类型'), t('任务'), t('完成'), t('失败'), t('成功率'), t('平均耗时'), t('重试'),
    ], typeRows),
    elem('p', 'hint', t('数据来源：{note}', { note: stats.source?.note || '' })),
  );
}

async function openStats() {
  setSheetTab('stats');
  ui.statsBody.replaceChildren(elem('p', 'hint', t('正在统计…')));
  showSheet(ui.statsDialog);
  await loadStats();
}

async function loadStats() {
  const query = new URLSearchParams({ days: ui.statsDays.value || '30' });
  if (state.projectId) query.set('projectId', state.projectId);
  try {
    const data = await api(`/api/stats?${query.toString()}`);
    renderStats(data.stats);
  } catch (error) {
    ui.statsBody.replaceChildren(elem('p', 'hint', errText(error)));
  }
}

/* ── 审计（A-410） ───────────────────────────────────────
 *
 * 读的是 `/api/audit`：只给已脱敏的摘要，所以界面这边不需要再做一次
 * 过滤——**能显示什么，在写入时就已经决定了**。
 */

/** 事件码是稳定的技术标识；这层只负责把它说成人话。未收录的原样显示。 */
const AUDIT_EVENT_TEXT = {
  'run.created': '运行创建',
  'run.state': '状态变化',
  'run.sandbox': '沙箱结论',
  'run.end': '运行结束',
  'agent.queue': '排队',
  'agent.spawn': '启动',
  'agent.stop': '结束',
  'agent.retry': '重试换人',
  'tool.call': '工具调用',
  'budget.snapshot': '预算快照',
  'budget.exceeded': '预算超限',
  'perm.change': '权限变更',
  'error.raised': '出错',
  'error.orphan': '中断未收尾',
  'recovery.resume': '恢复续跑',
};

let auditCursor = '';

function setSheetTab(name) {
  const audit = name === 'audit';
  ui.tabStats.classList.toggle('is-active', !audit);
  ui.tabAudit.classList.toggle('is-active', audit);
  ui.tabStats.setAttribute('aria-selected', String(!audit));
  ui.tabAudit.setAttribute('aria-selected', String(audit));
  ui.statsPanel.hidden = audit;
  ui.auditPanel.hidden = !audit;
  ui.auditExport.hidden = !audit;
  if (audit) loadAudit({ reset: true });
}

function auditFrom() {
  const days = Number(ui.auditDays.value || 30);
  if (!days) return '';
  return new Date(Date.now() - days * 86400000).toISOString();
}

function auditQuery(extra = {}) {
  const query = new URLSearchParams({ limit: '50', ...extra });
  const from = auditFrom();
  if (from) query.set('from', from);
  if (ui.auditType.value) query.set('type', ui.auditType.value);
  const keyword = ui.auditQ.value.trim();
  if (keyword) query.set('q', keyword);
  return query;
}

function auditRow(record) {
  const row = elem('div', 'audit-row');
  const head = elem('div', 'audit-row-head');
  const when = record.at ? new Date(record.at).toLocaleString() : '';
  head.append(
    elem('span', 'audit-time', when),
    elem('span', `audit-event audit-${record.type || 'run'}`,
      t(AUDIT_EVENT_TEXT[record.event] || record.event)),
  );
  if (record.outcome) {
    head.append(elem('span', `audit-outcome audit-outcome-${record.outcome}`, t(record.outcome === 'ok' ? '成功' : record.outcome === 'failed' ? '失败' : record.outcome === 'cancelled' ? '已停止' : record.outcome === 'skipped' ? '跳过' : '未知')));
  }
  row.append(head);

  const scope = record.scope || {};
  const meta = [scope.runId, scope.harnessId, scope.taskId || scope.stepId]
    .filter(Boolean).join(' · ');
  if (meta) row.append(elem('div', 'audit-meta', meta));
  if (record.reason) row.append(elem('div', 'audit-reason', record.reason));
  if (record.detail) {
    const detail = { ...record.detail };
    // truncated 是「这条记录被压缩过」的技术标记，不是业务字段；
    // 当成普通 key 显示会让人以为运行里真有一个叫 truncated 的东西。
    const trimmed = detail.truncated === true;
    delete detail.truncated;
    const text = Object.entries(detail)
      .filter(([, value]) => value !== '' && value !== null && value !== false)
      .map(([key, value]) => `${key}=${value === true ? '是' : value}`)
      .join(' · ');
    if (text) row.append(elem('div', 'audit-detail', trimmed ? `${text} · ${t('（已截断）')}` : text));
  }
  return row;
}

async function loadAudit({ reset = false } = {}) {
  if (reset) {
    auditCursor = '';
    ui.auditBody.replaceChildren(elem('p', 'hint', t('正在读取审计…')));
    ui.auditNote.textContent = '';
    ui.auditMore.hidden = true;
  }
  try {
    const data = await api(`/api/audit?${auditQuery(reset || !auditCursor ? {} : { cursor: auditCursor })}`);
    const rows = (data.records || []).map(auditRow);
    if (reset || !auditCursor) ui.auditBody.replaceChildren(...rows);
    else ui.auditBody.append(...rows);
    auditCursor = data.nextCursor || '';
    ui.auditMore.hidden = !auditCursor;
    if (!ui.auditBody.children.length) {
      ui.auditBody.replaceChildren(elem('p', 'hint', t('所选范围内还没有审计记录。')));
    }
    // 把「实际读了什么」说清楚：扫描上限、跳过的坏行，都不是用户能猜到的。
    const notes = [];
    if (data.scanned) notes.push(t('扫描 {n} 行', { n: data.scanned }));
    if (data.skipped) notes.push(t('跳过 {n} 行无法解析', { n: data.skipped }));
    // 整份文件读不了与「坏行」是两件事：一个月份文件可能整个消失。
    if (data.unreadable) notes.push(t('{n} 个审计文件整份读不了', { n: data.unreadable }));
    if (data.truncated) notes.push(t('已到扫描上限，收窄时间范围能看到更早的记录'));
    if (data.staleCursor) notes.push(t('自上次翻页以来审计文件有变化，重新打开面板可从头读'));
    // 审计健康：写盘失败时列表只会显示「没有记录」，必须单独说清。
    try {
      const health = await api('/api/audit/status');
      if (health?.writable === false || health?.lastError) {
        notes.unshift(health.writable === false
          ? t('审计当前不可写：{msg}', { msg: health.lastError || '' })
          : t('审计写入曾失败：{msg}', { msg: health.lastError }));
      }
    } catch {
      /* 状态读不到不影响列表本身 */
    }
    ui.auditNote.textContent = notes.join(' · ');
  } catch (error) {
    ui.auditBody.replaceChildren(elem('p', 'hint', errText(error)));
  }
}

async function exportAudit() {
  // 必须走 fetch + Bearer：服务端的令牌只认 header，window.open 会 401
  // 且没有任何提示（用户只会看到「下载没反应」）。
  const query = auditQuery({ format: 'jsonl' });
  try {
    const response = await fetch(`/api/audit/export?${query.toString()}`, {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: 'no-store',
    });
    if (!response.ok) {
      toast(t('导出失败：{msg}', { msg: `HTTP ${response.status}` }));
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    link.download = match ? match[1] : 'icolink-audit.jsonl';
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    const lines = response.headers.get('X-Audit-Lines') || '0';
    toast(response.headers.get('X-Audit-Truncated') === '1'
      ? t('已导出 {n} 条（触到上限，不是全量）', { n: lines })
      : t('已导出 {n} 条', { n: lines }));
  } catch {
    toast(t('导出失败，检查本地服务是否还在运行'));
  }
}

async function openResume() {
  const run = state.run;
  if (!run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/resume-plan`);
    const plan = data?.plan;
    // 不可行时直接把原因说出来：这里再弹一个框只会多一次点击。
    if (!plan || !plan.ok) { toast(plan?.summary || t('这次运行无法续跑')); return; }
    state.resumeId = run.id;
    ui.resumeSummary.textContent = plan.summary || '';
    showSheet(ui.resumeDialog);
  } catch (error) {
    toast(error.message || String(error));
  }
}

async function doResume() {
  const id = state.resumeId;
  if (!id) return;
  ui.resumeGo.disabled = true;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} });
    hideSheet(ui.resumeDialog);
    if (data?.run) {
      followRun(data.run.id);
      toast(t('已开始续跑'));
    }
  } catch (error) {
    toast(error.message || String(error));
  } finally {
    ui.resumeGo.disabled = false;
  }
}

function openBranch() {
  const run = state.run;
  if (!run) return;
  ui.branchPrompt.value = run.prompt || '';
  ui.branchMode.value = '';
  showSheet(ui.branchDialog);
  // 打开就落在要改的地方：默认焦点跑到关闭按钮上，键盘用户得先 Tab 一圈。
  ui.branchPrompt.focus();
  ui.branchPrompt.setSelectionRange(ui.branchPrompt.value.length, ui.branchPrompt.value.length);
}

async function doBranch() {
  const run = state.run;
  if (!run) return;
  ui.branchGo.disabled = true;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/branch`, {
      method: 'POST',
      body: {
        prompt: ui.branchPrompt.value.trim(),
        mode: ui.branchMode.value,
      },
    });
    hideSheet(ui.branchDialog);
    if (data?.run) {
      followRun(data.run.id);
      toast(t('已创建分支'));
    }
  } catch (error) {
    toast(error.message || String(error));
  } finally {
    ui.branchGo.disabled = false;
  }
}

function updateHeader(run) {
  // 标题用原始指令的第一行，而不是侧栏那份标题摘要：摘要为了列表整齐会截到
  // 十几个字，放到详情页的 h1 上就变成「明明有空间却只显示半句」。
  const title = firstLine(run.prompt) || run.title || t('新会话');
  ui.runTitle.textContent = title.length > 46 ? `${title.slice(0, 45)}…` : title;
  ui.runTitle.title = run.prompt || '';
  const parts = [modeName(run.mode)];
  if (Array.isArray(run.harnessIds)) parts.push(t('{n} 个参与者', { n: run.harnessIds.length }));
  parts.push(runText(run.state, run.outcome));
  // 任务图与质量：跑完之后最常问的两件事——「拆成了几步」「有没有问题」。
  // 只在有数据时才写，老记录没有这些字段。
  if (Array.isArray(run.graph?.tasks) && run.graph.tasks.length) {
    parts.push(t('{n} 个任务', { n: run.graph.tasks.length }));
  }
  if (run.quality && run.quality.verdict && run.quality.verdict !== 'ok') {
    parts.push(t('质量：{verdict}', {
      verdict: run.quality.verdict === 'defective' ? t('有问题') : t('需要留意'),
    }));
  }
  // 只有「有问题」才给入口：一切正常时多一个按钮只是噪声。
  if (ui.qualityBtn) {
    ui.qualityBtn.hidden = !(run.quality && run.quality.verdict && run.quality.verdict !== 'ok');
  }
  // 血缘（P-302 / P-303）：一眼看出这次是接着谁跑的。
  if (run.parentRunId) {
    const short = String(run.parentRunId).slice(-6);
    parts.push(run.branchOf ? t('分支自 {id}', { id: short }) : t('续跑自 {id}', { id: short }));
  }
  if (run.note) parts.push(run.note);
  ui.runSubtitle.textContent = parts.join(' · ');

  // 运行级动作：只在看存档时出现。跑着的时候露出「续跑」只会让人误点。
  const artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
  ui.artifactsBtn.hidden = artifacts.length === 0;
  // 输入材料（A-408）：带过材料才露出入口，数字就是材料份数。
  const materials = Array.isArray(run.materials) ? run.materials : [];
  ui.materialsBtn.hidden = materials.length === 0;
  if (ui.materialsCount) ui.materialsCount.textContent = materials.length ? String(materials.length) : '';
  // 打开历史运行时，项目选择跟着它走：否则侧栏还筛着 A 项目，
  // 输入区却在 B 项目的目录里，下一条指令会落错地方。
  if (run.projectId && run.projectId !== state.projectId
    && state.projects.some((project) => project.id === run.projectId)) {
    state.projectId = run.projectId;
    prefs.set(PROJECT_KEY, state.projectId);
    renderProjects();
    renderHistory();
  }
  if (ui.artifactsCount) ui.artifactsCount.textContent = artifacts.length ? String(artifacts.length) : '';
  ui.resumeBtn.hidden = !canResumeRun();
  // 存为模板：跑完的、有任务图的运行才谈得上「把流程留下来」。
  ui.saveTemplateBtn.hidden = !(run && !isRunActive() && Array.isArray(run.graph?.tasks)
    && run.graph.tasks.length > 0);
  ui.branchBtn.hidden = !canBranchRun();
  // 工作空间（P-308）与导出（P-307）：只要在看一次运行就可用。
  ui.workspaceBtn.hidden = false;
  ui.exportBtn.hidden = false;

  const progress = runProgressText(run);
  ui.runProgress.textContent = progress;
  ui.runProgress.hidden = !progress;
  renderBudget(run);
}

/**
 * 预算条（O-210 第 9 条）。
 *
 * 只显示**真的设了上限**的项：没设上限还画一排「未限制」，用户会以为系统在
 * 限制他。token 与费用是例外——它们即使没设上限也要显示「未知」，因为那正是
 * 这一版最容易被误读的地方：不看就以为「没超」，其实是没有数据。
 */
function renderBudget(run) {
  const strip = ui.budgetStrip;
  if (!strip) return;
  const budget = run?.budget;
  const rows = Array.isArray(budget?.usage) ? budget.usage : [];
  const shown = rows.filter((row) => row.limit != null || row.source === 'unknown');
  if (!shown.length) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  strip.hidden = false;
  const frag = document.createDocumentFragment();
  for (const row of shown) {
    const chip = elem('span', `budget-chip budget-${row.status}`);
    chip.append(
      elem('span', 'budget-label', row.label),
      elem('span', 'budget-value', row.text),
    );
    // 说明放 title 而不是铺在界面上：正常状态下没人要读它，但怀疑的时候
    // 必须能查「这个数是怎么来的」。
    chip.title = row.note || (row.status === 'unknown' ? t('这一项没有数据，无法判断是否超限') : '');
    frag.append(chip);
  }
  if (budget?.paused) {
    const box = elem('span', 'budget-actions');
    const more = elem('button', 'btn btn-quiet budget-btn', t('继续（放宽一倍）'));
    more.addEventListener('click', () => decideBudget('grant'));
    const stop = elem('button', 'btn btn-quiet budget-btn', t('停止'));
    stop.addEventListener('click', () => decideBudget('deny'));
    box.append(more, stop);
    frag.append(box);
  }
  strip.replaceChildren(frag);
}

/** 预算用尽后的两个选择。只对「正在等授权」的运行有效，服务端会再验一次。 */
async function decideBudget(action) {
  const runId = state.currentRunId;
  if (!runId || state.budgetPending) return;
  state.budgetPending = true;
  try {
    const result = await api(`/api/runs/${encodeURIComponent(runId)}/budget`, {
      method: 'POST',
      body: { action },
    });
    if (result?.run) applyRun(result.run);
  } catch (error) {
    toast(errText(error));
  } finally {
    state.budgetPending = false;
  }
}

/**
 * 质量面板（O-208）。
 *
 * 运行说明里只放得下第一条原因，而规则检查通常一次给出好几条。这里把完整
 * 报告摊开：结论、每条原因、以及模型评分的**是否存在**——没评分写「未做」，
 * 不补 0。
 */
function openQuality() {
  const run = state.run;
  if (!run || !run.quality) return;
  const quality = run.quality;
  ui.qualitySub.textContent = quality.verdict === 'defective'
    ? t('规则检查发现需要修正的问题')
    : t('规则检查发现需要留意的地方');
  const frag = document.createDocumentFragment();
  const reasons = Array.isArray(quality.reasons) ? quality.reasons : [];
  if (!reasons.length) {
    frag.append(elem('p', 'field-note', t('这次检查没有记下具体原因。')));
  } else {
    const list = elem('ol', 'quality-list');
    for (const line of reasons) list.append(elem('li', null, line));
    frag.append(list);
  }
  const model = quality.modelReview;
  frag.append(elem('p', 'field-note', model
    ? t('模型评审：{verdict}{score}', {
      verdict: model.verdict || t('已评分'),
      score: model.score == null ? t('（未给分）') : t('，{score} 分', { score: model.score }),
    })
    : t('模型评审：未做（结论只由规则决定）')));
  ui.qualityBody.replaceChildren(frag);
  if (typeof ui.qualityDialog.showModal === 'function') ui.qualityDialog.showModal();
  else ui.qualityDialog.setAttribute('open', '');
}

/* ── 运行视图：对话 / 任务 / 时间线（C03-2） ─────────────── */

function setRunView(view) {
  const next = ['chat', 'tasks', 'timeline'].includes(view) ? view : 'chat';
  state.runView = next;
  for (const button of ui.runViews?.querySelectorAll('[data-run-view]') || []) {
    const active = button.dataset.runView === next;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  }
  const chat = next === 'chat';
  const hasSteps = Boolean(state.run?.steps?.length);
  ui.channels.hidden = !chat || !hasSteps;
  ui.synthesis.hidden = !chat || !state.run?.synthesis;
  if (ui.runTasks) ui.runTasks.hidden = next !== 'tasks';
  if (ui.runTimeline) ui.runTimeline.hidden = next !== 'timeline';
  syncTimelineControls();
}

/**
 * 运行概况（UI-04）：把「完成 / 失败 / 跳过 / 阻断 / 待人工」分开报，
 * 再指出主要问题与下一步。一个「完成率」会把失败混进「完成」里。
 */
function renderRunOverview(run, rows) {
  if (!ui.runOverview) return;
  const list = Array.isArray(rows) ? rows : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const show = Boolean(run) && (list.length > 0 || steps.length > 0);
  ui.runOverview.hidden = !show;
  if (!show) return;

  const counts = overviewCounts(list);
  if (ui.roState) {
    const runState = String(run.state || '').toUpperCase();
    ui.roState.hidden = !runState;
    ui.roState.dataset.state = runState;
    ui.roState.textContent = t(RUN_TEXT[runState] || runState);
  }

  const stats = [];
  if (counts.done) stats.push([counts.done, t('完成'), 'ok']);
  if (counts.failed) stats.push([counts.failed, t('失败'), 'failed']);
  if (counts.skipped) stats.push([counts.skipped, t('跳过'), 'skipped']);
  if (counts.blocked) stats.push([counts.blocked, t('阻断'), 'blocked']);
  if (counts.active) stats.push([counts.active, t('进行中'), 'active']);
  if (counts.other) stats.push([counts.other, t('其他'), 'other']);
  stats.push([counts.total, t('总任务'), 'total']);
  ui.roCounts.replaceChildren(...stats.map(([value, label, kind]) => {
    const box = elem('div', `ro-stat ro-${kind}`);
    box.append(elem('strong', '', String(value)), elem('span', '', label));
    return box;
  }));

  // 堆叠条：每段宽度严格按数量占比；待人工是失败/阻断的子集，不单独占段。
  const buckets = [
    ['done', counts.done, t('完成'), 'ok'],
    ['failed', counts.failed, t('失败'), 'failed'],
    ['active', counts.active, t('进行中'), 'active'],
    ['blocked', counts.blocked, t('阻断'), 'blocked'],
    ['skipped', counts.skipped, t('跳过'), 'skipped'],
    ['other', counts.other, t('其他'), 'other'],
  ].filter(([, value]) => value > 0);
  if (ui.roProgress) {
    ui.roProgress.hidden = !counts.total;
    ui.roProgress.replaceChildren(...buckets.map(([, value, label, kind]) => {
      const percent = Math.round((value / counts.total) * 100);
      const seg = elem('span', `ro-seg ro-seg-${kind}`);
      seg.style.width = `${(value / counts.total) * 100}%`;
      seg.tabIndex = 0;
      seg.setAttribute('role', 'img');
      seg.setAttribute('aria-label', `${label} ${value} / ${counts.total}（${percent}%）`);
      seg.title = `${label} ${value} / ${counts.total}（${percent}%）`;
      return seg;
    }));
  }
  if (ui.roProgressNote) {
    ui.roProgressNote.hidden = !counts.total;
    ui.roProgressNote.textContent = counts.total
      ? t('按任务状态分布 · 共 {n} 个任务', { n: counts.total })
      : '';
  }
  if (ui.roHuman) {
    ui.roHuman.hidden = !counts.waiting;
    ui.roHuman.textContent = counts.waiting
      ? t('其中 {n} 个任务需要人工处理，不会自动重试。', { n: counts.waiting })
      : '';
  }

  // 主要问题只挑一条：同一次运行里五个失败并列，用户只会更不知道先修哪个。
  const bad = list.find((row) => row.failure || ['FAILED', 'TIMED_OUT'].includes(String(row.state)));
  const runError = String(run.error || '');
  let info = null;
  if (bad) {
    info = explainFailure(bad.failure, bad.error);
    if (ui.roProblemTitle) ui.roProblemTitle.textContent = bad.title;
    if (ui.roProblemKind) {
      ui.roProblemKind.textContent = [info.title, info.retryable ? t('可重试') : t('需要修改配置')]
        .filter(Boolean).join(' · ');
    }
  } else if (runError) {
    info = explainFailure(run.synthesis?.failure || null, runError);
    if (ui.roProblemTitle) ui.roProblemTitle.textContent = info.title;
    if (ui.roProblemKind) {
      ui.roProblemKind.textContent = info.retryable ? t('可重试') : t('需要修改配置');
    }
  }
  if (ui.roProblem) ui.roProblem.hidden = !info;
  if (info) {
    if (ui.roProblemHelp) ui.roProblemHelp.textContent = info.help;
    if (ui.roTechnical) ui.roTechnical.hidden = !info.raw;
    if (ui.roTechnicalText) {
      ui.roTechnicalText.textContent = [
        info.raw,
        `kind: ${info.kind}`,
        `retryable: ${info.retryable}`,
        bad?.stepId ? `step: ${bad.stepId}` : '',
        run.id ? `run: ${run.id}` : '',
      ].filter(Boolean).join('\n');
    }
  }
  const canTasks = list.length > 0;
  if (ui.roActions) ui.roActions.hidden = !canTasks;
  if (ui.roTasks) ui.roTasks.hidden = !canTasks;
  // 产物入口只在真的有时才给：没有产物的按钮点进去是空列表。
  if (ui.roArtifacts) ui.roArtifacts.hidden = ui.artifactsBtn?.hidden !== false;
}

function renderRunViews(run) {
  if (!ui.runViews) return;
  const tasks = buildTaskRows(run);
  renderRunOverview(run, tasks);
  const incoming = buildTimelineRows(run);
  if (state.timelineRunId !== run.id) {
    // 换了一次运行：时间线从头开始；快照满 24 条才认为「可能还有更早的」。
    state.timelineRunId = run.id;
    state.timelineRows = incoming;
    const events = Array.isArray(run.events) ? run.events : [];
    state.timelineCursor = events.length >= 24 ? Number(events[0]?.seq) : null;
    if (!Number.isFinite(state.timelineCursor)) state.timelineCursor = null;
    state.timelineKept = 0;
    state.timelineCapped = false;
  } else {
    // 同一运行的轮询：合并快照里更新过的事件，保留已加载的更早分页。
    state.timelineRows = mergeTimelineRows(state.timelineRows, incoming);
  }
  const timeline = state.timelineRows;
  const has = tasks.length > 0 || timeline.length > 0;
  ui.runViews.hidden = !has;
  if (!has) {
    ui.runTasks.replaceChildren();
    ui.runTimeline.replaceChildren();
    if (ui.runTimelineNote) ui.runTimelineNote.hidden = true;
    if (ui.runTimelineMore) ui.runTimelineMore.hidden = true;
    setRunView('chat');
    return;
  }

  const taskFrag = document.createDocumentFragment();
  for (const row of tasks) {
    // 只有能定位到 Agent 输出卡片的才做成按钮。条件/文件/汇合这类没有独立
    // Step 的节点用普通展示行——按钮点了没反应，比不可点更让人困惑。
    const interactive = Boolean(row.stepId);
    const item = document.createElement(interactive ? 'button' : 'div');
    if (interactive) item.type = 'button';
    item.className = interactive ? 'run-task' : 'run-task is-static';
    item.dataset.state = row.state;
    if (row.needsHuman) item.classList.add('is-needs-human');
    const dot = document.createElement('span');
    dot.className = 'rt-dot';
    const main = document.createElement('span');
    main.className = 'rt-main';
    const title = document.createElement('span');
    title.className = 'rt-title';
    title.textContent = row.title;
    const meta = document.createElement('span');
    meta.className = 'rt-meta';
    const bits = [];
    if (row.harness) bits.push(row.harness);
    if (row.attempts > 1) bits.push(t('第 {n} 次', { n: row.attempts }));
    if (row.dependencies.length) bits.push(t('依赖 {list}', { list: row.dependencies.join('、') }));
    if (row.join) {
      const join = joinView(row.join);
      bits.push(t('汇合：{label}', { label: t(join.label) + (join.count ? ` ${join.count}` : '') }));
    }
    if (row.artifactCount) bits.push(t('{n} 个产物', { n: row.artifactCount }));
    meta.textContent = bits.join(' · ');
    main.append(title, meta);

    // 状态与耗时固定靠右：逐行扫状态时不用在长度不同的 meta 里找。
    const aside = document.createElement('span');
    aside.className = 'rt-aside';
    const stateLabel = document.createElement('span');
    stateLabel.className = 'rt-state';
    stateLabel.textContent = row.needsHuman ? t('待人工') : stepText(row.state);
    if (row.needsHuman) stateLabel.classList.add('is-human');
    aside.append(stateLabel);
    if (row.durationMs) {
      const duration = document.createElement('span');
      duration.className = 'rt-duration';
      duration.textContent = t('{s} 秒', { s: (row.durationMs / 1000).toFixed(1) });
      aside.append(duration);
    }
    if (row.error || row.failure) {
      const error = document.createElement('span');
      error.className = 'rt-error';
      // 先说人话（标题 + 原因），原文留在 title 里，展开技术详情才看全文。
      error.textContent = shortFailureText(row.failure, row.error);
      if (row.error) error.title = row.error;
      main.append(error);
    }
    item.append(dot, main, aside);
    if (interactive) {
      item.addEventListener('click', () => {
        setRunView('chat');
        const target = ui.channels.querySelector(`[data-step-id="${row.stepId}"]`);
        target?.scrollIntoView({ block: 'center' });
      });
    } else {
      // 没有输出卡片：说明它是什么，而不是留一个点了没反应的按钮。
      item.title = t('这一步没有独立的输出卡片：依赖、状态与产物见本行');
    }
    taskFrag.append(item);
  }
  ui.runTasks.replaceChildren(taskFrag);
  renderTimelineList();
  setRunView(state.runView);
}

/** 时间线列表与「加载更早」按钮共用同一份 state.timelineRows。 */
function renderTimelineList() {
  const items = state.timelineRows.map((row) => {
    const li = document.createElement('li');
    li.dataset.state = row.state || '';
    li.dataset.kind = row.kind || '';
    const dot = document.createElement('span');
    dot.className = 'tl-dot';
    const time = document.createElement('span');
    time.className = 'tl-time';
    time.textContent = row.at
      ? new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '';
    const text = document.createElement('span');
    text.className = 'tl-text';
    text.textContent = [row.name || row.id || row.kind, row.harnessId, stepText(row.state)]
      .filter(Boolean).join(' · ');
    li.append(dot, time, text);
    if (row.reason) {
      const reason = document.createElement('span');
      reason.className = 'tl-reason';
      reason.textContent = row.reason;
      li.append(reason);
    }
    return li;
  });
  ui.runTimeline.replaceChildren(...items);
  syncTimelineControls();
}

/** 时间线的完整性说明与翻页按钮：只在时间线视图里出现。 */
function syncTimelineControls() {
  const inView = state.runView === 'timeline';
  const hasRows = state.timelineRows.length > 0;
  if (ui.runTimelineMore) {
    ui.runTimelineMore.hidden = !inView || !hasRows || state.timelineCursor == null;
    ui.runTimelineMore.disabled = state.timelineLoading;
    ui.runTimelineMore.textContent = state.timelineLoading
      ? t('正在加载…')
      : t('加载更早的事件');
  }
  if (!ui.runTimelineNote) return;
  ui.runTimelineNote.hidden = !inView;
  const parts = [hasRows
    ? t('时间线已加载 {n} 条；快照只带最近 24 条，更早的完整历史见审计记录。', { n: state.timelineRows.length })
    : t('这次运行还没有可显示的事件。')];
  if (state.timelineCapped) {
    parts.push(t('（本次运行内存里最多保留最近 {n} 条事件）', { n: 200 }));
  }
  ui.runTimelineNote.textContent = parts.join(' ');
}

/** U02：按 seq 游标向更早的方向翻页，合并进当前时间线。 */
async function loadOlderEvents() {
  const run = state.run;
  if (!run || state.timelineCursor == null || state.timelineLoading) return;
  state.timelineLoading = true;
  syncTimelineControls();
  try {
    const data = await api(
      `/api/runs/${encodeURIComponent(run.id)}/events?limit=50&before=${state.timelineCursor}`,
    );
    const older = buildTimelineRows({ events: data.events || [] });
    // 已加载的行更新（快照更新过状态），重复时以现有行为准。
    state.timelineRows = mergeTimelineRows(older, state.timelineRows);
    state.timelineCursor = data.nextBefore ?? null;
    state.timelineKept = Number(data.kept) || 0;
    state.timelineCapped = data.capped === true;
    renderTimelineList();
  } catch (error) {
    toast(errText(error), 'error');
  } finally {
    state.timelineLoading = false;
    syncTimelineControls();
  }
}

function applyRun(run) {
  if (!run) return;
  state.run = run;
  state.currentRunId = run.id;

  for (const step of run.steps) syncChannel(step);
  syncChannelLayout(run);
  syncSynthesis(run);
  renderRunViews(run);

  const hasSteps = run.steps.length > 0;
  // 只要这个 run 已经建立就让出舞台，不再等第一个字符到达——
  // 否则排队那几秒里中央还挂着模式说明，看着像没发出去。
  ui.emptyState.hidden = true;
  // 任务/时间线视图下对话卡片是收起的：这里再无条件展开，每次轮询都会把
  // 两套内容同时铺在台上（视图切换立刻被下一次 applyRun 覆盖）。
  ui.channels.hidden = !hasSteps || state.runView !== 'chat';

  updateHeader(run);
  syncRunControls();
  refreshComposer();
}

function settleRunUI(run, options = {}) {
  // 「谁在跑」必须最先收尾，而且不能被下面的 settled 短路掉：
  // 你可能正翻着别的会话，屏幕上这一张定格了，不等于后台那次跑完了。
  if (run && state.liveRunId === run.id) {
    state.liveRunId = null;
    stopHistoryWatch();
    // 用 refreshComposer 而不是 syncRunControls：发送按钮上的「运行中」要跟着变回「发送」。
    refreshComposer();
  }
  if (state.settled) return;
  state.settled = true;
  syncRunControls();
  refreshComposer();
  if (!TERMINAL.has(run.state)) return;
  // 只有整次任务失败才弹错误。单个 Agent 失败但整体跑完（partial）时，
  // 弹一个红框会把「有结果可用」说成「全挂了」。
  if (!options.silent && (run.state === 'FAILED' || run.state === 'TIMED_OUT')) {
    toast(t('本次协作{status}{note}', {
      status: runText(run.state, run.outcome),
      note: run.note ? t('：{note}', { note: run.note }) : '',
    }), 'error');
  }
  // 运行结束后停掉轮询，但如果面板还开着，再取一次最终状态。
  stopBoardRefresh();
  if (state.boardOpen) refreshBoard().catch(() => {});
  refreshHistory().catch(() => {});
}

/**
 * 用服务端快照更新最近记录，但保住「服务端还没看到的那一次」。
 *
 * 刚发起的运行可能比快照晚几十毫秒；整表替换会让它在侧栏闪一下消失，
 * 更糟的是 live 判断查不到它，会把一个正在跑的会话当成已经结束、把底栏解锁。
 */
function mergeRunList(list) {
  const seen = new Set(list.map((item) => item.id));
  const pending = state.runs.filter((item) => item.id === state.liveRunId && !seen.has(item.id));
  state.runs = pending.length ? [...pending, ...list] : list;
}

/**
 * 崩溃恢复（A-406）。
 *
 * 只提示、不自动开跑：一次只读巡检不该在后台启动一队 CLI。用户点「继续执行」
 * 才真正创建恢复运行；需要确认的（中断时正在写的节点）先问一句。
 */
async function loadRecovery() {
  if (!ui.recoveryBar) return;
  let entries = [];
  try {
    const data = await api('/api/recovery');
    entries = Array.isArray(data.entries) ? data.entries : [];
  } catch {
    // 老服务端没有这个接口：当作「没有可恢复的运行」，不打扰用户。
    ui.recoveryBar.hidden = true;
    return;
  }
  state.recoveryEntries = entries;
  renderRecoveryBadge();
  if (!entries.length) {
    ui.recoveryBar.hidden = true;
    return;
  }
  const first = entries[0];
  const counts = first.counts || {};
  ui.recoveryText.textContent = entries.length === 1
    ? t('上一次运行被打断：已完成 {reuse} 个节点，还有 {rest} 个没跑完。', {
      reuse: counts.reuse || 0,
      rest: (counts.pending || 0) + (counts.interrupted || 0) + (counts.failed || 0),
    })
    : t('有 {n} 次运行被打断，可以接着执行。', { n: entries.length });
  ui.recoveryBar.hidden = false;
}

async function applyRecovery() {
  const first = (state.recoveryEntries || [])[0];
  if (!first) return;
  if (first.needsConfirmation) {
    // 中断时正在执行：写盘结果未知。重跑可能重复写同一批文件，必须问一句。
    const ok = await askConfirm({
      title: t('继续中断的运行'),
      message: t('「{id}」在中断时正在执行。', { id: first.runId }),
      detail: t('重跑可能重复写入文件；不能确定写盘结果时，先检查产物再继续。'),
      confirmLabel: t('继续运行'),
      danger: true,
    });
    if (!ok) return;
  }
  ui.recoveryApply.disabled = true;
  try {
    const data = await api(`/api/recovery/${first.runId}`, {
      method: 'POST',
      body: first.needsConfirmation ? { force: true, reason: '桌面端确认恢复' } : {},
    });
    if (data.nothing) toast(t('没有需要继续的部分。'));
    else toast(t('已恢复为运行 {id}。', { id: data.run?.id || '' }));
    await loadRecovery();
    await refreshHistory();
    if (data.run?.id) loadRun(data.run.id).catch(() => {});
  } catch (error) {
    toast(errText(error), 'error');
    // 失败也重扫一次：可能已经被别的窗口处理掉了。
    await loadRecovery();
  } finally {
    ui.recoveryApply.disabled = false;
  }
}

async function dropRecovery() {
  const first = (state.recoveryEntries || [])[0];
  if (!first) return;
  const ok = await askConfirm({
    title: t('忽略这次恢复'),
    message: t('忽略这次恢复？'),
    detail: t('运行会保持失败记录，已经产生的产物不会回滚。'),
    confirmLabel: t('忽略恢复'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/recovery/${first.runId}`, { method: 'DELETE' });
    await loadRecovery();
  } catch (error) {
    toast(errText(error), 'error');
  }
}

async function refreshHistory() {
  try {
    const data = await api('/api/state');
    if (Array.isArray(data.runs)) mergeRunList(data.runs);
    renderHistory();
  } catch {
    /* 历史刷新失败不影响当前视图 */
  }
}

/**
 * 运行期间让最近记录保持是活的。
 *
 * 两件事都靠它：
 *  1. 翻历史时列表不能是死的 —— 新会话要冒出来，状态要跟着变；
 *  2. 你切到别的会话后，那条流已经断了，没人再告诉你它跑完了。没有这个轮询，
 *     「运行中」会一直挂着，发送按钮永远解锁不了，停止按钮也一直显示着。
 */
function startHistoryWatch() {
  stopHistoryWatch();
  const watched = state.liveRunId;
  if (!watched) return;
  const seq = ++state.watchSeq;
  state.historyTimer = window.setInterval(async () => {
    if (seq !== state.watchSeq || state.liveRunId !== watched) {
      stopHistoryWatch();
      return;
    }
    try {
      const data = await api('/api/state');
      // 请求回来时这一份可能已经过期：表被停掉或重起过，或者 live 换了人。
      // clearInterval 拦不住在途的请求，只能在这里比对代号，过期就整份丢弃 ——
      // 否则上一轮的旧快照会把刚发起的那次运行清掉，底栏就此解锁。
      if (seq !== state.watchSeq || state.liveRunId !== watched) return;
      if (Array.isArray(data.runs)) mergeRunList(data.runs);
      const live = state.runs.find((item) => item.id === watched);
      if (!live || TERMINAL.has(live.state)) {
        // 屏幕上正看着它的话，流会自己把最后一帧和结束事件送到；这里只负责解锁。
        state.liveRunId = null;
        stopHistoryWatch();
        refreshComposer();
      }
      renderHistory();
    } catch {
      /* 本地服务短暂不可用时不打断当前视图，下一轮再试 */
    }
  }, 3000);
}

function stopHistoryWatch() {
  if (state.historyTimer) window.clearInterval(state.historyTimer);
  state.historyTimer = null;
  // 停表也作废在途的那一次：它回来时不该再动任何状态。
  state.watchSeq += 1;
}

/* ── 运行：发起、跟随、停止 ─────────────────────────────── */

function resetStage() {
  // 台上这一幕要被换掉了，任何还在飞的 loadRun 立刻作废：否则它回来之后会
  // 把刚发起的新会话覆盖成那份旧存档。
  state.loadSeq += 1;
  stopStream();
  state.channels.clear();
  state.synth = null;
  state.synthOpened = false;
  state.synthTouched = false;
  state.run = null;
  state.currentRunId = null;
  state.settled = false;
  state.cancelPending = false;

  ui.channels.replaceChildren();
  ui.channels.hidden = true;
  // 任务/时间线跟着这一次运行走：换会话就收起来，别把上一份图留在台上。
  state.runView = 'chat';
  if (ui.runViews) ui.runViews.hidden = true;
  if (ui.runTasks) {
    ui.runTasks.hidden = true;
    ui.runTasks.replaceChildren();
  }
  if (ui.runTimeline) {
    ui.runTimeline.hidden = true;
    ui.runTimeline.replaceChildren();
  }
  if (ui.runTimelineNote) ui.runTimelineNote.hidden = true;
  if (ui.runTimelineMore) ui.runTimelineMore.hidden = true;
  // 时间线分页状态跟着这一次运行走；换会话时清空，避免把上一份游标带过去。
  state.timelineRunId = '';
  state.timelineRows = [];
  state.timelineCursor = null;
  state.timelineKept = 0;
  state.timelineCapped = false;
  state.timelineLoading = false;
  ui.emptyState.hidden = false;
  ui.synthesis.hidden = true;
  ui.synthesis.open = false;
  ui.synthBody.replaceChildren();
  ui.synthMeta.textContent = '';
  ui.copySynth.disabled = true;
  ui.stopBtn.hidden = true;
  // 运行级动作全部收起：新会话还没有成果、没有工作空间，也没有可导出的东西。
  for (const node of [
    ui.qualityBtn, ui.artifactsBtn, ui.resumeBtn, ui.saveTemplateBtn, ui.branchBtn,
    ui.boardBtn, ui.workspaceBtn, ui.exportBtn,
  ]) {
    if (node) node.hidden = true;
  }
  ui.newBtn.disabled = true;
  ui.runTitle.textContent = t('新会话');
  ui.runTitle.title = '';
  ui.runSubtitle.textContent = t('选择 Harness，写下一条指令。');
  ui.runProgress.hidden = true;
  ui.runProgress.textContent = '';
}

function beginRun(run) {
  resetStage();
  state.run = run;
  state.currentRunId = run.id;
  // 先进列表再画：这一条马上就会出现在侧栏顶部，运行期间随时能点回去。
  rememberRun(run);
  applyRun(run);
  renderHistory();
}

async function send() {
  if (!canSend()) {
    if (!state.selected.size) toast(t('先勾选至少一个 Harness。'), 'error');
    else if (!ui.prompt.value.trim()) ui.prompt.focus();
    return;
  }
  const prompt = ui.prompt.value.trim();
  const harnessIds = selectedHarnesses().map((harness) => harness.id);
  // A-408：附件不再自己拼进指令，改为随请求发给服务端统一登记。
  // 服务端会做三件前端做不了的事：按本次 cwd 校验路径、把「抽出了多少字 /
  // 为什么没正文」写进材料清单、带图片时只挑声明过图片输入能力的参与者。
  // 拼进指令的老写法看起来能用，但图片和扫描件会被当成「已经读过了」。
  const materials = state.attachments.map((file) => ({
    path: file.path,
    name: file.name,
    textPath: file.textPath || '',
    textStatus: file.textStatus || '',
    kind: file.kind || '',
    mediaCategory: file.mediaCategory || '',
    mediaType: file.mediaType || '',
  }));

  // 完全访问的第二次确认。勾选只是「想用」，真正发出去之前必须再点一次；
  // 这里不用 toast 而是确认框：它需要一次明确的、可取消的决定。
  if (state.fullAccess) {
    const ok = await askConfirm({
      title: t('以完全访问运行'),
      message: t('本次任务将以完全访问运行。'),
      detail: t('Harness 可以读写工作区之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次运行生效。'),
      confirmLabel: t('仍然运行'),
      danger: true,
    });
    if (!ok) {
      state.fullAccess = false;
      ui.fullAccessToggle.checked = false;
      return;
    }
  }

  state.busy = true;
  refreshComposer();
  try {
    const data = await api('/api/run', {
      method: 'POST',
      body: {
        prompt,
        harnessIds,
        // A-408：材料随请求一起发；服务端会校验路径并生成「输入材料」清单。
        ...(materials.length ? { materials } : {}),
        // 项目（P-309）：服务端会按项目范围再校验一次 cwd。
        projectId: state.projectId || undefined,
        mode: state.mode,
        cwd: state.cwd,
        rounds: state.rounds,
        synthesize: state.synthesize && harnessIds.length > 1,
        synthesizerId: state.synthesizerId || undefined,
        // 只传一次：跑完就作废，下一条任务要重新勾选、重新确认。
        ...(state.fullAccess ? { fullAccess: true, acknowledgeFullAccess: true } : {}),
      },
    });
    ui.prompt.value = '';
    autosizePrompt();
    // 附件已经写进这一轮的指令里了，清掉列表：留着会让人以为下一条也会带上。
    state.attachments = [];
    renderAttachments();
    // 授权只属于这一条任务：发送成功即作废，不给下一条留下默认值。
    state.fullAccess = false;
    ui.fullAccessToggle.checked = false;
    beginRun(data.run);
    // 先认下「这一条在跑」，再开始跟随：中间任何一次 applyRun 都会重新算控件状态。
    state.liveRunId = data.run.id;
    startHistoryWatch();
    renderHistory();
    followRun(data.run.id);
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    state.busy = false;
    refreshComposer();
  }
}

function stopStream() {
  if (state.stream) {
    state.stream.abort();
    state.stream = null;
  }
  if (state.pollTimer) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function handleEvent(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event || typeof event !== 'object') return;

  if (event.t === 'run' && event.run) {
    applyRun(event.run);
    return;
  }
  if (event.t === 'chunk' && typeof event.d === 'string') {
    if (event.synthesis) appendSynth(event.d);
    else if (typeof event.stepId === 'string') appendChunk(event.stepId, event.d, event.s);
    return;
  }
  if (event.t === 'end' && event.run) {
    applyRun(event.run);
    settleRunUI(event.run);
  }
}

function followRun(runId) {
  stopStream();
  const controller = new AbortController();
  state.stream = controller;

  (async () => {
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/stream`, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) {
        showBoot(t('令牌已失效'), t('关掉窗口重新打开 icolink。'), true);
        return;
      }
      if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (state.stream === controller) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf('\n');
        while (cut !== -1) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          if (line) handleEvent(line);
          cut = buffer.indexOf('\n');
        }
      }
      const rest = buffer.trim();
      if (rest) handleEvent(rest);
    } catch (error) {
      if (error.name === 'AbortError' || state.stream !== controller) return;
      pollRun(runId);
    }
  })();
}

function pollRun(runId) {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  toast(t('实时连接中断，改为定时刷新。'), 'error');
  state.pollTimer = window.setInterval(async () => {
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
      // stopStream 只清计时器，已经在途的请求取消不掉。这条响应可能在用户点了
      // 侧栏另一条历史之后才回来，没有这道守卫它会把舞台抢回旧的那一次：
      // 频道区刚被 resetStage 清空，回来的是一份旧快照，看着像内容自己消失了。
      if (state.run?.id !== runId) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
        return;
      }
      // 排产实况是全局的，不属于这一个 run，所以接口是平铺返回的。
      // 挂回 run 上只是为了让渲染路径只有一个入口（applyRun(run)）。
      applyRun(data.queue ? { ...data.run, queue: data.queue } : data.run);
      if (data.outputs) {
        for (const [stepId, text] of Object.entries(data.outputs)) replaceChannelText(stepId, text);
      }
      if (TERMINAL.has(data.run.state)) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
        settleRunUI(data.run);
      }
    } catch (error) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
      if (error.code !== 'unauthorized') toast(errText(error), 'error');
    }
  }, 1800);
}

async function cancelRun() {
  // 停止要停的是真正在跑的那个，不是屏幕上正在看的那个 —— 翻历史时这两个不是一回事。
  const targetId = state.liveRunId || state.run?.id;
  if (!targetId) return;
  state.cancelPending = true;
  syncRunControls();
  try {
    const data = await api(`/api/runs/${encodeURIComponent(targetId)}/cancel`, { method: 'POST' });
    if (state.run && state.run.id === targetId) applyRun(data.run);
    refreshHistory().catch(() => {});
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    state.cancelPending = false;
    syncRunControls();
  }
}

async function loadRun(runId) {
  // 正在看它、流也还活着：点这一条只是「回到这个视图」，不该重建。
  // 重建会走 resetStage 清空频道，而 /api/runs/:id 每步只带回前 6000 字符，
  // 已经渲染出来的中段会就此消失 —— 后续的流只推增量，不重放。
  if (runId === state.currentRunId && state.stream) {
    refreshComposer();
    return;
  }
  // 连点两条历史：两个请求同时在飞，谁先回来不确定。用序号让后点的独占 ——
  // 先点时序号被顶掉，回来就直接丢，不然会把后点的会话覆盖成先点的那份。
  const token = ++state.loadSeq;
  const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
  if (token !== state.loadSeq) return;
  beginRun(data.run);

  // 回看历史会话时，把模式也切回这一次用的，否则侧栏高亮和底部提示会跟着对不上。
  if (data.run.mode && state.mode !== data.run.mode) {
    setMode(normalizeModeId(data.run.mode));
  }

  for (const step of data.run.steps) {
    const text = (data.outputs && data.outputs[step.id]) || '';
    if (text) {
      appendChunk(step.id, text);
      if (Number(step.outputLength) > text.length) {
        // 说清楚是谁截的：接口每步只带回前 N 字符，完整内容在会话文件里。
        // 写成「会话文件只保留前 N 字符」会让人以为全文就这么长。
        appendChunk(step.id, `\n\n${t('…（这里只带回前 {n} 字符，完整内容在会话文件里）', { n: text.length })}`);
      }
    }
  }
  if (data.synthesisOutput) {
    appendSynth(data.synthesisOutput);
    ui.copySynth.disabled = false;
  }
  if (!TERMINAL.has(data.run.state)) followRun(runId);
  else settleRunUI(data.run, { silent: true });
}

/* ── 文本与复制 ─────────────────────────────────────────── */

/** 二进制读取：图片预览要走 Blob，不能按 JSON 解。 */
async function apiBlob(path, attempt = 0) {
  let response;
  try {
    response = await fetch(path, {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: 'no-store',
    });
  } catch {
    if (attempt === 0) return apiBlob(path, 1);
    setConn(false);
    const error = new Error(t('连不上本地服务，进程可能已经退出了'));
    error.code = 'offline';
    throw error;
  }
  setConn(true);
  if (response.status === 401) {
    showBoot(t('令牌已失效'), t('关掉窗口重新打开 icolink。'), true);
    const error = new Error('unauthorized');
    error.code = 'unauthorized';
    throw error;
  }
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const data = await response.json();
      message = data?.error || message;
    } catch {
      // 二进制错误页没有 JSON：保留状态码。
    }
    throw new Error(message);
  }
  return response.blob();
}

/** 单步全文下载（C03-3）。快照里只有前 6000 字，这里按需拿完整输出。 */
async function downloadStepOutput(step, button) {
  const run = state.run;
  if (!run) return;
  button.disabled = true;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}/steps/${encodeURIComponent(step.id)}/output`);
    const blob = new Blob([data?.output || ''], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${String(step.label || step.name || step.id || 'output')
      .replace(/[\\/:*?"<>|]+/g, '_')}.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    toast(errText(error), 'error');
  } finally {
    button.disabled = false;
  }
}

async function copyText(text, sourceEl) {
  const value = String(text || '');
  if (!value.trim()) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(value);
    ok = true;
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.className = 'visually-hidden';
    document.body.append(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
  }
  const original = sourceEl.textContent;
  sourceEl.textContent = ok ? t('已复制') : t('复制失败');
  window.setTimeout(() => {
    sourceEl.textContent = original;
  }, 1400);
}

/* ── 共享黑板 ───────────────────────────────────────────── */

const BOARD_STATUS = {
  waiting: '尚未开始',
  running: '输出中',
  ok: '已完成',
  failed: '失败',
  empty: '无输出',
  cancelled: '已取消',
};

const boardText = (status) => t(BOARD_STATUS[status] || status || '');

async function refreshBoard() {
  if (!state.run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(state.run.id)}/board`);
    state.board = data.board;
    renderBoard(data.board);
  } catch (error) {
    if (error.code === 'board_missing') {
      ui.boardBody.replaceChildren(elem('p', 'field-note', t('这次运行还没有黑板记录。')));
      return;
    }
    throw error;
  }
}

function renderBoard(board) {
  if (!board) return;
  const entries = Array.isArray(board.entries) ? board.entries : [];
  // 「正在同步」说的是这张黑板对应的那次运行，不是「此刻有没有别的东西在跑」。
  const live = (state.run && state.run.id === state.liveRunId) ? t('正在同步') : t('已归档');
  ui.boardSub.textContent = t('{n} 个参与者 · {live}', { n: entries.length, live });
  ui.boardPath.textContent = board.dir || '';
  ui.boardPath.title = board.dir || '';

  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const card = elem('article', 'board-card');
    const head = elem('header', 'board-head');
    const name = elem('span', 'board-name', entry.name || 'Agent');
    if (entry.label) name.append(elem('span', 'tag', entry.label));
    if (Number(entry.round) > 1) name.append(elem('span', 'tag', t('第 {n} 轮', { n: entry.round })));
    const stateChip = elem('span', `board-state is-${entry.status || 'waiting'}`, boardText(entry.status));
    head.append(name, stateChip);

    const text = String(entry.excerpt || '').trim();
    const pre = elem('pre', 'board-text', text || t('（还没有输出）'));
    if (!text) pre.classList.add('is-placeholder');
    card.append(head, pre);
    frag.append(card);
  }
  if (!entries.length) frag.append(elem('p', 'field-note', t('还没有参与者登记。')));
  ui.boardBody.replaceChildren(frag);
}

function scheduleBoardRefresh() {
  stopBoardRefresh();
  // 只有「正在看的就是正在跑的那次」才需要轮询。翻到别的会话时 isRunActive()
  // 仍然是 true，光看它会一直去轮询一个早就归档的黑板。
  if (!state.run || state.run.id !== state.liveRunId) return;
  state.boardTimer = window.setInterval(() => {
    refreshBoard().catch(() => {});
  }, 2000);
}

function stopBoardRefresh() {
  if (state.boardTimer) window.clearInterval(state.boardTimer);
  state.boardTimer = null;
}

async function openBoard() {
  if (!state.run) return;
  state.boardOpen = true;
  if (typeof ui.boardDialog.showModal === 'function') ui.boardDialog.showModal();
  else ui.boardDialog.setAttribute('open', '');
  try {
    await refreshBoard();
  } catch (error) {
    ui.boardBody.replaceChildren(elem('p', 'field-note', errText(error)));
  }
  scheduleBoardRefresh();
}

function closeBoard() {
  state.boardOpen = false;
  stopBoardRefresh();
  if (ui.boardDialog.open) ui.boardDialog.close();
  else ui.boardDialog.removeAttribute('open');
}

/* ── 侧边栏 ─────────────────────────────────────────────── */

/** 窄屏下侧栏是压在主区上的浮层；宽屏下它只是收成窄条。两种折叠形态要靠它区分。 */
function isNarrowViewport() {
  return window.matchMedia('(max-width: 900px)').matches;
}

function toggleSidebar(force, persist = true) {
  const collapsed = typeof force === 'boolean'
    ? force
    : !ui.window.classList.contains('is-sidebar-collapsed');
  ui.window.classList.toggle('is-sidebar-collapsed', collapsed);
  // 宽屏折叠后侧栏还在，把手就留在窄条顶上，工具栏再放一个按钮是重复的；
  // 窄屏折叠是整块移出画面，没这个按钮就再也叫不出来了。
  ui.showSidebar.hidden = !(collapsed && isNarrowViewport());
  // 这个按钮折叠后动作变成「展开」，标签和 aria 状态要跟着换，
  // 否则读屏和 tooltip 会一直说「折叠侧边栏」——说的和做的是反的。
  const label = collapsed ? '展开侧边栏' : '折叠侧边栏';
  ui.hideSidebar.dataset.i18nAria = label;
  ui.hideSidebar.dataset.i18nTitle = label;
  ui.hideSidebar.setAttribute('aria-label', t(label));
  ui.hideSidebar.title = t(label);
  ui.hideSidebar.setAttribute('aria-expanded', String(!collapsed));
  // 窄屏因为放不下而自动收起时不该写成用户偏好，否则宽屏打开也会莫名其妙地收起。
  if (persist) prefs.set(SIDEBAR_KEY, collapsed ? '1' : '0');
}

/* ── 设置面板 ───────────────────────────────────────────── */

/** 主题：跟随系统交给媒体查询，显式选择时用 data-theme 覆盖。 */
function applyTheme(mode) {
  const theme = mode === 'light' || mode === 'dark' ? mode : '';
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  prefs.set(THEME_KEY, theme || 'system');
}

async function saveSecret(key, value, sourceEl) {
  const original = sourceEl.textContent;
  sourceEl.disabled = true;
  sourceEl.textContent = t('保存中…');
  try {
    const data = await api('/api/secrets', { method: 'PATCH', body: { key, value } });
    state.secrets = data.secrets || state.secrets;
    await refreshState();
    renderHarnesses();
    refreshComposer();
    toast(value ? t('{key} 已保存', { key }) : t('{key} 已清除', { key }), 'ok');
  } finally {
    sourceEl.disabled = false;
    if (sourceEl.isConnected) sourceEl.textContent = original;
  }
}

function setAddNote(text, isError) {
  ui.addNote.textContent = text;
  ui.addNote.classList.toggle('is-error', Boolean(isError));
}

/* ── 网络行为（P-312） ───────────────────────────────────── */

/**
 * kind 的界面文案。
 *
 * 台账里只放机器可读的分类，翻译留在界面这一层：分类是数据，措辞是界面。
 */
const NETWORK_KIND_TEXT = {
  local: { zh: '本机', en: 'Local' },
  remote: { zh: '外发', en: 'Outbound' },
  external: { zh: '由 CLI 发出', en: 'By the CLI' },
};
/** 触发时机的人话，与 src/network.js 的 NETWORK_TRIGGERS 一一对应。 */
const NETWORK_TRIGGER_TEXT = {
  always: { zh: '启动即存在', en: 'Present from startup' },
  'relay-enabled': { zh: '请求走转译时', en: 'When the relay is used' },
  'model-picker': { zh: '打开模型列表时', en: 'When a model list is opened' },
  'check-update-button': { zh: '点「检查更新」时', en: 'When you check for updates' },
  'apply-update-button': { zh: '点「更新到 x.y.z」时', en: 'When you apply an update' },
  'any-task': { zh: '跑任务时（由 CLI 发出）', en: 'Whenever the CLI runs a task' },
};
const NETWORK_WHEN_LABEL = { zh: '何时', en: 'When' };

/**
 * 渲染网络行为台账。
 *
 * 唯一来源是 /api/state 的 `network.behavior`（表本身在 src/network.js）。
 * 前端刻意不抄一份文案：文档、界面、测试读同一份数据，才不会再出现
 * 「README 说它不联网、代码里在联网」这种自相矛盾。
 */
function renderNetworkBehavior() {
  if (!ui.networkList) return;
  const entries = Array.isArray(state.network?.behavior) ? state.network.behavior : [];
  const locale = state.settings?.locale === 'en' ? 'en' : 'zh';
  ui.networkList.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement('li');
    item.className = `network-item is-${entry.kind}`;

    const head = document.createElement('div');
    head.className = 'network-head';
    const kind = document.createElement('span');
    kind.className = `network-kind is-${entry.kind}`;
    kind.textContent = NETWORK_KIND_TEXT[entry.kind]?.[locale] || entry.kind;
    const target = document.createElement('code');
    target.textContent = entry.target || '';
    head.append(kind, target);

    // 「什么时候发」是这张表的一半信息；只写发到哪，用户还得回 README 找。
    const triggers = Array.isArray(entry.trigger) ? entry.trigger : [entry.trigger];
    const when = document.createElement('p');
    when.className = 'field-note network-when';
    const whenLabel = NETWORK_WHEN_LABEL[locale] || NETWORK_WHEN_LABEL.zh;
    when.textContent = `${whenLabel}${locale === 'en' ? ': ' : '：'}${triggers
      .map((trigger) => NETWORK_TRIGGER_TEXT[trigger]?.[locale] || trigger)
      .join(' / ')}`;

    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = entry.note?.[locale] || entry.note?.zh || '';

    item.append(head, when, note);
    ui.networkList.append(item);
  }
}

/**
 * 沙箱能力说明（A-407）。
 *
 * 只说两件事：本机有什么机制、它到底限制了什么。macOS 的 sandbox-exec
 * 只 deny 写入，读取是 allow default；把「已启用文件系统隔离」当成
 * 「读也隔离了」会让人高估跨项目共享的边界。
 */
function renderSandboxCapability() {
  if (!ui.sandboxCapability) return;
  const info = state.sandbox || {};
  const mode = ui.setSandboxMode?.value || 'off';
  const allowNetwork = ui.setSandboxNetwork ? ui.setSandboxNetwork.checked : true;
  const network = allowNetwork ? t('允许联网') : t('禁止联网');

  // 分开说「用户选了什么」与「本机实际能做到什么」：选了「强制」不等于已经隔离。
  if (mode === 'off') {
    ui.sandboxCapability.textContent = t('选择：关闭。实际：不隔离（网络不受限）。');
    return;
  }
  if (!info.available) {
    ui.sandboxCapability.textContent = mode === 'required'
      ? t('本机没有可用的沙箱机制：{reason} 选择「强制」会拒绝启动。', {
        reason: info.note || t('未探测到原因'),
      })
      : t('本机没有可用的沙箱机制：{reason} 「优先」会退回未隔离运行。', {
        reason: info.note || t('未探测到原因'),
      });
    return;
  }
  const read = info.readScope === 'unrestricted' ? t('读取不受限') : t('读取受限');
  const parts = [
    t('选择：{mode}', { mode: mode === 'required' ? t('强制使用沙箱') : t('优先使用沙箱') }),
    t('实际：已隔离（{mechanism}）', { mechanism: info.mechanism || t('未知') }),
    t('读取范围：{read}', { read }),
    t('网络：{network}', { network }),
  ];
  // 机制不支持网络维度时，勾选框本身不会生效——说清楚，别让用户以为关掉了。
  if (!allowNetwork && !(Array.isArray(info.levels) && info.levels.includes('network'))) {
    parts.push(t('本机机制不支持网络隔离，这一项不会生效。'));
  }
  ui.sandboxCapability.textContent = parts.join(' · ');
}

/* ── MCP 客户端权限（C02） ──────────────────────────────── */

function resetMcpClientForm() {
  state.mcpClientDraft = null;
  if (!ui.mcpClientId) return;
  ui.mcpClientId.value = '';
  ui.mcpClientId.disabled = false;
  ui.mcpClientName.value = '';
  ui.mcpClientHarnesses.value = '';
  ui.mcpClientProjects.value = '';
  ui.mcpClientModes.value = '';
  ui.mcpClientWorkspaceRoots.value = '';
  // 留空表示「用服务端默认」，不是 0；0 是「不限」，两者不能混。
  ui.mcpClientMaxActive.value = '';
  ui.mcpClientMaxPerMinute.value = '';
  // 新建时只勾「读取」：最小权限，需要派发再自己开。
  ui.mcpClientRead.checked = true;
  ui.mcpClientDispatch.checked = false;
  ui.mcpClientCancel.checked = false;
  ui.mcpClientBudget.checked = false;
  ui.mcpClientConfirm.checked = false;
  ui.mcpClientHint.textContent = '';
}

function scopeInputText(value) {
  if (value === '*') return '*';
  return Array.isArray(value) ? value.join(',') : '';
}

function scopeLabel(value) {
  if (value === '*') return t('全部');
  return Array.isArray(value) && value.length ? value.join('、') : t('无');
}

/* ── 权限范围选择器（UI-05） ─────────────────────────────
   MCP 的 allow.harnesses / projects / modes 在协议里是字符串数组（或 *）。
   输入框仍是事实来源，这里只提供一次可搜索的勾选，避免用户背 ID。 */

const MODE_NAME = {
  broadcast: '广播',
  roundtable: '圆桌',
  relay: '接力',
  lead: '主管',
};

const SCOPE_PICKER = {
  harnesses: {
    title: '允许的 Harness',
    hint: '留空 = 不限制（服务端默认）；勾「允许全部」等于写 *。',
    input: () => ui.mcpClientHarnesses,
    items: () => (state.harnesses || []).map((item) => ({
      id: item.id,
      label: item.name || item.id,
      note: item.detected ? t('可用') : t('未检测到'),
    })),
  },
  projects: {
    title: '允许的项目',
    hint: '留空 = 仅允许不带项目的运行；勾「允许全部」等于写 *。',
    input: () => ui.mcpClientProjects,
    items: () => (state.projects || []).map((item) => ({
      id: item.id,
      label: item.name || item.id,
      note: item.cwd || item.id,
    })),
  },
  modes: {
    title: '协作模式',
    hint: '不选 = 服务端默认；勾「允许全部」等于写 *。',
    input: () => ui.mcpClientModes,
    items: () => (state.modes || []).map((item) => ({
      id: item.id,
      label: t(MODE_NAME[item.id] || '') || item.name || item.id,
      note: item.id,
    })),
  },
};

const scopePickerState = { kind: '', selected: new Set(), wildcard: false };

function openScopePicker(kind) {
  const spec = SCOPE_PICKER[kind];
  if (!spec || !ui.scopePicker) return;
  scopePickerState.kind = kind;
  const raw = String(spec.input()?.value || '').trim();
  scopePickerState.wildcard = raw === '*';
  scopePickerState.selected = new Set(
    raw && raw !== '*' ? raw.split(',').map((item) => item.trim()).filter(Boolean) : [],
  );
  ui.scopePickerTitle.textContent = t(spec.title);
  ui.scopePickerSub.textContent = t('勾选后点「应用」；结果写回输入框。');
  ui.scopePickerAll.checked = scopePickerState.wildcard;
  ui.scopePickerSearch.value = '';
  ui.scopePickerNote.textContent = t(spec.hint);
  renderScopePicker();
  if (typeof ui.scopePicker.showModal === 'function') ui.scopePicker.showModal();
  else ui.scopePicker.setAttribute('open', '');
}

function renderScopePicker() {
  const spec = SCOPE_PICKER[scopePickerState.kind];
  if (!spec || !ui.scopePickerList) return;
  const query = String(ui.scopePickerSearch?.value || '').trim().toLowerCase();
  ui.scopePickerList.replaceChildren();
  const items = spec.items().filter((item) => !query
    || item.label.toLowerCase().includes(query)
    || item.id.toLowerCase().includes(query));
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'scope-picker-empty';
    li.textContent = t('没有匹配的项。');
    ui.scopePickerList.append(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const on = scopePickerState.selected.has(item.id);
    label.className = `scope-picker-item${on ? ' is-on' : ''}`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = on;
    // 「允许全部」时单项不可勾：* 与具体名单是互斥语义，不能同时保存。
    box.disabled = scopePickerState.wildcard;
    box.addEventListener('change', () => {
      if (box.checked) scopePickerState.selected.add(item.id);
      else scopePickerState.selected.delete(item.id);
      label.classList.toggle('is-on', box.checked);
    });
    const name = document.createElement('span');
    name.className = 'scope-picker-name';
    name.textContent = item.label;
    const note = document.createElement('small');
    note.textContent = item.note || item.id;
    label.append(box, name, note);
    li.append(label);
    ui.scopePickerList.append(li);
  }
}

function closeScopePicker() {
  if (!ui.scopePicker) return;
  if (typeof ui.scopePicker.close === 'function') ui.scopePicker.close();
  else ui.scopePicker.removeAttribute('open');
}

function applyScopePicker() {
  const spec = SCOPE_PICKER[scopePickerState.kind];
  if (!spec) return;
  const input = spec.input();
  if (input) {
    input.value = scopePickerState.wildcard
      ? '*'
      : [...scopePickerState.selected].join(',');
  }
  closeScopePicker();
}

function editMcpClient(client) {
  state.mcpClientDraft = client;
  ui.mcpClientId.value = client.id;
  // id 是权限记录的键：改名等于换一个人，必须新建。
  ui.mcpClientId.disabled = true;
  ui.mcpClientName.value = client.name || '';
  ui.mcpClientHarnesses.value = scopeInputText(client.allow?.harnesses);
  ui.mcpClientProjects.value = scopeInputText(client.allow?.projects);
  ui.mcpClientModes.value = scopeInputText(client.allow?.modes);
  // 工作区根与配额也要能看见、能改：它们同样是权限的一部分，不能只靠 CLI。
  const roots = client.allow?.workspaceRoots;
  ui.mcpClientWorkspaceRoots.value = Array.isArray(roots) ? roots.join('\n') : '';
  ui.mcpClientMaxActive.value = Number.isFinite(Number(client.limits?.maxActiveRuns))
    ? String(client.limits.maxActiveRuns)
    : '';
  ui.mcpClientMaxPerMinute.value = Number.isFinite(Number(client.limits?.maxDispatchesPerMinute))
    ? String(client.limits.maxDispatchesPerMinute)
    : '';
  ui.mcpClientRead.checked = client.actions?.read === true;
  ui.mcpClientDispatch.checked = client.actions?.dispatch === true;
  ui.mcpClientCancel.checked = client.actions?.cancel === true;
  ui.mcpClientBudget.checked = client.actions?.budget === true;
  ui.mcpClientConfirm.checked = client.requireConfirm === true;
  ui.mcpClientHint.textContent = t('正在编辑 {id}；改 id 请新建一个。', { id: client.id });
}

/** 配额输入：空 = 不写这一项（用服务端默认），0 = 不限。 */
function quotaInput(input) {
  const text = String(input?.value ?? '').trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function mcpLimitsText(limits) {
  const active = limits?.maxActiveRuns;
  const perMinute = limits?.maxDispatchesPerMinute;
  const show = (value) => (Number.isFinite(Number(value)) ? String(value) : t('默认'));
  return t('活跃 {n} / 每分钟 {m}', { n: show(active), m: show(perMinute) });
}

function renderMcpClients(data) {
  if (!ui.mcpClientList) return;
  const rows = [];
  // default 是内置身份：这里用服务端返回的真实权限表渲染，而不是一句固定的
  // 文案——用户要能看见它到底能做什么、配额多少。
  const builtin = data?.default;
  const builtinRow = document.createElement('li');
  const builtinActions = builtin?.actions || {};
  // 按真实动作集说话：内置身份现在是只读，不能再写成「全权限」。
  const readOnly = !builtinActions.dispatch && !builtinActions.cancel && !builtinActions.budget;
  builtinRow.className = readOnly ? 'share-empty' : 'share-empty is-warning';
  if (builtin) {
    const actions = Object.entries(builtinActions)
      .filter(([, on]) => on === true).map(([name]) => name);
    builtinRow.textContent = readOnly
      ? t(
        'default（内置，只读）：Harness {h} · 项目 {p} · 模式 {m} · 配额 {quota} · 高风险确认{confirm}。要跑任务请建具名客户端。',
        {
          h: scopeLabel(builtin.allow?.harnesses),
          p: scopeLabel(builtin.allow?.projects),
          m: scopeLabel(builtin.allow?.modes),
          quota: mcpLimitsText(builtin.limits),
          confirm: builtin.requireConfirm ? t('已开启') : t('未开启'),
        },
      )
      : t(
        'default（内置，可派发）：Harness {h} · 项目 {p} · 模式 {m} · 动作 {a} · 配额 {quota} · 高风险确认{confirm}',
        {
          h: scopeLabel(builtin.allow?.harnesses),
          p: scopeLabel(builtin.allow?.projects),
          m: scopeLabel(builtin.allow?.modes),
          a: actions.length ? actions.join(' / ') : t('无'),
          quota: mcpLimitsText(builtin.limits),
          confirm: builtin.requireConfirm ? t('已开启') : t('未开启'),
        },
      );
  } else {
    builtinRow.textContent = t('default（内置，只读）：只能读列表与状态；要跑任务请建具名客户端。');
  }
  rows.push(builtinRow);

  for (const client of data?.clients || []) {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'share-main';
    const title = document.createElement('strong');
    title.textContent = client.name && client.name !== client.id
      ? `${client.name}（${client.id}）`
      : client.id;
    const detail = document.createElement('span');
    detail.className = 'share-paths';
    const actions = Object.entries(client.actions || {})
      .filter(([, on]) => on === true).map(([name]) => name);
    const roots = client.allow?.workspaceRoots;
    detail.textContent = `${t('Harness')}: ${scopeLabel(client.allow?.harnesses)}`
      + ` · ${t('允许的项目')}: ${scopeLabel(client.allow?.projects)}`
      + ` · ${t('协作模式')}: ${scopeLabel(client.allow?.modes)}`
      + ` · ${t('工作区根')}: ${Array.isArray(roots) && roots.length ? roots.join('、') : t('跟随全局')}`
      + ` · ${t('动作')}: ${actions.length ? actions.join(' / ') : t('无')}`
      + ` · ${t('配额')}: ${mcpLimitsText(client.limits)}`
      + (client.requireConfirm ? ` · ${t('需要 confirm: true')}` : '');
    main.append(title, detail);

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn-quiet btn-sm';
    edit.textContent = t('编辑');
    edit.addEventListener('click', () => editMcpClient(client));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-quiet btn-sm';
    remove.textContent = t('删除');
    remove.addEventListener('click', () => deleteMcpClient(client));

    const ops = document.createElement('div');
    ops.append(edit, remove);
    li.append(main, ops);
    rows.push(li);
  }
  ui.mcpClientList.replaceChildren(...rows);
}

async function loadMcpClients() {
  if (!ui.mcpClientList) return;
  try {
    const data = await api('/api/mcp-clients');
    state.mcpClients = data;
    renderMcpClients(data);
  } catch (error) {
    ui.mcpClientHint.textContent = errText(error);
  }
}

function scopeInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  if (text === '*') return '*';
  return text.split(',').map((item) => item.trim()).filter(Boolean);
}

async function saveMcpClient() {
  const id = ui.mcpClientId.value.trim().toLowerCase();
  if (!id) {
    ui.mcpClientHint.textContent = t('先填客户端 id。');
    return;
  }
  const roots = String(ui.mcpClientWorkspaceRoots.value || '')
    .split('\n').map((line) => line.trim()).filter(Boolean);
  // 留空 = 不写这一项（服务端默认），0 = 不限；两者语义不同，不能都当 0。
  const limits = {};
  const maxActive = quotaInput(ui.mcpClientMaxActive);
  const maxPerMinute = quotaInput(ui.mcpClientMaxPerMinute);
  if (maxActive !== undefined) limits.maxActiveRuns = maxActive;
  if (maxPerMinute !== undefined) limits.maxDispatchesPerMinute = maxPerMinute;
  const payload = {
    id,
    name: ui.mcpClientName.value.trim(),
    allow: {
      harnesses: scopeInput(ui.mcpClientHarnesses.value),
      projects: scopeInput(ui.mcpClientProjects.value),
      modes: scopeInput(ui.mcpClientModes.value),
      workspaceRoots: roots,
    },
    actions: {
      read: ui.mcpClientRead.checked,
      dispatch: ui.mcpClientDispatch.checked,
      cancel: ui.mcpClientCancel.checked,
      budget: ui.mcpClientBudget.checked,
    },
    limits,
    requireConfirm: ui.mcpClientConfirm.checked,
  };
  ui.mcpClientSave.disabled = true;
  ui.mcpClientHint.textContent = '';
  try {
    await api('/api/mcp-clients', { method: 'POST', body: payload });
    toast(t('客户端已保存'));
    resetMcpClientForm();
    await loadMcpClients();
  } catch (error) {
    ui.mcpClientHint.textContent = errText(error);
  } finally {
    ui.mcpClientSave.disabled = false;
  }
}

async function deleteMcpClient(client) {
  const ok = await askConfirm({
    title: t('删除 MCP 客户端'),
    message: t('删除客户端 {id}？', { id: client.id }),
    detail: t('该客户端的 MCP 连接会立即失去权限；已经发生的调用记录不受影响。'),
    confirmLabel: t('删除客户端'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/mcp-clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' });
    toast(t('已删除客户端'));
    if (state.mcpClientDraft?.id === client.id) resetMcpClientForm();
    await loadMcpClients();
  } catch (error) {
    ui.mcpClientHint.textContent = errText(error);
  }
}

const SETTINGS_ADVANCED_KEY = 'icolink.settings.advanced';

/**
 * 设置分层与搜索（UI-02）。
 *
 * 层级只决定「默认看不看得见」；搜索优先于层级：输入关键词时命中项一律显示，
 * 并在分组左侧加一条强调线。这样「并发」「沙箱」这类词不用先知道它在哪一层。
 */
function applySettingsFilter(rawQuery = '', { scroll = false } = {}) {
  if (!ui.settingsDialog) return;
  const query = String(rawQuery || '').trim().toLowerCase();
  const advanced = ui.setAdvanced?.checked === true;
  let hits = 0;
  let first = null;
  for (const section of ui.settingsDialog.querySelectorAll('.field-group')) {
    const tier = section.dataset.tier === 'advanced' ? 'advanced' : 'basic';
    const text = String(section.textContent || '').toLowerCase();
    const match = !query || text.includes(query);
    // 搜索时不看层级；空查询时按层级显示。
    const show = query ? match : (advanced || tier === 'basic');
    section.classList.toggle('is-tier-hidden', !show);
    section.classList.toggle('is-search-hit', Boolean(query) && match);
    if (show && query) {
      hits += 1;
      if (!first) first = section;
      // 高级选项本身是 details：命中就展开，否则搜到了也看不到内容。
      if (section.tagName === 'DETAILS') section.open = true;
    }
  }
  if (ui.setSearchNote) {
    ui.setSearchNote.hidden = !query;
    ui.setSearchNote.textContent = query
      ? (hits ? t('找到 {n} 个设置分组', { n: hits }) : t('没有匹配的设置；换个关键词试试。'))
      : '';
  }
  // 只在按回车时定位：每敲一个字就滚一次，输入过程会一直跳。
  if (scroll && first) first.scrollIntoView({ block: 'nearest' });
}

function openSettings() {
  const settings = state.settings || {};  const version = state.app?.version || '';
  const label = version ? `v${version}` : '';
  ui.settingsVersion.textContent = label || '—';
  ui.settingsVersion.hidden = !label;
  ui.aboutVersion.textContent = label || t('未知版本');
  ui.setLocale.value = settings.locale === 'en' ? 'en' : 'zh';
  ui.setTheme.value = ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
  ui.setHistory.value = String(clampInt(settings.historyLimit, 4, 40, 12));
  // 保留策略（P-301）：默认 40，上限 500 —— 与 store 里的区间保持一致。
  ui.setRetention.value = String(clampInt(settings.historyRetentionRuns, 4, 500, 40));
  // 0 是合法值（永久保留），不能被 clampInt 的 min=0 之外的兜底吞掉。
  ui.setArtifactDays.value = String(clampInt(settings.artifactRetentionDays, 0, 3650, 30));
  ui.setSynth.checked = settings.synthesizeByDefault !== false;
  ui.setConcurrent.value = String(settings.maxConcurrent || 6);
  ui.setHarnessConcurrent.value = String(clampInt(settings.defaultHarnessConcurrency, 1, 8, 1));
  ui.setTimeout.value = String(Math.round(Number(settings.defaultTimeoutMs || 300_000) / 1000));
  // 完全访问的能力开关。它本身不授权任何一次运行：打开之后输入区才会
  // 出现「本次完全访问」，每一次还要单独勾选并确认。
  ui.setAllowFullAccess.checked = settings.allowFullAccess === true;
  // 崩溃后自动恢复（A-406）。只认严格的 true：这是「启动时自己起 CLI 进程」
  // 的授权，界面上呈现为一个普通勾选框，但落盘值不能靠 Truthy 推断。
  ui.setAutoResume.checked = settings.autoResume === true;
  // 沙箱（A-407）：模式只认三个值；联网只认严格 false 才是「禁止」。
  const sandbox = settings.sandbox || {};
  ui.setSandboxMode.value = ['off', 'prefer', 'required'].includes(sandbox.mode)
    ? sandbox.mode
    : 'off';
  ui.setSandboxNetwork.checked = sandbox.allowNetwork !== false;
  renderSandboxCapability();
  // MCP 客户端：每次打开都重新拉一次，避免显示上一次会话的旧权限。
  resetMcpClientForm();
  loadMcpClients();
  // 预算：留空表示「不限」，不要填一个 0——0 会被读成「一开头就超」。
  const limits = settings.budget?.limits || {};
  const fill = (input, value, scale = 1) => {
    input.value = Number.isFinite(Number(value)) && value != null
      ? String(Math.round(Number(value) / scale))
      : '';
  };
  // 用秒而不是分钟：10–29 秒的上限按分钟取整会变成 0，保存时又被当作「不限」，
  // 一个用户设过的限制就这么静默消失了。
  fill(ui.setBudgetDuration, limits.maxDurationMs, 1000);
  fill(ui.setBudgetRounds, limits.maxRounds);
  fill(ui.setBudgetAgents, limits.maxAgents);
  fill(ui.setBudgetOutput, limits.maxOutputChars, 1000);
  fill(ui.setBudgetConcurrent, limits.maxConcurrent);
  ui.setBudgetPolicy.value = ['stop', 'ask', 'degrade'].includes(settings.budget?.policy)
    ? settings.budget.policy
    : 'stop';
  const legacy = Array.isArray(settings.legacyEnvPassthrough) ? settings.legacyEnvPassthrough : [];
  ui.legacyEnvRow.hidden = legacy.length === 0;
  ui.legacyEnvNote.textContent = legacy.length
    ? t('这些变量已不再自动下发：{names}', { names: legacy.join('、') })
    : '';
  ui.settingsNote.textContent = '';
  // 每次打开都从「未检查」开始：上次的结果可能已经过期，显示「已是最新」
  // 会让人以为刚刚查过。
  state.update = null;
  ui.applyUpdate.hidden = true;
  ui.applyUpdate.disabled = false;
  ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  ui.updateNote.textContent = '';
  ui.updateNote.classList.remove('is-error', 'is-ok');
  renderNetworkBehavior();
  // 每次打开都从「基础设置」开始：上次的搜索词不该继续过滤这一屏。
  if (ui.setAdvanced) ui.setAdvanced.checked = prefs.get(SETTINGS_ADVANCED_KEY, '0') === '1';
  if (ui.setSearch) ui.setSearch.value = '';
  applySettingsFilter('');
  if (typeof ui.settingsDialog.showModal === 'function') ui.settingsDialog.showModal();
  else ui.settingsDialog.setAttribute('open', '');
  ui.setLocale.focus();
}

/** 空输入 → null（这一项不限制）；有值 → 乘上单位换算并取整。 */
function optionalInt(raw, scale = 1) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * scale);
}

async function saveSettings() {
  const next = {
    maxConcurrent: clampInt(ui.setConcurrent.value, 1, 12, 6),
    defaultHarnessConcurrency: clampInt(ui.setHarnessConcurrent.value, 1, 8, 1),
    defaultTimeoutMs: clampInt(ui.setTimeout.value, 10, 3600, 300) * 1000,
    locale: ui.setLocale.value === 'en' ? 'en' : 'zh',
    theme: ['light', 'dark'].includes(ui.setTheme.value) ? ui.setTheme.value : 'system',
    historyLimit: clampInt(ui.setHistory.value, 4, 40, 12),
    historyRetentionRuns: clampInt(ui.setRetention.value, 4, 500, 40),
    // 0 = 永久保留。只影响产物索引的元数据，不动工作区里的文件。
    artifactRetentionDays: clampInt(ui.setArtifactDays.value, 0, 3650, 30),
    synthesizeByDefault: ui.setSynth.checked,
    // 只是「允许申请」的开关，保存它不会给任何一次运行发权限。
    allowFullAccess: ui.setAllowFullAccess.checked,
    // 启动时自动恢复可安全续跑的运行。默认关闭，只对常驻服务生效。
    autoResume: ui.setAutoResume.checked,
    // 沙箱（A-407）：required 在本机没有可用机制时会让运行拒绝启动，
    // 这是有意的「做不到就别假装隔离」。联网只认严格 false。
    sandbox: {
      mode: ['off', 'prefer', 'required'].includes(ui.setSandboxMode.value)
        ? ui.setSandboxMode.value
        : 'off',
      allowNetwork: ui.setSandboxNetwork.checked,
    },
    // 预算（O-210）。空输入 = 不设这一项，不能写成 0。
    budget: {
      policy: ['stop', 'ask', 'degrade'].includes(ui.setBudgetPolicy.value)
        ? ui.setBudgetPolicy.value
        : 'stop',
      // 先把没在界面上展示的项（maxTokens / maxCostUsd）原样带上，
      // 再覆盖用户改过的五项。`updateSettings` 是整对象替换，只发五项会把
      // 通过 API 或配置文件设过的 token/费用上限一起清成「不限」。
      limits: {
        ...(state.settings?.budget?.limits || {}),
        maxDurationMs: optionalInt(ui.setBudgetDuration.value, 1000),
        maxRounds: optionalInt(ui.setBudgetRounds.value),
        maxAgents: optionalInt(ui.setBudgetAgents.value),
        maxOutputChars: optionalInt(ui.setBudgetOutput.value, 1000),
        maxConcurrent: optionalInt(ui.setBudgetConcurrent.value),
      },
    },
  };
  const previousLocale = state.settings?.locale === 'en' ? 'en' : 'zh';
  const previousDefaultSynth = state.settings?.synthesizeByDefault !== false;

  ui.saveSettings.disabled = true;
  ui.settingsNote.textContent = '';
  try {
    const data = await api('/api/settings', { method: 'PATCH', body: next });
    state.settings = data.settings;
    state.historyLimit = clampInt(data.settings.historyLimit, 4, 40, 12);
    applyTheme(data.settings.theme);
    renderHistory();
    ui.settingsDialog.close();

    // 「新会话默认」改完要当场生效，否则指令台下方的勾选框会跟刚保存的值不一致。
    // 只在「默认值本身变了」时覆盖：否则顺手改个主题也会把用户手动取消的勾选又勾回去。
    // 正在跑的协作同样不动，那是这一次的选择。
    if (!state.run && data.settings.synthesizeByDefault !== previousDefaultSynth) {
      state.synthesize = data.settings.synthesizeByDefault !== false;
      ui.synthToggle.checked = state.synthesize;
    }

    // 界面文案全是渲染时取的，逐块重刷容易漏；语言变了就整页重载，
    // 正在跑的协作不受影响（重载后会自动接回运行中的那一次）。
    if (data.settings.locale !== previousLocale) {
      prefs.set(LOCALE_KEY, data.settings.locale);
      window.location.reload();
      return;
    }
    refreshComposer();
    // 调小保留条数会立刻删记录：把删了多少条说出来，别让用户只看到「已保存」。
    const removed = data.retention?.removed;
    if (Array.isArray(removed) && removed.length) {
      toast(t('历史保留条数调小，已删除 {count} 条旧记录', { count: removed.length }));
    }
  } catch (error) {
    if (error.code === 'unauthorized') return;
    ui.settingsNote.textContent = errText(error);
  } finally {
    ui.saveSettings.disabled = false;
  }
}

/* ── 关于与更新 ─────────────────────────────────────────── */

function setUpdateNote(text, tone = '') {
  ui.updateNote.textContent = text;
  ui.updateNote.classList.toggle('is-error', tone === 'error');
  ui.updateNote.classList.toggle('is-ok', tone === 'ok');
}

async function checkUpdates() {
  if (ui.checkUpdate.disabled) return;
  ui.checkUpdate.disabled = true;
  ui.applyUpdate.hidden = true;
  setUpdateNote(t('正在检查更新…'));
  try {
    // refresh=1 绕过服务端 30 秒缓存：用户点了一次，就该真的去问一次。
    const data = await api('/api/update/check?refresh=1');
    state.update = data;
    const current = data.current || state.app?.version || '';
    if (data.hasUpdate && data.latest) {
      ui.applyUpdate.hidden = false;
      ui.applyUpdate.disabled = false;
      ui.applyUpdate.textContent = t('更新到 {version}', { version: data.latest.version });
      setUpdateNote(t('发现新版本 {version}（当前 {current}）。确认后会下载并自动重启。', {
        version: data.latest.version,
        current,
      }), 'ok');
      return;
    }
    setUpdateNote(t('当前已是最新版本（{version}）。', { version: current }), 'ok');
  } catch (error) {
    if (error.code === 'unauthorized') return;
    setUpdateNote(errText(error), 'error');
  } finally {
    ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  }
}

async function applyUpdateNow() {
  if (ui.applyUpdate.hidden || ui.applyUpdate.disabled) return;
  // 这里不再弹 confirm：上一步已经明确展示「发现新版本」，
  // 用户点「更新到 vX」本身就是确认；再弹一次只是多一道无意义的点击。
  ui.applyUpdate.disabled = true;
  ui.checkUpdate.disabled = true;
  setUpdateNote(t('正在下载并应用更新，完成后会自动重启…'));
  try {
    const data = await api('/api/update/apply', { method: 'POST', body: {} });
    setUpdateNote(t('已更新到 {version}，正在重启…', { version: data.version || '' }), 'ok');
    toast(t('更新完成，正在重启 icolink。'), 'ok');
  } catch (error) {
    if (error.code === 'unauthorized') return;
    setUpdateNote(errText(error), 'error');
    ui.applyUpdate.disabled = false;
    ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  }
}

/* ── 工作空间：只负责目录，不掺别的设置 ─────────────────── */

function showSheet(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function hideSheet(dialog) {
  if (dialog.open) dialog.close();
  else dialog.removeAttribute('open');
}

function openWorkspace() {
  const roots = state.settings?.workspaceRoots || [];
  ui.wsCwd.value = state.cwd || roots[0] || '';
  ui.wsRoots.value = roots.join('\n');
  ui.wsNote.textContent = '';
  showSheet(ui.workspaceDialog);
  ui.wsCwd.focus();
  ui.wsCwd.select();
}

function closeWorkspace() {
  hideSheet(ui.workspaceDialog);
}

async function saveWorkspace() {
  const wanted = ui.wsCwd.value.trim();
  const roots = ui.wsRoots.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8);
  ui.wsSave.disabled = true;
  ui.wsNote.textContent = '';
  try {
    const data = await api('/api/settings', { method: 'PATCH', body: { workspaceRoots: roots } });
    state.settings = data.settings;
    const savedRoots = data.settings.workspaceRoots || [];
    if (wanted && savedRoots.some((root) => insidePath(wanted, root))) state.cwd = wanted;
    else state.cwd = savedRoots[0] || '';
    prefs.set(CWD_KEY, state.cwd);
    refreshComposer();
    closeWorkspace();

    const dropped = roots.length - savedRoots.length;
    if (dropped > 0) toast(t('{n} 个目录不存在，已忽略。', { n: dropped }), 'error');
    else if (wanted && state.cwd !== wanted) toast(t('这个工作目录不在允许范围内，已改用白名单里的第一项。'), 'error');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.wsNote.textContent = errText(error);
  } finally {
    ui.wsSave.disabled = false;
  }
}

/* ── 添加自定义 Harness ─────────────────────────────────── */

function openAdd() {
  ui.addName.value = '';
  ui.addCommand.value = '';
  ui.addArgs.value = '';
  ui.addTimeout.value = '300';
  // 打开时不留任何说明文字；这一行只用来放校验错误。
  setAddNote('', false);
  showSheet(ui.addDialog);
  ui.addName.focus();
}

function closeAdd() {
  hideSheet(ui.addDialog);
}

async function addCustomHarness() {
  const name = ui.addName.value.trim();
  const command = ui.addCommand.value.trim();
  const rawArgs = ui.addArgs.value.trim();
  if (!name || !command) {
    setAddNote(t('名称和启动命令都要填。'), true);
    return;
  }
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : ['{prompt}'];
  const timeoutMs = clampInt(ui.addTimeout.value, 10, 3600, 300) * 1000;
  ui.addSubmit.disabled = true;
  try {
    const data = await api('/api/harnesses', { method: 'POST', body: { name, command, args, timeoutMs } });
    await refreshState();
    if (data.harness && data.harness.id) state.selected.add(data.harness.id);
    renderHarnesses();
    refreshComposer();
    closeAdd();
    toast(t('已添加「{name}」', { name: data.harness.name }), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') setAddNote(errText(error), true);
  } finally {
    ui.addSubmit.disabled = false;
  }
}

/* ── Harness 详情 ───────────────────────────────────────── */

function harnessById(id) {
  return state.harnesses.find((item) => item.id === id) || null;
}

function statusRow(label, value, tone) {
  const row = elem('div', 'status-row');
  const val = elem('span', `status-val${tone ? ` is-${tone}` : ''}`, value || '—');
  val.title = value || '';
  row.append(elem('span', 'status-key', label), val);
  return row;
}

/**
 * 参数模板按「一行一个」编辑。
 *
 * 不能拿空格切分：DSH 的参数里带 `D:\Apps\Deepseek Harness\…` 这种带空格的路径，
 * 一拆就散；WorkBuddy 的 `--tools ''` 是个空参数，也会被当成空白丢掉。
 * 空参数用一行 `""` 表示，避免和空行混淆。
 */
function formatArgTemplate(args) {
  return (args || []).map((arg) => (String(arg) === '' ? '""' : String(arg))).join('\n');
}

function parseArgTemplate(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line === '""' || line === "''" ? '' : line));
}

function openHarness(id) {
  if (!harnessById(id)) return;
  state.detailId = id;
  // 换人时先把上一位的能力列表清掉，否则在请求回来之前，面板上显示的是
  // 另一个 CLI 的能力——这种「短暂错位」比一直空着更让人误解。
  state.capsSeq += 1;
  if (ui.hdCaps) ui.hdCaps.replaceChildren();
  if (ui.hdCapsNote) ui.hdCapsNote.textContent = '';
  renderHarnessDetail();
  showSheet(ui.harnessDialog);
  const harness = harnessById(id);
  if (harness) loadCapabilities(harness);
}

function closeHarness() {
  state.detailId = null;
  // 关掉对话框也要作废在途的模型清单请求，否则它回来时会把结果写进下一次打开的面板。
  state.modelSeq += 1;
  // 能力检测同理：它在后台跑一两秒，回来时对话框可能已经换了人。
  state.capsSeq += 1;
  hideSheet(ui.harnessDialog);
}

/**
 * 「自定义模型名…」在下拉里的哨兵值。
 *
 * 不能是空串——空串已经被「默认（由 CLI 决定）」占了。用一个不可能出现在
 * 模型名里的字符开头，就不会和网关返回的名字撞上。
 */
const MODEL_CUSTOM = '\u0000custom';

/** 详情页表单里当前选中的模型名；自定义模式下取输入框。 */
function currentModelValue() {
  if (!ui.hdModel) return '';
  if (ui.hdModel.value === MODEL_CUSTOM) return ui.hdModelManual.value.trim();
  return ui.hdModel.value;
}

/** 下拉切到「自定义」时才亮出输入框，其余时候它是隐藏的、也不占位。 */
function syncModelManual(focus = false) {
  if (!ui.hdModelManual || !ui.hdModel) return;
  const custom = ui.hdModel.value === MODEL_CUSTOM;
  ui.hdModelManual.hidden = !custom;
  if (!custom) ui.hdModelManual.value = '';
  else if (focus) ui.hdModelManual.focus();
}

/**
 * 按「默认 + 清单 + 自定义」拼出下拉。
 *
 * 用户保存过的名字可能根本不在清单里（自建网关、刚下线、清单接口没开）。
 * 那种值必须补成一个选项：否则重建下拉时 select.value 会落空，看起来就像
 * 「我明明选过，打开又变回默认了」。
 */
function fillModelSelect(models, selected, loaded = false) {
  if (!ui.hdModel) return;
  const options = [];
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = t('默认（由 CLI 决定）');
  options.push(auto);

  const saved = String(selected || '');
  const names = [...models];
  if (saved && !names.includes(saved)) names.push(saved);
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    // 清单读到了、但保存的值不在里面：这多半是换了 Harness 或换了网关留下的
    // 旧名字（比如把 dsh 的模型名填给了 codebuddy）。标出来，别让人以为它有效。
    if (name === saved && !models.includes(name)) {
      option.textContent = loaded
        ? t('{model}（当前值，不在清单里）', { model: name })
        : t('{model}（当前值）', { model: name });
    } else {
      option.textContent = name;
    }
    options.push(option);
  }

  const custom = document.createElement('option');
  custom.value = MODEL_CUSTOM;
  custom.textContent = t('自定义模型名…');
  options.push(custom);

  ui.hdModel.replaceChildren(...options);
  ui.hdModel.value = saved || '';
}

/** 用一份清单重建下拉，同时保住用户还没保存的选择。 */
function applyModelOptions(harness, models, loaded = false) {
  const want = currentModelValue() || String(harness?.model || '');
  fillModelSelect(models, want, loaded);
  syncModelManual();
}

/** 服务端给的是短码（timeout / no match / HTTP 500），这里翻成人话；
 *  认不出来的原样带出来——把没搞懂的原因也「概括」掉，等于什么都没说。 */
function modelFailText(reason) {
  const table = {
    timeout: t('调用超时'),
    'no match': t('命令输出里没有模型清单'),
    network: t('连不上这个接口地址'),
    'not json': t('接口返回的不是模型清单'),
    'empty list': t('清单是空的'),
  };
  const key = String(reason || '').trim();
  return key ? (table[key] || key) : t('未知原因');
}

/**
 * 把某个 Harness 当前可选的模型读回来。
 *
 * 读不到不是错误：手填始终可用，说明文字负责讲清为什么没读到，而不是弹一个
 * 「读取失败」把用户挡在门外。
 */
async function loadModelOptions(harness, options = {}) {
  const seq = ++state.modelSeq;
  if (!ui.hdModel || !harness) return;
  if (ui.hdModelRefresh) ui.hdModelRefresh.disabled = true;
  const base = ui.hdModelNote.dataset.base || '';
  const withBase = (extra) => {
    ui.hdModelNote.textContent = base ? `${base} ${extra}` : extra;
  };
  try {
    const query = options.refresh ? '?refresh=1' : '';
    const data = await api(`/api/harnesses/${encodeURIComponent(harness.id)}/models${query}`);
    // 这期间可能已经切到别的 Harness，回来的是上一个的清单，填进去就是错的。
    if (seq !== state.modelSeq || harness.id !== state.detailId) return;
    const models = Array.isArray(data?.models) ? data.models : [];
    applyModelOptions(harness, models, models.length > 0);
    // 读到了就什么都不用说：下拉里已经有清单。读不到才解释一句，
    // 否则超时、地址填错、命令没输出看起来一模一样。
    if (models.length) {
      // 上一次可能失败过；这次读到了就把旧原因清掉，别留一条已经过期的错。
      ui.hdModelNote.textContent = base;
    } else {
      // CLI 没装／版本太旧时没有 reason 可解释，别硬套成「未知原因」。
      withBase(data?.source === 'unavailable'
        ? t('（读不到模型清单）')
        : t('（读不到模型清单：{reason}）', { reason: modelFailText(data?.reason) }));
    }
  } catch {
    if (seq === state.modelSeq && harness.id === state.detailId) {
      applyModelOptions(harness, []);
      withBase(t('（读不到模型清单）'));
    }
  } finally {
    // 只恢复当前这个面板的按钮；给别的 Harness 恢复会把它的禁用态解开。
    if (seq === state.modelSeq && harness.id === state.detailId && ui.hdModelRefresh) {
      ui.hdModelRefresh.disabled = false;
    }
  }
}


// 高权限变量清单不在前端另抄一份：/api/state 把 runner.js 的
// HIGH_PRIVILEGE_ENV 原样发下来（state.highPrivilegeEnv）。两边各写一份
// 迟早会漂移——界面不警告了，服务端却还在放行，是最难发现的那种不一致。
// 这里只用于提示，真正的拦截在服务端：不显式写进某个 Harness 就不会生效。

/** 环境变量输入框：一行一个，去掉空行与注释式写法，去重（不区分大小写）。 */
function splitEnvNames(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const name = raw.trim();
    if (!name || name.startsWith('#')) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** 输入时就提示高权限变量：等到保存才说，用户已经以为自己填好了。 */
function syncEnvWarnings() {
  const names = splitEnvNames(ui.hdEnvPassthrough.value);
  const high = names.filter((name) => state.highPrivilegeEnv
    .some((item) => item.toUpperCase() === name.toUpperCase()));
  ui.hdEnvWarn.hidden = high.length === 0;
  ui.hdEnvWarn.textContent = high.length
    ? t('{names} 属于高权限变量：交给 Harness 等于让它以你的身份使用 SSH 密钥。确认这个 CLI 确实需要再保存。', { names: high.join('、') })
    : '';
}

function renderHarnessDetail() {
  const harness = harnessById(state.detailId);
  if (!harness) return;

  ui.hdTile.textContent = harness.monogram || String(harness.name || '?').slice(0, 2);
  ui.hdTitle.textContent = harness.name;
  ui.hdSub.textContent = harness.custom ? t('自定义') : t('内置预设');

  const available = harness.detected && harness.probeOk !== false;
  const statusText = !harness.detected ? t('未安装') : (harness.probeOk === false ? t('自检失败') : t('可用'));
  const location = harness.resolvedEntry
    ? statusRow(t('入口脚本'), harness.resolvedEntry)
    : statusRow(t('实际命令'), harness.resolvedCommand || harness.command);
  const rows = [
    statusRow(t('状态'), statusText, available ? 'ok' : 'warn'),
    statusRow(t('版本'), trimVersion(harness.version) || t('未检测到')),
    location,
  ];
  if (harness.installRoot) rows.push(statusRow(t('安装位置'), harness.installRoot));
  if (harness.missingHint) rows.push(statusRow(t('说明'), t(harness.missingHint)));
  // 「获取当前使用的模型名称」的落点：能确定就写出来，确定不了就明说
  // 由 Harness 自己决定，而不是含糊地显示成「默认模型」。
  rows.push(statusRow(
    t('当前模型'),
    modelLabel(harness),
    harness.model ? 'ok' : undefined,
  ));
  ui.hdStatus.replaceChildren(...rows);
  renderHarnessAuth(harness);

  ui.hdCommand.value = harness.commandTemplate || harness.command || '';
  ui.hdArgs.value = formatArgTemplate(harness.argTemplate || harness.args);
  ui.hdPromptMode.value = harness.promptTransport === 'stdin' ? 'stdin' : 'argv';
  ui.hdArgvWarn.hidden = ui.hdPromptMode.value !== 'argv';
  const passthrough = Array.isArray(harness.envPassthrough) ? harness.envPassthrough : [];
  ui.hdEnvPassthrough.value = passthrough.join('\n');
  ui.hdEnvBlocked.value = (Array.isArray(harness.envBlocked) ? harness.envBlocked : []).join('\n');
  syncEnvWarnings();
  ui.hdTimeout.value = String(Math.round(Number(harness.timeoutMs || 300_000) / 1000));

  // 模型：以前只在参数里出现 {model} 时才显示，导致 WorkBuddy / DSH 这类
  // 靠自身配置选模型的 Harness 里，用户根本找不到「当前用哪个模型」。
  // 现在恒常显示，能不能改由 modelApplies 决定。
  const modelApplies = harness.modelApplies !== false;
  ui.hdModel.disabled = !modelApplies;
  ui.hdModelRefresh.disabled = !modelApplies;
  // 只有在控件被禁用时才解释一句：一个禁用的下拉不说明原因，用户会以为坏了。
  const modelBaseNote = modelApplies ? '' : t('模型由它自己的设置决定');
  // 存在 dataset 里：候选清单是异步读回来的，回来时要能接着这段说明写，
  // 而不是把它整段顶掉。
  ui.hdModelNote.dataset.base = modelBaseNote;
  ui.hdModelNote.textContent = modelBaseNote;
  if (modelApplies) {
    // 先把「默认 + 已保存的值」摆出来，再去拉清单：拉清单可能要几百毫秒
    // （网关一次 HTTP）到几秒（codebuddy 的 help 要加载整包），
    // 这期间下拉不能是空的，否则用户以为这个 Harness 没有模型可选。
    fillModelSelect([], harness.model || '');
    syncModelManual();
    loadModelOptions(harness);
  } else {
    // 这个 Harness 的模型不归我们管，不发请求；同时作废上一个 Harness 的在途请求，
    // 否则它回来时会把别人的模型名填进这个禁用的下拉，还会把「重新读取」重新点亮。
    state.modelSeq += 1;
    fillModelSelect([], '');
    syncModelManual();
  }

  ui.hdBaseUrl.value = harness.baseUrl || '';
  ui.hdBaseUrlField.hidden = !harness.baseUrlEnv;
  // 说清这个地址是怎么进到 CLI 里的。用户不需要知道细节，但需要知道
  // 「填了会不会生效」——上一版就是因为只走环境变量而自建 provider 不读它。
  if (ui.hdBaseUrlNote) {
    if (harness.baseUrlVia === 'provider-overlay') {
      ui.hdBaseUrlNote.textContent = t('会写进它当前使用的 provider；换 provider 也照样生效。');
    } else if (harness.baseUrlVia === 'env') {
      ui.hdBaseUrlNote.textContent = t('通过环境变量 {name} 传给 CLI。', { name: harness.baseUrlEnv });
    } else {
      ui.hdBaseUrlNote.textContent = '';
    }
  }
  // 转译开关只在协议对得上时出现；其余情况连这个框都不用显示。
  ui.hdBridgeField.hidden = !harness.bridgeApplies;
  ui.hdBridgeMode.value = harness.bridgeMode || 'auto';
  // 只在勾了转译、但转译层没起来的时候说一句；正常状态不必解释。
  // 转译只在「CLI 发 Anthropic、目标只收 OpenAI」时才有意义。dsh 的地址是
  // 写进 provider 的，而自建 provider 多半本来就是 OpenAI 形状——这时勾上
  // 只是多一层。把话说到这里，避免再出现「以为必须勾」。
  // 把「为什么自动开/关」写出来：只给一个开关，用户没法判断它是不是对的。
  const reason = harness.bridgeReason || '';
  const mode = harness.bridgeMode || 'auto';
  let bridgeHint = '';
  if (mode === 'on') bridgeHint = t('已强制开启。');
  else if (mode === 'off') bridgeHint = t('已强制关闭。');
  else if (reason === 'mismatch') bridgeHint = t('自动开启：provider 发 Anthropic，端点只收 OpenAI。');
  else if (reason === 'matched') bridgeHint = t('自动关闭：两边协议一致。');
  else if (reason === 'mismatch_reverse') bridgeHint = t('自动开启：provider 发 OpenAI，端点只收 Anthropic（反向转译）。');
  else if (reason === 'unknown') bridgeHint = t('判断不出端点协议，默认关闭；确有必要再手动开启。');
  else if (reason === 'no_url') bridgeHint = t('先填接口地址，才能判断要不要转译。');
  if (harness.bridge && state.bridge && state.bridge.running === false) {
    bridgeHint = t('转译层没有启动，请求直接发出。');
  }
  ui.hdBridgeNote.textContent = bridgeHint;
  ui.hdNote.textContent = '';
  ui.hdRemove.hidden = !harness.custom;
  // 自定义 Harness 的配置本身就是原值，没有「覆盖层」可清。
  ui.hdReset.hidden = Boolean(harness.custom) || !harness.launchOverridden;
}

/** 凭据区：env 型给输入框，login 型给「打开登录终端」。 */
function renderHarnessAuth(harness) {
  const mode = harness.authMode || 'none';
  if (mode === 'none') {
    ui.hdAuthGroup.hidden = true;
    ui.hdAuthBody.replaceChildren();
    return;
  }

  ui.hdAuthGroup.hidden = false;

  if (mode === 'env') {
    const frag = document.createDocumentFragment();
    // 凭据库由别的应用管着时，把边界说清楚：这里的密钥仍会注入环境，
    // 但实测这个版本会先用库里那份。不要让用户以为「保存了就等于生效」。
    if (harness.authUsesStore) {
      frag.append(elem('p', 'field-note', t('这个 Harness 优先使用它自己的凭据库。这里的密钥会作为环境变量传入，但如果改了不生效，请改它的凭据库。')));
    }
    const keys = harness.needsKey || [];
    if (!keys.length) frag.append(elem('p', 'field-note', t('这个 Harness 没有声明需要的密钥名。')));
    for (const key of keys) {
      const configured = Boolean(state.secrets[key]);
      const row = elem('div', 'key-row');
      const head = elem('div', 'key-head');
      head.append(
        elem('span', 'key-name', key),
        elem('span', `key-state ${configured ? 'is-ok' : 'is-missing'}`, configured ? t('已配置') : t('未配置')),
      );

      const label = elem('label', 'field');
      label.append(elem('span', '', t('供 {name} 使用', { name: harness.name })));
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = configured ? t('已保存，留空则不修改') : t('粘贴密钥后点右侧保存');
      label.append(input);

      const actions = elem('div', 'key-actions');
      const save = elem('button', 'btn', configured ? t('更新') : t('保存'));
      save.type = 'button';
      save.addEventListener('click', () => {
        const value = input.value.trim();
        if (!value) {
          toast(t('先粘贴密钥再保存。'), 'error');
          return;
        }
        saveSecret(key, value, save)
          .then(() => renderHarnessDetail())
          .catch((error) => toast(errText(error), 'error'));
      });
      // 这里的 Enter 属于「保存这个密钥」，别让它冒泡去触发整页的保存。
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        save.click();
      });
      if (configured) {
        const clear = elem('button', 'btn btn-quiet', t('清除'));
        clear.type = 'button';
        clear.addEventListener('click', () => {
          saveSecret(key, '', clear)
            .then(() => renderHarnessDetail())
            .catch((error) => toast(errText(error), 'error'));
        });
        actions.append(clear);
      }
      actions.append(save);
      row.append(head, label, actions);
      frag.append(row);
    }
    ui.hdAuthBody.replaceChildren(frag);
    return;
  }

  // login：状态只能给出「有没有找到本地记录」，真正的授权要在终端里完成。
  const box = elem('div', 'login-box');
  const tone = harness.authStatus === 'ready' ? 'ok' : 'warn';
  box.append(elem(
    'p',
    `login-state is-${tone}`,
    harness.authStatus === 'ready'
      ? t('已检测到本地登录记录')
      : t('未检测到登录记录，可能需要先登录一次'),
  ));

  const actions = elem('div', 'foot-actions');
  const button = elem('button', 'btn btn-primary', t('打开登录终端'));
  button.type = 'button';
  button.disabled = !harness.loginAvailable;
  if (!harness.loginAvailable) button.title = t('先让 icolink 检测到这个 Harness 的安装位置');
  button.addEventListener('click', () => openLogin(harness.id, button));
  actions.append(button);
  box.append(actions);
  ui.hdAuthBody.replaceChildren(box);
}

async function openLogin(id, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = t('正在打开…');
  try {
    await api(`/api/harnesses/${encodeURIComponent(id)}/login`, { method: 'POST' });
    toast(t('已打开登录终端。完成授权后回来点「重新检测」。'), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errText(error);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function saveHarnessDetail() {
  const harness = harnessById(state.detailId);
  if (!harness) return;
  const command = ui.hdCommand.value.trim();
  if (!command) {
    ui.hdNote.textContent = t('启动命令不能为空。');
    return;
  }
  // 服务端会丢掉带引号的参数（cmd 命令行里没法安全转义）。
  // 与其静默丢失，不如当场说清楚是哪一行。
  const suspicious = ui.hdArgs.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && line !== '""' && line.includes('"'));
  if (suspicious) {
    ui.hdNote.textContent = t('参数里不能带双引号；要传空参数就单独写一行 "" 。问题行：{line}', { line: suspicious });
    return;
  }
  const args = parseArgTemplate(ui.hdArgs.value);
  const body = {
    command,
    args: args.length ? args : ['{prompt}'],
    promptTransport: ui.hdPromptMode.value === 'stdin' ? 'stdin' : 'argv',
    // 空数组表示「这个 Harness 不额外透传任何变量」，服务端会清掉这条授权。
    envPassthrough: splitEnvNames(ui.hdEnvPassthrough.value),
    envBlocked: splitEnvNames(ui.hdEnvBlocked.value),
    timeoutMs: clampInt(ui.hdTimeout.value, 10, 3600, 300) * 1000,
  };
  // 字段不可编辑时不提交：提交空串会顺手删掉一份以前存过的值，
  // 而用户并没有做这个决定（何况那个值现在也影响不到任何请求）。
  if (!ui.hdModel.disabled) body.model = currentModelValue();
  // 隐藏时不提交，否则「这个 Harness 没有地址开关」会被当成「清空已有的地址」。
  if (!ui.hdBaseUrlField.hidden) body.baseUrl = ui.hdBaseUrl.value.trim();
  // 同理：没有这个开关的 Harness 不该收到一个它用不上的字段。
  if (!ui.hdBridgeField.hidden) body.bridgeMode = ui.hdBridgeMode.value;

  ui.hdSave.disabled = true;
  ui.hdNote.textContent = '';
  try {
    await api(`/api/harnesses/${encodeURIComponent(harness.id)}`, { method: 'PATCH', body });
    await refreshState();
    renderHarnesses();
    renderHarnessDetail();
    refreshComposer();
    ui.hdNote.textContent = t('已保存。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errText(error);
  } finally {
    ui.hdSave.disabled = false;
  }
}

/* ── 能力自检（O-203 / O-204） ─────────────────────────────
 *
 * 这一块不参与任何调度决策，只负责把「这个 CLI 到底能做什么」摆到用户面前。
 * 三种状态必须写成三种话：本机验过、预设声明、还没验。混成一句「支持」，
 * 就等于把声明冒充成事实。
 */

function capabilityBadge(item) {
  if (item.source === 'probe') return t('已确认');
  if (item.source === 'declared') return item.value === false ? t('声明不支持') : t('声明支持');
  return t('未验证');
}

function renderCapabilities(profile, meta = {}) {
  if (!ui.hdCaps) return;
  const entries = profile && profile.entries ? Object.entries(profile.entries) : [];
  if (!entries.length) {
    ui.hdCaps.replaceChildren();
    ui.hdCapsNote.textContent = '';
    return;
  }

  const rows = entries.map(([, item]) => {
    const row = document.createElement('div');
    row.className = 'status-row cap-row';
    const key = document.createElement('span');
    key.className = 'status-key';
    key.textContent = t(item.label || '');
    const val = document.createElement('span');
    val.className = 'status-val cap-val';
    val.dataset.source = item.source;
    val.textContent = capabilityBadge(item);
    // 证据放 title：不占版面，但想知道「凭什么说支持」时鼠标一停就能看见。
    if (item.evidence) val.title = item.evidence;
    row.append(key, val);
    return row;
  });
  ui.hdCaps.replaceChildren(...rows);

  const summary = profile.summary || {};
  const bits = [];
  if (profile.source === 'probe') {
    bits.push(t('本机确认 {ok}/{total} 项', { ok: summary.confirmed || 0, total: summary.total || 0 }));
  } else {
    bits.push(t('尚未检测：以下为预设声明，{n} 项未知', { n: summary.unknown || 0 }));
  }
  if (meta.stale) bits.push(t('CLI 版本已变化，建议重新检测'));
  if (meta.at) bits.push(t('{time}检测', { time: relativeTime(meta.at) }));
  if (meta.error) bits.push(t(meta.error));
  ui.hdCapsNote.textContent = bits.join(' · ');
}

async function loadCapabilities(harness, { refresh = false } = {}) {
  if (!harness || !ui.hdCaps) return;
  const seq = ++state.capsSeq;
  ui.hdCapsProbe.disabled = true;
  // 首次打开且没有缓存时，GET 也会真去读一次 help（1～3 秒）。列表空着等
  // 两秒会让人以为这个功能坏了，所以只要是空列表就先写一句在做什么。
  if (refresh || !ui.hdCaps.childElementCount) {
    ui.hdCapsNote.textContent = t('正在读取帮助信息…');
  }
  try {
    const data = await api(`/api/harnesses/${encodeURIComponent(harness.id)}/capabilities`, {
      method: refresh ? 'POST' : 'GET',
    });
    // 期间可能已经切到别的 Harness：回来的是上一个 CLI 的能力，写进去就是错的。
    if (seq !== state.capsSeq || harness.id !== state.detailId) return;
    renderCapabilities(data.capabilities, {
      at: data.capabilities?.at || '',
      error: data.error || '',
    });
  } catch (error) {
    if (seq !== state.capsSeq || harness.id !== state.detailId) return;
    if (error.code !== 'unauthorized') {
      ui.hdCapsNote.textContent = t('能力检测失败：{reason}', { reason: errText(error) });
    }
  } finally {
    if (seq === state.capsSeq) ui.hdCapsProbe.disabled = false;
  }
}

async function recheckHarness() {
  ui.hdRecheck.disabled = true;
  ui.hdNote.textContent = '';
  try {
    const data = await api('/api/detect', { method: 'POST' });
    state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
    pruneSelection();
    renderHarnesses();
    renderHarnessDetail();
    refreshComposer();
    ui.hdNote.textContent = t('已重新检测。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errText(error);
  } finally {
    ui.hdRecheck.disabled = false;
  }
}

/** 清掉命令与参数的覆盖，回到预设原值；勾选、超时、模型名都不动。 */
async function resetHarnessDetail() {
  const harness = harnessById(state.detailId);
  if (!harness || harness.custom) return;
  ui.hdReset.disabled = true;
  ui.hdNote.textContent = '';
  try {
    await api(`/api/harnesses/${encodeURIComponent(harness.id)}`, {
      method: 'PATCH',
      // null 表示删掉这条覆盖项，而不是把值写成空。
      body: { command: null, args: null },
    });
    await refreshState();
    renderHarnesses();
    renderHarnessDetail();
    refreshComposer();
    ui.hdNote.textContent = t('已恢复预设的命令与参数。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errText(error);
  } finally {
    ui.hdReset.disabled = false;
  }
}

async function removeHarnessFromDetail() {
  const harness = harnessById(state.detailId);
  if (!harness || !harness.custom) return;
  ui.hdRemove.disabled = true;
  try {
    await api(`/api/harnesses/${encodeURIComponent(harness.id)}`, { method: 'DELETE' });
    state.selected.delete(harness.id);
    closeHarness();
    await refreshState();
    renderHarnesses();
    refreshComposer();
    toast(t('已移除「{name}」', { name: harness.name }), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errText(error);
  } finally {
    ui.hdRemove.disabled = false;
  }
}

/* ── 输入区 ─────────────────────────────────────────────── */

function autosizePrompt() {
  const lines = ui.prompt.value.split('\n');
  let rows = 0;
  for (const line of lines) rows += Math.max(1, Math.ceil(line.length / 68));
  ui.prompt.rows = Math.min(8, Math.max(3, rows));
}

const VIEW_KEY = 'icolink.view';
const VIEW_NAMES = ['sessions', 'workflows', 'triggers'];
let workflowEditor = null;
let triggersView = null;
// 当前视图与「正在切换」：离开守卫要问一次，期间不能重复弹窗。
let currentView = '';
let switchingView = false;

/** 当前视图的「未保存守卫」。没有守卫或没有改动就返回 null。 */
function dirtyGuard() {
  if (currentView === 'workflows') return workflowEditor;
  if (currentView === 'triggers') return triggersView;
  return null;
}

/**
 * 切换目的地。
 *
 * 三个区域互斥：同一时刻只有一个视图、一份侧栏正文。选中态写在
 * `aria-current="page"`（读屏能报「当前页面」），键盘 ⌘1/2/3 直达。
 */
async function setView(name) {
  const next = VIEW_NAMES.includes(name) ? name : 'sessions';
  if (switchingView || next === currentView) return;
  const guard = dirtyGuard();
  if (guard?.isDirty?.()) {
    const choice = await askUnsaved({
      title: t('有未保存的修改'),
      message: guard.describeDirty?.() || t('离开后这些修改会丢失。'),
      saveLabel: t('保存并离开'),
    });
    if (choice === 'cancel') return;
    if (choice === 'save') {
      const saved = await guard.saveNow?.();
      if (!saved) return; // 保存失败：留在原视图，草稿与错误提示都还在
    } else {
      await guard.discard?.();
    }
  }
  switchingView = true;
  try {
    // 真正离开工作流时再收手势与轮询：取消切换不能把编辑器停掉。
    if (currentView === 'workflows' && next !== 'workflows') workflowEditor?.suspend?.();
    currentView = next;
    document.body.dataset.view = next;
    if (ui.stage) ui.stage.hidden = next !== 'sessions';
    if (ui.viewWorkflows) ui.viewWorkflows.hidden = next !== 'workflows';
    if (ui.viewTriggers) ui.viewTriggers.hidden = next !== 'triggers';
    if (ui.sideSessions) ui.sideSessions.hidden = next !== 'sessions';
    if (ui.sideWorkflows) ui.sideWorkflows.hidden = next !== 'workflows';
    if (ui.sideTriggers) ui.sideTriggers.hidden = next !== 'triggers';
    const buttons = {
      sessions: ui.navSessions, workflows: ui.navWorkflows, triggers: ui.navTriggers,
    };
    for (const [key, button] of Object.entries(buttons)) {
      if (!button) continue;
      if (key === next) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    prefs.set(VIEW_KEY, next);
    if (next === 'workflows') workflowEditor?.open();
    if (next === 'triggers') triggersView?.open();
    // 离开触发器视图就停掉 15 秒轮询：视图隐藏时虽然不发请求，但定时器
    // 一直挂着，回来再开一路，久了会叠出多个。
    else triggersView?.stop();
    if (next === 'sessions') refreshComposer();
  } finally {
    switchingView = false;
  }
}

/** 侧栏「会话」上的待恢复计数：别的视图里也能看见有事等着。 */
function renderRecoveryBadge() {
  const count = (state.recoveryEntries || []).length;
  if (ui.navRecoveryBadge) {
    ui.navRecoveryBadge.hidden = count === 0;
    ui.navRecoveryBadge.textContent = String(count);
  }
  ui.navSessions?.classList.toggle('is-alert', count > 0);
}

function bindEvents() {
  ui.runSubtitle.setAttribute('aria-live', 'polite');
  ui.runSubtitle.setAttribute('aria-atomic', 'true');

  ui.sendBtn.addEventListener('click', () => send());
  ui.stopBtn.addEventListener('click', () => cancelRun());
  // 工作流编辑器（A-404）：懒加载在第一次打开时才拉模板与 Harness，
  // 不打开的人不会为它多付一次请求。
  // 工作流编辑器（A-404）：现在是主区里的视图，不再是弹窗。
  workflowEditor = createWorkflowEditor({
    request: api,
    notify: toast,
    onClose: () => setView('sessions'),
  });
  triggersView = createTriggersView({ request: api, notify: toast });
  ui.navSessions?.addEventListener('click', () => setView('sessions'));
  ui.navWorkflows?.addEventListener('click', () => setView('workflows'));
  ui.navTriggers?.addEventListener('click', () => setView('triggers'));
  for (const button of ui.runViews?.querySelectorAll('[data-run-view]') || []) {
    button.addEventListener('click', () => setRunView(button.dataset.runView));
  }
  ui.runTimelineMore?.addEventListener('click', () => {
    loadOlderEvents().catch((error) => toast(errText(error), 'error'));
  });
  ui.qualityBtn?.addEventListener('click', () => openQuality());
  ui.artifactsBtn?.addEventListener('click', () => {
    openArtifacts().catch((error) => toast(errText(error), 'error'));
  });
  ui.artifactsDone?.addEventListener('click', () => hideSheet(ui.artifactsDialog));
  ui.closeArtifacts?.addEventListener('click', () => hideSheet(ui.artifactsDialog));
  // 输入材料（A-408）
  ui.materialsBtn?.addEventListener('click', () => openMaterials());
  ui.materialsDone?.addEventListener('click', () => {
    // 预览用的是 createObjectURL 的 blob：关窗不释放就留到下次打开或整页刷新。
    clearMaterialPreview();
    hideSheet(ui.materialsDialog);
  });
  ui.closeMaterials?.addEventListener('click', () => {
    clearMaterialPreview();
    hideSheet(ui.materialsDialog);
  });
  // 预览分页（P-306）：上一段按 offset-limit 回退，下一段用服务端给的
  // nextOffset。不在前端自己算位置——一页多少字符由服务端决定。
  ui.artifactDone?.addEventListener('click', () => hideSheet(ui.artifactDialog));
  ui.closeArtifact?.addEventListener('click', () => hideSheet(ui.artifactDialog));
  ui.artifactPrev?.addEventListener('click', () => {
    const data = state.preview?.data;
    if (data) loadArtifactPage(Math.max(0, data.offset - data.limit)).catch(() => {});
  });
  ui.artifactNext?.addEventListener('click', () => {
    const data = state.preview?.data;
    if (data?.nextOffset != null) loadArtifactPage(data.nextOffset).catch(() => {});
  });
  ui.artifactDownload?.addEventListener('click', () => { downloadArtifact().catch(() => {}); });

  /* 项目（P-309） */
  ui.projectSelect?.addEventListener('change', () => applyProjectSelection(ui.projectSelect.value));
  ui.projectNew?.addEventListener('click', () => openProjectDialog(''));
  ui.projectEdit?.addEventListener('click', () => openProjectDialog(state.projectId));
  ui.projectSave?.addEventListener('click', () => { saveProject().catch(() => {}); });
  ui.projectCancel?.addEventListener('click', () => hideSheet(ui.projectDialog));
  ui.shareCreate?.addEventListener('click', () => createShare());
  ui.sharePreview?.addEventListener('click', () => { previewShare().catch(() => {}); });
  // 共享路径选择器：只读浏览 + 多选，结果写回文本框。
  ui.shareBrowse?.addEventListener('click', () => { openSharePicker().catch(() => {}); });
  ui.sharePickerClose?.addEventListener('click', resetSharePicker);
  ui.sharePickerUp?.addEventListener('click', () => {
    if (state.sharePicker?.parent != null) {
      loadShareDir(state.sharePicker.parent).catch(() => {});
    }
  });
  ui.sharePickerAddDir?.addEventListener('click', () => addSharePath(state.sharePicker?.path || ''));
  ui.sharePickerAddFiles?.addEventListener('click', () => {
    for (const path of [...(state.sharePicker?.picked || [])]) addSharePath(path);
  });
  ui.shareAllow?.addEventListener('change', () => {
    if (ui.shareCreate) ui.shareCreate.disabled = ui.shareAllow.checked !== true;
  });
  // 未保存修改（UI-01）：三选一的按钮与 Esc 统一在 unsaved.js 里绑一次。
  bindUnsavedDialog();
  // 危险操作确认（UI-01）：同一套 dialog 与按钮顺序。
  bindConfirmDialog();
  ui.closeProject?.addEventListener('click', () => hideSheet(ui.projectDialog));
  ui.projectArchive?.addEventListener('click', () => { toggleProjectArchive().catch(() => {}); });
  ui.projectExport?.addEventListener('click', () => {
    const project = state.projects.find((item) => item.id === state.projectDraft);
    if (!project) return;
    hideSheet(ui.projectDialog);
    openExportDialog({ kind: 'project', id: project.id, name: project.name });
  });

  /* 共享工作空间（P-308） */
  ui.workspaceBtn?.addEventListener('click', () => {
    openWorkspaceView().catch((error) => toast(errText(error), 'error'));
  });
  ui.wsRefresh?.addEventListener('click', () => { loadWorkspace().catch(() => {}); });
  ui.wsFreeze?.addEventListener('click', () => { freezeWorkspace().catch(() => {}); });
  ui.wsDone?.addEventListener('click', () => hideSheet(ui.sharedWsDialog));
  ui.closeWorkspace?.addEventListener('click', () => hideSheet(ui.sharedWsDialog));

  /* 导出（P-307） */
  ui.exportBtn?.addEventListener('click', () => {
    const run = state.run;
    if (!run) return;
    openExportDialog({ kind: 'run', id: run.id });
  });
  ui.exportGo?.addEventListener('click', () => { doExport().catch(() => {}); });
  ui.exportCancel?.addEventListener('click', () => hideSheet(ui.exportDialog));
  ui.closeExport?.addEventListener('click', () => hideSheet(ui.exportDialog));

  /* 统计（P-310） */
  ui.statsBtn?.addEventListener('click', () => { openStats().catch(() => {}); });
  ui.statsDays?.addEventListener('change', () => { loadStats().catch(() => {}); });
  ui.statsDone?.addEventListener('click', () => hideSheet(ui.statsDialog));
  ui.closeStats?.addEventListener('click', () => hideSheet(ui.statsDialog));
  /* 审计（A-410）：页签与筛选共用一套加载 */
  ui.tabStats?.addEventListener('click', () => setSheetTab('stats'));
  ui.tabAudit?.addEventListener('click', () => setSheetTab('audit'));
  ui.auditDays?.addEventListener('change', () => { loadAudit({ reset: true }).catch(() => {}); });
  ui.auditType?.addEventListener('change', () => { loadAudit({ reset: true }).catch(() => {}); });
  ui.auditMore?.addEventListener('click', () => { loadAudit().catch(() => {}); });
  ui.auditExport?.addEventListener('click', () => { exportAudit().catch(() => {}); });
  // 关键词按回车或失焦再查：每敲一个字都请求一次，扫描成本不值。
  ui.auditQ?.addEventListener('change', () => { loadAudit({ reset: true }).catch(() => {}); });
  ui.resumeBtn?.addEventListener('click', () => { openResume().catch(() => {}); });
  ui.resumeGo?.addEventListener('click', () => { doResume().catch(() => {}); });
  ui.resumeCancel?.addEventListener('click', () => hideSheet(ui.resumeDialog));
  ui.closeResume?.addEventListener('click', () => hideSheet(ui.resumeDialog));
  ui.branchBtn?.addEventListener('click', () => openBranch());
  ui.recoveryApply?.addEventListener('click', () => applyRecovery());
  ui.recoveryDrop?.addEventListener('click', () => dropRecovery());
  ui.saveTemplateBtn?.addEventListener('click', () => {
    if (!state.run) return;
    // 默认名字取指令的第一行：用户十有八九会改，但空白输入框更糟。
    const suggestion = String(state.run.prompt || '').trim().split('\n')[0].slice(0, 28);
    ui.saveTemplateName.value = suggestion || t('运行 {id} 的流程', { id: state.run.id });
    ui.saveTemplateDialog.returnValue = '';
    ui.saveTemplateDialog.showModal();
    ui.saveTemplateName.focus();
    ui.saveTemplateName.select();
  });
  ui.saveTemplateDialog?.addEventListener('close', async () => {
    if (ui.saveTemplateDialog.returnValue !== 'ok' || !state.run) return;
    const name = String(ui.saveTemplateName.value || '').trim();
    if (!name) {
      toast(t('模板需要一个名字'), 'error');
      return;
    }
    try {
      const data = await api(`/api/runs/${state.run.id}/workflow`, { method: 'POST', body: { name } });
      toast(t('已保存为模板「{name}」，可在顶部「工作流」里打开。', { name: data.workflow.name }));
    } catch (error) {
      toast(errText(error), 'error');
    }
  });
  ui.branchGo?.addEventListener('click', () => { doBranch().catch(() => {}); });
  ui.branchCancel?.addEventListener('click', () => hideSheet(ui.branchDialog));
  ui.closeBranch?.addEventListener('click', () => hideSheet(ui.branchDialog));
  ui.closeQuality?.addEventListener('click', () => ui.qualityDialog.close());
  ui.qualityDone?.addEventListener('click', () => ui.qualityDialog.close());
  ui.boardBtn.addEventListener('click', () => { openBoard().catch(() => {}); });
  ui.closeBoard.addEventListener('click', closeBoard);
  ui.boardDone.addEventListener('click', closeBoard);
  ui.boardDialog.addEventListener('close', () => {
    state.boardOpen = false;
    stopBoardRefresh();
  });
  ui.copyBoard.addEventListener('click', () => {
    const text = ui.boardBody.textContent.trim();
    if (text) copyText(text, ui.copyBoard);
  });
  ui.newBtn.addEventListener('click', () => {
    resetStage();
    refreshComposer();
    ui.prompt.focus();
  });

  ui.prompt.addEventListener('input', () => {
    autosizePrompt();
    refreshComposer();
  });
  ui.prompt.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      ui.prompt.blur();
      return;
    }
    if (event.key !== 'Enter') return;
    // 输入法选词时的回车属于 IME，不是发送。composition 期间 key 仍然是 Enter，
    // 不拦掉的话中文用户第一个候选词就会被发出去。keyCode 229 是老 Chromium 的兜底。
    if (event.isComposing || event.keyCode === 229) return;
    // Shift+Enter 交给默认行为，也就是换行。
    if (event.shiftKey) return;
    // Ctrl/Cmd+Enter 保留给全局快捷键统一处理，这里放行以免发两次。
    if (event.metaKey || event.ctrlKey) return;
    // Alt+Enter 不抢，留给「插入换行」的肌肉记忆。
    if (event.altKey) return;
    event.preventDefault();
    send();
  });

  ui.roundsInput.addEventListener('change', () => {
    state.rounds = clampInt(ui.roundsInput.value, 1, 12, 4);
    ui.roundsInput.value = String(state.rounds);
    refreshComposer();
  });

  ui.synthToggle.addEventListener('change', () => {
    state.synthesize = ui.synthToggle.checked;
    refreshComposer();
  });

  ui.synthBy.addEventListener('change', () => {
    state.synthesizerId = ui.synthBy.value;
  });

  // 完全访问不再写设置：这里只记录「本次」的意图，发送前还会再确认一次。
  // 不发请求、不重新探测，也就不会出现「勾一下就把全局权限打开了」。
  ui.fullAccessToggle.addEventListener('change', () => {
    state.fullAccess = ui.fullAccessToggle.checked;
  });

  ui.cwdBtn.addEventListener('click', openWorkspace);
  ui.openSettings.addEventListener('click', openSettings);

  /* 快速开始（UI-06）：入口卡片 + 四步向导；关闭向导不标记完成，卡片仍在。 */
  ui.onboardStart?.addEventListener('click', openOnboarding);
  ui.onboardReopen?.addEventListener('click', () => {
    hideSheet(ui.settingsDialog);
    openOnboarding();
  });
  ui.onboardDismiss?.addEventListener('click', () => {
    markOnboarded();
    toast(t('之后可以在设置 → 关于里重新打开快速开始。'));
  });
  ui.onboardClose?.addEventListener('click', closeOnboarding);
  ui.onboardSkip?.addEventListener('click', skipOnboarding);
  ui.onboardPrev?.addEventListener('click', () => {
    onboardState.step = Math.max(1, onboardState.step - 1);
    renderOnboardStep();
  });
  ui.onboardNext?.addEventListener('click', () => {
    onboardState.step = Math.min(4, onboardState.step + 1);
    renderOnboardStep();
  });
  ui.onboardFinish?.addEventListener('click', () => {
    finishOnboarding().catch((error) => toast(errText(error), 'error'));
  });
  ui.onboardDefaultCwd?.addEventListener('click', () => {
    const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
    ui.onboardCwd.value = roots[0] || state.cwd || '';
    ui.onboardCwdNote.textContent = t('已填入默认目录；不存在会退回白名单里的第一项。');
  });
  for (const radio of ui.onboardSandbox?.querySelectorAll('input[name="onboard-sandbox"]') || []) {
    radio.addEventListener('change', () => {
      onboardState.sandboxMode = radio.value;
      renderOnboardSandbox();
    });
  }
  ui.onboardRedetect?.addEventListener('click', async () => {
    ui.onboardRedetect.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST' });
      state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
      pruneSelection();
      renderHarnesses();
      refreshComposer();
      renderOnboardHarnesses();
    } catch (error) {
      ui.onboardHarnessNote.textContent = errText(error);
    } finally {
      ui.onboardRedetect.disabled = false;
    }
  });

  /* 帮助（UI-06）：工具栏问号 + F1/?；两个按钮分别回到快速开始与设置。 */
  ui.openHelp?.addEventListener('click', openHelp);
  ui.helpClose?.addEventListener('click', closeHelp);
  ui.helpOnboard?.addEventListener('click', () => {
    closeHelp();
    openOnboarding();
  });
  ui.helpSettings?.addEventListener('click', () => {
    closeHelp();
    openSettings();
  });

  ui.setAdvanced?.addEventListener('change', () => {
    prefs.set(SETTINGS_ADVANCED_KEY, ui.setAdvanced.checked ? '1' : '0');
    applySettingsFilter(ui.setSearch?.value || '');
  });
  ui.setSearch?.addEventListener('input', () => applySettingsFilter(ui.setSearch.value));
  ui.setSearch?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applySettingsFilter(ui.setSearch.value, { scroll: true });
  });
  // 运行概况（UI-04）：跳到任务视图，并把第一个失败/待人工的行滚到眼前。
  ui.roTasks?.addEventListener('click', () => {
    setRunView('tasks');
    window.requestAnimationFrame(() => {
      const target = ui.runTasks?.querySelector(
        '.run-task[data-state="FAILED"], .run-task[data-state="TIMED_OUT"], .run-task.is-needs-human',
      );
      target?.scrollIntoView({ block: 'center' });
      target?.focus?.();
    });
  });
  ui.roArtifacts?.addEventListener('click', () => { openArtifacts().catch(() => {}); });
  ui.checkUpdate.addEventListener('click', () => checkUpdates());
  ui.applyUpdate.addEventListener('click', () => applyUpdateNow());

  ui.harnessMore.addEventListener('click', () => {
    state.showMissing = !state.showMissing;
    renderHarnesses();
    refreshComposer();
  });

  // 这个按钮现在是「折叠/展开」的切换开关：宽屏折叠后侧栏收成窄条，
  // 把手还是它自己，只能靠它展开回来。窄屏下另有一个工具栏按钮兜底。
  ui.hideSidebar.addEventListener('click', () => toggleSidebar());
  ui.showSidebar.addEventListener('click', () => toggleSidebar(false));
  ui.scrim.addEventListener('click', () => toggleSidebar(true));

  ui.refreshHarness.addEventListener('click', async () => {
    ui.refreshHarness.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST' });
      state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
      pruneSelection();
      renderHarnesses();
      refreshComposer();
      toast(t('已重新探测本机 Harness。'));
    } catch (error) {
      if (error.code !== 'unauthorized') toast(errText(error), 'error');
    } finally {
      ui.refreshHarness.disabled = false;
    }
  });

  ui.addHarness.addEventListener('click', openAdd);

  ui.hdSave.addEventListener('click', () => saveHarnessDetail());
  ui.hdRecheck.addEventListener('click', () => recheckHarness());
  // argv 的风险提示跟着选择走；高权限变量的提示跟着输入走。
  ui.hdPromptMode.addEventListener('change', () => {
    ui.hdArgvWarn.hidden = ui.hdPromptMode.value !== 'argv';
  });
  ui.hdEnvPassthrough.addEventListener('input', syncEnvWarnings);
  // 候选清单有 10 分钟缓存，装完新模型后要能手动催一次。
  // 它在带按钮的字段里，不拦默认行为的话点击会连带触发别的默认动作。
  ui.hdModelRefresh?.addEventListener('click', (event) => {
    event.preventDefault();
    const harness = harnessById(state.detailId);
    if (harness) loadModelOptions(harness, { refresh: true });
  });
  // 能力自检：用户点一次才重新读 --help。它在对话框里，同样要拦住默认提交，
  // 否则点一下会顺手把整个详情表单提交出去。
  // 运行时自检（O-204）：会真的起一次模型调用，必须由用户点。
  ui.hdSelfCheck?.addEventListener('click', async (event) => {
    event.preventDefault();
    const harness = harnessById(state.detailId);
    if (!harness) return;
    ui.hdSelfCheck.disabled = true;
    ui.hdCapsNote.textContent = t('正在运行自检（会真实调用一次模型）…');
    ui.hdCapsNote.classList.remove('is-error', 'is-ok');
    try {
      const data = await api(`/api/harnesses/${encodeURIComponent(harness.id)}/self-check`, {
        method: 'POST',
        body: {},
      });
      ui.hdCapsNote.textContent = data.note || t('自检完成');
      ui.hdCapsNote.classList.add(data.runtime?.status === 'verified' ? 'is-ok' : 'is-error');
      await refreshState();
      renderHarnessDetail();
    } catch (error) {
      ui.hdCapsNote.textContent = errText(error);
      ui.hdCapsNote.classList.add('is-error');
    } finally {
      ui.hdSelfCheck.disabled = false;
    }
  });
  ui.hdCapsProbe?.addEventListener('click', (event) => {
    event.preventDefault();
    const harness = harnessById(state.detailId);
    if (harness) loadCapabilities(harness, { refresh: true });
  });
  ui.hdModel?.addEventListener('change', () => {
    // 手动输入框只在「自定义模型名」时出现，且一出现就把焦点送进去：
    // 用户点这一项本来就是要打字，再让他点一次输入框是多余的。
    syncModelManual(true);
  });
  // 高级选项展开后，内容在折叠线以下，用户点了却「什么都没变」。
  // 滚到可见处：它是这个折叠唯一的意义。
  ui.hdAdv?.addEventListener('toggle', () => {
    if (ui.hdAdv.open) ui.hdAdv.scrollIntoView({ block: 'nearest' });
  });
  bindAttachments();
  ui.hdReset.addEventListener('click', () => resetHarnessDetail());
  ui.hdRemove.addEventListener('click', () => removeHarnessFromDetail());
  ui.harnessDialog.addEventListener('close', () => {
    state.detailId = null;
  });
  ui.addDialog.addEventListener('close', () => setAddNote('', false));
  ui.wsSave.addEventListener('click', () => saveWorkspace());
  ui.addCancel.addEventListener('click', closeAdd);
  ui.addSubmit.addEventListener('click', () => addCustomHarness());

  // 右上角的 X 必须是 type=button：表单里默认 type=submit，
  // 按 Enter 会先命中它，结果是「什么都没存就关掉」。
  for (const dialog of [ui.settingsDialog, ui.harnessDialog, ui.addDialog, ui.workspaceDialog]) {
    dialog.querySelector('.icon-btn[data-close]')?.addEventListener('click', () => {
      if (dialog === ui.harnessDialog) closeHarness();
      else if (dialog === ui.addDialog) closeAdd();
      else if (dialog === ui.workspaceDialog) closeWorkspace();
      else dialog.close();
    });
  }

  // 表单里已经没有 submit 按钮了，Enter 的默认提交要么无效要么行为不确定，
  // 统一按「保存这一屏」处理，和点按钮完全一致。
  const routeEnter = (form, run) => {
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      run();
    });
  };
  routeEnter(ui.harnessForm, () => saveHarnessDetail());
  routeEnter(ui.addForm, () => addCustomHarness());
  routeEnter(ui.workspaceForm, () => saveWorkspace());
  routeEnter(ui.settingsForm, () => saveSettings());

  ui.synthesis.addEventListener('toggle', () => {
    if (!ui.synthesis.open) state.synthTouched = true;
  });
  ui.copySynth.addEventListener('click', () => copyText(ui.synthBody.textContent, ui.copySynth));

  ui.saveSettings.addEventListener('click', () => saveSettings());
  // 模式改了要立刻更新能力说明：选「强制」之前就该看到本机做不到。
  ui.setSandboxMode?.addEventListener('change', renderSandboxCapability);
  // 联网开关同样影响「实际生效」那句话，改了要立刻重算说明。
  ui.setSandboxNetwork?.addEventListener('change', renderSandboxCapability);
  ui.mcpClientSave?.addEventListener('click', () => saveMcpClient());
  // 权限范围选择器（UI-05）：三个输入框共用一套可搜索的勾选列表。
  ui.mcpClientHarnessesPick?.addEventListener('click', () => openScopePicker('harnesses'));
  ui.mcpClientProjectsPick?.addEventListener('click', () => openScopePicker('projects'));
  ui.mcpClientModesPick?.addEventListener('click', () => openScopePicker('modes'));
  ui.scopePickerSearch?.addEventListener('input', renderScopePicker);
  ui.scopePickerAll?.addEventListener('change', () => {
    scopePickerState.wildcard = ui.scopePickerAll.checked;
    renderScopePicker();
  });
  ui.scopePickerClear?.addEventListener('click', () => {
    scopePickerState.wildcard = false;
    scopePickerState.selected.clear();
    if (ui.scopePickerAll) ui.scopePickerAll.checked = false;
    renderScopePicker();
  });
  ui.scopePickerApply?.addEventListener('click', applyScopePicker);
  ui.scopePickerCancel?.addEventListener('click', closeScopePicker);
  ui.scopePickerClose?.addEventListener('click', closeScopePicker);
  ui.mcpClientReset?.addEventListener('click', () => resetMcpClientForm());
  // 旧版全局透传只是一条历史记录，不再生效。清掉它需要一次明确的动作，
  // 免得下次启动又看到同一条提示。
  ui.clearLegacyEnv.addEventListener('click', async () => {
    ui.clearLegacyEnv.disabled = true;
    try {
      const data = await api('/api/settings', { method: 'PATCH', body: { legacyEnvPassthrough: [] } });
      state.settings = data.settings;
      // 对话框已经开着，不能再 showModal 一次（会抛 InvalidStateError）。
      ui.legacyEnvRow.hidden = true;
      ui.legacyEnvNote.textContent = '';
      toast(t('已清除旧版透传记录。'));
    } catch (error) {
      if (error.code !== 'unauthorized') toast(errText(error), 'error');
    } finally {
      ui.clearLegacyEnv.disabled = false;
    }
  });

  for (const field of [ui.addName, ui.addCommand, ui.addArgs]) {
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addCustomHarness();
    });
  }

  for (const field of [ui.wsCwd, ui.wsRoots]) {
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      saveWorkspace();
    });
  }

  document.addEventListener('keydown', (event) => {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key === 'Enter') {
      event.preventDefault();
      send();
      return;
    }
    if (meta && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      toggleSidebar();
      return;
    }
    if (meta && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      ui.prompt.focus();
      ui.prompt.select();
    }
  });

  window.addEventListener('beforeunload', () => {
    stopStream();
    stopHistoryWatch();
  });
}

/**
 * 重开窗口 / 切换语言后接回正在跑的那一次协作。
 *
 * 没有这段逻辑时，关掉窗口再打开只会看到空舞台，而后台其实还在跑；
 * 语言切换要重载页面，也就必须先把现场恢复回来。
 */
async function restoreActiveRun() {
  const active = state.runs.find((run) => run.state === 'QUEUED' || run.state === 'RUNNING' || run.state === 'RETRYING');
  if (!active) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(active.id)}`);
    beginRun(data.run);
    state.liveRunId = active.id;
    startHistoryWatch();
    renderHistory();
    // beginRun 里的 applyRun 跑在 liveRunId 赋值之前，控件那一轮算出来是「没在跑」。
    // 这里补一次，否则接回现场的头一秒发送按钮是亮的。
    refreshComposer();
    for (const step of data.run.steps) {
      const text = (data.outputs && data.outputs[step.id]) || '';
      if (!text) continue;
      replaceChannelText(step.id, text);
      // 服务端每步只回 6000 字符，后续流式只推增量：不标一句，
      // 重载后中间那段会凭空消失，看的人以为模型就是从这里开始写的。
      if (text.length >= RESTORE_LIMIT) {
        appendChunk(step.id, `\n\n${t('…（重载前的输出只带回了前 {n} 字符，前面的部分在会话文件里）', { n: RESTORE_LIMIT })}`);
      }
    }
    if (data.synthesisOutput) {
      appendSynth(data.synthesisOutput);
      ui.copySynth.disabled = false;
    }
    if (!TERMINAL.has(data.run.state)) followRun(active.id);
    else settleRunUI(data.run, { silent: true });
  } catch {
    // 接不回现场也不能当没发生过：这一轮在服务端还跑着，界面上却是一张空舞台，
    // 发送按钮会亮着，用户很容易再发一条。锁住底栏，并把原因说出来。
    state.liveRunId = active.id;
    startHistoryWatch();
    renderHistory();
    refreshComposer();
    toast(t('这一轮的现场没接上，它可能还在跑：先停止它，或者稍等再看。'), 'error');
  }
}

/* ── 启动 ───────────────────────────────────────────────── */

async function boot() {
  state.token = readToken();
  // 先用本地缓存把语言套上，避免连接本地服务那半秒闪一下另一种语言。
  setLocale(prefs.get(LOCALE_KEY, 'zh'));
  applyTheme(prefs.get(THEME_KEY, 'system'));
  localizeDom();

  if (!state.token) {
    showBoot(t('启动信息缺失'), t('关掉这个窗口，重新打开 icolink 就行。'), true);
    return;
  }

  showBoot(t('正在连接本地服务'), t('读取 Harness 列表…'), false);
  try {
    const data = await api('/api/state');
    // 先定语言再落地状态：applyState 会渲染项目下拉等动态文案，
    // 晚于它的 localizeDom 只能救静态 DOM，救不回已经拼好的 <option>。
    const locale = data.settings?.locale === 'en' ? 'en' : 'zh';
    if (locale !== getLocale()) {
      setLocale(locale);
      prefs.set(LOCALE_KEY, locale);
    }
    applyState(data);
    localizeDom();
    applyTheme(state.settings.theme);
    renderModes();
    renderHarnesses();
    renderHistory();
    refreshComposer();
    // 先把可能还在跑的会话接回来，再撤遮罩。反过来会留一帧「遮罩已消失、
    // 发送按钮是亮的」，而服务端其实还在跑上一轮 —— 那一帧足够点出一条新指令。
    // 没有进行中的会话时它是同步返回的，不额外多花一个来回。
    await restoreActiveRun();
    hideBoot();
    // 上次停在哪个目的地就回到哪里。放在遮罩撤掉之后：编辑器会自己拉模板，
    // 让它跟首屏并行，而不是先把窗口挡住再加载。
    setView(prefs.get(VIEW_KEY, 'sessions'));
    // 恢复提示不挡住启动：慢一点出现也比让用户盯着遮罩强。
    loadRecovery().catch(() => {});
    refreshComposer();
    const narrow = window.matchMedia('(max-width: 900px)');
    const savedSidebar = prefs.get(SIDEBAR_KEY, '');
    // 窄屏下侧栏是浮层，会盖住主区，所以一律先收起；宽屏才沿用上次的选择。
    toggleSidebar(narrow.matches ? true : savedSidebar === '1', false);
    narrow.addEventListener('change', (event) => {
      if (event.matches) toggleSidebar(true, false);
      // 宽屏折叠后侧栏是窄条、把手就在里面，这个工具栏按钮永远多余；
      // 从窄屏拖回宽屏时也要把它收掉，否则会一直挂在标题左边。
      else ui.showSidebar.hidden = true;
    });
    autosizePrompt();
    ui.prompt.focus();

    // 窗口变窄时列数要跟着收敛，否则卡片会横向溢出被切掉。
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (state.run) syncChannelLayout(state.run);
      }, 120);
    });
  } catch (error) {
    if (error.code === 'unauthorized') return;
    showBoot(t('连不上本地服务'), errText(error) || t('关掉窗口重新打开 icolink 试试。'), true);
  }
}

bindEvents();
boot();

/* ── 桌面应用外壳 ────────────────────────────────────────
   只有 Electron 窗口里才存在这个桥；拿不到桥时整段跳过，
   界面按普通卡片布局渲染，不会因此空白。 */
const desktopBridge = window.icolinkDesktop;

function applyDesktopChrome(desktop) {
  document.body.classList.add('is-app');
  const controls = document.getElementById('win-controls');
  const minBtn = document.getElementById('win-min');
  const maxBtn = document.getElementById('win-max');
  const closeBtn = document.getElementById('win-close');
  if (!controls || !minBtn || !maxBtn || !closeBtn) return;

  controls.hidden = false;
  minBtn.addEventListener('click', () => desktop.minimize());
  maxBtn.addEventListener('click', () => desktop.toggleMaximize());
  closeBtn.addEventListener('click', () => desktop.close());

  const sync = (maximized) => {
    document.body.classList.toggle('is-maximized', Boolean(maximized));
    const label = maximized ? t('还原') : t('最大化');
    maxBtn.setAttribute('aria-label', label);
    maxBtn.title = label;
  };
  if (typeof desktop.onMaximizedChange === 'function') desktop.onMaximizedChange(sync);
  if (typeof desktop.ready === 'function') desktop.ready();
}

if (desktopBridge) applyDesktopChrome(desktopBridge);
