/* icolink · 小地图
   节点矩形 + 当前视口的缩略图，点击/拖到某处由编辑器换算回世界坐标。
   这里只负责「按给定视口把图画出来」，并回报映射参数；不改缩放与平移。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { KINDS } from '../workflow-model.js';
import { svgEl } from './fields.js';
import { NODE_W } from './geometry.js';

/** 小地图画布尺寸（与 CSS 里的 .wf-minimap svg 一致）。 */
const MAP_W = 160;
const MAP_H = 110;

/**
 * @param {object} ctx
 * @param {HTMLElement} ctx.container   外层容器（没有节点时整块隐藏）
 * @param {SVGElement} ctx.svg          画布
 * @param {DOMRect} ctx.canvasRect      主画布的屏幕矩形
 * @param {{x:number,y:number}} ctx.pan
 * @param {number} ctx.zoom
 * @param {Array} ctx.nodes
 * @param {string} ctx.selectedId
 * @returns {{minX:number,minY:number,scale:number,ox:number,oy:number}|null}
 *          映射参数；没有可画的节点时返回 null
 */
export function renderMinimap(ctx) {
  const { container, svg, canvasRect, pan, zoom, nodes: all, selectedId } = ctx;
  if (!container || !svg) return null;
  const nodes = all.filter((node) => node.position);
  container.hidden = !nodes.length;
  if (!nodes.length) {
    svg.replaceChildren();
    return null;
  }
  const view = {
    x: -pan.x / zoom,
    y: -pan.y / zoom,
    width: Math.max(200, canvasRect.width / zoom),
    height: Math.max(120, canvasRect.height / zoom),
  };
  const minX = Math.min(view.x, ...nodes.map((node) => node.position.x)) - 30;
  const minY = Math.min(view.y, ...nodes.map((node) => node.position.y)) - 30;
  const maxX = Math.max(view.x + view.width, ...nodes.map((node) => node.position.x + NODE_W)) + 30;
  const maxY = Math.max(view.y + view.height, ...nodes.map((node) => node.position.y + 90)) + 30;
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const scale = Math.min(MAP_W / width, MAP_H / height);
  const ox = (MAP_W - width * scale) / 2;
  const oy = (MAP_H - height * scale) / 2;
  const tx = (value) => ox + (value - minX) * scale;
  const ty = (value) => oy + (value - minY) * scale;
  const frag = document.createDocumentFragment();
  for (const node of nodes) {
    frag.append(
      svgEl('rect', {
        x: tx(node.position.x),
        y: ty(node.position.y),
        width: Math.max(3, NODE_W * scale),
        height: Math.max(3, 52 * scale),
        rx: 2,
        class: `mm-node kind-${KINDS[node.kind] ? node.kind : 'agent'}${
          node.id === selectedId ? ' is-selected' : ''
        }`,
      }),
    );
  }
  frag.append(
    svgEl('rect', {
      x: tx(view.x),
      y: ty(view.y),
      width: Math.max(4, view.width * scale),
      height: Math.max(4, view.height * scale),
      rx: 2,
      class: 'mm-view',
    }),
  );
  svg.replaceChildren(frag);
  return { minX, minY, scale, ox, oy };
}
