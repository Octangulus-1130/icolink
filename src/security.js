import os from 'node:os';
import path from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';

import { HOME_DATA_DIR } from './util.js';

export class HttpError extends Error {
  constructor(status, message, code = 'bad_request', extra = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (extra && typeof extra === 'object') this.extra = extra;
  }
}

/** Windows 上大小写不敏感，比较前统一小写，避免绕过白名单。 */
function normalize(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 明显是凭据的文件名：成果导出时不打包，跨项目共享时也不允许**直接**授权。
 *
 * 目录共享不逐层扫描——那要在每次建授权时遍历整棵树，成本与收益不成比例；
 * 文档里写清「共享目录里的 .env 会被读走」，让用户自己决定。
 */
export const SENSITIVE_FILE_RE =
  /(^|[\\/])(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\..*)?|\.npmrc|\.netrc|secrets?\.(?:json|ya?ml|txt)|[^\\/]+\.(?:pem|key|p12|pfx|jks))$/i;

export function isInsideRoot(root, target) {
  const base = normalize(root);
  const full = normalize(target);
  if (full === base) return true;
  // 以分隔符结尾的 base（`C:\`、`/`）直接拼会得到 `C:\\`，导致所有子目录
  // 都被判成「不在范围内」。单独处理这一种。
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return full.startsWith(prefix);
}

export function resolveExistingDir(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, '工作目录不能为空', 'cwd_required');
  }
  const absolute = path.resolve(value.trim());
  if (!existsSync(absolute)) {
    throw new HttpError(400, `工作目录不存在：${absolute}`, 'cwd_missing');
  }
  // realpath 失败就拒绝，不退回字面比较：拿不到真实路径时，白名单校验
  // 会因为符号链接或大小写差异而失去意义，宁可让调用方看到一个明确的错误。
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch {
    throw new HttpError(400, `工作目录无法解析：${absolute}`, 'cwd_unresolvable');
  }
  if (!statSync(real).isDirectory()) {
    throw new HttpError(400, '工作目录必须是一个文件夹', 'cwd_not_dir');
  }
  return real;
}

/**
 * G4.2：简单任务只读直跑的隔离目录校验。
 *
 * 只认系统临时目录下由 icolink 创建的 `icolink-simple-*` 空目录；其它任何路径
 * （尤其用户项目目录）都不算隔离目录，避免调用方把 `simpleReadonly` 当成换 cwd 的后门。
 */
export function isIsolatedSimpleCwd(value) {
  try {
    const real = resolveExistingDir(value);
    let tempRoot;
    try {
      tempRoot = realpathSync.native(os.tmpdir());
    } catch {
      tempRoot = path.resolve(os.tmpdir());
    }
    if (!isInsideRoot(tempRoot, real)) return false;
    return /^icolink-simple-[A-Za-z0-9_-]{4,}$/.test(path.basename(real));
  } catch {
    return false;
  }
}

const SYSTEM_DIRS = [
  process.env.SystemRoot,
  process.env.ProgramFiles,
  process.env['ProgramFiles(x86)'],
  process.env.ProgramData,
].filter(Boolean);

/**
 * 文件系统根与用户主目录本身不能当工作区。
 *
 * 白名单的意义是「只允许在这些目录里跑」，把根目录放进去等于没有白名单；
 * 而白名单的写入方与被执行方共用同一个令牌，所以这里不能只在文档里劝。
 *
 * 判定分三层：字面比较挡直白写法；realpath 挡 junction/符号链接；
 * 「home 的祖先」挡 `C:\Users` 这类换个写法就绕过去的情形。
 */
/**
 * 解析真实路径；路径不存在时，解析**最近的已存在祖先**再把剩余部分拼回去。
 *
 * `realpathSync` 对不存在的路径直接抛错，调用方只能退回字面比较——而字面比较
 * 在「父级是短名或符号链接」时必然对不上：数据目录解析成
 * `C:\Users\runneradmin\AppData\Local\Temp\x`，候选写成
 * `C:\Users\RUNNER~1\AppData\Local\Temp\x\audit`（还不存在），两串永远不比配，
 * 「把数据目录（或其子目录）当工作区」就被判成合法。CI 上就是这样红的。
 */
function realpathLoose(value) {
  const absolute = path.resolve(value);
  let current = absolute;
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      // 到根还解析不了（盘符不存在之类）：按字面返回，交给上层判据。
      if (parent === current) return absolute;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

const MAC_BROAD_DIRS = [
  '/System/Library',
  '/System/Applications',
  '/Library',
  '/Applications',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/dev',
  '/cores',
  '/Network',
  '/opt/homebrew',
];
// 只按精确路径拦截的目录：不按子树拦 `/System` / `/private/var`，避免把
// `/private/var/folders` 下的用户/测试临时目录或意外路径一起误伤。
const MAC_BROAD_EXACT = ['/System', '/private/var', '/var'];

/**
 * macOS 数据卷等价路径：Catalina 起 `/System/Volumes/Data/Applications` 与
 * `/Applications` 指向同一处，只按字面比对就会被绕过。这里在比较前把
 * `/System/Volumes/Data` 前缀归一到根（保留 Windows 盘符，便于跨平台单测）。
 */
function darwinBroadKey(value) {
  let key = String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  const matched = /^([a-z]:)?\/system\/volumes\/data(?=\/|$)/.exec(key);
  if (matched) key = `${matched[1] || ''}${key.slice(matched[0].length) || '/'}`;
  return key;
}

function stripMacDataVolume(value) {
  return String(value || '').replace(/^\/System\/Volumes\/Data(?=\/|$)/i, '') || '/';
}

function isDarwinBroadRootPath(candidate) {
  const candidateKey = darwinBroadKey(candidate);
  if (/^([a-z]:)?\/$/.test(candidateKey)) return true;
  for (const dir of MAC_BROAD_EXACT) {
    if (darwinBroadKey(path.resolve(dir)) === candidateKey) return true;
  }
  for (const dir of MAC_BROAD_DIRS) {
    const base = darwinBroadKey(path.resolve(dir));
    if (candidateKey === base || candidateKey.startsWith(`${base}/`)) return true;
  }
  return false;
}

export function isTooBroadRoot(value, dataDir = HOME_DATA_DIR, platform = process.platform) {
  if (typeof value !== 'string' || !value.trim()) return true;
  const absolute = path.resolve(value.trim());
  // 存在就解析真实路径；不存在就解析父级再拼回去（见 realpathLoose 的注释）。
  const real = realpathLoose(absolute);
  const root = path.parse(real).root;
  if (!root) return true;
  // 注意不要对 root 调 normalize()：它内部会 path.resolve，而 `C:` 在
  // Windows 上表示「当前盘的当前目录」，会把任意项目路径都解析成 root 自己。
  const canonical = platform === 'darwin' ? stripMacDataVolume(real) : real;
  const candidate = normalize(canonical);
  const plain = root.toLowerCase();
  const bare = root.replace(/[\\/]+$/, '').toLowerCase();
  if (candidate === plain || candidate === bare) return true;

  // macOS 系统卷 / 应用目录与 Linux 系统目录一样过宽：Windows 已拦 Program Files /
  // SystemRoot / ProgramData，macOS 之前只拦了 `/` 与主目录，`/Applications`、
  // `/usr`、`/System` 都能被当成工作区根。不拦 `/private/var/folders`（系统给
  // 用户/测试的临时目录就在那里）；比较用归一化键（大小写不敏感 + 数据卷前缀）。
  if (platform === 'darwin' && isDarwinBroadRootPath(candidate)) return true;

  let home = null;
  try {
    home = realpathSync.native(os.homedir());
  } catch {
    home = os.homedir();
  }
  if (platform === 'darwin') home = stripMacDataVolume(home);
  // home 本身，以及 home 的任何祖先（`C:\Users`、`C:\`）都算过宽：
  // 允许祖先目录等于顺带允许了 home。
  if (isInsideRoot(candidate, home)) return true;

  // icolink 自己的数据目录（config.json / sessions / audit）不能当工作区：
  // 里面有模型密钥与会话记录，一旦成为工作区，共享授权和材料都能把它读走。
  // 两个方向都要挡：工作区在数据目录里面，或工作区把数据目录包在里面。
  let resolvedData = dataDir;
  try {
    resolvedData = realpathSync.native(dataDir);
  } catch {
    // 数据目录还没建出来，或父级是短名/链接：同样按「祖先解析 + 拼回」处理，
    // 否则候选与数据目录会一半解析、一半字面，判据失效。
    resolvedData = realpathLoose(dataDir);
  }
  const dataRoot = normalize(platform === 'darwin' ? stripMacDataVolume(resolvedData) : resolvedData);
  if (isInsideRoot(dataRoot, candidate) || isInsideRoot(candidate, dataRoot)) return true;

  for (const dir of SYSTEM_DIRS) {
    let realDir;
    try {
      realDir = realpathSync.native(dir);
    } catch {
      continue;
    }
    if (isInsideRoot(realDir, candidate)) return true;
  }
  return false;
}

/**
 * 只允许在配置好的根目录内部启动子进程。
 * 先做路径规范化再做真实路径解析，symbolic link 也逃不出去。
 *
 * fullAccess 为 true 时只保留「目录必须真实存在」这一条，不再比对白名单：
 * 这是界面上「完全访问」开关的直接后果，用户要求 Harness 能在工作区之外
 * 读写。它不能是默认值，也不能由请求体自己声明——调用方传的是配置里的值。
 *
 * 注意 fullAccess 放开的是「在哪些目录里跑」，不是「能不能写」：
 * 后者由各 CLI 自己的权限模式决定（见 registry 里的 permission 声明）。
 * 两件事都放开，才等于用户能看到的「完全访问」。
 */
export function assertCwd(requested, roots, options = {}) {
  return authorizeCwd(requested, roots, options).real;
}

/**
 * 校验工作目录，并一并给出它所属的授权根。
 *
 * assertCwd 只回一个字符串，调用方拿到之后就没法再核对「这个路径属于哪个
 * 工作区」了。上传模块需要这个信息才能把归属检查做实：它写盘前要复核的
 * 是「授权根」，而不是又一次相信传进来的那个字符串。
 */
export function authorizeCwd(requested, roots, options = {}) {
  const fullAccess = options.fullAccess === true;
  if (!fullAccess && (!Array.isArray(roots) || roots.length === 0)) {
    throw new HttpError(
      500,
      '没有可用的工作目录：请在工作空间里添加一个具体目录（不能是磁盘根或主目录）',
      'roots_empty',
    );
  }
  const real = resolveExistingDir(requested);
  if (fullAccess) return { real, root: real, fullAccess: true };
  let matched = null;
  for (const root of roots) {
    // 根目录自己解析不了时直接判为不允许，不再拿字面路径兜底。
    let realRoot;
    try {
      realRoot = realpathSync.native(root);
    } catch {
      continue;
    }
    if (isInsideRoot(realRoot, real)) {
      matched = realRoot;
      break;
    }
  }
  if (!matched) {
    throw new HttpError(403, '该目录不在允许的工作目录范围内', 'cwd_forbidden');
  }
  return { real, root: matched, fullAccess: false };
}

/** 防 DNS rebinding：Host 必须就是我们监听的本地地址。 */
export function hostAllowed(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/** 状态变更请求必须是同源页面发起的，挡掉跨站表单与 fetch。 */
export function originAllowed(originHeader, port) {
  if (!originHeader) return true; // 非浏览器客户端（curl / MCP）不带 Origin
  const value = String(originHeader).trim().toLowerCase();
  return (
    value === `http://127.0.0.1:${port}` ||
    value === `http://localhost:${port}` ||
    value === `http://[::1]:${port}`
  );
}

export const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(), camera=(), microphone=(), usb=()',
  'Cache-Control': 'no-store',
};
