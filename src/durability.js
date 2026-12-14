/**
 * 目录项的持久性（T08）。
 *
 * `fsync` 一个**文件**只保证「这个文件的内容与它自己的元数据」落盘。它不覆盖
 * 父目录里的那条目录项：`rename(temp, journal)` 之后，新名字可能还在内存/磁盘
 * 缓存里。断电时可能出现「文件内容在、名字不在」，或者反过来。
 *
 * 事务日志本来就靠「临时文件 + fsync + rename」做到原子替换，所以要补的是**父目录
 * 同步**；`target → old`、`stage → target` 这些目录 rename 同理。
 *
 * 两个平台的语义不一样，这里不假装一样：
 *
 * - **POSIX**：`open(dir, O_RDONLY)` 拿到目录 fd，`fsync` 它，父目录的目录项就
 *   落盘了。这是标准做法，Linux 与 macOS 都支持。
 * - **Windows**：Node 打不开目录句柄，也没有公开的 `FlushFileBuffers` 封装；
 *   NTFS 的元数据持久化由系统的事务日志决定，应用层拿不到「目录项已落盘」这个
 *   保证。所以这里返回 `level: 'fsync-only'`，如实说明「只做到文件级」。
 *
 * 失败分两种，调用方必须区别对待：
 *
 * - `supported: false`：这台机器/这个文件系统不支持目录同步（EINVAL、ENOTSUP…）。
 *   属于**能力降级**，不阻断事务，但必须记进日志与结果，不能宣称断电安全；
 * - `supported: true` 且 `ok: false`：真的同步失败（EIO、ENOSPC…）。此时事务
 *   现场是否落盘无法确定，调用方必须停下破坏性动作，不能继续删旧目录/删日志。
 */

import { closeSync, constants, fsyncSync, openSync } from 'node:fs';

/** 目录同步「这个平台/文件系统做不到」，不是故障。 */
const UNSUPPORTED_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EACCES', 'EBADF', 'ENOSYS']);

/** 同步失败且无法确定现场是否落盘：调用方必须停下。 */
export class DurabilityError extends Error {
  constructor(message, { code = '', cause = null } = {}) {
    super(message, { cause });
    this.name = 'DurabilityError';
    this.code = code;
  }
}

/** 本平台的持久性档位。写进事务日志，也是文档里那张表的事实来源。 */
export function durabilityProfile() {
  if (process.platform === 'win32') {
    return {
      level: 'fsync-only',
      dirSync: false,
      reason: 'Windows 无法对目录句柄 fsync：目录项由 NTFS 决定，应用层拿不到保证',
    };
  }
  return { level: 'fsync-dir', dirSync: true, reason: '' };
}

/**
 * 同步一个目录项。
 *
 * @param {string} dir
 * @param {{openSync?: Function, fsyncSync?: Function, closeSync?: Function}} [deps] 注入点，仅供测试
 * @returns {{ok: boolean, supported: boolean, level: string, reason: string}}
 */
export function syncDirectory(dir, deps = {}) {
  const open = deps.openSync || openSync;
  const fsync = deps.fsyncSync || fsyncSync;
  const close = deps.closeSync || closeSync;

  // Windows 上先去开目录只会得到 EISDIR/EPERM，没有可用路径；直接按「做不到」返回，
  // 让调用方把它记成档位而不是当成故障。
  if (process.platform === 'win32') {
    return { ok: true, supported: false, level: 'fsync-only', reason: durabilityProfile().reason };
  }

  let fd = null;
  try {
    // O_DIRECTORY 不是所有 Node 构建都暴露：有就带上，没有也能用（open 目录本身合法）。
    fd = open(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
    fsync(fd);
    return { ok: true, supported: true, level: 'fsync-dir', reason: '' };
  } catch (error) {
    const code = String(error?.code || '');
    if (UNSUPPORTED_CODES.has(code)) {
      return {
        ok: false,
        supported: false,
        level: 'fsync-only',
        reason: `${code}: ${error?.message || error}`,
      };
    }
    return {
      ok: false,
      supported: true,
      level: 'unknown',
      reason: `${code || 'error'}: ${error?.message || error}`,
    };
  } finally {
    if (fd !== null) {
      try {
        close(fd);
      } catch {
        /* 关不掉不影响结论：同步已经发生或已经失败 */
      }
    }
  }
}
