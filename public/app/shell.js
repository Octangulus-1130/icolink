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
import { extractLabel } from './format.js';
import { createActionRunner, noteBackgroundError } from './action-runner.js';
import { createArtifactsController } from './controllers/artifacts.js';
import { createWorkspaceController } from './controllers/workspace.js';
import { createAuditController } from './controllers/audit.js';
import { createProjectsController } from './controllers/projects.js';
import { createHarnessesController } from './controllers/harnesses.js';
import { createSettingsController } from './controllers/settings.js';
import { createExportController } from './controllers/export.js';
import { createComposerController } from './controllers/composer.js';
import { createRunActionsController } from './controllers/run-actions.js';
import { createOnboardingController } from './controllers/onboarding.js';
import { createChannelsController } from './controllers/channels.js';
import { createMaterialsController } from './controllers/materials.js';
import { createRunViewController } from './controllers/run-view.js';
import { createRunStreamController } from './controllers/run-stream.js';
import { createSessionList } from './session-list.js';

let ui;
let state;
let prefs;
let PROJECT_KEY;
let CWD_KEY;
let MAX_SELECT;
let TERMINAL;
let RUN_TEXT;
let STEP_TEXT;
let ROLE_TEXT;
let MAX_RENDER;
let RESTORE_LIMIT;
let LOCALE_KEY;
let THEME_KEY;
let SIDEBAR_KEY;
let ONBOARD_KEY;
let api;
let apiBlob;
let toast;
let errText;
let showBoot;
let hideBoot;
let showSheet;
let hideSheet;
let harnessById;
let harnessLabel;
let applyTheme;
let autosizePrompt;
let icon;
let clampInt;
let formatDuration;
let relativeTime;
let firstLine;
let basename;
let insidePath;
let trimVersion;
let stateTone;
let runText;
let stepText;
let roleText;
let downloadStepOutput;
let copyText;
let readToken;
let runAction;

let workflowEditor = null;
let triggersView = null;
let artifactsController = null;
let workspaceController = null;
let auditController = null;
let projectsController = null;
let harnessesController = null;
let settingsController = null;
let exportController = null;
let composerController = null;
let runActionsController = null;
let onboardingController = null;
let channelsController = null;
let materialsController = null;
let runViewController = null;
let runStreamController = null;
let sessionList = null;

let currentView = '';
let switchingView = false;

export function createShell(ctx) {
  Object.assign({}, ctx);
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
    ONBOARD_KEY,
    api,
    apiBlob,
    toast,
    errText,
    showBoot,
    hideBoot,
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

/** 空状态中央显示当前协作模式：名字给到最大字号，下面一句话说清它怎么跑。 */
function renderEmpty() {
  if (state.run) return;
  const mode = state.modes.find((item) => item.id === state.mode) || state.modes[0];
  if (!mode) return;
  ui.emptyModeName.textContent = t(mode.name);
  ui.emptyModeDesc.textContent = t(mode.hint || '');
  ui.emptyModeDesc.hidden = !mode.hint;
  onboardingController.card();
}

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
    if (next === 'workflows') workflowEditor?.open();
    if (next === 'triggers') triggersView?.open();
    // 离开触发器视图就停掉 15 秒轮询：视图隐藏时虽然不发请求，但定时器
    // 一直挂着，回来再开一路，久了会叠出多个。
    else triggersView?.stop();
    if (next === 'sessions') composerController.refresh();
  } finally {
    switchingView = false;
  }
}

function bindEvents() {
  ui.runSubtitle.setAttribute('aria-live', 'polite');
  ui.runSubtitle.setAttribute('aria-atomic', 'true');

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
    getRunStreamController: () => runStreamController,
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
  });
  triggersView = createTriggersView({ request: api, notify: toast });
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
    copyText,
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
  composerController = createComposerController({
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
  });
  runActionsController.bind();
  onboardingController = createOnboardingController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    prefs,
    onboardKey: ONBOARD_KEY,
    cwdKey: CWD_KEY,
    insidePath,
    autosizePrompt,
    refreshComposer: () => composerController.refresh(),
    renderHarnesses: sessionList.renderHarnesses,
    pruneSelection: sessionList.pruneSelection,
    hideSheet,
    openSettings: () => settingsController.open(),
  });
  onboardingController.bind();
  artifactsController = createArtifactsController({
    request: api,
    notify: toast,
    errorText: errText,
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
    token: () => state.token,
    state,
    ui,
    harnessLabel,
    showSheet,
    hideSheet,
  });
  artifactsController.bind();
  workspaceController.bind();
  auditController.bind();
  exportController = createExportController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    elem,
    showSheet,
    hideSheet,
  });
  exportController.bind();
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
    showSheet,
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
  });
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
  });
  settingsController.bind();
  ui.navSessions?.addEventListener('click', () => setView('sessions'));
  ui.navWorkflows?.addEventListener('click', () => setView('workflows'));
  ui.navTriggers?.addEventListener('click', () => setView('triggers'));
  for (const button of ui.runViews?.querySelectorAll('[data-run-view]') || []) {
    button.addEventListener('click', () => runViewController.setRunView(button.dataset.runView));
  }
  ui.runTimelineMore?.addEventListener('click', () => {
    runViewController.loadOlderEvents().catch((error) => toast(errText(error), 'error'));
  });
  ui.qualityBtn?.addEventListener('click', () => runViewController.openQuality());
  // 输入材料（A-408）
  ui.materialsBtn?.addEventListener('click', () => materialsController.open());
  ui.materialsDone?.addEventListener('click', () => {
    // 预览用的是 createObjectURL 的 blob：关窗不释放就留到下次打开或整页刷新。
    materialsController.clearPreview();
    hideSheet(ui.materialsDialog);
  });
  ui.closeMaterials?.addEventListener('click', () => {
    materialsController.clearPreview();
    hideSheet(ui.materialsDialog);
  });

  /* 项目与共享（P-309 / C02）：项目控制器接管入口与事件。 */
  // 未保存修改（UI-01）：三选一的按钮与 Esc 统一在 unsaved.js 里绑一次。
  bindUnsavedDialog();
  // 危险操作确认（UI-01）：同一套 dialog 与按钮顺序。
  bindConfirmDialog();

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
    runStreamController.resetStage();
    composerController.refresh();
    ui.prompt.focus();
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
    state.rounds = clampInt(ui.roundsInput.value, 1, 12, 4);
    ui.roundsInput.value = String(state.rounds);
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

  /* 快速开始与帮助：由 onboarding 控制器接管。 */

  // 运行概况（UI-04）：跳到任务视图，并把第一个失败/待人工的行滚到眼前。
  ui.roTasks?.addEventListener('click', () => {
    runViewController.setRunView('tasks');
    window.requestAnimationFrame(() => {
      const target = ui.runTasks?.querySelector(
        '.run-task[data-state="FAILED"], .run-task[data-state="TIMED_OUT"], .run-task.is-needs-human',
      );
      target?.scrollIntoView({ block: 'center' });
      target?.focus?.();
    });
  });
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
  ui.hideSidebar.addEventListener('click', () => toggleSidebar());
  ui.showSidebar.addEventListener('click', () => toggleSidebar(false));
  ui.scrim.addEventListener('click', () => toggleSidebar(true));

  ui.refreshHarness.addEventListener('click', async () => {
    ui.refreshHarness.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST' });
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
  composerController.bind();
  bindGlobalKeys();

  ui.synthesis.addEventListener('toggle', () => {
    if (!ui.synthesis.open) state.synthTouched = true;
  });
  ui.copySynth.addEventListener('click', () => copyText(ui.synthBody.textContent, ui.copySynth));

  document.addEventListener('keydown', (event) => {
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

/**
 * 重开窗口 / 切换语言后接回正在跑的那一次协作。
 *
 * 没有这段逻辑时，关掉窗口再打开只会看到空舞台，而后台其实还在跑；
 * 语言切换要重载页面，也就必须先把现场恢复回来。
 */
async function restoreActiveRun() {
  const active = state.runs.find(
    (run) => run.state === 'QUEUED' || run.state === 'RUNNING' || run.state === 'RETRYING',
  );
  if (!active) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(active.id)}`);
    runStreamController.beginRun(data.run);
    state.liveRunId = active.id;
    runViewController.startHistoryWatch();
    sessionList.renderHistory();
    // beginRun 里的 applyRun 跑在 liveRunId 赋值之前，控件那一轮算出来是「没在跑」。
    // 这里补一次，否则接回现场的头一秒发送按钮是亮的。
    composerController.refresh();
    for (const step of Array.isArray(data.run?.steps) ? data.run.steps : []) {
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
    if (data.synthesisOutput) {
      channelsController.appendSynth(data.synthesisOutput);
      ui.copySynth.disabled = false;
    }
    if (!TERMINAL.has(data.run.state)) runStreamController.followRun(active.id);
    else runViewController.settleRunUI(data.run, { silent: true });
  } catch {
    // 接不回现场也不能当没发生过：这一轮在服务端还跑着，界面上却是一张空舞台，
    // 发送按钮会亮着，用户很容易再发一条。锁住底栏，并把原因说出来。
    state.liveRunId = active.id;
    runViewController.startHistoryWatch();
    sessionList.renderHistory();
    composerController.refresh();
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
    showBoot(t('连不上本地服务'), errText(error) || t('关掉窗口重新打开 icolink 试试。'), true);
  }
}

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
