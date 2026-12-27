/** 桶选择匹配与时间范围/衰减聚合（派生与账本共用）。 */

import { parseBucketKey } from './policy.js';
import { dayKeyToIndex, decayFactor } from './math.js';
import { durationBinValue, costBinValue } from './stats-bucket.js';

export function selectionMatches(parsedBucket, selection) {
  if (!parsedBucket) return false;
  if (selection.taskType && parsedBucket.taskType !== selection.taskType) return false;
  if (selection.mode && parsedBucket.mode !== selection.mode) return false;
  if (selection.role && parsedBucket.role !== selection.role) return false;
  return true;
}

function addToMap(map, key, value) {
  map.set(key, (map.get(key) || 0) + value);
}

function weightedMedian(hist, valueFn) {
  const entries = [...hist.entries()]
    .map(([bin, count]) => [Number(bin), Number(count)])
    .filter(([bin, count]) => Number.isInteger(bin) && Number.isFinite(count) && count > 0)
    .sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total <= 0) return { value: null, total: 0 };
  const half = total / 2;
  let acc = 0;
  for (const [bin, count] of entries) {
    acc += count;
    if (acc >= half) return { value: valueFn(bin), total };
  }
  return { value: valueFn(entries[entries.length - 1][0]), total };
}

/**
 * 汇聚某个选择层级下的各 Harness 聚合（含衰减与时间范围）。
 * @returns {{harnesses: Map, durTotal: number, costTotal: number}}
 */
export function collectCohort(stats, query, selection, windowOverride = null) {
  const { fromIdx, toIdx, nowIdx, decay, halfLifeDays } = query;
  const winFrom = windowOverride ? windowOverride.fromIdx : fromIdx;
  const winTo = windowOverride ? windowOverride.toIdx : toIdx;
  const harnesses = new Map();
  const unionDur = new Map();
  const unionCost = new Map();
  if (!(stats instanceof Map)) return { harnesses, durTotal: 0, costTotal: 0 };

  for (const [harnessId, buckets] of stats.entries()) {
    if (!(buckets instanceof Map)) continue;
    let harness = null;
    const ensure = () => {
      if (!harness) {
        harness = {
          dims: new Map(),
          eff: { dur: new Map(), costM: new Map(), costE: new Map() },
          firstDayIdx: Infinity,
          lastDayIdx: -Infinity,
        };
      }
      return harness;
    };
    for (const [bucketKey, bucket] of buckets.entries()) {
      const parsed = parseBucketKey(bucketKey);
      if (!parsed || !selectionMatches(parsed, selection)) continue;
      const dayWeight = (day) => {
        const dayIdx = dayKeyToIndex(day);
        if (!Number.isFinite(dayIdx)) return null;
        if (winFrom != null && dayIdx < winFrom) return null;
        if (winTo != null && dayIdx > winTo) return null;
        const factor = decay ? decayFactor(nowIdx - dayIdx, halfLifeDays) : 1;
        return { dayIdx, factor };
      };
      for (const [dim, days] of bucket.dims.entries()) {
        for (const [day, cell] of days.entries()) {
          const info = dayWeight(day);
          if (!info) continue;
          const target = ensure();
          target.firstDayIdx = Math.min(target.firstDayIdx, info.dayIdx);
          target.lastDayIdx = Math.max(target.lastDayIdx, info.dayIdx);
          const entry = target.dims.get(dim) || { n: 0, sw: 0, swy: 0, swy2: 0 };
          entry.n += cell.n;
          entry.sw += cell.sw * info.factor;
          entry.swy += cell.swy * info.factor;
          entry.swy2 += cell.swy2 * info.factor;
          target.dims.set(dim, entry);
        }
      }
      for (const [field, unionMap] of [
        ['dur', unionDur],
        ['costM', unionCost],
        ['costE', unionCost],
      ]) {
        for (const [day, bins] of bucket.eff[field].entries()) {
          const info = dayWeight(day);
          if (!info) continue;
          const target = ensure();
          target.firstDayIdx = Math.min(target.firstDayIdx, info.dayIdx);
          target.lastDayIdx = Math.max(target.lastDayIdx, info.dayIdx);
          for (const [bin, count] of bins.entries()) {
            addToMap(target.eff[field], bin, count * info.factor);
            addToMap(unionMap, bin, count * info.factor);
          }
        }
      }
    }
    if (harness) harnesses.set(harnessId, harness);
  }
  // 成本直方图：实测权重 1，估算已在写入时半权。
  const durMedian = weightedMedian(unionDur, durationBinValue);
  const costMedian = weightedMedian(unionCost, costBinValue);
  return {
    harnesses,
    durTotal: durMedian.total,
    durMedian: durMedian.value,
    costTotal: costMedian.total,
    costMedian: costMedian.value,
  };
}
