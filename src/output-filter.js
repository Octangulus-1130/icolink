/* icolink · 纯文本 Harness 输出的展示过滤
 *
 * 有些 CLI 会把启动横幅、会话参数和钩子状态一起打在输出里，例如 Codex 的
 *   Reading additional input from stdin...
 *   OpenAI Codex v0.167.0-alpha.3.2
 *   --------
 *   workdir: ...
 *   model: ...
 *   provider: ...
 *   approval: ...
 *   sandbox: ...
 *   --------
 *   user
 *   <提示词回显>
 *   hook: SessionStart
 *   codex
 *   <模型回答>
 * 这些是 Harness 的运行元数据，不是给用户的回答。这里按行把它们滤掉，
 * 让会话记录、黑板、SSE、复制与下载读到的都是同一份正文。
 *
 * 只用于 plain 输出；claude-json / dsh-json 的解析器本来就只投影正文。
 * stdout 与 stderr 各用一个实例：行缓冲和状态不能跨流共享，否则 stderr 的
 * 一行半截文本会拼进 stdout 的正文里，流归属也会错。
 *
 * 过滤是流式的：普通正文不攒行，来一块发一块；只对可能命中规则的行才等换行，
 * 且等待长度有硬上限（不会对超长行反复全量匹配）。
 */

const MAX_HOLD = 64 * 1024;
const MAX_META_LINES = 64;
const MAX_META_CHARS = 16 * 1024;

/** 明确属于启动参数的键：不收 name / version / format 这类正文常见词。 */
const META_KEYS = new Set([
  'workdir',
  'working directory',
  'cwd',
  'model',
  'main model',
  'weak model',
  'editor model',
  'provider',
  'provider name',
  'approval',
  'approval mode',
  'sandbox',
  'sandbox mode',
  'reasoning effort',
  'reasoning summaries',
  'session id',
  'sessionid',
  'permission mode',
  'base url',
  'baseurl',
  'endpoint',
  'shell',
  'git repo',
  'repo-map',
  'repo map',
  'edit format',
  'architect',
  'streaming',
]);

const META_PREFIXES = [...META_KEYS].map((key) => `${key}:`);

const NOISE_PREFIXES = [
  'reading additional input from stdin...',
  'openai codex v',
  'aider v',
  'claude code v',
  'gemini cli v',
  'qwen code v',
  'cursor agent v',
  'copilot cli v',
  'github copilot cli v',
  'hook:',
  'tokens used',
  'tokens:',
  'cost:',
];

const CODEX_BANNER = /^openai codex v[\w.-]+$/i;
const AIDER_BANNER = /^aider v\d+(?:\.\d+)*$/i;
const OTHER_BANNER =
  /^(?:Claude Code|Gemini CLI|Qwen Code|Cursor Agent|Copilot CLI|GitHub Copilot CLI)\s+v[\w.-]+$/i;
const READING_LINE = /^reading additional input from stdin\.\.\.$/i;
const AIDER_TOKENS = /^Tokens:\s+\S+\s+sent,\s+\S+\s+received\.?$/i;
const AIDER_COST = /^Cost:\s+\$\S+\s+message,\s+\$\S+\s+session\.?$/i;
// 启动参数块的分隔线：Codex 是 8 个连字符；恰好 3 个 `---` 是 YAML front
// matter / Markdown 分隔线，不能当分隔符，否则 front matter 会被整段吞掉。
const SEPARATOR = /^(?:-{4,}|={3,})$/;

/**
 * 线性 ANSI 清洗器：处理 CSI 颜色码（含 `:` 参数）、OSC 标题序列，并把裸 CR
 * 统一成换行。独立于正则逐字符扫描，任意分片下都是 O(n)，也不会因为半个
 * 转义序列把尾巴攒成无界字符串。
 *
 * 所有转义状态都有长度上限，遇到换行 / 控制字符 / 非参数字节时中止并把当前
 * 字符交回普通文本处理：畸形或未终止的 `ESC[` / `ESC]` 不能吞掉同流后面的
 * 正文与诊断。
 */
class AnsiStripper {
  static MAX_SEQ = 1024;

  #state = 'normal';
  #seqLen = 0;
  #pendingLF = false;

  push(chunk) {
    const text = String(chunk ?? '');
    const pieces = [];
    let index = 0;
    if (this.#pendingLF) {
      this.#pendingLF = false;
      if (text[0] === '\n') index = 1;
    }
    for (; index < text.length; index += 1) {
      const ch = text[index];
      if (this.#state !== 'normal') {
        if (this.#step(ch)) continue;
        index -= 1;
        continue;
      }
      if (ch === '\u001b') {
        this.#state = 'esc';
        this.#seqLen = 0;
        continue;
      }
      if (ch === '\r') {
        pieces.push('\n');
        if (text[index + 1] === '\n') index += 1;
        else if (index === text.length - 1) this.#pendingLF = true;
        continue;
      }
      pieces.push(ch);
    }
    return pieces.join('');
  }

  /** 处理非 normal 状态下的一个字符；返回 false 表示中止序列、当前字符要重放。 */
  #step(ch) {
    if (this.#state === 'csi') return this.#stepCsi(ch);
    if (this.#state === 'osc') return this.#stepOsc(ch);
    if (this.#state === 'oscEsc') return this.#stepOscEsc(ch);
    return this.#stepEsc(ch);
  }

  #stepCsi(ch) {
    if (ch >= '@' && ch <= '~') {
      this.#state = 'normal';
      return true;
    }
    if (ch >= ' ' && ch <= '?' && this.#seqLen < AnsiStripper.MAX_SEQ) {
      this.#seqLen += 1;
      return true;
    }
    this.#state = 'normal';
    return false;
  }

  #stepOsc(ch) {
    if (ch === '\u0007' || ch === '\u009c') {
      this.#state = 'normal';
      return true;
    }
    if (ch === '\u001b') {
      this.#state = 'oscEsc';
      return true;
    }
    if (ch >= ' ' && ch !== '\u007f' && this.#seqLen < AnsiStripper.MAX_SEQ) {
      this.#seqLen += 1;
      return true;
    }
    this.#state = 'normal';
    return false;
  }

  #stepOscEsc(ch) {
    if (ch === '\\') {
      this.#state = 'normal';
      return true;
    }
    if (ch >= ' ' && ch !== '\u007f' && this.#seqLen < AnsiStripper.MAX_SEQ) {
      this.#seqLen += 1;
      this.#state = 'osc';
      return true;
    }
    this.#state = 'normal';
    return false;
  }

  #stepEsc(ch) {
    if (ch === '[') {
      this.#state = 'csi';
      this.#seqLen = 0;
      return true;
    }
    if (ch === ']') {
      this.#state = 'osc';
      this.#seqLen = 0;
      return true;
    }
    // 未知 / 畸形转义：只丢弃 ESC，当前字符交回普通文本处理。
    this.#state = 'normal';
    return false;
  }

  flush() {
    this.#state = 'normal';
    this.#seqLen = 0;
    this.#pendingLF = false;
    return '';
  }
}

export function createAnsiStripper() {
  return new AnsiStripper();
}

/** 识别行首围栏（允许缩进）；只在行首才可能是围栏，正文里的引用不算。 */
function fenceOf(line) {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return { marker: match[1][0], length: match[1].length, info: match[2].trim() };
}

/** OpenCode 的模式 / 模型摘要行：`> build · deepseek-v4.1-flash-free`。 */
function isOpenCodeHeader(text) {
  return /^>\s*[A-Za-z0-9_.-]+\s*·\s*\S/.test(text);
}

/** 半行时判断它有没有可能长成 OpenCode 摘要行（普通 Markdown 引用要及时放行）。 */
function couldBeOpenCodeHeader(text) {
  let index = 1;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  const wordStart = index;
  while (index < text.length && /[A-Za-z0-9_.-]/.test(text[index])) index += 1;
  if (index === text.length) return true;
  if (index === wordStart) return false;
  let probe = index;
  while (probe < text.length && /\s/.test(text[probe])) probe += 1;
  if (probe === text.length) return true;
  return text[probe] === '·';
}

function isMetaLine(line) {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{0,32}):\s+\S/.exec(line.trim());
  if (!match) return false;
  return META_KEYS.has(match[1].trim().toLowerCase().replace(/\s+/g, ' '));
}

function couldBeMetaPrefix(text) {
  const lower = text.toLowerCase();
  if (META_PREFIXES.some((prefix) => prefix.startsWith(lower))) return true;
  const match = /^([a-z][a-z0-9 _-]{0,32}):\s/.exec(lower);
  return Boolean(match && META_KEYS.has(match[1].trim()));
}

function isHeaderMeta(line) {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{0,32}):\s+\S/.exec(line.trim());
  if (!match) return false;
  const key = match[1].trim().toLowerCase().replace(/\s+/g, ' ');
  return !/^(?:error|errors|warn|warning|fatal|exception|failed|fail|panic|critical|auth|authentication)$/.test(
    key,
  );
}

function isNoisePrefixCandidate(text) {
  const lower = text.toLowerCase();
  return NOISE_PREFIXES.some((prefix) => prefix.startsWith(lower) || lower.startsWith(prefix));
}

function isFooterLine(text) {
  return AIDER_TOKENS.test(text) || AIDER_COST.test(text);
}

class OutputFilter {
  #channel;
  #promptLines;
  #ansi;
  #lineMode = 'start';
  #lineBuf = '';
  #skipNumber = false;
  #fence = null;
  #sawVisible = false;
  #startup = true;
  #startupPending = [];
  #startupChars = 0;
  #startupMeta = 0;
  #startupSeparator = false;
  #codex = false;
  #codexStage = -1;
  #aider = false;
  #aiderHeader = false;
  #echo = null;

  constructor({ prompt = '', ansiStripped = false, channel = 'out' } = {}) {
    this.#channel = channel === 'err' ? 'err' : 'out';
    const normalized = String(prompt ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n+$/, '');
    this.#promptLines = normalized ? normalized.split('\n') : [];
    this.#ansi = ansiStripped ? null : createAnsiStripper();
  }

  #visibleLine(line, eof) {
    if (line.trim()) this.#sawVisible = true;
    return line + (eof ? '' : '\n');
  }

  #chunkIn(chunk) {
    const text = String(chunk ?? '');
    return this.#ansi ? this.#ansi.push(text) : text;
  }

  #isCodexNoise(trim) {
    if (this.#codex || this.#channel === 'err') {
      if (/^hook:\s/i.test(trim)) return true;
      if (/^tokens used$/i.test(trim)) {
        this.#skipNumber = true;
        return true;
      }
    }
    if (this.#aider && isFooterLine(trim)) return true;
    return false;
  }

  #isCodexBanner(trim) {
    // 横幅之后只有「分隔线 / 参数行 / user」才会进入协议窗口；普通正文或
    // 报错会立刻结束窗口并原样显示，所以前面先有警告行也不影响隐藏参数块。
    return CODEX_BANNER.test(trim);
  }

  #beginEcho() {
    if (!this.#promptLines.length) return false;
    this.#echo = { index: 0 };
    // 进入回显窗口后头部阶段就结束了；否则回显结束后的正文首行是独立
    // `user` 时会被 stage 2 再次当成回显起点吞掉。
    this.#codexStage = -1;
    return true;
  }

  #finalizeStartup() {
    const recognized =
      this.#aider || (this.#startupSeparator && this.#startupMeta >= 2) || this.#startupMeta >= 3;
    const out = recognized ? '' : this.#startupPending.map((line) => `${line}\n`).join('');
    this.#startupPending = [];
    this.#startupChars = 0;
    this.#startup = false;
    return out;
  }

  #holdStartupLine(line) {
    this.#startupPending.push(line);
    this.#startupChars += line.length + 1;
    if (this.#startupPending.length > MAX_META_LINES || this.#startupChars > MAX_META_CHARS) {
      return this.#finalizeStartup();
    }
    return '';
  }

  #consumeStartup(line, eof) {
    const trim = line.trim();
    if (trim === '') return '';
    if (READING_LINE.test(trim)) return '';
    if (CODEX_BANNER.test(trim)) {
      const prefix = this.#finalizeStartup();
      this.#codex = true;
      this.#codexStage = 0;
      return prefix;
    }
    if (AIDER_BANNER.test(trim)) {
      const prefix = this.#finalizeStartup();
      this.#aider = true;
      this.#aiderHeader = true;
      return prefix;
    }
    if (OTHER_BANNER.test(trim)) return '';
    if (isOpenCodeHeader(trim)) return this.#finalizeStartup();
    if (SEPARATOR.test(trim)) {
      this.#startupSeparator = true;
      return this.#holdStartupLine(line);
    }
    if (isMetaLine(line)) {
      this.#startupMeta += 1;
      return this.#holdStartupLine(line);
    }
    const prefix = this.#finalizeStartup();
    return prefix + this.#consumeVisible(line, eof);
  }

  #consumeHeader(line) {
    const trim = line.trim();
    if (this.#codexStage === 0) {
      if (SEPARATOR.test(trim)) {
        this.#codexStage = 1;
        return '';
      }
      if (isHeaderMeta(line)) return '';
      if (trim === 'user' && this.#beginEcho()) return '';
      this.#codexStage = -1;
      return null;
    }
    if (this.#codexStage === 1) {
      if (SEPARATOR.test(trim)) {
        this.#codexStage = 2;
        return '';
      }
      if (isHeaderMeta(line)) return '';
      if (trim === 'user' && this.#beginEcho()) return '';
      this.#codexStage = -1;
      return null;
    }
    if (trim === '') return '';
    if (trim === 'user' && this.#beginEcho()) return '';
    if (this.#isCodexNoise(trim)) return '';
    this.#codexStage = -1;
    return null;
  }

  #consumeEchoLine(line) {
    const echo = this.#echo;
    if (!echo) return null;
    if (echo.index < this.#promptLines.length) {
      if (line === this.#promptLines[echo.index]) {
        echo.index += 1;
        return '';
      }
      // 和已知提示词对不上：不是回显（多半是延迟报错/诊断），放行这行。
      this.#echo = null;
      return null;
    }
    const trim = line.trim();
    if (trim === '') return '';
    if (trim.toLowerCase() === 'codex') {
      this.#echo = null;
      return '';
    }
    if (this.#isCodexNoise(trim)) return '';
    this.#echo = null;
    return null;
  }

  #consumeVisible(line, eof) {
    const trim = line.trim();
    if (this.#isCodexBanner(trim)) {
      this.#codex = true;
      this.#codexStage = 0;
      return '';
    }
    if (this.#skipNumber) {
      if (trim !== '' && /^[\d,]+$/.test(trim)) {
        this.#skipNumber = false;
        return '';
      }
      this.#skipNumber = false;
    }
    if (trim === '') {
      if (!this.#sawVisible) return '';
      return this.#visibleLine(line, eof);
    }
    if (READING_LINE.test(trim)) return '';
    if (isOpenCodeHeader(trim)) return '';
    if (AIDER_BANNER.test(trim)) {
      this.#aider = true;
      this.#aiderHeader = true;
      return '';
    }
    if (OTHER_BANNER.test(trim)) return '';
    if (this.#isCodexNoise(trim)) return '';
    const info = fenceOf(line);
    if (info) this.#fence = { marker: info.marker, length: info.length };
    return this.#visibleLine(line, eof);
  }

  #consumeLine(line, eof) {
    if (this.#echo) {
      const echoed = this.#consumeEchoLine(line);
      if (echoed !== null) return echoed;
    }
    if (this.#fence) {
      const info = fenceOf(line);
      if (
        info &&
        info.info === '' &&
        info.marker === this.#fence.marker &&
        info.length >= this.#fence.length
      ) {
        this.#fence = null;
      }
      return this.#visibleLine(line, eof);
    }
    if (this.#codexStage >= 0) {
      const header = this.#consumeHeader(line);
      if (header !== null) return header;
    }
    if (this.#aiderHeader) {
      if (line.trim() === '' || isMetaLine(line)) return '';
      this.#aiderHeader = false;
    }
    if (this.#startup) return this.#consumeStartup(line, eof);
    return this.#consumeVisible(line, eof);
  }

  #decideEchoHold(buf) {
    if (!this.#echo) return '';
    const expected = this.#promptLines[this.#echo.index];
    if (expected !== undefined && buf.length > expected.length) {
      this.#echo = null;
      return 'emit';
    }
    return 'hold';
  }

  #decideSkipNumber(trim) {
    if (!this.#skipNumber) return '';
    if (/^[\d,]+$/.test(trim)) return 'hold';
    this.#skipNumber = false;
    return '';
  }

  #holdCandidate(start, trim) {
    if (start.startsWith('`') || start.startsWith('~')) return true;
    if (this.#fence) return false;
    if (this.#aiderHeader && couldBeMetaPrefix(start)) return true;
    if (this.#codexStage === 2 && 'user'.startsWith(start.toLowerCase())) return true;
    if (start.startsWith('>') && couldBeOpenCodeHeader(start)) return true;
    if (this.#startup && /^[-=]+$/.test(trim) && trim.length <= 32) return true;
    if (isNoisePrefixCandidate(start)) return true;
    return this.#startup && couldBeMetaPrefix(start);
  }

  #isHookDrop(start) {
    return (this.#codex || this.#channel === 'err') && /^hook:\s/i.test(start);
  }

  #decideHold(buf) {
    const echoDecision = this.#decideEchoHold(buf);
    if (echoDecision) return echoDecision;
    if (this.#codexStage === 0 || this.#codexStage === 1) return 'hold';
    const trim = buf.trim();
    if (trim === '') return 'hold';
    const skipDecision = this.#decideSkipNumber(trim);
    if (skipDecision) return skipDecision;
    const start = buf.trimStart();
    if (!this.#fence && this.#isHookDrop(start)) return 'drop';
    if (this.#holdCandidate(start, trim)) return 'hold';
    return 'emit';
  }

  #emitBuf(pieces) {
    const prefix = this.#startup ? this.#finalizeStartup() : '';
    if (prefix) pieces.push(prefix);
    if (this.#lineBuf.trim()) this.#sawVisible = true;
    // 这一行没有走完协议判定就被当作正文流出了：头部窗口到此结束。
    if (this.#codexStage >= 0) this.#codexStage = -1;
    this.#aiderHeader = false;
    pieces.push(this.#lineBuf);
    this.#lineBuf = '';
    this.#lineMode = 'emit';
  }

  #forceHeldLine(pieces) {
    if (this.#echo) this.#echo = null;
    if (!this.#fence && this.#isHookDrop(this.#lineBuf.trimStart())) {
      this.#lineBuf = '';
      this.#lineMode = 'drop';
      return;
    }
    if (this.#codexStage === 0 || this.#codexStage === 1) this.#codexStage = -1;
    this.#emitBuf(pieces);
  }

  push(chunk) {
    const clean = this.#chunkIn(chunk);
    if (!clean) return '';
    let text = clean;
    const pieces = [];
    while (text) {
      if (this.#lineMode === 'emit') {
        const nl = text.indexOf('\n');
        if (nl === -1) {
          pieces.push(text);
          text = '';
          break;
        }
        pieces.push(text.slice(0, nl + 1));
        text = text.slice(nl + 1);
        this.#lineMode = 'start';
        continue;
      }
      if (this.#lineMode === 'drop') {
        const nl = text.indexOf('\n');
        if (nl === -1) {
          text = '';
          break;
        }
        text = text.slice(nl + 1);
        this.#lineMode = 'start';
        continue;
      }
      if (this.#lineMode === 'start') {
        const nl = text.indexOf('\n');
        if (nl !== -1) {
          const line = text.slice(0, nl);
          text = text.slice(nl + 1);
          const visible = this.#consumeLine(line, false);
          if (visible) pieces.push(visible);
          continue;
        }
        this.#lineBuf = text;
        text = '';
        const decision = this.#decideHold(this.#lineBuf);
        if (decision === 'drop') {
          this.#lineBuf = '';
          this.#lineMode = 'drop';
        } else if (decision === 'emit') {
          this.#emitBuf(pieces);
        } else {
          this.#lineMode = 'hold';
        }
        break;
      }
      // hold
      const nl = text.indexOf('\n');
      if (nl !== -1) {
        this.#lineBuf += text.slice(0, nl);
        text = text.slice(nl + 1);
        const line = this.#lineBuf;
        this.#lineBuf = '';
        this.#lineMode = 'start';
        const visible = this.#consumeLine(line, false);
        if (visible) pieces.push(visible);
        continue;
      }
      this.#lineBuf += text;
      text = '';
      const expected = this.#echo ? this.#promptLines[this.#echo.index] : undefined;
      if (this.#echo && expected !== undefined && this.#lineBuf.length > expected.length) {
        this.#echo = null;
        this.#emitBuf(pieces);
        break;
      }
      if (this.#lineBuf.length >= MAX_HOLD) this.#forceHeldLine(pieces);
      break;
    }
    return pieces.join('');
  }

  flush() {
    if (this.#ansi) this.#ansi.flush();
    const pieces = [];
    if (this.#lineMode === 'emit') {
      if (this.#lineBuf) pieces.push(this.#lineBuf);
      this.#lineBuf = '';
      this.#lineMode = 'start';
    } else if (this.#lineMode === 'drop') {
      this.#lineBuf = '';
      this.#lineMode = 'start';
    } else if (this.#lineBuf) {
      const visible = this.#consumeLine(this.#lineBuf, true);
      this.#lineBuf = '';
      this.#lineMode = 'start';
      if (visible) pieces.push(visible);
    }
    if (this.#startup) {
      const tail = this.#finalizeStartup();
      if (tail) pieces.push(tail.replace(/\n$/, ''));
    }
    return pieces.join('');
  }
}

/** 创建一个流式展示过滤器；每次 Harness 调用每个流各用一个实例。 */
export function createOutputFilter(options = {}) {
  return new OutputFilter(options);
}

/** 一次性过滤整段文本（测试 / 兜底用）。 */
export function filterOutputText(text, options = {}) {
  const filter = createOutputFilter(options);
  return filter.push(String(text ?? '')) + filter.flush();
}
