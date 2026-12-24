/**
 * 按 run/step 留档「脱敏后、展示过滤前」原文与 stderr（P0-1 / P0-2）。
 *
 * 原始文本写在数据目录的独立 sidecar 文件里（`runs/raw/<runId>/<stepId>.json`），
 * 不进入运行记录、公开快照或导出包；读写都有硬大小上限，路径参数严格白名单。
 */

import { nowIso } from './util.js';
import { redactBoundedText } from './redact-value.js';
import { MAX_STEP_RAW, MAX_STEP_STDERR } from './store/constants.js';
import { sanitizeStepRawMeta } from './store/sanitizers.js';

function sanitizeFiltering(raw) {
  const meta = sanitizeStepRawMeta(raw || {});
  return {
    filteredLines: meta.filteredLines,
    filteredChars: meta.filteredChars,
    droppedAnswer: meta.droppedAnswer,
    dropReason: meta.dropReason,
    diagnosticsTruncated: meta.diagnosticsTruncated,
    parserUnknownEvents: meta.parserUnknownEvents,
    parserNonJsonLines: meta.parserNonJsonLines,
  };
}

/** 校验并规范化一份 raw sidecar 记录；读盘时同样走这里，防手工篡改与超限字符串。 */
export function sanitizeRawRecord(raw, { savedAt = nowIso() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redactBoundedText(value, max) : '');
  return {
    schema: 1,
    savedAt:
      typeof raw.savedAt === 'string' && raw.savedAt
        ? redactBoundedText(raw.savedAt, 40)
        : redactBoundedText(savedAt, 40),
    raw: text(raw.raw, MAX_STEP_RAW),
    stderr: text(raw.stderr, MAX_STEP_STDERR),
    rawTruncated: raw.rawTruncated === true,
    stderrTruncated: raw.stderrTruncated === true,
    filtering: sanitizeFiltering(raw.filtering),
  };
}

/**
 * 把 runner 的结果写成 sidecar，并返回可直接放进 step 记录的结构化标记。
 * 写入失败不让整步崩掉：标记 rawSaved=false，界面会走「没有原始输出」的降级提示。
 */
export function persistStepRaw(store, runId, stepId, result = {}) {
  const filtering = sanitizeFiltering(result.filtering);
  const raw = typeof result.raw === 'string' ? result.raw : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const rawTruncated = result.rawTruncated === true || raw.length > MAX_STEP_RAW;
  const stderrTruncated = result.stderrTruncated === true || stderr.length > MAX_STEP_STDERR;
  const hasContent = Boolean(raw || stderr);
  let saved = false;
  if (hasContent && typeof store?.saveStepRaw === 'function') {
    saved =
      store.saveStepRaw(runId, stepId, {
        raw,
        stderr,
        rawTruncated,
        stderrTruncated,
        filtering,
      }) === true;
  }
  const rawSaved = saved;
  const stderrSaved = rawSaved && stderr.length > 0;
  return {
    ...filtering,
    rawSaved,
    rawTruncated,
    stderrSaved,
    stderrTruncated: stderrSaved ? stderrTruncated : false,
  };
}

/** 路由读取入口：优先走 Store；测试里的假 store 没有该方法时降级为缺失。 */
export function readStepRawFrom(store, runId, stepId) {
  if (typeof store?.readStepRaw === 'function') return store.readStepRaw(runId, stepId);
  if (typeof store?.storage?.readRaw === 'function') {
    const result = store.storage.readRaw(runId, stepId);
    if (!result?.ok) return result || { ok: false, reason: 'missing' };
    const data = sanitizeRawRecord(result.data, { savedAt: '' });
    if (!data) return { ok: false, reason: 'corrupt' };
    return { ok: true, data };
  }
  return { ok: false, reason: 'missing' };
}
