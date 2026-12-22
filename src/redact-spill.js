/**
 * 流式 fail-closed spill 状态机与尾部敏感形态探测。
 * 纯函数模块；依赖 credential-scan.js / redact-text.js，不反向依赖 util.js。
 */

import {
  INLINE_WS_SOURCE,
  credentialValueSpan,
  isInlineSpace,
  spaceEndsCredentialValue,
} from './credential-scan.js';
import { isClosingQuoteRun } from './redact-text.js';

const TAIL_TOKEN_PATTERNS = [
  [/(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]*$/, 'Anthropic 密钥', 'token'],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]*$/, 'OpenAI 密钥', 'token'],
  [/(?<![A-Za-z0-9])rk_(?:live|test)_[A-Za-z0-9_-]*$/, 'Stripe 密钥', 'token'],
  [/(?<![A-Za-z0-9])gh[posur]_[A-Za-z0-9]*$/, 'GitHub 令牌', 'token'],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]*$/, 'GitHub 令牌', 'token'],
  [/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]*$/, '凭据', 'token'],
  [/(?<![A-Za-z0-9])npm_[A-Za-z0-9_]*$/, '凭据', 'token'],
  [/(?<![A-Za-z0-9])AKIA[0-9A-Z]*$/, 'AWS 访问键', 'token'],
  [/(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]*$/, 'Slack 令牌', 'token'],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]*$/, 'Google 密钥', 'token'],
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_.-]*$/, 'JWT', 'jwt'],
];

/** 缓冲区尾部尚未结束的 SECRET_RULES 形态 / 裸 scheme 值，用于 fail-closed spill。 */
export function pendingSecretContext(input) {
  const schemeRe = new RegExp(
    `\\b(Bearer|Basic|Token|Digest|Negotiate|ApiKey|Bot)(?:${INLINE_WS_SOURCE})+`,
    'gi',
  );
  let match;
  while ((match = schemeRe.exec(input))) {
    const scheme = match[1];
    const schemeStart = match.index;
    const whitespace = input.slice(schemeStart + scheme.length, schemeRe.lastIndex);
    const valueStart = schemeRe.lastIndex;
    if (valueStart >= input.length) continue;
    let span;
    if (/["'`{<([]/.test(input[valueStart])) {
      span = credentialValueSpan(input, valueStart, null, false);
    } else {
      let end = valueStart;
      while (
        end < input.length &&
        input[end] !== '\r' &&
        input[end] !== '\n' &&
        !isInlineSpace(input[end]) &&
        !/["'`<>[\]{}|),;&#]/.test(input[end])
      ) {
        end += 1;
      }
      span = { start: valueStart, end };
    }
    if (span.end < input.length) continue;
    const original = input.slice(span.start, span.end);
    const normalBearer =
      /^Bearer$/i.test(scheme) && /^[ \t]+$/.test(whitespace) && /^[A-Za-z0-9._~+/-]{16,}=*$/.test(original);
    if (normalBearer) {
      return { start: schemeStart, placeholder: 'Bearer 令牌', stop: 'scheme' };
    }
    return { start: span.start, placeholder: '凭据', stop: 'scheme' };
  }
  let best = null;
  for (const [re, name, stop] of TAIL_TOKEN_PATTERNS) {
    const found = re.exec(input);
    if (!found || found.index + found[0].length !== input.length) continue;
    if (!best || found.index < best.start) {
      best = { start: found.index, placeholder: name, stop };
    }
  }
  return best;
}

function feedQuoteSpill(spill, incoming) {
  let out = '';
  for (let index = 0; index < incoming.length; index += 1) {
    const ch = incoming[index];
    if (ch === '\r' || ch === '\n') out += ch;
    if (ch === spill.quote) {
      const count = spill.backslashesBefore;
      if (isClosingQuoteRun(count, spill.backslashes)) {
        spill.backslashesBefore = 0;
        return { spill: null, out, rest: incoming.slice(index) };
      }
      spill.backslashesBefore = 0;
      continue;
    }
    spill.backslashesBefore = ch === '\\' ? spill.backslashesBefore + 1 : 0;
  }
  return { spill, out, rest: null };
}

function newlinesIn(text, end = text.length) {
  let out = '';
  for (let index = 0; index < end; index += 1) {
    const ch = text[index];
    if (ch === '\r' || ch === '\n') out += ch;
  }
  return out;
}

function feedXmlSpill(spill, incoming) {
  const tail = spill.tail || '';
  const combined = tail + incoming;
  const pos = combined.toLowerCase().indexOf(spill.closeToken);
  if (pos !== -1) {
    const hiddenEndInIncoming = pos - tail.length;
    if (hiddenEndInIncoming >= 0) {
      return {
        spill: null,
        out: newlinesIn(incoming, hiddenEndInIncoming),
        rest: incoming.slice(hiddenEndInIncoming),
      };
    }
    return { spill: null, out: '', rest: combined.slice(pos) };
  }
  spill.tail = combined.slice(-(spill.closeToken.length - 1));
  return { spill, out: newlinesIn(incoming), rest: null };
}

function feedUrlQuerySpill(spill, incoming) {
  for (let index = 0; index < incoming.length; index += 1) {
    if (/[\s`<>&#)"']/.test(incoming[index])) {
      return { spill: null, out: '', rest: incoming.slice(index) };
    }
  }
  return { spill, out: '', rest: null };
}

function feedConnectionSpill(spill, incoming) {
  const at = incoming.indexOf('@');
  const newlineAt = incoming.search(/[\r\n]/);
  if (at !== -1 && (newlineAt === -1 || at < newlineAt)) {
    return { spill: null, out: '', rest: incoming.slice(at) };
  }
  if (newlineAt !== -1) {
    return { spill: null, out: '', rest: incoming.slice(newlineAt) };
  }
  return { spill, out: '', rest: null };
}

function feedSchemeToken(spill, incoming) {
  for (let index = 0; index < incoming.length; index += 1) {
    const ch = incoming[index];
    if (ch === '\r' || ch === '\n' || isInlineSpace(ch) || /["'`<>[\]{}|),;&#]/.test(ch)) {
      return { spill: null, out: '', rest: incoming.slice(index) };
    }
  }
  return { spill, out: '', rest: null };
}

function feedJwtToken(spill, incoming) {
  for (let index = 0; index < incoming.length; index += 1) {
    const ch = incoming[index];
    if (ch === '.') {
      if ((spill.dots || 0) >= 2) {
        return { spill: null, out: '', rest: incoming.slice(index) };
      }
      spill.dots = (spill.dots || 0) + 1;
      continue;
    }
    if (!/[A-Za-z0-9_-]/.test(ch)) {
      return { spill: null, out: '', rest: incoming.slice(index) };
    }
  }
  return { spill, out: '', rest: null };
}

function feedBasicToken(spill, incoming) {
  for (let index = 0; index < incoming.length; index += 1) {
    if (!/[A-Za-z0-9_-]/.test(incoming[index])) {
      return { spill: null, out: '', rest: incoming.slice(index) };
    }
  }
  return { spill, out: '', rest: null };
}

function feedTokenSpill(spill, incoming) {
  if (spill.stop === 'scheme') return feedSchemeToken(spill, incoming);
  if (spill.stop === 'jwt') return feedJwtToken(spill, incoming);
  return feedBasicToken(spill, incoming);
}

function unquotedStopAt(data, index) {
  const ch = data[index];
  if (ch === '\r' || ch === '\n' || /["'`<>[\]{}|)]/.test(ch)) return true;
  if (/[;,#&]/.test(ch)) {
    const next = data[index + 1];
    return next === undefined || next === '\r' || next === '\n' || isInlineSpace(next);
  }
  return false;
}

function feedUnquotedSpill(spill, incoming) {
  const data = `${spill.pending || ''}${incoming}`;
  for (let index = 0; index < data.length; index += 1) {
    const ch = data[index];
    if (unquotedStopAt(data, index)) {
      return { spill: null, out: '', rest: data.slice(index) };
    }
    if (isInlineSpace(ch)) {
      const decision = spaceEndsCredentialValue(data, index);
      if (decision === null) {
        spill.pending = data.slice(index);
        return { spill, out: '', rest: null };
      }
      if (decision) return { spill: null, out: '', rest: data.slice(index) };
    }
  }
  spill.pending = '';
  return { spill, out: '', rest: null };
}

/** 消费一块输入并更新 spill；rest=null 表示本块全部被抑制。 */
export function advanceSpill(spill, incoming) {
  if (spill.kind === 'quote') return feedQuoteSpill(spill, incoming);
  if (spill.kind === 'xml') return feedXmlSpill(spill, incoming);
  if (spill.kind === 'url-query') return feedUrlQuerySpill(spill, incoming);
  if (spill.kind === 'connection') return feedConnectionSpill(spill, incoming);
  if (spill.kind === 'token') return feedTokenSpill(spill, incoming);
  if (spill.kind === 'unquoted') return feedUnquotedSpill(spill, incoming);
  return { spill: null, out: '', rest: incoming };
}
