/**
 * 危险操作的统一确认（UI-01）。
 *
 * 不再用 window.confirm 的两选一：确认框要说清「正在做什么、会影响什么、
 * 能不能恢复」，并且删除类操作使用红色的确认按钮。所有调用点共用同一个
 * dialog，避免每个模块各写一套文案与按钮顺序。
 */

import { t } from './i18n.js';
import { openSheet } from './app/dom.js';

let pending = null;

function els() {
  return {
    dialog: document.getElementById('confirm-dialog'),
    title: document.getElementById('confirm-title'),
    message: document.getElementById('confirm-message'),
    detail: document.getElementById('confirm-detail'),
    ok: document.getElementById('confirm-ok'),
    cancel: document.getElementById('confirm-cancel'),
  };
}

/**
 * @param {{title?: string, message?: string, detail?: string,
 *   confirmLabel?: string, cancelLabel?: string, danger?: boolean}} [options]
 * @returns {Promise<boolean>}
 */
export function askConfirm({ title, message, detail = '', confirmLabel, cancelLabel, danger = false } = {}) {
  return new Promise((resolve) => {
    const ui = els();
    if (!ui.dialog) {
      // 没有对话框的环境（单测/极老浏览器）退回原生确认，至少不是静默执行。
      resolve(typeof window !== 'undefined' ? window.confirm(message || title || '') : false);
      return;
    }
    if (pending) {
      const previous = pending;
      pending = null;
      previous(false);
    }
    if (ui.title) ui.title.textContent = title || t('确认操作');
    if (ui.message) ui.message.textContent = message || '';
    if (ui.detail) {
      ui.detail.textContent = detail;
      ui.detail.hidden = !detail;
    }
    if (ui.ok) {
      ui.ok.textContent = confirmLabel || t('确认');
      ui.ok.classList.toggle('btn-danger', danger === true);
    }
    if (ui.cancel) ui.cancel.textContent = cancelLabel || t('取消');
    pending = resolve;
    if (typeof ui.dialog.showModal === 'function') {
      openSheet(ui.dialog);
    } else {
      ui.dialog.setAttribute('open', '');
    }
  });
}

function finish(ok) {
  const ui = els();
  if (!pending) return;
  const resolve = pending;
  pending = null;
  if (typeof ui.dialog?.close === 'function') ui.dialog.close();
  else ui.dialog?.removeAttribute('open');
  resolve(ok);
}

/** 启动时绑一次：确认 / 取消 / Esc。 */
export function bindConfirmDialog() {
  const ui = els();
  ui.ok?.addEventListener('click', () => finish(true));
  ui.cancel?.addEventListener('click', () => finish(false));
  ui.dialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish(false);
  });
}
