/**
 * 工作区路径安全助手：分支工作区（branch-workspace）与任务级隔离目录
 * （task-workspace）共用同一套边界规则。
 *
 * 规则只有一条：所有复制/扫描/写回都必须在授权根的真实路径内，
 * 每一层都拒绝符号链接/接合点，并禁止绝对路径、`..`、保留名与超长路径。
 * 它不是操作系统级沙箱（见 sandbox/policy.js）；这里防的是「路径写歪/链接
 * 逃逸把文件搬到根外」，不限制 Agent 进程自身的系统调用。
 */

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { isInsideRoot } from '../security.js';

export const WORKSPACE_GUARD_LIMITS = Object.freeze({
  maxFiles: 500,
  maxBytes: 64 * 1024 * 1024,
  maxDepth: 32,
  maxPathChars: 240,
  maxSegmentChars: 120,
  maxSkipped: 100,
});

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$?|conout\$?|clock\$?)(\..*)?$/i;
// Windows 8.3 短名别名（如 ICOLIN~1 / GIT~1）：不依赖系统是否生成短名，一律按文本拒绝；
// 已存在层的真实 basename 还会在下面逐层比对，防止其他形式的别名。
const WINDOWS_SHORT_NAME = /~\d/;
const INVALID_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f]/;
const PROTECTED_SEGMENTS = new Set(['.icolink', '.git', '.hg', '.svn']);

function guardError(code, message, reason) {
  const error = new Error(message || code);
  error.code = code;
  if (reason) error.reason = reason;
  return error;
}

/**
 * 收敛相对路径为 POSIX 风格的 `a/b/c`。
 * 不安全（绝对路径、盘符、`..`、`.`、空段、保留名、尾随点/空格、超长）返回 null。
 */
export function normalizeRelativePath(value) {
  if (typeof value !== 'string') return null;
  const text = value;
  if (!text || text.includes('\u0000') || /[\r\n]/.test(text)) return null;
  if (text.startsWith('/') || text.startsWith('\\') || /^[A-Za-z]:/.test(text)) return null;
  if (path.isAbsolute(text)) return null;
  const segments = text.split(/[\\/]/);
  if (!segments.length || segments.length > WORKSPACE_GUARD_LIMITS.maxDepth) return null;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
    if (segment.length > WORKSPACE_GUARD_LIMITS.maxSegmentChars) return null;
    if (INVALID_SEGMENT_CHARS.test(segment)) return null;
    if (/[. ]$/.test(segment)) return null;
    if (WINDOWS_SHORT_NAME.test(segment)) return null;
    if (WINDOWS_RESERVED.test(segment)) return null;
  }
  const normalized = segments.join('/');
  if (normalized.length > WORKSPACE_GUARD_LIMITS.maxPathChars) return null;
  return normalized;
}

/** 目录/冲突去重键：大小写一律视为同一路径（Windows 大小写不敏感，跨平台保守处理）。 */
export function pathKey(relative) {
  return String(relative || '').toLowerCase();
}

/** 隔离目录与合并禁止触碰的工作区元数据/版本库目录（任意一层，不只是第一段）。 */
export function isProtectedRelativePath(relative) {
  const normalized = normalizeRelativePath(relative);
  if (!normalized) return true;
  return normalized.split('/').some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()));
}

export async function resolveRealRoot(asked) {
  const absolute = path.resolve(String(asked || '.'));
  try {
    return await fs.realpath(absolute);
  } catch {
    throw guardError('root_unavailable', `工作区目录不可用：${absolute}`);
  }
}

/**
 * 校验相对路径的每一层：lstat 拒绝链接/接合点、中间层必须是目录，
 * 已存在的每一层 realpath 都必须在根内。返回最终路径与是否存在。
 */
export async function assertSafePath(rootReal, relative) {
  const normalized = normalizeRelativePath(relative);
  if (!normalized) throw guardError('unsafe_path', '非法相对路径', 'invalid_path');
  const segments = normalized.split('/');
  let current = rootReal;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    if (!isInsideRoot(rootReal, current)) {
      throw guardError('unsafe_path', '路径越出授权根', 'outside');
    }
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { full: path.join(rootReal, ...segments), relative: normalized, exists: false };
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw guardError('unsafe_path', '路径含符号链接或接合点', 'symlink');
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw guardError('unsafe_path', '中间层不是目录', 'not_directory');
    }
    if (index === segments.length - 1 && !info.isDirectory() && !info.isFile()) {
      throw guardError('unsafe_path', '目标不是普通文件或目录', 'not_file');
    }
    let real;
    try {
      real = await fs.realpath(current);
    } catch {
      throw guardError('unsafe_path', '路径无法解析真实位置', 'unresolvable');
    }
    if (!isInsideRoot(rootReal, real)) {
      throw guardError('unsafe_path', '路径真实位置越出授权根', 'outside');
    }
    // 逐层比对输入段与真实 basename（大小写折叠）：Windows 8.3 短名/其它别名
    // 在 realpath 后暴露出真实长名，与输入不一致时拒绝，避免绕过受保护目录检查。
    if (path.basename(real).toLowerCase() !== segments[index].toLowerCase()) {
      throw guardError('unsafe_path', '路径包含短名或别名', 'alias');
    }
  }
  return { full: current, relative: normalized, exists: true };
}

/** 逐层创建目录（只在根内、每一层创建后复核 lstat + realpath）。 */
export async function ensureDirInsideRoot(rootReal, relativeDir) {
  const normalized = normalizeRelativePath(relativeDir);
  if (!normalized && relativeDir !== '') throw guardError('unsafe_path', '非法目录路径', 'invalid_path');
  let current = rootReal;
  const segments = normalized ? normalized.split('/') : [];
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!isInsideRoot(rootReal, current)) throw guardError('unsafe_path', '目录越出授权根', 'outside');
    let info = null;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw guardError(
          'unsafe_path',
          '目录层是链接或不是目录',
          info.isSymbolicLink() ? 'symlink' : 'not_directory',
        );
      }
    } else {
      try {
        await fs.mkdir(current);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      info = await fs.lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw guardError('unsafe_path', '新建目录层异常', 'symlink');
      }
    }
    const real = await fs.realpath(current);
    if (!isInsideRoot(rootReal, real)) throw guardError('unsafe_path', '目录真实位置越出授权根', 'outside');
    if (path.basename(real).toLowerCase() !== segment.toLowerCase()) {
      throw guardError('unsafe_path', '目录路径包含短名或别名', 'alias');
    }
  }
  return current;
}

/** 读取文件 sha256（流式，避免把大文件整块读进内存）。 */
export async function sha256File(full) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(full);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

export async function safeCurrentFileHash(rootReal, relative) {
  let safe;
  try {
    safe = await assertSafePath(rootReal, relative);
  } catch (error) {
    return { exists: false, safe: false, reason: error?.reason || 'unsafe_path', sha256: '' };
  }
  if (!safe.exists) return { exists: false, safe: true, sha256: '' };
  let info;
  try {
    info = await fs.lstat(safe.full);
  } catch {
    return { exists: false, safe: true, sha256: '' };
  }
  if (info.isSymbolicLink()) return { exists: true, safe: false, reason: 'symlink', sha256: '' };
  if (!info.isFile()) return { exists: true, safe: false, reason: 'not_file', sha256: '' };
  try {
    return { exists: true, safe: true, sha256: await sha256File(safe.full), size: info.size };
  } catch {
    return { exists: true, safe: false, reason: 'unreadable', sha256: '' };
  }
}
