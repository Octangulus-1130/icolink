/**
 * 附件预处理（P-305）：先看内容，再决定要不要抽文本。
 *
 * v1.1 的判定是 `needsTextExtraction(name)`——看后缀。它在真实材料上立刻
 * 露馅：`.docx` 改个名的 PDF 会被送进 OOXML 解析器，`.txt` 里装的其实是
 * docx 则一个字都抽不出来，而用户只会看到「已上传」和一个读不出内容的附件。
 *
 * 现在判定来自字节本身（`sniffMedia`）：PDF 看 `%PDF-`，OOXML 看 ZIP 中央
 * 目录里的 `word/document.xml` / `xl/workbook.xml` / `ppt/presentation.xml`。
 * 后缀只用来细分 `text/markdown` 与 `text/plain` 这种「字节相同、用途不同」
 * 的情况。
 *
 * 状态码是给用户看的结论，不是内部异常名：
 *
 *   text        本来就是文本，不需要抽
 *   extracted   抽出来了，正文另存为 `<原名>.extracted.txt`
 *   empty       解析跑完了，但没有可信正文（扫描件、CID 字体 PDF…）
 *   unsupported 这类文件我们不做抽取（图片、压缩包、未知二进制）
 *   too_large   超过单份解析预算，直接不试
 *   deadline    这一批的解析预算已经用完
 *   timeout / crashed / busy / cancelled  来自抽取池的失败分类
 *
 * 任何非 `extracted` 都不影响附件本身落盘：上传成功与「能不能读出字」是
 * 两件事，合成一个成败会让一次解析超时看起来像丢了文件。
 */

import { ARTIFACT_LIMITS, extOf, sha256Buffer, sniffMedia } from './artifacts/metadata.js';
import { EXTRACTOR_VERSION } from './extract.js';
import { EXTRACT_STATUS, EXTRACT_WORKER_LIMITS, extractTextInWorker } from './extract-pool.js';
import { OCR_LIMITS, OCR_STATUS, detectOcr, runOcr } from './ocr.js';

/** 后缀声明的 OOXML 类型：只在「内容是 ZIP 但读不出结构」时用来兜底。 */
const OOXML_EXT = new Set(['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm']);

/** 由本模块自己产生的状态；其余来自 EXTRACT_STATUS。 */
export const ATTACHMENT_STATUS = Object.freeze({
  TEXT: 'text',
  UNSUPPORTED: 'unsupported',
  EMPTY: 'empty',
  EXTRACTED: 'extracted',
  TOO_LARGE: EXTRACT_STATUS.TOO_LARGE,
  DEADLINE: 'deadline',
  // 图片走 OCR 时的结论（A-408）。和文本抽取一样，失败是一条状态而不是异常。
  OCR_UNAVAILABLE: 'ocr_unavailable',
  OCR_EMPTY: 'ocr_empty',
  OCR_TIMEOUT: 'ocr_timeout',
  OCR_FAILED: 'ocr_failed',
  OCR_BUDGET: 'ocr_budget',
});

export const ATTACHMENT_LIMITS = Object.freeze({
  /** 超过这个体积就不送进解析线程：和抽取池的单任务上限同一个数。 */
  maxExtractBytes: EXTRACT_WORKER_LIMITS.maxBytesPerTask,
  /** 单份解析的默认时限。批次预算更紧时取更小的那个。 */
  timeoutMs: EXTRACT_WORKER_LIMITS.taskTimeoutMs,
  /** 超过这个体积不计算 sha256，只记 hashSkipped。 */
  maxHashBytes: ARTIFACT_LIMITS.maxHashBytes,
});

/**
 * 只做分类，不做抽取。给「上传前想先知道这是什么」的场景用，也给测试用。
 *
 * @returns {{mediaType: string, mediaCategory: string, kind: string, detectedBy: string,
 *   needsExtraction: boolean, status: string}}
 */
export function classifyAttachment(buffer, name, { maxBytes = ATTACHMENT_LIMITS.maxExtractBytes } = {}) {
  const media = sniffMedia(buffer, name);
  const base = {
    mediaType: media.mediaType,
    mediaCategory: media.category,
    kind: media.kind,
    detectedBy: media.detectedBy,
    needsExtraction: false,
    status: '',
  };

  if (media.category === 'empty') return { ...base, status: ATTACHMENT_STATUS.EMPTY };
  // 损坏的 docx：内容是 ZIP 魔数，但中央目录读不出来（被截断、被改坏）。
  // 这时按后缀仍然送进解析器一次，结论是 `empty`（解析跑完了，没有可信正文），
  // 而不是 `unsupported`（我们根本没看）。两者对用户的含义不同。
  if (media.category === 'archive' && OOXML_EXT.has(extOf(name))) {
    if (Number(buffer?.length || 0) > maxBytes) {
      return { ...base, status: ATTACHMENT_STATUS.TOO_LARGE };
    }
    return { ...base, kind: extOf(name).slice(1), needsExtraction: true };
  }
  if (media.category === 'ooxml' || media.category === 'pdf') {
    // 先判体积再声明「要抽」：一个 40 MB 的 PDF 送进池子只会拿到 too_large，
    // 而排队本身也要占一个槽位。
    if (Number(buffer?.length || 0) > maxBytes) {
      return { ...base, status: ATTACHMENT_STATUS.TOO_LARGE };
    }
    return { ...base, needsExtraction: true };
  }
  if (media.category === 'text') return { ...base, status: ATTACHMENT_STATUS.TEXT };
  if (media.category === 'audio' || media.category === 'video') {
    return {
      ...base,
      status: ATTACHMENT_STATUS.UNSUPPORTED,
      guidance: '音视频暂不支持直接输入；请先转成文本（如语音转写或字幕）再作为文本材料上传',
    };
  }
  return { ...base, status: ATTACHMENT_STATUS.UNSUPPORTED };
}

/**
 * 预处理一份附件。
 *
 * @param {Buffer} buffer 文件原始字节（调用方仍然持有它，不接受 transfer）
 * @param {string} name 落盘后的文件名
 * @param {{deadline?: number, timeoutMs?: number, maxBytes?: number}} options
 *   `deadline` 是整批上传的截止时间戳（毫秒）。到点之后不再排队。
 * @returns {Promise<object>} 永远 resolve：解析失败是一条状态，不是异常。
 */
// eslint-disable-next-line complexity -- 预处理状态分支集中一处，便于逐条核对
export async function preprocessAttachment(
  buffer,
  name,
  {
    deadline = 0,
    timeoutMs = ATTACHMENT_LIMITS.timeoutMs,
    maxBytes = ATTACHMENT_LIMITS.maxExtractBytes,
    // OCR（A-408）：只有真的落盘拿到路径时才能跑（引擎按文件读）。
    // 注入点是为了测试——本机没装 tesseract 时也要能验证接线。
    filePath = '',
    ocrImpl = runOcr,
    ocrDetection = null,
    ocrMaxBytes = OCR_LIMITS.maxBytes,
    // 这一批还剩几张可 OCR（由上传流程递减）。用完就明确记一笔，不静默跳过。
    ocrBudget = Number.POSITIVE_INFINITY,
  } = {},
) {
  const detected = classifyAttachment(buffer, name, { maxBytes });
  const size = Buffer.isBuffer(buffer) ? buffer.length : 0;
  const withinHash = size > 0 && size <= ATTACHMENT_LIMITS.maxHashBytes;
  const base = {
    mediaType: detected.mediaType,
    mediaCategory: detected.mediaCategory,
    kind: detected.kind,
    detectedBy: detected.detectedBy,
    extractorVersion: EXTRACTOR_VERSION,
    sha256: withinHash ? sha256Buffer(buffer) : '',
    hashSkipped: size > ATTACHMENT_LIMITS.maxHashBytes,
    status: detected.status || '',
    ...(detected.guidance ? { guidance: detected.guidance } : {}),
    text: '',
    textKind: '',
    chars: 0,
  };

  // 图片：交给 OCR（装了引擎才跑）。识别出来的文字和「抽取正文」同权——
  // 下游只看 textStatus==='extracted'，不需要知道它来自 OCR 还是文档解析。
  if (!detected.needsExtraction && detected.mediaCategory === 'image') {
    if (!filePath) return base;
    if (size > ocrMaxBytes) {
      return { ...base, status: ATTACHMENT_STATUS.TOO_LARGE };
    }
    const remaining = Number(deadline) > 0 ? Number(deadline) - Date.now() : Number.POSITIVE_INFINITY;
    const engine = ocrDetection || detectOcr();
    if (!engine.available) {
      return { ...base, status: ATTACHMENT_STATUS.OCR_UNAVAILABLE };
    }
    if (!(Number(ocrBudget) > 0)) {
      return { ...base, status: ATTACHMENT_STATUS.OCR_BUDGET };
    }
    if (!(remaining > 0)) {
      return { ...base, status: ATTACHMENT_STATUS.DEADLINE };
    }
    const outcome = await ocrImpl(filePath, {
      detection: engine,
      timeoutMs: Math.min(OCR_LIMITS.timeoutMs, remaining),
      maxBytes: ocrMaxBytes,
    });
    if (outcome.status === OCR_STATUS.OK) {
      return {
        ...base,
        status: ATTACHMENT_STATUS.EXTRACTED,
        text: outcome.text,
        textKind: 'ocr',
        chars: outcome.chars,
      };
    }
    const status =
      outcome.status === OCR_STATUS.UNAVAILABLE
        ? ATTACHMENT_STATUS.OCR_UNAVAILABLE
        : outcome.status === OCR_STATUS.EMPTY
          ? ATTACHMENT_STATUS.OCR_EMPTY
          : outcome.status === OCR_STATUS.TIMEOUT
            ? ATTACHMENT_STATUS.OCR_TIMEOUT
            : ATTACHMENT_STATUS.OCR_FAILED;
    return { ...base, status };
  }

  if (!detected.needsExtraction) return base;

  const remaining = Number(deadline) > 0 ? Number(deadline) - Date.now() : Number.POSITIVE_INFINITY;
  // 预算用完就不再排进池子：让它去排只会等到自己的超时，白占一个线程。
  if (!(remaining > 0)) return { ...base, status: ATTACHMENT_STATUS.DEADLINE };

  const outcome = await extractTextInWorker(buffer, name, {
    // 内容识别出的类型优先于后缀：改名文件也要按真实格式解析。
    kind: detected.kind,
    timeoutMs: Math.min(Number(timeoutMs) || ATTACHMENT_LIMITS.timeoutMs, remaining),
  });
  if (outcome.status !== EXTRACT_STATUS.EXTRACTED) {
    return { ...base, status: outcome.status };
  }
  return {
    ...base,
    status: ATTACHMENT_STATUS.EXTRACTED,
    text: outcome.text,
    textKind: outcome.kind || detected.kind,
    chars: String(outcome.text || '').length,
  };
}
