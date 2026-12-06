/**
 * 附件上传：把用户拖进来 / 选进来的文件落到当前工作目录下。
 *
 * 为什么自己解析 multipart 而不引依赖：这个项目运行时零依赖（只有 devDependency
 * electron），为了收几个文件装一个 body parser 不值得。这里只实现「够用且严格」
 * 的一小部分：单层 form-data、有边界校验、有总量上限、超出就整份拒绝。
 *
 * 落点选在工作目录内的 `.icolink/uploads/<时间戳>-<随机串>/`，而不是用户家目录：
 * Harness 的 cwd 就是工作目录，文件放在这里它才能直接用相对路径读到；
 * 放到别处还得绕 --add-dir 或绝对路径，多一层不确定性。
 *
 * 安全边界（这一层是唯一「外部内容直接写盘」的入口）：
 * - 目录名带随机串，并发上传不会撞进同一个目录；
 * - 落盘前逐级拒绝符号链接 / Windows Junction，落盘后再用 realpath 复核；
 * - 用 `wx` 创建，冲突时换名而不是覆盖——静默覆盖等于丢用户的数据；
 * - 同时只解析有限个请求，避免多个 64 MB 请求把内存叠满。
 */

import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { extractText, needsTextExtraction } from './extract.js';
import { isInsideRoot } from './security.js';

// 单个请求的原始体积上限。拖一整个文件夹进来很容易超，所以给得比 JSON 宽得多。
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
// 一次最多收这么多文件：再多就不是「贴几个材料」而是批量导入了，界面也放不下。
export const MAX_UPLOAD_FILES = 64;
// 单个文件上限。总请求 64 MB 时，一个 60 MB 的「文本」附件既读不出字，又白白吃内存。
export const MAX_UPLOAD_FILE_BYTES = 32 * 1024 * 1024;
// 同时解析的上传请求数。请求体是整体进内存的，并发数就是内存倍率。
export const MAX_PARALLEL_UPLOADS = 2;

const SAFE_EXT = /^\.[A-Za-z0-9]{1,12}$/;

/**
 * 把客户端给的文件名压成一个安全的叶子名。
 *
 * 浏览器本身不会送来 `../`，但这是唯一一处「外部字符串直接参与路径拼接」的地方，
 * 不能依赖上游的善意：`webkitRelativePath` 会带上目录层级，某些客户端还会送
 * 绝对路径。这里一律只取最后一段，再把 Windows 不允许的字符换掉。
 */
export function safeFileName(raw) {
  const leaf = String(raw || '').split(/[\\/]/).pop() || '';
  let name = leaf
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  // Windows 保留设备名：CON.txt 之类打不开也删不掉。
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(name)) name = `_${name}`;
  // 结尾的点和空格在 Windows 上会被静默吃掉，导致「写进去的名字」和「读出来的」不一致。
  name = name.replace(/[. ]+$/, '');
  if (!name) name = 'file';
  if (name.length > 120) {
    const ext = path.extname(name);
    const keep = SAFE_EXT.test(ext) ? ext : '';
    name = name.slice(0, 120 - keep.length) + keep;
  }
  return name;
}

/** 从 Content-Type 里取 boundary；没有或不合法就不接这个请求。 */
function boundaryOf(contentType) {
  const text = String(contentType || '');
  if (!/^multipart\/form-data\b/i.test(text)) return '';
  const matched = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(text);
  const value = (matched?.[1] || matched?.[2] || '').trim();
  // boundary 会进 Buffer.indexOf，长度和字符集都要收窄，避免构造出病态扫描。
  if (!value || value.length > 70 || /[\r\n]/.test(value)) return '';
  return value;
}

async function readAll(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error('too_large');
      error.code = 'too_large';
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 极简 multipart 解析。
 *
 * 只处理 `name="cwd"` 这类普通字段和 `name="file"; filename="..."` 这类文件段。
 * 依赖一个前提：boundary 是随机生成的、不会出现在文件内容里（浏览器与 Node 的
 * FormData 都满足）。不满足时最坏结果是文件被截断，不会写坏目录之外的任何东西。
 */
export function parseMultipart(buffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = new Map();
  const files = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const start = buffer.indexOf(delimiter, cursor);
    if (start === -1) break;
    let after = start + delimiter.length;
    // `--boundary--` 是整份的结束标记。
    if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) break;
    // 分隔行后面固定跟一个 CRLF。
    if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) after += 2;

    const headerEnd = buffer.indexOf('\r\n\r\n', after);
    if (headerEnd === -1) break;
    const headerText = buffer.subarray(after, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const next = buffer.indexOf(delimiter, bodyStart);
    if (next === -1) break;
    // 段体末尾的 CRLF 不属于内容。
    const bodyEnd = next >= 2 ? next - 2 : next;
    const body = buffer.subarray(bodyStart, Math.max(bodyStart, bodyEnd));

    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);
    if (fileMatch) {
      const original = fileMatch[1];
      // 浏览器对「没选文件」的空 input 会送一个 filename="" 的段，跳过它。
      if (original) files.push({ name: safeFileName(original), data: body });
    } else if (nameMatch) {
      fields.set(nameMatch[1].toLowerCase(), body.toString('utf8'));
    }
    cursor = next;
  }
  return { fields, files };
}

/* ── 落点安全 ─────────────────────────────────────────── */

function unsafePath(message = '上传落点包含链接或不在工作区内') {
  const error = new Error(message);
  error.code = 'unsafe_upload_path';
  return error;
}

/**
 * 目录必须是一个真实的目录，不能是符号链接 / Junction。
 *
 * 只检查最终路径不够：`workspace/.icolink` 本身可能是指向外部的链接，
 * 后面拼出来的每一级都跟着跑出去了。所以每一级都单独 lstat。
 */
async function assertRealDir(base, name) {
  const target = path.join(base, name);
  let stat;
  try {
    stat = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw unsafePath(`${name} 是链接，拒绝写入`);
  if (!stat.isDirectory()) throw unsafePath(`${name} 不是目录，拒绝写入`);
  return true;
}

/** 建出 .icolink/uploads，并确认整条链路都在真实工作区内。 */
async function ensureUploadsRoot(realCwd) {
  // 已存在的那两级先查：符号链接目录不能靠 mkdir 的 recursive 混过去。
  await assertRealDir(realCwd, '.icolink');
  await mkdir(path.join(realCwd, '.icolink'), { recursive: true, mode: 0o700 });
  await assertRealDir(realCwd, '.icolink');

  const icolink = path.join(realCwd, '.icolink');
  await assertRealDir(icolink, 'uploads');
  await mkdir(path.join(icolink, 'uploads'), { recursive: true, mode: 0o700 });
  await assertRealDir(icolink, 'uploads');

  // 创建后再用 realpath 复核一次：目录本身没换，但它的祖先可能被换过。
  const real = await realpath(path.join(icolink, 'uploads'));
  if (!isInsideRoot(realCwd, real)) throw unsafePath();
  return real;
}

function numberedName(name, index) {
  if (index === 0) return name;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return `${stem} (${index})${ext}`;
}

/**
 * 以「排他创建」写文件；同名时换一个序号，绝不覆盖。
 *
 * `wx` 同时挡住了检查与写入之间的竞态：路径在 open 的那一刻已经存在
 * （包括被换成一个符号链接）就会 EEXIST，而不会顺着链接写出去。
 *
 * `expectedReal` 是紧挨着 open 之前的最后一道复核：realpath 只反映「问它的
 * 那一刻」，`.icolink`/`uploads` 在那之后被换成 junction，后面的 writeFile
 * 就整批写到工作区外去了。Node 没有 openat，能做的只是把窗口从「整批上传」
 * 缩到「一次 open」。
 */
async function writeUnique(dir, name, data, options = {}) {
  const { expectedReal, ...writeOptions } = options;
  for (let index = 0; index < 64; index += 1) {
    const target = numberedName(name, index);
    const full = path.join(dir, target);
    // 纵深防御：safeFileName 已经去过路径分隔符，这里再确认一次落点没跑出 dir。
    if (path.dirname(full) !== dir) throw unsafePath('文件名越界');
    if (expectedReal) {
      let current = '';
      try {
        current = await realpath(dir);
      } catch {
        throw unsafePath('上传目录在写入前消失或被替换');
      }
      if (current !== expectedReal) throw unsafePath('上传目录在写入过程中被替换成链接');
    }
    try {
      await writeFile(full, data, { ...writeOptions, flag: 'wx' });
      return { target, full };
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  const error = new Error('同名文件过多');
  error.code = 'name_conflict';
  throw error;
}

/* ── 并发闸 ───────────────────────────────────────────── */

let activeUploads = 0;
const uploadWaiters = [];

async function withUploadSlot(task) {
  if (activeUploads >= MAX_PARALLEL_UPLOADS) {
    await new Promise((resolve) => uploadWaiters.push(resolve));
  }
  activeUploads += 1;
  try {
    return await task();
  } finally {
    activeUploads -= 1;
    const next = uploadWaiters.shift();
    if (next) next();
  }
}

/**
 * 把解析出来的文件写到 `<cwd>/.icolink/uploads/<stamp>-<random>/`。
 *
 * 同名冲突加序号后缀而不是覆盖：用户拖动两个同名文件时，覆盖掉一个等于静默丢数据。
 *
 * 顺手给「看着是文档、其实是压缩包」的附件（docx/xlsx/pptx/pdf）写一份纯文本
 * 副本。不写这份副本，只会读文本的 Harness 拿到的就是二进制——它不会报错，
 * 只会说「我读不出这个文件」，用户还以为是自己文件坏了。
 */
export async function saveUploads(files, cwd) {
  const realCwd = await realpath(cwd);
  const uploadsRoot = await ensureUploadsRoot(realCwd);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(uploadsRoot, `${stamp}-${randomBytes(6).toString('hex')}`);
  await mkdir(dir, { recursive: false, mode: 0o700 });
  // 刚建出来的目录也复核一次，避免「父目录在两次检查之间被换成链接」。
  const realDir = await realpath(dir);
  if (!isInsideRoot(realCwd, realDir)) throw unsafePath();

  const saved = [];
  let skipped = 0;
  for (const file of files) {
    if (saved.length >= MAX_UPLOAD_FILES) {
      skipped += 1;
      continue;
    }
    if (!Buffer.isBuffer(file?.data) || file.data.length > MAX_UPLOAD_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    let written;
    try {
      written = await writeUnique(realDir, file.name, file.data, { expectedReal: realDir });
    } catch (error) {
      // 文件名越界属于「这一条不要」，不该让整批上传失败；
      // 目录链接之类的系统性问题则必须往上抛。
      if (error?.code === 'unsafe_upload_path' || error?.code === 'name_conflict') {
        skipped += 1;
        continue;
      }
      throw error;
    }
    const entry = { name: written.target, size: file.data.length, path: written.full };

    if (needsTextExtraction(written.target)) {
      const extracted = extractText(file.data, written.target);
      if (extracted) {
        // 名字里保留原名，用户一眼能对上是哪个附件抽出来的。
        try {
          const textWritten = await writeUnique(
            realDir,
            `${written.target}.extracted.txt`,
            extracted.text,
            { encoding: 'utf8', expectedReal: realDir },
          );
          entry.textPath = textWritten.full;
          entry.textKind = extracted.kind;
        } catch {
          /* 抽取成功但写不进去时，附件本身仍然可用 */
        }
      }
    }
    saved.push(entry);
  }
  return { dir: realDir, files: saved, skipped };
}

/**
 * 处理一次上传请求。
 *
 * `resolveCwd` 由调用方注入（server 层要用 assertCwd 走工作区白名单），
 * 这里不自己决定写到哪里——落点是最危险的一环，不该由这个模块独断。
 */
export async function handleUpload(req, { resolveCwd, maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const boundary = boundaryOf(req.headers['content-type']);
  if (!boundary) {
    const error = new Error('bad_content_type');
    error.code = 'bad_content_type';
    throw error;
  }
  return withUploadSlot(async () => {
    const buffer = await readAll(req, maxBytes);
    const { fields, files } = parseMultipart(buffer, boundary);
    if (!files.length) {
      const error = new Error('no_files');
      error.code = 'no_files';
      throw error;
    }
    const cwd = resolveCwd(fields.get('cwd') || '');
    return saveUploads(files, cwd);
  });
}
