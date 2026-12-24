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
import { lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { preprocessAttachment } from './attachments.js';
import { OCR_LIMITS } from './ocr.js';
import { isInsideRoot } from './security.js';

/**
 * 上传链路的全部资源上限，集中一处定义。
 *
 * 分散的魔数会让「解析阶段限制了、落盘阶段忘了」这种漏洞反复出现：以前只有
 * 落盘时的 64 个文件上限，解析阶段完全不设限——一个 64 MB 的请求可以塞进
 * 几十万个零字节分段，每一段都建对象、跑正则，等落到 saveUploads 时内存
 * 已经吃完了。
 */
export const UPLOAD_LIMITS = Object.freeze({
  // 单个请求的原始体积上限。拖一整个文件夹进来很容易超，所以给得比 JSON 宽得多。
  requestBytes: 64 * 1024 * 1024,
  // 一次最多收这么多文件：再多就不是「贴几个材料」而是批量导入了，界面也放不下。
  files: 64,
  // 单个文件上限。总请求 64 MB 时，一个 60 MB 的「文本」附件既读不出字，又白白吃内存。
  fileBytes: 32 * 1024 * 1024,
  // 分段总数（文件段 + 普通字段段）。80 留出了「64 个附件 + 十几个字段」的余量。
  parts: 80,
  // 普通字段段数量上限。目前业务只用到 cwd，给到 16 已经非常宽松。
  fields: 16,
  // 单个分段的头部上限。正常的 Content-Disposition 只有一两百字节。
  headerBytes: 8 * 1024,
  // 普通字段的正文上限。字段只用来传 cwd 这类短值。
  fieldBytes: 64 * 1024,
  // 客户端送来的原始文件名上限；落盘名另按 nameChars 截断。
  fileNameChars: 255,
  nameChars: 120,
  // 同时解析的上传请求数。请求体是整体进内存的，并发数就是内存倍率。
  parallel: 2,
  // 排队上限。超过就直接 429，不能让「不完整的请求」把后面的人无限期挂住。
  waiters: 8,
  // 空闲超时：多久没有收到新字节就认定对端卡死（slow-loris）。
  idleMs: 15_000,
  // 绝对超时：整个请求体必须在这么久内传完。
  totalMs: 120_000,
  // 排队超时：拿到槽位前的等待上限，和绝对超时同档。
  queueMs: 120_000,
  // 一整批附件的解析总预算。单个文档的时限由抽取池给（默认 8 秒），但 64 个
  // 附件各等满一次就是十几分钟——上传请求早该返回了。超预算的剩下那些只记
  // 状态、不再解析，附件本身照常落盘。
  extractBudgetMs: 60_000,
  // `<cwd>/.icolink/uploads/` 的总占用上限（1 GB）。
  //
  // 批次目录只增不减，而历史运行的材料仍指向里面的纯文本副本——自动删旧
  // 会打断「查看提取内容」。所以到顶时拒绝新上传并要求用户清理，而不是
  // 悄悄删掉别人还在引用的文件。
  uploadsBytes: 1024 * 1024 * 1024,
});

export const MAX_UPLOAD_BYTES = UPLOAD_LIMITS.requestBytes;
export const MAX_UPLOAD_FILES = UPLOAD_LIMITS.files;
export const MAX_UPLOAD_FILE_BYTES = UPLOAD_LIMITS.fileBytes;
export const MAX_PARALLEL_UPLOADS = UPLOAD_LIMITS.parallel;
export const MAX_UPLOAD_WAITERS = UPLOAD_LIMITS.waiters;
export const MAX_MULTIPART_PARTS = UPLOAD_LIMITS.parts;
export const UPLOAD_IDLE_TIMEOUT_MS = UPLOAD_LIMITS.idleMs;
export const UPLOAD_TOTAL_TIMEOUT_MS = UPLOAD_LIMITS.totalMs;

const SAFE_EXT = /^\.[A-Za-z0-9]{1,12}$/;

/** 带上 code 的错误：server 层按 code 映射 HTTP 状态，不靠解析中文文案。 */
function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * 把客户端给的文件名压成一个安全的叶子名。
 *
 * 浏览器本身不会送来 `../`，但这是唯一一处「外部字符串直接参与路径拼接」的地方，
 * 不能依赖上游的善意：`webkitRelativePath` 会带上目录层级，某些客户端还会送
 * 绝对路径。这里一律只取最后一段，再把 Windows 不允许的字符换掉。
 */
export function safeFileName(raw) {
  const leaf =
    String(raw || '')
      .split(/[\\/]/)
      .pop() || '';
  let name = leaf
    .replace(/[\u0000-\u001f\u007f-\u009f<>:"|?*]/g, '_')
    // 双向控制字符不改字符本身，只改显示顺序：`invoice\u202Etxt.exe`
    // 在界面上会显示成 `invoiceexe.txt`。文件名要给人看，也要给工具用，
    // 两种读法必须一致。
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  // Windows 保留设备名：CON.txt 之类打不开也删不掉。
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(name)) name = `_${name}`;
  // 结尾的点和空格在 Windows 上会被静默吃掉，导致「写进去的名字」和「读出来的」不一致。
  name = name.replace(/[. ]+$/, '');
  if (!name) name = 'file';
  const maxChars = UPLOAD_LIMITS.nameChars;
  if (name.length > maxChars) {
    const ext = path.extname(name);
    const keep = SAFE_EXT.test(ext) ? ext : '';
    name = name.slice(0, maxChars - keep.length) + keep;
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

/**
 * 读完请求体，同时上三道闸：总量、空闲超时、绝对超时。
 *
 * 以前是 `for await (const chunk of req)` 一直等：一个只发头部、正文一字节
 * 一字节往外挤的客户端能把这个协程挂到天荒地老，而且它一直占着上传并发槽——
 * 两个这样的连接就能让整个上传功能停摆（slow-loris）。
 */
function readAll(req, maxBytes, limits = UPLOAD_LIMITS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let idleTimer = null;
    let totalTimer = null;

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      idleTimer = null;
      totalTimer = null;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };

    const fail = (code, message) => {
      if (settled) return;
      settled = true;
      cleanup();
      // 主动断开：卡住的客户端不会因为服务端放弃就自己停，留着这条连接
      // 还会继续占一个 fd。
      try {
        req.destroy();
      } catch {
        /* 已经断了 */
      }
      reject(codedError(code, message));
    };

    const bumpIdle = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail('upload_idle_timeout', `上传空闲超过 ${Math.round(limits.idleMs / 1000)} 秒，已断开连接`);
      }, limits.idleMs);
    };

    function onData(chunk) {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail('too_large', `上传体超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
        return;
      }
      chunks.push(chunk);
      bumpIdle();
    }

    function onEnd() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    }

    function onError(error) {
      fail('upload_stream_error', `上传中断：${error?.message || '连接异常'}`);
    }

    function onAborted() {
      fail('upload_aborted', '客户端在传完之前断开了');
    }

    function onClose() {
      // 正常结束时 'end' 先到；这里兜住「连接关了、end 从没来过」。
      if (settled) return;
      fail('upload_aborted', '客户端在传完之前断开了');
    }

    totalTimer = setTimeout(() => {
      fail('upload_total_timeout', `上传超过 ${Math.round(limits.totalMs / 1000)} 秒仍未传完，已断开连接`);
    }, limits.totalMs);
    bumpIdle();

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

/**
 * 极简 multipart 解析。
 *
 * 只处理 `name="cwd"` 这类普通字段和 `name="file"; filename="..."` 这类文件段。
 * 依赖一个前提：boundary 是随机生成的、不会出现在文件内容里（浏览器与 Node 的
 * FormData 都满足）。不满足时最坏结果是文件被截断，不会写坏目录之外的任何东西。
 *
 * 上限都在解析**过程中**生效：以前是先把所有分段建成对象，再由 saveUploads
 * 按 64 个文件截断——中间那几十万个零字节分段已经先生成过了。
 */
export function parseMultipart(buffer, boundary, options = {}) {
  const limits = { ...UPLOAD_LIMITS, ...options };
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = new Map();
  const files = [];
  let cursor = 0;
  let parts = 0;
  let closed = false;

  while (cursor < buffer.length) {
    const start = buffer.indexOf(delimiter, cursor);
    if (start === -1) break;
    let after = start + delimiter.length;
    // `--boundary--` 是整份的结束标记。
    if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) {
      closed = true;
      break;
    }
    // 分隔行后面固定跟一个 CRLF。
    if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) after += 2;

    // 先量头部长度再决定要不要继续扫：一个始终不出现 \r\n\r\n 的超长头部，
    // 会让 indexOf 把剩下的缓冲整块扫一遍才失败。
    const headerEnd = buffer.indexOf('\r\n\r\n', after);
    if (headerEnd === -1) {
      throw codedError('multipart_incomplete', '上传内容不完整：分段头部没有正常结束');
    }
    if (headerEnd - after > limits.headerBytes) {
      throw codedError('multipart_header_too_large', `单个分段的头部超过 ${limits.headerBytes} 字节`);
    }

    parts += 1;
    if (parts > limits.parts) {
      throw codedError('multipart_too_many_parts', `上传分段数量超过上限（${limits.parts}）`);
    }

    const headerText = buffer.subarray(after, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const next = buffer.indexOf(delimiter, bodyStart);
    if (next === -1) {
      throw codedError('multipart_incomplete', '上传内容不完整：最后一个分段没有结束');
    }
    // 段体末尾的 CRLF 不属于内容。
    const bodyEnd = next >= 2 ? next - 2 : next;
    const body = buffer.subarray(bodyStart, Math.max(bodyStart, bodyEnd));

    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);
    if (fileMatch) {
      const original = fileMatch[1];
      // 浏览器对「没选文件」的空 input 会送一个 filename="" 的段，跳过它。
      if (original) {
        // 文件数量在解析阶段就截止，而不是先全部收下再让 saveUploads 按 64 截断。
        // 分段上限（80）单独看是够的，但它拦不住「65~80 个文件」这种刚好钻过去
        // 的请求：落盘阶段再截断，前面的解析与内存都已经付出去了。
        if (files.length >= limits.files) {
          throw codedError('multipart_too_many_files', `上传文件数量超过上限（${limits.files}）`);
        }
        if (original.length > limits.fileNameChars) {
          throw codedError('multipart_file_name_too_long', `文件名超过 ${limits.fileNameChars} 个字符`);
        }
        files.push({ name: safeFileName(original), data: body });
      }
    } else if (nameMatch) {
      if (body.length > limits.fieldBytes) {
        throw codedError(
          'multipart_field_too_large',
          `表单字段超过 ${Math.round(limits.fieldBytes / 1024)} KB`,
        );
      }
      const key = nameMatch[1].toLowerCase();
      if (!fields.has(key) && fields.size >= limits.fields) {
        throw codedError('multipart_too_many_fields', `表单字段数量超过上限（${limits.fields}）`);
      }
      fields.set(key, body.toString('utf8'));
    }
    cursor = next;
  }
  // 没有结束标记说明请求被截断了。以前是静默 break，把「传了一半」当成
  // 「传完了」，坏文件看起来像传成功了。
  if (!closed) {
    throw codedError('multipart_incomplete', '上传内容不完整：没有找到结束标记');
  }
  return { fields, files, parts };
}

/* ── 落点安全 ─────────────────────────────────────────── */

/**
 * 落点不安全的错误。
 *
 * 分两级：`unsafe_upload_path` 是「这一条文件名/落点有问题」，跳过它、其它
 * 文件照常保存；`upload_dir_unsafe` 是「整个目录不可信」（被换成链接之类），
 * 必须中止整批——继续写下去只会把剩下的文件也一条条跳过，最后返回一个
 * 201 + 空列表，看起来像成功了。
 */
function unsafePath(message = '上传落点包含链接或不在工作区内', code = 'unsafe_upload_path') {
  const error = new Error(message);
  error.code = code;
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

/**
 * 本批要写入的字节数。
 *
 * 只算真正会落盘的条目：超过数量上限的、单个文件过大被跳过的都不占配额。
 * 宁可多算（例如后面写失败的那一条），也不能少算——配额失效的代价是磁盘
 * 被写满，而少算一条只会在极端情况下让一次上传被拒。
 */
function planUploadBytes(files) {
  let total = 0;
  let accepted = 0;
  for (const file of Array.isArray(files) ? files : []) {
    if (accepted >= MAX_UPLOAD_FILES) break;
    if (!Buffer.isBuffer(file?.data) || file.data.length > MAX_UPLOAD_FILE_BYTES) continue;
    total += file.data.length;
    accepted += 1;
  }
  return total;
}

/**
 * 正在写、还没落完的批次占用，按上传根分别统计。
 *
 * 只在本进程内有效：上传由同一个服务器进程处理，这就够了。没有它时，
 * 多个并发上传会各自读到「旧的已占用」，然后一起通过检查——配额被绕过。
 *
 * 不能用一个全局数字：工作区 A 的未完成上传会算进工作区 B 的配额，B 被
 * 错误拒绝。键用规范化真实路径，Windows 上大小写不敏感。
 */
const reservedUploadBytes = new Map();

function uploadRootKey(root) {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function releaseUploadBytes(root, bytes) {
  const key = uploadRootKey(root);
  const left = Math.max(0, (reservedUploadBytes.get(key) || 0) - Math.max(0, Number(bytes) || 0));
  if (left) reservedUploadBytes.set(key, left);
  else reservedUploadBytes.delete(key);
}

/**
 * 统计上传根下已有的普通文件字节数。
 *
 * 只统计我们自己建的批次目录里的普通文件；链接与非目录一律跳过（它们要么
 * 不是我们写的，要么大小不可信）。读不到就当 0：这是配额，不是安全边界，
 * 不能让一次权限异常变成「永远传不了」。
 */
async function measureUploadBytes(root) {
  let total = 0;
  let dirs;
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const full = path.join(root, dir.name);
    let names;
    try {
      names = await readdir(full);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const info = await lstat(path.join(full, name));
        if (info.isFile()) total += info.size;
      } catch {
        // 并发清理 / 权限问题：这一项算不出来就算了。
      }
    }
  }
  return total;
}

/**
 * 预留本批字节并检查上限。
 *
 * await 只发生在测量阶段；测量之后到「占用写入」之间没有 await，所以同一
 * 进程的并发上传不会各自按同一份旧占用一起通过——第二个请求会看见第一个
 * 的预留。没有这一步时，「已占 990 MB 再传 32 MB」也会先通过、传完才超。
 */
async function reserveUploadQuota(root, limit = UPLOAD_LIMITS.uploadsBytes, bytes = 0) {
  const total = await measureUploadBytes(root);
  const planned = Math.max(0, Number(bytes) || 0);
  const key = uploadRootKey(root);
  const reserved = reservedUploadBytes.get(key) || 0;
  const projected = total + reserved + planned;
  if (projected > limit) {
    const used = Math.round(total / 1024 / 1024);
    const pending = Math.round((reserved + planned) / 1024 / 1024);
    throw unsafePath(
      `上传目录已占用 ${used} MB，本次与正在写入的共 ${pending} MB，` +
        `超过 ${Math.round(limit / 1024 / 1024)} MB 上限；请清理 ${root} 下的旧批次后再上传`,
      'upload_quota_exceeded',
    );
  }
  reservedUploadBytes.set(key, reserved + planned);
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
  const { expectedReal, onBeforeWrite, ...writeOptions } = options;
  for (let index = 0; index < 64; index += 1) {
    const target = numberedName(name, index);
    // 纵深防御第一道：名字里**不允许出现任何分隔符**，两种都要拦。
    // 只靠下面那句 dirname 判断是不够的——POSIX 上 `\` 不是分隔符，
    // `..\..\evil.txt` 会被当成一个合法文件名写进去（不越界，但和 Windows
    // 上「拒绝」的行为不一致）。同一份上传在哪台机器上都该得到同样的结论。
    // 正常路径不会撞上：名字在 parseMultipart 阶段已被 safeFileName 按
    // `[\\/]` 切过，溜到这里的带分隔符名字只可能来自绕过净化的调用。
    if (/[\\/]/.test(target)) throw unsafePath('文件名里带路径分隔符');
    const full = path.join(dir, target);
    // 纵深防御：safeFileName 已经去过路径分隔符，这里再确认一次落点没跑出 dir。
    if (path.dirname(full) !== dir) throw unsafePath('文件名越界');
    if (expectedReal) {
      let current = '';
      try {
        current = await realpath(dir);
      } catch {
        throw unsafePath('上传目录在写入前消失或被替换', 'upload_dir_unsafe');
      }
      if (current !== expectedReal) {
        throw unsafePath('上传目录在写入过程中被替换成链接', 'upload_dir_unsafe');
      }
    }
    // 测试钩子：插在「检查通过」和「真正 open」之间，用来验证这个窗口里
    // 目录被换成链接时会不会被挡住。生产调用不传。
    if (onBeforeWrite) await onBeforeWrite(full);
    try {
      await writeFile(full, data, { ...writeOptions, flag: 'wx' });
      // 写完立刻复核两件事：
      //  1. 落点还是普通文件（不是被换成链接）；
      //  2. 它的真实路径仍在授权目录里。
      // Node 没有 openat，检查与 open 之间的窗口从原理上关不死：如果目录在
      // 这一瞬间被换成 junction，文件已经写到外面了。能做到的是立刻发现、
      // 把刚写的那个文件删掉、让这次上传失败——最多泄露一个我们自己刚写的
      // 文件的内容，不会让攻击者借此覆盖别的文件（写入始终是 wx 排他的）。
      const info = await lstat(full);
      if (info.isSymbolicLink() || !info.isFile()) {
        await unlink(full).catch(() => {});
        throw unsafePath('上传落点被替换成了链接或非普通文件');
      }
      const landed = await realpath(full).catch(() => '');
      if (!landed || !isInsideRoot(expectedReal || dir, landed)) {
        await unlink(full).catch(() => {});
        throw unsafePath('上传目录在写入瞬间被替换，已回滚这次写入', 'upload_dir_unsafe');
      }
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

/** 给测试用：把闸门恢复成初始状态，避免用例之间互相污染。 */
export function resetUploadSlotsForTest() {
  activeUploads = 0;
  for (const waiter of uploadWaiters.splice(0)) {
    if (waiter.timer) clearTimeout(waiter.timer);
  }
}

/** 当前排队人数，测试与日志用。 */
export function uploadQueueLength() {
  return uploadWaiters.length;
}

/**
 * 排队拿一个上传槽位。
 *
 * 等待队列必须有上限：没有上限时，一串「只发头部、不传正文」的请求会全部
 * 排进来，后面正常用户排在它们后面等到超时。队列满了直接 429，让调用方
 * 立刻知道「现在忙」，而不是挂住两分钟。
 */
function acquireSlot(limits = UPLOAD_LIMITS) {
  if (activeUploads < limits.parallel) {
    activeUploads += 1;
    return Promise.resolve();
  }
  if (uploadWaiters.length >= limits.waiters) {
    return Promise.reject(
      codedError(
        'upload_busy',
        `上传队列已满（同时处理 ${limits.parallel} 个，最多再等 ${limits.waiters} 个），请稍后再试`,
      ),
    );
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      const at = uploadWaiters.indexOf(waiter);
      if (at !== -1) uploadWaiters.splice(at, 1);
      reject(
        codedError('upload_busy', `等待上传槽位超过 ${Math.round(limits.queueMs / 1000)} 秒，请稍后再试`),
      );
    }, limits.queueMs);
    uploadWaiters.push(waiter);
  });
}

/**
 * 归还槽位。
 *
 * 有等待者时**直接转交**，不减 activeUploads：先减再让下一个加回来，中间
 * 那一瞬会让第三个请求看到「还有空位」挤进来，实际并发就超了。
 */
function releaseSlot() {
  const next = uploadWaiters.shift();
  if (next) {
    if (next.timer) clearTimeout(next.timer);
    next.resolve();
    return;
  }
  activeUploads = Math.max(0, activeUploads - 1);
}

async function withUploadSlot(task, limits = UPLOAD_LIMITS) {
  await acquireSlot(limits);
  try {
    return await task();
  } finally {
    releaseSlot();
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
export async function saveUploads(files, cwd, options = {}) {
  const {
    root = '',
    onBeforeWrite = null,
    extractBudgetMs = UPLOAD_LIMITS.extractBudgetMs,
    uploadsBytes = UPLOAD_LIMITS.uploadsBytes,
    // OCR 的注入点：测试要在没有 tesseract 的机器上验证两条分支（有引擎 / 没引擎）。
    ocrDetection = null,
    ocrImpl = null,
  } = options;
  const realCwd = await realpath(cwd);
  // 授权根来自工作区白名单（server 层算好传进来），不是请求里那个字符串。
  // 没有这一步时，这里信任的只是「assertCwd 刚才说过可以」——而 saveUploads
  // 也可能被别的调用方直接调起来。
  if (root && !isInsideRoot(root, realCwd)) throw unsafePath('工作目录不在授权的工作区范围内');
  const uploadsRoot = await ensureUploadsRoot(realCwd);
  // 先预留再检查：配额要把本批字节算进来，否则「已占 990 MB 再传 32 MB」
  // 会通过检查、传完就超；并发上传也会各自读到同一份旧占用一起挤过去。
  const plannedBytes = planUploadBytes(files);
  await reserveUploadQuota(uploadsRoot, uploadsBytes, plannedBytes);
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // 128 位随机：目录名不该能被猜到，否则同机其它进程可以提前埋好链接。
    const dir = path.join(uploadsRoot, `${stamp}-${randomBytes(16).toString('hex')}`);
    await mkdir(dir, { recursive: false, mode: 0o700 });
    // 刚建出来的目录也复核一次，避免「父目录在两次检查之间被换成链接」。
    const realDir = await realpath(dir);
    if (!isInsideRoot(realCwd, realDir)) throw unsafePath();
    if (root && !isInsideRoot(root, realDir)) throw unsafePath('上传目录跑出了授权的工作区');

    const saved = [];
    let skipped = 0;
    // 分开计数：前端原来把所有跳过都说成「超出数量上限」，实际还包括文件
    // 过大、文件名不合法、写入失败。原因说错比不说更糟。
    const skippedReasons = { tooMany: 0, tooLarge: 0, unsafeName: 0 };
    // 整批共用一个截止时刻，而不是每个文件各算一份预算。
    const extractDeadline = Date.now() + Math.max(0, Number(extractBudgetMs) || 0);
    // OCR 每张都要起一个子进程：整批限量，用完的图片明确记「预算用完」。
    let ocrBudget = OCR_LIMITS.maxImages;
    for (const file of files) {
      if (saved.length >= MAX_UPLOAD_FILES) {
        skipped += 1;
        skippedReasons.tooMany += 1;
        continue;
      }
      if (!Buffer.isBuffer(file?.data) || file.data.length > MAX_UPLOAD_FILE_BYTES) {
        skipped += 1;
        skippedReasons.tooLarge += 1;
        continue;
      }
      let written;
      try {
        // 0600：上传的可能是合同、病历、身份证照片。目录已经是 0700，
        // 但「目录权限」是继承来的保证，文件自身的 mode 才是它自己的边界；
        // Windows 上忽略 mode，靠 ACL 继承父目录。
        written = await writeUnique(realDir, file.name, file.data, {
          expectedReal: realDir,
          onBeforeWrite,
          mode: 0o600,
        });
      } catch (error) {
        // 文件名越界属于「这一条不要」，记一笔继续；upload_dir_unsafe（目录被
        // 换成链接之类的系统性问题）不在这里拦，必须往上抛中止整批。
        if (error?.code === 'unsafe_upload_path' || error?.code === 'name_conflict') {
          skipped += 1;
          skippedReasons.unsafeName += 1;
          continue;
        }
        throw error;
      }
      const entry = { name: written.target, size: file.data.length, path: written.full };

      // 先看内容再决定要不要抽：后缀只是命名习惯，改了名的 docx 也照样是 docx。
      // 抽取失败、超时、线程崩了都只影响 textStatus——附件在上一行已经落盘，
      // 「上传成功」与「能不能读出字」是两件事。
      const prepared = await preprocessAttachment(file.data, written.target, {
        deadline: extractDeadline,
        // OCR 要按文件读：传入刚落盘的路径；批次内张数有上限（每张都是一次子进程）。
        filePath: written.full,
        ocrBudget,
        ...(ocrDetection ? { ocrDetection } : {}),
        ...(ocrImpl ? { ocrImpl } : {}),
      });
      // 真的排进 OCR 了才扣预算：没装引擎（ocr_unavailable）与「张数已用完」
      // （ocr_budget）都是「没跑」，扣了会让计数比实际用掉的少。
      if (
        prepared.textKind === 'ocr' ||
        ['ocr_empty', 'ocr_timeout', 'ocr_failed'].includes(String(prepared.status || ''))
      ) {
        ocrBudget -= 1;
      }
      entry.mediaType = prepared.mediaType;
      entry.mediaCategory = prepared.mediaCategory;
      entry.kind = prepared.kind;
      entry.detectedBy = prepared.detectedBy;
      entry.sha256 = prepared.sha256;
      entry.hashSkipped = prepared.hashSkipped;
      entry.extractorVersion = prepared.extractorVersion;
      entry.textStatus = prepared.status;
      if (prepared.guidance) entry.guidance = prepared.guidance;
      if (prepared.status === 'extracted') {
        const textWritten = await writeExtractedText(written, prepared, realDir);
        if (textWritten) {
          entry.textPath = textWritten.full;
          entry.textKind = prepared.textKind;
          entry.textChars = prepared.chars;
        } else {
          // 抽取成功但副本写不进去：附件仍然可用，可「可读副本没写成」必须能被
          // 看见，否则用户会以为模型已经读到了全文。
          entry.textStatus = 'write_failed';
        }
      }
      saved.push(entry);
    }
    return { dir: realDir, files: saved, skipped, skippedReasons };
  } finally {
    // 成功、跳过、异常都要把预留还回去；泄漏一次就会让后续上传被误拒。
    releaseUploadBytes(uploadsRoot, plannedBytes);
  }
}

/**
 * 把抽出来的正文写在附件旁边。
 *
 * 附件本身已经写完了，这里失败不能反过来影响它：返回 null 由调用方把状态
 * 改成 `write_failed`，而不是抛出去让整批上传失败。
 *
 * @returns {Promise<{target: string, full: string} | null>}
 */
async function writeExtractedText(written, prepared, realDir) {
  try {
    // 名字里保留原名，用户一眼能对上是哪个附件抽出来的。
    return await writeUnique(realDir, `${written.target}.extracted.txt`, prepared.text, {
      encoding: 'utf8',
      expectedReal: realDir,
    });
  } catch (error) {
    // 目录在写入时被换成链接（upload_dir_unsafe）不是「副本没写成」，
    // 而是整批上传都必须中止：吞掉它等于把一次链接攻击降级成一条状态码。
    if (error?.code === 'upload_dir_unsafe' || error?.code === 'unsafe_upload_path') throw error;
    return null;
  }
}

/**
 * 处理一次上传请求。
 *
 * `resolveCwd` 由调用方注入（server 层要用 assertCwd 走工作区白名单），
 * 这里不自己决定写到哪里——落点是最危险的一环，不该由这个模块独断。
 */
export async function handleUpload(
  req,
  { resolveCwd, maxBytes = MAX_UPLOAD_BYTES, limits = UPLOAD_LIMITS } = {},
) {
  const boundary = boundaryOf(req.headers['content-type']);
  if (!boundary) {
    throw codedError(
      'bad_content_type',
      'Content-Type 不是合法的 multipart/form-data（缺少可用的 boundary）',
    );
  }

  // 声明了体积就先拒：不必占住槽位、读到一半才发现超限。声明值不可信，
  // 真正的闸仍在 readAll 里按实际字节数把守。
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw codedError('too_large', `上传体超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }

  return withUploadSlot(async () => {
    const buffer = await readAll(req, maxBytes, limits);
    const { fields, files } = parseMultipart(buffer, boundary, limits);
    if (!files.length) {
      throw codedError('no_files', '没有收到任何文件');
    }
    // resolveCwd 返回 { real, root }：real 是校验过的真实目录，root 是它所属的
    // 授权工作区根。只拿字符串时无法再核对归属，所以这里两种都兼容。
    const target = resolveCwd(fields.get('cwd') || '');
    const real = typeof target === 'string' ? target : target?.real;
    const root = typeof target === 'string' ? '' : target?.root || '';
    if (!real) throw codedError('upload_target_invalid', '无法确定上传落点');
    return saveUploads(files, real, { root });
  }, limits);
}
