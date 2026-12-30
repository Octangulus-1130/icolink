/* eslint-disable complexity, max-lines -- 运行流事件分发/加载按状态与事件类型分支，集中便于核对清理逻辑；含 H2 运行中追问收尾态。 */
/* icolink · 运行流：发起、跟随、停止
   POST /api/run 之后的整条生命周期都在这里：建立 SSE、增量落进频道卡片、
   断线改轮询、取消、从历史加载一次运行、共享黑板的轮询。

   这里最需要小心的是「谁在被跟随」。state.stream / state.pollTimer 是单例，
   任何一次换台都必须先 stopStream()，否则旧连接会把新会话的内容写进旧卡片。
   这些都是从 app.js 原样搬过来的，行为没有改。 */

import { t } from '../../i18n.js';
import { participantCount } from '../../run-views.js';
import { projectIdForCwd } from '../../project-scope.js';
import { elem, openSheet } from '../dom.js';
import { noteBackgroundError } from '../action-runner.js';

let ui;
let state;
let api;
let toast;
let errText;
let askConfirm;
let TERMINAL;
let canSend;
let selectedHarnesses;
let rememberRun;
let renderHistory;
let autosizePrompt;
let setMode;
let normalizeModeId;
let showBoot;
let syncRunControls;
let composerController;
let adoptLiveRun;
let runViewController;
let channelsController;
let syncThreadContext = () => {};
let confirmBudgetDetail = () => '';
let refreshRunScope = () => {};
let onStreamEvent = () => {};
let tryDraftCommand = () => ({ handled: false });
let onRunShown = () => {};
let onRunCleared = () => {};
let onStreamStart = () => {};
let planCard = null;
// 跨进程取消的等待循环去重：同一条 run 只留一个轮询。
const cancelWatches = new Set();
// 黑板打开/关闭的代号（R2-22）：首次读取回来时若已关闭或又打开过，就不再起轮询。
let boardSeq = 0;

export function createRunStreamController(ctx) {
  ({ ui, state, TERMINAL, composerController, runViewController, channelsController } = ctx);
  api = ctx.request;
  toast = ctx.notify;
  errText = ctx.errorText;
  askConfirm = ctx.askConfirm;
  canSend = ctx.canSend;
  selectedHarnesses = ctx.selectedHarnesses;
  rememberRun = ctx.rememberRun;
  renderHistory = ctx.renderHistory;
  autosizePrompt = ctx.autosizePrompt;
  setMode = ctx.setMode;
  normalizeModeId = ctx.normalizeModeId;
  showBoot = ctx.showBoot;
  syncRunControls = ctx.syncRunControls;
  adoptLiveRun = ctx.adoptLiveRun;
  syncThreadContext = typeof ctx.syncThreadContext === 'function' ? ctx.syncThreadContext : () => {};
  confirmBudgetDetail = typeof ctx.confirmBudgetDetail === 'function' ? ctx.confirmBudgetDetail : () => '';
  refreshRunScope = typeof ctx.refreshRunScope === 'function' ? ctx.refreshRunScope : () => {};
  onStreamEvent = typeof ctx.onStreamEvent === 'function' ? ctx.onStreamEvent : () => {};
  tryDraftCommand =
    typeof ctx.tryDraftCommand === 'function' ? ctx.tryDraftCommand : () => ({ handled: false });
  onRunShown = typeof ctx.onRunShown === 'function' ? ctx.onRunShown : () => {};
  onRunCleared = typeof ctx.onRunCleared === 'function' ? ctx.onRunCleared : () => {};
  onStreamStart = typeof ctx.onStreamStart === 'function' ? ctx.onStreamStart : () => {};
  planCard = ctx.planCard || null;
  return {
    send,
    beginRun,
    hydrateThread,
    resetStage,
    followRun,
    stopStream,
    cancelRun,
    loadRun,
    openBoard,
    closeBoard,
    refreshBoard,
    stopBoardRefresh,
    refreshActiveRun,
  };
}

function resetStage() {
  onRunCleared();
  // 台上这一幕要被换掉了，任何还在飞的 loadRun 立刻作废：否则它回来之后会
  // 把刚发起的新会话覆盖成那份旧存档。
  state.loadSeq += 1;
  stopStream();
  channelsController.cancelPendingRenders?.();
  state.channels.clear();
  state.synth = null;
  state.synthOpened = false;
  state.synthTouched = false;
  state.run = null;
  state.currentRunId = null;
  state.threadTurns = [];
  state.threadLatestTurn = 0;
  state.threadKey = '';
  state.runBudgetUsage = null;
  state.settled = false;
  state.cancelPending = false;

  channelsController.resetThread();
  channelsController.resetCitations?.();
  syncThreadContext(null);
  ui.channels.replaceChildren();
  ui.channels.hidden = true;
  // 舞台现在自身可滚动（矮窗口下概况+tabs 可能高于可视区）：换会话、
  // 打开另一条历史时必须回到顶部，否则新会话一进来就停在中段甚至空白处。
  if (ui.stage) ui.stage.scrollTop = 0;
  // 任务/时间线跟着这一次运行走：换会话就收起来，别把上一份图留在台上。
  if (ui.runTasks) ui.runTasks.replaceChildren();
  if (ui.roDetails) {
    ui.roDetails.hidden = true;
    ui.roDetails.open = false;
  }
  if (ui.roDetailsCount) ui.roDetailsCount.textContent = '';
  runViewController.resetRenderCaches?.();
  ui.emptyState.hidden = false;
  ui.synthesis.hidden = true;
  ui.synthesis.open = false;
  ui.synthBody.replaceChildren();
  ui.synthMeta.textContent = '';
  ui.copySynth.disabled = true;
  for (const node of [ui.synthView, ui.synthRaw, ui.synthDownload]) {
    if (node) node.disabled = true;
  }
  ui.stopBtn.hidden = true;
  // 上一次运行的概况卡与预算条也属于「台上这一幕」：空状态上方还挂着旧数字，
  // 「查看已有产物」点下去也无处可去（R2-02）。
  if (ui.runOverview) ui.runOverview.hidden = true;
  if (ui.budgetStrip) {
    ui.budgetStrip.hidden = true;
    ui.budgetStrip.replaceChildren();
  }
  // 运行级动作全部收起：新会话还没有成果、没有工作空间，也没有可导出的东西。
  for (const node of [
    ui.qualityBtn,
    ui.decisionBtn,
    ui.artifactsBtn,
    ui.resumeBtn,
    ui.rerunStepsBtn,
    ui.saveTemplateBtn,
    ui.branchBtn,
    ui.boardBtn,
    ui.workspaceBtn,
    ui.exportBtn,
    ui.evidenceBtn,
    ui.runMore,
    ui.runMoreMenu,
  ]) {
    if (node) node.hidden = true;
  }
  ui.runMoreBtn?.setAttribute('aria-expanded', 'false');
  ui.runTitle.textContent = t('新会话');
  ui.runTitle.title = '';
  ui.runSubtitle.textContent = '';
  ui.runProgress.hidden = true;
  ui.runProgress.textContent = '';
}

function beginRun(run) {
  resetStage();
  state.run = run;
  state.currentRunId = run.id;
  // 先进列表再画：这一条马上就会出现在侧栏顶部，运行期间随时能点回去。
  rememberRun(run);
  runViewController.applyRun(run);
  renderHistory();
  syncThreadContext(run);
  onRunShown(run);
}

/**
 * 取回同一话题此前各轮（打开第 2 轮起的历史会话 / 重载接回运行）。
 *
 * 拉取是异步的：期间用户可能已经切换到别的会话，回来时代号或 currentRunId
 * 对不上就丢弃，不能把别人的历史铺到当前舞台上。
 */
async function hydrateThread(runId) {
  const run = state.run;
  if (!run || run.id !== runId) return;
  const ownTurn = Number(run.turn) > 0 ? Number(run.turn) : 1;
  if (ownTurn <= 1) {
    state.threadTurns = [];
    state.threadLatestTurn = Math.max(ownTurn, Number(state.threadLatestTurn) || 0);
    channelsController.renderThread();
    composerController.refresh();
    return;
  }
  const seq = state.loadSeq;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(runId)}/thread`);
    if (state.loadSeq !== seq || state.currentRunId !== runId) return;
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    state.threadTurns = turns.filter((item) => item?.run && item.run.id !== runId);
    // 打开的是旧轮次时，屏幕上这一轮不是话题最新一轮：下一次发送会追加在
    // 最新一轮之后，提示里的「继续第 N 轮」要按话题实际最新轮次算。
    state.threadLatestTurn = Number(data?.latestTurn) > 0 ? Number(data.latestTurn) : ownTurn;
    channelsController.renderThread();
    runViewController.updateHeader(state.run);
    composerController.refresh();
    syncThreadContext(state.run);
  } catch (error) {
    noteBackgroundError('话题历史加载', error);
  }
}

function consumeDraftCommand(prompt) {
  const result = tryDraftCommand(prompt);
  if (!result || !result.handled) return false;
  if (result.ok) {
    ui.prompt.value = '';
    autosizePrompt();
    composerController.refresh();
  }
  return true;
}

async function sendFollowup(prompt) {
  const activeId = state.run?.id || '';
  if (!activeId || !planCard?.beginFollowup) return false;
  state.busy = true;
  composerController.refresh();
  planCard.beginFollowup(prompt);
  const harnessIds = selectedHarnesses().map((harness) => harness.id);
  const materials = state.attachments.map((file) => ({
    path: file.path,
    name: file.name,
    sha256: file.sha256 || '',
    textPath: file.textPath || '',
    textStatus: file.textStatus || '',
    kind: file.kind || '',
    mediaCategory: file.mediaCategory || '',
    mediaType: file.mediaType || '',
  }));
  const requestId = `fu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(activeId)}/followup`, {
      method: 'POST',
      body: {
        instruction: prompt,
        requestId,
        ...(harnessIds.length ? { harnessIds } : {}),
        ...(materials.length ? { materials } : {}),
      },
      timeout: 120_000,
    });
    // 请求在途时用户可能已切换历史会话/新建会话：旧响应不得覆盖当前舞台。
    if (state.run?.id !== activeId) return false;
    ui.prompt.value = '';
    autosizePrompt();
    state.attachments = [];
    composerController.renderAttachments();
    const oldRun = data?.sourceRun || (data?.mode === 'continue' ? data?.run : null);
    if (oldRun?.id && state.run?.id === oldRun.id) {
      stopStream();
      runViewController.applyRun(oldRun);
      runViewController.settleRunUI(oldRun, { silent: true });
    }
    planCard.applyFollowupResult(data);
    return true;
  } catch (error) {
    if (state.run?.id !== activeId) return false;
    if (error?.code !== 'unauthorized') {
      const message = errText(error);
      planCard.failFollowup(prompt, message);
      toast(message, 'error');
    }
    return false;
  } finally {
    state.busy = false;
    composerController.refresh();
  }
}

async function send() {
  if (!canSend()) {
    const activeNow = Boolean(state.run) && !TERMINAL.has(String(state.run.state || ''));
    if (!state.selected.size && !activeNow) toast(t('先勾选至少一个 Harness。'), 'error');
    else if (!ui.prompt.value.trim()) ui.prompt.focus();
    return;
  }
  const prompt = ui.prompt.value.trim();
  // H2：运行未终态时，底部同一个输入框发送 = 追问/调整要求（立刻收尾当前步骤并续规划）。
  if (state.run && !TERMINAL.has(String(state.run.state || ''))) {
    await sendFollowup(prompt);
    return;
  }
  // 对话自然语言改图（最小 GraphPatch）：右侧正在编辑草稿时，先尝试把它当改图指令。
  if (consumeDraftCommand(prompt)) return;
  // Phase F2：活跃草稿时输入先走改图/重规划预览；not_edit_instruction 回退为新 Turn。
  if (typeof planCard?.handleComposerInput === 'function') {
    const editResult = await planCard.handleComposerInput(prompt);
    if (editResult?.handled) {
      if (editResult.clearInput) {
        ui.prompt.value = '';
        autosizePrompt();
        composerController.refresh();
      }
      return;
    }
  }
  const harnessIds = selectedHarnesses().map((harness) => harness.id);
  // A-408：附件不再自己拼进指令，改为随请求发给服务端统一登记。
  // 服务端会做三件前端做不了的事：按本次 cwd 校验路径、把「抽出了多少字 /
  // 为什么没正文」写进材料清单、带图片时只挑声明过图片输入能力的参与者。
  // 拼进指令的老写法看起来能用，但图片和扫描件会被当成「已经读过了」。
  const materials = state.attachments.map((file) => ({
    path: file.path,
    name: file.name,
    sha256: file.sha256 || '',
    textPath: file.textPath || '',
    textStatus: file.textStatus || '',
    kind: file.kind || '',
    mediaCategory: file.mediaCategory || '',
    mediaType: file.mediaType || '',
  }));

  // 完全访问的第二次确认。勾选只是「想用」，真正发出去之前必须再点一次；
  // 这里不用 toast 而是确认框：它需要一次明确的、可取消的决定。
  // 运行前成本预检（本次上限 / 不可控项 / 历史参考声明）一并显示在确认框里。
  if (state.fullAccess) {
    const budgetDetail = confirmBudgetDetail();
    const ok = await askConfirm({
      title: t('以完全访问运行'),
      message: t('本次任务将以完全访问运行。'),
      detail: [
        t('Harness 可以读写工作目录之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次运行生效。'),
        budgetDetail,
      ]
        .filter(Boolean)
        .join('\n'),
      confirmLabel: t('仍然运行'),
      danger: true,
    });
    if (!ok) {
      state.fullAccess = false;
      return;
    }
  }

  // 屏幕上是一条已结束的协作时，这次发送接着它往下讲（同一话题的第 N+1 轮），
  // 不另开话题；要新话题先点「新建会话」把舞台清空，那时 state.run 为 null。
  const previous = state.run && TERMINAL.has(state.run.state || '') ? state.run : null;

  state.busy = true;
  composerController.refresh();
  try {
    if (!planCard)
      throw Object.assign(new Error(t('计划卡模块不可用，无法生成草稿')), { code: 'plan_unavailable' });
    // Phase 1：发送只创建 Thread/Turn/草稿计划，绝不直接调用 /api/run 或启动运行。
    const ok = await planCard.sendDraftPrompt({
      prompt,
      harnessIds,
      materials,
      previous,
      cwd: state.cwd || '',
      workspace: state.cwd || '',
      projectId: projectIdForCwd(state.projects, state.cwd),
      fullAccess: state.fullAccess === true,
    });
    if (!ok) return;
    ui.prompt.value = '';
    autosizePrompt();
    // 附件已经随需求提交到草稿；清掉列表，避免误以为下一条也会带上。
    state.attachments = [];
    composerController.renderAttachments();
    // 授权只属于这一条任务：发送成功即作废，确认运行时再由服务端校验单次授权。
    state.fullAccess = false;
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    state.busy = false;
    composerController.refresh();
  }
}

function stopPollTimer() {
  if (state.pollTimer) window.clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.pollFailures = 0;
  // 代号递增：已经在途的那一次轮询回来时不再写界面、也不再续订计时器。
  state.pollGen = (state.pollGen || 0) + 1;
}

function stopStream() {
  if (state.stream) {
    state.stream.abort();
    state.stream = null;
  }
  state.followedRunId = '';
  stopPollTimer();
}

/** 返回 true 表示这条事件是运行收尾（end），读取循环据此主动结束连接。 */
function handleEvent(line, expectedRunId = '') {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }
  if (!event || typeof event !== 'object') return false;
  // P1-2：切换舞台后旧连接的滞留事件绝不能写进新 run 的卡片/状态。
  if (expectedRunId && state.run?.id !== expectedRunId) return false;
  if (expectedRunId && state.liveRunId && state.liveRunId !== expectedRunId) return false;
  onStreamEvent(event);

  if (event.t === 'run' && event.run) {
    if (event.run.id && expectedRunId && event.run.id !== expectedRunId) return false;
    runViewController.applyRun(event.run);
    planCard?.markRunEnded?.(event.run);
    return false;
  }
  if (event.t === 'chunk' && typeof event.d === 'string') {
    if (event.synthesis) channelsController.appendSynth(event.d, event.s);
    else if (typeof event.stepId === 'string') channelsController.appendChunk(event.stepId, event.d, event.s);
    return false;
  }
  if (event.t === 'end' && event.run) {
    if (event.run.id && expectedRunId && event.run.id !== expectedRunId) return false;
    runViewController.applyRun(event.run);
    runViewController.settleRunUI(event.run);
    planCard?.markRunEnded?.(event.run);
    return true;
  }
  return false;
}

// 服务端每 15 秒发一条 ping；本地连接正常时不可能比这更久没有任何字节。
// 超过这个时间还静默（系统休眠、连接半开、服务端卡死等），就主动中止并改走
// 轮询，避免界面永远停在「运行中」——这也是「断线后重连不上」的一类原因。
const STREAM_IDLE_MS = 45_000;

function followRun(runId) {
  stopStream();
  const controller = new AbortController();
  state.stream = controller;
  // 还在跟随/轮询这一条：SSE 断了之后 state.stream 会清空，但界面仍由轮询
  // 持续更新，点当前这条历史不该重新 loadRun 把它再重建一遍。
  state.followedRunId = runId;

  (async () => {
    let watchdog = 0;
    const armWatchdog = () => {
      if (watchdog) window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        if (state.stream === controller) controller.abort();
      }, STREAM_IDLE_MS);
    };
    try {
      onStreamStart(runId);
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/stream`, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) {
        state.stream = null;
        showBoot(t('令牌已失效'), t('从托盘菜单「退出 icolink」后再重新打开 icolink。'), true);
        return;
      }
      if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let ended = false;
      armWatchdog();
      while (state.stream === controller) {
        const { value, done } = await reader.read();
        if (done) break;
        armWatchdog();
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf('\n');
        while (cut !== -1) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          if (line && handleEvent(line, runId) === true) {
            ended = true;
            break;
          }
          cut = buffer.indexOf('\n');
        }
        if (ended) break;
      }
      if (ended) {
        // 已经收到 end：主动收掉连接/计时器，别让已经结束的运行继续占着流。
        stopStream();
        return;
      }
      // 主动停止或换台：state.stream 已被置空，不是断线，不要改成轮询。
      if (state.stream !== controller) return;
      const rest = buffer.trim();
      if (rest && handleEvent(rest, runId) === true) {
        stopStream();
        return;
      }
      // 服务端把响应关掉了却没发 end（进程重启、代理掐断等）：流已经不可用，
      // 交给轮询继续刷新并在终态时收尾；以前这里直接退出，界面会停在旧快照。
      state.stream = null;
      if (!pollStale(runId)) pollRun(runId);
      else clearFollowing(runId);
    } catch (error) {
      // 看门狗 abort 时 state.stream 仍是 controller，会走到下面的轮询回退；
      // stopStream 主动 abort 时 state.stream 已经为 null，直接安静退出。
      if (state.stream !== controller) return;
      state.stream = null;
      if (!pollStale(runId)) pollRun(runId);
      else clearFollowing(runId);
    } finally {
      if (watchdog) window.clearTimeout(watchdog);
    }
  })();
}

const POLL_INTERVAL_MS = 1800;
const POLL_MAX_BACKOFF_MS = 15000;

/** 轮询的舞台还属于这一次运行吗：切了会话或 liveRunId 换人就停（R2-25）。 */
function pollStale(runId) {
  return state.run?.id !== runId || (state.liveRunId && state.liveRunId !== runId);
}

/**
 * 跨进程取消请求已发出（202）：轮询持有进程是否把这条 run 收到终态，
 * 成功/失败结果或超时都明确告诉用户（P1-2）。
 */
function watchCancelResult(runId) {
  if (!runId || cancelWatches.has(runId)) return false;
  cancelWatches.add(runId);
  const startedAt = Date.now();
  const finish = () => {
    cancelWatches.delete(runId);
    state.cancelPendingRuns?.delete(runId);
    if (state.run?.id === runId) {
      state.cancelPending = false;
      syncRunControls();
    }
  };
  const poll = async () => {
    let run = null;
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
      run = data?.run || null;
    } catch (error) {
      if (error?.code === 'unauthorized' || error?.code === 'run_missing') {
        finish();
        return;
      }
    }
    if (run && TERMINAL.has(run.state || '')) {
      if (state.run?.id === runId) {
        runViewController.applyRun(run);
        // 跨进程持有者已确认终态：立刻收尾（隐藏停止/恢复发送），不能只更新快照。
        runViewController.settleRunUI(run, { silent: true });
      }
      runViewController.refreshHistory().catch((error) => noteBackgroundError('取消结果刷新', error));
      if (run.state === 'CANCELLED') {
        toast(t('已停止这次运行'));
      } else {
        toast(
          t('这次运行已结束：{status}', {
            status: run.state === 'COMPLETED' ? t('已完成') : t('失败'),
          }),
        );
      }
      finish();
      return;
    }
    if (Date.now() - startedAt > 30_000) {
      toast(t('持有进程尚未确认停止请求，请检查它是否仍在响应'), 'error');
      finish();
      return;
    }
    window.setTimeout(poll, 1200);
  };
  window.setTimeout(poll, 1200);
  return true;
}

async function cancelRun(runId = '') {
  // P1-2：停止必须绑定到正确的 run。舞台按钮绑定当前查看的运行；顶部
  // 运行列表每一条的停止按钮传入自己的 id，不会误停另一条。
  const targetId = typeof runId === 'string' && runId ? runId : state.run?.id || state.liveRunId || '';
  if (!targetId) return;
  if (!(state.cancelPendingRuns instanceof Set)) state.cancelPendingRuns = new Set();
  if (state.cancelPendingRuns.has(targetId)) return;
  const viewingTarget = state.run?.id === targetId;
  state.cancelPendingRuns.add(targetId);
  if (viewingTarget) {
    state.cancelPending = true;
    syncRunControls();
  }
  let pendingCrossProcess = false;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(targetId)}/cancel`, { method: 'POST' });
    if (viewingTarget && data?.run) {
      runViewController.applyRun(data.run);
      // 取消响应已带回终态：立刻收尾（隐藏停止、恢复发送），不必等 SSE/轮询下一帧。
      if (TERMINAL.has(String(data.run.state || ''))) {
        runViewController.settleRunUI(data.run, { silent: true });
      }
    }
    if (data?.cancelRequested) {
      pendingCrossProcess = watchCancelResult(targetId);
      if (pendingCrossProcess) {
        toast(t('已向持有这次运行的 icolink 进程发送停止请求，等待它确认…'));
      }
    }
    runViewController.refreshHistory().catch((error) => noteBackgroundError('取消后刷新历史', error));
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    // P2-10：跨进程取消已发出（202）时保持「停止中」禁用状态，直到持有进程
    // 确认终态或超时；不能用 finally 把它提前复位成可点击。
    if (!pendingCrossProcess) {
      state.cancelPendingRuns.delete(targetId);
      if (viewingTarget) state.cancelPending = false;
    }
    if (viewingTarget) syncRunControls();
  }
}

/** 不再跟随某条运行（被别的运行抢走舞台、或流断了又接不上）时清掉标记。 */
function clearFollowing(runId) {
  if (state.followedRunId === runId) state.followedRunId = '';
}

/** 轮询失败时在运行标题下给一句可见的重试提示（成功后 applyRun 会重写这一行）。 */
function showPollNote(error) {
  if (!ui.runProgress) return;
  ui.runProgress.textContent = t('实时刷新失败（{reason}），正在自动重试…', {
    reason: errText(error),
  });
  ui.runProgress.hidden = false;
}

function pollRun(runId) {
  stopPollTimer();
  state.followedRunId = runId;
  const gen = state.pollGen;
  toast(t('实时连接中断，改为定时刷新。'), 'error');
  const alive = () => gen === state.pollGen;
  const schedule = (delay) => {
    if (!alive()) return;
    if (state.pollTimer) window.clearTimeout(state.pollTimer);
    state.pollTimer = window.setTimeout(tick, delay);
  };
  const stop = () => {
    clearFollowing(runId);
    if (alive()) stopPollTimer();
  };
  async function tick() {
    state.pollTimer = null;
    if (!alive()) return;
    if (pollStale(runId)) {
      stop();
      return;
    }
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
      // stopStream / 换台之后在途请求取消不掉：代号或舞台不匹配就整份丢弃，
      // 不能把舞台抢回旧的那一次，也不能再续订计时器（R2-25）。
      if (!alive()) return;
      if (pollStale(runId)) {
        stop();
        return;
      }
      state.pollFailures = 0;
      if (data.budgetUsage) {
        state.runBudgetUsage = { ...data.budgetUsage, forRunId: runId };
      }
      // 排产实况是全局的，不属于这一个 run，所以接口是平铺返回的。
      // 挂回 run 上只是为了让渲染路径只有一个入口（runViewController.applyRun(run)）。
      runViewController.applyRun(data.queue ? { ...data.run, queue: data.queue } : data.run);
      if (data.outputs) {
        for (const [stepId, text] of Object.entries(data.outputs)) {
          // 空串不清空界面：轮询接管时还没产出的步骤应保留占位/已有内容，
          // 与下面 thinkingOutputs 的规则一致。
          if (text) channelsController.replaceChannelText(stepId, text);
        }
      }
      if (data.thinkingOutputs) {
        for (const [stepId, text] of Object.entries(data.thinkingOutputs)) {
          if (text) channelsController.replaceChannelText(stepId, text, 'think');
        }
      }
      if (TERMINAL.has(data.run.state)) {
        stop();
        runViewController.settleRunUI(data.run);
        return;
      }
      schedule(POLL_INTERVAL_MS);
    } catch (error) {
      if (!alive()) return;
      if (error?.code === 'unauthorized' || pollStale(runId)) {
        stop();
        return;
      }
      // 一次瞬时失败不该让界面永久停在旧快照：计数并退避重试（1.8s → 3.6s → … 封顶 15s）。
      state.pollFailures = (state.pollFailures || 0) + 1;
      showPollNote(error);
      const backoff = Math.min(
        POLL_MAX_BACKOFF_MS,
        POLL_INTERVAL_MS * 2 ** Math.min(state.pollFailures - 1, 4),
      );
      schedule(backoff);
    }
  }
  schedule(POLL_INTERVAL_MS);
}

function reuseCurrentView(runId, force) {
  if (force) return false;
  return (
    runId === state.currentRunId &&
    (state.stream || state.followedRunId === runId || TERMINAL.has(state.run?.state || ''))
  );
}

/** 轻量刷新当前舞台运行快照（收件箱/审批处置后同步），不重建舞台、不重复跟随。 */
async function refreshActiveRun(runId) {
  if (!runId || state.currentRunId !== runId) return null;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
    if (state.currentRunId !== runId || !data?.run) return null;
    if (data.budgetUsage) state.runBudgetUsage = { ...data.budgetUsage, forRunId: runId };
    runViewController.applyRun(data.run);
    if (data.outputs) {
      for (const [stepId, text] of Object.entries(data.outputs)) {
        if (text) channelsController.replaceChannelText(stepId, text);
      }
    }
    if (data.thinkingOutputs) {
      for (const [stepId, text] of Object.entries(data.thinkingOutputs)) {
        if (text) channelsController.replaceChannelText(stepId, text, 'think');
      }
    }
    return data.run;
  } catch (error) {
    noteBackgroundError('刷新当前运行', error);
    return null;
  }
}

async function loadRun(runId, options = {}) {
  const force = options?.force === true;
  if (planCard) planCard.clear();
  // 正在看它、流/轮询也还跟着它，或者它已经收尾：点这一条只是「回到这个视图」，
  // 不该重建。重建会走 resetStage 清空频道，而 /api/runs/:id 每步只带回前
  // 6000 字符，已经渲染出来的中段会就此消失 —— 后续的流只推增量，不重放。
  // force 用于原地重跑：运行回到 RUNNING 后必须重新接现场。
  if (reuseCurrentView(runId, force)) {
    composerController.refresh();
    return;
  }
  // 连点两条历史：两个请求同时在飞，谁先回来不确定。用序号让后点的独占 ——
  // 先点时序号被顶掉，回来就直接丢，不然会把后点的会话覆盖成先点的那份。
  const token = ++state.loadSeq;
  const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
  if (token !== state.loadSeq) return;
  if (TERMINAL.has(data.run.state || '')) state.liveRunId = null;
  beginRun(data.run);
  state.runBudgetUsage = data.budgetUsage ? { ...data.budgetUsage, forRunId: data.run.id } : null;
  if (data.budgetUsage) runViewController.refreshBudget();
  else refreshRunScope(data.run);

  // 回看历史会话时，把模式也切回这一次用的，否则侧栏高亮和底部提示会跟着对不上。
  if (data.run.mode && state.mode !== data.run.mode) {
    setMode(normalizeModeId(data.run.mode));
  }
  if (Number(data.latestTurn) > 0) state.threadLatestTurn = Number(data.latestTurn);
  // 第 2 轮起的话题：异步取回此前各轮的问题与回答摘要，铺在频道卡片上方。
  hydrateThread(runId);

  for (const step of data.run.steps) {
    const think = (data.thinkingOutputs && data.thinkingOutputs[step.id]) || '';
    if (think) {
      channelsController.appendChunk(step.id, think, 'think');
      if (Number(step.thinkingLength) > think.length) {
        // 思考过程和正文一样只带回前 N 字符，超出时也标一句，避免被当成想完了。
        channelsController.appendChunk(
          step.id,
          `\n\n${t('…（这里只带回前 {n} 字符，完整内容在会话文件里）', { n: think.length })}`,
          'think',
        );
      }
    }
    const text = (data.outputs && data.outputs[step.id]) || '';
    if (text) {
      channelsController.appendChunk(step.id, text);
      if (Number(step.outputLength) > text.length) {
        // 说清楚是谁截的：接口每步只带回前 N 字符，完整内容在会话文件里。
        // 写成「会话文件只保留前 N 字符」会让人以为全文就这么长。
        channelsController.appendChunk(
          step.id,
          `\n\n${t('…（这里只带回前 {n} 字符，完整内容在会话文件里）', { n: text.length })}`,
        );
      }
    }
  }
  if (data.synthesisThinking) channelsController.appendSynth(data.synthesisThinking, 'think');
  if (data.synthesisOutput) {
    channelsController.appendSynth(data.synthesisOutput);
    ui.copySynth.disabled = false;
  }
  if (!TERMINAL.has(data.run.state)) {
    // 从历史点开一条仍在跑（可能是别的窗口/视图启动）的会话：必须认领 liveRunId，
    // 否则界面显示运行中、发送按钮却是亮的，再点发送还会掐断这条流（R2-01）。
    adoptLiveRun?.(runId);
    followRun(runId);
  } else {
    runViewController.settleRunUI(data.run, { silent: true });
    // H2：刷新/重连后恢复被追问中断的旧运行及待确认续规划计划卡。
    void planCard?.restoreFollowup?.(data.run);
  }
}

/* ── 共享黑板 ───────────────────────────────────────────── */

const BOARD_STATUS = {
  waiting: '尚未开始',
  running: '输出中',
  ok: '已完成',
  failed: '失败',
  empty: '无输出',
  cancelled: '已取消',
};

const boardText = (status) => t(BOARD_STATUS[status] || status || '');
// 黑板内容指纹：轮询每 2 秒回来一次，内容没变就跳过重建，避免把用户的
// 滚动位置（整张黑板与每张卡片的正文）冲回顶部。
let boardSig = '';

function boardEntryKey(entry, index) {
  if (entry?.stepId) return String(entry.stepId);
  return `${entry?.name || ''}|${entry?.label || ''}|${entry?.round || 1}|${index}`;
}

function boardEntriesSig(entries) {
  return JSON.stringify(
    entries.map((entry, index) => [
      boardEntryKey(entry, index),
      entry.name || '',
      entry.label || '',
      entry.round || 0,
      entry.status || '',
      entry.excerpt || '',
      entry.problem || '',
    ]),
  );
}

function rememberBoardScrolls() {
  const cards = new Map();
  for (const card of ui.boardBody.querySelectorAll('.board-card[data-board-key]')) {
    cards.set(card.dataset.boardKey, card.querySelector('.board-text')?.scrollTop || 0);
  }
  return { sheet: ui.boardBody.scrollTop, cards };
}

function restoreBoardScrolls(saved) {
  ui.boardBody.scrollTop = saved.sheet;
  for (const card of ui.boardBody.querySelectorAll('.board-card[data-board-key]')) {
    const top = saved.cards.get(card.dataset.boardKey);
    if (top) card.querySelector('.board-text').scrollTop = top;
  }
}

async function refreshBoard() {
  if (!state.run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(state.run.id)}/board`);
    state.board = data.board;
    renderBoard(data.board);
  } catch (error) {
    if (error.code === 'board_missing') {
      boardSig = '';
      ui.boardBody.replaceChildren(elem('p', 'field-note', t('这次运行还没有黑板记录。')));
      return;
    }
    throw error;
  }
}

function renderBoard(board) {
  if (!board) return;
  const entries = Array.isArray(board.entries) ? board.entries : [];
  // 「正在同步」说的是这张黑板对应的那次运行，不是「此刻有没有别的东西在跑」。
  const live = state.run && state.run.id === state.liveRunId ? t('正在同步') : t('已归档');
  // 条目按步骤/轮次/汇总登记（圆桌 2 人 2 轮 + 汇总 = 5 条），人数要按参与者去重。
  const people = participantCount(state.run, entries);
  ui.boardSub.textContent = t('{n} 个参与者 · {live}', { n: people, live });
  ui.boardPath.textContent = board.dir || '';
  ui.boardPath.title = board.dir || '';

  const sig = `${state.run?.id || ''}:${boardEntriesSig(entries)}`;
  if (sig === boardSig && ui.boardBody.childElementCount > 0) return;
  boardSig = sig;
  const saved = rememberBoardScrolls();

  const frag = document.createDocumentFragment();
  for (const [index, entry] of entries.entries()) {
    const card = elem('article', 'board-card');
    card.dataset.boardKey = boardEntryKey(entry, index);
    const head = elem('header', 'board-head');
    const name = elem('span', 'board-name', entry.name || 'Agent');
    if (entry.label) name.append(elem('span', 'tag', entry.label));
    if (Number(entry.round) > 1) name.append(elem('span', 'tag', t('第 {n} 轮', { n: entry.round })));
    const stateChip = elem('span', `board-state is-${entry.status || 'waiting'}`, boardText(entry.status));
    head.append(name, stateChip);

    const text = String(entry.excerpt || '').trim();
    const pre = elem('pre', 'board-text', text || t('（还没有输出）'));
    if (!text) pre.classList.add('is-placeholder');
    card.append(head, pre);
    frag.append(card);
  }
  if (!entries.length) frag.append(elem('p', 'field-note', t('还没有参与者登记。')));
  ui.boardBody.replaceChildren(frag);
  restoreBoardScrolls(saved);
}

function scheduleBoardRefresh() {
  stopBoardRefresh();
  // 只有「正在看的就是正在跑的那次」才需要轮询。翻到别的会话时 isRunActive()
  // 仍然是 true，光看它会一直去轮询一个早就归档的黑板。
  if (!state.run || state.run.id !== state.liveRunId) return;
  state.boardTimer = window.setInterval(() => {
    refreshBoard().catch((error) => noteBackgroundError('黑板轮询', error));
  }, 2000);
}

function stopBoardRefresh() {
  if (state.boardTimer) window.clearInterval(state.boardTimer);
  state.boardTimer = null;
}

async function openBoard() {
  if (!state.run) return;
  const seq = (boardSeq += 1);
  state.boardOpen = true;
  openSheet(ui.boardDialog);
  try {
    await refreshBoard();
  } catch (error) {
    if (seq !== boardSeq || !state.boardOpen || !ui.boardDialog.open) return;
    // 错误提示占住了卡片区：作废指纹，后续轮询成功时才会重新画出参与者的卡片。
    boardSig = '';
    ui.boardBody.replaceChildren(elem('p', 'field-note', errText(error)));
  }
  // 首次读取返回前用户已经关闭（或又打开了一轮）：不能再把 2 秒轮询挂起来（R2-22）。
  if (seq !== boardSeq || !state.boardOpen || !ui.boardDialog.open) return;
  scheduleBoardRefresh();
}

function closeBoard() {
  boardSeq += 1;
  state.boardOpen = false;
  stopBoardRefresh();
  if (ui.boardDialog.open) ui.boardDialog.close();
  else ui.boardDialog.removeAttribute('open');
}
