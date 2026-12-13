/**
 * 产物路径与记录的校验（P-304）。
 *
 * 这是「读一个文件」这个动作唯一的入口检查。和上传那条写入链路不同，这里
 * 面对的是**已经存在的路径**：可能是运行记录里的一句相对路径、可能是索引里
 * 一条几天前的记录、也可能是界面上点开的一个 id。三种来源都不可信：
 *
 * - 相对路径可以写成 `../../.ssh/id_rsa`，拼接后必须确认没跑出运行目录；
 * - 索引文件可以被手工编辑，记录里的 `path` 不能当事实；
 * - id 本身不携带路径，查询时必须再核对一次归属。
 *
 * 因此每次读都重新做一遍：`lstat` 拒绝符号链接 → `realpath` → 归属检查。
 * 这不是「一次校验之后就可以信任」的东西，调用方也不该缓存结论。
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import { isInsideRoot, isTooBroadRoot } from '../security.js';

/** 带 HTTP 语义的错误：server 层按 status/code 映射响应，不解析中文文案。 */
export class ArtifactError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 把授权根整理成「真实路径」。
 *
 * 配置里的 workspaceRoots 是用户写的字符串，可能是链接、可能大小写不一致。
 * 归属比较必须发生在真实路径之间，否则 `C:\Work` 与 `c:\work` 会被当成两个地方。
 * 解析不了的根直接丢掉：一个指向已删除目录的根不该让所有预览都失败。
 */
export async function normalizeRoots(roots = []) {
  const out = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const absolute = path.resolve(root.trim());
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      continue; // 根不存在：它下面的文件本来也读不到
    }
    // 配置根本身是链接 / Junction 时不跟随。授权根是「用户当初选的那个目录」，
    // 不是「它现在指向哪里」——否则把根换成指向 home 的链接就能扩大范围。
    // 需要使用真实路径的用户可以把真实路径填进设置。
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    let real;
    try {
      real = await realpath(absolute);
    } catch {
      continue;
    }
    // 配置层保存时挡过一次，这里再挡一次：根可能在运行期间被改写。
    if (isTooBroadRoot(real)) continue;
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

/**
 * 纯字符串判「根是不是文件系统根」。
 *
 * 过宽的根（`C:\`、`/`）永远不构成授权，直接命中也一样。这里刻意不用
 * `isTooBroadRoot`：那个函数会做 realpathSync，放进每个产物校验的热路径上
 * 等于给每次读文件加一次同步 IO。它只在回退规范化那条路径上继续生效
 * （见 normalizeRoots），那里的成本本来就要付。
 */
function isFilesystemRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return true;
  const resolved = path.resolve(root.trim());
  return path.parse(resolved).root === resolved;
}

/**
 * 规范化结果按「根数组」缓存，只对同一个数组对象生效。
 *
 * 为什么需要：`registerUploads` 一次最多校验 128 个文件，每个都要判断归属；
 * 未命中时还要把全部根 lstat+realpath 一遍。实测 5 个根时这一遍是 4.25 ms，
 * 128 条就是半秒级。同一次操作传的本就是同一个数组，缓存一次即可。
 *
 * 刻意不做全局 TTL 缓存：根在两次操作之间被换成链接这种事必须还能被发现。
 * WeakMap 的键是调用方持有的那个数组，数组换了（下一次操作）就重新规范化。
 */
const canonicalByRoots = new WeakMap();

function canonicalRootsFor(roots, list) {
  if (!Array.isArray(roots)) return normalizeRoots(list);
  const cached = canonicalByRoots.get(roots);
  if (cached) return cached;
  const pending = normalizeRoots(list);
  canonicalByRoots.set(roots, pending);
  return pending;
}

/**
 * 确认一个路径可以被当作产物读取。
 *
 * 四道检查缺一不可：
 * 1. 必须是绝对路径——相对路径的「相对于谁」在调用点之外无法确定；
 * 2. `lstat` 必须是普通文件——目录会让 read 变成 EISDIR，链接会读到别处；
 * 3. `realpath` 必须仍在授权根内——这一条挡的是「链接的祖先」；
 * 4. 文件必须存在且可 stat。
 *
 * 已知边界：检查与真正的 open 之间仍有窗口（Node 没有 openat）。调用方
 * 在 POSIX 上应带 `O_NOFOLLOW` 打开；Windows 没有等价物，这里只能保证
 * 「检查那一刻它是合法的」。不要把它描述成完整的沙箱。
 */
export async function assertArtifactFile(file, { roots = [], allowMissing = false } = {}) {
  if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\u0000')) {
    throw new ArtifactError('artifact_path_invalid', '产物路径不合法', 400);
  }
  if (!path.isAbsolute(file)) {
    throw new ArtifactError('artifact_path_invalid', '产物路径必须是绝对路径', 400);
  }

  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return null;
    throw new ArtifactError('artifact_missing', '产物文件不存在或已被移动', 404);
  }
  if (info.isSymbolicLink()) {
    // 不跟随：一条记录指向链接时，「它指向哪里」随时可以被第三方改写。
    throw new ArtifactError('artifact_symlink', '产物是一个链接，拒绝跟随', 403);
  }
  if (!info.isFile()) {
    throw new ArtifactError('artifact_not_file', '产物不是普通文件', 403);
  }

  let real;
  try {
    real = await realpath(file);
  } catch {
    throw new ArtifactError('artifact_missing', '产物文件无法解析', 404);
  }

  // 归属比较必须发生在真实路径之间。调用方传进来的根可能还是「用户写的那个
  // 字符串」——macOS 的 /var → /private/var、Windows 的临时目录短名、
  // 中间某一级是 junction，都会让纯字符串比较得出「不在范围内」。
  // 直接比较命中时不做任何额外 IO；只有没命中才把根规范化一次再试。
  //
  // 形状守卫保留：以前这里是 `roots.find(...)`，传入 null 会抛 TypeError，
  // 而旧的 insideAnyRoot 会把非数组当成空列表返回 403。对外一致的结论是 403。
  const list = (Array.isArray(roots) ? roots : []).filter((root) => !isFilesystemRoot(root));
  let matched = list.find((root) => isInsideRoot(root, real)) || '';
  if (!matched) {
    const canonical = await canonicalRootsFor(roots, list);
    matched = canonical.find((root) => isInsideRoot(root, real)) || '';
  }
  if (!matched) {
    // 403 而不是 404：文件确实在，只是不在授权范围内。把它说成「不存在」
    // 只会让用户以为文件被删了，然后去别处找。
    throw new ArtifactError('artifact_forbidden', '产物不在授权的工作区范围内', 403);
  }
  // dev/ino 交给调用方在 open 之后复核：检查与 open 之间路径可能被换成
  // 另一个文件，路径字符串看不出来，inode 能。Windows 上 dev/ino 也由
  // Node 提供（来自 BY_HANDLE_FILE_INFORMATION），同样可用于比对。
  //
  // `root` 的语义（C01 审计遗留项，写清楚以免再被当成「规范化后的根」）：
  // 它是**命中的那个根字符串**，可能是调用方原本的写法——
  //   · 直接字符串命中时原样返回（不做 IO，这是热路径的取舍）；
  //   · 只有回退到规范化比较时，才是 normalizeRoots 给出的真实路径。
  // 生产链路的调用方（ArtifactManager#roots）传进来的根已经规范化，所以写进
  // 索引的 record.root 是规范形式；直接调用本函数并传入别名写法的场景，得到的
  // 是它自己的写法。要规范形式，请用 normalizeRoots，而不是从返回值里猜。
  return {
    real,
    root: matched,
    size: info.size,
    mtimeMs: info.mtimeMs,
    dev: info.dev,
    ino: info.ino,
    nlink: info.nlink,
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function asDate(value, fallback = '') {
  return typeof value === 'string' && DATE_RE.test(value) ? value : fallback;
}

function asText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/**
 * 把索引里读出来的一条原始记录收成可信形状。
 *
 * 索引是落盘文件，可能被旧版本写过、被手工改过、被截断过。这里不做「猜」：
 * 缺 id、id 形状不对、路径不是绝对路径的记录一律丢弃，让调用方看到「记录
 * 不存在」，而不是拿一条半截记录去拼路径。
 */
export function sanitizeRecord(raw, { now = new Date().toISOString() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.artifactId !== 'string' || !/^art_[a-f0-9]{16}$/.test(raw.artifactId)) return null;
  // 路径长度也要有上限：索引是落盘文件，一条 10 MB 的 path 会让每次写盘
  // 都把它重新序列化一遍。
  if (typeof raw.path !== 'string' || raw.path.length > 4096 || !path.isAbsolute(raw.path)) return null;
  const scope = ['input', 'output', 'final'].includes(raw.scope) ? raw.scope : 'output';
  const size = Number(raw.size);
  const createdAt = asDate(raw.createdAt, now);
  const record = {
    artifactId: raw.artifactId,
    scope,
    name: asText(raw.name, 200) || path.basename(raw.path).slice(0, 200),
    mediaType: asText(raw.mediaType, 120) || 'application/octet-stream',
    size: Number.isFinite(size) && size >= 0 ? Math.trunc(size) : 0,
    // 空串表示「没有算哈希」，不是「哈希是空」。两者在重复识别里含义不同。
    sha256: typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.sha256) ? raw.sha256 : '',
    hashSkipped: raw.hashSkipped === true,
    path: raw.path,
    // 注册时的运行目录。只在该运行的权限允许时才会被当作额外授权根。
    root:
      typeof raw.root === 'string' && raw.root.length <= 4096 && path.isAbsolute(raw.root) ? raw.root : '',
    projectId: asText(raw.projectId, 40),
    runId: /^run_[A-Za-z0-9_-]{4,60}$/.test(String(raw.runId || '')) ? raw.runId : '',
    taskId: asText(raw.taskId, 40),
    stepId: asText(raw.stepId, 40),
    sourceHarness: asText(raw.sourceHarness, 40),
    shared: raw.shared === true,
    duplicateOf: /^art_[a-f0-9]{16}$/.test(String(raw.duplicateOf || '')) ? raw.duplicateOf : '',
    mtimeMs: Number.isFinite(Number(raw.mtimeMs)) ? Number(raw.mtimeMs) : 0,
    createdAt,
    updatedAt: asDate(raw.updatedAt, createdAt),
  };

  const text = raw.text;
  if (
    text &&
    typeof text === 'object' &&
    typeof text.path === 'string' &&
    text.path.length <= 4096 &&
    path.isAbsolute(text.path)
  ) {
    record.text = {
      path: text.path,
      kind: asText(text.kind, 20),
      status: asText(text.status, 20),
      chars: Number.isFinite(Number(text.chars)) ? Math.max(0, Math.trunc(Number(text.chars))) : 0,
      extractorVersion: asText(text.extractorVersion, 40),
    };
  } else {
    record.text = null;
  }
  record.extractStatus = asText(raw.extractStatus, 20);
  // 版本记录（P-308）：同一个文件被改写前的内容指纹。只留最近 5 版：
  // 用户要的是「它改过几次、上一次是什么样」，不是完整版本库。
  record.history = Array.isArray(raw.history)
    ? raw.history
        .filter((item) => item && typeof item === 'object')
        .slice(-5)
        .map((item) => ({
          sha256: typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) ? item.sha256 : '',
          size: Number.isFinite(Number(item.size)) ? Math.max(0, Math.trunc(Number(item.size))) : 0,
          mtimeMs: Number.isFinite(Number(item.mtimeMs)) ? Number(item.mtimeMs) : 0,
          updatedAt: asDate(item.updatedAt, ''),
          runId: /^run_[A-Za-z0-9_-]{4,60}$/.test(String(item.runId || '')) ? item.runId : '',
        }))
    : [];
  return record;
}

/**
 * 记录是不是「同一个文件」：路径、大小、mtime 三项都没变。
 *
 * 用它跳过重复哈希：界面每打开一次产出面板都重新算一遍 200 个文件的
 * sha256，会让「看一眼产出」变成一次磁盘扫描。
 */
export function sameFileState(record, { size, mtimeMs }) {
  if (!record) return false;
  return Number(record.size) === Number(size) && Number(record.mtimeMs) === Number(mtimeMs);
}
