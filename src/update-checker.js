/**
 * 应用内自动更新检查（P1-4 本地可完成部分）。
 *
 * - 启动后延迟一次、之后每日一次静默检查 GitHub Releases；
 * - 可关闭（读取设置的 autoCheckUpdates）；失败静默（不抛、不刷错误提示），仍安排下一次；
 * - 只记录「有更新」状态供界面显示徽标/提示，绝不自动下载或安装；
 * - 所有依赖（检查函数、时钟、定时器）可注入，测试不触网。
 */

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_STARTUP_DELAY_MS = 15_000;

function safeLatest(latest) {
  if (!latest || typeof latest !== 'object') return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  return {
    version: text(latest.version, 40),
    tag: text(latest.tag, 60),
    name: text(latest.name, 120),
    url: text(latest.url, 300),
    prerelease: latest.prerelease === true,
  };
}

export function createUpdateChecker({
  currentVersion = '',
  check = null,
  enabled = () => true,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  startupDelayMs = UPDATE_STARTUP_DELAY_MS,
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
  onResult = null,
} = {}) {
  let timer = null;
  let running = false;
  let stopped = false;
  let generation = 0;
  const state = {
    enabled: enabled() !== false,
    checking: false,
    hasUpdate: false,
    current: String(currentVersion || ''),
    latest: null,
    checkedAt: '',
    nextCheckAt: '',
    error: '',
    autoInstall: false,
  };

  const isEnabled = () => {
    try {
      return enabled() !== false;
    } catch {
      return false;
    }
  };

  const clear = () => {
    generation += 1;
    if (timer != null) {
      try {
        clearTimer(timer);
      } catch {
        /* 已触发 */
      }
    }
    timer = null;
    state.nextCheckAt = '';
  };

  const schedule = (delay) => {
    if (stopped || !isEnabled()) {
      state.enabled = false;
      state.nextCheckAt = '';
      return;
    }
    clear();
    const myGeneration = generation;
    state.enabled = true;
    state.nextCheckAt = new Date(now() + Math.max(0, Number(delay) || 0)).toISOString();
    const handle = setTimer(
      () => {
        if (myGeneration !== generation || stopped) return null;
        return run();
      },
      Math.max(0, Number(delay) || 0),
    );
    if (handle && typeof handle.unref === 'function') handle.unref();
    timer = handle ?? null;
  };

  const run = async () => {
    if (stopped || running) return state;
    if (!isEnabled()) {
      state.enabled = false;
      clear();
      return state;
    }
    running = true;
    state.checking = true;
    timer = null;
    state.nextCheckAt = '';
    try {
      const fn = typeof check === 'function' ? check : null;
      const result = fn ? await fn(currentVersion) : null;
      state.enabled = true;
      state.hasUpdate = result?.hasUpdate === true;
      state.latest = state.hasUpdate ? safeLatest(result?.latest) : safeLatest(result?.latest);
      state.current = String(result?.current || currentVersion || '');
      state.checkedAt = new Date(now()).toISOString();
      state.error = '';
    } catch {
      // 静默失败：不弹错误、不打印堆栈；保留上次成功状态之外的「无可用更新」结论。
      state.hasUpdate = false;
      state.latest = null;
      state.checkedAt = new Date(now()).toISOString();
      state.error = '';
    } finally {
      running = false;
      state.checking = false;
      state.enabled = isEnabled();
    }
    try {
      onResult?.(status());
    } catch {
      /* 回调失败不影响调度 */
    }
    if (!stopped) schedule(intervalMs);
    return state;
  };

  const status = () => ({
    ...state,
    latest: state.latest ? { ...state.latest } : null,
    autoInstall: false,
    intervalMs,
  });

  const start = () => {
    stopped = false;
    state.enabled = isEnabled();
    if (!state.enabled) {
      clear();
      return;
    }
    if (!timer && !running) schedule(startupDelayMs);
  };

  const stop = () => {
    stopped = true;
    clear();
    state.checking = false;
  };

  const sync = () => {
    state.enabled = isEnabled();
    if (!state.enabled) {
      clear();
      return;
    }
    if (!stopped && !timer && !running) schedule(startupDelayMs);
  };

  const refresh = async () => {
    stopped = false;
    if (!isEnabled()) {
      state.enabled = false;
      clear();
      return state;
    }
    clear();
    return run();
  };

  return { start, stop, sync, refresh, status };
}
