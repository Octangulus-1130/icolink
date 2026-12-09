/**
 * 触发器视图刷新时，当前表单该怎么办（C01-1）。
 *
 * 视图每次打开都会 refresh()。旧实现在刷新末尾无条件
 * `select(currentId, { keepDirty: true })`，而 `select()` 不管 keepDirty
 * 都会把 dirty 置回 false、并用服务端数据重填全部字段——用户改了一半、
 * 切去会话看一眼再回来，草稿就没了，而且没有任何提示。
 *
 * 这里只做「决定」，不碰 DOM：刷新该保留草稿、该回填、还是该进入空表单，
 * 由调用方按返回值执行。规则：
 *
 * - 当前触发器还在、且有未保存改动 → 只更新列表与状态，不动表单；
 * - 当前触发器还在、没有改动 → 正常回填（保持原来的行为）；
 * - 当前触发器被删了、但有草稿 → 留成新建草稿，别静默清空；
 * - 新建草稿没保存 → 保留，不被列表第一条替换。
 */
export function decideRefresh({
  currentId = '', dirty = false, ids = [], firstId = '',
} = {}) {
  const list = Array.isArray(ids) ? ids : [];
  const exists = Boolean(currentId) && list.includes(currentId);

  if (exists) {
    return dirty
      ? { action: 'keep-current', id: currentId }
      : { action: 'select', id: currentId };
  }

  if (currentId) {
    // 正在编辑的那条已经不在列表里（被别的窗口删了）。
    if (dirty) return { action: 'orphan-draft' };
    return firstId ? { action: 'select', id: firstId } : { action: 'new-draft' };
  }

  if (dirty) return { action: 'keep-draft' };
  return firstId ? { action: 'select', id: firstId } : { action: 'new-draft' };
}

/**
 * 把「表单里有任何改动」收敛成一次回调（C01-1 的配套）。
 *
 * 旧实现逐个字段绑 `input`，下接一长串 id：新增的工作流下拉框不在名单里，
 * 改了它 `state.dirty` 仍然是 false，刷新时按「没有改动」回填——草稿被服务端
 * 数据覆盖，和当初要修的 bug 是同一个，只是换了字段。改成表单级委托后，
 * 复选框与下拉框的 `change` 也一并覆盖，新字段不必再记得登记。
 *
 * @param {EventTarget} form 表单元素（任何实现了 add/removeEventListener 的对象）
 * @param {() => void} onChange 有改动时调用
 * @returns {() => void} 解除绑定
 */
export function watchFormEdits(form, onChange = () => {}) {
  if (!form || typeof form.addEventListener !== 'function') return () => {};
  const handler = () => onChange();
  form.addEventListener('input', handler);
  form.addEventListener('change', handler);
  return () => {
    form.removeEventListener?.('input', handler);
    form.removeEventListener?.('change', handler);
  };
}
