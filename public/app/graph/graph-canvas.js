/* eslint-disable max-lines, max-lines-per-function -- 画布 DOM 装配、缩放/滚动与局部更新集中一处。 */
/**
 * 运行态只读画布（批次 1a）。
 *
 * 复用 workflows 画布的视觉语言，但只读：不提供拖线/编辑/移动节点。
 * 节点状态更新走局部 DOM（按 nodeSignature 跳过未变节点），不整画布重绘；
 * 只有结构变化（节点集/边/坐标）才重画边与节点位置。支持缩放/适配/选择/
 * 居中/键盘导航/聚焦路径淡化/旧模式组摘要折叠；默认不显示边标签。
 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { triggerNodeView } from '../trigger-model.js';
import {
  CANVAS_FIT,
  CANVAS_NODE,
  CANVAS_ZOOM,
  boundsOfNodes,
  buildGraphGroups,
  connectedNodeIds,
  edgePath,
  fitTransform,
  layoutGraphNodes,
  moveSelection,
  nextNodeInDirection,
  nodeSignature,
  nodeStatusTone,
} from './model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const STATUS_TEXT = {
  PENDING: '待启动',
  QUEUED: '排队中',
  RUNNING: '运行中',
  RETRYING: '重试中',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
  BLOCKED: '阻塞',
  SKIPPED: '已跳过',
};

const KIND_LABEL = {
  agent: '执行',
  verify: '复核',
  join: '汇合',
  condition: '条件',
  input: '输入',
  subflow: '子流程',
  summary: '汇总',
  plan: '规划',
  step: '步骤',
  trigger: '触发',
  approval: '确认',
  ask_user: '提问',
  transform: '变换',
  'fan-out': '并行映射',
  panel: '讨论',
  parallel: '并行',
  review: '复核',
  loop: '循环',
  aggregate: '汇总主持',
  switch: '分支',
  output: '产出',
};

const ROLE_LABEL = {
  lead: '规划',
  worker: '执行',
  member: '参与',
  maker: '执行角色',
  checker: '复核角色',
  verifier: '验证角色',
  synthesizer: '汇总角色',
};

const VERDICT_LABEL = {
  PASS: '通过',
  REQUEST_CHANGES: '需修改',
  REJECT: '拒绝',
  UNREVIEWED: '未复核',
};

function statusText(status) {
  return t(STATUS_TEXT[String(status || '').toUpperCase()] || '未知');
}

function roleLabel(role) {
  const key = String(role || '');
  return key && ROLE_LABEL[key] ? t(ROLE_LABEL[key]) : '';
}

function verdictLabel(verdict) {
  const key = String(verdict || '').toUpperCase();
  return key ? t(VERDICT_LABEL[key] || '复核') : '';
}

function shortReason(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function svgEl(name) {
  return document.createElementNS(SVG_NS, name);
}

export function createGraphCanvas({
  host,
  onSelectNode = () => {},
  onOpenInspector = () => {},
  onClearSelection = () => {},
  onRetry = () => {},
  onLocateFailed = () => {},
  onLocateActive = () => {},
  harnessName = (id) => id,
} = {}) {
  const root = elem('div', 'graph-canvas');
  root.id = 'graph-canvas';

  const toolbar = elem('div', 'graph-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', t('画布工具'));
  const mkButton = (id, label, text) => {
    const button = elem('button', 'btn btn-quiet btn-sm graph-tool');
    button.type = 'button';
    button.id = id;
    button.setAttribute('aria-label', t(label));
    button.title = t(label);
    if (text) button.textContent = text;
    return button;
  };
  const zoomOut = mkButton('graph-zoom-out', '缩小', '−');
  const zoomLabel = elem('span', 'graph-zoom-label', '100%');
  zoomLabel.id = 'graph-zoom-label';
  const zoomIn = mkButton('graph-zoom-in', '放大', '+');
  const fitBtn = mkButton('graph-fit-btn', '适配画面', t('适配'));
  const locateFailedBtn = mkButton('graph-locate-failed', '定位失败节点', '');
  locateFailedBtn.hidden = true;
  const alertSvg = svgEl('svg');
  alertSvg.setAttribute('class', 'ico');
  alertSvg.setAttribute('aria-hidden', 'true');
  const alertUse = svgEl('use');
  alertUse.setAttribute('href', '#i-alert');
  alertSvg.append(alertUse);
  locateFailedBtn.append(alertSvg);
  const statusChip = elem('span', 'graph-run-status');
  statusChip.id = 'graph-run-status';
  statusChip.setAttribute('role', 'status');
  statusChip.setAttribute('aria-live', 'polite');
  statusChip.setAttribute('aria-atomic', 'true');
  toolbar.append(zoomOut, zoomLabel, zoomIn, fitBtn, locateFailedBtn, statusChip);

  const viewport = elem('div', 'graph-viewport');
  viewport.id = 'graph-viewport';
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'application');
  viewport.setAttribute('aria-label', t('运行图（只读）'));
  const world = elem('div', 'graph-world');
  const groupsLayer = elem('div', 'graph-groups');
  const edgesSvg = svgEl('svg');
  edgesSvg.setAttribute('class', 'graph-edges');
  edgesSvg.setAttribute('aria-hidden', 'true');
  const edgesDefs = svgEl('defs');
  const arrowMarker = svgEl('marker');
  arrowMarker.setAttribute('id', 'graph-arrow');
  arrowMarker.setAttribute('viewBox', '0 0 10 10');
  arrowMarker.setAttribute('refX', '8.5');
  arrowMarker.setAttribute('refY', '5');
  arrowMarker.setAttribute('markerWidth', '7');
  arrowMarker.setAttribute('markerHeight', '7');
  arrowMarker.setAttribute('orient', 'auto-start-reverse');
  const arrowShape = svgEl('path');
  arrowShape.setAttribute('d', 'M0,0 L10,5 L0,10 z');
  arrowShape.setAttribute('fill', 'context-stroke');
  arrowMarker.append(arrowShape);
  edgesDefs.append(arrowMarker);
  edgesSvg.append(edgesDefs);
  const edgesGroup = svgEl('g');
  edgesSvg.append(edgesGroup);
  const nodesLayer = elem('div', 'graph-nodes');
  world.append(groupsLayer, edgesSvg, nodesLayer);
  // 空画布不再放第二套输入/模板/空白入口或「执行图会出现在这里」文案：
  // 新建/模板入口统一收在左侧「+」菜单里；这里只保留空的点阵画布。
  const emptyBox = elem('div', 'graph-empty');
  emptyBox.id = 'graph-empty';
  emptyBox.hidden = true;
  const loadingBox = elem('div', 'graph-loading', t('正在加载执行图…'));
  loadingBox.id = 'graph-loading';
  loadingBox.hidden = true;
  const errorBox = elem('div', 'graph-error');
  errorBox.id = 'graph-error';
  errorBox.hidden = true;
  const errorText = elem('p', 'graph-error-text');
  const retryBtn = elem('button', 'btn btn-quiet btn-sm', t('重试'));
  retryBtn.id = 'graph-retry';
  retryBtn.type = 'button';
  errorBox.append(errorText, retryBtn);
  const minimap = elem('div', 'graph-minimap');
  minimap.id = 'graph-minimap';
  minimap.setAttribute('aria-hidden', 'true');
  const minimapDots = elem('div', 'graph-minimap-dots');
  minimap.append(minimapDots);
  viewport.append(world, emptyBox, loadingBox, errorBox, minimap);
  root.append(toolbar, viewport);
  host.replaceChildren(root);

  let currentView = null;
  let laidNodes = [];
  let nodeEls = new Map();
  let edgeSig = '';
  let selectedId = null;
  let hoverId = null;
  let lastRunId = '';
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  let currentBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  let frame = 0;
  let pendingFrameFn = null;
  let pendingFit = false;
  const groupEls = new Map();
  const collapsedGroups = new Set();

  function viewportSize() {
    const rect = viewport.getBoundingClientRect();
    return { width: rect.width || 400, height: rect.height || 280 };
  }

  function overflowState() {
    const { width, height } = viewportSize();
    const availW = Math.max(40, width - CANVAS_FIT.padX * 2);
    const availH = Math.max(40, height - CANVAS_FIT.padY * 2);
    const contentW = currentBounds.width * zoom;
    const contentH = currentBounds.height * zoom;
    return {
      x: contentW > availW + 0.5,
      y: contentH > availH + 0.5,
      width,
      height,
      availW,
      availH,
    };
  }

  function applyOverflowFlags() {
    const ov = overflowState();
    root.dataset.overflowX = String(ov.x);
    root.dataset.overflowY = String(ov.y);
    root.classList.toggle('is-scroll-y', ov.y);
    return ov;
  }

  /** 垂直超出时保持可读缩放、可纵向滚动；水平/垂直未超出时居中。 */
  function clampPan() {
    if (!currentBounds.width || !currentBounds.height) return;
    const ov = applyOverflowFlags();
    const { width, height } = ov;
    if (ov.x) {
      const minPanX = CANVAS_FIT.padX - currentBounds.minX * zoom;
      const maxPanX = width - CANVAS_FIT.padX - currentBounds.maxX * zoom;
      pan.x = Math.min(minPanX, Math.max(maxPanX, pan.x));
    } else {
      pan.x = (width - currentBounds.width * zoom) / 2 - currentBounds.minX * zoom;
    }
    if (ov.y) {
      const minPanY = CANVAS_FIT.padY - currentBounds.minY * zoom;
      const maxPanY = height - CANVAS_FIT.padY - currentBounds.maxY * zoom;
      pan.y = Math.min(minPanY, Math.max(maxPanY, pan.y));
    } else {
      pan.y = (height - currentBounds.height * zoom) / 2 - currentBounds.minY * zoom;
    }
  }

  function scrollBy(dx, dy) {
    const ov = applyOverflowFlags();
    if (!ov.x && !ov.y) return false;
    if (ov.x && dx) pan.x -= dx;
    if (ov.y && dy) pan.y -= dy;
    clampPan();
    applyTransform();
    return true;
  }

  function applyTransform() {
    world.style.transform = `translate(${Math.round(pan.x)}px, ${Math.round(pan.y)}px) scale(${zoom})`;
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    root.classList.toggle('is-zoom-far', zoom < 0.6);
    if (currentBounds.width || currentBounds.height) applyOverflowFlags();
  }

  function scheduleFrame(fn) {
    // 同一帧内多次 render 只保留最后一次（最新视图），避免旧快照覆盖新状态。
    pendingFrameFn = fn;
    if (frame) return;
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
    frame = raf(() => {
      frame = 0;
      const run = pendingFrameFn;
      pendingFrameFn = null;
      run?.();
    });
  }

  function buildNodeEl(node) {
    const el = elem('button', 'graph-node');
    el.type = 'button';
    el.dataset.nodeId = node.id;
    el.setAttribute('role', 'button');
    const head = elem('span', 'gn-head');
    const kindIcon = elem('span', 'gn-kind-icon');
    kindIcon.setAttribute('aria-hidden', 'true');
    const kindGlyph = svgEl('svg');
    const kindUse = svgEl('use');
    kindGlyph.append(kindUse);
    kindIcon.append(kindGlyph);
    const kind = elem('span', 'gn-kind');
    const title = elem('span', 'gn-title');
    const status = elem('span', 'gn-status');
    const statusDot = elem('span', 'gn-dot');
    statusDot.setAttribute('aria-hidden', 'true');
    const statusLabel = elem('span', 'gn-status-text');
    status.append(statusDot, statusLabel);
    head.append(kindIcon, kind, title, status);
    const meta = elem('span', 'gn-meta');
    el.append(head, meta);
    el.addEventListener('click', (event) => {
      event.stopPropagation();
      select(node.id, { notify: true });
    });
    el.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      onOpenInspector(node.id);
    });
    el.addEventListener('pointerenter', () => {
      hoverId = node.id;
      applyFocus();
    });
    el.addEventListener('pointerleave', () => {
      if (hoverId === node.id) hoverId = null;
      applyFocus();
    });
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        onOpenInspector(node.id);
      } else if (event.key === ' ') {
        event.preventDefault();
        select(node.id, { notify: true });
      }
    });
    return { el, refs: { kindIcon, kindGlyph, kindUse, kind, title, status, statusLabel, meta } };
  }

  function graphNodeTitle(node) {
    if (node?.followupCompleted) {
      return t('已完成成果（{n} 步）', { n: Number(node.completedCount) || 0 });
    }
    return node?.title || node?.id || '';
  }

  function metaTextOf(node) {
    const trigger = triggerNodeView(node);
    if (trigger) return trigger.summary;
    const failed = node.status === 'FAILED' || node.status === 'TIMED_OUT';
    if (failed && node.error) return shortReason(node.error);
    const bits = [];
    if (node.followupCompleted) return t('已保留');
    if (node.harnessId) bits.push(harnessName(node.harnessId) || node.harnessId);
    const role = roleLabel(node.role);
    if (role) bits.push(role);
    if (Number(node.reviews?.issueCount) > 0 && node.reviews?.status) {
      bits.push(`${verdictLabel(node.reviews.status)} · ${node.reviews.issueCount}`);
    } else if (node.reviews?.status) {
      bits.push(verdictLabel(node.reviews.status));
    }
    if (Array.isArray(node.findings) && node.findings.length) {
      bits.push(t('{n} 条发现', { n: node.findings.length }));
    }
    if (Number(node.artifacts?.count) > 0) bits.push(t('{n} 个产物', { n: node.artifacts.count }));
    return bits.join(' · ');
  }

  // eslint-disable-next-line complexity -- 节点状态/提问/批准等多来源标签按直白顺序判断
  function fillNode(entry, node) {
    const tone = nodeStatusTone(node.status);
    entry.el.dataset.status = tone;
    entry.el.dataset.nodeStatus = String(node.status || '');
    entry.el.dataset.kind = String(node.kind || 'agent');
    entry.el.classList.toggle('is-selected', node.id === selectedId);
    entry.el.classList.toggle('is-human', node.needsHuman === true);
    entry.el.classList.toggle('is-legacy', node.legacy === true);
    entry.el.setAttribute('aria-pressed', String(node.id === selectedId));
    entry.el.style.left = `${node.position.x}px`;
    entry.el.style.top = `${node.position.y}px`;
    entry.el.style.width = `${CANVAS_NODE.width}px`;
    entry.el.style.minHeight = `${CANVAS_NODE.height}px`;
    entry.el.tabIndex = node.id === selectedId || (!selectedId && node.order === 0) ? 0 : -1;
    const kindKey = String(node.kind || '');
    const triggerView = triggerNodeView(node);
    const kindText = KIND_LABEL[kindKey] ? t(KIND_LABEL[kindKey]) : '';
    const specialKind = kindKey && kindKey !== 'agent' && kindKey !== 'step' ? kindText : '';
    entry.el.classList.toggle('is-trigger', Boolean(triggerView));
    const iconKind = triggerView
      ? 'trigger'
      : ['verify', 'review'].includes(kindKey)
        ? 'verify'
        : ['condition', 'switch'].includes(kindKey)
          ? 'condition'
          : ['join', 'aggregate', 'summary'].includes(kindKey)
            ? 'join'
            : ['input', 'output', 'subflow'].includes(kindKey)
              ? kindKey
              : 'agent';
    entry.refs.kindIcon.hidden = false;
    entry.refs.kindUse.setAttribute('href', `#i-kind-${iconKind}`);
    if (triggerView) entry.refs.kindIcon.title = triggerView.typeLabel;
    entry.refs.kind.hidden = !specialKind && !triggerView;
    entry.refs.kind.textContent = triggerView ? triggerView.typeLabel : specialKind;
    if (triggerView) {
      entry.el.dataset.trigger = 'true';
      entry.el.dataset.triggerType = triggerView.type;
      entry.el.dataset.triggerEnabled = String(triggerView.enabled);
    } else {
      delete entry.el.dataset.trigger;
      delete entry.el.dataset.triggerType;
      delete entry.el.dataset.triggerEnabled;
    }
    entry.refs.title.textContent = graphNodeTitle(node);
    let statusLabel = statusText(node.status);
    if (triggerView) statusLabel = triggerView.statusLabel;
    else if (node.askUser?.state === 'pending' || node.askUser?.pending) statusLabel = t('等待你的回答');
    else if (node.approval?.pending) statusLabel = t('等待批准');
    else if (node.needsHuman) statusLabel = t('待人工');
    entry.refs.statusLabel.textContent = statusLabel;
    entry.refs.status.dataset.status = tone;
    entry.refs.status.classList.toggle('is-human', node.needsHuman === true);
    const meta = metaTextOf(node);
    entry.refs.meta.textContent = meta;
    entry.refs.meta.title = meta;
    entry.refs.meta.hidden = !meta;
    entry.refs.meta.classList.toggle('is-error', node.status === 'FAILED' || node.status === 'TIMED_OUT');
    const labelBits = [graphNodeTitle(node), statusLabel];
    if (node.harnessId) labelBits.push(harnessName(node.harnessId) || node.harnessId);
    if (node.needsHuman) labelBits.push(t('待人工'));
    entry.el.setAttribute('aria-label', labelBits.join(' · '));
    entry.el.title = labelBits.join(' · ');
  }

  function renderEdges(nodes, view) {
    const sig = JSON.stringify([
      (nodes || []).map((node) => [node.id, node.position?.x ?? 0, node.position?.y ?? 0]),
      (view.edges || []).map((edge) => [edge.id, edge.from, edge.to, edge.type, edge.label || '']),
    ]);
    if (sig === edgeSig) return;
    edgeSig = sig;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    edgesGroup.replaceChildren();
    const bounds = boundsOfNodes(nodes);
    const width = Math.max(400, bounds.maxX + CANVAS_NODE.padX * 2);
    const height = Math.max(300, bounds.maxY + CANVAS_NODE.padY * 2);
    edgesSvg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    edgesSvg.setAttribute('width', String(width));
    edgesSvg.setAttribute('height', String(height));
    for (const edge of view.edges || []) {
      if (!edge.from || !edge.to) continue;
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) continue;
      const path = svgEl('path');
      const tone = nodeStatusTone(to.status);
      const edgeType = edge.type || edge.kind || 'dependency';
      const typeClass =
        edgeType === 'round'
          ? 'is-round'
          : edgeType === 'summary'
            ? 'is-summary'
            : edgeType === 'sequence'
              ? 'is-sequence'
              : 'is-dependency';
      path.setAttribute('class', `graph-edge ${typeClass} is-${tone}`);
      path.setAttribute('d', edgePath(from.position, to.position));
      path.setAttribute('marker-end', 'url(#graph-arrow)');
      path.setAttribute('data-edge-type', edgeType);
      path.dataset.from = edge.from;
      path.dataset.to = edge.to;
      edgesGroup.append(path);
    }
  }

  function hiddenNodeIds() {
    const hidden = new Set();
    for (const group of buildGraphGroups(currentView)) {
      if (!collapsedGroups.has(group.id)) continue;
      for (const id of group.nodes) hidden.add(id);
    }
    return hidden;
  }

  function applyVisibility() {
    const hidden = hiddenNodeIds();
    for (const [id, entry] of nodeEls) entry.el.hidden = hidden.has(id);
    for (const path of edgesGroup.querySelectorAll('.graph-edge')) {
      const isHidden = hidden.has(path.dataset.from) || hidden.has(path.dataset.to);
      path.style.display = isHidden ? 'none' : '';
    }
  }

  function renderGroups() {
    const groups = buildGraphGroups(currentView);
    const activeIds = new Set(groups.map((group) => group.id));
    for (const [id, entry] of [...groupEls.entries()]) {
      if (activeIds.has(id)) continue;
      entry.el.remove();
      groupEls.delete(id);
      collapsedGroups.delete(id);
    }
    const byId = new Map(laidNodes.map((node) => [node.id, node]));
    for (const group of groups) {
      const members = group.nodes.map((id) => byId.get(id)).filter(Boolean);
      if (!members.length) continue;
      const minX = Math.min(...members.map((node) => node.position.x));
      const minY = Math.min(...members.map((node) => node.position.y));
      const maxX = Math.max(...members.map((node) => node.position.x + CANVAS_NODE.width));
      const maxY = Math.max(...members.map((node) => node.position.y + CANVAS_NODE.height));
      let entry = groupEls.get(group.id);
      if (!entry) {
        const el = elem('div', 'graph-group');
        const head = elem('button', 'graph-group-head');
        head.type = 'button';
        const arrow = elem('span', 'graph-group-arrow', '▾');
        arrow.setAttribute('aria-hidden', 'true');
        const label = elem('span', 'graph-group-label');
        head.append(arrow, label);
        head.addEventListener('click', (event) => {
          event.stopPropagation();
          if (collapsedGroups.has(group.id)) collapsedGroups.delete(group.id);
          else collapsedGroups.add(group.id);
          applyVisibility();
          renderGroups();
        });
        el.append(head);
        groupsLayer.append(el);
        entry = { el, head, arrow, label };
        groupEls.set(group.id, entry);
      }
      const collapsed = collapsedGroups.has(group.id);
      const done = members.filter((node) => node.status === 'COMPLETED').length;
      const text =
        group.kind === 'round'
          ? t('第 {n} 轮 · {done}/{total} 完成', { n: group.round, done, total: members.length })
          : group.kind === 'parallel-layer'
            ? t('并行 · {done}/{total}', { done, total: members.length })
            : t('并行组 {n} · {done}/{total} 完成', { n: members.length, done, total: members.length });
      entry.label.textContent = text;
      entry.arrow.textContent = collapsed ? '▸' : '▾';
      entry.head.setAttribute('aria-expanded', String(!collapsed));
      entry.head.setAttribute('aria-label', `${text} · ${collapsed ? t('展开分组') : t('收起分组')}`);
      entry.el.classList.toggle('is-collapsed', collapsed);
      entry.el.style.left = `${minX - 10}px`;
      entry.el.style.top = `${minY - 16}px`;
      entry.el.style.width = `${maxX - minX + 20}px`;
      entry.el.style.height = `${collapsed ? 28 : maxY - minY + 40}px`;
    }
    applyVisibility();
  }

  function applyFocus() {
    const focus = hoverId || selectedId;
    const related = focus ? connectedNodeIds(currentView?.edges || [], focus) : null;
    if (related && currentView) {
      for (const group of buildGraphGroups(currentView)) {
        if (!group.nodes.includes(focus)) continue;
        for (const id of group.nodes) related.add(id);
      }
    }
    for (const [id, entry] of nodeEls) {
      const dimmed = Boolean(focus && related && id !== focus && !related.has(id));
      entry.el.classList.toggle('is-dimmed', dimmed);
      entry.el.classList.toggle('is-focused', Boolean(focus && id === focus));
    }
    for (const path of edgesGroup.querySelectorAll('.graph-edge')) {
      const from = path.dataset.from;
      const to = path.dataset.to;
      const connected = Boolean(focus && related && related.has(from) && related.has(to));
      path.classList.toggle('is-dimmed', Boolean(focus && related && !connected));
      path.classList.toggle('is-focused', Boolean(focus && connected && (from === focus || to === focus)));
    }
  }

  function renderNodes(view) {
    const nextIds = new Set(laidNodes.map((node) => node.id));
    for (const [id, entry] of [...nodeEls.entries()]) {
      if (nextIds.has(id)) continue;
      entry.el.remove();
      nodeEls.delete(id);
    }
    if (hoverId && !nextIds.has(hoverId)) hoverId = null;
    const order = [];
    for (const node of laidNodes) {
      let entry = nodeEls.get(node.id);
      if (!entry) {
        entry = buildNodeEl(node);
        nodeEls.set(node.id, entry);
        entry.sig = '';
      }
      order.push(entry.el);
      const sig = nodeSignature(node);
      if (sig !== entry.sig) {
        fillNode(entry, node);
        entry.sig = sig;
      }
    }
    const currentOrder = Array.from(nodesLayer.children);
    if (currentOrder.length !== order.length || order.some((el, index) => currentOrder[index] !== el)) {
      nodesLayer.append(...order);
    }
    renderEdges(laidNodes, view);
    renderGroups();
    applyFocus();
    renderMinimap();
  }

  function renderMinimap() {
    const show = laidNodes.length > 2 && viewport.clientWidth >= 300;
    minimap.hidden = !show;
    if (!show) {
      minimapDots.replaceChildren();
      return;
    }
    const bounds = boundsOfNodes(laidNodes);
    const scale = Math.min(88 / Math.max(1, bounds.width), 54 / Math.max(1, bounds.height));
    minimapDots.replaceChildren(
      ...laidNodes.map((node) => {
        const dot = elem('span', `graph-minimap-dot is-${nodeStatusTone(node.status)}`);
        if (node.id === selectedId) dot.classList.add('is-selected');
        dot.style.left = `${Math.max(2, Math.round((node.position.x - bounds.minX) * scale))}px`;
        dot.style.top = `${Math.max(2, Math.round((node.position.y - bounds.minY) * scale))}px`;
        return dot;
      }),
    );
  }

  function fit() {
    if (!laidNodes.length) return;
    const { width, height } = viewportSize();
    currentBounds = boundsOfNodes(laidNodes);
    const next = fitTransform(currentBounds, { width, height });
    zoom = next.zoom;
    pan = { x: next.panX, y: next.panY };
    applyTransform();
    root.dataset.fitZoom = String(Math.round(zoom * 100));
  }

  function zoomBy(factor) {
    const next = Math.max(CANVAS_ZOOM.min, Math.min(CANVAS_ZOOM.max, zoom * factor));
    const { width, height } = viewportSize();
    const cx = width / 2;
    const cy = height / 2;
    const worldX = (cx - pan.x) / zoom;
    const worldY = (cy - pan.y) / zoom;
    zoom = next;
    pan = { x: cx - worldX * zoom, y: cy - worldY * zoom };
    clampPan();
    applyTransform();
  }

  function centerNode(nodeId) {
    const node = laidNodes.find((item) => item.id === nodeId);
    if (!node) return;
    const rect = viewport.getBoundingClientRect();
    const cx = (rect.width || 400) / 2;
    const cy = (rect.height || 280) / 2;
    pan = {
      x: cx - (node.position.x + CANVAS_NODE.width / 2) * zoom,
      y: cy - (node.position.y + CANVAS_NODE.height / 2) * zoom,
    };
    applyTransform();
  }

  function revealNode(nodeId) {
    if (!nodeId) return false;
    let changed = false;
    for (const group of buildGraphGroups(currentView)) {
      if (group.nodes.includes(nodeId) && collapsedGroups.has(group.id)) {
        collapsedGroups.delete(group.id);
        changed = true;
      }
    }
    return changed;
  }

  function setSelected(nodeId, { center = false, focus = false } = {}) {
    const revealed = nodeId ? revealNode(nodeId) : false;
    if (revealed) {
      applyVisibility();
      renderGroups();
    }
    if (selectedId === nodeId) {
      if (center) centerNode(nodeId);
      return;
    }
    selectedId = nodeId || null;
    for (const node of laidNodes) {
      const entry = nodeEls.get(node.id);
      if (!entry) continue;
      const active = node.id === selectedId;
      entry.el.classList.toggle('is-selected', active);
      entry.el.setAttribute('aria-pressed', String(active));
      entry.el.tabIndex = active || (!selectedId && node.order === 0) ? 0 : -1;
      if (active && focus) entry.el.focus();
    }
    applyVisibility();
    renderGroups();
    applyFocus();
    renderMinimap();
    if (selectedId && center) centerNode(selectedId);
  }

  function select(nodeId, { notify = false, focus = false, center = false } = {}) {
    setSelected(nodeId, { center, focus });
    if (notify) onSelectNode(nodeId, currentView);
  }

  function setStatusChip(status, state) {
    const text = status || '';
    if (statusChip.textContent !== text) statusChip.textContent = text;
    statusChip.hidden = !text;
    const tone = state ? nodeStatusTone(state) : '';
    if (statusChip.dataset.status !== tone) statusChip.dataset.status = tone;
  }

  function render(next, { selectedNodeId = null, loading = false, error = '', status = '' } = {}) {
    setStatusChip(status, next?.state || '');
    if (error) {
      errorText.textContent = t('无法加载执行图：{reason}', { reason: error });
      errorBox.hidden = false;
    } else {
      errorBox.hidden = true;
    }
    loadingBox.hidden = !(loading && !next);
    root.dataset.mode = next || loading || error ? 'run' : 'empty';
    if (!next) {
      currentView = null;
      laidNodes = [];
      pendingFit = false;
      nodeEls.forEach((entry) => entry.el.remove());
      nodeEls.clear();
      groupEls.forEach((entry) => entry.el.remove());
      groupEls.clear();
      collapsedGroups.clear();
      hoverId = null;
      lastRunId = '';
      edgeSig = '';
      edgesGroup.replaceChildren();
      emptyBox.hidden = true;
      minimap.hidden = true;
      locateFailedBtn.hidden = true;
      currentBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
      delete root.dataset.overflowX;
      delete root.dataset.overflowY;
      delete root.dataset.fitZoom;
      root.classList.remove('is-scroll-y');
      return;
    }
    emptyBox.hidden = true;
    loadingBox.hidden = true;
    const prevSig = currentView
      ? JSON.stringify(opened(currentView.nodes)) +
        JSON.stringify((currentView.edges || []).map((e) => [e.id, e.from, e.to]))
      : '';
    const nextSig =
      JSON.stringify(opened(next.nodes)) +
      JSON.stringify((next.edges || []).map((e) => [e.id, e.from, e.to]));
    if (prevSig !== nextSig) pendingFit = true;
    if (next.runId !== lastRunId) {
      lastRunId = next.runId || '';
      collapsedGroups.clear();
      hoverId = null;
    }
    currentView = next;
    laidNodes = layoutGraphNodes(next);
    selectedId = selectedNodeId || null;
    if (hoverId && !laidNodes.some((node) => node.id === hoverId)) hoverId = null;
    locateFailedBtn.hidden = !laidNodes.some((node) => nodeStatusTone(node.status) === 'failed');
    scheduleFrame(() => {
      if (!currentView) return;
      renderNodes(currentView);
      if (pendingFit) {
        pendingFit = false;
        fit();
      }
    });
  }

  function opened(nodes) {
    return (nodes || []).map((node) => [node.id, node.layer, node.order, node.position?.x, node.position?.y]);
  }

  function locateFailed() {
    const failed = laidNodes.find((node) => nodeStatusTone(node.status) === 'failed');
    if (!failed) return false;
    onLocateFailed(failed.id);
    return true;
  }

  function locateActive() {
    const active =
      laidNodes.find((node) => nodeStatusTone(node.status) === 'running') ||
      laidNodes.find(
        (node) =>
          node.askUser?.state === 'pending' ||
          node.askUser?.pending ||
          node.approval?.pending ||
          node.needsHuman,
      );
    if (!active) return false;
    onLocateActive(active.id);
    return true;
  }

  zoomOut.addEventListener('click', () => zoomBy(1 / CANVAS_ZOOM.step));
  zoomIn.addEventListener('click', () => zoomBy(CANVAS_ZOOM.step));
  fitBtn.addEventListener('click', () => fit());
  locateFailedBtn.addEventListener('click', () => locateFailed());
  retryBtn.addEventListener('click', () => onRetry());

  let drag = null;
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (event.target.closest?.('.graph-node')) return;
    if (event.target.closest?.('.graph-group')) return;
    // 空态入口（按钮/输入框）不能被画布拖拽的指针捕获吞掉点击。
    if (event.target.closest?.('.graph-empty, button, input, select, textarea, a')) return;
    drag = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y, moved: false };
    viewport.setPointerCapture?.(event.pointerId);
  });
  viewport.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    pan = { x: drag.panX + dx, y: drag.panY + dy };
    applyTransform();
  });
  const endDrag = (event) => {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    if (!wasDrag && event.target.closest?.('.graph-viewport')) onClearSelection();
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', () => {
    drag = null;
  });
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (!currentView) return;
      event.preventDefault();
      const ov = applyOverflowFlags();
      const pinchOrZoom = event.ctrlKey || event.metaKey || event.altKey;
      if (ov.y && !pinchOrZoom) {
        if (event.shiftKey) scrollBy(event.deltaY, 0);
        else scrollBy(0, event.deltaY);
        return;
      }
      if (ov.x && event.deltaX && !pinchOrZoom) {
        scrollBy(event.deltaX, 0);
        return;
      }
      zoomBy(event.deltaY < 0 ? 1.08 : 1 / 1.08);
    },
    { passive: false },
  );
  viewport.addEventListener('keydown', (event) => {
    if (!laidNodes.length) return;
    const target = event.target;
    const onNode = target?.classList?.contains('graph-node');
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      event.preventDefault();
      const fromId = onNode ? target.dataset.nodeId : selectedId;
      const next = fromId
        ? nextNodeInDirection(laidNodes, fromId, event.key)
        : moveSelection(laidNodes, selectedId, 1);
      if (next) select(next.id, { notify: true, center: true, focus: true });
      return;
    }
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      const { height } = viewportSize();
      scrollBy(0, event.key === 'PageDown' ? height * 0.8 : -height * 0.8);
      return;
    }
    if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      fit();
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomBy(CANVAS_ZOOM.step);
      return;
    }
    if (event.key === '-') {
      event.preventDefault();
      zoomBy(1 / CANVAS_ZOOM.step);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClearSelection();
    }
  });

  let lastViewportWidth = 0;
  let lastViewportHeight = 0;
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      if (!width || !height) return;
      if (width === lastViewportWidth && height === lastViewportHeight) return;
      const widthChanged = width !== lastViewportWidth;
      lastViewportWidth = width;
      lastViewportHeight = height;
      if (!currentView) return;
      if (widthChanged) fit();
      else {
        clampPan();
        applyTransform();
      }
      renderMinimap();
    });
    observer.observe(viewport);
  }

  return {
    root,
    render,
    select,
    setSelected,
    centerNode,
    fit,
    zoomBy,
    locateFailed,
    locateActive,
    getSelected: () => selectedId,
    getZoom: () => zoom,
    getNodeElement: (nodeId) => nodeEls.get(nodeId)?.el || null,
  };
}
