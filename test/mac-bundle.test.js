/* macOS 应用包组装的纯逻辑测试（Windows 上也能跑）。
 *
 * 覆盖 Info.plist 改写、ICNS 构造/解析、Helper 改名、bundle 组装后的目录结构、
 * 应用指纹、静态核对与输出目录安全校验；真实 codesign / ditto / hdiutil / 启动
 * 冒烟只能在 macOS 上验证，这里只核对参数与退出码判定逻辑。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAC_APP_NAME,
  MAC_BUNDLE_ID,
  MAC_CATEGORY,
  assembleMacBundle,
  assertSafeMacOut,
  buildIcns,
  macArtifactNames,
  macBundleVersion,
  macInfoPlistValues,
  macMinimumSystemValue,
  patchInfoPlist,
  pngSize,
  readIcnsEntries,
  readPlistValue,
  removePlistKey,
  renameMacHelpers,
  replaceMacBundle,
  verifyMacBundle,
} from '../scripts/mac-bundle.mjs';
import { computeAppFingerprint } from '../scripts/app-fingerprint.mjs';
import { argValue, buildMacArtifacts, dmgArgs, signArgs, zipArgs, runTool } from '../scripts/package-mac.mjs';
import {
  codesignVerifyArgs,
  launchSmoke,
  parseVerifyArgs,
  verifySignature,
} from '../scripts/verify-mac-bundle.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL_ICNS = path.join(ROOT, 'public', 'icolink.icns');

const MAIN_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>Electron</string>
  <key>CFBundleIdentifier</key>
  <string>com.github.Electron</string>
  <key>CFBundleName</key>
  <string>Electron</string>
  <key>CFBundleDisplayName</key>
  <string>Electron</string>
  <key>CFBundleIconFile</key>
  <string>electron.icns</string>
  <key>CFBundleShortVersionString</key>
  <string>45.6.1</string>
  <key>CFBundleVersion</key>
  <string>45.6.1</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>ElectronTeamID</key>
  <string>ELELECTRON1</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <false/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
`;

const HELPER_PLIST = (exec, id) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${exec}</string>
  <key>CFBundleIdentifier</key>
  <string>${id}</string>
  <key>CFBundleName</key>
  <string>${exec}</string>
  <key>CFBundleDisplayName</key>
  <string>${exec}</string>
  <key>CFBundleVersion</key>
  <string>45.6.1</string>
</dict>
</plist>
`;

function tempDir(t, prefix = 'icolink-macbundle-') {
  // 解析真实路径：macOS 的 /var -> /private/var 是系统软链，assertSafeMacOut
  // 现在会拒绝任意已存在祖先段的符号链接。
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function writeFile(file, content, { executable = false } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  // 真实 Electron.app 的 MacOS/ 可执行文件在 POSIX 上带 x 位；假 fixture 也要
  // 还原这一点，否则 verifyMacBundle 在 macOS/Linux 上会正确报“没有执行权限”。
  if (executable && process.platform !== 'win32') chmodSync(file, 0o755);
}

/** 假 Electron.app：目录结构与真实版一致的关键部分 + 一个假的 Electron Framework（不应被改名）。 */
function fakeElectronApp(dir) {
  const app = path.join(dir, 'Electron.app');
  const contents = path.join(app, 'Contents');
  writeFile(path.join(contents, 'MacOS', 'Electron'), 'fake-electron-binary', { executable: true });
  writeFile(path.join(contents, 'Info.plist'), MAIN_PLIST);
  writeFile(path.join(contents, 'Resources', 'electron.icns'), 'old-icon');
  writeFile(path.join(contents, 'Resources', 'default_app.asar'), 'default-app');
  const helpers = [
    ['Electron Helper', 'com.github.Electron.helper'],
    ['Electron Helper (GPU)', 'com.github.Electron.helper.GPU'],
    ['Electron Helper (Renderer)', 'com.github.Electron.helper.Renderer'],
    ['Electron Helper (Plugin)', 'com.github.Electron.helper.Plugin'],
  ];
  for (const [base, id] of helpers) {
    const helper = path.join(contents, 'Frameworks', `${base}.app`);
    writeFile(path.join(helper, 'Contents', 'MacOS', base), 'helper-bin', { executable: true });
    writeFile(path.join(helper, 'Contents', 'Info.plist'), HELPER_PLIST(base, id));
  }
  const loginHelper = path.join(contents, 'Library', 'LoginItems', 'Electron Login Helper.app');
  writeFile(path.join(loginHelper, 'Contents', 'MacOS', 'Electron Login Helper'), 'login-helper', {
    executable: true,
  });
  writeFile(
    path.join(loginHelper, 'Contents', 'Info.plist'),
    HELPER_PLIST('Electron Login Helper', 'com.github.Electron.loginhelper'),
  );
  writeFile(
    path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework'),
    'framework-bin',
  );
  return app;
}

function fakeSourceRoot(dir, version = '2.0.0-beta.17') {
  writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'icolink', version, devDependencies: { electron: '^45.6.1' } }),
  );
  writeFile(path.join(dir, 'src', 'server.js'), 'export const ok = true;\n');
  writeFile(path.join(dir, 'public', 'index.html'), '<!doctype html>\n');
  writeFile(path.join(dir, 'desktop', 'main.js'), '// main\n');
  writeFile(path.join(dir, 'bin', 'icolink.js'), '#!/usr/bin/env node\n');
  return dir;
}

test('Info.plist 字段：名称 / Bundle ID / 图标 / 类别 / 版本齐全，CFBundleVersion 为点分数字', () => {
  const values = macInfoPlistValues({ version: '2.0.0-beta.17' });
  assert.equal(values.CFBundleName, 'iColink');
  assert.equal(values.CFBundleDisplayName, 'iColink');
  assert.equal(values.CFBundleIdentifier, 'com.icolink.app');
  assert.equal(values.CFBundleExecutable, 'iColink');
  assert.equal(values.CFBundleIconFile, 'icolink.icns');
  assert.equal(values.LSApplicationCategoryType, 'public.app-category.developer-tools');
  assert.equal(values.CFBundleShortVersionString, '2.0.0', 'Apple 要求三段数字');
  assert.equal(values.CFBundleVersion, '2.0.0');
  assert.equal(values.CFBundleGetInfoString, 'iColink 2.0.0-beta.17', '完整 prerelease 版本保留在展示字段');
  assert.equal(values.NSHighResolutionCapable, true);
  assert.equal(macBundleVersion('2.0.0-beta.17'), '2.0.0');
  assert.equal(macBundleVersion('2.1'), '2.1.0');
  assert.equal(macBundleVersion('bad'), '0.0.0');
  assert.equal(macInfoPlistValues({ version: '含非法字符的版本' }).CFBundleShortVersionString, '0.0.0');
  assert.equal(macInfoPlistValues({ version: '含非法字符的版本' }).CFBundleGetInfoString, 'iColink 0.0.0');
  // LSMinimumSystemVersion 不低于 12：低值/缺失被抬高，更高原值保留。
  assert.equal(macMinimumSystemValue('10.15'), '12.0');
  assert.equal(macMinimumSystemValue(''), '12.0');
  assert.equal(macMinimumSystemValue(null), '12.0');
  assert.equal(macMinimumSystemValue('12.0'), '12.0');
  assert.equal(macMinimumSystemValue('13.5'), '13.5');
  assert.equal(macMinimumSystemValue('12.0.1'), '12.0.1');
});

test('patchInfoPlist / readPlistValue / removePlistKey：就地替换、插入新键、转义与删除', () => {
  const patched = patchInfoPlist(MAIN_PLIST, {
    ...macInfoPlistValues({ version: '2.0.0-beta.17' }),
    CFBundleName: 'iColink & <Friends>',
    LSApplicationCategoryType: MAC_CATEGORY,
    NSHighResolutionCapable: true,
  });
  assert.equal(readPlistValue(patched, 'CFBundleName'), 'iColink & <Friends>');
  assert.equal(readPlistValue(patched, 'CFBundleDisplayName'), 'iColink');
  assert.equal(readPlistValue(patched, 'CFBundleIdentifier'), MAC_BUNDLE_ID);
  assert.equal(readPlistValue(patched, 'CFBundleExecutable'), 'iColink');
  assert.equal(readPlistValue(patched, 'CFBundleIconFile'), 'icolink.icns');
  assert.equal(readPlistValue(patched, 'CFBundleShortVersionString'), '2.0.0');
  assert.equal(readPlistValue(patched, 'CFBundleVersion'), '2.0.0');
  assert.equal(readPlistValue(patched, 'NSHighResolutionCapable'), true);
  assert.equal(readPlistValue(patched, 'CFBundleDevelopmentRegion'), 'en', '无关字段保留');
  assert.equal(readPlistValue(patched, 'LSMinimumSystemVersion'), '12.0');
  assert.equal(readPlistValue(patched, 'CFBundleGetInfoString'), 'iColink 2.0.0-beta.17');
  assert.match(patched, /&amp; &lt;Friends&gt;/);

  const removed = removePlistKey(patched, 'ElectronTeamID');
  assert.equal(readPlistValue(removed, 'ElectronTeamID'), null);
  assert.equal(readPlistValue(removed, 'CFBundleIdentifier'), MAC_BUNDLE_ID);
  assert.ok(!removed.includes('ELELECTRON1'));
  assert.equal(removePlistKey(removed, 'NotThere'), removed);
  assert.throws(() => patchInfoPlist('not a plist', { CFBundleName: 'x' }), /XML plist/);
});

test('ICNS：构造 / 解析往返、尺寸块齐全、非法输入被拒绝；仓库自带图标包含 16–1024px', () => {
  const png512 = readFileSync(path.join(ROOT, 'public', 'icolink-512.png'));
  const size = pngSize(png512);
  assert.deepEqual(size, { width: 512, height: 512 });
  const tray = readFileSync(path.join(ROOT, 'public', 'icolink-trayTemplate.png'));
  assert.deepEqual(pngSize(tray), { width: 16, height: 16 }, 'macOS 菜单栏模板图 16pt 基础图');
  const tray2x = readFileSync(path.join(ROOT, 'public', 'icolink-trayTemplate@2x.png'));
  assert.deepEqual(pngSize(tray2x), { width: 32, height: 32 }, '同名 @2x 为 32px（16pt @2x）');
  assert.equal(pngSize(Buffer.from('not-png')), null);

  const built = buildIcns([
    { type: 'ic08', data: png512 },
    { type: 'ic07', data: png512 },
  ]);
  assert.equal(built.toString('ascii', 0, 4), 'icns');
  assert.equal(built.readUInt32BE(4), built.length);
  const entries = readIcnsEntries(built);
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ['ic07', 'ic08'],
    '按类型排序输出，结果确定',
  );
  assert.throws(() => buildIcns([]), /至少需要一个/);
  assert.throws(() => buildIcns([{ type: 'bad!', data: png512 }]), /非法 ICNS 块类型/);
  assert.throws(() => buildIcns([{ type: 'ic08', data: Buffer.alloc(0) }]), /数据非法/);
  assert.throws(() => readIcnsEntries(Buffer.from('icns')), /不是有效的 ICNS/);
  const corrupt = Buffer.from(built);
  corrupt.writeUInt32BE(built.length - 1, 4);
  assert.throws(() => readIcnsEntries(corrupt), /长度字段/);

  const real = readIcnsEntries(readFileSync(REAL_ICNS));
  const widths = new Set(real.map((entry) => pngSize(entry.data)?.width).filter(Boolean));
  for (const width of [16, 32, 64, 128, 256, 512, 1024]) {
    assert.ok(widths.has(width), `public/icolink.icns 应包含 ${width}px`);
  }
});

test('renameMacHelpers：目录 / 可执行文件 / plist 三处同步改名，框架与登录 Helper 一并处理', (t) => {
  const dir = tempDir(t);
  const app = fakeElectronApp(dir);
  const contents = path.join(app, 'Contents');
  const renames = renameMacHelpers(contents, { version: '2.0.0' });
  assert.equal(renames.length, 5);
  const frameworks = path.join(contents, 'Frameworks');
  assert.deepEqual(
    ['iColink Helper', 'iColink Helper (GPU)', 'iColink Helper (Renderer)', 'iColink Helper (Plugin)'].map(
      (name) => existsSync(path.join(frameworks, `${name}.app`)),
    ),
    [true, true, true, true],
  );
  const helper = path.join(frameworks, 'iColink Helper (Renderer).app');
  assert.equal(existsSync(path.join(helper, 'Contents', 'MacOS', 'iColink Helper (Renderer)')), true);
  const xml = readFileSync(path.join(helper, 'Contents', 'Info.plist'), 'utf8');
  assert.equal(readPlistValue(xml, 'CFBundleExecutable'), 'iColink Helper (Renderer)');
  assert.equal(readPlistValue(xml, 'CFBundleName'), 'iColink Helper (Renderer)');
  assert.equal(readPlistValue(xml, 'CFBundleIdentifier'), 'com.icolink.app.helper.Renderer');
  assert.equal(readPlistValue(xml, 'CFBundleVersion'), '2.0.0');
  const mainHelperXml = readFileSync(
    path.join(frameworks, 'iColink Helper.app', 'Contents', 'Info.plist'),
    'utf8',
  );
  assert.equal(readPlistValue(mainHelperXml, 'CFBundleIdentifier'), 'com.icolink.app.helper');

  const login = path.join(contents, 'Library', 'LoginItems', 'iColink Login Helper.app');
  assert.equal(existsSync(path.join(login, 'Contents', 'MacOS', 'iColink Login Helper')), true);
  const loginXml = readFileSync(path.join(login, 'Contents', 'Info.plist'), 'utf8');
  assert.equal(readPlistValue(loginXml, 'CFBundleIdentifier'), 'com.icolink.app.loginhelper');
  assert.equal(readPlistValue(loginXml, 'CFBundleName'), 'iColink Login Helper');

  assert.equal(
    existsSync(path.join(frameworks, 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework')),
    true,
    'Electron Framework 名称不能改（主程序 rpath 指向它）',
  );
  // 重复调用是幂等的：不再有 Electron Helper 可改。
  assert.deepEqual(renameMacHelpers(contents, { version: '2.0.0' }), []);
});

test('assembleMacBundle：组装出规范的 iColink.app，指纹 / 构建信息 / 图标 / Helper 全部到位', (t) => {
  const base = tempDir(t);
  const root = fakeSourceRoot(path.join(base, 'source'));
  const electronApp = fakeElectronApp(path.join(base, 'electron'));
  const outDir = path.join(base, 'dist', 'mac');
  const logs = [];
  const result = assembleMacBundle({
    root,
    electronApp,
    outDir,
    version: '2.0.0-beta.17',
    arch: 'arm64',
    icon: REAL_ICNS,
    log: (line) => logs.push(line),
  });
  assert.equal(result.appPath, path.join(path.resolve(outDir), 'iColink.app'));
  assert.equal(result.version, '2.0.0-beta.17');
  assert.ok(logs.some((line) => line.startsWith('bundle:')));
  const contents = path.join(result.appPath, 'Contents');
  assert.equal(existsSync(path.join(contents, 'MacOS', 'iColink')), true);
  assert.equal(existsSync(path.join(contents, 'MacOS', 'Electron')), false);
  if (process.platform !== 'win32') {
    assert.ok(
      (statSync(path.join(contents, 'MacOS', 'iColink')).mode & 0o111) !== 0,
      '组装后的主可执行文件应保留 POSIX 执行权限',
    );
  }
  assert.equal(existsSync(path.join(contents, 'Resources', 'icolink.icns')), true);
  assert.equal(existsSync(path.join(contents, 'Resources', 'electron.icns')), false);
  assert.equal(existsSync(path.join(contents, 'Resources', 'default_app.asar')), false);
  assert.ok(readFileSync(path.join(contents, 'Resources', 'icolink.icns')).equals(readFileSync(REAL_ICNS)));

  const xml = readFileSync(path.join(contents, 'Info.plist'), 'utf8');
  assert.equal(readPlistValue(xml, 'CFBundleName'), MAC_APP_NAME);
  assert.equal(readPlistValue(xml, 'CFBundleDisplayName'), MAC_APP_NAME);
  assert.equal(readPlistValue(xml, 'CFBundleIdentifier'), MAC_BUNDLE_ID);
  assert.equal(readPlistValue(xml, 'CFBundleExecutable'), 'iColink');
  assert.equal(readPlistValue(xml, 'CFBundleIconFile'), 'icolink.icns');
  assert.equal(readPlistValue(xml, 'LSApplicationCategoryType'), MAC_CATEGORY);
  assert.equal(readPlistValue(xml, 'CFBundleShortVersionString'), '2.0.0');
  assert.equal(readPlistValue(xml, 'CFBundleVersion'), '2.0.0');
  assert.equal(readPlistValue(xml, 'CFBundleGetInfoString'), 'iColink 2.0.0-beta.17');
  assert.equal(readPlistValue(xml, 'ElectronTeamID'), null, 'Electron 的团队标识应移除');
  assert.equal(readPlistValue(xml, 'LSMinimumSystemVersion'), '12.0');
  assert.equal(readPlistValue(xml, 'NSHighResolutionCapable'), true);

  const appDir = path.join(contents, 'Resources', 'app');
  assert.equal(existsSync(path.join(appDir, 'src', 'server.js')), true);
  assert.equal(existsSync(path.join(appDir, 'public', 'index.html')), true);
  assert.equal(existsSync(path.join(appDir, 'desktop', 'main.js')), true);
  assert.equal(existsSync(path.join(appDir, 'bin', 'icolink.js')), true);
  assert.equal(readFileSync(path.join(appDir, '.fingerprint'), 'utf8').trim(), computeAppFingerprint(root));
  const buildInfo = JSON.parse(readFileSync(path.join(appDir, 'build-info.json'), 'utf8'));
  assert.equal(buildInfo.version, '2.0.0-beta.17');
  assert.equal(buildInfo.platform, 'darwin-arm64');
  assert.equal(buildInfo.fingerprint, result.fingerprint);
  assert.equal(buildInfo.electron, null, '假源码树里没有 node_modules/electron，字段允许为 null');

  // 静态核对通过；修改源码文件后指纹漂移会被发现。
  const ok = verifyMacBundle(result.appPath, { root });
  assert.equal(ok.ok, true, `静态核对应通过：${ok.errors.join('；')}`);
  assert.equal(ok.info.version, '2.0.0');
  assert.equal(ok.info.bundleVersion, '2.0.0');
  assert.ok(ok.info.helpers.includes('iColink Helper.app'));
  assert.ok(ok.info.iconSizes.includes(512));
  writeFileSync(path.join(root, 'src', 'server.js'), 'export const ok = false;\n');
  const drift = verifyMacBundle(result.appPath, { root });
  assert.equal(drift.ok, false);
  assert.ok(drift.errors.some((error) => error.includes('指纹与源码不一致')));
  writeFileSync(path.join(root, 'src', 'server.js'), 'export const ok = true;\n');

  // 重新组装会整体替换旧产物（旧文件不残留），且不留下 staging 目录。
  writeFileSync(path.join(result.appPath, 'Contents', 'Resources', 'app', 'stale.txt'), 'stale');
  const rebuilt = assembleMacBundle({
    root,
    electronApp,
    outDir,
    version: '2.0.0-beta.17',
    arch: 'arm64',
    icon: REAL_ICNS,
  });
  assert.equal(existsSync(path.join(rebuilt.appPath, 'Contents', 'Resources', 'app', 'stale.txt')), false);
  assert.deepEqual(
    readdirNames(outDir).filter((name) => name.includes('.staging-')),
    [],
    'staging 目录必须被清掉',
  );
  // Helper 的 CFBundleExecutable 指向真实存在的可执行文件。
  const helperXml = readFileSync(
    path.join(contents, 'Frameworks', 'iColink Helper (Renderer).app', 'Contents', 'Info.plist'),
    'utf8',
  );
  assert.equal(readPlistValue(helperXml, 'CFBundleExecutable'), 'iColink Helper (Renderer)');
  assert.equal(
    existsSync(
      path.join(
        contents,
        'Frameworks',
        'iColink Helper (Renderer).app',
        'Contents',
        'MacOS',
        'iColink Helper (Renderer)',
      ),
    ),
    true,
  );
});

function readdirNames(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

test('assembleMacBundle 的错误路径：缺少 Electron.app / 图标无 512px / 非法输出目录都被拒绝', (t) => {
  const base = tempDir(t);
  const root = fakeSourceRoot(path.join(base, 'source'));
  assert.throws(
    () =>
      assembleMacBundle({
        root,
        electronApp: path.join(base, 'missing'),
        outDir: path.join(base, 'out'),
        icon: REAL_ICNS,
      }),
    /找不到 Electron\.app/,
  );
  const electronApp = fakeElectronApp(path.join(base, 'electron'));
  const badIcon = path.join(base, 'bad.icns');
  writeFileSync(badIcon, 'not-an-icns');
  assert.throws(
    () => assembleMacBundle({ root, electronApp, outDir: path.join(base, 'out'), icon: badIcon }),
    /不是有效的 ICNS/,
  );
  const smallIcon = path.join(base, 'small.icns');
  // ic07 是 128px 类型但内容是 512px PNG：尺寸守卫看 PNG 实际尺寸，所以能过；换成真的 16px。
  const png16 = extractIcnsPng(readFileSync(REAL_ICNS), 'icp4');
  writeFileSync(smallIcon, buildIcns([{ type: 'ic07', data: png16 }]));
  assert.throws(
    () => assembleMacBundle({ root, electronApp, outDir: path.join(base, 'out2'), icon: smallIcon }),
    /缺少 512px/,
  );
  assert.throws(() => assertSafeMacOut('/'), /磁盘根/);
  assert.throws(() => assertSafeMacOut(os.homedir()), /家目录/);
  assert.throws(() => assertSafeMacOut('/Applications'), /系统或应用程序目录/);
  assert.throws(() => assertSafeMacOut('/Applications/iColink.app'), /系统或应用程序目录/);
  assert.throws(() => assertSafeMacOut('/Users'), /系统或应用程序目录/);
  assert.throws(() => assertSafeMacOut('/Library/Application Support'), /系统或应用程序目录/);
  assert.throws(() => assertSafeMacOut('/opt/homebrew/out'), /系统或应用程序目录/);
  assert.equal(assertSafeMacOut(path.join(base, 'dist')), path.join(base, 'dist'));
  assert.equal(
    assertSafeMacOut(path.join(base, 'new', 'nested')),
    path.join(base, 'new', 'nested'),
    '不存在但祖先不是链接的多级输出目录应通过',
  );
  // 符号链接输出根（例如 dist -> /Applications）必须拒绝；Windows 无权限建链接时由 macOS CI 覆盖。
  const realTarget = path.join(base, 'real-out');
  mkdirSync(realTarget, { recursive: true });
  mkdirSync(path.join(realTarget, 'existing'), { recursive: true });
  const linkedOut = path.join(base, 'linked-out');
  try {
    symlinkSync(realTarget, linkedOut, 'dir');
    assert.throws(() => assertSafeMacOut(linkedOut), /符号链接/);
    assert.throws(
      () => assertSafeMacOut(path.join(linkedOut, 'a', 'b')),
      /符号链接/,
      '多级不存在子目录也应识别已存在软链祖先',
    );
    assert.throws(
      () => assertSafeMacOut(path.join(linkedOut, 'existing')),
      /符号链接/,
      '路径中间的软链祖先也要拒绝',
    );
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'UNKNOWN') throw error;
  }
});

test('L8：replaceMacBundle 替换旧产物失败时回滚，恢复失败明确报错并保留备份', (t) => {
  const base = tempDir(t);
  const finalApp = path.join(base, 'iColink.app');
  const staging = path.join(base, '.staging');
  mkdirSync(path.join(finalApp, 'Contents'), { recursive: true });
  writeFileSync(path.join(finalApp, 'old.txt'), 'old');
  mkdirSync(staging, { recursive: true });
  writeFileSync(path.join(staging, 'new.txt'), 'new');

  let calls = 0;
  assert.throws(
    () =>
      replaceMacBundle(staging, finalApp, {
        rename: (from, to) => {
          calls += 1;
          if (calls === 2) throw new Error('rename boom');
          renameSync(from, to);
        },
      }),
    /rename boom/,
  );
  assert.equal(readFileSync(path.join(finalApp, 'old.txt'), 'utf8'), 'old', '旧产物应回滚到原位');
  assert.equal(existsSync(staging), true, '失败后 staging 由调用方清理，不凭空消失');
  assert.equal(
    readdirNames(base).some((name) => name.includes('.backup-')),
    false,
    '恢复成功后不应残留备份目录',
  );

  // 连续两次 rename 都失败：第二次失败后回滚也失败，错误必须明确且保留备份。
  const final2 = path.join(base, 'Second.app');
  const staging2 = path.join(base, '.staging2');
  mkdirSync(final2, { recursive: true });
  writeFileSync(path.join(final2, 'old.txt'), 'old2');
  mkdirSync(staging2, { recursive: true });
  writeFileSync(path.join(staging2, 'new.txt'), 'new2');
  let calls2 = 0;
  assert.throws(
    () =>
      replaceMacBundle(staging2, final2, {
        rename: (from, to) => {
          calls2 += 1;
          if (calls2 >= 2) throw new Error(`fail-${calls2}`);
          renameSync(from, to);
        },
      }),
    (error) => /恢复旧版本也失败/.test(error.message) && /旧版本保留在/.test(error.message),
  );
  const backupName = readdirNames(base).find((name) => name.startsWith('Second.app.backup-'));
  assert.ok(backupName, '恢复失败时旧版本备份必须保留');
  assert.match(backupName, /^Second\.app\.backup-\d+-\d+-[0-9a-f]{12}$/, '备份名应含随机段不可预测');
  assert.equal(readFileSync(path.join(base, backupName, 'old.txt'), 'utf8'), 'old2');

  // L10：默认存在性按 lstat 判断，悬空软链也算已存在，会先备份再替换。
  const linkTarget = path.join(base, 'missing-link-target');
  const dangling = path.join(base, 'Dangling.app');
  let hasDangling = true;
  try {
    symlinkSync(linkTarget, dangling, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    hasDangling = false;
  }
  if (hasDangling) {
    const staging3 = path.join(base, '.staging3');
    mkdirSync(staging3, { recursive: true });
    writeFileSync(path.join(staging3, 'new.txt'), 'new3');
    const renames = [];
    replaceMacBundle(staging3, dangling, {
      rename: (from, to) => {
        renames.push({ from, to });
        renameSync(from, to);
      },
    });
    assert.equal(renames.length, 2, '悬空软链应先改名备份再移入新产物');
    assert.equal(renames[0].from, dangling);
    assert.match(renames[0].to, /Dangling\.app\.backup-\d+-\d+-[0-9a-f]{12}$/);
    assert.equal(readFileSync(path.join(dangling, 'new.txt'), 'utf8'), 'new3');
    assert.equal(
      readdirNames(base).some((name) => name.startsWith('Dangling.app.backup-')),
      false,
    );
  }
});

test('POSIX 执行权限回归：fixture 带 x 位时 verify 通过；剥掉 x 位后 verify 明确报“没有执行权限”', (t) => {
  const base = tempDir(t);
  const root = fakeSourceRoot(path.join(base, 'source'));
  const electronApp = fakeElectronApp(path.join(base, 'electron'));
  const result = assembleMacBundle({
    root,
    electronApp,
    outDir: path.join(base, 'out'),
    version: '2.0.0-beta.17',
    icon: REAL_ICNS,
  });
  const exe = path.join(result.appPath, 'Contents', 'MacOS', 'iColink');
  const ok = verifyMacBundle(result.appPath, { root });
  assert.equal(ok.ok, true, `带执行权限的成品应通过核对：${ok.errors.join('；')}`);
  if (process.platform === 'win32') return;
  assert.ok((statSync(exe).mode & 0o111) !== 0);
  chmodSync(exe, 0o644);
  const bad = verifyMacBundle(result.appPath, { root });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((error) => error.includes('执行权限')));
});

test('assembleMacBundle：LSMinimumSystemVersion 低于 12 被抬到 12.0，更高原值保留', (t) => {
  const base = tempDir(t);
  const root = fakeSourceRoot(path.join(base, 'source'));
  for (const [current, expected] of [
    ['10.15', '12.0'],
    ['13.5', '13.5'],
  ]) {
    const electronApp = fakeElectronApp(path.join(base, `electron-${current}`));
    const plistPath = path.join(electronApp, 'Contents', 'Info.plist');
    writeFileSync(
      plistPath,
      readFileSync(plistPath, 'utf8').replace('<string>12.0</string>', `<string>${current}</string>`),
    );
    const result = assembleMacBundle({
      root,
      electronApp,
      outDir: path.join(base, `out-${current}`),
      version: '2.0.0-beta.17',
      icon: REAL_ICNS,
    });
    const xml = readFileSync(path.join(result.appPath, 'Contents', 'Info.plist'), 'utf8');
    assert.equal(readPlistValue(xml, 'LSMinimumSystemVersion'), expected);
  }
});

function extractIcnsPng(buffer, type) {
  const entry = readIcnsEntries(buffer).find((item) => item.type === type);
  return entry ? Buffer.from(entry.data) : Buffer.alloc(0);
}

test('打包工具参数与冒烟判定：codesign ad-hoc / ditto 保留符号链接 / hdiutil UDZO；133 提示 Helper', (t) => {
  assert.deepEqual(macArtifactNames('2.0.0-beta.17', 'arm64'), {
    app: 'iColink.app',
    zip: 'icolink-2.0.0-beta.17-mac-arm64.zip',
    dmg: 'icolink-2.0.0-beta.17-mac-arm64.dmg',
  });
  assert.ok(signArgs('C:/x/iColink.app').includes('--sign'));
  assert.equal(signArgs('x')[signArgs('x').indexOf('--sign') + 1], '-');
  const z = zipArgs('/dist/iColink.app', '/dist/a.zip');
  assert.ok(z.includes('--keepParent') && z.includes('--sequesterRsrc'));
  const d = dmgArgs('/stage', '/dist/a.dmg');
  assert.ok(d.includes('UDZO') && d.includes('-srcfolder'));

  // runTool 成功 / 失败 / 启动失败的判定
  const okRun = runTool('x', ['a'], { spawnImpl: () => ({ status: 0 }) });
  assert.equal(okRun.status, 0);
  assert.throws(() => runTool('x', ['a'], { spawnImpl: () => ({ status: 2 }) }), /退出码 2/);
  assert.throws(() => runTool('x', ['a'], { spawnImpl: () => ({ error: new Error('ENOENT') }) }), /无法启动/);

  // argValue：下一个 token 仍是 --flag 时不把它当值，避免 `--out --app-only` 写到名为 --app-only 的目录。
  assert.equal(argValue('out', 'fallback', ['node', 'script', '--out', '--app-only']), 'fallback');
  assert.equal(argValue('out', 'fallback', ['node', 'script', '--out']), 'fallback');
  assert.equal(argValue('out', 'fallback', ['node', 'script', '--out', 'dist']), 'dist');
  assert.equal(argValue('missing', 'fallback', ['node', 'script']), 'fallback');

  // codesign --verify 参数与结果判定
  const verifyArgs = codesignVerifyArgs('/x/iColink.app');
  assert.deepEqual(verifyArgs.slice(0, 3), ['--verify', '--deep', '--strict']);
  assert.equal(verifyArgs[3], path.resolve('/x/iColink.app'));
  const sigCalls = [];
  const sigOk = verifySignature(fakeAppPathForVerify(), {
    platform: 'darwin',
    exists: () => true,
    spawn: (command, args, options) => {
      sigCalls.push({ command, args, options });
      return { status: 0 };
    },
  });
  assert.equal(sigOk.ok, true);
  assert.equal(sigCalls[0].command, '/usr/bin/codesign');
  assert.deepEqual(sigCalls[0].args.slice(0, 3), ['--verify', '--deep', '--strict']);
  const sigBad = verifySignature(fakeAppPathForVerify(), {
    platform: 'darwin',
    exists: () => true,
    spawn: () => ({ status: 1, stderr: 'code object is not signed at all' }),
  });
  assert.equal(sigBad.ok, false);
  assert.match(sigBad.reason, /codesign 校验未通过/);
  assert.equal(verifySignature('x', { platform: 'win32' }).skipped, true);

  // launchSmoke：只在 darwin 真跑；最小环境 / 隔离 HOME / cwd '/' / SIGKILL；133 提示 Helper。
  const fakeApp = path.join(tempDir(t), 'iColink.app');
  writeFile(path.join(fakeApp, 'Contents', 'MacOS', 'iColink'), 'bin');
  const calls = [];
  const smoke = (result, platform = 'darwin') =>
    launchSmoke(fakeApp, {
      platform,
      exists: () => true,
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return result;
      },
    });
  assert.equal(smoke({ status: 0 }).ok, true);
  assert.equal(calls[0].args[0], '--smoke-exit');
  assert.match(calls[0].args[1], /^--user-data-dir=.+userdata$/);
  assert.equal(calls[0].options.cwd, '/');
  assert.equal(calls[0].options.killSignal, 'SIGKILL');
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
  assert.equal(calls[0].options.env.SSH_AUTH_SOCK, undefined);
  assert.equal(calls[0].options.env.ICOLINK_TOKEN, undefined);
  assert.equal(calls[0].options.env.ICOLINK_NO_LOGIN_SHELL, '1');
  assert.notEqual(calls[0].options.env.HOME, process.env.HOME);
  // 冒烟结束（含异常退出）后隔离 HOME 应被清理
  assert.equal(existsSync(calls[0].options.env.HOME), false);
  const crash = smoke({ status: 133, signal: null, stderr: '' });
  assert.equal(crash.ok, false);
  assert.match(crash.reason, /Helper/);
  assert.equal(existsSync(calls[1].options.env.HOME), false);
  const trap = smoke({ status: null, signal: 'SIGTRAP', stderr: '' });
  assert.equal(trap.ok, false);
  assert.match(trap.reason, /133 \/ SIGTRAP/);
  const timeout = smoke({ status: null, error: { code: 'ETIMEDOUT' }, stderr: '' });
  assert.equal(timeout.ok, false);
  assert.match(timeout.reason, /没有退出/);
  const skipped = smoke({ status: 0 }, 'win32');
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, true);
  // 缺少可执行文件的快速失败
  const missing = launchSmoke(path.join(tempDir(t), 'nope.app'), { platform: 'darwin' });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /缺少可执行文件/);

  // 参数解析用显式循环：--root 的值即使与目标/flag 重名也不会误判位置参数。
  assert.deepEqual(parseVerifyArgs(['--launch', 'dist/mac/iColink.app', '--root', '.']), {
    target: 'dist/mac/iColink.app',
    root: path.resolve('.'),
    launch: true,
  });
  assert.equal(parseVerifyArgs(['--root', '.', './iColink.app', '.']).target, './iColink.app');
  assert.equal(parseVerifyArgs(['--root']).target, '');
  assert.equal(parseVerifyArgs([]).launch, false);

  // buildMacArtifacts 对 outRoot 本身先做安全校验：--out /Applications 不能进入组装。
  assert.throws(() => buildMacArtifacts({ root: ROOT, outRoot: '/Applications' }), /系统或应用程序目录/);
});

function fakeAppPathForVerify() {
  return path.join(os.tmpdir(), 'icolink-verify-fake.app');
}
