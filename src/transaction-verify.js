/**
 * 事务恢复的**内容校验**：按日志里的描述符（相对路径 + 大小 + SHA-256）核对一棵
 * 目录树。
 *
 * 单独成模块的理由与 `transaction-fs.js` 相同：这部分是纯校验，不碰事务状态机；
 * 而且它是「不认「目录存在」当成功」这条原则的落点，值得独立读、独立测。
 *
 * 三条硬要求：
 * - 逐级 lstat，父目录必须是真目录、叶子必须是普通文件（不跟随链接）；
 * - 大小与哈希都要对，且**没有清单之外的条目**；
 * - 相对路径必须始终落在目标目录内部（拒绝绝对路径、`..`、反斜杠与 NUL）。
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants, lstatSync, openSync, closeSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';

/** 校验问题最多列这么多条：再多也读不完，日志与报错都会失控。 */
const MAX_PROBLEMS = 6;
const READ_BUFFER = 256 * 1024;
/** O_NOFOLLOW 只有 POSIX 有；Windows 上取 0，靠逐级 lstat 拦住链接。 */
const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

/** 描述符里的相对路径解析到 root 下，并确认没有越界。 */
export function resolveEntry(root, rel) {
  if (typeof rel !== 'string' || !rel) throw new Error('事务记录里有空路径');
  if (rel.includes('\0')) throw new Error(`事务记录里有 NUL 字符：${rel}`);
  // 清单统一用 POSIX 相对路径；反斜杠在 Windows 上同样是分隔符，不能只按 `/` 分段。
  if (rel.includes('\\')) throw new Error(`事务记录里有反斜杠路径：${rel}`);
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || path.isAbsolute(rel) || path.win32.isAbsolute(rel)) {
    throw new Error(`事务记录里有绝对路径：${rel}`);
  }
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`事务记录里有越界路径：${rel}`);
  }
  const base = path.resolve(root);
  const full = path.resolve(base, ...parts);
  if (!full.startsWith(`${base}${path.sep}`)) throw new Error(`事务记录里有越界路径：${rel}`);
  return full;
}

/** 逐级 lstat：父目录必须是真目录，叶子必须是普通文件（不跟随链接）。 */
function inspectEntry(root, rel) {
  const parts = rel.split('/');
  let current = path.resolve(root);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const shown = parts.slice(0, index + 1).join('/');
    const leaf = index === parts.length - 1;
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return { ok: false, missing: true, problem: `缺少 ${shown}` };
    }
    if (info.isSymbolicLink()) return { ok: false, problem: `符号链接 ${shown}` };
    if (leaf ? !info.isFile() : !info.isDirectory()) return { ok: false, problem: `不是普通文件 ${shown}` };
    if (leaf) return { ok: true, info, full: current };
  }
  return { ok: false, problem: `空路径 ${rel}` };
}

function sha256FileSync(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, fsConstants.O_RDONLY | NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(READ_BUFFER);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 找出恢复目标里不在清单内的条目。
 *
 * 允许的只有两样：清单里的文件，以及它们的祖先目录。其余一律报出来——空目录、
 * 额外文件、符号链接都不属于这份备份。备份时的 `listFiles()` 只记录普通文件、
 * 不记录空目录，所以「允许集合」是可复算的，不需要额外存一份树。
 */
function unexpectedEntries(root, files) {
  const expectedFiles = new Set(files.map((item) => String(item.path)));
  const expectedDirs = new Set();
  for (const item of files) {
    const parts = String(item.path).split('/');
    let rel = '';
    for (let index = 0; index < parts.length - 1; index += 1) {
      rel = rel ? `${rel}/${parts[index]}` : parts[index];
      expectedDirs.add(rel);
    }
  }
  const found = [];
  const walk = (rel) => {
    if (found.length >= MAX_PROBLEMS) return;
    const here = rel ? path.join(root, ...rel.split('/')) : root;
    let entries;
    try {
      entries = readdirSync(here, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_PROBLEMS) return;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        found.push(`清单外的符号链接 ${child}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (!expectedDirs.has(child)) {
          found.push(`清单外的目录 ${child}`);
          continue;
        }
        walk(child);
        continue;
      }
      if (!entry.isFile()) {
        found.push(`清单外的特殊文件 ${child}`);
        continue;
      }
      if (!expectedFiles.has(child)) found.push(`清单外的文件 ${child}`);
    }
  };
  walk('');
  return found;
}

/**
 * 恢复事务的校验：文件在、是普通文件、大小与哈希都对、路径仍在正式目录里，
 * 并且目录里**没有清单之外的东西**。
 *
 * 只算「存在」是不够的：目录被换过、内容被改过、多出同名链接，都必须在这里失败。
 * 只查清单内文件同样不够：多出来的文件没有任何哈希能证明它该在那儿，留着就等于
 * 把「谁都能往暂存目录里塞一个文件」变成「会原样装进正式目录」。
 */
export function verifyRestoreTree(root, expect) {
  const problems = [];
  const files = Array.isArray(expect?.files) ? expect.files : [];
  if (!files.length) return { ok: false, problems: ['描述符里没有文件清单'], checked: 0 };
  // 根目录本身必须是真目录：如果它是个链接，下面逐文件的 lstat 会**穿过链接**
  // 去校验链接目标里的内容，看起来一切正常，实际上校验的根本不是数据目录。
  try {
    if (lstatSync(root).isSymbolicLink()) return { ok: false, problems: [`${root} 是符号链接`], checked: 0 };
  } catch (error) {
    return { ok: false, problems: [`读不了 ${root}：${error?.message || error}`], checked: 0 };
  }
  for (const item of files) {
    if (problems.length >= MAX_PROBLEMS) break;
    let full;
    try {
      full = resolveEntry(root, item.path);
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    const shape = inspectEntry(root, item.path);
    if (!shape.ok) {
      problems.push(shape.problem);
      continue;
    }
    if (shape.info.size !== item.size) {
      problems.push(`大小不符 ${item.path}（${shape.info.size} != ${item.size}）`);
      continue;
    }
    let digest;
    try {
      digest = sha256FileSync(full);
    } catch (error) {
      problems.push(`读不了 ${item.path}：${error?.message || error}`);
      continue;
    }
    if (digest !== String(item.sha256).toLowerCase()) problems.push(`哈希不符 ${item.path}`);
  }
  // 清单内已经不对时不再走整棵树：报错信息已经够用，而且树可能本来就不全。
  if (!problems.length) problems.push(...unexpectedEntries(root, files));
  return { ok: problems.length === 0, problems, checked: files.length };
}
