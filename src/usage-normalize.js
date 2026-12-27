/**
 * 步骤级用量的三态归一（measured / estimated / unknown）。
 *
 * 只保留 Harness 真正回报的数值与来源；不知道就是 null + unknown，绝不按字符数估。
 */

export function normalizeStepUsage(raw) {
  const out = {
    tokens: null,
    costUsd: null,
    tokensSource: 'unknown',
    costSource: 'unknown',
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const source = ['measured', 'estimated'].includes(raw.tokensSource)
    ? raw.tokensSource
    : ['measured', 'estimated'].includes(raw.source)
      ? raw.source
      : 'unknown';
  const tokens = raw.tokens === null || raw.tokens === undefined ? NaN : Number(raw.tokens);
  if (source !== 'unknown' && Number.isFinite(tokens) && tokens >= 0 && tokens <= 1e12) {
    out.tokens = Math.round(tokens);
    out.tokensSource = source;
  }
  const rawCost = raw.costUsd === null || raw.costUsd === undefined ? NaN : Number(raw.costUsd);
  const costSource = ['measured', 'estimated'].includes(raw.costSource)
    ? raw.costSource
    : raw.costUsd !== null && raw.costUsd !== undefined && ['measured', 'estimated'].includes(raw.source)
      ? raw.source
      : 'unknown';
  if (costSource !== 'unknown' && Number.isFinite(rawCost) && rawCost >= 0 && rawCost <= 1e6) {
    out.costUsd = Number(rawCost.toFixed(6));
    out.costSource = costSource;
  }
  return out;
}
