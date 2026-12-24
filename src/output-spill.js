/**
 * 单步输出溢出落盘（P2-5）。
 *
 * 展示/上下文上限（默认 2 MB，可配置 100k..2M）与落盘硬上限分开：
 * - 展示文本超过软上限时截断在内存里，后续可见文本写到 `<数据目录>/output-spills/<runId>-<stepId>.txt`；
 * - 落盘也有硬上限（4M 字符 / 16 MB 读取边界），超过才由 runner 终止进程；
 * - 路径由 runId/stepId 严格白名单推导，不接受任意路径；父目录与目标文件都拒绝符号链接/非普通文件；
 * - 写入的是展示过滤 + 脱敏后的文本，不落未脱敏原文。
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export const SPILL_LIMITS = Object.freeze({
  maxChars: 4_000_000,
  maxBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
});

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SPILL_NAME_RE = /^run_[A-Za-z0-9_-]{4,40}-[A-Za-z0-9_-]{1,40}\.txt$/;
const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

/** 由数据目录 + runId/stepId 推导溢出文件路径；任何不合法输入返回空串。 */
export function spillFileOf(dataDir, runId, stepId) {
  if (typeof dataDir !== 'string' || !dataDir) return '';
  if (!RUN_ID_RE.test(String(runId || '')) || !STEP_ID_RE.test(String(stepId || ''))) return '';
  return path.join(path.resolve(dataDir), 'output-spills', `${runId}-${stepId}.txt`);
}

function assertSafeDir(dir) {
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('unsafe_spill_dir');
}

function ensureParentDir(file) {
  const dir = path.dirname(file);
  try {
    assertSafeDir(dir);
    return;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeDir(dir);
}

/**
 * 溢出文件总量兜底：按修改时间从旧到新删，直到目录占用回到上限内。
 * 只处理自己的白名单文件名与普通文件（拒绝符号链接），失败不影响主流程。
 */
export function pruneSpillDir(dir, { maxTotalBytes = SPILL_LIMITS.maxTotalBytes, keepFile = '' } = {}) {
  const cap = Math.max(0, Number(maxTotalBytes) || SPILL_LIMITS.maxTotalBytes);
  let names = [];
  try {
    assertSafeDir(dir);
    names = readdirSync(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const keep = keepFile ? path.resolve(keepFile) : '';
  const entries = [];
  let total = 0;
  for (const name of names) {
    if (!SPILL_NAME_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const info = lstatSync(full);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      total += info.size;
      entries.push({ full, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      /* 并发删除/不可读：跳过 */
    }
  }
  if (total <= cap) return { removed: 0, bytes: total };
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const entry of entries) {
    if (total <= cap) break;
    if (entry.full === keep) continue;
    try {
      unlinkSync(entry.full);
      total -= entry.size;
      removed += 1;
    } catch {
      /* 删不掉就继续看下一条 */
    }
  }
  return { removed, bytes: total };
}

export function pruneSpills(dataDir, options = {}) {
  if (typeof dataDir !== 'string' || !dataDir) return { removed: 0, bytes: 0 };
  return pruneSpillDir(path.join(path.resolve(dataDir), 'output-spills'), options);
}

function assertSafeFile(file) {
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('unsafe_spill_path');
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 有界的溢出写入器：write(text) 返回是否触到了落盘硬上限。
 * 不抛异常；写失败时 spillSaved 保持 false，调用方据此如实说明。
 */
export function createSpillWriter({ spillPath = '', maxChars = SPILL_LIMITS.maxChars } = {}) {
  const safePath = typeof spillPath === 'string' && spillPath && path.isAbsolute(spillPath) ? spillPath : '';
  const cap = Math.max(
    1_000,
    Math.min(SPILL_LIMITS.maxChars, Math.floor(Number(maxChars) || SPILL_LIMITS.maxChars)),
  );
  let written = 0;
  let fd = null;
  let saved = false;
  let truncated = false;
  let error = '';

  const closeFd = () => {
    if (fd == null) return;
    try {
      closeSync(fd);
    } catch {
      /* 已关闭 */
    }
    fd = null;
  };

  const openTarget = () => {
    ensureParentDir(safePath);
    try {
      pruneSpillDir(path.dirname(safePath), {
        maxTotalBytes: SPILL_LIMITS.maxTotalBytes,
        keepFile: safePath,
      });
    } catch {
      /* 清理旧溢出文件失败不影响本次写入 */
    }
    const exists = assertSafeFile(safePath);
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      (exists ? fsConstants.O_APPEND : fsConstants.O_TRUNC) |
      NOFOLLOW;
    const handle = openSync(safePath, flags, 0o600);
    try {
      const info = fstatSync(handle);
      if (!info.isFile()) throw new Error('unsafe_spill_path');
      return handle;
    } catch (openError) {
      try {
        closeSync(handle);
      } catch {
        /* 已关闭 */
      }
      throw openError;
    }
  };

  const write = (text) => {
    const value = String(text ?? '');
    if (!value) return { written: 0, overflow: false };
    const room = cap - written;
    if (room <= 0) {
      truncated = true;
      return { written: 0, overflow: true };
    }
    const part = value.slice(0, room);
    const overflow = value.length > room;
    if (overflow) truncated = true;
    written += part.length;
    if (!safePath) return { written: part.length, overflow };
    try {
      if (fd == null) {
        if (assertSafeFile(safePath)) unlinkSync(safePath);
        fd = openTarget();
      }
      writeSync(fd, part, null, 'utf8');
      saved = true;
    } catch (writeError) {
      error = String(writeError?.message || writeError).slice(0, 160);
      saved = false;
      closeFd();
    }
    return { written: part.length, overflow };
  };

  const close = () => closeFd();

  const summary = () => ({
    spilledChars: written,
    spillSaved: saved,
    spillTruncated: truncated,
    ...(error ? { spillError: error } : {}),
  });

  return { write, close, summary };
}

/** 读取溢出文件（有界、拒绝符号链接与超大文件）；不存在返回 ok:false。 */
export function readSpillText(
  dataDir,
  runId,
  stepId,
  { maxChars = SPILL_LIMITS.maxChars, maxBytes = SPILL_LIMITS.maxBytes } = {},
) {
  const file = spillFileOf(dataDir, runId, stepId);
  if (!file) return { ok: false, reason: 'invalid', text: '', truncated: false, bytes: 0 };
  let fd = null;
  try {
    assertSafeDir(path.dirname(file));
    if (!assertSafeFile(file)) {
      return { ok: false, reason: 'missing', text: '', truncated: false, bytes: 0 };
    }
    fd = openSync(file, fsConstants.O_RDONLY | NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile()) return { ok: false, reason: 'unsafe', text: '', truncated: false, bytes: 0 };
    if (info.size <= 0) return { ok: false, reason: 'empty', text: '', truncated: false, bytes: 0 };
    const capBytes = Math.max(
      1_024,
      Math.min(SPILL_LIMITS.maxBytes, Math.floor(Number(maxBytes) || SPILL_LIMITS.maxBytes)),
    );
    if (info.size > capBytes) {
      return { ok: false, reason: 'too_large', text: '', truncated: true, bytes: info.size };
    }
    const capChars = Math.max(
      1,
      Math.min(SPILL_LIMITS.maxChars, Math.floor(Number(maxChars) || SPILL_LIMITS.maxChars)),
    );
    const size = Math.min(info.size, Math.min(capBytes, capChars * 4 + 8));
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const content = buffer.subarray(0, offset).toString('utf8');
    const text = content.slice(0, capChars);
    return {
      ok: true,
      reason: '',
      text,
      truncated: info.size > offset || content.length > capChars,
      bytes: info.size,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable',
      text: '',
      truncated: false,
      bytes: 0,
    };
  } finally {
    if (fd != null) {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
  }
}
