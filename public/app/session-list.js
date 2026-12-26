/* eslint-disable max-lines -- 侧栏历史渲染与工作空间/会话操作共享 state 与焦点恢复逻辑，集中一处保持一致。 */
/* icolink · 状态落地与侧栏三类列表
   /api/state 回来的快照怎么进 state，以及模式、执行者、会话历史三块怎么画。
   这里也放着「能不能发送」的判定：它读的就是这三块共同维护的选择状态。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入；控制器是延迟取的
   （装配顺序上它们晚于本模块创建），所以用 get 回调而不是直接传值。 */

import { getLocale, t } from '../i18n.js';
import { participantCount } from '../run-views.js';
import { elem } from './dom.js';
import { askConfirm } from '../confirm.js';

let ui;
let state;
let prefs;
let CWD_KEY;
let MAX_SELECT;
let TERMINAL;
let clampInt;
let api;
let toast;
let errText;
let icon;
let trimVersion;
let firstLine;
let relativeTime;
let runText;
let insidePath;
let getProjectsController;
let getComposerController;
let getHarnessesController;
let getSettingsController;
let getRunStreamController;
let getRunViewController;
// 上次渲染时的内容指纹（R2-16）：轮询结果没变就不重建整张历史列表。
let historySig = '';
let activeRunsSig = '';
// 协作类型筛选的选项指纹：运行列表每几秒刷新一次，选项没变就不动下拉 DOM，
// 否则打开的下拉会被重建、键盘焦点也会丢。
let modeFilterSig = '';
const MODE_FILTER_KEY = 'icolink.modeFilter';
const COLLAPSED_WORKSPACES_KEY = 'icolink.collapsedWorkspaces';
const ARCHIVED_OPEN_KEY = 'icolink.archivedOpen';
// 工作空间分组折叠状态（内存缓存 + localStorage）：收起某个文件夹后刷新仍保持。
let collapsedWorkspaces = null;

export function createSessionList(ctx) {
  ({
    ui,
    state,
    prefs,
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
  } = ctx);
  getProjectsController = ctx.getProjectsController;
  getComposerController = ctx.getComposerController;
  getHarnessesController = ctx.getHarnessesController;
  getSettingsController = ctx.getSettingsController;
  getRunStreamController = ctx.getRunStreamController;
  getRunViewController = ctx.getRunViewController;
  ui.modeFilter?.addEventListener('change', () => {
    state.modeFilter = ui.modeFilter.value || '';
    prefs.set(MODE_FILTER_KEY, state.modeFilter);
    if (state.historySearch?.active && state.historySearch.query) {
      runHistorySearch(state.historySearch.query);
    } else {
      renderHistory();
    }
  });
  ui.historySearch?.addEventListener('change', () => {
    const value = ui.historySearch.value.trim();
    if (value === (state.historySearch?.active ? state.historySearch.query : '')) return;
    runHistorySearch(value);
  });
  ui.historySearch?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runHistorySearch(ui.historySearch.value);
    } else if (event.key === 'Escape' && ui.historySearch.value) {
      ui.historySearch.value = '';
      runHistorySearch('');
    }
  });
  ui.historyMore?.addEventListener('click', () => {
    loadMoreHistory();
  });
  const reloadSearchFilters = () => {
    if (state.historySearch?.active && state.historySearch.query) {
      runHistorySearch(state.historySearch.query);
    }
  };
  ui.historyProject?.addEventListener('change', reloadSearchFilters);
  ui.historyFrom?.addEventListener('change', reloadSearchFilters);
  ui.historyTo?.addEventListener('change', reloadSearchFilters);
  return {
    applyState,
    pruneSelection,
    refreshState,
    normalizeModeId,
    modeName,
    setMode,
    renderModes,
    renderHarnesses,
    modelLabel,
    renderHarnessNote,
    renderHistory,
    compatStatusOf,
    compatTitleText,
    startNewSession,
    rememberRun,
    selectedHarnesses,
    isRunActive,
    hasActiveRuns,
    canSend,
    syncRunControls,
    adoptLiveRun,
    trackActiveRun,
    syncActiveRunsFromList,
    renderActiveRuns,
  };
}

function defaultSettings() {
  return {
    maxConcurrent: 6,
    defaultTimeoutMs: 300_000,
    workspaceRoots: [],
    locale: 'zh',
    theme: 'system',
    historyLimit: 12,
    artifactRetentionDays: 30,
    synthesizeByDefault: true,
  };
}

function applyStateCollections(data) {
  state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
  state.modes =
    Array.isArray(data.modes) && data.modes.length
      ? data.modes
      : [{ id: 'broadcast', name: '广播', hint: '同一指令同时发给所有 Harness。' }];
  state.settings = data.settings || defaultSettings();
  state.secrets = data.secrets && typeof data.secrets === 'object' ? data.secrets : {};
  state.runs = Array.isArray(data.runs) ? data.runs : [];
  state.projects = Array.isArray(data.projects) ? data.projects : [];
  state.historyExtra = [];
  state.historyExpanded = false;
  state.historyBaseCursor = typeof data.runsCursor === 'string' ? data.runsCursor : '';
  state.historyCursor = state.historyBaseCursor;
  if (!state.exportDir) state.exportDir = data.defaults?.exportDir || '';
  if (!(state.activeRuns instanceof Map)) state.activeRuns = new Map();
  if (!(state.cancelPendingRuns instanceof Set)) state.cancelPendingRuns = new Set();
  syncActiveRunsFromList(state.runs);
}

function resolveStateProject() {
  // 侧栏现在按工作空间分组，不再有「当前项目」作用域；state.projectId 保持空。
  state.projectId = '';
  // 协作类型筛选：恢复上次选择；选项里已经没有这个类型（比如旧版历史被清空）
  // 就回到「全部类型」，别让列表停在一个选不出来的空筛选上。
  const savedMode = normalizeModeId(prefs.get(MODE_FILTER_KEY, ''));
  state.modeFilter = savedMode && modeFilterOptions().some((item) => item.id === savedMode) ? savedMode : '';
  getProjectsController()?.render?.();
}

function applyStateRuntime(data) {
  // 首屏也走这条路径，别只在 refreshState 里写：否则第一次打开详情页时
  // state.bridge 还是 null，转译层没起来也会显示成正常运行。
  state.bridge = data.bridge || state.bridge;
  // 网络行为台账（P-312）必须在这里也接一次：设置页可能在 refreshState
  // 之前就打开，漏了这一行，网络清单会是一个空列表——而页面看起来完全正常。
  state.network = data.network || state.network;
  state.app = data.app || state.app;
  state.sandbox = data.sandbox || state.sandbox;
  // P2-20：/api/state 已带更新状态，启动/刷新时直接初始化并渲染徽标，
  // 不依赖「打开设置」或 20 秒定时器。
  if (data.update && typeof data.update === 'object') {
    state.updateStatus = data.update;
    getSettingsController?.()?.renderUpdateBadge?.();
  }
  state.historyLimit = clampInt(state.settings.historyLimit, 4, 40, 12);
  // 「新会话默认」只在没有正在编辑的会话时套用，免得刷新状态把用户的手动切换覆盖掉。
  if (!state.run) {
    state.synthesize = state.settings.synthesizeByDefault !== false;
    ui.synthToggle.checked = state.synthesize;
  }
}

function resolveStateCwd(data) {
  const roots = Array.isArray(state.settings.workspaceRoots) ? state.settings.workspaceRoots : [];
  // 显式存成空串表示「不预设工作空间」（无归属会话）；没存过才落到第一个根目录。
  const savedCwd = prefs.get(CWD_KEY, null);
  if (savedCwd === '') state.cwd = '';
  else if (savedCwd && roots.some((root) => insidePath(savedCwd, root))) state.cwd = savedCwd;
  else state.cwd = roots[0] || (data.defaults && data.defaults.cwd) || '';
}

function applyDefaultSelection() {
  const known = new Set(state.harnesses.map((item) => item.id));
  state.selected = new Set([...state.selected].filter((id) => known.has(id)));
  pruneSelection();
  if (state.selected.size) return;
  const visible = state.harnesses.filter((item) => item.detected);
  // 缺凭据的先不自动勾上：勾了也发不出去，只会让人以为坏了。
  const preferred = visible.filter((item) => item.enabled !== false && item.authStatus !== 'missing');
  const pool = preferred.length ? preferred : visible;
  state.selected = new Set(pool.slice(0, MAX_SELECT).map((item) => item.id));
}

function applyState(data) {
  applyStateCollections(data);
  resolveStateProject();
  applyStateRuntime(data);
  resolveStateCwd(data);
  applyDefaultSelection();
  if (!state.modes.some((mode) => mode.id === state.mode)) state.mode = state.modes[0].id;
}

/** 列表或检测结果变了之后，把不再能跑的 id 从勾选里摘掉。 */
function pruneSelection() {
  // 未安装/自检失败的可以留在列表里供配置，但不能继续占着勾选名额：
  // 否则一按发送后端就是 400 harness_missing，用户根本看不出哪里错了。
  const usable = new Set(
    state.harnesses.filter((item) => item.detected && item.probeOk !== false).map((item) => item.id),
  );
  state.selected = new Set([...state.selected].filter((id) => usable.has(id)));
}

async function refreshState() {
  const data = await api('/api/state');
  state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
  state.runs = Array.isArray(data.runs) ? data.runs : state.runs;
  // 已经翻过页后不要用首屏游标覆盖当前游标；只在还没加载更多时随新快照前移。
  if (typeof data.runsCursor === 'string') {
    state.historyBaseCursor = data.runsCursor;
    if (!state.historyExpanded && !(state.historyExtra || []).length) {
      state.historyCursor = data.runsCursor;
    }
  }
  if (Array.isArray(state.historyExtra) && state.historyExtra.length) {
    const ids = new Set(state.runs.map((item) => item.id));
    state.historyExtra = state.historyExtra.filter((item) => !ids.has(item.id));
  }
  if (state.historySearch?.active && Array.isArray(state.historySearch.runs)) {
    const ids = new Set(state.runs.map((item) => item.id));
    state.historySearch.runs = state.historySearch.runs.map((item) =>
      ids.has(item.id) ? { ...item, ...state.runs.find((run) => run.id === item.id) } : item,
    );
  }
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
  if (data.update && typeof data.update === 'object') {
    state.updateStatus = data.update;
    getSettingsController?.()?.renderUpdateBadge?.();
  }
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

/**
 * 协作类型筛选的选项：当前模式列表 + 历史记录里出现过的特殊来源（续跑）。
 * 只列常见的「广播 / 圆桌 / 接力 / 主管」，不在历史里硬造没出现过的类型；
 * 旧记录里的 discuss 归到圆桌（normalizeModeId 负责）。
 */
function modeFilterOptions() {
  const list = [];
  const seen = new Set();
  const add = (id, label) => {
    const key = normalizeModeId(id);
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push({ id: key, label: t(label) });
  };
  for (const mode of state.modes || []) add(mode.id, mode.name);
  if ((state.runs || []).some((run) => normalizeModeId(run.mode) === 'resume')) add('resume', '续跑');
  return list;
}

function renderModeFilter() {
  if (!ui.modeFilter) return;
  const options = modeFilterOptions();
  if (state.modeFilter && !options.some((item) => item.id === state.modeFilter)) {
    state.modeFilter = '';
    prefs.set(MODE_FILTER_KEY, '');
  }
  const sig = JSON.stringify(options);
  if (sig !== modeFilterSig) {
    modeFilterSig = sig;
    ui.modeFilter.replaceChildren(
      new Option(t('全部类型'), ''),
      ...options.map((item) => new Option(item.label, item.id)),
    );
  }
  if (ui.modeFilter.value !== (state.modeFilter || '')) ui.modeFilter.value = state.modeFilter || '';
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
  getComposerController().refresh();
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
  // 有模型环境变量、按次追加的模型参数，或靠 --patch overlay 落地（dsh）但没填时，
  // CLI 会用自己的默认值；靠 {model} 替换的那类则会把空值原样塞进参数，这时候
  // 说「默认模型」是错的。
  return harness.modelEnv || harness.modelViaFlag || harness.modelViaPatch ? t('默认模型') : t('未指定');
}

function compatStatusOf(harness) {
  const compat = harness?.compatibility || harness?.capabilitySummary?.compatibility || null;
  if (!compat || typeof compat !== 'object') {
    return { code: 'unknown', currentVersion: '', profileVersion: '', runtimeStatus: '', stale: false };
  }
  return compat;
}

function compatShortText(compat) {
  if (compat.code === 'verified') return t('已验证版本');
  if (compat.code === 'changed') return t('版本已变化');
  if (compat.code === 'local') return t('本地探测版本');
  return t('未知版本');
}

function compatTitleText(compat) {
  if (compat.code === 'verified') {
    return t('已验证版本 {version}：本机运行时自检已通过', { version: compat.currentVersion });
  }
  if (compat.code === 'changed') {
    return t('版本已变化，建议自检：能力画像基于 {profile}，当前为 {current}', {
      profile: compat.profileVersion || t('未知'),
      current: compat.currentVersion || t('未知'),
    });
  }
  if (compat.code === 'local') {
    return t('本地探测版本 {version}（尚未做运行时自检）', {
      version: compat.currentVersion || t('未知'),
    });
  }
  return t('未知版本：未探测到版本号，也未做能力自检');
}

function harnessMeta(harness) {
  if (!harness.detected) {
    return t('未安装 · 找不到命令');
  }
  const model = modelLabel(harness);
  if (harness.probeOk === false) return t('{model} · 自检失败', { model });
  if (harness.authStatus === 'missing') return t('{model} · 缺凭据', { model });
  if (harness.authStatus === 'conflict') return t('{model} · 凭据不一致', { model });
  if (harness.authMode === 'login' && harness.authStatus !== 'ready') {
    return t('{model} · 未检测到登录或 API Key', { model });
  }
  return model;
}

/** 协作目录里只放这台机器上真正能跑的东西；自定义的例外，否则填错路径就再也改不回来。 */
function visibleHarnesses() {
  return state.harnesses.filter((harness) => harness.detected || harness.custom || state.showMissing);
}

function appendCompatTag(name, harness) {
  if (!harness.detected) return;
  const compat = compatStatusOf(harness);
  const tag = elem('span', `tag h-compat is-${compat.code}`, compatShortText(compat));
  tag.title = compatTitleText(compat);
  name.append(tag);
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
    input.setAttribute(
      'aria-label',
      available
        ? t('让 {name} 参与协作', { name: harness.name })
        : t('{name}（未安装）', { name: harness.name }),
    );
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
      getComposerController().refresh();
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
    appendCompatTag(name, harness);
    const meta = elem('span', 'h-meta', harnessMeta(harness));
    // 冲突时鼠标悬停能看到具体是哪两条引用不一致，而不是只看到一个黄点。
    if (Array.isArray(harness.authDetailKeys) && harness.authDetailKeys.length) {
      meta.title = t('{keys} 在设置/环境变量与凭据库中的值不一致；这个版本优先用库里的值', {
        keys: harness.authDetailKeys.join(getLocale() === 'en' ? ' and ' : ' 与 '),
      });
    } else if (harness.authDetail) {
      meta.title = harness.authDetail;
    }
    body.append(name, meta);

    const dot = elem('span', 'dot');
    if (available)
      dot.classList.add(harness.probeOk === false || needsAuth || needsLogin || needsFix ? 'warn' : 'ok');

    main.append(tile, body, dot);
    main.addEventListener('click', () => getHarnessesController().open(harness.id));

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
  // 不加 detected 这个条件会把它们算成「未检测到登录或 API Key」。
  const login = total.filter(
    (harness) => harness.detected && harness.authMode === 'login' && harness.authStatus !== 'ready',
  ).length;
  const failed = total.filter((harness) => harness.detected && harness.probeOk === false).length;
  if (!installed) {
    ui.harnessNote.textContent = t('本机没有可用的 Harness。');
  } else {
    // 「N 个已安装」数一眼就知道，不再占一行；这行只留需要动手处理的情况。
    const bits = [];
    if (blocked) bits.push(t('{n} 个缺凭据', { n: blocked }));
    if (login) bits.push(t('{n} 个未检测到登录或 API Key', { n: login }));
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

/* ── 渲染：历史（按工作空间分组 + 归档） ─────────────────── */

function turnNumber(run) {
  const value = Number(run?.turn);
  return Number.isInteger(value) && value > 0 ? value : 1;
}

/**
 * 把运行记录按话题合并成侧栏条目：同一 threadId 的多轮只占一行。
 *
 * 最新一轮决定状态、模式与时间；首轮决定标题（这条话题在问什么）。更早的
 * 轮次若已被保留策略清掉，只剩最新一轮也能照常显示；旧记录没有 threadId
 * 时各自算一条。
 */
function groupRunsByThread(runs) {
  const groups = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || !run.id) continue;
    const threadId = run.threadId || run.id;
    let group = groups.get(threadId);
    if (!group) {
      group = { threadId, latest: run, root: run, runs: [run] };
      groups.set(threadId, group);
      continue;
    }
    group.runs.push(run);
    const turn = turnNumber(run);
    const latestTurn = turnNumber(group.latest);
    if (
      turn > latestTurn ||
      (turn === latestTurn && String(run.createdAt || '') > String(group.latest.createdAt || ''))
    ) {
      group.latest = run;
    }
    const rootTurn = turnNumber(group.root);
    if (
      turn < rootTurn ||
      (turn === rootTurn && String(run.createdAt || '') < String(group.root.createdAt || ''))
    ) {
      group.root = run;
    }
  }
  return [...groups.values()].sort((a, b) =>
    String(b.latest.createdAt || '').localeCompare(String(a.latest.createdAt || '')),
  );
}

/** 一条运行属于哪个工作空间：显式 workspace（'' = 无归属），旧记录回退 cwd。 */
function runWorkspace(run) {
  if (!run) return '';
  if (typeof run.workspace === 'string') return run.workspace;
  return String(run.cwd || '');
}

function entryWorkspace(entry) {
  const latest = entry.latest || {};
  if (typeof latest.workspace === 'string') return latest.workspace;
  if (latest.cwd) return String(latest.cwd);
  return runWorkspace(entry.root);
}

function entryArchived(entry) {
  return Boolean(entry.latest?.archivedAt || entry.root?.archivedAt);
}

function normPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function samePath(a, b) {
  return Boolean(a && b) && normPath(a) === normPath(b);
}

/** 工作空间显示名：取路径最后一段（类似 WorkBuddy 的文件夹名），完整路径进 tooltip。 */
function workspaceLabel(path) {
  const clean = String(path || '').replace(/[\\/]+$/, '');
  const part = clean.split(/[\\/]/).pop();
  return part || clean || t('工作空间');
}

function historySignature(entries, archived, workspaces) {
  // 包含当前选中、正在运行、当前工作目录、筛选与每条会显示的字段
  // （含相对时间，避免「刚刚」长期不刷新）。
  return JSON.stringify([
    state.currentRunId || '',
    state.liveRunId || '',
    state.cwd || '',
    state.modeFilter || '',
    workspaces.map((ws) => [ws.key, String(ws.entries.length), ws.entries.map((e) => e.latest.id)]),
    archived.map((entry) => [entry.latest.id, entry.latest.archivedAt || '']),
    entries.map((entry) => [
      entry.latest.id,
      turnNumber(entry.latest),
      entry.latest.state || '',
      entry.latest.outcome || '',
      entry.latest.mode || '',
      entryWorkspace(entry),
      entry.latest.archivedAt || '',
      entry.root.title || '',
      entry.root.prompt || '',
      entry.root.createdAt || '',
      relativeTime(entry.latest.createdAt),
      entry.runs.map((run) => [run.id, run.matches || []]),
    ]),
  ]);
}

function collapsedWorkspaceSet() {
  if (!collapsedWorkspaces) {
    let list = [];
    try {
      const parsed = JSON.parse(prefs.get(COLLAPSED_WORKSPACES_KEY, '[]'));
      if (Array.isArray(parsed)) list = parsed.filter((id) => typeof id === 'string');
    } catch {
      list = [];
    }
    collapsedWorkspaces = new Set(list);
  }
  return collapsedWorkspaces;
}

function rememberCollapsedWorkspaces() {
  prefs.set(COLLAPSED_WORKSPACES_KEY, JSON.stringify([...collapsedWorkspaceSet()]));
}

function archivedOpen() {
  return prefs.get(ARCHIVED_OPEN_KEY, '0') === '1';
}

function focusedHistoryKey() {
  const active = document.activeElement;
  if (!active || !ui.historyList?.contains(active)) return '';
  if (active.dataset?.focusKey) return active.dataset.focusKey;
  if (active.dataset?.runId) return `run:${active.dataset.runId}`;
  return '';
}

function restoreHistoryFocus(key) {
  if (!key) return;
  let target = null;
  if (key.startsWith('run:')) {
    const runId = key.slice(4);
    target = [...(ui.historyList?.querySelectorAll('.history') || [])].find(
      (button) => button.dataset.runId === runId,
    );
  } else {
    // 工作空间键是文件系统路径，可能含引号 / 反斜杠：按 dataset 精确比较，
    // 不能拼进 CSS 属性选择器（会抛 SyntaxError 或匹配错元素）。
    target =
      [...(ui.historyList?.querySelectorAll('[data-focus-key]') || [])].find(
        (node) => node.dataset.focusKey === key,
      ) || null;
  }
  if (target) target.focus({ preventScroll: true });
}

/* ── 侧栏弹出菜单（会话操作 / 工作空间操作） ─────────────── */

let sidebarMenu = null;
let sidebarMenuCleanup = null;
let sidebarMenuAnchor = null;

function closeSidebarMenu() {
  if (sidebarMenuCleanup) sidebarMenuCleanup();
  sidebarMenuCleanup = null;
  if (sidebarMenu) sidebarMenu.remove();
  sidebarMenu = null;
  if (sidebarMenuAnchor) {
    sidebarMenuAnchor.setAttribute('aria-expanded', 'false');
    sidebarMenuAnchor = null;
  }
}

function openSidebarMenu(anchor, items) {
  closeSidebarMenu();
  sidebarMenuAnchor = anchor;
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'true');
  const menu = elem('div', 'sidebar-menu');
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    const button = elem('button', `sidebar-menu-item${item.danger ? ' is-danger' : ''}`, item.label);
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', () => {
      closeSidebarMenu();
      item.run();
    });
    menu.append(button);
  }
  document.body.append(menu);
  sidebarMenu = menu;
  const rect = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - box.width - 8, rect.right - box.width));
  let top = rect.bottom + 4;
  if (top + box.height > window.innerHeight - 8) top = Math.max(8, rect.top - box.height - 4);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.querySelector('.sidebar-menu-item')?.focus({ preventScroll: true });

  const onPointer = (event) => {
    if (menu.contains(event.target)) return;
    closeSidebarMenu();
  };
  const onKey = (event) => {
    if (event.key === 'Tab') {
      // Tab 离开菜单：收起浮层，焦点按浏览器顺序落到后面的控件。
      closeSidebarMenu();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSidebarMenu();
      anchor.focus?.({ preventScroll: true });
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const buttons = [...menu.querySelectorAll('.sidebar-menu-item')];
    const at = buttons.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    buttons[(at + step + buttons.length) % buttons.length]?.focus();
  };
  const openedAt = performance.now();
  const onScroll = (event) => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    // 点击本身可能触发滚动（把行滚进视口）：给刚打开的菜单一个短保护窗口。
    if (performance.now() - openedAt < 180) return;
    closeSidebarMenu();
  };
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', closeSidebarMenu);
  sidebarMenuCleanup = () => {
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', closeSidebarMenu);
  };
}

/* ── 会话操作：归档 / 删除（两种独立动作） ───────────────── */

function patchRunInState(run) {
  if (!run || !run.id) return;
  const patchList = (list) => {
    if (!Array.isArray(list)) return list;
    const index = list.findIndex((item) => item.id === run.id);
    if (index === -1) return list;
    const next = list.slice();
    next[index] = { ...list[index], ...run };
    return next;
  };
  const index = state.runs.findIndex((item) => item.id === run.id);
  if (index === -1) state.runs.push(run);
  else state.runs[index] = { ...state.runs[index], ...run };
  state.historyExtra = patchList(state.historyExtra);
  if (state.historySearch) state.historySearch.runs = patchList(state.historySearch.runs) || [];
}

async function archiveSession(entry, archived) {
  const runId = entry.latest.id;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(runId)}/archive`, {
      method: 'POST',
      body: { archived },
    });
    for (const run of Array.isArray(data?.runs) ? data.runs : []) patchRunInState(run);
    // 话题内其它轮次也同步标记，合并后的条目不会掉回未归档分组。
    const ids = new Set(entry.runs.map((item) => item.id));
    const stamp = archived ? new Date().toISOString() : null;
    for (const run of state.runs) {
      if (ids.has(run.id)) run.archivedAt = run.archivedAt || stamp;
    }
    historySig = '';
    renderHistory();
    toast(archived ? t('会话已归档') : t('会话已取消归档'));
  } catch (error) {
    toast(errText(error), 'error');
  }
}

async function deleteSession(entry) {
  const run = entry.latest;
  const turns = entry.runs.length;
  const ok = await askConfirm({
    title: t('删除会话'),
    message: t('删除这个会话？共 {n} 轮对话，删除后无法恢复。', { n: Math.max(1, turns) }),
    detail: t('只想让它从列表里消失可以改用「归档会话」，记录仍会保留。'),
    confirmLabel: t('删除会话'),
    danger: true,
  });
  if (!ok) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(run.id)}`, { method: 'DELETE' });
    // 以服务端实际删掉的为准：部分失败时仍移除已删的，只把没删掉的留在列表里。
    const ids = new Set(Array.isArray(data?.removed) ? data.removed : entry.runs.map((item) => item.id));
    state.runs = state.runs.filter((item) => !ids.has(item.id));
    state.historyExtra = (state.historyExtra || []).filter((item) => !ids.has(item.id));
    if (state.historySearch) {
      state.historySearch.runs = (state.historySearch.runs || []).filter((item) => !ids.has(item.id));
    }
    if (state.run && ids.has(state.run.id)) {
      getRunStreamController?.()?.resetStage?.();
      getComposerController?.()?.refresh?.();
    }
    historySig = '';
    renderHistory();
    const failed = Array.isArray(data?.failed) ? data.failed.length : 0;
    const cleanupLeft = Array.isArray(data?.cleanupFailed) ? data.cleanupFailed.length : 0;
    if (failed) toast(t('有 {n} 条记录没能从磁盘删除，已保留在列表里。', { n: failed }), 'error');
    else if (cleanupLeft) toast(t('会话已删除，但部分附属数据未能清理。'), 'error');
    else toast(t('会话已删除'));
  } catch (error) {
    toast(errText(error), 'error');
  }
}

function openSessionMenu(anchor, entry, { archived }) {
  openSidebarMenu(anchor, [
    archived
      ? { label: t('取消归档'), run: () => archiveSession(entry, false) }
      : { label: t('归档会话'), run: () => archiveSession(entry, true) },
    { label: t('删除会话'), danger: true, run: () => deleteSession(entry) },
  ]);
}

/* ── 新建会话 / 工作空间操作 ─────────────────────────────── */

/** 新建一次空白会话：传 workspace 则预设本次工作空间（空串 = 不预设，归无归属）。 */
function startNewSession(workspace) {
  closeSidebarMenu();
  state.cwd = workspace || '';
  prefs.set(CWD_KEY, state.cwd);
  getRunStreamController?.()?.resetStage?.();
  getComposerController?.()?.refresh?.();
  historySig = '';
  renderHistory();
  ui.prompt?.focus();
}

function openWorkspaceMenu(anchor, key) {
  openSidebarMenu(anchor, [
    { label: t('在此工作空间新建会话'), run: () => startNewSession(key) },
    {
      label: t('管理工作目录…'),
      run: () => {
        // 只是打开管理弹窗并把该目录预填进去：取消弹窗不应改变当前工作目录。
        if (ui.cwdBtn) {
          ui.cwdBtn.dataset.prefill = key;
          ui.cwdBtn.click();
        }
      },
    },
  ]);
}

/* ── 渲染：会话行 / 工作空间分组 / 已归档 ───────────────── */

/** 单条会话（话题）按钮：状态点 + 协作模式 + 标题摘要 + 相对时间 + 操作菜单。 */
function renderHistoryItem(entry, { archived = false } = {}) {
  const run = entry.latest;
  const root = entry.root;
  const turns = turnNumber(run);
  const li = elem('li', 'history-row');
  if (archived) li.classList.add('is-archived');
  const button = elem('button', 'history');
  button.type = 'button';
  button.dataset.runId = run.id;
  if (entry.runs.some((item) => item.id === state.currentRunId)) button.classList.add('is-current');
  // 正在跑的那一条要认得出来：翻到别的会话时，它是唯一能点回去的地方。
  if (entry.runs.some((item) => item.id === state.liveRunId || state.activeRuns?.has(item.id))) {
    button.classList.add('is-live');
  }

  const dot = elem('span', 'dot');
  if (run.state === 'COMPLETED' && run.outcome !== 'partial') dot.classList.add('ok');
  else if (run.state === 'COMPLETED' || !TERMINAL.has(run.state)) dot.classList.add('warn');

  const searchActive = Boolean(state.historySearch?.active && state.historySearch.query);
  const matchLines = searchActive
    ? (Array.isArray(run.matches) ? run.matches : []).slice(0, 2).map(matchLineText).filter(Boolean)
    : [];
  button.append(
    dot,
    elem('span', 'h-mode', modeName(run.mode)),
    // 标题是服务端按规则概括出来的（去客套、去语气词、取第一句），
    // 原句只进 tooltip：侧栏要的是一眼能分辨的短标签，不是一句话。
    // 多轮话题用首轮的问题当标题，不随后续追问改名。
    elem('span', 'h-prompt', root.title || firstLine(root.prompt) || t('（无指令）')),
    elem(
      'span',
      'h-meta',
      turns > 1
        ? `${relativeTime(run.createdAt)} · ${t('{n} 轮对话', { n: turns })}`
        : relativeTime(run.createdAt),
    ),
  );
  for (const line of matchLines) {
    button.append(elem('span', 'h-match', line));
  }
  const allMatches = searchActive
    ? (Array.isArray(run.matches) ? run.matches : []).map(matchLineText).filter(Boolean)
    : [];
  button.title = [
    `${runText(run.state, run.outcome)} · ${root.prompt || run.prompt || ''}`,
    ...allMatches,
  ].join('\n');
  button.addEventListener('click', () => {
    getRunStreamController()
      .loadRun(run.id)
      .catch((error) => toast(errText(error), 'error'));
  });

  const more = elem('button', 'history-more', '⋯');
  more.type = 'button';
  more.dataset.runId = run.id;
  more.dataset.focusKey = `more-run:${run.id}`;
  more.setAttribute('aria-label', t('会话操作'));
  more.title = t('会话操作');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', (event) => {
    event.stopPropagation();
    openSessionMenu(more, entry, { archived });
  });
  li.append(button, more);
  return li;
}

/** 一个工作空间分组（或「无归属会话」）：文件夹是比会话高一级的菜单。 */
function renderWorkspaceGroup(key, entries, seq) {
  const unassigned = key === '';
  const label = unassigned ? t('无归属会话') : workspaceLabel(key);
  const collapseKey = unassigned ? '__unassigned__' : key;
  const collapsed = collapsedWorkspaceSet().has(collapseKey);
  const li = elem('li', 'workspace-group project-group');
  li.dataset.workspace = key;
  if (unassigned) li.classList.add('is-unassigned');
  if (!unassigned && samePath(state.cwd, key)) li.classList.add('is-current');
  const row = elem('div', 'project-head-row ws-head-row');
  const subId = `ws-sessions-${seq}`;

  const head = elem('button', 'project-head ws-head');
  head.type = 'button';
  head.dataset.focusKey = `ws:${collapseKey}`;
  head.setAttribute('aria-controls', subId);
  head.setAttribute('aria-expanded', String(!collapsed));
  const toggleLabel = () =>
    t(collapsedWorkspaceSet().has(collapseKey) ? '展开 {name}' : '折叠 {name}', { name: label });
  head.setAttribute('aria-label', toggleLabel());
  head.title = unassigned ? label : `${key} · ${toggleLabel()}`;
  head.append(
    icon('i-chevron', 'ico project-caret'),
    icon('i-folder', 'ico project-icon'),
    elem('span', 'project-name', label),
    elem('span', 'project-count', String(entries.length)),
  );
  head.addEventListener('click', () => {
    const set = collapsedWorkspaceSet();
    const nextCollapsed = !set.has(collapseKey);
    if (nextCollapsed) set.add(collapseKey);
    else set.delete(collapseKey);
    rememberCollapsedWorkspaces();
    const sub = li.querySelector('.project-sessions');
    if (sub) sub.hidden = nextCollapsed;
    head.setAttribute('aria-expanded', String(!nextCollapsed));
    head.setAttribute('aria-label', toggleLabel());
    head.title = unassigned ? label : `${key} · ${toggleLabel()}`;
  });
  row.append(head);
  if (!unassigned) {
    const add = elem('button', 'ws-action ws-new');
    add.type = 'button';
    add.dataset.focusKey = `ws-new:${key}`;
    add.setAttribute('aria-label', t('在 {name} 中新建会话', { name: label }));
    add.title = t('在 {name} 中新建会话', { name: label });
    add.append(icon('i-plus', 'ico'));
    add.addEventListener('click', (event) => {
      event.stopPropagation();
      startNewSession(key);
    });
    const manage = elem('button', 'ws-action ws-more', '⋯');
    manage.type = 'button';
    manage.dataset.focusKey = `ws-more:${key}`;
    manage.setAttribute('aria-label', t('工作空间操作'));
    manage.title = t('工作空间操作');
    manage.setAttribute('aria-haspopup', 'menu');
    manage.setAttribute('aria-expanded', 'false');
    manage.addEventListener('click', (event) => {
      event.stopPropagation();
      openWorkspaceMenu(manage, key);
    });
    row.append(add, manage);
  }
  li.append(row);

  const sub = elem('ul', 'project-sessions');
  sub.id = subId;
  sub.hidden = collapsed;
  for (const entry of entries) sub.append(renderHistoryItem(entry));
  li.append(sub);
  return li;
}

/** 已归档会话：折叠区固定在列表底部，默认收起；可展开、取消归档或删除。 */
function renderArchivedGroup(entries) {
  const li = elem('li', 'archived-group');
  const open = archivedOpen();
  const head = elem('button', 'archived-head');
  head.type = 'button';
  head.dataset.focusKey = 'archived';
  head.setAttribute('aria-controls', 'archived-sessions');
  head.setAttribute('aria-expanded', String(open));
  head.append(
    icon('i-chevron', 'ico project-caret'),
    icon('i-layers', 'ico project-icon'),
    elem('span', 'project-name', t('已归档')),
    elem('span', 'project-count', String(entries.length)),
  );
  const sub = elem('ul', 'archived-sessions');
  sub.id = 'archived-sessions';
  sub.hidden = !open;
  for (const entry of entries) sub.append(renderHistoryItem(entry, { archived: true }));
  head.addEventListener('click', () => {
    const next = !archivedOpen();
    prefs.set(ARCHIVED_OPEN_KEY, next ? '1' : '0');
    sub.hidden = !next;
    head.setAttribute('aria-expanded', String(next));
  });
  li.append(head, sub);
  return li;
}

/** 把未归档话题按工作空间分桶；每个工作空间各保留最近的 historyLimit 条。 */
function bucketThreads(threads, limit) {
  const buckets = new Map();
  let total = 0;
  for (const entry of threads) {
    const key = entryWorkspace(entry);
    if (!buckets.has(key)) buckets.set(key, []);
    const list = buckets.get(key);
    if (list.length >= limit) continue;
    list.push(entry);
    total += 1;
  }
  const groups = [...buckets.entries()].map(([key, entries]) => ({ key, entries }));
  // 「无归属会话」永远排在所有具体工作空间后面。
  groups.sort((a, b) => (a.key === '' ? 1 : 0) - (b.key === '' ? 1 : 0));
  return { groups, total };
}

/** 合并首屏最近记录与「加载更多」追加的历史（按 id 去重，首屏更新优先）。 */
function historyMergedRuns() {
  const byId = new Map();
  for (const run of state.runs || []) if (run?.id) byId.set(run.id, run);
  for (const run of state.historyExtra || []) if (run?.id && !byId.has(run.id)) byId.set(run.id, run);
  return [...byId.values()];
}

function emptyHistorySearch() {
  return {
    query: '',
    active: false,
    runs: [],
    nextCursor: null,
    total: 0,
    scanned: 0,
    truncated: false,
    loading: false,
    projectId: '',
    from: '',
    to: '',
  };
}

let historyProjectSig = '';

function renderHistoryProjectFilter() {
  const select = ui.historyProject;
  if (!select) return;
  const previous = select.value;
  const projects = (Array.isArray(state.projects) ? state.projects : []).filter((item) => item?.id);
  const sig = JSON.stringify(projects.map((project) => [project.id, project.name || project.id]));
  if (sig !== historyProjectSig) {
    historyProjectSig = sig;
    const options = [new Option(t('全部项目'), '')];
    for (const project of projects) {
      options.push(new Option(project.name || project.id, project.id));
    }
    select.replaceChildren(...options);
  }
  select.value = [...select.options].some((option) => option.value === previous) ? previous : '';
}

function currentHistoryFilters() {
  const projectId = ui.historyProject?.value || '';
  const from = String(ui.historyFrom?.value || '').trim();
  const to = String(ui.historyTo?.value || '').trim();
  return { projectId, from, to };
}

function localDateBoundary(value, endOfDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return value;
  const date = endOfDay
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999)
    : new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return Number.isFinite(date.getTime()) ? date.toISOString() : value;
}

function appendHistorySearchParams(params, search, cursor = '') {
  if (state.modeFilter) params.set('mode', state.modeFilter);
  if (search.projectId) params.set('projectId', search.projectId);
  if (search.from) params.set('from', localDateBoundary(search.from, false));
  if (search.to) params.set('to', localDateBoundary(search.to, true));
  if (cursor) params.set('cursor', cursor);
  return params;
}

function matchLineText(match) {
  const fieldLabels = {
    title: '标题',
    prompt: '指令',
    note: '备注',
    conclusion: '结论',
    knowledge: '知识',
    artifact: '产物',
  };
  const field = fieldLabels[match?.field] ? t(fieldLabels[match.field]) : match?.field || '';
  const snippet = String(match?.snippet || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!snippet) return '';
  const separator = getLocale() === 'en' ? ': ' : '：';
  return field ? `${field}${separator}${snippet}` : snippet;
}

async function runHistorySearch(rawQuery) {
  const query = String(rawQuery || '').trim();
  const seq = (state.historySearchSeq = (state.historySearchSeq || 0) + 1);
  if (!query) {
    state.historySearch = emptyHistorySearch();
    historySig = '';
    renderHistory();
    return;
  }
  const filters = currentHistoryFilters();
  state.historySearch = {
    ...emptyHistorySearch(),
    ...filters,
    query,
    active: true,
    loading: true,
  };
  historySig = '';
  renderHistory();
  try {
    const params = new URLSearchParams({ query, limit: '40' });
    appendHistorySearchParams(params, filters);
    const data = await api(`/api/runs?${params.toString()}`);
    if (seq !== state.historySearchSeq) return;
    state.historySearch = {
      ...filters,
      query,
      active: true,
      runs: Array.isArray(data.runs) ? data.runs : [],
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      total: Number(data.total) || 0,
      scanned: Number(data.scanned) || 0,
      truncated: data.retention?.degraded === true,
      loading: false,
    };
    historySig = '';
    renderHistory();
  } catch (error) {
    if (seq !== state.historySearchSeq) return;
    state.historySearch = { ...emptyHistorySearch(), query, active: true };
    historySig = '';
    renderHistory();
    toast(errText(error), 'error');
  }
}

async function loadMoreHistory() {
  const search = state.historySearch;
  if (search?.active && search.query) {
    if (search.loading || !search.nextCursor) return;
    const seq = state.historySearchSeq;
    state.historySearch = { ...search, loading: true };
    renderHistory();
    try {
      const params = new URLSearchParams({ query: search.query, limit: '40' });
      appendHistorySearchParams(params, search, search.nextCursor);
      const data = await api(`/api/runs?${params.toString()}`);
      if (seq !== state.historySearchSeq) return;
      const seen = new Set((search.runs || []).map((item) => item.id));
      const appended = (data.runs || []).filter((item) => item?.id && !seen.has(item.id));
      state.historySearch = {
        ...search,
        runs: [...(search.runs || []), ...appended],
        nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
        total: Number(data.total) || search.total,
        scanned: Number(data.scanned) || search.scanned,
        truncated: data.retention?.degraded === true,
        loading: false,
      };
      historySig = '';
      renderHistory();
    } catch (error) {
      if (seq !== state.historySearchSeq) return;
      state.historySearch = { ...search, loading: false };
      historySig = '';
      renderHistory();
      toast(errText(error), 'error');
    }
    return;
  }
  if (!state.historyCursor) return;
  const cursor = state.historyCursor;
  try {
    const params = new URLSearchParams({ limit: '40', cursor });
    const data = await api(`/api/runs?${params.toString()}`);
    const seen = new Set(historyMergedRuns().map((item) => item.id));
    const appended = (data.runs || []).filter((item) => item?.id && !seen.has(item.id));
    state.historyExtra = [...(state.historyExtra || []), ...appended];
    state.historyCursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
    state.historyExpanded = true;
    historySig = '';
    renderHistory();
  } catch (error) {
    toast(errText(error), 'error');
  }
}

function updateHistoryControls(searchActive, search) {
  if (ui.historySearch && document.activeElement !== ui.historySearch) {
    ui.historySearch.value = searchActive ? search.query : '';
  }
  if (ui.historyMore) {
    const showMore = searchActive
      ? Boolean(search.nextCursor) || search.loading
      : Boolean(state.historyCursor);
    ui.historyMore.hidden = !showMore;
    ui.historyMore.disabled = Boolean(searchActive && search.loading);
    ui.historyMore.textContent = searchActive && search.loading ? t('正在加载…') : t('加载更多');
  }
  if (ui.historyNote) {
    ui.historyNote.hidden = false;
    const retention = clampInt(state.settings?.historyRetentionRuns, 4, 500, 40);
    if (searchActive) {
      if (search.loading && !(search.runs || []).length) {
        ui.historyNote.textContent = t('正在搜索…');
      } else {
        ui.historyNote.textContent =
          t('找到 {n} 条匹配（已扫描 {scanned} 条磁盘保留记录）', {
            n: Number(search.total) || 0,
            scanned: Number(search.scanned) || 0,
          }) + (search.truncated ? t('；扫描已到上限') : '');
      }
    } else if (state.historyExpanded) {
      ui.historyNote.textContent = t('已展开加载的会话；磁盘保留上限 {retention} 条', { retention });
    } else {
      ui.historyNote.textContent = t('每个工作空间显示最近 {limit} 条；磁盘保留上限 {retention} 条', {
        limit: state.historyLimit || 12,
        retention,
      });
    }
  }
}

function renderHistory() {
  renderModeFilter();
  renderHistoryProjectFilter();
  // 同一话题的多轮合并成一条会话：状态/时间取最新一轮，标题取首轮的问题。
  // 协作种类筛选在合并后的条目上叠加：话题里任一属于该类型的轮次即保留。
  const search = state.historySearch || emptyHistorySearch();
  const searchActive = Boolean(search.active && String(search.query || '').trim());
  const sourceRuns = searchActive ? search.runs || [] : historyMergedRuns();
  let threads = groupRunsByThread(sourceRuns);
  if (state.modeFilter) {
    threads = threads.filter((entry) =>
      entry.runs.some((run) => normalizeModeId(run.mode) === state.modeFilter),
    );
  }
  const limit = state.historyLimit || 12;
  const visibleLimit = searchActive || state.historyExpanded ? 500 : limit;
  const active = threads.filter((entry) => !entryArchived(entry));
  const archived = threads.filter((entry) => entryArchived(entry)).slice(0, visibleLimit);
  const tree = bucketThreads(active, visibleLimit);
  const entries = [...tree.groups.flatMap((group) => group.entries), ...archived];
  updateHistoryControls(searchActive, search);
  // 指纹跳过（R2-16）：运行期间每 3 秒轮询一次，内容没变就不重建 DOM，
  // 焦点与读屏位置都不会被 replaceChildren 冲掉。
  const sig =
    historySignature(entries, archived, tree.groups) +
    JSON.stringify([
      searchActive,
      search.query || '',
      search.nextCursor || '',
      search.total || 0,
      search.projectId || '',
      search.from || '',
      search.to || '',
    ]);
  if (sig === historySig) return;
  historySig = sig;
  const focusKey = focusedHistoryKey();
  const frag = document.createDocumentFragment();
  let seq = 0;
  for (const group of tree.groups) {
    frag.append(renderWorkspaceGroup(group.key, group.entries, ++seq));
  }
  if (archived.length) frag.append(renderArchivedGroup(archived));
  if (!tree.total && !archived.length) {
    const emptyText = searchActive
      ? t('没有匹配的会话')
      : state.modeFilter
        ? t('没有这种类型的会话')
        : t('还没有会话');
    frag.append(elem('li', 'history-empty', emptyText));
  }
  ui.historyList.replaceChildren(frag);
  restoreHistoryFocus(focusKey);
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

function isActiveRunState(run) {
  return Boolean(run?.id) && !TERMINAL.has(String(run.state || ''));
}

function activeRunsSorted() {
  return [...(state.activeRuns || new Map()).values()].sort((a, b) =>
    String(b.createdAt || b.startedAt || '').localeCompare(String(a.createdAt || a.startedAt || '')),
  );
}

function ensureHistoryWatch() {
  const controller = getRunViewController?.();
  if (!controller) return;
  if ((state.activeRuns?.size || 0) > 0) controller.startHistoryWatch?.();
  else controller.stopHistoryWatch?.();
}

/** 更新单条活跃 run 的快照（来自发起/SSE/轮询/取消响应）。 */
function trackActiveRun(run) {
  if (!run?.id) return;
  if (!(state.activeRuns instanceof Map)) state.activeRuns = new Map();
  if (isActiveRunState(run)) {
    state.activeRuns.set(run.id, { ...(state.activeRuns.get(run.id) || {}), ...run });
  } else if (state.activeRuns.has(run.id)) {
    state.activeRuns.delete(run.id);
  }
  ensureHistoryWatch();
  renderActiveRuns();
}

/** 从 /api/state 的运行列表同步活跃集合（刷新/重连后恢复观察多个活跃 run）。 */
function syncActiveRunsFromList(list) {
  if (!Array.isArray(list)) return;
  if (!(state.activeRuns instanceof Map)) state.activeRuns = new Map();
  for (const run of list) {
    if (!run?.id) continue;
    if (isActiveRunState(run)) {
      state.activeRuns.set(run.id, { ...(state.activeRuns.get(run.id) || {}), ...run });
    } else if (state.activeRuns.has(run.id)) {
      state.activeRuns.delete(run.id);
    }
  }
  ensureHistoryWatch();
  renderActiveRuns();
}

function hasActiveRuns() {
  return (state.activeRuns?.size || 0) > 0;
}

function renderActiveRuns() {
  const host = ui.activeRuns;
  if (!host) return;
  const list = activeRunsSorted();
  host.hidden = list.length === 0;
  if (!list.length) {
    activeRunsSig = '';
    host.replaceChildren();
    return;
  }
  const sig = list
    .map((run) =>
      [
        run.id,
        run.state || '',
        run.outcome || '',
        run.prompt || '',
        run.title || '',
        state.run?.id === run.id ? '1' : '0',
        state.cancelPendingRuns?.has(run.id) ? '1' : '0',
      ].join('|'),
    )
    .join('§');
  if (sig === activeRunsSig) return;
  activeRunsSig = sig;
  const frag = document.createDocumentFragment();
  frag.append(elem('span', 'active-runs-label', t('正在运行的会话')));
  for (const run of list) {
    const row = elem('div', 'active-run');
    if (state.run?.id === run.id) row.classList.add('is-viewing');
    const open = elem('button', 'active-run-open');
    open.type = 'button';
    const rawTitle = firstLine(run.prompt || '') || run.title || run.id;
    const label = rawTitle.length > 24 ? `${rawTitle.slice(0, 24)}…` : rawTitle;
    open.textContent = `${label} · ${runText(run.state, run.outcome)}`;
    open.title = t('切换查看这个正在运行的会话');
    open.addEventListener('click', () => {
      if (state.run?.id === run.id) return;
      getRunStreamController?.()?.loadRun(run.id);
    });
    const pending = Boolean(state.cancelPendingRuns?.has(run.id));
    const stop = elem('button', 'active-run-stop', pending ? t('停止中…') : t('停止'));
    stop.type = 'button';
    stop.disabled = pending;
    stop.title = t('停止这个正在运行的会话');
    stop.addEventListener('click', (event) => {
      event.stopPropagation();
      getRunStreamController?.()?.cancelRun(run.id);
    });
    row.append(open, stop);
    frag.append(row);
  }
  host.replaceChildren(frag);
}

/**
 * 有没有当前舞台正在查看的会话在跑。看当前 run 的状态与后台活跃集合，
 * 不再把单个 liveRunId 当成全局锁。
 */
function isRunActive() {
  const run = state.run;
  if (!run) return false;
  if (state.liveRunId === run.id) return true;
  return state.activeRuns?.has(run.id) === true && !TERMINAL.has(String(run.state || ''));
}

/**
 * 认领一条正在运行的会话（R2-01）。
 *
 * liveRunId 表示「当前舞台正在跟随的活跃 run」；同时认领的 run 全部放进
 * state.activeRuns，顶部运行列表可以切换查看或分别停止（P1-2）。
 */
function adoptLiveRun(runId, run = null) {
  if (!runId) return;
  const known = run && run.id === runId ? run : state.runs.find((item) => item.id === runId);
  if (known) rememberRun(known);
  state.liveRunId = runId;
  state.settled = false;
  if (!(state.activeRuns instanceof Map)) state.activeRuns = new Map();
  trackActiveRun(known || { id: runId, state: 'RUNNING' });
  renderHistory();
  getComposerController?.()?.refresh();
  const runViewController = getRunViewController?.();
  runViewController?.startHistoryWatch();
  if (runViewController) runViewController.refreshHistory();
}

function canSend() {
  return (
    Boolean(state.token) &&
    !state.busy &&
    state.selected.size > 0 &&
    selectedHarnesses().some((harness) => harness.authStatus !== 'missing') &&
    ui.prompt.value.trim().length > 0
  );
}

function syncRunControls() {
  const viewedActive = Boolean(state.run) && isRunActive();
  ui.stopBtn.hidden = !viewedActive;
  ui.stopBtn.disabled = state.cancelPending;
  if (viewedActive && state.run?.id) {
    ui.stopBtn.title = t('停止当前查看的运行 {id}', { id: state.run.id });
  } else {
    ui.stopBtn.removeAttribute('title');
  }
  // 「新建会话」恒定可用：它同时承担「清空当前工作空间选择」的入口。
  if (ui.newBtn) ui.newBtn.disabled = false;

  // 工具栏徽标与黑板标题同一个口径：去重后的参与者人数，不是步骤/条目数。
  const participants = state.run ? participantCount(state.run) : 0;
  ui.boardBtn.hidden = participants === 0;
  if (participants) ui.boardCount.textContent = String(participants);

  renderActiveRuns();
  document.title = hasActiveRuns() ? `● ${t('icolink · 协作台')}` : t('icolink · 协作台');
}

/**
 * 空状态中央显示当前协作模式：名字给到最大字号，下面一句话说清它怎么跑。
 * 任务一开始 `#empty-state` 就整体隐藏，所以这段描述天然只在「还没开始时」出现。
 */
