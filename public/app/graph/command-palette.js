/**
 * 命令面板（批次 1a 最小集）与快捷键提示表。
 * 纯动作表/过滤/键盘索引可独立测试；DOM 创建在 createCommandPalette 里懒执行。
 */

import { t } from '../../i18n.js';
import { elem, openSheet } from '../dom.js';

export const PALETTE_MIN_ACTIONS = 10;

export const PALETTE_ACTIONS = Object.freeze([
  { id: 'focus-input', label: '聚焦输入框', keywords: 'focus input prompt composer', shortcut: 'Ctrl/Cmd+L' },
  { id: 'new-session', label: '新建会话', keywords: 'new session chat', shortcut: '' },
  { id: 'send-or-stop', label: '发送或停止', keywords: 'send stop cancel', shortcut: 'Ctrl/Cmd+Enter' },
  {
    id: 'toggle-canvas',
    label: '切换画布',
    keywords: 'toggle canvas graph pane',
    shortcut: 'Ctrl/Cmd+Shift+G',
  },
  { id: 'toggle-fullscreen', label: '全屏画布', keywords: 'fullscreen graph', shortcut: 'Ctrl/Cmd+\\' },
  { id: 'fit-canvas', label: '适配画布', keywords: 'fit zoom center graph', shortcut: 'F' },
  { id: 'locate-failed', label: '定位失败节点', keywords: 'failed node error locate', shortcut: '' },
  { id: 'locate-active', label: '定位运行中节点', keywords: 'running active node locate', shortcut: '' },
  { id: 'toggle-inspector', label: '打开节点检查器', keywords: 'inspector node details', shortcut: '' },
  { id: 'clear-selection', label: '取消节点选择', keywords: 'clear selection escape', shortcut: 'Esc' },
  { id: 'open-settings', label: '打开设置', keywords: 'settings preferences config', shortcut: '' },
  { id: 'open-help', label: '使用指南', keywords: 'help guide tour', shortcut: '' },
  { id: 'open-stats', label: '统计与评分卡', keywords: 'stats scores audit', shortcut: '' },
  { id: 'open-knowledge', label: '知识库', keywords: 'knowledge library', shortcut: '' },
]);

export const SHORTCUT_HINTS = Object.freeze([
  { keys: 'Ctrl/Cmd+K', label: '打开命令面板' },
  { keys: 'Ctrl/Cmd+L', label: '聚焦输入框' },
  { keys: 'Ctrl/Cmd+Enter', label: '发送' },
  { keys: 'Ctrl/Cmd+Shift+G', label: '切换画布' },
  { keys: 'Ctrl/Cmd+\\', label: '全屏画布' },
  { keys: 'F', label: '适配画布' },
  { keys: 'Esc', label: '关闭检查器 / 退出全屏 / 取消选择' },
]);

export function filterActions(query) {
  const tokens = String(query || '')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return PALETTE_ACTIONS;
  return PALETTE_ACTIONS.filter((action) => {
    const haystack =
      `${action.id} ${action.label} ${t(action.label)} ${action.keywords} ${action.shortcut}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function paletteActionById(id) {
  return PALETTE_ACTIONS.find((action) => action.id === id) || null;
}

export function moveActiveIndex(current, delta, length) {
  const count = Math.max(0, Math.floor(Number(length) || 0));
  if (!count) return -1;
  const base = Number.isInteger(current) && current >= 0 && current < count ? current : delta > 0 ? -1 : 0;
  return (((base + delta) % count) + count) % count;
}

export function createCommandPalette({ onAction } = {}) {
  let dialog = null;
  let input = null;
  let list = null;
  let empty = null;
  let items = [];
  let activeIndex = 0;
  let lastFocus = null;

  function invoke(action) {
    if (!action) return;
    close();
    try {
      onAction?.(action.id, action);
    } catch {
      /* 动作失败由外层 toast 处理 */
    }
  }

  function render() {
    const matches = filterActions(input.value);
    items = matches;
    activeIndex = matches.length ? Math.max(0, Math.min(activeIndex, matches.length - 1)) : -1;
    list.replaceChildren();
    matches.forEach((action, index) => {
      const item = elem('button', 'palette-item');
      item.type = 'button';
      item.id = `palette-option-${action.id}`;
      item.dataset.actionId = action.id;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === activeIndex));
      item.tabIndex = -1;
      const label = elem('span', 'palette-label', t(action.label));
      item.append(label);
      if (action.shortcut) item.append(elem('kbd', 'palette-kbd', action.shortcut));
      item.addEventListener('click', () => invoke(action));
      item.addEventListener('mousemove', () => {
        if (activeIndex === index) return;
        activeIndex = index;
        syncActive();
      });
      list.append(item);
    });
    empty.hidden = matches.length > 0;
    syncActive();
  }

  function syncActive() {
    const nodes = list.querySelectorAll('.palette-item');
    nodes.forEach((node, index) => {
      const active = index === activeIndex;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-selected', String(active));
    });
    const activeNode = nodes[activeIndex];
    if (activeNode) {
      input.setAttribute('aria-activedescendant', activeNode.id);
      activeNode.scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function ensure() {
    if (dialog) return;
    dialog = elem('dialog', 'sheet sheet-narrow command-palette');
    dialog.id = 'command-palette';
    dialog.setAttribute('aria-label', t('命令面板'));
    const inner = elem('div', 'palette-inner');
    const head = elem('header', 'palette-head');
    input = elem('input', 'palette-input');
    input.type = 'text';
    input.id = 'palette-input';
    input.placeholder = t('搜索命令或动作…');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'palette-list');
    input.setAttribute('aria-autocomplete', 'list');
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.addEventListener('input', () => {
      activeIndex = 0;
      render();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        activeIndex = moveActiveIndex(activeIndex, event.key === 'ArrowDown' ? 1 : -1, items.length);
        syncActive();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        invoke(items[activeIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    head.append(input);
    list = elem('div', 'palette-list');
    list.id = 'palette-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('可用命令'));
    empty = elem('p', 'palette-empty field-note', t('没有匹配的命令'));
    empty.hidden = true;
    inner.append(head, list, empty);
    dialog.append(inner);
    dialog.addEventListener('close', () => {
      // 动作本身可能已经把焦点移到别处（如「聚焦输入框」）；只有焦点还在弹层/body 上时才归还。
      const active = document.activeElement;
      if (active === document.body || dialog.contains(active)) {
        if (lastFocus && typeof lastFocus.focus === 'function' && document.contains(lastFocus)) {
          lastFocus.focus();
        }
      }
      lastFocus = null;
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) close();
    });
    document.body.append(dialog);
  }

  function open(prefill = '') {
    ensure();
    lastFocus = document.activeElement;
    input.value = prefilledText(prefill);
    activeIndex = 0;
    render();
    if (!dialog.open) openSheet(dialog);
    input.focus();
    input.select();
  }

  function prefilledText(value) {
    return typeof value === 'string' ? value : '';
  }

  function close() {
    if (dialog?.open) dialog.close();
    else dialog?.removeAttribute('open');
    lastFocus?.focus?.();
  }

  return {
    open,
    close,
    render,
    isOpen: () => Boolean(dialog?.open),
    getActionIds: () => items.map((item) => item.id),
  };
}
