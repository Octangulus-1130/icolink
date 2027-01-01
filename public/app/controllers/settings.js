/* eslint-disable max-lines -- 设置页集中处理全局偏好、MCP 客户端与安全基线；插拔式拆分需同步静态白名单。 */
/* icolink · 设置、MCP 客户端与更新（P-310 / P-312 / C02 / UI-02）
   一屏设置里有四种东西：全局偏好、MCP 客户端权限、沙箱能力说明、更新。
   它们共用同一个对话框，但各自的数据来源不同，所以放在一个控制器里按块组织，
   而不是继续堆在主入口。

   边界：`state.settings` / `state.network` / `state.mcpClients` 是共享数据，
   主题与语言的落地（applyTheme / prefs）仍由主入口负责，这里只调用；
   「工作目录」对话框改的是全局工作目录（workspaceRoots 与当前 cwd 合并成一个概念），
   与运行工作空间不是一回事。 */

import { getLocale, t } from '../../i18n.js';
import { harnessDisplayName } from '../format.js';
import { setUpdateNote } from '../ui.js';
import {
  bindWorkingDir,
  closeWorkspaceDialog,
  openWorkspaceDialog,
  removeSavedWorkingDir,
  saveWorkspace,
} from './working-dir.js';
import { openSheet, runOnceWithBusy, saveBlob } from '../dom.js';
import { askConfirm } from '../../confirm.js';
import { confirmReloadDiscard } from '../../unsaved.js';
import {
  SETTINGS_ADVANCED_KEY,
  applySettingsFilter,
  bindSettingsNav,
  resetSettingsCategory,
  setActiveSettingsCategory,
} from '../settings-nav.js';

export function createSettingsController(ctx) {
  // 范围选择器是这块自己的 UI 状态；复制一份依赖，避免污染调用方对象。
  const local = { ...ctx, scopePicker: { kind: '', selected: new Set(), wildcard: false }, mcpSeq: 0 };
  local.removeSavedWorkingDir = (root, button) => removeSavedWorkingDir(local, root, button);
  return {
    open: () => openSettings(local),
    openPlanner: () => openPlannerSettings(local),
    openWorkspace: () => openWorkspaceDialog(local),
    closeWorkspace: () => closeWorkspaceDialog(local),
    saveWorkspace: () => saveWorkspace(local),
    save: () => saveSettings(local),
    bind: () => bind(local),
    renderUpdateBadge: () => renderUpdateBadge(local),
    startUpdateWatch: () => startUpdateWatch(local),
  };
}

let updateWatchTimer = 0;

function startUpdateWatch(ctx) {
  if (!ctx.state?.token) return;
  void refreshUpdateStatus(ctx);
  if (updateWatchTimer) return;
  updateWatchTimer = window.setInterval(() => {
    if (!ctx.state?.token) return;
    void refreshUpdateStatus(ctx, { preserveNote: true });
  }, 60_000);
}

/* ── 网络行为（P-312） ───────────────────────────────────── */

/**
 * kind 的界面文案。
 *
 * 台账里只放机器可读的分类，翻译留在界面这一层：分类是数据，措辞是界面。
 */
const NETWORK_KIND_TEXT = {
  local: { zh: '本机', en: 'Local' },
  remote: { zh: '外发', en: 'Outbound' },
  external: { zh: '由 CLI 发出', en: 'By the CLI' },
};

const NETWORK_TRIGGER_TEXT = {
  start: { zh: '启动时', en: 'On start' },
  dispatch: { zh: '每次派发', en: 'On dispatch' },
  stream: { zh: '接收输出', en: 'While streaming' },
  login: { zh: '打开登录', en: 'On login' },
  update: { zh: '检查更新', en: 'On update check' },
  'planner-call': { zh: '规划复杂任务、分类或测试连接时', en: 'When planning, classifying, or testing' },
};

const NETWORK_WHEN_LABEL = { zh: '何时', en: 'When' };

function renderNetworkBehavior(ctx) {
  const { state, ui } = ctx;
  if (!ui.networkList) return;
  const entries = Array.isArray(state.network?.behavior) ? state.network.behavior : [];
  const locale = state.settings?.locale === 'en' ? 'en' : 'zh';
  ui.networkList.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement('li');
    item.className = `network-item is-${entry.kind}`;

    const head = document.createElement('div');
    head.className = 'network-head';
    const kind = document.createElement('span');
    kind.className = `network-kind is-${entry.kind}`;
    kind.textContent = NETWORK_KIND_TEXT[entry.kind]?.[locale] || entry.kind;
    const target = document.createElement('code');
    target.textContent = entry.target || '';
    head.append(kind, target);

    // 「什么时候发」是这张表的一半信息；只写发到哪，用户还得回 README 找。
    const triggers = Array.isArray(entry.trigger) ? entry.trigger : [entry.trigger];
    const when = document.createElement('p');
    when.className = 'field-note network-when';
    const whenLabel = NETWORK_WHEN_LABEL[locale] || NETWORK_WHEN_LABEL.zh;
    when.textContent = `${whenLabel}${locale === 'en' ? ': ' : '：'}${triggers
      .map((trigger) => NETWORK_TRIGGER_TEXT[trigger]?.[locale] || trigger)
      .join(' / ')}`;

    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = entry.note?.[locale] || entry.note?.zh || '';

    item.append(head, when, note);
    ui.networkList.append(item);
  }
}

/**
 * 沙箱能力说明（A-407）。
 *
 * 只说两件事：本机有什么机制、它到底限制了什么。macOS 的 sandbox-exec
 * 只 deny 写入，读取是 allow default；把「已启用文件系统隔离」当成
 * 「读也隔离了」会让人高估跨项目共享的边界。
 */
function renderSandboxCapability(ctx) {
  const { state, ui } = ctx;
  if (!ui.sandboxCapability) return;
  const info = state.sandbox || {};
  const mode = ui.setSandboxMode?.value || 'off';
  const allowNetwork = ui.setSandboxNetwork ? ui.setSandboxNetwork.checked : true;
  const network = allowNetwork ? t('允许联网') : t('禁止联网');

  // 分开说「用户选了什么」与「本机实际能做到什么」：选了「强制」不等于已经隔离。
  if (mode === 'off') {
    ui.sandboxCapability.textContent = t('选择：关闭。实际：不隔离（网络不受限）。');
    return;
  }
  if (!info.available) {
    const reasonText = getLocale() === 'en' && info.noteEn ? info.noteEn : info.note || t('未探测到原因');
    ui.sandboxCapability.textContent =
      mode === 'required'
        ? t('本机没有可用的沙箱机制：{reason} 选择「强制」会拒绝启动。', {
            reason: reasonText,
          })
        : t('本机没有可用的沙箱机制：{reason} 「优先」会退回未隔离运行。', {
            reason: reasonText,
          });
    return;
  }
  const read = info.readScope === 'unrestricted' ? t('读取不受限') : t('读取受限');
  const parts = [
    t('选择：{mode}', { mode: mode === 'required' ? t('强制使用沙箱') : t('优先使用沙箱') }),
    t('实际：已隔离（{mechanism}）', { mechanism: info.mechanism || t('未知') }),
    t('读取范围：{read}', { read }),
    t('网络：{network}', { network }),
  ];
  // 机制不支持网络维度时，勾选框本身不会生效——说清楚，别让用户以为关掉了。
  if (!allowNetwork && !(Array.isArray(info.levels) && info.levels.includes('network'))) {
    parts.push(t('本机机制不支持网络隔离，这一项不会生效。'));
  }
  ui.sandboxCapability.textContent = parts.join(' · ');
}

/* ── MCP 客户端权限（C02） ──────────────────────────────── */

function resetMcpClientForm(ctx) {
  const { state, ui } = ctx;
  state.mcpClientDraft = null;
  if (!ui.mcpClientId) return;
  ui.mcpClientId.value = '';
  ui.mcpClientId.disabled = false;
  ui.mcpClientName.value = '';
  ui.mcpClientHarnesses.value = '';
  ui.mcpClientProjects.value = '';
  ui.mcpClientModes.value = '';
  ui.mcpClientWorkspaceRoots.value = '';
  // 留空表示「用服务端默认」，不是 0；0 是「不限」，两者不能混。
  ui.mcpClientMaxActive.value = '';
  ui.mcpClientMaxPerMinute.value = '';
  // 新建时只勾「读取」：最小权限，需要派发再自己开。
  ui.mcpClientRead.checked = true;
  ui.mcpClientDispatch.checked = false;
  ui.mcpClientCancel.checked = false;
  ui.mcpClientBudget.checked = false;
  ui.mcpClientWorkflowRead.checked = false;
  ui.mcpClientWorkflowRun.checked = false;
  ui.mcpClientWorkflowIds.value = '';
  ui.mcpClientWorkflowProjects.value = '';
  ui.mcpClientWorkflowConfirm.checked = false;
  ui.mcpClientConfirm.checked = false;
  ui.mcpClientHint.textContent = '';
}

function scopeInputText(value) {
  if (value === '*') return '*';
  return Array.isArray(value) ? value.join(',') : '';
}

function scopeLabel(value) {
  if (value === '*') return t('全部');
  return Array.isArray(value) && value.length ? value.join('、') : t('无');
}

/* ── 权限范围选择器（UI-05） ─────────────────────────────
   MCP 的 allow.harnesses / projects / modes 在协议里是字符串数组（或 *）。
   输入框仍是事实来源，这里只提供一次可搜索的勾选，避免用户背 ID。 */

const MODE_NAME = {
  broadcast: '广播',
  roundtable: '圆桌',
  relay: '接力',
  lead: '主管',
};

function scopePickerSpec(ctx, kind) {
  const { state, ui } = ctx;
  const specs = {
    harnesses: {
      title: '允许的 Harness',
      hint: '留空 = 不限制（服务端默认）；勾「允许全部」等于写 *。',
      input: () => ui.mcpClientHarnesses,
      items: () =>
        (state.harnesses || []).map((item) => ({
          id: item.id,
          label: item.name || item.id,
          note: item.detected ? t('可用') : t('未检测到'),
        })),
    },
    projects: {
      title: '允许的项目',
      hint: '留空 = 仅允许不带项目的运行；勾「允许全部」等于写 *。',
      input: () => ui.mcpClientProjects,
      items: () =>
        (state.projects || []).map((item) => ({
          id: item.id,
          label: item.name || item.id,
          note: item.cwd || item.id,
        })),
    },
    modes: {
      title: '协作模式',
      hint: '不选 = 服务端默认；勾「允许全部」等于写 *。',
      input: () => ui.mcpClientModes,
      items: () =>
        (state.modes || []).map((item) => ({
          id: item.id,
          label: t(MODE_NAME[item.id] || '') || item.name || item.id,
          note: item.id,
        })),
    },
  };
  return specs[kind] || null;
}

function openScopePicker(ctx, kind) {
  const { ui, scopePicker } = ctx;
  const spec = scopePickerSpec(ctx, kind);
  if (!spec || !ui.scopePicker) return;
  scopePicker.kind = kind;
  const raw = String(spec.input()?.value || '').trim();
  scopePicker.wildcard = raw === '*';
  scopePicker.selected = new Set(
    raw && raw !== '*'
      ? raw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [],
  );
  ui.scopePickerTitle.textContent = t(spec.title);
  ui.scopePickerSub.textContent = t('勾选后点「应用」；结果写回输入框。');
  ui.scopePickerAll.checked = scopePicker.wildcard;
  ui.scopePickerSearch.value = '';
  ui.scopePickerNote.textContent = t(spec.hint);
  renderScopePicker(ctx);
  openSheet(ui.scopePicker);
  // 打开就落在搜索框：列表可能很长，默认焦点在关闭按钮上还得先 Tab 一圈。
  ui.scopePickerSearch?.focus();
}

function renderScopePicker(ctx) {
  const { ui, scopePicker } = ctx;
  const spec = scopePickerSpec(ctx, scopePicker.kind);
  if (!spec || !ui.scopePickerList) return;
  const query = String(ui.scopePickerSearch?.value || '')
    .trim()
    .toLowerCase();
  ui.scopePickerList.replaceChildren();
  const items = spec
    .items()
    .filter(
      (item) => !query || item.label.toLowerCase().includes(query) || item.id.toLowerCase().includes(query),
    );
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'scope-picker-empty';
    li.textContent = t('没有匹配的项。');
    ui.scopePickerList.append(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const on = scopePicker.selected.has(item.id);
    label.className = `scope-picker-item${on ? ' is-on' : ''}`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = on;
    // 「允许全部」时单项不可勾：* 与具体名单是互斥语义，不能同时保存。
    box.disabled = scopePicker.wildcard;
    box.addEventListener('change', () => {
      if (box.checked) scopePicker.selected.add(item.id);
      else scopePicker.selected.delete(item.id);
      label.classList.toggle('is-on', box.checked);
    });
    const name = document.createElement('span');
    name.className = 'scope-picker-name';
    name.textContent = item.label;
    const note = document.createElement('small');
    note.textContent = item.note || item.id;
    label.append(box, name, note);
    li.append(label);
    ui.scopePickerList.append(li);
  }
}

function closeScopePicker(ctx) {
  const { ui } = ctx;
  if (!ui.scopePicker) return;
  if (typeof ui.scopePicker.close === 'function') ui.scopePicker.close();
  else ui.scopePicker.removeAttribute('open');
}

function applyScopePicker(ctx) {
  const { scopePicker } = ctx;
  const spec = scopePickerSpec(ctx, scopePicker.kind);
  if (!spec) return;
  const input = spec.input();
  if (input) {
    input.value = scopePicker.wildcard ? '*' : [...scopePicker.selected].join(',');
  }
  closeScopePicker(ctx);
}

function editMcpClient(ctx, client) {
  const { state, ui } = ctx;
  state.mcpClientDraft = client;
  ui.mcpClientId.value = client.id;
  // id 是权限记录的键：改名等于换一个人，必须新建。
  ui.mcpClientId.disabled = true;
  ui.mcpClientName.value = client.name || '';
  ui.mcpClientHarnesses.value = scopeInputText(client.allow?.harnesses);
  ui.mcpClientProjects.value = scopeInputText(client.allow?.projects);
  ui.mcpClientModes.value = scopeInputText(client.allow?.modes);
  // 工作区根与配额也要能看见、能改：它们同样是权限的一部分，不能只靠 CLI。
  const roots = client.allow?.workspaceRoots;
  ui.mcpClientWorkspaceRoots.value = Array.isArray(roots) ? roots.join('\n') : '';
  ui.mcpClientMaxActive.value = Number.isFinite(Number(client.limits?.maxActiveRuns))
    ? String(client.limits.maxActiveRuns)
    : '';
  ui.mcpClientMaxPerMinute.value = Number.isFinite(Number(client.limits?.maxDispatchesPerMinute))
    ? String(client.limits.maxDispatchesPerMinute)
    : '';
  ui.mcpClientRead.checked = client.actions?.read === true;
  ui.mcpClientDispatch.checked = client.actions?.dispatch === true;
  ui.mcpClientCancel.checked = client.actions?.cancel === true;
  ui.mcpClientBudget.checked = client.actions?.budget === true;
  ui.mcpClientWorkflowRead.checked = client.workflows?.read === true;
  ui.mcpClientWorkflowRun.checked = client.workflows?.run === true;
  const workflowIds = client.workflows?.allowedIds;
  ui.mcpClientWorkflowIds.value = Array.isArray(workflowIds) ? workflowIds.join(',') : '';
  ui.mcpClientWorkflowProjects.value = scopeInputText(client.workflows?.projects);
  ui.mcpClientWorkflowConfirm.checked = client.workflows?.requireConfirm === true;
  ui.mcpClientConfirm.checked = client.requireConfirm === true;
  ui.mcpClientHint.textContent = t('正在编辑 {id}；改 id 请新建一个。', { id: client.id });
}

/** 配额输入：空 = 不写这一项（用服务端默认），0 = 不限。 */
function quotaInput(input) {
  const text = String(input?.value ?? '').trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function mcpLimitsText(limits) {
  const active = limits?.maxActiveRuns;
  const perMinute = limits?.maxDispatchesPerMinute;
  const show = (value) => (Number.isFinite(Number(value)) ? String(value) : t('默认'));
  return t('活跃 {n} / 每分钟 {m}', { n: show(active), m: show(perMinute) });
}

function enabledMcpActions(actions) {
  return Object.entries(actions || {})
    .filter(([, on]) => on === true)
    .map(([name]) => name);
}

function builtinMcpRow(builtin) {
  const row = document.createElement('li');
  // default 是内置身份：这里用服务端返回的真实权限表渲染，而不是一句固定的
  // 文案——用户要能看见它到底能做什么、配额多少。
  const actions = builtin?.actions || {};
  // 按真实动作集说话：内置身份现在是只读，不能再写成「全权限」。
  const readOnly =
    !actions.dispatch &&
    !actions.cancel &&
    !actions.budget &&
    builtin?.workflows?.read !== true &&
    builtin?.workflows?.run !== true;
  row.className = readOnly ? 'share-empty' : 'share-empty is-warning';
  if (!builtin) {
    row.textContent = t('default（内置，只读）：只能读列表与状态；要跑任务请建具名客户端。');
    return row;
  }
  const names = enabledMcpActions(actions);
  const scope = {
    h: scopeLabel(builtin.allow?.harnesses),
    p: scopeLabel(builtin.allow?.projects),
    m: scopeLabel(builtin.allow?.modes),
    quota: mcpLimitsText(builtin.limits),
    confirm: builtin.requireConfirm ? t('已开启') : t('未开启'),
  };
  row.textContent = readOnly
    ? t(
        'default（内置，只读）：Harness {h} · 项目 {p} · 模式 {m} · 配额 {quota} · 高风险确认{confirm}。要跑任务请建具名客户端。',
        scope,
      )
    : t(
        'default（内置，可派发）：Harness {h} · 项目 {p} · 模式 {m} · 动作 {a} · 配额 {quota} · 高风险确认{confirm}',
        { ...scope, a: names.length ? names.join(' / ') : t('无') },
      );
  return row;
}

function mcpClientDetailText(client) {
  const actions = enabledMcpActions(client.actions);
  const roots = client.allow?.workspaceRoots;
  const workflowLabels = [];
  if (client.workflows?.read === true) workflowLabels.push(t('工作流读取'));
  if (client.workflows?.run === true) workflowLabels.push(t('工作流运行'));
  const workflowIds = Array.isArray(client.workflows?.allowedIds) ? client.workflows.allowedIds : [];
  const workflowText = workflowLabels.length
    ? `${workflowLabels.join(' / ')}${workflowIds.length ? ` · ${workflowIds.length}` : ''}`
    : t('无');
  const parts = [
    `${t('Harness')}: ${scopeLabel(client.allow?.harnesses)}`,
    `${t('允许的项目')}: ${scopeLabel(client.allow?.projects)}`,
    `${t('协作模式')}: ${scopeLabel(client.allow?.modes)}`,
    `${t('工作区根')}: ${Array.isArray(roots) && roots.length ? roots.join('、') : t('跟随全局')}`,
    `${t('动作')}: ${actions.length ? actions.join(' / ') : t('无')}`,
    `${t('工作流权限')}: ${workflowText}`,
    `${t('配额')}: ${mcpLimitsText(client.limits)}`,
  ];
  if (client.requireConfirm) parts.push(t('需要 confirm: true'));
  if (client.workflows?.requireConfirm === true) parts.push(t('工作流运行需要 confirm: true'));
  return parts.join(' · ');
}

function mcpClientRow(ctx, client) {
  const li = document.createElement('li');
  const main = document.createElement('div');
  main.className = 'share-main';
  const title = document.createElement('strong');
  title.textContent = client.name && client.name !== client.id ? `${client.name}（${client.id}）` : client.id;
  const detail = document.createElement('span');
  detail.className = 'share-paths';
  detail.textContent = mcpClientDetailText(client);
  main.append(title, detail);

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'btn btn-quiet btn-sm';
  edit.textContent = t('编辑');
  edit.addEventListener('click', () => editMcpClient(ctx, client));

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn btn-quiet btn-sm';
  remove.textContent = t('删除');
  remove.addEventListener('click', () => deleteMcpClient(ctx, client, remove));

  const ops = document.createElement('div');
  ops.append(edit, remove);
  li.append(main, ops);
  return li;
}

function renderMcpClients(ctx, data) {
  const { ui } = ctx;
  if (!ui.mcpClientList) return;
  const rows = [builtinMcpRow(data?.default)];
  for (const client of data?.clients || []) rows.push(mcpClientRow(ctx, client));
  ui.mcpClientList.replaceChildren(...rows);
}

async function loadMcpClients(ctx) {
  const { request, state, ui, errorText } = ctx;
  if (!ui.mcpClientList) return;
  const seq = (ctx.mcpSeq = (ctx.mcpSeq || 0) + 1);
  try {
    const data = await request('/api/mcp-clients');
    // 旧列表晚到不许覆盖新结果（重开设置 / 刚保存 / 刚删除）（R2-09）。
    if (seq !== ctx.mcpSeq || !ui.settingsDialog?.open) return;
    state.mcpClients = data;
    renderMcpClients(ctx, data);
  } catch (error) {
    if (seq !== ctx.mcpSeq || !ui.settingsDialog?.open) return;
    ui.mcpClientHint.textContent = errorText(error);
  }
}

function scopeInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  if (text === '*') return '*';
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function workflowIdsInput(raw) {
  return String(raw || '')
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * workflows.projects 的三种语义：null=沿用 allow.projects，'*'=全部（仍受
 * allow.projects 约束），数组=收窄后的项目名单。编辑时若输入框未改动，原样
 * 保留草稿里的值（包括空数组「仅无项目」），避免保存时被悄悄放宽。
 */
function workflowProjectsInput(raw, draft) {
  const original = scopeInputText(draft?.workflows?.projects);
  const text = String(raw || '').trim();
  if (text === original && draft && Object.hasOwn(draft.workflows || {}, 'projects')) {
    return draft.workflows.projects;
  }
  if (!text) return null;
  if (text === '*') return '*';
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

async function saveMcpClient(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  const id = ui.mcpClientId.value.trim().toLowerCase();
  if (!id) {
    ui.mcpClientHint.textContent = t('先填客户端 id。');
    return;
  }
  const roots = String(ui.mcpClientWorkspaceRoots.value || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  // 留空 = 不写这一项（服务端默认），0 = 不限；两者语义不同，不能都当 0。
  const limits = {};
  const maxActive = quotaInput(ui.mcpClientMaxActive);
  const maxPerMinute = quotaInput(ui.mcpClientMaxPerMinute);
  if (maxActive !== undefined) limits.maxActiveRuns = maxActive;
  if (maxPerMinute !== undefined) limits.maxDispatchesPerMinute = maxPerMinute;
  const payload = {
    id,
    name: ui.mcpClientName.value.trim(),
    allow: {
      harnesses: scopeInput(ui.mcpClientHarnesses.value),
      projects: scopeInput(ui.mcpClientProjects.value),
      modes: scopeInput(ui.mcpClientModes.value),
      workspaceRoots: roots,
    },
    actions: {
      read: ui.mcpClientRead.checked,
      dispatch: ui.mcpClientDispatch.checked,
      cancel: ui.mcpClientCancel.checked,
      budget: ui.mcpClientBudget.checked,
    },
    workflows: {
      read: ui.mcpClientWorkflowRead.checked,
      run: ui.mcpClientWorkflowRun.checked,
      allowedIds: workflowIdsInput(ui.mcpClientWorkflowIds.value),
      projects: workflowProjectsInput(ui.mcpClientWorkflowProjects.value, state.mcpClientDraft),
      requireConfirm: ui.mcpClientWorkflowConfirm.checked,
    },
    limits,
    requireConfirm: ui.mcpClientConfirm.checked,
  };
  ui.mcpClientSave.disabled = true;
  ui.mcpClientHint.textContent = '';
  try {
    await request('/api/mcp-clients', { method: 'POST', body: payload });
    notify(t('客户端已保存'));
    resetMcpClientForm(ctx);
    await loadMcpClients(ctx);
  } catch (error) {
    ui.mcpClientHint.textContent = errorText(error);
  } finally {
    ui.mcpClientSave.disabled = false;
  }
}

async function deleteMcpClient(ctx, client, button = null) {
  const { request, state, ui, notify, errorText } = ctx;
  const ok = await askConfirm({
    title: t('删除 MCP 客户端'),
    message: t('删除客户端 {id}？', { id: client.id }),
    detail: t('该客户端的 MCP 连接会立即失去权限；已经发生的调用记录不受影响。'),
    confirmLabel: t('删除客户端'),
    danger: true,
  });
  if (!ok) return;
  // 在途保护（R2-31）：DELETE 没回来前同一行不再发第二次请求。
  await runOnceWithBusy(ctx, 'mcpDeleting', button, async () => {
    try {
      await request(`/api/mcp-clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' });
      notify(t('已删除客户端'));
      if (state.mcpClientDraft?.id === client.id) resetMcpClientForm(ctx);
      await loadMcpClients(ctx);
    } catch (error) {
      ui.mcpClientHint.textContent = errorText(error);
    }
  });
}

/* ── 安全与资源边界 / 推荐基线（P2-6 批次 3） ─────────────── */

// eslint-disable-next-line complexity -- 边界项是固定表格映射，逐项三元比抽象工厂更直观。
function boundaryItems(settings) {
  const sandbox = settings?.sandbox || { mode: 'off', allowNetwork: true };
  const mode = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  const limits = settings?.resourceLimits || { memoryMb: 0, tasks: 0, cpuPercent: 0 };
  const budget = settings?.budget || { policy: 'stop', limits: {} };
  const budgetLimits = budget.limits || {};
  const budgetOn = Object.values(budgetLimits).some((value) => Number(value) > 0);
  const limitsOn = ['memoryMb', 'tasks', 'cpuPercent'].some((key) => Number(limits[key]) > 0);
  return [
    {
      key: 'sandbox',
      label: t('沙箱隔离'),
      ok: mode !== 'off',
      value:
        mode === 'off' ? t('关闭（不隔离）') : mode === 'required' ? t('强制使用沙箱') : t('优先使用沙箱'),
    },
    {
      key: 'sandboxNetwork',
      label: t('沙箱网络'),
      ok: true,
      value:
        mode === 'off'
          ? t('未隔离（网络不受限）')
          : sandbox.allowNetwork === false
            ? t('禁止联网')
            : t('允许联网'),
    },
    {
      key: 'resourceLimits',
      label: t('资源上限'),
      ok: limitsOn,
      value: limitsOn
        ? t('内存 {memory} MB · 进程 {tasks} · CPU {cpu}%', {
            memory: Number(limits.memoryMb) || 0,
            tasks: Number(limits.tasks) || 0,
            cpu: Number(limits.cpuPercent) || 0,
          })
        : t('未启用（0 = 不限）'),
    },
    {
      key: 'budget',
      label: t('运行预算'),
      ok: budgetOn,
      value: budgetOn
        ? t('策略 {policy} · 已设置上限', { policy: budget.policy || 'stop' })
        : t('策略 {policy} · 未设置上限', { policy: budget.policy || 'stop' }),
    },
    {
      key: 'history',
      label: t('历史保留'),
      ok: true,
      value: t('侧栏显示 {shown} 条 · 磁盘保留 {kept} 条', {
        shown: Number(settings?.historyLimit) || 0,
        kept: Number(settings?.historyRetentionRuns) || 0,
      }),
    },
    {
      key: 'fullAccess',
      label: t('完全访问开关'),
      ok: settings?.allowFullAccess !== true,
      value: settings?.allowFullAccess === true ? t('已允许为单次任务申请（高风险）') : t('未开启'),
    },
    {
      key: 'autoResume',
      label: t('崩溃后自动恢复'),
      ok: true,
      value: settings?.autoResume === true ? t('已开启') : t('关闭'),
    },
  ];
}

function renderBoundaryStatus(ctx) {
  const { state, ui } = ctx;
  if (!ui.boundaryStatus) return;
  ui.boundaryStatus.setAttribute('data-boundary-status', 'list');
  const settings = state.settings || {};
  const frag = document.createDocumentFragment();
  for (const item of boundaryItems(settings)) {
    const li = document.createElement('li');
    li.className = `boundary-item ${item.ok ? 'is-ok' : 'is-warn'}`;
    li.dataset.boundary = item.key;
    const label = document.createElement('span');
    label.className = 'boundary-label';
    label.textContent = `${item.label}：`;
    const value = document.createElement('span');
    value.className = 'boundary-value';
    value.textContent = item.value;
    li.append(label, value);
    frag.append(li);
  }
  ui.boundaryStatus.replaceChildren(frag);
  const baseline = settings.safetyBaseline || {};
  if (ui.baselineRestore) ui.baselineRestore.hidden = baseline.active !== true;
  if (ui.baselineNote) {
    ui.baselineNote.textContent =
      baseline.active === true
        ? t('已启用推荐安全基线（{at}），可随时恢复启用前设置。', {
            at: String(baseline.appliedAt || '')
              .replace('T', ' ')
              .slice(0, 19),
          })
        : t('推荐安全基线：沙箱优先 + 运行预算上限 + 关闭高风险开关；不会删除现有数据。');
  }
}

function fillEventsSettings(ui, settings) {
  if (ui.setEventsPersist) ui.setEventsPersist.checked = settings.events?.persist === 'on';
  if (ui.setEventsMaxCount) {
    const count = Number(settings.events?.maxEventsPerRun);
    ui.setEventsMaxCount.value = String(
      count === 5000 || !Number.isFinite(count) ? 5000 : Math.min(20000, Math.max(200, Math.round(count))),
    );
  }
  if (ui.setEventsMaxBytes) {
    const bytes = Number(settings.events?.maxBytesPerRun);
    const mb = Number.isFinite(bytes) && bytes > 0 ? bytes / (1024 * 1024) : 2;
    ui.setEventsMaxBytes.value = String(Math.round(Math.min(8, Math.max(0.25, mb)) * 100) / 100);
  }
}

function syncExplorationCustomField(ui) {
  if (!ui.setScoreExploreCustomField) return;
  ui.setScoreExploreCustomField.hidden = ui.setScoreExplorePreset?.value !== 'custom';
}

function explorationRateFromSettings(settings) {
  const rate = Number(settings?.empiricalScoring?.explorationRate);
  return Number.isFinite(rate) && rate >= 0 && rate <= 0.5 ? rate : 0;
}

function explorationRateFromForm(ui) {
  const preset = ui.setScoreExplorePreset?.value || '0';
  if (preset === 'custom') {
    const pct = Number(String(ui.setScoreExploreCustom?.value ?? '').trim());
    if (!Number.isFinite(pct) || pct <= 0) return 0;
    // 百分比 → 0..0.5 概率，保留 4 位小数；上限 50% 与服务端一致。
    return Math.round(Math.min(50, pct) * 100) / 10000;
  }
  const rate = Number(preset);
  return Number.isFinite(rate) && rate >= 0 && rate <= 0.5 ? rate : 0;
}

function fillScoringSettings(ui, settings) {
  if (ui.setScoreAssign) {
    ui.setScoreAssign.value = settings?.empiricalScoring?.assignInfluence === 'off' ? 'off' : 'assist';
  }
  if (ui.setScoreExplorePreset) {
    const rate = explorationRateFromSettings(settings);
    const preset = rate === 0 ? '0' : rate === 0.05 ? '0.05' : rate === 0.1 ? '0.1' : 'custom';
    ui.setScoreExplorePreset.value = preset;
    if (ui.setScoreExploreCustom) {
      ui.setScoreExploreCustom.value = preset === 'custom' ? String(Math.round(rate * 10000) / 100) : '';
    }
    syncExplorationCustomField(ui);
  }
}

function syncSettingsControls(ctx) {
  const { state, ui, clampInt } = ctx;
  const settings = state.settings || {};
  fillScoringSettings(ui, settings);
  ui.setAllowFullAccess.checked = settings.allowFullAccess === true;
  ui.setAutoResume.checked = settings.autoResume === true;
  if (ui.setDecisionGate) ui.setDecisionGate.checked = settings.decisionGate?.enabled === true;
  if (ui.setDecisionTimeout) {
    const timeoutMs = Number(settings.decisionGate?.timeoutMs);
    const minutes =
      settings.decisionGate?.timeoutMs === 0
        ? 0
        : (Number.isFinite(timeoutMs) ? timeoutMs : 1_800_000) / 60_000;
    ui.setDecisionTimeout.value = String(Math.round(minutes));
  }
  if (ui.setDecisionTimeoutAction) {
    ui.setDecisionTimeoutAction.value =
      settings.decisionGate?.onTimeout === 'complete' ? 'complete' : 'cancel';
  }
  fillEventsSettings(ui, settings);
  if (ui.setAutoCheckUpdates) ui.setAutoCheckUpdates.checked = settings.autoCheckUpdates !== false;
  if (ui.setStepOutputLimit) {
    ui.setStepOutputLimit.value = String(
      clampInt(Math.round(Number(settings.stepOutputLimitChars || 2_000_000) / 1000), 100, 2000, 2000),
    );
  }
  const sandbox = settings.sandbox || {};
  ui.setSandboxMode.value = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  ui.setSandboxNetwork.checked = sandbox.allowNetwork !== false;
  if (ui.setWorkspaceIsolation) {
    ui.setWorkspaceIsolation.value = settings.workspaceIsolation === 'task' ? 'task' : 'shared';
  }
  renderSandboxCapability(ctx);
  const limits = settings.budget?.limits || {};
  const fill = (input, value, scale = 1) => {
    if (!input) return;
    input.value = Number.isFinite(Number(value)) && value != null ? String(Number(value) / scale) : '';
  };
  fill(ui.setBudgetDuration, limits.maxDurationMs, 1000);
  fill(ui.setBudgetRounds, limits.maxRounds);
  fill(ui.setBudgetAgents, limits.maxAgents);
  fill(ui.setBudgetOutput, limits.maxOutputChars, 1000);
  fill(ui.setBudgetConcurrent, limits.maxConcurrent);
  fill(ui.setBudgetTokens, limits.maxTokens);
  fill(ui.setBudgetCost, limits.maxCostUsd);
  if (ui.setBudgetPolicy) {
    ui.setBudgetPolicy.value = ['stop', 'ask', 'degrade'].includes(settings.budget?.policy)
      ? settings.budget.policy
      : 'stop';
  }
  if (ui.setHistory) ui.setHistory.value = String(clampInt(settings.historyLimit, 4, 40, 12));
  renderBoundaryStatus(ctx);
}

// eslint-disable-next-line complexity -- 一键启用/恢复的分支（无变更/英文限制说明）集中处理并显式反馈。
async function runBaselineAction(ctx, action) {
  const { request, state, ui, notify, errorText } = ctx;
  const button = action === 'apply' ? ui.baselineApply : ui.baselineRestore;
  if (button?.disabled) return;
  if (button) button.disabled = true;
  if (ui.baselineNote) ui.baselineNote.textContent = t('正在更新安全基线…');
  try {
    const data = await request('/api/settings/safety-baseline', {
      method: 'POST',
      body: { action },
    });
    if (data?.changed === false) {
      if (ui.baselineNote) ui.baselineNote.textContent = t('当前没有可恢复的基线设置。');
      notify(t('当前没有可恢复的基线设置。'), 'error');
      return;
    }
    if (data?.settings) state.settings = data.settings;
    syncSettingsControls(ctx);
    if (ui.baselineNote) {
      const source =
        state.settings?.locale === 'en' ? data?.limitationsEn || data?.limitations : data?.limitations;
      const lines = Array.isArray(source) ? source : [];
      ui.baselineNote.textContent = lines.length
        ? lines.join(' ')
        : action === 'apply'
          ? t('已启用推荐安全基线')
          : t('已恢复启用前设置');
    }
    notify(action === 'apply' ? t('已启用推荐安全基线') : t('已恢复启用前设置'), 'ok');
  } catch (error) {
    if (error?.code !== 'unauthorized') {
      if (ui.baselineNote) ui.baselineNote.textContent = errorText(error);
      notify(errorText(error), 'error');
    }
  } finally {
    if (button) button.disabled = false;
  }
}

/* ── 设置 ───────────────────────────────────────────────── */

function fillPlannerHarnessSelect(ctx, wanted) {
  const { ui, state } = ctx;
  if (!ui.setPlannerHarness) return;
  const list = (Array.isArray(state.harnesses) ? state.harnesses : []).filter(
    (item) => item && item.id && item.detected !== false && item.enabled !== false,
  );
  const options = [new Option(t('自动选择（推荐）'), '')];
  for (const item of list) {
    options.push(new Option(harnessDisplayName(item.id, list), item.id));
  }
  if (wanted && !options.some((opt) => opt.value === wanted)) {
    options.push(new Option(harnessDisplayName(wanted, list), wanted));
  }
  ui.setPlannerHarness.replaceChildren(...options);
  ui.setPlannerHarness.value = wanted || '';
}

function plannerApiForm(ctx) {
  const { ui, state } = ctx;
  const existingApi = state.settings?.planner?.llm?.api || {};
  return {
    provider: ['deepseek', 'openai', 'custom'].includes(ui.setPlannerApiProvider?.value)
      ? ui.setPlannerApiProvider.value
      : 'deepseek',
    baseUrl: String(ui.setPlannerApiBase?.value || '').trim(),
    model: String(ui.setPlannerApiModel?.value || '').trim(),
    timeoutMs: Number(existingApi.timeoutMs) > 0 ? Number(existingApi.timeoutMs) : 30_000,
  };
}

function setPlannerNote(ctx, text, tone = '') {
  const { ui } = ctx;
  if (!ui.setPlannerNote) return;
  ui.setPlannerNote.textContent = text || '';
  ui.setPlannerNote.classList.toggle('is-error', tone === 'error');
  ui.setPlannerNote.classList.toggle('is-ok', tone === 'ok');
}

function syncPlannerKeyUi(ctx) {
  const { ui, state } = ctx;
  const hasKey = state.secrets?.ICOLINK_PLANNER_API_KEY === true;
  if (ui.setPlannerKeyStatus) {
    ui.setPlannerKeyStatus.textContent = hasKey ? t('已配置（保存后不再显示，可随时清除）') : t('未配置');
    ui.setPlannerKeyStatus.dataset.configured = hasKey ? '1' : '0';
  }
  if (ui.setPlannerApiKey) {
    ui.setPlannerApiKey.placeholder = hasKey ? t('已配置，留空不修改') : t('输入 API Key（保存后不再显示）');
  }
  if (ui.plannerClearKeyBtn) {
    ui.plannerClearKeyBtn.hidden = !hasKey;
    if (!hasKey) resetPlannerClearArm(ctx);
  }
}

function resetPlannerClearArm(ctx) {
  const { ui } = ctx;
  if (!ui.plannerClearKeyBtn) return;
  delete ui.plannerClearKeyBtn.dataset.armed;
  ui.plannerClearKeyBtn.textContent = t('清除已保存的 Key');
  ui.plannerClearKeyBtn.classList.remove('is-danger');
  if (ui.plannerClearKeyCancel) ui.plannerClearKeyCancel.hidden = true;
}

async function clearPlannerKey(ctx) {
  const { ui, request, state, errorText } = ctx;
  if (ui.plannerClearKeyBtn?.disabled) return;
  if (ui.plannerClearKeyBtn) {
    ui.plannerClearKeyBtn.disabled = true;
    ui.plannerClearKeyBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request('/api/settings', { method: 'PATCH', body: { plannerApiKey: '' } });
    if (data?.settings) state.settings = data.settings;
    if (data?.secrets && typeof data.secrets === 'object') state.secrets = data.secrets;
    if (ui.setPlannerApiKey) ui.setPlannerApiKey.value = '';
    resetPlannerClearArm(ctx);
    syncPlannerKeyUi(ctx);
    setPlannerNote(ctx, t('已清除已保存的 API Key，模型名和地址保持不变。'), 'ok');
    ctx.notify?.(t('已清除已保存的 API Key'));
  } catch (error) {
    if (error?.code !== 'unauthorized') setPlannerNote(ctx, errorText(error), 'error');
  } finally {
    if (ui.plannerClearKeyBtn) {
      ui.plannerClearKeyBtn.disabled = false;
      ui.plannerClearKeyBtn.removeAttribute('aria-busy');
    }
    resetPlannerClearArm(ctx);
  }
}

const PLANNER_API_PRESETS = {
  deepseek: { basePlaceholder: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  openai: { basePlaceholder: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' },
  custom: { basePlaceholder: '例如 https://api.example.com/v1', defaultModel: '' },
};

function syncPlannerFields(ctx) {
  const { ui } = ctx;
  if (!ui.setPlannerSource) return;
  const source = ui.setPlannerSource.value === 'api' ? 'api' : 'local';
  const provider = ['deepseek', 'openai', 'custom'].includes(ui.setPlannerApiProvider?.value)
    ? ui.setPlannerApiProvider.value
    : 'deepseek';
  const preset = PLANNER_API_PRESETS[provider];
  const advanced = ui.setPlannerAdvancedToggle?.getAttribute('aria-expanded') === 'true';
  const showAdvanced = provider === 'custom' || advanced;
  if (ui.setPlannerHarnessField) ui.setPlannerHarnessField.hidden = source !== 'local';
  if (ui.setPlannerApiFields) ui.setPlannerApiFields.hidden = source !== 'api';
  if (ui.setPlannerApiActions) ui.setPlannerApiActions.hidden = source !== 'api';
  if (ui.setPlannerApiModelField) ui.setPlannerApiModelField.hidden = !showAdvanced;
  if (ui.setPlannerApiBaseField) ui.setPlannerApiBaseField.hidden = !showAdvanced;
  if (ui.setPlannerAdvancedRow) ui.setPlannerAdvancedRow.hidden = provider === 'custom';
  if (
    source === 'api' &&
    provider !== 'custom' &&
    ui.setPlannerApiModel &&
    !String(ui.setPlannerApiModel.value || '').trim()
  ) {
    ui.setPlannerApiModel.value = preset.defaultModel;
  }
  if (ui.setPlannerApiBase) {
    ui.setPlannerApiBase.placeholder =
      provider === 'custom' ? t(preset.basePlaceholder) : preset.basePlaceholder;
  }
  if (source === 'api') syncPlannerKeyUi(ctx);
}

// eslint-disable-next-line complexity -- 打开设置时按已保存配置回填预设/自定义并决定是否展开高级
function fillPlannerSettings(ctx, settings, clampInt) {
  const { ui } = ctx;
  if (!ui.setPlannerSource) return;
  const planner = settings.planner || {};
  const llm = planner.llm || {};
  const api = llm.api || {};
  ui.setPlannerSource.value = llm.source === 'api' ? 'api' : 'local';
  if (ui.setPlannerTimeout) {
    ui.setPlannerTimeout.value = String(
      clampInt(Math.round((Number(llm.timeoutMs) || 75_000) / 1000), 1, 120, 75),
    );
  }
  fillPlannerHarnessSelect(ctx, typeof llm.harnessId === 'string' ? llm.harnessId : '');
  if (ui.setPlannerApiProvider) {
    ui.setPlannerApiProvider.value = ['deepseek', 'openai', 'custom'].includes(api.provider)
      ? api.provider
      : 'deepseek';
  }
  if (ui.setPlannerApiBase) ui.setPlannerApiBase.value = api.baseUrl || '';
  if (ui.setPlannerApiModel) ui.setPlannerApiModel.value = api.model || '';
  if (ui.setPlannerApiKey) ui.setPlannerApiKey.value = '';
  const savedProvider = ['deepseek', 'openai', 'custom'].includes(api.provider) ? api.provider : 'deepseek';
  const presetDefault = (PLANNER_API_PRESETS[savedProvider]?.basePlaceholder || '').replace(/\/+$/, '');
  const savedBase = String(api.baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const savedModel = String(api.model || '').trim();
  const customized =
    savedProvider !== 'custom' &&
    ((savedBase && savedBase !== presetDefault) ||
      (savedModel && savedModel !== PLANNER_API_PRESETS[savedProvider].defaultModel));
  if (ui.setPlannerAdvancedToggle) {
    ui.setPlannerAdvancedToggle.setAttribute('aria-expanded', customized ? 'true' : 'false');
  }
  syncPlannerKeyUi(ctx);
  resetPlannerClearArm(ctx);
  if (ui.setSimpleAutoRun) ui.setSimpleAutoRun.checked = settings.simpleAutoRun !== false;
  setPlannerNote(ctx, '');
  syncPlannerFields(ctx);
}

function plannerPayloadFromForm(ctx, settings, clampInt) {
  const { ui } = ctx;
  const existing = settings?.planner && typeof settings.planner === 'object' ? settings.planner : {};
  const existingLlm =
    existing.llm && typeof existing.llm === 'object' && !Array.isArray(existing.llm) ? existing.llm : {};
  const source = ui.setPlannerSource?.value === 'api' ? 'api' : 'local';
  const api = plannerApiForm(ctx);
  const formApiTimeout = Number(existingLlm.api?.timeoutMs) || api.timeoutMs;
  const plannerTimeoutMs = clampInt(ui.setPlannerTimeout?.value, 1, 120, 75) * 1000;
  const payload = {
    ...existing,
    llm: {
      ...existingLlm,
      enabled: 'auto',
      source,
      harnessId:
        source === 'local'
          ? String(ui.setPlannerHarness?.value || '')
          : typeof existingLlm.harnessId === 'string'
            ? existingLlm.harnessId
            : '',
      timeoutMs: plannerTimeoutMs,
      totalTimeoutMs: plannerTimeoutMs,
      api:
        source === 'api'
          ? {
              provider: api.provider,
              baseUrl: api.baseUrl,
              model: api.model,
              timeoutMs: Math.max(3000, Math.min(120_000, Number(formApiTimeout) || 30_000)),
            }
          : existingLlm.api && typeof existingLlm.api === 'object'
            ? { ...existingLlm.api }
            : { provider: 'deepseek', baseUrl: '', model: '', timeoutMs: 30_000 },
    },
    classifier:
      existing.classifier && typeof existing.classifier === 'object'
        ? { ...existing.classifier }
        : { enabled: true, timeoutMs: 10_000 },
  };
  const key = String(ui.setPlannerApiKey?.value || '').trim();
  if (key) payload.llm.apiKey = key;
  return payload;
}

async function testPlannerFromSettings(ctx) {
  const { ui, request, errorText } = ctx;
  if (!ui.plannerTestBtn || ui.plannerTestBtn.disabled) return;
  const api = plannerApiForm(ctx);
  const key = String(ui.setPlannerApiKey?.value || '').trim();
  if (!api.model) {
    setPlannerNote(ctx, t('请先填写模型名。'), 'error');
    ui.setPlannerApiModel?.focus();
    return;
  }
  if (api.provider === 'custom' && !api.baseUrl) {
    setPlannerNote(ctx, t('自定义 API 需要填写 Base URL。'), 'error');
    ui.setPlannerApiBase?.focus();
    return;
  }
  ui.plannerTestBtn.disabled = true;
  ui.plannerTestBtn.setAttribute('aria-busy', 'true');
  setPlannerNote(ctx, t('正在测试连接…'));
  try {
    const data = await request('/api/planner/test', {
      method: 'POST',
      body: {
        ...api,
        ...(key ? { apiKey: key } : {}),
        timeoutMs: 20_000,
      },
      timeout: 30_000,
    });
    if (data?.ok === true) {
      setPlannerNote(ctx, t('连接成功（{ms} 毫秒）', { ms: Number(data.durationMs) || 0 }), 'ok');
    } else {
      setPlannerNote(ctx, t(String(data?.message || '连接失败')), 'error');
    }
  } catch (error) {
    if (error?.code !== 'unauthorized') setPlannerNote(ctx, errorText(error), 'error');
  } finally {
    ui.plannerTestBtn.disabled = false;
    ui.plannerTestBtn.removeAttribute('aria-busy');
  }
}

// eslint-disable-next-line complexity -- 打开设置时逐项回填既有控件，线性分支集中在此
function openSettings(ctx) {
  const { state, ui, prefs, clampInt } = ctx;
  const settings = state.settings || {};
  fillPlannerSettings(ctx, settings, clampInt);
  fillScoringSettings(ui, settings);
  const version = state.app?.version || '';
  const label = version ? `v${version}` : '';
  ui.settingsVersion.textContent = label || '—';
  ui.settingsVersion.hidden = !label;
  ui.aboutVersion.textContent = label || t('未知版本');
  ui.setLocale.value = settings.locale === 'en' ? 'en' : 'zh';
  if (ui.setTheme) ui.setTheme.value = ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
  ui.setHistory.value = String(clampInt(settings.historyLimit, 4, 40, 12));
  // 保留策略（P-301）：默认 40，上限 500 —— 与 store 里的区间保持一致。
  ui.setRetention.value = String(clampInt(settings.historyRetentionRuns, 4, 500, 40));
  // 0 是合法值（永久保留），不能被 clampInt 的 min=0 之外的兜底吞掉。
  ui.setArtifactDays.value = String(clampInt(settings.artifactRetentionDays, 0, 3650, 30));
  ui.setSynth.checked = settings.synthesizeByDefault !== false;
  ui.setConcurrent.value = String(settings.maxConcurrent || 6);
  ui.setHarnessConcurrent.value = String(clampInt(settings.defaultHarnessConcurrency, 1, 8, 1));
  ui.setTimeout.value = String(Math.round(Number(settings.defaultTimeoutMs || 300_000) / 1000));
  // 完全访问的能力开关。它本身不授权任何一次运行：打开之后输入区才会
  // 出现「本次完全访问」，每一次还要单独勾选并确认。
  ui.setAllowFullAccess.checked = settings.allowFullAccess === true;
  // 崩溃后自动恢复（A-406）。只认严格的 true：这是「启动时自己起 CLI 进程」
  // 的授权，界面上呈现为一个普通勾选框，但落盘值不能靠 Truthy 推断。
  ui.setAutoResume.checked = settings.autoResume === true;
  if (ui.setDecisionGate) ui.setDecisionGate.checked = settings.decisionGate?.enabled === true;
  if (ui.setDecisionTimeout) {
    const timeoutMs = Number(settings.decisionGate?.timeoutMs);
    const minutes =
      settings.decisionGate?.timeoutMs === 0
        ? 0
        : (Number.isFinite(timeoutMs) ? timeoutMs : 1_800_000) / 60_000;
    ui.setDecisionTimeout.value = String(Math.round(minutes));
  }
  if (ui.setDecisionTimeoutAction) {
    ui.setDecisionTimeoutAction.value =
      settings.decisionGate?.onTimeout === 'complete' ? 'complete' : 'cancel';
  }
  fillEventsSettings(ui, settings);
  if (ui.setAutoCheckUpdates) ui.setAutoCheckUpdates.checked = settings.autoCheckUpdates !== false;
  if (ui.setStepOutputLimit) {
    ui.setStepOutputLimit.value = String(
      clampInt(Math.round(Number(settings.stepOutputLimitChars || 2_000_000) / 1000), 100, 2000, 2000),
    );
  }
  if (ui.diagnosticsNote) {
    ui.diagnosticsNote.textContent = '';
    ui.diagnosticsNote.classList.remove('is-error', 'is-ok');
  }
  // 沙箱（A-407）：模式只认三个值；联网只认严格 false 才是「禁止」。
  const sandbox = settings.sandbox || {};
  ui.setSandboxMode.value = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  ui.setSandboxNetwork.checked = sandbox.allowNetwork !== false;
  if (ui.setWorkspaceIsolation) {
    ui.setWorkspaceIsolation.value = settings.workspaceIsolation === 'task' ? 'task' : 'shared';
  }
  renderSandboxCapability(ctx);
  renderBoundaryStatus(ctx);
  // MCP 客户端：每次打开都重新拉一次，避免显示上一次会话的旧权限。
  resetMcpClientForm(ctx);
  loadMcpClients(ctx);
  // 预算：留空表示「不限」，不要填一个 0——0 会被读成「一开头就超」。
  const limits = settings.budget?.limits || {};
  const fill = (input, value, scale = 1) => {
    input.value = Number.isFinite(Number(value)) && value != null ? String(Number(value) / scale) : '';
  };
  // 用秒而不是分钟：10–29 秒的上限按分钟取整会变成 0，保存时又被当作「不限」，
  // 一个用户设过的限制就这么静默消失了。
  fill(ui.setBudgetDuration, limits.maxDurationMs, 1000);
  fill(ui.setBudgetRounds, limits.maxRounds);
  fill(ui.setBudgetAgents, limits.maxAgents);
  fill(ui.setBudgetOutput, limits.maxOutputChars, 1000);
  fill(ui.setBudgetConcurrent, limits.maxConcurrent);
  fill(ui.setBudgetTokens, limits.maxTokens);
  fill(ui.setBudgetCost, limits.maxCostUsd);
  ui.setBudgetPolicy.value = ['stop', 'ask', 'degrade'].includes(settings.budget?.policy)
    ? settings.budget.policy
    : 'stop';
  const legacy = Array.isArray(settings.legacyEnvPassthrough) ? settings.legacyEnvPassthrough : [];
  ui.legacyEnvRow.hidden = legacy.length === 0;
  ui.legacyEnvNote.textContent = legacy.length
    ? t('这些变量已不再自动下发：{names}', { names: legacy.join('、') })
    : '';
  ui.settingsNote.textContent = '';
  // 每次打开都从「未检查」开始：上次的结果可能已经过期，显示「已是最新」
  // 会让人以为刚刚查过。
  state.update = null;
  ui.applyUpdate.hidden = true;
  ui.applyUpdate.disabled = false;
  ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  ui.updateNote.textContent = '';
  ui.updateNote.classList.remove('is-error', 'is-ok');
  void refreshUpdateStatus(ctx);
  renderNetworkBehavior(ctx);
  // 每次打开都从「基础设置」开始：上次的搜索词不该继续过滤这一屏。
  if (ui.setAdvanced) ui.setAdvanced.checked = prefs.get(SETTINGS_ADVANCED_KEY, '0') === '1';
  if (ui.setSearch) ui.setSearch.value = '';
  openSheet(ui.settingsDialog);
  applySettingsFilter(ctx, '');
  resetSettingsCategory(ctx);
  ui.setLocale.focus();
}

function openPlannerSettings(ctx) {
  openSettings(ctx);
  setActiveSettingsCategory(ctx, 'settings-cat-run');
  const group = document.getElementById('settings-planner-group');
  if (!group) return;
  window.requestAnimationFrame(() => {
    const scrollBody = document.getElementById('settings-scroll');
    const groupHeight = group.getBoundingClientRect().height;
    const bodyHeight = scrollBody?.getBoundingClientRect().height || 0;
    const tallerThanView = bodyHeight > 0 && groupHeight > bodyHeight - 16;
    group.scrollIntoView?.({ block: tallerThanView ? 'start' : 'center' });
    group.classList.add('is-highlight');
    ctx.ui.setPlannerSource?.focus?.({ preventScroll: true });
    window.setTimeout(() => group.classList.remove('is-highlight'), 1600);
  });
}

/** 空输入 → null（这一项不限制）；有值 → 乘上单位换算并取整。 */
function optionalInt(raw, scale = 1) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * scale);
}

/** 小数上限（费用 USD）：空输入 → null；保留 6 位小数，不做整数取整。 */
function optionalNumber(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Number(n.toFixed(6));
}

// eslint-disable-next-line complexity -- 保存整份设置时逐项收集既有字段
async function saveSettings(ctx) {
  const {
    request,
    state,
    ui,
    prefs,
    notify,
    errorText,
    clampInt,
    applyTheme,
    renderHistory,
    refreshComposer,
    localeKey,
  } = ctx;
  if (ui.saveSettings.disabled) return;
  const next = {
    maxConcurrent: clampInt(ui.setConcurrent.value, 1, 12, 6),
    defaultHarnessConcurrency: clampInt(ui.setHarnessConcurrent.value, 1, 8, 1),
    defaultTimeoutMs: clampInt(ui.setTimeout.value, 10, 3600, 300) * 1000,
    locale: ui.setLocale.value === 'en' ? 'en' : 'zh',
    ...(ui.setTheme
      ? { theme: ['light', 'dark'].includes(ui.setTheme.value) ? ui.setTheme.value : 'system' }
      : {}),
    historyLimit: clampInt(ui.setHistory.value, 4, 40, 12),
    historyRetentionRuns: clampInt(ui.setRetention.value, 4, 500, 40),
    // 0 = 永久保留。只影响产物索引的元数据，不动工作区里的文件。
    artifactRetentionDays: clampInt(ui.setArtifactDays.value, 0, 3650, 30),
    synthesizeByDefault: ui.setSynth.checked,
    simpleAutoRun: ui.setSimpleAutoRun ? ui.setSimpleAutoRun.checked : true,
    // 评分派活开关：默认 assist（低权重辅助）；显式 off 仅展示评分。
    empiricalScoring: {
      ...(state.settings?.empiricalScoring || {}),
      assignInfluence: ui.setScoreAssign?.value === 'off' ? 'off' : 'assist',
      explorationRate: explorationRateFromForm(ui),
    },
    // 规划模型与自有 API：密钥只在用户输入新值时随请求写入，不回显。
    planner: plannerPayloadFromForm(ctx, state.settings, clampInt),
    onboarding: {
      plannerDone:
        state.settings?.onboarding?.plannerDone === true ||
        ui.setPlannerSource?.value === 'api' ||
        Boolean(ui.setPlannerHarness?.value),
    },
    // 只是「允许申请」的开关，保存它不会给任何一次运行发权限。
    allowFullAccess: ui.setAllowFullAccess.checked,
    // 启动时自动恢复可安全续跑的运行。默认关闭，只对常驻服务生效。
    autoResume: ui.setAutoResume.checked,
    // P1-6：可选的工作流决定闸门，默认关闭；默认等待 30 分钟（0=不限）。
    decisionGate: {
      enabled: Boolean(ui.setDecisionGate?.checked),
      timeoutMs: (() => {
        const raw = String(ui.setDecisionTimeout?.value ?? '').trim();
        if (!raw) return 30 * 60_000;
        const minutes = Number(raw);
        return Number.isFinite(minutes) ? Math.round(minutes * 60_000) : 30 * 60_000;
      })(),
      onTimeout: ui.setDecisionTimeoutAction?.value === 'complete' ? 'complete' : 'cancel',
    },
    // C3：事件窗口按需落盘（默认关闭）。上限服务端再夹紧到 200..20000 / 256KB..8MB。
    events: {
      persist: ui.setEventsPersist?.checked ? 'on' : 'off',
      maxEventsPerRun: clampInt(ui.setEventsMaxCount?.value, 200, 20000, 5000),
      maxBytesPerRun: (() => {
        const mb = Number(String(ui.setEventsMaxBytes?.value ?? '').trim());
        if (!Number.isFinite(mb) || mb <= 0) return 2 * 1024 * 1024;
        return Math.round(Math.min(8, Math.max(0.25, mb)) * 1024 * 1024);
      })(),
    },
    // P1-4：自动检查更新（仅提示、不自动安装）。
    autoCheckUpdates: Boolean(ui.setAutoCheckUpdates?.checked),
    // P2-5：单步输出展示上限（KB → 字符，服务端再夹 100k..2M）。
    stepOutputLimitChars: clampInt(ui.setStepOutputLimit?.value, 100, 2000, 2000) * 1000,
    // 批次 7：工作区隔离（opt-in，默认 shared；不是 OS 沙箱）。
    workspaceIsolation: ui.setWorkspaceIsolation?.value === 'task' ? 'task' : 'shared',
    // 沙箱（A-407）：required 在本机没有可用机制时会让运行拒绝启动，
    // 这是有意的「做不到就别假装隔离」。联网只认严格 false。
    sandbox: {
      mode: ['off', 'prefer', 'required'].includes(ui.setSandboxMode.value) ? ui.setSandboxMode.value : 'off',
      allowNetwork: ui.setSandboxNetwork.checked,
    },
    // 预算（O-210）。空输入 = 不设这一项，不能写成 0。
    budget: {
      policy: ['stop', 'ask', 'degrade'].includes(ui.setBudgetPolicy.value)
        ? ui.setBudgetPolicy.value
        : 'stop',
      // 预算（O-210 / P1-3 阶段 A1）。空输入 = 不设这一项，不能写成 0。
      // 保留旧配置里可能存在的自定义项，再覆盖界面暴露的全部七项。
      limits: {
        ...(state.settings?.budget?.limits || {}),
        maxDurationMs: optionalInt(ui.setBudgetDuration.value, 1000),
        maxRounds: optionalInt(ui.setBudgetRounds.value),
        maxAgents: optionalInt(ui.setBudgetAgents.value),
        maxOutputChars: optionalInt(ui.setBudgetOutput.value, 1000),
        maxConcurrent: optionalInt(ui.setBudgetConcurrent.value),
        maxTokens: optionalInt(ui.setBudgetTokens?.value),
        maxCostUsd: optionalNumber(ui.setBudgetCost?.value),
      },
    },
  };
  const previousLocale = state.settings?.locale === 'en' ? 'en' : 'zh';
  const previousDefaultSynth = state.settings?.synthesizeByDefault !== false;
  if (ui.setPlannerSource?.value === 'api') {
    const plannerApi = plannerApiForm(ctx);
    if (!plannerApi.model) {
      ui.settingsNote.textContent = t('请填写规划 API 的模型名。');
      ui.setPlannerApiModel?.focus();
      return;
    }
    if (plannerApi.provider === 'custom' && !plannerApi.baseUrl) {
      ui.settingsNote.textContent = t('自定义 API 需要填写 Base URL。');
      ui.setPlannerApiBase?.focus();
      return;
    }
  }

  ui.saveSettings.disabled = true;
  ui.settingsNote.textContent = '';
  try {
    // R2-15：切换语言会整页重载；当前视图（工作流/自动化）有未保存改动时先问三选一。
    const reloadOk = next.locale === previousLocale || (await confirmReloadDiscard(ctx.dirtyGuard?.()));
    if (!reloadOk) return;
    const data = await request('/api/settings', { method: 'PATCH', body: next });
    state.settings = data.settings;
    if (data.secrets && typeof data.secrets === 'object') state.secrets = data.secrets;
    state.historyLimit = clampInt(data.settings.historyLimit, 4, 40, 12);
    applyTheme(data.settings.theme);
    renderHistory();
    ui.settingsDialog.close();

    // 「新会话默认」改完要当场生效，否则指令台下方的勾选框会跟刚保存的值不一致。
    // 只在「默认值本身变了」时覆盖：否则顺手改个主题也会把用户手动取消的勾选又勾回去。
    // 正在跑的协作同样不动，那是这一次的选择。
    if (!state.run && data.settings.synthesizeByDefault !== previousDefaultSynth) {
      state.synthesize = data.settings.synthesizeByDefault !== false;
    }

    // 界面文案全是渲染时取的，逐块重刷容易漏；语言变了就整页重载，
    // 正在跑的协作不受影响（重载后会自动接回运行中的那一次）。
    if (data.settings.locale !== previousLocale) {
      prefs.set(localeKey, data.settings.locale);
      window.location.reload();
      return;
    }
    refreshComposer();
    // 调小保留条数会立刻删记录：把删了多少条说出来，别让用户只看到「已保存」。
    const removed = data.retention?.removed;
    if (Array.isArray(removed) && removed.length) {
      notify(t('历史保留条数调小，已删除 {count} 条旧记录', { count: removed.length }));
    }
  } catch (error) {
    if (error.code === 'unauthorized') return;
    ui.settingsNote.textContent = errorText(error);
  } finally {
    ui.saveSettings.disabled = false;
  }
}

/* ── 关于与更新 ─────────────────────────────────────────── */

async function checkUpdates(ctx) {
  const { request, state, ui, errorText } = ctx;
  if (ui.checkUpdate.disabled) return;
  ui.checkUpdate.disabled = true;
  ui.applyUpdate.hidden = true;
  setUpdateNote(ctx, t('正在检查更新…'));
  try {
    // refresh=1 绕过服务端 30 秒缓存：用户点了一次，就该真的去问一次。
    const data = await request('/api/update/check?refresh=1', { timeout: 120_000 });
    state.update = data;
    const current = data.current || state.app?.version || '';
    if (data.hasUpdate && data.latest) {
      ui.applyUpdate.hidden = false;
      ui.applyUpdate.disabled = false;
      ui.applyUpdate.textContent = t('更新到 {version}', { version: data.latest.version });
      setUpdateNote(
        ctx,
        t('发现新版本 {version}（当前 {current}）。确认后会下载并自动重启。', {
          version: data.latest.version,
          current,
        }),
        'ok',
      );
      return;
    }
    setUpdateNote(ctx, t('当前已是最新版本（{version}）。', { version: current }), 'ok');
  } catch (error) {
    if (error.code === 'unauthorized') return;
    setUpdateNote(ctx, errorText(error), 'error');
  } finally {
    ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  }
}

async function applyUpdateNow(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  if (ui.applyUpdate.hidden || ui.applyUpdate.disabled) return;
  // 这里不再弹 confirm：上一步已经明确展示「发现新版本」，
  // 用户点「更新到 vX」本身就是确认；再弹一次只是多一道无意义的点击。
  ui.applyUpdate.disabled = true;
  ui.checkUpdate.disabled = true;
  setUpdateNote(ctx, t('正在下载并应用更新，完成后会自动重启…'));
  try {
    const data = await request('/api/update/apply', { method: 'POST', body: {}, timeout: 300_000 });
    setUpdateNote(ctx, t('已更新到 {version}，正在重启…', { version: data.version || '' }), 'ok');
    notify(t('更新完成，正在重启 icolink。'), 'ok');
  } catch (error) {
    if (error.code === 'unauthorized') return;
    setUpdateNote(ctx, errorText(error), 'error');
    ui.applyUpdate.disabled = false;
    ui.checkUpdate.disabled = state.app?.updateEnabled === false;
  }
}

function setDiagnosticsNote(ctx, text, tone = '') {
  const note = ctx.ui.diagnosticsNote;
  if (!note) return;
  note.textContent = text || '';
  note.classList.toggle('is-error', tone === 'error');
  note.classList.toggle('is-ok', tone === 'ok');
}

function renderUpdateBadge(ctx) {
  const { ui, state } = ctx;
  const badge = ui.updateBadge;
  if (!badge) return;
  const status = state.updateStatus;
  const version = status?.hasUpdate && status?.latest?.version ? String(status.latest.version) : '';
  badge.hidden = !version;
  badge.textContent = version ? `v${version}` : '';
  badge.title = version ? t('发现新版本 {version}', { version }) : '';
}

async function refreshUpdateStatus(ctx, { preserveNote = false } = {}) {
  // P2-19：启动早期 token 还没读出来时不发探活请求，避免固定产生一次 401。
  if (!ctx.state?.token) return;
  try {
    const data = await ctx.request('/api/update/status');
    ctx.state.updateStatus = data;
    renderUpdateBadge(ctx);
    if (ctx.ui.settingsDialog?.open && !preserveNote) {
      const current = data?.current || ctx.state.app?.version || '';
      if (data?.hasUpdate && data?.latest?.version) {
        setUpdateNote(
          ctx,
          t(
            '自动检查发现新版本 {version}（当前 {current}）；点「检查更新」确认并选择是否更新（不会自动安装）。',
            {
              version: data.latest.version,
              current,
            },
          ),
          'ok',
        );
      }
    }
  } catch {
    /* 自动检查状态失败静默，不影响设置页 */
  }
}

async function downloadDiagnostics(ctx) {
  const { ui, apiBlob, notify, errorText, state } = ctx;
  if (!ui.exportDiagnostics) return;
  ui.exportDiagnostics.disabled = true;
  setDiagnosticsNote(ctx, t('正在生成诊断包…'));
  try {
    const blob = await apiBlob('/api/diagnostics?download=1');
    const version = String(state.app?.version || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_');
    saveBlob(blob, `icolink-diagnostics-${version}.json`);
    setDiagnosticsNote(ctx, t('诊断包已导出到本地下载（未上传、已脱敏，仍请自行检查后再分享）。'), 'ok');
    notify(t('已导出诊断包。'), 'ok');
  } catch (error) {
    if (error?.code !== 'unauthorized') setDiagnosticsNote(ctx, errorText(error), 'error');
  } finally {
    ui.exportDiagnostics.disabled = false;
  }
}

async function clearLogs(ctx) {
  const { ui, request, notify, errorText } = ctx;
  if (!ui.clearLogs) return;
  const ok = await askConfirm({
    title: t('清空日志'),
    message: t('清空本机应用日志文件？'),
    detail: t('只删除数据目录 logs/ 下的滚动日志文件，不影响运行记录、审计或配置。'),
    confirmLabel: t('清空'),
    danger: true,
  });
  if (!ok) return;
  ui.clearLogs.disabled = true;
  try {
    const data = await request('/api/logs/clear', { method: 'POST', body: {} });
    setDiagnosticsNote(ctx, t('已清空 {n} 个日志文件。', { n: Number(data?.removed) || 0 }), 'ok');
    notify(t('已清空日志。'), 'ok');
  } catch (error) {
    if (error?.code !== 'unauthorized') setDiagnosticsNote(ctx, errorText(error), 'error');
  } finally {
    ui.clearLogs.disabled = false;
  }
}

// eslint-disable-next-line complexity -- 设置页事件绑定集中一处，规划模型/测试连接分支与既有绑定线性排列。
function bind(ctx) {
  const { ui } = ctx;
  bindWorkingDir(ctx);
  ui.openSettings.addEventListener('click', () => openSettings(ctx));
  ui.setPlannerSource?.addEventListener('change', () => {
    setPlannerNote(ctx, '');
    syncPlannerFields(ctx);
  });
  ui.setPlannerApiProvider?.addEventListener('change', () => {
    const provider = ui.setPlannerApiProvider.value;
    if (ui.setPlannerApiBase) {
      if (provider === 'deepseek' || provider === 'openai') ui.setPlannerApiBase.value = '';
      else if (/api\.(?:deepseek|openai)\.com/i.test(ui.setPlannerApiBase.value))
        ui.setPlannerApiBase.value = '';
    }
    if (ui.setPlannerApiModel && PLANNER_API_PRESETS[provider]?.defaultModel) {
      ui.setPlannerApiModel.value = PLANNER_API_PRESETS[provider].defaultModel;
    }
    setPlannerNote(ctx, '');
    syncPlannerFields(ctx);
  });
  ui.setPlannerAdvancedToggle?.addEventListener('click', () => {
    const expanded = ui.setPlannerAdvancedToggle.getAttribute('aria-expanded') === 'true';
    ui.setPlannerAdvancedToggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    syncPlannerFields(ctx);
  });
  ui.plannerTestBtn?.addEventListener('click', () => {
    testPlannerFromSettings(ctx).catch((error) => {
      if (error?.code !== 'unauthorized') {
        ctx.notify?.(ctx.errorText?.(error) || String(error), 'error');
      }
    });
  });
  ui.plannerClearKeyBtn?.addEventListener('click', () => {
    if (ui.plannerClearKeyBtn.dataset.armed === '1') {
      void clearPlannerKey(ctx);
      return;
    }
    ui.plannerClearKeyBtn.dataset.armed = '1';
    ui.plannerClearKeyBtn.textContent = t('确认清除已保存的 Key？');
    ui.plannerClearKeyBtn.classList.add('is-danger');
    if (ui.plannerClearKeyCancel) ui.plannerClearKeyCancel.hidden = false;
  });
  ui.plannerClearKeyCancel?.addEventListener('click', () => resetPlannerClearArm(ctx));
  ui.setPlannerApiKey?.addEventListener('input', () => resetPlannerClearArm(ctx));
  ui.setScoreExplorePreset?.addEventListener('change', () => {
    if (
      ui.setScoreExplorePreset.value === 'custom' &&
      ui.setScoreExploreCustom &&
      !String(ui.setScoreExploreCustom.value || '').trim()
    ) {
      ui.setScoreExploreCustom.value = '10';
    }
    syncExplorationCustomField(ui);
  });

  /* 设置页的搜索、高级开关、分类导航与 Harness 入口 */
  bindSettingsNav(ctx);

  ui.setSearch?.addEventListener('input', () => applySettingsFilter(ctx, ui.setSearch.value));
  ui.setSearch?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applySettingsFilter(ctx, ui.setSearch.value, { scroll: true });
  });

  /* 保存与对话框 */
  ui.saveSettings.addEventListener('click', () => saveSettings(ctx));
  ui.settingsForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveSettings(ctx);
  });
  // 右上角的 X 必须是 type=button：表单里默认 type=submit，
  // 按 Enter 会先命中它，结果是「什么都没存就关掉」。
  ui.settingsDialog
    .querySelector('.icon-btn[data-close]')
    ?.addEventListener('click', () => ui.settingsDialog.close());

  /* 沙箱说明 */
  // 模式改了要立刻更新能力说明：选「强制」之前就该看到本机做不到。
  ui.setSandboxMode?.addEventListener('change', () => renderSandboxCapability(ctx));
  // 联网开关同样影响「实际生效」那句话，改了要立刻重算说明。
  ui.setSandboxNetwork?.addEventListener('change', () => renderSandboxCapability(ctx));
  ui.baselineApply?.addEventListener('click', () => runBaselineAction(ctx, 'apply'));
  ui.baselineRestore?.addEventListener('click', () => runBaselineAction(ctx, 'restore'));

  /* MCP 客户端 */
  ui.mcpClientSave?.addEventListener('click', () => saveMcpClient(ctx));
  // 权限范围选择器（UI-05）：三个输入框共用一套可搜索的勾选列表。
  ui.mcpClientHarnessesPick?.addEventListener('click', () => openScopePicker(ctx, 'harnesses'));
  ui.mcpClientProjectsPick?.addEventListener('click', () => openScopePicker(ctx, 'projects'));
  ui.mcpClientModesPick?.addEventListener('click', () => openScopePicker(ctx, 'modes'));
  ui.scopePickerSearch?.addEventListener('input', () => renderScopePicker(ctx));
  ui.scopePickerAll?.addEventListener('change', () => {
    ctx.scopePicker.wildcard = ui.scopePickerAll.checked;
    renderScopePicker(ctx);
  });
  ui.scopePickerClear?.addEventListener('click', () => {
    ctx.scopePicker.wildcard = false;
    ctx.scopePicker.selected.clear();
    if (ui.scopePickerAll) ui.scopePickerAll.checked = false;
    renderScopePicker(ctx);
  });
  ui.scopePickerApply?.addEventListener('click', () => applyScopePicker(ctx));
  ui.scopePickerCancel?.addEventListener('click', () => closeScopePicker(ctx));
  ui.scopePickerClose?.addEventListener('click', () => closeScopePicker(ctx));
  ui.mcpClientReset?.addEventListener('click', () => resetMcpClientForm(ctx));
  // 旧版全局透传只是一条历史记录，不再生效。清掉它需要一次明确的动作，
  // 免得下次启动又看到同一条提示。
  ui.clearLegacyEnv?.addEventListener('click', async () => {
    ui.clearLegacyEnv.disabled = true;
    try {
      const data = await ctx.request('/api/settings', {
        method: 'PATCH',
        body: { legacyEnvPassthrough: [] },
      });
      ctx.state.settings = data.settings;
      // 对话框已经开着，不能再 showModal 一次（会抛 InvalidStateError）。
      ui.legacyEnvRow.hidden = true;
      ui.legacyEnvNote.textContent = '';
      ctx.notify(t('已清除旧版透传记录。'));
    } catch (error) {
      if (error.code !== 'unauthorized') ctx.notify(ctx.errorText(error), 'error');
    } finally {
      ui.clearLegacyEnv.disabled = false;
    }
  });

  /* 更新 */
  ui.checkUpdate.addEventListener('click', () => checkUpdates(ctx));
  ui.applyUpdate.addEventListener('click', () => applyUpdateNow(ctx));
  ui.exportDiagnostics?.addEventListener('click', () => downloadDiagnostics(ctx));
  ui.clearLogs?.addEventListener('click', () => clearLogs(ctx));
}
