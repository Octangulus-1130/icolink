/* icolink · 状态落地与侧栏三类列表
   /api/state 回来的快照怎么进 state，以及模式、执行者、会话历史三块怎么画。
   这里也放着「能不能发送」的判定：它读的就是这三块共同维护的选择状态。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入；控制器是延迟取的
   （装配顺序上它们晚于本模块创建），所以用 get 回调而不是直接传值。 */

import { getLocale, t } from '../i18n.js';
import { elem } from './dom.js';

let ui;
let state;
let prefs;
let PROJECT_KEY;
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
let getRunStreamController;
let getRunViewController;
// 上次渲染时的内容指纹（R2-16）：轮询结果没变就不重建整张历史列表。
let historySig = '';
// 协作类型筛选的选项指纹：运行列表每几秒刷新一次，选项没变就不动下拉 DOM，
// 否则打开的下拉会被重建、键盘焦点也会丢。
let modeFilterSig = '';
const MODE_FILTER_KEY = 'icolink.modeFilter';
const COLLAPSED_PROJECTS_KEY = 'icolink.collapsedProjects';
// 项目分组折叠状态（内存缓存 + localStorage）：收起「默认项目」等分组后刷新仍保持。
let collapsedProjects = null;

export function createSessionList(ctx) {
  ({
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
  } = ctx);
  getProjectsController = ctx.getProjectsController;
  getComposerController = ctx.getComposerController;
  getHarnessesController = ctx.getHarnessesController;
  getRunStreamController = ctx.getRunStreamController;
  getRunViewController = ctx.getRunViewController;
  ui.modeFilter?.addEventListener('change', () => {
    state.modeFilter = ui.modeFilter.value || '';
    prefs.set(MODE_FILTER_KEY, state.modeFilter);
    renderHistory();
  });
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
    rememberRun,
    selectedHarnesses,
    isRunActive,
    canSend,
    syncRunControls,
    adoptLiveRun,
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
  if (!state.exportDir) state.exportDir = data.defaults?.exportDir || '';
}

function resolveStateProject() {
  // 项目（P-309）：恢复上次选择；项目已被删除/归档时回到「全部运行」，
  // 而不是让侧栏停在一个不存在的 id 上筛出空列表。
  const savedProject = prefs.get(PROJECT_KEY, '');
  if (!state.projectId && savedProject && state.projects.some((project) => project.id === savedProject)) {
    state.projectId = savedProject;
  }
  if (state.projectId && !state.projects.some((project) => project.id === state.projectId)) {
    state.projectId = '';
  }
  // 协作类型筛选：恢复上次选择；选项里已经没有这个类型（比如旧版历史被清空）
  // 就回到「全部类型」，别让列表停在一个选不出来的空筛选上。
  const savedMode = normalizeModeId(prefs.get(MODE_FILTER_KEY, ''));
  state.modeFilter = savedMode && modeFilterOptions().some((item) => item.id === savedMode) ? savedMode : '';
  getProjectsController().render();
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
  state.historyLimit = clampInt(state.settings.historyLimit, 4, 40, 12);
  // 「新会话默认」只在没有正在编辑的会话时套用，免得刷新状态把用户的手动切换覆盖掉。
  if (!state.run) {
    state.synthesize = state.settings.synthesizeByDefault !== false;
    ui.synthToggle.checked = state.synthesize;
  }
}

function resolveStateCwd(data) {
  const roots = Array.isArray(state.settings.workspaceRoots) ? state.settings.workspaceRoots : [];
  const savedCwd = prefs.get(CWD_KEY, '');
  if (savedCwd && roots.some((root) => insidePath(savedCwd, root))) state.cwd = savedCwd;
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
  return state.harnesses.filter((harness) => harness.detected || harness.custom || state.showMissing);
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
    const meta = elem('span', 'h-meta', harnessMeta(harness));
    // 冲突时鼠标悬停能看到具体是哪两条引用不一致，而不是只看到一个黄点。
    if (Array.isArray(harness.authDetailKeys) && harness.authDetailKeys.length) {
      meta.title = t('{keys} 指向不同的密钥，其中一条是旧的；这个版本优先用库里的值', {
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
  // 不加 detected 这个条件会把它们算成「待登录」。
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

function historySignature(entries, projects) {
  // 包含当前选中、正在运行、项目菜单与每条会显示的字段（含相对时间，避免「刚刚」长期不刷新）。
  return JSON.stringify([
    state.currentRunId || '',
    state.liveRunId || '',
    state.projectId || '',
    state.modeFilter || '',
    projects.map((project) => [project.id, project.name || '', project.archivedAt || '']),
    entries.map((entry) => [
      entry.latest.id,
      turnNumber(entry.latest),
      entry.latest.state || '',
      entry.latest.outcome || '',
      entry.latest.mode || '',
      entry.root.projectId || '',
      entry.root.title || '',
      entry.root.prompt || '',
      entry.root.createdAt || '',
      relativeTime(entry.latest.createdAt),
    ]),
  ]);
}

function collapsedProjectSet() {
  if (!collapsedProjects) {
    let list = [];
    try {
      const parsed = JSON.parse(prefs.get(COLLAPSED_PROJECTS_KEY, '[]'));
      if (Array.isArray(parsed)) list = parsed.filter((id) => typeof id === 'string');
    } catch {
      list = [];
    }
    collapsedProjects = new Set(list);
  }
  return collapsedProjects;
}

function rememberCollapsedProjects() {
  prefs.set(COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsedProjectSet()]));
}

function projectDisplayName(project) {
  const controller = getProjectsController?.();
  if (controller?.label) return controller.label(project);
  return project?.name || project?.id || '';
}

function entryProjectId(entry) {
  return entry.latest?.projectId || entry.root?.projectId || '';
}

function focusedHistoryKey() {
  const active = document.activeElement;
  if (!active || !ui.historyList?.contains(active)) return '';
  if (active.dataset?.runId) return `run:${active.dataset.runId}`;
  if (active.dataset?.focusKey) return active.dataset.focusKey;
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
    target = ui.historyList?.querySelector(`[data-focus-key="${key}"]`) || null;
  }
  if (target) target.focus({ preventScroll: true });
}

/** 单条会话（话题）按钮：状态点 + 协作模式 + 标题摘要 + 相对时间。 */
function renderHistoryItem(entry) {
  const run = entry.latest;
  const root = entry.root;
  const turns = turnNumber(run);
  const li = elem('li');
  const button = elem('button', 'history');
  button.type = 'button';
  button.dataset.runId = run.id;
  if (entry.runs.some((item) => item.id === state.currentRunId)) button.classList.add('is-current');
  // 正在跑的那一条要认得出来：翻到别的会话时，它是唯一能点回去的地方。
  if (entry.runs.some((item) => item.id === state.liveRunId)) button.classList.add('is-live');

  const dot = elem('span', 'dot');
  if (run.state === 'COMPLETED' && run.outcome !== 'partial') dot.classList.add('ok');
  else if (run.state === 'COMPLETED' || !TERMINAL.has(run.state)) dot.classList.add('warn');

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
  button.title = `${runText(run.state, run.outcome)} · ${root.prompt || run.prompt || ''}`;
  button.addEventListener('click', () => {
    getRunStreamController()
      .loadRun(run.id)
      .catch((error) => toast(errText(error), 'error'));
  });
  li.append(button);
  return li;
}

/** 「全部运行」顶级项：清空当前项目，新会话回到不指定项目的作用域。 */
function renderAllRunsRow(total) {
  const li = elem('li', 'project-group project-all');
  const row = elem('div', 'project-head-row');
  row.append(elem('span', 'project-toggle-spacer'));
  const button = elem('button', 'project-head');
  button.type = 'button';
  button.dataset.focusKey = 'project-all';
  button.setAttribute('aria-pressed', String(!state.projectId));
  button.append(
    icon('i-layers', 'ico project-icon'),
    elem('span', 'project-name', t('全部运行')),
    elem('span', 'project-count', String(total)),
  );
  button.addEventListener('click', () => {
    if (state.projectId) getProjectsController().select('');
  });
  row.append(button);
  li.append(row);
  return li;
}

/**
 * 一个项目（或「未归属项目」）分组：项目作为比会话高一级的父级菜单，
 * 左侧折角控制展开/收起，项目名按钮把该项目设为当前项目（带出默认 cwd / 模式 / 执行者）。
 */
function renderProjectGroup(project, entries) {
  const unassigned = project === null;
  const key = unassigned ? '__unassigned__' : project.id;
  const label = unassigned ? t('未归属项目') : projectDisplayName(project);
  const archived = Boolean(project?.archivedAt);
  const collapsed = collapsedProjectSet().has(key);
  const li = elem('li', 'project-group');
  if (!unassigned) li.dataset.projectId = project.id;
  const row = elem('div', 'project-head-row');
  const subId = `project-sessions-${unassigned ? 'unassigned' : project.id}`;
  if (entries.length) {
    const toggle = elem('button', 'project-toggle');
    toggle.type = 'button';
    toggle.dataset.focusKey = `toggle:${key}`;
    toggle.setAttribute('aria-controls', subId);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    const toggleLabel = () =>
      t(collapsedProjectSet().has(key) ? '展开 {name}' : '折叠 {name}', { name: label });
    toggle.setAttribute('aria-label', toggleLabel());
    toggle.title = toggle.getAttribute('aria-label');
    toggle.append(icon('i-chevron', 'ico project-caret'));
    toggle.addEventListener('click', () => {
      const set = collapsedProjectSet();
      const nextCollapsed = !set.has(key);
      if (nextCollapsed) set.add(key);
      else set.delete(key);
      rememberCollapsedProjects();
      const sub = li.querySelector('.project-sessions');
      if (sub) sub.hidden = nextCollapsed;
      toggle.setAttribute('aria-expanded', String(!nextCollapsed));
      toggle.setAttribute('aria-label', toggleLabel());
      toggle.title = toggle.getAttribute('aria-label');
    });
    row.append(toggle);
  } else {
    row.append(elem('span', 'project-toggle-spacer'));
  }

  const active = !unassigned && state.projectId === project.id;
  const head = elem(unassigned ? 'span' : 'button', unassigned ? 'project-head is-static' : 'project-head');
  if (!unassigned) {
    head.type = 'button';
    head.dataset.projectId = project.id;
    head.dataset.focusKey = `project:${project.id}`;
    head.setAttribute('aria-pressed', String(active));
    head.disabled = archived;
    head.title = archived
      ? t('已归档：历史仍可查，但不能发起新运行。')
      : active
        ? t('当前项目')
        : t('设为当前项目');
    head.addEventListener('click', () => {
      // 已经是当前项目时不再重复套用项目默认值，免得把用户手动改过的模式 / 执行者 / 目录冲掉。
      if (!archived && !active) getProjectsController().select(project.id);
    });
  }
  head.append(
    icon('i-folder', 'ico project-icon'),
    elem('span', 'project-name', archived ? `${label}${t('（已归档）')}` : label),
    elem('span', 'project-count', String(entries.length)),
  );
  row.append(head);
  li.append(row);
  if (entries.length) {
    const sub = elem('ul', 'project-sessions');
    sub.id = subId;
    sub.hidden = collapsed;
    for (const entry of entries) sub.append(renderHistoryItem(entry));
    li.append(sub);
  }
  return li;
}

/** 按项目把话题装进各自的桶；每个项目各保留最近的 historyLimit 条，避免一个项目的旧会话被限流吞掉。 */
function bucketThreads(threads, projects, limit) {
  const byProject = new Map(projects.map((project) => [project.id, []]));
  const unassigned = [];
  for (const entry of threads) {
    const projectId = entryProjectId(entry);
    if (projectId && byProject.has(projectId)) byProject.get(projectId).push(entry);
    else unassigned.push(entry);
  }
  let total = 0;
  for (const [projectId, list] of byProject) {
    const kept = list.slice(0, limit);
    byProject.set(projectId, kept);
    total += kept.length;
  }
  const keptUnassigned = unassigned.slice(0, limit);
  total += keptUnassigned.length;
  return { byProject, unassigned: keptUnassigned, total };
}

function renderHistoryTree(frag, tree, projects) {
  frag.append(renderAllRunsRow(tree.total));
  for (const project of projects) {
    frag.append(renderProjectGroup(project, tree.byProject.get(project.id) || []));
  }
  if (tree.unassigned.length) frag.append(renderProjectGroup(null, tree.unassigned));
}

function renderHistory() {
  renderModeFilter();
  // 同一话题的多轮合并成一条会话：状态/时间取最新一轮，标题取首轮的问题。
  // 协作种类筛选在合并后的条目上叠加：话题里任一属于该类型的轮次即保留。
  let threads = groupRunsByThread(state.runs);
  if (state.modeFilter) {
    threads = threads.filter((entry) =>
      entry.runs.some((run) => normalizeModeId(run.mode) === state.modeFilter),
    );
  }
  const projects = Array.isArray(state.projects) ? state.projects : [];
  const limit = state.historyLimit || 12;
  let tree = null;
  let entries;
  if (projects.length) {
    tree = bucketThreads(threads, projects, limit);
    entries = [...projects.flatMap((project) => tree.byProject.get(project.id) || []), ...tree.unassigned];
  } else {
    entries = threads.slice(0, limit);
  }
  // 指纹跳过（R2-16）：运行期间每 3 秒轮询一次，内容没变就不重建 DOM，
  // 焦点与读屏位置都不会被 replaceChildren 冲掉。
  const sig = historySignature(entries, projects);
  if (sig === historySig) return;
  historySig = sig;
  const focusKey = focusedHistoryKey();
  const frag = document.createDocumentFragment();
  if (!entries.length) {
    frag.append(elem('li', 'history-empty', state.modeFilter ? t('没有这种类型的会话') : t('还没有会话')));
  }
  if (tree) {
    renderHistoryTree(frag, tree, projects);
  } else {
    for (const entry of entries) frag.append(renderHistoryItem(entry));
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

/**
 * 有没有会话在跑。看 liveRunId 而不是 state.run：翻历史时屏幕上那个是存档，
 * 不是它在跑。用 state.run 判断会让「翻一眼历史」把发送按钮解锁，进而能并发
 * 再起一次协作。
 */
function isRunActive() {
  return Boolean(state.liveRunId);
}

/**
 * 认领一条正在运行的会话（R2-01）。
 *
 * liveRunId 是「谁在跑」的唯一来源：发送按钮、停止按钮、3 秒历史观察都看它。
 * 过去只有 send() 与启动恢复会写，续跑 / 分支 / 从历史打开活动运行 /
 * 工作流与触发器启动的运行全都漏了，界面会当成没人在跑。
 */
function adoptLiveRun(runId, run = null) {
  if (!runId) return;
  if (run && run.id === runId) rememberRun(run);
  state.liveRunId = runId;
  state.settled = false;
  const runViewController = getRunViewController?.();
  runViewController?.startHistoryWatch();
  renderHistory();
  getComposerController?.()?.refresh();
  // 工作流 / 触发器发起的运行不在会话侧历史里：立刻拉一次 /api/state（R2-12）。
  // refreshHistory 自己吞掉失败并在下一轮重试，这里不需要再接 catch。
  if (runViewController) runViewController.refreshHistory();
}

function canSend() {
  return (
    Boolean(state.token) &&
    !state.busy &&
    !isRunActive() &&
    state.selected.size > 0 &&
    selectedHarnesses().some((harness) => harness.authStatus !== 'missing') &&
    ui.prompt.value.trim().length > 0
  );
}

function syncRunControls() {
  const active = isRunActive();
  ui.stopBtn.hidden = !active;
  ui.stopBtn.disabled = state.cancelPending;
  // 侧栏那个「新建会话」恒定占位，只按「有没有会话可清空」开关，
  // 免得它一会儿出现一会儿消失，把下面的最近记录顶来顶去。
  ui.newBtn.disabled = !state.run;

  const participants = state.run ? (state.run.steps?.length || 0) + (state.run.synthesis ? 1 : 0) : 0;
  ui.boardBtn.hidden = participants === 0;
  if (participants) ui.boardCount.textContent = String(participants);

  document.title = active ? `● ${t('icolink · 协作台')}` : t('icolink · 协作台');
}

/**
 * 空状态中央显示当前协作模式：名字给到最大字号，下面一句话说清它怎么跑。
 * 任务一开始 `#empty-state` 就整体隐藏，所以这段描述天然只在「还没开始时」出现。
 */
