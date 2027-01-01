/**
 * 步骤级用量的三态归一（measured / estimated / unknown）。
 *
 * 只保留 Harness 真正回报的数值与来源；不知道就是 null + unknown，绝不按字符数估。
 * 空字符串 / 空白 / 布尔 / 数组 / 非法数值一律按未知处理；旧记录只有 `source`
 * 一个来源字段时继续兼容，但显式 `costSource: 'unknown'` 不会被回退成 measured。
 */

import { nonNegativeNumberOrNull } from './measure.js';

function pickSource(primary, fallback) {
  if (primary === 'measured' || primary === 'estimated') return primary;
  if (primary === 'unknown') return 'unknown';
  return fallback === 'measured' || fallback === 'estimated' ? fallback : 'unknown';
}

export function normalizeStepUsage(raw) {
  const out = {
    tokens: null,
    costUsd: null,
    tokensSource: 'unknown',
    costSource: 'unknown',
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  const tokensSource = pickSource(raw.tokensSource, raw.source);
  const tokens = nonNegativeNumberOrNull(raw.tokens, 1e12);
  if (tokensSource !== 'unknown' && tokens !== null) {
    out.tokens = Math.round(tokens);
    out.tokensSource = tokensSource;
  }

  const rawCostSource = ['measured', 'estimated', 'unknown'].includes(raw.costSource) ? raw.costSource : '';
  const costSource = rawCostSource === 'unknown' ? 'unknown' : pickSource(rawCostSource, raw.source);
  const cost = nonNegativeNumberOrNull(raw.costUsd, 1e6);
  // 旧版只有 Token 回报时曾把费用写成 measured 0（且没有独立 costSource）。
  // 新口径显式给出 costSource 的 $0 仍保留；缺少独立费用来源的旧 0 视为未知。
  const legacyTokenOnlyZero = !rawCostSource && cost === 0 && out.tokens !== null && out.tokens > 0;
  if (costSource !== 'unknown' && cost !== null && !legacyTokenOnlyZero) {
    out.costUsd = Number(cost.toFixed(6));
    out.costSource = costSource;
  }
  return out;
}
