/* icolink · 输出卡片与合成区
   运行进行中的频道卡片：创建、状态同步、增量字符、错误行、合成区。
   这一层只管把事件画出来，不发起任何请求。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

let ui;
let state;
let MAX_RENDER;
let TERMINAL;
let ROLE_TEXT;
let STEP_TEXT;
const deps = {};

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
function copyText(...args) {
  return deps.copyText(...args);
}

export function createChannelsController(ctx) {
  Object.assign(deps, ctx);
  ({ ui, state, MAX_RENDER, TERMINAL, ROLE_TEXT, STEP_TEXT } = ctx);
  return {
    appendChunk,
    replaceChannelText,
    appendSynth,
    syncChannelLayout,
    syncSynthesis,
    syncChannel,
    showChannelError,
    clearChannelError,
  };
}

function atBottom(element) {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 48;
}

function setPlaceholder(pre, text) {
  pre.textContent = text;
  pre.classList.add('is-placeholder');
  pre.dataset.placeholder = '1';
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
  const pre = elem('pre', 'is-placeholder', t('等待启动…'));
  pre.dataset.placeholder = '1';
  body.append(pre);

  const foot = elem('footer', 'ch-foot');
  const duration = elem('span', null, '—');
  const download = elem('button', 'mini', t('下载全文'));
  download.type = 'button';
  download.disabled = true;
  download.addEventListener('click', () => downloadStepOutput(step, download));
  const copy = elem('button', 'mini', t('复制'));
  copy.type = 'button';
  copy.disabled = true;
  copy.addEventListener('click', () => copyText(pre.textContent, copy));
  foot.append(duration, elem('span', 'spacer'), download, copy);

  root.append(head, body, foot);

  return {
    root,
    status,
    statusText,
    sub,
    subTag,
    pre,
    duration,
    download,
    copy,
    body,
    follow,
    raf: 0,
    error: null,
    chars: 0,
    trimmed: false,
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

function channelPlaceholderText(step, key) {
  if (key === 'PENDING' || key === 'QUEUED') return t('等待启动…');
  if (key === 'RUNNING' || key === 'RETRYING') return t('正在启动…');
  if (key === 'FAILED' && step.reason === 'empty_output') return t('这个 Harness 没有返回内容。');
  if (key === 'FAILED') return t('没有拿到输出。');
  if (key === 'TIMED_OUT') return t('超时后被终止，没有留下完整输出。');
  if (key === 'CANCELLED') return t('已停止。');
  return '';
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
    if (placeholder) setPlaceholder(channel.pre, placeholder);
  }

  const errorText = channelErrorText(step, key);
  if (errorText) showChannelError(channel, errorText);
  else clearChannelError(channel);
  scrollChannelToBottom(channel, key);

  channel.copy.disabled = !channel.chars;
  channel.download.disabled = !channel.chars;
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

function appendChunk(stepId, text, stream) {
  const channel = state.channels.get(stepId);
  if (!channel || !text) return;
  if (stream === 'sub') channel.subTag.hidden = false;
  if (channel.pre.dataset.placeholder === '1') {
    channel.pre.textContent = '';
    channel.pre.classList.remove('is-placeholder');
    delete channel.pre.dataset.placeholder;
  }
  if (channel.chars >= MAX_RENDER) return;

  const room = MAX_RENDER - channel.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  channel.chars += slice.length;

  const stick = channel.follow.value;
  channel.pre.append(document.createTextNode(slice));
  if (channel.chars >= MAX_RENDER && !channel.trimmed) {
    channel.trimmed = true;
    channel.pre.append(
      document.createTextNode(`\n\n${t('…（界面只保留前 40 万字符，完整输出见会话文件）')}`),
    );
  }
  // 同步写 scrollTop 会在快速流式输出时掉队（布局还没更新），改用 rAF 合并到下一帧。
  if (stick) {
    if (channel.raf) cancelAnimationFrame(channel.raf);
    channel.raf = requestAnimationFrame(() => {
      channel.raf = 0;
      channel.body.scrollTop = channel.body.scrollHeight;
    });
  }
  channel.copy.disabled = false;
  channel.download.disabled = false;
}

function replaceChannelText(stepId, text) {
  const channel = state.channels.get(stepId);
  if (!channel) return;
  channel.pre.textContent = '';
  channel.pre.classList.remove('is-placeholder');
  delete channel.pre.dataset.placeholder;
  channel.chars = 0;
  channel.trimmed = false;
  appendChunk(stepId, text || '');
}

/* ── 舞台：汇总 ─────────────────────────────────────────── */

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
    state.synth = { id: item.id, chars: 0, placeholder: true };
    ui.synthBody.textContent = t('正在整理…');
    ui.synthBody.classList.add('is-placeholder');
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
    ui.synthBody.textContent = item.error || t('没有可汇总的产出。');
    ui.synthBody.classList.add('is-placeholder');
    state.synth.placeholder = true;
    // 点停止时汇总通常刚启动、一个字都没有。这时展开空面板只会挤占频道区。
    if (item.state === 'CANCELLED' && !state.synthTouched) ui.synthesis.open = false;
  }
  if (item.error && item.state === 'COMPLETED') ui.synthMeta.textContent += ` · ${item.error}`;
  ui.copySynth.disabled = !state.synth.chars;
}

function appendSynth(text) {
  if (!text) return;
  // 带上当前这次汇总的 id：applyRun 一定先于第一段字符到达，所以这里读得到。
  // 有了 id，syncSynthesis 才能分辨「同一趟汇总的后续字符」和「换人重试的第一段字符」。
  if (!state.synth) state.synth = { id: state.run?.synthesis?.id, chars: 0, placeholder: true };
  if (state.synth.placeholder) {
    ui.synthBody.textContent = '';
    ui.synthBody.classList.remove('is-placeholder');
    state.synth.placeholder = false;
  }
  if (state.synth.chars >= MAX_RENDER) return;
  const room = MAX_RENDER - state.synth.chars;
  const slice = text.length > room ? text.slice(0, room) : text;
  state.synth.chars += slice.length;
  ui.synthBody.append(document.createTextNode(slice));
  ui.copySynth.disabled = false;
  if (ui.synthesis.open) {
    if (state.synthRaf) cancelAnimationFrame(state.synthRaf);
    state.synthRaf = requestAnimationFrame(() => {
      state.synthRaf = 0;
      ui.synthBody.scrollTop = ui.synthBody.scrollHeight;
    });
  }
}

/* ── 运行快照 ───────────────────────────────────────────── */

/**
 * 运行进度条文字。
 *
 * 只报能数出来的东西：完成几个、在跑几个、在等几个、第几轮、什么时候更新的、
 * 正在换谁重试。这里没有百分比，也不打算造一个——多 Agent 一次调用的耗时
 * 取决于模型和工具，没有可靠分母，任何百分比都是猜的。
 */
