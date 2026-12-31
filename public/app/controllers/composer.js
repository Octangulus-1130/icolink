/* icolink · 输入区（附件 / composer 状态）
   附件上传与 chip 列表、发送按钮与模式相关字段的刷新。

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
      const audioVideo = item.mediaCategory === 'audio' || item.mediaCategory === 'video';
      if (audioVideo && item.textStatus !== 'extracted') {
        const note = make('span', 'attach-chip-note', t('音视频暂不支持，请先转成文本'));
        note.title = item.guidance || '';
        chip.append(note);
      } else if (label && item.textStatus !== 'text') {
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
  const scope = state.cwd || '';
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
    if ((state.cwd || '') !== scope) {
      notify(t('工作目录在传输期间已切换，这次上传没有加入当前会话。'), 'error');
      return;
    }
    mergeAttachments(state, data.files);
    // P2-3：上传响应带 OCR 引擎探测摘要（不自动下载安装）。
    if (data.ocr && data.ocr.available === false) {
      notify(
        t(
          '未检测到 OCR 引擎（tesseract），图片不会自动识别文字；可自行安装并加入 PATH 后重试（不会自动下载）。',
        ),
      );
    }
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
  ui.attachBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  ui.attachPicker?.classList.toggle('is-open', open);
  if (open) ui.attachMenu.querySelector('button:not([hidden]):not([disabled])')?.focus();
}

function bind(ctx) {
  const { ui } = ctx;
  // 附件只有一个「+」图标：点开小菜单选择文件或文件夹。
  ui.attachBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAttachMenu(ctx, ui.attachMenu?.hidden !== false);
  });
  ui.attachBtn?.addEventListener('keydown', (event) => {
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
      ui.attachBtn?.focus();
    }
  });
  window.addEventListener('blur', () => setAttachMenu(ctx, false));
  ui.composerScope?.addEventListener('click', (event) => {
    const btn = event.target.closest?.('[data-action="clear-scope"]');
    if (!btn) return;
    event.stopPropagation();
    ctx.clearDraftSelection?.();
  });
  // G2.3：本次完全访问单次开关（只有全局允许时才显示）；勾选只改变本次意图，
  // 发送按钮文案同步变为「确认以完全访问发送」，无需弹窗二次确认。
  ui.fullAccessToggle?.addEventListener('change', () => {
    ctx.state.fullAccess = ui.fullAccessToggle.checked === true;
    refreshComposer(ctx);
  });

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
    if (document.querySelector('.r5-drawer:not([hidden])')) return false;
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
  const { state, selectedHarnesses } = ctx;
  // P1-2：多会话并行后不再因为别的会话在跑就禁用发送。若有正在运行的会话
  // 不在当前舞台，提示可以切换查看/停止，也说明继续发送会新开一条会话。
  const active = state.activeRuns instanceof Map ? [...state.activeRuns.keys()] : [];
  const others = active.filter((id) => id !== state.run?.id);
  if (others.length) {
    return t('另有 {n} 个会话正在运行；可在侧栏切换查看或停止，继续发送会新开一条会话。', {
      n: others.length,
    });
  }
  const count = selectedHarnesses().length;
  const blocked = authBlocked(ctx);
  if (!count) return t('请先选择参与协作的 Harness。');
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

/** 输入区外壳状态：模型选择按钮文案/警示、空会话底部停靠布局。 */
function modelTriggerLabel(ctx, count) {
  const { state, selectedHarnesses } = ctx;
  if (!count) return t('模型 · 未选');
  if (!state.selectionManual) return t('模型 · 自动');
  if (count === 1) {
    const name = selectedHarnesses()[0]?.name || '';
    return name ? t('模型 · {name}', { name }) : t('模型 · 已选 1');
  }
  return t('模型 · 已选 {n}', { n: count });
}

function renderComposerChrome(ctx, count, allowedCount) {
  const { state, ui } = ctx;
  if (ui.harnessPickerLabel) {
    const label = modelTriggerLabel(ctx, count);
    ui.harnessPickerLabel.textContent = label;
    const hint = t('{label}，点击选择模型', { label });
    ui.harnessPickerBtn?.setAttribute('aria-label', hint);
    if (ui.harnessPickerBtn) ui.harnessPickerBtn.title = hint;
  }
  ui.harnessPickerBtn?.classList.toggle('is-warn', count === 0 || allowedCount === 0);
  renderDraftScope(ctx);
  // 空会话（还没有选中任何运行、没有待恢复/并行运行）走居中极简输入区；
  // 有运行、活跃会话或恢复条时回到线程视图，避免它们被空会话布局藏掉。
  const planVisible = Boolean(state.draftPlan && state.draftPlan.phase !== 'abandoned');
  const empty =
    !state.run &&
    !planVisible &&
    !(state.activeRuns?.size > 0) &&
    !(Array.isArray(state.recoveryEntries) && state.recoveryEntries.length > 0);
  ui.window?.classList.toggle('is-empty-session', empty);
}

// eslint-disable-next-line complexity -- 输入区状态包含附件、完全访问、规划取消与运行控制，集中同步避免多处漂移。
function refreshComposer(ctx) {
  const { state, ui, selectedHarnesses, canSend, renderEmpty, syncRunControls } = ctx;
  const count = selectedHarnesses().length;
  const allowedCount = selectedHarnesses().filter((h) => h.authStatus !== 'missing').length;

  // 切换工作目录（R2-11）：旧目录下传的附件不属于新目录，发送时会被服务端当「未纳入」。
  // 清掉并说出来，而不是把旧 chip 留在输入区静默混用。
  const scopeKey = state.cwd || '';
  if (ctx.attachmentsCwd !== undefined && ctx.attachmentsCwd !== scopeKey) {
    const dropped = state.attachments.length;
    if (dropped) {
      state.attachments = [];
      renderAttachments(ctx);
      ctx.notify?.(t('切换工作目录后已清空旧的附件（{n} 个）。', { n: dropped }));
    }
  }
  ctx.attachmentsCwd = scopeKey;

  renderComposerChrome(ctx, count, allowedCount);
  const hint = composerHint(ctx);
  ui.modeHint.textContent = hint;
  ui.modeHint.hidden = !hint;
  renderSideCwd(ctx);
  // 运行中/全局关闭时隐藏，发送成功或切到运行态即复位为关闭，体现「单次」。
  const activeRun = typeof ctx.isRunActive === 'function' ? ctx.isRunActive() : false;
  const allowFullAccess = state.settings?.allowFullAccess === true;
  const showFullAccess = allowFullAccess && !activeRun;
  if (!showFullAccess) {
    state.fullAccess = false;
  }
  if (ui.fullAccessWrap) ui.fullAccessWrap.hidden = !showFullAccess;
  if (ui.fullAccessToggle) {
    ui.fullAccessToggle.checked = showFullAccess && state.fullAccess === true;
    ui.fullAccessToggle.disabled = !showFullAccess || state.busy === true;
    ui.fullAccessToggle.setAttribute('aria-label', t('本次完全访问'));
  }
  if (ui.fullAccessNote) {
    const on = showFullAccess && state.fullAccess === true;
    ui.fullAccessNote.hidden = !on;
    ui.fullAccessNote.textContent = on ? t('本次任务可绕过工作目录范围与沙箱，仅本次有效。') : '';
  }
  const planning = state.draftPlan?.phase === 'submitting';
  if (ui.sendBtn) {
    ui.sendBtn.classList.toggle('is-full-access', showFullAccess && state.fullAccess === true);
    ui.sendBtn.classList.toggle('is-cancel', planning);
  }
  // G4.1：规划中发送位切换为「取消规划」；点击由 run-stream 路由到 planCard.cancelPlanning。
  ui.sendBtn.disabled = planning ? false : !canSend();
  ui.sendBtn.setAttribute('aria-busy', planning ? 'false' : state.busy ? 'true' : 'false');
  ui.sendBtn.title = planning ? t('取消正在进行的规划') : '';
  // 空闲显示「发送」；规划中切换为取消；勾选完全访问后按钮改为明确的确认文案；运行中由 syncRunControls 控制主按钮「停止」。
  ui.sendLabel.textContent = planning
    ? t('取消规划')
    : state.busy
      ? t('发送中…')
      : showFullAccess && state.fullAccess === true
        ? t('确认以完全访问发送')
        : t('发送');
  renderContinueNote(ctx);
  ctx.refreshPreflight?.();

  renderEmpty();
  syncRunControls();
}

/** 侧栏底部/Workbench 工作目录：只显示目录名，完整路径放 title。 */
function renderSideCwd(ctx) {
  const { state, ui, basename } = ctx;
  const name = state.cwd ? basename(state.cwd) || state.cwd : '';
  if (ui.cwdLabel) {
    ui.cwdLabel.textContent = name || t('选择工作目录');
  }
  if (ui.cwdBtn) {
    ui.cwdBtn.title = state.cwd ? t('工作目录：{path}', { path: state.cwd }) : t('设置工作目录');
  }
  if (ui.wbCwd) {
    ui.wbCwd.hidden = !name;
    ui.wbCwd.title = state.cwd || '';
  }
  if (ui.wbCwdLabel) ui.wbCwdLabel.textContent = name;
}

/** 活跃草稿时显示极简「作用于：节点名 ×」chip（复用底部 composer，不新增输入框）。 */
function draftEditingActive(state) {
  const p = state.draftPlan;
  if (!p) return false;
  if (p.phase && p.phase !== 'draft_ready') return false;
  if (!p.draft?.id) return false;
  return ['draft', 'confirmed', 'modified'].includes(p.draft.status || 'draft');
}

function renderDraftScope(ctx) {
  const { state, ui } = ctx;
  const host = ui.composerScope;
  if (!host) return;
  const active = draftEditingActive(state);
  const draft = state.draftPlan?.draft || null;
  const nodeId = active ? state.draftSelectedNodeId || '' : '';
  const node = nodeId ? (draft?.graph?.tasks || []).find((item) => item.id === nodeId) : null;
  if (!active || !node) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  host.dataset.nodeId = node.id;
  const chip = document.createElement('span');
  chip.className = 'composer-scope-chip';
  const label = document.createElement('span');
  label.className = 'composer-scope-label';
  label.textContent = t('作用于：{name}', { name: node.title || node.id });
  label.title = t('作用于：{name}', { name: node.title || node.id });
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'composer-scope-clear';
  clear.dataset.action = 'clear-scope';
  clear.textContent = '×';
  clear.setAttribute('aria-label', t('清除选中节点'));
  clear.title = t('清除选中节点');
  chip.append(label, clear);
  host.replaceChildren(chip);
}

function renderContinueNote(ctx) {
  const { state, ui, isRunActive } = ctx;
  if (!ui.continueNote) return;
  const activeDraft = draftEditingActive(state);
  const running = isRunActive();
  const continuing = Boolean(state.run) && !running && !state.busy;
  ui.continueNote.hidden = !continuing;
  const defaultPlaceholder = t('描述任务…');
  if (running) {
    ui.continueNote.textContent = '';
    ui.continueNote.title = '';
    if (ui.prompt) ui.prompt.placeholder = t('可继续追问或调整要求…');
    return;
  }
  if (activeDraft && !state.run) {
    ui.continueNote.textContent = t('可描述如何修改草稿，或直接说下一步任务');
    ui.continueNote.title = '';
    if (ui.prompt) ui.prompt.placeholder = t('可描述如何修改草稿，或直接说下一步任务');
    return;
  }
  if (!continuing) {
    ui.continueNote.textContent = '';
    ui.continueNote.title = '';
    if (ui.prompt) {
      ui.prompt.placeholder = activeDraft ? t('可描述如何修改草稿，或直接说下一步任务') : defaultPlaceholder;
    }
    return;
  }
  const ownTurn = Number(state.run.turn) > 0 ? Number(state.run.turn) : 1;
  const next = Math.max(ownTurn, Number(state.threadLatestTurn) || 0) + 1;
  // 续写语义放进输入区占位符与屏幕阅读器提示，不再在输入区上方堆胶囊。
  ui.continueNote.textContent = t('继续第 {n} 轮对话', { n: next });
  ui.continueNote.title = t('发送后会接着这个话题聊，不会新开话题；要换话题请点侧栏顶部「+」新建会话。');
  if (ui.prompt) {
    ui.prompt.placeholder = activeDraft
      ? t('可描述如何修改草稿，或直接说下一步任务')
      : t('继续第 {n} 轮对话，描述下一步…', { n: next });
  }
}
