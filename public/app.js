/* icolink · 协作台前端
   零依赖、零构建。动态文本一律走 textContent，不拼 HTML 字符串。 */

import { t } from './i18n.js';
import { createShell } from './app/shell.js';
import { localizeApiError } from './error-i18n.js';
// Batch 4a：主入口只做装配，产物 / 工作空间 / 统计审计各自有控制器。
import { elem } from './app/dom.js';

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

import { ui } from './app/ui.js';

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

function insidePath(child, parent) {
  const norm = (value) =>
    String(value || '')
      .replace(/\//g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase();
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
    const data = await api(
      `/api/runs/${encodeURIComponent(run.id)}/steps/${encodeURIComponent(step.id)}/output`,
    );
    const blob = new Blob([data?.output || ''], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${String(step.label || step.name || step.id || 'output').replace(
      /[\\/:*?"<>|]+/g,
      '_',
    )}.txt`;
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
/* ── 对话框开关：四个控制器共用同一份实现 ─────────────── */

function showSheet(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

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
  return harnessById(id)?.name || id;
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
}).start();
