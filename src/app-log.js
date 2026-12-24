/**
 * 打包版应用日志（P2-4）：写到 `<数据目录>/logs/app.log` 的滚动文件。
 *
 * 边界：
 * - 默认脱敏（复用 redactBoundedText）：不记录密钥/Bearer/完整敏感正文；
 * - 单行限长、单文件限额、最多保留 maxFiles 个文件（app.log + .1/.2…）；
 * - 开发模式默认不启用（由调用方按 packaged/显式开关决定），避免 npm start 重复混乱；
 * - 目录/文件若被换成符号链接一律 fail-closed 不写；清空只删自己命名的日志文件。
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { redactBoundedText } from './redact-value.js';

export const APP_LOG_LIMITS = Object.freeze({
  maxBytes: 1_000_000,
  maxFiles: 3,
  maxLineChars: 2_000,
  tailChars: 80_000,
  maxTailLines: 400,
});

const LOG_NAME = 'app.log';
const LOG_FILE_RE = /^app\.log(?:\.\d{1,2})?$/;

export function appLogDirOf(dataDir) {
  return path.join(path.resolve(String(dataDir || '.')), 'logs');
}

function fileInfo(file) {
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return info;
  } catch {
    return null;
  }
}

/** 是否存在目录项（不跟随符号链接；权限错误按存在处理以便 fail-closed）。 */
function hasEntry(file) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

function dirSafe(dir) {
  try {
    const info = lstatSync(dir);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/** 清空日志目录里我们自己的滚动日志文件；返回删除数量。 */
export function clearAppLogs(dataDir) {
  const dir = appLogDirOf(dataDir);
  if (!existsSync(dir)) return 0;
  try {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return 0;
  } catch {
    return 0;
  }
  let removed = 0;
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!LOG_FILE_RE.test(name)) continue;
    const full = path.join(dir, name);
    if (!fileInfo(full)) continue;
    try {
      unlinkSync(full);
      removed += 1;
    } catch {
      /* 删不掉就跳过，不假装清空 */
    }
  }
  return removed;
}

function readTailOfFile(file, maxBytes) {
  const info = fileInfo(file);
  if (!info || info.size <= 0) return '';
  const size = Math.min(info.size, Math.max(0, Math.floor(maxBytes)));
  if (size <= 0) return '';
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(size);
    const read = readSync(fd, buffer, 0, size, info.size - size);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return '';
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

export function createAppLogger({
  dataDir,
  enabled = true,
  maxBytes = APP_LOG_LIMITS.maxBytes,
  maxFiles = APP_LOG_LIMITS.maxFiles,
  maxLineChars = APP_LOG_LIMITS.maxLineChars,
  now = () => new Date(),
} = {}) {
  const dir = appLogDirOf(dataDir);
  const file = path.join(dir, LOG_NAME);
  const capBytes = Math.max(
    1_024,
    Math.min(64 * 1024 * 1024, Math.floor(Number(maxBytes) || APP_LOG_LIMITS.maxBytes)),
  );
  const capFiles = Math.max(1, Math.min(10, Math.floor(Number(maxFiles) || APP_LOG_LIMITS.maxFiles)));
  const capLine = Math.max(
    200,
    Math.min(8_000, Math.floor(Number(maxLineChars) || APP_LOG_LIMITS.maxLineChars)),
  );
  let lastError = '';
  let broken = false;

  const fail = (error) => {
    lastError = String(error?.message || error || '').slice(0, 200);
    broken = true;
    return false;
  };

  const rotateIfNeeded = (incomingBytes) => {
    if (!dirSafe(dir)) return fail(new Error('日志目录不是普通目录'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const current = fileInfo(file);
    if (!current) {
      if (hasEntry(file)) return fail(new Error('日志文件不是普通文件'));
      return;
    }
    if (current.size + incomingBytes <= capBytes) return;
    if (capFiles <= 1) {
      unlinkSync(file);
      return;
    }
    const oldest = path.join(dir, `${LOG_NAME}.${capFiles - 1}`);
    if (hasEntry(oldest)) {
      if (!fileInfo(oldest)) throw new Error('旧日志文件不是普通文件');
      unlinkSync(oldest);
    }
    for (let index = capFiles - 2; index >= 1; index -= 1) {
      const from = path.join(dir, `${LOG_NAME}.${index}`);
      const to = path.join(dir, `${LOG_NAME}.${index + 1}`);
      if (fileInfo(from)) renameSync(from, to);
    }
    renameSync(file, path.join(dir, `${LOG_NAME}.1`));
  };

  const log = (level, scope, message) => {
    if (!enabled || broken) return false;
    try {
      const safeLevel = ['debug', 'info', 'warn', 'error'].includes(String(level)) ? String(level) : 'info';
      const safeScope =
        String(scope || 'app')
          .replace(/[^A-Za-z0-9_.-]/g, '')
          .slice(0, 40) || 'app';
      const text = redactBoundedText(String(message ?? '').replace(/[\r\n]+/g, ' '), capLine);
      const line = `[${now().toISOString()}] [${safeLevel}] [${safeScope}] ${text}\n`;
      rotateIfNeeded(Buffer.byteLength(line));
      if (broken) return false;
      if (hasEntry(file) && !fileInfo(file)) return fail(new Error('日志文件不是普通文件'));
      appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  };

  const readTail = (limit = APP_LOG_LIMITS.tailChars) => {
    const maxChars = Math.max(
      200,
      Math.min(APP_LOG_LIMITS.tailChars, Math.floor(Number(limit) || APP_LOG_LIMITS.tailChars)),
    );
    if (!existsSync(dir) || !dirSafe(dir)) {
      return { available: false, text: '', truncated: false, files: [], totalBytes: 0 };
    }
    const ordered = [];
    for (let index = capFiles - 1; index >= 1; index -= 1) {
      const name = `${LOG_NAME}.${index}`;
      const full = path.join(dir, name);
      const info = fileInfo(full);
      if (info) ordered.push({ name, file: full, size: info.size });
    }
    const active = fileInfo(file);
    if (active) ordered.push({ name: LOG_NAME, file, size: active.size });
    const files = ordered
      .slice()
      .reverse()
      .map((entry) => ({ name: entry.name, bytes: entry.size }));
    const pieces = [];
    let totalBytes = 0;
    for (const entry of ordered) {
      totalBytes += entry.size;
      pieces.push(readTailOfFile(entry.file, Math.max(maxChars * 4, 64 * 1024)));
    }
    const joined = pieces.join('');
    const lines = joined.split('\n');
    const boundedLines = lines.slice(-APP_LOG_LIMITS.maxTailLines).join('\n');
    const truncated = joined.length > maxChars || lines.length > APP_LOG_LIMITS.maxTailLines;
    const text = redactBoundedText(boundedLines, maxChars);
    return { available: files.length > 0, text, truncated, files, totalBytes };
  };

  const clear = () => {
    const removed = clearAppLogs(dataDir);
    broken = false;
    lastError = '';
    return { cleared: true, removed };
  };

  const status = () => {
    const tailInfo = existsSync(dir) && dirSafe(dir) ? readTail(1) : { files: [], totalBytes: 0 };
    return {
      enabled: Boolean(enabled),
      fileCount: tailInfo.files.length,
      totalBytes: tailInfo.totalBytes,
      maxBytes: capBytes,
      maxFiles: capFiles,
      writable: !broken,
      lastError,
    };
  };

  return { dir, file, enabled: Boolean(enabled), log, readTail, clear, status };
}
