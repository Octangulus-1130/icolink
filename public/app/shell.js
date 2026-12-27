/* eslint-disable max-lines -- 外壳集中装配所有控制器与导航事件；集中一处保持接线一致。 */
/* icolink · 外壳：导航、事件装配、启动
   视图切换与未保存保护、全部 DOM 事件绑定、首屏加载与现场恢复、桌面窗口按钮。
   所有业务实现都在各自的控制器或模块里；这里是唯一知道「把谁装到哪」的地方。

   迁移说明：函数体从 app.js 原样搬来；共享服务（api / toast / prefs / 格式化 /
   对话框开关）仍由 app.js 持有，经 ctx 注入。 */

import { getLocale, localizeDom, setLocale, t } from '../i18n.js';
import { createWorkflowEditor } from '../workflows.js';
import { createTriggersView } from '../triggers.js';
import { askUnsaved, bindUnsavedDialog } from '../unsaved.js';
import { askConfirm, bindConfirmDialog } from '../confirm.js';
import { elem } from './dom.js';
import { bindRunMoreMenu } from './ui.js';
import { extractLabel } from './format.js';
import { stripKnowledgeBlocks } from '../markdown.js';
import { createActionRunner, noteBackgroundError } from './action-runner.js';
import { createArtifactsController } from './controllers/artifacts.js';
import { createWorkspaceController } from './controllers/workspace.js';
import { createAuditController } from './controllers/audit.js';
import { createScoresController } from './controllers/scores.js';
import { createProjectsController } from './controllers/projects.js';
import { createHarnessesController } from './controllers/harnesses.js';
import { createSettingsController } from './controllers/settings.js';
import { createExportController } from './controllers/export.js';
import { createComposerController } from './controllers/composer.js';
import { createBudgetController } from './controllers/budget.js';
import { createRunActionsController } from './controllers/run-actions.js';
import { createGuideController } from './controllers/guide.js';
import { createChannelsController } from './controllers/channels.js';
import { createEvidenceController } from './controllers/evidence.js';
import { createMaterialsController } from './controllers/materials.js';
import { createCompareController } from './controllers/compare.js';
import { createKnowledgeController } from './controllers/knowledge.js';
import { createRunViewController } from './controllers/run-view.js';
import { createRunStreamController } from './controllers/run-stream.js';
import { createDoctorController } from './controllers/doctor.js';
import { createThreadContextController } from './controllers/thread-context.js';
import { createSessionList } from './session-list.js';

let ui, state, prefs;
let PROJECT_KEY, CWD_KEY, MAX_SELECT, TERMINAL;
let RUN_TEXT, STEP_TEXT, ROLE_TEXT;
let MAX_RENDER, RESTORE_LIMIT;
let LOCALE_KEY, THEME_KEY, SIDEBAR_KEY;
let api, apiBlob, toast, errText;
let showBoot, setConn, hideBoot, showSheet, hideSheet;
let harnessById, harnessLabel, applyTheme, autosizePrompt;
let icon, clampInt, formatDuration, relativeTime, firstLine;
let basename, insidePath, trimVersion, stateTone;
let runText, stepText, roleText, downloadStepOutput;
let copyText, readToken, runAction;

let workflowEditor = null,
  triggersView = null;
let artifactsController = null,
  workspaceController = null,
  auditController = null,
  scoresController = null;
let projectsController = null,
  harnessesController = null,
  settingsController = null;
let exportController = null,
  composerController = null,
  budgetController = null,
  runActionsController = null;
let guideController = null,
  channelsController = null,
  materialsController = null,
  evidenceController = null,
  compareController = null,
  knowledgeController = null;
let runViewController = null,
  runStreamController = null,
  doctorController = null,
  threadContextController = null,
  sessionList = null;
let currentView = '',
  switchingView = false;

export function createShell(ctx) {
  ({
    ui,
    state,
    prefs,
    PROJECT_KEY,
    CWD_KEY,
    MAX_SELECT,
    TERMINAL,
    RUN_TEXT,
    STEP_TEXT,
    ROLE_TEXT,
    MAX_RENDER,
    RESTORE_LIMIT,
    LOCALE_KEY,
    THEME_KEY,
    SIDEBAR_KEY,
    api,
    apiBlob,
    toast,
    errText,
    showBoot,
    hideBoot,
    setConn,
    showSheet,
    hideSheet,
    harnessById,
    harnessLabel,
    applyTheme,
    autosizePrompt,
    icon,
    clampInt,
    formatDuration,
    relativeTime,
    firstLine,
    basename,
    insidePath,
    trimVersion,
    stateTone,
    runText,
    stepText,
    roleText,
    downloadStepOutput,
    copyText,
    readToken,
  } = ctx);
  runAction = createActionRunner({ notify: toast, errorText: errText });
  return {
    start() {
      bindEvents();
      boot();
      if (desktopBridge) applyDesktopChrome(desktopBridge);
    },
    setView,
  };
}

const VIEW_KEY = 'icolink.view';
const SESSION_SETUP_KEY = 'icolink.session.setup';
const VIEW_NAMES = ['sessions', 'workflows', 'triggers'];
// 当前视图与「正在切换」：离开守卫要问一次，期间不能重复弹窗。

/**
 * 全局快捷键：⌘1/2/3 切目的地，工作流里 Esc 返回会话。
 *
 * 这段原先和附件绑定混在一起，但它与附件无关——只是历史遗留。
 * 模态打开时整体让位：Esc 先关对话框，快捷键也不该切走背后的视图。
 */
function bindGlobalKeys() {
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    // ⌘1/2/3 切目的地。输入框里也认：这三个键在任何应用里都不该输入数字。
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const target = { 1: 'sessions', 2: 'workflows', 3: 'triggers' }[event.key];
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
}

/* ── 侧边栏 ─────────────────────────────────────────────── */

/** 窄屏下侧栏是压在主区上的浮层；宽屏下它只是收成窄条。两种折叠形态要靠它区分。 */
function isNarrowViewport() {
  return window.matchMedia('(max-width: 900px)').matches;
}

function toggleSidebar(force, persist = true) {
  const collapsed =
    typeof force === 'boolean' ? force : !ui.window.classList.contains('is-sidebar-collapsed');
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

/** 空状态不再放说明或首次使用卡片：内容统一在 ? 使用指南里。 */
function renderEmpty() {
  // 保留钩子给 composer：没有运行时的空舞台由 CSS 自然留白。
}

/** 当前视图的「未保存守卫」。没有守卫或没有改动就返回 null。 */
function dirtyGuard() {
  if (currentView === 'workflows') return workflowEditor;
  if (currentView === 'triggers') return triggersView;
  return null;
}

async function confirmLeaveCurrentView() {
  const guard = dirtyGuard();
  if (!guard?.isDirty?.()) return true;
  const choice = await askUnsaved({
    title: t('有未保存的修改'),
    message: guard.describeDirty?.() || t('离开后这些修改会丢失。'),
    saveLabel: t('保存并离开'),
  });
  if (choice === 'cancel') return false;
  if (choice === 'save') return Boolean(await guard.saveNow?.());
  await guard.discard?.();
  return true;
}

function applyViewChrome(next) {
  const panes = [
    [ui.stage, 'sessions'],
    [ui.viewWorkflows, 'workflows'],
    [ui.viewTriggers, 'triggers'],
    [ui.sideSessions, 'sessions'],
    [ui.sideWorkflows, 'workflows'],
    [ui.sideTriggers, 'triggers'],
  ];
  for (const [element, view] of panes) {
    if (element) element.hidden = view !== next;
  }
  const buttons = {
    sessions: ui.navSessions,
    workflows: ui.navWorkflows,
    triggers: ui.navTriggers,
  };
  for (const [key, button] of Object.entries(buttons)) {
    if (!button) continue;
    if (key === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  prefs.set(VIEW_KEY, next);
  // 跳到主内容的目标跟着当前视图走（A-04）：工作流/触发器的 <section> 也能接住焦点。
  const skipTarget = { workflows: '#view-workflows', triggers: '#view-triggers' }[next] || '#stage';
  ui.skipLink?.setAttribute('href', skipTarget);
}

function enterView(next) {
  if (next === 'workflows') workflowEditor?.open();
  if (next === 'triggers') triggersView?.open();
  // 离开触发器视图就停掉 15 秒轮询：视图隐藏时虽然不发请求，但定时器
  // 一直挂着，回来再开一路，久了会叠出多个。
  else triggersView?.stop();
  // 工作流 / 触发器在背后新建了运行时，切回会话要立刻把侧栏更新到最新（R2-12）。
  if (next === 'sessions') {
    composerController.refresh();
    runViewController.refreshHistory();
  }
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
  // 未保存询问与随后的保存/放弃都算「正在切换」：否则在询问或保存返回前再点一次导航，
  // 会叠出第二个守卫并重复保存（R2-13）。
  switchingView = true;
  try {
    if (!(await confirmLeaveCurrentView())) return;
    // 真正离开工作流时再收手势与轮询：取消切换不能把编辑器停掉。
    if (currentView === 'workflows' && next !== 'workflows') workflowEditor?.suspend?.();
    currentView = next;
    document.body.dataset.view = next;
    applyViewChrome(next);
    enterView(next);
  } catch (error) {
    // 放弃修改（重新拉模板）等步骤失败：留在原视图、保留草稿，把原因说出来（R2-13）。
    toast(errText(error), 'error');
  } finally {
    switchingView = false;
  }
}

function createSessionControllers() {
  sessionList = createSessionList({
    ui,
    state,
    prefs,
    PROJECT_KEY,
    CWD_KEY,
    MAX_SELECT,
    TERMINAL,
    clampInt,
    api,
    toast,
    errText,
    icon,
    trimVersion,
    firstLine,
    relativeTime,
    runText,
    insidePath,
    getProjectsController: () => projectsController,
    getComposerController: () => composerController,
    getHarnessesController: () => harnessesController,
    getSettingsController: () => settingsController,
    getRunStreamController: () => runStreamController,
    getRunViewController: () => runViewController,
  });

  ui.sendBtn.addEventListener('click', () => runStreamController.send());
  ui.stopBtn.addEventListener('click', () => runStreamController.cancelRun());
  // 工作流编辑器（A-404）：懒加载在第一次打开时才拉模板与 Harness，
  // 不打开的人不会为它多付一次请求。
  // 工作流编辑器（A-404）：现在是主区里的视图，不再是弹窗。
  workflowEditor = createWorkflowEditor({
    request: api,
    notify: toast,
    onClose: () => setView('sessions'),
    onRunStarted: (runId, run) => sessionList.adoptLiveRun(runId, run),
  });
  triggersView = createTriggersView({
    request: api,
    notify: toast,
    onRunStarted: (runId, run) => sessionList.adoptLiveRun(runId, run),
  });
  /* Batch 4a：三个控制器接管自己的入口与事件，主入口不再逐个绑。 */
  /* Batch 4c：输入区控制器（附件 / 环境摘要 / composer 刷新）。 */
  channelsController = createChannelsController({
    state,
    ui,
    MAX_RENDER,
    TERMINAL,
    ROLE_TEXT,
    STEP_TEXT,
    stateTone,
    stepText,
    roleText,
    formatDuration,
    icon,
    downloadStepOutput,
    rawViewerDeps: { request: api, apiBlob, notify: toast, errorText: errText },
    copyText,
    modeName: sessionList.modeName,
    runText,
    decorateEvidence: (container, run) => evidenceController?.decorate(container, run),
    refreshEvidence: (container, run) => evidenceController?.refreshChips(container, run),
  });
  materialsController = createMaterialsController({
    request: api,
    apiBlob,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
  });
  budgetController = createBudgetController({
    request: api,
    state,
    ui,
    errorText: errText,
    notify: toast,
    onRunScopeUpdated: () => {
      if (state.run) runViewController?.refreshBudget?.();
    },
  });
  composerController = createComposerController({
    http: { showBoot, setConn },
    state,
    ui,
    notify: toast,
    errorText: errText,
    elem,
    extractLabel,
    openArtifact: (id) => artifactsController.openPreview(id),
    selectedHarnesses: sessionList.selectedHarnesses,
    isRunActive: sessionList.isRunActive,
    canSend: sessionList.canSend,
    basename,
    renderEmpty,
    syncRunControls: sessionList.syncRunControls,
    refreshPreflight: () => budgetController?.refresh(),
  });
  runActionsController = createRunActionsController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
    hideSheet,
    followRun: (id) => runStreamController.followRun(id),
    loadRun: (id, options) => runStreamController.loadRun(id, options),
    adoptLiveRun: (runId, run) => sessionList.adoptLiveRun(runId, run),
    applyRun: (run) => runViewController?.applyRun?.(run),
    askConfirm,
  });
  runActionsController.bind();
  guideController = createGuideController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    prefs,
    cwdKey: CWD_KEY,
    insidePath,
    autosizePrompt,
    refreshComposer: () => composerController.refresh(),
    renderHarnesses: sessionList.renderHarnesses,
    pruneSelection: sessionList.pruneSelection,
    hideSheet,
  });
  guideController.bind();
}

function createViewControllers() {
  artifactsController = createArtifactsController({
    request: api,
    notify: toast,
    errorText: errText,
    http: { showBoot, setConn },
    state,
    ui,
    harnessLabel,
    showSheet,
    hideSheet,
  });
  workspaceController = createWorkspaceController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    harnessLabel,
    runText,
    relativeTime,
    showSheet,
    hideSheet,
  });
  auditController = createAuditController({
    request: api,
    notify: toast,
    errorText: errText,
    http: { showBoot, setConn },
    token: () => state.token,
    state,
    ui,
    harnessLabel,
    showSheet,
    hideSheet,
    onOpenScores: () => scoresController?.open(),
  });
  artifactsController.bind();
  workspaceController.bind();
  auditController.bind();
  scoresController = createScoresController({
    request: api,
    errorText: errText,
    state,
    ui,
    harnessLabel,
    showSheet,
    hideSheet,
  });
  scoresController.bind();
  exportController = createExportController({
    request: api,
    apiBlob,
    notify: toast,
    errorText: errText,
    state,
    ui,
    elem,
    showSheet,
    hideSheet,
  });
  exportController.bind();
  evidenceController = createEvidenceController({
    request: api,
    apiBlob,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
    hideSheet,
    openArtifact: (id) => artifactsController.openPreview(id),
  });
  evidenceController.bind();
  projectsController = createProjectsController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    prefs,
    projectKey: PROJECT_KEY,
    cwdKey: CWD_KEY,
    maxSelect: MAX_SELECT,
    renderHarnesses: sessionList.renderHarnesses,
    refreshComposer: () => composerController.refresh(),
    renderHistory: sessionList.renderHistory,
    setMode: sessionList.setMode,
    openExport: (target) => exportController.open(target),
    showSheet,
    hideSheet,
  });
  projectsController.bind();
  runViewController = createRunViewController({
    request: api,
    apiBlob,
    notify: toast,
    errorText: errText,
    state,
    ui,
    prefs,
    PROJECT_KEY,
    TERMINAL,
    RUN_TEXT,
    channelsController,
    composerController,
    projectsController,
    firstLine,
    modeName: sessionList.modeName,
    runText,
    stepText,
    relativeTime,
    isRunActive: sessionList.isRunActive,
    loadRun: (id) => runStreamController.loadRun(id),
    renderHistory: sessionList.renderHistory,
    syncRunControls: sessionList.syncRunControls,
    refreshBoard: () => runStreamController.refreshBoard(),
    stopBoardRefresh: () => runStreamController.stopBoardRefresh(),
    trackActiveRun: sessionList.trackActiveRun,
    syncActiveRuns: sessionList.syncActiveRunsFromList,
    renderActiveRuns: sessionList.renderActiveRuns,
    showSheet,
    evidenceController,
    refreshStats: () => {
      if (ui.statsDialog?.open) auditController?.loadStats();
    },
  });
  runStreamController = createRunStreamController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    TERMINAL,
    composerController,
    runViewController,
    channelsController,
    askConfirm,
    canSend: sessionList.canSend,
    selectedHarnesses: sessionList.selectedHarnesses,
    rememberRun: sessionList.rememberRun,
    renderHistory: sessionList.renderHistory,
    autosizePrompt,
    setMode: sessionList.setMode,
    normalizeModeId: sessionList.normalizeModeId,
    showBoot,
    syncRunControls: sessionList.syncRunControls,
    adoptLiveRun: (runId, run) => sessionList.adoptLiveRun(runId, run),
    renderActiveRuns: sessionList.renderActiveRuns,
    syncThreadContext: (run) => threadContextController?.sync(run),
    confirmBudgetDetail: () => budgetController?.confirmDetail?.() || '',
    refreshRunScope: (run) => budgetController?.refreshRunScope?.(run),
  });
  threadContextController = createThreadContextController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    loadRun: (id) => runStreamController.loadRun(id),
  });
  compareController = createCompareController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
    hideSheet,
    formatDuration,
    runText,
  });
  compareController.bind();
  knowledgeController = createKnowledgeController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
    hideSheet,
    loadRun: (id) => runStreamController.loadRun(id),
  });
  knowledgeController.bind();
  createHarnessAndProjectControllers();
}

function createHarnessAndProjectControllers() {
  harnessesController = createHarnessesController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    elem,
    harnessById,
    trimVersion,
    modelLabel: sessionList.modelLabel,
    compatStatusOf: sessionList.compatStatusOf,
    compatTitleText: sessionList.compatTitleText,
    relativeTime,
    clampInt,
    renderHarnesses: sessionList.renderHarnesses,
    pruneSelection: sessionList.pruneSelection,
    refreshState: sessionList.refreshState,
    refreshComposer: () => composerController.refresh(),
    showSheet,
    hideSheet,
  });
  harnessesController.bind();
  settingsController = createSettingsController({
    request: api,
    apiBlob,
    notify: toast,
    errorText: errText,
    state,
    ui,
    prefs,
    clampInt,
    insidePath,
    applyTheme,
    renderHistory: sessionList.renderHistory,
    refreshComposer: () => composerController.refresh(),
    showSheet,
    hideSheet,
    localeKey: LOCALE_KEY,
    cwdKey: CWD_KEY,
    dirtyGuard,
  });
  settingsController.bind();
  doctorController = createDoctorController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    showSheet,
    hideSheet,
    openHarness: (id) => harnessesController.open(id),
    openSettings: () => settingsController.open(),
    loadRun: (id) => runStreamController.loadRun(id),
    refreshState: sessionList.refreshState,
  });
  doctorController.bind();
}

function bindNavigationEvents() {
  ui.navSessions?.addEventListener('click', () => setView('sessions'));
  ui.navWorkflows?.addEventListener('click', () => setView('workflows'));
  ui.navTriggers?.addEventListener('click', () => setView('triggers'));
  ui.qualityBtn?.addEventListener('click', () => runViewController.openQuality());
  // 输入材料（A-408）
  ui.materialsBtn?.addEventListener('click', () => materialsController.open());
  ui.materialsDialog?.addEventListener('close', () => materialsController.clearPreview());
  ui.materialsDone?.addEventListener('click', () => {
    // 预览用的是 createObjectURL 的 blob：关窗不释放就留到下次打开或整页刷新。
    // close 事件上也挂了清理，按钮/Esc/X 任意一条路径都能覆盖。
    materialsController.clearPreview();
    hideSheet(ui.materialsDialog);
  });
  ui.closeMaterials?.addEventListener('click', () => {
    materialsController.clearPreview();
    hideSheet(ui.materialsDialog);
  });
}

function bindInteractionEvents() {
  /* 项目与共享（P-309 / C02）：项目控制器接管入口与事件。 */
  // 未保存修改（UI-01）：三选一的按钮与 Esc 统一在 unsaved.js 里绑一次。
  bindUnsavedDialog();
  // 危险操作确认（UI-01）：同一套 dialog 与按钮顺序。
  bindConfirmDialog();
  // 所有带 data-close 的弹窗 X 走同一条委托（见文件末尾）。
  bindDialogDismiss();
  // 运行工具栏「更多」菜单（续跑 / 存为模板 / 分支 / 导出）。
  bindRunMoreMenu();

  /* 导出（P-307）：由 export 控制器接管。 */
  /* 续跑 / 分支 / 存为模板：由 run-actions 控制器接管。 */

  ui.recoveryApply?.addEventListener('click', () => runViewController.applyRecovery());
  ui.recoveryDrop?.addEventListener('click', () => runViewController.dropRecovery());
  ui.closeQuality?.addEventListener('click', () => ui.qualityDialog.close());
  ui.qualityDone?.addEventListener('click', () => ui.qualityDialog.close());
  ui.boardBtn.addEventListener('click', () => {
    runAction(() => runStreamController.openBoard(), { label: '打开黑板' });
  });
  ui.closeBoard.addEventListener('click', () => runStreamController.closeBoard());
  ui.boardDone.addEventListener('click', () => runStreamController.closeBoard());
  ui.boardDialog.addEventListener('close', () => {
    state.boardOpen = false;
    runStreamController.stopBoardRefresh();
  });
  ui.copyBoard.addEventListener('click', () => {
    const text = ui.boardBody.textContent.trim();
    if (text) copyText(text, ui.copyBoard);
  });
  ui.newBtn.addEventListener('click', () => {
    // 不预设工作空间（置空）：没指定目录的会话归入「无归属会话」。
    sessionList.startNewSession('');
  });

  ui.prompt.addEventListener('input', () => {
    autosizePrompt();
    composerController.refresh();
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
    runStreamController.send();
  });

  ui.roundsInput.addEventListener('change', () => {
    const raw = ui.roundsInput.value.trim();
    const parsed = Number.parseInt(raw, 10);
    // 非法输入不再静默回到 4：保留上一次合法值，并把范围提示标红一会儿。
    const valid = Number.isFinite(parsed) && parsed >= 1 && parsed <= 12 && String(parsed) === raw;
    if (!valid) {
      ui.roundsInput.value = String(state.rounds);
      ui.roundsInput.setAttribute('aria-invalid', 'true');
      ui.roundsHint?.classList.add('is-error');
      window.setTimeout(() => {
        ui.roundsInput.removeAttribute('aria-invalid');
        ui.roundsHint?.classList.remove('is-error');
      }, 1600);
      return;
    }
    state.rounds = parsed;
    ui.roundsInput.value = String(parsed);
    composerController.refresh();
  });

  ui.synthToggle.addEventListener('change', () => {
    state.synthesize = ui.synthToggle.checked;
    composerController.refresh();
  });

  ui.synthBy.addEventListener('change', () => {
    state.synthesizerId = ui.synthBy.value;
  });

  // 完全访问不再写设置：这里只记录「本次」的意图，发送前还会再确认一次。
  // 不发请求、不重新探测，也就不会出现「勾一下就把全局权限打开了」。
  ui.fullAccessToggle.addEventListener('change', () => {
    state.fullAccess = ui.fullAccessToggle.checked;
  });

  /* 设置与工作目录：由 settings 控制器接管（事件在它自己的 bind 里）。 */

  /* 使用指南（含快速开始）：由 guide 控制器接管。 */

  ui.roArtifacts?.addEventListener('click', () => {
    runAction(() => artifactsController.open(), { label: '打开产物' });
  });

  ui.harnessMore.addEventListener('click', () => {
    state.showMissing = !state.showMissing;
    sessionList.renderHarnesses();
    composerController.refresh();
  });

  // 这个按钮现在是「折叠/展开」的切换开关：宽屏折叠后侧栏收成窄条，
  // 把手还是它自己，只能靠它展开回来。窄屏下另有一个工具栏按钮兜底。
  // 会话配置折叠：记住用户的选择；「新建会话」从属于这一栏，随之一起收起/展开。
  if (ui.sessionSetup) {
    ui.sessionSetup.open = prefs.get(SESSION_SETUP_KEY, '1') !== '0';
    ui.sessionSetup.addEventListener('toggle', () =>
      prefs.set(SESSION_SETUP_KEY, ui.sessionSetup.open ? '1' : '0'),
    );
  }
  ui.hideSidebar.addEventListener('click', () => toggleSidebar());
  ui.showSidebar.addEventListener('click', () => toggleSidebar(false));
  // 工作流 / 触发器在窄屏不显示公共工具栏，页头各有一个只在窄屏露面的
  // 展开侧栏入口：否则侧栏自动收起后进得了这两页却出不去（也没法开指南）。
  for (const button of document.querySelectorAll('[data-open-sidebar]')) {
    button.addEventListener('click', () => toggleSidebar(false));
  }
  ui.scrim.addEventListener('click', () => toggleSidebar(true));

  ui.refreshHarness.addEventListener('click', async () => {
    ui.refreshHarness.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST', timeout: 120_000 });
      state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
      sessionList.pruneSelection();
      sessionList.renderHarnesses();
      composerController.refresh();
      toast(t('已重新探测本机 Harness。'));
    } catch (error) {
      if (error.code !== 'unauthorized') toast(errText(error), 'error');
    } finally {
      ui.refreshHarness.disabled = false;
    }
  });

  /* Harness 新增与详情：由 harnesses 控制器接管（事件在它自己的 bind 里）。 */
}

function bindGlobalEvents() {
  composerController.bind();
  bindGlobalKeys();

  ui.synthesis.addEventListener('toggle', () => {
    if (!ui.synthesis.open) state.synthTouched = true;
  });
  ui.copySynth.addEventListener('click', () => {
    const raw = state.synth?.text ? stripKnowledgeBlocks(state.synth.text) : ui.synthBody.textContent;
    copyText(raw, ui.copySynth);
  });

  document.addEventListener('keydown', (event) => {
    // 弹窗打开时快捷键让位（与 bindGlobalKeys 同一条规则）：否则在设置/确认框里
    // 按 Ctrl+Enter 会把弹窗背后输入框里的指令发出去（R2-03）。
    if (document.querySelector('dialog[open]')) return;
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key === 'Enter') {
      event.preventDefault();
      runStreamController.send();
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
    runStreamController.stopStream();
    runViewController.stopHistoryWatch();
  });
}

function bindEvents() {
  createSessionControllers();
  createViewControllers();
  bindNavigationEvents();
  bindInteractionEvents();
  bindGlobalEvents();
}

/**
 * 重开窗口 / 切换语言后接回正在跑的那一次协作。
 *
 * 没有这段逻辑时，重开窗口 / 刷新页面只会看到空舞台，而后台其实还在跑；
 * 语言切换要重载页面，也就必须先把现场恢复回来。
 */
async function restoreActiveRun() {
  // P1-2：刷新/重连后先恢复全部活跃 run 的观察集合，再把最新的那条铺到舞台。
  const actives = state.runs.filter(
    (run) =>
      run.state === 'QUEUED' ||
      run.state === 'RUNNING' ||
      run.state === 'RETRYING' ||
      run.state === 'PENDING',
  );
  if (!actives.length) return;
  sessionList.syncActiveRunsFromList(state.runs);
  const active = actives[0];
  try {
    const data = await api(`/api/runs/${encodeURIComponent(active.id)}`);
    runStreamController.beginRun(data.run);
    // 认领这一条：beginRun 里的 applyRun 跑在 liveRunId 赋值之前，控件那一轮算出来是
    // 「没在跑」；adoptLiveRun 会补一次刷新，否则接回现场的头一秒发送按钮是亮的。
    sessionList.adoptLiveRun(active.id);
    // 第 2 轮起的话题：把此前各轮的对话历史接回来（异步，自带失败诊断）。
    runStreamController.hydrateThread(active.id);
    for (const step of Array.isArray(data.run?.steps) ? data.run.steps : []) {
      // 思考过程先回填：只回填正文的话，折叠块会因 thinkingLength>0 显示却点开是空的。
      const think = (data.thinkingOutputs && data.thinkingOutputs[step.id]) || '';
      if (think) channelsController.appendChunk(step.id, think, 'think');
      const text = (data.outputs && data.outputs[step.id]) || '';
      if (!text) continue;
      channelsController.replaceChannelText(step.id, text);
      // 服务端每步只回 6000 字符，后续流式只推增量：不标一句，
      // 重载后中间那段会凭空消失，看的人以为模型就是从这里开始写的。
      if (text.length >= RESTORE_LIMIT) {
        channelsController.appendChunk(
          step.id,
          `\n\n${t('…（重载前的输出只带回了前 {n} 字符，前面的部分在会话文件里）', { n: RESTORE_LIMIT })}`,
        );
      }
    }
    if (data.synthesisThinking) channelsController.appendSynth(data.synthesisThinking, 'think');
    if (data.synthesisOutput) {
      channelsController.appendSynth(data.synthesisOutput);
      ui.copySynth.disabled = false;
    }
    if (!TERMINAL.has(data.run.state)) runStreamController.followRun(active.id);
    else runViewController.settleRunUI(data.run, { silent: true });
  } catch {
    // 接不回现场也不能当没发生过：这一轮在服务端还跑着，界面上却是一张空舞台，
    // 发送按钮会亮着，用户很容易再发一条。锁住底栏，并把原因说出来。
    sessionList.adoptLiveRun(active.id);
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
    showBoot(t('启动信息缺失'), t('从托盘菜单退出 icolink，再重新打开就行。'), true);
    return;
  }

  showBoot(t('正在连接本地服务'), t('读取 Harness 列表…'), false);
  try {
    const data = await api('/api/state');
    // 先定语言再落地状态：applyState 会渲染项目分组等动态文案，
    // 晚于它的 localizeDom 只能救静态 DOM，救不回已经拼好的动态文本。
    const locale = data.settings?.locale === 'en' ? 'en' : 'zh';
    if (locale !== getLocale()) {
      setLocale(locale);
      prefs.set(LOCALE_KEY, locale);
    }
    sessionList.applyState(data);
    localizeDom();
    applyTheme(state.settings.theme);
    sessionList.renderModes();
    sessionList.renderHarnesses();
    sessionList.renderHistory();
    composerController.refresh();
    // 先把可能还在跑的会话接回来，再撤遮罩。反过来会留一帧「遮罩已消失、
    // 发送按钮是亮的」，而服务端其实还在跑上一轮 —— 那一帧足够点出一条新指令。
    // 没有进行中的会话时它是同步返回的，不额外多花一个来回。
    await restoreActiveRun();
    hideBoot();
    // P2-19/P2-20：启动完成、token 就绪后再拉更新状态并低频轮询；徽标已由
    // /api/state 的 update 字段初始化。
    settingsController?.startUpdateWatch?.();
    // 上次停在哪个目的地就回到哪里。放在遮罩撤掉之后：编辑器会自己拉模板，
    // 让它跟首屏并行，而不是先把窗口挡住再加载。
    setView(prefs.get(VIEW_KEY, 'sessions'));
    // 恢复提示不挡住启动：慢一点出现也比让用户盯着遮罩强。
    runViewController.loadRecovery().catch((error) => noteBackgroundError('恢复提示加载', error));
    composerController.refresh();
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
        if (state.run) channelsController.syncChannelLayout(state.run);
      }, 120);
    });
  } catch (error) {
    if (error.code === 'unauthorized') return;
    showBoot(t('连不上本地服务'), errText(error) || t('从托盘菜单「退出 icolink」后再重新打开试试。'), true);
  }
}

/* ── 弹窗统一关闭（data-close） ──────────────────────────
   静态 X 的点击过去分散在十几个控制器里，漏绑一个就是一个死按钮。
   这里只做一件事：点到带 data-close 的按钮，就关掉它所在的那个 dialog。
   各控制器原有的关闭监听（清理预览、停轮询）仍会先执行；这里用 open 判定
   避免重复关闭。确认/未保存这类必须二选一的 dialog 不放 data-close。 */
function bindDialogDismiss() {
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest('[data-close]');
    if (!button) return;
    const dialog = button.closest('dialog');
    if (dialog?.open) dialog.close();
  });
}

/* ── 桌面应用外壳 ────────────────────────────────────────
   只有 Electron 窗口里才存在这个桥；拿不到桥时整段跳过，
   界面按普通卡片布局渲染，不会因此空白。 */
const desktopBridge = window.icolinkDesktop;
let desktopChromeBound = false;

function applyDesktopChrome(desktop) {
  // 只装一次：调用入口只有 createShell().start()；幂等守卫留给以后可能的
  // 再次初始化——绑两次会让 toggleMaximize 连发两次 IPC（最大化后立刻又还原）。
  if (desktopChromeBound) return;
  const isMac = desktop.platform === 'darwin';
  document.body.classList.add('is-app');
  // 平台分流：macOS 用 Electron 的原生交通灯（titleBarStyle: hiddenInset），
  // 不显示 Windows 风格的自绘最小化/最大化/关闭按钮；Windows 保持不变。
  if (isMac) document.body.classList.add('is-mac');
  // macOS 关于区补充：Gatekeeper 首次打开说明与「打包版需手动下载 mac 包更新」。
  if (isMac) {
    const macNote = document.getElementById('mac-about-note');
    if (macNote) macNote.hidden = false;
  }
  const controls = document.getElementById('win-controls');
  const minBtn = document.getElementById('win-min');
  const maxBtn = document.getElementById('win-max');
  const closeBtn = document.getElementById('win-close');
  if (!controls || !minBtn || !maxBtn || !closeBtn) return;
  desktopChromeBound = true;

  if (!isMac) {
    controls.hidden = false;
    minBtn.addEventListener('click', () => desktop.minimize());
    maxBtn.addEventListener('click', () => desktop.toggleMaximize());
    closeBtn.addEventListener('click', () => desktop.close());
  }

  const sync = (maximized) => {
    document.body.classList.toggle('is-maximized', Boolean(maximized));
    const label = maximized ? t('还原') : t('最大化');
    maxBtn.setAttribute('aria-label', label);
    maxBtn.title = label;
  };
  if (typeof desktop.onMaximizedChange === 'function') desktop.onMaximizedChange(sync);
  if (typeof desktop.onFullScreenChange === 'function') {
    desktop.onFullScreenChange((fullScreen) => {
      document.body.classList.toggle('is-fullscreen', Boolean(fullScreen));
    });
  }
  if (typeof desktop.ready === 'function') desktop.ready();
}
