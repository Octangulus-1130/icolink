/**
 * POSIX 命令搜索路径补全（macOS GUI 漏检的主因之一）。
 *
 * 从 Finder / Dock / 启动台打开的 Electron 应用继承的是 launchd 的最小环境，
 * `PATH` 往往只有 `/usr/bin:/bin:/usr/sbin:/sbin`。用户明明在终端里装好了
 * claude / codex / gemini / cursor-agent 这些 CLI（Homebrew、npm -g、nvm、volta、
 * fnm、pnpm、~/.local/bin……），GUI 进程里 `which` 却一个都找不到，于是界面
 * 经常显示「未安装」——这就是「漏检」。
 *
 * 更隐蔽的一层：npm 安装的 CLI 入口是 `#!/usr/bin/env node` 脚本。就算从绝对
 * 路径找到了它，子进程里 `PATH` 缺少 node 所在目录（nvm 的 versions/node/<v>/bin）
 * 时，`/usr/bin/env: 'node': No such file or directory` 会让版本探测失败，甚至被
 * 误判成「未安装」。所以这里不只要「找到命令」，还要把同一份补全后的 PATH
 * 交给探测与真正运行的子进程。
 *
 * 只读：检查目录是否存在、在给定目录里找可执行文件；不写任何文件、不改配置。
 * Windows 上的查找仍由 `where` 负责，本模块在 win32 下不参与。
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

/** 登录 shell 输出 PATH 时用的标记。用户 rc 文件打印的横幅/欢迎语都会被忽略。 */
export const PATH_MARKER = '__ICOLINK_LOGIN_PATH__=';

/** 补全结果的保鲜期：目录很少变化，刷新按钮会清缓存。 */
const SEARCH_TTL_MS = 5 * 60_000;

let cachedSearch = null;

/** 安全地读一个目录；不存在/无权限都当成空，不能因为探测把首屏打崩。 */
function readDirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * 版本管理器下的一组 bin 目录（例如 nvm 的 versions/node/<v>/bin）。
 *
 * 多个版本并存时按目录名倒序，新版在前；不保证一定「最新」，但比 readdir
 * 原样顺序稳定。只返回目录真实存在的项，避免把一堆死路径拼进 PATH。
 */
function versionBinDirs(root, parentParts, suffixParts) {
  const base = path.join(root, ...parentParts);
  return readDirSafe(base)
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .map((name) => path.join(base, name, ...suffixParts))
    .filter((dir) => existsSync(dir));
}

/**
 * GUI 进程的 PATH 通常缺少的常见 CLI 安装目录。
 *
 * 顺序有意义：用户级目录、Node 版本管理器、包管理器、系统目录。追加在
 * 继承来的 PATH 之后，所以用户自己终端里的优先级不会被抢走。
 * 仅在已存在的目录才收录，避免 PATH 越拼越长。
 */
export function fallbackBinDirs({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
} = {}) {
  if (platform === 'win32') return [];
  const out = [];
  const add = (dir) => {
    if (!dir || out.includes(dir)) return;
    if (existsSync(dir)) out.push(dir);
  };
  const addList = (list) => list.forEach(add);
  const inHome = (...parts) => path.join(home, ...parts);

  // 用户级 bin：原生安装脚本（claude / cursor-agent 等）与 npm 全局默认落点。
  addList([
    inHome('.local', 'bin'),
    inHome('bin'),
    inHome('.npm-global', 'bin'),
    inHome('.npm', 'bin'),
    inHome('.volta', 'bin'),
    inHome('.yarn', 'bin'),
    inHome('.bun', 'bin'),
    inHome('.cargo', 'bin'),
    inHome('.deno', 'bin'),
    inHome('.claude', 'local'),
    inHome('.cursor', 'bin'),
    inHome('.codex', 'bin'),
    inHome('.local', 'share', 'pnpm'),
  ]);
  if (platform === 'darwin') add(inHome('Library', 'pnpm'));

  // Node 版本管理器：npm -g 装的 CLI 与其依赖的 node 都在这些目录里。
  const nvmDir = env.NVM_DIR ? String(env.NVM_DIR) : inHome('.nvm');
  for (const dir of versionBinDirs(nvmDir, ['versions', 'node'], ['bin'])) add(dir);
  for (const dir of versionBinDirs(inHome('.fnm'), ['node-versions'], ['installation', 'bin'])) add(dir);
  if (platform === 'darwin') {
    for (const dir of versionBinDirs(
      inHome('Library', 'Application Support', 'fnm'),
      ['node-versions'],
      ['installation', 'bin'],
    )) {
      add(dir);
    }
  }
  for (const dir of versionBinDirs(
    inHome('.local', 'share', 'fnm'),
    ['node-versions'],
    ['installation', 'bin'],
  )) {
    add(dir);
  }
  for (const dir of versionBinDirs(inHome('.nodenv'), ['versions'], ['bin'])) add(dir);
  addList([inHome('.asdf', 'shims'), inHome('.local', 'share', 'mise', 'shims')]);

  // 包管理器与系统目录。
  if (platform === 'darwin') {
    addList([
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/opt/local/bin',
      '/opt/local/sbin',
    ]);
  } else {
    addList([
      '/home/linuxbrew/.linuxbrew/bin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/opt/local/bin',
      '/opt/local/sbin',
    ]);
  }
  addList(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  return out;
}

/** 从登录 shell 的输出里取出最后一个标记后面的 PATH（用户 rc 可能先打印别的）。 */
export function parseMarkedPath(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const at = lines[index].indexOf(PATH_MARKER);
    if (at === -1) continue;
    const value = lines[index].slice(at + PATH_MARKER.length).trim();
    if (value) return value;
  }
  return '';
}

/**
 * 问一次用户的登录 shell 要 PATH（覆盖 nvm 自定义目录、mise、Homebrew shellenv 等）。
 *
 * 只在 POSIX 上尝试；超时短（用户 rc 文件卡住也不能拖住应用）；测试进程默认
 * 不跑（Node test runner 会设置 NODE_TEST_CONTEXT），需要测时传
 * ICOLINK_TEST_LOGIN_SHELL=1 或注入 spawn。
 */
export function loginShellPath({
  platform = process.platform,
  env = process.env,
  timeoutMs = 1500,
  spawn = spawnSync,
} = {}) {
  if (platform === 'win32') return '';
  if (env.ICOLINK_NO_LOGIN_SHELL === '1') return '';
  if (env.NODE_TEST_CONTEXT && env.ICOLINK_TEST_LOGIN_SHELL !== '1') return '';
  const shells = [env.SHELL, platform === 'darwin' ? '/bin/zsh' : '', '/bin/bash'].filter(Boolean);
  let shell = '';
  for (const item of shells) {
    if (spawn !== spawnSync || existsSync(item)) {
      shell = item;
      break;
    }
  }
  if (!shell) return '';
  try {
    const format = `printf '\\n%s%s\\n' '${PATH_MARKER}' "$PATH"`;
    const result = spawn(shell, ['-ilc', format], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!result || result.error) return '';
    return parseMarkedPath(result.stdout);
  } catch {
    return '';
  }
}

/** 把 PATH 字符串拆成段、去空去重后按顺序拼起来（不依赖当前平台的分隔符）。 */
export function mergePathValues(existing, additions, delimiter = path.delimiter) {
  const seen = new Set();
  const out = [];
  for (const chunk of [existing, additions]) {
    for (const raw of String(chunk || '').split(delimiter)) {
      const dir = raw.trim();
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(delimiter);
}

/**
 * 当前进程应使用的搜索路径（继承的 PATH + 常见目录 + 登录 shell PATH）。
 *
 * 结果缓存；检测按钮清缓存时会一并清掉（clearSearchPathCache），用户新装的
 * CLI 不必等 TTL 自然过期。
 */
export function searchPath({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  refresh = false,
} = {}) {
  if (platform === 'win32') return env.PATH || env.Path || env.path || '';
  const explicit = env.PATH || env.Path || '';
  const key = `${platform}\u0000${home}\u0000${explicit}`;
  if (!refresh && cachedSearch && cachedSearch.key === key && Date.now() - cachedSearch.at < SEARCH_TTL_MS) {
    return cachedSearch.value;
  }
  const parts = [explicit, ...fallbackBinDirs({ platform, home, env })];
  const shellPath = loginShellPath({ platform, env });
  if (shellPath) parts.push(shellPath);
  const value = mergePathValues('', parts.join(path.delimiter));
  cachedSearch = { value, at: Date.now(), key };
  return value;
}

export function clearSearchPathCache() {
  cachedSearch = null;
}

/**
 * 返回补全了搜索路径的环境副本（POSIX）。用于子进程：除了找到命令本身，
 * 还要让 `#!/usr/bin/env node` 能找到 node、CLI 能调起 brew 安装的辅助工具。
 */
export function withSearchPath(env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') return { ...env };
  const out = { ...env };
  const key = Object.keys(out).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  const extra = searchPath({ ...options, platform, env: options.env || process.env });
  out[key] = mergePathValues(out[key] || '', extra);
  return out;
}

/** 文件存在且是本平台意义上的可执行文件（POSIX 要 X_OK；Windows 只认文件）。 */
function executableFile(file, platform) {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在目录列表里找可执行文件。POSIX 按 PATH 顺序逐个查；Windows 额外按
 * PATHEXT 补扩展名。找不到返回 null，绝不凭空拼一个不存在的路径。
 */
export function findExecutable(
  command,
  {
    platform = process.platform,
    pathValue = searchPath({ platform }),
    pathext = process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM',
  } = {},
) {
  const name = String(command || '').trim();
  if (!name || /[\u0000\r\n]/.test(name)) return null;
  if (path.isAbsolute(name)) return executableFile(name, platform) ? name : null;
  if (name.includes('/') || name.includes('\\')) {
    const abs = path.resolve(name);
    return executableFile(abs, platform) ? abs : null;
  }
  const names =
    platform === 'win32' && !path.extname(name)
      ? [
          name,
          ...String(pathext || '')
            .split(';')
            .filter(Boolean)
            .map((ext) => `${name}${ext.toLowerCase()}`),
        ]
      : [name];
  for (const dir of String(pathValue || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      if (executableFile(full, platform)) return full;
    }
  }
  return null;
}

export { IS_WIN };
