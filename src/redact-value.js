/**
 * 有界递归脱敏任意 JSON 值（第三轮复审 B3 / B1 / 第五轮 L1）。
 *
 * 所有层级都继续脱敏，超过深度/节点数/数组项/键数时用安全占位符截断
 * （绝不返回未脱敏子树）；用祖先 WeakSet 防循环引用；数组/对象访问逐项
 * try/catch；长字符串先取有界前缀（含已知密钥长度重叠）再 redact，避免
 * 对 5MB 全文做正则扫描。
 */

import { isSensitiveCredentialName, longestKnownSecret, redact } from './util.js';

const CREDENTIAL_PLACEHOLDER = '[已隐藏:凭据]';
const SAFE_KEY_METRIC_NAMES = new Set([
  'rounds',
  'agents',
  'outputChars',
  'durationMs',
  'concurrent',
  'peakConcurrent',
  'steps',
  'tokens',
  'costUsd',
  'maxDurationMs',
  'maxRounds',
  'maxAgents',
  'maxOutputChars',
  'maxConcurrent',
  'maxTokens',
  'maxCostUsd',
]);

function isMetricKeyField(key, value) {
  const raw = String(key ?? '')
    .trim()
    .toLowerCase();
  return raw === 'key' && typeof value === 'string' && SAFE_KEY_METRIC_NAMES.has(value.trim());
}

function isSensitiveValueKey(key, value) {
  if (isMetricKeyField(key, value)) return false;
  return isSensitiveCredentialName(key);
}

export const REDACT_VALUE_LIMITS = Object.freeze({
  maxDepth: 32,
  maxNodes: 4000,
  maxString: 4000,
  maxItems: 100,
  maxKeys: 100,
  maxKey: 80,
});

const PLACEHOLDER_RE = /\[(?:已隐藏|已省略|已截断)[^\]]*\]/g;

/**
 * 按上限截断已脱敏文本；若切口落在占位符中间，宁可少留几个前缀字符也要
 * 保留完整占位符语义，不能把 `[已隐藏:凭据]` 切成半截。
 */
export function truncateRedactedText(value, max) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  const cap = Math.max(0, Math.floor(Number(max) || 0));
  if (cap <= 0) return '';
  if (source.length <= cap) return source;
  PLACEHOLDER_RE.lastIndex = 0;
  let match;
  while ((match = PLACEHOLDER_RE.exec(source))) {
    const start = match.index;
    const end = start + match[0].length;
    if (start >= cap) break;
    if (end > cap) {
      const token = match[0];
      if (token.length >= cap) return token;
      return source.slice(0, Math.min(start, cap - token.length)) + token;
    }
  }
  return source.slice(0, cap);
}

const BOUNDARY_TOKEN_PREFIX_RES = [
  /eyJ[A-Za-z0-9_.-]*$/,
  /sk[-_][A-Za-z0-9_-]*$/,
  /rk_(?:live|test)_[A-Za-z0-9_-]*$/,
  /gh[posur]_[A-Za-z0-9]*$/,
  /github_pat_[A-Za-z0-9_]*$/,
  /glpat-[A-Za-z0-9_-]*$/,
  /npm_[A-Za-z0-9_]*$/,
  /AKIA[0-9A-Z]*$/,
  /xox[baprs]-[A-Za-z0-9-]*$/,
  /AIza[0-9A-Za-z_-]*$/,
  /-----BEGIN[A-Z0-9 -]*$/,
  /\b(?:Bearer|Basic|Token|Digest|Negotiate|ApiKey|Bot)[\u0009\u000B\u000C\u0020\u0085\u00A0\u00AD\u1680\u180E\u2000-\u200F\u2028\u2029\u202A-\u202E\u202F\u205F\u2060-\u2069\u3000\uFEFF]+[A-Za-z0-9._~+/-]+=*$/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*$/,
];

function failClosedBoundaryToken(text, cap) {
  let start = -1;
  for (const re of BOUNDARY_TOKEN_PREFIX_RES) {
    const found = re.exec(text);
    if (!found) continue;
    if (start === -1 || found.index < start) start = found.index;
  }
  if (start === -1) return text;
  const placeholder = '[已隐藏:凭据]';
  const kept = text.slice(0, start);
  if (kept.length + placeholder.length > cap) {
    return kept.slice(0, Math.max(0, cap - placeholder.length)) + placeholder;
  }
  return kept + placeholder;
}

/**
 * 有界脱敏字符串：只扫描前缀 + 重叠区再截断，避免对超大字符串全量正则。
 * 重叠区至少覆盖已登记密钥长度，防止凭据跨截断边界漏出；截断边界若是
 * 未完成的 token-like 前缀则 fail-closed 隐藏该尾段。
 */
export function redactBoundedText(value, max, overlap = null) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  const cap = Math.max(0, Math.floor(Number(max) || 0));
  const over =
    overlap != null && Number.isFinite(Number(overlap))
      ? Math.max(0, Math.floor(Number(overlap)))
      : Math.max(256, Math.min(4096, longestKnownSecret()));
  const slice = source.length <= cap + over ? source : source.slice(0, cap + over);
  let out = truncateRedactedText(redact(slice), cap);
  if (source.length > cap) out = failClosedBoundaryToken(out, cap);
  return out;
}

export function redactValue(raw, options = {}) {
  const cfg = { ...REDACT_VALUE_LIMITS, ...options };
  let nodes = 0;
  const ancestors = new WeakSet();

  const walk = (value, depth) => {
    if (nodes >= cfg.maxNodes) return '[已省略:内容过多]';
    nodes += 1;
    if (typeof value === 'string') return redactBoundedText(value, cfg.maxString);
    if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return redactBoundedText(String(value), cfg.maxString);
    if (typeof value !== 'object') return undefined;
    if (depth > cfg.maxDepth) return '[已截断:嵌套过深]';
    if (ancestors.has(value)) return '[循环引用]';
    ancestors.add(value);
    try {
      return Array.isArray(value) ? walkArray(value, depth) : walkObject(value, depth);
    } finally {
      ancestors.delete(value);
    }
  };

  const walkArray = (value, depth) => {
    let length = 0;
    try {
      length = Number.isFinite(Number(value.length)) ? Math.max(0, Number(value.length)) : 0;
    } catch {
      return '[无法读取]';
    }
    const out = [];
    const take = Math.min(length, cfg.maxItems);
    let cut = false;
    for (let index = 0; index < take; index += 1) {
      if (nodes >= cfg.maxNodes) {
        cut = true;
        break;
      }
      let item;
      try {
        item = value[index];
      } catch {
        item = '[无法读取]';
      }
      const safe = walk(item, depth + 1);
      out.push(safe === undefined ? null : safe);
    }
    if (cut) out.push('[已省略:内容过多]');
    else if (length > take) out.push(`[已省略:${length - take}项]`);
    return out;
  };

  const walkObject = (value, depth) => {
    const out = {};
    let taken = 0;
    let hasMore = false;
    try {
      // for...in + hasOwn 边遍历边截断，避免超大对象先分配整个键数组。
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (taken >= cfg.maxKeys || nodes >= cfg.maxNodes) {
          hasMore = true;
          break;
        }
        const safeKey = redactBoundedText(key, cfg.maxKey) || '_';
        let item;
        try {
          item = value[key];
        } catch {
          item = '[无法读取]';
        }
        const safeValue = isSensitiveValueKey(key, item)
          ? item === undefined || item === null || item === ''
            ? walk(item, depth + 1)
            : CREDENTIAL_PLACEHOLDER
          : walk(item, depth + 1);
        if (safeValue !== undefined) {
          // 用 defineProperty 防止 `__proto__` 等键触发原型 setter。
          Object.defineProperty(out, safeKey, {
            value: safeValue,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        taken += 1;
      }
    } catch {
      return '[无法读取]';
    }
    if (hasMore) {
      Object.defineProperty(out, '__truncated__', {
        value: nodes >= cfg.maxNodes ? '[已省略:内容过多]' : '[已省略:剩余项]',
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  };

  return walk(raw, Math.max(0, Number(cfg.startDepth) || 0));
}
