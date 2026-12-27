/**
 * 评分内部聚合结构（可按日合并、可序列化进账本）。
 *
 * 每个 Harness 下按桶（taskType|mode|role）保存：
 * - dims[dim][day] = { n, sw, swy, swy2 }：观测数、权重和、权重×结果和、权重×结果²和
 *   （权重只含份额等固有权重，不含时间衰减；衰减在查询时按 day 应用）
 * - eff：耗时/成本的对数直方图（32 档），按 day 分桶；成本 estimated 计 0.5 权重。
 *
 * 派生（历史运行）与聚合账本重建共用这一结构，因此同一数据集合得到同一分数。
 */

import { bucketKeyOf, normalizeRole } from './policy.js';
import { addRatioToBucket, addEffToBucket } from './stats-bucket.js';

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);

export function safeKey(key) {
  const text = String(key ?? '');
  return !DANGEROUS.has(text) && text.length > 0 && text.length <= 64;
}

export function createStats() {
  return new Map();
}

function ensureBucket(stats, harnessId, bucketKey) {
  if (!safeKey(harnessId) || !safeKey(bucketKey)) return null;
  let harness = stats.get(harnessId);
  if (!harness) {
    harness = new Map();
    stats.set(harnessId, harness);
  }
  let bucket = harness.get(bucketKey);
  if (!bucket) {
    bucket = { dims: new Map(), eff: { dur: new Map(), costM: new Map(), costE: new Map() } };
    harness.set(bucketKey, bucket);
  }
  return bucket;
}

export function addContribution(stats, contribution) {
  if (!contribution || typeof contribution !== 'object') return;
  const harnessId = contribution.harnessId;
  const bucketKey = contribution.bucketKey;
  const day = contribution.day;
  if (!day) return;
  const bucket = ensureBucket(stats, harnessId, bucketKey);
  if (!bucket) return;
  if (contribution.kind === 'eff') {
    addEffToBucket(bucket, contribution, day);
    return;
  }
  addRatioToBucket(bucket, contribution, day);
}

export function addContributions(stats, contributions) {
  for (const item of Array.isArray(contributions) ? contributions : []) addContribution(stats, item);
  return stats;
}

export function mergeStats(target, source) {
  if (!source || typeof source !== 'object') return target;
  const plain = source instanceof Map ? statsToPlain(source) : source;
  mergePlainIntoStats(target, plain);
  return target;
}

// eslint-disable-next-line complexity -- 合并磁盘上的按日聚合桶。
function mergePlainBucket(bucket, raw) {
  const dims = raw?.dims && typeof raw.dims === 'object' ? raw.dims : {};
  for (const [dim, days] of Object.entries(dims)) {
    if (!safeKey(dim) || !days || typeof days !== 'object') continue;
    if (!bucket.dims.has(dim)) bucket.dims.set(dim, new Map());
    const targetDays = bucket.dims.get(dim);
    for (const [day, cell] of Object.entries(days)) {
      if (!safeKey(day) || !Array.isArray(cell)) continue;
      const [n, sw, swy, swy2] = cell.map(Number);
      if (![n, sw, swy, swy2].every(Number.isFinite)) continue;
      const existing = targetDays.get(day) || { n: 0, sw: 0, swy: 0, swy2: 0 };
      existing.n += Math.max(0, n);
      existing.sw += Math.max(0, sw);
      existing.swy += Math.max(0, swy);
      existing.swy2 += Math.max(0, swy2);
      targetDays.set(day, existing);
    }
  }
  const eff = raw?.eff && typeof raw.eff === 'object' ? raw.eff : {};
  for (const [field, targetKey] of [
    ['dur', 'dur'],
    ['costM', 'costM'],
    ['costE', 'costE'],
  ]) {
    const days = eff[field] && typeof eff[field] === 'object' ? eff[field] : {};
    for (const [day, bins] of Object.entries(days)) {
      if (!safeKey(day) || !bins || typeof bins !== 'object') continue;
      if (!bucket.eff[targetKey].has(day)) bucket.eff[targetKey].set(day, new Map());
      const targetBins = bucket.eff[targetKey].get(day);
      for (const [bin, count] of Object.entries(bins)) {
        if (!/^\d{1,2}$/.test(bin)) continue;
        const num = Number(count);
        if (!Number.isFinite(num) || num <= 0) continue;
        targetBins.set(bin, (targetBins.get(bin) || 0) + Math.min(num, 1e9));
      }
    }
  }
}

function mergePlainIntoStats(stats, plain) {
  if (!plain || typeof plain !== 'object') return stats;
  const harnesses = plain.harnesses && typeof plain.harnesses === 'object' ? plain.harnesses : {};
  for (const [harnessId, rawHarness] of Object.entries(harnesses)) {
    if (!safeKey(harnessId) || !rawHarness || typeof rawHarness !== 'object') continue;
    const buckets =
      rawHarness.buckets && typeof rawHarness.buckets === 'object' ? rawHarness.buckets : rawHarness;
    for (const [bucketKey, rawBucket] of Object.entries(buckets)) {
      if (!safeKey(bucketKey) || !rawBucket || typeof rawBucket !== 'object') continue;
      const bucket = ensureBucket(stats, harnessId, bucketKey);
      if (!bucket) continue;
      mergePlainBucket(bucket, rawBucket);
    }
  }
  return stats;
}

export function statsFromPlain(plain) {
  return mergePlainIntoStats(createStats(), plain);
}

// eslint-disable-next-line complexity -- 聚合结构序列化为账本 JSON。
export function statsToPlain(stats) {
  const harnesses = {};
  if (!(stats instanceof Map)) return { harnesses };
  for (const [harnessId, buckets] of stats.entries()) {
    if (!safeKey(harnessId) || !(buckets instanceof Map)) continue;
    const outHarness = {};
    for (const [bucketKey, bucket] of buckets.entries()) {
      if (!safeKey(bucketKey)) continue;
      const dims = {};
      for (const [dim, days] of bucket.dims.entries()) {
        if (!safeKey(dim) || !(days instanceof Map) || !days.size) continue;
        const outDays = {};
        for (const [day, cell] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          if (!safeKey(day)) continue;
          outDays[day] = [round6(cell.n), round6(cell.sw), round6(cell.swy), round6(cell.swy2)];
        }
        if (Object.keys(outDays).length) dims[dim] = outDays;
      }
      const eff = { dur: {}, costM: {}, costE: {} };
      for (const field of ['dur', 'costM', 'costE']) {
        for (const [day, bins] of [...bucket.eff[field].entries()].sort(([a], [b]) => a.localeCompare(b))) {
          if (!safeKey(day) || !bins.size) continue;
          const outBins = {};
          for (const [bin, count] of [...bins.entries()].sort(([a], [b]) => Number(a) - Number(b))) {
            if (Number.isFinite(count) && count > 0) outBins[bin] = round6(count);
          }
          if (Object.keys(outBins).length) eff[field][day] = outBins;
        }
      }
      const hasEff = Object.values(eff).some((part) => Object.keys(part).length);
      if (!Object.keys(dims).length && !hasEff) continue;
      outHarness[bucketKey] = {
        dims,
        ...(hasEff ? { eff } : {}),
      };
    }
    if (Object.keys(outHarness).length) harnesses[harnessId] = { buckets: outHarness };
  }
  return { harnesses };
}

function round6(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

/** 桶键拆分/构造的薄封装（保持旧记录 role 归一一致）。 */
export function makeBucketKey(taskType, mode, role) {
  return bucketKeyOf(taskType, mode, normalizeRole(role));
}
