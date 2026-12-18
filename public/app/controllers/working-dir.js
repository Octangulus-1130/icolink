/* icolink · 工作目录对话框
   工作目录同时就是允许范围：界面上只维护一个「工作目录」，选中的新目录保存时
   自动并入 workspaceRoots（最多 8 个）并切换为当前 cwd，不再拆出独立的授权目录。
   弹窗下方列出已保存的工作目录，可逐个移除（至少保留一个），选错时能收回授权。 */

import { t } from '../../i18n.js';
import { bindWorkspacePicker, fillWorkspaceForm, renderSavedWorkspaceRoots } from '../ui.js';

export function openWorkspaceDialog(ctx) {
  const { ui, showSheet } = ctx;
  fillWorkspaceForm(ctx);
  // 从工作空间分组「管理工作目录…」进来时预填该目录；只预填表单，不改当前 cwd。
  const prefill = ui.cwdBtn?.dataset?.prefill || '';
  if (ui.cwdBtn?.dataset) delete ui.cwdBtn.dataset.prefill;
  if (prefill) {
    ui.wsCwd.value = prefill;
    ui.wsCwd.dispatchEvent(new Event('input'));
  }
  showSheet(ui.workspaceDialog);
  ui.wsCwd.focus();
  ui.wsCwd.select();
}

export function closeWorkspaceDialog(ctx) {
  const { ui, hideSheet } = ctx;
  hideSheet(ui.workspaceDialog);
}

export async function saveWorkspace(ctx) {
  const { request, state, ui, prefs, notify, errorText, insidePath, refreshComposer, cwdKey } = ctx;
  // Enter 处理器会直接调过来，按钮的 disabled 拦不住它（R2-07）。
  if (ui.wsSave.disabled) return;
  const wanted = ui.wsCwd.value.trim();
  const previousCwd = state.cwd;
  const current = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  const target = wanted || state.cwd || current[0] || '';
  const isNew = Boolean(target && !current.some((root) => insidePath(target, root)));
  const roots = [...current];
  if (isNew) {
    if (roots.length >= 8) {
      ui.wsCwdNote.textContent = t('最多保存 8 个工作目录，先在下方移除一个。');
      ui.wsCwdNote.classList.add('is-error');
      ui.wsCwd.setAttribute('aria-invalid', 'true');
      return;
    }
    roots.push(target);
  }
  ui.wsSave.disabled = true;
  ui.wsNote.textContent = '';
  ui.wsCwd.removeAttribute('aria-invalid');
  try {
    const data = await request('/api/settings', { method: 'PATCH', body: { workspaceRoots: roots } });
    state.settings = data.settings;
    const savedRoots = data.settings.workspaceRoots || [];
    const keptCurrent = current.filter((root) => savedRoots.includes(root)).length;
    // 新目录被服务端规范化成真实路径时，savedRoots 会比保留下来的旧根多出至少一条；
    // 不能只拿用户输入的原始字符串做词法包含判断（链接 / junction 会误判成失败）。
    const accepted =
      Boolean(target) &&
      (!isNew
        ? savedRoots.some((root) => insidePath(target, root))
        : savedRoots.length > keptCurrent || savedRoots.some((root) => insidePath(target, root)));
    if (!accepted && target) {
      // 新目录不存在或范围过宽：保留原工作目录，留在弹窗里说清楚，不悄悄换到第一项。
      state.cwd =
        previousCwd && savedRoots.some((root) => insidePath(previousCwd, root))
          ? previousCwd
          : savedRoots[0] || '';
      prefs.set(cwdKey, state.cwd);
      refreshComposer();
      renderSavedWorkspaceRoots(ctx);
      ui.wsCwdNote.textContent = t('这个工作目录不存在或不可用，请换一个。');
      ui.wsCwdNote.classList.add('is-error');
      ui.wsCwd.setAttribute('aria-invalid', 'true');
      return;
    }
    state.cwd = target || savedRoots[0] || '';
    prefs.set(cwdKey, state.cwd);
    refreshComposer();
    closeWorkspaceDialog(ctx);

    const dropped = current.length - keptCurrent;
    if (dropped > 0) notify(t('{n} 个目录不存在，已忽略。', { n: dropped }), 'error');
  } catch (error) {
    if (error.code !== 'unauthorized') {
      ui.wsNote.textContent = errorText(error);
      ui.wsCwd.setAttribute('aria-invalid', 'true');
    }
  } finally {
    ui.wsSave.disabled = false;
  }
}

export async function removeSavedWorkingDir(ctx, root, button) {
  const { request, state, ui, prefs, notify, errorText, insidePath, refreshComposer, cwdKey } = ctx;
  if (button?.disabled) return;
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  if (roots.length <= 1) return;
  const next = roots.filter((item) => item !== root);
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  ui.wsNote.textContent = '';
  try {
    const data = await request('/api/settings', { method: 'PATCH', body: { workspaceRoots: next } });
    state.settings = data.settings;
    const saved = data.settings.workspaceRoots || [];
    if (!state.cwd || !saved.some((item) => insidePath(state.cwd, item))) {
      state.cwd = saved[0] || '';
      prefs.set(cwdKey, state.cwd);
      refreshComposer();
    }
    const value = String(ui.wsCwd.value || '').trim();
    const usedRemoved =
      !value || value === root || (insidePath(value, root) && !saved.some((item) => insidePath(value, item)));
    if (usedRemoved) {
      ui.wsCwd.value = state.cwd;
      ui.wsCwd.dispatchEvent(new Event('input'));
    }
    renderSavedWorkspaceRoots(ctx);
    notify(t('已移除工作目录。'));
  } catch (error) {
    ui.wsNote.textContent = errorText(error);
    renderSavedWorkspaceRoots(ctx);
  }
}

export function bindWorkingDir(ctx) {
  const { ui } = ctx;
  ui.cwdBtn.addEventListener('click', () => openWorkspaceDialog(ctx));
  ui.wsSave.addEventListener('click', () => saveWorkspace(ctx));
  ui.workspaceForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveWorkspace(ctx);
  });
  ui.workspaceDialog
    .querySelector('.icon-btn[data-close]')
    ?.addEventListener('click', () => closeWorkspaceDialog(ctx));
  // 单行「工作目录」按 Enter 提交；输入法选词回车不算（R2-07）。
  ui.wsCwd?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    saveWorkspace(ctx);
  });
  bindWorkspacePicker(ctx);
}
