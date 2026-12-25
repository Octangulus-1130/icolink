/**
 * icolink 桌面应用的主进程。
 *
 * 界面是 `public/` 下的那套 HTML/CSS/JS，由本进程起的服务提供。
 * 主进程里起一个只监听 127.0.0.1 临时端口的服务，窗口直接加载它；
 * 关闭主窗口只是收进系统托盘，进程、服务与正在执行的协作都继续运行，
 * 从托盘图标或托盘菜单可以重新唤起窗口；只有托盘菜单「退出 icolink」
 * 才真正退出并释放临时端口，没有对外的固定端口。
 */
import { createRequire } from 'node:module';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeMode } from './mode.js';
import { cancelActiveRuns } from './quit.js';
import { createAppTray } from './tray.js';
import { assertShortcutName, parseShortcutArgs, writeShortcut } from './shortcut.js';
import { browserWindowChrome, windowTitle } from './window-chrome.js';
import { applicationMenuTemplate, contextMenuTemplate } from './menu.js';

// electron 是注入式 CommonJS 模块：ESM 的 import 会解析到 npm 包里那个
// 「返回可执行文件路径」的字符串，只有 require 才拿得到真正的 API。
const require = createRequire(import.meta.url);
const electron = require('electron');

// 在纯 Node 下 require('electron') 只会返回可执行文件路径。这通常意味着
// 环境里带着 ELECTRON_RUN_AS_NODE，或者是用 node 而不是 electron 启动的。
if (typeof electron === 'string') {
  console.error('icolink 需要以桌面应用方式启动：npm start / icolink app / 桌面快捷方式。');
  console.error('当前进程是纯 Node，拿不到窗口能力。');
  process.exit(1);
}

const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, nativeTheme, screen, session, shell } =
  electron;

const IS_MAC = process.platform === 'darwin';

// 打包后的 macOS 应用名是 iColink（CFBundleName），Electron 默认会把 userData
// 放到 ~/Library/Application Support/iColink；开发模式（package.json name=icolink）
// 与旧版本一直在 .../icolink。固定回同一个目录，升级或开发切换不会丢窗口状态、
// 单实例锁与本地存储。
if (IS_MAC) {
  try {
    const appData = app.getPath('appData');
    // 只纠正「按新应用名生成」的那个默认目录；测试或调用方显式设过别的
    // userData 路径（如 e2e 的临时目录）时不动它。目标目录若已存在且是符号链接
    // 或不是目录（同用户可在 Application Support 下预置链接），放弃重定向。
    if (path.resolve(app.getPath('userData')) === path.resolve(appData, 'iColink')) {
      const target = path.join(appData, 'icolink');
      let safe = false;
      try {
        const info = lstatSync(target);
        safe = !info.isSymbolicLink() && info.isDirectory();
      } catch (error) {
        safe = error?.code === 'ENOENT';
      }
      if (safe) app.setPath('userData', target);
    }
  } catch {
    /* 路径不可写时交给 Electron 默认值 */
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICON = path.join(ROOT, 'public', 'icolink.ico');
// macOS 的窗口 / Dock 图标用 512px PNG；打包后的 .app 图标来自 Info.plist 指向的 icns。
const MAC_ICON = path.join(ROOT, 'public', 'icolink-512.png');
const WINDOW_ICON = IS_MAC && existsSync(MAC_ICON) ? MAC_ICON : ICON;
// 托盘图标：Windows 直接用随包的 ico；macOS 优先用模板图（菜单栏自动反色），
// 其他平台的 Tray 读不了 ico，用同源 PNG。
const TRAY_ICON = (() => {
  if (IS_MAC) {
    const template = path.join(ROOT, 'public', 'icolink-trayTemplate.png');
    if (existsSync(template)) return template;
  }
  if (process.platform === 'win32') return ICON;
  const png = path.join(ROOT, 'public', 'icolink-tray.png');
  return existsSync(png) ? png : ICON;
})();
const TRAY_TEMPLATE = IS_MAC && TRAY_ICON.endsWith('icolink-trayTemplate.png');
// Linux 的托盘图标依赖桌面环境（部分 GNOME 默认不显示 StatusNotifier），
// 又无法在运行时探测它是否可见：为了不把窗口藏到用户找不到的地方，Linux 上
// 保留旧的关窗退出行为，只有 Windows / macOS 这两个托盘有系统级保证的平台
// 才把关闭解释为「收进托盘」。
const TRAY_HIDES_ON_CLOSE = process.platform === 'win32' || process.platform === 'darwin';
const IS_DEV = process.argv.includes('--dev');

/* 窗口状态文件的路径要等 util.js 加载后才知道，而 util.js 在模块加载时会做
   一次「老数据目录整份复制」——那条副作用不该发生在「只写快捷方式」的路上，
   所以核心模块全部在 boot() 里动态 import，这个变量也随之延后填。 */
let STATE_FILE = '';

const MIN_WIDTH = 960;
const MIN_HEIGHT = 620;
const DEFAULT_SIZE = { width: 1380, height: 900 };

/** 标题栏配色跟随系统外观，避免深色界面顶部横一条浅色。 */
const CHROME = {
  dark: { color: '#161619', symbolColor: '#A1A1A6' },
  light: { color: '#F5F5F7', symbolColor: '#6E6E73' },
};

let mainWindow = null;
let core = null;
let instance = null;
let tray = null;
// 是否真的准备退出：只有托盘菜单「退出 icolink」或系统触发的退出才置位；
// 点窗口关闭 / Alt+F4 只把窗口收进托盘。
let isQuitting = false;
let quitting = false;
let stateTimer = null;

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(Math.max(Math.round(number), min), max);
}

/**
 * 上次的窗口位置与大小。换过显示器之后旧坐标可能落在画面外，
 * 所以位置只有在与某块屏幕有足够交集时才恢复。
 */
function readWindowState() {
  let saved = {};
  if (!STATE_FILE) return { ...DEFAULT_SIZE, maximized: false };
  try {
    saved = JSON.parse(readFileSync(STATE_FILE, 'utf8')) || {};
  } catch {
    saved = {};
  }
  const width = clamp(saved.width, MIN_WIDTH, 4200) ?? DEFAULT_SIZE.width;
  const height = clamp(saved.height, MIN_HEIGHT, 3200) ?? DEFAULT_SIZE.height;
  const state = { width, height, maximized: saved.maximized === true };

  const x = Number(saved.x);
  const y = Number(saved.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    const visible = screen.getAllDisplays().some((display) => {
      const area = display.workArea;
      const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
      const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
      return overlapX >= 120 && overlapY >= 80;
    });
    if (visible) Object.assign(state, { x: Math.round(x), y: Math.round(y) });
  }
  return state;
}

function writeWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || !STATE_FILE) return;
  const bounds =
    mainWindow.isMaximized() || mainWindow.isFullScreen()
      ? mainWindow.getNormalBounds()
      : mainWindow.getBounds();
  const payload = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized: mainWindow.isMaximized(),
  };
  try {
    // 数据目录里放的是配置、密钥与黑板，先以 0700 建出来；
    // config.json 与黑板文件各自再收紧到 0600。
    mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(STATE_FILE, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* 记不住窗口位置不影响使用 */
  }
}

function scheduleWindowState() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(writeWindowState, 400);
}

function applyChrome(win) {
  if (!win || win.isDestroyed()) return;
  const scheme = nativeTheme.shouldUseDarkColors ? CHROME.dark : CHROME.light;
  win.setBackgroundColor(scheme.color);
}

/** 从托盘 / 再次启动 / macOS 激活：把窗口重新显示出来并置前。 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!instance) return;
    mainWindow = createWindow();
    applyChrome(mainWindow);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!IS_MAC) {
    try {
      mainWindow.setSkipTaskbar(false);
    } catch {
      /* 个别平台不支持 */
    }
  }
  mainWindow.show();
  mainWindow.focus();
}

/** 关闭按钮 / Alt+F4 / Cmd+W：只隐藏窗口，不结束进程，运行中的协作不受影响。 */
function hideToTray(win) {
  if (!win || win.isDestroyed()) return;
  if (!IS_MAC) {
    try {
      win.setSkipTaskbar(true);
    } catch {
      /* 个别平台不支持 */
    }
  }
  win.hide();
}

/** 托盘菜单「退出 icolink」：这才是真正的退出，走 before-quit 的收尾。 */
function quitFromTray() {
  isQuitting = true;
  app.quit();
}

function createWindow() {
  const saved = readWindowState();
  const win = new BrowserWindow({
    ...saved,
    ...browserWindowChrome(process.platform),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: windowTitle(process.platform),
    icon: WINDOW_ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? CHROME.dark.color : CHROME.light.color,
    webPreferences: {
      preload: path.join(ROOT, 'desktop', 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      devTools: IS_DEV,
      // 窗口收进托盘后仍要保持流式输出与定时轮询，恢复窗口时界面不过期。
      backgroundThrottling: false,
    },
  });

  win.once('ready-to-show', () => {
    if (saved.maximized) win.maximize();
    win.show();
    win.focus();
  });

  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    win.on(event, () => {
      if (win.isDestroyed()) return;
      win.webContents.send('icolink:maximized', win.isMaximized());
      // macOS 的原生全屏（绿色交通灯 / 菜单）会隐藏交通灯；界面据此收回
      // 为它们预留的顶部左侧留白。
      win.webContents.send('icolink:full-screen', win.isFullScreen());
      scheduleWindowState();
    });
  }
  win.on('resize', scheduleWindowState);
  win.on('move', scheduleWindowState);
  win.on('close', (event) => {
    writeWindowState();
    if (isQuitting) return;
    // 没有托盘（或平台托盘不可靠）时退回旧行为（关窗即退出）：否则用户
    // 既看不到托盘也没有任何退出入口，只能去任务管理器杀进程。
    if (!tray || !TRAY_HIDES_ON_CLOSE) return;
    // 关闭主窗口只收进托盘：主进程、本地服务和正在执行的协作都继续跑，
    // 任务不会被打断；托盘图标或再次启动可唤醒同一窗口。
    event.preventDefault();
    hideToTray(win);
  });
  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(instance.url);

  return win;
}

/**
 * 应用菜单按平台分流：
 * - macOS：始终挂原生菜单（应用 / 编辑 / 窗口），否则 Cmd+Q/W/C/V/Z 这些
 *   系统快捷键会随 `Menu.setApplicationMenu(null)` 一起消失；
 * - Windows / Linux：保持旧行为——生产不显示菜单栏，开发模式保留默认菜单。
 */
function applyAppMenu() {
  const template = applicationMenuTemplate(process.platform, {
    isDev: IS_DEV,
    showMainWindow,
    locale: app.getLocale(),
  });
  if (template) {
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    return;
  }
  if (!IS_DEV) Menu.setApplicationMenu(null);
}

function hardenSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
}

function hardenContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 只拦「跳到别的地址」：`location.reload()` 也是同 URL 的导航，
  // 一刀切 preventDefault 会把切换语言后的重载一起杀掉，界面就永远停在旧语言。
  contents.on('will-navigate', (event, url) => {
    if (url !== contents.getURL()) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // 右键菜单：Electron 默认没有编辑右键菜单，macOS 用户常靠它复制/粘贴。
  // 只挂系统 role，不接受页面自定义动作；没有可用项时完全不弹。
  contents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params || {});
    if (!template) return;
    try {
      Menu.buildFromTemplate(template).popup({
        window: BrowserWindow.fromWebContents(contents) || undefined,
      });
    } catch {
      /* 菜单弹不出来不影响页面 */
    }
  });
}

function registerIpc() {
  const fromSender = (event) => BrowserWindow.fromWebContents(event.sender);

  ipcMain.on('icolink:minimize', (event) => {
    fromSender(event)?.minimize();
  });
  ipcMain.on('icolink:toggle-maximize', (event) => {
    const win = fromSender(event);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('icolink:close', (event) => {
    fromSender(event)?.close();
  });
  ipcMain.on('icolink:renderer-ready', (event) => {
    const win = fromSender(event);
    if (!win) return;
    win.webContents.send('icolink:maximized', win.isMaximized());
    win.webContents.send('icolink:full-screen', win.isFullScreen());
  });
  // 原生目录选择：只负责「挑一个目录并把路径回给界面」，不读文件、不写文件、
  // 不碰授权。路径是否可用、是否允许运行，仍由原有服务端校验决定。
  ipcMain.handle('icolink:pick-directory', async (event) => {
    const win = fromSender(event);
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.length) return null;
    return result.filePaths[0];
  });
}

async function boot() {
  // 核心模块在这里才加载：util.js 一被 import 就可能整份复制老数据目录，
  // 那件事只应该发生在真的要起应用的时候。
  const { createCore } = await import('../src/core.js');
  const { generateToken, startServer } = await import('../src/server.js');
  const { HOME_DATA_DIR } = await import('../src/util.js');
  STATE_FILE = path.join(HOME_DATA_DIR, 'window.json');

  // 窗口被别的应用挡住时，Chromium 默认会停止合成、给定时器降频。
  // 协作台是「放着跑、随时回来看」的界面，被遮住也得继续刷新。
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');

  app.setAppUserModelId('com.icolink.app');

  // --theme=light|dark 只是给截图和排查用；默认跟随系统。
  const themeArg = process.argv.find((item) => item.startsWith('--theme='));
  const theme = themeArg ? themeArg.slice('--theme='.length) : '';
  if (theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme;
  registerIpc();
  hardenSession();
  app.on('web-contents-created', (_event, contents) => hardenContents(contents));

  nativeTheme.on('updated', () => applyChrome(mainWindow));

  core = createCore();
  const token = generateToken();
  try {
    instance = await startServer({
      core,
      token,
      port: 0,
      // 更新能力由外壳提供：只有这里知道 resources/app 在哪、怎么重启。
      // 源码运行时走 git；打包运行时覆盖安装目录里的应用文件。
      runtime: {
        packaged: app.isPackaged,
        appRoot: ROOT,
        appDir: app.isPackaged ? path.join(process.resourcesPath, 'app') : '',
        canUpdate: app.isPackaged || existsSync(path.join(ROOT, '.git')),
        // P1-4：应用内自动检查更新（启动后/每日静默；可在设置里关闭，不自动安装）。
        autoUpdateCheck: true,
        restart: () => {
          app.relaunch();
          app.exit(0);
        },
      },
    });
  } catch (error) {
    try {
      const logger =
        core?.appLog ||
        (await import('../src/app-log.js')).createAppLogger({
          dataDir: HOME_DATA_DIR,
          enabled: app.isPackaged || process.env.ICOLINK_APP_LOG === '1',
        });
      logger.log('error', 'boot', `本地服务启动失败：${error?.message || error}`);
    } catch {
      /* 写日志失败不影响错误对话框 */
    }
    dialog.showErrorBox('icolink 启动失败', `本地服务没能起来：${error?.message || error}`);
    app.exit(1);
    return;
  }

  applyAppMenu();
  mainWindow = createWindow();
  applyChrome(mainWindow);
  // 开发模式（electron .）的 Dock 图标是 Electron 默认图标，换成应用图标；
  // 打包后的 .app 由 Info.plist 的 CFBundleIconFile（icns）负责。
  if (IS_MAC && app.dock && !app.isPackaged && existsSync(MAC_ICON)) {
    try {
      app.dock.setIcon(MAC_ICON);
    } catch {
      /* 没有 Dock 的环境（个别 CI）忽略 */
    }
  }
  // 关窗收进托盘而不是退出：托盘图标常驻，任务继续跑。
  tray = createAppTray({
    Tray,
    Menu,
    nativeImage,
    icon: TRAY_ICON,
    template: TRAY_TEMPLATE,
    onShow: showMainWindow,
    onQuit: quitFromTray,
  });

  app.on('second-instance', () => {
    // 窗口可能收在托盘里、最小化了，或者已经销毁而进程还在收尾；统一走
    // showMainWindow：销毁了就重开一个，藏着就显示并置前，别让再次双击
    // 快捷方式看起来「什么都没发生」（单实例锁会把新进程挡掉）。
    showMainWindow();
  });

  app.on('activate', () => {
    showMainWindow();
  });

  app.on('window-all-closed', () => {
    // 有托盘常驻（Windows / macOS）：窗口关闭或意外销毁都不结束进程，
    // 正在执行的协作继续；真正退出只走托盘菜单「退出 icolink」，那条路会
    // 触发 before-quit 收尾。没有托盘或平台托盘不可靠时按旧行为退出，
    // 避免留下无窗口也无托盘的僵尸进程。
    if ((!tray || !TRAY_HIDES_ON_CLOSE) && !isQuitting) app.quit();
  });
}

/**
 * 用同步写把结果告诉调用方。
 *
 * 不用 `console.log`：它写的是被缓冲的 stdout，`app.exit()` 是立即终止，
 * 走管道时那一行可能还没 flush 出去。`writeSync` 不依赖事件循环。
 */
function emitShortcutResult(payload) {
  try {
    writeSync(1, `${JSON.stringify(payload)}\n`);
  } catch {
    /* 没有可用的 stdout（比如从资源管理器双击）不影响真正结果 */
  }
}

/**
 * --write-shortcut：只写桌面快捷方式，不开窗口、不起本地服务。
 *
 * 这条路上不能碰单实例锁——应用正开着的时候恰恰最需要能重写快捷方式
 * （典型场景：装到了新位置，桌面那个还指着旧路径）。落点固定为桌面，
 * 不接受外部指定：这个命令的职责是把本应用挂回桌面，不是通用写快捷方式工具。
 */
function writeShortcutAndExit() {
  if (IS_MAC) {
    const message =
      'macOS 不使用 .lnk 快捷方式：把 iColink.app 拖进「应用程序」文件夹（或运行 scripts/install-mac.sh）。';
    emitShortcutResult({ ok: false, error: message });
    console.error(`icolink: ${message}`);
    app.exit(1);
    return;
  }
  const { name } = parseShortcutArgs(process.argv);

  app
    .whenReady()
    .then(() => {
      try {
        assertShortcutName(name);
        // 桌面目录交给系统判断，OneDrive 重定向过也不会写错地方。
        const target = path.join(app.getPath('desktop'), `${name}.lnk`);
        const done = writeShortcut({
          shell,
          lnkPath: target,
          exePath: process.execPath,
          // 打包后 ROOT 就是 resources/app，图标在它下面的 public/ 里。
          appRoot: ROOT,
        });
        emitShortcutResult({
          ok: true,
          lnkPath: done.lnkPath,
          target: done.target,
          size: done.size,
        });
        app.exit(0);
      } catch (error) {
        const message = error?.message || String(error);
        emitShortcutResult({ ok: false, error: message });
        console.error(`icolink: ${message}`);
        app.exit(1);
      }
    })
    .catch((error) => {
      const message = error?.stack || String(error);
      emitShortcutResult({ ok: false, error: message });
      console.error(`icolink: ${message}`);
      app.exit(1);
    });
}

app.on('before-quit', async (event) => {
  isQuitting = true;
  // 收尾期间再次触发（连点托盘退出 / 系统注销等）也必须拦下：只由下面
  // 这段异步收尾在落盘、释放端口之后调用 app.exit(0)，不能被提前放行截断。
  event.preventDefault();
  if (quitting) return;
  quitting = true;

  // 收尾全是异步的，但用户按下关闭之后进程必须真的消失。
  // 只要有一环卡住（比如本地服务还有 keep-alive 连接没断），
  // 进程就会变成「窗口没了、人还在」的幽灵，下次双击被单实例锁挡掉，
  // 表现就是「打不开软件」。所以给整段收尾压一个硬上限。
  const forceExit = setTimeout(() => app.exit(0), 3000);
  if (typeof forceExit.unref === 'function') forceExit.unref();

  clearTimeout(stateTimer);
  try {
    tray?.destroy();
  } catch {
    /* 托盘已随系统通知消失 */
  }
  tray = null;
  writeWindowState();

  // 真正退出时还有协作在跑：先中止，让 runner 把子进程树一并回收，
  // 否则界面关了、八个 harness 还在后台空转；下次启动它们会被当孤儿收掉，
  // 又被恢复提示接着做——同一批文件就有被跑两遍的风险。
  //
  // 判据读的是 `state`（大写枚举）。以前这里写的是 `run.status`，字段不存在，
  // 过滤结果恒为空：关窗从来没取消过任何运行。
  try {
    const { active, failed } = cancelActiveRuns(core?.orchestrator, core?.store?.list(50));
    if (failed.length) {
      console.warn(
        '[icolink] 退出时有运行没能取消：',
        failed.map((item) => `${item.id} ${item.error}`).join('；'),
      );
    }
    if (active.length) await new Promise((resolve) => setTimeout(resolve, 700));
  } catch {
    /* 取消失败也要继续退出 */
  }

  try {
    core?.store?.persist();
  } catch {
    /* 落盘失败不该阻塞退出 */
  }
  try {
    await instance?.close();
  } catch {
    /* 端口已释放 */
  }
  app.exit(0);
});

// 分流放在 mode.js 里：main.js 一 import 就要 electron，测试进程加载不了。
// 取锁做成回调，--write-shortcut 那条路上就不会白碰一次单实例锁。
const mode = routeMode(process.argv, () => app.requestSingleInstanceLock());

if (mode === 'shortcut') {
  writeShortcutAndExit();
} else if (mode === 'smoke') {
  // 打包冒烟：Electron 主进程通过原生初始化（macOS 上按 CFBundleName 解析
  // Helper.app，找不到时进程在 JS 之前就以 133 退出）并真正创建一个隐藏窗口
  // 加载空白页——这一步会拉起 Renderer Helper，能发现 Helper 名称/可执行文件
  // 不匹配的问题；加载成功退出 0，超时或失败退出 1。
  app
    .whenReady()
    .then(() => {
      let smokeWindow = null;
      const finish = (code) => {
        try {
          smokeWindow?.destroy();
        } catch {
          /* 已销毁 */
        }
        app.exit(code);
      };
      const timer = setTimeout(() => finish(1), 15_000);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        smokeWindow = new BrowserWindow({
          show: false,
          width: 64,
          height: 64,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: false,
          },
        });
        smokeWindow.webContents.once('did-finish-load', () => {
          clearTimeout(timer);
          finish(0);
        });
        smokeWindow.webContents.once('did-fail-load', () => {
          clearTimeout(timer);
          finish(1);
        });
        smokeWindow.loadURL('data:text/html,<html><body>icolink smoke</body></html>').catch(() => {
          clearTimeout(timer);
          finish(1);
        });
      } catch {
        clearTimeout(timer);
        finish(1);
      }
    })
    .catch(() => app.exit(1));
} else if (mode === 'delegate') {
  // 已经有一个在跑：交棒给它（主实例会收到 second-instance 并置前）。
  // 这里必须直接退出，走 app.quit() 会进入 before-quit 的异步收尾而挂住。
  app.exit(0);
} else {
  app
    .whenReady()
    .then(boot)
    .catch((error) => {
      dialog.showErrorBox('icolink 启动失败', String(error?.stack || error));
      app.exit(1);
    });
}
