/* icolink · 输出卡片与合成区
   运行进行中的频道卡片：创建、状态同步、增量字符、错误行、合成区。
   这一层只管把事件画出来，不发起任何请求。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { renderMarkdown, stripKnowledgeBlocks } from '../../markdown.js';
import { createRawOutputViewer } from '../../raw-output.js';
import { createOutputViewer } from '../../output-viewer.js';

let ui;
let state;
let rawViewer = null;
let outputViewer = null;
let MAX_RENDER;
let TERMINAL;
let ROLE_TEXT;
let STEP_TEXT;
const deps = {};
let citationSig = '';
const DROP_REASON_TEXT = {
  codex_confirmed_answer: '确认性回答被过滤',
  codex_unconfirmed_answer: '确认性回答被过滤',
  codex_unsafe_fence: '代码围栏未通过安全校验，回答被过滤',
  codex_tentative_discarded: '暂定回答被丢弃',
  codex_duplicate_stderr: '重复的 stderr 诊断被过滤',
  codex_filtered: '回答被展示过滤丢弃',
};

function stateTone(...args) {
  return deps.stateTone(...args);
}
function stepText(...args) {
  return deps.stepText(...args);
}
function roleText(...args) {
  return deps.roleText(...args);
}
function formatDuration(...args) {
  return deps.formatDuration(...args);
}
function icon(...args) {
  return deps.icon(...args);
}
function downloadStepOutput(...args) {
  return deps.downloadStepOutput(...args);
}
function openRawOutput(...args) {
  return rawViewer?.open(...args);
}
function copyText(...args) {
  return deps.copyText(...args);
}
function modeName(...args) {
  return deps.modeName(...args);
}
function runText(...args) {
  return deps.runText(...args);
}
function decorateEvidence(...args) {
  return deps.decorateEvidence?.(...args);
}
function refreshEvidence(...args) {
  return deps.refreshEvidence?.(...args);
}

// 多轮话题历史区的渲染指纹：只在内容真的变了时重建 DOM。
let threadSig = '';

export function createChannelsController(ctx) {
  Object.assign(deps, ctx);
  ({ ui, state, MAX_RENDER, TERMINAL, ROLE_TEXT, STEP_TEXT } = ctx);
  rawViewer = createRawOutputViewer(ctx.rawViewerDeps || {});
  outputViewer = createOutputViewer(ctx.rawViewerDeps || {});
  bindSynthesisTools();
  return {
    appendChunk,
    replaceChannelText,
    appendSynth,
    syncChannelLayout,
    syncSynthesis,
    syncChannel,
    showChannelError,
    clearChannelError,
    renderThread,
    resetThread,
    cancelPendingRenders,
    syncCitations,
    resetCitations,
    decorateEvidence: (container, run) => decorateEvidence(container, run),
  };
}

function atBottom(element) {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 48;
}

function setPlaceholder(out, text) {
  out.textContent = text;
  out.classList.add('is-placeholder');
  out.dataset.placeholder = '1';
}

function createChannel(step) {
  const root = elem('article', 'channel');
  const head = elem('header', 'ch-head');
  const tile = elem('span', 'tile', step.monogram || '··');
  const box = elem('div', 'ch-id');
  const title = elem('h3', null, step.name || step.harnessId || 'Harness');
  const sub = elem('p', null, t('参与'));
  box.append(title, sub);

  const status = elem('span', 'status');
  const statusText = elem('span', null, t(STEP_TEXT.PENDING));
  status.append(elem('span', 'dot'), statusText);
  status.dataset.state = 'queued';

  // 只有真的收到过子代理消息才亮出来，避免每张卡都挂一个无意义的标签。
  const subTag = elem('span', 'tag tag-sub', t('含子代理'));
  subTag.hidden = true;
  box.append(subTag);

  head.append(tile, box, status);

  // P0-1：展示过滤 / 安全丢弃的显式标记；有内容被过滤时明示，并可一键查看原始输出。
  const filterNote = elem('div', 'ch-filter-note');
  filterNote.hidden = true;
  const filterText = elem('span', 'ch-filter-text', '');
  const filterOpen = elem('button', 'mini ch-filter-open', t('查看原始输出'));
  filterOpen.type = 'button';
  filterOpen.addEventListener('click', () => openRawOutput(state.run?.id, currentStepOf(step)));
  filterNote.append(filterText, filterOpen);

  const body = elem('div', 'ch-body');
  // 跟随输出直到用户主动上翻。程序写 scrollTop 触发的 scroll 事件 isTrusted 为 false，
  // 所以这里能干净地区分「用户滚动」和「我们自己滚动」。
  const follow = { value: true };
  body.addEventListener(
    'scroll',
    (event) => {
      if (!event.isTrusted) return;
      follow.value = atBottom(body);
    },
    { passive: true },
  );

  // 思考过程单独一块：默认折叠，折叠标题显示「正在思考」（结束后「已思考」），
  // 点开看推理正文；正文 pre 永远只放真实回答，两者不混在一起。
  const think = elem('details', 'ch-think');
  think.hidden = true;
  const thinkSummary = elem('summary');
  const thinkDot = elem('span', 'think-dot');
  thinkDot.setAttribute('aria-hidden', 'true');
  const thinkLabel = elem('span', 'think-label', t('正在思考'));
  thinkSummary.append(thinkDot, thinkLabel);
  const thinkPre = elem('pre', 'think-pre');
  think.append(thinkSummary, thinkPre);
  body.append(think);

  const out = elem('div', 'ch-output md is-placeholder', t('等待启动…'));
  out.dataset.placeholder = '1';
  body.append(out);

  const foot = elem('footer', 'ch-foot');
  const duration = elem('span', null, '—');
  const rawBtn = elem('button', 'mini', t('查看原始输出'));
  rawBtn.type = 'button';
  rawBtn.disabled = true;
  rawBtn.addEventListener('click', () => openRawOutput(state.run?.id, currentStepOf(step)));
  const viewBtn = elem('button', 'mini', t('查看全文'));
  viewBtn.type = 'button';
  viewBtn.disabled = true;
  viewBtn.addEventListener('click', () => outputViewer?.open(state.run?.id, currentStepOf(step)));
  const download = elem('button', 'mini', t('下载全文'));
  download.type = 'button';
  download.disabled = true;
  download.addEventListener('click', () => downloadStepOutput(step, download));
  const copy = elem('button', 'mini', t('复制'));
  copy.type = 'button';
  copy.disabled = true;
  copy.addEventListener('click', () => {
    const current = state.channels.get(step.id);
    const raw = current?.text || '';
    copyText(stripKnowledgeBlocks(raw), copy);
  });
  foot.append(duration, elem('span', 'spacer'), viewBtn, rawBtn, download, copy);

  root.append(head, filterNote, body, foot);

  return {
    root,
    status,
    statusText,
    sub,
    subTag,
    out,
    think,
    thinkLabel,
    thinkPre,
    duration,
    rawBtn,
    viewBtn,
    download,
    copy,
    filterNote,
    filterText,
    body,
    follow,
    raf: 0,
    renderTimer: 0,
    error: null,
    text: '',
    chars: 0,
    trimmed: false,
    // 思考过程的渲染字数单独计：正文上限与折叠区上限互不挤占。
    thinkChars: 0,
    thinkTrimmed: false,
  };
}

function channelMetaBits(step, key) {
  const bits = [];
  if (step.role && ROLE_TEXT[step.role]) bits.push(roleText(step.role));
  if (Number(step.round) > 1) bits.push(t('第 {n} 轮', { n: step.round }));
  if (step.label) bits.push(step.label);
  // 排队要说清在等谁。两种队列都写「排队」时，用户没法判断是正常排队还是卡住。
  if (key === 'QUEUED' && step.waitingOn === 'lane') {
    // 再补一个队长：只有「在等」而没有「前面还有几个人」时，用户无从判断
    // 是刚排上还是已经等了十分钟。这个数字包含自己。
    const lane = state.run?.queue?.lanes?.find((item) => item.id === step.harnessId);
    bits.push(
      lane && lane.waiting > 1
        ? t('等同一 Harness 收工') + t('（该 Harness {n} 个排队）', { n: lane.waiting })
        : t('等同一 Harness 收工'),
    );
  } else if (key === 'QUEUED' && step.waitingOn === 'slot') {
    bits.push(t('等全局并发槽'));
  }
  return bits.join(' · ') || t('参与');
}

function channelDurationText(step, key) {
  const ms = Number(step.durationMs);
  if (key === 'RUNNING' && (!Number.isFinite(ms) || ms < 1000)) return t('正在计时');
  if (Number.isFinite(ms)) return formatDuration(ms);
  return '—';
}

function currentStepOf(step) {
  const live = state.run?.steps?.find?.((item) => item.id === step.id);
  if (live) return live;
  if (state.run?.synthesis?.id === step.id) return state.run.synthesis;
  return step;
}

function channelPlaceholderText(step, key) {
  if (key === 'PENDING' || key === 'QUEUED') return t('等待启动…');
  if (key === 'RUNNING' || key === 'RETRYING') return t('正在思考…');
  if (key === 'FAILED' && step.reason === 'output_filtered') return t('有输出，但被展示过滤丢弃了。');
  if (key === 'FAILED' && step.reason === 'empty_output') return t('这个 Harness 没有返回内容。');
  if (key === 'FAILED') return t('没有拿到输出。');
  if (key === 'TIMED_OUT') return t('超时后被终止，没有留下完整输出。');
  if (key === 'CANCELLED') return t('已停止。');
  return '';
}

function filterNoteText(step) {
  const bits = [];
  if (step.droppedAnswer === true) bits.push(t('回答内容被安全过滤丢弃'));
  else if (Number(step.filteredLines) > 0) bits.push(t('已过滤 {n} 行展示内容', { n: step.filteredLines }));
  if (step.rawTruncated === true) bits.push(t('原始输出过长，只保留末尾部分'));
  if (Number(step.diagnosticsTruncated) > 0) {
    bits.push(t('诊断被截断 {n} 行', { n: step.diagnosticsTruncated }));
  }
  if (Number(step.parserUnknownEvents) > 0) {
    bits.push(t('未识别 {n} 条 JSON 事件，已降级保留原始行', { n: step.parserUnknownEvents }));
  }
  if (Number(step.parserNonJsonLines) > 0) {
    bits.push(t('{n} 行非 JSON 输出，已保留原始行', { n: step.parserNonJsonLines }));
  }
  if (step.droppedAnswer === true && DROP_REASON_TEXT[step.dropReason]) {
    bits.push(`(${t(DROP_REASON_TEXT[step.dropReason])})`);
  }
  if (Number(step.outputLimitChars) > 0) {
    const limitChars = Number(step.outputLimitChars) || 0;
    if (step.outputSpillSaved === true) {
      bits.push(t('输出超过 {n} 字展示上限，后续内容已落盘（可点「查看全文」分页查看）', { n: limitChars }));
    } else {
      bits.push(
        t('输出超过 {n} 字展示上限，超出部分未保留（建议让 Agent 写入工作区文件并只回报路径与摘要）', {
          n: limitChars,
        }),
      );
    }
    if (step.outputSpillTruncated === true) bits.push(t('落盘溢出达到硬上限，已终止'));
  }
  return bits.join(' · ');
}

function syncFilterNote(channel, step) {
  const text = filterNoteText(step);
  channel.filterNote.hidden = !text;
  channel.filterText.textContent = text;
  channel.filterNote.classList.toggle('is-dropped', step.droppedAnswer === true);
}

/** 折叠标题跟着阶段走：跑着显示「正在思考」，收尾后显示「已思考」。 */
function thinkLabelText(channel) {
  const tone = channel.root.dataset.state;
  return tone === 'running' || tone === 'queued' ? t('正在思考') : t('已思考');
}

function syncThinking(channel, step, key) {
  const hasThinking = channel.thinkChars > 0 || Number(step.thinkingLength) > 0;
  channel.think.hidden = !hasThinking;
  if (!hasThinking) return;
  channel.thinkLabel.textContent = TERMINAL.has(key) ? t('已思考') : t('正在思考');
  channel.think.dataset.state = TERMINAL.has(key) ? 'done' : 'running';
}

function channelErrorText(step, key) {
  if (!step.error || !['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(key)) return '';
  // 原始报错照旧显示，另起一行给分类结论：「鉴权失败：检查密钥」比
  // 一整段 JSON 更能让人知道下一步做什么。
  const hint = step.failure && step.failure.reason ? `\n${t(step.failure.reason)}` : '';
  return `${step.error}${hint}`;
}

function scrollChannelToBottom(channel, key) {
  // 收尾时补一帧到底：流式输出很快，最后一次 rAF 可能被终态更新抢先。
  if (!channel.follow.value || !TERMINAL.has(key)) return;
  if (channel.raf) {
    cancelAnimationFrame(channel.raf);
    channel.raf = 0;
  }
  requestAnimationFrame(() => {
    channel.body.scrollTop = channel.body.scrollHeight;
  });
}

function syncChannel(step) {
  let channel = state.channels.get(step.id);
  if (!channel) {
    channel = createChannel(step);
    state.channels.set(step.id, channel);
    ui.channels.append(channel.root);
  }
  // 任务视图点一行要能滚到对应卡片：id 挂在根节点上，不靠文本匹配。
  channel.root.dataset.stepId = step.id;

  const key = step.state || 'PENDING';
  const tone = stateTone(key, step.reason);
  channel.root.dataset.state = tone;
  channel.status.dataset.state = tone;
  channel.statusText.textContent = stepText(key, step.reason);
  channel.sub.textContent = channelMetaBits(step, key);
  channel.duration.textContent = channelDurationText(step, key);

  if (!channel.chars) {
    const placeholder = channelPlaceholderText(step, key);
    if (placeholder) {
      setPlaceholder(channel.out, placeholder);
      // 运行中已经有思考内容时，正文区先不挂「正在思考…」的占位：
      // 折叠块标题已经说明在看什么，等真开始写正文再显示。
      channel.out.hidden = channel.thinkChars > 0 && (key === 'RUNNING' || key === 'RETRYING');
    } else {
      channel.out.hidden = false;
    }
  } else {
    channel.out.hidden = false;
  }
  syncThinking(channel, step, key);

  const errorText = channelErrorText(step, key);
  if (errorText) showChannelError(channel, errorText);
  else clearChannelError(channel);
  syncFilterNote(channel, step);
  scrollChannelToBottom(channel, key);

  channel.copy.disabled = !channel.chars;
  channel.download.disabled = !channel.chars;
  // 运行中 raw 尚未落盘；收尾后（含旧记录）开放入口，旧记录由接口返回明确提示。
  channel.rawBtn.disabled = !(step.rawAvailable === true || TERMINAL.has(key));
  channel.viewBtn.disabled = !(TERMINAL.has(key) || channel.chars > 0);
  return channel;
}

/**
 * 圆桌会给每个参与者产出多轮卡片。列数按参与者数量固定，
 * 这样第 1 轮和第 2 轮能上下对齐，而不是被 auto-fit 打散成 4+2。
 * 但固定的列数不能超过窗口放得下的数量，否则会横向溢出把最后一列切掉。
 */
function syncChannelLayout(run) {
  if (!run) return;
  const participants = new Set((run.steps || []).map((step) => step.harnessId)).size;
  const MIN_CARD = 240;
  const GAP = 12;
  const width = ui.channels.clientWidth || 0;
  const fit = Math.max(1, Math.floor((width + GAP) / (MIN_CARD + GAP)));
  const cols = Math.min(participants, fit);
  if (run.mode === 'roundtable' && cols > 1) {
    ui.channels.style.setProperty('--cols', String(cols));
  } else {
    ui.channels.style.removeProperty('--cols');
  }
  // 话题历史跟着每次运行快照刷新（自带指纹跳过；缩放时也不会重复重建）。
  renderThread();
}

function showChannelError(channel, message) {
  const text = String(message || t('未知错误'));
  if (channel.error) {
    const span = channel.error.querySelector('span');
    if (span) span.textContent = text;
    return;
  }
  const note = elem('p', 'err-note');
  note.append(icon('i-alert'), elem('span', null, text));
  channel.root.insertBefore(note, channel.root.lastElementChild);
  channel.error = note;
}

function clearChannelError(channel) {
  if (!channel.error) return;
  channel.error.remove();
  channel.error = null;
}

function appendThinking(channel, text) {
  if (!text) return;
  channel.think.hidden = false;
  channel.thinkLabel.textContent = thinkLabelText(channel);
  channel.think.dataset.state = channel.thinkLabel.textContent === t('正在思考') ? 'running' : 'done';
  // 思考内容来了：运行中的正文区先收起来（如果还挂着占位），避免两块都写
  // 「正在思考」。终态（超时/失败/已停止）的占位是解释文案，不能被藏掉。
  const tone = channel.root.dataset.state;
  if (
    !channel.chars &&
    channel.out.dataset.placeholder === '1' &&
    (tone === 'running' || tone === 'queued')
  ) {
    channel.out.hidden = true;
  }
  if (channel.thinkChars >= MAX_RENDER) return;

  const room = MAX_RENDER - channel.thinkChars;
  const slice = text.length > room ? text.slice(0, room) : text;
  channel.thinkChars += slice.length;
  channel.thinkPre.append(document.createTextNode(slice));
  if (channel.thinkChars >= MAX_RENDER && !channel.thinkTrimmed) {
    channel.thinkTrimmed = true;
    channel.thinkPre.append(
      document.createTextNode(`\n\n${t('…（界面只保留前 40 万字符，完整输出见会话文件）')}`),
    );
  }
  if (channel.follow.value) {
    if (channel.raf) cancelAnimationFrame(channel.raf);
    channel.raf = requestAnimationFrame(() => {
      channel.raf = 0;
      channel.body.scrollTop = channel.body.scrollHeight;
    });
  }
}

function renderChannelOutput(channel) {
  channel.renderTimer = 0;
  if (channel.out.dataset.placeholder === '1') return;
  const stick = channel.follow.value;
  const keepTop = channel.body.scrollTop;
  renderMarkdown(channel.out, channel.text);
  decorateEvidence(channel.out, state.run);
  channel.out.classList.remove('is-placeholder');
  if (channel.trimmed) {
    channel.out.append(elem('p', 'ch-trim-note', t('…（界面只保留前 40 万字符，完整输出见会话文件）')));
  }
  if (stick) {
    if (channel.raf) cancelAnimationFrame(channel.raf);
    channel.raf = requestAnimationFrame(() => {
      channel.raf = 0;
      channel.body.scrollTop = channel.body.scrollHeight;
    });
  } else {
    channel.body.scrollTop = keepTop;
  }
}

/** Markdown 渲染比追加文本重，按节流合并连续增量；超长输出再放宽间隔。 */
function scheduleChannelRender(channel) {
  if (channel.renderTimer) return;
  const length = channel.text.length;
  const delay = length > 200_000 ? 500 : length > 80_000 ? 250 : 40;
  channel.renderTimer = setTimeout(() => {
    renderChannelOutput(channel);
  }, delay);
}

function cancelChannelRender(channel) {
  if (!channel.renderTimer) return;
  clearTimeout(channel.renderTimer);
  channel.renderTimer = 0;
}

function appendChunk(stepId, text, stream) {
  const channel = state.channels.get(stepId);
  if (!channel || !text) return;
  if (stream === 'think') {
    appendThinking(channel, text);
    return;
  }
  if (stream === 'sub') channel.subTag.hidden = false;
  if (channel.out.dataset.placeholder === '1') {
    channel.out.textContent = '';
    channel.out.classList.remove('is-placeholder');
    delete channel.out.dataset.placeholder;
  }
  channel.out.hidden = false;
  if (channel.chars >= MAX_RENDER) return;

  const room = MAX_RENDER - channel.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  channel.chars += slice.length;
  channel.text += slice;
  if (channel.chars >= MAX_RENDER && !channel.trimmed) channel.trimmed = true;
  scheduleChannelRender(channel);
  channel.copy.disabled = false;
  channel.download.disabled = false;
}

function replaceChannelText(stepId, text, stream = 'out') {
  const channel = state.channels.get(stepId);
  if (!channel) return;
  if (stream === 'think') {
    channel.thinkPre.textContent = '';
    channel.thinkChars = 0;
    channel.thinkTrimmed = false;
    appendThinking(channel, text || '');
    return;
  }
  cancelChannelRender(channel);
  channel.out.textContent = '';
  channel.out.classList.remove('is-placeholder');
  delete channel.out.dataset.placeholder;
  channel.out.hidden = false;
  channel.chars = 0;
  channel.trimmed = false;
  channel.text = '';
  if (text) appendChunk(stepId, text);
}

/* ── 舞台：汇总 ─────────────────────────────────────────── */

/** 汇总者的思考折叠区：内容来自 think 片段或历史快照，不和结论正文混在一起。 */
function syncSynthThinking(item, done) {
  if (!ui.synthThink) return;
  const hasThinking = (state.synth?.thinkChars || 0) > 0 || Number(item.thinkingLength) > 0;
  ui.synthThink.hidden = !hasThinking;
  if (!hasThinking) return;
  ui.synthThinkLabel.textContent = done ? t('已思考') : t('正在思考');
  ui.synthThink.dataset.state = done ? 'done' : 'running';
}

function cancelSynthRender() {
  if (!state.synth?.renderTimer) return;
  clearTimeout(state.synth.renderTimer);
  state.synth.renderTimer = 0;
}

function renderSynthOutput(target = state.synth) {
  if (!target) return;
  target.renderTimer = 0;
  // 回调触发时这一幕可能已经换掉：只认自己当初排队的那个对象，不碰新一幕。
  if (state.synth !== target || target.placeholder) return;
  renderMarkdown(ui.synthBody, target.text || '');
  decorateEvidence(ui.synthBody, state.run);
  if (ui.synthesis.open) ui.synthBody.scrollTop = ui.synthBody.scrollHeight;
}

function scheduleSynthRender() {
  if (!state.synth || state.synth.renderTimer) return;
  const target = state.synth;
  const length = target.text?.length || 0;
  const delay = length > 200_000 ? 500 : length > 80_000 ? 250 : 40;
  target.renderTimer = setTimeout(() => {
    renderSynthOutput(target);
  }, delay);
}

function syncSynthTools(item, done) {
  const hasItem = Boolean(item && item.id);
  for (const [node, enabled] of [
    [ui.synthView, hasItem && (done || (state.synth?.chars || 0) > 0)],
    [ui.synthRaw, hasItem && (done || item?.rawAvailable === true)],
    [ui.synthDownload, hasItem && (done || (state.synth?.chars || 0) > 0)],
  ]) {
    if (node) node.disabled = !enabled;
  }
}

function bindSynthesisTools() {
  const pick = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  ui.synthView?.addEventListener('click', (event) => {
    pick(event);
    const item = state.run?.synthesis;
    if (item?.id) outputViewer?.open(state.run.id, item);
  });
  ui.synthRaw?.addEventListener('click', (event) => {
    pick(event);
    const item = state.run?.synthesis;
    if (item?.id) openRawOutput(state.run.id, item);
  });
  ui.synthDownload?.addEventListener('click', (event) => {
    pick(event);
    const item = state.run?.synthesis;
    if (item?.id) downloadStepOutput(item, ui.synthDownload);
  });
  syncSynthTools(null, false);
}

function syncSynthesis(run) {
  const item = run.synthesis;
  if (!item) {
    ui.synthesis.hidden = true;
    return;
  }
  ui.synthesis.hidden = false;

  // 汇总换人重试时会换一个新的 synthesis id。输出缓冲必须跟着清空：
  // 否则上一个 Harness 半途留下的残字会粘在新结论的最前面，读起来像同一段。
  if (!state.synth || state.synth.id !== item.id) {
    cancelSynthRender();
    state.synth = {
      id: item.id,
      chars: 0,
      placeholder: true,
      thinkChars: 0,
      thinkTrimmed: false,
      text: '',
      renderTimer: 0,
    };
    ui.synthBody.textContent = t('正在整理…');
    ui.synthBody.classList.add('is-placeholder');
    if (ui.synthThink) {
      ui.synthThink.hidden = true;
      ui.synthThink.open = false;
      ui.synthThinkPre.textContent = '';
      ui.synthThinkLabel.textContent = t('正在思考');
    }
  }

  const bits = [];
  if (item.name) bits.push(item.name);
  bits.push(item.state ? stepText(item.state, item.reason) : t('汇总'));
  // 汇总跑空会换人重试。换过就得说出来，否则用户只看到名字变了，以为是认错人。
  if (Number(item.attempt) > 1) bits.push(t('第 {n} 次尝试', { n: item.attempt }));
  if (Number.isFinite(Number(item.durationMs))) bits.push(formatDuration(item.durationMs));
  ui.synthMeta.textContent = bits.join(' · ');

  const done = TERMINAL.has(item.state);
  // 卡片已经排到第二行时（圆桌多轮）不自动展开汇总，否则会把多出来的那一行压成一条缝。
  // 汇总条本身还在，用户点一下就能展开。
  const oneRow = (run.steps || []).length <= 3;
  if (item.state === 'COMPLETED' && done && oneRow && !state.synthOpened && !state.synthTouched) {
    ui.synthesis.open = true;
    state.synthOpened = true;
  }
  if (!state.synth.chars && done && item.state !== 'COMPLETED') {
    cancelSynthRender();
    ui.synthBody.textContent = item.error ? t(item.error) : t('没有可汇总的产出。');
    ui.synthBody.classList.add('is-placeholder');
    state.synth.placeholder = true;
    state.synth.text = '';
    // 点停止时汇总通常刚启动、一个字都没有。这时展开空面板只会挤占频道区。
    if (item.state === 'CANCELLED' && !state.synthTouched) ui.synthesis.open = false;
  }
  if (item.error && item.state === 'COMPLETED') ui.synthMeta.textContent += ` · ${t(item.error)}`;
  ui.copySynth.disabled = !state.synth.chars;
  syncSynthTools(item, done);
  // 汇总者自己也可能有思考过程：和正文分开折叠展示，不混进最终结论。
  syncSynthThinking(item, done);
}

function appendSynth(text, stream) {
  if (!text) return;
  // 带上当前这次汇总的 id：applyRun 一定先于第一段字符到达，所以这里读得到。
  // 有了 id，syncSynthesis 才能分辨「同一趟汇总的后续字符」和「换人重试的第一段字符」。
  if (!state.synth) {
    state.synth = {
      id: state.run?.synthesis?.id,
      chars: 0,
      placeholder: true,
      thinkChars: 0,
      thinkTrimmed: false,
      text: '',
      renderTimer: 0,
    };
  }
  if (stream === 'think') {
    // 汇总的思考过程：单独折叠区，不写进 synthBody（结论）。
    if (!ui.synthThink) return;
    if (!state.synth.thinkChars) state.synth.thinkChars = 0;
    ui.synthThink.hidden = false;
    const done = TERMINAL.has(state.run?.synthesis?.state);
    ui.synthThinkLabel.textContent = done ? t('已思考') : t('正在思考');
    ui.synthThink.dataset.state = done ? 'done' : 'running';
    if (state.synth.thinkChars >= MAX_RENDER) return;
    const room = MAX_RENDER - state.synth.thinkChars;
    const slice = text.length > room ? text.slice(0, room) : text;
    state.synth.thinkChars += slice.length;
    ui.synthThinkPre.append(document.createTextNode(slice));
    if (state.synth.thinkChars >= MAX_RENDER && !state.synth.thinkTrimmed) {
      state.synth.thinkTrimmed = true;
      ui.synthThinkPre.append(
        document.createTextNode(`\n\n${t('…（界面只保留前 40 万字符，完整输出见会话文件）')}`),
      );
    }
    if (ui.synthesis.open && ui.synthThink.open) {
      ui.synthThinkPre.scrollTop = ui.synthThinkPre.scrollHeight;
    }
    return;
  }
  if (state.synth.placeholder) {
    ui.synthBody.textContent = '';
    ui.synthBody.classList.remove('is-placeholder');
    state.synth.placeholder = false;
  }
  if (state.synth.chars >= MAX_RENDER) return;
  const room = MAX_RENDER - state.synth.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  state.synth.chars += slice.length;
  state.synth.text = (state.synth.text || '') + slice;
  scheduleSynthRender();
  ui.copySynth.disabled = false;
}

/* ── 运行快照 ───────────────────────────────────────────── */

/**
 * 运行进度条文字。
 *
 * 只报能数出来的东西：完成几个、在跑几个、在等几个、第几轮、什么时候更新的、
 * 正在换谁重试。这里没有百分比，也不打算造一个——多 Agent 一次调用的耗时
 * 取决于模型和工具，没有可靠分母，任何百分比都是猜的。
 */

/* ── 同一话题的多轮对话：此前各轮的问题与回答摘要 ───────── */

function threadSignature(past, run) {
  return JSON.stringify([
    past.map((item) => [
      item?.run?.id || '',
      item?.run?.turn || 1,
      item?.run?.state || '',
      item?.run?.outcome || '',
      item?.run?.prompt || '',
      item?.answer?.text || '',
      item?.answer?.kind || '',
      item?.answer?.truncated === true,
    ]),
    run?.id || '',
    run?.turn || 1,
    run?.prompt || '',
  ]);
}

function makeTurnHead(turn, mode, stateKey, outcome, withState) {
  const head = elem('div', 'turn-head');
  head.append(elem('span', 'turn-tag', t('第 {n} 轮对话', { n: turn })));
  if (mode) head.append(elem('span', 'turn-mode', modeName(mode)));
  if (withState) head.append(elem('span', 'turn-state', runText(stateKey || '', outcome || null)));
  return head;
}

function makeTurnQuestion(prompt) {
  const q = elem('div', 'turn-q');
  q.append(
    elem('span', 'turn-role', t('你')),
    elem('p', 'turn-prompt-text', String(prompt || '').trim() || t('（无指令）')),
  );
  return q;
}

/** 此前一轮的回答折叠块：默认收起，点开看结论；截断时写明原文在哪。 */
function pastAnswerBlock(answer, answerText, run) {
  const det = elem('details', 'turn-answer');
  const sum = elem('summary');
  sum.append(
    elem('span', 'turn-answer-label', answer.kind === 'synthesis' ? t('汇总结论') : t('协作结果')),
    elem('span', 'turn-answer-hint', t('点击展开')),
  );
  const body = elem('div', 'turn-answer-body md');
  renderMarkdown(body, answerText);
  decorateEvidence(body, run);
  if (answer.truncated) {
    body.append(
      elem(
        'p',
        'field-note',
        t('…（这里只显示前 {n} 字符，完整内容在那一轮的记录里）', { n: answerText.length }),
      ),
    );
  }
  det.append(sum, body);
  return det;
}

function pastTurnCard(item) {
  const pastRun = item?.run || {};
  const answer = item?.answer || {};
  const card = elem('article', 'turn-past');
  card.dataset.runId = pastRun.id || '';
  const turn = Number(pastRun.turn) > 0 ? Number(pastRun.turn) : 1;
  card.append(makeTurnHead(turn, pastRun.mode, pastRun.state, pastRun.outcome, true));
  card.append(makeTurnQuestion(pastRun.prompt));
  const answerText = String(answer.text || '').trim();
  if (answerText) {
    card.append(pastAnswerBlock(answer, answerText, pastRun));
  } else if (pastRun.state && !TERMINAL.has(pastRun.state)) {
    card.append(elem('p', 'field-note', t('这一轮还在运行。')));
  }
  return card;
}

/** 换幕 / 清台前取消所有尚未触发的渲染定时器。 */
function cancelPendingRenders() {
  for (const channel of state.channels.values()) cancelChannelRender(channel);
  cancelSynthRender();
}

function citationSignature(run) {
  const list = Array.isArray(run?.citations) ? run.citations : [];
  return JSON.stringify([
    run?.id || '',
    list.map((item) => [
      item?.type || 'material',
      item?.id || '',
      Number(item?.from) || 0,
      Number(item?.to) || Number(item?.from) || 0,
      item?.valid === true ? 1 : 0,
      item?.status || '',
      item?.reason || '',
    ]),
  ]);
}

function resetCitations() {
  citationSig = '';
}

/** 引用校验完成后原地刷新实时卡片/汇总里的 chip 状态（有效/无效/过期/未验证）。 */
function syncCitations(run) {
  if (!run?.id) return;
  const sig = citationSignature(run);
  if (sig === citationSig) return;
  citationSig = sig;
  for (const channel of state.channels.values()) {
    if (channel.out?.dataset?.placeholder === '1') continue;
    refreshEvidence(channel.out, run);
  }
  if (ui.synthBody && !state.synth?.placeholder) refreshEvidence(ui.synthBody, run);
}

/** 舞台被清空 / 重新开始一条话题时清掉历史区与渲染指纹。 */
function resetThread() {
  threadSig = '';
  if (!ui.threadHistory) return;
  ui.threadHistory.hidden = true;
  ui.threadHistory.replaceChildren();
}

/**
 * 同一话题此前各轮的问题与回答摘要（多轮协作）。
 *
 * 单轮会话保持原来的样子（标题已写着问题），只有多轮才铺开对话记录；
 * 当前轮的回答仍由频道卡片与汇总区展示，这里只补它的用户消息。
 */
function renderThread() {
  const box = ui.threadHistory;
  if (!box) return;
  let past = Array.isArray(state.threadTurns) ? state.threadTurns : [];
  const run = state.run;
  const runKey = run ? run.threadId || run.id : '';
  const ownTurn = Number(run?.turn) > 0 ? Number(run.turn) : 1;
  // 分支 / 续跑 / 工作流等直接跟随另一条话题的运行：旧话题的历史轮次、
  // 「最新轮次」都必须换到新话题自己的，否则「继续第 N 轮」会从旧话题续号。
  if (run && state.threadKey !== runKey) {
    state.threadKey = runKey;
    state.threadLatestTurn = ownTurn;
  }
  if (run && past.length && !past.every((item) => (item?.run?.threadId || item?.run?.id) === runKey)) {
    past = [];
    state.threadTurns = [];
    state.threadLatestTurn = ownTurn;
  }
  const sig = threadSignature(past, run);
  if (sig === threadSig) return;
  threadSig = sig;
  const multi = past.length > 0 || Number(run?.turn) > 1;
  if (!multi || !run) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of past) frag.append(pastTurnCard(item));
  const cur = elem('article', 'turn-current');
  const turn = Number(run.turn) > 0 ? Number(run.turn) : past.length + 1;
  cur.append(makeTurnHead(turn, run.mode, run.state, run.outcome, false));
  cur.append(makeTurnQuestion(run.prompt));
  frag.append(cur);
  box.replaceChildren(frag);
  box.hidden = false;
}
