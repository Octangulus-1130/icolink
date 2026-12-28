/**
 * 真实 Electron 桌面壳验收（不是 Chromium 模拟）。
 *
 * 覆盖三件只有真机才能证明的事：
 * 1. 窗口按钮：点一次最大化只发一次 IPC（修复前 applyDesktopChrome 绑两次，
 *    toggleMaximize 连发两次互相抵消，点「最大化」没反应）；
 * 2. 原生目录选择：preload → ipcMain → dialog.showOpenDialog 的整条链路，
 *    只允许选目录、取消不改表单、选中只填值；
 * 3. 关闭只收进托盘：窗口隐藏但进程/服务仍在（不触发 before-quit 取消运行），
 *    托盘图标与菜单能唤起同一窗口，托盘菜单「退出 icolink」才真正退出。
 *
 * 运行：node --test e2e/desktop.e2e.mjs
 * 原生弹窗本身用主进程替换 dialog.showOpenDialog 的桩返回结果，避免依赖手动点击。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function electronBinary() {
  try {
    const resolved = require('electron');
    return typeof resolved === 'string' && fs.existsSync(resolved) ? resolved : '';
  } catch {
    return '';
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = null;
    }
    await wait(120);
  }
  throw new Error(`等待超时：${last}`);
}

function readWindowState(app) {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return win
      ? {
          maximized: win.isMaximized(),
          minimized: win.isMinimized(),
          visible: win.isVisible(),
          destroyed: win.isDestroyed(),
          count: BrowserWindow.getAllWindows().length,
        }
      : null;
  });
}

/** 最大化 / 还原：Windows / Linux 点自绘按钮；macOS 由主进程窗口 API 触发。 */
async function toggleWindowMaximize(app, page, isMac) {
  if (!isMac) {
    await page.click('#win-max');
    return;
  }
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win?.isMaximized()) win.unmaximize();
    else win?.maximize();
  });
}

/** 关闭窗口：Windows / Linux 点自绘按钮；macOS 用主进程窗口 API（原生交通灯）。 */
async function closeWindow(app, page, isMac) {
  if (!isMac) {
    await page.click('#win-close');
    return;
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
}

test('Electron 真机：窗口控制只触发一次、原生目录选择走完整 IPC 链路', async (t) => {
  const binary = electronBinary();
  if (!binary) {
    t.skip('未安装 Electron（npm i -D electron）');
    return;
  }
  let electronLauncher = null;
  try {
    ({ _electron: electronLauncher } = await import('playwright-core'));
  } catch {
    t.skip('没有 playwright-core');
    return;
  }
  assert.ok(electronLauncher, 'playwright-core 应提供 _electron');

  // 受限会话里 Electron 子进程写不了 OS 临时目录/AppData；工作区内的 .tmp-test 是允许的。
  // （.tmp-test/ 已在 .gitignore 里。）
  const tmpRoot = path.join(ROOT, '.tmp-test');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const home = fs.mkdtempSync(path.join(tmpRoot, 'electron-home-'));
  t.after(() => {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // Windows 上文件可能还被子进程占着，留给系统临时目录清理。
    }
  });

  // 这个开发环境会设 ELECTRON_RUN_AS_NODE=1（Electron 进程会退化成纯 Node），
  // 真机启动前必须摘掉，否则窗口起不来。
  // 受限会话里真实 %APPDATA% 不可写（单实例锁/缓存报 0x5），把 Electron 的
  // userData 根也指向临时目录——只影响测试进程的启动环境，不改应用逻辑。
  const appData = path.join(home, 'appdata');
  const localAppData = path.join(home, 'localappdata');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  const env = {
    ...process.env,
    ICOLINK_HOME: home,
    CONDUCTOR_HOME: home,
    ICOLINK_E2E_HOME: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electronLauncher.launch({
    executablePath: binary,
    // 受限会话里 Chromium 沙箱初始化会以退出码 3 静默结束；这是测试启动参数，
    // 不改应用本身的任何安全配置。
    // 入口用 e2e/electron-harness.mjs：只在加载真实 desktop/main.js 之前绕过
    // 受限会话里创建不了的单实例锁文件；其余逻辑全是真的。
    args: [
      '--no-sandbox',
      `--user-data-dir=${path.join(home, 'userdata')}`,
      path.join(ROOT, 'e2e', 'electron-harness.mjs'),
    ],
    cwd: ROOT,
    env,
    timeout: 60_000,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await app.close().catch(() => {});
  });

  const page = await app.firstWindow({ timeout: 30_000 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.waitForSelector('#window:not([hidden])', { timeout: 30_000 });
  const isMac = process.platform === 'darwin';
  if (isMac) {
    // macOS 用原生交通灯：自绘按钮保持隐藏，由 CSS 的 is-mac 规则兜底。
    await page.waitForSelector('#win-controls[hidden]', { state: 'attached', timeout: 10_000 });
  } else {
    await page.waitForSelector('#win-controls:not([hidden])', { timeout: 10_000 });
  }
  assert.equal(
    await page.evaluate(() => typeof window.icolinkDesktop?.pickDirectory),
    'function',
    'preload 应暴露 pickDirectory',
  );
  assert.equal(
    await page.evaluate(() => window.icolinkDesktop?.platform),
    process.platform,
    'preload 应暴露只读平台标识（macOS 用它分流原生交通灯）',
  );
  assert.equal(
    await page.evaluate(() => document.body.classList.contains('is-mac')),
    process.platform === 'darwin',
    'is-mac 只在 macOS 上出现；Windows 保持原来自绘按钮',
  );

  const windowState = () => readWindowState(app);

  // 1) 最大化一次 → 真的最大化；再点一次 → 真的还原（旧缺陷会互相抵消）。
  await toggleWindowMaximize(app, page, isMac);
  await until(async () => (await windowState())?.maximized === true);
  assert.equal(await page.evaluate(() => document.body.classList.contains('is-maximized')), true);
  assert.equal(await page.getAttribute('#win-max', 'aria-label'), '还原');
  await toggleWindowMaximize(app, page, isMac);
  await until(async () => (await windowState())?.maximized === false);
  assert.equal(await page.getAttribute('#win-max', 'aria-label'), '最大化');

  // 2) 最小化一次 → 真的最小化；恢复窗口再继续。
  if (isMac) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.minimize());
  } else {
    await page.click('#win-min');
  }
  await until(async () => (await windowState())?.minimized === true);
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      win.restore();
      win.show();
      win.focus();
    }
  });
  await until(async () => (await windowState())?.minimized === false);

  // 3) 原生目录选择：主进程只换 dialog.showOpenDialog 的返回，其余走真实 IPC。
  await app.evaluate(({ dialog }) => {
    globalThis.__pickCalls = [];
    globalThis.__pickResult = { canceled: false, filePaths: ['D:/Work/ElectronPick'] };
    dialog.showOpenDialog = async (_win, options) => {
      globalThis.__pickCalls.push(options);
      return globalThis.__pickResult;
    };
  });

  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#ws-cwd-pick').isVisible(), true, '真机应显示原生选择按钮');
  await page.click('#ws-cwd-pick');
  await until(async () => (await page.inputValue('#ws-cwd')) === 'D:/Work/ElectronPick');

  // 取消：不改表单。
  await app.evaluate(() => {
    globalThis.__pickResult = { canceled: true, filePaths: [] };
  });
  await page.click('#ws-cwd-pick');
  await wait(400);
  assert.equal(await page.inputValue('#ws-cwd'), 'D:/Work/ElectronPick', '取消选择不应改动工作目录');

  // 再选一个新目录：只填进表单，点「保存」才真正切换并授权；不再显示说明小字。
  await app.evaluate(() => {
    globalThis.__pickResult = { canceled: false, filePaths: ['D:/Work/AllowedDir'] };
  });
  await page.click('#ws-cwd-pick');
  await until(async () => (await page.inputValue('#ws-cwd')) === 'D:/Work/AllowedDir');
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '', '不再显示保存后切换的说明小字');

  const calls = await app.evaluate(() => globalThis.__pickCalls);
  assert.equal(calls.length, 3, '每次点击应只调用一次主进程 dialog');
  for (const options of calls) {
    assert.deepEqual(options.properties, ['openDirectory', 'createDirectory'], '只允许选择目录');
    assert.ok(!options.properties.includes('openFile'), '不得允许选文件');
  }
  await page.keyboard.press('Escape');

  // 4) 关闭按钮：窗口收进托盘，而不是退出进程。
  const trayUi = await app.evaluate(() => ({
    hasTray: globalThis.__icolinkTest?.hasTray?.() === true,
    labels: globalThis.__icolinkTest?.menuLabels?.() || [],
    tooltip: globalThis.__icolinkTest?.trayTooltip?.() || '',
  }));
  assert.equal(trayUi.hasTray, true, '启动后应创建系统托盘图标');
  assert.deepEqual(trayUi.labels, ['打开主窗口', '退出 icolink']);
  assert.equal(trayUi.tooltip, 'icolink');

  await app.evaluate(({ app }) => {
    globalThis.__beforeQuitCount = 0;
    app.on('before-quit', () => {
      globalThis.__beforeQuitCount += 1;
    });
  });

  await closeWindow(app, page, isMac);
  await until(async () => {
    const state = await windowState();
    return state && state.destroyed === false && state.visible === false;
  });
  await wait(400);
  assert.equal(
    await app.evaluate(() => globalThis.__beforeQuitCount),
    0,
    '关窗不应触发退出收尾（正在执行的协作不能被取消）',
  );
  const serverStatus = await page.evaluate(async () => {
    // 启动时 readToken() 会把 #t=… 从地址栏抹掉，令牌留在 sessionStorage 里。
    const token = sessionStorage.getItem('icolink.token') || '';
    const res = await fetch('/api/state', { headers: { Authorization: `Bearer ${token}` } });
    return res.status;
  });
  assert.equal(serverStatus, 200, '收进托盘后本地服务应继续运行');
  assert.equal(await page.evaluate(() => document.readyState), 'complete');

  // 5) 从托盘重新唤起：单击托盘图标，同一个窗口重新显示。
  await app.evaluate(() => globalThis.__icolinkTest.clickTray());
  await until(async () => (await windowState())?.visible === true);
  const restored = await windowState();
  assert.equal(restored?.count, 1, '从托盘唤起应复用同一个窗口，不额外新建');
  assert.equal(await page.evaluate(() => document.readyState), 'complete');

  // 收在托盘里时再次双击桌面快捷方式（第二实例）：同样把窗口叫回来。
  await closeWindow(app, page, isMac);
  await until(async () => (await windowState())?.visible === false);
  await app.evaluate(({ app }) => app.emit('second-instance', {}, [], process.cwd()));
  await until(async () => (await windowState())?.visible === true);

  // 6) 真正退出只走托盘菜单「退出 icolink」。
  const closeEvent = app.waitForEvent('close', { timeout: 15_000 });
  // 菜单回调会同步 app.quit()；进程可能在 evaluate 回包前退出，忽略该竞态。
  await app.evaluate(() => globalThis.__icolinkTest.clickMenu('退出 icolink')).catch(() => {});
  await closeEvent;
  closed = true;
  assert.deepEqual(errors, [], '真机页面不应有未捕获异常');
});
