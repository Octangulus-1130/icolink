/**
 * 应用菜单模板。
 *
 * Windows / Linux 的约定一直是不显示菜单栏（生产环境 `Menu.setApplicationMenu(null)`），
 * 快捷键由渲染进程的 keydown 处理。macOS 不能这么做：菜单栏属于应用本身，
 * 把它清空会连 Cmd+Q / Cmd+W / Cmd+C / Cmd+V / Cmd+Z 这些系统级快捷键一起
 * 丢掉，用户只能去托盘里找退出。所以 macOS 单独给一份原生菜单，全部走
 * Electron 的 role（由系统负责按键与本地化行为），不直接依赖 renderer。
 *
 * 不 import electron：模板只是普通数据，方便单测核对必需的角色都在。
 */

export const MAC_APP_NAME = 'iColink';

/** 原生菜单跟随系统语言（应用内语言切换只在渲染进程，影响不到主进程菜单）。 */
// L14：目前显式区分 zh / en；其它系统语言统一回落中文（产品中文默认），不误判成英文。
const MENU_LABELS = {
  zh: {
    about: `关于 ${MAC_APP_NAME}`,
    services: '服务',
    hide: `隐藏 ${MAC_APP_NAME}`,
    hideOthers: '隐藏其他',
    unhide: '全部显示',
    quit: `退出 ${MAC_APP_NAME}`,
    edit: '编辑',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '复制',
    paste: '粘贴',
    pasteAndMatchStyle: '粘贴并匹配样式',
    delete: '删除',
    selectAll: '全选',
    window: '窗口',
    showWindow: '打开主窗口',
    minimize: '最小化',
    zoom: '缩放',
    toggleFullScreen: '切换全屏幕',
    close: '关闭窗口',
    front: '前置全部窗口',
    zoomIn: '放大',
    zoomOut: '缩小',
    resetZoom: '实际大小',
    view: '视图',
    reload: '重新加载',
    devTools: '开发者工具',
  },
  en: {
    about: `About ${MAC_APP_NAME}`,
    services: 'Services',
    hide: `Hide ${MAC_APP_NAME}`,
    hideOthers: 'Hide Others',
    unhide: 'Show All',
    quit: `Quit ${MAC_APP_NAME}`,
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    pasteAndMatchStyle: 'Paste and Match Style',
    delete: 'Delete',
    selectAll: 'Select All',
    window: 'Window',
    showWindow: 'Show Main Window',
    minimize: 'Minimize',
    zoom: 'Zoom',
    toggleFullScreen: 'Toggle Full Screen',
    close: 'Close Window',
    front: 'Bring All to Front',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    resetZoom: 'Actual Size',
    view: 'View',
    reload: 'Reload',
    devTools: 'Toggle Developer Tools',
  },
};

export function menuLabels(locale = 'zh') {
  return /^en/i.test(String(locale || '')) ? MENU_LABELS.en : MENU_LABELS.zh;
}

export function macMenuTemplate({ isDev = false, showMainWindow = () => {}, locale = 'zh' } = {}) {
  const text = menuLabels(locale);
  const template = [
    {
      label: MAC_APP_NAME,
      submenu: [
        { role: 'about', label: text.about },
        { type: 'separator' },
        { role: 'services', label: text.services, submenu: [] },
        { type: 'separator' },
        { role: 'hide', label: text.hide },
        { role: 'hideOthers', label: text.hideOthers },
        { role: 'unhide', label: text.unhide },
        { type: 'separator' },
        { role: 'quit', label: text.quit },
      ],
    },
    {
      label: text.edit,
      submenu: [
        { role: 'undo', label: text.undo },
        { role: 'redo', label: text.redo },
        { type: 'separator' },
        { role: 'cut', label: text.cut },
        { role: 'copy', label: text.copy },
        { role: 'paste', label: text.paste },
        { role: 'pasteAndMatchStyle', label: text.pasteAndMatchStyle },
        { role: 'delete', label: text.delete },
        { role: 'selectAll', label: text.selectAll },
      ],
    },
    {
      label: text.window,
      submenu: [
        { label: text.showWindow, click: () => showMainWindow() },
        { type: 'separator' },
        { role: 'minimize', label: text.minimize },
        { role: 'zoom', label: text.zoom },
        { role: 'togglefullscreen', label: text.toggleFullScreen },
        { type: 'separator' },
        { role: 'zoomIn', label: text.zoomIn },
        { role: 'zoomOut', label: text.zoomOut },
        { role: 'resetZoom', label: text.resetZoom },
        { type: 'separator' },
        { role: 'close', label: text.close },
        { role: 'front', label: text.front },
      ],
    },
  ];
  if (isDev) {
    template.splice(2, 0, {
      label: text.view,
      submenu: [
        { role: 'reload', label: text.reload },
        { role: 'toggleDevTools', label: text.devTools },
      ],
    });
  }
  return template;
}

/**
 * 各平台的生产菜单模板：macOS 给原生菜单；其余平台返回 null（沿用旧行为：
 * 生产环境清空菜单栏，开发模式保留 Electron 默认菜单）。
 */
export function applicationMenuTemplate(platform = process.platform, options = {}) {
  if (platform === 'darwin') return macMenuTemplate(options);
  return null;
}

/**
 * 右键菜单模板：只暴露 Electron 的系统 role（由系统本地化与执行），不接受
 * 页面传入的任何自定义动作。输入框里给完整编辑菜单，纯文本选区只给复制，
 * 没有选区与可编辑性时返回 null（不弹空气菜单）。
 */
export function contextMenuTemplate({ isEditable = false, selectionText = '' } = {}) {
  if (isEditable) {
    return [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { type: 'separator' },
      { role: 'selectAll' },
    ];
  }
  if (typeof selectionText === 'string' && selectionText.trim()) return [{ role: 'copy' }];
  return null;
}
