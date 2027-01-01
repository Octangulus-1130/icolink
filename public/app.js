/* icolink · 协作台前端
   零依赖、零构建。动态文本一律走 textContent，不拼 HTML 字符串。 */

import { t } from './i18n.js';
import { createShell } from './app/shell.js';
import { harnessDisplayName } from './app/format.js';
// Batch 4a：主入口只做装配，产物 / 工作空间 / 统计审计各自有控制器。
import { elem, openSheet as showSheet, saveBlob } from './app/dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TOKEN_KEY = 'icolink.token';
const CWD_KEY = 'icolink.cwd';
// 项目选择（P-309）：下次打开还停在上次那个项目，而不是每次回到「全部」。
const PROJECT_KEY = 'icolink.project';
const SIDEBAR_KEY = 'icolink.sidebar';
const LOCALE_KEY = 'icolink.locale';
const THEME_KEY = 'icolink.theme';
// 与 src/status.js 的 TERMINAL_STATES 保持一致。服务端是唯一权威，
// 这里只用于「还要不要继续接流」这类本地判断。
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const MAX_RENDER = 400_000;
// 与服务端 GET /api/runs/:id 的单步截断保持一致：接回运行中的协作时，
// 拿回来的只有这么多，超了就要在卡片里标一句，别让中间那段凭空消失。
const RESTORE_LIMIT = 6000;
const MAX_SELECT = 8;
// 普通请求的默认超时（R2-24）：本地服务卡死时也要让按钮恢复，
// 长任务（起运行、打包导出、更新检查、上传）在调用处单独放宽或关闭。
const API_TIMEOUT_MS = 60_000;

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

const ROLE_TEXT = {
  lead: '主管',
  worker: '执行',
  member: '参与',
  maker: '执行角色',
  checker: '复核角色',
  verifier: '验证角色',
  synthesizer: '汇总角色',
};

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
  if (state === 'FAILED' && reason === 'output_filtered') return t('已过滤');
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

import { ui } from './app/ui.js';
import { handleApiResponse } from './error-i18n.js';
import { createStore } from './app/store/store.js';
import { initialState, reduce } from './app/store/entities.js';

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
  // 最近一次检查更新的结果（只保存在内存里，退出应用即忘）。
  update: null,
  // 可恢复的运行（A-406）：启动时扫一次，恢复/忽略之后重扫。
  recoveryEntries: [],
  selected: new Set(),
  // 是否手动改过参与模型；false 时输入区显示「模型 · 自动」。
  selectionManual: false,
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
  // 侧栏历史分页/搜索（P1-1a）：/api/state 首屏给最近 40 条；
  // 「加载更多」走 GET /api/runs 追加，搜索也走该接口，覆盖磁盘保留的全部历史。
  historyBaseCursor: '',
  historyCursor: '',
  historyExtra: [],
  historyExpanded: false,
  historySearch: {
    query: '',
    active: false,
    runs: [],
    nextCursor: null,
    total: 0,
    scanned: 0,
    truncated: false,
    loading: false,
  },
  historySearchSeq: 0,
  cwd: '',
  run: null,
  currentRunId: null,
  // 同一话题此前的轮次（多轮对话）：[{ run, answer }]，按轮次升序；当前轮就是
  // state.run（最新一轮），由 #channels / #synthesis 展示。空数组表示单轮或新会话。
  threadTurns: [],
  // 当前话题已有的最新轮次（查看旧轮次时提示「继续第 N 轮」按它算）与话题键。
  threadLatestTurn: 0,
  threadKey: '',
  // 打开续跑确认框时记住是哪一次运行：确认按钮不带 id，别从界面反查。
  resumeId: null,
  // 真正在跑的那个会话。它和 state.run（正在看的那个）必须分开：翻历史时
  // state.run 会变，但运行本身不会因此停下。发消息按钮、停止按钮、窗口标题
  // 都要盯着这个，否则「在看哪个」和「在跑哪个」一混，就会出现
  // 「翻了一眼历史，结果又能再发一条」。
  liveRunId: null,
  // P1-2：本窗口知道的所有正在运行的会话（runId → 最新公开快照）。
  // liveRunId 只表示「当前舞台正在跟随的活跃 run」；翻历史或同时查看
  // 另一条运行时，其它活跃 run 继续留在这里，由顶部运行列表切换/停止。
  activeRuns: new Map(),
  // 正在等待持有进程确认停止的 runId 集合（跨进程取消 202 之后置位）。
  cancelPendingRuns: new Set(),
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
  // 协作种类筛选（只筛侧栏历史）：空串表示全部类型。
  modeFilter: '',
  // 共享路径选择器（U04 尾项）：只读浏览项目目录，{path,parent,entries,picked}。
  sharePicker: null,
  // 工作空间（P-308）最近一次拉到的快照；导出（P-307）的目标与默认目录。
  workspace: null,
  exportTarget: null,
  exportDir: '',
  busy: false,
  settled: false,
  cancelPending: false,
  // P1-3 阶段 A1：运行所属项目/工作区的周月累计（GET /api/runs/:id 或预算接口回填）。
  // Phase 1：计划卡草稿状态（发送 → 草稿计划 → 用户点击确认并运行）
  draftPlan: null,
  draftSelectedNodeId: '',
  runBudgetUsage: null,
  // 预算授权的请求在飞时按钮要禁用：连点两次会追加两次额度，
  // 而用户以为自己只点了一次。
  budgetPending: false,
  stream: null,
  // 当前仍在跟随（SSE 或轮询）的运行 id：流断了改轮询时 stream 会清空，
  // 但这一条仍由轮询接管，需要记住它来避免重复 loadRun。
  followedRunId: '',
  pollTimer: null,
  // 轮询代号与连续失败次数（R2-25）：失败后退避重试，代号作废旧计时器与在途请求。
  pollGen: 0,
  pollFailures: 0,
  // 任务中心（C03-2）：对话之外的两个视图。
  runView: 'chat',
  // 最近一次事件落盘切换返回的落盘/溢出结果（P2-06）；按 runId 匹配。
  eventsPersistResult: null,
  channels: new Map(),
  synth: null,
  synthOpened: false,
  synthTouched: false,
  board: null,
  boardOpen: false,
  boardTimer: null,
  inboxPendingCount: 0,
  // 详情面板正在编辑哪个 Harness；null 表示面板是关的。
  detailId: null,
};

// 单一 store（批次 1a）：旧 state.run / draftPlan / draftSelectedNodeId 通过
// getter/setter 门面指向 Store，控制器保留旧读写语法但不再维护第二份权威值。
const store = createStore({ reducer: reduce, initialState });
let legacyRun = null;
Object.defineProperty(state, 'run', {
  configurable: true,
  enumerable: true,
  get() {
    const s = store.getState();
    const id = s.activeRunId;
    return (id && s.runs[id]) || legacyRun;
  },
  set(value) {
    legacyRun = value || null;
    if (value && value.id) store.dispatch({ type: 'compat/run', run: value });
    else store.dispatch({ type: 'compat/clear' });
  },
});

Object.defineProperty(state, 'draftPlan', {
  configurable: true,
  enumerable: true,
  get() {
    return store.getState().draftPlan;
  },
  set(value) {
    store.dispatch({ type: 'draftPlan/set', plan: value || null });
  },
});

Object.defineProperty(state, 'draftSelectedNodeId', {
  configurable: true,
  enumerable: true,
  get() {
    return store.getState().ui.draftSelectedNodeId || '';
  },
  set(value) {
    store.dispatch({ type: 'ui/setDraftSelectedNode', nodeId: value || '' });
  },
});

/* ── 小工具 ─────────────────────────────────────────────── */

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
  const parts = String(value || '')
    .split(/[\\/]/)
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(value || '');
}

/**
 * 词法上判断 child 是否位于 parent 目录内（只用于界面提示与默认值选择，不是权限校验）。
 * 统一分隔符并折叠 `.` / `..`：`C:\root\..\other` 不会再被字符串前缀误判为在 root 内（R2-37）；
 * 相对路径与绝对路径不互相包含；大小写按 Windows 习惯忽略。
 */
function insidePath(child, parent) {
  const normalize = (value) => {
    const raw = String(value || '')
      .trim()
      .replace(/\\/g, '/');
    if (!raw) return null;
    let prefix = '';
    let rest = raw;
    const drive = /^([A-Za-z]:)\/?/.exec(raw);
    if (drive) {
      prefix = `${drive[1].toLowerCase()}/`;
      rest = raw.slice(drive[0].length);
    } else if (raw.startsWith('//')) {
      prefix = '//';
      rest = raw.slice(2);
    } else if (raw.startsWith('/')) {
      prefix = '/';
      rest = raw.slice(1);
    }
    const parts = [];
    for (const part of rest.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length) parts.pop();
        else if (!prefix) parts.push('..');
        else return null; // 越过根目录：不可能在目录内
      } else {
        parts.push(part.toLowerCase());
      }
    }
    return { prefix, parts };
  };
  const target = normalize(child);
  const root = normalize(parent);
  if (!target || !root || target.prefix !== root.prefix) return false;
  if (target.parts.includes('..') || root.parts.includes('..')) return false;
  if (target.parts.length < root.parts.length) return false;
  return root.parts.every((part, index) => target.parts[index] === part);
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

/**
 * 提示条放哪一层：
 * - 有模态弹窗时，放进弹窗内容区、页脚上方（随弹窗一起处于 top layer）。
 *   否则提示条留在 body 里会被遮罩与弹窗压在下面——弹窗内保存/读取失败时
 *   界面亮了红框却整条不可见。
 * - 没有弹窗时固定在视口右上，但下沿按当前工具栏实际高度让位：运行中顶栏
 *   会多出一两行进度/预算，写死 52px 会压住「停止 / 更多」。
 */
function placeToastHost(host) {
  if (!host) return;
  const dialogInner = document.querySelector('dialog[open] .sheet-inner');
  if (dialogInner) {
    host.classList.add('is-in-dialog');
    const foot = dialogInner.querySelector(':scope > .sheet-foot');
    if (host.parentElement !== dialogInner || (foot && host.nextElementSibling !== foot)) {
      if (foot) dialogInner.insertBefore(host, foot);
      else dialogInner.append(host);
    }
    return;
  }
  host.classList.remove('is-in-dialog');
  if (host.parentElement !== document.body) document.body.append(host);
  const toolbar = document.querySelector('.toolbar');
  const view = document.body.dataset.view || 'sessions';
  const toolbarRect = toolbar && view === 'sessions' ? toolbar.getBoundingClientRect() : null;
  const hostTop = toolbarRect && toolbarRect.height > 4 ? Math.ceil(toolbarRect.bottom) + 10 : 60;
  host.style.setProperty('--toasts-top', `${hostTop}px`);
  const win = document.getElementById('window');
  const winRect = win?.getBoundingClientRect();
  const right =
    winRect && winRect.width ? Math.max(10, Math.round(window.innerWidth - winRect.right) + 14) : 18;
  host.style.setProperty('--toasts-right', `${right}px`);
}

function toast(message, tone = 'info') {
  const text = String(message || '').trim();
  if (!text) return;
  const host = ensureToastHost();
  placeToastHost(host);
  const node = elem('div', 'toast', text);
  if (tone === 'error') {
    node.classList.add('is-error');
    node.setAttribute('role', 'alert');
  }
  host.append(node);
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

function timeoutError() {
  const error = new Error(t('请求超时，本地服务没有在预期时间内响应'));
  error.code = 'timeout';
  return error;
}

function abortError() {
  const error = new Error(t('已取消规划'));
  error.code = 'aborted';
  return error;
}

function offlineError() {
  setConn(false);
  const error = new Error(t('连不上本地服务，进程可能已经退出了'));
  error.code = 'offline';
  return error;
}

function requestTimeoutMs(options) {
  if (options.timeout === undefined) return API_TIMEOUT_MS;
  const value = Number(options.timeout);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** fetch 的初始化参数：FormData 上传不能手写 Content-Type（会顶掉 boundary）。 */
function requestInit(options, controller) {
  const hasBody = options.body !== undefined;
  const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
  return {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${state.token}`,
      ...(hasBody && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    body: hasBody ? (isForm ? options.body : JSON.stringify(options.body)) : undefined,
    cache: 'no-store',
    signal: controller?.signal,
  };
}

/**
 * 统一请求入口。
 *
 * - 选项里的 `timeout` 是毫秒数，0 表示不设超时，缺省 60 秒（R2-24）；
 * - `body` 可以是普通对象（按 JSON 发送）或 FormData（附件上传，R2-26）。
 */
async function api(path, options = {}, attempt = 0) {
  const method = options.method || 'GET';
  const timeoutMs = requestTimeoutMs(options);
  const external = options.signal || null;
  if (external?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  const onExternalAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  if (external) external.addEventListener('abort', onExternalAbort, { once: true });
  const timer =
    timeoutMs > 0
      ? window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : 0;
  try {
    let response;
    try {
      response = await fetch(path, requestInit(options, controller));
    } catch {
      if (abortedByCaller || external?.aborted) throw abortError();
      if (timedOut || controller.signal.aborted) throw timeoutError();
      // 浏览器可能复用了一条服务端已回收的连接，只读请求重试一次即可。
      if (method === 'GET' && attempt === 0 && !external) return await api(path, options, 1);
      throw offlineError();
    }
    if (abortedByCaller || external?.aborted) throw abortError();
    // 响应状态、错误本地化与 JSON 解析统一交给共享实现（R2-24 / R2-26）。
    return await handleApiResponse(response, {
      showBoot,
      setConn,
      timeoutAborted: timedOut,
    });
  } finally {
    if (timer) window.clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

/* ── 状态落地 ───────────────────────────────────────────── */

/* ── 附件：选文件 / 选文件夹 / 拖进来 ─────────────────────── */

/**
 * 上传走 multipart，不能复用 api()：那里会强制 Content-Type: application/json，
 * 把浏览器自动生成的 boundary 顶掉，服务端就再也切不出文件段了。
 */
/* ── 舞台：频道卡片 ─────────────────────────────────────── */

/* ── 运行：发起、跟随、停止 ─────────────────────────────── */

/* ── 文本与复制 ─────────────────────────────────────────── */

/** 二进制读取：图片预览要走 Blob，不能按 JSON 解。 */
async function apiBlob(path, attempt = 0) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(path, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      if (attempt === 0) return await apiBlob(path, 1);
      throw offlineError();
    }
    return await handleApiResponse(response, {
      showBoot,
      setConn,
      timeoutAborted: controller.signal.aborted,
      blob: true,
    });
  } finally {
    window.clearTimeout(timer);
  }
}

/** 单步全文下载（C03-3）。快照里只有前 6000 字，这里按需拿完整输出。 */
async function downloadStepOutput(step, button) {
  const run = state.run;
  if (!run) return;
  button.disabled = true;
  try {
    const data = await api(
      `/api/runs/${encodeURIComponent(run.id)}/steps/${encodeURIComponent(step.id)}/output`,
    );
    const blob = new Blob([data?.output || ''], { type: 'text/plain;charset=utf-8' });
    const filename = `${String(step.label || step.name || step.id || 'output').replace(
      /[\\/:*?"<>|]+/g,
      '_',
    )}.txt`;
    saveBlob(blob, filename);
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

/* ── 设置面板 ───────────────────────────────────────────── */

/** 主题：跟随系统交给媒体查询，显式选择时用 data-theme 覆盖。 */
function applyTheme(mode) {
  const theme = mode === 'light' || mode === 'dark' ? mode : '';
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  prefs.set(THEME_KEY, theme || 'system');
}

/* ── 网络行为（P-312） ───────────────────────────────────── */

/**
 * kind 的界面文案。
 *
 * 台账里只放机器可读的分类，翻译留在界面这一层：分类是数据，措辞是界面。
 */
/* ── 对话框开关：统一入口在 app/dom.js#openSheet（R2-34） ── */

function hideSheet(dialog) {
  if (dialog.open) dialog.close();
  else dialog.removeAttribute('open');
}

/* ── 添加自定义 Harness ─────────────────────────────────── */

function harnessById(id) {
  return state.harnesses.find((item) => item.id === id) || null;
}

/** 执行者显示名：认不出这个 id 时退回 id 本身，不留空。 */
function harnessLabel(id) {
  return harnessDisplayName(id, state.harnesses || []);
}

/* ── 输入区 ─────────────────────────────────────────────── */

function autosizePrompt() {
  const lines = ui.prompt.value.split('\n');
  let rows = 0;
  for (const line of lines) rows += Math.max(1, Math.ceil(line.length / 68));
  ui.prompt.rows = Math.min(8, Math.max(3, rows));
}

/* ── 装配 ─────────────────────────────────────────────────
   主入口只持有常量、state 与共享服务；视图切换、事件绑定、启动在 app/shell.js。 */

createShell({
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
}).start();
