/* icolink · 运行流：发起、跟随、停止
   POST /api/run 之后的整条生命周期都在这里：建立 SSE、增量落进频道卡片、
   断线改轮询、取消、从历史加载一次运行、共享黑板的轮询。

   这里最需要小心的是「谁在被跟随」。state.stream / state.pollTimer 是单例，
   任何一次换台都必须先 stopStream()，否则旧连接会把新会话的内容写进旧卡片。
   这些都是从 app.js 原样搬过来的，行为没有改。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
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
let runViewController;
let channelsController;
const deps = {};

export function createRunStreamController(ctx) {
  Object.assign(deps, ctx);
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
  return {
    send,
    beginRun,
    resetStage,
    followRun,
    stopStream,
    cancelRun,
    loadRun,
    openBoard,
    closeBoard,
    refreshBoard,
    stopBoardRefresh,
  };
}

function resetStage() {
  // 台上这一幕要被换掉了，任何还在飞的 loadRun 立刻作废：否则它回来之后会
  // 把刚发起的新会话覆盖成那份旧存档。
  state.loadSeq += 1;
  stopStream();
  state.channels.clear();
  state.synth = null;
  state.synthOpened = false;
  state.synthTouched = false;
  state.run = null;
  state.currentRunId = null;
  state.settled = false;
  state.cancelPending = false;

  ui.channels.replaceChildren();
  ui.channels.hidden = true;
  // 任务/时间线跟着这一次运行走：换会话就收起来，别把上一份图留在台上。
  state.runView = 'chat';
  if (ui.runViews) ui.runViews.hidden = true;
  if (ui.runTasks) {
    ui.runTasks.hidden = true;
    ui.runTasks.replaceChildren();
  }
  if (ui.runTimeline) {
    ui.runTimeline.hidden = true;
    ui.runTimeline.replaceChildren();
  }
  if (ui.runTimelineNote) ui.runTimelineNote.hidden = true;
  if (ui.runTimelineMore) ui.runTimelineMore.hidden = true;
  // 时间线分页状态跟着这一次运行走；换会话时清空，避免把上一份游标带过去。
  state.timelineRunId = '';
  state.timelineRows = [];
  state.timelineCursor = null;
  state.timelineKept = 0;
  state.timelineCapped = false;
  state.timelineLoading = false;
  ui.emptyState.hidden = false;
  ui.synthesis.hidden = true;
  ui.synthesis.open = false;
  ui.synthBody.replaceChildren();
  ui.synthMeta.textContent = '';
  ui.copySynth.disabled = true;
  ui.stopBtn.hidden = true;
  // 运行级动作全部收起：新会话还没有成果、没有工作空间，也没有可导出的东西。
  for (const node of [
    ui.qualityBtn,
    ui.artifactsBtn,
    ui.resumeBtn,
    ui.saveTemplateBtn,
    ui.branchBtn,
    ui.boardBtn,
    ui.workspaceBtn,
    ui.exportBtn,
  ]) {
    if (node) node.hidden = true;
  }
  ui.newBtn.disabled = true;
  ui.runTitle.textContent = t('新会话');
  ui.runTitle.title = '';
  ui.runSubtitle.textContent = t('选择 Harness，写下一条指令。');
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
}

async function send() {
  if (!canSend()) {
    if (!state.selected.size) toast(t('先勾选至少一个 Harness。'), 'error');
    else if (!ui.prompt.value.trim()) ui.prompt.focus();
    return;
  }
  const prompt = ui.prompt.value.trim();
  const harnessIds = selectedHarnesses().map((harness) => harness.id);
  // A-408：附件不再自己拼进指令，改为随请求发给服务端统一登记。
  // 服务端会做三件前端做不了的事：按本次 cwd 校验路径、把「抽出了多少字 /
  // 为什么没正文」写进材料清单、带图片时只挑声明过图片输入能力的参与者。
  // 拼进指令的老写法看起来能用，但图片和扫描件会被当成「已经读过了」。
  const materials = state.attachments.map((file) => ({
    path: file.path,
    name: file.name,
    textPath: file.textPath || '',
    textStatus: file.textStatus || '',
    kind: file.kind || '',
    mediaCategory: file.mediaCategory || '',
    mediaType: file.mediaType || '',
  }));

  // 完全访问的第二次确认。勾选只是「想用」，真正发出去之前必须再点一次；
  // 这里不用 toast 而是确认框：它需要一次明确的、可取消的决定。
  if (state.fullAccess) {
    const ok = await askConfirm({
      title: t('以完全访问运行'),
      message: t('本次任务将以完全访问运行。'),
      detail: t(
        'Harness 可以读写工作区之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次运行生效。',
      ),
      confirmLabel: t('仍然运行'),
      danger: true,
    });
    if (!ok) {
      state.fullAccess = false;
      ui.fullAccessToggle.checked = false;
      return;
    }
  }

  state.busy = true;
  composerController.refresh();
  try {
    const data = await api('/api/run', {
      method: 'POST',
      body: {
        prompt,
        harnessIds,
        // A-408：材料随请求一起发；服务端会校验路径并生成「输入材料」清单。
        ...(materials.length ? { materials } : {}),
        // 项目（P-309）：服务端会按项目范围再校验一次 cwd。
        projectId: state.projectId || undefined,
        mode: state.mode,
        cwd: state.cwd,
        rounds: state.rounds,
        synthesize: state.synthesize && harnessIds.length > 1,
        synthesizerId: state.synthesizerId || undefined,
        // 只传一次：跑完就作废，下一条任务要重新勾选、重新确认。
        ...(state.fullAccess ? { fullAccess: true, acknowledgeFullAccess: true } : {}),
      },
    });
    ui.prompt.value = '';
    autosizePrompt();
    // 附件已经写进这一轮的指令里了，清掉列表：留着会让人以为下一条也会带上。
    state.attachments = [];
    composerController.renderAttachments();
    // 授权只属于这一条任务：发送成功即作废，不给下一条留下默认值。
    state.fullAccess = false;
    ui.fullAccessToggle.checked = false;
    beginRun(data.run);
    // 先认下「这一条在跑」，再开始跟随：中间任何一次 applyRun 都会重新算控件状态。
    state.liveRunId = data.run.id;
    runViewController.startHistoryWatch();
    renderHistory();
    followRun(data.run.id);
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    state.busy = false;
    composerController.refresh();
  }
}

function stopStream() {
  if (state.stream) {
    state.stream.abort();
    state.stream = null;
  }
  if (state.pollTimer) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function handleEvent(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event || typeof event !== 'object') return;

  if (event.t === 'run' && event.run) {
    runViewController.applyRun(event.run);
    return;
  }
  if (event.t === 'chunk' && typeof event.d === 'string') {
    if (event.synthesis) channelsController.appendSynth(event.d);
    else if (typeof event.stepId === 'string') channelsController.appendChunk(event.stepId, event.d, event.s);
    return;
  }
  if (event.t === 'end' && event.run) {
    runViewController.applyRun(event.run);
    runViewController.settleRunUI(event.run);
  }
}

function followRun(runId) {
  stopStream();
  const controller = new AbortController();
  state.stream = controller;

  (async () => {
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/stream`, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) {
        showBoot(t('令牌已失效'), t('关掉窗口重新打开 icolink。'), true);
        return;
      }
      if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (state.stream === controller) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf('\n');
        while (cut !== -1) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 1);
          if (line) handleEvent(line);
          cut = buffer.indexOf('\n');
        }
      }
      const rest = buffer.trim();
      if (rest) handleEvent(rest);
    } catch (error) {
      if (error.name === 'AbortError' || state.stream !== controller) return;
      pollRun(runId);
    }
  })();
}

function pollRun(runId) {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  toast(t('实时连接中断，改为定时刷新。'), 'error');
  state.pollTimer = window.setInterval(async () => {
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
      // stopStream 只清计时器，已经在途的请求取消不掉。这条响应可能在用户点了
      // 侧栏另一条历史之后才回来，没有这道守卫它会把舞台抢回旧的那一次：
      // 频道区刚被 resetStage 清空，回来的是一份旧快照，看着像内容自己消失了。
      if (state.run?.id !== runId) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
        return;
      }
      // 排产实况是全局的，不属于这一个 run，所以接口是平铺返回的。
      // 挂回 run 上只是为了让渲染路径只有一个入口（runViewController.applyRun(run)）。
      runViewController.applyRun(data.queue ? { ...data.run, queue: data.queue } : data.run);
      if (data.outputs) {
        for (const [stepId, text] of Object.entries(data.outputs))
          channelsController.replaceChannelText(stepId, text);
      }
      if (TERMINAL.has(data.run.state)) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
        runViewController.settleRunUI(data.run);
      }
    } catch (error) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
      if (error.code !== 'unauthorized') toast(errText(error), 'error');
    }
  }, 1800);
}

async function cancelRun() {
  // 停止要停的是真正在跑的那个，不是屏幕上正在看的那个 —— 翻历史时这两个不是一回事。
  const targetId = state.liveRunId || state.run?.id;
  if (!targetId) return;
  state.cancelPending = true;
  syncRunControls();
  try {
    const data = await api(`/api/runs/${encodeURIComponent(targetId)}/cancel`, { method: 'POST' });
    if (state.run && state.run.id === targetId) runViewController.applyRun(data.run);
    runViewController.refreshHistory().catch((error) => noteBackgroundError('取消后刷新历史', error));
  } catch (error) {
    if (error.code !== 'unauthorized') toast(errText(error), 'error');
  } finally {
    state.cancelPending = false;
    syncRunControls();
  }
}

async function loadRun(runId) {
  // 正在看它、流也还活着：点这一条只是「回到这个视图」，不该重建。
  // 重建会走 resetStage 清空频道，而 /api/runs/:id 每步只带回前 6000 字符，
  // 已经渲染出来的中段会就此消失 —— 后续的流只推增量，不重放。
  if (runId === state.currentRunId && state.stream) {
    composerController.refresh();
    return;
  }
  // 连点两条历史：两个请求同时在飞，谁先回来不确定。用序号让后点的独占 ——
  // 先点时序号被顶掉，回来就直接丢，不然会把后点的会话覆盖成先点的那份。
  const token = ++state.loadSeq;
  const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
  if (token !== state.loadSeq) return;
  beginRun(data.run);

  // 回看历史会话时，把模式也切回这一次用的，否则侧栏高亮和底部提示会跟着对不上。
  if (data.run.mode && state.mode !== data.run.mode) {
    setMode(normalizeModeId(data.run.mode));
  }

  for (const step of data.run.steps) {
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
  if (data.synthesisOutput) {
    channelsController.appendSynth(data.synthesisOutput);
    ui.copySynth.disabled = false;
  }
  if (!TERMINAL.has(data.run.state)) followRun(runId);
  else runViewController.settleRunUI(data.run, { silent: true });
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

async function refreshBoard() {
  if (!state.run) return;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(state.run.id)}/board`);
    state.board = data.board;
    renderBoard(data.board);
  } catch (error) {
    if (error.code === 'board_missing') {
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
  ui.boardSub.textContent = t('{n} 个参与者 · {live}', { n: entries.length, live });
  ui.boardPath.textContent = board.dir || '';
  ui.boardPath.title = board.dir || '';

  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const card = elem('article', 'board-card');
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
  state.boardOpen = true;
  if (typeof ui.boardDialog.showModal === 'function') ui.boardDialog.showModal();
  else ui.boardDialog.setAttribute('open', '');
  try {
    await refreshBoard();
  } catch (error) {
    ui.boardBody.replaceChildren(elem('p', 'field-note', errText(error)));
  }
  scheduleBoardRefresh();
}

function closeBoard() {
  state.boardOpen = false;
  stopBoardRefresh();
  if (ui.boardDialog.open) ui.boardDialog.close();
  else ui.boardDialog.removeAttribute('open');
}
