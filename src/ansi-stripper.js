/* icolink · 线性 ANSI / 终端控制序列清洗器
 *
 * 处理 CSI 颜色码（含 `:` 参数）、OSC 标题序列，并把裸 CR 统一成换行。
 * 独立于正则逐字符扫描，任意分片下都是 O(n)，也不会因为半个转义序列
 * 把尾巴攒成无界字符串。
 *
 * 所有转义状态都有长度上限，遇到换行 / 控制字符 / 非参数字节时中止并把
 * 当前字符交回普通文本处理：畸形或未终止的 `ESC[` / `ESC]` 不能吞掉
 * 同流后面的正文与诊断。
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
