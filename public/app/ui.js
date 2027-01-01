/* eslint-disable max-lines -- DOM 引用表集中查表保持单一来源；批次 8A 增加探索采样控件引用。 */
/* icolink · DOM 引用表与会话壳层 DOM 助手（C-08）
   一次性把 index.html 里用到的节点查出来，之后全部用 ui.xxx 访问。

   这里只保留查表与依赖这些节点的表单/菜单助手：
   工作目录表单校验与目录选择绑定、setUpdateNote、运行「更多」菜单键盘。
   统一响应处理已搬到 error-i18n.js（handleApiResponse），按钮在途锁与原生
   目录选择已搬到 app/dom.js（runOnceWithBusy / setButtonsBusy / pickDirectory）；
   它们都是白名单里的既有模块，不新增 public 文件。

   约束（R2-34 / C-08）：只放 DOM 查表与壳层 DOM helper，不再放业务状态、
   请求处理或新功能——优先放已有职责模块；确需新增文件时另开任务改白名单。
   注意：app.js 以 type="module" 加载（defer），模块求值时 DOM 已就绪。 */

import { t } from '../i18n.js';
import { canPickDirectory, pickDirectory } from './dom.js';

export const ui = {
  window: document.getElementById('window'),
  skipLink: document.getElementById('skip-link'),
  sidebar: document.getElementById('sidebar'),
  scrim: document.getElementById('scrim'),
  railInbox: document.getElementById('rail-inbox'),
  railTheme: document.getElementById('rail-theme'),
  sidebarStatus: document.getElementById('sidebar-status'),
  newMenu: document.getElementById('new-menu'),
  newSessionItem: document.getElementById('new-session-item'),
  newBlankItem: document.getElementById('new-blank-item'),
  newTemplateItem: document.getElementById('new-template-item'),
  navTriggerBadge: document.getElementById('nav-trigger-badge'),
  inboxBadge: document.getElementById('inbox-badge'),
  inboxPanel: document.getElementById('inbox-panel'),
  inboxOverlay: document.getElementById('inbox-overlay'),
  inboxCount: document.getElementById('inbox-count'),
  inboxBody: document.getElementById('inbox-body'),
  inboxClose: document.getElementById('inbox-close'),
  inboxKind: document.getElementById('inbox-kind'),
  inboxNote: document.getElementById('inbox-note'),
  inboxMore: document.getElementById('inbox-more'),
  historySearch: document.getElementById('history-search'),
  historyFilterToggle: document.getElementById('history-filter-toggle'),
  historyFilterPop: document.getElementById('history-filter-pop'),
  historyFilterClear: document.getElementById('history-filter-clear'),
  historyFilterDot: document.getElementById('history-filter-dot'),
  harnessPickerBtn: document.getElementById('harness-picker-btn'),
  harnessPickerLabel: document.getElementById('harness-picker-label'),
  harnessPopover: document.getElementById('harness-popover'),
  cwdBtn: document.getElementById('cwd-btn'),
  cwdLabel: document.getElementById('cwd-label'),
  hideSidebar: document.getElementById('hide-sidebar'),
  showSidebar: document.getElementById('show-sidebar'),
  harnessList: document.getElementById('harness-list'),
  harnessMore: document.getElementById('harness-more'),
  harnessNote: document.getElementById('harness-note'),
  refreshHarness: document.getElementById('refresh-harness'),
  addHarness: document.getElementById('add-harness'),
  historyList: document.getElementById('history-list'),
  historyProject: document.getElementById('history-project'),
  historyFrom: document.getElementById('history-from'),
  historyTo: document.getElementById('history-to'),
  historyMore: document.getElementById('history-more'),
  historyNote: document.getElementById('history-note'),
  connBar: document.getElementById('conn-bar'),
  connState: document.getElementById('conn-state'),
  openSettings: document.getElementById('open-settings'),
  updateBadge: document.getElementById('update-badge'),
  threadContext: document.getElementById('thread-context'),
  // P2-1：环境体检入口与面板节点。
  openDoctor: document.getElementById('open-doctor'),
  doctorDialog: document.getElementById('doctor-dialog'),
  doctorRefresh: document.getElementById('doctor-refresh'),
  doctorClose: document.getElementById('doctor-close'),
  doctorSummary: document.getElementById('doctor-summary'),
  doctorNote: document.getElementById('doctor-note'),
  doctorChecks: document.getElementById('doctor-checks'),
  doctorDone: document.getElementById('doctor-done'),
  // 工作流编辑器（A-404）：入口不随运行变化，永远可见。
  // 目的地导航（会话 / 工作流 / 自动化）
  navSessions: document.getElementById('nav-sessions'),
  navTriggers: document.getElementById('nav-triggers'),
  automationDrawer: document.getElementById('automation-drawer'),
  automationOverlay: document.getElementById('automation-overlay'),
  automationClose: document.getElementById('automation-close'),
  automationEditor: document.getElementById('automation-editor'),
  trgCount: document.getElementById('trg-count'),
  trgFormTitle: document.getElementById('trg-form-title'),
  trgTestPanel: document.getElementById('trg-test-panel'),
  navRecoveryBadge: document.getElementById('nav-recovery-badge'),
  viewWorkflows: document.getElementById('view-workflows'),
  viewTriggers: null,
  sideSessions: document.getElementById('side-sessions'),
  sideWorkflows: document.getElementById('side-workflows'),
  sideTriggers: document.getElementById('side-triggers'),
  runTitle: document.getElementById('run-title'),
  runSubtitle: document.getElementById('run-subtitle'),
  runProgress: document.getElementById('run-progress'),
  budgetStrip: document.getElementById('budget-strip'),
  continueNote: document.getElementById('continue-note'),
  boardBtn: document.getElementById('board-btn'),
  boardCount: document.getElementById('board-count'),
  knowledgeBtn: document.getElementById('knowledge-btn'),
  knowledgeDrawer: document.getElementById('knowledge-drawer'),
  knowledgeOverlay: document.getElementById('knowledge-overlay'),
  knowledgeSub: document.getElementById('knowledge-sub'),
  knowledgeAdvancedToggle: document.getElementById('knowledge-advanced-toggle'),
  knowledgeAdvancedPop: document.getElementById('knowledge-advanced-pop'),
  knowledgeAdvancedClear: document.getElementById('knowledge-advanced-clear'),
  knowledgeAdvancedDone: document.getElementById('knowledge-advanced-done'),
  knowledgeAdvancedDot: document.getElementById('knowledge-advanced-dot'),
  knowledgeScope: document.getElementById('knowledge-scope'),
  knowledgeType: document.getElementById('knowledge-type'),
  knowledgeKind: document.getElementById('knowledge-kind'),
  knowledgeStatus: document.getElementById('knowledge-status'),
  knowledgeConflict: document.getElementById('knowledge-conflict'),
  knowledgeConflicts: document.getElementById('knowledge-conflicts'),
  knowledgeStage: document.getElementById('knowledge-stage'),
  knowledgeVerification: document.getElementById('knowledge-verification'),
  knowledgeFrom: document.getElementById('knowledge-from'),
  knowledgeTo: document.getElementById('knowledge-to'),
  knowledgeSearch: document.getElementById('knowledge-search'),
  knowledgeSummary: document.getElementById('knowledge-summary'),
  knowledgeList: document.getElementById('knowledge-list'),
  knowledgeMore: document.getElementById('knowledge-more'),
  knowledgeNote: document.getElementById('knowledge-note'),
  closeKnowledge: document.getElementById('close-knowledge'),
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
  // 证据与溯源（B-03）
  evidenceBtn: document.getElementById('evidence-btn'),
  evidenceCount: document.getElementById('evidence-count'),
  synthEvidence: document.getElementById('synth-evidence'),
  evidenceDialog: document.getElementById('evidence-dialog'),
  evidenceSub: document.getElementById('evidence-sub'),
  evidenceTabs: document.getElementById('evidence-tabs'),
  evidenceNote: document.getElementById('evidence-note'),
  evidenceList: document.getElementById('evidence-list'),
  evidenceDetail: document.getElementById('evidence-detail'),
  evidenceDetailBody: document.getElementById('evidence-detail-body'),
  evidenceExportMd: document.getElementById('evidence-export-md'),
  evidenceExportJson: document.getElementById('evidence-export-json'),
  evidenceDone: document.getElementById('evidence-done'),
  closeEvidence: document.getElementById('close-evidence'),
  // 协作类型筛选（侧栏「最近」标题行）
  modeFilter: document.getElementById('mode-filter'),
  // 项目与共享：侧栏不再放项目按钮，管理入口整合进设置「工作目录与权限」
  settingsProjectSelect: document.getElementById('settings-project-select'),
  settingsProjectNew: document.getElementById('settings-project-new'),
  settingsProjectEdit: document.getElementById('settings-project-edit'),
  projectDialog: document.getElementById('project-dialog'),
  projectTitle: document.getElementById('project-title'),
  projectSub: document.getElementById('project-sub'),
  projectName: document.getElementById('project-name'),
  projectCwd: document.getElementById('project-cwd'),
  projectCwdPick: document.getElementById('project-cwd-pick'),
  projectRoots: document.getElementById('project-roots'),
  projectRootsPick: document.getElementById('project-roots-pick'),
  projectHarness: document.getElementById('project-harness'),
  projectMode: document.getElementById('project-mode'),
  projectNote: document.getElementById('project-note'),
  projectBudgetTokens: document.getElementById('project-budget-tokens'),
  projectBudgetCost: document.getElementById('project-budget-cost'),
  projectBudgetDuration: document.getElementById('project-budget-duration'),
  projectBudgetRounds: document.getElementById('project-budget-rounds'),
  projectBudgetAgents: document.getElementById('project-budget-agents'),
  projectBudgetOutput: document.getElementById('project-budget-output'),
  projectBudgetConcurrent: document.getElementById('project-budget-concurrent'),
  projectBudgetPolicy: document.getElementById('project-budget-policy'),
  projectUsage: document.getElementById('project-usage'),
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
  wsBudget: document.getElementById('ws-budget'),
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
  exportReportHtml: document.getElementById('export-report-html'),
  exportPr: document.getElementById('export-pr'),
  exportGitToggle: document.getElementById('export-git-toggle'),
  exportGitInfo: document.getElementById('export-git-info'),
  exportPrText: document.getElementById('export-pr-text'),
  exportPrCopy: document.getElementById('export-pr-copy'),
  exportPrDownload: document.getElementById('export-pr-download'),
  exportPrNote: document.getElementById('export-pr-note'),
  closeExport: document.getElementById('close-export'),
  // 统计（P-310）
  runCompareBtn: document.getElementById('run-compare-btn'),
  runCompareDialog: document.getElementById('run-compare-dialog'),
  runCompareSub: document.getElementById('run-compare-sub'),
  runComparePicker: document.getElementById('run-compare-picker'),
  runCompareChips: document.getElementById('run-compare-chips'),
  runCompareRunBtn: document.getElementById('run-compare-run-btn'),
  runCompareNote: document.getElementById('run-compare-note'),
  runCompareBody: document.getElementById('run-compare-body'),
  closeRunCompare: document.getElementById('close-run-compare'),
  runCompareDone: document.getElementById('run-compare-done'),
  statsDialog: document.getElementById('stats-dialog'),
  statsSub: document.getElementById('stats-sub'),
  statsDays: document.getElementById('stats-days'),
  statsBody: document.getElementById('stats-body'),
  tabStats: document.getElementById('tab-stats'),
  tabAudit: document.getElementById('tab-audit'),
  tabScores: document.getElementById('tab-scores'),
  statsPanel: document.getElementById('stats-panel'),
  auditPanel: document.getElementById('audit-panel'),
  scoresPanel: document.getElementById('scores-panel'),
  scoresType: document.getElementById('scores-type'),
  scoresRole: document.getElementById('scores-role'),
  scoresMode: document.getElementById('scores-mode'),
  scoresDays: document.getElementById('scores-days'),
  scoresNote: document.getElementById('scores-note'),
  scoresBody: document.getElementById('scores-body'),
  scoresCalibration: document.getElementById('scores-calibration'),
  scoresCalibrationBody: document.getElementById('scores-calibration-body'),
  scoresExplain: document.getElementById('scores-explain'),
  scoresExplainTitle: document.getElementById('scores-explain-title'),
  scoresExplainBody: document.getElementById('scores-explain-body'),
  scoresExplainClose: document.getElementById('scores-explain-close'),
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
  rerunStepsBtn: document.getElementById('rerun-steps-btn'),
  rerunStepsDialog: document.getElementById('rerun-steps-dialog'),
  rerunStepsSummary: document.getElementById('rerun-steps-summary'),
  rerunStepsNote: document.getElementById('rerun-steps-note'),
  rerunStepsList: document.getElementById('rerun-steps-list'),
  rerunStepsReused: document.getElementById('rerun-steps-reused'),
  rerunStepsGo: document.getElementById('rerun-steps-go'),
  rerunStepsCancel: document.getElementById('rerun-steps-cancel'),
  closeRerunSteps: document.getElementById('close-rerun-steps'),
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
  branchAdvanced: document.getElementById('branch-advanced'),
  branchSlots: document.getElementById('branch-slots'),
  branchGo: document.getElementById('branch-go'),
  branchCancel: document.getElementById('branch-cancel'),
  closeBranch: document.getElementById('close-branch'),
  stopBtn: document.getElementById('stop-btn'),
  stopLabel: document.getElementById('stop-label'),
  runMore: document.getElementById('run-more'),
  runMoreBtn: document.getElementById('run-more-btn'),
  runMoreMenu: document.getElementById('run-more-menu'),
  newBtn: document.getElementById('new-btn'),
  wbCwd: document.getElementById('wb-cwd'),
  wbCwdLabel: document.getElementById('wb-cwd-label'),
  graphCanvasHost: document.getElementById('graph-canvas-host'),
  graphPane: document.getElementById('graph-pane'),
  workbenchSplitter: document.getElementById('workbench-splitter'),
  stage: document.getElementById('stage'),
  emptyState: document.getElementById('empty-state'),
  // 使用指南（原帮助）
  openHelp: document.getElementById('open-help'),
  helpDialog: document.getElementById('help-dialog'),
  helpClose: document.getElementById('help-close'),
  tourPrev: document.getElementById('tour-prev'),
  tourNext: document.getElementById('tour-next'),
  tourDone: document.getElementById('tour-done'),
  tourProgress: document.getElementById('tour-progress'),
  tourCwd: document.getElementById('tour-cwd'),
  tourCwdNote: document.getElementById('tour-cwd-note'),
  tourDefaultCwd: document.getElementById('tour-default-cwd'),
  tourPickCwd: document.getElementById('tour-pick-cwd'),
  tourHarnessList: document.getElementById('tour-harness-list'),
  tourHarnessNote: document.getElementById('tour-harness-note'),
  tourRedetect: document.getElementById('tour-redetect'),
  tourSandbox: document.getElementById('tour-sandbox'),
  tourSandboxNote: document.getElementById('tour-sandbox-note'),
  tourSamples: document.getElementById('tour-samples'),
  tourNote: document.getElementById('tour-note'),
  tourApply: document.getElementById('tour-apply'),
  threadHistory: document.getElementById('thread-history'),
  planCard: document.getElementById('plan-card'),
  channels: document.getElementById('channels'),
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
  roArtifacts: document.getElementById('ro-artifacts'),
  roDetails: document.getElementById('ro-details'),
  roDetailsCount: document.getElementById('ro-details-count'),
  roConflicts: document.getElementById('ro-conflicts'),
  roConflictsCount: document.getElementById('ro-conflicts-count'),
  roConflictsList: document.getElementById('ro-conflicts-list'),
  synthesis: document.getElementById('synthesis'),
  synthMeta: document.getElementById('synth-meta'),
  copySynth: document.getElementById('copy-synth'),
  synthView: document.getElementById('synth-view'),
  synthRaw: document.getElementById('synth-raw'),
  synthDownload: document.getElementById('synth-download'),
  synthThink: document.getElementById('synth-think'),
  synthThinkLabel: document.getElementById('synth-think-label'),
  synthThinkPre: document.getElementById('synth-think-body'),
  synthBody: document.getElementById('synth-body'),
  modeHint: document.getElementById('mode-hint'),
  preflightStrip: document.getElementById('preflight-strip'),
  prompt: document.getElementById('prompt'),
  composer: document.getElementById('composer'),
  composerScope: document.getElementById('composer-scope'),
  attachBtn: document.getElementById('attach-btn'),
  attachPicker: document.getElementById('attach-picker'),
  fullAccessWrap: document.getElementById('full-access-toggle-wrap'),
  fullAccessToggle: document.getElementById('full-access-toggle'),
  fullAccessNote: document.getElementById('full-access-note'),
  attachMenu: document.getElementById('attach-menu'),
  attachInput: document.getElementById('attach-input'),
  attachDirInput: document.getElementById('attach-dir-input'),
  attachList: document.getElementById('attach-list'),
  sendBtn: document.getElementById('send-btn'),
  sendLabel: document.getElementById('send-label'),
  boot: document.getElementById('boot'),
  bootTitle: document.getElementById('boot-title'),
  bootCopy: document.getElementById('boot-copy'),
  bootActions: document.getElementById('boot-actions'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsNav: document.getElementById('settings-nav'),
  settingsOpenHarnesses: document.getElementById('settings-open-harnesses'),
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
  setHistory: document.getElementById('set-history'),
  setRetention: document.getElementById('set-retention'),
  setArtifactDays: document.getElementById('set-artifact-days'),
  setSynth: document.getElementById('set-synth'),
  setSimpleAutoRun: document.getElementById('set-simple-auto-run'),
  setScoreAssign: document.getElementById('set-score-assign'),
  setScoreExplorePreset: document.getElementById('set-score-explore-preset'),
  setScoreExploreCustom: document.getElementById('set-score-explore-custom'),
  setScoreExploreCustomField: document.getElementById('set-score-explore-custom-field'),
  setPlannerSource: document.getElementById('set-planner-source'),
  setPlannerHarness: document.getElementById('set-planner-harness'),
  setPlannerHarnessField: document.getElementById('set-planner-harness-field'),
  setPlannerTimeout: document.getElementById('set-planner-timeout'),
  setPlannerApiFields: document.getElementById('set-planner-api-fields'),
  setPlannerApiActions: document.getElementById('set-planner-api-actions'),
  setPlannerApiProvider: document.getElementById('set-planner-api-provider'),
  setPlannerApiBase: document.getElementById('set-planner-api-base'),
  setPlannerApiModel: document.getElementById('set-planner-api-model'),
  setPlannerApiModelField: document.getElementById('set-planner-api-model-field'),
  setPlannerApiBaseField: document.getElementById('set-planner-api-base-field'),
  setPlannerAdvancedRow: document.getElementById('set-planner-advanced-row'),
  setPlannerAdvancedToggle: document.getElementById('set-planner-advanced-toggle'),
  setPlannerApiKey: document.getElementById('set-planner-api-key'),
  setPlannerKeyStatus: document.getElementById('set-planner-key-status'),
  plannerClearKeyBtn: document.getElementById('planner-clear-key-btn'),
  plannerClearKeyCancel: document.getElementById('planner-clear-key-cancel'),
  plannerTestBtn: document.getElementById('planner-test-btn'),
  setPlannerNote: document.getElementById('set-planner-note'),
  setConcurrent: document.getElementById('set-concurrent'),
  setBudgetDuration: document.getElementById('set-budget-duration'),
  setBudgetRounds: document.getElementById('set-budget-rounds'),
  setBudgetAgents: document.getElementById('set-budget-agents'),
  setBudgetOutput: document.getElementById('set-budget-output'),
  setBudgetConcurrent: document.getElementById('set-budget-concurrent'),
  setBudgetPolicy: document.getElementById('set-budget-policy'),
  setBudgetTokens: document.getElementById('set-budget-tokens'),
  setBudgetCost: document.getElementById('set-budget-cost'),
  setHarnessConcurrent: document.getElementById('set-harness-concurrent'),
  setTimeout: document.getElementById('set-timeout'),
  setAllowFullAccess: document.getElementById('set-allow-full-access'),
  setAutoResume: document.getElementById('set-auto-resume'),
  setSandboxMode: document.getElementById('set-sandbox-mode'),
  setSandboxNetwork: document.getElementById('set-sandbox-network'),
  sandboxCapability: document.getElementById('sandbox-capability'),
  setWorkspaceIsolation: document.getElementById('set-workspace-isolation'),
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
  mcpClientWorkflowRead: document.getElementById('mcp-client-workflow-read'),
  mcpClientWorkflowRun: document.getElementById('mcp-client-workflow-run'),
  mcpClientWorkflowIds: document.getElementById('mcp-client-workflow-ids'),
  mcpClientWorkflowProjects: document.getElementById('mcp-client-workflow-projects'),
  mcpClientWorkflowConfirm: document.getElementById('mcp-client-workflow-confirm'),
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
  setAutoCheckUpdates: document.getElementById('set-auto-check-updates'),
  setStepOutputLimit: document.getElementById('set-step-output-limit'),
  exportDiagnostics: document.getElementById('export-diagnostics'),
  clearLogs: document.getElementById('clear-logs'),
  diagnosticsNote: document.getElementById('diagnostics-note'),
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
  hdInstallDirField: document.getElementById('hd-install-dir-field'),
  hdInstallDir: document.getElementById('hd-install-dir'),
  hdInstallDirPick: document.getElementById('hd-install-dir-pick'),
  hdInstallDirNote: document.getElementById('hd-install-dir-note'),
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
  decisionBtn: document.getElementById('decision-btn'),
  decisionCount: document.getElementById('decision-count'),
  decisionDialog: document.getElementById('decision-dialog'),
  decisionSub: document.getElementById('decision-sub'),
  decisionCurrent: document.getElementById('decision-current'),
  decisionNote: document.getElementById('decision-note'),
  decisionError: document.getElementById('decision-error'),
  decisionAccept: document.getElementById('decision-accept'),
  decisionModified: document.getElementById('decision-modified'),
  decisionReject: document.getElementById('decision-reject'),
  decisionRework: document.getElementById('decision-rework'),
  decisionCancel: document.getElementById('decision-cancel'),
  closeDecision: document.getElementById('close-decision'),
  roDecision: document.getElementById('ro-decision'),
  qualityBtn: document.getElementById('quality-btn'),
  qualityDialog: document.getElementById('quality-dialog'),
  qualitySub: document.getElementById('quality-sub'),
  qualityBody: document.getElementById('quality-body'),
  closeQuality: document.getElementById('close-quality'),
  qualityDone: document.getElementById('quality-done'),
  hdSave: document.getElementById('hd-save'),
  workspacePop: document.getElementById('workspace-pop'),
  workspaceAnchor: document.getElementById('workspace-anchor'),
  wsClose: document.getElementById('ws-close'),
  workspaceForm: document.getElementById('workspace-form'),
  wsCwd: document.getElementById('ws-cwd'),
  wsCwdPick: document.getElementById('ws-cwd-pick'),
  wsCwdNote: document.getElementById('ws-cwd-note'),
  wsSaved: document.getElementById('ws-saved'),
  wsSavedList: document.getElementById('ws-saved-list'),
  wsNote: document.getElementById('ws-note'),
  wsSave: document.getElementById('ws-save'),
  setDecisionGate: document.getElementById('set-decision-gate'),
  setDecisionTimeout: document.getElementById('set-decision-timeout'),
  setDecisionTimeoutAction: document.getElementById('set-decision-timeout-action'),
  setEventsPersist: document.getElementById('set-events-persist'),
  setEventsMaxCount: document.getElementById('set-events-max-count'),
  setEventsMaxBytes: document.getElementById('set-events-max-bytes'),
  eventsPersistBtn: document.getElementById('events-persist-btn'),
  eventsPersistLabel: document.getElementById('events-persist-label'),
  roEventsPersist: document.getElementById('ro-events-persist'),
  boundaryStatus: document.getElementById('boundary-status'),
  baselineApply: document.getElementById('baseline-apply'),
  baselineRestore: document.getElementById('baseline-restore'),
  baselineNote: document.getElementById('baseline-note'),
  settingsNote: document.getElementById('settings-note'),
  saveSettings: document.getElementById('save-settings'),
};

/** 工作目录提示：只做词法规范化后的包含判断，不声称目录真的存在或服务端一定接受。 */
function syncWorkspaceValidity(ctx) {
  const { ui } = ctx;
  if (!ui.wsCwdNote) return;
  // 不再显示「保存后切换到该工作目录」这类说明小字；只在真正出错时由保存逻辑写入原因。
  ui.wsCwdNote.textContent = '';
  ui.wsCwdNote.classList.remove('is-error');
  ui.wsCwd?.removeAttribute('aria-invalid');
}

/** 「检查更新」区的状态文案（正常 / 错误 / 成功三种语气）。 */
export function setUpdateNote(ctx, text, tone = '') {
  const note = ctx.ui.updateNote;
  note.textContent = text;
  note.classList.toggle('is-error', tone === 'error');
  note.classList.toggle('is-ok', tone === 'ok');
}

/** 已保存的工作目录清单：让选错或不再使用的目录能在界面里移除。 */
export function renderSavedWorkspaceRoots(ctx) {
  const { state, ui } = ctx;
  if (!ui.wsSaved || !ui.wsSavedList) return;
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  ui.wsSaved.hidden = roots.length === 0;
  const norm = (value) =>
    String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  const active = norm(ui.wsCwd?.value || state.cwd || '');
  const frag = document.createDocumentFragment();
  // 当前目录若因 8 个根上限未单独保存，也在清单顶部明确显示为当前项（不占根名额、不可移除）。
  if (state.cwd && !roots.some((root) => norm(root) === norm(state.cwd))) {
    const li = document.createElement('li');
    li.className = 'ws-saved-item is-active is-current-only';
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'ws-saved-pick';
    pick.title = state.cwd;
    pick.setAttribute('aria-label', t('当前工作目录：{path}', { path: state.cwd }));
    const shortName =
      String(state.cwd)
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() || state.cwd;
    const nameEl = document.createElement('strong');
    nameEl.className = 'ws-saved-name';
    nameEl.textContent = shortName;
    const path = document.createElement('code');
    path.className = 'ws-saved-path';
    path.textContent = state.cwd;
    const badge = document.createElement('span');
    badge.className = 'ws-saved-current';
    badge.textContent = t('当前');
    pick.append(nameEl, badge, path);
    pick.addEventListener('click', () => {
      if (!ui.wsCwd) return;
      ui.wsCwd.value = state.cwd;
      ui.wsCwd.title = state.cwd;
      ui.wsCwd.dispatchEvent(new Event('input', { bubbles: true }));
    });
    li.append(pick);
    frag.append(li);
  }
  for (const root of roots) {
    const li = document.createElement('li');
    li.className = 'ws-saved-item';
    const isActive = Boolean(active && norm(root) === active);
    if (isActive) li.classList.add('is-active');
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'ws-saved-pick';
    pick.title = root;
    pick.setAttribute('aria-label', t('切换到工作目录：{path}', { path: root }));
    const shortName =
      String(root)
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() || root;
    const nameEl = document.createElement('strong');
    nameEl.className = 'ws-saved-name';
    nameEl.textContent = shortName;
    const path = document.createElement('code');
    path.className = 'ws-saved-path';
    path.textContent = root;
    pick.append(nameEl);
    if (isActive) {
      const badge = document.createElement('span');
      badge.className = 'ws-saved-current';
      badge.textContent = t('当前');
      pick.append(badge);
    }
    pick.append(path);
    pick.addEventListener('click', () => {
      if (!ui.wsCwd) return;
      ui.wsCwd.value = root;
      ui.wsCwd.dispatchEvent(new Event('input', { bubbles: true }));
      for (const item of ui.wsSavedList.querySelectorAll('.ws-saved-item')) {
        item.classList.toggle('is-active', item === li);
      }
      ui.wsCwd.focus();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'mini ws-saved-remove';
    remove.textContent = t('移除');
    remove.disabled = roots.length <= 1;
    remove.title = remove.disabled ? t('至少保留一个工作目录。') : t('移除工作目录：{path}', { path: root });
    remove.setAttribute('aria-label', t('移除工作目录：{path}', { path: root }));
    remove.addEventListener('click', () => {
      ctx.removeSavedWorkingDir?.(root, remove);
    });
    li.append(pick, remove);
    frag.append(li);
  }
  ui.wsSavedList.replaceChildren(frag);
}

/** 打开「工作目录」对话框时，把当前状态填进表单并刷新提示。 */
export function fillWorkspaceForm(ctx) {
  const { state, ui } = ctx;
  const roots = state.settings?.workspaceRoots || [];
  ui.wsCwd.value = state.cwd || roots[0] || '';
  ui.wsCwd.title = ui.wsCwd.value;
  ui.wsNote.textContent = '';
  ui.wsCwdNote.textContent = '';
  ui.wsCwdNote.classList.remove('is-error');
  ui.wsCwd.removeAttribute('aria-invalid');
  renderSavedWorkspaceRoots(ctx);
}

export function bindWorkspacePicker(ctx) {
  const { ui } = ctx;
  ui.wsCwd?.addEventListener('input', () => {
    ui.wsCwd.title = ui.wsCwd.value;
    syncWorkspaceValidity(ctx);
  });
  if (!canPickDirectory()) return;
  if (ui.wsCwdPick) ui.wsCwdPick.hidden = false;
  const report = (error) => ctx.notify(ctx.errorText(error) || String(error), 'error');

  ui.wsCwdPick?.addEventListener('click', async () => {
    try {
      const dir = await pickDirectory();
      if (!dir) return;
      ui.wsCwd.value = dir;
      syncWorkspaceValidity(ctx);
    } catch (error) {
      report(error);
    }
  });
}

/** 运行工具栏「更多」菜单（续跑 / 存为模板 / 分支 / 导出）：打开、点外部收起、Esc 还焦点。 */
export function bindRunMoreMenu() {
  const more = ui.runMore;
  const btn = ui.runMoreBtn;
  const menu = ui.runMoreMenu;
  if (!more || !btn || !menu) return;
  const items = () => [...menu.querySelectorAll('button:not([hidden]):not([disabled])')];
  const setOpen = (open) => {
    if (open && more.hidden) return;
    menu.hidden = !open;
    more.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) items()[0]?.focus();
  };
  const moveFocus = (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const list = items();
    if (!list.length) return;
    event.preventDefault();
    const current = list.indexOf(document.activeElement);
    let next = current;
    if (event.key === 'ArrowDown') next = (current + 1) % list.length;
    else if (event.key === 'ArrowUp') next = (current - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else next = list.length - 1;
    list[next].focus();
  };
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    setOpen(menu.hidden !== false);
  });
  btn.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && menu.hidden !== false) {
      event.preventDefault();
      setOpen(true);
    }
  });
  menu.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button')) setOpen(false);
  });
  // R2-17：role=menu 的键盘模型——方向键/Home/End 在可见菜单项间循环。
  menu.addEventListener('keydown', moveFocus);
  // Tab 或点击把焦点移出菜单区域时收起；移回触发按钮则保持打开。
  more.addEventListener('focusout', (event) => {
    if (menu.hidden !== false) return;
    if (event.relatedTarget instanceof Node && more.contains(event.relatedTarget)) return;
    setOpen(false);
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Node && more.contains(event.target))) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menu.hidden === false) {
      setOpen(false);
      btn.focus();
    }
  });
  window.addEventListener('blur', () => setOpen(false));
}
