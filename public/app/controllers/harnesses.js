/* icolink · Harness 详情与新增（O-203 / O-204 / A-407）
   执行者的命令、参数、模型、环境变量、凭据与能力自检都在这里。

   这一块不参与调度决策：它只把「这个 CLI 到底怎么启动、能做什么」摆到
   用户面前。三种能力状态必须分开说（本机验过 / 预设声明 / 未验证），
   混成一句「支持」等于把声明冒充成事实。

   与主入口的边界：`state.harnesses` 是共享数据，列表渲染（renderHarnesses）
   与状态刷新仍归主入口所有，控制器只调用它们；`harnessById` 也留在主入口，
   因为执行者列表、运行详情都要用同一份查找。 */

import { t } from '../../i18n.js';
import { canPickDirectory, pickDirectory } from '../dom.js';
import { missingHintText } from '../format.js';

export function createHarnessesController(ctx) {
  return {
    open: (id) => openHarness(ctx, id),
    openAdd: () => openAdd(ctx),
    closeAdd: () => closeAdd(ctx),
    closeDetail: () => closeDetail(ctx),
    bind: () => bind(ctx),
  };
}

function setAddNote(ctx, text, isError) {
  const { ui } = ctx;
  ui.addNote.textContent = text;
  ui.addNote.classList.toggle('is-error', Boolean(isError));
  // 错误同时标到两个必填框上（R2-21）：读屏聚焦输入框时会报 invalid。
  for (const field of [ui.addName, ui.addCommand]) {
    if (!field) continue;
    if (isError) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
  }
}

function openAdd(ctx) {
  const { ui, showSheet } = ctx;
  ui.addName.value = '';
  ui.addCommand.value = '';
  ui.addArgs.value = '';
  ui.addTimeout.value = '300';
  // 打开时不留任何说明文字；这一行只用来放校验错误。
  setAddNote(ctx, '', false);
  showSheet(ui.addDialog);
  ui.addName.focus();
}

function closeAdd(ctx) {
  const { ui, hideSheet } = ctx;
  hideSheet(ui.addDialog);
}

async function addCustomHarness(ctx) {
  const { request, ui, state, notify, errorText, refreshState, renderHarnesses, refreshComposer, clampInt } =
    ctx;
  // Enter 处理器直接调这里、绕过了按钮的 disabled（R2-07）：请求在途时重入直接返回，
  // 不能靠浏览器拦截点击来防重复提交。
  if (ui.addSubmit.disabled) return;
  const name = ui.addName.value.trim();
  const command = ui.addCommand.value.trim();
  const rawArgs = ui.addArgs.value.trim();
  if (!name || !command) {
    setAddNote(ctx, t('名称和启动命令都要填。'), true);
    return;
  }
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : ['{prompt}'];
  const timeoutMs = clampInt(ui.addTimeout.value, 10, 3600, 300) * 1000;
  ui.addSubmit.disabled = true;
  try {
    const data = await request('/api/harnesses', {
      method: 'POST',
      body: { name, command, args, timeoutMs },
    });
    await refreshState();
    if (data.harness && data.harness.id) {
      state.selected.add(data.harness.id);
      state.selectionManual = true;
    }
    renderHarnesses();
    refreshComposer();
    closeAdd(ctx);
    notify(t('已添加「{name}」', { name: data.harness.name }), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') setAddNote(ctx, errorText(error), true);
  } finally {
    ui.addSubmit.disabled = false;
  }
}

function statusRow(ctx, label, value, tone) {
  const make = ctx.elem;
  const row = make('div', 'status-row');
  const val = make('span', `status-val${tone ? ` is-${tone}` : ''}`, value || '—');
  val.title = value || '';
  row.append(make('span', 'status-key', label), val);
  return row;
}

/**
 * 参数模板按「一行一个」编辑。
 *
 * 不能拿空格切分：DSH 的参数里带 `D:\Apps\Deepseek Harness\…` 这种带空格的路径，
 * 一拆就散；WorkBuddy 的 `--tools ''` 是个空参数，也会被当成空白丢掉。
 * 空参数用一行 `""` 表示，避免和空行混淆。
 */
function formatArgTemplate(args) {
  return (args || []).map((arg) => (String(arg) === '' ? '""' : String(arg))).join('\n');
}

function parseArgTemplate(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line === '""' || line === "''" ? '' : line));
}

function openHarness(ctx, id) {
  const { state, ui, harnessById, showSheet } = ctx;
  if (!harnessById(id)) return;
  state.detailId = id;
  // 换人时先把上一位的能力列表清掉，否则在请求回来之前，面板上显示的是
  // 另一个 CLI 的能力——这种「短暂错位」比一直空着更让人误解。
  state.capsSeq += 1;
  if (ui.hdCaps) ui.hdCaps.replaceChildren();
  if (ui.hdCapsNote) ui.hdCapsNote.textContent = '';
  renderHarnessDetail(ctx);
  showSheet(ui.harnessDialog);
  const harness = harnessById(id);
  if (harness) loadCapabilities(ctx, harness);
}

function closeDetail(ctx) {
  const { state, ui, hideSheet } = ctx;
  state.detailId = null;
  // 关掉对话框也要作废在途的模型清单请求，否则它回来时会把结果写进下一次打开的面板。
  state.modelSeq += 1;
  // 能力检测同理：它在后台跑一两秒，回来时对话框可能已经换了人。
  state.capsSeq += 1;
  hideSheet(ui.harnessDialog);
}

/**
 * 「自定义模型名…」在下拉里的哨兵值。
 *
 * 不能是空串——空串已经被「默认（由 CLI 决定）」占了。用一个不可能出现在
 * 模型名里的字符开头，就不会和网关返回的名字撞上。
 */
const MODEL_CUSTOM = '\u0000custom';

/** 详情页表单里当前选中的模型名；自定义模式下取输入框。 */
function currentModelValue(ui) {
  if (!ui.hdModel) return '';
  if (ui.hdModel.value === MODEL_CUSTOM) return ui.hdModelManual.value.trim();
  return ui.hdModel.value;
}

/** 下拉切到「自定义」时才亮出输入框，其余时候它是隐藏的、也不占位。 */
function syncModelManual(ui, focus = false) {
  if (!ui.hdModelManual || !ui.hdModel) return;
  const custom = ui.hdModel.value === MODEL_CUSTOM;
  ui.hdModelManual.hidden = !custom;
  if (!custom) ui.hdModelManual.value = '';
  else if (focus) ui.hdModelManual.focus();
}

/**
 * 按「默认 + 清单 + 自定义」拼出下拉。
 *
 * 用户保存过的名字可能根本不在清单里（自建网关、刚下线、清单接口没开）。
 * 那种值必须补成一个选项：否则重建下拉时 select.value 会落空，看起来就像
 * 「我明明选过，打开又变回默认了」。
 */
function fillModelSelect(ui, models, selected, loaded = false) {
  if (!ui.hdModel) return;
  const options = [];
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = t('默认（由 CLI 决定）');
  options.push(auto);

  const saved = String(selected || '');
  const names = [...models];
  if (saved && !names.includes(saved)) names.push(saved);
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    // 清单读到了、但保存的值不在里面：这多半是换了 Harness 或换了网关留下的
    // 旧名字（比如把 dsh 的模型名填给了 codebuddy）。标出来，别让人以为它有效。
    if (name === saved && !models.includes(name)) {
      option.textContent = loaded
        ? t('{model}（当前值，不在清单里）', { model: name })
        : t('{model}（当前值）', { model: name });
    } else {
      option.textContent = name;
    }
    options.push(option);
  }

  const custom = document.createElement('option');
  custom.value = MODEL_CUSTOM;
  custom.textContent = t('自定义模型名…');
  options.push(custom);

  ui.hdModel.replaceChildren(...options);
  ui.hdModel.value = saved || '';
}

/** 用一份清单重建下拉，同时保住用户还没保存的选择。 */
function applyModelOptions(ui, harness, models, loaded = false) {
  const want = currentModelValue(ui) || String(harness?.model || '');
  fillModelSelect(ui, models, want, loaded);
  syncModelManual(ui);
}

/** 服务端给的是短码（timeout / no match / HTTP 500），这里翻成人话；
 *  认不出来的原样带出来——把没搞懂的原因也「概括」掉，等于什么都没说。 */
function modelFailText(reason) {
  const table = {
    timeout: t('调用超时'),
    'no match': t('命令输出里没有模型清单'),
    network: t('连不上这个接口地址'),
    'not json': t('接口返回的不是模型清单'),
    'empty list': t('清单是空的'),
    'unsupported command': t('命令无法安全调用'),
    'spawn failed': t('命令启动失败'),
  };
  const key = String(reason || '').trim();
  return key ? table[key] || key : t('未知原因');
}

/**
 * 把某个 Harness 当前可选的模型读回来。
 *
 * 读不到不是错误：手填始终可用，说明文字负责讲清为什么没读到，而不是弹一个
 * 「读取失败」把用户挡在门外。
 */
async function loadModelOptions(ctx, harness, options = {}) {
  const { request, state, ui } = ctx;
  const seq = ++state.modelSeq;
  if (!ui.hdModel || !harness) return;
  if (ui.hdModelRefresh) ui.hdModelRefresh.disabled = true;
  const base = ui.hdModelNote.dataset.base || '';
  const withBase = (extra) => {
    ui.hdModelNote.textContent = base ? `${base} ${extra}` : extra;
  };
  try {
    const query = options.refresh ? '?refresh=1' : '';
    const data = await request(`/api/harnesses/${encodeURIComponent(harness.id)}/models${query}`);
    // 这期间可能已经切到别的 Harness，回来的是上一个的清单，填进去就是错的。
    if (seq !== state.modelSeq || harness.id !== state.detailId) return;
    const models = Array.isArray(data?.models) ? data.models : [];
    applyModelOptions(ui, harness, models, models.length > 0);
    // 读到了就什么都不用说：下拉里已经有清单。读不到才解释一句，
    // 否则超时、地址填错、命令没输出看起来一模一样。
    if (models.length) {
      // 上一次可能失败过；这次读到了就把旧原因清掉，别留一条已经过期的错。
      ui.hdModelNote.textContent = base;
    } else {
      // CLI 没装／版本太旧时没有 reason 可解释，别硬套成「未知原因」；
      // 本来就没有模型清单接口的（codex / gemini 等）也只说一句读不到。
      const reason = String(data?.reason || '').trim();
      withBase(
        data?.source === 'unavailable' || !reason
          ? t('（读不到模型清单）')
          : t('（读不到模型清单：{reason}）', { reason: modelFailText(reason) }),
      );
    }
  } catch {
    if (seq === state.modelSeq && harness.id === state.detailId) {
      applyModelOptions(ui, harness, []);
      withBase(t('（读不到模型清单）'));
    }
  } finally {
    // 只恢复当前这个面板的按钮；给别的 Harness 恢复会把它的禁用态解开。
    if (seq === state.modelSeq && harness.id === state.detailId && ui.hdModelRefresh) {
      ui.hdModelRefresh.disabled = false;
    }
  }
}

// 高权限变量清单不在前端另抄一份：/api/state 把 runner.js 的
// HIGH_PRIVILEGE_ENV 原样发下来（state.highPrivilegeEnv）。两边各写一份
// 迟早会漂移——界面不警告了，服务端却还在放行，是最难发现的那种不一致。
// 这里只用于提示，真正的拦截在服务端：不显式写进某个 Harness 就不会生效。

/** 环境变量输入框：一行一个，去掉空行与注释式写法，去重（不区分大小写）。 */
function splitEnvNames(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const name = raw.trim();
    if (!name || name.startsWith('#')) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** 输入时就提示高权限变量：等到保存才说，用户已经以为自己填好了。 */
function syncEnvWarnings(ctx) {
  const { state, ui } = ctx;
  const names = splitEnvNames(ui.hdEnvPassthrough.value);
  const high = names.filter((name) =>
    state.highPrivilegeEnv.some((item) => item.toUpperCase() === name.toUpperCase()),
  );
  ui.hdEnvWarn.hidden = high.length === 0;
  ui.hdEnvWarn.textContent = high.length
    ? t(
        '{names} 属于高权限变量：交给 Harness 等于让它以你的身份使用 SSH 密钥。确认这个 CLI 确实需要再保存。',
        { names: high.join('、') },
      )
    : '';
}

/** 阶段 4B：兼容矩阵里的简短诊断指引，不冒充已验证也不触发任何调用。 */
function harnessDiagnosticHint(harness, compat) {
  if (!harness.detected) return t('未检测到安装：安装后重新检测，或在下方选择安装目录');
  if (harness.probeOk === false) return t('自检失败：检查 CLI 是否可执行，或重新检测');
  if (compat.code === 'changed') return t('版本已变化：重新检测能力并运行自检（会真实调用模型）');
  if (compat.code === 'local') return t('本地探测版本：尚未做运行时自检，可运行自检确认（会真实调用模型）');
  if (compat.code === 'unknown') return t('未知版本：未探测到版本号，兼容性未确认');
  if (harness.authStatus === 'missing') return t('未检测到所需凭据：填写 API Key 或检查它的本地配置');
  if (harness.authStatus === 'conflict') return t('凭据来源不一致：检查密钥与它自己的凭据库');
  const runtime = harness.capabilitySummary?.runtime?.status || '';
  if (runtime === 'partial' || runtime === 'failed') {
    return t('运行时自检未通过或只部分通过：查看能力自检说明后重试');
  }
  return '';
}

function renderHarnessStatus(ctx, harness) {
  const { ui, trimVersion, modelLabel, compatStatusOf, compatTitleText } = ctx;
  const available = harness.detected && harness.probeOk !== false;
  const statusText = !harness.detected ? t('未安装') : harness.probeOk === false ? t('自检失败') : t('可用');
  const location = harness.resolvedEntry
    ? statusRow(ctx, t('入口脚本'), harness.resolvedEntry)
    : statusRow(ctx, t('实际命令'), harness.resolvedCommand || harness.command);
  const compat = compatStatusOf(harness);
  const summary = harness.capabilitySummary || {};
  const proven = Number(summary.proven ?? summary.confirmed) || 0;
  const declared = Number(summary.declaredSupported ?? summary.declared) || 0;
  const absent = Number(summary.absent) || 0;
  const unknown = Number(summary.unknown) || 0;
  const rows = [
    statusRow(ctx, t('状态'), statusText, available ? 'ok' : 'warn'),
    statusRow(ctx, t('版本'), trimVersion(harness.version) || t('未检测到')),
    statusRow(
      ctx,
      t('版本兼容'),
      compatTitleText(compat),
      compat.code === 'verified' ? 'ok' : compat.code === 'changed' ? 'warn' : undefined,
    ),
    statusRow(
      ctx,
      t('能力证据'),
      t('已确认 {proven} · 声明支持 {declared} · 声明不支持 {absent} · 未验证 {unknown}', {
        proven,
        declared,
        absent,
        unknown,
      }),
    ),
    statusRow(
      ctx,
      t('解析提示'),
      harness.streamFormat === 'claude-json' || harness.streamFormat === 'dsh-json'
        ? t('结构化事件解析遇到未知 JSON 事件或非 JSON 行时会降级并保留脱敏原始行（见步骤原始输出）')
        : t('纯文本输出，不做结构化事件降级计数'),
    ),
    location,
  ];
  const diagnostic = harnessDiagnosticHint(harness, compat);
  if (diagnostic)
    rows.push(statusRow(ctx, t('诊断指引'), diagnostic, compat.code === 'changed' ? 'warn' : undefined));
  if (harness.installRoot) rows.push(statusRow(ctx, t('安装位置'), harness.installRoot));
  const missingHint = missingHintText(harness);
  if (missingHint) rows.push(statusRow(ctx, t('说明'), missingHint));
  // 「获取当前使用的模型名称」的落点：能确定就写出来，确定不了就明说
  // 由 Harness 自己决定，而不是含糊地显示成「默认模型」。
  rows.push(statusRow(ctx, t('当前模型'), modelLabel(harness), harness.model ? 'ok' : undefined));
  ui.hdStatus.replaceChildren(...rows);
  renderHarnessAuth(ctx, harness);
}

/**
 * 手选安装目录：自动查找（含全机扫描）都没找到时出现；已指定过目录的
 * Harness 也保留这一行，便于清空覆盖项、恢复自动查找。
 */
function renderHarnessInstallDir(ctx, harness) {
  const { ui } = ctx;
  if (!ui.hdInstallDirField) return;
  const hasOverride = Boolean(harness.installDir);
  const visible = !harness.custom && (!harness.detected || hasOverride);
  ui.hdInstallDirField.hidden = !visible;
  if (!visible) return;
  ui.hdInstallDir.value = harness.installDir || '';
  // 浏览器里没有原生目录选择器：仍可手动粘贴路径，按钮只在桌面壳里露出；
  // 已经找到安装（只是保留了旧的目录覆盖）时不再提供新的目录选择。
  if (ui.hdInstallDirPick) {
    ui.hdInstallDirPick.hidden = !canPickDirectory() || (harness.detected && hasOverride);
  }
  if (hasOverride) {
    ui.hdInstallDirNote.textContent = t('已指定安装目录；清空后保存则恢复自动查找。');
  } else {
    ui.hdInstallDirNote.textContent = t(
      '自动找不到时，选择这个 Harness 的安装目录（通常是应用所在的文件夹，或其上一级）。',
    );
  }
}

function renderHarnessLaunchFields(ctx, harness) {
  const { ui } = ctx;
  ui.hdCommand.value = harness.commandTemplate || harness.command || '';
  ui.hdArgs.value = formatArgTemplate(harness.argTemplate || harness.args);
  ui.hdPromptMode.value = harness.promptTransport === 'stdin' ? 'stdin' : 'argv';
  ui.hdArgvWarn.hidden = ui.hdPromptMode.value !== 'argv';
  const passthrough = Array.isArray(harness.envPassthrough) ? harness.envPassthrough : [];
  ui.hdEnvPassthrough.value = passthrough.join('\n');
  ui.hdEnvBlocked.value = (Array.isArray(harness.envBlocked) ? harness.envBlocked : []).join('\n');
  syncEnvWarnings(ctx);
  ui.hdTimeout.value = String(Math.round(Number(harness.timeoutMs || 300_000) / 1000));
}

function renderHarnessModel(ctx, harness) {
  const { state, ui } = ctx;
  // 模型：以前只在参数里出现 {model} 时才显示，导致 WorkBuddy / DSH 这类
  // 靠自身配置选模型的 Harness 里，用户根本找不到「当前用哪个模型」。
  // 现在恒常显示，能不能改由 modelApplies 决定。
  const modelApplies = harness.modelApplies !== false;
  ui.hdModel.disabled = !modelApplies;
  ui.hdModelRefresh.disabled = !modelApplies;
  // 只有在控件被禁用时才解释一句：一个禁用的下拉不说明原因，用户会以为坏了。
  const modelBaseNote = modelApplies ? '' : t('模型由它自己的设置决定');
  // 存在 dataset 里：候选清单是异步读回来的，回来时要能接着这段说明写，
  // 而不是把它整段顶掉。
  ui.hdModelNote.dataset.base = modelBaseNote;
  ui.hdModelNote.textContent = modelBaseNote;
  if (modelApplies) {
    // 先把「默认 + 已保存的值」摆出来，再去拉清单：拉清单可能要几百毫秒
    // （网关一次 HTTP）到几秒（codebuddy 的 help 要加载整包），
    // 这期间下拉不能是空的，否则用户以为这个 Harness 没有模型可选。
    fillModelSelect(ui, [], harness.model || '');
    syncModelManual(ui);
    loadModelOptions(ctx, harness);
  } else {
    // 这个 Harness 的模型不归我们管，不发请求；同时作废上一个 Harness 的在途请求，
    // 否则它回来时会把别人的模型名填进这个禁用的下拉，还会把「重新读取」重新点亮。
    state.modelSeq += 1;
    fillModelSelect(ui, [], '');
    syncModelManual(ui);
  }
}

function renderHarnessBaseUrl(ctx, harness) {
  const { ui } = ctx;
  ui.hdBaseUrl.value = harness.baseUrl || '';
  ui.hdBaseUrlField.hidden = !harness.baseUrlEnv;
  // 说清这个地址是怎么进到 CLI 里的。用户不需要知道细节，但需要知道
  // 「填了会不会生效」——上一版就是因为只走环境变量而自建 provider 不读它。
  if (!ui.hdBaseUrlNote) return;
  if (harness.baseUrlVia === 'provider-overlay') {
    ui.hdBaseUrlNote.textContent = t('会写进它当前使用的 provider；换 provider 也照样生效。');
  } else if (harness.baseUrlVia === 'env') {
    ui.hdBaseUrlNote.textContent = t('通过环境变量 {name} 传给 CLI。', { name: harness.baseUrlEnv });
  } else {
    ui.hdBaseUrlNote.textContent = '';
  }
}

function harnessBridgeHint(harness, state) {
  // 只在勾了转译、但转译层没起来的时候说一句；正常状态不必解释。
  // 转译只在「CLI 发 Anthropic、目标只收 OpenAI」时才有意义。dsh 的地址是
  // 写进 provider 的，而自建 provider 多半本来就是 OpenAI 形状——这时勾上
  // 只是多一层。把话说到这里，避免再出现「以为必须勾」。
  // 把「为什么自动开/关」写出来：只给一个开关，用户没法判断它是不是对的。
  const reason = harness.bridgeReason || '';
  const mode = harness.bridgeMode || 'auto';
  let hint = '';
  if (mode === 'on') hint = t('已强制开启。');
  else if (mode === 'off') hint = t('已强制关闭。');
  else if (reason === 'mismatch') hint = t('自动开启：provider 发 Anthropic，端点只收 OpenAI。');
  else if (reason === 'matched') hint = t('自动关闭：两边协议一致。');
  else if (reason === 'mismatch_reverse') {
    hint = t('自动开启：provider 发 OpenAI，端点只收 Anthropic（反向转译）。');
  } else if (reason === 'unknown') {
    hint = t('判断不出端点协议，默认关闭；确有必要再手动开启。');
  } else if (reason === 'no_url') hint = t('先填接口地址，才能判断要不要转译。');
  if (harness.bridge && state.bridge && state.bridge.running === false) {
    hint = t('转译层没有启动，请求直接发出。');
  }
  return hint;
}

function renderHarnessDetail(ctx) {
  const { state, ui, harnessById } = ctx;
  const harness = harnessById(state.detailId);
  if (!harness) return;

  ui.hdTile.textContent = harness.monogram || String(harness.name || '?').slice(0, 2);
  ui.hdTitle.textContent = harness.name;
  ui.hdSub.textContent = harness.custom ? t('自定义') : t('内置预设');
  renderHarnessStatus(ctx, harness);
  renderHarnessInstallDir(ctx, harness);
  renderHarnessLaunchFields(ctx, harness);
  renderHarnessModel(ctx, harness);
  renderHarnessBaseUrl(ctx, harness);
  // 转译开关只在协议对得上时出现；其余情况连这个框都不用显示。
  ui.hdBridgeField.hidden = !harness.bridgeApplies;
  ui.hdBridgeMode.value = harness.bridgeMode || 'auto';
  ui.hdBridgeNote.textContent = harnessBridgeHint(harness, state);
  ui.hdNote.textContent = '';
  for (const field of [ui.hdCommand, ui.hdArgs]) field?.removeAttribute('aria-invalid');
  ui.hdRemove.hidden = !harness.custom;
  // 自定义 Harness 的配置本身就是原值，没有「覆盖层」可清。
  ui.hdReset.hidden = Boolean(harness.custom) || !harness.launchOverridden;
}

/** 一个 API Key 输入行：只显示「是否已配置」，保存 / 清除都走 /api/secrets。 */
function secretRow(ctx, harness, key) {
  const { state, notify, errorText } = ctx;
  const make = ctx.elem;
  const configured = Boolean(state.secrets[key]);
  const row = make('div', 'key-row');
  const head = make('div', 'key-head');
  head.append(
    make('span', 'key-name', key),
    make('span', `key-state ${configured ? 'is-ok' : 'is-missing'}`, configured ? t('已配置') : t('未配置')),
  );

  const label = make('label', 'field');
  label.append(make('span', '', t('供 {name} 使用', { name: harness.name })));
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = configured ? t('已保存，留空则不修改') : t('粘贴密钥后点右侧保存');
  label.append(input);

  const actions = make('div', 'key-actions');
  const save = make('button', 'btn', configured ? t('更新') : t('保存'));
  save.type = 'button';
  save.addEventListener('click', () => {
    const value = input.value.trim();
    if (!value) {
      notify(t('先粘贴密钥再保存。'), 'error');
      return;
    }
    saveSecret(ctx, key, value, save)
      .then(() => renderHarnessDetail(ctx))
      .catch((error) => notify(errorText(error), 'error'));
  });
  // 这里的 Enter 属于「保存这个密钥」，别让它冒泡去触发整页的保存。
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    save.click();
  });
  if (configured) {
    const clear = make('button', 'btn btn-quiet', t('清除'));
    clear.type = 'button';
    clear.addEventListener('click', () => {
      saveSecret(ctx, key, '', clear)
        .then(() => renderHarnessDetail(ctx))
        .catch((error) => notify(errorText(error), 'error'));
    });
    actions.append(clear);
  }
  actions.append(save);
  row.append(head, label, actions);
  return row;
}

/**
 * 凭据区：
 * - env 型：必填的凭证输入框；
 * - login 型：账号登录只是其中一条路。先按检测到的来源说明现状（登录记录 /
 *   环境变量里的 API Key / 它自己的配置文件里已配好的自定义供应商），再同时给出
 *   「打开登录终端」与**可选**的 API Key 注入——CLI 已经自己配好时留空即可。
 */
function renderHarnessAuth(ctx, harness) {
  const { ui } = ctx;
  const make = ctx.elem;
  const mode = harness.authMode || 'none';
  if (mode === 'none') {
    ui.hdAuthGroup.hidden = true;
    ui.hdAuthBody.replaceChildren();
    return;
  }

  ui.hdAuthGroup.hidden = false;
  const keys = Array.isArray(harness.needsKey) ? harness.needsKey : [];

  if (mode === 'env') {
    const frag = document.createDocumentFragment();
    // 凭据库由别的应用管着时，把边界说清楚：这里的密钥仍会注入环境，
    // 但实测这个版本会先用库里那份。不要让用户以为「保存了就等于生效」。
    if (harness.authUsesStore) {
      frag.append(
        make(
          'p',
          'field-note',
          t(
            '这个 Harness 优先使用它自己的凭据库。这里的密钥会作为环境变量传入，但如果改了不生效，请改它的凭据库。',
          ),
        ),
      );
    }
    if (!keys.length) frag.append(make('p', 'field-note', t('这个 Harness 没有声明需要的密钥名。')));
    for (const key of keys) frag.append(secretRow(ctx, harness, key));
    ui.hdAuthBody.replaceChildren(frag);
    return;
  }

  const box = make('div', 'login-box');
  const tone = harness.authStatus === 'ready' ? 'ok' : 'warn';
  const source = harness.authSource || '';
  let statusText = t('未检测到账号登录记录；如果这个 CLI 已经自己配好 API Key 或自定义供应商，可以忽略');
  if (harness.authStatus === 'ready') {
    if (source === 'secret') statusText = t('已配置 API Key，可直接使用');
    else if (source === 'env') statusText = t('已检测到环境变量里的 API Key，可直接使用');
    else if (source === 'config') {
      statusText = t('已检测到它的本地配置（API Key / 自定义供应商）');
    } else statusText = t('已检测到本地登录记录');
  }
  box.append(make('p', `login-state is-${tone}`, statusText));

  const actions = make('div', 'foot-actions');
  const button = make('button', 'btn btn-primary', t('打开登录终端'));
  button.type = 'button';
  button.disabled = !harness.loginAvailable;
  if (!harness.loginAvailable) button.title = t('先让 icolink 检测到这个 Harness 的安装位置');
  button.addEventListener('click', () => openLogin(ctx, harness.id, button));
  actions.append(button);
  box.append(actions);

  const frag = document.createDocumentFragment();
  frag.append(box);
  if (keys.length) {
    frag.append(
      make(
        'p',
        'field-note',
        t('可选：在 icolink 里填 API Key 后会作为环境变量传给这个 CLI；它已经自己配好的话，留空即可。'),
      ),
    );
    for (const key of keys) frag.append(secretRow(ctx, harness, key));
  }
  ui.hdAuthBody.replaceChildren(frag);
}

async function saveSecret(ctx, key, value, sourceEl) {
  const { request, state, notify, refreshState, renderHarnesses, refreshComposer } = ctx;
  const original = sourceEl.textContent;
  sourceEl.disabled = true;
  sourceEl.textContent = t('保存中…');
  try {
    const data = await request('/api/secrets', { method: 'PATCH', body: { key, value } });
    state.secrets = data.secrets || state.secrets;
    await refreshState();
    renderHarnesses();
    refreshComposer();
    notify(value ? t('{key} 已保存', { key }) : t('{key} 已清除', { key }), 'ok');
  } finally {
    sourceEl.disabled = false;
    if (sourceEl.isConnected) sourceEl.textContent = original;
  }
}

async function openLogin(ctx, id, button) {
  const { request, ui, notify, errorText } = ctx;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = t('正在打开…');
  try {
    await request(`/api/harnesses/${encodeURIComponent(id)}/login`, { method: 'POST' });
    notify(t('已打开登录终端。完成授权后回来点「重新检测」。'), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errorText(error);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function saveHarnessDetail(ctx) {
  const {
    request,
    ui,
    state,
    errorText,
    refreshState,
    renderHarnesses,
    refreshComposer,
    clampInt,
    harnessById,
  } = ctx;
  const harness = harnessById(state.detailId);
  if (!harness) return;
  const command = ui.hdCommand.value.trim();
  for (const field of [ui.hdCommand, ui.hdArgs]) field?.removeAttribute('aria-invalid');
  if (!command) {
    ui.hdNote.textContent = t('启动命令不能为空。');
    ui.hdCommand.setAttribute('aria-invalid', 'true');
    return;
  }
  // 服务端会丢掉带引号的参数（cmd 命令行里没法安全转义）。
  // 与其静默丢失，不如当场说清楚是哪一行。
  const suspicious = ui.hdArgs.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && line !== '""' && line.includes('"'));
  if (suspicious) {
    ui.hdNote.textContent = t('参数里不能带双引号；要传空参数就单独写一行 "" 。问题行：{line}', {
      line: suspicious,
    });
    ui.hdArgs.setAttribute('aria-invalid', 'true');
    return;
  }
  const args = parseArgTemplate(ui.hdArgs.value);
  const body = {
    command,
    args: args.length ? args : ['{prompt}'],
    promptTransport: ui.hdPromptMode.value === 'stdin' ? 'stdin' : 'argv',
    // 空数组表示「这个 Harness 不额外透传任何变量」，服务端会清掉这条授权。
    envPassthrough: splitEnvNames(ui.hdEnvPassthrough.value),
    envBlocked: splitEnvNames(ui.hdEnvBlocked.value),
    timeoutMs: clampInt(ui.hdTimeout.value, 10, 3600, 300) * 1000,
  };
  // 字段不可编辑时不提交：提交空串会顺手删掉一份以前存过的值，
  // 而用户并没有做这个决定（何况那个值现在也影响不到任何请求）。
  if (!ui.hdModel.disabled) body.model = currentModelValue(ui);
  // 隐藏时不提交，否则「这个 Harness 没有地址开关」会被当成「清空已有的地址」。
  if (!ui.hdBaseUrlField.hidden) body.baseUrl = ui.hdBaseUrl.value.trim();
  // 同理：没有这个开关的 Harness 不该收到一个它用不上的字段。
  if (!ui.hdBridgeField.hidden) body.bridgeMode = ui.hdBridgeMode.value;
  // 安装目录只在字段露出来时提交：已检测到且没有目录覆盖的 Harness 不展示
  // 这一行，不能因为一次普通保存就把它当成「清空用户以前选过的目录」。保留
  // 旧覆盖时字段仍可见，用户可以清空后保存恢复自动查找。
  if (ui.hdInstallDirField && !ui.hdInstallDirField.hidden) {
    body.installDir = ui.hdInstallDir.value.trim();
  }

  ui.hdSave.disabled = true;
  ui.hdNote.textContent = '';
  try {
    await request(`/api/harnesses/${encodeURIComponent(harness.id)}`, { method: 'PATCH', body });
    await refreshState();
    renderHarnesses();
    renderHarnessDetail(ctx);
    refreshComposer();
    ui.hdNote.textContent = t('已保存。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errorText(error);
  } finally {
    ui.hdSave.disabled = false;
  }
}

/* ── 能力自检（O-203 / O-204） ─────────────────────────────
 *
 * 这一块不参与任何调度决策，只负责把「这个 CLI 到底能做什么」摆到用户面前。
 * 三种状态必须写成三种话：本机验过、预设声明、还没验。混成一句「支持」，
 * 就等于把声明冒充成事实。
 */

function capabilityBadge(item) {
  if (item.source === 'probe') return t('已确认');
  if (item.source === 'declared') return item.value === false ? t('声明不支持') : t('声明支持');
  return t('未验证');
}

function renderCapabilities(ctx, profile, meta = {}) {
  const { ui, relativeTime } = ctx;
  if (!ui.hdCaps) return;
  const entries = profile && profile.entries ? Object.entries(profile.entries) : [];
  if (!entries.length) {
    ui.hdCaps.replaceChildren();
    ui.hdCapsNote.textContent = '';
    return;
  }

  const rows = entries.map(([, item]) => {
    const row = document.createElement('div');
    row.className = 'status-row cap-row';
    const key = document.createElement('span');
    key.className = 'status-key';
    key.textContent = t(item.label || '');
    const val = document.createElement('span');
    val.className = 'status-val cap-val';
    val.dataset.source = item.source;
    val.textContent = capabilityBadge(item);
    // 证据放 title：不占版面，但想知道「凭什么说支持」时鼠标一停就能看见。
    if (item.evidence) val.title = item.evidence;
    row.append(key, val);
    return row;
  });
  ui.hdCaps.replaceChildren(...rows);

  const summary = profile.summary || {};
  const bits = [];
  if (profile.source === 'probe') {
    bits.push(t('本机确认 {ok}/{total} 项', { ok: summary.confirmed || 0, total: summary.total || 0 }));
  } else {
    bits.push(t('尚未检测：以下为预设声明，{n} 项未知', { n: summary.unknown || 0 }));
  }
  if (meta.stale) bits.push(t('CLI 版本已变化，建议重新检测'));
  if (meta.at) bits.push(t('{time}检测', { time: relativeTime(meta.at) }));
  if (meta.error) bits.push(t(meta.error));
  ui.hdCapsNote.textContent = bits.join(' · ');
}

async function loadCapabilities(ctx, harness, { refresh = false } = {}) {
  const { request, state, ui, errorText } = ctx;
  if (!harness || !ui.hdCaps) return;
  const seq = ++state.capsSeq;
  ui.hdCapsProbe.disabled = true;
  // 首次打开且没有缓存时，GET 也会真去读一次 help（1～3 秒）。列表空着等
  // 两秒会让人以为这个功能坏了，所以只要是空列表就先写一句在做什么。
  if (refresh || !ui.hdCaps.childElementCount) {
    ui.hdCapsNote.textContent = t('正在读取帮助信息…');
  }
  try {
    const data = await request(`/api/harnesses/${encodeURIComponent(harness.id)}/capabilities`, {
      method: refresh ? 'POST' : 'GET',
    });
    // 期间可能已经切到别的 Harness：回来的是上一个 CLI 的能力，写进去就是错的。
    if (seq !== state.capsSeq || harness.id !== state.detailId) return;
    renderCapabilities(ctx, data.capabilities, {
      at: data.capabilities?.at || '',
      error: data.error || '',
    });
  } catch (error) {
    if (seq !== state.capsSeq || harness.id !== state.detailId) return;
    if (error.code !== 'unauthorized') {
      ui.hdCapsNote.textContent = t('能力检测失败：{reason}', { reason: errorText(error) });
    }
  } finally {
    if (seq === state.capsSeq) ui.hdCapsProbe.disabled = false;
  }
}

async function recheckHarness(ctx) {
  const { request, state, ui, errorText, pruneSelection, renderHarnesses, refreshComposer } = ctx;
  ui.hdRecheck.disabled = true;
  ui.hdNote.textContent = '';
  try {
    const data = await request('/api/detect', { method: 'POST', timeout: 120_000 });
    state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : state.harnesses;
    pruneSelection();
    renderHarnesses();
    renderHarnessDetail(ctx);
    refreshComposer();
    ui.hdNote.textContent = t('已重新检测。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errorText(error);
  } finally {
    ui.hdRecheck.disabled = false;
  }
}

/** 清掉命令与参数的覆盖，回到预设原值；勾选、超时、模型名都不动。 */
async function resetHarnessDetail(ctx) {
  const { request, ui, state, errorText, harnessById, refreshState, renderHarnesses, refreshComposer } = ctx;
  const harness = harnessById(state.detailId);
  if (!harness || harness.custom) return;
  ui.hdReset.disabled = true;
  ui.hdNote.textContent = '';
  try {
    await request(`/api/harnesses/${encodeURIComponent(harness.id)}`, {
      method: 'PATCH',
      // null 表示删掉这条覆盖项，而不是把值写成空。
      body: { command: null, args: null },
    });
    await refreshState();
    renderHarnesses();
    renderHarnessDetail(ctx);
    refreshComposer();
    ui.hdNote.textContent = t('已恢复预设的命令与参数。');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errorText(error);
  } finally {
    ui.hdReset.disabled = false;
  }
}

async function removeHarnessFromDetail(ctx) {
  const {
    request,
    ui,
    state,
    notify,
    errorText,
    harnessById,
    refreshState,
    renderHarnesses,
    refreshComposer,
  } = ctx;
  const harness = harnessById(state.detailId);
  if (!harness || !harness.custom) return;
  ui.hdRemove.disabled = true;
  try {
    await request(`/api/harnesses/${encodeURIComponent(harness.id)}`, { method: 'DELETE' });
    state.selected.delete(harness.id);
    state.selectionManual = true;
    closeDetail(ctx);
    await refreshState();
    renderHarnesses();
    refreshComposer();
    notify(t('已移除「{name}」', { name: harness.name }), 'ok');
  } catch (error) {
    if (error.code !== 'unauthorized') ui.hdNote.textContent = errorText(error);
  } finally {
    ui.hdRemove.disabled = false;
  }
}

function bind(ctx) {
  const { ui, state, request } = ctx;
  /* 新增自定义 Harness */
  ui.addHarness.addEventListener('click', () => openAdd(ctx));
  ui.addCancel.addEventListener('click', () => closeAdd(ctx));
  ui.addSubmit.addEventListener('click', () => addCustomHarness(ctx));
  ui.addDialog.addEventListener('close', () => setAddNote(ctx, '', false));
  for (const field of [ui.addName, ui.addCommand, ui.addArgs]) {
    field.addEventListener('keydown', (event) => {
      // 输入法选词的回车不是提交（与输入框 Enter 发送同一规则）。
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      addCustomHarness(ctx);
    });
  }
  ui.addForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    addCustomHarness(ctx);
  });
  ui.addDialog.querySelector('.icon-btn[data-close]')?.addEventListener('click', () => closeAdd(ctx));

  /* 详情面板 */
  ui.hdSave.addEventListener('click', () => saveHarnessDetail(ctx));
  ui.hdRecheck.addEventListener('click', () => recheckHarness(ctx));
  // argv 的风险提示跟着选择走；高权限变量的提示跟着输入走。
  ui.hdPromptMode.addEventListener('change', () => {
    ui.hdArgvWarn.hidden = ui.hdPromptMode.value !== 'argv';
  });
  ui.hdEnvPassthrough.addEventListener('input', () => syncEnvWarnings(ctx));
  // 候选清单有 10 分钟缓存，装完新模型后要能手动催一次。
  // 它在带按钮的字段里，不拦默认行为的话点击会连带触发别的默认动作。
  ui.hdModelRefresh?.addEventListener('click', (event) => {
    event.preventDefault();
    const harness = ctx.harnessById(state.detailId);
    if (harness) loadModelOptions(ctx, harness, { refresh: true });
  });
  // 能力自检：用户点一次才重新读 --help。它在对话框里，同样要拦住默认提交，
  // 否则点一下会顺手把整个详情表单提交出去。
  // 运行时自检（O-204）：会真的起一次模型调用，必须由用户点。
  ui.hdSelfCheck?.addEventListener('click', async (event) => {
    event.preventDefault();
    const harness = ctx.harnessById(state.detailId);
    if (!harness) return;
    ui.hdSelfCheck.disabled = true;
    ui.hdCapsNote.textContent = t('正在运行自检（会真实调用一次模型）…');
    ui.hdCapsNote.classList.remove('is-error', 'is-ok');
    try {
      const data = await request(`/api/harnesses/${encodeURIComponent(harness.id)}/self-check`, {
        method: 'POST',
        body: {},
        // 服务端自检超时是 180 秒；前端要比它更宽，才看得到服务端的真实结论
        // （否则会先报「请求超时」，把一次仍在正常思考的自检误判成失败）。
        timeout: 240_000,
      });
      ui.hdCapsNote.textContent = data.note || t('自检完成');
      ui.hdCapsNote.classList.add(data.runtime?.status === 'verified' ? 'is-ok' : 'is-error');
      await ctx.refreshState();
      renderHarnessDetail(ctx);
    } catch (error) {
      ui.hdCapsNote.textContent = ctx.errorText(error);
      ui.hdCapsNote.classList.add('is-error');
    } finally {
      ui.hdSelfCheck.disabled = false;
    }
  });
  ui.hdCapsProbe?.addEventListener('click', (event) => {
    event.preventDefault();
    const harness = ctx.harnessById(state.detailId);
    if (harness) loadCapabilities(ctx, harness, { refresh: true });
  });
  ui.hdModel?.addEventListener('change', () => {
    // 手动输入框只在「自定义模型名」时出现，且一出现就把焦点送进去：
    // 用户点这一项本来就是要打字，再让他点一次输入框是多余的。
    syncModelManual(ui, true);
  });
  // 高级选项展开后，内容在折叠线以下，用户点了却「什么都没变」。
  // 滚到可见处：它是这个折叠唯一的意义。
  ui.hdAdv?.addEventListener('toggle', () => {
    if (ui.hdAdv.open) ui.hdAdv.scrollIntoView({ block: 'nearest' });
  });
  ui.hdReset.addEventListener('click', () => resetHarnessDetail(ctx));
  ui.hdRemove.addEventListener('click', () => removeHarnessFromDetail(ctx));
  ui.hdInstallDirPick?.addEventListener('click', async () => {
    if (!canPickDirectory()) return;
    try {
      const dir = await pickDirectory();
      if (!dir) return;
      ui.hdInstallDir.value = dir;
      ui.hdNote.textContent = t('已填入目录，点「保存」后按它重新查找。');
    } catch (error) {
      ui.hdNote.textContent = ctx.errorText(error);
    }
  });
  ui.harnessDialog.addEventListener('close', () => {
    state.detailId = null;
  });
  ui.harnessDialog.querySelector('.icon-btn[data-close]')?.addEventListener('click', () => closeDetail(ctx));
  ui.harnessForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveHarnessDetail(ctx);
  });
}
