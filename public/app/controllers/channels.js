/* eslint-disable max-lines, max-lines-per-function -- F1 频道摘要/折叠/更多菜单与合成区/历史轮次同属一个视图控制器，单卡 DOM 装配集中便于核对状态同步。 */
/* icolink · 输出卡片与合成区
   运行进行中的频道卡片：创建、状态同步、增量字符、错误行、合成区。
   这一层只管把事件画出来，不发起任何请求。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { renderMarkdown, stripKnowledgeBlocks } from '../../markdown.js';
import { createRawOutputViewer } from '../../raw-output.js';
import { createOutputViewer } from '../../output-viewer.js';
import { compactSummary } from '../channel-summary.js';
import { activityAnnouncement, activityIntervalMs, activityLine } from '../activity-model.js';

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
function decorateEvidence(...args) {
  return deps.decorateEvidence?.(...args);
}
function refreshEvidence(...args) {
  return deps.refreshEvidence?.(...args);
}
function harnessLabel(...args) {
  return deps.harnessLabel?.(...args) || '';
}

// 多轮话题历史区的渲染指纹：只在内容真的变了时重建 DOM。
let threadSig = '';
// H1.3：活动行的单一节流计时器（每 1 秒只更新文本，不重建卡片；无运行中卡片/离开页面即停）。
let activityTimer = null;

function stopActivityTimer() {
  if (activityTimer) {
    window.clearInterval(activityTimer);
    activityTimer = null;
  }
}

function applyChannelActivity(channel, line, step = null) {
  if (!channel?.activity) return;
  if (!line.visible) {
    channel.activity.hidden = true;
    channel.activity.textContent = '';
    channel.activity.dataset.kind = 'done';
    channel.root.dataset.activity = '';
    if (channel.activityLive && channel.activityLive.textContent) channel.activityLive.textContent = '';
    return;
  }
  channel.activity.hidden = false;
  channel.activity.dataset.kind = line.kind;
  channel.root.dataset.activity = line.kind;
  if (channel.activity.textContent !== line.text) channel.activity.textContent = line.text;
  // H2.0：运行中只保留一条活动行，旧的占位状态预览（“正在思考…/等待启动…”）不再重复显示。
  if (!channel.chars && channel.out?.dataset.placeholder === '1') channel.out.hidden = true;
  // 只有离散动作变化才更新 polite live 区域；每秒耗时只在视觉行变化，避免朗诵风暴。
  if (channel.activityLive) {
    const announce = activityAnnouncement(step);
    if (channel.activityLive.textContent !== announce) channel.activityLive.textContent = announce;
  }
}

function syncRowActivity(now) {
  const nodes = document.querySelectorAll('.rt-activity[data-activity-step-id]');
  for (const node of nodes) {
    const stepId = node.dataset.activityStepId || '';
    const step = (state.run?.steps || []).find((item) => item.id === stepId);
    const line = activityLine(step, { now });
    if (line.visible) {
      node.hidden = false;
      node.dataset.kind = line.kind;
      if (node.textContent !== line.text) node.textContent = line.text;
    } else {
      node.hidden = true;
      node.textContent = '';
    }
  }
}

function tickActivity() {
  const now = Date.now();
  let anyActive = false;
  for (const channel of state.channels.values()) {
    let step = channel.lastStep;
    try {
      step = currentStepOf(channel.lastStep || {});
    } catch {
      step = channel.lastStep;
    }
    const live = step && ['RUNNING', 'RETRYING', 'QUEUED', 'PENDING'].includes(String(step.state || ''));
    if (live || channel.activity?.hidden === false) {
      const line = activityLine(step, { now });
      applyChannelActivity(channel, line, step);
      if (line.visible) anyActive = true;
    } else if (channel.activity && !channel.activity.hidden) {
      applyChannelActivity(channel, { visible: false, kind: 'done', text: '' }, step);
    }
  }
  syncRowActivity(now);
  const rowActive = (state.run?.steps || []).some((step) =>
    ['RUNNING', 'RETRYING', 'QUEUED', 'PENDING'].includes(String(step?.state || '')),
  );
  if (!anyActive && !rowActive) stopActivityTimer();
}

function ensureActivityTimer() {
  if (activityTimer) return;
  activityTimer = window.setInterval(tickActivity, activityIntervalMs());
}

export function createChannelsController(ctx) {
  Object.assign(deps, ctx);
  ({ ui, state, MAX_RENDER, TERMINAL, ROLE_TEXT, STEP_TEXT } = ctx);
  rawViewer = createRawOutputViewer(ctx.rawViewerDeps || {});
  outputViewer = createOutputViewer(ctx.rawViewerDeps || {});
  bindSynthesisTools();
  window.addEventListener('beforeunload', stopActivityTimer);
  document.addEventListener('click', (event) => {
    for (const channel of state.channels.values()) {
      if (!event.target?.closest?.('.ch-more')) channel.closeMenu?.();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    for (const channel of state.channels.values()) {
      if (channel.isMenuOpen?.()) {
        channel.closeMenu(true);
        return;
      }
    }
  });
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
  const root = elem('article', 'channel is-expanded');
  const head = elem('header', 'ch-head');
  const tile = elem('span', 'tile', step.monogram || '··');
  const box = elem('div', 'ch-id');
  const displayName = harnessLabel(step.harnessId) || step.name || step.harnessId || 'Harness';
  const title = elem('h3', null, displayName);
  const sub = elem('p', null, '');
  box.append(title, sub);

  const status = elem('span', 'status');
  const statusText = elem('span', null, t(STEP_TEXT.PENDING));
  status.append(elem('span', 'dot'), statusText);
  status.dataset.state = 'queued';

  // 只有真的收到过子代理消息才亮出来，避免每张卡都挂一个无意义的标签。
  const subTag = elem('span', 'tag tag-sub', t('含子代理'));
  subTag.hidden = true;
  box.append(subTag);

  const toggle = elem('button', 'icon-btn ch-toggle');
  toggle.type = 'button';
  toggle.dataset.act = 'toggle';
  toggle.append(icon('i-chevron', 'ico'));
  const moreWrap = elem('div', 'ch-more');
  const moreBtn = elem('button', 'icon-btn ch-more-btn');
  moreBtn.type = 'button';
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.setAttribute('aria-label', t('更多操作'));
  moreBtn.title = t('更多操作');
  moreBtn.append(icon('i-more', 'ico'));
  const moreMenu = elem('div', 'ch-more-menu');
  moreMenu.setAttribute('role', 'menu');
  moreMenu.hidden = true;
  moreWrap.append(moreBtn, moreMenu);
  head.append(tile, box, status, toggle, moreWrap);

  // P0-1：展示过滤 / 安全丢弃的显式标记；有内容被过滤时明示，并可一键查看原始输出。
  const filterNote = elem('div', 'ch-filter-note');
  filterNote.hidden = true;
  const filterText = elem('span', 'ch-filter-text', '');
  const filterOpen = elem('button', 'mini ch-filter-open', t('查看原始输出'));
  filterOpen.type = 'button';
  filterOpen.addEventListener('click', () => openRawOutput(state.run?.id, currentStepOf(step)));
  filterNote.append(filterText, filterOpen);

  // 折叠态只露一两行摘要；点击摘要/标题展开正文（长输出默认截到 6–8 行内滚动）。
  const summary = elem('button', 'ch-summary');
  summary.type = 'button';
  summary.dataset.act = 'toggle';
  summary.hidden = true;
  const summaryText = elem('span', 'ch-summary-text');
  summary.append(summaryText);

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
  const duration = elem('span', 'ch-duration', '—');
  const expandFull = elem('button', 'mini ch-expand-full', t('展开全文'));
  expandFull.type = 'button';
  expandFull.dataset.act = 'expand-full';
  // 低频操作收进「更多」菜单，卡片底部不再常驻一排按钮。
  const mkMenuBtn = (label, act) => {
    const button = elem('button', 'ch-menu-item', t(label));
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.dataset.act = act;
    moreMenu.append(button);
    return button;
  };
  const viewBtn = mkMenuBtn('查看全文', 'view');
  const rawBtn = mkMenuBtn('查看原始输出', 'raw');
  const download = mkMenuBtn('下载全文', 'download');
  const copy = mkMenuBtn('复制', 'copy');
  rawBtn.disabled = true;
  viewBtn.disabled = true;
  download.disabled = true;
  copy.disabled = true;
  foot.append(duration, elem('span', 'spacer'), expandFull);
  // H1.3 活动行：视觉行每秒只改文本（不铺日志/不重建卡片）；aria-live 区域只播报离散动作变化。
  const activityEl = elem('p', 'ch-activity');
  activityEl.dataset.activity = '1';
  activityEl.setAttribute('aria-hidden', 'true');
  activityEl.hidden = true;
  const activityLive = elem('span', 'ch-activity-live visually-hidden');
  activityLive.setAttribute('role', 'status');
  activityLive.setAttribute('aria-live', 'polite');
  activityLive.setAttribute('aria-atomic', 'true');

  root.append(head, activityEl, activityLive, filterNote, summary, body, foot);

  const channel = {
    root,
    head,
    title,
    status,
    statusText,
    activity: activityEl,
    activityLive,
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
    foot,
    follow,
    summary,
    summaryText,
    toggle,
    moreBtn,
    moreMenu,
    expandFull,
    name: displayName,
    expanded: true,
    userToggled: false,
    full: false,
    lastStep: step,
    lastKey: 'PENDING',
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
  const applyExpanded = () => {
    root.classList.toggle('is-expanded', channel.expanded);
    root.classList.toggle('is-collapsed', !channel.expanded);
    channel.body.hidden = !channel.expanded;
    channel.foot.hidden = !channel.expanded;
    channel.summary.hidden = channel.expanded || channel.summarySuppressed === true;
    channel.toggle.setAttribute('aria-expanded', channel.expanded ? 'true' : 'false');
    const label = channel.expanded ? t('收起详情') : t('展开详情');
    channel.toggle.setAttribute('aria-label', label);
    channel.toggle.title = label;
    channel.summary.setAttribute('aria-label', t('展开 {name} 详情', { name: channel.name }));
    channel.expandFull.hidden = !(channel.expanded && channel.chars > 400);
  };
  const toggleExpanded = () => {
    const fromSummary = document.activeElement === summary;
    channel.expanded = !channel.expanded;
    channel.userToggled = true;
    applyExpanded();
    if (fromSummary && channel.expanded) toggle.focus();
  };
  head.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button')) return;
    toggleExpanded();
  });
  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleExpanded();
  });
  summary.addEventListener('click', toggleExpanded);
  expandFull.addEventListener('click', (event) => {
    event.stopPropagation();
    channel.full = !channel.full;
    root.classList.toggle('is-full', channel.full);
    channel.expandFull.textContent = channel.full ? t('收起全文') : t('展开全文');
  });
  channel.setMenuOpen = (open) => {
    channel.moreMenu.hidden = !open;
    channel.moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) channel.moreMenu.querySelector('button:not(:disabled)')?.focus?.();
  };
  channel.isMenuOpen = () => channel.moreMenu.hidden === false;
  channel.closeMenu = (focus = false) => {
    const wasOpen = channel.isMenuOpen();
    channel.setMenuOpen(false);
    if (focus && wasOpen) channel.moreBtn.focus?.();
  };
  channel.moreMenu.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...channel.moreMenu.querySelectorAll('button:not(:disabled)')];
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement);
    let next = at < 0 ? 0 : at;
    if (event.key === 'ArrowDown') next = (at + 1 + items.length) % items.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next].focus();
  });
  moreBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const open = channel.moreMenu.hidden !== false;
    for (const other of state.channels.values()) {
      if (other !== channel) other.closeMenu?.();
    }
    channel.setMenuOpen(open);
  });
  moreWrap.addEventListener('click', (event) => event.stopPropagation());
  viewBtn.addEventListener('click', () => {
    channel.closeMenu();
    outputViewer?.open(state.run?.id, currentStepOf(channel.lastStep));
  });
  rawBtn.addEventListener('click', () => {
    channel.closeMenu();
    openRawOutput(state.run?.id, currentStepOf(channel.lastStep));
  });
  download.addEventListener('click', () => {
    channel.closeMenu();
    downloadStepOutput(currentStepOf(channel.lastStep), download);
  });
  copy.addEventListener('click', () => {
    channel.closeMenu();
    const current = state.channels.get(channel.lastStep.id);
    const raw = current?.text || '';
    copyText(stripKnowledgeBlocks(raw), copy);
  });

  return channel;
}

function refreshChannelSummary(channel) {
  if (!channel?.summary) return;
  channel.expandFull.hidden = !(channel.expanded && channel.chars > 400);
  // 摘要只看正文前 2KB：流式追加时前缀不变就跳过正则扫描，避免长输出 O(n²)。
  const text = channel.text || '';
  const prefix = text.slice(0, 2000);
  const key = channel.lastKey || 'PENDING';
  const placeholder = channelPlaceholderText(channel.lastStep || {}, key);
  const live = key === 'PENDING' || key === 'QUEUED' || key === 'RUNNING' || key === 'RETRYING';
  const cacheKey = `${key}|${channel.lastStep?.reason || ''}|${placeholder}|${live ? 'live' : 'end'}`;
  if (channel.summaryPrefix === prefix && channel.summaryKey === cacheKey) return;
  channel.summaryPrefix = prefix;
  channel.summaryKey = cacheKey;
  const excerpt = compactSummary(prefix, 120);
  // H2.0：运行/排队中还没有真实正文摘要时，活动行已经说明当前状态，
  // 折叠摘要不再重复旧占位（“正在思考…/等待启动…”），保证每张运行中卡片只有一条活动行。
  if (!excerpt && live) {
    channel.summarySuppressed = true;
    channel.summaryText.textContent = '';
    channel.summary.hidden = true;
    return;
  }
  channel.summarySuppressed = false;
  const terminalFallback = TERMINAL.has(key) ? t('已完成，无文本摘要') : '';
  channel.summaryText.textContent = excerpt || placeholder || terminalFallback || t('等待启动…');
  channel.summary.hidden = channel.expanded;
}

function channelMetaBits(step, key) {
  const bits = [];
  if (step.role && step.role !== 'member' && ROLE_TEXT[step.role]) bits.push(roleText(step.role));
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

/** 折叠标题跟着阶段走：跑着显示中性的「思考过程」，收尾后显示「已思考」。 */
function thinkLabelText(channel) {
  const tone = channel.root.dataset.state;
  return tone === 'running' || tone === 'queued' ? t('思考过程') : t('已思考');
}

function syncThinking(channel, step, key) {
  const hasThinking = channel.thinkChars > 0 || Number(step.thinkingLength) > 0;
  channel.think.hidden = !hasThinking;
  if (!hasThinking) return;
  channel.thinkLabel.textContent = TERMINAL.has(key) ? t('已思考') : t('思考过程');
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
  channel.lastStep = step;
  channel.lastKey = key;
  channel.name = harnessLabel(step.harnessId) || step.name || step.harnessId || 'Harness';
  if (channel.title) channel.title.textContent = channel.name;
  channel.root.dataset.state = tone;
  channel.status.dataset.state = tone;
  channel.statusText.textContent = stepText(key, step.reason);
  channel.sub.textContent = channelMetaBits(step, key);
  channel.sub.hidden = !channel.sub.textContent || channel.sub.textContent === t('参与');
  const liveStep = currentStepOf(step);
  const liveLine = activityLine(liveStep, { now: Date.now() });
  applyChannelActivity(channel, liveLine, liveStep);
  if (['RUNNING', 'RETRYING', 'QUEUED', 'PENDING'].includes(key)) ensureActivityTimer();
  channel.duration.textContent = channelDurationText(step, key);
  // 单节点默认展开，长输出仍在 6–8 行内滚动；多参与者默认收成紧凑摘要行，点开看详情。
  const multi = (Array.isArray(state.run?.steps) ? state.run.steps.length : 0) > 1;
  if (!channel.userToggled) channel.expanded = !multi;
  channel.root.classList.toggle('is-expanded', channel.expanded);
  channel.root.classList.toggle('is-collapsed', !channel.expanded);
  channel.body.hidden = !channel.expanded;
  channel.foot.hidden = !channel.expanded;
  channel.summary.hidden = channel.expanded || channel.summarySuppressed === true;
  channel.toggle.setAttribute('aria-expanded', channel.expanded ? 'true' : 'false');
  const toggleLabel = channel.expanded ? t('收起详情') : t('展开详情');
  channel.toggle.setAttribute('aria-label', toggleLabel);
  channel.toggle.title = toggleLabel;
  channel.summary.setAttribute('aria-label', t('展开 {name} 详情', { name: channel.name }));
  refreshChannelSummary(channel);

  if (!channel.chars) {
    const placeholder = channelPlaceholderText(step, key);
    if (placeholder) {
      setPlaceholder(channel.out, placeholder);
      // H2.0：运行中活动行已经说明当前动作，旧的占位状态预览隐藏，避免同一张卡重复两行。
      channel.out.hidden =
        liveLine.visible || (channel.thinkChars > 0 && (key === 'RUNNING' || key === 'RETRYING'));
    } else {
      channel.out.textContent = '';
      channel.out.hidden = true;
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
  // F1：频道区改为单列紧凑列表，不再按参与者数量铺两列大卡片。
  ui.channels.style.removeProperty('--cols');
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
  channel.think.dataset.state = channel.thinkLabel.textContent === t('思考过程') ? 'running' : 'done';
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
  refreshChannelSummary(channel);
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
  refreshChannelSummary(channel);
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
  refreshChannelSummary(channel);
  if (text) appendChunk(stepId, text);
}

/* ── 舞台：汇总 ─────────────────────────────────────────── */

/** 汇总者的思考折叠区：内容来自 think 片段或历史快照，不和结论正文混在一起。 */
function syncSynthThinking(item, done) {
  if (!ui.synthThink) return;
  const hasThinking = (state.synth?.thinkChars || 0) > 0 || Number(item.thinkingLength) > 0;
  ui.synthThink.hidden = !hasThinking;
  if (!hasThinking) return;
  ui.synthThinkLabel.textContent = done ? t('已思考') : t('思考过程');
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
    ui.synthThinkLabel.textContent = done ? t('已思考') : t('思考过程');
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

function makeTurnHead(turn) {
  const head = elem('div', 'turn-head');
  head.append(elem('span', 'turn-tag', t('第 {n} 轮对话', { n: turn })));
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
