/**
 * 命令搜索路径补全（漏检的主因之一）。
 *
 * 从 Finder / Dock / 启动台打开的 Electron 应用继承的是 launchd 的最小环境，
 * `PATH` 往往只有 `/usr/bin:/bin:/usr/sbin:/sbin`。用户明明在终端里装好了
 * claude / codex / gemini / cursor-agent 这些 CLI（Homebrew、npm -g、nvm、volta、
 * fnm、pnpm、~/.local/bin……），GUI 进程里 `which` 却一个都找不到，于是界面
 * 经常显示「未安装」——这就是「漏检」。
 *
 * Windows 有同一类问题：`where` 只看进程的 PATH，CLI 装在常见目录（`%APPDATA%\npm`
 * 的 npm 全局、pnpm / yarn / bun / cargo / scoop / volta 的 shim 目录、系统保留的
 * App Execution Aliases）但 PATH 里没有（装完没刷新、被裁剪、装在没加进 PATH 的
 * 目录）时一样找不到。所以两平台共用同一份「补全目录」，只是清单不同。
 *
 * 更隐蔽的一层：npm 安装的 CLI 入口是 `#!/usr/bin/env node` 脚本。就算从绝对
 * 路径找到了它，子进程里 `PATH` 缺少 node 所在目录（nvm 的 versions/node/<v>/bin）
 * 时，`/usr/bin/env: 'node': No such file or directory` 会让版本探测失败，甚至被
 * 误判成「未安装」。所以这里不只要「找到命令」，还要把同一份补全后的 PATH
 * 交给探测与真正运行的子进程。
 *
 * 只读：检查目录是否存在、在给定目录里找可执行文件；不写任何文件、不改配置。
 * Windows 上 `where` 仍先跑（命中得快）；没命中再按这里补全后的搜索路径扫目录。
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, opendirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersionDesc } from './util.js';

const IS_WIN = process.platform === 'win32';

/** 登录 shell 输出 PATH 时用的标记。用户 rc 文件打印的横幅/欢迎语都会被忽略。 */
export const PATH_MARKER = '__ICOLINK_LOGIN_PATH__=';

/** 补全结果的保鲜期：目录很少变化，刷新按钮会清缓存。 */
const SEARCH_TTL_MS = 5 * 60_000;

let cachedSearch = null;

/**
 * 有界读取目录：用 opendirSync 流式逐条读，达到上限立即停止并关闭句柄，
 * 不会像 readdirSync(...).slice(0, n) 那样先把整个宽目录物化进内存。
 */
function readDirSafe(dir, limit = 256) {
  const out = [];
  let handle = null;
  try {
    handle = opendirSync(dir);
    while (out.length < limit) {
      const entry = handle.readSync();
      if (!entry) break;
      out.push(entry);
    }
  } catch {
    /* 不存在 / 无权限 / 读不了：当成空目录 */
  } finally {
    try {
      handle?.closeSync();
    } catch {
      /* 已经关闭 */
    }
  }
  return out;
}

/** 版本管理器目录里最多展开多少个子版本目录：硬上限，避免异常宽的目录拖慢启动。 */
const VERSION_DIR_LIMIT = 32;
const VERSION_SCAN_LIMIT = 256;
// `/opt/homebrew/opt` 一般有几百个 formula 条目；最多只读这么多条。
const OPT_SCAN_LIMIT = 1024;

/**
 * 版本管理器下的一组 bin 目录（例如 nvm 的 versions/node/<v>/bin）。
 *
 * 多个版本并存时按版本号数值倒序（v22 在 v9 前面；字典序会把 v9 排到最前，
 * 让 `#!/usr/bin/env node` 挑到过旧的 node）；只返回目录真实存在的项，
 * 避免把一堆死路径拼进 PATH。
 */
function versionBinDirs(root, parentParts, suffixParts) {
  const base = path.join(root, ...parentParts);
  return readDirSafe(base, VERSION_SCAN_LIMIT)
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort(compareVersionDesc)
    .slice(0, VERSION_DIR_LIMIT)
    .map((name) => path.join(base, name, ...suffixParts))
    .filter((dir) => existsSync(dir));
}

/**
 * Homebrew 的 node 软链目录：`/opt/homebrew/opt/node@22/bin` 这类 keg-only
 * 安装不会出现在 `/opt/homebrew/bin` 里，nvm 之外的 Homebrew node 用户常踩。
 * 只读 `opt` 一层、按名字过滤 `node` / `node@版本`，有硬上限（流式读满即停）。
 */
function homebrewNodeDirs(prefix, directories) {
  const opt = path.join(prefix, 'opt');
  const names = readDirSafe(opt, OPT_SCAN_LIMIT)
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => name === 'node' || /^node@[\w.-]+$/.test(name))
    .sort(compareVersionDesc)
    .slice(0, 8);
  for (const name of names) directories.push(path.join(opt, name, 'bin'));
}

/**
 * Windows 上 pip --user 的脚本目录：`%APPDATA%\Python\Python3XX\Scripts`。
 * 版本号在目录名里（Python311 / Python313…），逐个数出来（新版本在前，
 * 与 Node 版本管理器同一约定），只收 `Scripts` 是真实目录的项。
 */
function pythonScriptDirs(appData) {
  return readDirSafe(path.join(appData, 'Python'))
    .filter((entry) => entry.isDirectory() && /^Python\d+/i.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareVersionDesc)
    .map((name) => path.join(appData, 'Python', name, 'Scripts'))
    .filter((dir) => {
      try {
        return statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
}

/**
 * GUI 进程 / 受限环境的 PATH 通常缺少的常见 CLI 安装目录。
 *
 * 顺序有意义：用户级目录、Node 版本管理器、包管理器、系统目录。追加在
 * 继承来的 PATH 之后，所以用户自己终端里的优先级不会被抢走。
 * 仅在已存在的目录才收录，避免 PATH 越拼越长。
 */
export function fallbackBinDirs({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  exists = existsSync,
} = {}) {
  const out = [];
  const safeExists = (dir) => {
    try {
      return Boolean(exists(dir));
    } catch {
      return false;
    }
  };
  const add = (dir) => {
    if (!dir || out.includes(dir)) return;
    if (safeExists(dir)) out.push(dir);
  };
  const addList = (list) => list.forEach(add);
  const inHome = (...parts) => path.join(home, ...parts);

  if (platform === 'win32') {
    // Windows 上「装了但进程 PATH 里没有」同样常见：npm -g 默认落 %APPDATA%\npm，
    // pnpm / yarn / volta 落在 %LOCALAPPDATA% 下，bun / cargo / scoop 在用户目录；
    // WinGet 的 shim 在 %LOCALAPPDATA%\Microsoft\WinGet\Links（Copilot CLI /
    // Claude Code 的 winget 包都落这里），pip --user 的 Python CLI 在
    // %APPDATA%\Python\Python3XX\Scripts；系统还保留着 App Execution Aliases
    // （%LOCALAPPDATA%\Microsoft\WindowsApps）。
    //
    // 只收当前用户自己的目录：像 %PROGRAMDATA%\chocolatey\bin 这类全机共享、
    // 又可能被普通用户预创建的位置不进补全——跨用户 PATH 劫持面不值得为它开
    // （Chocolatey 安装器本来就会把它写进系统 PATH，where 能直接命中）。
    const appData = env.APPDATA || inHome('AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || inHome('AppData', 'Local');
    addList([
      path.join(appData, 'npm'),
      path.join(localAppData, 'pnpm'),
      path.join(localAppData, 'Yarn', 'bin'),
      path.join(localAppData, 'Volta', 'bin'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(localAppData, 'Microsoft', 'WindowsApps'),
      inHome('.bun', 'bin'),
      inHome('.cargo', 'bin'),
      inHome('.deno', 'bin'),
      inHome('.local', 'bin'),
      inHome('.claude', 'local'),
      inHome('.opencode', 'bin'),
      inHome('scoop', 'shims'),
    ]);
    for (const dir of pythonScriptDirs(appData)) add(dir);
    return out;
  }

  // 用户级 bin：原生安装脚本（claude / cursor-agent / codex 独立安装器等）与 npm 全局默认落点。
  addList([
    inHome('.local', 'bin'),
    inHome('bin'),
    inHome('.npm-global', 'bin'),
    inHome('.npm', 'bin'),
    inHome('.npm-packages', 'bin'),
    inHome('.volta', 'bin'),
    inHome('.yarn', 'bin'),
    inHome('.bun', 'bin'),
    inHome('.cargo', 'bin'),
    inHome('.deno', 'bin'),
    inHome('.claude', 'local'),
    inHome('.cursor', 'bin'),
    inHome('.codex', 'bin'),
    // Codex 官方独立安装器的真实二进制目录：`~/.local/bin/codex` 是它的软链，
    // 桌面版更新后软链可能悬空（GitHub issue #48214），这里直接兜住实体路径。
    inHome('.codex', 'packages', 'standalone', 'current', 'bin'),
    inHome('.opencode', 'bin'),
    inHome('.local', 'share', 'pnpm'),
    // `n` / `nvm` 之外的包管理器习惯落点。
    inHome('.n', 'bin'),
    inHome('.local', 'share', 'n', 'bin'),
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
    add(inHome('Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'));
    add(inHome('.fnm', 'aliases', 'default', 'bin'));
  }
  for (const dir of versionBinDirs(
    inHome('.local', 'share', 'fnm'),
    ['node-versions'],
    ['installation', 'bin'],
  )) {
    add(dir);
  }
  for (const dir of versionBinDirs(inHome('.nodenv'), ['versions'], ['bin'])) add(dir);
  addList([inHome('.nodenv', 'shims'), inHome('.asdf', 'shims'), inHome('.local', 'share', 'mise', 'shims')]);

  // 包管理器与系统目录。
  if (platform === 'darwin') {
    const nodeOpt = ['/opt/homebrew/opt/node/bin', '/usr/local/opt/node/bin'];
    homebrewNodeDirs('/opt/homebrew', nodeOpt);
    homebrewNodeDirs('/usr/local', nodeOpt);
    addList([
      ...nodeOpt,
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

/** PATH 分隔符按目标平台算，而不是看当前运行在哪个系统（便于跨平台测试 mock）。 */
function pathDelimiterFor(platform) {
  return platform === 'win32' ? ';' : ':';
}

/**
 * 登录 shell 探测只允许看到的非敏感环境变量。
 *
 * 登录 shell 会执行用户的 rc 脚本；绝不能让它在环境里看到父进程的
 * OPENAI_API_KEY / SSH_AUTH_SOCK / ICOLINK_TOKEN / 代理凭据。rc 文件里配置
 * PATH 所需的最小集合：身份、HOME、PATH、终端与语言、临时目录、zsh/fnm/nvm
 * 的自定义目录，以及跨平台 CLI 常用的 XDG 目录（不含任何密钥值）。
 */
const SHELL_PROBE_ENV_NAMES = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TERM',
  'COLORTERM',
  'LANG',
  'LANGUAGE',
  // 标准 locale 类别显式白名单：不再按 LC_* 前缀放行任意变量。
  'LC_ADDRESS',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NAME',
  'LC_NUMERIC',
  'LC_PAPER',
  'LC_TELEPHONE',
  'LC_TIME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'ZDOTDIR',
  'NVM_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  // 只影响 CLI 安装/PATH 补全位置的目录变量（不含凭据或令牌）。
  'PNPM_HOME',
  'FNM_DIR',
  'MISE_DATA_DIR',
  'BUN_INSTALL',
  'VOLTA_HOME',
  'HOMEBREW_PREFIX',
]);

export function shellProbeEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (typeof value !== 'string' || !value.trim()) continue;
    if (!SHELL_PROBE_ENV_NAMES.has(key.toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}

/** 登录 shell 只接受能解析 POSIX `-ilc` 的 shell；fish / csh / tcsh 的 `$PATH` 语法不同，跳过。 */
const POSIX_SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh', 'mksh']);
// 只信任系统自有目录里的 shell：/usr/local/bin、/opt/homebrew/bin、/opt/local/bin
// 在 macOS 上常归当前用户可写，不能让它们被当成可信登录 shell 执行 rc。
const POSIX_SHELL_DIRS = new Set(['/bin', '/usr/bin']);

/** 仅按 basename 判断（测试注入 spawn 时没有真实 POSIX 文件可校验）。 */
function posixShellName(value) {
  const text = String(value || '').trim();
  if (!text || !text.startsWith('/')) return '';
  const base = text.split('/').pop().toLowerCase();
  return POSIX_SHELLS.has(base) ? text : '';
}

/**
 * 生产环境使用的 shell 校验：basename 在 POSIX shell 白名单内、realpath 落在
 * 标准系统目录（仅 /bin、/usr/bin）、是 root 属主的普通可执行文件、非
 * group/world 可写。`/tmp/zsh` 或用户可写的伪造 shell（含 Homebrew/local
 * 目录里的）不会被 `$SHELL -ilc` 执行。
 * 依赖可注入，便于在非 POSIX 机器上做行为测试。
 */
export function trustedShell(value, deps = {}) {
  const realpath = deps.realpath || realpathSync;
  const stat = deps.stat || statSync;
  const text = String(value || '').trim();
  if (!text.startsWith('/')) return '';
  if (!POSIX_SHELLS.has(text.split('/').pop().toLowerCase())) return '';
  let real = '';
  try {
    real = realpath(text);
  } catch {
    return '';
  }
  if (typeof real !== 'string' || !real.startsWith('/')) return '';
  if (!POSIX_SHELLS.has(real.split('/').pop().toLowerCase())) return '';
  if (!POSIX_SHELL_DIRS.has(path.posix.dirname(real))) return '';
  let info;
  try {
    info = stat(real);
  } catch {
    return '';
  }
  if (!info || typeof info.isFile !== 'function' || !info.isFile()) return '';
  const mode = Number(info.mode) || 0;
  if ((mode & 0o111) === 0) return '';
  if (mode & 0o022) return '';
  // 系统 shell 必须归 root（uid 0）；不接受当前用户家目录/用户组可改写的副本。
  return Number(info.uid) === 0 ? real : '';
}

/**
 * 问一次用户的登录 shell 要 PATH（覆盖 nvm 自定义目录、mise、Homebrew shellenv 等）。
 *
 * 只在 POSIX 上尝试；超时短（用户 rc 文件卡住也不能拖住应用）；测试进程默认
 * 不跑（Node test runner 会设置 NODE_TEST_CONTEXT），需要测时传
 * ICOLINK_TEST_LOGIN_SHELL=1 或注入 spawn。
 *
 * macOS 的 GUI 进程里 SHELL 可能缺失或指向 fish 之类的非 POSIX shell：只认
 * 白名单里的 POSIX shell，跳过坏的候选，最终兜底到 /bin/zsh（macOS 默认）、
 * /bin/bash、/bin/sh。spawn 带最小非敏感环境（shellProbeEnv），某个候选失败/
 * 超时会继续尝试下一个；超时用 SIGKILL 收尾，rc 里忽略 SIGTERM 也不会挂住。
 */
export function loginShellPath({
  platform = process.platform,
  env = process.env,
  timeoutMs = 2000,
  spawn = spawnSync,
  shellCheck = null,
  now = Date.now,
} = {}) {
  if (platform === 'win32') return '';
  if (env.ICOLINK_NO_LOGIN_SHELL === '1') return '';
  if (env.NODE_TEST_CONTEXT && env.ICOLINK_TEST_LOGIN_SHELL !== '1') return '';
  const check =
    typeof shellCheck === 'function' ? shellCheck : spawn !== spawnSync ? posixShellName : trustedShell;
  const shells = [
    ...new Set([env.SHELL, platform === 'darwin' ? '/bin/zsh' : '', '/bin/bash', '/bin/sh'].filter(Boolean)),
  ];
  const format = `printf '\\n%s%s\\n' '${PATH_MARKER}' "$PATH"`;
  const spawnEnv = shellProbeEnv(env);
  // 所有候选共享同一个总预算：rc 卡住时不能每个候选各等满 timeoutMs
  // （macOS 多候选叠加会把首屏同步阻塞拖到 6~8 秒）。
  const deadline = now() + Math.max(1, timeoutMs);
  for (const candidate of shells) {
    const shell = check(candidate);
    if (!shell) continue;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const attemptTimeout = Math.min(timeoutMs, Math.max(1, remaining));
    try {
      const result = spawn(shell, ['-ilc', format], {
        encoding: 'utf8',
        timeout: attemptTimeout,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
        cwd: '/',
        windowsHide: true,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (!result || result.error) {
        // 首个候选真的超时（消耗完了总预算）就直接停，不再起后续 shell。
        if (result?.error?.code === 'ETIMEDOUT') break;
        continue;
      }
      const value = parseMarkedPath(result.stdout);
      if (value) return value;
    } catch {
      /* 换下一个候选 shell */
    }
  }
  return '';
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

const SEARCH_PATH_CACHE_ENV_KEYS = [
  'APPDATA',
  'LOCALAPPDATA',
  'HOME',
  'SHELL',
  'NVM_DIR',
  'ZDOTDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'PNPM_HOME',
  'FNM_DIR',
  'MISE_DATA_DIR',
  'BUN_INSTALL',
  'VOLTA_HOME',
  'HOMEBREW_PREFIX',
  'ICOLINK_NO_LOGIN_SHELL',
  'NODE_TEST_CONTEXT',
  'ICOLINK_TEST_LOGIN_SHELL',
];

/**
 * 搜索路径缓存键：除了 PATH/home，还纳入会影响补全结果的开关与目录变量
 * （APPDATA、登录 shell 开关、SHELL/NVM_DIR/ZDOTDIR/XDG 目录、测试用开关等）。
 * 切换这些变量后不会在 5 分钟 TTL 内误用旧 PATH。
 */
export function searchPathCacheKey({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
} = {}) {
  const explicit = env.PATH || env.Path || env.path || '';
  const envBits = SEARCH_PATH_CACHE_ENV_KEYS.map((key) => env[key] || '').join('\u0000');
  return `${platform}\u0000${home}\u0000${explicit}\u0000${envBits}`;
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
  const explicit = env.PATH || env.Path || env.path || '';
  const delimiter = pathDelimiterFor(platform);
  const key = searchPathCacheKey({ platform, env, home });
  if (!refresh && cachedSearch && cachedSearch.key === key && Date.now() - cachedSearch.at < SEARCH_TTL_MS) {
    return cachedSearch.value;
  }
  const parts = [explicit, ...fallbackBinDirs({ platform, home, env })];
  const shellPath = loginShellPath({ platform, env });
  if (shellPath) parts.push(shellPath);
  const value = mergePathValues('', parts.join(delimiter), delimiter);
  cachedSearch = { value, at: Date.now(), key };
  return value;
}

export function clearSearchPathCache() {
  cachedSearch = null;
}

/**
 * 返回补全了搜索路径的环境副本（两平台同一套逻辑）。用于子进程：除了找到
 * 命令本身，还要让 `#!/usr/bin/env node` 能找到 node、CLI 能调起同目录的
 * 辅助工具。原 PATH 段永远排在最前面。
 */
export function withSearchPath(env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const out = { ...env };
  const key = Object.keys(out).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  const extra = searchPath({ ...options, platform, env: options.env || process.env });
  out[key] = mergePathValues(out[key] || '', extra, pathDelimiterFor(platform));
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

/** Windows 上 Node 能拉起的扩展名：.exe/.com 直接起，.cmd/.bat 经 cmd.exe；.vbs/.js/.msc 之类 spawn 不动。 */
const WIN_SPAWNABLE_EXTS = ['.com', '.exe', '.bat', '.cmd'];

/**
 * Windows 的候选文件名：按 PATHEXT 的顺序补扩展名，只留 spawn 得动的那几类，
 * **不含裸文件名**。裸名在 Windows 上不是可执行文件——npm 全局目录里 `codex`
 * （bash 脚本，给 Git Bash 用）与 `codex.cmd` 并存，把裸名排在前面会让探测拿到
 * 一个 CreateProcess 起不来的文件，表现成「自检失败」而不是可用。
 */
function windowsExecutableNames(name, pathext) {
  const seen = new Set();
  const out = [];
  const add = (ext) => {
    if (seen.has(ext)) return;
    seen.add(ext);
    out.push(`${name}${ext}`);
  };
  for (const raw of String(pathext || '').split(';')) {
    const ext = raw.trim().toLowerCase();
    if (WIN_SPAWNABLE_EXTS.includes(ext)) add(ext);
  }
  // PATHEXT 缺失或带奇怪的项时，至少把最常见四种补齐，不因环境变量缺失找不到。
  for (const ext of WIN_SPAWNABLE_EXTS) add(ext);
  return out;
}

/**
 * 在目录列表里找可执行文件。POSIX 按 PATH 顺序逐个查；Windows 按 PATHEXT 的顺序
 * 补扩展名（只认 spawn 得动的 .exe/.com/.cmd/.bat，裸文件名不算）。
 * 找不到返回 null，绝不凭空拼一个不存在的路径。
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
  const names = platform === 'win32' && !path.extname(name) ? windowsExecutableNames(name, pathext) : [name];
  for (const dir of String(pathValue || '').split(pathDelimiterFor(platform))) {
    if (!dir) continue;
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      if (executableFile(full, platform)) return full;
    }
  }
  return null;
}

export { IS_WIN };
