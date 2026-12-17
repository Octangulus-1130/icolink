/* icolink · 使用指南（原帮助 + 快速开始）
   蒙版虚化背景的分步教程：11 步讲页面与边界，第 3 步内嵌原快速开始的配置面板
   （运行目录 / 执行者 / 安全边界 / 示例任务），不再保留独立的帮助与快速开始对话框。 */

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
}

/* ── 快速开始面板（指南第 3 步） ─────────────────────── */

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
    : t('还没有可用执行者：可以先去 Harness 详情页登录，再回来重新检测；也可以跳过，之后再配。');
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
    ui.tourCwdNote.textContent = t('留空表示沿用当前运行目录；之后可以在输入框左侧的目录按钮里随时更换。');
    return;
  }
  ui.tourCwdNote.textContent = roots.some((root) => insidePath(value, root))
    ? t('在授权目录内，可以继续。')
    : t('不在授权目录内：完成快速开始时会把它加入授权目录。');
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

/** 把指南里的配置并进授权目录：已有或不需要追加时原样返回。 */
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
    ui.tourCwdNote.textContent = t('授权目录最多 8 个，先在「运行目录与授权目录」里删一个再添加。');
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
    if (cwd && !savedRoots.some((root) => insidePath(cwd, root))) {
      // 服务端会丢掉不存在/过宽的目录：留在当前步说清楚，而不是假装保存成功。
      ui.tourCwdNote.textContent = t('这个目录不存在或不在授权目录内，换一个再试。');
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
      toast(t('快速开始完成。确认执行者后点「发送」才会真正启动。'));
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
  renderTourStep();
  openSheet(ui.helpDialog);
}

function closeGuide() {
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

function bindGuide() {
  ui.openHelp?.addEventListener('click', openGuide);
  ui.helpClose?.addEventListener('click', closeGuide);
  ui.tourPrev?.addEventListener('click', () => {
    tourState.step = Math.max(1, tourState.step - 1);
    renderTourStep();
  });
  ui.tourNext?.addEventListener('click', () => {
    tourState.step = Math.min(tourSteps().length, tourState.step + 1);
    renderTourStep();
  });
  ui.tourDone?.addEventListener('click', closeGuide);
  ui.helpOnboard?.addEventListener('click', () => {
    // 「快速开始」现在是指南里的第 3 步。
    tourState.step = 3;
    renderTourStep();
  });
  ui.helpSettings?.addEventListener('click', () => {
    closeGuide();
    deps.openSettings();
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
