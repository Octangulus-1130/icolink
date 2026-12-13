/* icolink · 撤销与重做
   只存节点与选择，不存运行状态。pushHistory 必须在改变之前调用，
   撤销回到的是这一步操作之前的样子。 */

export function createHistory({ state, render, notify, t }) {
  function snapshot() {
    return JSON.stringify({ nodes: state.nodes, selectedId: state.selectedId });
  }

  /** 在**改变之前**调用：撤销回到的是这一步操作之前的样子。 */
  function pushHistory() {
    const snap = snapshot();
    // 点来点去、聚焦字段不该算一步：状态没变就不入栈，也别把 redo 清掉
    // （属性面板每次 focusin 都会调到这里，不去重就会攒出一串空历史）。
    if (state.history[state.history.length - 1] === snap) return;
    state.history.push(snap);
    if (state.history.length > 50) state.history.shift();
    state.future.length = 0;
  }

  function restoreSnapshot(raw) {
    if (!raw) return;
    const data = JSON.parse(raw);
    state.nodes = Array.isArray(data.nodes) ? data.nodes : [];
    state.selectedId = typeof data.selectedId === 'string' ? data.selectedId : '';
    state.multi = new Set(state.selectedId ? [state.selectedId] : []);
    state.selectedEdge = null;
    state.connecting = null;
    state.keyboardConnect = null;
    state.dirty = true;
    render();
  }

  function undo() {
    if (!state.history.length) return;
    state.future.push(snapshot());
    restoreSnapshot(state.history.pop());
    notify(t('已撤销'));
  }

  function redo() {
    if (!state.future.length) return;
    state.history.push(snapshot());
    restoreSnapshot(state.future.pop());
    notify(t('已重做'));
  }

  return { snapshot, pushHistory, restoreSnapshot, undo, redo };
}
