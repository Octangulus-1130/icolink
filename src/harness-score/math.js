/** 评分用纯数学：时间衰减、Beta 分位数与加权统计（无副作用、无外部依赖）。 */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const Z95 = 1.959963984540054;

export function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

export function round(value, digits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

export function dayIndexOf(ms) {
  return Math.floor(Number(ms) / DAY_MS);
}

export function dayKeyOfDayIndex(index) {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

export function dayKeyOf(value) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayKeyToIndex(dayKey) {
  const ms = Date.parse(`${String(dayKey || '').slice(0, 10)}T00:00:00.000Z`);
  return Number.isFinite(ms) ? dayIndexOf(ms) : NaN;
}

/** 2^(-days/halfLife)；未来日期按 0 天算。 */
export function decayFactor(daysAgo, halfLifeDays) {
  const delta = Math.max(0, Number(daysAgo) || 0);
  const half = Number(halfLifeDays);
  if (!Number.isFinite(half) || half <= 0) return 1;
  return 2 ** (-delta / half);
}

/** ISO 周键（UTC），形如 2026-W52。 */
export function isoWeekKey(value) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function logGamma(x) {
  // Lanczos 近似（g=7, n=9），用于 Beta 分位数，精度足以展示 95% CI。
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  let value = x;
  if (value < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * value)) - logGamma(1 - value);
  }
  value -= 1;
  let a = coefficients[0];
  const t = value + 7.5;
  for (let i = 1; i < 9; i += 1) a += coefficients[i] / (value + i);
  return 0.5 * Math.log(2 * Math.PI) + (value + 0.5) * Math.log(t) - t + Math.log(a);
}

function betaContinuedFraction(a, b, x) {
  const MAX_ITER = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_ITER; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < EPS) break;
  }
  return h;
}

/** 正则化不完全 Beta 函数 I_x(a,b)。 */
export function regularizedIncompleteBeta(x, a, b) {
  const value = clamp01(x);
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (!(a > 0) || !(b > 0)) return value;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(value) + b * Math.log(1 - value),
  );
  if (value < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, value)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - value)) / b;
}

/** Beta 分布的 p 分位数（二分法，有界 80 次）。 */
export function betaQuantile(p, a, b) {
  const target = clamp01(p);
  const aa = a > 0 && Number.isFinite(a) ? a : 1;
  const bb = b > 0 && Number.isFinite(b) ? b : 1;
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  if (aa === 1 && bb === 1) return target;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    const cdf = regularizedIncompleteBeta(mid, aa, bb);
    if (cdf < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** 比例维度 Beta 后验 95% 可信区间（用后验均值作为参数中心仍返回分位区间）。 */
export function betaInterval(alphaSuccess, alphaFailure) {
  const a = Math.max(1e-6, Number(alphaSuccess) || 0);
  const b = Math.max(1e-6, Number(alphaFailure) || 0);
  return [betaQuantile(0.025, a, b), betaQuantile(0.975, a, b)];
}

export function normalHalfWidth95(se) {
  const s = Number(se);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return Z95 * s;
}
