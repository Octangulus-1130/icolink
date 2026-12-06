/* 主题预置。
   放在 <head> 里同步执行，在样式表生效之前就把 data-theme 写到 <html> 上，
   免得深色用户先看到一帧浅色的启动画面。存储键与 app.js 的 THEME_KEY 一致：
   localStorage['icolink.theme'] = 'system' | 'light' | 'dark'。
   这里只做「首帧」这一件事，之后的切换由 app.js 的 applyTheme() 负责。 */
(function initTheme() {
  var mode = null;
  try {
    mode = window.localStorage.getItem('icolink.theme');
  } catch (err) {
    // 隐私模式下 localStorage 不可读，按跟随系统处理
  }

  var root = document.documentElement;
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
  } else {
    root.removeAttribute('data-theme');
  }
})();
