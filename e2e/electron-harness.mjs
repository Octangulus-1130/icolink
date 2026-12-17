/**
 * 真机验收用的 Electron 入口垫片（只给 e2e/desktop.e2e.mjs 用，不参与发布）。
 *
 * 三件只为受限会话/验收准备的事：
 * 1. 受限会话里 Chromium 的进程单实例锁文件创建被拒绝（0x5），
 *    app.requestSingleInstanceLock() 返回 false，真实应用会走 delegate 分支退出。
 *    在加载真正的 desktop/main.js 之前把取锁改成恒真。
 * 2. 入口不是 `.` 时 Electron 认不出应用名，userData 会落到 %APPDATA%\Electron；
 *    这里按测试给的目录显式设置 userData/sessionData，避免碰用户真实数据。
 * 3. 关窗改收进托盘后，验收需要模拟「点托盘图标」与「点托盘菜单退出」；
 *    托盘是原生对象没有枚举接口，这里只在原型上包一层记录创建出的托盘与
 *    传给 Menu.buildFromTemplate 的模板，不改变应用本身的行为。
 * 其余窗口、preload、本地服务、IPC 全部按原样启动，不改应用本身代码。
 */
import { app } from 'electron';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Menu, Tray } = require('electron');

const home = process.env.ICOLINK_E2E_HOME;
if (home) {
  const userData = path.join(home, 'userdata');
  const sessionData = path.join(home, 'session');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(sessionData, { recursive: true });
  app.setPath('userData', userData);
  app.setPath('sessionData', sessionData);
}
app.requestSingleInstanceLock = () => true;

const trays = [];
let trayTooltip = '';
let lastMenuTemplate = [];
const originalSetContextMenu = Tray.prototype.setContextMenu;
Tray.prototype.setContextMenu = function patchedSetContextMenu(menu) {
  trays.push(this);
  return originalSetContextMenu.call(this, menu);
};
const originalSetToolTip = Tray.prototype.setToolTip;
Tray.prototype.setToolTip = function patchedSetToolTip(text) {
  trayTooltip = String(text || '');
  return originalSetToolTip.call(this, text);
};
const originalBuildFromTemplate = Menu.buildFromTemplate;
Menu.buildFromTemplate = function patchedBuildFromTemplate(template) {
  lastMenuTemplate = template;
  return originalBuildFromTemplate.call(this, template);
};
globalThis.__icolinkTest = {
  hasTray: () => trays.length > 0,
  trayTooltip: () => trayTooltip,
  menuLabels: () =>
    (Array.isArray(lastMenuTemplate) ? lastMenuTemplate : [])
      .filter((item) => item && typeof item.label === 'string')
      .map((item) => item.label),
  clickTray: () => {
    for (const tray of trays) tray.emit('click');
  },
  clickMenu: (label) => {
    const item = (Array.isArray(lastMenuTemplate) ? lastMenuTemplate : []).find(
      (entry) => entry && entry.label === label && typeof entry.click === 'function',
    );
    if (item) item.click();
  },
};

await import('../desktop/main.js');
