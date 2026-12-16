/* icolink · 快速开始与帮助（UI-06）
   首次进入的空状态卡片、四步向导（工作目录 / 执行者 / 安全边界 / 示例任务）
   与帮助对话框。

   迁移说明：这一块是从 app.js 原样搬过来的，函数体一行都没有改；外部依赖
   通过 createOnboardingController(ctx) 注入，并用下面的别名保持原调用名。
   单窗口应用只有一个实例，所以依赖放在模块作用域是安全的。 */

import { t } from '../../i18n.js';
import { openSheet, pickDirectory } from '../dom.js';

let ui;
let state;
let prefs;
let onboardKey;
let cwdKey;
const deps = {};

export function createOnboardingController(ctx) {
  Object.assign(deps, ctx);
  ({ ui, state, prefs, onboardKey, cwdKey } = ctx);
  return {
    card: renderOnboardCard,
    open: openOnboarding,
    close: closeOnboarding,
    openHelp,
    closeHelp,
    bind: () => bindOnboarding(ctx),
  };
}

/* 依赖别名：保留 app.js 里的调用名，业务逻辑不需要改。 */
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

const ONBOARD_SAMPLES = [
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
  const done = prefs.get(onboardKey, '') === 'done';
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
  ui.onboardFinish.textContent = onboardState.sample === 'none' ? t('完成') : t('完成并填入任务');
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
    if (value === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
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

/** 首次向导第 1 步：说明当前值与授权目录的关系（不代替服务端校验）。 */
function renderOnboardCwdNote() {
  if (!ui.onboardCwdNote) return;
  const value = String(ui.onboardCwd?.value || '').trim();
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  if (!value) {
    ui.onboardCwdNote.textContent = t('留空表示沿用当前运行目录；之后可以在输入框左侧的目录按钮里随时更换。');
    return;
  }
  ui.onboardCwdNote.textContent = roots.some((root) => insidePath(value, root))
    ? t('在授权目录内，可以继续。')
    : t('不在授权目录内：完成快速开始时会把它加入授权目录。');
}

function openOnboarding() {
  if (!ui.onboardDialog) return;
  onboardState.step = 1;
  onboardState.sandboxMode = state.settings?.sandbox?.mode || 'off';
  onboardState.sample = 'explore';
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  if (ui.onboardCwd) ui.onboardCwd.value = state.cwd || roots[0] || '';
  renderOnboardCwdNote();
  if (ui.onboardNote) ui.onboardNote.textContent = '';
  renderOnboardStep();
  openSheet(ui.onboardDialog);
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
  prefs.set(onboardKey, 'done');
  renderOnboardCard();
}

function skipOnboarding() {
  markOnboarded();
  closeOnboarding();
}

/** 把向导里填的目录并进授权目录：已有或不需要追加时原样返回。 */
function onboardRootsWith(cwd, roots) {
  if (!cwd || roots.some((root) => insidePath(cwd, root))) {
    return { nextRoots: roots, tooMany: false };
  }
  if (roots.length >= 8) return { nextRoots: roots, tooMany: true };
  return { nextRoots: [...roots, cwd], tooMany: false };
}

function onboardSettingsPatch(roots, nextRoots) {
  const currentMode = state.settings?.sandbox?.mode || 'off';
  const patch = {};
  if (nextRoots.join('\n') !== roots.join('\n')) patch.workspaceRoots = nextRoots;
  if (onboardState.sandboxMode !== currentMode) {
    patch.sandbox = { ...(state.settings?.sandbox || {}), mode: onboardState.sandboxMode };
  }
  return patch;
}

function applyOnboardSample(sample) {
  if (!sample?.prompt) return;
  ui.prompt.value = sample.prompt;
  autosizePrompt();
}

function focusAfterOnboard(sample) {
  if (sample?.prompt) {
    ui.prompt.focus();
    toast(t('快速开始完成。确认执行者后点「发送」才会真正启动。'));
  } else {
    toast(t('快速开始完成。'));
  }
}

async function finishOnboarding() {
  const cwd = String(ui.onboardCwd?.value || '').trim();
  const roots = Array.isArray(state.settings?.workspaceRoots) ? [...state.settings.workspaceRoots] : [];
  const { nextRoots, tooMany } = onboardRootsWith(cwd, roots);
  if (tooMany) {
    onboardState.step = 1;
    ui.onboardCwdNote.textContent = t('授权目录最多 8 个，先在「运行目录与授权目录」里删一个再添加。');
    renderOnboardStep();
    return false;
  }
  const patch = onboardSettingsPatch(roots, nextRoots);

  ui.onboardFinish.disabled = true;
  if (ui.onboardNote) ui.onboardNote.textContent = '';
  try {
    if (Object.keys(patch).length) {
      const data = await api('/api/settings', { method: 'PATCH', body: patch });
      state.settings = data.settings || state.settings;
    }
    const savedRoots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
    if (cwd && !savedRoots.some((root) => insidePath(cwd, root))) {
      // 服务端会丢掉不存在/过宽的目录：回到第一步说清楚，而不是假装保存成功。
      onboardState.step = 1;
      ui.onboardCwdNote.textContent = t('这个目录不存在或不在授权目录内，换一个再试。');
      renderOnboardStep();
      return false;
    }
    if (cwd) state.cwd = cwd;
    prefs.set(cwdKey, state.cwd || '');
    markOnboarded();
    const sample = onboardSamples().find((item) => item.id === onboardState.sample);
    applyOnboardSample(sample);
    refreshComposer();
    closeOnboarding();
    focusAfterOnboard(sample);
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
  openSheet(ui.helpDialog);
}

function closeHelp() {
  if (!ui.helpDialog) return;
  if (typeof ui.helpDialog.close === 'function') ui.helpDialog.close();
  else ui.helpDialog.removeAttribute('open');
}

/** `?` 只在非输入场景触发；F1 任何时候都开。 */
function isTypingTarget(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true;
}

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  const asked = event.key === 'F1' || (event.key === '?' && !isTypingTarget(event.target));
  if (!asked) return;
  event.preventDefault();
  if (ui.helpDialog?.open) {
    closeHelp();
    return;
  }
  // 其他弹窗（确认框、设置、项目…）开着时不叠帮助：盖住确认框会让 Esc 与焦点层级错乱（R2-19）。
  if (document.querySelector('dialog[open]')) return;
  openHelp();
});

function bindOnboarding(ctx) {
  const { hideSheet } = ctx;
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
  ui.onboardCwd?.addEventListener('input', renderOnboardCwdNote);
  // 原生目录选择：只在桌面壳里出现；是否加入授权仍按原来的完成流程走。
  const desktopPicker = window.icolinkDesktop;
  if (typeof desktopPicker?.pickDirectory === 'function' && ui.onboardPickCwd) {
    ui.onboardPickCwd.hidden = false;
    ui.onboardPickCwd.addEventListener('click', async () => {
      try {
        const dir = await pickDirectory();
        if (!dir) return;
        ui.onboardCwd.value = dir;
        renderOnboardCwdNote();
      } catch (error) {
        ui.onboardCwdNote.textContent = errText(error) || String(error);
      }
    });
  }
  for (const radio of ui.onboardSandbox?.querySelectorAll('input[name="onboard-sandbox"]') || []) {
    radio.addEventListener('change', () => {
      onboardState.sandboxMode = radio.value;
      renderOnboardSandbox();
    });
  }
  ui.onboardRedetect?.addEventListener('click', async () => {
    ui.onboardRedetect.disabled = true;
    try {
      const data = await api('/api/detect', { method: 'POST', timeout: 120_000 });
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
    deps.openSettings();
  });
}
