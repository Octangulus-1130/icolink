/**
 * 用量数值的严格解析（费用 / Token 三态口径共用）。
 *
 * 只接受真正的有限数字或纯数字字符串；`null` / `undefined` / 空串 / 空白串 /
 * 布尔 / 数组 / 对象 / NaN / Infinity / 越界值一律返回 null。这样 `Number('')`
 * 或 `Number(null)` 不会把「没有回报」悄悄变成 0。
 */

const NUMERIC_TEXT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function finiteNumberOrNull(value, { min = -Infinity, max = Infinity } = {}) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !NUMERIC_TEXT_RE.test(text)) return null;
    n = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export function nonNegativeNumberOrNull(value, max = Infinity) {
  return finiteNumberOrNull(value, { min: 0, max });
}

export function positiveNumberOrNull(value, max = Infinity) {
  const n = nonNegativeNumberOrNull(value, max);
  return n !== null && n > 0 ? n : null;
}
