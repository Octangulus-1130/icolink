/**
 * PEM 私钥块的有界 fail-closed 扫描与流式状态机。
 *
 * 策略：识别任何合法/变形的私钥 BEGIN（标签以 PRIVATE KEY / PRIVATE KEY BLOCK
 * 结尾，或超长/异常标签 fail-closed），从 BEGIN 起持续隐藏，只有遇到同名的
 * 合法 END 才恢复普通文本；未闭合、失配、畸形 END、伪 BEGIN/END 全部继续
 * 隐藏到 EOF/flush。不使用安全词/标点启发式释放正文。
 */

import { createHash } from 'node:crypto';

export const PEM_PLACEHOLDER = '[已隐藏:私钥]';
/** 流式等待完整 BEGIN 标签的有界窗口；超过后仍 fail-closed 继续隐藏并哈希标签。 */
export const PEM_LABEL_MAX = 4096;
const HASH_CHUNK = 4096;

const PRIVATE_KEY_SUFFIX_RE = /PRIVATE\s+KEY(?:[ \t]+BLOCK)?(?![A-Za-z0-9_])/iy;
const END_PREFIX_RE = /(?<!-)(?:-----END |---- END )/gi;
const END_SPACE_TOKEN = ' ----';

class LabelHasher {
  constructor() {
    this.hash = createHash('sha256');
    this.started = false;
    this.pendingSpace = false;
    this.buffer = '';
  }

  #appendChar(ch) {
    this.buffer += ch;
    if (this.buffer.length >= HASH_CHUNK) {
      this.hash.update(this.buffer);
      this.buffer = '';
    }
  }

  pushChar(ch) {
    if (/\s/.test(ch)) {
      if (this.started) this.pendingSpace = true;
      return;
    }
    if (this.pendingSpace) {
      this.pendingSpace = false;
      this.#appendChar(' ');
    }
    this.started = true;
    const code = ch.charCodeAt(0);
    this.#appendChar(code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : ch.toLowerCase());
  }

  pushText(text) {
    for (let index = 0; index < text.length; index += 1) this.pushChar(text[index]);
  }

  pushRange(input, start, end) {
    for (let index = start; index < end; index += 1) this.pushChar(input[index]);
  }

  digest() {
    if (this.buffer) {
      this.hash.update(this.buffer);
      this.buffer = '';
    }
    return this.hash.digest('hex');
  }
}

function hashRange(input, start, end) {
  const hasher = new LabelHasher();
  hasher.pushRange(input, start, end);
  return hasher.digest();
}

function isWordCode(code) {
  return (
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  );
}

function matchPrivateKeySuffix(input, index) {
  const code = input.charCodeAt(index) | 32;
  if (code !== 112) return -1;
  PRIVATE_KEY_SUFFIX_RE.lastIndex = index;
  const match = PRIVATE_KEY_SUFFIX_RE.exec(input);
  return match ? index + match[0].length : -1;
}

function walkBeginStart(input, keywordIndex) {
  let start = keywordIndex;
  while (start > 0 && (input[start - 1] === ' ' || input[start - 1] === '\t')) start -= 1;
  if (start > 0 && input[start - 1] === '-') {
    while (start > 0 && input[start - 1] === '-') start -= 1;
    return start;
  }
  return keywordIndex;
}

/** 异常/超长标签从 afterKeyword 起到行尾或连续横线前结束（与流式累加器同口径）。 */
function findAbnormalLabelEnd(input, start, limit) {
  let index = start;
  let dashRun = 0;
  while (index < limit) {
    const ch = input[index];
    if (ch === '\n' || ch === '\r') return { labelEnd: index, terminated: true };
    if (ch === '-') {
      dashRun += 1;
      if (dashRun >= 2) return { labelEnd: index - 1, terminated: true };
      index += 1;
      continue;
    }
    dashRun = 0;
    index += 1;
  }
  return { labelEnd: limit, terminated: false };
}

function parseAbnormalBegin(input, keywordIndex, startIndex, afterKeyword) {
  const endInfo = findAbnormalLabelEnd(input, afterKeyword, input.length);
  return {
    start: startIndex,
    end: endInfo.labelEnd,
    keywordIndex,
    labelHash: hashRange(input, afterKeyword, endInfo.labelEnd),
  };
}

function resolveSuffixEnd(buffer, suffixStart, suffixEnd) {
  if (suffixEnd >= buffer.length) return null;
  const matched = buffer.slice(suffixStart, suffixEnd).toLowerCase();
  if (/private\s+key[ \t]+block$/.test(matched)) return suffixEnd;
  let index = suffixEnd;
  while (index < buffer.length && (buffer[index] === ' ' || buffer[index] === '\t')) index += 1;
  if (index >= buffer.length) return null;
  const slice = buffer.slice(index, index + 5).toLowerCase();
  if ('block'.startsWith(slice)) {
    if (slice.length < 5 || index + 5 >= buffer.length) return null;
    if (isWordCode(buffer.charCodeAt(index + 5))) return suffixEnd;
  }
  return suffixEnd;
}

function parseBeginMarkerAt(input, keywordIndex, startIndex) {
  const hasLeadingDash = startIndex < keywordIndex;
  const afterKeyword = keywordIndex + 5;
  let index = afterKeyword;
  let dashRun = 0;
  let lineBreaks = 0;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\n' || ch === '\r') {
      if (!hasLeadingDash || lineBreaks >= 1) return null;
      lineBreaks += 1;
      index += ch === '\r' && input[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === '-') {
      dashRun += 1;
      if (dashRun >= 2) {
        if (!hasLeadingDash) return null;
        return null;
      }
    } else {
      dashRun = 0;
    }
    const suffixEnd = matchPrivateKeySuffix(input, index);
    if (suffixEnd !== -1) {
      const end = resolveSuffixEnd(input, index, suffixEnd) ?? suffixEnd;
      return {
        start: startIndex,
        end,
        keywordIndex,
        labelHash: hashRange(input, afterKeyword, end),
      };
    }
    if (index - afterKeyword >= PEM_LABEL_MAX) {
      if (!hasLeadingDash || lineBreaks > 0) return null;
      return parseAbnormalBegin(input, keywordIndex, startIndex, afterKeyword);
    }
    index += 1;
  }
  if (input.length - afterKeyword > PEM_LABEL_MAX) {
    if (!hasLeadingDash || lineBreaks > 0) return null;
    return parseAbnormalBegin(input, keywordIndex, startIndex, afterKeyword);
  }
  return null;
}

function parsePemEndAt(input, keywordIndex) {
  const len = input.length;
  const afterKeyword = keywordIndex + 3;
  if (keywordIndex < 5 || afterKeyword >= len || input[afterKeyword] !== ' ') return null;
  if (keywordIndex > 5 && input[keywordIndex - 6] === '-') return null;
  const before = input.slice(keywordIndex - 5, keywordIndex);
  const style = before === '-----' ? 5 : before === '---- ' ? 4 : 0;
  if (!style) return null;
  const labelStart = afterKeyword + 1;
  if (labelStart >= len) return null;
  const first = input[labelStart];
  if (first === ' ' || first === '\t' || first === '\r' || first === '\n' || first === '-') {
    return null;
  }
  return style === 5
    ? parseStyle5End(input, keywordIndex, labelStart)
    : parseStyle4End(input, keywordIndex, labelStart);
}

function parseStyle5End(input, keywordIndex, labelStart) {
  const len = input.length;
  let index = labelStart;
  while (index < len) {
    const ch = input[index];
    if (ch === '\n' || ch === '\r' || ch === '\t') return null;
    if (ch === '-') {
      let run = 0;
      while (index + run < len && input[index + run] === '-') run += 1;
      if (run >= 5) {
        if (run !== 5) return null;
        const end = index + 5;
        if (end < len && input[end] === '-') return null;
        if (index === labelStart || input[index - 1] === ' ') return null;
        return { end, labelStart, labelEnd: index };
      }
      index += run;
      continue;
    }
    if (ch === ' ' && input[index - 1] === ' ') return null;
    index += 1;
  }
  return null;
}

function parseStyle4End(input, keywordIndex, labelStart) {
  const len = input.length;
  let index = labelStart;
  while (index < len) {
    const ch = input[index];
    if (ch === '\n' || ch === '\r' || ch === '\t') return null;
    if (ch === ' ') {
      if (input[index - 1] === ' ') return null;
      if (input.startsWith(END_SPACE_TOKEN, index)) {
        const end = index + END_SPACE_TOKEN.length;
        if (end < len && input[end] === '-') return null;
        return { end, labelStart, labelEnd: index };
      }
    }
    index += 1;
  }
  return null;
}

function endLabelHash(input, endMarker) {
  return hashRange(input, endMarker.labelStart, endMarker.labelEnd);
}

function findMatchingPemEnd(input, from, expectedHash) {
  const endRe = /\bEND\b/gi;
  endRe.lastIndex = from;
  let match;
  while ((match = endRe.exec(input))) {
    const endMarker = parsePemEndAt(input, match.index);
    if (endMarker && endLabelHash(input, endMarker) === expectedHash) return endMarker;
  }
  return null;
}

/** 整个 PEM 私钥块 fail-closed 脱敏，只有同名合法 END 后恢复普通文本。 */
export function redactPemBlocks(value) {
  const input = String(value ?? '');
  const beginRe = /BEGIN\b/gi;
  let out = '';
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < input.length) {
    beginRe.lastIndex = searchFrom;
    let marker = null;
    let match;
    while ((match = beginRe.exec(input))) {
      const start = Math.max(cursor, walkBeginStart(input, match.index));
      marker = parseBeginMarkerAt(input, match.index, start);
      if (marker) break;
      beginRe.lastIndex = match.index + 5;
    }
    if (!marker) break;
    out += input.slice(cursor, marker.start) + `${PEM_PLACEHOLDER}\n`;
    const endMarker = findMatchingPemEnd(input, marker.end, marker.labelHash);
    if (!endMarker) {
      cursor = input.length;
      break;
    }
    cursor = endMarker.end;
    searchFrom = cursor;
  }
  return out + input.slice(cursor);
}

/**
 * 流式溢出标签累加器：超长/异常 BEGIN 标签按同一规范化规则增量哈希，
 * 直到换行或连续横线（标签终止符）才结束，内存有界。
 */
export class PemLabelAccumulator {
  constructor() {
    this.hasher = new LabelHasher();
    this.pendingDash = false;
    this.ended = false;
  }

  #pushChar(ch) {
    this.hasher.pushChar(ch);
  }

  feed(text) {
    let index = 0;
    const input = String(text ?? '');
    if (this.ended) return input;
    while (index < input.length) {
      const ch = input[index];
      if (this.pendingDash) {
        if (ch === '-') {
          this.pendingDash = false;
          this.ended = true;
          return `-${input.slice(index)}`;
        }
        this.pendingDash = false;
        this.#pushChar('-');
      }
      if (ch === '-') {
        this.pendingDash = true;
        index += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        this.ended = true;
        return input.slice(index);
      }
      this.#pushChar(ch);
      index += 1;
    }
    return null;
  }

  finish() {
    if (this.pendingDash) {
      this.pendingDash = false;
      this.#pushChar('-');
    }
    this.ended = true;
    return this.hasher.digest();
  }
}

function scanBeginCandidateAt(buffer, match, start) {
  const hasLeadingDash = start < match.index;
  const afterKeyword = match.index + 5;
  let index = afterKeyword;
  let dashRun = 0;
  let lineBreaks = 0;
  while (index < buffer.length) {
    const ch = buffer[index];
    if (ch === '\n' || ch === '\r') {
      if (!hasLeadingDash || lineBreaks >= 1) return { status: 'none' };
      lineBreaks += 1;
      index += ch === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === '-') {
      dashRun += 1;
      if (dashRun >= 2) return { status: 'none' };
    } else {
      dashRun = 0;
    }
    const suffixEnd = matchPrivateKeySuffix(buffer, index);
    if (suffixEnd !== -1) {
      const stableEnd = resolveSuffixEnd(buffer, index, suffixEnd);
      if (stableEnd === null) return { status: 'pending', index: start };
      return {
        status: 'ready',
        index: start,
        end: stableEnd,
        labelHash: hashRange(buffer, afterKeyword, stableEnd),
      };
    }
    if (index - afterKeyword >= PEM_LABEL_MAX) {
      if (!hasLeadingDash || lineBreaks > 0) return { status: 'none' };
      return overflowCandidate(buffer, start, afterKeyword);
    }
    index += 1;
  }
  if (!hasLeadingDash) return { status: 'none' };
  if (buffer.length - afterKeyword > PEM_LABEL_MAX) {
    return lineBreaks > 0 ? { status: 'none' } : overflowCandidate(buffer, start, afterKeyword);
  }
  return { status: 'pending', index: start };
}

/** 在缓冲区内找最早的 BEGIN 候选：ready / pending / overflow-open / none。 */
export function findPemBeginCandidate(buffer) {
  const lineBreak = findFirstLineBreak(buffer);
  const limit = lineBreak === -1 ? buffer.length : lineBreak;
  const beginRe = /BEGIN\b/gi;
  let match;
  while ((match = beginRe.exec(buffer)) && match.index < limit) {
    const start = walkBeginStart(buffer, match.index);
    const result = scanBeginCandidateAt(buffer, match, start);
    if (result.status !== 'none') return result;
    beginRe.lastIndex = match.index + 5;
  }
  return { status: 'none' };
}

function overflowCandidate(buffer, start, afterKeyword) {
  const endInfo = findAbnormalLabelEnd(buffer, afterKeyword, buffer.length);
  if (endInfo.terminated) {
    return {
      status: 'ready',
      index: start,
      end: endInfo.labelEnd,
      labelHash: hashRange(buffer, afterKeyword, endInfo.labelEnd),
    };
  }
  return { status: 'overflow-open', index: start, labelText: buffer.slice(afterKeyword) };
}

function findFirstLineBreak(input) {
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] === '\n' || input[index] === '\r') return index;
  }
  return -1;
}

/** 流式隐藏态里的合法 END 扫描器：严格匹配格式与同名标签，内存有界。 */
export class PemEndScanner {
  constructor(expectedHash) {
    this.expectedHash = expectedHash;
    this.state = 'search';
    this.searchTail = '';
    this.tailBefore = '';
    this.style = 0;
    this.hasher = null;
    this.labelLen = 0;
    this.lastLabelChar = '';
    this.dashRun = 0;
    this.pendingClose = '';
    this.replayStyle = 0;
    this.replayHave = '';
    this.probeHave = '';
  }

  #toSearch(prevDash = false) {
    this.state = 'search';
    this.hasher = null;
    this.labelLen = 0;
    this.lastLabelChar = '';
    this.dashRun = 0;
    this.pendingClose = '';
    this.replayStyle = 0;
    this.replayHave = '';
    this.probeHave = '';
    this.searchTail = '';
    this.tailBefore = prevDash ? '-' : '';
  }

  #startLabel(style) {
    this.style = style;
    this.hasher = new LabelHasher();
    this.labelLen = 0;
    this.lastLabelChar = '';
    this.dashRun = 0;
    this.pendingClose = '';
    this.replayStyle = 0;
    this.replayHave = '';
    this.probeHave = '';
    this.searchTail = '';
    this.tailBefore = '';
    this.state = 'label';
  }

  #startReplay(style) {
    this.#toSearch(false);
    this.state = 'replay';
    this.replayStyle = style;
    this.replayHave = '';
  }

  #startSkip() {
    this.#toSearch(false);
    this.state = 'skip';
  }

  #consumeReplay(work) {
    const need = this.replayStyle === 5 ? 'end ' : ' end ';
    let index = 0;
    while (index < work.length && this.replayHave.length < need.length) {
      const expected = need[this.replayHave.length];
      if (work[index].toLowerCase() !== expected) {
        const leftover = this.replayHave + work.slice(index);
        this.#toSearch(true);
        return { cancel: leftover };
      }
      this.replayHave += work[index];
      index += 1;
    }
    if (this.replayHave.length === need.length) {
      const style = this.replayStyle;
      this.#startLabel(style);
      return { matched: work.slice(index) };
    }
    return { wait: true };
  }

  #consumeSkip(work) {
    let index = 0;
    while (index < work.length && work[index] === '-') index += 1;
    if (index >= work.length) return { wait: true };
    this.#toSearch(false);
    return { remainder: work.slice(index) };
  }

  #pushLabelChar(ch) {
    this.hasher.pushChar(ch);
    this.lastLabelChar = ch;
    this.labelLen += 1;
  }

  #consumeSearch(work) {
    const data = this.searchTail + work;
    const previous = this.tailBefore;
    END_PREFIX_RE.lastIndex = 0;
    let match;
    while ((match = END_PREFIX_RE.exec(data))) {
      if (match.index === 0 && previous === '-') {
        END_PREFIX_RE.lastIndex = 1;
        continue;
      }
      const text = match[0].toLowerCase();
      const style = text.startsWith('-----end ') ? 5 : 4;
      this.#startLabel(style);
      return { remainder: data.slice(match.index + match[0].length), style };
    }
    const keep = 8;
    if (data.length > keep) {
      this.searchTail = data.slice(data.length - keep);
      this.tailBefore = data[data.length - keep - 1] || '';
    } else {
      this.searchTail = data;
    }
    return null;
  }

  #badLabelLead(ch) {
    return ch === '-' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
  }

  #consumeStyle5Label(work) {
    for (let i = 0; i < work.length; i += 1) {
      const ch = work[i];
      if (this.labelLen === 0 && this.dashRun === 0 && this.#badLabelLead(ch)) {
        this.#toSearch(false);
        return { remainder: ch === '-' ? work.slice(i) : work.slice(i + 1) };
      }
      if (ch === '-') {
        this.dashRun += 1;
        if (this.dashRun === 5) {
          this.state = 'expect5';
          return { remainder: work.slice(i + 1) };
        }
        continue;
      }
      if (this.dashRun === 4 && ch === ' ') {
        this.dashRun = 0;
        this.probeHave = '';
        this.state = 'probe4';
        return { remainder: work.slice(i + 1) };
      }
      if (this.dashRun) {
        while (this.dashRun > 0) {
          this.#pushLabelChar('-');
          this.dashRun -= 1;
        }
      }
      if (ch === '\n' || ch === '\r' || ch === '\t') {
        this.#toSearch(false);
        return { remainder: work.slice(i + 1) };
      }
      if (ch === ' ') {
        if (this.labelLen === 0 || this.lastLabelChar === ' ') {
          this.#toSearch(false);
          return { remainder: work.slice(i + 1) };
        }
        this.#pushLabelChar(' ');
        continue;
      }
      this.#pushLabelChar(ch);
    }
    return { remainder: '' };
  }

  #flushPendingClose() {
    for (let i = 0; i < this.pendingClose.length; i += 1) this.#pushLabelChar(this.pendingClose[i]);
    this.pendingClose = '';
  }

  #consumeStyle4Label(work) {
    for (let i = 0; i < work.length; i += 1) {
      const ch = work[i];
      if (this.labelLen === 0 && this.pendingClose === '' && this.#badLabelLead(ch)) {
        this.#toSearch(false);
        return { remainder: ch === '-' ? work.slice(i) : work.slice(i + 1) };
      }
      if (this.pendingClose) {
        const want = END_SPACE_TOKEN[this.pendingClose.length];
        if (ch === want) {
          this.pendingClose += ch;
          if (this.pendingClose.length === END_SPACE_TOKEN.length) {
            this.pendingClose = '';
            this.state = 'expect4';
            return { remainder: work.slice(i + 1) };
          }
          continue;
        }
        this.#flushPendingClose();
      }
      if (ch === '\n' || ch === '\r' || ch === '\t') {
        this.#toSearch(false);
        return { remainder: work.slice(i + 1) };
      }
      if (ch === ' ') {
        if (this.labelLen === 0 || this.lastLabelChar === ' ') {
          this.#toSearch(false);
          return { remainder: work.slice(i + 1) };
        }
        this.pendingClose = ' ';
        continue;
      }
      this.#pushLabelChar(ch);
    }
    return { remainder: '' };
  }

  #consumeLabel(work) {
    const result = this.style === 5 ? this.#consumeStyle5Label(work) : this.#consumeStyle4Label(work);
    return result || { remainder: '' };
  }

  #consumeProbe4(work) {
    let index = 0;
    while (index < work.length && this.probeHave.length < 4) {
      const expected = 'end '[this.probeHave.length];
      const ch = work[index];
      if (ch.toLowerCase() !== expected) {
        const had = this.probeHave;
        this.probeHave = '';
        this.state = 'label';
        this.dashRun = 0;
        for (let k = 0; k < 4; k += 1) this.#pushLabelChar('-');
        this.#pushLabelChar(' ');
        for (let k = 0; k < had.length; k += 1) this.#pushLabelChar(had[k]);
        return { remainder: work.slice(index) };
      }
      this.probeHave += ch;
      index += 1;
    }
    if (this.probeHave.length === 4) {
      this.probeHave = '';
      this.#startLabel(4);
      return { remainder: work.slice(index) };
    }
    return { wait: true };
  }

  #consumeExpect5(work) {
    const ch = work[0];
    if (ch === '-') {
      this.#startSkip();
      return { remainder: work.slice(1) };
    }
    if (this.labelLen > 0 && this.lastLabelChar !== ' ' && this.hasher.digest() === this.expectedHash) {
      this.#toSearch(false);
      return { matched: work };
    }
    this.#startReplay(5);
    return { remainder: work };
  }

  #consumeExpect4(work) {
    const ch = work[0];
    if (ch === '-') {
      this.#startReplay(5);
      return { remainder: work.slice(1) };
    }
    if (this.labelLen > 0 && this.lastLabelChar !== ' ' && this.hasher.digest() === this.expectedHash) {
      this.#toSearch(false);
      return { matched: work };
    }
    this.#startReplay(4);
    return { remainder: work };
  }

  feed(text) {
    let work = String(text ?? '');
    for (;;) {
      if (!work) return null;
      if (this.state === 'search') {
        const found = this.#consumeSearch(work);
        if (!found) return null;
        work = found.remainder;
        continue;
      }
      if (this.state === 'label') {
        const result = this.#consumeLabel(work);
        work = result.remainder;
        if (!work) return null;
        continue;
      }
      if (this.state === 'probe4') {
        const result = this.#consumeProbe4(work);
        if (result.wait) return null;
        work = result.remainder;
        if (!work) return null;
        continue;
      }
      if (this.state === 'expect5') {
        const result = this.#consumeExpect5(work);
        if (result.matched !== undefined) return result.matched;
        work = result.remainder;
        if (!work) return null;
        continue;
      }
      if (this.state === 'expect4') {
        const result = this.#consumeExpect4(work);
        if (result.matched !== undefined) return result.matched;
        work = result.remainder;
        if (!work) return null;
        continue;
      }
      if (this.state === 'skip') {
        const result = this.#consumeSkip(work);
        if (result.wait) return null;
        work = result.remainder;
        if (!work) return null;
        continue;
      }
      const result = this.#consumeReplay(work);
      if (result.wait) return null;
      if (result.cancel !== undefined) {
        work = result.cancel;
        continue;
      }
      work = result.matched;
      if (!work) return null;
    }
  }
}
