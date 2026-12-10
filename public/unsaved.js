/**
 * 未保存修改的三选一（UI-01）。
 *
 * 跨视图离开、视图内换模板 / 换触发器 / 新建都走同一套：保存并继续、
 * 放弃修改、取消。用自定义 <dialog> 而不是 window.confirm：confirm 只有
 * 两个按钮，会把「取消」和「放弃」挤成同一个意思。
 */

import { t } from './i18n.js';

let pending = null;

function els() {
  return {
    dialog: document.getElementById('unsaved-dialog'),
    title: document.getElementById('unsaved-title'),
    message: document.getElementById('unsaved-message'),
    save: document.getElementById('unsaved-save'),
    discard: document.getElementById('unsaved-discard'),
    cancel: document.getElementById('unsaved-cancel'),
  };
}

/**
 * @param {{title?: string, message?: string, saveLabel?: string}} [options]
 * @returns {Promise<'save'|'discard'|'cancel'>}
 */
export function askUnsaved({ title, message, saveLabel } = {}) {
  return new Promise((resolve) => {
    const ui = els();
    if (!ui.dialog) {
      resolve('cancel');
      return;
    }
    // 同一时刻只留一个请求：上一次（如果有）按取消处理，避免悬挂的 Promise。
    if (pending) {
      const previous = pending;
      pending = null;
      previous('cancel');
    }
    if (ui.title) ui.title.textContent = title || t('有未保存的修改');
    if (ui.message) ui.message.textContent = message || t('离开后这些修改会丢失。');
    if (ui.save) ui.save.textContent = saveLabel || t('保存并离开');
    pending = resolve;
    if (typeof ui.dialog.showModal === 'function') {
      // 第二个请求到来时对话框可能已经开着：showModal 对已打开的 dialog 会抛
      // InvalidStateError，内容已经换好，保持打开即可。
      if (!ui.dialog.open) ui.dialog.showModal();
    } else {
      ui.dialog.setAttribute('open', '');
    }
  });
}

function finish(choice) {
  const ui = els();
  if (!pending) return;
  const resolve = pending;
  pending = null;
  if (typeof ui.dialog?.close === 'function') ui.dialog.close();
  else ui.dialog?.removeAttribute('open');
  resolve(choice);
}

/** 在启动时绑一次：按钮与 Esc（dialog 的 cancel 事件）。 */
export function bindUnsavedDialog() {
  const ui = els();
  ui.save?.addEventListener('click', () => finish('save'));
  ui.discard?.addEventListener('click', () => finish('discard'));
  ui.cancel?.addEventListener('click', () => finish('cancel'));
  ui.dialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish('cancel');
  });
}
