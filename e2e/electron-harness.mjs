/**
 * 真机验收用的 Electron 入口垫片（只给 e2e/desktop.e2e.mjs 用，不参与发布）。
 *
 * 两件只为受限会话准备的事：
 * 1. 受限会话里 Chromium 的进程单实例锁文件创建被拒绝（0x5），
 *    app.requestSingleInstanceLock() 返回 false，真实应用会走 delegate 分支退出。
 *    在加载真正的 desktop/main.js 之前把取锁改成恒真。
 * 2. 入口不是 `.` 时 Electron 认不出应用名，userData 会落到 %APPDATA%\Electron；
 *    这里按测试给的目录显式设置 userData/sessionData，避免碰用户真实数据。
 * 其余窗口、preload、本地服务、IPC 全部按原样启动，不改应用本身代码。
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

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
await import('../desktop/main.js');
