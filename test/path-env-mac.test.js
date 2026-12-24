/* macOS 搜索路径补全的回归测试（Windows 上也能用 darwin mock 跑）。
 *
 * 覆盖：Homebrew / npm / nvm / fnm / Codex 独立安装等常见目录；版本目录按数值
 * 排序而不是字典序；登录 shell 只认 POSIX shell 且超时硬杀；带空格路径与符号链接
 * 可执行文件；Windows 列表不回归。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PATH_MARKER,
  clearSearchPathCache,
  fallbackBinDirs,
  findExecutable,
  loginShellPath,
  mergePathValues,
  searchPath,
  searchPathCacheKey,
  shellProbeEnv,
  trustedShell,
  withSearchPath,
} from '../src/path-env.js';

function tempDir(t, prefix = 'icolink-macpath-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('macOS 常见安装落点：Homebrew / 用户 bin / Codex 独立安装 / npm 全局都被收录', (t) => {
  const home = tempDir(t);
  const homeDirs = [
    ['.local', 'bin'],
    ['bin'],
    ['.npm-global', 'bin'],
    ['.npm-packages', 'bin'],
    ['.volta', 'bin'],
    ['.bun', 'bin'],
    ['.cargo', 'bin'],
    ['.codex', 'bin'],
    ['.codex', 'packages', 'standalone', 'current', 'bin'],
    ['.opencode', 'bin'],
    ['Library', 'pnpm'],
    ['.local', 'share', 'pnpm'],
    ['Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'],
    ['.nodenv', 'shims'],
  ];
  const wanted = [];
  for (const parts of homeDirs) {
    const dir = path.join(home, ...parts);
    mkdirSync(dir, { recursive: true });
    wanted.push(dir);
  }
  const fixed = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/opt/homebrew/opt/node/bin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/usr/local/opt/node/bin',
    '/opt/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const fake = new Set(fixed);
  const dirs = fallbackBinDirs({
    platform: 'darwin',
    home,
    env: {},
    exists: (dir) => fake.has(dir) || existsSync(dir),
  });
  for (const dir of [...wanted, ...fixed]) assert.ok(dirs.includes(dir), `应包含 ${dir}`);
});

test('nvm / fnm 多版本按数值倒序：v22 排在 v9 前（旧字典序会挑到过旧的 node）', (t) => {
  const home = tempDir(t);
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  const v22 = path.join(nvm, 'v22.1.0', 'bin');
  const v9 = path.join(nvm, 'v9.11.2', 'bin');
  const v18 = path.join(nvm, 'v18.20.0', 'bin');
  for (const dir of [v22, v9, v18]) mkdirSync(dir, { recursive: true });
  const fnm = path.join(home, '.fnm', 'node-versions');
  const fnm22 = path.join(fnm, 'v22.5.0', 'installation', 'bin');
  const fnm8 = path.join(fnm, 'v8.17.0', 'installation', 'bin');
  for (const dir of [fnm22, fnm8]) mkdirSync(dir, { recursive: true });

  const dirs = fallbackBinDirs({ platform: 'darwin', home, env: {} });
  const indexOf = (dir) => dirs.indexOf(dir);
  assert.ok(indexOf(v22) !== -1 && indexOf(v9) !== -1 && indexOf(v18) !== -1);
  assert.ok(indexOf(v22) < indexOf(v18), 'v22 应在 v18 前');
  assert.ok(indexOf(v18) < indexOf(v9), 'v18 应在 v9 前（按数值而不是首字符）');
  assert.ok(indexOf(fnm22) !== -1 && indexOf(fnm22) < indexOf(fnm8), 'fnm 版本也按数值排序');
});

test('Windows 补全列表保持原样：不混入 macOS 目录，也不含新增的 POSIX 用户目录', (t) => {
  const home = tempDir(t);
  const env = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  };
  const dirs = fallbackBinDirs({ platform: 'win32', home, env, exists: () => true });
  assert.ok(dirs.includes(path.join(env.APPDATA, 'npm')));
  assert.ok(dirs.includes(path.join(env.LOCALAPPDATA, 'pnpm')));
  assert.ok(dirs.includes(path.join(home, '.local', 'bin')));
  assert.ok(!dirs.includes('/opt/homebrew/bin'), 'Windows 不应出现 Homebrew 目录');
  assert.ok(!dirs.includes('/usr/bin'), 'Windows 不应追加 POSIX 系统目录');
  assert.ok(!dirs.includes(path.join(home, '.codex', 'packages', 'standalone', 'current', 'bin')));
  assert.ok(!dirs.includes(path.join(home, '.npm-packages', 'bin')));
});

test('登录 shell 只接受 POSIX 兼容 shell：fish / csh 被跳过，darwin 兜底 /bin/zsh', () => {
  const calls = [];
  const spawn = (shell, args, options) => {
    calls.push({ shell, args, options });
    return { status: 0, stdout: `\n${PATH_MARKER}/opt/homebrew/bin:/Users/me/.local/bin\n` };
  };
  for (const shell of ['/opt/homebrew/bin/fish', '/bin/csh', '/bin/tcsh', 'relative/zsh', '']) {
    calls.length = 0;
    const got = loginShellPath({
      platform: 'darwin',
      env: { SHELL: shell, ICOLINK_TEST_LOGIN_SHELL: '1' },
      spawn,
    });
    assert.equal(got, '/opt/homebrew/bin:/Users/me/.local/bin');
    assert.equal(calls[0].shell, '/bin/zsh', `SHELL=${shell} 应跳过并回落 /bin/zsh`);
  }
  calls.length = 0;
  loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/bash', ICOLINK_TEST_LOGIN_SHELL: '1' },
    spawn,
  });
  assert.equal(calls[0].shell, '/bin/bash', '合法的 POSIX SHELL 优先');
  assert.equal(calls[0].args[0], '-ilc');
  assert.ok(
    calls[0].options.timeout > 0 && calls[0].options.timeout <= 2000,
    '必须有短超时，rc 卡住不能拖住应用',
  );
  assert.equal(calls[0].options.killSignal, 'SIGKILL', '忽略 SIGTERM 的 rc 也要能收掉');
  assert.equal(calls[0].options.cwd, '/');
  assert.ok(calls[0].options.maxBuffer > 0 && calls[0].options.maxBuffer <= 256 * 1024);
});

test('findExecutable：带空格目录、符号链接、X_OK 与 PATH 顺序', (t) => {
  const base = tempDir(t);
  const spaced = path.join(base, 'Home Brew', 'bin');
  const second = path.join(base, 'other bin');
  mkdirSync(spaced, { recursive: true });
  mkdirSync(second, { recursive: true });
  const name = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const firstFile = path.join(spaced, name);
  const secondFile = path.join(second, name);
  const body = process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n';
  writeFileSync(firstFile, body, 'utf8');
  writeFileSync(secondFile, body, 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(firstFile, 0o755);
    chmodSync(secondFile, 0o755);
  }
  const pathValue = [spaced, second].join(process.platform === 'win32' ? ';' : ':');
  assert.equal(
    findExecutable('codex', { platform: process.platform, pathValue }),
    firstFile,
    '带空格的目录应按 PATH 顺序命中',
  );

  // 符号链接（Homebrew / Codex 独立安装常见形态）：应解析到可执行目标。
  const realDir = path.join(base, 'real');
  mkdirSync(realDir, { recursive: true });
  const realFile = path.join(realDir, name);
  writeFileSync(realFile, body, 'utf8');
  if (process.platform !== 'win32') chmodSync(realFile, 0o755);
  const linkDir = path.join(base, 'links');
  mkdirSync(linkDir, { recursive: true });
  const linkFile = path.join(linkDir, name);
  try {
    symlinkSync(realFile, linkFile, 'file');
  } catch {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }
  assert.equal(findExecutable('codex', { platform: process.platform, pathValue: linkDir }), linkFile);

  // 悬空链接（桌面版升级后旧软链悬空）：不能被当成可执行文件，应继续往后找。
  const danglingDir = path.join(base, 'dangling');
  mkdirSync(danglingDir, { recursive: true });
  const dangling = path.join(danglingDir, name);
  try {
    symlinkSync(path.join(base, 'missing-target'), dangling, 'file');
  } catch {
    return;
  }
  const ordered = [danglingDir, second].join(process.platform === 'win32' ? ';' : ':');
  assert.equal(
    findExecutable('codex', { platform: process.platform, pathValue: ordered }),
    secondFile,
    '悬空软链应跳过并继续查找后面的目录',
  );
});

test('mergePathValues 与 findExecutable 使用目标平台分隔符（POSIX 冒号 / Windows 分号）', () => {
  assert.equal(mergePathValues('/a:/b', '/b:/c', ':'), '/a:/b:/c');
  assert.equal(mergePathValues('C:\\a;C:\\b', 'C:\\b;C:\\c', ';'), 'C:\\a;C:\\b;C:\\c');
  // 空段与重复段被去掉，原有顺序不变。
  assert.equal(mergePathValues('/x::/y', '/y:/z:', ':'), '/x:/y:/z');
});

test('searchPath 缓存键与刷新：Windows 现有行为不回归', (t) => {
  if (process.platform !== 'win32') return;
  t.after(() => clearSearchPathCache());
  const home = tempDir(t, 'icolink-winsearch-');
  const env = {
    PATH: 'C:/Windows/System32',
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  };
  const npm = path.join(env.APPDATA, 'npm');
  mkdirSync(npm, { recursive: true });
  const value = searchPath({ platform: 'win32', home, env, refresh: true });
  const segments = value.split(';');
  assert.equal(segments[0], 'C:/Windows/System32');
  assert.ok(segments.includes(npm));
  const merged = withSearchPath({ PATH: 'C:/Windows/System32' }, { platform: 'win32', home, env });
  assert.equal(merged.PATH.split(';')[0], 'C:/Windows/System32');
});

test('H1：登录 shell 探测只收到最小非敏感环境（不传 API Key / SSH / 令牌 / 代理凭据）', () => {
  let seen = null;
  const env = {
    HOME: '/Users/mac',
    USER: 'mac',
    LOGNAME: 'mac',
    SHELL: '/bin/zsh',
    PATH: '/usr/bin:/bin',
    TERM: 'xterm-256color',
    LANG: 'zh_CN.UTF-8',
    ZDOTDIR: '/Users/mac/.config/zsh',
    NVM_DIR: '/Users/mac/.nvm',
    TMPDIR: '/tmp',
    CODEX_HOME: '/Users/mac/.codex',
    OPENAI_API_KEY: 'sk-sentinel-not-real',
    ANTHROPIC_API_KEY: 'sk-ant-sentinel-not-real',
    SSH_AUTH_SOCK: '/tmp/icolink-sentinel.sock',
    ICOLINK_TOKEN: 'icolink-sentinel-token',
    GIT_SSH_COMMAND: 'ssh -i sentinel',
    HTTP_PROXY: 'http://user:pass@proxy.invalid',
    AWS_SECRET_ACCESS_KEY: 'aws-sentinel',
    NODE_OPTIONS: '--require ./evil.js',
  };
  const got = loginShellPath({
    platform: 'darwin',
    env,
    spawn: (shell, args, options) => {
      seen = { shell, args, options };
      return { status: 0, stdout: `${PATH_MARKER}/opt/homebrew/bin\n` };
    },
  });
  assert.equal(got, '/opt/homebrew/bin');
  assert.ok(seen.options.env, 'spawn 必须显式传最小环境');
  for (const key of [
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'PATH',
    'TERM',
    'LANG',
    'ZDOTDIR',
    'NVM_DIR',
    'TMPDIR',
  ]) {
    assert.equal(seen.options.env[key], env[key], `应保留非敏感变量 ${key}`);
  }
  for (const key of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'SSH_AUTH_SOCK',
    'ICOLINK_TOKEN',
    'GIT_SSH_COMMAND',
    'HTTP_PROXY',
    'AWS_SECRET_ACCESS_KEY',
    'NODE_OPTIONS',
    'CODEX_HOME',
    'ICOLINK_NO_LOGIN_SHELL',
    'NODE_TEST_CONTEXT',
  ]) {
    assert.equal(seen.options.env[key], undefined, `敏感/控制变量 ${key} 不应传给登录 shell`);
  }
  assert.equal(JSON.stringify(seen.options.env).includes('sentinel'), false);
  assert.equal(JSON.stringify(seen.options.env).includes('pass@proxy'), false);
  const filtered = shellProbeEnv(env);
  assert.equal(filtered.HOME, env.HOME);
  assert.equal(filtered.OPENAI_API_KEY, undefined);
});

test('L2：trustedShell 只信 /bin、/usr/bin 下 root 属主的系统 shell；/tmp 与 Homebrew/local 均被拒绝', () => {
  const fake = (options = {}) => {
    const { file = true, mode = 0o755, uid = 0 } = options;
    return { isFile: () => file, mode, uid };
  };
  const base = { stat: () => fake(), getuid: () => 501 };
  assert.equal(trustedShell('/bin/zsh', { ...base, realpath: () => '/bin/zsh' }), '/bin/zsh');
  assert.equal(trustedShell('/usr/bin/bash', { ...base, realpath: () => '/usr/bin/bash' }), '/usr/bin/bash');
  assert.equal(trustedShell('/tmp/zsh', { ...base, realpath: () => '/tmp/zsh' }), '');
  assert.equal(trustedShell('/Users/me/bin/zsh', { ...base, realpath: () => '/Users/me/bin/zsh' }), '');
  assert.equal(trustedShell('/bin/malware', { ...base, realpath: () => '/bin/malware' }), '');
  for (const dir of ['/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin']) {
    assert.equal(
      trustedShell(`${dir}/zsh`, { ...base, realpath: () => `${dir}/zsh` }),
      '',
      `${dir} 不在系统可信目录白名单内`,
    );
  }
  assert.equal(
    trustedShell('/opt/homebrew/bin/fish', { ...base, realpath: () => '/opt/homebrew/bin/fish' }),
    '',
  );
  assert.equal(
    trustedShell('/bin/zsh', {
      ...base,
      realpath: () => '/bin/zsh',
      stat: () => fake({ mode: 0o775 }),
    }),
    '',
    'group/world 可写（g+w）应拒绝',
  );
  assert.equal(
    trustedShell('/bin/zsh', {
      ...base,
      realpath: () => '/bin/zsh',
      stat: () => fake({ mode: 0o757 }),
    }),
    '',
    'other 可写应拒绝',
  );
  assert.equal(
    trustedShell('/bin/zsh', {
      ...base,
      realpath: () => '/bin/zsh',
      stat: () => fake({ uid: 501 }),
    }),
    '',
    '非 root 属主应拒绝',
  );
  assert.equal(
    trustedShell('/bin/zsh', { ...base, realpath: () => '/bin/zsh', stat: () => fake({ mode: 0o644 }) }),
    '',
  );
  assert.equal(
    trustedShell('/bin/zsh', { ...base, realpath: () => '/bin/zsh', stat: () => fake({ file: false }) }),
    '',
  );
  assert.equal(
    trustedShell('/bin/zsh', {
      ...base,
      realpath: () => {
        throw new Error('ENOENT');
      },
    }),
    '',
    '不存在的候选应跳过',
  );
});

test('L2：shell 候选被校验跳过；spawn 失败 / 抛错 / 超时会继续尝试后续候选', () => {
  const calls = [];
  const spawn = (shell) => {
    calls.push(shell);
    if (calls.length === 1) return { status: null, error: new Error('ETIMEDOUT'), stdout: '' };
    return { status: 0, stdout: `${PATH_MARKER}/usr/local/bin\n` };
  };
  const got = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/tmp/fake/zsh' },
    spawn,
    shellCheck: (value) => (value === '/tmp/fake/zsh' ? '' : value),
  });
  assert.equal(got, '/usr/local/bin');
  assert.deepEqual(calls, ['/bin/zsh', '/bin/bash'], '坏候选被跳过，第一个失败后继续下一个');

  let attempts = 0;
  const got2 = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    spawn: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
      return { status: 0, stdout: `${PATH_MARKER}/opt/homebrew/bin\n` };
    },
  });
  assert.equal(got2, '/opt/homebrew/bin');
  assert.equal(attempts, 2);
});

test('L1：登录 shell 多候选共享总预算，首个候选超时后停止叠加等待', () => {
  let clock = 1000;
  const calls = [];
  const spawn = (shell, args, options) => {
    calls.push({ shell, timeout: options.timeout });
    clock += options.timeout + 5;
    const error = new Error('ETIMEDOUT');
    error.code = 'ETIMEDOUT';
    return { status: null, error, stdout: '' };
  };
  const got = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/tmp/fake/zsh' },
    timeoutMs: 2000,
    spawn,
    shellCheck: (value) => (value === '/tmp/fake/zsh' ? '' : value),
    now: () => clock,
  });
  assert.equal(got, '');
  assert.equal(calls.length, 1, '首个候选超时后不应再起后续 shell');
  assert.equal(calls[0].shell, '/bin/zsh');
  assert.equal(calls[0].timeout, 2000);

  // 第一个候选很快返回空 PATH（没超时），第二个候选只能拿剩余预算。
  let clock2 = 0;
  const timeouts = [];
  const spawn2 = (shell, args, options) => {
    timeouts.push(options.timeout);
    if (timeouts.length === 1) {
      clock2 += 1500;
      return { status: 0, stdout: '' };
    }
    clock2 += 600;
    return { status: 0, stdout: '' };
  };
  const got2 = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    timeoutMs: 2000,
    spawn: spawn2,
    shellCheck: (value) => value,
    now: () => clock2,
  });
  assert.equal(got2, '');
  assert.equal(timeouts.length, 2, '预算耗尽后第三个候选不再启动');
  assert.ok(timeouts[1] <= 500, `第二个候选只能用剩余预算，实际 ${timeouts[1]}`);
});

test('L7：shellProbeEnv 放行安全 PATH / 地区化变量，不放行密钥与令牌', () => {
  const env = {
    HOME: '/Users/mac',
    XDG_RUNTIME_DIR: '/run/user/501',
    LC_ADDRESS: 'zh_CN.UTF-8',
    LC_TELEPHONE: 'zh_CN.UTF-8',
    PNPM_HOME: '/Users/mac/Library/pnpm',
    FNM_DIR: '/Users/mac/.fnm',
    MISE_DATA_DIR: '/Users/mac/.local/share/mise',
    BUN_INSTALL: '/Users/mac/.bun',
    VOLTA_HOME: '/Users/mac/.volta',
    HOMEBREW_PREFIX: '/opt/homebrew',
    LC_SOMETHING_SECRET: 'should-not-pass',
    OPENAI_API_KEY: 'sk-sentinel-not-real',
    DEEPSEEK_API_KEY: 'sk-deepseek-sentinel',
    NPM_TOKEN: 'npm-sentinel',
    GITHUB_TOKEN: 'gh-sentinel',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    ICOLINK_TOKEN: 'icolink-sentinel',
    BLANK: '   ',
  };
  const got = shellProbeEnv(env);
  for (const key of [
    'HOME',
    'XDG_RUNTIME_DIR',
    'LC_ADDRESS',
    'LC_TELEPHONE',
    'PNPM_HOME',
    'FNM_DIR',
    'MISE_DATA_DIR',
    'BUN_INSTALL',
    'VOLTA_HOME',
    'HOMEBREW_PREFIX',
  ]) {
    assert.equal(got[key], env[key], `应放行 ${key}`);
  }
  for (const key of [
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'NPM_TOKEN',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
    'ICOLINK_TOKEN',
    'LC_SOMETHING_SECRET',
  ]) {
    assert.equal(got[key], undefined, `不应放行 ${key}`);
  }
  assert.equal(JSON.stringify(got).includes('sentinel'), false);
  const spaces = shellProbeEnv({ HOME: '   ', PATH: '/usr/bin' });
  assert.equal(spaces.HOME, undefined, '空白值按未设置处理');
});

test('L10/L6：搜索路径缓存键包含登录 shell 开关与 SHELL/NVM_DIR/ZDOTDIR/HOME/XDG 目录变量', () => {
  const base = { platform: 'darwin', home: '/Users/x', env: { PATH: '/usr/bin' } };
  const variations = [
    {},
    { ICOLINK_NO_LOGIN_SHELL: '1' },
    { NODE_TEST_CONTEXT: '1' },
    { ICOLINK_TEST_LOGIN_SHELL: '1' },
    { SHELL: '/bin/bash' },
    { NVM_DIR: '/Users/x/custom-nvm' },
    { ZDOTDIR: '/Users/x/.config/zsh' },
    { HOME: '/Users/y' },
    { XDG_CONFIG_HOME: '/Users/x/.config' },
    { XDG_RUNTIME_DIR: '/run/user/501' },
    { XDG_DATA_HOME: '/Users/x/.local/share' },
    { XDG_CACHE_HOME: '/Users/x/.cache' },
    { XDG_STATE_HOME: '/Users/x/.local/state' },
    { PNPM_HOME: '/Users/x/Library/pnpm' },
    { FNM_DIR: '/Users/x/.fnm' },
    { MISE_DATA_DIR: '/Users/x/.local/share/mise' },
    { BUN_INSTALL: '/Users/x/.bun' },
    { VOLTA_HOME: '/Users/x/.volta' },
    { HOMEBREW_PREFIX: '/opt/homebrew' },
  ];
  const keys = variations.map((extra) => searchPathCacheKey({ ...base, env: { ...base.env, ...extra } }));
  assert.equal(new Set(keys).size, keys.length, '每个变量变化都应产生不同缓存键');
  assert.equal(
    searchPathCacheKey({ ...base }),
    searchPathCacheKey({ ...base, env: { ...base.env, PATH: '/usr/bin' } }),
    '相同输入保持同一缓存键',
  );
});

test('M6：版本目录展开有硬上限（最多 32 个），按版本号取最新的', (t) => {
  const home = tempDir(t, 'icolink-bounded-');
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  for (let index = 1; index <= 40; index += 1) {
    mkdirSync(path.join(nvm, `v1.0.${index}`, 'bin'), { recursive: true });
  }
  const dirs = fallbackBinDirs({ platform: 'darwin', home, env: {} });
  const fromNvm = dirs.filter((dir) => dir.startsWith(nvm));
  assert.equal(fromNvm.length, 32, '版本目录最多展开 32 个');
  assert.ok(fromNvm.includes(path.join(nvm, 'v1.0.40', 'bin')), '应保留最新版本');
  assert.ok(fromNvm.includes(path.join(nvm, 'v1.0.9', 'bin')), '应保留第 32 新的版本');
  assert.ok(!fromNvm.includes(path.join(nvm, 'v1.0.8', 'bin')), '更旧的版本被上限截掉');
});
