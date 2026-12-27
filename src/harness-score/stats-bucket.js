/** 单桶聚合累加与耗时/成本对数直方图（32 档，供中位数近似）。 */

export const EFF_BINS = 32;
const DURATION_MAX = 2 ** 32;
const COST_MIN = 1e-6;
const COST_MAX = 1e5;

function clampBin(index) {
  return Math.min(EFF_BINS - 1, Math.max(0, Math.floor(index)));
}

export function durationBinOf(ms) {
  const value = Math.max(1, Number(ms));
  return clampBin((Math.log(value + 1) / Math.log(DURATION_MAX + 1)) * EFF_BINS);
}

export function durationBinValue(bin) {
  const idx = clampBin(bin);
  return Math.exp(((idx + 0.5) / EFF_BINS) * Math.log(DURATION_MAX + 1)) - 1;
}

export function costBinOf(costUsd) {
  const value = Math.max(COST_MIN, Number(costUsd));
  const ratio = (Math.log(value) - Math.log(COST_MIN)) / (Math.log(COST_MAX) - Math.log(COST_MIN));
  return clampBin(ratio * EFF_BINS);
}

export function costBinValue(bin) {
  const idx = clampBin(bin);
  return Math.exp(Math.log(COST_MIN) + ((idx + 0.5) / EFF_BINS) * (Math.log(COST_MAX) - Math.log(COST_MIN)));
}

function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function addRatioToBucket(bucket, contribution, day) {
  const dim = contribution.dim;
  if (!dim || typeof dim !== 'string') return;
  const y = finiteNonNeg(contribution.y);
  if (y === null) return;
  const weight = finiteNonNeg(contribution.weight);
  if (weight === null) return;
  const clippedY = Math.min(1, y);
  const count = Math.max(0, finiteNonNeg(contribution.count) ?? 1);
  if (!bucket.dims.has(dim)) bucket.dims.set(dim, new Map());
  const days = bucket.dims.get(dim);
  const cell = days.get(day) || { n: 0, sw: 0, swy: 0, swy2: 0 };
  cell.n += count;
  cell.sw += weight;
  cell.swy += weight * clippedY;
  cell.swy2 += weight * clippedY * clippedY;
  days.set(day, cell);
}

export function addEffToBucket(bucket, contribution, day) {
  const factor =
    Number.isFinite(Number(contribution.weight)) && Number(contribution.weight) > 0
      ? Number(contribution.weight)
      : 1;
  const durationMs = finiteNonNeg(contribution.durationMs);
  if (durationMs !== null) {
    const bin = String(durationBinOf(durationMs));
    if (!bucket.eff.dur.has(day)) bucket.eff.dur.set(day, new Map());
    const map = bucket.eff.dur.get(day);
    map.set(bin, (map.get(bin) || 0) + factor);
  }
  const costUsd = finiteNonNeg(contribution.costUsd);
  const costSource = contribution.costSource;
  if (costUsd !== null && (costSource === 'measured' || costSource === 'estimated')) {
    const field = costSource === 'measured' ? 'costM' : 'costE';
    const bin = String(costBinOf(costUsd));
    if (!bucket.eff[field].has(day)) bucket.eff[field].set(day, new Map());
    const map = bucket.eff[field].get(day);
    // 估算成本半权，避免与被当成账单的实测同权。
    map.set(bin, (map.get(bin) || 0) + (costSource === 'estimated' ? 0.5 : 1) * factor);
  }
}
