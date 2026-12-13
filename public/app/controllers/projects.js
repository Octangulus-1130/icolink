/* icolink · 项目与跨项目共享（P-309 / C02 / U04）
   项目下拉、项目对话框，以及「共享给谁、共享了哪些路径」的完整生命周期：
   浏览目录 → 预检 → 建立授权 → 撤销。

   项目是侧栏筛选与新建运行的作用域，所以切换项目会连带刷新执行者、模式、
   输入区与历史列表；这些跨模块动作由主入口以回调注入，控制器不反向 import
   app.js。共享路径选择器只写文本框，不直接建授权——预检仍然是唯一入口。 */

import { t } from '../../i18n.js';
import { askConfirm } from '../../confirm.js';
import { formatBytes } from '../format.js';
import { createActionRunner } from '../action-runner.js';

export function createProjectsController(ctx) {
  // runAction 挂在 ctx 上：共享目录列表是动态生成的按钮，渲染函数只拿得到
  // ctx，不必把包装器一路穿过 loadShareDir / renderSharePicker。
  const local = { ...ctx, runAction: createActionRunner(ctx) };
  return {
    render: () => renderProjects(local),
    select: (projectId) => applyProjectSelection(local, projectId),
    bind: () => bind(local),
  };
}

/** 默认项目的名字是服务端写死的中文；显示时按语言翻一次，不改存档。 */
function projectLabel(project) {
  // 只有「还叫默认项目」时才用翻译后的固定名。用户改过名之后，下拉里必须
  // 显示他改的名字，否则编辑对话框写着新名字、列表还叫默认项目。
  if (project?.id === 'prj_default0000' && (!project.name || project.name === '默认项目')) {
    return t('默认项目');
  }
  return project?.name || '';
}

function renderProjects(ctx) {
  const { ui, state } = ctx;
  if (!ui.projectSelect) return;
  const options = [new Option(t('全部运行'), '')];
  for (const project of state.projects) {
    const label = project.archivedAt ? `${projectLabel(project)}${t('（已归档）')}` : projectLabel(project);
    const option = new Option(label, project.id);
    if (project.archivedAt) option.disabled = true;
    options.push(option);
  }
  ui.projectSelect.replaceChildren(...options);
  ui.projectSelect.value = state.projectId || '';
}

/** 切换项目：带出它的默认目录、执行者与模式；历史列表跟着筛。 */
function applyProjectSelection(ctx, projectId) {
  const { state, prefs, projectKey, cwdKey, maxSelect } = ctx;
  state.projectId = projectId || '';
  prefs.set(projectKey, state.projectId);
  const project = state.projects.find((item) => item.id === state.projectId);
  if (project) {
    if (project.cwd) {
      state.cwd = project.cwd;
      prefs.set(cwdKey, state.cwd);
    }
    if (Array.isArray(project.defaultHarnessIds) && project.defaultHarnessIds.length) {
      const usable = new Set(
        state.harnesses.filter((item) => item.detected && item.probeOk !== false).map((item) => item.id),
      );
      const ids = project.defaultHarnessIds.filter((id) => usable.has(id));
      if (ids.length) state.selected = new Set(ids.slice(0, maxSelect));
      ctx.renderHarnesses();
    }
    if (project.defaultMode) ctx.setMode(project.defaultMode);
  }
  ctx.refreshComposer();
  renderProjects(ctx);
  ctx.renderHistory();
}

/** 把共享路径压成相对项目工作目录的短形式；不是子路径就原样显示。 */
function sharePathLabel(file, cwd) {
  const norm = (value) =>
    String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
  const base = norm(cwd);
  const target = norm(file);
  if (!base) return target;
  const prefix = `${base.toLowerCase()}/`;
  return target.toLowerCase().startsWith(prefix) ? target.slice(prefix.length) : target;
}

function projectNameOf(ctx, id) {
  const project = ctx.state.projects.find((item) => item.id === id);
  return project?.name || id;
}

function renderShareList(ctx, listEl, shares, { direction, project }) {
  if (!listEl) return;
  if (!Array.isArray(shares) || !shares.length) {
    const li = document.createElement('li');
    li.className = 'share-empty';
    li.textContent = t('还没有共享。');
    listEl.replaceChildren(li);
    return;
  }
  const rows = shares.slice(0, 20).map((share) => {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'share-main';
    const otherId = direction === 'outgoing' ? share.toProjectId : share.fromProjectId;
    const title = document.createElement('strong');
    title.textContent =
      direction === 'outgoing'
        ? t('共享给 {name}', { name: projectNameOf(ctx, otherId) })
        : t('来自 {name}', { name: projectNameOf(ctx, otherId) });
    const paths = document.createElement('span');
    paths.className = 'share-paths';
    // 用户看到的是「自己项目里的哪个文件」，不是 C:\… 的绝对路径。
    const sourceCwd =
      direction === 'outgoing'
        ? project?.cwd
        : ctx.state.projects.find((item) => item.id === share.fromProjectId)?.cwd || '';
    paths.textContent =
      (share.paths || []).map((file) => sharePathLabel(file, sourceCwd)).join('、') || t('只读');
    main.append(title, paths);
    li.append(main);
    // 只让授权方撤销：接受方没有「退回」权限，撤销是数据主人的决定。
    if (direction === 'outgoing') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-quiet btn-sm';
      button.textContent = t('撤销');
      button.addEventListener('click', () => revokeShare(ctx, share, project));
      li.append(button);
    }
    return li;
  });
  listEl.replaceChildren(...rows);
}

async function renderProjectShares(ctx, project) {
  const { request, ui, state, errorText } = ctx;
  if (!ui.projectShares) return;
  if (!project?.id) {
    ui.projectShares.hidden = true;
    return;
  }
  ui.projectShares.hidden = false;
  const targets = state.projects.filter((item) => item.id !== project.id && !item.archivedAt);
  ui.shareTarget.replaceChildren(...targets.map((item) => new Option(item.name || item.id, item.id)));
  ui.shareCreate.disabled = targets.length === 0;
  ui.shareHint.textContent = targets.length ? '' : t('没有其他可用项目可共享。');
  try {
    const data = await request(`/api/projects/${encodeURIComponent(project.id)}/shares`);
    renderShareList(ctx, ui.shareOutgoing, data.outgoing || [], { direction: 'outgoing', project });
    renderShareList(ctx, ui.shareIncoming, data.incoming || [], { direction: 'incoming', project });
  } catch (error) {
    ui.shareHint.textContent = errorText(error);
  }
}

function shareInputPaths(ui) {
  return String(ui.sharePaths.value || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/* ── 共享路径选择器（U04 尾项）────────────────────────────
 * 纯 Web 没有原生文件选择器：服务端只读列一层目录，这里做导航与多选。
 * 选择只写进「共享路径」文本框，不直接创建授权——预检与建立共享仍走原来的路。
 */

function resetSharePicker(ctx) {
  const { state, ui } = ctx;
  state.sharePicker = null;
  if (ui.sharePicker) ui.sharePicker.hidden = true;
}

function sharePickerNote(ui, text) {
  if (ui.sharePickerHint) ui.sharePickerHint.textContent = text || '';
}

async function loadShareDir(ctx, relative = '') {
  const { request, ui, state, errorText } = ctx;
  if (!state.projectDraft) return;
  sharePickerNote(ui, t('正在读取目录…'));
  try {
    const data = await request(
      `/api/projects/${encodeURIComponent(state.projectDraft)}/browse?path=${encodeURIComponent(relative || '')}`,
    );
    state.sharePicker = {
      path: typeof data.path === 'string' ? data.path : '',
      parent: data.parent === null || typeof data.parent === 'string' ? data.parent : null,
      entries: Array.isArray(data.entries) ? data.entries : [],
      picked: new Set(),
      truncated: data.truncated === true,
    };
  } catch (error) {
    state.sharePicker = null;
    sharePickerNote(ui, errorText(error));
  }
  renderSharePicker(ctx);
}

function renderSharePicker(ctx) {
  const { ui, state } = ctx;
  if (!ui.sharePicker || ui.sharePicker.hidden) return;
  const picker = state.sharePicker;
  ui.sharePickerList.replaceChildren();
  ui.sharePickerUp.disabled = !picker || picker.parent == null;
  ui.sharePickerAddDir.disabled = !picker;
  ui.sharePickerAddFiles.disabled = !picker || picker.picked.size === 0;
  ui.sharePickerPath.textContent = picker?.path ? `/${picker.path}` : t('项目根目录');
  if (!picker) return;
  if (!picker.entries.length) {
    const li = document.createElement('li');
    li.className = 'share-picker-empty';
    li.textContent = t('这个目录是空的');
    ui.sharePickerList.append(li);
  }
  for (const entry of picker.entries) {
    const li = document.createElement('li');
    li.className = 'share-picker-item';
    if (entry.type === 'dir') {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'share-picker-name';
      open.textContent = entry.name;
      open.title = t('打开目录');
      open.addEventListener('click', () => {
        ctx.runAction(() => loadShareDir(ctx, entry.path), { label: '加载共享目录' });
      });
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn btn-quiet btn-sm';
      add.textContent = t('加入');
      add.addEventListener('click', () => addSharePath(ctx, entry.path));
      li.append(open, add);
    } else {
      const label = document.createElement('label');
      label.className = 'share-picker-name';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = picker.picked.has(entry.path);
      box.addEventListener('change', () => {
        if (box.checked) picker.picked.add(entry.path);
        else picker.picked.delete(entry.path);
        ui.sharePickerAddFiles.disabled = picker.picked.size === 0;
      });
      const name = document.createElement('span');
      name.textContent = entry.name;
      label.append(box, name);
      const size = document.createElement('span');
      size.className = 'share-picker-size';
      size.textContent = formatBytes(entry.size);
      li.append(label, size);
    }
    ui.sharePickerList.append(li);
  }
  if (picker.truncated) {
    const li = document.createElement('li');
    li.className = 'share-picker-empty';
    li.textContent = t('目录条目超过 400 个，只列了前 400 个。');
    ui.sharePickerList.append(li);
  }
  sharePickerNote(ui, t('只读浏览：选中后只写入共享路径，建立授权仍要预检。'));
}

function addSharePath(ctx, relative) {
  const { ui } = ctx;
  const value = String(relative || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  const existing = shareInputPaths(ui);
  const target = value || '.';
  if (existing.includes(target)) {
    sharePickerNote(ui, t('这个路径已经在列表里了'));
    return;
  }
  if (existing.length >= 8) {
    sharePickerNote(ui, t('一次最多共享 8 个路径'));
    return;
  }
  ui.sharePaths.value = [...existing, target].join('\n');
  clearSharePreview(ctx);
  sharePickerNote(ui, t('已加入 {n} 个路径', { n: existing.length + 1 }));
}

async function openSharePicker(ctx) {
  const { ui, state } = ctx;
  if (!state.projectDraft) return;
  ui.sharePicker.hidden = false;
  state.sharePicker = null;
  renderSharePicker(ctx);
  await loadShareDir(ctx, '');
}

function clearSharePreview(ctx) {
  const { ui } = ctx;
  if (!ui.sharePreviewResult) return;
  ui.sharePreviewResult.hidden = true;
  ui.sharePreviewResult.replaceChildren();
  if (ui.shareAllowWrap) ui.shareAllowWrap.hidden = true;
  if (ui.shareAllow) ui.shareAllow.checked = false;
}

/** 预检结果：规范路径、类型、大小，以及目录里的疑似凭据文件。 */
function renderSharePreview(ctx, data) {
  const { ui } = ctx;
  if (!ui.sharePreviewResult) return;
  const frag = document.createDocumentFragment();
  const summary = document.createElement('p');
  summary.className = 'field-note';
  summary.textContent = t('{from} → {to}：{n} 个路径（预检只读，不会创建授权）', {
    from: projectNameOf(ctx, data.fromProjectId),
    to: projectNameOf(ctx, data.toProjectId),
    n: Array.isArray(data.paths) ? data.paths.length : 0,
  });
  frag.append(summary);

  const list = document.createElement('ul');
  list.className = 'share-list';
  for (const item of data.paths || []) {
    const li = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'share-main';
    const name = document.createElement('strong');
    name.textContent = item.path;
    const meta = document.createElement('span');
    meta.className = 'share-paths';
    meta.textContent = item.type === 'dir' ? t('目录') : t('文件 · {size}', { size: formatBytes(item.size) });
    main.append(name, meta);
    li.append(main);
    list.append(li);
  }
  frag.append(list);

  for (const warning of data.warnings || []) {
    const note = document.createElement('p');
    note.className = 'field-note is-warning';
    note.textContent =
      t('目录 {path} 里有疑似凭据文件：{list}', {
        path: warning.path,
        list: (warning.files || []).join('、'),
      }) + (warning.truncated ? t('（只扫描了前 {n} 项，可能还有更多）', { n: warning.scanned }) : '');
    frag.append(note);
  }
  ui.sharePreviewResult.replaceChildren(frag);
  ui.sharePreviewResult.hidden = false;
  // 目录里有疑似凭据：创建前必须显式勾选。默认拒绝比「只警告」更接近
  // 「凭据不扩散」的承诺。
  const needsConfirmation = data.requiresSensitiveConfirmation === true;
  if (ui.shareAllowWrap) ui.shareAllowWrap.hidden = !needsConfirmation;
  if (ui.shareAllow && !needsConfirmation) ui.shareAllow.checked = false;
  if (ui.shareCreate) ui.shareCreate.disabled = needsConfirmation;
}

async function previewShare(ctx) {
  const { request, ui, state, errorText } = ctx;
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project?.id) return;
  const toProjectId = ui.shareTarget.value;
  const paths = shareInputPaths(ui);
  if (!toProjectId) {
    ui.shareHint.textContent = t('先选一个目标项目。');
    return;
  }
  if (!paths.length) {
    ui.shareHint.textContent = t('至少写一个共享路径。');
    return;
  }
  ui.sharePreview.disabled = true;
  ui.shareHint.textContent = '';
  try {
    const data = await request(`/api/projects/${encodeURIComponent(project.id)}/shares/preview`, {
      method: 'POST',
      body: { toProjectId, paths },
    });
    renderSharePreview(ctx, data);
  } catch (error) {
    clearSharePreview(ctx);
    ui.shareHint.textContent = errorText(error);
  } finally {
    ui.sharePreview.disabled = false;
  }
}

async function createShare(ctx) {
  const { request, ui, state, notify, errorText } = ctx;
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project?.id) return;
  const toProjectId = ui.shareTarget.value;
  const paths = shareInputPaths(ui);
  if (!toProjectId) {
    ui.shareHint.textContent = t('先选一个目标项目。');
    return;
  }
  if (!paths.length) {
    ui.shareHint.textContent = t('至少写一个共享路径。');
    return;
  }
  // 预检发现目录里有疑似凭据时，必须勾选确认才能创建。
  if (ui.shareAllowWrap && !ui.shareAllowWrap.hidden && ui.shareAllow?.checked !== true) {
    ui.shareHint.textContent = t('目录里有疑似凭据文件，先勾选确认再建立共享。');
    return;
  }
  ui.shareCreate.disabled = true;
  ui.shareHint.textContent = '';
  try {
    await request(`/api/projects/${encodeURIComponent(project.id)}/shares`, {
      method: 'POST',
      body: {
        toProjectId,
        paths,
        note: ui.shareNote.value.trim(),
        allowSensitive: ui.shareAllow?.checked === true,
      },
    });
    ui.sharePaths.value = '';
    ui.shareNote.value = '';
    clearSharePreview(ctx);
    notify(t('已建立共享'));
    await renderProjectShares(ctx, project);
  } catch (error) {
    ui.shareHint.textContent = errorText(error);
  } finally {
    // 需要确认时保持禁用，别让「刚失败又变可点」看起来像已经放行。
    ui.shareCreate.disabled = Boolean(
      ui.shareAllowWrap && !ui.shareAllowWrap.hidden && ui.shareAllow?.checked !== true,
    );
  }
}

async function revokeShare(ctx, share, project) {
  const { request, ui, notify, errorText } = ctx;
  const name = projectNameOf(ctx, share.toProjectId);
  const ok = await askConfirm({
    title: t('撤销共享'),
    message: t('撤销对「{name}」的共享？', { name }),
    detail: t('正在使用它的运行会被取消；已经产生的产物不会回滚。'),
    confirmLabel: t('撤销共享'),
    danger: true,
  });
  if (!ok) return;
  try {
    const data = await request(`/api/shares/${encodeURIComponent(share.id)}`, { method: 'DELETE' });
    const canceled = Array.isArray(data.canceledRuns) ? data.canceledRuns.length : 0;
    // 别的进程持有的运行取消不了：服务端会把它放进 cancelFailed。只报
    // 「已撤销」会把「没停下来」说成「停下来了」，权限撤销后更不能这样。
    const failed = Array.isArray(data.cancelFailed) ? data.cancelFailed.length : 0;
    notify(t('已撤销共享'));
    await renderProjectShares(ctx, project);
    if (failed) {
      ui.shareHint.textContent = t('撤销已生效，但有 {count} 个运行没能取消，请在运行列表里手动停止。', {
        count: failed,
      });
    } else if (canceled) {
      ui.shareHint.textContent = t('撤销后取消的运行：{count} 个', { count: canceled });
    }
  } catch (error) {
    ui.shareHint.textContent = errorText(error);
  }
}

function openProjectDialog(ctx, projectId = '') {
  const { ui, state, showSheet } = ctx;
  const project = projectId ? state.projects.find((item) => item.id === projectId) : null;
  state.projectDraft = project?.id || '';
  clearSharePreview(ctx);
  resetSharePicker(ctx);
  ui.projectTitle.textContent = project ? t('编辑项目') : t('新建项目');
  ui.projectSub.textContent = project
    ? project.archivedAt
      ? t('已归档：历史仍可查，但不能发起新运行。')
      : t('项目之间不共享文件与历史。')
    : t('给这个项目一个独立的工作目录和默认执行者。');
  ui.projectName.value = project?.name || '';
  ui.projectCwd.value = project?.cwd || state.cwd || '';
  ui.projectRoots.value = (project?.allowedRoots || []).join('\n');
  ui.projectNote.value = project?.note || '';
  ui.projectHint.textContent = '';

  const harnessOptions = state.harnesses.map((item) => {
    const option = new Option(item.name || item.id, item.id);
    option.selected = (project?.defaultHarnessIds || []).includes(item.id);
    if (!item.detected) option.disabled = true;
    return option;
  });
  ui.projectHarness.replaceChildren(...harnessOptions);

  ui.projectMode.replaceChildren(...state.modes.map((mode) => new Option(t(mode.name), mode.id)));
  ui.projectMode.value = project?.defaultMode || state.mode;

  // 新建时没有可归档/导出的东西；归档后按钮变成「取消归档」。
  ui.projectArchive.hidden = !project;
  ui.projectArchive.textContent = project?.archivedAt ? t('取消归档') : t('归档项目');
  ui.projectExport.hidden = !project || Boolean(project.archivedAt);
  showSheet(ui.projectDialog);
  // 共享只对已保存的项目有意义；新建时没有 fromProjectId 可挂。
  if (project) renderProjectShares(ctx, project);
  else if (ui.projectShares) ui.projectShares.hidden = true;
}

async function saveProject(ctx) {
  const { request, ui, state, hideSheet, notify, errorText } = ctx;
  const payload = {
    name: ui.projectName.value.trim(),
    cwd: ui.projectCwd.value.trim(),
    allowedRoots: ui.projectRoots.value
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    defaultHarnessIds: [...ui.projectHarness.selectedOptions].map((option) => option.value),
    defaultMode: ui.projectMode.value,
    note: ui.projectNote.value.trim(),
  };
  ui.projectSave.disabled = true;
  try {
    const data = state.projectDraft
      ? await request(`/api/projects/${encodeURIComponent(state.projectDraft)}`, {
          method: 'PATCH',
          body: payload,
        })
      : await request('/api/projects', { method: 'POST', body: payload });
    const project = data.project;
    const at = state.projects.findIndex((item) => item.id === project.id);
    if (at === -1) state.projects.push(project);
    else state.projects[at] = project;
    hideSheet(ui.projectDialog);
    applyProjectSelection(ctx, project.id);
    notify(t('项目已保存'));
  } catch (error) {
    ui.projectHint.textContent = errorText(error);
  } finally {
    ui.projectSave.disabled = false;
  }
}

async function toggleProjectArchive(ctx) {
  const { request, ui, state, prefs, projectKey, notify, errorText } = ctx;
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project) return;
  const archived = !project.archivedAt;
  try {
    const data = await request(`/api/projects/${encodeURIComponent(project.id)}/archive`, {
      method: 'POST',
      body: { archived },
    });
    Object.assign(project, data.project);
    if (archived && state.projectId === project.id) {
      state.projectId = '';
      prefs.set(projectKey, '');
    }
    openProjectDialog(ctx, project.id);
    renderProjects(ctx);
    ctx.renderHistory();
    notify(archived ? t('项目已归档') : t('项目已恢复'));
  } catch (error) {
    ui.projectHint.textContent = errorText(error);
  }
}

function bind(ctx) {
  const { ui, state, hideSheet } = ctx;
  /* 项目（P-309） */
  ui.projectSelect?.addEventListener('change', () => applyProjectSelection(ctx, ui.projectSelect.value));
  ui.projectNew?.addEventListener('click', () => openProjectDialog(ctx, ''));
  ui.projectEdit?.addEventListener('click', () => openProjectDialog(ctx, state.projectId));
  ui.projectSave?.addEventListener('click', () => {
    ctx.runAction(() => saveProject(ctx), { label: '保存项目' });
  });
  ui.projectCancel?.addEventListener('click', () => hideSheet(ui.projectDialog));
  ui.shareCreate?.addEventListener('click', () => createShare(ctx));
  ui.sharePreview?.addEventListener('click', () => {
    ctx.runAction(() => previewShare(ctx), { label: '预览共享' });
  });
  // 共享路径选择器：只读浏览 + 多选，结果写回文本框。
  ui.shareBrowse?.addEventListener('click', () => {
    ctx.runAction(() => openSharePicker(ctx), { label: '选择共享目录' });
  });
  ui.sharePickerClose?.addEventListener('click', () => resetSharePicker(ctx));
  ui.sharePickerUp?.addEventListener('click', () => {
    if (state.sharePicker?.parent != null) {
      ctx.runAction(() => loadShareDir(ctx, state.sharePicker.parent), { label: '加载共享目录' });
    }
  });
  ui.sharePickerAddDir?.addEventListener('click', () => addSharePath(ctx, state.sharePicker?.path || ''));
  ui.sharePickerAddFiles?.addEventListener('click', () => {
    for (const path of [...(state.sharePicker?.picked || [])]) addSharePath(ctx, path);
  });
  ui.shareAllow?.addEventListener('change', () => {
    if (ui.shareCreate) ui.shareCreate.disabled = ui.shareAllow.checked !== true;
  });
  ui.closeProject?.addEventListener('click', () => hideSheet(ui.projectDialog));
  ui.projectArchive?.addEventListener('click', () => {
    ctx.runAction(() => toggleProjectArchive(ctx), { label: '归档项目' });
  });
  ui.projectExport?.addEventListener('click', () => {
    const project = state.projects.find((item) => item.id === state.projectDraft);
    if (!project) return;
    hideSheet(ui.projectDialog);
    ctx.openExport({ kind: 'project', id: project.id, name: project.name });
  });
}
