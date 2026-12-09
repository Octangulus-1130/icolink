/**
 * 指针手势的生命周期（C01-3）。
 *
 * 画布上有三种拖动：移动节点、平移画布、从端口拖线。它们都需要在「结束」
 * 时复位状态并摘掉 window 上的临时监听。只监听 pointerup 是不够的：
 *
 * - 触控被系统手势接管、窗口失焦、设备断开时，浏览器发的是 pointercancel；
 * - 元素在拖动途中被移除（重新渲染、切视图）会丢 lostpointercapture；
 * - 用户按 Escape 时应当放弃这次拖动，而不是等 pointerup。
 *
 * 把结束路径统一到这里：任何一种结束都只回调一次，并保证监听器被摘掉。
 * 返回的句柄可以显式 cancel（视图关闭时由调用方统一收）。
 */

const active = new Set();

/**
 * @param {object} options
 * @param {EventTarget} options.moveTarget 接收 pointermove/up/cancel 的目标（通常是 window）
 * @param {EventTarget} [options.keyTarget] 接收 keydown 的目标，默认同 moveTarget
 * @param {EventTarget|null} [options.captureTarget] 用于判定 lostpointercapture 归属的元素
 * @param {(event: Event) => void} [options.onMove]
 * @param {(event: Event) => void} [options.onEnd]
 * @param {(reason: string, event?: Event) => void} [options.onCancel]
 */
export function beginPointerGesture({
  moveTarget,
  keyTarget = moveTarget,
  captureTarget = null,
  onMove = () => {},
  onEnd = () => {},
  onCancel = () => {},
} = {}) {
  if (!moveTarget || typeof moveTarget.addEventListener !== 'function') {
    throw new TypeError('beginPointerGesture 需要一个可监听的事件目标');
  }

  let finished = false;

  const handleMove = (event) => {
    if (!finished) onMove(event);
  };
  const handleUp = (event) => finish('up', event);
  const handleCancel = (event) => finish('pointercancel', event);
  const handleLost = (event) => {
    // 没有 captureTarget 时接受任何 lostpointercapture；有的话只认自己的。
    if (captureTarget && event?.target !== captureTarget) return;
    finish('lostpointercapture', event);
  };
  const handleKey = (event) => {
    if (event?.key === 'Escape') finish('escape', event);
  };

  function finish(reason, event) {
    if (finished) return;
    finished = true;
    moveTarget.removeEventListener('pointermove', handleMove);
    moveTarget.removeEventListener('pointerup', handleUp);
    moveTarget.removeEventListener('pointercancel', handleCancel);
    moveTarget.removeEventListener('lostpointercapture', handleLost);
    keyTarget?.removeEventListener?.('keydown', handleKey);
    active.delete(handle);
    if (reason === 'up') onEnd(event);
    else onCancel(reason, event);
  }

  moveTarget.addEventListener('pointermove', handleMove);
  moveTarget.addEventListener('pointerup', handleUp);
  moveTarget.addEventListener('pointercancel', handleCancel);
  moveTarget.addEventListener('lostpointercapture', handleLost);
  keyTarget?.addEventListener?.('keydown', handleKey);

  const handle = {
    cancel(reason = 'manual') {
      finish(reason);
    },
    get active() {
      return !finished;
    },
  };
  active.add(handle);
  return handle;
}

/**
 * 收掉所有活跃手势。视图关闭、切换模板这类「整块状态要作废」的时机调用，
 * 避免 window 上残留监听器在下一张画布上继续改旧数据。
 *
 * @returns {number} 收掉后仍活跃的手势数（正常应为 0）
 */
export function cancelPointerGestures(reason = 'manual') {
  for (const handle of [...active]) handle.cancel(reason);
  return active.size;
}

/** 当前活跃手势数，供测试与调试使用。 */
export function activeGestureCount() {
  return active.size;
}
