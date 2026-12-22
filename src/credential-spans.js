/**
 * 流式切口保护跨度：赋值/CLI/SET/XML/URL query/连接串、未决上下文与受保护起点。
 * 纯函数模块；依赖 credential-scan.js 与 redact-text.js，不反向依赖 util.js。
 */

import { findClosingQuoteIndex, quoteDelimiterAt, urlQuerySensitiveSpans } from './redact-text.js';
import {
  isInlineSpace,
  isSensitiveCredentialName,
  scanCliFlags,
  scanCredentialAssignments,
  scanSetCommands,
  scanXmlCredentialTags,
} from './credential-scan.js';

const AUTHORITY_STOP_RE = /[\s/?#"'`<>()[\]{}]/;

/** 连接串 authority：scheme://[userinfo[:pass]]@host；含未终止 @ 的 pending 保护。 */
export function scanConnectionCredentials(value) {
  const input = String(value ?? '');
  const length = input.length;
  const spans = [];
  let index = 0;
  while (index < length) {
    const at = input.indexOf('://', index);
    if (at === -1) break;
    let schemeStart = at;
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(input[schemeStart - 1])) schemeStart -= 1;
    const scheme = input.slice(schemeStart, at);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
      index = at + 3;
      continue;
    }
    const authorityStart = at + 3;
    let end = authorityStart;
    while (end < length && !AUTHORITY_STOP_RE.test(input[end])) end += 1;
    const atSign = input.lastIndexOf('@', end - 1);
    if (atSign >= authorityStart) {
      const userinfo = input.slice(authorityStart, atSign);
      if (userinfo.includes(':')) {
        spans.push({
          kind: 'connection',
          start: authorityStart,
          end: atSign,
          protectStart: schemeStart,
          protectEnd: atSign + 1,
          schemeStart,
          authorityStart,
          atSign,
          scheme,
        });
      }
    } else if (end === length) {
      const authority = input.slice(authorityStart, end);
      if (authority.includes(':')) {
        spans.push({
          kind: 'connection-pending',
          start: authorityStart,
          end: length,
          protectStart: schemeStart,
          protectEnd: length,
          schemeStart,
          authorityStart,
          scheme,
          pending: true,
        });
      } else {
        // authority 尚未出现 ':' 也未到行界：可能下一块就是 :pass@host，保护到行界/更多输入。
        spans.push({
          kind: 'connection-open',
          start: authorityStart,
          end: length,
          protectStart: schemeStart,
          protectEnd: length,
          schemeStart,
          authorityStart,
          scheme,
          pending: true,
        });
      }
    }
    index = Math.max(at + 3, end);
  }
  return spans;
}

/** 保护跨度：赋值/CLI/SET/XML/URL query/连接串，供流式切口与 redact 共用。 */
export function sensitiveSpans(value) {
  const input = String(value ?? '');
  const spans = [];
  for (const match of scanCredentialAssignments(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    spans.push({
      kind: 'assignment',
      start: match.index,
      end: match.spanEnd,
      valueStart: match.spanStart,
      valueEnd: match.spanEnd,
      name: match.name,
      valueKind: match.valueKind,
      delimiter: match.delimiter,
    });
  }
  for (const match of scanCliFlags(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    spans.push({
      kind: 'cli',
      start: match.index,
      end: match.spanEnd,
      valueStart: match.spanStart,
      valueEnd: match.spanEnd,
      name: match.name,
      valueKind: match.valueKind,
      delimiter: match.delimiter,
    });
  }
  for (const match of scanSetCommands(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    spans.push({
      kind: 'set',
      start: match.index,
      end: match.spanEnd,
      valueStart: match.spanStart,
      valueEnd: match.spanEnd,
      name: match.name,
      valueKind: match.valueKind,
      delimiter: match.delimiter,
    });
  }
  for (const match of scanXmlCredentialTags(input)) {
    spans.push({
      kind: 'xml',
      start: match.tagStart,
      end: match.unclosed ? input.length : match.closeEnd,
      valueStart: match.contentStart,
      valueEnd: match.closeAt,
      name: match.name,
      unclosed: match.unclosed,
      closeToken: `</${match.name.toLowerCase()}>`,
    });
  }
  for (const span of urlQuerySensitiveSpans(input)) {
    spans.push({
      kind: 'url-query',
      start: span.lead,
      end: span.end,
      valueStart: span.start,
      valueEnd: span.end,
      name: input.slice(span.nameStart, span.nameEnd),
    });
  }
  for (const span of scanConnectionCredentials(input)) {
    spans.push(span);
  }
  return spans;
}

/** 找出缓冲区尾部未决的敏感上下文，用于 >FORCE_FLUSH 的 fail-closed spill。 */
export function pendingCredentialContext(value) {
  const input = String(value ?? '');
  let best = null;
  const pick = (candidate) => {
    if (!best || candidate.matchStart < best.matchStart) best = candidate;
  };
  const considerQuote = (matches, kind) => {
    for (const match of matches) {
      if (match.spanEnd < input.length) continue;
      if (match.valueKind !== 'quote' || !match.delimiter) continue;
      if (!hasUnclosedQuoteAt(input, match.valueStart)) continue;
      pick({
        kind: 'quote',
        source: kind,
        matchStart: match.index,
        valueStart: match.valueStart,
        delimiter: match.delimiter,
      });
    }
  };
  considerQuote(scanCredentialAssignments(input), 'assignment');
  considerQuote(scanCliFlags(input), 'cli');
  considerQuote(scanSetCommands(input), 'set');
  for (const match of scanXmlCredentialTags(input)) {
    if (!match.unclosed) continue;
    pick({
      kind: 'xml',
      matchStart: match.tagStart,
      contentStart: match.contentStart,
      closeToken: `</${match.name.toLowerCase()}>`,
    });
  }
  for (const span of urlQuerySensitiveSpans(input)) {
    if (span.end < input.length) continue;
    pick({
      kind: 'url-query',
      matchStart: span.lead,
      valueStart: span.start,
      valueEnd: span.end,
    });
  }
  for (const span of scanConnectionCredentials(input)) {
    if (span.kind === 'connection-pending' || span.kind === 'connection-open') {
      pick({
        kind: 'connection',
        matchStart: span.schemeStart,
        authorityStart: span.authorityStart,
        schemeStart: span.schemeStart,
      });
    }
  }
  const considerUnquoted = (matches, kind) => {
    for (const match of matches) {
      if (match.spanEnd < input.length) continue;
      if (match.valueKind !== 'unquoted') continue;
      pick({
        kind: 'unquoted',
        source: kind,
        matchStart: match.index,
        valueStart: match.valueStart,
      });
    }
  };
  considerUnquoted(scanCredentialAssignments(input), 'assignment');
  considerUnquoted(scanCliFlags(input), 'cli');
  considerUnquoted(scanSetCommands(input), 'set');
  return best;
}

function hasUnclosedQuoteAt(input, start) {
  for (let index = start; index < input.length; index += 1) {
    const ch = input[index];
    if (ch === '\r' || ch === '\n') return false;
    if (ch !== '"' && ch !== "'" && ch !== '`') continue;
    if (ch === '`') {
      return input.indexOf('`', index + 1) === -1;
    }
    const delimiter = quoteDelimiterAt(input, index);
    if (!delimiter) continue;
    if (findClosingQuoteIndex(input, index + delimiter.prefix, delimiter) === -1) return true;
    return false;
  }
  return false;
}

/** 判断缓冲区末尾是否停在未决敏感上下文（多行引号/SET/XML 需持有到闭合/finalize）。 */
export function hasPendingCredentialQuote(text) {
  const input = String(text ?? '');
  for (const match of scanCredentialAssignments(input)) {
    if (match.spanEnd >= input.length && hasUnclosedQuoteAt(input, match.valueStart)) return true;
  }
  for (const match of scanCliFlags(input)) {
    if (match.spanEnd >= input.length && hasUnclosedQuoteAt(input, match.valueStart)) return true;
  }
  for (const match of scanSetCommands(input)) {
    if (match.spanEnd >= input.length && hasUnclosedQuoteAt(input, match.valueStart)) return true;
  }
  for (const match of scanXmlCredentialTags(input)) {
    if (match.unclosed && match.contentStart <= input.length && match.closeAt >= input.length) return true;
  }
  return false;
}

export function findCredentialProtectedStart(line, cut) {
  let protectedStart = null;
  const protect = (start) => {
    if (protectedStart === null || start < protectedStart) protectedStart = start;
  };
  for (const span of sensitiveSpans(line)) {
    const protectStart = span.protectStart ?? span.start;
    const protectEnd = span.protectEnd ?? span.end;
    if (cut > protectStart && cut <= protectEnd) protect(protectStart);
  }
  let end = line.length;
  while (end > 0 && isInlineSpace(line[end - 1])) end -= 1;
  const wordEnd = end;
  const wordStart = Math.max(0, end - 512);
  while (end > wordStart && /[A-Za-z0-9_.-]/.test(line[end - 1])) end -= 1;
  if (end < wordEnd) {
    const word = line.slice(end, wordEnd);
    if (word.length >= 512 || isSensitiveCredentialName(word)) {
      if (cut > end && cut <= line.length) protect(end);
    }
  }
  return protectedStart;
}
