/* POSIX 搜索路径补全的回归测试（macOS 漏检修复）。
 *
 * macOS GUI 进程继承的 PATH 只有系统目录，Homebrew / npm -g / nvm / volta 装的
 * CLI 一个都找不到；npm 装的脚本还依赖 PATH 里有 node。这里用临时目录模拟
 * 各种安装落点，钉住「常见目录会被收进搜索路径」与「按顺序找可执行文件」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PATH_MARKER,
  clearSearchPathCache,
  fallbackBinDirs,
  findExecutable,
  loginShellPath,
  mergePathValues,
  parseMarkedPath,
  searchPath,
  withSearchPath,
} from '../src/path-env.js';

function tempDir(t, prefix = 'icolink-path-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('macOS 常见安装落点（用户级、Homebrew、nvm/fnm/volta/pnpm）都被收进搜索路径', (t) => {
  const home = tempDir(t);
  const wanted = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin'),
    path.join(home, '.fnm', 'node-versions', 'v20.1.0', 'installation', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.asdf', 'shims'),
  ];
  for (const dir of wanted) mkdirSync(dir, { recursive: true });
  const dirs = fallbackBinDirs({ platform: 'darwin', home, env: {} });
  for (const dir of wanted) assert.ok(dirs.includes(dir), `应包含 ${dir}`);
  // 多个 nvm 版本按名称倒序：新版本在前（决定 PATH 里的优先级）。
  const older = path.join(home, '.nvm', 'versions', 'node', 'v18.0.0', 'bin');
  mkdirSync(older, { recursive: true });
  const ordered = fallbackBinDirs({ platform: 'darwin', home, env: {} });
  assert.ok(ordered.indexOf(wanted[2]) < ordered.indexOf(older), '新版本应排在旧版本前面');
});

test('NVM_DIR 覆盖默认 nvm 目录；Windows 平台不返回 POSIX 目录', (t) => {
  const home = tempDir(t);
  const custom = path.join(tempDir(t, 'icolink-nvm-'), 'versions', 'node', 'v24.0.0', 'bin');
  mkdirSync(custom, { recursive: true });
  const dirs = fallbackBinDirs({
    platform: 'darwin',
    home,
    env: { NVM_DIR: path.resolve(custom, '..', '..', '..', '..') },
  });
  assert.ok(dirs.includes(custom), '应尊重 NVM_DIR');
  const winDirs = fallbackBinDirs({ platform: 'win32', home, env: {} });
  assert.ok(
    !winDirs.includes('/usr/bin') && !winDirs.includes('/opt/homebrew/bin'),
    'Windows 不返回 POSIX 目录',
  );
  assert.deepEqual(winDirs, [], '临时 home 下没有存在的 Windows 候选目录');
});

test('findExecutable 按 PATH 顺序找可执行文件，跳过不可执行文件与目录', (t) => {
  const bin1 = tempDir(t, 'icolink-bin1-');
  const bin2 = tempDir(t, 'icolink-bin2-');
  writeFileSync(path.join(bin1, 'mytool'), '#!/bin/sh\n', 'utf8');
  writeFileSync(path.join(bin2, 'mytool'), '#!/bin/sh\n', 'utf8');
  mkdirSync(path.join(bin2, 'only-dir'));
  chmodSync(path.join(bin2, 'mytool'), 0o755);
  const pathValue = [bin1, bin2].join(path.delimiter);
  const found = findExecutable('mytool', { platform: process.platform, pathValue });
  if (process.platform === 'win32') {
    // Windows 上没有 POSIX 执行位语义，按 PATHEXT 的扩展名找；裸文件名不算可执行文件。
    writeFileSync(path.join(bin1, 'mytool.cmd'), '@echo off\r\n', 'utf8');
    writeFileSync(path.join(bin2, 'mytool.cmd'), '@echo off\r\n', 'utf8');
    assert.equal(
      findExecutable('mytool', { platform: 'win32', pathValue, pathext: '.CMD;.EXE' }),
      path.join(bin1, 'mytool.cmd'),
      '按 PATH 顺序取第一个带可拉起扩展名的文件',
    );
  } else {
    chmodSync(path.join(bin1, 'mytool'), 0o644);
    assert.equal(found, path.join(bin2, 'mytool'), '不可执行的第一份应被跳过');
    assert.equal(
      findExecutable('only-dir', { platform: process.platform, pathValue }),
      null,
      '目录不是可执行文件',
    );
    assert.equal(findExecutable('missing-tool', { platform: process.platform, pathValue }), null);
    const abs = path.join(bin2, 'mytool');
    assert.equal(findExecutable(abs, { platform: process.platform, pathValue: '' }), abs);
  }
});

test('Windows 平台按 PATHEXT 补扩展名', (t) => {
  if (process.platform !== 'win32') return;
  const bin = tempDir(t, 'icolink-winbin-');
  writeFileSync(path.join(bin, 'mytool.cmd'), '@echo off\r\n', 'utf8');
  const found = findExecutable('mytool', {
    platform: 'win32',
    pathValue: bin,
    pathext: '.CMD;.EXE',
  });
  assert.equal(found, path.join(bin, 'mytool.cmd'));
});

test('Windows 上裸同名脚本不算可执行文件：与 .cmd 并存时选 .cmd，只有裸名时不命中', (t) => {
  const bin = tempDir(t, 'icolink-winbare-');
  // npm 全局目录的真实形态：tool（bash 脚本）、tool.cmd、tool.ps1 并存。
  writeFileSync(path.join(bin, 'tool'), '#!/usr/bin/env bash\n', 'utf8');
  writeFileSync(path.join(bin, 'tool.cmd'), '@echo off\r\n', 'utf8');
  writeFileSync(path.join(bin, 'tool.ps1'), 'Write-Output 1\n', 'utf8');
  const found = findExecutable('tool', {
    platform: 'win32',
    pathValue: bin,
    pathext: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
  });
  assert.equal(found, path.join(bin, 'tool.cmd'), '不能挑到裸的 bash 脚本或 .ps1');
  const onlyBare = tempDir(t, 'icolink-winbare2-');
  writeFileSync(path.join(onlyBare, 'tool'), '#!/bin/sh\n', 'utf8');
  assert.equal(
    findExecutable('tool', { platform: 'win32', pathValue: onlyBare }),
    null,
    '裸文件 CreateProcess 起不来，应报未安装而不是自检失败',
  );
});

test('登录 shell 的 PATH 只认标记行，忽略 rc 文件打印的横幅', () => {
  const text = [
    'Welcome to zsh!',
    `${PATH_MARKER}/opt/homebrew/bin:/usr/local/bin`,
    'some trailing noise',
  ].join('\n');
  assert.equal(parseMarkedPath(text), '/opt/homebrew/bin:/usr/local/bin');
  assert.equal(parseMarkedPath('no marker here'), '');
});

test('loginShellPath 调登录 shell 取 PATH；失败/超时返回空串', () => {
  let seen = null;
  const ok = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh', ICOLINK_TEST_LOGIN_SHELL: '1' },
    spawn: (shell, args) => {
      seen = { shell, args };
      return {
        status: 0,
        stdout: `banner\n${PATH_MARKER}/Users/me/.local/bin:/opt/homebrew/bin\n`,
        stderr: '',
      };
    },
  });
  assert.equal(ok, '/Users/me/.local/bin:/opt/homebrew/bin');
  assert.equal(seen.shell, '/bin/zsh');
  assert.equal(seen.args[0], '-ilc');

  const failed = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh', ICOLINK_TEST_LOGIN_SHELL: '1' },
    spawn: () => ({ status: null, error: new Error('ETIMEDOUT'), stdout: '' }),
  });
  assert.equal(failed, '');
  assert.equal(loginShellPath({ platform: 'win32', env: {}, spawn: () => ({}) }), '');
});

test('mergePathValues 去空去重且保持先后顺序', () => {
  assert.equal(mergePathValues('/a:/b', '/b:/c::/d', ':'), '/a:/b:/c:/d');
  assert.equal(mergePathValues('', '/x:/y', ':'), '/x:/y');
});

test('withSearchPath 保留原 PATH 在最前，并把存在的补全目录追加在后面（两平台一致）', (t) => {
  const home = tempDir(t, 'icolink-home-');
  const bin = tempDir(t, 'icolink-bin-');
  const extra = path.join(home, '.deno', 'bin');
  mkdirSync(extra, { recursive: true });
  const result = withSearchPath(
    { PATH: bin, FOO: 'bar' },
    { home, env: { PATH: bin, ICOLINK_NO_LOGIN_SHELL: '1' } },
  );
  assert.equal(result.FOO, 'bar');
  const segments = result.PATH.split(path.delimiter);
  assert.equal(segments[0], bin, '原 PATH 必须在最前面');
  assert.ok(segments.indexOf(extra) > 0, '补全目录应追加在原 PATH 之后');
});

test('Windows 常见安装落点（npm、pnpm、cargo、scoop、WindowsApps、WinGet、pip --user）在存在时被收进搜索路径', (t) => {
  const home = tempDir(t, 'icolink-winhome-');
  const env = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  };
  const wanted = [
    path.join(env.APPDATA, 'npm'),
    path.join(env.LOCALAPPDATA, 'pnpm'),
    path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
    path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps'),
    path.join(env.APPDATA, 'Python', 'Python311', 'Scripts'),
    path.join(env.APPDATA, 'Python', 'Python313', 'Scripts'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, 'scoop', 'shims'),
  ];
  for (const dir of wanted) mkdirSync(dir, { recursive: true });
  // 有 Python 目录但没有 Scripts 的版本、以及名字不是 Python<数字> 的目录（即使有 Scripts），
  // 都不该被收进来。
  mkdirSync(path.join(env.APPDATA, 'Python', 'Python312'), { recursive: true });
  mkdirSync(path.join(env.APPDATA, 'Python', 'Backup', 'Scripts'), { recursive: true });
  const dirs = fallbackBinDirs({ platform: 'win32', home, env });
  for (const dir of wanted) assert.ok(dirs.includes(dir), `应包含 ${dir}`);
  assert.ok(!dirs.includes(path.join(env.APPDATA, 'Python', 'Python312', 'Scripts')));
  assert.ok(!dirs.includes(path.join(env.APPDATA, 'Python', 'Backup', 'Scripts')));
  // Python 多版本并存时新版本排在前面（与 Node 版本管理器同一约定）。
  assert.ok(
    dirs.indexOf(path.join(env.APPDATA, 'Python', 'Python313', 'Scripts')) <
      dirs.indexOf(path.join(env.APPDATA, 'Python', 'Python311', 'Scripts')),
  );
  // 存在但不在候选表里的目录、以及候选但没创建的目录，都不该出现（PATH 不该越拼越长）。
  assert.ok(!dirs.includes(path.join(env.LOCALAPPDATA, 'Yarn', 'bin')));
  assert.ok(!dirs.includes(path.join(home, '.deno', 'bin')));
});

test('searchPath 在 Windows 也合并「PATH + 常见目录」', (t) => {
  if (process.platform !== 'win32') return;
  t.after(() => clearSearchPathCache());
  const home = tempDir(t, 'icolink-winhome2-');
  const env = {
    PATH: 'C:/Windows',
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  };
  const npmDir = path.join(env.APPDATA, 'npm');
  mkdirSync(npmDir, { recursive: true });
  const segments = searchPath({ platform: 'win32', home, env, refresh: true }).split(path.delimiter);
  assert.equal(segments[0], 'C:/Windows', '原 PATH 必须在最前面');
  assert.ok(segments.includes(npmDir), '常见目录应被追加');
});
