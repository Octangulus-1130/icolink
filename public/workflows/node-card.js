/* icolink · 节点卡片
   画布上每个节点长什么样：类型图标、状态徽标、标题、一行正文、meta、端口。
   这里只拼 DOM，交互（点击、拖动、连线、键盘）由编辑器通过回调注入。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { JOIN_MODES, KINDS, effectiveIndependenceOf, reviewIndependenceLabel } from '../workflow-model.js';
import { h, svgEl } from './fields.js';
import { STATUS_TEXT } from './status.js';

const OP_TEXT = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  matches: '匹配',
};

/** 状态 → 样式钩子（CSS 用小写语义名）。 */
function applyStatusClass(el, state) {
  const map = {
    pending: 'is-pending',
    running: 'is-running',
    ok: 'is-ok',
    failed: 'is-failed',
    blocked: 'is-blocked',
    skipped: 'is-skipped',
    human: 'is-human',
    unverified: 'is-blocked',
  };
  el.dataset.state = state;
  if (map[state]) el.classList.add(map[state]);
}

/** 标题行右侧的状态徽标：颜色只表达状态，类型由色轨与图标承担。 */
function statusBadge(state) {
  const span = h('span', 'wf-node-status');
  span.append(h('span', 'dot'));
  span.append(h('span', '', t(STATUS_TEXT[state] || '未运行')));
  return span;
}

/** 卡片正文那一行字。 */
function nodeBody(node) {
  // 汇合节点的信息是策略与依赖数，正文没有第二条可读内容；
  // 留一句「还没有任务说明」只会占地方。
  if (node.kind === 'join') return '';
  if (node.kind === 'condition') {
    const op = OP_TEXT[node.condition?.op] || '包含';
    return t('上游输出{op}「{value}」时走成立一侧', { op, value: node.condition?.value || '' });
  }
  if (node.kind === 'input' || node.kind === 'output') {
    return (node.files || []).length ? node.files.join('、') : t('还没有填写文件');
  }
  if (node.kind === 'verify') {
    return t('由 {who} 复核，最多改 {n} 版', {
      who: node.assignedHarness || t('未指定'),
      n: node.reviewPolicy?.maxRevisions ?? 1,
    });
  }
  return node.description || t('还没有任务说明');
}

/**
 * 一个节点卡片。
 *
 * @param {object} ctx
 * @param {string} ctx.selectedId      主选节点
 * @param {Set<string>} ctx.multi      多选集合
 * @param {Array} ctx.templates        模板列表（子流程节点显示引用信息）
 * @param {(event:KeyboardEvent, node:object)=>void} ctx.onKeydown
 * @param {(el:HTMLElement, node:object)=>void} ctx.bind   指针手势
 * @param {(node:object)=>{state:string}} ctx.statusOf
 */
function nodeCardLabel(node, info) {
  return `${node.title || node.id}，${t(KINDS[node.kind]?.label || '任务')}，${t(
    STATUS_TEXT[info.state] || '未运行',
  )}`;
}

function appendNodeHead(el, node, info) {
  const head = h('div', 'wf-node-head');
  const icon = h('span', 'wf-node-icon');
  const glyph = svgEl('svg', { 'aria-hidden': 'true' });
  glyph.append(svgEl('use', { href: `#i-kind-${KINDS[node.kind] ? node.kind : 'agent'}` }));
  icon.append(glyph);
  head.append(icon);
  head.append(h('span', 'wf-node-kind', t(KINDS[node.kind]?.label || '任务')));
  // 状态放在标题行右侧，与类型徽标分离：颜色只表达状态，类型由色轨/图标承担。
  head.append(statusBadge(info.state));
  el.append(head);
}

function templateMetaText(node, templates) {
  const template = (templates || []).find((item) => item.id === node.templateId);
  if (!template) return t('未选择模板');
  const count = Number(template.tasks);
  const countText = Number.isFinite(count) ? ` · ${t('{n} 个节点', { n: count })}` : '';
  return `${template.name} · v${template.version}${countText}`;
}

function joinMetaText(node) {
  // 汇合策略是「下游什么时候开始」的关键信息，直接挂在节点上。
  const mode = JOIN_MODES[node.joinMode] || JOIN_MODES.all;
  const need =
    node.joinMode === 'quorum' ? ` ${Number(node.joinCount) || 0}/${(node.dependencies || []).length}` : '';
  return `${t(mode.label)}${need}`;
}

function appendNodeMeta(el, node, templates, currentTemplate) {
  const meta = h('div', 'wf-node-meta');
  // verify 的正文已经写了「由谁复核」，meta 再写一遍是重复。
  if (node.kind === 'agent') {
    meta.append(h('span', '', node.assignedHarness || t('自动分配')));
  }
  if (node.kind === 'agent' || node.kind === 'verify') {
    const independence = effectiveIndependenceOf(node, currentTemplate);
    const pill = h(
      'span',
      'wf-node-independence',
      t('独立性：{value}', { value: t(reviewIndependenceLabel(independence)) }),
    );
    pill.title = t('复核独立性');
    meta.append(pill);
  }
  if (node.kind === 'join') meta.append(h('span', 'wf-node-join', joinMetaText(node)));
  if (node.kind === 'subflow') meta.append(h('span', 'wf-node-tpl', templateMetaText(node, templates)));
  if ((node.dependencies || []).length) {
    meta.append(h('span', '', t('依赖 {n}', { n: node.dependencies.length })));
  }
  if (meta.childElementCount) el.append(meta);
}

function appendConditionPorts(el) {
  for (const matches of [true, false]) {
    const port = h('span', `wf-port out ${matches ? 'true' : 'false'}`);
    port.dataset.matches = matches ? 'true' : 'false';
    port.title = t(matches ? '连到「成立」一侧' : '连到「不成立」一侧');
    el.append(port);
    el.append(h('span', `wf-port-label ${matches ? 'is-true' : 'is-false'}`, t(matches ? '成立' : '不成立')));
  }
}

function appendNodePorts(el, node, metaInfo) {
  if (metaInfo.inputs) {
    const port = h('span', 'wf-port in');
    port.title = t('入口');
    el.append(port);
  }
  if (!metaInfo.outputs) return;
  if (node.kind === 'condition') {
    appendConditionPorts(el);
    return;
  }
  const port = h('span', 'wf-port out');
  port.dataset.matches = 'true';
  port.title = t('从入口拖到另一个节点');
  el.append(port);
}

export function createNodeCard(ctx, node) {
  const { selectedId, multi, templates, currentTemplate, onKeydown, bind, statusOf } = ctx;
  const info = statusOf(node);
  const el = h('div', `wf-node kind-${node.kind}`);
  el.dataset.id = node.id;
  // 键盘可达（C04-1）：Tab 进来、方向键换节点、Enter 编辑属性。
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', nodeCardLabel(node, info));
  el.addEventListener('keydown', (event) => onKeydown(event, node));
  if (node.id === selectedId) el.classList.add('is-selected');
  else if (multi.has(node.id)) el.classList.add('is-multi');
  applyStatusClass(el, info.state);
  const pos = node.position || { x: 40, y: 40 };
  el.style.left = `${pos.x}px`;
  el.style.top = `${pos.y}px`;

  appendNodeHead(el, node, info);
  el.append(h('div', 'wf-node-title', node.title || node.id));
  const body = nodeBody(node);
  if (body) el.append(h('div', 'wf-node-body', body));
  appendNodeMeta(el, node, templates, currentTemplate);
  appendNodePorts(el, node, KINDS[node.kind] || KINDS.agent);
  bind(el, node);
  return el;
}
