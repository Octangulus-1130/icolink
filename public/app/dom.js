/* icolink · 前端 DOM 小工具
   只放与业务无关的构造 / 浏览器 helper：控制器与主入口共用同一份，避免各写一个。
   注意：静态资源是白名单式的（src/server.js#STATIC_FILES），新增文件还得改服务端；
   本轮前端改造范围不允许动 src/**，所以共用小工具都并入已有模块。 */

/** 建一个元素并一次设好 class / textContent（不拼 HTML 字符串）。 */
export function elem(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 统一的对话框打开入口（R2-34）：已打开时直接返回，避免 showModal() 抛
 * InvalidStateError；不支持 showModal 的环境退回 open 属性。
 */
export function openSheet(dialog) {
  if (!dialog || dialog.open) return false;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  return true;
}

/**
 * 触发浏览器保存一个 Blob（R2-34）：三处下载共用同一套 <a download> + 延时释放。
 * 立即 revoke 在慢速下载环境可能截断文件，统一延迟 1 秒（R2-23）。
 */
export function saveBlob(blob, filename = 'download.bin') {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'download.bin';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 成组按钮的在途外观（C-05）：禁用并标 aria-busy，结束后恢复。 */
export function setButtonsBusy(buttons, busy) {
  for (const button of buttons) {
    if (!button) continue;
    button.disabled = busy;
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }
}

/**
 * 在途操作包装（R2-31）：同一时刻只跑一次，按钮禁用并标 aria-busy，结束恢复。
 * holder 是调用方自己的状态对象（如控制器私有的 ctx），key 是其中的忙标志字段。
 */
export async function runOnceWithBusy(holder, key, button, fn) {
  if (holder[key]) return undefined;
  holder[key] = true;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  try {
    return await fn();
  } finally {
    holder[key] = false;
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

export function canPickDirectory() {
  return typeof window !== 'undefined' && typeof window.icolinkDesktop?.pickDirectory === 'function';
}

// 原生目录对话框同一时刻只开一个（R2-37）：连点两个选择按钮时复用同一个在途选择。
let pickPending = null;

export function pickDirectory() {
  if (!canPickDirectory()) return Promise.resolve(null);
  if (pickPending) return pickPending;
  pickPending = (async () => {
    try {
      return await window.icolinkDesktop.pickDirectory();
    } finally {
      pickPending = null;
    }
  })();
  return pickPending;
}
