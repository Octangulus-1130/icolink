/* icolink · 工作目录 popover（R5）
   工作目录同时就是允许范围：界面上只维护一个「工作目录」，选中的新目录保存时
   自动并入 workspaceRoots（最多 8 个）并切换为当前 cwd，不再拆出独立的授权目录。
   锚定在输入框下沿的 cwd 选择器上方（非模态，无新 <dialog>），保存后同步：
   composer 标签、侧栏状态/分组、Workbench 当前目录显示、预算预检与持久化。 */

import { t } from '../../i18n.js';
import { bindWorkspacePicker, fillWorkspaceForm, renderSavedWorkspaceRoots } from '../ui.js';

function syncAll(ctx) {
  if (typeof ctx.refreshWorkspace === 'function') ctx.refreshWorkspace();
  else ctx.refreshComposer?.();
}

// 由侧栏菜单「管理工作目录…」程序化点开时，原始点击事件会继续冒泡到 document；
// 记下打开时刻，避免刚打开就被同一次点击的外部点击监听立刻关掉。
let workspaceOpenedAt = 0;

function setError(ctx, selector, text) {
  const note = ctx.ui[selector];
  if (!note) return;
  note.textContent = text;
  note.classList.toggle('is-error', Boolean(text));
  if (text) ctx.ui.wsCwd?.setAttribute('aria-invalid', 'true');
  else ctx.ui.wsCwd?.removeAttribute('aria-invalid');
}

function setWorkspacePop(ctx, open) {
  const { ui } = ctx;
  if (!ui.workspacePop) return;
  ui.workspacePop.hidden = !open;
  ui.cwdBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.cwdBtn?.classList.toggle('is-open', open);
  ui.workspaceAnchor?.classList.toggle('is-open', open);
  if (!open) {
    ui.workspacePop.classList.remove('is-open');
    return;
  }
  ui.workspacePop.classList.add('is-open');
}

export function openWorkspaceDialog(ctx) {
  const { ui } = ctx;
  fillWorkspaceForm(ctx);
  // 从工作空间分组「管理工作目录…」进来时预填该目录；只预填表单，不改当前 cwd。
  const prefill = ui.cwdBtn?.dataset?.prefill || '';
  if (ui.cwdBtn?.dataset) delete ui.cwdBtn.dataset.prefill;
  if (prefill) {
    ui.wsCwd.value = prefill;
    ui.wsCwd.dispatchEvent(new Event('input', { bubbles: true }));
    renderSavedWorkspaceRoots(ctx);
  }
  setWorkspacePop(ctx, true);
  workspaceOpenedAt = Date.now();
  // 始终从头显示路径：聚焦后把选区放到开头，避免 caret 滚到末尾只剩后半段；完整路径同时放在 title。
  ui.wsCwd.title = ui.wsCwd.value;
  ui.wsCwd.focus({ preventScroll: true });
  try {
    ui.wsCwd.setSelectionRange(0, 0);
  } catch {
    /* ignore */
  }
  ui.wsCwd.scrollLeft = 0;
}

export function closeWorkspaceDialog(ctx, { restoreFocus = true } = {}) {
  const { ui } = ctx;
  if (!ui.workspacePop || ui.workspacePop.hidden) return;
  setWorkspacePop(ctx, false);
  if (restoreFocus) ui.cwdBtn?.focus();
}

function normPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

// eslint-disable-next-line complexity -- 保存校验/规范化对齐/同步/错误提示集中一处。
export async function saveWorkspace(ctx) {
  const { request, state, ui, prefs, notify, errorText, insidePath, cwdKey } = ctx;
  // Enter 处理器会直接调过来，按钮的 disabled 拦不住它（R2-07）。
  if (ui.wsSave.disabled) return;
  const wanted = ui.wsCwd.value.trim();
  const previousCwd = state.cwd;
  const current = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  const target = wanted || state.cwd || current[0] || '';
  // G4.4：已保存根的子目录也作为独立项加入已保存清单（精确匹配才算同项），
  // 这样保存 test1 后清单里能立刻看到并切换；上限仍为 8 个根。
  const isNew = Boolean(target && !current.some((root) => normPath(root) === normPath(target)));
  const insideExisting = Boolean(target && current.some((root) => insidePath(target, root)));
  const roots = [...current];
  if (isNew) {
    if (roots.length >= 8 && !insideExisting) {
      setError(ctx, 'wsCwdNote', t('最多保存 8 个工作目录，先在下方移除一个。'));
      return;
    }
    if (roots.length < 8) roots.push(target);
  }
  ui.wsSave.disabled = true;
  ui.wsNote.textContent = '';
  ui.wsNote.classList.remove('is-error');
  setError(ctx, 'wsCwdNote', '');
  try {
    const data = await request('/api/settings', {
      method: 'PATCH',
      body: { workspaceRoots: roots, cwd: target },
    });
    state.settings = data.settings;
    if (data.secrets && typeof data.secrets === 'object') state.secrets = data.secrets;
    const savedRoots = data.settings.workspaceRoots || [];
    const keptCurrent = current.filter((root) => savedRoots.includes(root)).length;
    // 服务端会对工作目录做真实路径校验（存在、在允许范围内）；以它返回的规范路径为准。
    const serverCwd = typeof data.cwd === 'string' ? data.cwd : undefined;
    // 新目录被服务端规范化成真实路径时，savedRoots 会比保留下来的旧根多出至少一条；
    // 不能只拿用户输入的原始字符串做词法包含判断（链接 / junction 会误判成失败）。
    const accepted =
      serverCwd !== undefined
        ? Boolean(serverCwd)
        : Boolean(target) &&
          (!isNew
            ? savedRoots.some((root) => insidePath(target, root))
            : savedRoots.length > keptCurrent || savedRoots.some((root) => insidePath(target, root)));
    if (!accepted && target) {
      // 新目录不存在或范围过宽：保留原工作目录，留在 popover 里说清楚，不悄悄换到第一项。
      state.cwd =
        previousCwd && savedRoots.some((root) => insidePath(previousCwd, root))
          ? previousCwd
          : savedRoots[0] || '';
      prefs.set(cwdKey, state.cwd);
      syncAll(ctx);
      renderSavedWorkspaceRoots(ctx);
      setError(ctx, 'wsCwdNote', t('这个工作目录不存在或不可用，请换一个。'));
      return;
    }
    const wantedNorm = normPath(target);
    const exact = savedRoots.find((root) => normPath(root) === wantedNorm);
    // 新根被服务端规范化（junction / 软链 / 大小写）后，新旧路径字面不同：
    // 若本次确实新增了一个根，就对齐到那条服务端根；现有根内的子目录仍保留用户选择。
    const addedRoots = savedRoots.filter((root) => !current.includes(root));
    const matched = exact || (isNew && addedRoots.length === 1 ? addedRoots[0] : '');
    state.cwd =
      serverCwd !== undefined
        ? serverCwd || savedRoots[0] || ''
        : target
          ? matched || target
          : savedRoots[0] || '';
    prefs.set(cwdKey, state.cwd);
    renderSavedWorkspaceRoots(ctx);
    syncAll(ctx);
    closeWorkspaceDialog(ctx);

    const dropped = current.length - keptCurrent;
    if (dropped > 0) notify(t('{n} 个目录不存在，已忽略。', { n: dropped }), 'error');
    else {
      const shortName = String(state.cwd || '')
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop();
      notify(t('已切换工作目录：{name}', { name: shortName || state.cwd }));
    }
  } catch (error) {
    if (error.code !== 'unauthorized') {
      const friendly = new Set([
        'cwd_missing',
        'cwd_not_dir',
        'cwd_forbidden',
        'cwd_unresolvable',
        'cwd_required',
        'root_too_broad',
        'roots_empty',
      ]);
      const message = friendly.has(error.code)
        ? t('这个工作目录不存在或不可用，请换一个。')
        : errorText(error);
      if (friendly.has(error.code)) {
        ui.wsNote.textContent = '';
        ui.wsNote.classList.remove('is-error');
        setError(ctx, 'wsCwdNote', message);
      } else {
        ui.wsNote.textContent = message;
        ui.wsNote.classList.add('is-error');
      }
      ui.wsCwd.setAttribute('aria-invalid', 'true');
    }
  } finally {
    ui.wsSave.disabled = false;
  }
}

export async function removeSavedWorkingDir(ctx, root, button) {
  const { request, state, ui, prefs, notify, errorText, insidePath, cwdKey } = ctx;
  if (button?.disabled) return;
  const roots = Array.isArray(state.settings?.workspaceRoots) ? state.settings.workspaceRoots : [];
  if (roots.length <= 1) return;
  const next = roots.filter((item) => item !== root);
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  ui.wsNote.textContent = '';
  ui.wsNote.classList.remove('is-error');
  try {
    const data = await request('/api/settings', { method: 'PATCH', body: { workspaceRoots: next } });
    state.settings = data.settings;
    const saved = data.settings.workspaceRoots || [];
    if (!state.cwd || !saved.some((item) => insidePath(state.cwd, item))) {
      state.cwd = saved[0] || '';
      prefs.set(cwdKey, state.cwd);
      syncAll(ctx);
    }
    const value = String(ui.wsCwd.value || '').trim();
    const usedRemoved =
      !value ||
      normPath(value) === normPath(root) ||
      (insidePath(value, root) && !saved.some((item) => insidePath(value, item)));
    if (usedRemoved) {
      ui.wsCwd.value = state.cwd;
      ui.wsCwd.dispatchEvent(new Event('input', { bubbles: true }));
    }
    renderSavedWorkspaceRoots(ctx);
    notify(t('已移除工作目录。'));
  } catch (error) {
    ui.wsNote.textContent = errorText(error);
    ui.wsNote.classList.add('is-error');
    renderSavedWorkspaceRoots(ctx);
  }
}

export function bindWorkingDir(ctx) {
  const { ui } = ctx;
  ui.cwdBtn?.addEventListener('click', () => {
    if (ui.workspacePop && !ui.workspacePop.hidden) {
      ui.wsCwd.focus();
      return;
    }
    openWorkspaceDialog(ctx);
  });
  ui.wsSave.addEventListener('click', () => saveWorkspace(ctx));
  ui.workspaceForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveWorkspace(ctx);
  });
  ui.wsClose?.addEventListener('click', () => closeWorkspaceDialog(ctx));
  // 单行「工作目录」按 Enter 提交；输入法选词回车不算（R2-07）。
  ui.wsCwd?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    saveWorkspace(ctx);
  });
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !ui.workspacePop || ui.workspacePop.hidden) return;
    if (target.closest('dialog')) return;
    if (ui.workspaceAnchor?.contains(target)) return;
    if (Date.now() - workspaceOpenedAt < 120) return;
    closeWorkspaceDialog(ctx, { restoreFocus: false });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !ui.workspacePop || ui.workspacePop.hidden) return;
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    closeWorkspaceDialog(ctx);
  });
  bindWorkspacePicker(ctx);
}
