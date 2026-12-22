/**
 * 文本脱敏共享助手：驼峰/数字分段、转义引号奇偶扫描与 URL query 脱敏。
 * 独立成模块以控制 util.js 体积；不反向依赖 util.js。
 */

function splitNameParts(value) {
  return String(value ?? '')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function nameParts(raw) {
  const text = String(raw ?? '');
  const parts = splitNameParts(text);
  const lower = text.toLowerCase();
  return lower === text ? parts : [...parts, ...splitNameParts(lower)];
}

export function partSensitive(part, set) {
  if (set.has(part)) return true;
  const base = String(part).replace(/\d+$/, '');
  return base !== part && base.length > 0 && set.has(base);
}

export function countBackslashesBefore(input, index) {
  let count = 0;
  for (let at = index - 1; at >= 0 && input[at] === '\\'; at -= 1) count += 1;
  return count;
}

export function isClosingQuoteRun(count, openingBackslashes) {
  if (count < openingBackslashes) return false;
  const base = openingBackslashes + 1;
  if ((base & (base - 1)) === 0) return (count - openingBackslashes) % (base * 2) === 0;
  return count === openingBackslashes;
}

export function quoteDelimiterAt(input, start) {
  let index = start;
  while (input[index] === '\\') index += 1;
  const quote = input[index];
  if (quote !== '"' && quote !== "'") return null;
  const backslashes = index - start;
  return { quote, backslashes, prefix: backslashes + 1 };
}

export function findClosingQuoteIndex(input, start, delimiter) {
  for (let index = start; index < input.length; index += 1) {
    if (input[index] !== delimiter.quote) continue;
    const count = countBackslashesBefore(input, index);
    if (isClosingQuoteRun(count, delimiter.backslashes)) return index;
  }
  return -1;
}

const URL_REDACTED_CREDENTIAL = '[已隐藏:凭据]';
const URL_CREDENTIAL_WORDS = new Set([
  'token',
  'key',
  'apikey',
  'secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'passcode',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'jwt',
  'session',
  'sessionid',
  'sig',
  'signature',
  'bearer',
]);
const URL_CREDENTIAL_COMPACT = new Set([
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
const URL_QUERY_NAME_BREAK_RE = /[&#;?\s"'<>]/;

const URL_DECODE_MAX_ROUNDS = 16;

function decodeUrlComponent(raw) {
  let current = String(raw).replace(/\+/g, ' ');
  for (let round = 0; round < URL_DECODE_MAX_ROUNDS; round += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) return { text: current, overflow: false };
      current = next;
    } catch {
      return { text: current, overflow: String(raw).includes('%') };
    }
  }
  try {
    if (decodeURIComponent(current) !== current) return { text: current, overflow: true };
  } catch {
    return { text: current, overflow: true };
  }
  return { text: current, overflow: false };
}

/** URL query 参数名精确/规范化匹配（大小写/连字符/下划线/驼峰/尾部数字）：keyword/author 等不误伤。 */
export function isSensitiveUrlQueryName(raw) {
  const decodedInfo = decodeUrlComponent(
    String(raw ?? '')
      .trim()
      .replace(/^["']|["']$/g, ''),
  );
  if (decodedInfo.overflow) return true;
  const decoded = decodedInfo.text;
  if (!decoded) return false;
  const compact = decoded.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (partSensitive(compact, URL_CREDENTIAL_COMPACT) || partSensitive(compact, URL_CREDENTIAL_WORDS)) {
    return true;
  }
  return nameParts(decoded).some((part) => part && partSensitive(part, URL_CREDENTIAL_WORDS));
}

function urlValueEnd(input, start) {
  const delimiter = quoteDelimiterAt(input, start);
  if (delimiter) {
    const contentStart = start + delimiter.prefix;
    const quoteIndex = findClosingQuoteIndex(input, contentStart, delimiter);
    if (quoteIndex !== -1) return quoteIndex + 1;
    let index = contentStart;
    while (index < input.length) {
      const ch = input[index];
      if (ch === '\r' || ch === '\n' || ch === '&' || ch === '#') break;
      index += 1;
    }
    return index;
  }
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '"' || ch === "'") {
      if (countBackslashesBefore(input, index) % 2 === 1) {
        index += 1;
        continue;
      }
      break;
    }
    if (/[\s`<>&#)]/.test(ch)) break;
    index += 1;
  }
  return index;
}

function encodedEqualsLength(input, index) {
  if (input[index] !== '%') return 0;
  let at = index + 1;
  while (input[at] === '2' && input[at + 1] === '5') at += 2;
  if (input[at] === '3' && (input[at + 1] === 'D' || input[at + 1] === 'd')) {
    return at + 2 - index;
  }
  return 0;
}

function findUrlQuerySeparator(input, start) {
  for (let at = start; at < input.length; at += 1) {
    if (input[at] === '=') return { nameEnd: at, valueStart: at + 1 };
    const encoded = encodedEqualsLength(input, at);
    if (encoded) return { nameEnd: at, valueStart: at + encoded };
    if (URL_QUERY_NAME_BREAK_RE.test(input[at])) return null;
  }
  return null;
}

/** URL 查询/片段里敏感参数（含引号/转义/编码值）跨度；供脱敏与流式切口共用。 */
export function urlQuerySensitiveSpans(value) {
  const input = String(value ?? '');
  const spans = [];
  for (let index = 0; index < input.length; index += 1) {
    const lead = input[index];
    if (lead !== '?' && lead !== '&' && lead !== '#' && lead !== ';') continue;
    const nameStart = index + 1;
    const sep = findUrlQuerySeparator(input, nameStart);
    if (!sep) continue;
    const rawName = input.slice(nameStart, sep.nameEnd);
    if (!rawName || !isSensitiveUrlQueryName(rawName)) continue;
    const valueStart = sep.valueStart;
    const valueEnd = urlValueEnd(input, valueStart);
    spans.push({ lead: index, nameStart, nameEnd: sep.nameEnd, start: valueStart, end: valueEnd });
    index = valueEnd - 1;
  }
  return spans;
}

/** URL 查询/片段里敏感参数（含引号/转义/编码值）整体脱敏，保留其余参数。 */
export function redactUrlQuerySecrets(value) {
  const input = String(value ?? '');
  const spans = urlQuerySensitiveSpans(input);
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += input.slice(cursor, span.start) + URL_REDACTED_CREDENTIAL;
    cursor = span.end;
  }
  return cursor ? out + input.slice(cursor) : input;
}
