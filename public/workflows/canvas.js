/* icolink · 工作流画布视图
   视口变换、缩放/适配/居中、网格步长、拖动吸附、节点卡片与连线层的重绘。
   这里只读编辑器传入的 state，并调用传入的 render / searchNodes 等动作；
   不复制缩放、平移、选择或拖动状态。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { createNodeCard } from './node-card.js';
import { NODE_W, snapPosition } from './geometry.js';
import { drawEdges as drawEdgeLayer } from './edges.js';
import { renderMinimap as renderMinimapView } from './minimap.js';

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.6;

/**
 * @param {object} ctx
 * @param {object} ctx.dom            工作流视图的 DOM 引用
 * @param {object} ctx.state          编辑器实例持有的唯一状态对象
 * @param {(id:string)=>object|null} ctx.nodeById
 * @param {object} ctx.cardCtx        节点卡片的查询接口（选择/多选/绑定回调）
 * @param {(query:string)=>Array} ctx.searchNodes
 * @param {()=>void} ctx.renderProblems
 * @param {()=>void} ctx.render
 */
export function createCanvasView({ dom, state, nodeById, cardCtx, searchNodes, renderProblems, render }) {
  function nodeHeight(id) {
    const el = dom.nodes.querySelector(`[data-id="${id}"]`);
    return el ? el.offsetHeight : 62;
  }

  /**
   * 拖动落点（U04）：先贴网格，再与其它节点的左/中/右、上/中/下在 6px 内对齐。
   * 尺寸从 DOM 量，算法在 workflows/geometry.js。
   */
  function snapNode(node, position, el, exclude = null) {
    const others = state.nodes
      .filter((item) => item.id !== node.id && item.position && !(exclude && exclude.has(item.id)))
      .map((item) => {
        const otherEl = dom.nodes.querySelector(`[data-id="${item.id}"]`);
        return {
          x: item.position.x,
          y: item.position.y,
          width: NODE_W,
          height: otherEl?.offsetHeight || 64,
        };
      });
    return snapPosition({
      position,
      grid: state.grid,
      selfHeight: el?.offsetHeight || 64,
      others,
    });
  }

  /**
   * 小地图（U04）：节点矩形 + 当前视口，点击/拖到某处就把画布移过去。
   * 它是纯辅助视图（aria-hidden），键盘与读屏仍以画布节点为准。
   */
  function renderMinimap() {
    state.minimap = renderMinimapView({
      container: dom.minimap,
      svg: dom.minimapSvg,
      canvasRect: dom.canvas.getBoundingClientRect(),
      pan: state.pan,
      zoom: state.zoom,
      nodes: state.nodes,
      selectedId: state.selectedId,
    });
  }

  function renderNodes() {
    dom.nodes.replaceChildren();
    // 多选集合只保留还存在的节点；主选换了（方向键、搜索、撤销）时收起多选。
    if (state.multi.size && !state.multi.has(state.selectedId)) {
      state.multi = new Set(state.selectedId ? [state.selectedId] : []);
    }
    state.multi = new Set([...state.multi].filter((id) => nodeById(id)));
    for (const node of state.nodes) {
      dom.nodes.append(createNodeCard(cardCtx, node));
    }
    // 重绘会重建节点元素：搜索高亮要按当前关键词重新贴回去。
    searchNodes(dom.search?.value || '');
    renderMinimap();
  }

  function drawEdges() {
    drawEdgeLayer({
      svg: dom.edges,
      nodes: state.nodes,
      status: state.status,
      selectedEdge: state.selectedEdge,
      guides: state.guides,
      connecting: state.connecting,
      nodeById,
      heightOf: (node) => nodeHeight(node.id),
      onSelectEdge: (edge) => {
        state.selectedId = '';
        state.selectedEdge = edge;
        render();
      },
    });
  }

  function renderCanvas() {
    renderNodes();
    drawEdges();
    renderProblems();
    dom.canvasEmpty.hidden = state.nodes.length > 0;
    // 有节点在跑/在等时进入 live：连线按「已走到 / 未走到」分层。
    const live = Object.values(state.status || {}).some(
      (item) => item?.state === 'running' || item?.state === 'pending',
    );
    dom.canvas.classList.toggle('is-live', live);
  }

  function applyTransform() {
    dom.world.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
    dom.zoom.textContent = `${Math.round(state.zoom * 100)}%`;
    // 45% 只留标题与状态点，70% 收成一行说明；100% 以上完整。
    // 折叠会改变节点高度：跨档时必须重画连线，否则端口还对在旧的中线。
    const far = state.zoom < 0.6;
    const mid = state.zoom >= 0.6 && state.zoom < 0.85;
    const bucketChanged =
      dom.canvas.classList.contains('is-zoom-far') !== far ||
      dom.canvas.classList.contains('is-zoom-mid') !== mid;
    dom.canvas.classList.toggle('is-zoom-far', far);
    dom.canvas.classList.toggle('is-zoom-mid', mid);
    if (bucketChanged) drawEdges();
    renderMinimap();
  }

  /** 背景点阵与吸附共用同一步长；只改这一处，CSS 与拖拽就不会各走一套。 */
  function applyGrid() {
    dom.canvas.style.setProperty('--wf-grid', `${state.grid}px`);
    if (dom.grid) dom.grid.value = String(state.grid);
  }

  function zoomBy(factor) {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, state.zoom * factor));
    const rect = dom.canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    // 以视口中心为锚点缩放：否则放大后想看的节点会跑到屏幕外。
    const worldX = (cx - state.pan.x) / state.zoom;
    const worldY = (cy - state.pan.y) / state.zoom;
    state.zoom = next;
    state.pan.x = cx - worldX * next;
    state.pan.y = cy - worldY * next;
    applyTransform();
  }

  function fitView() {
    if (!state.nodes.length) return;
    const rect = dom.canvas.getBoundingClientRect();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = 0;
    let maxY = 0;
    for (const node of state.nodes) {
      const x = node.position?.x || 0;
      const y = node.position?.y || 0;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + nodeHeight(node.id));
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const zoom = Math.min(
      1.2,
      Math.max(MIN_ZOOM, Math.min((rect.width - 80) / width, (rect.height - 80) / height)),
    );
    state.zoom = zoom;
    state.pan = {
      x: (rect.width - width * zoom) / 2 - minX * zoom,
      y: (rect.height - height * zoom) / 2 - minY * zoom,
    };
    applyTransform();
  }

  function centerNode(node) {
    if (!node.position) return;
    const rect = dom.canvas.getBoundingClientRect();
    const height = nodeHeight(node.id);
    state.pan = {
      x: rect.width / 2 - (node.position.x + NODE_W / 2) * state.zoom,
      y: rect.height / 2 - (node.position.y + height / 2) * state.zoom,
    };
    applyTransform();
  }

  return {
    nodeHeight,
    snapNode,
    renderMinimap,
    renderNodes,
    drawEdges,
    renderCanvas,
    applyTransform,
    applyGrid,
    zoomBy,
    fitView,
    centerNode,
  };
}
