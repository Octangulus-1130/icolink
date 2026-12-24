/**
 * 有界文本捕获：保留最后 N 个字符，并记录是否截断。
 *
 * 用于 runner 捕获脱敏后、展示过滤前的原文与 stderr。流式片段跨块拼接，
 * 内存上限是 2 * maxChars（到阈值就压成一份尾部切片），不会随整段输出线性膨胀。
 */
export function createBoundedCapture(maxChars) {
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  let chunks = [];
  let size = 0;
  let total = 0;
  const joinTail = () => {
    if (!chunks.length) return '';
    const joined = chunks.length === 1 ? chunks[0] : chunks.join('');
    const tail = limit > 0 && joined.length > limit ? joined.slice(-limit) : joined;
    chunks = tail ? [tail] : [];
    size = tail.length;
    return tail;
  };
  return {
    push(text) {
      const value = typeof text === 'string' ? text : String(text ?? '');
      if (!value) return;
      total += value.length;
      if (limit <= 0) return;
      const slice = value.length > limit ? value.slice(-limit) : value;
      chunks.push(slice);
      size += slice.length;
      if (size > limit * 2) joinTail();
    },
    get value() {
      return joinTail();
    },
    get truncated() {
      return limit <= 0 ? total > 0 : total > limit;
    },
    get droppedChars() {
      const kept = Math.min(total, limit);
      return Math.max(0, total - kept);
    },
  };
}
