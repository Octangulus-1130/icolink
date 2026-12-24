/**
 * 产物元数据（P-304）：文件名说明不了这是什么文件。
 *
 * 在 v1.3 之前，一个「产出」只是一条相对路径字符串。界面能列出它，但答不出
 * 三件用户真会问的事：这文件多大、是什么类型、和上次那份是不是同一个东西。
 * 更麻烦的是附件：`.docx` 只是个后缀，里面可以是文本、可以是 ZIP 炸弹、
 * 也可以是一个改了名字的 PDF——按后缀决定「要不要抽文本」迟早会抽错。
 *
 * 这里只做**纯函数**：给一段字节，回答「它是什么」。不读配置、不落盘、不抛
 * 业务异常，所以它可以被上传链路、产物索引和测试同时使用，谁也不依赖谁。
 *
 * 识别顺序是「内容优先」：先看魔数，再看 ZIP 中央目录里的条目名，最后才用
 * 后缀补一个更细的文本子类型（`text/markdown` 与 `text/plain` 的差别不在
 * 字节里，只存在于用户的命名习惯里）。后缀永远不会把二进制说成文本。
 */

import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

/** 算哈希时同样不跟随最后一段链接：路径检查与 open 之间的窗口关不死。 */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);

/** 索引记录格式版本。加字段不必动它，改语义才动。 */
export const ARTIFACT_SCHEMA = 1;

/**
 * 产物的全部硬上限，集中一处。
 *
 * 这些值决定「打开一个产出」要花多少 I/O：没有上限时，一个 2 GB 的日志文件
 * 会让预览面板先把整份读进内存再截断——用户看到的是界面卡死，而不是错误。
 */
export const ARTIFACT_LIMITS = Object.freeze({
  /** 落盘记录里的文件名上限。再长就不是名字，是一段正文。 */
  maxNameChars: 200,
  /**
   * 计算 sha256 的字节上限。
   *
   * 哈希是「重复文件识别」的唯一依据，但把 64 个 32 MB 的附件全哈希一遍
   * 会让上传多等十几秒。超过这个值的文件记为 hashSkipped，而不是算一个
   * 半截哈希冒充完整结果——半截哈希会让两份不同的文件看起来一样。
   */
  maxHashBytes: 16 * 1024 * 1024,
  /** 预览一次最多读多少字节。字符分页在读完这一段之后进行。 */
  maxPreviewBytes: 2 * 1024 * 1024,
  /** 预览一页的字符数。2 万字符在面板里大约是一屏半。 */
  previewChars: 20_000,
  /** 识别文件类型时最多看多少字节。 */
  sniffBytes: 64 * 1024,
  /** 一次运行最多索引多少个产物。与任务追踪的 600 个文件上限分开管。 */
  maxListPerRun: 200,
  /** 索引里最多保留多少条记录。 */
  maxEntries: 2_000,
  /** 默认保留天数。0 表示不按时间清理。 */
  retentionDays: 30,
});

/** 产物 id 的形状。路由与索引都用它做第一道校验，不接受任意字符串。 */
export const ARTIFACT_ID_RE = /^art_[a-f0-9]{16}$/;

/** 三种归属：输入材料、任务产出、最终交付。 */
export const ARTIFACT_SCOPES = Object.freeze(['input', 'output', 'final']);

const OOXML_MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** 后缀只用来细分「已经确认是文本」的文件，不参与文本/二进制的判定。 */
const TEXT_SUBTYPES = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};

/** 这些 mediaType 可以直接按文本读。预览面板据此决定要不要显示正文。 */
export function isTextMediaType(mediaType) {
  const value = String(mediaType || '');
  return (
    value.startsWith('text/') ||
    value === 'application/json' ||
    value === 'application/x-ndjson' ||
    value === 'application/xml' ||
    value === 'application/yaml' ||
    value === 'image/svg+xml'
  );
}

export function extOf(fileName) {
  const name = String(fileName || '');
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

/** 只留叶子名并收窄字符集：这份字符串会进 JSON、界面和路由。 */
export function normalizeName(value) {
  const leaf =
    String(value || '')
      .split(/[\\/]/)
      .pop() || '';
  // bidi 控制符（U+202A–E、U+2066–9）与零宽连接符能把 `exe.txt` 在界面上
  // 显示成 `txt.exe`；控制字符同理。展示层不做转义，就在入口剥掉。
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return (cleaned || 'file').slice(0, ARTIFACT_LIMITS.maxNameChars);
}

/**
 * 产物 id 由「绝对路径」决定，而不是由内容或归属决定。
 *
 * 内容寻址（按哈希命名）听起来更优雅，但它会让「同一个文件被改写」变成
 * 一条新记录、旧记录变成孤儿：用户要的是「这个文件的历史」，不是「所有
 * 相同内容的副本」。路径稳定时 id 也稳定，预览链接因此不会在两次打开之间失效。
 *
 * 归属（input/output/final）刻意**不**参与 id：一个文件先作为附件上传、
 * 后来又被 Agent 改写，它仍然是同一个文件；把归属算进 id 会让它凭空多出
 * 两条记录，而「它在哪一步变成交付物」只是一次状态变化。
 */
export function artifactIdOf(absPath) {
  const key = process.platform === 'win32' ? String(absPath || '').toLowerCase() : String(absPath || '');
  return `art_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

export function sha256Buffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 给文件算哈希；超过上限时返回空串。
 *
 * 调用方必须把空串读成「没有算」，不能读成「内容为空」——两者在下游的含义
 * 完全不同：前者是「不知道是不是重复」，后者是「这是一个空文件」。
 */
export async function sha256File(file, { maxBytes = ARTIFACT_LIMITS.maxHashBytes } = {}) {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return '';
    // end 是闭区间：只读 stat 那一刻的大小。文件在哈希期间继续增长时，
    // 多出来的部分不能被算进来——否则 16 MB 的上限对增长中的文件失效。
    const end = info.size - 1;
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = createReadStream('', { fd: handle.fd, autoClose: false, start: 0, end });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    return hash.digest('hex');
  } catch {
    // ELOOP（最后一段是链接）/ EACCES / 文件被删：返回「没有算」，由调用方
    // 记成 hashSkipped。绝不能顺着链接去算另一个文件的哈希。
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

/* ── ZIP 中央目录：只看名字，不解压 ─────────────────────── */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;

/**
 * 读出 ZIP 中央目录里的条目名。
 *
 * 只读名字，不解压、不信任目录里声明的体积：这一步的目的是「判断这是哪种
 * 文档」，任何解压行为都必须发生在 Worker 的预算里（见 extract.js）。
 */
export function zipEntryNames(buffer, { maxEntries = 1024 } = {}) {
  const names = [];
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return names;
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 0xffff - 22);
  for (let at = buffer.length - 22; at >= floor; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIG) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return names;
  const declared = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const limit = Math.min(declared, maxEntries);
  for (let i = 0; i < limit; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIG) break;
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    if (cursor + 46 + nameLen > buffer.length) break;
    names.push(buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8'));
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** 按 OOXML 的主文档条目判断子类型；改名成 `.bin` 的 docx 也能认出来。 */
export function detectOoxmlKind(buffer) {
  const names = zipEntryNames(buffer);
  if (!names.length) return '';
  if (names.includes('word/document.xml')) return 'docx';
  if (names.includes('xl/workbook.xml') || names.includes('xl/sharedStrings.xml')) return 'xlsx';
  if (names.includes('ppt/presentation.xml')) return 'pptx';
  return '';
}

/* ── 魔数 ─────────────────────────────────────────────── */

function startsWith(buffer, bytes) {
  if (buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

function ascii(buffer, length) {
  return buffer.length >= length ? buffer.subarray(0, length).toString('latin1') : '';
}

/**
 * 判断一段字节像不像 UTF-8 文本。
 *
 * 只扫前 8 KB：一个二进制文件的开头几乎总有 NUL 或非法序列，扫完整个文件
 * 既慢又不会改变结论。GBK 等非 UTF-8 文本会被判为二进制——这不是缺陷，
 * 而是「宁可说读不了，也不要把乱码当正文」的同一条原则。
 */
export function looksLikeUtf8Text(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8 * 1024));
  if (sample.includes(0)) return false;
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample);
  } catch {
    return false;
  }
  let printable = 0;
  let total = 0;
  for (const ch of decoded) {
    const code = ch.codePointAt(0);
    total += 1;
    if (code === 9 || code === 10 || code === 13) printable += 1;
    else if (code >= 32 && code !== 0x7f) printable += 1;
  }
  return total > 0 && printable / total >= 0.98;
}

/**
 * 从内容判断文件类型。
 *
 * @returns {{mediaType: string, category: string, kind: string, detectedBy: string}}
 *   category: pdf / ooxml / image / archive / text / binary / empty
 *   kind: docx / xlsx / pptx / pdf / '' —— 抽取器按它选解析路径
 */
// eslint-disable-next-line complexity -- 按文件头识别常见多媒体格式的线性分支
export function sniffMedia(buffer, fileName = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { mediaType: 'application/x-empty', category: 'empty', kind: '', detectedBy: 'content' };
  }
  const ext = extOf(fileName);

  if (ascii(buffer, 5) === '%PDF-') {
    return { mediaType: 'application/pdf', category: 'pdf', kind: 'pdf', detectedBy: 'content' };
  }

  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mediaType: 'image/png', category: 'image', kind: '', detectedBy: 'content' };
  }
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) {
    return { mediaType: 'image/jpeg', category: 'image', kind: '', detectedBy: 'content' };
  }
  if (ascii(buffer, 6) === 'GIF87a' || ascii(buffer, 6) === 'GIF89a') {
    return { mediaType: 'image/gif', category: 'image', kind: '', detectedBy: 'content' };
  }
  if (ascii(buffer, 4) === 'RIFF' && ascii(buffer.subarray(8), 4) === 'WEBP') {
    return { mediaType: 'image/webp', category: 'image', kind: '', detectedBy: 'content' };
  }
  if (startsWith(buffer, [0x42, 0x4d])) {
    return { mediaType: 'image/bmp', category: 'image', kind: '', detectedBy: 'content' };
  }

  // ZIP 的三种头：普通条目、空包、跨卷标记。
  if (
    startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(buffer, [0x50, 0x4b, 0x07, 0x08])
  ) {
    const kind = detectOoxmlKind(buffer);
    if (kind) {
      return { mediaType: OOXML_MIME[kind], category: 'ooxml', kind, detectedBy: 'content' };
    }
    return { mediaType: 'application/zip', category: 'archive', kind: '', detectedBy: 'content' };
  }

  if (startsWith(buffer, [0x1f, 0x8b])) {
    return { mediaType: 'application/gzip', category: 'archive', kind: '', detectedBy: 'content' };
  }

  // P2-3：音视频暂不支持直接输入，按文件头识别出来才能在上传/材料里给明确指引。
  if (ascii(buffer, 3) === 'ID3' || startsWith(buffer, [0xff, 0xfb]) || startsWith(buffer, [0xff, 0xf3])) {
    return { mediaType: 'audio/mpeg', category: 'audio', kind: '', detectedBy: 'content' };
  }
  if (ascii(buffer, 4) === 'RIFF' && ascii(buffer.subarray(8), 4) === 'WAVE') {
    return { mediaType: 'audio/wav', category: 'audio', kind: '', detectedBy: 'content' };
  }
  if (ascii(buffer, 4) === 'RIFF' && ascii(buffer.subarray(8), 4) === 'AVI ') {
    return { mediaType: 'video/x-msvideo', category: 'video', kind: '', detectedBy: 'content' };
  }
  if (buffer.length >= 12 && ascii(buffer.subarray(4), 4) === 'ftyp') {
    const isAudio = ['.m4a', '.m4b', '.m4p'].includes(ext);
    return {
      mediaType: isAudio ? 'audio/mp4' : 'video/mp4',
      category: isAudio ? 'audio' : 'video',
      kind: '',
      detectedBy: 'content',
    };
  }
  if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
    const isAudio = ext === '.weba';
    return {
      mediaType: isAudio ? 'audio/webm' : 'video/webm',
      category: isAudio ? 'audio' : 'video',
      kind: '',
      detectedBy: 'content',
    };
  }
  if (ascii(buffer, 4) === 'OggS') {
    return { mediaType: 'audio/ogg', category: 'audio', kind: '', detectedBy: 'content' };
  }
  if (ascii(buffer, 4) === 'fLaC') {
    return { mediaType: 'audio/flac', category: 'audio', kind: '', detectedBy: 'content' };
  }

  if (looksLikeUtf8Text(buffer)) {
    return {
      mediaType: TEXT_SUBTYPES[ext] || 'text/plain',
      category: 'text',
      kind: '',
      detectedBy: 'content',
    };
  }

  if (
    ['.mp3', '.wav', '.m4a', '.flac', '.ogg', '.opus', '.aac', '.wma', '.aiff', '.mid', '.midi'].includes(ext)
  ) {
    return { mediaType: 'audio/octet-stream', category: 'audio', kind: '', detectedBy: 'ext' };
  }
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv', '.flv', '.mpg', '.mpeg', '.3gp'].includes(ext)) {
    return { mediaType: 'video/octet-stream', category: 'video', kind: '', detectedBy: 'ext' };
  }

  return { mediaType: 'application/octet-stream', category: 'binary', kind: '', detectedBy: 'content' };
}

/** 一个绝对路径名（不含扩展名）用来做展示时的兜底名称。 */
export function baseNameOf(absPath) {
  return normalizeName(path.basename(String(absPath || '')));
}
