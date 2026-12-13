/**
 * 产物正文的分页读取（P-306）。
 *
 * 「预览」不是「把文件读出来给界面」——那样一个 2 GB 的日志会把服务进程的
 * 内存直接吃光。这里只做一件事：从文件头部读有限的一段，再按字符切一页。
 *
 * 三个上限必须同时存在，少一个都能被绕过：
 * - `maxBytes`：一次最多读多少字节（挡住大文件）；
 * - `limit`：一页最多多少字符（挡住界面渲染）；
 * - `offset`：分页起点（挡住「翻到第 10 万页」式的反复读取）。
 *
 * 打开文件时尽量带 `O_NOFOLLOW`：路径检查与实际 open 之间的窗口关不死，
 * 但至少让「最后一刻被换成链接」在 POSIX 上直接失败。Windows 没有这个标志，
 * 那里只能依赖调用方在 open 之前做的 lstat + realpath 检查。
 */

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { ARTIFACT_LIMITS } from './metadata.js';
import { ArtifactError } from './validation.js';

/** O_NOFOLLOW 在 Windows 上不存在；按位或 0 即可，不要让整个表达式变成 NaN。 */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);

function clampInt(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

/**
 * 按授权读取一个产物的完整字节（导出用）。
 *
 * 与预览的区别只有两点：不截断（由调用方给 maxBytes），以及返回 Buffer。
 * 同样的 O_NOFOLLOW + dev/ino 复核必须保留——导出比预览更危险：预览截断在
 * 2 MB，导出会把整份文件带出应用边界。
 */
export async function readArtifactBytes(file, { expected = null, maxBytes = 32 * 1024 * 1024 } = {}) {
  // 硬上限由这一层自己夹：调用方传什么都不能让导出把整个磁盘读进内存。
  const cap = Math.min(
    Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 32 * 1024 * 1024,
    32 * 1024 * 1024,
  );
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw new ArtifactError('artifact_symlink', '产物在读取瞬间变成了链接，已拒绝', 403);
    }
    if (error?.code === 'ENOENT') {
      throw new ArtifactError('artifact_missing', '产物文件不存在或已被移动', 404);
    }
    throw new ArtifactError('artifact_unreadable', '产物文件无法读取', 500);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ArtifactError('artifact_not_file', '产物不是普通文件', 403);
    if (expected) {
      // ino 为 0（FAT/exFAT/部分网络盘）时退回 size + mtime：比只比 size 稳，
      // 也比完全不比好。真正的哈希一致性由 indexRun 负责。
      const sameIdentity =
        expected.ino === 0 || info.ino === 0
          ? info.size === expected.size && info.mtimeMs === expected.mtimeMs
          : info.dev === expected.dev && info.ino === expected.ino;
      if (!sameIdentity) {
        throw new ArtifactError('artifact_replaced', '产物在读取前被替换，已拒绝', 409);
      }
    }
    if (info.size > cap) {
      throw new ArtifactError(
        'artifact_too_large',
        `产物超过导出上限（${Math.round(cap / 1024 / 1024)} MB）`,
        413,
      );
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      // read 允许短读：一次只读一半不是错误，循环到 EOF 才是完整的。
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset < info.size) {
      throw new ArtifactError('artifact_short_read', '产物读取不完整，已拒绝导出', 500);
    }
    return buffer;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * 读一页正文。
 *
 * @returns {Promise<{kind: string, text: string|null, offset: number, limit: number,
 *   total: number, fileBytes: number, truncated: boolean, nextOffset: number|null,
 *   reason?: string}>}
 *   `kind`: text（原始文本）/ extracted（抽取出的副本）/ binary（不可按文本读）
 */
export async function readPreviewSlice(
  file,
  {
    offset = 0,
    limit = ARTIFACT_LIMITS.previewChars,
    maxBytes = ARTIFACT_LIMITS.maxPreviewBytes,
    kind = 'text',
    expected = null,
  } = {},
) {
  const start = clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const pageSize = clampInt(limit, 200, ARTIFACT_LIMITS.previewChars, ARTIFACT_LIMITS.previewChars);
  const byteCap = clampInt(maxBytes, 4096, ARTIFACT_LIMITS.maxPreviewBytes, ARTIFACT_LIMITS.maxPreviewBytes);

  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw new ArtifactError('artifact_symlink', '产物在读取瞬间变成了链接，已拒绝', 403);
    }
    if (error?.code === 'ENOENT') {
      throw new ArtifactError('artifact_missing', '产物文件不存在或已被移动', 404);
    }
    throw new ArtifactError('artifact_unreadable', '产物文件无法读取', 500);
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new ArtifactError('artifact_not_file', '产物不是普通文件', 403);
    }
    // 路径检查与 open 之间可能被换成另一个文件（祖先目录换成链接、rename
    // 同名替换）。路径字符串看不出来，dev/ino 能。没有 expected 时跳过，
    // 但 manager 一律会带。
    // FAT/exFAT 与部分网络盘上 ino 恒为 0，此时退回「大小」比较——比完全
    // 不比要好，且 size 至少能挡住「换成另一份长度不同的文件」。
    if (expected) {
      const sameIdentity =
        expected.ino === 0 || info.ino === 0
          ? info.size === expected.size && info.mtimeMs === expected.mtimeMs
          : info.dev === expected.dev && info.ino === expected.ino;
      if (!sameIdentity) {
        throw new ArtifactError('artifact_replaced', '产物在读取前被替换，已拒绝', 409);
      }
    }
    const toRead = Math.min(info.size, byteCap);
    const buffer = Buffer.alloc(toRead);
    if (toRead > 0) {
      const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
      if (bytesRead < toRead) buffer.fill(0, bytesRead);
    }
    // 头部出现 NUL 基本可以断定不是文本：要么是二进制，要么是编码不对。
    // 不把它硬解成乱码，交给调用方显示「不可预览」。
    const probe = buffer.subarray(0, Math.min(buffer.length, 1000));
    if (probe.includes(0)) {
      return {
        kind: 'binary',
        text: null,
        offset: 0,
        limit: pageSize,
        total: 0,
        fileBytes: info.size,
        truncated: false,
        partial: false,
        windowExhausted: false,
        nextOffset: null,
        reason: 'binary',
      };
    }
    let text = buffer.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const total = text.length;
    const from = Math.min(start, total);
    const slice = text.slice(from, from + pageSize);
    const next = from + slice.length;
    return {
      kind,
      text: slice,
      offset: from,
      limit: pageSize,
      total,
      fileBytes: info.size,
      // 两种截断都要说：正文本身还有下一页，或者文件大到我们只读了头部。
      truncated: next < total || info.size > byteCap,
      // 只读了头部时 total 只是「读到的这一段有多少字」，不是全文长度。
      // 界面必须据此改写「共 N 字」，否则它会对着一个 2 MB 的窗口报全文长度。
      partial: info.size > byteCap,
      // 窗口本身也读完了：文件比预览窗口大，且这一页已经到窗口末尾。
      // 界面要说清「预览到此为止」，不能让「下一页」变灰看起来像全文读完。
      windowExhausted: info.size > byteCap && next >= total,
      nextOffset: next < total ? next : null,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}
