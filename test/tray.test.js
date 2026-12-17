import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TRAY_MENU_QUIT,
  TRAY_MENU_SHOW,
  TRAY_TOOLTIP,
  createAppTray,
  trayMenuTemplate,
} from '../desktop/tray.js';

/**
 * 托盘逻辑的单元测试：关闭窗口只收进托盘之后，「能不能从托盘回来」
 * 与「托盘菜单退出有没有接对」全靠这里和真机冒烟共同钉住。
 * 这里用假 Tray/Menu，不启动 Electron。
 */

class FakeTray {
  constructor(icon) {
    if (icon === 'throw') throw new Error('no tray host');
    this.icon = icon;
    this.tooltip = '';
    this.menu = null;
    this.balloons = [];
    this.handlers = new Map();
    this.destroyed = false;
  }
  setToolTip(text) {
    this.tooltip = text;
  }
  setContextMenu(menu) {
    this.menu = menu;
  }
  on(event, handler) {
    const list = this.handlers.get(event) || [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  emit(event) {
    for (const handler of this.handlers.get(event) || []) handler();
  }
  displayBalloon(options) {
    this.balloons.push(options);
  }
  destroy() {
    this.destroyed = true;
  }
}

function fakeMenu(template) {
  return { items: template };
}

test('托盘：菜单项为打开主窗口 / 退出，图标提示正确', () => {
  const shown = [];
  const quit = [];
  let created = null;
  const tray = createAppTray({
    Tray: class extends FakeTray {
      constructor(icon) {
        super(icon);
        created = this;
      }
    },
    Menu: { buildFromTemplate: fakeMenu },
    icon: 'D:/Apps/icolink/public/icolink.ico',
    onShow: () => shown.push('show'),
    onQuit: () => quit.push('quit'),
    platform: 'win32',
  });
  assert.ok(tray);
  assert.equal(created.icon, 'D:/Apps/icolink/public/icolink.ico');
  assert.equal(created.tooltip, TRAY_TOOLTIP);
  assert.deepEqual(
    created.menu.items.filter((item) => item.label).map((item) => item.label),
    [TRAY_MENU_SHOW, TRAY_MENU_QUIT],
  );

  const byLabel = (label) => created.menu.items.find((item) => item.label === label);
  byLabel(TRAY_MENU_SHOW).click();
  assert.deepEqual(shown, ['show'], '菜单「打开主窗口」应唤起窗口');
  byLabel(TRAY_MENU_QUIT).click();
  assert.deepEqual(quit, ['quit'], '菜单「退出 icolink」应走真正退出');

  created.emit('click');
  created.emit('double-click');
  assert.deepEqual(shown, ['show', 'show', 'show'], '单击/双击托盘图标都应唤起窗口');

  tray.destroy();
  assert.equal(created.destroyed, true);
});

test('托盘：第一次收进托盘时在 Windows 上弹一次气泡提示，之后不重复', () => {
  const created = [];
  const tray = createAppTray({
    Tray: class extends FakeTray {
      constructor(icon) {
        super(icon);
        created.push(this);
      }
    },
    Menu: { buildFromTemplate: fakeMenu },
    icon: 'icon.ico',
    onShow: () => {},
    onQuit: () => {},
    platform: 'win32',
  });
  tray.notifyHidden();
  tray.notifyHidden();
  assert.equal(created[0].balloons.length, 1, '同一会话只提醒一次');
  assert.match(created[0].balloons[0].title, /icolink 仍在运行/);
  assert.match(created[0].balloons[0].content, /任务会继续/);
});

test('托盘：非 Windows 平台不调用 Windows 专有的气泡', () => {
  const created = [];
  const tray = createAppTray({
    Tray: class extends FakeTray {
      constructor(icon) {
        super(icon);
        created.push(this);
      }
    },
    Menu: { buildFromTemplate: fakeMenu },
    icon: 'icon.ico',
    onShow: () => {},
    onQuit: () => {},
    platform: 'darwin',
  });
  tray.notifyHidden();
  assert.equal(created[0].balloons.length, 0);
});

test('托盘：创建失败时返回 null 而不是抛错，应用仍能启动（关闭恢复原行为退出）', () => {
  const warnings = [];
  const tray = createAppTray({
    Tray: FakeTray,
    Menu: { buildFromTemplate: fakeMenu },
    icon: 'throw',
    onShow: () => {},
    onQuit: () => {},
    platform: 'win32',
    log: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  assert.equal(tray, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /托盘图标创建失败/);
});

test('托盘：setToolTip/setContextMenu 抛错也不影响图标被点击唤起', () => {
  let instance = null;
  class FlakyTray extends FakeTray {
    constructor(icon) {
      super(icon);
      instance = this;
    }
    setToolTip() {
      throw new Error('tip failed');
    }
    setContextMenu() {
      throw new Error('menu failed');
    }
  }
  const shown = [];
  const tray = createAppTray({
    Tray: FlakyTray,
    Menu: { buildFromTemplate: fakeMenu },
    icon: 'icon.ico',
    onShow: () => shown.push('show'),
    onQuit: () => {},
    platform: 'win32',
  });
  assert.ok(tray);
  instance.emit('click');
  assert.deepEqual(shown, ['show']);
});

test('trayMenuTemplate：纯模板也能独立构造', () => {
  const calls = [];
  const template = trayMenuTemplate(
    () => calls.push('show'),
    () => calls.push('quit'),
  );
  assert.equal(template[0].label, TRAY_MENU_SHOW);
  assert.equal(template[1].type, 'separator');
  assert.equal(template[2].label, TRAY_MENU_QUIT);
  template[0].click();
  template[2].click();
  assert.deepEqual(calls, ['show', 'quit']);
});
