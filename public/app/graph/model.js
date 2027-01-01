/**
 * 运行态只读画布纯模型（批次 1a）：坐标布局、适配变换、节点状态色、指纹与键盘换选。
 * 不依赖 DOM；canvas.js 只负责把这里的计算结果画出来并做局部更新。
 */

export const CANVAS_NODE = Object.freeze({
  width: 184,
  height: 88,
  gapX: 20,
  gapY: 40,
  padX: 20,
  padY: 24,
});
export const CANVAS_ZOOM = Object.freeze({ min: 0.35, max: 1.5, step: 1.15 });
// fit 优先按宽度且不小于可读缩放（0.9）；高度超出时保持可读并允许纵向滚动。
export const CANVAS_FIT = Object.freeze({ min: 0.9, max: 1.15, padX: 8, padY: 12 });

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
    node?.followupCompleted === true,
    node?.completedCount || 0,
  ]);
}

/** 为没有显式坐标的节点生成稳定的自上而下分层坐标（同层并行左右并排）。 */
export function layoutGraphNodes(graphView) {
  const nodes = Array.isArray(graphView?.nodes) ? graphView.nodes : [];
  const needs = nodes.filter(
    (node) =>
      !(
        node?.position &&
        Number.isFinite(Number(node.position.x)) &&
        Number.isFinite(Number(node.position.y))
      ),
  );
  const byLayer = new Map();
  for (const node of needs) {
    const layer = Number.isInteger(node?.layer) ? node.layer : 0;
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push(node);
  }
  const maxCols = Math.max(1, ...[...byLayer.values()].map((list) => list.length));
  const contentW = maxCols * CANVAS_NODE.width + (maxCols - 1) * CANVAS_NODE.gapX;
  const placed = new Map();
  for (const [layer, list] of byLayer) {
    const ordered = [...list].sort((a, b) => {
      const ao = Number.isFinite(Number(a?.order)) ? Number(a.order) : 0;
      const bo = Number.isFinite(Number(b?.order)) ? Number(b.order) : 0;
      return ao - bo;
    });
    const rowW = ordered.length * CANVAS_NODE.width + (ordered.length - 1) * CANVAS_NODE.gapX;
    const startX = CANVAS_NODE.padX + (contentW - rowW) / 2;
    ordered.forEach((node, index) => {
      placed.set(node, {
        x: Math.round(startX + index * (CANVAS_NODE.width + CANVAS_NODE.gapX)),
        y: CANVAS_NODE.padY + layer * (CANVAS_NODE.height + CANVAS_NODE.gapY),
      });
    });
  }
  return nodes.map((node) => {
    if (placed.has(node)) return { ...node, position: placed.get(node) };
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
    return { ...node, position: { x: CANVAS_NODE.padX, y: CANVAS_NODE.padY } };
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
    return { zoom: 1, panX: 0, panY: 0, overflowX: false, overflowY: false };
  }
  const min = options.min ?? CANVAS_FIT.min;
  const max = options.max ?? CANVAS_FIT.max;
  const padX = options.padX ?? CANVAS_FIT.padX;
  const padY = options.padY ?? CANVAS_FIT.padY;
  const availW = Math.max(40, width - padX * 2);
  const availH = Math.max(40, height - padY * 2);
  // fit 优先按宽度，且不低于可读缩放（默认 0.9）；高度超出交给纵向滚动。
  const widthIdeal = availW / bounds.width;
  const zoom = Math.max(min, Math.min(max, widthIdeal));
  const contentW = bounds.width * zoom;
  const contentH = bounds.height * zoom;
  const overflowX = contentW > availW + 0.5;
  const overflowY = contentH > availH + 0.5;
  const panX = overflowX ? padX - bounds.minX * zoom : (width - contentW) / 2 - bounds.minX * zoom;
  const panY = overflowY ? padY - bounds.minY * zoom : (height - contentH) / 2 - bounds.minY * zoom;
  return { zoom, panX, panY, overflowX, overflowY };
}

/**
 * SVG 边路径：自上而下流程用源底部中点→目标顶部中点的竖向贝塞尔；
 * 同层/横向相邻节点走右侧中点→左侧中点；向上回边走侧向曲线。
 */
export function edgePath(from, to) {
  const fx = Number(from?.x) || 0;
  const fy = Number(from?.y) || 0;
  const tx = Number(to?.x) || 0;
  const ty = Number(to?.y) || 0;
  const fromCx = fx + CANVAS_NODE.width / 2;
  const fromBottom = fy + CANVAS_NODE.height;
  const toCx = tx + CANVAS_NODE.width / 2;
  const toTop = ty;
  if (ty >= fy + CANVAS_NODE.height * 0.5) {
    const dy = Math.max(20, (toTop - fromBottom) * 0.5);
    return `M ${fromCx} ${fromBottom} C ${fromCx} ${fromBottom + dy}, ${toCx} ${toTop - dy}, ${toCx} ${toTop}`;
  }
  const x1 = fx + CANVAS_NODE.width;
  const y1 = fy + CANVAS_NODE.height / 2;
  const x2 = tx;
  const y2 = ty + CANVAS_NODE.height / 2;
  if (x2 >= fx + CANVAS_NODE.width * 0.4) {
    const dx = Math.max(28, Math.abs(x2 - x1) * 0.5);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }
  const bx = fx + CANVAS_NODE.width / 2;
  const by = fy;
  const ux = tx + CANVAS_NODE.width / 2;
  const uy = ty + CANVAS_NODE.height;
  const side = 28;
  return `M ${bx} ${by} C ${bx + side} ${by - 20}, ${ux + side} ${uy + 20}, ${ux} ${uy}`;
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
// eslint-disable-next-line complexity -- 显式图分组按层/父节点分桶，旧模式另按并行/轮次分组。
export function buildGraphGroups(view) {
  if (!view) return [];
  const nodes = Array.isArray(view.nodes) ? view.nodes : [];
  if (!view.legacy) {
    // 显式图/草稿：同层且拥有同一组直接上游的节点才是并行分支；
    // 依据真实依赖边，不根据像素位置猜测。根节点也可形成并行组。
    const edges = Array.isArray(view.edges) ? view.edges : [];
    const parentsOf = (id) =>
      [...new Set(edges.filter((edge) => edge?.to === id && edge?.from).map((edge) => edge.from))].sort();
    const buckets = new Map();
    for (const node of nodes) {
      if (!node || !node.id) continue;
      if (node.kind === 'summary' || node.kind === 'join' || node.kind === 'aggregate') continue;
      const layer = Math.floor(Number(node.layer));
      if (!Number.isFinite(layer) || layer < 0) continue;
      const parents = parentsOf(node.id);
      const key = `${layer}|${parents.join('\u0001')}`;
      if (!buckets.has(key)) buckets.set(key, { layer, parents, nodes: [] });
      buckets.get(key).nodes.push(node.id);
    }
    const groups = [];
    let index = 0;
    for (const bucket of [...buckets.values()].sort(
      (a, b) => a.layer - b.layer || a.nodes[0].localeCompare(b.nodes[0]),
    )) {
      if (bucket.nodes.length < 2) continue;
      groups.push({
        id: `layer-${bucket.layer}-${index}`,
        kind: 'parallel-layer',
        layer: bucket.layer,
        parents: bucket.parents,
        nodes: bucket.nodes,
      });
      index += 1;
    }
    return groups;
  }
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
