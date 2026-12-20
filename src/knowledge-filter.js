/* icolink · 纯文本 / 结构化输出的 knowledge 提交块展示过滤
 *
 * Agent 按提示词约定会在回答末尾附一个 ```knowledge 代码块提交结构化知识，
 * 这是给编排层看的元数据，不是给用户的回答。这里按行把它从展示流里去掉：
 * 会话记录、黑板、SSE、复制与下载读到的都是同一份正文；知识空间仍从
 * runner 单独保留的原文快照里收集条目，不受这里影响。
 *
 * 规则与 src/orchestrator/prompts.js 的 scanLines 一致：只认行首围栏；
 * 普通代码围栏里的 ```knowledge 示例保留（那只是示例）；未闭合的 knowledge
 * 围栏丢到 EOF；单行写完的开闭围栏只跳过该行。普通正文照常流式放行，
 * 不攒行，失配 / 超长候选行有硬上限。
 */

const MAX_HOLD = 64 * 1024;

function fenceOf(line) {
  // 与服务端流式缓冲 / 前端渲染一致：超过 64KB 的行不当作围栏开 / 闭（fail-closed）。
  if (line.length > MAX_HOLD) return null;
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return { marker: match[1][0], length: match[1].length, info: match[2].trim() };
}

function stripCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isClosingFence(info, fence) {
  return Boolean(info) && info.info === '' && info.marker === fence.marker && info.length >= fence.length;
}

class KnowledgeFilter {
  #mode = 'stream'; // stream | hold | inFence
  #buf = '';
  #atLineStart = true;
  #fence = null;
  #otherFence = null;
  #skipLongLine = false;
  #pendingCR = false;

  #handleCandidate(line, out, hasNewline) {
    const info = fenceOf(stripCr(line));
    if (!this.#otherFence && info && /^knowledge\b/i.test(info.info)) {
      // 单行写完的开闭围栏只跳过这一行，不能吞掉后续正文。
      if (info.info.includes(info.marker.repeat(info.length))) {
        this.#buf = '';
        this.#mode = 'stream';
        this.#atLineStart = hasNewline;
        return;
      }
      this.#fence = { marker: info.marker, length: info.length };
      this.#mode = 'inFence';
      this.#buf = '';
      this.#skipLongLine = false;
      return;
    }
    if (this.#otherFence) {
      if (isClosingFence(info, this.#otherFence)) this.#otherFence = null;
    } else if (info) {
      this.#otherFence = { marker: info.marker, length: info.length };
    }
    out.push(line + (hasNewline ? '\n' : ''));
    this.#mode = 'stream';
    this.#atLineStart = hasNewline;
  }

  #pushInFence(rest) {
    const nl = rest.indexOf('\n');
    if (nl === -1) {
      if (!this.#skipLongLine) {
        this.#buf += rest;
        if (this.#buf.length > MAX_HOLD) {
          this.#buf = '';
          this.#skipLongLine = true;
        }
      }
      return '';
    }
    const skipped = this.#skipLongLine;
    const line = skipped ? '' : this.#buf + rest.slice(0, nl);
    this.#buf = '';
    this.#skipLongLine = false;
    // 超过 MAX_HOLD 的行不再参与闭合围栏判定：否则同一段文本会因分片位置
    // 不同而得到「提前结束 / 丢到 EOF」两种结果。这类病理行按 fail-closed 处理。
    if (!skipped && line.length <= MAX_HOLD && isClosingFence(fenceOf(stripCr(line)), this.#fence)) {
      this.#mode = 'stream';
      this.#fence = null;
      this.#atLineStart = true;
    }
    return rest.slice(nl + 1);
  }

  #pushHold(rest, out) {
    const nl = rest.indexOf('\n');
    if (nl === -1) {
      this.#buf += rest;
      if (this.#buf.length >= MAX_HOLD) {
        out.push(this.#buf);
        this.#buf = '';
        this.#mode = 'stream';
        this.#atLineStart = false;
      }
      return '';
    }
    const line = this.#buf + rest.slice(0, nl);
    this.#buf = '';
    this.#handleCandidate(line, out, true);
    return rest.slice(nl + 1);
  }

  /** 普通行逐块放行；行首可能是围栏时先攒到行尾再判定。 */
  #pushStream(rest, out) {
    if (!this.#atLineStart) {
      const nl = rest.indexOf('\n');
      if (nl === -1) {
        out.push(rest);
        return '';
      }
      out.push(rest.slice(0, nl + 1));
      this.#atLineStart = true;
      return rest.slice(nl + 1);
    }
    let index = 0;
    while (index < rest.length && /\s/.test(rest[index]) && rest[index] !== '\n' && rest[index] !== '\r') {
      index += 1;
    }
    if (index === rest.length) {
      this.#buf = rest;
      this.#mode = 'hold';
      return '';
    }
    const ch = rest[index];
    if (ch === '`' || ch === '~') {
      const nl = rest.indexOf('\n', index);
      if (nl === -1) {
        this.#buf = rest;
        this.#mode = 'hold';
        return '';
      }
      this.#handleCandidate(rest.slice(0, nl), out, true);
      return rest.slice(nl + 1);
    }
    const nl = rest.indexOf('\n');
    if (nl === -1) {
      out.push(rest);
      this.#atLineStart = false;
      return '';
    }
    out.push(rest.slice(0, nl + 1));
    this.#atLineStart = true;
    return rest.slice(nl + 1);
  }

  push(chunk) {
    let rest = String(chunk ?? '');
    if (!rest) return '';
    // 孤立 CR 也按换行处理；跨分片的 CRLF 原样保留（末尾 CR 暂存到下一片判定）。
    if (this.#pendingCR) {
      this.#pendingCR = false;
      rest = (rest.startsWith('\n') ? '\r' : '\n') + rest;
    }
    if (rest.endsWith('\r')) {
      this.#pendingCR = true;
      rest = rest.slice(0, -1);
    }
    if (!rest) return '';
    rest = rest.replace(/\r(?!\n)/g, '\n');
    const out = [];
    while (rest) {
      if (this.#mode === 'inFence') rest = this.#pushInFence(rest);
      else if (this.#mode === 'hold') rest = this.#pushHold(rest, out);
      else rest = this.#pushStream(rest, out);
    }
    return out.join('');
  }

  flush() {
    const out = [];
    if (this.#pendingCR) {
      this.#pendingCR = false;
      const tail = this.push('\n');
      if (tail) out.push(tail);
    }
    if (this.#mode === 'hold' && this.#buf) this.#handleCandidate(this.#buf, out, false);
    // inFence 且未闭合：按 knowledge 块丢到 EOF；普通围栏未闭合也直接丢弃缓冲。
    this.#buf = '';
    this.#mode = 'stream';
    this.#fence = null;
    this.#otherFence = null;
    this.#atLineStart = true;
    this.#skipLongLine = false;
    return out.join('');
  }
}

/** 创建 knowledge 展示过滤器；每次 Harness 调用每个输出流各用一个实例。 */
export function createKnowledgeFilter() {
  return new KnowledgeFilter();
}

/** 一次性去掉整段文本里的 knowledge 提交块（兜底 / 旧记录展示用）。 */
export function stripKnowledgeBlocks(text) {
  const value = String(text ?? '').replace(/\r(?!\n)/g, '\n');
  // 线性预筛：没有 knowledge 字样就不用切分整段输出（不能用跨行回溯正则预筛）。
  if (!/knowledge/i.test(value)) return value;
  const filter = new KnowledgeFilter();
  return filter.push(value) + filter.flush();
}
