/* icolink · 输入区（附件 / 环境摘要 / composer 状态）
   附件上传与 chip 列表、执行环境摘要、发送按钮与模式相关字段的刷新。

   边界：能不能发送（canSend）、是否在跑（isRunActive）、选中的执行者
   （selectedHarnesses）由主入口持有，因为发送流程与运行控制都要用；
   这里只读它们来更新界面。附件点击预览走产物控制器的入口。

   全局快捷键不在这里：⌘1/2/3 切视图、工作流 Esc 返回属于导航，
   原先和附件绑在一起只是历史遗留。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { extractLabel } from '../format.js';
import { handleApiResponse } from '../../error-i18n.js';

// 上传大文件可能要几十秒，比普通 CRUD 的默认超时宽松（R2-24）。
const UPLOAD_TIMEOUT_MS = 120_000;

export function createComposerController(ctx) {
  // pendingUploads 与 state.attachments 分开存（R2-27）：几批上传并发时，
  // 每批的「正在上传…」占位只由自己移除，先完成的一批不会把另一批的占位冲掉。
  const local = { ...ctx, pendingUploads: [] };
  return {
    refresh: () => refreshComposer(local),
    renderAttachments: () => renderAttachments(local),
    bind: () => bind(local),
  };
}

/* 环境摘要只在第一次发现风险时自动展开，之后尊重用户自己的折叠。 */
let envAutoOpened = false;

/**
 * 上传走 multipart，不能复用 api() 的 JSON body：这里保持独立 fetch，但响应
 * 处理共用 handleApiResponse（R2-26）——401 回启动页、离线亮连接条、错误按
 * code 本地化都与其它请求一致；超时与统一请求层同样用 120 秒的 AbortController。
 */
async function apiUpload(ctx, form) {
  const { state, http } = ctx;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch('/api/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.token}` },
        body: form,
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        const error = new Error(t('请求超时，本地服务没有在预期时间内响应'));
        error.code = 'timeout';
        throw error;
      }
      http.setConn(false);
      const error = new Error(t('连不上本地服务，进程可能已经退出了'));
      error.code = 'offline';
      throw error;
    }
    const data = await handleApiResponse(response, {
      showBoot: http.showBoot,
      setConn: http.setConn,
      timeoutAborted: controller.signal.aborted,
    });
    if (!data || !Array.isArray(data.files)) {
      throw new Error(t('上传失败：服务返回的格式不正确'));
    }
    return data;
  } finally {
    window.clearTimeout(timer);
  }
}

function renderAttachments(ctx) {
  const { state, ui, notify, errorText, openArtifact } = ctx;
  const make = elem;
  if (!ui.attachList) return;
  const pending = Array.isArray(ctx.pendingUploads) ? ctx.pendingUploads : [];
  ui.attachList.hidden = state.attachments.length === 0 && pending.length === 0;
  ui.attachList.replaceChildren(
    ...state.attachments.map((item) => {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      // 磁盘路径比文件名有用得多：出问题时用户要能自己去找这个文件。
      chip.title = item.path;
      if (item.artifactId) {
        chip.classList.add('is-openable');
        chip.setAttribute('role', 'button');
        chip.tabIndex = 0;
        const open = () => {
          openArtifact(item.artifactId).catch((error) => notify(errorText(error), 'error'));
        };
        chip.addEventListener('click', open);
        chip.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          open();
        });
      }
      const name = document.createElement('span');
      name.className = 'attach-chip-name';
      name.textContent = item.name;
      chip.append(name);
      // 抽取状态必须让用户看见：读不出内容时，他要能分清是「没抽出来」
      // 还是「抽出来了但 Harness 没用」，而不是对着一份文档猜。
      const label = extractLabel(item.textStatus);
      if (label && item.textStatus !== 'text') {
        const note = make('span', 'attach-chip-note', label);
        note.title = item.mediaType ? t('类型：{type}', { type: item.mediaType }) : '';
        if (item.textStatus !== 'extracted') note.classList.add('is-muted');
        chip.append(note);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', t('移除附件'));
      remove.title = t('移除附件');
      remove.textContent = '×';
      remove.addEventListener('click', (event) => {
        // chip 本身现在也是「打开预览」的按钮，点删除不能顺手把预览打开。
        event.stopPropagation();
        state.attachments = state.attachments.filter((one) => one.path !== item.path);
        renderAttachments(ctx);
      });
      chip.append(remove);
      return chip;
    }),
    ...pending.map((item) => {
      const busy = document.createElement('span');
      busy.className = 'attach-chip is-pending';
      busy.dataset.uploadId = item.id;
      busy.textContent = item.text;
      return busy;
    }),
  );
}

/** 把新上传的文件合进附件列表：同一路径去重（原地替换），不叠重复 chip。 */
function mergeAttachments(state, incoming) {
  for (const item of incoming) {
    if (!item || typeof item.path !== 'string') continue;
    const at = state.attachments.findIndex((one) => one.path === item.path);
    if (at === -1) state.attachments.push(item);
    else state.attachments[at] = item;
  }
}

/**
 * 把文件上传到当前工作目录，成功后挂成 chip。
 *
 * 选完立刻上传，而不是等点发送才传：拖一个几十 MB 的包进来，如果等到发送那一步
 * 才发现传不上去，中间那段时间界面是零反馈的。代价是用户最终没发送就会留下
 * 孤儿文件——它们都落在 <cwd>/.icolink/uploads/ 下，不会散在工作目录里。
 */
async function uploadFiles(ctx, fileList) {
  const { state, ui, notify, errorText } = ctx;
  const files = [...(fileList || [])].filter((item) => item && item.name);
  if (!files.length || !ui.attachList) return;
  // 上传请求按发起时的项目/目录落盘（R2-11）：传输期间切换了就不许挂到新会话上。
  const scope = `${state.projectId || ''}|${state.cwd || ''}`;
  if (!Array.isArray(ctx.pendingUploads)) ctx.pendingUploads = [];
  const uploadId = `upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  ctx.pendingUploads.push({
    id: uploadId,
    text:
      files.length > 1
        ? t('正在上传 {n} 个文件…', { n: files.length })
        : t('正在上传 {name}…', { name: files[0].name }),
  });
  renderAttachments(ctx);
  try {
    const form = new FormData();
    // 字段顺序无所谓，但 cwd 必须带上：服务端要靠它走工作区白名单后才落盘。
    for (const file of files) form.append('file', file, file.name);
    form.append('cwd', state.cwd || '');
    const data = await apiUpload(ctx, form);
    if (`${state.projectId || ''}|${state.cwd || ''}` !== scope) {
      notify(t('项目或运行目录在传输期间已切换，这次上传没有加入当前会话。'), 'error');
      return;
    }
    mergeAttachments(state, data.files);
    if (data.skipped) {
      const reasons = data.skippedReasons || {};
      const why = [
        reasons.tooMany ? t('超出数量上限 {n} 个', { n: reasons.tooMany }) : '',
        reasons.tooLarge ? t('超过单文件大小上限 {n} 个', { n: reasons.tooLarge }) : '',
        reasons.unsafeName ? t('文件名不合法 {n} 个', { n: reasons.unsafeName }) : '',
      ]
        .filter(Boolean)
        .join('、');
      notify(
        why
          ? t('有 {n} 个文件没有上传：{why}', { n: data.skipped, why })
          : t('有 {n} 个文件没有上传。', { n: data.skipped }),
        'error',
      );
    }
  } catch (error) {
    // 401 已经切到启动页，背后的 toast 只会重复说一句。
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  } finally {
    const at = ctx.pendingUploads.findIndex((item) => item.id === uploadId);
    if (at !== -1) ctx.pendingUploads.splice(at, 1);
    renderAttachments(ctx);
  }
}

/* 「附件」按钮 = 文件 / 文件夹二选一。
 *
 * 浏览器的两个选择器互斥：`multiple` 只能选文件，`webkitdirectory` 只能选目录，
 * 没有一种能同时选两者。所以按钮弹出一个小菜单，选完立刻收起——并排摆两个
 * 同权重的按钮会让「附件」和「文件夹」看起来是两件事，其实是一件事。 */
function setAttachMenu(ctx, open) {
  const { ui } = ctx;
  if (!ui.attachMenu || !ui.attachBtn) return;
  ui.attachMenu.hidden = !open;
  (ui.attachToggle || ui.attachBtn)?.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.attachPicker?.classList.toggle('is-open', open);
  if (open) ui.attachMenu.querySelector('button:not([hidden]):not([disabled])')?.focus();
}

function bind(ctx) {
  const { ui } = ctx;
  // 主按钮直接开文件选择器（少一次点击）；箭头按钮才开「文件 / 文件夹」菜单。
  ui.attachBtn?.addEventListener('click', () => {
    setAttachMenu(ctx, false);
    ui.attachInput?.click();
  });
  ui.attachToggle?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAttachMenu(ctx, ui.attachMenu?.hidden !== false);
  });
  ui.attachToggle?.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && ui.attachMenu?.hidden !== false) {
      event.preventDefault();
      setAttachMenu(ctx, true);
    }
  });
  // R2-17：与运行「更多」菜单同一套键盘模型（方向键 / Home / End 循环）。
  ui.attachMenu?.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...ui.attachMenu.querySelectorAll('button:not([hidden]):not([disabled])')];
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement);
    let next = current;
    if (event.key === 'ArrowDown') next = (current + 1) % items.length;
    else if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next].focus();
  });
  ui.attachPicker?.addEventListener('focusout', (event) => {
    if (ui.attachMenu?.hidden !== false) return;
    if (event.relatedTarget instanceof Node && ui.attachPicker.contains(event.relatedTarget)) return;
    setAttachMenu(ctx, false);
  });
  ui.attachMenu?.addEventListener('click', (event) => {
    const item = event.target.closest('[data-act]');
    if (!item) return;
    setAttachMenu(ctx, false);
    // 菜单收起后再开选择器：某些平台上对话框会抢焦点，先收菜单才不会留个残影。
    if (item.dataset.act === 'dir') ui.attachDirInput?.click();
    else ui.attachInput?.click();
  });
  // 点别处、按 Esc、窗口失焦都要收：菜单悬在输入框上方，赖着不走会挡住正文。
  document.addEventListener('click', (event) => {
    if (!ui.attachPicker?.contains(event.target)) setAttachMenu(ctx, false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && ui.attachMenu?.hidden === false) {
      setAttachMenu(ctx, false);
      (ui.attachToggle || ui.attachBtn)?.focus();
    }
  });
  window.addEventListener('blur', () => setAttachMenu(ctx, false));

  // 选完必须清空 value：否则连着选同一个文件，change 不会再次触发。
  ui.attachInput?.addEventListener('change', () => {
    uploadFiles(ctx, ui.attachInput.files);
    ui.attachInput.value = '';
  });
  ui.attachDirInput?.addEventListener('change', () => {
    uploadFiles(ctx, ui.attachDirInput.files);
    ui.attachDirInput.value = '';
  });

  // 拖拽：整窗接收。用 dragenter 计数而不是 dragleave 直接关，是因为
  // 鼠标划过子元素时会先触发一次 leave，直接关会让高亮一闪一闪。
  // 只有停在会话视图、没有弹窗挡住、舞台可见时才接收文件（R2-32）：其它位置
  // 仍然 preventDefault 阻止 Electron 把文件当导航打开，但不静默上传。
  let depth = 0;
  const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
  const highlight = (on) => ui.composer?.classList.toggle('is-dropping', on);
  const acceptsDrop = () => {
    if (document.body.dataset.view !== 'sessions') return false;
    if (document.querySelector('dialog[open]')) return false;
    return Boolean(ui.stage && !ui.stage.hidden);
  };
  window.addEventListener('dragenter', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (!acceptsDrop()) return;
    depth += 1;
    highlight(true);
  });
  window.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    // 不拦掉这个，Electron 会把文件当导航目标直接打开。
    event.preventDefault();
    if (!acceptsDrop()) return;
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!carriesFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (!depth || !acceptsDrop()) highlight(false);
  });
  window.addEventListener('drop', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    highlight(false);
    if (!acceptsDrop()) return;
    uploadFiles(ctx, event.dataTransfer?.files);
  });
}

function envPair(ctx, label, value) {
  const make = elem;
  const wrap = make('div', 'env-pair');
  wrap.append(make('dt', '', label), make('dd', '', value));
  return wrap;
}

/** 隔离结论与提醒：强制/优先但本机无机制时说明会发生什么。 */
function envIsolation(mode, best) {
  if (mode === 'required') {
    return {
      isolation: best ? t('强制 · {mechanism}', { mechanism: best }) : t('强制 · 本机不可用'),
      warning: best ? '' : t('设置要求强制沙箱，但本机没有可用机制：启动会被拒绝，而不是裸跑。'),
    };
  }
  if (mode === 'prefer') {
    return {
      isolation: best ? t('优先 · {mechanism}', { mechanism: best }) : t('优先 · 本机不可用'),
      warning: best ? '' : t('设置优先沙箱，但本机没有可用机制：这次会按未隔离运行。'),
    };
  }
  return { isolation: t('未启用'), warning: '' };
}

function envNetworkLabel(mode, best, sandbox) {
  if (mode === 'off' || !best) return t('沙箱未启用，不受控');
  return sandbox.allowNetwork === false ? t('禁止') : t('允许');
}

function envBudgetParts(settings) {
  const budget = settings.budget?.limits || {};
  const parts = [];
  if (Number(budget.maxDurationMs) > 0) {
    parts.push(t('{m} 分钟', { m: Math.round(Number(budget.maxDurationMs) / 60000) }));
  }
  return parts;
}

function envWarnings(state, undetected, isolationWarning) {
  const warnings = [];
  if (isolationWarning) warnings.push(isolationWarning);
  if (state.fullAccess) warnings.push(t('本次勾选了完全访问：会绕过工作区限制与沙箱，跑完即失效。'));
  if (undetected.length) {
    warnings.push(t('这些执行者未检测到：{list}', { list: undetected.map((item) => item.id).join('、') }));
  }
  if (!state.cwd) warnings.push(t('还没有设置运行目录：发送前会要求选择。'));
  return warnings;
}

function envFacts(facts) {
  return [
    [t('项目'), facts.project?.name || t('全部运行')],
    [t('运行目录'), facts.state.cwd || t('未选择')],
    [
      t('执行者'),
      facts.harnesses.length ? facts.harnesses.map((item) => item.name || item.id).join(' + ') : t('未选择'),
    ],
    [t('协作模式'), String(facts.modeName)],
    [t('工作区限制'), facts.roots.length ? t('{n} 个根目录', { n: facts.roots.length }) : t('跟随全局')],
    [t('系统级沙箱'), facts.isolation],
    [t('网络访问'), facts.network],
    [t('完全访问'), facts.state.fullAccess ? t('是') : t('否')],
    [t('任务预算'), facts.budgetParts.length ? facts.budgetParts.join(' · ') : t('未设置上限')],
    [t('最大并发'), String(facts.settings.maxConcurrent || 6)],
  ];
}

/**
 * 执行环境摘要（UI-04）。
 *
 * 说的是「这一次实际会以什么权限跑」，不是设置页里选了什么：
 * 例如设置要求强制沙箱但本机没有机制，这里必须显示「会被拒绝」而不是「已隔离」。
 */
function renderEnvSummary(ctx) {
  const { state, ui, selectedHarnesses } = ctx;
  if (!ui.envGrid) return;
  const settings = state.settings || {};
  const project = state.projects.find((item) => item.id === state.projectId) || null;
  const harnesses = selectedHarnesses();
  const undetected = harnesses.filter((item) => item.detected === false);
  const sandbox = settings.sandbox || {};
  const best = state.sandbox?.best || '';
  const mode = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  const { isolation, warning } = envIsolation(mode, best);
  const warnings = envWarnings(state, undetected, warning);
  const roots = (project?.allowedRoots || []).length ? project.allowedRoots : settings.workspaceRoots || [];
  const budgetParts = envBudgetParts(settings);
  const network = envNetworkLabel(mode, best, sandbox);
  const modeName = state.modes.find((item) => item.id === state.mode)?.name || state.mode;
  const facts = envFacts({
    state,
    settings,
    project,
    harnesses,
    roots,
    isolation,
    network,
    budgetParts,
    modeName,
  });

  ui.envGrid.replaceChildren(...facts.map(([label, value]) => envPair(ctx, label, value)));
  ui.envWarnings.replaceChildren(
    ...warnings.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
  ui.envWarnings.hidden = warnings.length === 0;
  if (ui.envFlag) {
    ui.envFlag.hidden = warnings.length === 0;
    ui.envFlag.textContent = warnings.length ? t('{n} 条提醒', { n: warnings.length }) : '';
  }
  if (ui.envBrief) {
    ui.envBrief.textContent = [
      project?.name || t('全部运行'),
      harnesses.length ? t('{n} 个执行者', { n: harnesses.length }) : t('未选执行者'),
      isolation,
    ].join(' · ');
  }
  // 有风险时自动展开一次；用户自己收起后不再抢回焦点。
  if (warnings.length && !envAutoOpened) {
    ui.envSummary.open = true;
    envAutoOpened = true;
  }
}

/** 选中了但没有凭据的 Harness：能启动，但一定会被模型服务拒绝。 */
function authBlocked(ctx) {
  return ctx.selectedHarnesses().filter((harness) => harness.authStatus === 'missing');
}

/**
 * 只有全都没凭据时才拦发送；只要还有能跑的就放行，
 * 免得一个还没登录的 WorkBuddy 把整批协作卡死。
 */
function blockedNote(blocked) {
  if (!blocked.length) return '';
  return t('{names} 尚未就绪，这一轮可能拿不到结果。', {
    names: blocked.map((item) => item.name).join('、'),
  });
}

/**
 * 指令台上方那一行：只说「现在挡住你的事」，不再复述模式机制——
 * 模式怎么跑已经用大字号写在窗口中央，两处重复只会让界面处处是字。
 * 一切正常时返回空串，整行不占高度。
 */
function composerHint(ctx) {
  const { state, isRunActive, selectedHarnesses } = ctx;
  // 有会话在跑时，最该说清楚的是「为什么发不出去」。正看着它的话上面标题已经写着
  // 运行中，不必重复；翻到别处时才需要解释，并顺手指出回哪儿。
  if (isRunActive() && (!state.run || state.run.id !== state.liveRunId)) {
    return t('另一个会话还在运行：可以先停止它，或者在最近记录里点回那一条。');
  }
  const count = selectedHarnesses().length;
  const blocked = authBlocked(ctx);
  if (!count) return t('先在左侧勾选参与协作的 Harness。');
  if (blocked.length === count) {
    // authHint 是一整句说明，塞进「先补齐 …」里读不通；这里只认真正的凭据名。
    const allLogin = blocked.every((item) => !item.needsKey?.length && item.authMode === 'login');
    const allEnv = blocked.every((item) => item.needsKey?.length);
    if (allEnv) {
      const keys = [...new Set(blocked.map((item) => item.needsKey[0]))];
      if (keys.length === 1) return t('选中的 {n} 个都还没就绪，先补齐 {key}。', { n: count, key: keys[0] });
      return t('选中的 {n} 个都还没就绪，先补齐各自的凭据。', { n: count });
    }
    // 混合认证方式时不能拿第一个人代表所有人：登录完它，另一个缺 key 的仍然跑不了。
    if (allLogin) return t('选中的 {n} 个都还没登录，先在详情页完成登录。', { n: count });
    return t('选中的 {n} 个都还没就绪，先在详情页完成配置。', { n: count });
  }
  return blockedNote(blocked);
}

function refreshComposer(ctx) {
  const { state, ui, selectedHarnesses, canSend, isRunActive, basename, renderEmpty, syncRunControls } = ctx;
  const count = selectedHarnesses().length;
  const effectiveSynth = state.synthesize && count > 1;

  // 切换项目（R2-11）：旧项目目录下传的附件不属于新项目，发送时会被服务端当「未纳入」。
  // 清掉并说出来，而不是把旧 chip 留在输入区静默混用。
  const projectKey = state.projectId || '';
  if (ctx.attachmentsProject !== undefined && ctx.attachmentsProject !== projectKey) {
    const dropped = state.attachments.length;
    if (dropped) {
      state.attachments = [];
      renderAttachments(ctx);
      ctx.notify?.(t('切换项目后已清空旧项目的附件（{n} 个）。', { n: dropped }));
    }
  }
  ctx.attachmentsProject = projectKey;

  ui.selectionChip.textContent = count ? t('已选 {n}', { n: count }) : t('未选择');
  if (ui.setupBrief) {
    const modeName = state.modes.find((item) => item.id === state.mode)?.name || state.mode;
    ui.setupBrief.textContent = t('{mode} · 已选 {n}', { mode: t(modeName), n: count });
  }
  const hint = composerHint(ctx);
  ui.modeHint.textContent = hint;
  ui.modeHint.hidden = !hint;
  ui.cwdLabel.textContent = state.cwd
    ? state.cwd.length <= 26
      ? state.cwd
      : basename(state.cwd)
    : t('选择目录');
  ui.cwdBtn.title = state.cwd ? t('运行目录：{path}', { path: state.cwd }) : t('设置运行目录与授权目录');

  const needsRounds = state.mode === 'roundtable';
  ui.roundsField.hidden = !needsRounds;
  if (needsRounds) ui.roundsInput.value = String(state.rounds);

  // 接力的最后一棒就是成品，服务端不会再跑一次汇总，所以这个开关对它没有意义。
  ui.synthField.hidden = state.mode === 'relay';

  ui.synthToggle.checked = effectiveSynth;
  ui.synthToggle.disabled = count < 2;
  renderSynthBy(ctx, effectiveSynth, count);

  // 完全访问只对本次任务有效：设置里允许才会露出这个开关，勾选状态存在
  // state 里而不写回 settings；发送成功后自动清掉，下一条任务从关闭开始。
  const allowFull = state.settings?.allowFullAccess === true;
  ui.fullAccessField.hidden = !allowFull;
  if (!allowFull) state.fullAccess = false;
  ui.fullAccessToggle.checked = allowFull && state.fullAccess === true;

  // 执行选项整组：四项全被藏掉时连分组标题一起收起，不留一条空行。
  if (ui.composerOptions) {
    ui.composerOptions.hidden =
      ui.synthField.hidden && ui.synthByField.hidden && ui.roundsField.hidden && ui.fullAccessField.hidden;
  }

  ui.sendBtn.disabled = !canSend();
  ui.sendBtn.setAttribute('aria-busy', state.busy ? 'true' : 'false');
  ui.sendLabel.textContent = state.busy ? t('发送中…') : isRunActive() ? t('运行中') : t('发送');
  renderContinueNote(ctx);
  renderSendScope(ctx, count);

  renderEnvSummary(ctx);
  renderEmpty();
  syncRunControls();
}

/**
 * 同一话题的下一轮：屏幕上是一条已结束的运行时，发送会接着它往下讲。
 * 在发送按钮旁明说「继续第 N 轮对话」，并提示换话题点左侧「新建会话」。
 */
function renderContinueNote(ctx) {
  const { state, ui, isRunActive } = ctx;
  if (!ui.continueNote) return;
  const continuing = Boolean(state.run) && !isRunActive() && !state.busy;
  ui.continueNote.hidden = !continuing;
  if (!continuing) {
    ui.continueNote.textContent = '';
    ui.continueNote.title = '';
    return;
  }
  const ownTurn = Number(state.run.turn) > 0 ? Number(state.run.turn) : 1;
  const next = Math.max(ownTurn, Number(state.threadLatestTurn) || 0) + 1;
  ui.continueNote.textContent = t('继续第 {n} 轮对话', { n: next });
  ui.continueNote.title = t('发送后会接着这个话题聊，不会新开话题；要换话题请点左侧「新建会话」。');
}

/**
 * 发送范围提示（R2-33）：首次默认已勾选全部可用 Harness，广播模式下一键就是并行发 N 份。
 * 把范围写在发送按钮旁（并作为按钮的 aria-describedby），而不是让用户事后才发现。
 */
function renderSendScope(ctx, count) {
  const { state, ui } = ctx;
  const scope = ui.sendScope;
  if (!scope) return;
  if (count < 2) {
    scope.hidden = true;
    scope.textContent = '';
    scope.title = '';
    ui.sendBtn.removeAttribute('aria-describedby');
    return;
  }
  const text =
    state.mode === 'broadcast'
      ? t('将并行发送给 {n} 个 Harness', { n: count })
      : t('将发送给 {n} 个 Harness', { n: count });
  scope.textContent = text;
  scope.title = text;
  scope.hidden = false;
  ui.sendBtn.setAttribute('aria-describedby', 'send-scope');
}

/**
 * 「由谁汇总」下拉。
 *
 * 默认留空＝自动（第一个真正发过言的参与者），因为用户多半不关心是谁收口；
 * 但圆桌里各家风格差得远，想指定一个更稳的收口人也该给得出来。
 *
 * 选项只在「选中的 Harness 变了」时重建：每次 refreshComposer 都重建会把
 * 用户刚点下的选择清回自动。
 */
function renderSynthBy(ctx, enabled, count) {
  const { state, ui, selectedHarnesses } = ctx;
  const usable = enabled && count > 1 && state.mode !== 'relay';
  ui.synthByField.hidden = !usable;
  if (!usable) return;

  const list = selectedHarnesses();
  const key = list.map((harness) => harness.id).join(',');
  if (ui.synthBy.dataset.key !== key) {
    ui.synthBy.dataset.key = key;
    const make = elem;
    const frag = document.createDocumentFragment();
    const auto = make('option', null, t('自动'));
    auto.value = '';
    frag.append(auto);
    for (const harness of list) {
      const option = make('option', null, harness.name);
      option.value = harness.id;
      frag.append(option);
    }
    ui.synthBy.replaceChildren(frag);
  }

  // 指定的那个人被取消勾选时回落到自动，别把一个不在场的人写进请求。
  if (state.synthesizerId && !list.some((harness) => harness.id === state.synthesizerId)) {
    state.synthesizerId = '';
  }
  ui.synthBy.value = state.synthesizerId;
}
