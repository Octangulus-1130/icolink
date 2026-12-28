/* icolink · 连线层
   把节点依赖画成 SVG 路径：选中态、执行状态着色、条件分支标签、对齐辅助线
   和「正在连线」的临时线。

   输入是快照（nodes / status / selectedEdge / guides / connecting），
   输出只写进传入的 <svg>；点中连线的回调由编辑器注入，这里不改状态。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { svgEl } from './fields.js';
import { edgePath, inPoint, outPoint } from './geometry.js';

/**
 * @param {object} ctx
 * @param {SVGElement} ctx.svg       连线层（每次重画都会清空）
 * @param {Array} ctx.nodes          节点列表
 * @param {object} ctx.status        节点状态表：{ [nodeId]: { state } }
 * @param {{from:string,to:string}|null} ctx.selectedEdge
 * @param {{x:number|null,y:number|null}|null} ctx.guides
 * @param {{fromId:string,matches:boolean|null,x:number,y:number}|null} ctx.connecting
 * @param {(id:string)=>object|null} ctx.nodeById
 * @param {(node:object)=>number} ctx.heightOf   节点实际高度（DOM 量取）
 * @param {(edge:{from:string,to:string})=>void} ctx.onSelectEdge
 */
const EDGE_STATE_CLASS = {
  ok: 'is-done',
  running: 'is-running',
  failed: 'is-failed',
  human: 'is-failed',
  skipped: 'is-skip',
  blocked: 'is-blocked',
};

function edgeClassName(branch, info, selected) {
  const classes = ['wf-edge'];
  if (branch === true) classes.push('is-true');
  else if (branch === false) classes.push('is-false');
  const stateClass = EDGE_STATE_CLASS[info?.state];
  if (stateClass) classes.push(stateClass);
  if (selected) classes.push('is-selected');
  return classes.join(' ');
}

function appendEdgeLabel(svg, a, b, branch, selected = false) {
  if (branch === null) return;
  const label = svgEl('text', {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2 - 6,
    class: `wf-edge-label ${branch ? 'is-true' : 'is-false'}${selected ? ' is-active' : ''}`,
    'text-anchor': 'middle',
  });
  label.textContent = t(branch ? '成立' : '不成立');
  svg.append(label);
}

function drawNodeEdges(ctx, node) {
  const { svg, status, selectedEdge, nodeById, heightOf, onSelectEdge } = ctx;
  for (const depId of node.dependencies || []) {
    const from = nodeById(depId);
    if (!from) continue;
    const branch = node.branch?.ref === depId ? node.branch.matches !== false : null;
    const a = outPoint(from, heightOf(from), from.kind === 'condition' ? branch : null);
    const b = inPoint(node, heightOf(node));
    const d = edgePath(a, b);
    const selected = Boolean(selectedEdge && selectedEdge.from === depId && selectedEdge.to === node.id);
    const info = status[node.id];

    const hit = svgEl('path', {
      d,
      class: 'wf-edge-hit',
      'data-from': depId,
      'data-to': node.id,
    });
    hit.addEventListener('click', (event) => {
      event.stopPropagation();
      onSelectEdge({ from: depId, to: node.id });
    });
    svg.append(hit);

    svg.append(
      svgEl('path', {
        d,
        class: edgeClassName(branch, info, selected),
        'data-from': depId,
        'data-to': node.id,
        'marker-end': 'url(#wf-arrow)',
      }),
    );
    appendEdgeLabel(svg, a, b, branch, selected);
  }
}

function appendGuides(svg, guides) {
  // 对齐辅助线（U04）：拖动时把对齐到的那条边延长成参考线。
  if (guides?.x != null) {
    svg.append(svgEl('line', { x1: guides.x, y1: 0, x2: guides.x, y2: 3000, class: 'wf-guide' }));
  }
  if (guides?.y != null) {
    svg.append(svgEl('line', { x1: 0, y1: guides.y, x2: 4000, y2: guides.y, class: 'wf-guide' }));
  }
}

function appendConnecting(ctx) {
  const { svg, connecting, nodeById, heightOf } = ctx;
  if (!connecting) return;
  const from = nodeById(connecting.fromId);
  if (!from) return;
  const a = outPoint(from, heightOf(from), from.kind === 'condition' ? connecting.matches : null);
  svg.append(
    svgEl('path', {
      d: edgePath(a, { x: connecting.x, y: connecting.y }),
      class: 'wf-connecting-line',
    }),
  );
}

export function drawEdges(ctx) {
  const { svg, nodes, guides } = ctx;
  svg.replaceChildren();
  const defs = svgEl('defs');
  const marker = svgEl('marker', {
    id: 'wf-arrow',
    markerWidth: 8,
    markerHeight: 8,
    refX: 7,
    refY: 4,
    orient: 'auto',
  });
  marker.append(svgEl('path', { d: 'M0,0 L8,4 L0,8 z', fill: 'context-stroke' }));
  defs.append(marker);
  svg.append(defs);

  for (const node of nodes) drawNodeEdges(ctx, node);
  appendGuides(svg, guides);
  appendConnecting(ctx);
}
