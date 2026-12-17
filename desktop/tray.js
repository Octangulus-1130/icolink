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
  icon,
  onShow,
  onQuit,
  platform = process.platform,
  log = console,
}) {
  let tray;
  try {
    tray = new Tray(icon);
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
  let notified = false;
  return {
    tray,
    /** 第一次收进托盘时用系统气泡说明「任务还在跑、点托盘回来」。 */
    notifyHidden() {
      if (notified || platform !== 'win32') return;
      notified = true;
      try {
        tray.displayBalloon({
          title: 'icolink 仍在运行',
          content:
            '正在执行的任务会继续，不会中断。点击托盘图标可重新打开窗口；退出请右键托盘图标选「退出 icolink」。',
          iconType: 'info',
        });
      } catch {
        /* 通知失败不影响隐藏 */
      }
    },
    destroy() {
      try {
        tray.destroy();
      } catch {
        /* 已随进程退出 */
      }
    },
  };
}
