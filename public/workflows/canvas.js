/* icolink · 工作流画布视图
   视口变换、缩放/适配/居中、网格步长、拖动吸附、节点卡片与连线层的重绘。
   这里只读编辑器传入的 state，并调用传入的 render / searchNodes 等动作；
   不复制缩放、平移、选择或拖动状态。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { createNodeCard } from './node-card.js';
import { NODE_W, snapPosition } from './geometry.js';
import { drawEdges as drawEdgeLayer } from './edges.js';
import { renderMinimap as renderMinimapView } from './minimap.js';

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.6;
// Fit 不追求「把整张图塞进来」：低于这个比例标题与状态就难以辨认了。
// 手动缩放仍可到 MIN_ZOOM（看全貌），但适配动作停在可读下限并明确提示。
const FIT_MIN_ZOOM = 0.65;
const FIT_MAX_ZOOM = 1.2;

function selectedNodes(state) {
  const ids = state.multi.size > 1 ? state.multi : new Set(state.selectedId ? [state.selectedId] : []);
  return state.nodes.filter((node) => ids.has(node.id));
}

function boundsOf(nodes, heightOf) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = 0;
  let maxY = 0;
  for (const node of nodes) {
    const x = node.position?.x || 0;
    const y = node.position?.y || 0;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + NODE_W);
    maxY = Math.max(maxY, y + heightOf(node.id));
  }
  return { minX, minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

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
// eslint-disable-next-line max-lines-per-function -- 画布视图（变换/渲染/吸附/聚焦路径/迷你地图）集中一个闭包，便于共享缩放与状态。
export function createCanvasView({ dom, state, nodeById, cardCtx, searchNodes, renderProblems, render }) {
  let fitNotice = '';

  function setFitNotice(text) {
    fitNotice = String(text || '');
    if (!dom.zoomNote) return;
    // 用轻量提示图标 + tooltip 代替长句说明，避免画布工具栏多出一行小字。
    dom.zoomNote.title = fitNotice;
    dom.zoomNote.setAttribute('aria-label', fitNotice);
    dom.zoomNote.hidden = !fitNotice;
    dom.zoomNote.replaceChildren();
    if (fitNotice) {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'ico');
      icon.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-alert');
      icon.append(use);
      dom.zoomNote.append(icon);
    }
  }

  function clearFitNotice() {
    setFitNotice('');
  }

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
    // 按需隐藏：节点太少或画布太窄时小地图没有信息量，不占画布角落。
    const width = dom.canvas.getBoundingClientRect().width;
    dom.minimap.hidden = state.nodes.length <= 2 || width < 360;
    if (dom.minimap.hidden) {
      state.minimap = null;
      return;
    }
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

  /** 聚焦路径：选中节点时保留它及上下游，淡化无关节点与连线（任意图通用）。 */
  function applyFocusPath() {
    const focusId = state.selectedId || '';
    const cards = [...dom.nodes.querySelectorAll('.wf-node')];
    const edges = [...dom.edges.querySelectorAll('.wf-edge')];
    if (!focusId) {
      for (const card of cards) card.classList.remove('is-dimmed');
      for (const edge of edges) edge.classList.remove('is-dimmed');
      return;
    }
    const byId = new Map(state.nodes.map((node) => [node.id, node]));
    const related = new Set([focusId]);
    const down = [focusId];
    while (down.length) {
      const id = down.pop();
      for (const node of state.nodes) {
        if ((node.dependencies || []).includes(id) && !related.has(node.id)) {
          related.add(node.id);
          down.push(node.id);
        }
      }
    }
    const up = [focusId];
    while (up.length) {
      const node = byId.get(up.pop());
      for (const dep of node?.dependencies || []) {
        if (related.has(dep)) continue;
        related.add(dep);
        up.push(dep);
      }
    }
    for (const card of cards) {
      card.classList.toggle('is-dimmed', card.dataset.id !== focusId && !related.has(card.dataset.id));
    }
    for (const edge of edges) {
      const connected = related.has(edge.dataset.from) && related.has(edge.dataset.to);
      edge.classList.toggle('is-dimmed', !connected);
    }
  }

  function renderCanvas() {
    renderNodes();
    drawEdges();
    applyFocusPath();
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
    const close = state.zoom >= 0.99;
    const bucketChanged =
      dom.canvas.classList.contains('is-zoom-far') !== far ||
      dom.canvas.classList.contains('is-zoom-mid') !== mid;
    dom.canvas.classList.toggle('is-zoom-far', far);
    dom.canvas.classList.toggle('is-zoom-mid', mid);
    // 边标签默认隐藏；放大到接近 100% 或选中某条边时才显示，避免连线旁满屏小字。
    dom.canvas.classList.toggle('is-zoom-close', close);
    if (bucketChanged) drawEdges();
    renderMinimap();
    if (dom.fitSelection) {
      const hasSelection = selectedNodes(state).length > 0;
      dom.fitSelection.disabled = !hasSelection;
      const label = hasSelection ? t('适配选中节点') : t('先在画布上选择节点');
      dom.fitSelection.title = label;
      dom.fitSelection.setAttribute('aria-label', label);
    }
  }

  /** 背景点阵与吸附共用同一步长；只改这一处，CSS 与拖拽就不会各走一套。 */
  function applyGrid() {
    dom.canvas.style.setProperty('--wf-grid', `${state.grid}px`);
    if (dom.grid) dom.grid.value = String(state.grid);
  }

  function zoomBy(factor) {
    clearFitNotice();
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

  /**
   * 适配视图（可读性优先）：
   * - target='all' 默认适配全图；'selection' 只适配选中节点（多选取并集）。
   * - 缩放不低于 FIT_MIN_ZOOM；全图在可读下限仍放不下时，保持下限、居中，
   *   并明确提示「部分节点在视野外」，而不是静默缩到看不清。
   */
  function fitView(options = {}) {
    if (!state.nodes.length) return { ok: false, reason: 'empty' };
    const opts = options && typeof options === 'object' && !('isTrusted' in options) ? options : {};
    const target = opts.target === 'selection' ? 'selection' : 'all';
    const contain = opts.contain === true;
    const nodes = target === 'selection' ? selectedNodes(state) : state.nodes;
    if (!nodes.length) {
      setFitNotice(t('先在画布上选择一个节点，再点「适配选中」。'));
      return { ok: false, reason: 'no_selection' };
    }
    const rect = dom.canvas.getBoundingClientRect();
    const { minX, minY, width, height } = boundsOf(nodes, nodeHeight);
    const padding = contain ? 32 : 80;
    const ideal = Math.min(
      FIT_MAX_ZOOM,
      Math.min((rect.width - padding) / width, (rect.height - padding) / height),
    );
    // contain：打开编辑态/切换模板/窄屏展开时自动适配，允许缩到可读下限以下也不裁切节点。
    const zoom = contain ? Math.max(0.05, ideal) : Math.max(FIT_MIN_ZOOM, ideal);
    const limited = !contain && ideal < FIT_MIN_ZOOM - 0.001;
    state.zoom = zoom;
    state.pan = {
      x: rect.width / 2 - (minX + width / 2) * zoom,
      y: rect.height / 2 - (minY + height / 2) * zoom,
    };
    if (limited) {
      setFitNotice(
        target === 'selection'
          ? t('选中的节点在可读比例下仍超出视野：已保持 {zoom}% 下限，可拖动平移查看。', {
              zoom: Math.round(FIT_MIN_ZOOM * 100),
            })
          : t(
              '全图在可读比例下放不下：已保持 {zoom}% 可读下限，部分节点在视野外；可手动缩小，或选中节点后点「适配选中」。',
              { zoom: Math.round(FIT_MIN_ZOOM * 100) },
            ),
      );
    } else {
      setFitNotice('');
    }
    applyTransform();
    return { ok: true, zoom, limited, target };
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
    clearFitNotice,
    centerNode,
  };
}
