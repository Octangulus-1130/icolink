/**
 * 运行态只读画布纯模型（批次 1a）：坐标布局、适配变换、节点状态色、指纹与键盘换选。
 * 不依赖 DOM；canvas.js 只负责把这里的计算结果画出来并做局部更新。
 */

export const CANVAS_NODE = Object.freeze({ width: 208, height: 78, gapX: 72, gapY: 34, padX: 48, padY: 50 });
export const CANVAS_ZOOM = Object.freeze({ min: 0.35, max: 1.5, step: 1.15 });
export const CANVAS_FIT = Object.freeze({ min: 0.35, max: 1.15, padding: 56 });

export function nodeStatusTone(status) {
  const upper = String(status || '').toUpperCase();
  if (upper === 'COMPLETED') return 'ok';
  if (upper === 'FAILED' || upper === 'TIMED_OUT') return 'failed';
  if (upper === 'RUNNING' || upper === 'RETRYING') return 'running';
  if (upper === 'CANCELLED') return 'cancelled';
  if (upper === 'BLOCKED') return 'blocked';
  if (upper === 'SKIPPED') return 'skipped';
  return 'queued';
}

// eslint-disable-next-line complexity -- 节点展示指纹逐字段比较，线性白名单。
export function nodeSignature(node) {
  return JSON.stringify([
    node?.id || '',
    node?.title || '',
    node?.status || '',
    node?.harnessId || '',
    node?.role || '',
    node?.kind || '',
    node?.attempts || 0,
    node?.needsHuman === true,
    node?.skipped === true,
    node?.reviews?.status || '',
    node?.reviews?.count || 0,
    node?.reviews?.issueCount || 0,
    Array.isArray(node?.findings) ? node.findings.length : 0,
    node?.artifacts?.count || 0,
    node?.approval?.pending === true,
    node?.approval?.required === true,
    node?.approval?.kind || '',
    node?.error || '',
    node?.durationMs || 0,
    node?.trigger === true,
    typeof node?.trigger === 'object' && node.trigger
      ? [node.trigger.type || '', node.trigger.enabled === true, node.trigger.schedule?.everySec || 0]
      : null,
    node?.round || 0,
    node?.parallel === true,
    node?.stepId || '',
    (node?.stepIds || []).join(','),
    node?.join?.mode || '',
    node?.join?.count || 0,
    node?.layer || 0,
    node?.order || 0,
    node?.position?.x ?? null,
    node?.position?.y ?? null,
    node?.legacy === true,
  ]);
}

/** 为没有显式坐标的节点生成稳定网格坐标（按 layer 列、层内 order 行）。 */
export function layoutGraphNodes(graphView) {
  const nodes = Array.isArray(graphView?.nodes) ? graphView.nodes : [];
  const perLayer = new Map();
  return nodes.map((node, index) => {
    if (
      node?.position &&
      Number.isFinite(Number(node.position.x)) &&
      Number.isFinite(Number(node.position.y))
    ) {
      return {
        ...node,
        position: { x: Number(node.position.x), y: Number(node.position.y) },
      };
    }
    const layer = Number.isInteger(node?.layer) ? node.layer : 0;
    const row = perLayer.get(layer) || 0;
    perLayer.set(layer, row + 1);
    return {
      ...node,
      position: {
        x: CANVAS_NODE.padX + layer * (CANVAS_NODE.width + CANVAS_NODE.gapX),
        y:
          CANVAS_NODE.padY +
          row * (CANVAS_NODE.height + CANVAS_NODE.gapY) +
          (Number(node?.order) || index) * 0,
      },
    };
  });
}

export function boundsOfNodes(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of list) {
    const x = Number(node?.position?.x) || 0;
    const y = Number(node?.position?.y) || 0;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + CANVAS_NODE.width);
    maxY = Math.max(maxY, y + CANVAS_NODE.height);
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function fitTransform(bounds, viewport, options = {}) {
  const width = Math.max(0, Number(viewport?.width) || 0);
  const height = Math.max(0, Number(viewport?.height) || 0);
  if (!width || !height || !bounds || !bounds.width || !bounds.height) {
    return { zoom: 1, panX: 0, panY: 0 };
  }
  const min = options.min ?? CANVAS_FIT.min;
  const max = options.max ?? CANVAS_FIT.max;
  const padding = options.padding ?? CANVAS_FIT.padding;
  const availW = Math.max(40, width - padding * 2);
  const availH = Math.max(40, height - padding * 2);
  const ideal = Math.min(availW / bounds.width, availH / bounds.height);
  const zoom = Math.max(min, Math.min(max, ideal));
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  return {
    zoom,
    panX: width / 2 - centerX * zoom,
    panY: height / 2 - centerY * zoom,
  };
}

/** SVG 贝塞尔边路径：从右侧中点到左侧中点。 */
export function edgePath(from, to) {
  const x1 = (Number(from?.x) || 0) + CANVAS_NODE.width;
  const y1 = (Number(from?.y) || 0) + CANVAS_NODE.height / 2;
  const x2 = Number(to?.x) || 0;
  const y2 = (Number(to?.y) || 0) + CANVAS_NODE.height / 2;
  const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
  const c1x = x1 + dx;
  const c2x = x2 - dx;
  return `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
}

function centerOf(node) {
  return {
    x: (Number(node?.position?.x) || 0) + CANVAS_NODE.width / 2,
    y: (Number(node?.position?.y) || 0) + CANVAS_NODE.height / 2,
  };
}

export function nextNodeInDirection(nodes, currentId, direction) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return null;
  const current = list.find((node) => node.id === currentId);
  if (!current) return list[0] || null;
  const from = centerOf(current);
  const candidates = [];
  for (const node of list) {
    if (node.id === currentId) continue;
    const point = centerOf(node);
    const dx = point.x - from.x;
    const dy = point.y - from.y;
    let primary = 0;
    let cross = 0;
    if (direction === 'ArrowRight') {
      if (dx <= 8) continue;
      primary = dx;
      cross = Math.abs(dy);
    } else if (direction === 'ArrowLeft') {
      if (dx >= -8) continue;
      primary = -dx;
      cross = Math.abs(dy);
    } else if (direction === 'ArrowDown') {
      if (dy <= 8) continue;
      primary = dy;
      cross = Math.abs(dx);
    } else if (direction === 'ArrowUp') {
      if (dy >= -8) continue;
      primary = -dy;
      cross = Math.abs(dx);
    } else {
      continue;
    }
    candidates.push({ node, score: primary + cross * 1.6 });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.score - b.score);
  return candidates[0].node;
}

export function moveSelection(nodes, currentId, delta) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return null;
  const index = list.findIndex((node) => node.id === currentId);
  if (index < 0) return list[0];
  const next = (index + delta + list.length) % list.length;
  return list[next] || null;
}

/** 旧模式投影的组/迭代摘要：广播并行成员一组；圆桌按 round 分组。 */
export function buildGraphGroups(view) {
  if (!view || !view.legacy) return [];
  const nodes = Array.isArray(view.nodes) ? view.nodes : [];
  const groups = [];
  const parallel = nodes.filter((node) => node && node.parallel === true);
  if (parallel.length > 1) {
    groups.push({
      id: 'parallel',
      kind: 'parallel',
      nodes: parallel.map((node) => node.id),
    });
  }
  const rounds = new Map();
  for (const node of nodes) {
    if (!node || node.kind === 'summary' || node.role === 'synthesizer') continue;
    if (node.parallel === true) continue;
    const round = Math.floor(Number(node.round));
    if (!Number.isFinite(round) || round < 1) continue;
    if (!rounds.has(round)) rounds.set(round, []);
    rounds.get(round).push(node.id);
  }
  for (const [round, ids] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
    if (ids.length) groups.push({ id: `round-${round}`, kind: 'round', round, nodes: ids });
  }
  return groups;
}

/** 聚焦路径：返回与 focusId 相连的节点集合（无向、含自身）；空则 null。 */
export function connectedNodeIds(edges, focusId) {
  if (!focusId) return null;
  const adj = new Map();
  for (const edge of Array.isArray(edges) ? edges : []) {
    if (!edge || !edge.from || !edge.to) continue;
    if (!adj.has(edge.from)) adj.set(edge.from, new Set());
    if (!adj.has(edge.to)) adj.set(edge.to, new Set());
    adj.get(edge.from).add(edge.to);
    adj.get(edge.to).add(edge.from);
  }
  const seen = new Set([focusId]);
  const queue = [focusId];
  while (queue.length) {
    const current = queue.shift();
    for (const next of adj.get(current) || []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}
