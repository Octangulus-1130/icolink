/* icolink · 轻量抽屉/浮层（R5）
   复用同一套 overlay + 右侧 drawer 机制（非 <dialog>），供自动化总览与知识库使用。
   打开时只保留一个抽屉，Esc 由各控制器按层级处理，Tab 焦点在抽屉内循环。 */

export function isOpen(panel) {
  return Boolean(panel && !panel.hidden);
}

function focusables(panel) {
  return [
    ...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
  ].filter((node) => {
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    if (node.hidden || node.disabled) return false;
    if (node.closest('[hidden]')) return false;
    const details = node.closest('details');
    if (details && !details.open && node.tagName !== 'SUMMARY') return false;
    if (!node.getClientRects().length) return false;
    const style = window.getComputedStyle(node);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export function openDrawer(panel, overlay, { trigger = null } = {}) {
  if (!panel) return false;
  // 同时只保留一个抽屉。
  for (const other of document.querySelectorAll('.r5-drawer')) {
    if (other !== panel && !other.hidden) {
      other.hidden = true;
    }
  }
  for (const otherOverlay of document.querySelectorAll('.r5-overlay')) {
    if (otherOverlay !== overlay) otherOverlay.hidden = true;
  }
  panel.hidden = false;
  if (overlay) overlay.hidden = false;
  document.body.classList.add('has-r5-drawer');
  panel._r5Trigger = trigger;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
  return true;
}

export function closeDrawer(panel, overlay, { restoreFocus = true } = {}) {
  if (!panel || panel.hidden) return false;
  panel.hidden = true;
  if (overlay) overlay.hidden = true;
  document.body.classList.remove('has-r5-drawer');
  const trigger = panel._r5Trigger || null;
  delete panel._r5Trigger;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus && trigger?.focus) trigger.focus();
  return true;
}

export function trapFocus(event, panel) {
  if (!panel || event.key !== 'Tab') return;
  const list = focusables(panel);
  if (!list.length) {
    event.preventDefault();
    panel.focus?.();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (
    !event.shiftKey &&
    (document.activeElement === last || !panel.contains(document.activeElement))
  ) {
    event.preventDefault();
    first.focus();
  }
}
