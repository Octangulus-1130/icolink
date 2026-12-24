/* 安装器「覆盖安装」的回归（Windows + 本机有 NSIS 才跑）。
 *
 * 这里跑的是**真实安装包**：makensis 编译 → setup.exe /S 装到临时目录 → 再装一次
 * 新版本，然后看文件系统。没有 mock：这条链路的问题（文件被占用、旧文件残留）
 * 只在真实安装时才出现。
 *
 * 注册表位置用 `--define REG_ROOT/UNINST_KEY` 换成一次性的键，绝不碰用户真实的
 * `Software\icolink`；收尾用安装出来的 uninstall.exe /S，把键与目录一起清掉。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MIN_BYTES } from '../desktop/shortcut.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * 演练用的可执行文件名。
 *
 * 不能沿用 `icolink.exe`：安装器在安装前会 `taskkill /IM icolink.exe`（静默式还会
 * `/F`），开发者本机正开着的应用会被这条用例杀掉。换成独立名字之后，`npm test`
 * 与「正在运行的 icolink」互不干扰。
 */
const EXE = 'icolink-e2e.exe';

/** 与 scripts/package-installer.mjs 同一套查找顺序；找不到就跳过，不伪造结论。 */
function findMakensis() {
  const candidates = [process.env.MAKENSIS || '', 'C:\\Program Files (x86)\\NSIS\\makensis.exe'];
  const base = process.env.LOCALAPPDATA || '';
  if (base) {
    const root = path.join(base, 'Programs', 'nsis');
    try {
      for (const name of fs.readdirSync(root)) {
        candidates.push(path.join(root, name, 'Bin', 'makensis.exe'));
      }
    } catch {
      /* 没有按用户安装的 NSIS */
    }
  }
  return candidates.find((item) => item && fs.existsSync(item)) || '';
}

const makensis = findMakensis();
const skip =
  process.platform !== 'win32'
    ? '安装器是 Windows 语义（NSIS / 注册表 / taskkill），只在 Windows 上跑'
    : makensis
      ? false
      : '本机没有 makensis（NSIS 3.x），无法编译安装包';

function stage(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function buildInstaller(ctx, staging, version, out) {
  const defines = [
    '--define',
    `REG_ROOT=${ctx.regRoot}`,
    '--define',
    `UNINST_KEY=${ctx.regUninst}`,
    '--define',
    `EXE_NAME=${EXE}`,
  ];
  // 默认配置（不传 SHORTCUT_ROOT）走真实桌面/开始菜单分支；演练传入临时目录。
  if (ctx.shortcutRoot) {
    defines.push('--define', `SHORTCUT_ROOT=${ctx.shortcutRoot}`);
  }
  const result = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'package-installer.mjs'),
      '--staging',
      staging,
      '--out',
      out,
      '--version',
      version,
      ...defines,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `编译失败：${result.stdout || ''}${result.stderr || ''}`);
  assert.ok(fs.existsSync(out), '编译没有产物');
}

function install(setup, target) {
  // `/D=` 必须是最后一个参数且不加引号；spawn 直接传 argv，不经过 shell 转义。
  const result = spawnSync(setup, ['/S', `/D=${target}`], { encoding: 'utf8' });
  assert.equal(result.status, 0, `安装器退出码 ${result.status}`);
}

test('安装器覆盖安装：清掉旧文件、保留用户文件、按新版本写入', { skip, timeout: 180_000 }, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-installer-e2e-'));
  const staging = path.join(base, 'staging');
  const inst = path.join(base, 'inst');
  const foreign = path.join(base, 'foreign');
  const key = `icolink-test-${process.pid}-${Date.now()}`;
  const ctx = {
    regRoot: `Software\\${key}`,
    regUninst: `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`,
    shortcutRoot: path.join(base, 'shortcuts'),
  };
  const desktopLnk = path.join(ctx.shortcutRoot, 'Desktop', 'icolink.lnk');
  const startMenuLnk = path.join(ctx.shortcutRoot, 'Programs', 'icolink', 'icolink.lnk');
  const cliLnk = path.join(ctx.shortcutRoot, 'Programs', 'icolink', 'icolink 命令行.lnk');
  const uninstallLnk = path.join(ctx.shortcutRoot, 'Programs', 'icolink', '卸载 icolink.lnk');
  // NSIS 卸载器会把自身复制到临时目录后异步执行，父进程立刻返回：等文件真正消失。
  const waitGone = async (target, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (fs.existsSync(target) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return !fs.existsSync(target);
  };
  t.after(() => {
    try {
      const uninstaller = path.join(inst, 'uninstall.exe');
      if (fs.existsSync(uninstaller)) spawnSync(uninstaller, ['/S'], { encoding: 'utf8' });
    } catch {
      /* 清不掉就留给系统临时目录清理 */
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  stage(staging, {
    [EXE]: 'v1 exe',
    // 真实打包产物是 `resources\app\` 目录（不是 app.asar）。演练必须用同一种形状，
    // 否则会测出「判定通过」而真实升级走进「外部目录」分支——第一版就是这样漏的。
    'resources/app/package.json': '{"name":"icolink","version":"1.0.0-test"}',
    'resources/app/src/server.js': 'v1 server',
    'resources/app/public/icolink.ico': 'icon v1',
    'locales/zh-CN.pak': 'locale v1',
  });
  const setup1 = path.join(base, 'setup1.exe');
  buildInstaller(ctx, staging, '1.0.0-test', setup1);
  install(setup1, inst);
  assert.equal(fs.readFileSync(path.join(inst, 'resources/app/src/server.js'), 'utf8'), 'v1 server');

  // 静默安装（/S）同样要建快捷方式：之前 IfSilent 整段跳过，用户静默装完桌面什么都没有。
  const usesPackagedIcon = (lnk) => {
    const bytes = fs.readFileSync(lnk);
    return (
      bytes.includes(Buffer.from('icolink.ico', 'latin1')) ||
      bytes.includes(Buffer.from('icolink.ico', 'utf16le'))
    );
  };
  assert.equal(fs.existsSync(cliLnk), true, '开始菜单应提供 icolink 命令行入口');
  for (const lnk of [desktopLnk, startMenuLnk, cliLnk]) {
    assert.equal(fs.existsSync(lnk), true, `静默安装应创建快捷方式：${lnk}`);
    assert.ok(fs.statSync(lnk).size >= MIN_BYTES, `快捷方式体积不像有效的 .lnk：${lnk}`);
  }
  for (const lnk of [desktopLnk, startMenuLnk, cliLnk]) {
    assert.equal(usesPackagedIcon(lnk), true, `快捷方式图标应指向随包 icolink.ico：${lnk}`);
  }
  assert.equal(fs.existsSync(uninstallLnk), false, '开始菜单不再单独放卸载快捷方式');

  // 旧版本多出来的文件，以及新版本里已经删掉的文件：都必须消失。
  fs.writeFileSync(path.join(inst, 'old-version.dll'), 'stale');
  fs.rmSync(path.join(staging, 'locales/zh-CN.pak'));
  // 旧版安装器在开始菜单留下过「卸载 icolink.lnk」，升级时应当清掉。
  fs.mkdirSync(path.dirname(uninstallLnk), { recursive: true });
  fs.writeFileSync(uninstallLnk, 'legacy uninstall shortcut');
  fs.writeFileSync(path.join(staging, 'resources/app/src/server.js'), 'v2 server');
  fs.writeFileSync(
    path.join(staging, 'resources/app/package.json'),
    '{"name":"icolink","version":"2.0.0-test"}',
  );
  fs.writeFileSync(path.join(staging, 'resources/new.txt'), 'new');
  const setup2 = path.join(base, 'setup2.exe');
  buildInstaller(ctx, staging, '2.0.0-test', setup2);
  install(setup2, inst);

  assert.equal(fs.existsSync(path.join(inst, 'old-version.dll')), false, '旧版本残留文件应被清掉');
  assert.equal(fs.existsSync(path.join(inst, 'locales/zh-CN.pak')), false, '新版本已删除的文件不该留下');
  assert.equal(fs.readFileSync(path.join(inst, 'resources/app/src/server.js'), 'utf8'), 'v2 server');
  assert.equal(fs.readFileSync(path.join(inst, 'resources/new.txt'), 'utf8'), 'new');
  for (const lnk of [desktopLnk, startMenuLnk]) {
    assert.equal(fs.existsSync(lnk), true, `覆盖安装后快捷方式应仍在：${lnk}`);
    assert.equal(usesPackagedIcon(lnk), true, `覆盖安装后图标仍应指向 icolink.ico：${lnk}`);
  }
  assert.equal(fs.existsSync(uninstallLnk), false, '升级应清掉旧版的卸载快捷方式');
  // 覆盖而不是追加：升级重装后桌面只有一个 icolink.lnk，开始菜单组也只有 icolink.lnk。
  assert.deepEqual(fs.readdirSync(path.join(ctx.shortcutRoot, 'Desktop')), ['icolink.lnk']);
  assert.deepEqual(
    fs.readdirSync(path.join(ctx.shortcutRoot, 'Programs', 'icolink')).sort(),
    ['icolink 命令行.lnk', 'icolink.lnk'].sort(),
    '开始菜单组只有主程序与命令行入口，不该出现重复、重名或卸载快捷方式',
  );

  // 非 icolink 的目录：只追加，不删除用户已有的文件。这里特意放一个
  // uninstall.exe —— 它是 Windows 上最常见的文件名之一，绝不能当成
  // 「这是 icolink 的安装」的证据（那会让手滑选错目录的用户丢数据）。
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, 'keep.txt'), 'user file');
  fs.writeFileSync(path.join(foreign, 'uninstall.exe'), 'other app uninstaller');
  fs.writeFileSync(path.join(foreign, 'other-app.dll'), 'other app');
  install(setup2, foreign);
  assert.equal(fs.readFileSync(path.join(foreign, 'keep.txt'), 'utf8'), 'user file', '不能删用户的文件');
  assert.equal(
    fs.readFileSync(path.join(foreign, 'other-app.dll'), 'utf8'),
    'other app',
    '同名 uninstall.exe 不代表这是 icolink 的目录',
  );
  assert.equal(fs.existsSync(path.join(foreign, EXE)), true, '文件还是要装进去');

  // 静默卸载：安装目录与快捷方式一并清掉。
  const uninstaller = path.join(inst, 'uninstall.exe');
  const removed = spawnSync(uninstaller, ['/S'], { encoding: 'utf8' });
  assert.equal(removed.status, 0, `卸载器退出码 ${removed.status}`);
  assert.equal(await waitGone(desktopLnk), true, '卸载后桌面快捷方式应删除');
  assert.equal(
    await waitGone(path.join(ctx.shortcutRoot, 'Programs', 'icolink')),
    true,
    '卸载后开始菜单快捷方式目录应删除',
  );
});

test('安装器默认配置（真实桌面与开始菜单）能编译', { skip, timeout: 120_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-installer-default-'));
  const staging = path.join(base, 'staging');
  const out = path.join(base, 'setup.exe');
  const key = `icolink-test-default-${process.pid}-${Date.now()}`;
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

  stage(staging, {
    [EXE]: 'dummy exe',
    'resources/app/package.json': '{"name":"icolink","version":"1.0.0-test"}',
  });
  // 不传 SHORTCUT_ROOT：必须能编译出写真实桌面/开始菜单的那一分支。
  buildInstaller(
    {
      regRoot: `Software\\${key}`,
      regUninst: `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`,
    },
    staging,
    '1.0.0-test',
    out,
  );
  assert.equal(fs.existsSync(out), true, '默认配置应当编译出安装包');
});
