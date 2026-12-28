/* icolink · 工作流视图的开关与首次加载
   打开 / 离开 / 挂起，以及 `/api/state` 与模板列表的首次读取。
   节点与选择状态仍由编辑器实例持有，这里只调传入的动作。 */

const WORKFLOW_KEY = 'icolink.workflow';

export function createLifecycle(ctx) {
  const {
    dom,
    state,
    request,
    notify,
    errorText,
    cancelPointerGestures,
    stopPolling,
    onClose,
    resumePolling,
  } = ctx;
  const { selectTemplate, newDraft, renderAddButtons, renderTemplateList } = ctx;

  async function open(options = {}) {
    if (!dom.view) return;
    const silent = options && options.silent === true;
    // 已经加载过就别重来：再走一遍 loadTemplates → selectTemplate 会把
    // 画布上未保存的改动悄悄换掉。切走再切回来应该还是原来那张图。
    if (state.ready && state.current) {
      // 离开视图时 suspend 停了轮询，运行本身仍在继续：回来要接着看（R2-05）。
      resumePolling?.();
      if (!silent) dom.canvas?.focus();
      return;
    }
    try {
      if (!state.ready) await loadContext();
      await loadTemplates();
      const remembered = (() => {
        try {
          return window.localStorage.getItem(WORKFLOW_KEY) || '';
        } catch {
          return '';
        }
      })();
      const pick =
        state.current?.id ||
        state.templates.find((item) => item.id === remembered)?.id ||
        state.templates[0]?.id ||
        '';
      if (pick) await selectTemplate(pick, { silent: true });
      else newDraft({ silent: true });
      if (!silent) dom.canvas?.focus();
    } catch (error) {
      notify(errorText(error), 'error');
    }
  }

  /**
   * 离开工作流：清理放到 suspend()，未保存的确认统一由外层 setView 做。
   * 这里只表达「想离开」——过去先 suspend 再去问未保存，用户点取消后轮询
   * 已经停了，界面冻结在离开那一刻（R2-05）。
   */
  function close() {
    if (!onClose) {
      suspend();
      return true;
    }
    onClose();
    return true;
  }

  /** 真正离开视图时收掉手势与轮询；用户取消切换时不能调用。 */
  function suspend() {
    // 监听器留在 window 上，下一次打开会拿旧节点继续拖。
    cancelPointerGestures('view-close');
    stopPolling();
    state.connecting = null;
  }

  async function loadContext() {
    const data = await request('/api/state');
    state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
    // 预演要说清「本机到底能不能隔离」：只读沙箱能力，不在这里改设置。
    state.sandbox = data.sandbox || null;
    state.settings = data.settings || {};
    state.projects = Array.isArray(data.projects) ? data.projects : [];
    state.cwd = data.defaults?.cwd || '';
    state.maxConcurrent = Number(data.settings?.maxConcurrent) || 6;
    state.ready = true;
    renderAddButtons();
  }

  async function loadTemplates() {
    const data = await request('/api/workflows');
    state.templates = Array.isArray(data.workflows) ? data.workflows : [];
    renderTemplateList();
  }

  async function ensureContext() {
    if (!state.ready) await loadContext();
    await loadTemplates();
  }

  return { open, close, suspend, loadTemplates, ensureContext };
}
