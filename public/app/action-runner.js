import { t } from '../i18n.js';

/**
 * 用户操作的统一失败出口（H2）。
 *
 * 空 catch 把「失败」变成「点了没反应」：下载、导出、保存、续跑出错时，
 * 用户既不知道发生了什么，也不知道该重试还是改配置。这里把两类分开：
 *
 * - 用户主动操作：必须给 toast，文案带「哪件事」与「为什么」；
 * - 后台轮询 / 启动恢复：不打断界面，但要在控制台留下可追的诊断。
 *
 * 不做重试：重试语义属于各接口自己（幂等键、预算、锁），包装器只负责
 * 「别静默」。权限、状态、持久化错误同样走这两条路，不得无声忽略。
 */
export function createActionRunner({ notify, errorText }) {
  return function runUiAction(fn, { label = '' } = {}) {
    return Promise.resolve()
      .then(fn)
      .catch((error) => {
        const reason = errorText(error);
        const message = label
          ? t('{label}失败：{reason}', { label: t(label), reason })
          : t('操作失败：{reason}', { reason });
        notify(message, 'error');
        // toast 只给用户一句话；原始错误留在控制台，排查时要的是堆栈。
        console.warn(`[icolink] ${label || '操作'}失败`, error);
      });
  };
}

/** 后台刷新失败：界面不打断，但别让它彻底消失。 */
export function noteBackgroundError(context, error) {
  console.warn(`[icolink] ${context}失败（后台刷新，不打断界面）`, error);
}
