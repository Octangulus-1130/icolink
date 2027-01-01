/**
 * 评测报告确定性工具：稳定 JSON 序列化与 SHA-256 摘要。
 * 纯函数、无外部依赖、不读取任何运行正文。
 */

import { createHash } from 'node:crypto';

/**
 * 键按字典序排序、紧凑输出的 JSON 序列化；数组保持原顺序。
 * 非有限数字按 null，undefined 字段省略，保证跨机器/跨键序结果一致。
 */
export function canonicalStringify(value) {
  if (value === null || typeof value === 'undefined') return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (typeof item === 'undefined' ? 'null' : canonicalStringify(item)))
      .join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => typeof value[key] !== 'undefined' && typeof value[key] !== 'function')
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256Hex(text) {
  return createHash('sha256')
    .update(String(text ?? ''), 'utf8')
    .digest('hex');
}
