/**
 * 分流、安装落点、挑成品、删除边界。
 *
 * 这几处是本次改动的真正回归点，却都不在「写快捷方式」那个函数里：
 * 分流决定了 `--write-shortcut` 会不会漏进正常启动；落点决定了成品装到哪；
 * 挑成品决定了会不会执行一个链接/空壳；assertSafeOut 决定了 `--out` 能不能
 * 把别的东西删掉。依赖全部注入，不建大目录也不真删东西。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { routeMode } from '../desktop/mode.js';
import { defaultInstallDir, EXE_NAME, resolveInstallDir } from '../scripts/install-layout.mjs';
import { resolveRunner } from '../scripts/install-shortcut.mjs';
import { assertSafeOut } from '../scripts/package-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t, prefix = 'icolink-install-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 假装这是一个普通文件（不是链接、也不是目录）。 */
const plainFile = () => ({ isFile: () => true, isSymbolicLink: () => false });

/* ── 分流 ───────────────────────────────────────────────── */

test('--write-shortcut 压过单实例锁，而且压根不去取锁', () => {
  const acquire = () => {
    throw new Error('这条路径不该碰单实例锁');
  };
  assert.equal(routeMode(['icolink.exe', '--write-shortcut'], acquire), 'shortcut');
});

test('拿到锁就正常启动，拿不到就交棒给已有实例', () => {
  assert.equal(
    routeMode(['icolink.exe'], () => true),
    'boot',
  );
  assert.equal(
    routeMode(['icolink.exe'], () => false),
    'delegate',
  );
});

test('别的开关不影响分流：--dev 仍然是正常启动', () => {
  assert.equal(
    routeMode(['icolink.exe', '--dev'], () => true),
    'boot',
  );
  assert.equal(
    routeMode(['icolink.exe', '--dev'], () => false),
    'delegate',
  );
});

/* ── 落点 ───────────────────────────────────────────────── */

// 落点规则本身是 Windows 语义：`C:\...` 在 POSIX 上不是绝对路径，UNC 与 `\\?\`
// 前缀也只有 Windows 会解析。不加守卫就会在 macOS / Linux 的 CI 上把「实现正确」
// 判成「测试失败」——之前就是这样红的。
const onlyWindows = process.platform === 'win32' ? false : '落点规则是 Windows 语义';
const onlyPosix = process.platform === 'win32' ? '该用例只在 POSIX 上有意义' : false;

test('默认落点在用户目录，不在项目里', { skip: onlyWindows }, () => {
  const dir = defaultInstallDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' });
  // 用 win32 版本拼期望值：这条即使被人误删 skip，也不会在别的平台上悄悄漂移。
  assert.equal(dir, path.win32.join('C:\\Users\\x\\AppData\\Local', 'Programs', 'icolink'));
});

test('LOCALAPPDATA 缺失或是相对路径时不瞎猜，直接报错让人给 --out', () => {
  assert.equal(defaultInstallDir({}), '');
  assert.equal(defaultInstallDir({ LOCALAPPDATA: 'relative\\path' }), '');
  assert.throws(() => resolveInstallDir([], {}), /LOCALAPPDATA 不可用/);
  assert.throws(() => resolveInstallDir([], { LOCALAPPDATA: '.' }), /LOCALAPPDATA 不可用/);
});

test('--out 优先于默认落点', { skip: onlyWindows }, () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
  assert.equal(
    resolveInstallDir(['--out', 'D:\\Apps\\icolink'], env),
    path.win32.resolve('D:\\Apps\\icolink'),
  );
});

test('--out 不允许网络路径、设备路径、盘符根', { skip: onlyWindows }, () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
  assert.throws(() => resolveInstallDir(['--out', '\\\\server\\share\\app'], env), /网络路径或设备路径/);
  assert.throws(() => resolveInstallDir(['--out', '\\\\?\\C:\\Apps\\icolink'], env), /网络路径或设备路径/);
  assert.throws(() => resolveInstallDir(['--out', 'C:\\'], env), /盘符根/);
  assert.throws(() => resolveInstallDir(['--out', 'relative\\app'], env), /必须是绝对路径/);
});

test('--out 后面紧跟另一个开关时当作没给值，别把 --name 当目录名', { skip: onlyWindows }, () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
  const expected = path.win32.join(env.LOCALAPPDATA, 'Programs', 'icolink');
  assert.equal(resolveInstallDir(['--out', '--name', 'x'], env), expected);
  assert.equal(resolveInstallDir(['--out'], env), expected);
});

// POSIX 的对称覆盖：不能让「加了 Windows 守卫」变成「这一块在 Linux/macOS 上没人管」。
test('--out 在 POSIX 上同样拒绝相对路径与文件系统根', { skip: onlyPosix }, () => {
  const env = { LOCALAPPDATA: '/home/x/.local/share' };
  assert.equal(resolveInstallDir(['--out', '/opt/icolink'], env), '/opt/icolink');
  assert.throws(() => resolveInstallDir(['--out', '/'], env), /不能是盘符根/, '根目录不能当安装目录');
  assert.throws(() => resolveInstallDir(['--out', 'relative/app'], env), /必须是绝对路径/);
  // 默认落点在 POSIX 上要真的拼出 POSIX 路径，而不是退回空串。
  assert.equal(defaultInstallDir(env), path.posix.join('/home/x/.local/share', 'Programs', 'icolink'));
});

/* ── 挑成品 ─────────────────────────────────────────────── */

test('装了成品就用它，appRoot 跟着指到 resources/app，cwd 用安装目录', () => {
  const installDir = path.join('C:\\Users\\x\\AppData\\Local', 'Programs', 'icolink');
  const runner = resolveRunner({ installDir, exists: () => true, stat: plainFile });
  assert.equal(runner.exe, path.join(installDir, EXE_NAME));
  assert.equal(runner.appRoot, path.join(installDir, 'resources', 'app'));
  assert.equal(runner.installDir, installDir);
});

test('没装成品就返回 null：宁可报错，也不写一个指向 electron.exe 的假快捷方式', () => {
  assert.equal(resolveRunner({ installDir: 'C:\\nowhere', exists: () => false, stat: plainFile }), null);
  assert.equal(resolveRunner({ installDir: '', exists: () => true, stat: plainFile }), null);
});

test('exe 是符号链接或目录时不执行它', () => {
  const installDir = 'C:\\somewhere';
  const link = () => ({ isFile: () => true, isSymbolicLink: () => true });
  const dir = () => ({ isFile: () => false, isSymbolicLink: () => false });
  assert.equal(resolveRunner({ installDir, exists: () => true, stat: link }), null);
  assert.equal(resolveRunner({ installDir, exists: () => true, stat: dir }), null);
});

/* ── 删除边界 ───────────────────────────────────────────── */

test('拒绝装到项目目录里', () => {
  assert.throws(() => assertSafeOut(ROOT), /拒绝装到项目目录里/);
  assert.throws(() => assertSafeOut(path.join(ROOT, 'dist', 'icolink')), /拒绝装到项目目录里/);
});

test('项目内以两个点开头的目录也算「里面」：`!rel.startsWith("..")` 那种写法会放过它', () => {
  // path.relative(ROOT, ROOT + '\\..foo') === '..foo'，不修 inside() 就会当成外部
  assert.throws(() => assertSafeOut(`${ROOT}${path.sep}..foo`), /拒绝装到项目目录里/);
});

test('拒绝清空不像本脚本装出来的目录', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'keep.txt'), '重要内容');
  assert.throws(() => assertSafeOut(dir), /拒绝清空/);
});

test('只有 version 或只有 exe 都不算本脚本的安装目录', (t) => {
  const onlyVersion = tempDir(t, 'icolink-ver-');
  writeFileSync(path.join(onlyVersion, 'version'), '45.6.1');
  assert.throws(() => assertSafeOut(onlyVersion), /拒绝清空/);

  const onlyExe = tempDir(t, 'icolink-exe-');
  writeFileSync(path.join(onlyExe, EXE_NAME), '');
  assert.throws(() => assertSafeOut(onlyExe), /拒绝清空/);
});

test('两份印记齐全才认，空目录也直接放行', (t) => {
  const ok = tempDir(t, 'icolink-ok-');
  writeFileSync(path.join(ok, 'version'), '45.6.1');
  writeFileSync(path.join(ok, EXE_NAME), '');
  assert.doesNotThrow(() => assertSafeOut(ok));

  const empty = tempDir(t, 'icolink-empty-');
  assert.doesNotThrow(() => assertSafeOut(empty));
});

test('用户数据根目录本身不能当安装目录，但它下面的 Programs 可以', () => {
  const local = process.env.LOCALAPPDATA;
  // 这台机器上 %LOCALAPPDATA% / Windows 一定存在，缺了说明环境异常，直接跳过而不是假装通过。
  if (!local) return;
  assert.throws(() => assertSafeOut(path.resolve(local)), /用户数据根目录本身/);
  // 默认落点就在它下面，必须放行——否则正常安装会被自己的护栏挡住。
  assert.doesNotThrow(() => assertSafeOut(path.join(local, 'Programs', 'icolink')));
});

test('系统目录里一律不装', () => {
  const systemRoot = process.env.SystemRoot || process.env.windir;
  if (!systemRoot) return;
  assert.throws(() => assertSafeOut(path.join(systemRoot, 'icolink')), /系统目录/);
  assert.throws(() => assertSafeOut(path.join(systemRoot, 'System32', 'icolink')), /系统目录/);
});
