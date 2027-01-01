/**
 * 质量报告的落盘/公开形状（A-03 从 sanitizers.js 抽出，避免继续膨胀）。
 *
 * 规则结论是既成事实，落盘时不重新推导；模型评审只作附加信息保留真实字段
 * （旧形状只有 score/verdict 也兼容），所有自由文本与参数统一脱敏、限长限量。
 */

import { redact } from '../util.js';
import { sanitizeNoteParams, sanitizeReasonItems } from '../note-parts.js';

const QUALITY_VERDICTS = new Set(['ok', 'attention', 'defective']);
const CHECK_LEVELS = new Set(['error', 'warn', 'info']);
const MAX_CHECKS = 40;
const MAX_MODEL_CONTRADICTIONS = 10;

function text(value, max) {
  return redact(typeof value === 'string' ? value : '')
    .slice(0, max)
    .trim();
}

function textList(value, maxItems, maxLength) {
  return Array.isArray(value)
    ? value
        .filter((item) => typeof item === 'string')
        .slice(0, maxItems)
        .map((item) => text(item, maxLength))
        .filter(Boolean)
    : [];
}

/** 递归脱敏并限制参数对象，避免嵌套字符串绕过脱敏或膨胀。 */
export function sanitizeParams(raw, depth = 0) {
  const source = depth === 0 ? sanitizeNoteParams(raw) : raw;
  if (typeof source === 'string') return redact(source).slice(0, 300);
  if (source == null || typeof source === 'number' || typeof source === 'boolean') return source;
  if (depth >= 3) return '';
  if (Array.isArray(source)) {
    return source
      .slice(0, 12)
      .map((item) => sanitizeParams(item, depth + 1))
      .filter((item) => item !== '');
  }
  if (typeof source === 'object') {
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(source)) {
      if (count >= 12) break;
      const name = String(key).slice(0, 40);
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
      // defineProperty 避免 `out[name] =` 触发原型 setter。
      Object.defineProperty(out, name, {
        value: sanitizeParams(value, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      count += 1;
    }
    return out;
  }
  return '';
}

function sanitizeRuleChecks(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checks = (Array.isArray(raw.checks) ? raw.checks : [])
    .filter((check) => check && typeof check === 'object' && typeof check.id === 'string')
    .slice(0, MAX_CHECKS)
    .map((check) => ({
      id: text(check.id, 40),
      level: CHECK_LEVELS.has(check.level) ? check.level : 'error',
      detail: text(check.detail, 400),
      taskId: text(check.taskId, 40),
      params: sanitizeParams(check.params),
    }));
  const countOrUnknown = (value) => {
    if (value == null || value === '') return null;
    return Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : null;
  };
  return {
    checks,
    // 未知计数保留 null，不能把缺失值伪造成 0。
    errors: countOrUnknown(raw.errors),
    warnings: countOrUnknown(raw.warnings),
  };
}

function sanitizeModelReview(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    // null 必须原样保留：Number(null) === 0，会把「没评分」显示成「评分为零」。
    score: raw.score == null ? null : Number.isFinite(Number(raw.score)) ? Number(raw.score) : null,
    verdict: text(raw.verdict, 20),
    coversRequest: raw.coversRequest === true ? true : raw.coversRequest === false ? false : null,
    contradictions: textList(raw.contradictions, MAX_MODEL_CONTRADICTIONS, 300),
    actionable: text(raw.actionable, 600),
    notes: text(raw.notes, 600),
  };
}

/** 质量报告（O-208 / A-03）。规则结论是既成事实，落盘时不重新推导。 */
export function sanitizeQuality(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const reasons = textList(raw.reasons, 20, 240);
  const reasonItems = sanitizeReasonItems(raw.reasonItems).map((item) => ({
    ...item,
    params: sanitizeParams(item.params),
  }));
  return {
    verdict: QUALITY_VERDICTS.has(raw.verdict) ? raw.verdict : 'attention',
    // C3：规则检查固定来自 verifier=rule-checks，不伪造成 Harness 结论。
    verifier: 'rule-checks',
    reasons,
    // 结构化理由（第三轮 B-01）：id + taskId + params，界面按语言拼句。
    reasonItems,
    summary: text(raw.summary, 300),
    // 规则检查明细（A-03）：旧记录没有该字段时为 null，界面可回退 reasons。
    ruleChecks: sanitizeRuleChecks(raw.ruleChecks),
    // 模型评审只作附加信息：保留真实内容，缺了就留 null。
    modelReview: sanitizeModelReview(raw.modelReview),
  };
}
