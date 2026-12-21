/**
 * 系统托盘与「关闭窗口只收进托盘」的桌面壳逻辑。
 *
 * Electron 的 Tray / Menu 由 main.js 注入，不在这里 import electron：
 * 既能保持职责单一，也方便测试进程用假实现直接验证菜单与点击行为。
 */

export const TRAY_TOOLTIP = 'icolink';
export const TRAY_MENU_SHOW = '打开主窗口';
export const TRAY_MENU_QUIT = '退出 icolink';

/** 托盘右键菜单：打开主窗口 / 退出 icolink。 */
export function trayMenuTemplate(onShow, onQuit) {
  return [
    { label: TRAY_MENU_SHOW, click: () => onShow() },
    { type: 'separator' },
    { label: TRAY_MENU_QUIT, click: () => onQuit() },
  ];
}

/**
 * 建一个托盘图标。
 *
 * 创建失败时返回 null 而不抛错：没有托盘也不能挡住应用启动；
 * 此时主进程会让关闭窗口恢复为原来的退出行为，避免窗口藏起来后没有入口。
 */
export function createAppTray({
  Tray,
  Menu,
  nativeImage = null,
  icon,
  template = false,
  onShow,
  onQuit,
  log = console,
}) {
  let tray;
  let trayIcon = icon;
  if (template && nativeImage && typeof nativeImage.createFromPath === 'function') {
    try {
      // Electron 45 的模板图标志属于 NativeImage（不是 Tray）：先用 nativeImage
      // 读入 16×16 基础图与同名 @2x 图，setTemplateImage(true) 后把 NativeImage
      // 传给 new Tray，菜单栏才会按深浅色自动反色并按 16pt 显示。
      const image = nativeImage.createFromPath(icon);
      if (image && (typeof image.isEmpty !== 'function' || !image.isEmpty())) {
        if (typeof image.setTemplateImage === 'function') image.setTemplateImage(true);
        trayIcon = image;
      }
    } catch {
      /* 读图失败退回文件路径，交给 Tray 自己处理 */
    }
  }
  try {
    tray = new Tray(trayIcon);
  } catch (error) {
    log?.warn?.('[icolink] 托盘图标创建失败，关闭窗口将按原行为退出：', error?.message || error);
    return null;
  }
  try {
    tray.setToolTip(TRAY_TOOLTIP);
  } catch {
    /* 提示文案失败不影响托盘可用 */
  }
  try {
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(onShow, onQuit)));
  } catch {
    /* 菜单失败仍可左键唤起窗口 */
  }
  try {
    tray.on('click', () => onShow());
    tray.on('double-click', () => onShow());
  } catch {
    /* 个别平台不支持双击 */
  }
  return {
    tray,
    destroy() {
      try {
        tray.destroy();
      } catch {
        /* 已随进程退出 */
      }
    },
  };
}
