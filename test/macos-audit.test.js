/* macOS 专项审计回归测试（Windows 上也能跑：通过平台 / 路径模拟覆盖 darwin 分支）。
 *
 * 覆盖本轮修复的实际缺陷：
 * 1. sandbox-exec profile 原先只放行 /tmp 与工作目录，$TMPDIR（/var/folders/...）与
 *    /dev/null 写入被拒——真实 CLI 在沙箱里会失败；
 * 2. OCR 探测只看进程继承的 PATH，Finder 启动时漏掉 Homebrew 的 tesseract；
 * 3. 全机扫描对 macOS .app 包继续深入遍历，浪费预算并可能命中包内无关文件；
 * 4. macOS 打包版应用内更新直接改 .app 内的 Resources/app，会破坏代码签名封条；
 * 5. GUI 启动下源码更新找不到 Homebrew / nvm 里的 npm；
 * 6. 登录终端经 AppleScript 控制 Terminal.app 需要自动化权限且转义规则不同；
 * 7. 工作区过宽判定没有拦 macOS 系统/应用目录；
 * 8. 快捷键提示在所有平台都写死 ⌘，Windows 上显示错误；
 * 9. 原生菜单缺缩放 role、缺少右键编辑菜单；
 * 10. release-verify 无法单独校验 mac zip/dmg 摘要；mac 签名参数没有 Developer ID 钩子。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSandboxLaunch } from '../src/sandbox/launch.js';
import { detectOcr } from '../src/ocr.js';
import { scanMachineDirectories } from '../src/install-scan.js';
import { applyUpdate, isMacAppBundlePath, updateCommandEnv } from '../src/update.js';
import { buildMacLoginScript } from '../src/server.js';
import { isTooBroadRoot } from '../src/security.js';
import { setLocale, t } from '../public/i18n.js';
import { contextMenuTemplate, macMenuTemplate } from '../desktop/menu.js';
import { verifyReleaseDir } from '../scripts/verify-release.mjs';
import { signArgs } from '../scripts/package-mac.mjs';
import { clearSearchPathCache } from '../src/path-env.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function tempDir(t, prefix = 'icolink-macos-audit-') {
  const created = mkdtempSync(path.join(os.tmpdir(), prefix));
  let dir = created;
  try {
    dir = realpathSync.native(created);
  } catch {
    /* 保持字面路径 */
  }
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/* ── 1. sandbox-exec profile ───────────────────────────── */

test('sandbox-exec 放行 TMPDIR（含 /private/var 别名）与 /dev/null 写入，不影响只读 deny 顺序', () => {
  const launch = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: '/work/project',
    allowNetwork: false,
    readOnlyRoots: ['/work/project/.git'],
    tempDirs: [
      '/var/folders/ab/cd/T',
      '/var/folders/../../Users/alice',
      '/tmp',
      '/Users/alice',
      '/Users/alice/work',
      'C:\\Windows\\Temp',
      'relative/tmp',
    ],
  });
  assert.ok(launch);
  const profile = launch.args[1];
  assert.match(profile, /\(allow file-write\* \(subpath "\/var\/folders\/ab\/cd\/T"\)\)/);
  assert.match(profile, /\(allow file-write\* \(subpath "\/private\/var\/folders\/ab\/cd\/T"\)\)/);
  assert.match(profile, /\(allow file-write-data \(literal "\/dev\/null"\)\)/);
  assert.equal(profile.includes('/Users/alice'), false, 'TMPDIR 指向家目录或工作区父目录不能放大可写范围');
  assert.equal(profile.includes('C:\\\\Windows'), false, '非 POSIX 临时目录不能写进 SBPL');
  assert.equal(profile.includes('relative/tmp'), false, '相对临时目录不能写进 SBPL');
  assert.equal(launch.args.slice(-1)[0], 'claude');
  assert.ok(launch.writableRoots.includes('/var/folders/ab/cd/T'));
  assert.ok(launch.writableRoots.includes('/private/var/folders/ab/cd/T'));
  assert.equal(launch.writableRoots.includes('C:\\Windows\\Temp'), false);
  // 只读子树 deny 仍必须在所有 allow 之后。
  const lines = profile.split('\n');
  const lastAllow = lines
    .map((l, i) => (l.startsWith('(allow file-write') ? i : -1))
    .filter((i) => i >= 0)
    .pop();
  const deny = lines.findIndex((l) => l.includes('(deny file-write* (subpath "/work/project/.git"))'));
  assert.ok(deny > lastAllow, 'deny 必须在 allow 之后（SBPL 后匹配优先）');
  // 默认不传 tempDirs 时也不能崩。
  const plain = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: '/work/project',
  });
  assert.ok(plain);
  assert.match(plain.args[1], /\(literal "\/dev\/null"\)/);
});

/* ── 2. OCR 探测 ───────────────────────────────────────── */

test('OCR 探测使用补全后的搜索路径（macOS Homebrew / GUI 精简 PATH）', () => {
  const seen = [];
  const detection = detectOcr({
    platform: 'darwin',
    exists: (file) => {
      seen.push(file);
      return file === '/opt/homebrew/bin/tesseract';
    },
    searchPathImpl: () => '/usr/bin:/opt/homebrew/bin',
  });
  assert.equal(detection.available, true);
  assert.equal(detection.command, '/opt/homebrew/bin/tesseract');
  assert.ok(seen.includes('/opt/homebrew/bin/tesseract'));
  // 显式 pathValue 仍优先（测试与调用方覆盖）。
  const explicit = detectOcr({ platform: 'linux', pathValue: '/custom/bin', exists: () => false });
  assert.equal(explicit.available, false);
});

/* ── 3. 全机扫描边界 ───────────────────────────────────── */

test('macOS 目录扫描命中 .app 包后不再深入包内，并跳过 Cellar / Caskroom / .Trash', async () => {
  const root = '/Applications';
  const visited = [];
  const entries = {
    [root]: [
      { name: 'WorkBuddy.app', isDirectory: () => true, isFile: () => false },
      { name: 'Library', isDirectory: () => true, isFile: () => false },
      { name: '.Trash', isDirectory: () => true, isFile: () => false },
      { name: 'Cellar', isDirectory: () => true, isFile: () => false },
      { name: 'Caskroom', isDirectory: () => true, isFile: () => false },
    ],
  };
  const result = await scanMachineDirectories({
    roots: [root],
    platform: 'darwin',
    hints: { byDirName: new Map([['workbuddy', new Set(['workbuddy'])]]), byFileName: new Map() },
    budgetMs: 5000,
    maxDirs: 100,
    readdir: async (dir) => {
      visited.push(dir);
      return entries[dir] || [];
    },
  });
  assert.ok(result.hits.some((hit) => hit.name === 'WorkBuddy.app' && hit.presetIds.includes('workbuddy')));
  assert.equal(visited.includes(path.join(root, 'WorkBuddy.app')), false, '.app 包不该被继续展开');
  for (const skipped of ['Library', '.Trash', 'Cellar', 'Caskroom']) {
    assert.equal(visited.includes(path.join(root, skipped)), false, `${skipped} 不该被扫描`);
  }
});

/* ── 4. macOS 打包版更新 ───────────────────────────────── */

test('macOS 打包版应用内更新 fail-closed：拒绝改 .app 内的 Resources/app，并给出手动安装指引', async (t) => {
  assert.equal(isMacAppBundlePath('/Applications/iColink.app/Contents/Resources/app'), true);
  assert.equal(isMacAppBundlePath('C:\\Users\\x\\iColink.app\\Contents\\Resources\\app'), true);
  assert.equal(isMacAppBundlePath('/Users/x/icolink/resources/app'), false);
  assert.equal(isMacAppBundlePath('/Applications/icolink/release/app'), false);

  const base = tempDir(t);
  const appDir = path.join(base, 'iColink.app', 'Contents', 'Resources', 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ version: '2.4.0' }));
  await assert.rejects(
    () =>
      applyUpdate({
        packaged: true,
        appRoot: '',
        appDir,
        release: { version: '2.5.0', tag: 'v2.5.0', assets: [] },
        platform: 'darwin',
        log: () => {},
      }),
    (error) =>
      error?.code === 'update_mac_manual' &&
      /macOS/.test(error.message) &&
      /iColink\.app/.test(error.message),
  );
  // 同一路径在 win32 平台不走 mac 回绝分支（会继续检查发布资产并因缺少签名资产失败）。
  await assert.rejects(
    () =>
      applyUpdate({
        packaged: true,
        appRoot: '',
        appDir,
        release: { version: '2.5.0', tag: 'v2.5.0', assets: [] },
        platform: 'win32',
        log: () => {},
      }),
    (error) => error?.code !== 'update_mac_manual' && /发布者签名|更新包缺少/.test(error.message),
  );
});

test('源码更新子进程环境补全 PATH：Finder 启动时也能找到 Homebrew / ~/bin 里的 npm', (t) => {
  const home = tempDir(t, 'icolink-update-home-');
  mkdirSync(path.join(home, 'bin'), { recursive: true });
  clearSearchPathCache();
  const env = { HOME: home, PATH: '/usr/bin', ICOLINK_NO_LOGIN_SHELL: '1', NODE_TEST_CONTEXT: '1' };
  const merged = updateCommandEnv({ platform: 'darwin', env, home });
  assert.ok(merged.PATH.startsWith('/usr/bin'));
  assert.ok(merged.PATH.includes(path.join(home, 'bin')), '应补全用户 bin 目录');
  assert.equal(env.PATH, '/usr/bin', '不能修改调用方原环境对象');
});

/* ── 5. macOS 登录终端 ─────────────────────────────────── */

test('macOS 登录终端改用 .command 脚本（避免 AppleScript 注入与 Terminal 自动化权限）', () => {
  const script = buildMacLoginScript(
    {
      command: '/Applications/X.app/Contents/MacOS/x',
      args: ['login', '--label', "it's me"],
      env: { ELECTRON_RUN_AS_NODE: '1', BAD: 'x' },
      runAsNode: true,
    },
    "/Users/o'neil/My Projects",
  );
  assert.ok(script.startsWith('#!/bin/sh\n'));
  assert.ok(script.includes(`cd '/Users/o'\\''neil/My Projects' && `));
  assert.ok(script.includes(`ELECTRON_RUN_AS_NODE='1'`));
  assert.ok(script.includes(`'/Applications/X.app/Contents/MacOS/x' 'login' '--label' 'it'\\''s me'`));
  assert.ok(script.includes('exec "${SHELL:-/bin/zsh}" -l'), '登录结束后保留终端窗口');
  const server = read('src/server.js');
  assert.equal(server.includes('osascript'), false, '不再经过 osascript 控制 Terminal');
  assert.match(server, /\.command/);
  assert.match(server, /\/usr\/bin\/open/);
});

/* ── 6. macOS 过宽工作区根 ─────────────────────────────── */

test('macOS 工作区过宽判定拦截系统/应用目录，但允许 /private/var 临时目录下的项目', (t) => {
  const dataDir = tempDir(t);
  for (const dir of [
    '/Applications',
    '/System',
    '/System/Library',
    '/System/Volumes/Data',
    '/System/Volumes/Data/Applications',
    '/System/Volumes/Data/Library',
    '/System/Volumes/Data/usr',
    '/Library',
    '/usr',
    '/usr/local/bin',
    '/opt/homebrew',
    '/private/var',
    '/bin',
    '/sbin',
    '/etc',
  ]) {
    assert.equal(isTooBroadRoot(dir, dataDir, 'darwin'), true, `${dir} 应判为过宽`);
  }
  const project = tempDir(t, 'icolink-macos-ws-');
  assert.equal(isTooBroadRoot(project, dataDir, 'darwin'), false, '数据目录之外的项目目录仍应可用');
  assert.equal(
    isTooBroadRoot('/private/var/folders/ab/cd/T/project', dataDir, 'darwin'),
    false,
    '不应误伤 /private/var/folders 临时目录',
  );
  assert.equal(
    isTooBroadRoot('/Applications', dataDir, 'win32'),
    false,
    '其他平台不受 darwin 系统目录表影响',
  );
});

/* ── 7. 前端快捷键提示与剪贴板 ─────────────────────────── */

test('快捷键提示按平台显示：macOS 用 ⌘，Windows/Linux 显示 Ctrl+', () => {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevWindow = globalThis.window;
  try {
    setLocale('en');
    globalThis.window = { icolinkDesktop: { platform: 'darwin' } };
    assert.equal(t('会话（⌘1）'), 'Sessions (⌘1)');
    globalThis.window = { icolinkDesktop: { platform: 'win32' } };
    assert.equal(t('会话（⌘1）'), 'Sessions (Ctrl+1)');
    setLocale('zh');
    assert.equal(t('工作流（⌘2）'), '工作流（Ctrl+2）');
  } finally {
    setLocale('zh');
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  }
  const triggers = read('public/triggers-view.js');
  assert.match(triggers, /execCommand\('copy'\)/, '触发器的复制模板也需要剪贴板回退');
});

/* ── 8. 菜单与右键菜单 ─────────────────────────────────── */

test('macOS 菜单提供缩放 role；右键菜单只暴露 role（编辑/复制），空选择不弹菜单', () => {
  const mac = macMenuTemplate({ isDev: false });
  const roles = [];
  const walk = (items) => {
    for (const item of items || []) {
      if (item?.role) roles.push(item.role);
      if (Array.isArray(item?.submenu)) walk(item.submenu);
    }
  };
  walk(mac);
  for (const role of ['zoomIn', 'zoomOut', 'resetZoom']) {
    assert.ok(roles.includes(role), `macOS 菜单缺少缩放 role: ${role}`);
  }
  assert.equal(contextMenuTemplate({ isEditable: false, selectionText: '' }), null);
  const editRoles = contextMenuTemplate({ isEditable: true, selectionText: '' }).map((item) => item.role);
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
    assert.ok(editRoles.includes(role), `编辑右键菜单缺少 role: ${role}`);
  }
  const reading = contextMenuTemplate({ isEditable: false, selectionText: 'abc' }).map((item) => item.role);
  assert.deepEqual(reading, ['copy']);
  const main = read('desktop/main.js');
  assert.match(main, /context-menu/);
  assert.match(main, /contextMenuTemplate/);
});

/* ── 9. 发布校验与签名钩子 ─────────────────────────────── */

test('verify-release 支持 --mac 校验 mac zip/dmg 与 SHA256SUMS；签名参数支持 Developer ID 条件钩子', (t) => {
  const dir = tempDir(t);
  const version = '2.4.0';
  const zipName = `icolink-${version}-mac-arm64.zip`;
  const dmgName = `icolink-${version}-mac-arm64.dmg`;
  writeFileSync(path.join(dir, zipName), 'zip-bytes');
  writeFileSync(path.join(dir, dmgName), 'dmg-bytes');
  writeFileSync(
    path.join(dir, 'SHA256SUMS.txt'),
    `${sha256(Buffer.from('zip-bytes'))}  ${zipName}\n${sha256(Buffer.from('dmg-bytes'))}  ${dmgName}\n`,
  );
  const ok = verifyReleaseDir(dir, { version, macArch: 'arm64', requireSignature: false });
  assert.equal(ok.ok, true, ok.errors.join('；'));
  assert.ok(ok.files.some((item) => item.name === zipName && item.matches));
  assert.ok(ok.files.some((item) => item.name === dmgName && item.matches));
  const wrongArch = verifyReleaseDir(dir, { version, macArch: 'x64', requireSignature: false });
  assert.equal(wrongArch.ok, false);
  assert.ok(wrongArch.errors.some((line) => line.includes('mac-x64.zip')));
  assert.equal(verifyReleaseDir(dir, { version, macArch: '../evil' }).ok, false);
  rmSync(path.join(dir, dmgName));
  const missing = verifyReleaseDir(dir, { version, macArch: 'arm64', requireSignature: false });
  assert.equal(missing.ok, false);

  const adhoc = signArgs('/tmp/iColink.app');
  assert.deepEqual(adhoc.slice(0, 5), ['--force', '--deep', '--sign', '-', '/tmp/iColink.app']);
  assert.equal(adhoc.includes('--options'), false);
  const dev = signArgs('/tmp/iColink.app', { identity: 'Developer ID Application: Test (TEAMID)' });
  assert.ok(dev.includes('--options') && dev.includes('runtime'));
  assert.ok(dev.includes('--timestamp'));
  assert.equal(dev[dev.indexOf('--sign') + 1], 'Developer ID Application: Test (TEAMID)');
  assert.throws(() => signArgs('/tmp/iColink.app', { identity: '--evil-flag' }), /签名身份不合法/);
  assert.match(read('scripts/package-mac.mjs'), /argValue\('identity'/);
});

/* ── 10. CI / 文档静态核对 ─────────────────────────────── */

test('CI macOS 作业不再单押易排队的 Intel 池：arm64 门禁 + Intel 尽力而为；文档如实更新', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /macos-26/);
  assert.match(ci, /continue-on-error:\s*\$\{\{\s*matrix\.experimental/);
  assert.match(ci, /--mac/);
  const arm = read('.github/workflows/mac-arm64.yml');
  assert.match(arm, /--mac arm64/);
  const macDoc = read('docs/macos.md');
  assert.match(macDoc, /\$TMPDIR/);
  assert.match(macDoc, /\/dev\/null/);
  assert.match(macDoc, /应用内自动更新/);
  assert.match(macDoc, /\.command/);
  const index = read('public/index.html');
  assert.match(index, /id="mac-about-note"/);
  const shell = read('public/app/shell.js');
  assert.match(shell, /mac-about-note/);
});
