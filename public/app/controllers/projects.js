/* icolink · 项目与跨项目共享（P-309 / C02 / U04）
   侧栏改为按工作空间（工作目录）分组后，项目管理入口整合进「设置 → 工作目录与权限」：
   在那里选项目、新建或编辑，项目对话框与跨项目共享的完整生命周期保持不变。

   项目不再承担侧栏分组 / 新建运行的作用域；保存项目只更新 state.projects 与设置里的下拉，
   不再切换「当前项目」。共享路径选择器只写文本框，不直接建授权——预检仍然是唯一入口。 */

import { t } from '../../i18n.js';
import { askConfirm } from '../../confirm.js';
import { formatBytes } from '../format.js';
import { renderUsageInto } from './budget.js';
import { createActionRunner } from '../action-runner.js';
import { pickDirectory } from '../dom.js';

export function createProjectsController(ctx) {
  // runAction 挂在 ctx 上：共享目录列表是动态生成的按钮，渲染函数只拿得到
  // ctx，不必把包装器一路穿过 loadShareDir / renderSharePicker。
  // 共享列表 / 目录浏览的请求序号（R2-09）：换项目或关闭弹窗后旧响应丢弃。
  const local = {
    ...ctx,
    runAction: createActionRunner(ctx),
    shareSeq: 0,
    browseSeq: 0,
    shareRevoking: false,
    // 共享预检 / 创建的在途状态与代次（C-03）：任一在途时两个按钮都锁住，
    // 旧预检在路径变更后作废。
    sharePreviewSeq: 0,
    sharePreviewPending: false,
    shareCreatePending: false,
    shareHasTargets: true,
  };
  return {
    render: () => renderProjects(local),
    label: (project) => projectLabel(project),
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

/** 设置「工作目录与权限」里的项目下拉：只做管理入口，不再切换侧栏分组。 */
function renderProjects(ctx) {
  const { ui, state } = ctx;
  const select = ui.settingsProjectSelect;
  if (select) {
    const previous = select.value || state.projectDraft || '';
    const projects = Array.isArray(state.projects) ? state.projects : [];
    const options = projects.map((project) => {
      const suffix = project.archivedAt ? t('（已归档）') : '';
      return new Option(`${projectLabel(project)}${suffix}`, project.id);
    });
    if (!options.length) options.push(new Option(t('还没有项目'), ''));
    select.replaceChildren(...options);
    select.value = projects.some((project) => project.id === previous) ? previous : projects[0]?.id || '';
  }
  if (ui.settingsProjectEdit) ui.settingsProjectEdit.disabled = !(state.projects || []).length;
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
      button.addEventListener('click', () => revokeShare(ctx, share, project, button));
      li.append(button);
    }
    return li;
  });
  listEl.replaceChildren(...rows);
}

async function renderProjectShares(ctx, project) {
  const { request, ui, state, errorText } = ctx;
  if (!ui.projectShares) return;
  const seq = (ctx.shareSeq = (ctx.shareSeq || 0) + 1);
  if (!project?.id) {
    ui.projectShares.hidden = true;
    return;
  }
  const projectId = project.id;
  ui.projectShares.hidden = false;
  const targets = state.projects.filter((item) => item.id !== project.id && !item.archivedAt);
  ui.shareTarget.replaceChildren(...targets.map((item) => new Option(item.name || item.id, item.id)));
  ctx.shareHasTargets = targets.length > 0;
  syncShareButtons(ctx);
  ui.shareHint.textContent = targets.length ? '' : t('没有其他可用项目可共享。');
  const current = () => seq === ctx.shareSeq && state.projectDraft === projectId && ui.projectDialog?.open;
  try {
    const data = await request(`/api/projects/${encodeURIComponent(projectId)}/shares`);
    // 已经换了项目弹窗或关掉了：A 项目的共享列表不能出现在 B 项目里（R2-09）。
    if (!current()) return;
    renderShareList(ctx, ui.shareOutgoing, data.outgoing || [], { direction: 'outgoing', project });
    renderShareList(ctx, ui.shareIncoming, data.incoming || [], { direction: 'incoming', project });
  } catch (error) {
    if (!current()) return;
    ui.shareHint.textContent = errorText(error);
  }
}

function shareInputPaths(ui) {
  return String(ui.sharePaths.value || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 目录里有疑似凭据且还没勾选确认：此时不允许建立共享。 */
function shareNeedsConfirm(ui) {
  return Boolean(ui.shareAllowWrap && !ui.shareAllowWrap.hidden && ui.shareAllow?.checked !== true);
}

/** 同步预检 / 创建按钮（C-03）：任一请求在途时两者都禁用，忙的那一个标 aria-busy。 */
function syncShareButtons(ctx) {
  const { ui } = ctx;
  const previewBusy = ctx.sharePreviewPending === true;
  const createBusy = ctx.shareCreatePending === true;
  const busy = previewBusy || createBusy;
  if (ui.sharePreview) {
    ui.sharePreview.disabled = busy;
    ui.sharePreview.setAttribute('aria-busy', previewBusy ? 'true' : 'false');
  }
  if (ui.shareCreate) {
    ui.shareCreate.disabled = busy || ctx.shareHasTargets === false || shareNeedsConfirm(ui);
    ui.shareCreate.setAttribute('aria-busy', createBusy ? 'true' : 'false');
  }
}

/* ── 共享路径选择器（U04 尾项）────────────────────────────
 * 纯 Web 没有原生文件选择器：服务端只读列一层目录，这里做导航与多选。
 * 选择只写进「共享路径」文本框，不直接创建授权——预检与建立共享仍走原来的路。
 */

function resetSharePicker(ctx) {
  const { state, ui } = ctx;
  // 收起选择器时作废在途的目录请求（R2-09）。
  ctx.browseSeq = (ctx.browseSeq || 0) + 1;
  state.sharePicker = null;
  if (ui.sharePicker) ui.sharePicker.hidden = true;
}

function sharePickerNote(ui, text) {
  if (ui.sharePickerHint) ui.sharePickerHint.textContent = text || '';
}

async function loadShareDir(ctx, relative = '') {
  const { request, ui, state, errorText } = ctx;
  if (!state.projectDraft) return;
  const projectId = state.projectDraft;
  const seq = (ctx.browseSeq = (ctx.browseSeq || 0) + 1);
  const current = () =>
    seq === ctx.browseSeq && state.projectDraft === projectId && ui.sharePicker && !ui.sharePicker.hidden;
  sharePickerNote(ui, t('正在读取目录…'));
  try {
    const data = await request(
      `/api/projects/${encodeURIComponent(projectId)}/browse?path=${encodeURIComponent(relative || '')}`,
    );
    // 连点两个目录 / 切了项目 / 收起选择器：先发的那次晚回不能覆盖（R2-09）。
    if (!current()) return;
    state.sharePicker = {
      path: typeof data.path === 'string' ? data.path : '',
      parent: data.parent === null || typeof data.parent === 'string' ? data.parent : null,
      entries: Array.isArray(data.entries) ? data.entries : [],
      picked: new Set(),
      truncated: data.truncated === true,
    };
  } catch (error) {
    if (!current()) return;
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
  // 推进代次并放开预检忙态：在途的旧预检回来时会被丢弃（C-03）。
  ctx.sharePreviewSeq = (ctx.sharePreviewSeq || 0) + 1;
  ctx.sharePreviewPending = false;
  if (ui.sharePreviewResult) {
    ui.sharePreviewResult.hidden = true;
    ui.sharePreviewResult.replaceChildren();
  }
  if (ui.shareAllowWrap) ui.shareAllowWrap.hidden = true;
  if (ui.shareAllow) ui.shareAllow.checked = false;
  syncShareButtons(ctx);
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
  // 预检在途时创建按钮仍应保持禁用（C-03）：这里只更新表单，
  // 按钮状态统一交给 syncShareButtons。
  syncShareButtons(ctx);
}

async function previewShare(ctx) {
  const { request, ui, state, errorText } = ctx;
  if (ctx.sharePreviewPending || ctx.shareCreatePending) return;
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
  const seq = (ctx.sharePreviewSeq = (ctx.sharePreviewSeq || 0) + 1);
  ctx.sharePreviewPending = true;
  syncShareButtons(ctx);
  ui.shareHint.textContent = '';
  try {
    const data = await request(`/api/projects/${encodeURIComponent(project.id)}/shares/preview`, {
      method: 'POST',
      body: { toProjectId, paths },
    });
    // 路径或目标在请求期间变了、结果已被清理：旧预检不能盖回界面（C-03）。
    if (seq !== ctx.sharePreviewSeq) return;
    if (ui.shareTarget.value !== toProjectId) return;
    if (shareInputPaths(ui).join('\n') !== paths.join('\n')) return;
    renderSharePreview(ctx, data);
  } catch (error) {
    if (seq !== ctx.sharePreviewSeq) return;
    clearSharePreview(ctx);
    ui.shareHint.textContent = errorText(error);
  } finally {
    if (seq === ctx.sharePreviewSeq) {
      ctx.sharePreviewPending = false;
      syncShareButtons(ctx);
    }
  }
}

async function createShare(ctx) {
  const { request, ui, state, notify, errorText } = ctx;
  if (ctx.sharePreviewPending || ctx.shareCreatePending) return;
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
  if (shareNeedsConfirm(ui)) {
    ui.shareHint.textContent = t('目录里有疑似凭据文件，先勾选确认再建立共享。');
    return;
  }
  // 创建在途时预检与创建一起锁住（C-03）：旧预检回来也改不动按钮。
  ctx.shareCreatePending = true;
  syncShareButtons(ctx);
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
    ctx.shareCreatePending = false;
    syncShareButtons(ctx);
  }
}

async function revokeShare(ctx, share, project, button = null) {
  const { request, ui, notify, errorText } = ctx;
  // 在途保护（R2-31）：DELETE 在飞时再点一次不再弹确认、不再发第二个请求。
  if (ctx.shareRevoking) return;
  const name = projectNameOf(ctx, share.toProjectId);
  const ok = await askConfirm({
    title: t('撤销共享'),
    message: t('撤销对「{name}」的共享？', { name }),
    detail: t('正在使用它的运行会被取消；已经产生的产物不会回滚。'),
    confirmLabel: t('撤销共享'),
    danger: true,
  });
  if (!ok || ctx.shareRevoking) return;
  ctx.shareRevoking = true;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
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
  } finally {
    ctx.shareRevoking = false;
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

/** 服务端拒绝时把错误同时标到项目表单的主要输入框（R2-21）。 */
function markProjectInvalid(ctx, invalid) {
  for (const field of [ctx.ui.projectName, ctx.ui.projectCwd, ctx.ui.projectRoots]) {
    if (!field) continue;
    if (invalid) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
  }
}

function projectBudgetNumber(raw, scale = 1, integer = true) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const scaled = n * scale;
  return integer ? Math.round(scaled) : Number(scaled.toFixed(6));
}

async function loadProjectBudgetUsage(ctx, projectId) {
  const container = ctx.ui.projectUsage;
  if (!container) return;
  if (!projectId) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  const seq = (ctx.usageSeq = (ctx.usageSeq || 0) + 1);
  try {
    const data = await ctx.request(`/api/budget/usage?projectId=${encodeURIComponent(projectId)}`);
    if (seq !== ctx.usageSeq || ctx.state.projectDraft !== projectId) return;
    renderUsageInto(
      container,
      {
        week: data.usage?.week,
        month: data.usage?.month,
        remaining: data.usage?.remaining,
        budget: data.budget,
      },
      { compact: false },
    );
  } catch (error) {
    if (seq !== ctx.usageSeq || error?.code === 'unauthorized') return;
    container.hidden = true;
    container.replaceChildren();
  }
}

function fillProjectBudgetControls(ctx, project) {
  const { ui } = ctx;
  const budget = project?.budget || { policy: 'stop', limits: {} };
  const budgetLimits = budget.limits || {};
  const fillBudget = (input, value, scale = 1) => {
    if (!input) return;
    input.value = Number.isFinite(Number(value)) && value != null ? String(Number(value) / scale) : '';
  };
  fillBudget(ui.projectBudgetTokens, budgetLimits.maxTokens);
  if (ui.projectBudgetCost) {
    ui.projectBudgetCost.value =
      Number.isFinite(Number(budgetLimits.maxCostUsd)) && budgetLimits.maxCostUsd != null
        ? String(Number(budgetLimits.maxCostUsd))
        : '';
  }
  fillBudget(ui.projectBudgetDuration, budgetLimits.maxDurationMs, 1000);
  fillBudget(ui.projectBudgetRounds, budgetLimits.maxRounds);
  fillBudget(ui.projectBudgetAgents, budgetLimits.maxAgents);
  fillBudget(ui.projectBudgetOutput, budgetLimits.maxOutputChars);
  fillBudget(ui.projectBudgetConcurrent, budgetLimits.maxConcurrent);
  if (ui.projectBudgetPolicy) {
    ui.projectBudgetPolicy.value = ['stop', 'ask', 'degrade'].includes(budget.policy)
      ? budget.policy
      : 'stop';
  }
  if (project) void loadProjectBudgetUsage(ctx, project.id);
  else if (ui.projectUsage) {
    ui.projectUsage.hidden = true;
    ui.projectUsage.replaceChildren();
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
    : t('给这个项目一个独立的项目目录和默认执行者。');
  ui.projectName.value = project?.name || '';
  ui.projectCwd.value = project?.cwd || state.cwd || '';
  ui.projectRoots.value = (project?.allowedRoots || []).join('\n');
  ui.projectNote.value = project?.note || '';
  fillProjectBudgetControls(ctx, project);
  ui.projectHint.textContent = '';
  markProjectInvalid(ctx, false);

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
  ui.projectArchive.disabled = false;
  ui.projectArchive.removeAttribute('aria-busy');
  ui.projectArchive.textContent = project?.archivedAt ? t('取消归档') : t('归档项目');
  ui.projectExport.hidden = !project || Boolean(project.archivedAt);
  showSheet(ui.projectDialog);
  // 共享只对已保存的项目有意义；新建时没有 fromProjectId 可挂。
  if (project) renderProjectShares(ctx, project);
  else if (ui.projectShares) ui.projectShares.hidden = true;
}

async function saveProject(ctx) {
  const { request, ui, state, hideSheet, notify, errorText } = ctx;
  const existing = state.projectDraft ? state.projects.find((item) => item.id === state.projectDraft) : null;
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
    budget: {
      policy: ['stop', 'ask', 'degrade'].includes(ui.projectBudgetPolicy?.value)
        ? ui.projectBudgetPolicy.value
        : 'stop',
      limits: {
        ...(existing?.budget?.limits || {}),
        maxTokens: projectBudgetNumber(ui.projectBudgetTokens?.value, 1, true),
        maxCostUsd: projectBudgetNumber(ui.projectBudgetCost?.value, 1, false),
        maxDurationMs: projectBudgetNumber(ui.projectBudgetDuration?.value, 1000, true),
        maxRounds: projectBudgetNumber(ui.projectBudgetRounds?.value, 1, true),
        maxAgents: projectBudgetNumber(ui.projectBudgetAgents?.value, 1, true),
        maxOutputChars: projectBudgetNumber(ui.projectBudgetOutput?.value, 1, true),
        maxConcurrent: projectBudgetNumber(ui.projectBudgetConcurrent?.value, 1, true),
      },
    },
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
    state.projectDraft = project.id;
    renderProjects(ctx);
    ctx.refreshComposer?.();
    notify(t('项目已保存'));
  } catch (error) {
    ui.projectHint.textContent = errorText(error);
    markProjectInvalid(ctx, true);
  } finally {
    ui.projectSave.disabled = false;
  }
}

async function toggleProjectArchive(ctx) {
  const { request, ui, state, notify, errorText } = ctx;
  const project = state.projects.find((item) => item.id === state.projectDraft);
  if (!project) return;
  if (ui.projectArchive.disabled) return;
  const archived = !project.archivedAt;
  ui.projectArchive.disabled = true;
  ui.projectArchive.setAttribute('aria-busy', 'true');
  try {
    const data = await request(`/api/projects/${encodeURIComponent(project.id)}/archive`, {
      method: 'POST',
      body: { archived },
    });
    Object.assign(project, data.project);
    // 只更新标题/按钮/提示，不重开弹窗：表单里没保存的修改要留着（R2-14）。
    if (state.projectDraft === project.id) {
      ui.projectSub.textContent = project.archivedAt
        ? t('已归档：历史仍可查，但不能发起新运行。')
        : t('项目之间不共享文件与历史。');
      ui.projectArchive.textContent = project.archivedAt ? t('取消归档') : t('归档项目');
      ui.projectExport.hidden = Boolean(project.archivedAt);
      ui.projectHint.textContent = '';
    }
    renderProjects(ctx);
    notify(archived ? t('项目已归档') : t('项目已恢复'));
  } catch (error) {
    ui.projectHint.textContent = errorText(error);
  } finally {
    ui.projectArchive.disabled = false;
    ui.projectArchive.removeAttribute('aria-busy');
  }
}

/** 原生目录选择：只把选中的路径填进输入框，是否有效由保存时的服务端校验决定。 */
async function pickProjectDir(ctx, target, append) {
  const { notify, errorText } = ctx;
  try {
    const dir = await pickDirectory();
    if (!dir) return;
    if (!append) {
      target.value = dir;
      return;
    }
    const lines = String(target.value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.includes(dir)) lines.push(dir);
    target.value = lines.join('\n');
  } catch (error) {
    notify(errorText(error) || String(error), 'error');
  }
}

function bind(ctx) {
  const { ui, state, hideSheet } = ctx;
  const desktopPicker = window.icolinkDesktop;
  if (typeof desktopPicker?.pickDirectory === 'function') {
    if (ui.projectCwdPick) ui.projectCwdPick.hidden = false;
    if (ui.projectRootsPick) ui.projectRootsPick.hidden = false;
    ui.projectCwdPick?.addEventListener('click', () => pickProjectDir(ctx, ui.projectCwd, false));
    ui.projectRootsPick?.addEventListener('click', () => pickProjectDir(ctx, ui.projectRoots, true));
  }
  /* 项目（P-309）：入口整合进设置；这里绑对话框内的动作。 */
  // 项目与共享：入口在设置 → 工作目录与权限；打开项目弹窗前先收起设置弹窗。
  ui.settingsProjectNew?.addEventListener('click', () => {
    ui.settingsDialog?.close?.();
    openProjectDialog(ctx, '');
  });
  ui.settingsProjectEdit?.addEventListener('click', () => {
    const projectId = ui.settingsProjectSelect?.value || '';
    if (!projectId) return;
    ui.settingsDialog?.close?.();
    openProjectDialog(ctx, projectId);
  });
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
  ui.shareAllow?.addEventListener('change', () => syncShareButtons(ctx));
  // 路径或目标一变，旧预检结果就不作数（C-03）：清掉并作废在途预检。
  ui.sharePaths?.addEventListener('input', () => clearSharePreview(ctx));
  ui.shareTarget?.addEventListener('change', () => clearSharePreview(ctx));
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
