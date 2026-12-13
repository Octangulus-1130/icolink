/**
 * 从上传的附件里抽出一份纯文本，落在原文件旁边。
 *
 * 为什么需要：`.docx` / `.xlsx` / `.pptx` 都是 ZIP 包，`.pdf` 是一堆压缩流。
 * 只会按文本读文件的工具（dsh 的 fs 工具就是这一类）拿到它们只会看到二进制，
 * 于是「上传了但读不出内容」。这不是某个 Harness 的缺陷——文件名后缀说明不了
 * 里面是不是文本，得有人在落盘那一刻把可读的部分拆出来。
 *
 * 为什么自己解 ZIP 而不引依赖：这个项目运行时零依赖。docx/xlsx/pptx 用的就是
 * 标准的 ZIP + DEFLATE，Node 自带 zlib，差的无非是读中央目录那几十行。
 *
 * 抽不出来就返回 null，绝不返回一段猜出来的乱码：一份假的「纯文本」比没有更糟，
 * 模型会基于它编答案。
 *
 * 这些预算实际挡得住什么：内存。每一条被解压的字节数、全文档累计、解压尝试
 * 次数、PDF 流条数与累计流长度都有硬上限，且都发生在 `inflate` 写内存之前或
 * 之中（`maxOutputLength`），所以「压缩很小、解压极大」的炸弹撑不爆进程。
 *
 * 挡不住什么：**墙上时间**。预算只说明「最多解多少字节」，不说明「多久必须结束」——
 * 96 MB 的累计预算用小条目磨也能磨好几秒，CPU 照样被占着。时限不归这里管，
 * 由调用方的 Worker + 超时负责（见 `src/extract-worker.js`）。不要因为多了预算
 * 就把「解析是有限时间内的操作」当成已经成立。
 */

import { inflateRawSync, inflateSync } from 'node:zlib';

/**
 * 解压预算。
 *
 * 文本长度限制发生在解压之后，挡不住「压缩体积很小、解压后极大」的炸弹：
 * 等到发现正文太长时，内存已经花出去了。这里在 inflate 之前与之中各设一道闸：
 * - 中央目录里记录的解压后大小可以直接预检，超过就整条跳过；
 * - inflate 再带 maxOutputLength，防止伪造的目录（或流）把内存撑爆；
 * - 单条、累计、条目数与压缩比一起限制，避免「很多条小炸弹」绕过单条上限。
 *
 * 这些值对真实文档足够宽：一份 500 页 Word 的 document.xml 也只有几 MB。
 *
 * 这里是**唯一**一处上限定义。以前 `maxTextChars` 以裸常量 `MAX_TEXT_CHARS`
 * 的形式散在文件里，改预算时要翻三处才敢确认没有漏网的分支——而漏掉的
 * 那处正好就是最该拦的地方。所有上限（含输出长度）都必须在本表里能查。
 */
/** 抽取器版本。写进附件元数据：同一份文档在升级解析器后抽出的结果可能不同。 */
export const EXTRACTOR_VERSION = 'extract-1';

export const EXTRACT_LIMITS = {
  maxZipEntries: 512,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 96 * 1024 * 1024,
  maxRatio: 200,
  // 解压尝试次数（含失败）。中央目录里声明的体积可以造假，一次「声明 1 字节、
  // 实际吐 32 MB」的尝试同样烧 CPU，所以失败也必须计数。
  maxInflateAttempts: 96,
  maxPdfStreams: 4096,
  maxPdfStreamBytes: 16 * 1024 * 1024,
  maxPdfTotalBytes: 64 * 1024 * 1024,
  // 解压成功之后还要过一道：单条流只扫前面这一段，再往后的字符本来就会
  // 被 maxTextChars 丢掉，扫完只是白烧 CPU 和内存。
  maxScanBytes: 4 * 1024 * 1024,
  // 抽出来的文本上限。再长也不该把整本书塞进提示词。
  maxTextChars: 200_000,
};

/** 内部别名：正文长度这道闸在解压与解析两处都要用。 */
const MAX_TEXT_CHARS = EXTRACT_LIMITS.maxTextChars;

const OOXML_EXT = new Set(['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm']);

/* ── 最小 ZIP 读取 ─────────────────────────────────────── */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/**
 * 读 ZIP 的中央目录，返回 name -> 解压后内容。
 *
 * 只支持 store(0) 与 deflate(8)，这两种覆盖了 Office 生成的全部条目。
 * 加密条目（flag bit 0）直接跳过：我们没有口令，硬解只会得到垃圾。
 *
 * `wanted(name)` 决定一条要不要解压。Office 包里真正有用的是几个 XML，
 * 图片/嵌入对象往往占九成体积；先过滤再解压，既省内存也避开附件里夹带的
 * 大文件。即便如此，条目数与累计解压量仍要单独计数——过滤发生在解压前，
 * 攻击者可以把炸弹命名成 word/document.xml。
 */
function readZip(buffer, wanted = () => true) {
  const out = new Map();
  let total = 0;
  // EOCD 后面最多跟 65535 字节注释，从尾部往前找它的签名。
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 0xffff - 22);
  for (let at = buffer.length - 22; at >= floor; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIG) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return out;

  const declared = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  // 按**目录里声明的条目数**遍历，不按预算截断遍历范围。
  // 早先这里是 `Math.min(declared, maxZipEntries)`，结果是「前 512 条全是
  // word/media/*」的 docx 根本走不到 word/document.xml，extractText 安静地
  // 返回 null——预算本该挡住炸弹，却先把正常文档挡在了外面。
  // 真正要限的是「解出来多少」，见下面的 decoded / attempts。
  let decoded = 0;
  let attempts = 0;
  for (let i = 0; i < declared; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIG) break;
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localAt = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) continue;
    if (method !== 0 && method !== 8) continue;
    if (!wanted(name)) continue;
    if (localAt + 30 > buffer.length || buffer.readUInt32LE(localAt) !== LOCAL_SIG) continue;

    // ZIP64 用 0xFFFFFFFF 占位，这里不做 64 位解析——直接当成「太大」跳过。
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) continue;
    // 目录里记录的解压后大小在 inflate 前就能判断，先挡掉最直白的一类炸弹。
    if (uncompressedSize > EXTRACT_LIMITS.maxEntryBytes) continue;
    if (
      uncompressedSize > 0 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > EXTRACT_LIMITS.maxRatio
    )
      continue;

    const localNameLen = buffer.readUInt16LE(localAt + 26);
    const localExtraLen = buffer.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localNameLen + localExtraLen;
    const end = start + compressedSize;
    if (end > buffer.length || end < start) continue;
    const raw = buffer.subarray(start, end);
    if (method === 0) {
      if (raw.length > EXTRACT_LIMITS.maxEntryBytes) continue;
      if (decoded >= EXTRACT_LIMITS.maxZipEntries) break;
      if (total + raw.length > EXTRACT_LIMITS.maxTotalBytes) break;
      total += raw.length;
      decoded += 1;
      out.set(name, raw);
      continue;
    }
    if (decoded >= EXTRACT_LIMITS.maxZipEntries) break;
    if (attempts >= EXTRACT_LIMITS.maxInflateAttempts) break;
    const room = Math.min(EXTRACT_LIMITS.maxEntryBytes, EXTRACT_LIMITS.maxTotalBytes - total);
    if (room <= 0) break;
    attempts += 1;
    try {
      const inflated = inflateRawSync(raw, { maxOutputLength: room });
      total += inflated.length;
      decoded += 1;
      out.set(name, inflated);
    } catch {
      // 失败的尝试同样要计费。伪造「声明 1 字节」的条目每次都能让 zlib 真解出
      // 32 MB 再抛 ERR_BUFFER_TOO_LARGE——不计费的话 512 条就是 16 GB 的
      // **同步**解压，事件循环整个冻住。这里按「已用满 room」算，最多三次到底。
      total += room;
    }
  }
  // 超出预算时已经解出来的那部分仍然可用——调用方只会拿到前几个 sheet，
  // 但至少不会因为「文档太大」而一个字都读不到。
  return out;
}

/* ── XML 取字 ─────────────────────────────────────────── */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * 把一段 OOXML 压成纯文本。
 *
 * 换行靠 `<w:p>` / `<a:p>`（段落）与 `<w:br/>`（手动换行）判断，单元格之间
 * 用制表符：直接剥标签会把「姓名年龄」粘成一个词，谁也读不出来。
 */
function xmlToText(xml) {
  const text = String(xml)
    .replace(/<w:tab\b[^>]*\/?>/g, '\t')
    .replace(/<w:br\b[^>]*\/?>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return (
    decodeEntities(text)
      .replace(/\r/g, '')
      // 单元格里必然有个段落，于是每个 `</w:p></w:tc>` 都会留下「换行+制表符」。
      // 不收拾它就变成「张三\n\t29」——一行一个字段竖着排，表格彻底读不出来。
      // 段落结束紧跟单元格结束，本来就该只是一个分隔符。
      .replace(/\n\t/g, '\t')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/** 只要 `<a:t>` 里的文字（ppt 的文本框）。 */
function slideToText(xml) {
  const out = [];
  const re = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
  let matched = re.exec(String(xml));
  while (matched) {
    out.push(decodeEntities(matched[1]));
    matched = re.exec(String(xml));
  }
  return out.join(' ').trim();
}

/** 解析 xlsx：用 sharedStrings 把 `t="s"` 的单元格索引还原成文字。 */
function workbookToText(zip) {
  const shared = [];
  const sharedXml = zip.get('xl/sharedStrings.xml');
  if (sharedXml) {
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    const text = sharedXml.toString('utf8');
    let matched = re.exec(text);
    while (matched) {
      shared.push(xmlToText(matched[1]).replace(/\n/g, ' '));
      matched = re.exec(text);
    }
  }

  const sheets = [...zip.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  const blocks = [];
  for (const name of sheets) {
    const xml = zip.get(name).toString('utf8');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let row = rowRe.exec(xml);
    while (row) {
      const cells = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b[^>]*\/>/g;
      let cell = cellRe.exec(row[1]);
      while (cell) {
        const attrs = cell[1] || '';
        const body = cell[2] || '';
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] || '';
        let value = '';
        if (type === 's') {
          const index = Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1]);
          value = Number.isInteger(index) ? shared[index] || '' : '';
        } else if (type === 'inlineStr') {
          value = xmlToText(body).replace(/\n/g, ' ');
        } else if (type === 'str' || type === 'b' || type === 'n' || type === '') {
          value = decodeEntities(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] || '');
        }
        cells.push(value);
        cell = cellRe.exec(row[1]);
      }
      // 去掉行尾的空单元格：整行都空的表格不该变成一长串制表符。
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.length) rows.push(cells.join('\t'));
      row = rowRe.exec(xml);
    }
    if (rows.length) blocks.push(rows.join('\n'));
  }
  return blocks.join('\n\n').trim();
}

/** 只解压真正参与取字的条目：媒体文件动辄几十 MB，解出来也没有用。 */
function wantedEntry(ext) {
  if (ext === '.docx' || ext === '.docm') {
    return (name) => /^word\/(?:document|footnotes|endnotes)\.xml$/.test(name);
  }
  if (ext === '.xlsx' || ext === '.xlsm') {
    return (name) => /^xl\/(?:sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name);
  }
  return (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name);
}

function ooxmlToText(buffer, ext) {
  const zip = readZip(buffer, wantedEntry(ext));
  if (!zip.size) return null;
  if (ext === '.docx' || ext === '.docm') {
    const main = zip.get('word/document.xml');
    if (!main) return null;
    const parts = [xmlToText(main.toString('utf8'))];
    // 脚注/尾注常在这些文件里，正文之外的信息丢了同样会读不懂。
    for (const name of ['word/footnotes.xml', 'word/endnotes.xml']) {
      const extra = zip.get(name);
      if (!extra) continue;
      const text = xmlToText(extra.toString('utf8'));
      if (text) parts.push(text);
    }
    return parts.filter(Boolean).join('\n\n');
  }
  if (ext === '.xlsx' || ext === '.xlsm') return workbookToText(zip);
  const slides = [...zip.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  const blocks = slides
    .map((name, index) => {
      const text = slideToText(zip.get(name).toString('utf8'));
      return text ? `[第 ${index + 1} 页] ${text}` : '';
    })
    .filter(Boolean);
  return blocks.join('\n\n');
}

/* ── PDF ──────────────────────────────────────────────── */

/**
 * PDF 的尽力而为版。
 *
 * 不追求完整还原：只解 FlateDecode 流，再从里面的 `(…) Tj` / `[…] TJ` 抠字符串。
 * 字体是 CID 编码时抠出来是乱码——所以下面还有一道「看起来像不像文字」的检查，
 * 通不过就整份放弃。宁可承认读不出来，也不要交一份假的纯文本。
 */
function pdfToText(buffer) {
  const pieces = [];
  const raw = buffer.toString('latin1');
  const streamRe = /stream\r?\n?([\s\S]*?)endstream/g;
  let matched = streamRe.exec(raw);
  let streams = 0;
  let total = 0;
  let chars = 0;
  while (matched) {
    streams += 1;
    if (streams > EXTRACT_LIMITS.maxPdfStreams) break;
    if (total >= EXTRACT_LIMITS.maxPdfTotalBytes || chars >= MAX_TEXT_CHARS * 8) break;
    const body = Buffer.from(matched[1], 'latin1');
    const room = Math.min(EXTRACT_LIMITS.maxPdfStreamBytes, EXTRACT_LIMITS.maxPdfTotalBytes - total);
    if (room <= 0) break;
    let content = '';
    // PDF 的流有两种包装：带 zlib 头的 FlateDecode 与裸 deflate。两次都带
    // maxOutputLength，解压炸弹在写内存之前就被 zlib 自己截断。
    try {
      const inflated = inflateSync(body, { maxOutputLength: room });
      total += inflated.length;
      content = inflated.toString('latin1');
    } catch {
      try {
        const inflated = inflateRawSync(body, { maxOutputLength: room });
        total += inflated.length;
        content = inflated.toString('latin1');
      } catch {
        // 两次都失败也要计费：PDF 里可以塞 4096 个「声明很小、实际很大」的流，
        // 不计费就是 64 GB 的同步解压。
        total += room;
        // 没压缩的流在 PDF 里也存在，但直接拿二进制当文本只会更糟，跳过。
        content = '';
      }
    }
    if (content) {
      // 单条流也只扫前 maxScanBytes：再往后的字符本来就会被 maxTextChars 丢掉。
      const limit = EXTRACT_LIMITS.maxScanBytes;
      const slice = content.length > limit ? content.slice(0, limit) : content;
      const extracted = extractPdfStrings(slice);
      chars += extracted.length;
      pieces.push(extracted);
    }
    matched = streamRe.exec(raw);
  }
  const text = pieces.join(' ').replace(/\s+/g, ' ').trim();
  return looksLikeProse(text) ? text : null;
}

const PDF_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' };

function extractPdfStrings(content) {
  const out = [];
  // (literal string) 里的转义只处理最常出现的几种。
  const literal = /\((?:\\.|[^\\()])*\)/g;
  let matched = literal.exec(content);
  while (matched) {
    out.push(
      matched[0]
        .slice(1, -1)
        .replace(/\\([nrtbf()\\])/g, (m, ch) => PDF_ESCAPES[ch] ?? ch)
        .replace(/\\([0-7]{1,3})/g, (m, oct) => String.fromCharCode(Number.parseInt(oct, 8))),
    );
    matched = literal.exec(content);
  }
  return out.join(' ');
}

/** 判定一段解出来的东西是不是真的能读：可打印字符得占绝大多数。 */
function looksLikeProse(text) {
  if (!text || text.length < 40) return false;
  let printable = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code < 0x7f)) printable += 1;
    else if (code >= 0x3000 && code <= 0x9fff) printable += 1;
  }
  return printable / text.length > 0.85;
}

/* ── 对外接口 ─────────────────────────────────────────── */

function extOf(fileName) {
  const name = String(fileName || '');
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

/** 只有这些后缀需要抽取；其余（md/txt/csv/json…）本来就是文本，原样交给 Harness。 */
export function needsTextExtraction(fileName) {
  const ext = extOf(fileName);
  return OOXML_EXT.has(ext) || ext === '.pdf';
}

/**
 * @param {Buffer} buffer
 * @param {string} fileName 用来兜底判断类型（内容识别失败时）
 * @param {{kind?: string}} [options] `kind` 由内容识别给出（docx/xlsx/pptx/pdf）。
 *   它优先于后缀：一个改名成 `.bin` 的 docx 仍然应该按 docx 解析。
 * @returns {{text: string, kind: string} | null} 抽不出可信文本时返回 null。
 */
export function extractText(buffer, fileName, options = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const requested = typeof options.kind === 'string' ? options.kind.trim().toLowerCase() : '';
  const ext = requested ? `.${requested}` : extOf(fileName);
  let text = null;
  let kind = '';
  try {
    if (OOXML_EXT.has(ext)) {
      text = ooxmlToText(buffer, ext);
      kind = ext.slice(1);
    } else if (ext === '.pdf') {
      text = pdfToText(buffer);
      kind = 'pdf';
    }
  } catch {
    return null;
  }
  if (!text) return null;
  const trimmed = text.replace(/\u0000/g, '').trim();
  // 太短的多半是空白文档或抽取失败，写一份空 txt 只会让模型以为自己拿到了内容。
  if (trimmed.length < 8) return null;
  return { text: trimmed.slice(0, MAX_TEXT_CHARS), kind };
}
