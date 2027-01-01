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
import { createPlannerOnboardingController } from './controllers/planner-onboarding.js';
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
import { createPlanCardController } from './controllers/plan-card.js';
import { createDoctorController } from './controllers/doctor.js';
import { createThreadContextController } from './controllers/thread-context.js';
import { createSessionList } from './session-list.js';
import { createWorkbench } from './controllers/workbench.js';
import { createApprovalService } from './approval-service.js';
import { createApprovalCards } from './controllers/approval-cards.js';
import { createAskUserCards } from './controllers/ask-user-cards.js';
import { createInboxController } from './controllers/inbox.js';
import { createBlackboardSummary } from './controllers/blackboard-summary.js';
import { createCollabTimeline } from './controllers/collab-timeline.js';
import { createSteerController } from './controllers/steer.js';

let ui, state, store, prefs;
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
  planCardController = null,
  runStreamController = null,
  workbenchController = null,
  doctorController = null,
  threadContextController = null,
  sessionList = null;
let approvalCards = null,
  askUserCards = null,
  inboxController = null,
  blackboardSummary = null,
  collabTimeline = null,
  steerController = null,
  plannerOnboardingController = null;
let currentView = '',
  switchingView = false;
let lastInboxRunSig = '';

/** 只提取会影响收件箱派生条目（审批/决定/预算/人工复核/失败）的运行字段，避免流式更新造成轮询风暴。 */
function inboxRunSignature(run) {
  const approvals = Array.isArray(run?.approvals) ? run.approvals : [];
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  return JSON.stringify([
    run?.id || '',
    run?.state || '',
    run?.outcome || '',
    run?.decisionGate?.pending ? 'decision-pending' : '',
    run?.budget?.paused ? 'budget-paused' : '',
    approvals.map((approval) => `${approval?.nodeId || ''}:${approval?.status || ''}`),
    tasks.filter((task) => task?.needsHuman === true).map((task) => task.id),
    steps.map((step) => {
      const reviews = Array.isArray(step?.reviews) ? step.reviews : [];
      return `${step?.id || ''}:${step?.needsHuman ? 1 : 0}:${reviews.length}:${reviews
        .map((review) => review?.status || '')
        .join('+')}`;
    }),
  ]);
}

function refreshInboxOnRunChange(run) {
  const sig = inboxRunSignature(run);
  if (sig === lastInboxRunSig) return;
  lastInboxRunSig = sig;
  inboxController?.scheduleCountRefresh?.();
}

/** 工作目录切换后同步所有读取 state.cwd 的组件（composer 标签 / 侧栏状态分组 / Workbench / 预检）。 */
function syncCwdChrome() {
  composerController?.refresh?.();
  sessionList?.refreshCwd?.();
  workbenchController?.refreshCwd?.();
  projectsController?.render?.();
}

export function createShell(ctx) {
  ({
    ui,
    state,
    store,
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
let railThemeSeq = 0;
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
    // ⌘1/2/3 切目的地：会话 / 右侧工作流模板抽屉 / 自动化总览。
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const target = { 1: 'sessions', 2: 'workflows', 3: 'triggers' }[event.key];
      if (target === 'sessions') {
        event.preventDefault();
        activateSessions().catch((error) => toast(errText(error), 'error'));
      } else if (target === 'triggers') {
        event.preventDefault();
        if (triggersView?.isOpen?.()) {
          triggersView.requestClose().catch((error) => toast(errText(error), 'error'));
        } else {
          openAutomationDrawer().catch((error) => toast(errText(error), 'error'));
        }
      } else if (target) {
        event.preventDefault();
        setView(target);
      }
    }
  });
}

/* ── 侧边栏 ─────────────────────────────────────────────── */

function toggleSidebar(force, persist = true) {
  const collapsed =
    typeof force === 'boolean' ? force : !ui.window.classList.contains('is-sidebar-collapsed');
  ui.window.classList.toggle('is-sidebar-collapsed', collapsed);
  // 窄屏折叠是整块移出画面，没这个按钮就再也叫不出来了；宽屏折叠后侧栏也收起，
  // 只留最左图标栏，同样需要这个按钮把它展开回来。
  ui.showSidebar.hidden = !collapsed;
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
  // 侧栏收起后里面的菜单/弹层不可见也不可点：一并收掉，避免残留打开状态与越界元素。
  if (collapsed) {
    setNewMenu(false);
    closeInbox();
    closeComposerPopovers();
  }
}

/** 空状态不再放说明或首次使用卡片：内容统一在 ? 使用指南里。 */
function renderEmpty() {
  // 空会话主区只承载克制的首次引导卡（非模态、可跳过）；没有引导时保持为空。
  plannerOnboardingController?.render?.();
}

/** 当前视图的「未保存守卫」。没有守卫或没有改动就返回 null。 */
function dirtyGuard() {
  if (currentView === 'sessions') return workbenchController?.dirtyGuard?.() || null;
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
    [ui.composer, 'sessions'],
    [ui.graphPane, 'sessions'],
    [ui.workbenchSplitter, 'sessions'],
  ];
  for (const [element, view] of panes) {
    if (element) element.hidden = view !== next;
  }
  const buttons = {
    sessions: ui.navSessions,
  };
  for (const [key, button] of Object.entries(buttons)) {
    if (!button) continue;
    if (key === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  prefs.set(VIEW_KEY, next);
  // 会话是唯一主视图；自动化总览与知识库都是覆盖在其上的低层级抽屉。
  ui.skipLink?.setAttribute('href', '#stage');
}

function enterView(next) {
  if (next === 'sessions') {
    composerController.refresh();
    runViewController.refreshHistory();
  }
  workbenchController?.onView?.(next);
}

/**
 * 切换目的地。会话是唯一主视图：右侧工作台承载工作流运行图/草稿/模板库，
 * 自动化总览与知识库是覆盖在会话上方的低层级抽屉（不换页）。
 * 旧 `workflows` 深链重定向到会话 + 右侧模板库；旧 `triggers` 深链打开总览抽屉。
 */
async function setView(name) {
  const legacyWorkflows = name === 'workflows';
  const legacyTriggers = name === 'triggers';
  const next = 'sessions';
  if (switchingView) return;
  if (legacyTriggers) {
    if (currentView && currentView !== 'sessions') await setView('sessions');
    triggersView?.open();
    return;
  }
  if (!legacyWorkflows && next === currentView) return;
  // 未保存询问与随后的保存/放弃都算「正在切换」：否则在询问或保存返回前再点一次导航，
  // 会叠出第二个守卫并重复保存（R2-13）。
  switchingView = true;
  try {
    if (currentView !== next && !(await confirmLeaveCurrentView())) return;
    // 真正离开工作流时再收手势与轮询：取消切换不能把编辑器停掉。
    if (currentView === 'sessions' && next !== 'sessions') workflowEditor?.suspend?.();
    currentView = next;
    document.body.dataset.view = next;
    applyViewChrome(next);
    enterView(next);
    if (legacyWorkflows) {
      await workbenchController?.openLibrary?.(true);
    }
  } catch (error) {
    // 放弃修改（重新拉模板）等步骤失败：留在原视图、保留草稿，把原因说出来（R2-13）。
    toast(errText(error), 'error');
  } finally {
    switchingView = false;
  }
}

async function activateSessions() {
  if (triggersView?.isOpen?.()) {
    const closed = await triggersView.requestClose();
    if (!closed) return;
  }
  knowledgeController?.close?.();
  closeInbox();
  setNewMenu(false);
  closeComposerPopovers();
  await setView('sessions');
}

async function openAutomationDrawer(focusId = '') {
  inboxController?.close?.({ restoreFocus: false });
  knowledgeController?.close?.();
  setNewMenu(false);
  closeComposerPopovers();
  if (document.body.dataset.view && document.body.dataset.view !== 'sessions') {
    await setView('sessions');
  }
  triggersView?.open?.(focusId ? { focusId } : undefined);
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
    getWorkbenchController: () => workbenchController,
    getPlanCardController: () => planCardController,
  });

  ui.sendBtn.addEventListener('click', () => runStreamController.send());
  ui.stopBtn.addEventListener('click', () => runStreamController.cancelRun());
  // 工作流编辑器（A-404）：懒加载在第一次打开时才拉模板与 Harness，
  // 不打开的人不会为它多付一次请求。
  // 工作流编辑器（A-404）：现在是主区里的视图，不再是弹窗。
  workflowEditor = createWorkflowEditor({
    request: api,
    notify: toast,
    onClose: () => workbenchController?.enterRunMode?.(),
    onRunStarted: (runId, run) => {
      sessionList.adoptLiveRun(runId, run);
      workbenchController?.onWorkflowRunStarted?.(runId, run);
    },
    onEvent: (type, payload) => workbenchController?.wbEdit?.handleEditorEvent?.(type, payload),
    onChange: (snapshot) => workbenchController?.wbEdit?.handleEditorChange?.(snapshot),
    onSelection: (nodeId, node) => workbenchController?.wbEdit?.handleEditorSelection?.(nodeId, node),
  });
  triggersView = createTriggersView({
    request: api,
    notify: toast,
    onRunStarted: (runId, run) => sessionList.adoptLiveRun(runId, run),
    getDraft: () => {
      const p = state.draftPlan;
      if (!p?.draft?.id || ['abandoned', 'running', 'ended', 'error'].includes(p.phase)) return null;
      return p.draft;
    },
    getConfig: () => ({
      budget: state.settings?.budget || {},
      sandboxMode: state.settings?.sandbox?.mode || 'off',
    }),
    openRun: (runId) => runStreamController?.loadRun?.(runId),
    // 抽屉覆盖工作台时暂停编辑器轮询（运行本身不停），关闭后恢复。
    onOpen: () => workflowEditor?.suspend?.(),
    onClose: () => workflowEditor?.resumePolling?.(),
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
    harnessLabel,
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
    clearDraftSelection: () => planCardController?.clearSelectedNode?.(),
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
    refreshComposer: () => syncCwdChrome(),
    renderHarnesses: sessionList.renderHarnesses,
    pruneSelection: sessionList.pruneSelection,
    hideSheet,
  });
  guideController.bind();
}

// eslint-disable-next-line max-lines-per-function -- 控制器装配集中在一处保持接线一致。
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
    harnessLabel,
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
  const approvalServiceRef = createApprovalService({
    request: api,
    onSettled: ({ runId, data }) => {
      const run = data?.run;
      if (run?.id && state.run?.id === run.id) {
        runViewController?.applyRun?.(run);
      }
      if (runId && state.run?.id === runId && !run) {
        void runStreamController?.refreshActiveRun?.(runId);
      }
      void inboxController?.refreshQuiet?.();
    },
  });
  runViewController = createRunViewController({
    request: api,
    apiBlob,
    onRunUpdated: (run) => {
      approvalCards?.setRun(run, workbenchController?.getCurrentGraphView?.() || null);
      askUserCards?.setRun(run);
      blackboardSummary?.show(run?.id || '', run);
      collabTimeline?.show(run?.id || '', run);
      steerController?.show(run);
      refreshInboxOnRunChange(run);
    },
    harnessLabel,
    onRunSettled: (run) => {
      approvalCards?.setRun(run, workbenchController?.getCurrentGraphView?.() || null);
      askUserCards?.setRun(run);
      blackboardSummary?.show(run?.id || '', run);
      blackboardSummary?.refresh?.({ force: true });
      collabTimeline?.show(run?.id || '', run);
      collabTimeline?.refresh?.({ force: true });
      steerController?.show(run);
      refreshInboxOnRunChange(run);
    },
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
    showSheet,
    evidenceController,
    refreshStats: () => {
      if (ui.statsDialog?.open) auditController?.loadStats();
    },
  });
  planCardController = createPlanCardController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    harnessLabel,
    refreshComposer: () => composerController?.refresh?.(),
    onDraftSelection: (nodeId) => workbenchController?.syncDraftSelection?.(nodeId),
    onInlineEditChange: () => workbenchController?.onInlineEditChange?.(),
    hasUnsavedRightEdit: (nodeId) => workbenchController?.hasUnsavedRightEdit?.(nodeId) === true,
    warnUnsavedRightEdit: () => workbenchController?.warnUnsavedRightEdit?.(),
    shouldAdoptDraftEvents: () => workbenchController?.shouldAdoptDraftEvents?.() === true,
    openPlannerSettings: () => {
      if (settingsController?.openPlanner) settingsController.openPlanner();
      else settingsController?.open?.();
    },
    onDraftReady: () => {
      composerController.refresh();
    },
    onDraftUpdated: () => {
      workbenchController?.onDraftUpdated?.();
      composerController?.refresh?.();
    },
    onDraftAbandoned: () => {
      composerController.refresh();
      workbenchController?.onDraftAbandoned?.();
    },
    onDraftCleared: () => {
      composerController.refresh();
      workbenchController?.onDraftCleared?.();
    },
    onSourceRunUpdated: (run) => {
      if (run?.id && state.run?.id === run.id) runViewController?.applyRun?.(run);
      composerController.refresh();
    },
    onRunStarted: (data) => {
      const run = data.run;
      if (!run?.id) return;
      runStreamController.beginRun(run);
      sessionList.adoptLiveRun(run.id, run);
      runStreamController.followRun(run.id);
      if (Number(run.turn) > 1) runStreamController.hydrateThread(run.id);
      budgetController?.refreshRunScope?.(run);
      composerController.refresh();
    },
  });
  planCardController.bind();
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
    planCard: planCardController,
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
    syncThreadContext: (run) => threadContextController?.sync(run),
    confirmBudgetDetail: () => budgetController?.confirmDetail?.() || '',
    refreshRunScope: (run) => budgetController?.refreshRunScope?.(run),
    onStreamEvent: (event) => workbenchController?.handleStreamEvent?.(event),
    onRunShown: (run) => workbenchController?.onRunShown?.(run),
    onRunCleared: () => {
      approvalCards?.clear?.();
      askUserCards?.clear?.();
      blackboardSummary?.clear?.();
      collabTimeline?.clear?.();
      steerController?.clear?.();
      workbenchController?.onRunCleared?.();
    },
    onStreamStart: (runId) => workbenchController?.onStreamStart?.(runId),
    tryDraftCommand: (text) => workbenchController?.wbEdit?.tryDraftCommand?.(text) || { handled: false },
  });
  workbenchController = createWorkbench({
    store,
    state,
    ui,
    prefs,
    api,
    apiBlob,
    toast,
    errText,
    harnessLabel,
    getRunStream: () => runStreamController,
    getWorkflowEditor: () => workflowEditor,
    loadRun: (id) => runStreamController.loadRun(id),
    onDraftNodeSelected: (nodeId) => planCardController?.setSelectedNode?.(nodeId, { source: 'graph' }),
    getDraftSelectedNode: () => planCardController?.getSelectedNodeId?.() || '',
    getInlineEditingNodeId: () => planCardController?.getInlineEditingNodeId?.() || '',
    closePlanInlineEdit: (nodeId, opts) => planCardController?.closeInlineEditFor?.(nodeId, opts),
    clearDraftNodeSelection: () => planCardController?.clearSelectedNode?.(),
    applyDraftData: (data, options) => planCardController?.adoptDraftData?.(data, options),
    onDraftStreamEvent: (event) => planCardController?.handleDraftEvent?.(event),
  });
  approvalCards = createApprovalCards({
    host: document.getElementById('approval-cards'),
    approvalService: approvalServiceRef,
    onRefreshRun: (runId) => {
      if (state.run?.id === runId) void runStreamController?.refreshActiveRun?.(runId);
    },
    onLocate: (nodeId) => {
      if (state.run?.id) workbenchController?.openBlackboard?.(state.run.id, nodeId);
    },
    onPendingChange: () => {
      inboxController?.scheduleCountRefresh?.();
    },
  });
  askUserCards = createAskUserCards({
    host: document.getElementById('ask-user-cards'),
    request: api,
    onRefreshRun: (runId) => {
      if (state.run?.id === runId) void runStreamController?.refreshActiveRun?.(runId);
    },
    onApplyRun: (run) => {
      if (run?.id && state.run?.id === run.id && runViewController?.applyRun) {
        runViewController.applyRun(run);
        return true;
      }
      return false;
    },
    onLocate: (nodeId) => {
      if (state.run?.id) workbenchController?.openBlackboard?.(state.run.id, nodeId);
    },
    onPendingChange: () => {
      inboxController?.scheduleCountRefresh?.();
    },
  });
  blackboardSummary = createBlackboardSummary({
    host: document.getElementById('finding-summary'),
    request: api,
    getGraphView: () => workbenchController?.getCurrentGraphView?.() || null,
    getOutputs: () => {
      const outputs = {};
      for (const [stepId, channel] of state.channels?.entries?.() || []) {
        if (channel?.text) outputs[stepId] = channel.text;
      }
      return outputs;
    },
    onOpenBlackboard: (runId, nodeId) => {
      const opened = workbenchController?.openBlackboard?.(runId, nodeId);
      if (!opened) toast(t('当前没有可定位的节点'), 'error');
    },
  });
  collabTimeline = createCollabTimeline({
    host: document.getElementById('collab-timeline'),
    request: api,
  });
  steerController = createSteerController({
    host: document.getElementById('steer-box'),
    request: api,
    notify: toast,
    errorText: errText,
    onAppliedRun: (run) => {
      if (run?.id && state.run?.id === run.id && runViewController?.applyRun) {
        runViewController.applyRun(run);
      }
    },
  });
  steerController.bind();
  inboxController = createInboxController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    approvalService: approvalServiceRef,
    onOpenRun: async (runId) => {
      try {
        await runStreamController.loadRun(runId);
        return true;
      } catch (error) {
        if (error?.status === 404 || error?.code === 'run_missing') return false;
        throw error;
      }
    },
    onOpenAutomation: (automationId) => {
      void openAutomationDrawer(automationId);
    },
    onRunChanged: (runId) => {
      if (runId && state.run?.id === runId) void runStreamController?.refreshActiveRun?.(runId);
    },
    onRecoveryApply: () => ui.recoveryApply?.click?.(),
    onRecoveryDrop: () => ui.recoveryDrop?.click?.(),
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
    closeAutomation: async () =>
      triggersView?.isOpen?.() ? triggersView.requestClose({ restoreFocus: false }) : true,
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
    refreshWorkspace: () => syncCwdChrome(),
    showSheet,
    hideSheet,
    localeKey: LOCALE_KEY,
    cwdKey: CWD_KEY,
    dirtyGuard,
  });
  settingsController.bind();
  plannerOnboardingController = createPlannerOnboardingController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    refreshComposer: () => composerController?.refresh?.(),
    openPlannerSettings: () => settingsController?.openPlanner?.(),
  });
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
  ui.navSessions?.addEventListener('click', () => {
    activateSessions().catch((error) => toast(errText(error), 'error'));
  });
  ui.navTriggers?.addEventListener('click', () => {
    if (triggersView?.isOpen?.()) {
      triggersView.requestClose().catch((error) => toast(errText(error), 'error'));
      return;
    }
    openAutomationDrawer().catch((error) => toast(errText(error), 'error'));
  });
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

/* ── 新外壳：极窄图标栏 / 侧栏搜索与筛选 / 输入区弹出层 ── */

function setPopover(button, panel, open) {
  if (!panel) return;
  panel.hidden = !open;
  button?.setAttribute('aria-expanded', open ? 'true' : 'false');
  button?.classList.toggle('is-open', open);
}

function closeComposerPopovers(except = null) {
  if (except !== ui.harnessPopover) setPopover(ui.harnessPickerBtn, ui.harnessPopover, false);
}

function setNewMenu(open) {
  const menu = ui.newMenu;
  if (!menu) return;
  menu.hidden = !open;
  ui.newBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.newBtn?.classList.toggle('is-open', open);
  if (open) {
    const first = menu.querySelector('button:not([hidden]):not([disabled])');
    first?.focus();
  }
}

function closeInbox() {
  if (inboxController) {
    if (inboxController.isOpen()) inboxController.close();
    return;
  }
  const hadFocus = ui.inboxPanel?.contains(document.activeElement);
  if (ui.inboxPanel) ui.inboxPanel.hidden = true;
  if (ui.inboxOverlay) ui.inboxOverlay.hidden = true;
  ui.railInbox?.setAttribute('aria-expanded', 'false');
  if (hadFocus) ui.railInbox?.focus();
}

function setSidebarFilter(open) {
  if (!ui.historyFilterPop) return;
  ui.historyFilterPop.hidden = !open;
  ui.historyFilterToggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.historyFilterToggle?.classList.toggle('is-open', open);
}

function clearSidebarFilters() {
  const hadSearch = Boolean(
    (state.historySearch?.active && state.historySearch.query) || ui.historySearch?.value.trim(),
  );
  if (hadSearch && ui.historySearch) {
    ui.historySearch.value = '';
    ui.historySearch.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (ui.modeFilter) ui.modeFilter.value = '';
  if (ui.historyProject) ui.historyProject.value = '';
  if (ui.historyFrom) ui.historyFrom.value = '';
  if (ui.historyTo) ui.historyTo.value = '';
  // 值全部归零后只触发一次变更：有搜索时按清空后的条件重查，否则直接重绘（含筛选圆点）。
  if (ui.modeFilter) ui.modeFilter.dispatchEvent(new Event('change', { bubbles: true }));
  else sessionList?.renderHistory?.();
}

async function toggleRailTheme() {
  const root = document.documentElement;
  const previous = state.settings?.theme || 'system';
  const resolved =
    root.dataset.theme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = resolved === 'dark' ? 'light' : 'dark';
  const applyLocal = (theme) => {
    applyTheme(theme === 'system' ? '' : theme);
    if (state.settings) state.settings = { ...state.settings, theme };
  };
  const seq = ++railThemeSeq;
  applyLocal(next);
  try {
    const data = await api('/api/settings', { method: 'PATCH', body: { theme: next } });
    // 连续快速切换时只认最后一次响应，避免旧响应把主题改回去。
    if (seq !== railThemeSeq) return;
    if (data?.settings && state.settings) {
      applyLocal(['light', 'dark'].includes(data.settings.theme) ? data.settings.theme : next);
    }
  } catch (error) {
    if (seq !== railThemeSeq) return;
    if (error?.code !== 'unauthorized') {
      applyLocal(['light', 'dark'].includes(previous) ? previous : 'system');
      toast(errText(error), 'error');
    }
  }
}

function bindShellChromeEvents() {
  // 主区顶部「＋ 新建」：新建会话 / 空白流程 / 从模板开始（唯一新建入口）。
  ui.newBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    const open = ui.newMenu?.hidden !== false;
    closeComposerPopovers();
    closeInbox();
    setNewMenu(open);
  });
  ui.newMenu?.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      window.setTimeout(() => {
        if (document.querySelector('dialog[open]')) return;
        if (ui.newMenu.contains(document.activeElement)) return;
        if (document.activeElement === ui.newBtn) return;
        setNewMenu(false);
      }, 0);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const list = [...ui.newMenu.querySelectorAll('button:not([hidden]):not([disabled])')];
    if (!list.length) return;
    event.preventDefault();
    const current = list.indexOf(document.activeElement);
    let next = current;
    if (event.key === 'ArrowDown') next = (current + 1) % list.length;
    else if (event.key === 'ArrowUp') next = (current - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else next = list.length - 1;
    list[next].focus();
  });
  ui.newMenu?.addEventListener('click', (event) => {
    const item = event.target instanceof Element ? event.target.closest('button') : null;
    if (!item) return;
    setNewMenu(false);
    if (item.id === 'new-session-item') {
      sessionList.startNewSession('');
    } else if (item.id === 'new-blank-item') {
      sessionList.startNewSession('');
      workbenchController?.openBlankFlow?.();
    } else if (item.id === 'new-template-item') {
      sessionList.startNewSession('');
      workbenchController?.openTemplates?.();
    }
  });

  // 主题切换（左侧图标栏底部，单一入口；设置里仍可选具体主题）。
  ui.railTheme?.addEventListener('click', () => {
    void toggleRailTheme();
  });

  // 收件箱（左侧图标栏，角标 = 可恢复会话数）。
  // Inbox open/close is bound by inboxController (shared approval service + count poll).

  // 侧栏：常驻搜索框 + 筛选 popover。
  ui.historyFilterToggle?.addEventListener('click', () => {
    const open = ui.historyFilterPop?.hidden !== false;
    setSidebarFilter(open);
  });
  ui.historyFilterClear?.addEventListener('click', () => clearSidebarFilters());

  // 输入区模型选择弹层。
  ui.harnessPickerBtn?.addEventListener('click', () => {
    const open = ui.harnessPopover?.hidden !== false;
    closeComposerPopovers(ui.harnessPopover);
    setPopover(ui.harnessPickerBtn, ui.harnessPopover, open);
  });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    // 弹窗内点击（含关闭按钮）不改外壳弹出层状态：关闭弹窗后焦点/菜单要能回到触发项。
    if (target.closest('dialog')) return;
    // 从弹层点开某个 Harness 的详情后收起弹层：配置弹窗关闭时不会残留遮挡输入区。
    if (target.closest('.harness-popover .harness-main') || target.closest('.harness-popover #add-harness')) {
      window.setTimeout(() => setPopover(ui.harnessPickerBtn, ui.harnessPopover, false), 0);
    }
    if (
      ui.newMenu &&
      ui.newMenu.hidden === false &&
      !target.closest('#new-menu') &&
      !target.closest('#new-btn')
    ) {
      setNewMenu(false);
    }
    if (
      ui.inboxPanel &&
      ui.inboxPanel.hidden === false &&
      !target.closest('#inbox-panel') &&
      !target.closest('#rail-inbox')
    ) {
      closeInbox();
    }
    if (
      ui.historyFilterPop &&
      ui.historyFilterPop.hidden === false &&
      !target.closest('#history-filter-pop') &&
      !target.closest('#history-filter-toggle')
    ) {
      setSidebarFilter(false);
    }
    const anchor = target.closest('.popover-anchor');
    if (!anchor) closeComposerPopovers();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (ui.harnessPopover?.hidden === false) {
      closeComposerPopovers();
      ui.harnessPickerBtn?.focus();
    } else if (ui.newMenu?.hidden === false) {
      setNewMenu(false);
      ui.newBtn?.focus();
    } else if (ui.inboxPanel?.hidden === false) {
      closeInbox();
      ui.railInbox?.focus();
    } else if (ui.historyFilterPop?.hidden === false) {
      setSidebarFilter(false);
      ui.historyFilterToggle?.focus();
    }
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

  // 新外壳：极窄图标栏 / 侧栏搜索与筛选 / 输入区弹出层。
  bindShellChromeEvents();
  ui.hideSidebar.addEventListener('click', () => toggleSidebar());
  ui.showSidebar.addEventListener('click', () => toggleSidebar(false));
  // 工作流 / 自动化在窄屏不显示公共工具栏，页头各有一个只在窄屏露面的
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
  if (!actives.length) {
    // H2：刷新时若上次停在“已中断 + 待确认续规划”的旧运行，恢复旧结果与续规划计划卡。
    const pendingFollowup = state.runs.find(
      (run) =>
        run?.followup?.mode === 'continue' && run.followup?.state === 'pending' && run.followup?.draftId,
    );
    if (pendingFollowup) {
      try {
        await runStreamController.loadRun(pendingFollowup.id);
      } catch {
        /* 恢复失败不阻断启动 */
      }
    }
    return;
  }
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
    inboxController?.refreshCount?.();
    // P2-19/P2-20：启动完成、token 就绪后再拉更新状态并低频轮询；徽标已由
    // /api/state 的 update 字段初始化。
    settingsController?.startUpdateWatch?.();
    // 上次停在哪个目的地就回到哪里；旧 `workflows` 深链兼容映射到会话 + 右侧模板库。
    const savedView = prefs.get(VIEW_KEY, 'sessions');
    if (savedView === 'workflows') {
      await setView('sessions');
      await workbenchController?.openLibrary?.(true);
    } else {
      await setView('sessions');
      // 旧 `icolink.view='triggers'` 深链兼容：回到会话并打开自动化总览抽屉，不再有独立页。
      if (savedView === 'triggers') triggersView?.open();
    }
    // 恢复提示不挡住启动：慢一点出现也比让用户盯着遮罩强。
    runViewController.loadRecovery().catch((error) => noteBackgroundError('恢复提示加载', error));
    composerController.refresh();
    const narrow = window.matchMedia('(max-width: 900px)');
    const savedSidebar = prefs.get(SIDEBAR_KEY, '');
    // 窄屏下侧栏是浮层，会盖住主区，所以一律先收起；宽屏才沿用上次的选择。
    toggleSidebar(narrow.matches ? true : savedSidebar === '1', false);
    narrow.addEventListener('change', (event) => {
      if (event.matches) toggleSidebar(true, false);
      else ui.showSidebar.hidden = !ui.window.classList.contains('is-sidebar-collapsed');
    });
    autosizePrompt();
    if (!document.querySelector('.r5-drawer:not([hidden])')) ui.prompt.focus();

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
