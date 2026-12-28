/* icolink · 画布交互
   节点点击/多选/拖动、端口拖线、键盘连线与方向键换选、搜索高亮、空白平移、
   删除节点或连线、小地图点击定位。

   所有状态都在编辑器实例的 state 上；这里只调用传入的动作（history /
   render / view），不复制缩放、选择或拖动状态。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx；
   ctx 由 createCanvasEvents 一次组装，处理函数放在模块作用域，避免一个
   388 行的工厂函数。 */

import { beginPointerGesture } from '../pointer-gesture.js';
import { KINDS } from '../workflow-model.js';

/** 键盘连线：端口上 Enter 选起点，目标节点上 Enter 落点。 */
function connectByKeyboard(ctx, targetId) {
  const { state, t, notify, connect, pushHistory, render } = ctx;
  const from = state.keyboardConnect;
  state.keyboardConnect = null;
  if (!from || !targetId || from.fromId === targetId) return;
  const result = connect(state.nodes, from.fromId, targetId, { matches: from.matches });
  if (!result.ok) {
    notify(t(result.error), 'error');
    return;
  }
  pushHistory();
  state.nodes = result.nodes;
  state.selectedId = targetId;
  state.selectedEdge = null;
  state.dirty = true;
  render();
}

function onNodeKeydown(ctx, event, node) {
  const { state, render, focusInspector } = ctx;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  // 空格留给滚动，只有 Enter 触发；role=button 的语义仍然成立。
  if (event.key === ' ') return;
  event.preventDefault();
  if (state.keyboardConnect) {
    connectByKeyboard(ctx, node.id);
    return;
  }
  state.selectedId = node.id;
  state.selectedEdge = null;
  render();
  ctx.onNodeActivate?.(node.id);
  focusInspector();
}

/** 方向键在画布上换选中节点：按几何方向找最近的一个。 */
function moveSelection(ctx, direction) {
  const { dom, state, nodeById, render } = ctx;
  const current = nodeById(state.selectedId);
  if (!current) return;
  const cx = (current.position?.x || 0) + 95;
  const cy = (current.position?.y || 0) + 30;
  const horizontal = direction === 'ArrowLeft' || direction === 'ArrowRight';
  const candidates = state.nodes
    .filter((node) => node.id !== current.id)
    .map((node) => ({
      node,
      dx: (node.position?.x || 0) + 95 - cx,
      dy: (node.position?.y || 0) + 30 - cy,
    }))
    .filter(({ dx, dy }) => {
      if (direction === 'ArrowRight') return dx > 20;
      if (direction === 'ArrowLeft') return dx < -20;
      if (direction === 'ArrowDown') return dy > 20;
      return dy < -20;
    })
    .sort((a, b) => {
      const primary = (item) => Math.abs(horizontal ? item.dx : item.dy);
      const secondary = (item) => Math.abs(horizontal ? item.dy : item.dx);
      return primary(a) - primary(b) || secondary(a) - secondary(b);
    });
  if (!candidates.length) return;
  state.selectedId = candidates[0].node.id;
  state.selectedEdge = null;
  render();
  dom.nodes.querySelector(`[data-id="${state.selectedId}"]`)?.focus();
}

/**
 * 节点搜索（U04）：按标题 / id / 类型过滤，命中高亮、其余变淡。
 * 返回命中的节点 id 列表，供 Enter 定位第一个匹配。
 */
function searchNodes(ctx, query) {
  const { dom, state, t } = ctx;
  const text = String(query || '')
    .trim()
    .toLowerCase();
  const matches = [];
  if (text) {
    for (const node of state.nodes) {
      const haystack = `${node.title || ''} ${node.id || ''} ${KINDS[node.kind]?.label || ''}`.toLowerCase();
      if (haystack.includes(text)) matches.push(node.id);
    }
  }
  const hit = new Set(matches);
  for (const el of dom.nodes.querySelectorAll('.wf-node')) {
    el.classList.toggle('is-search-hit', Boolean(text) && hit.has(el.dataset.id));
    el.classList.toggle('is-search-dim', Boolean(text) && !hit.has(el.dataset.id));
  }
  if (dom.searchCount) {
    dom.searchCount.textContent = text ? t('{n} 个匹配', { n: matches.length }) : '';
  }
  return matches;
}

function startConnecting(ctx, fromId, matches, port) {
  const { dom, state, t, notify, connect, pushHistory, render } = ctx;
  const { drawEdges } = ctx.view;
  const rect = dom.canvas.getBoundingClientRect();
  state.connecting = { fromId, matches, x: 0, y: 0 };
  port.classList.add('is-active');
  const cleanup = () => port.classList.remove('is-active');
  // 拖线同样要处理 pointercancel / Escape：只摘 pointerup 的话，画布上会
  // 留一条跟着鼠标走的虚线，下一次 pointermove 还在改它。
  beginPointerGesture({
    moveTarget: window,
    keyTarget: window,
    captureTarget: port,
    onMove: (event) => {
      // 拖线途中按 Esc 会关闭面板并把 connecting 置空；后续 pointermove
      // 仍然绑在 window 上，不判空会在这里抛 TypeError。
      if (!state.connecting) return;
      state.connecting.x = (event.clientX - rect.left - state.pan.x) / state.zoom;
      state.connecting.y = (event.clientY - rect.top - state.pan.y) / state.zoom;
      drawEdges();
    },
    onEnd: (event) => {
      cleanup();
      // 用 elementFromPoint 找落点：拖拽期间指针被 window 捕获，
      // event.target 永远是起点那个端口。
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.wf-node');
      state.connecting = null;
      if (!target || target.dataset.id === fromId) {
        drawEdges();
        return;
      }
      const result = connect(state.nodes, fromId, target.dataset.id, { matches });
      if (!result.ok) {
        drawEdges();
        notify(t(result.error), 'error');
        return;
      }
      pushHistory();
      state.nodes = result.nodes;
      state.dirty = true;
      state.selectedId = target.dataset.id;
      state.selectedEdge = null;
      render();
    },
    onCancel: () => {
      cleanup();
      state.connecting = null;
      drawEdges();
    },
  });
}

function bindNode(ctx, el, node) {
  const { dom, state, nodeById, t, notify } = ctx;
  const { pushHistory, markDirty, render } = ctx;
  const { drawEdges, snapNode } = ctx.view;

  el.addEventListener('click', (event) => {
    if (event.target.closest('.wf-port')) return;
    state.selectedEdge = null;
    if (event.shiftKey) {
      // Shift 点选：切换这一项；主选跟着点到的那一项走。
      const next = new Set(state.multi);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      state.multi = next;
      state.selectedId = next.has(node.id) ? node.id : [...next][0] || '';
    } else {
      state.multi = new Set([node.id]);
      state.selectedId = node.id;
    }
    render();
    ctx.onNodeActivate?.(node.id);
  });

  el.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.wf-port')) return;
    if (event.button !== 0) return;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY };
    const origin = { ...(node.position || { x: 40, y: 40 }) };
    // 多选组拖动（U04）：按下的节点在多选里就整组一起动，保持相对位置。
    const groupIds = state.multi.has(node.id) && state.multi.size > 1 ? [...state.multi] : [node.id];
    const groupOrigins = new Map(
      groupIds.map((id) => {
        const item = nodeById(id);
        return [id, { ...(item?.position || { x: 40, y: 40 }) }];
      }),
    );
    const groupSet = new Set(groupIds);
    let moved = false;
    state.dragging = true;
    el.classList.add('is-dragging');
    el.style.zIndex = '2';
    const cleanup = () => {
      state.dragging = false;
      el.classList.remove('is-dragging');
      el.style.zIndex = '';
      // 辅助线只在拖动过程中有意义：结束/取消时一并擦掉并重画。
      if (state.guides) {
        state.guides = null;
        drawEdges();
      }
    };
    const placeGroup = (primaryPosition) => {
      const delta = {
        x: primaryPosition.x - origin.x,
        y: primaryPosition.y - origin.y,
      };
      for (const [id, startPosition] of groupOrigins) {
        const item = nodeById(id);
        if (!item) continue;
        item.position = { x: startPosition.x + delta.x, y: startPosition.y + delta.y };
        const nodeEl = dom.nodes.querySelector(`[data-id="${id}"]`);
        if (nodeEl) {
          nodeEl.style.left = `${item.position.x}px`;
          nodeEl.style.top = `${item.position.y}px`;
        }
      }
      drawEdges();
    };
    // pointerup 只是结束方式之一：系统手势打断（pointercancel）、元素在
    // 拖动中被重渲染（lostpointercapture）、用户按 Escape 都要复位，
    // 否则 window 上会留着监听器继续改旧节点。
    beginPointerGesture({
      moveTarget: window,
      keyTarget: window,
      captureTarget: el,
      onMove: (ev) => {
        const dx = (ev.clientX - start.x) / state.zoom;
        const dy = (ev.clientY - start.y) / state.zoom;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        if (!moved) pushHistory();
        moved = true;
        // 吸附只对主选节点算；组内其它节点跟随同样的位移，不各自贴边。
        const snapped = snapNode(node, { x: origin.x + dx, y: origin.y + dy }, el, groupSet);
        state.guides = snapped.guides;
        placeGroup(snapped.position);
      },
      onEnd: () => {
        cleanup();
        if (moved) markDirty();
      },
      onCancel: () => {
        cleanup();
        placeGroup(origin);
      },
    });
  });

  for (const port of el.querySelectorAll('.wf-port.out')) {
    port.tabIndex = 0;
    port.setAttribute('role', 'button');
    port.setAttribute('aria-label', t('从这个出口开始连线'));
    port.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      state.keyboardConnect = { fromId: node.id, matches: port.dataset.matches !== 'false' };
      notify(t('已选起点：切到目标节点按 Enter 连接，Escape 取消'));
    });
    port.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      startConnecting(ctx, node.id, port.dataset.matches !== 'false', port);
    });
  }
}

/** 画布空白处拖动平移；点空白取消选择。 */
function bindCanvasPan(ctx) {
  const { dom, state, render } = ctx;
  const { applyTransform } = ctx.view;
  dom.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.wf-node') || event.target.closest('.wf-edge-hit')) return;
    const start = { x: event.clientX, y: event.clientY };
    const origin = { ...state.pan };
    let moved = false;
    dom.canvas.classList.add('is-panning');
    const cleanup = () => dom.canvas.classList.remove('is-panning');
    beginPointerGesture({
      moveTarget: window,
      keyTarget: window,
      captureTarget: dom.canvas,
      onMove: (ev) => {
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        moved = true;
        state.pan = { x: origin.x + dx, y: origin.y + dy };
        applyTransform();
      },
      onEnd: () => {
        cleanup();
        if (!moved) {
          state.selectedId = '';
          state.selectedEdge = null;
          state.multi = new Set();
          render();
        }
      },
      onCancel: () => {
        cleanup();
        // 被打断的平移回到按下时的位置：停在半路会让人以为画布自己动了。
        state.pan = { ...origin };
        applyTransform();
      },
    });
  });
}

function bindCanvasKeys(ctx) {
  const { dom, state, t, nodeById, askConfirm, pushHistory, render, focusInspector, undo, redo } = ctx;
  const { disconnect, removeNodes } = ctx;
  dom.canvas.addEventListener('keydown', async (event) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    const mod = event.ctrlKey || event.metaKey;
    // 撤销/重做（C04-2）：输入框里交给浏览器的原生撤销，不在这里抢。
    if (mod && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      redo();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      state.keyboardConnect = null;
      state.selectedId = '';
      state.selectedEdge = null;
      state.multi = new Set();
      render();
      return;
    }
    if (event.key === 'Enter' && state.selectedId) {
      event.preventDefault();
      focusInspector();
      return;
    }
    if (event.key.startsWith('Arrow') && state.selectedId) {
      event.preventDefault();
      moveSelection(ctx, event.key);
      return;
    }
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    const targets = state.multi.size > 1 ? [...state.multi] : state.selectedId ? [state.selectedId] : [];
    if (targets.length) {
      event.preventDefault();
      const ok = await askConfirm({
        title: targets.length > 1 ? t('删除选中的节点') : t('删除节点'),
        message:
          targets.length > 1
            ? t('删除选中的 {n} 个节点？', { n: targets.length })
            : t('删除节点「{name}」？', { name: nodeById(targets[0])?.title || targets[0] }),
        detail: t('与它们相连的线会一起删除；产物与运行记录不会回滚。'),
        confirmLabel: targets.length > 1 ? t('删除 {n} 个节点', { n: targets.length }) : t('删除节点'),
        danger: true,
      });
      if (!ok) return;
      pushHistory();
      state.nodes = removeNodes(state.nodes, targets);
      state.selectedId = '';
      state.multi = new Set();
      state.dirty = true;
      render();
    } else if (state.selectedEdge) {
      event.preventDefault();
      pushHistory();
      state.nodes = disconnect(state.nodes, state.selectedEdge.from, state.selectedEdge.to).nodes;
      state.selectedEdge = null;
      state.dirty = true;
      render();
    }
  });
}

/** 搜索框：输入实时高亮；Enter 选中并居中第一个匹配，Escape 清空。 */
function bindSearch(ctx) {
  const { dom, state, nodeById, render } = ctx;
  const { centerNode } = ctx.view;
  dom.search?.addEventListener('input', () => searchNodes(ctx, dom.search.value));
  dom.search?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dom.search.value = '';
      searchNodes(ctx, '');
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const [firstId] = searchNodes(ctx, dom.search.value);
    if (!firstId) return;
    state.selectedId = firstId;
    state.selectedEdge = null;
    render();
    centerNode(nodeById(firstId));
    dom.nodes.querySelector(`[data-id="${firstId}"]`)?.focus();
  });
}

/** 小地图点击：把屏幕坐标换回世界坐标，再把画布移过去。 */
function bindMinimap(ctx) {
  const { dom, state } = ctx;
  const { applyTransform } = ctx.view;
  dom.minimap?.addEventListener('pointerdown', (event) => {
    if (!state.minimap) return;
    event.preventDefault();
    event.stopPropagation();
    const box = dom.minimap.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const px = ((event.clientX - box.left) / box.width) * 160;
    const py = ((event.clientY - box.top) / box.height) * 110;
    const { minX, minY, scale, ox, oy } = state.minimap;
    const worldX = minX + (px - ox) / scale;
    const worldY = minY + (py - oy) / scale;
    const rect = dom.canvas.getBoundingClientRect();
    state.pan = {
      x: rect.width / 2 - worldX * state.zoom,
      y: rect.height / 2 - worldY * state.zoom,
    };
    applyTransform();
  });
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {(id:string)=>object|null} ctx.nodeById
 * @param {(key:string, vars?:object)=>string} ctx.t
 * @param {(message:string, tone?:string)=>void} ctx.notify
 * @param {Function} ctx.askConfirm
 * @param {Function} ctx.connect
 * @param {Function} ctx.disconnect
 * @param {Function} ctx.removeNodes
 * @param {()=>void} ctx.pushHistory
 * @param {()=>void} ctx.markDirty
 * @param {()=>void} ctx.render
 * @param {()=>void} ctx.focusInspector
 * @param {()=>void} ctx.undo
 * @param {()=>void} ctx.redo
 * @param {{drawEdges:Function,snapNode:Function,centerNode:Function,applyTransform:Function}} ctx.view
 */
export function createCanvasEvents(ctx) {
  return {
    connectByKeyboard: (targetId) => connectByKeyboard(ctx, targetId),
    onNodeKeydown: (event, node) => onNodeKeydown(ctx, event, node),
    moveSelection: (direction) => moveSelection(ctx, direction),
    searchNodes: (query) => searchNodes(ctx, query),
    bindNode: (el, node) => bindNode(ctx, el, node),
    startConnecting: (fromId, matches, port) => startConnecting(ctx, fromId, matches, port),
    bindCanvasPan: () => bindCanvasPan(ctx),
    bindCanvasKeys: () => bindCanvasKeys(ctx),
    bindSearch: () => bindSearch(ctx),
    bindMinimap: () => bindMinimap(ctx),
  };
}
