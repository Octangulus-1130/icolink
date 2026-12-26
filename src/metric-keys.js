/**
 * 指标字段键名共享白名单（C5-4）。
 *
 * 预算行 / 统计里 `key` / `metricKey` 的值是固定指标名（如 `maxTokens`），
 * 不能因为字段名或值里出现 token 就整值隐藏。这里从 `budget.LIMIT_SPECS` 派生
 * 预算指标，并补充统计/账本用到的指标名；`redact-value.js` 与
 * `provenance-shape.js` 共用同一份，避免两边漂移。
 */

import { LIMIT_SPECS } from './budget.js';
import { isSensitiveCredentialName } from './util.js';

const METRIC_NAMES = [
  ...LIMIT_SPECS.map((spec) => spec.key),
  'rounds',
  'agents',
  'outputChars',
  'durationMs',
  'concurrent',
  'peakConcurrent',
  'steps',
  'tokens',
  'cost',
  'costUsd',
];

export const METRIC_KEY_NAMES = Object.freeze([...new Set(METRIC_NAMES)]);
const METRIC_KEY_SET = new Set(METRIC_KEY_NAMES);

export function isMetricKeyName(value) {
  return typeof value === 'string' && METRIC_KEY_SET.has(value.trim());
}

/** 对象键为 `key` 或 `metricKey` 且值是指标名时，不作为敏感凭据整值隐藏。 */
export function isMetricKeyField(key, value) {
  const raw = String(key ?? '')
    .trim()
    .toLowerCase();
  return (raw === 'key' || raw === 'metrickey') && isMetricKeyName(value);
}

export function isSensitiveStructuredKey(key, value) {
  if (isMetricKeyField(key, value)) return false;
  return isSensitiveCredentialName(key);
}
