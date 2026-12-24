/**
 * Anthropic `document` 内容块的自动降级（P2-3）。
 *
 * 转译到 OpenAI Chat 时没有等价的文档块，但很多文档本身就带可读文本
 * （text/plain、base64 文本、可抽取的 PDF）。这里在请求转发前有限度地抽出文本，
 * 让模型仍能看到内容并给出明确告警；抽不出可信文本时才按 unsupported 明确报错。
 * 预算：解码后的文档不超过 2 MB、输出正文不超过 20 万字符，避免请求体被放大。
 */

import { extractText } from '../extract.js';

export const DOCUMENT_LIMITS = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxChars: 200_000,
});

function textResult(raw, mediaType, kind) {
  const value = String(raw || '').replace(/\u0000/g, '');
  if (!value.trim()) return { ok: false, reason: '文档抽取后没有可信文本' };
  return {
    ok: true,
    text: value.slice(0, DOCUMENT_LIMITS.maxChars),
    mediaType: String(mediaType || 'text/plain').slice(0, 80),
    truncated: value.length > DOCUMENT_LIMITS.maxChars,
    kind,
  };
}

/**
 * 尝试把一份 Anthropic document 块转成纯文本。
 * @returns {{ok: true, text: string, mediaType: string, truncated: boolean, kind: string}
 *   | {ok: false, reason: string}}
 */
const conversionCache = new WeakMap();

export function documentToText(block) {
  if (block && typeof block === 'object' && conversionCache.has(block)) {
    return conversionCache.get(block);
  }
  const result = convertDocumentToText(block);
  if (block && typeof block === 'object') conversionCache.set(block, result);
  return result;
}

// eslint-disable-next-line complexity -- 各 source 类型线性分支，便于逐项核对
function convertDocumentToText(block) {
  const source = block?.source && typeof block.source === 'object' ? block.source : null;
  if (!source) return { ok: false, reason: '文档缺少 source' };
  if (source.type === 'text') {
    const raw =
      typeof source.data === 'string' ? source.data : typeof block.text === 'string' ? block.text : '';
    return textResult(raw, source.media_type || 'text/plain', 'text');
  }
  if (source.type === 'content') {
    const parts = Array.isArray(source.content) ? source.content : [];
    const raw = parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
    return textResult(raw, source.media_type || 'text/plain', 'content');
  }
  if (source.type === 'base64') {
    const data = typeof source.data === 'string' ? source.data : '';
    if (!data) return { ok: false, reason: '文档 base64 数据为空' };
    if (data.length > Math.ceil((DOCUMENT_LIMITS.maxBytes * 4) / 3) + 8) {
      return {
        ok: false,
        reason: `文档超过 ${Math.round(DOCUMENT_LIMITS.maxBytes / 1024 / 1024)} MB 上限，无法自动抽取文本`,
      };
    }
    const mediaType = String(source.media_type || '').toLowerCase();
    let buffer;
    try {
      buffer = Buffer.from(data, 'base64');
    } catch {
      return { ok: false, reason: '文档 base64 数据无法解码' };
    }
    if (!buffer.length) return { ok: false, reason: '文档 base64 数据为空' };
    if (
      mediaType.startsWith('text/') ||
      ['application/json', 'application/xml', 'application/x-yaml', 'text/csv', 'text/markdown'].includes(
        mediaType,
      )
    ) {
      return textResult(buffer.toString('utf8'), mediaType, 'decoded');
    }
    if (mediaType === 'application/pdf') {
      const extracted = extractText(buffer, 'document.pdf', { kind: 'pdf' });
      if (!extracted?.text) {
        return { ok: false, reason: 'PDF 文档无法抽取可信文本（可能是扫描件或文件损坏）' };
      }
      return textResult(extracted.text, mediaType, 'extracted');
    }
    return {
      ok: false,
      reason: `不支持的文档类型 ${mediaType || '（未声明）'}，无法自动转成文本`,
    };
  }
  return { ok: false, reason: `不支持的文档 source 类型：${String(source.type || '（空）')}` };
}
