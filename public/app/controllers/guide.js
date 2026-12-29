/* icolink · 使用指南（原帮助 + 快速开始）
   蒙版虚化的分步教程：11 步讲页面与边界，最后一步内嵌原快速开始的配置面板
   （工作目录 / 执行者 / 安全边界 / 示例任务），看完页面再准备第一次运行；
   不再保留独立的帮助与快速开始对话框。
   每一步会框出讲到的那个位置（当前视图可见时），卡片贴着它换边；找不到目标就回退居中卡片。 */

import { t } from '../../i18n.js';
import { openSheet, pickDirectory } from '../dom.js';

let ui;
let state;
let prefs;
let cwdKey;
const deps = {};

export function createGuideController(ctx) {
  Object.assign(deps, ctx);
  ({ ui, state, prefs, cwdKey } = ctx);
  return { bind: () => bindGuide() };
}

function api(...args) {
  return deps.request(...args);
}
function toast(...args) {
  return deps.notify(...args);
}
function errText(error) {
  return deps.errorText(error);
}
function insidePath(child, parent) {
  return deps.insidePath(child, parent);
}
function autosizePrompt() {
  return deps.autosizePrompt();
}
function refreshComposer() {
  return deps.refreshComposer();
}
function renderHarnesses() {
  return deps.renderHarnesses();
}
function pruneSelection() {
  return deps.pruneSelection();
}

const QUICK_SAMPLES = [
  {
    id: 'explore',
    title: '先看看这个目录',
    desc: '让一个执行者读目录、总结项目；空目录就写一份 README。',
    prompt:
      '在当前工作目录里列出文件，用 5 句话总结这个项目是做什么的；如果目录是空的，就创建 README.md 写一段简介。',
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

const tourState = { step: 1 };
const quickState = { sandboxMode: 'off', sample: 'explore', applying: false };

function quickSamples() {
  return QUICK_SAMPLES.map((item) => ({
    ...item,
    title: t(item.title),
    desc: t(item.desc),
    prompt: item.prompt ? t(item.prompt) : '',
  }));
}

function quickRoots() {
  return Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
}

/* ── 目标聚光：框出这一步讲到的位置，卡片就近换边 ─────── */

// 每一步要框的位置，按优先级排列：当前视图里的目标不在（窄屏收起、切到了别的页）
// 就退到导航入口或侧栏把手；都没有就回到居中卡片（只有蒙版虚化，不画框）。
const TOUR_TARGETS = {
  1: [],
  2: ['#side-sessions', '#composer', '#nav-sessions', '#show-sidebar', '.nav-drawer-btn'],
  3: ['#composer', '#nav-sessions', '#show-sidebar', '.nav-drawer-btn'],
  4: ['.section-history', '#sidebar-status', '#show-sidebar', '.nav-drawer-btn'],
  5: ['.wf-toolbar', '#wb-more-btn', '#new-btn', '#graph-pane', '#show-sidebar', '.nav-drawer-btn'],
  6: [
    '#automation-drawer #side-triggers',
    '#nav-triggers',
    '#sidebar-status',
    '#show-sidebar',
    '.nav-drawer-btn',
  ],
  7: ['#open-settings', '#sidebar-status', '#show-sidebar', '.nav-drawer-btn'],
  8: ['#open-doctor', '#sidebar-status', '#show-sidebar', '.nav-drawer-btn'],
  9: ['#harness-picker-btn', '#harness-popover', '#sidebar-status', '#show-sidebar', '.nav-drawer-btn'],
  10: [],
  11: [],
};
// 卡片优先贴在哪边：底部输入区放上面，页头工具条 / 侧栏按钮放下面或右侧。
// 放不下就按 右 → 下 → 上 → 左 换边；没有列出的目标默认先试右边。
const TOUR_PLACE_BY_TARGET = {
  '#composer': 'top',
  '#new-btn': 'bottom',
  '#wb-more-btn': 'bottom',
  '.wf-toolbar': 'bottom',
  '#automation-drawer #side-triggers': 'left',
};
const TOUR_SIDES = ['right', 'bottom', 'top', 'left'];
const TOUR_EDGE = 12; // 卡片离视口边缘
const TOUR_GAP = 16; // 卡片离高亮框
const TOUR_PAD = 8; // 高亮框比目标外扩一圈
const TOUR_ARROW = 14; // 指向箭头（旋转 45° 的正方形）

let tourLayers = null;
let tourFrame = 0;

/** 指南专用的三层装饰（遮罩四周 / 高亮框 / 指向箭头），只在第一次打开时建。 */
function ensureTourLayers() {
  if (tourLayers) return tourLayers;
  const dialog = ui.helpDialog;
  const card = dialog?.querySelector('.tour-inner');
  if (!dialog || !card) return null;
  const layer = (className) => {
    const node = document.createElement('div');
    node.className = className;
    node.setAttribute('aria-hidden', 'true');
    return node;
  };
  const shade = layer('tour-shade');
  const panels = layer('tour-shade-panels');
  const boxes = {};
  for (const side of ['top', 'bottom', 'left', 'right']) {
    const panel = document.createElement('i');
    panel.dataset.tourPanel = side;
    panels.append(panel);
    boxes[side] = panel;
  }
  const spot = layer('tour-spot');
  const arrow = layer('tour-arrow');
  arrow.hidden = true;
  card.before(shade, panels, spot, arrow);
  tourLayers = { dialog, card, shade, panels, boxes, spot, arrow };
  return tourLayers;
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 元素在视口里真正露出的矩形：被收起的侧栏、隐藏视图或滚动容器裁掉的不算。 */
function visibleTourBox(node) {
  if (!node || node.closest('[hidden]') || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
    return null;
  }
  const rect = node.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return null;
  const box = {
    left: Math.max(rect.left, 0),
    top: Math.max(rect.top, 0),
    right: Math.min(rect.right, window.innerWidth),
    bottom: Math.min(rect.bottom, window.innerHeight),
  };
  for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const parentStyle = getComputedStyle(parent);
    const clipX = /(hidden|clip|auto|scroll)/.test(parentStyle.overflowX);
    const clipY = /(hidden|clip|auto|scroll)/.test(parentStyle.overflowY);
    if (!clipX && !clipY) continue;
    const parentRect = parent.getBoundingClientRect();
    if (clipX) {
      box.left = Math.max(box.left, parentRect.left);
      box.right = Math.min(box.right, parentRect.right);
    }
    if (clipY) {
      box.top = Math.max(box.top, parentRect.top);
      box.bottom = Math.min(box.bottom, parentRect.bottom);
    }
  }
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  if (width < 24 || height < 14) return null;
  // 宽屏收起侧栏时，里面的整块内容只剩窄条：不把被裁掉大半的区域当成目标。
  if (width < rect.width * 0.6 && width < 160) return null;
  // 图标按钮可以很小；但表单 / 列表 / 面板类的容器若只剩窄条，框出来没有意义。
  if (!node.matches('button') && width < 120) return null;
  return box;
}

function findTourTarget(step) {
  for (const selector of TOUR_TARGETS[step] || []) {
    for (const node of document.querySelectorAll(selector)) {
      if (ui.helpDialog?.contains(node)) continue;
      const box = visibleTourBox(node);
      if (box) return { ...box, selector };
    }
  }
  return null;
}

/** 目标会让出一块矩形（hole），卡片只能在没有被占用的那侧找位置。 */
function tourSpace(hole, vw, vh) {
  return {
    right: vw - hole.right - TOUR_GAP - TOUR_EDGE,
    left: hole.left - TOUR_GAP - TOUR_EDGE,
    bottom: vh - hole.bottom - TOUR_GAP - TOUR_EDGE,
    top: hole.top - TOUR_GAP - TOUR_EDGE,
  };
}

function chooseTourPlace(selector, space, width) {
  const sideMin = Math.min(width, 300);
  const fits = {
    right: space.right >= sideMin,
    left: space.left >= sideMin,
    bottom: space.bottom >= 176 && width >= 260,
    top: space.top >= 176 && width >= 260,
  };
  const preferred = TOUR_PLACE_BY_TARGET[selector] || 'right';
  const order = [preferred, ...TOUR_SIDES.filter((side) => side !== preferred)];
  return order.find((side) => fits[side]) || '';
}

function centerTourCard(card, vw, vh) {
  const narrow = vw <= 560;
  const edge = narrow ? 8 : 16;
  card.style.width = `${Math.min(760, vw - edge * 2)}px`;
  card.style.maxHeight = `${Math.min(780, vh - (narrow ? 24 : 56))}px`;
  const width = card.offsetWidth;
  const height = card.offsetHeight;
  card.style.left = `${Math.max(0, Math.round((vw - width) / 2))}px`;
  card.style.top = `${Math.max(0, Math.round((vh - height) / 2))}px`;
}

function measureTourCard(card, place, space, width, vh) {
  card.style.width = `${Math.round(width)}px`;
  if (place === 'right' || place === 'left') {
    card.style.maxHeight = `${Math.max(200, Math.min(vh - TOUR_EDGE * 2, 780))}px`;
  } else {
    card.style.maxHeight = `${Math.max(150, Math.min(space[place], 780))}px`;
  }
  return { width: card.offsetWidth, height: card.offsetHeight };
}

function placeTourCard(card, place, hole, size) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const centerX = hole.left + (hole.right - hole.left) / 2;
  let left;
  let top;
  if (place === 'right') {
    left = hole.right + TOUR_GAP;
    top = clampNumber(hole.top, TOUR_EDGE, vh - TOUR_EDGE - size.height);
  } else if (place === 'left') {
    left = hole.left - TOUR_GAP - size.width;
    top = clampNumber(hole.top, TOUR_EDGE, vh - TOUR_EDGE - size.height);
  } else {
    left = clampNumber(centerX - size.width / 2, TOUR_EDGE, vw - TOUR_EDGE - size.width);
    top = place === 'bottom' ? hole.bottom + TOUR_GAP : hole.top - TOUR_GAP - size.height;
    top = clampNumber(top, TOUR_EDGE, vh - TOUR_EDGE - size.height);
  }
  // 无边框窗口的右上角是系统按钮：卡片压上去时往下让一点。
  if (document.body.classList.contains('is-app') && left + size.width > vw - 152 && top < 60) {
    top = Math.max(top, Math.min(60, vh - TOUR_EDGE - size.height));
  }
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
  return { left, top, width: size.width, height: size.height };
}

/** 四周四块只在洞外压暗并虚化；目标那块保持清晰。 */
function paintTourPanels(layers, hole, vw, vh) {
  const set = (side, left, top, width, height) => {
    const node = layers.boxes[side].style;
    node.left = `${left}px`;
    node.top = `${top}px`;
    node.width = `${Math.max(0, width)}px`;
    node.height = `${Math.max(0, height)}px`;
  };
  set('top', 0, 0, vw, hole.top);
  set('bottom', 0, hole.bottom, vw, vh - hole.bottom);
  set('left', 0, hole.top, hole.left, hole.bottom - hole.top);
  set('right', hole.right, hole.top, vw - hole.right, hole.bottom - hole.top);
}

function placeTourSpot(layers, hole) {
  const style = layers.spot.style;
  style.left = `${hole.left}px`;
  style.top = `${hole.top}px`;
  style.width = `${hole.right - hole.left}px`;
  style.height = `${hole.bottom - hole.top}px`;
}

function placeTourArrow(layers, box, hole, place) {
  const arrow = layers.arrow;
  const centerX = hole.left + (hole.right - hole.left) / 2;
  const centerY = hole.top + (hole.bottom - hole.top) / 2;
  const minX = box.left + 24;
  const maxX = Math.max(minX, box.left + box.width - 24);
  const minY = box.top + 24;
  const maxY = Math.max(minY, box.top + box.height - 24);
  let x;
  let y;
  let side;
  if (place === 'right') {
    x = box.left;
    y = clampNumber(centerY, minY, maxY);
    side = 'is-left';
  } else if (place === 'left') {
    x = box.left + box.width;
    y = clampNumber(centerY, minY, maxY);
    side = 'is-right';
  } else if (place === 'bottom') {
    x = clampNumber(centerX, minX, maxX);
    y = box.top;
    side = 'is-up';
  } else {
    x = clampNumber(centerX, minX, maxX);
    y = box.top + box.height;
    side = 'is-down';
  }
  arrow.className = `tour-arrow ${side}`;
  arrow.style.left = `${x - TOUR_ARROW / 2}px`;
  arrow.style.top = `${y - TOUR_ARROW / 2}px`;
  arrow.hidden = false;
}

function setCenteredTour(dialog, card, vw, vh) {
  dialog.classList.remove('has-spot');
  delete dialog.dataset.tourPlace;
  if (tourLayers) tourLayers.arrow.hidden = true;
  centerTourCard(card, vw, vh);
}

function applyTourLayout() {
  const layers = ensureTourLayers();
  if (!layers || !layers.dialog.open) return;
  const { dialog, card } = layers;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const target = findTourTarget(tourState.step);
  if (!target) {
    setCenteredTour(dialog, card, vw, vh);
    return;
  }
  const hole = {
    left: Math.max(2, target.left - TOUR_PAD),
    top: Math.max(2, target.top - TOUR_PAD),
    right: Math.min(vw - 2, target.right + TOUR_PAD),
    bottom: Math.min(vh - 2, target.bottom + TOUR_PAD),
  };
  const space = tourSpace(hole, vw, vh);
  const baseWidth = Math.min(600, vw - TOUR_EDGE * 2);
  const place = chooseTourPlace(target.selector, space, baseWidth);
  if (!place) {
    setCenteredTour(dialog, card, vw, vh);
    return;
  }
  let width = baseWidth;
  if (place === 'right') {
    width = Math.min(baseWidth, space.right);
    // 桌面无边框窗口的右上角是系统按钮：卡片会压到按钮区时，把右缘收在按钮区左边。
    if (document.body.classList.contains('is-app') && hole.right + TOUR_GAP + width > vw - 152) {
      const room = vw - 152 - (hole.right + TOUR_GAP);
      if (room >= 300 && width > room) width = room;
    }
  } else if (place === 'left') width = Math.min(baseWidth, space.left);
  dialog.classList.add('has-spot');
  dialog.dataset.tourPlace = place;
  paintTourPanels(layers, hole, vw, vh);
  placeTourSpot(layers, hole);
  const size = measureTourCard(card, place, space, width, vh);
  const box = placeTourCard(card, place, hole, size);
  placeTourArrow(layers, box, hole, place);
}

function scheduleTourLayout() {
  if (tourFrame || !ui.helpDialog?.open) return;
  tourFrame = requestAnimationFrame(() => {
    tourFrame = 0;
    applyTourLayout();
  });
}

function resetTourLayout() {
  if (tourFrame) {
    cancelAnimationFrame(tourFrame);
    tourFrame = 0;
  }
  if (!tourLayers) return;
  tourLayers.dialog.classList.remove('has-spot');
  delete tourLayers.dialog.dataset.tourPlace;
  tourLayers.arrow.hidden = true;
}

/* ── 分步指南 ─────────────────────────────────────────── */

function tourSteps() {
  return [...(ui.helpDialog?.querySelectorAll('.tour-step') || [])];
}

function syncTourControls() {
  const total = tourSteps().length;
  const busy = quickState.applying;
  if (ui.tourPrev) ui.tourPrev.disabled = busy || tourState.step === 1;
  if (ui.tourNext) {
    ui.tourNext.disabled = busy;
    ui.tourNext.hidden = tourState.step === total;
  }
  if (ui.tourDone) {
    ui.tourDone.disabled = busy;
    ui.tourDone.hidden = tourState.step !== total;
  }
}

function renderTourStep() {
  const steps = tourSteps();
  if (!steps.length) return;
  const total = steps.length;
  tourState.step = Math.max(1, Math.min(total, tourState.step));
  for (const section of steps) {
    section.hidden = Number(section.dataset.tourStep) !== tourState.step;
  }
  if (ui.tourProgress) {
    ui.tourProgress.textContent = t('第 {current} / {total} 步', {
      current: tourState.step,
      total,
    });
  }
  syncTourControls();
  const body = document.getElementById('tour-body');
  if (body) body.scrollTop = 0;
  applyTourLayout();
}

/* ── 快速开始面板（指南最后一步） ─────────────────────── */

function quickStatus(item) {
  if (!item.detected) return { tone: 'off', text: t('未检测到') };
  if (item.authStatus === 'missing') return { tone: 'warn', text: t('缺凭据') };
  if (item.authStatus === 'conflict') return { tone: 'warn', text: t('凭据不一致') };
  if (item.authStatus === 'ready') return { tone: 'ok', text: t('可用') };
  return { tone: 'ok', text: t('已检测到') };
}

function renderQuickHarnesses() {
  if (!ui.tourHarnessList) return;
  ui.tourHarnessList.replaceChildren();
  if (!state.harnesses.length) {
    const li = document.createElement('li');
    li.className = 'onboard-harness is-off';
    li.textContent = t('还没有检测到任何执行者。');
    ui.tourHarnessList.append(li);
  }
  for (const item of state.harnesses) {
    const status = quickStatus(item);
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
    ui.tourHarnessList.append(li);
  }
  const usable = state.harnesses.filter(
    (item) => item.detected && item.probeOk !== false && item.authStatus !== 'missing',
  ).length;
  ui.tourHarnessNote.textContent = usable
    ? t('{n} 个可用。', { n: usable })
    : t(
        '还没有可用执行者：可以先去 Harness 详情页完成登录或补齐凭据（已配好的 CLI 可能稍等重检即可）；也可以跳过，之后再配。',
      );
}

function renderQuickSandbox() {
  for (const radio of ui.tourSandbox?.querySelectorAll('input[name="tour-sandbox"]') || []) {
    radio.checked = radio.value === quickState.sandboxMode;
    radio.closest('.wiz-card')?.classList.toggle('is-picked', radio.checked);
  }
  const info = state.sandbox || {};
  if (!ui.tourSandboxNote) return;
  ui.tourSandboxNote.textContent = info.available
    ? t('本机可用机制：{mechanism}。它限制的是文件写入范围，读取与网络取决于机制。', {
        mechanism: info.mechanism || 'sandbox',
      })
    : t('本机没有可用的系统级沙箱：选「强制」会拒绝启动，「优先」会退回未隔离运行。');
}

function updateQuickApplyLabel() {
  if (!ui.tourApply) return;
  ui.tourApply.textContent = quickState.sample === 'none' ? t('完成') : t('完成并填入任务');
}

function renderQuickSamples() {
  if (!ui.tourSamples) return;
  ui.tourSamples.replaceChildren();
  for (const sample of quickSamples()) {
    const label = document.createElement('label');
    label.className = 'wiz-card onboard-sample';
    if (quickState.sample === sample.id) label.classList.add('is-picked');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'tour-sample';
    radio.value = sample.id;
    radio.checked = quickState.sample === sample.id;
    radio.addEventListener('change', () => {
      quickState.sample = sample.id;
      for (const card of ui.tourSamples.querySelectorAll('.onboard-sample')) {
        card.classList.toggle('is-picked', card.querySelector('input')?.checked === true);
      }
      updateQuickApplyLabel();
    });
    const strong = document.createElement('strong');
    strong.textContent = sample.title;
    const small = document.createElement('small');
    small.textContent = sample.desc;
    label.append(radio, strong, small);
    ui.tourSamples.append(label);
  }
}

function renderQuickCwdNote() {
  if (!ui.tourCwdNote) return;
  const value = String(ui.tourCwd?.value || '').trim();
  const roots = quickRoots();
  if (!value) {
    ui.tourCwdNote.textContent = t('留空表示沿用当前工作目录；之后可以在输入框下方的当前目录里随时更换。');
    return;
  }
  ui.tourCwdNote.textContent = roots.some((root) => insidePath(value, root))
    ? t('将使用这个工作目录。')
    : t('完成快速开始时会把这个目录设为工作目录。');
}

function resetQuickStep() {
  quickState.sandboxMode = state.settings?.sandbox?.mode || 'off';
  quickState.sample = 'explore';
  const roots = quickRoots();
  if (ui.tourCwd) ui.tourCwd.value = state.cwd || roots[0] || '';
  if (ui.tourNote) ui.tourNote.textContent = '';
  renderQuickCwdNote();
  renderQuickHarnesses();
  renderQuickSandbox();
  renderQuickSamples();
  updateQuickApplyLabel();
}

/** 把指南里选的工作目录并入可用范围：已有或不需要追加时原样返回。 */
function quickRootsWith(cwd, roots) {
  if (!cwd || roots.some((root) => insidePath(cwd, root))) {
    return { nextRoots: roots, tooMany: false };
  }
  if (roots.length >= 8) return { nextRoots: roots, tooMany: true };
  return { nextRoots: [...roots, cwd], tooMany: false };
}

function quickSettingsPatch(roots, nextRoots) {
  const currentMode = state.settings?.sandbox?.mode || 'off';
  const patch = {};
  if (nextRoots.join('\n') !== roots.join('\n')) patch.workspaceRoots = nextRoots;
  if (quickState.sandboxMode !== currentMode) {
    patch.sandbox = { ...(state.settings?.sandbox || {}), mode: quickState.sandboxMode };
  }
  return patch;
}

function applyQuickSample(sample) {
  if (!sample?.prompt) return;
  ui.prompt.value = sample.prompt;
  autosizePrompt();
}

async function finishQuick() {
  if (quickState.applying) return false;
  const cwd = String(ui.tourCwd?.value || '').trim();
  const roots = [...quickRoots()];
  const { nextRoots, tooMany } = quickRootsWith(cwd, roots);
  if (tooMany) {
    ui.tourCwdNote.textContent = t('最多保存 8 个工作目录，先在输入框下方的目录选择弹窗里移除一个。');
    return false;
  }
  const patch = quickSettingsPatch(roots, nextRoots);

  quickState.applying = true;
  ui.tourApply.disabled = true;
  syncTourControls();
  if (ui.tourNote) ui.tourNote.textContent = '';
  try {
    if (Object.keys(patch).length) {
      const data = await api('/api/settings', { method: 'PATCH', body: patch });
      state.settings = data.settings || state.settings;
    }
    const savedRoots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
    const isNew = Boolean(cwd && !roots.some((root) => insidePath(cwd, root)));
    const kept = roots.filter((root) => savedRoots.includes(root)).length;
    const accepted =
      !cwd ||
      (!isNew
        ? savedRoots.some((root) => insidePath(cwd, root))
        : savedRoots.length > kept || savedRoots.some((root) => insidePath(cwd, root)));
    if (!accepted) {
      // 服务端会丢掉不存在/过宽的目录：留在当前步说清楚，而不是假装保存成功。
      ui.tourCwdNote.textContent = t('这个目录不存在或不可用，换一个再试。');
      return false;
    }
    if (cwd) state.cwd = cwd;
    prefs.set(cwdKey, state.cwd || '');
    const sample = quickSamples().find((item) => item.id === quickState.sample);
    applyQuickSample(sample);
    refreshComposer();
    closeGuide();
    if (sample?.prompt) {
      ui.prompt.focus();
      toast(t('快速开始完成。发送后先生成计划卡，点「确认并运行」才会启动。'));
    } else {
      toast(t('快速开始完成。'));
    }
    return true;
  } catch (error) {
    if (ui.tourNote) ui.tourNote.textContent = errText(error);
    return false;
  } finally {
    quickState.applying = false;
    ui.tourApply.disabled = false;
    syncTourControls();
  }
}

function openGuide() {
  if (!ui.helpDialog) return;
  tourState.step = 1;
  resetQuickStep();
  // 先进入 top layer 再量位置：对话框还没打开时卡片是 display:none，量不出高宽。
  openSheet(ui.helpDialog);
  renderTourStep();
}

function closeGuide() {
  if (!ui.helpDialog) return;
  if (typeof ui.helpDialog.close === 'function') ui.helpDialog.close();
  else {
    ui.helpDialog.removeAttribute('open');
    resetTourLayout();
  }
}

/** `?` 只在非输入场景触发；F1 任何时候都开。 */
function isTypingTarget(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true;
}

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.repeat) return;
  const asked = event.key === 'F1' || (event.key === '?' && !isTypingTarget(event.target));
  if (!asked) return;
  event.preventDefault();
  if (ui.helpDialog?.open) {
    closeGuide();
    return;
  }
  // 其他弹窗（确认框、设置、项目…）开着时不叠指南：盖住确认框会让 Esc 与焦点层级错乱（R2-19）。
  if (document.querySelector('dialog[open]')) return;
  openGuide();
});

// 窗口缩放、页面或内部面板滚动时重新对位：卡片和框必须跟着目标走。
window.addEventListener('resize', scheduleTourLayout);
document.addEventListener(
  'scroll',
  (event) => {
    if (!ui.helpDialog?.open || ui.helpDialog.contains(event.target)) return;
    scheduleTourLayout();
  },
  true,
);
// 侧栏收起/展开是 220ms 的过渡：目标在过渡里会移动，结束后再对一次位。
document.addEventListener('transitionend', (event) => {
  if (!ui.helpDialog?.open || ui.helpDialog.contains(event.target)) return;
  scheduleTourLayout();
});

function bindGuide() {
  ui.openHelp?.addEventListener('click', openGuide);
  ui.helpClose?.addEventListener('click', closeGuide);
  ui.helpDialog?.addEventListener('close', resetTourLayout);
  ui.tourPrev?.addEventListener('click', () => {
    tourState.step = Math.max(1, tourState.step - 1);
    renderTourStep();
  });
  ui.tourNext?.addEventListener('click', () => {
    tourState.step = Math.min(tourSteps().length, tourState.step + 1);
    renderTourStep();
    // 翻到最后一步时「下一步」被隐藏，焦点不能掉到弹窗外面；把它交给该步的主按钮。
    if (ui.tourNext?.hidden) ui.tourApply?.focus({ preventScroll: false });
  });
  ui.tourDone?.addEventListener('click', () => {
    // 最后一步就是「准备第一次运行」：底部的完成应走与面板主按钮相同的保存 / 填入流程，
    // 而不是静默关窗把用户刚选的目录、沙箱与示例丢掉。
    if (tourState.step === tourSteps().length && ui.tourApply) {
      finishQuick().catch((error) => toast(errText(error), 'error'));
      return;
    }
    closeGuide();
  });

  ui.tourCwd?.addEventListener('input', renderQuickCwdNote);
  ui.tourDefaultCwd?.addEventListener('click', () => {
    const roots = quickRoots();
    ui.tourCwd.value = roots[0] || state.cwd || '';
    renderQuickCwdNote();
  });
  const desktopPicker = window.icolinkDesktop;
  if (typeof desktopPicker?.pickDirectory === 'function' && ui.tourPickCwd) {
    ui.tourPickCwd.hidden = false;
    ui.tourPickCwd.addEventListener('click', async () => {
      try {
        const dir = await pickDirectory();
        if (!dir) return;
        ui.tourCwd.value = dir;
        renderQuickCwdNote();
      } catch (error) {
        ui.tourCwdNote.textContent = errText(error) || String(error);
      }
    });
  }
  for (const radio of ui.tourSandbox?.querySelectorAll('input[name="tour-sandbox"]') || []) {
    radio.addEventListener('change', () => {
      quickState.sandboxMode = radio.value;
      renderQuickSandbox();
    });
  }
  ui.tourRedetect?.addEventListener('click', async () => {
    ui.tourRedetect.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST', timeout: 120_000 });
      state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
      pruneSelection();
      renderHarnesses();
      refreshComposer();
      renderQuickHarnesses();
    } catch (error) {
      ui.tourHarnessNote.textContent = errText(error);
    } finally {
      ui.tourRedetect.disabled = false;
    }
  });
  ui.tourApply?.addEventListener('click', () => {
    finishQuick().catch((error) => toast(errText(error), 'error'));
  });
}
