/**
 * 附件上传：把用户拖进来 / 选进来的文件落到当前工作目录下。
 *
 * 为什么自己解析 multipart 而不引依赖：这个项目运行时零依赖（只有 devDependency
 * electron），为了收几个文件装一个 body parser 不值得。这里只实现「够用且严格」
 * 的一小部分：单层 form-data、有边界校验、有总量上限、超出就整份拒绝。
 *
 * 落点选在工作目录内的 `.icolink/uploads/<时间戳>/`，而不是用户家目录：
 * Harness 的 cwd 就是工作目录，文件放在这里它才能直接用相对路径读到；
 * 放到别处还得绕 --add-dir 或绝对路径，多一层不确定性。
 */

import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { extractText, needsTextExtraction } from './extract.js';

// 单个请求的原始体积上限。拖一整个文件夹进来很容易超，所以给得比 JSON 宽得多。
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
// 一次最多收这么多文件：再多就不是「贴几个材料」而是批量导入了，界面也放不下。
export const MAX_UPLOAD_FILES = 64;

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

/**
 * 把解析出来的文件写到 `<cwd>/.icolink/uploads/<stamp>/`。
 *
 * 同名冲突加序号后缀而不是覆盖：用户拖动两个同名文件时，覆盖掉一个等于静默丢数据。
 *
 * 顺手给「看着是文档、其实是压缩包」的附件（docx/xlsx/pptx/pdf）写一份纯文本
 * 副本。不写这份副本，只会读文本的 Harness 拿到的就是二进制——它不会报错，
 * 只会说「我读不出这个文件」，用户还以为是自己文件坏了。
 */
export async function saveUploads(files, cwd) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(cwd, '.icolink', 'uploads', stamp);
  await mkdir(dir, { recursive: true });

  const used = new Map();
  const saved = [];
  let skipped = 0;
  for (const file of files) {
    if (saved.length >= MAX_UPLOAD_FILES) {
      skipped += 1;
      continue;
    }
    const base = file.name;
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    let target = base;
    if (seen > 0) {
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      target = `${stem} (${seen})${ext}`;
    }
    const full = path.join(dir, target);
    // 纵深防御：safeFileName 已经去过路径分隔符，这里再确认一次落点没跑出 dir。
    if (path.dirname(full) !== dir) {
      skipped += 1;
      continue;
    }
    // wx 先占位：并发同名时靠它判定谁先写进去，避免一个静默覆盖另一个。
    await writeFile(full, file.data, { flag: 'wx' }).catch(async (error) => {
      if (error?.code !== 'EEXIST') throw error;
      await writeFile(full, file.data);
    });
    const entry = { name: target, size: file.data.length, path: full };

    if (needsTextExtraction(target)) {
      const extracted = extractText(file.data, target);
      if (extracted) {
        // 名字里保留原名，用户一眼能对上是哪个附件抽出来的。
        const textName = `${target}.extracted.txt`;
        const textFull = path.join(dir, textName);
        try {
          await writeFile(textFull, extracted.text, { encoding: 'utf8', flag: 'wx' });
          entry.textPath = textFull;
          entry.textKind = extracted.kind;
        } catch {
          /* 抽取成功但写不进去时，附件本身仍然可用 */
        }
      }
    }
    saved.push(entry);
  }
  return { dir, files: saved, skipped };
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
  const buffer = await readAll(req, maxBytes);
  const { fields, files } = parseMultipart(buffer, boundary);
  if (!files.length) {
    const error = new Error('no_files');
    error.code = 'no_files';
    throw error;
  }
  const cwd = resolveCwd(fields.get('cwd') || '');
  return saveUploads(files, cwd);
}
