/* icolink · 设置、MCP 客户端与更新（P-310 / P-312 / C02 / UI-02）
   一屏设置里有四种东西：全局偏好、MCP 客户端权限、沙箱能力说明、更新。
   它们共用同一个对话框，但各自的数据来源不同，所以放在一个控制器里按块组织，
   而不是继续堆在主入口。

   边界：`state.settings` / `state.network` / `state.mcpClients` 是共享数据，
   主题与语言的落地（applyTheme / prefs）仍由主入口负责，这里只调用；
   「本次工作目录」对话框管的是 workspaceRoots，与运行工作空间不是一回事。 */

import { t } from '../../i18n.js';
import { bindWorkspacePicker, fillWorkspaceForm, pathLines, setUpdateNote } from '../ui.js';
import { openSheet, runOnceWithBusy } from '../dom.js';
import { askConfirm } from '../../confirm.js';
import { confirmReloadDiscard } from '../../unsaved.js';

export function createSettingsController(ctx) {
  // 范围选择器是这块自己的 UI 状态；复制一份依赖，避免污染调用方对象。
  const local = { ...ctx, scopePicker: { kind: '', selected: new Set(), wildcard: false }, mcpSeq: 0 };
  return {
    open: () => openSettings(local),
    openWorkspace: () => openWorkspaceDialog(local),
    closeWorkspace: () => closeWorkspaceDialog(local),
    saveWorkspace: () => saveWorkspace(local),
    save: () => saveSettings(local),
    bind: () => bind(local),
  };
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
    ui.sandboxCapability.textContent =
      mode === 'required'
        ? t('本机没有可用的沙箱机制：{reason} 选择「强制」会拒绝启动。', {
            reason: info.note || t('未探测到原因'),
          })
        : t('本机没有可用的沙箱机制：{reason} 「优先」会退回未隔离运行。', {
            reason: info.note || t('未探测到原因'),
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
  const readOnly = !actions.dispatch && !actions.cancel && !actions.budget;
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
  const parts = [
    `${t('Harness')}: ${scopeLabel(client.allow?.harnesses)}`,
    `${t('允许的项目')}: ${scopeLabel(client.allow?.projects)}`,
    `${t('协作模式')}: ${scopeLabel(client.allow?.modes)}`,
    `${t('工作区根')}: ${Array.isArray(roots) && roots.length ? roots.join('、') : t('跟随全局')}`,
    `${t('动作')}: ${actions.length ? actions.join(' / ') : t('无')}`,
    `${t('配额')}: ${mcpLimitsText(client.limits)}`,
  ];
  if (client.requireConfirm) parts.push(t('需要 confirm: true'));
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

async function saveMcpClient(ctx) {
  const { request, ui, notify, errorText } = ctx;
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

/* ── 设置 ───────────────────────────────────────────────── */

const SETTINGS_ADVANCED_KEY = 'icolink.settings.advanced';

/**
 * 设置页的搜索与「显示高级设置」。
 *
 * 搜索优先于层级：只要命中就把那一组露出来，哪怕它属于高级且开关是关的——
 * 用户已经明确打了字，再按层级藏起来只会让人觉得搜索坏了。
 */
function applySettingsFilter(ctx, rawQuery = '', { scroll = false } = {}) {
  const { ui } = ctx;
  if (!ui.settingsForm) return;
  const query = String(rawQuery || '')
    .trim()
    .toLowerCase();
  const showAdvanced = ui.setAdvanced ? ui.setAdvanced.checked : false;
  // 搜索覆盖全部设置组，不只高级组：常用项（语言、主题、预算、保留条数）
  // 同样要能被搜到、并在不匹配时让位。只有「无搜索词」时才按层级折叠。
  const groups = [...ui.settingsForm.querySelectorAll('.field-group')];
  let hits = 0;
  for (const group of groups) {
    const isAdvanced = group.dataset.tier === 'advanced';
    if (!query) {
      group.hidden = isAdvanced && !showAdvanced;
      continue;
    }
    const matched = group.textContent.toLowerCase().includes(query);
    group.hidden = !matched;
    if (matched) hits += 1;
  }
  if (ui.setSearchNote) {
    ui.setSearchNote.hidden = !query;
    ui.setSearchNote.textContent = query
      ? hits
        ? t('找到 {n} 组设置', { n: hits })
        : t('没有匹配的设置')
      : '';
  }
  if (query && scroll) {
    const first = groups.find((group) => !group.hidden);
    first?.scrollIntoView({ block: 'nearest' });
  }
}

function openSettings(ctx) {
  const { state, ui, prefs, clampInt } = ctx;
  const settings = state.settings || {};
  const version = state.app?.version || '';
  const label = version ? `v${version}` : '';
  ui.settingsVersion.textContent = label || '—';
  ui.settingsVersion.hidden = !label;
  ui.aboutVersion.textContent = label || t('未知版本');
  ui.setLocale.value = settings.locale === 'en' ? 'en' : 'zh';
  ui.setTheme.value = ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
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
  // 沙箱（A-407）：模式只认三个值；联网只认严格 false 才是「禁止」。
  const sandbox = settings.sandbox || {};
  ui.setSandboxMode.value = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  ui.setSandboxNetwork.checked = sandbox.allowNetwork !== false;
  renderSandboxCapability(ctx);
  // MCP 客户端：每次打开都重新拉一次，避免显示上一次会话的旧权限。
  resetMcpClientForm(ctx);
  loadMcpClients(ctx);
  // 预算：留空表示「不限」，不要填一个 0——0 会被读成「一开头就超」。
  const limits = settings.budget?.limits || {};
  const fill = (input, value, scale = 1) => {
    input.value =
      Number.isFinite(Number(value)) && value != null ? String(Math.round(Number(value) / scale)) : '';
  };
  // 用秒而不是分钟：10–29 秒的上限按分钟取整会变成 0，保存时又被当作「不限」，
  // 一个用户设过的限制就这么静默消失了。
  fill(ui.setBudgetDuration, limits.maxDurationMs, 1000);
  fill(ui.setBudgetRounds, limits.maxRounds);
  fill(ui.setBudgetAgents, limits.maxAgents);
  fill(ui.setBudgetOutput, limits.maxOutputChars, 1000);
  fill(ui.setBudgetConcurrent, limits.maxConcurrent);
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
  renderNetworkBehavior(ctx);
  // 每次打开都从「基础设置」开始：上次的搜索词不该继续过滤这一屏。
  if (ui.setAdvanced) ui.setAdvanced.checked = prefs.get(SETTINGS_ADVANCED_KEY, '0') === '1';
  if (ui.setSearch) ui.setSearch.value = '';
  applySettingsFilter(ctx, '');
  openSheet(ui.settingsDialog);
  ui.setLocale.focus();
}

/** 空输入 → null（这一项不限制）；有值 → 乘上单位换算并取整。 */
function optionalInt(raw, scale = 1) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * scale);
}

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
    theme: ['light', 'dark'].includes(ui.setTheme.value) ? ui.setTheme.value : 'system',
    historyLimit: clampInt(ui.setHistory.value, 4, 40, 12),
    historyRetentionRuns: clampInt(ui.setRetention.value, 4, 500, 40),
    // 0 = 永久保留。只影响产物索引的元数据，不动工作区里的文件。
    artifactRetentionDays: clampInt(ui.setArtifactDays.value, 0, 3650, 30),
    synthesizeByDefault: ui.setSynth.checked,
    // 只是「允许申请」的开关，保存它不会给任何一次运行发权限。
    allowFullAccess: ui.setAllowFullAccess.checked,
    // 启动时自动恢复可安全续跑的运行。默认关闭，只对常驻服务生效。
    autoResume: ui.setAutoResume.checked,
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
      // 先把没在界面上展示的项（maxTokens / maxCostUsd）原样带上，
      // 再覆盖用户改过的五项。`updateSettings` 是整对象替换，只发五项会把
      // 通过 API 或配置文件设过的 token/费用上限一起清成「不限」。
      limits: {
        ...(state.settings?.budget?.limits || {}),
        maxDurationMs: optionalInt(ui.setBudgetDuration.value, 1000),
        maxRounds: optionalInt(ui.setBudgetRounds.value),
        maxAgents: optionalInt(ui.setBudgetAgents.value),
        maxOutputChars: optionalInt(ui.setBudgetOutput.value, 1000),
        maxConcurrent: optionalInt(ui.setBudgetConcurrent.value),
      },
    },
  };
  const previousLocale = state.settings?.locale === 'en' ? 'en' : 'zh';
  const previousDefaultSynth = state.settings?.synthesizeByDefault !== false;

  ui.saveSettings.disabled = true;
  ui.settingsNote.textContent = '';
  try {
    // R2-15：切换语言会整页重载；当前视图（工作流/触发器）有未保存改动时先问三选一。
    const reloadOk = next.locale === previousLocale || (await confirmReloadDiscard(ctx.dirtyGuard?.()));
    if (!reloadOk) return;
    const data = await request('/api/settings', { method: 'PATCH', body: next });
    state.settings = data.settings;
    state.historyLimit = clampInt(data.settings.historyLimit, 4, 40, 12);
    applyTheme(data.settings.theme);
    renderHistory();
    ui.settingsDialog.close();

    // 「新会话默认」改完要当场生效，否则指令台下方的勾选框会跟刚保存的值不一致。
    // 只在「默认值本身变了」时覆盖：否则顺手改个主题也会把用户手动取消的勾选又勾回去。
    // 正在跑的协作同样不动，那是这一次的选择。
    if (!state.run && data.settings.synthesizeByDefault !== previousDefaultSynth) {
      state.synthesize = data.settings.synthesizeByDefault !== false;
      ui.synthToggle.checked = state.synthesize;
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

/* ── 工作目录：只负责目录，不掺别的设置 ─────────────────── */

function openWorkspaceDialog(ctx) {
  const { ui, showSheet } = ctx;
  fillWorkspaceForm(ctx);
  showSheet(ui.workspaceDialog);
  ui.wsCwd.focus();
  ui.wsCwd.select();
}

function closeWorkspaceDialog(ctx) {
  const { ui, hideSheet } = ctx;
  hideSheet(ui.workspaceDialog);
}

async function saveWorkspace(ctx) {
  const { request, state, ui, prefs, notify, errorText, insidePath, refreshComposer, cwdKey } = ctx;
  // Enter 处理器会直接调过来，按钮的 disabled 拦不住它（R2-07）。
  if (ui.wsSave.disabled) return;
  const wanted = ui.wsCwd.value.trim();
  const roots = pathLines(ui.wsRoots.value).slice(0, 8);
  ui.wsSave.disabled = true;
  ui.wsNote.textContent = '';
  for (const field of [ui.wsCwd, ui.wsRoots]) field?.removeAttribute('aria-invalid');
  try {
    const data = await request('/api/settings', { method: 'PATCH', body: { workspaceRoots: roots } });
    state.settings = data.settings;
    const savedRoots = data.settings.workspaceRoots || [];
    if (wanted && savedRoots.some((root) => insidePath(wanted, root))) state.cwd = wanted;
    else state.cwd = savedRoots[0] || '';
    prefs.set(cwdKey, state.cwd);
    refreshComposer();
    closeWorkspaceDialog(ctx);

    const dropped = roots.length - savedRoots.length;
    if (dropped > 0) notify(t('{n} 个目录不存在，已忽略。', { n: dropped }), 'error');
    else if (wanted && state.cwd !== wanted)
      notify(t('这个运行目录不在授权目录内，已改用授权目录里的第一项。'), 'error');
  } catch (error) {
    if (error.code !== 'unauthorized') {
      ui.wsNote.textContent = errorText(error);
      for (const field of [ui.wsCwd, ui.wsRoots]) field?.setAttribute('aria-invalid', 'true');
    }
  } finally {
    ui.wsSave.disabled = false;
  }
}

function bind(ctx) {
  const { ui, prefs } = ctx;
  ui.cwdBtn.addEventListener('click', () => openWorkspaceDialog(ctx));
  ui.openSettings.addEventListener('click', () => openSettings(ctx));

  /* 设置页的搜索与高级开关 */
  ui.setAdvanced?.addEventListener('change', () => {
    prefs.set(SETTINGS_ADVANCED_KEY, ui.setAdvanced.checked ? '1' : '0');
    applySettingsFilter(ctx, ui.setSearch?.value || '');
  });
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

  /* 工作目录 */
  ui.wsSave.addEventListener('click', () => saveWorkspace(ctx));
  ui.workspaceForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveWorkspace(ctx);
  });
  ui.workspaceDialog
    .querySelector('.icon-btn[data-close]')
    ?.addEventListener('click', () => closeWorkspaceDialog(ctx));
  // 只有单行「运行目录」按 Enter 才提交；「授权目录」是多行文本，Enter 必须留给
  // 换行（过去整张表单被顺手保存关闭，多目录几乎无法逐行录入）。输入法选词回车不算。
  ui.wsCwd?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    saveWorkspace(ctx);
  });
  bindWorkspacePicker(ctx);
}
