/**
 * 凭据赋值/请求头/CLI flag/SET/XML/连接串扫描与流式保护助手。
 *
 * 纯函数模块；从 util.js 拆出以控制 util 体积，不反向依赖 util.js。
 * 赋值与 CLI 扫描走线性状态机，不再用可回溯长正则（H-1 DoS）。
 */

import {
  countBackslashesBefore,
  findClosingQuoteIndex,
  isClosingQuoteRun,
  nameParts,
  partSensitive,
  quoteDelimiterAt,
} from './redact-text.js';

const CREDENTIAL_NAME_WORDS = new Set([
  'key',
  'apikey',
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'passcode',
  'credential',
  'credentials',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'jwt',
  'session',
  'sessionid',
  'sig',
  'signature',
  'bearer',
]);
const CREDENTIAL_COMPACT = new Set([
  'apikey',
  'accesskey',
  'secretkey',
  'sessionid',
  'sessionkey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'clientsecret',
  'jsessionid',
  'phpsessid',
  'passphrase',
  'passcode',
  'token',
  'password',
  'passwd',
  'secret',
  'apikey',
]);

/** 完整词/分段匹配凭据名（允许尾部数字）：keyword2/author2 等不算，X-Api-Key2 算。 */
export function isSensitiveCredentialName(name) {
  const raw = String(name ?? '')
    .trim()
    .replace(/^\\*["']+|\\*["']+$/g, '');
  if (!raw) return false;
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (partSensitive(compact, CREDENTIAL_COMPACT) || partSensitive(compact, CREDENTIAL_NAME_WORDS)) {
    return true;
  }
  return nameParts(raw).some((part) => partSensitive(part, CREDENTIAL_NAME_WORDS));
}

const INLINE_WS_CHARS =
  '\\u0009\\u000B\\u000C\\u0020\\u0085\\u00A0\\u00AD\\u1680\\u180E\\u2000-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u202F\\u205F\\u2060-\\u2069\\u3000\\uFEFF';
export const INLINE_WS_SOURCE = `[${INLINE_WS_CHARS}]`;
const FORMAT_CHAR_RE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;
const FORMAT_CHAR_RE_G = new RegExp(FORMAT_CHAR_RE.source, 'g');
const INLINE_WS_RE = new RegExp(`^${INLINE_WS_SOURCE}$`);

export function isInlineSpace(ch) {
  return Boolean(ch) && ch !== '\r' && ch !== '\n' && (INLINE_WS_RE.test(ch) || /\s/.test(ch));
}

const UNQUOTED_STOP_RE = /["'`<>[\]{}|)]/;
const ASSIGN_EXTRA_STOP_RE = /[&#;,]/;
const ATTACHED_PUNCT_RE = /[;,#&|]/;
const LEADING_PUNCT_RE = /[|,;&#]/;
const OPEN_DELIMITER_CLOSERS = new Map([
  ['`', '`'],
  ['{', '}'],
  ['<', '>'],
  ['(', ')'],
]);
const STRAY_CLOSER_RE = /[}\]>)]/;
const NAME_START_RE = /[A-Za-z_]/;
const NAME_CHAR_RE = /[A-Za-z0-9_.-]/;
const ASSIGN_BOUNDARY_EXCLUDE_RE = /[A-Za-z0-9_.]/;
const CLI_BOUNDARY_EXCLUDE_RE = /[A-Za-z0-9_./-]/;
const BRACKET_INDEX_CHAR_RE = /[0-9A-Za-z_]/;
const CREDENTIAL_SCHEME_RE = /^(?:Bearer|Basic|Token|Digest|Negotiate|ApiKey|Bot)$/i;

function trailingQuoteDelimiter(seq) {
  const text = String(seq ?? '');
  if (!/["']$/.test(text)) return null;
  const backslashes = text.length - 1;
  return { quote: text.slice(-1), backslashes, prefix: backslashes + 1 };
}

export function credentialEnclosingDelimiter(open, close) {
  if (trailingQuoteDelimiter(close)) return null;
  return trailingQuoteDelimiter(open);
}

function scanQuotedEnd(input, start, delimiter) {
  const contentStart = start + delimiter.prefix;
  const quoteIndex = findClosingQuoteIndex(input, contentStart, delimiter);
  if (quoteIndex === -1) return input.length;
  return quoteIndex - delimiter.backslashes;
}

function isCredentialValueStop(ch) {
  return UNQUOTED_STOP_RE.test(ch) || ASSIGN_EXTRA_STOP_RE.test(ch) || FORMAT_CHAR_RE.test(ch);
}

function spaceShouldEndCredentialValue(input, index) {
  let next = index + 1;
  while (next < input.length && isInlineSpace(input[next])) next += 1;
  if (next >= input.length) return true;
  const ch = input[next];
  if (ch === '\r' || ch === '\n' || isCredentialValueStop(ch)) return true;
  if (/^https?:\/\//i.test(input.slice(next, next + 8))) return true;
  if (input[next] === '-' && input[next + 1] === '-' && /[A-Za-z]/.test(input[next + 2] || '')) {
    return true;
  }
  let look = next;
  while (look < input.length && look - next < 80 && /[A-Za-z0-9_.-]/.test(input[look])) look += 1;
  if (look > next) {
    const word = input.slice(next, look);
    const lower = word.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    if (CREDENTIAL_VALUE_STOPWORDS.has(lower)) return true;
    if (isSensitiveCredentialName(word)) {
      let sepAt = look;
      while (sepAt < input.length && isInlineSpace(input[sepAt])) sepAt += 1;
      if (input[sepAt] === ':' || input[sepAt] === '=') return true;
    }
  }
  return false;
}

const CREDENTIAL_VALUE_STOPWORDS = new Set([
  'after',
  'afterwards',
  'again',
  'and',
  'before',
  'benign',
  'done',
  'end',
  'export',
  'extra',
  'field',
  'fields',
  'followed',
  'following',
  'harmless',
  'here',
  'just',
  'keep',
  'less',
  'more',
  'next',
  'no',
  'normal',
  'note',
  'notes',
  'ok',
  'only',
  'or',
  'other',
  'otherwise',
  'pair',
  'plain',
  'please',
  'quiet',
  'rest',
  'safe',
  'still',
  'tail',
  'text',
  'then',
  'trailing',
  'yes',
  'yet',
]);

function tailHttpPrefix(input, next) {
  const candidate = input.slice(next, next + 8).toLowerCase();
  if (candidate.length < 8) {
    return 'http://'.startsWith(candidate) || 'https://'.startsWith(candidate) ? null : false;
  }
  return /^https?:\/\//.test(candidate);
}

function tailFlagPrefix(input, next) {
  if (input[next] !== '-') return false;
  const flagPrefix = input.slice(next, next + 3);
  if (flagPrefix.length < 3 && '--'.startsWith(flagPrefix)) return null;
  if (flagPrefix.startsWith('--')) return /[A-Za-z]/.test(flagPrefix[2] || '');
  return false;
}

function tailWordEndsValue(input, next) {
  let look = next;
  while (look < input.length && look - next < 80 && /[A-Za-z0-9_.-]/.test(input[look])) look += 1;
  if (look === input.length && input.length - next < 80) return null;
  if (look === next) return false;
  const word = input.slice(next, look);
  const lower = word.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
  if (CREDENTIAL_VALUE_STOPWORDS.has(lower)) return true;
  if (!isSensitiveCredentialName(word)) return false;
  let sepAt = look;
  while (sepAt < input.length && isInlineSpace(input[sepAt])) sepAt += 1;
  if (sepAt >= input.length) return null;
  return input[sepAt] === ':' || input[sepAt] === '=';
}

/** 流式 unquoted spill 用：空格处是否应按 spaceShouldEndCredentialValue 结束值；null 表示还需更多输入。 */
export function spaceEndsCredentialValue(input, index) {
  let next = index + 1;
  while (next < input.length && isInlineSpace(input[next])) next += 1;
  if (next >= input.length) return null;
  const ch = input[next];
  if (ch === '\r' || ch === '\n' || isCredentialValueStop(ch)) return true;
  const http = tailHttpPrefix(input, next);
  if (http !== false) return http;
  const flag = tailFlagPrefix(input, next);
  if (flag !== false) return flag;
  return tailWordEndsValue(input, next);
}

const CREDENTIAL_PLACEHOLDER_RE =
  /^\[已隐藏:(?:凭据|私钥|OpenAI 密钥|Anthropic 密钥|GitHub 令牌|AWS 访问键|Slack 令牌|Stripe 密钥|Bearer 令牌|Google 密钥|JWT|连接串口令|注入密钥)\]$/;
const BRACKET_VALUE_CHARS_RE = /[[\]{}|]/;

export function isExactCredentialPlaceholder(value) {
  return CREDENTIAL_PLACEHOLDER_RE.test(String(value ?? '').trim());
}

function stripFormat(value) {
  return String(value ?? '').replace(FORMAT_CHAR_RE_G, '');
}

function advanceUnquotedSpace(input, index, start) {
  let next = index;
  while (next < input.length && isInlineSpace(input[next])) next += 1;
  if (next >= input.length) return { end: true };
  const prefix = stripFormat(input.slice(start, index)).trim();
  const scheme = CREDENTIAL_SCHEME_RE.test(prefix);
  if (scheme && input[next] === '[') return { next: next + 1, bracket: true };
  if (scheme && (input[next] === '"' || input[next] === "'")) return { next };
  if (spaceShouldEndCredentialValue(input, index)) return { end: true };
  return { next };
}

function attachedAssignmentPunctuation(input, index, urlParam = false) {
  const ch = input[index];
  if (!ATTACHED_PUNCT_RE.test(ch)) return false;
  if (urlParam && (ch === '#' || ch === '&' || ch === ';' || ch === ',')) return false;
  const next = input[index + 1];
  return Boolean(next) && next !== '\r' && next !== '\n' && !isInlineSpace(next);
}

function looksLikeFieldBoundary(input, index) {
  let next = index;
  while (next < input.length && isInlineSpace(input[next])) next += 1;
  let end = next;
  while (end < input.length && /[A-Za-z0-9_.-]/.test(input[end])) end += 1;
  if (end === next) return false;
  let sep = end;
  while (sep < input.length && isInlineSpace(input[sep])) sep += 1;
  const ch = input[sep];
  if (ch !== ':' && ch !== '=') return false;
  if (ch === '=' && input[sep + 1] === '=') return false;
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(input.slice(next, end));
}

function advanceBracketValue(input, index, mode, depth) {
  const ch = input[index];
  if (mode && BRACKET_VALUE_CHARS_RE.test(ch)) {
    let nextDepth = depth;
    if (ch === '[') nextDepth += 1;
    else if (ch === ']' && nextDepth > 0) nextDepth -= 1;
    return { handled: true, index: index + 1, depth: nextDepth };
  }
  if (depth > 0) {
    if (ch === '\r' || ch === '\n') return { end: true, index };
    return { handled: true, index: index + 1, depth };
  }
  return { handled: false, index, depth };
}

function isSchemeValuePrefix(input, start, index) {
  return CREDENTIAL_SCHEME_RE.test(stripFormat(input.slice(start, index)).trim());
}

function effectiveValueStart(input, start) {
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    if (isInlineSpace(ch) || STRAY_CLOSER_RE.test(ch) || LEADING_PUNCT_RE.test(ch)) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function scanPairedValueEnd(input, start) {
  const open = input[start];
  const close = OPEN_DELIMITER_CLOSERS.get(open);
  if (!close) return start;
  if (open === close) {
    for (let index = start + 1; index < input.length; index += 1) {
      if (input[index] === '\r' || input[index] === '\n') return index;
      if (input[index] === close) return index + 1;
    }
    return input.length;
  }
  let depth = 1;
  for (let index = start + 1; index < input.length; index += 1) {
    const ch = input[index];
    if (ch === '\r' || ch === '\n') return index;
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return input.length;
}

function handleUnquotedQuote(input, index, start, enclosingDelimiter) {
  const ch = input[index];
  if (enclosingDelimiter) {
    if (ch === enclosingDelimiter.quote) {
      const count = countBackslashesBefore(input, index);
      if (isClosingQuoteRun(count, enclosingDelimiter.backslashes)) {
        return { end: index - enclosingDelimiter.backslashes };
      }
    }
    return { next: index + 1 };
  }
  if (isSchemeValuePrefix(input, start, index)) {
    const delimiter = quoteDelimiterAt(input, index);
    if (delimiter) {
      const close = findClosingQuoteIndex(input, index + delimiter.prefix, delimiter);
      return { next: close === -1 ? input.length : close + 1 };
    }
  }
  if (countBackslashesBefore(input, index) % 2 === 1) return { next: index + 1 };
  return { end: index };
}

function scanUnquotedEnd(input, start, enclosingDelimiter, urlParam = false) {
  if (OPEN_DELIMITER_CLOSERS.has(input[start])) {
    return scanPairedValueEnd(input, start);
  }
  let bracketMode = input[start] === '[';
  let bracketDepth = 0;
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    const bracket = advanceBracketValue(input, index, bracketMode, bracketDepth);
    if (bracket.end) return index;
    if (bracket.handled) {
      bracketDepth = bracket.depth;
      index = bracket.index;
      continue;
    }
    if (ch === '[' && isSchemeValuePrefix(input, start, index)) {
      bracketMode = true;
      bracketDepth = 1;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = handleUnquotedQuote(input, index, start, enclosingDelimiter);
      if (quote.end !== undefined) return quote.end;
      index = quote.next;
      continue;
    }
    if (ch === '\r' || ch === '\n') return index;
    if (FORMAT_CHAR_RE.test(ch)) {
      index += 1;
      continue;
    }
    if (attachedAssignmentPunctuation(input, index, urlParam)) {
      index += 1;
      continue;
    }
    if (isCredentialValueStop(ch)) return index;
    if (isInlineSpace(ch)) {
      if (bracketMode && looksLikeFieldBoundary(input, index)) return index;
      const step = advanceUnquotedSpace(input, index, start);
      if (step.end) return index;
      if (step.bracket) {
        bracketMode = true;
        bracketDepth = 1;
      }
      index = step.next;
      continue;
    }
    index += 1;
  }
  return index;
}

export function credentialValueSpan(input, start, enclosingDelimiter, urlParam = false) {
  const valueStart = effectiveValueStart(input, start);
  if (valueStart >= input.length || input[valueStart] === '\r' || input[valueStart] === '\n') {
    if (valueStart > start) return { start, end: valueStart, valueKind: 'junk' };
    return { start: valueStart, end: valueStart, valueKind: 'empty' };
  }
  if (OPEN_DELIMITER_CLOSERS.has(input[valueStart])) {
    return {
      start: valueStart,
      end: scanPairedValueEnd(input, valueStart),
      valueKind: 'paired',
      open: input[valueStart],
      close: OPEN_DELIMITER_CLOSERS.get(input[valueStart]),
    };
  }
  const delimiter = quoteDelimiterAt(input, valueStart);
  if (delimiter) {
    return {
      start: valueStart + delimiter.prefix,
      end: scanQuotedEnd(input, valueStart, delimiter),
      valueKind: 'quote',
      delimiter,
    };
  }
  return {
    start: valueStart,
    end: scanUnquotedEnd(input, valueStart, enclosingDelimiter, urlParam),
    valueKind: 'unquoted',
  };
}

function isUrlCredentialParamAt(input, boundaryIndex, boundaryChar) {
  if (boundaryChar === '?') return true;
  if (!boundaryChar || !['&', '#', ';'].includes(boundaryChar)) return false;
  const before = input.slice(0, boundaryIndex + 1);
  const lastBreak = Math.max(
    before.lastIndexOf(' '),
    before.lastIndexOf('\n'),
    before.lastIndexOf('\t'),
    before.lastIndexOf('"'),
    before.lastIndexOf("'"),
    before.lastIndexOf('('),
  );
  const segment = before.slice(lastBreak + 1);
  return segment.includes('?') || /[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(segment);
}

function scanIdentifierEnd(input, start) {
  let index = start + 1;
  while (index < input.length && NAME_CHAR_RE.test(input[index])) index += 1;
  return index;
}

function assignmentBoundary(input, nameStart) {
  let start = nameStart;
  if (start > 0 && (input[start - 1] === '"' || input[start - 1] === "'")) start -= 1;
  while (start > 0 && input[start - 1] === '\\') start -= 1;
  if (start === 0) return { matchStart: 0, openSeq: input.slice(start, nameStart) };
  if (!ASSIGN_BOUNDARY_EXCLUDE_RE.test(input[start - 1])) {
    return { matchStart: start - 1, openSeq: input.slice(start, nameStart) };
  }
  if (start < nameStart && !ASSIGN_BOUNDARY_EXCLUDE_RE.test(input[nameStart - 1])) {
    return { matchStart: nameStart - 1, openSeq: '' };
  }
  return null;
}

function parseAssignmentAt(input, index, boundary, length) {
  const nameEnd = scanIdentifierEnd(input, index);
  let keyEnd = nameEnd;
  if (input[keyEnd] === '[') {
    let at = keyEnd + 1;
    while (at < length && BRACKET_INDEX_CHAR_RE.test(input[at])) at += 1;
    if (input[at] === ']') keyEnd = at + 1;
  }
  let afterKey = keyEnd;
  while (afterKey < length && input[afterKey] === '\\') afterKey += 1;
  if (afterKey < length && (input[afterKey] === '"' || input[afterKey] === "'")) afterKey += 1;
  let sep = afterKey;
  while (sep < length && isInlineSpace(input[sep])) sep += 1;
  const sepChar = input[sep];
  if (sepChar !== ':' && sepChar !== '=') {
    return { next: Math.max(index + 1, afterKey > index ? afterKey : nameEnd) };
  }
  const name = input.slice(index, keyEnd);
  if (!isSensitiveCredentialName(name)) return { next: sep + 1 };
  let valueStart = sep + 1;
  while (valueStart < length && isInlineSpace(input[valueStart])) valueStart += 1;
  const { openSeq } = boundary;
  const closeSeq = input.slice(keyEnd, afterKey);
  const enclosing = credentialEnclosingDelimiter(openSeq, closeSeq);
  const boundaryChar = input[boundary.matchStart] || '';
  const urlParam = isUrlCredentialParamAt(input, boundary.matchStart, boundaryChar);
  const span = credentialValueSpan(input, valueStart, enclosing, urlParam);
  return {
    match: {
      index: boundary.matchStart,
      boundaryChar,
      openSeq,
      closeSeq,
      name,
      nameStart: index,
      keyEnd,
      valueStart,
      enclosing,
      urlParam,
      spanStart: span.start,
      spanEnd: span.end,
      valueKind: span.valueKind,
      delimiter: span.delimiter || null,
      open: span.open || '',
      close: span.close || '',
    },
    next: Math.max(index + 1, span.end > span.start ? span.end : valueStart),
  };
}

/** 线性扫描敏感赋值（按 name/空白/分隔符状态机前进，避免整段回溯）。 */
export function scanCredentialAssignments(value) {
  const input = String(value ?? '');
  const length = input.length;
  const matches = [];
  let index = 0;
  while (index < length) {
    if (!NAME_START_RE.test(input[index])) {
      index += 1;
      continue;
    }
    const boundary = assignmentBoundary(input, index);
    if (!boundary) {
      index = scanIdentifierEnd(input, index);
      continue;
    }
    const parsed = parseAssignmentAt(input, index, boundary, length);
    if (parsed.match) matches.push(parsed.match);
    index = parsed.next;
  }
  return matches;
}

function scanCliFlagValueEnd(input, start) {
  if (OPEN_DELIMITER_CLOSERS.has(input[start])) {
    return scanPairedValueEnd(input, start);
  }
  let bracketMode = input[start] === '[';
  let bracketDepth = 0;
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    const bracket = advanceBracketValue(input, index, bracketMode, bracketDepth);
    if (bracket.end) return index;
    if (bracket.handled) {
      bracketDepth = bracket.depth;
      index = bracket.index;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (countBackslashesBefore(input, index) % 2 === 1) {
        index += 1;
        continue;
      }
      break;
    }
    if (ch === '\r' || ch === '\n') break;
    if (FORMAT_CHAR_RE.test(ch)) {
      index += 1;
      continue;
    }
    if (isInlineSpace(ch)) break;
    if (attachedAssignmentPunctuation(input, index)) {
      index += 1;
      continue;
    }
    if (isCredentialValueStop(ch)) break;
    index += 1;
  }
  return index;
}

export function cliFlagValueSpan(input, valueStart) {
  const start = effectiveValueStart(input, valueStart);
  if (start >= input.length || input[start] === '\r' || input[start] === '\n') {
    if (start > valueStart) return { start: valueStart, end: start, valueKind: 'junk' };
    return { start, end: start, valueKind: 'empty' };
  }
  if (OPEN_DELIMITER_CLOSERS.has(input[start])) {
    return {
      start,
      end: scanPairedValueEnd(input, start),
      valueKind: 'paired',
      open: input[start],
      close: OPEN_DELIMITER_CLOSERS.get(input[start]),
    };
  }
  const delimiter = quoteDelimiterAt(input, start);
  if (delimiter) {
    const quoteIndex = findClosingQuoteIndex(input, start + delimiter.prefix, delimiter);
    return {
      start: start + delimiter.prefix,
      end: quoteIndex === -1 ? input.length : quoteIndex - delimiter.backslashes,
      valueKind: 'quote',
      delimiter,
    };
  }
  return { start, end: scanCliFlagValueEnd(input, start), valueKind: 'unquoted' };
}

/** 线性扫描敏感 CLI flag（--name / -name + 空白 + 值）。 */
export function scanCliFlags(value) {
  const input = String(value ?? '');
  const length = input.length;
  const matches = [];
  let index = 0;
  while (index < length) {
    if (input[index] !== '-') {
      index += 1;
      continue;
    }
    if (index > 0 && CLI_BOUNDARY_EXCLUDE_RE.test(input[index - 1])) {
      index += 1;
      continue;
    }
    const dashes = input[index + 1] === '-' ? 2 : 1;
    const nameStart = index + dashes;
    if (nameStart >= length || !NAME_START_RE.test(input[nameStart])) {
      index += dashes;
      continue;
    }
    const nameEnd = scanIdentifierEnd(input, nameStart);
    let wsStart = nameEnd;
    while (wsStart < length && isInlineSpace(input[wsStart])) wsStart += 1;
    if (wsStart === nameEnd) {
      index = Math.max(index + 1, nameEnd);
      continue;
    }
    const name = input.slice(nameStart, nameEnd);
    if (!isSensitiveCredentialName(name)) {
      index = Math.max(index + 1, wsStart);
      continue;
    }
    const span = cliFlagValueSpan(input, wsStart);
    matches.push({
      index,
      nameStart,
      nameEnd,
      name,
      valueStart: wsStart,
      spanStart: span.start,
      spanEnd: span.end,
      valueKind: span.valueKind,
      delimiter: span.delimiter || null,
      open: span.open || '',
      close: span.close || '',
    });
    index = Math.max(index + 1, span.end > span.start ? span.end : wsStart);
  }
  return matches;
}

/** 线性扫描 SET name value（含引号跨行）。 */
export function scanSetCommands(value) {
  const input = String(value ?? '');
  const length = input.length;
  const matches = [];
  const setRe = /\bSET\b/gi;
  let match;
  while ((match = setRe.exec(input))) {
    let nameStart = setRe.lastIndex;
    while (nameStart < length && isInlineSpace(input[nameStart])) nameStart += 1;
    if (nameStart === setRe.lastIndex || nameStart >= length) {
      setRe.lastIndex = Math.max(setRe.lastIndex, match.index + 3);
      continue;
    }
    if (!NAME_START_RE.test(input[nameStart])) {
      setRe.lastIndex = Math.max(setRe.lastIndex, match.index + 3);
      continue;
    }
    const nameEnd = scanIdentifierEnd(input, nameStart);
    let valueStart = nameEnd;
    while (valueStart < length && isInlineSpace(input[valueStart])) valueStart += 1;
    if (valueStart === nameEnd) {
      setRe.lastIndex = Math.max(setRe.lastIndex, nameEnd);
      continue;
    }
    const name = input.slice(nameStart, nameEnd);
    if (!isSensitiveCredentialName(name)) {
      setRe.lastIndex = Math.max(setRe.lastIndex, valueStart);
      continue;
    }
    const span = credentialValueSpan(input, valueStart, null, false);
    matches.push({
      index: match.index,
      nameStart,
      nameEnd,
      name,
      valueStart,
      spanStart: span.start,
      spanEnd: span.end,
      valueKind: span.valueKind,
      delimiter: span.delimiter || null,
      open: span.open || '',
      close: span.close || '',
    });
    setRe.lastIndex = Math.max(setRe.lastIndex, span.end > span.start ? span.end : valueStart);
  }
  return matches;
}

/** 线性扫描敏感 XML 标签内容（支持跨行直到 </name>；未闭合按到文末保护）。 */
export function scanXmlCredentialTags(value) {
  const input = String(value ?? '');
  const length = input.length;
  const lower = input.toLowerCase();
  const matches = [];
  let index = 0;
  while (index < length) {
    const lt = input.indexOf('<', index);
    if (lt === -1) break;
    if (input[lt + 1] === '/') {
      index = lt + 2;
      continue;
    }
    let nameEnd = lt + 1;
    if (nameEnd >= length || !NAME_START_RE.test(input[nameEnd])) {
      index = lt + 1;
      continue;
    }
    nameEnd += 1;
    while (nameEnd < length && /[A-Za-z0-9_.-]/.test(input[nameEnd])) nameEnd += 1;
    if (input[nameEnd] !== '>') {
      index = lt + 1;
      continue;
    }
    const name = input.slice(lt + 1, nameEnd);
    const contentStart = nameEnd + 1;
    if (!isSensitiveCredentialName(name)) {
      index = contentStart;
      continue;
    }
    const closeToken = `</${name.toLowerCase()}>`;
    const closeAt = lower.indexOf(closeToken, contentStart);
    if (closeAt === -1) {
      matches.push({
        index: lt,
        tagStart: lt,
        name,
        contentStart,
        closeAt: length,
        closeEnd: length,
        unclosed: true,
        spanStart: contentStart,
        spanEnd: length,
      });
      break;
    }
    const closeEnd = closeAt + closeToken.length;
    matches.push({
      index: lt,
      tagStart: lt,
      name,
      contentStart,
      closeAt,
      closeEnd,
      unclosed: false,
      spanStart: contentStart,
      spanEnd: closeAt,
    });
    index = closeEnd;
  }
  return matches;
}
