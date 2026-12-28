/* eslint-disable complexity -- 动作 id 到现有控制器动作的扁平分发。 */
/**
 * 命令面板动作执行（批次 1a）：把纯动作表的 id 映射到现有控制器/画布动作。
 * 只依赖注入的 deps，便于 workbench 保持精简。
 */

import { t } from '../../i18n.js';

export function runPaletteAction(actionId, deps) {
  const {
    ui,
    store,
    getRunStream,
    canvas,
    currentGraphView,
    selectNode,
    clearSelection,
    toggleCollapsed,
    setFullscreen,
    toast,
  } = deps;
  const runStream = getRunStream?.();
  switch (actionId) {
    case 'focus-input':
      ui.prompt?.focus?.();
      ui.prompt?.select?.();
      return true;
    case 'new-session':
      ui.newBtn?.click?.();
      return true;
    case 'send-or-stop':
      if (ui.stopBtn && !ui.stopBtn.hidden) runStream?.cancelRun?.();
      else runStream?.send?.();
      return true;
    case 'toggle-canvas':
      toggleCollapsed();
      return true;
    case 'toggle-fullscreen':
      setFullscreen();
      return true;
    case 'fit-canvas':
      canvas.fit();
      return true;
    case 'locate-failed':
      if (!canvas.locateFailed()) toast(t('暂无失败节点'));
      return true;
    case 'locate-active':
      if (!canvas.locateActive()) toast(t('暂无运行中节点'));
      return true;
    case 'toggle-inspector': {
      const view = currentGraphView();
      const selected = store.getState().ui.selectedNodeId;
      const node = (view?.nodes || []).find((item) => item.id === selected) || view?.nodes?.[0];
      if (node) selectNode(node.id, { openInspector: true, focusInspector: true, center: true });
      else toast(t('当前没有可查看的节点'));
      return true;
    }
    case 'clear-selection':
      clearSelection();
      return true;
    case 'open-settings':
      document.getElementById('open-settings')?.click?.();
      return true;
    case 'open-help':
      document.getElementById('open-help')?.click?.();
      return true;
    case 'open-stats':
      document.getElementById('stats-btn')?.click?.();
      return true;
    case 'open-knowledge':
      document.getElementById('knowledge-btn')?.click?.();
      return true;
    default:
      return false;
  }
}

/** 旧单栏/兜底视图（?legacy=1 或画布缺失）沿用 Ctrl/Cmd+K/L 聚焦输入框。 */
export function bindLegacyShortcuts(ui) {
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    const meta = event.metaKey || event.ctrlKey;
    if (!meta || event.altKey || event.shiftKey) return;
    const key = String(event.key || '').toLowerCase();
    if (key !== 'k' && key !== 'l') return;
    event.preventDefault();
    ui.prompt?.focus?.();
    ui.prompt?.select?.();
  });
}

/** 运行状态一句话（画布右上状态芯片用）；未知状态退回本地化“未知”。 */
export function workbenchRunStatus(view) {
  if (!view) return '';
  const map = {
    PENDING: '准备中',
    QUEUED: '已排队',
    RUNNING: '进行中',
    RETRYING: '正在重试',
    COMPLETED: '已完成',
    FAILED: '失败',
    TIMED_OUT: '超时',
    CANCELLED: '已停止',
  };
  return t(map[String(view.state || '').toUpperCase()] || '未知');
}
