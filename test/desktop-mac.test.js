/* macOS 桌面外壳分流的单元 / 静态测试（Windows 本机可跑，不启动 Electron）。
 *
 * 覆盖：窗口选项按平台分流（macOS hiddenInset + 原生交通灯；Windows 仍无边框）、
 * 原生菜单角色与 Cmd 快捷键、preload 平台字段、--smoke-exit 路由、托盘模板图、
 * 前端 is-mac 分流与 CSS 顶部留白、打包脚本存在性。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAC_TRAFFIC_LIGHT_POSITION, browserWindowChrome, windowTitle } from '../desktop/window-chrome.js';
import { MAC_APP_NAME, applicationMenuTemplate, macMenuTemplate } from '../desktop/menu.js';
import { SMOKE_FLAG, routeMode } from '../desktop/mode.js';
import { createAppTray } from '../desktop/tray.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function rolesOf(template) {
  const roles = [];
  const walk = (items) => {
    for (const item of items || []) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.role === 'string') roles.push(item.role);
      if (Array.isArray(item.submenu)) walk(item.submenu);
    }
  };
  walk(template);
  return roles;
}

test('窗口选项按平台分流：macOS 用 hiddenInset + 原生交通灯，Windows / Linux 保持无边框', () => {
  const mac = browserWindowChrome('darwin');
  assert.equal(mac.titleBarStyle, 'hiddenInset');
  assert.deepEqual(mac.trafficLightPosition, { ...MAC_TRAFFIC_LIGHT_POSITION });
  assert.equal(mac.frame, undefined, 'macOS 不能同时传 frame:false（会盖掉原生交通灯）');
  assert.equal(mac.titleBarStyle === 'hiddenInset' && mac.trafficLightPosition.x >= 12, true);
  assert.equal(mac.trafficLightPosition.y >= 12, true);

  for (const platform of ['win32', 'linux']) {
    const chrome = browserWindowChrome(platform);
    assert.deepEqual(chrome, { frame: false }, `${platform} 必须保持原来的无边框窗口`);
    assert.equal(chrome.titleBarStyle, undefined);
    assert.equal(windowTitle(platform), 'icolink');
  }
  assert.equal(windowTitle('darwin'), 'iColink');
});

test('macOS 原生菜单：应用 / 编辑 / 窗口三个菜单角色齐全（Cmd+Q/W/C/V/Z 都由系统 role 提供）', () => {
  let shown = 0;
  const template = macMenuTemplate({ isDev: false, showMainWindow: () => (shown += 1) });
  assert.equal(template[0].label, MAC_APP_NAME);
  assert.deepEqual(
    template.map((item) => item.label),
    [MAC_APP_NAME, '编辑', '窗口'],
  );
  const roles = rolesOf(template);
  for (const role of [
    'about',
    'quit',
    'hide',
    'hideOthers',
    'unhide',
    'undo',
    'redo',
    'cut',
    'copy',
    'paste',
    'pasteAndMatchStyle',
    'delete',
    'selectAll',
    'minimize',
    'zoom',
    'togglefullscreen',
    'close',
    'front',
  ]) {
    assert.ok(roles.includes(role), `macOS 菜单缺少 role: ${role}`);
  }
  assert.ok(!roles.includes('toggleDevTools'), '非开发模式不放开发者工具');
  const windowMenu = template.find((item) => item.label === '窗口');
  const showItem = windowMenu.submenu.find((item) => item.label === '打开主窗口');
  showItem.click();
  assert.equal(shown, 1, '窗口菜单「打开主窗口」应唤起主窗口');

  const dev = macMenuTemplate({ isDev: true, showMainWindow: () => {} });
  assert.ok(dev.some((item) => item.label === '视图'));
  assert.ok(rolesOf(dev).includes('toggleDevTools'));
  assert.ok(rolesOf(dev).includes('reload'));

  // 英文系统：原生菜单切换成英文标签；角色集合不变。
  const en = macMenuTemplate({ locale: 'en-US', showMainWindow: () => {} });
  assert.deepEqual(
    en.map((item) => item.label),
    [MAC_APP_NAME, 'Edit', 'Window'],
  );
  assert.ok(en[0].submenu.some((item) => item.role === 'quit' && item.label === 'Quit iColink'));

  assert.equal(applicationMenuTemplate('win32', { isDev: false }), null, 'Windows 不给应用菜单');
  assert.equal(applicationMenuTemplate('linux', { isDev: false }), null);
  assert.ok(Array.isArray(applicationMenuTemplate('darwin', { isDev: false })));
});

test('--smoke-exit 路由：不取单实例锁、不碰快捷方式，优先级明确', () => {
  let locks = 0;
  const lock = () => {
    locks += 1;
    return true;
  };
  assert.equal(SMOKE_FLAG, '--smoke-exit');
  assert.equal(routeMode(['iColink', '--smoke-exit'], lock), 'smoke');
  assert.equal(locks, 0, '冒烟模式不应去取单实例锁');
  assert.equal(routeMode(['icolink.exe', '--write-shortcut'], lock), 'shortcut');
  assert.equal(
    routeMode(['icolink.exe'], () => true),
    'boot',
  );
  assert.equal(
    routeMode(['icolink.exe'], () => false),
    'delegate',
  );
  assert.equal(locks, 0);
});

test('托盘模板图：nativeImage.createFromPath + setTemplateImage(true) 后传给 new Tray，失败回退路径', () => {
  const created = [];
  const images = [];
  class FakeTray {
    constructor(icon) {
      this.icon = icon;
      this.handlers = new Map();
      created.push(this);
    }
    setToolTip() {}
    setContextMenu() {}
    on(event, fn) {
      this.handlers.set(event, fn);
    }
    destroy() {}
  }
  const nativeImage = {
    createFromPath(file) {
      const image = {
        file,
        template: false,
        empty: false,
        setTemplateImage(value) {
          this.template = value;
        },
        isEmpty() {
          return this.empty;
        },
      };
      images.push(image);
      return image;
    },
  };
  const menu = { buildFromTemplate: (t) => ({ t }) };
  const tray = createAppTray({
    Tray: FakeTray,
    Menu: menu,
    nativeImage,
    icon: 'public/icolink-trayTemplate.png',
    template: true,
    onShow: () => {},
    onQuit: () => {},
  });
  assert.ok(tray);
  assert.equal(created[0].icon, images[0], 'Tray 应收到 NativeImage（不是字符串路径）');
  assert.equal(images[0].template, true, '模板标志设在 NativeImage 上');
  assert.equal(images[0].file, 'public/icolink-trayTemplate.png');

  createAppTray({
    Tray: FakeTray,
    Menu: menu,
    nativeImage,
    icon: 'public/icolink-tray.png',
    template: false,
    onShow: () => {},
    onQuit: () => {},
  });
  assert.equal(created[1].icon, 'public/icolink-tray.png', '非模板路径保持字符串');
  assert.equal(images.length, 1, 'template:false 不应创建 NativeImage');

  // createFromPath 抛错 / 返回空图 / 没注入 nativeImage：都回退字符串路径且不抛错。
  createAppTray({
    Tray: FakeTray,
    Menu: menu,
    nativeImage: {
      createFromPath() {
        throw new Error('boom');
      },
    },
    icon: 'fallback-a.png',
    template: true,
    onShow: () => {},
    onQuit: () => {},
  });
  assert.equal(created[2].icon, 'fallback-a.png');
  createAppTray({
    Tray: FakeTray,
    Menu: menu,
    nativeImage: {
      createFromPath() {
        return { isEmpty: () => true, setTemplateImage() {} };
      },
    },
    icon: 'fallback-b.png',
    template: true,
    onShow: () => {},
    onQuit: () => {},
  });
  assert.equal(created[3].icon, 'fallback-b.png');
  createAppTray({
    Tray: FakeTray,
    Menu: menu,
    icon: 'fallback-c.png',
    template: true,
    onShow: () => {},
    onQuit: () => {},
  });
  assert.equal(created[4].icon, 'fallback-c.png');
});

test('主进程与 preload 接线：平台字段、macOS 菜单、原生交通灯与冒烟分支都在', () => {
  const main = read('desktop/main.js');
  assert.match(main, /browserWindowChrome\(process\.platform\)/);
  assert.match(main, /windowTitle\(process\.platform\)/);
  assert.match(main, /applicationMenuTemplate\(process\.platform/);
  assert.match(main, /Menu\.buildFromTemplate\(template\)/);
  assert.ok(!/frame:\s*false/.test(main), 'frame:false 只应留在 window-chrome.js 的 Windows 分支');
  assert.match(main, /const IS_MAC = process\.platform === 'darwin'/);
  assert.match(main, /app\.dock/);
  assert.match(main, /icolink:full-screen/);
  assert.match(main, /mode === 'smoke'/);
  assert.match(main, /app\.setPath\('userData'/);
  assert.match(main, /template: TRAY_TEMPLATE/);
  assert.match(main, /nativeImage,/);
  assert.match(main, /lstatSync\(target\)/);
  assert.match(main, /smokeWindow = new BrowserWindow/);
  assert.match(main, /did-finish-load/);
  // Windows 原有行为仍在：非开发模式隐藏菜单栏、关窗收托盘走 setSkipTaskbar。
  assert.match(main, /if \(!IS_MAC\) \{\s*try \{\s*mainWindow\.setSkipTaskbar\(false\)/);
  assert.match(main, /if \(!IS_DEV\) Menu\.setApplicationMenu\(null\)/);

  const preload = read('desktop/preload.cjs');
  assert.match(preload, /platform: process\.platform/);
  assert.match(preload, /icolink:full-screen/);
  assert.match(preload, /onFullScreenChange/);
});

test('前端分流：is-mac 加入 body、隐藏 Windows 自绘按钮；Windows 的 is-app 规则与按钮仍在', () => {
  const shell = read('public/app/shell.js');
  assert.match(shell, /const isMac = desktop\.platform === 'darwin'/);
  assert.match(shell, /if \(isMac\) document\.body\.classList\.add\('is-mac'\)/);
  assert.match(shell, /if \(!isMac\) \{\s*controls\.hidden = false;/);
  assert.match(shell, /onFullScreenChange/);
  assert.match(shell, /is-fullscreen/);

  const css = read('public/styles.css');
  assert.match(css, /body\.is-mac \.win-controls[\s\S]{0,80}display: none !important/);
  assert.match(css, /body\.is-mac \.brand\s*\{[^}]*padding-left:\s*82px/);
  assert.match(css, /body\.is-mac \.window\.is-sidebar-collapsed \.toolbar\s*\{[^}]*padding-left:\s*84px/);
  assert.match(css, /body\.is-mac\.is-fullscreen \.brand/);
  // R4：极窄 44px 图标栏回归；macOS 交通灯避让改到图标栏顶部，全屏时收回。
  const redesign = read('public/styles/redesign.css');
  const r3 = read('public/styles/r3.css');
  const r4 = read('public/styles/r4.css');
  const indexHtml = read('public/index.html');
  assert.match(redesign, /body\.is-mac \.side-head\s*\{[^}]*padding-left:\s*34px/);
  assert.ok(indexHtml.includes('id="rail"'), 'R4 重新渲染左侧极窄图标栏');
  assert.match(r4, /grid-template-columns:\s*44px 264px minmax\(0, 1fr\)/);
  assert.match(r4, /body\.is-mac \.rail\s*\{[^}]*padding-top:\s*38px/);
  assert.match(r4, /body\.is-mac\.is-fullscreen \.rail\s*\{[^}]*padding-top:\s*8px/);
  assert.match(r3, /body\.is-mac \.side-head\s*\{[^}]*padding-left:\s*34px/);
  assert.match(r3, /body\.is-mac\.is-fullscreen \.side-head\s*\{[^}]*padding-left:\s*14px/);
  // 全屏+侧栏折叠：用长写保留基础 .brand 的 right(10px)/bottom(13px)，不用 padding 简写清空。
  assert.match(
    css,
    /body\.is-mac \.window\.is-sidebar-collapsed \.brand\s*\{[^}]*padding-top:\s*54px;[^}]*padding-right:\s*10px;[^}]*padding-bottom:\s*13px;[^}]*padding-left:\s*0;/,
  );
  assert.ok(!/padding:\s*54px 0 0/.test(css), '不能用简写丢掉 right/bottom 内边距');
  // Windows 规则原样保留：右上角 152px 留白、红色关闭按钮、自绘按钮默认不显示。
  assert.match(css, /body\.is-app \.toolbar\s*\{\s*padding-right:\s*152px;\s*\}/);
  assert.match(css, /\.win-btn\.is-close:hover\s*\{\s*background:\s*#c42b1c;/);
  assert.match(css, /\.win-controls\s*\{[\s\S]{0,160}display:\s*none;/);
  const html = read('public/index.html');
  for (const id of ['win-controls', 'win-min', 'win-max', 'win-close']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 仍应保留 #${id}（Windows 依赖）`);
  }
});

test('macOS 图标与打包脚本文件齐全，安装脚本的安全护栏都在', () => {
  for (const rel of [
    'public/icolink.icns',
    'public/icolink-512.png',
    'public/icolink-trayTemplate.png',
    'public/icolink-trayTemplate@2x.png',
    'scripts/mac-bundle.mjs',
    'scripts/package-mac.mjs',
    'scripts/verify-mac-bundle.mjs',
    'scripts/install-mac.sh',
    'docs/macos.md',
  ]) {
    assert.equal(existsSync(path.join(ROOT, rel)), true, `缺少 ${rel}`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['package:mac'], 'node scripts/package-mac.mjs');
  assert.equal(
    pkg.scripts['verify:mac'],
    'node scripts/verify-mac-bundle.mjs dist/mac/iColink.app --root . --launch',
  );
  assert.equal(pkg.scripts['install:mac'], 'bash scripts/install-mac.sh');
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /mac-bundle:/);
  assert.match(ci, /npm run package:mac/);
  assert.match(ci, /verify-mac-bundle\.mjs/);
  assert.ok(!ci.includes('dist/mac/iColink.app\n'), 'CI 不应上传裸 .app 目录（会丢执行位/符号链接）');

  const sh = read('scripts/install-mac.sh');
  assert.match(sh, /\/usr\/bin\/plutil -extract CFBundleIdentifier raw --/);
  assert.match(sh, /\/usr\/bin\/codesign --verify --deep --strict --/);
  assert.match(sh, /\/usr\/bin\/ditto -- "\$SRC_REAL" "\$DEST_TMP"/);
  assert.match(sh, /\/usr\/bin\/mktemp -d/);
  assert.match(sh, /trap cleanup EXIT/);
  assert.match(sh, /trap 'exit 130' INT/);
  assert.match(sh, /restore_old/);
  assert.match(sh, /恢复旧版本失败；旧版本保留在/);
  assert.match(sh, /sed -n '2,13p'/);
  assert.ok(!/rm -rf "\$DEST"(\s|;|$)/.test(sh), '不能先删正式目录再复制');
  assert.ok(!sh.includes('grep -q "com.icolink.app"'), 'Bundle ID 不能用子串 grep');
  assert.ok(!sh.includes('|| true\n    echo "替换失败，已恢复旧版本'), '恢复失败不能谎称已恢复');
  const srcRealAt = sh.indexOf('SRC_REAL="$(cd -P "$SRC"');
  const basenameAt = sh.indexOf('basename "$SRC_REAL"');
  assert.ok(srcRealAt !== -1 && basenameAt > srcRealAt, '源包名检查必须在 realpath 归一化之后');
  const docs = read('docs/macos.md');
  assert.match(
    docs,
    /set -o pipefail[\s\S]*?grep -E 'mac-\(arm64\|x64\)\\\.\(zip\|dmg\)\$' SHA256SUMS\.txt \| shasum -a 256 -c -/,
  );
  assert.match(docs, /\.icolink-install\.\*\/iColink\.app\.old/, '文档应注明硬杀后的旧版本恢复位置');
});
