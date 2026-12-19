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
  fallbackBinDirs,
  findExecutable,
  loginShellPath,
  mergePathValues,
  parseMarkedPath,
  withSearchPath,
} from '../src/path-env.js';

function tempDir(t, prefix = 'icolink-path-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('macOS 常见安装落点（用户级、Homebrew、nvm/fnm/volta/pnpm）都被收进搜索路径', (t) => {
  const home = tempDir(t);
  const wanted = [
    path.join(home, '.local', 'bin'),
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
  assert.deepEqual(fallbackBinDirs({ platform: 'win32', home, env: {} }), []);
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
    // Windows 上没有 POSIX 执行位语义：按顺序取第一个存在的文件。
    assert.equal(found, path.join(bin1, 'mytool'));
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

test('withSearchPath 在 POSIX 保留原 PATH 在最前；Windows 原样返回', (t) => {
  if (process.platform === 'win32') {
    const env = { PATH: 'C:/Windows' };
    assert.deepEqual(withSearchPath(env), env);
    return;
  }
  const bin = tempDir(t);
  const result = withSearchPath(
    { PATH: bin, FOO: 'bar' },
    { env: { PATH: bin, ICOLINK_NO_LOGIN_SHELL: '1' } },
  );
  assert.equal(result.FOO, 'bar');
  const segments = result.PATH.split(path.delimiter);
  assert.equal(segments[0], bin, '原 PATH 必须在最前面');
  assert.ok(segments.length >= 1);
});
