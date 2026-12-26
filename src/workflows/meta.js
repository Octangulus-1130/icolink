/**
 * 工作流模板元数据（C-01）。
 *
 * 模板除了图与参数，还需要说明「它适合什么场景、要哪些能力、交付什么、
 * 怎样算验收通过、风险多高、推荐谁来跑、复核策略是什么」。这些字段都是
 * 可选的：旧模板缺字段时给出保守默认，不破坏原有 schema、导入导出与前端
 * 往返。
 *
 * 归一化只做「有界收敛」：超过上限的截断、非法 token 丢弃、枚举回落默认；
 * 校验函数在模板显式带了非法值时报错，供保存接口明确拒绝。
 */

import {
  normalizeReviewIndependence,
  REVIEW_INDEPENDENCE,
  DEFAULT_REVIEW_INDEPENDENCE,
} from '../task-graph/review.js';
import { clampInt } from '../util.js';

export const WORKFLOW_META_LIMITS = Object.freeze({
  maxDescriptionChars: 2000,
  maxDomainChars: 60,
  maxTags: 12,
  maxTagChars: 24,
  maxCapabilities: 8,
  maxCapabilityChars: 40,
  maxDeliverables: 12,
  maxDeliverableChars: 160,
  maxCriteria: 12,
  maxCriterionChars: 240,
  maxRecommendedHarnesses: 8,
  maxHarnessIdChars: 40,
  maxReviewRevisions: 8,
});

export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const DEFAULT_RISK_LEVEL = 'medium';
export const DEFAULT_TEMPLATE_REVIEW_POLICY = Object.freeze({
  required: false,
  independence: DEFAULT_REVIEW_INDEPENDENCE,
  maxRevisions: 1,
});

// 安全 token：能力名与 Harness 推荐名都不允许路径分隔、空白或控制字符。
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_RE, '').trim().slice(0, max);
}

function stringList(raw, maxItems, maxChars) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const one = cleanText(item, maxChars);
    if (one && !out.includes(one)) out.push(one);
    if (out.length >= maxItems) break;
  }
  return out;
}

function tokenList(raw, maxItems, maxChars) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const one = item.trim().slice(0, maxChars);
    if (!one || !TOKEN_RE.test(one)) continue;
    if (!out.includes(one)) out.push(one);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeRiskLevel(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return RISK_LEVELS.includes(value) ? value : DEFAULT_RISK_LEVEL;
}

/**
 * 模板级复核策略：与节点级 reviewPolicy 同名同口径（independence / maxRevisions），
 * 额外增加 required 表示「这个模板要求独立复核」。
 * 兼容字符串简写：none/off → 不强制，required/independent → 强制。
 */
export function normalizeTemplateReviewPolicy(raw) {
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (key === 'none' || key === 'off' || key === 'optional') {
      return { required: false, independence: DEFAULT_REVIEW_INDEPENDENCE, maxRevisions: 1 };
    }
    if (key === 'required' || key === 'independent') {
      return { required: true, independence: DEFAULT_REVIEW_INDEPENDENCE, maxRevisions: 1 };
    }
    return { ...DEFAULT_TEMPLATE_REVIEW_POLICY };
  }
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    required: source.required === true || source.require === true,
    independence: normalizeReviewIndependence(source.independence),
    maxRevisions:
      source.maxRevisions === undefined || source.maxRevisions === null
        ? DEFAULT_TEMPLATE_REVIEW_POLICY.maxRevisions
        : clampInt(source.maxRevisions, 0, WORKFLOW_META_LIMITS.maxReviewRevisions, 1),
  };
}

/** 归一化全部 C-01 字段；缺字段给出默认值。 */
export function normalizeWorkflowMeta(source) {
  const raw = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  return {
    description: cleanText(raw.description, WORKFLOW_META_LIMITS.maxDescriptionChars),
    domain: cleanText(raw.domain, WORKFLOW_META_LIMITS.maxDomainChars),
    tags: stringList(raw.tags, WORKFLOW_META_LIMITS.maxTags, WORKFLOW_META_LIMITS.maxTagChars),
    requiredCapabilities: tokenList(
      raw.requiredCapabilities,
      WORKFLOW_META_LIMITS.maxCapabilities,
      WORKFLOW_META_LIMITS.maxCapabilityChars,
    ),
    expectedDeliverables: stringList(
      raw.expectedDeliverables,
      WORKFLOW_META_LIMITS.maxDeliverables,
      WORKFLOW_META_LIMITS.maxDeliverableChars,
    ),
    acceptanceCriteria: stringList(
      raw.acceptanceCriteria,
      WORKFLOW_META_LIMITS.maxCriteria,
      WORKFLOW_META_LIMITS.maxCriterionChars,
    ),
    riskLevel: normalizeRiskLevel(raw.riskLevel),
    recommendedHarnesses: tokenList(
      raw.recommendedHarnesses,
      WORKFLOW_META_LIMITS.maxRecommendedHarnesses,
      WORKFLOW_META_LIMITS.maxHarnessIdChars,
    ),
    reviewPolicy: normalizeTemplateReviewPolicy(raw.reviewPolicy),
  };
}

function checkText(raw, field, label, max, problems) {
  if (raw[field] === undefined || raw[field] === null) return;
  if (typeof raw[field] !== 'string') {
    problems.push(`模板${label}必须是字符串`);
    return;
  }
  if (raw[field].length > max) problems.push(`模板${label}不能超过 ${max} 个字符`);
  if (CONTROL_RE.test(raw[field])) problems.push(`模板${label}不能包含控制字符`);
}

function checkList(raw, field, label, { maxItems, maxChars, token }, problems) {
  const value = raw[field];
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) {
    problems.push(`模板${label}必须是字符串数组`);
    return;
  }
  if (value.length > maxItems) problems.push(`模板${label}最多 ${maxItems} 项`);
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== 'string' || !item.trim()) {
      problems.push(`模板${label}的每一项都必须是非空字符串`);
      continue;
    }
    if (item.length > maxChars) problems.push(`模板${label}的每一项不能超过 ${maxChars} 个字符`);
    if (token && !TOKEN_RE.test(item.trim())) {
      problems.push(`模板${label}包含不安全的标识：${item.trim().slice(0, 40)}`);
    }
  }
}

/** 校验元数据字段；只校验「显式给出但非法」的值，缺字段按默认合法。 */
export function validateWorkflowMeta(template, problems = []) {
  if (!template || typeof template !== 'object') return problems;
  checkText(template, 'description', '描述', WORKFLOW_META_LIMITS.maxDescriptionChars, problems);
  checkText(template, 'domain', '领域', WORKFLOW_META_LIMITS.maxDomainChars, problems);
  checkList(
    template,
    'tags',
    '标签',
    {
      maxItems: WORKFLOW_META_LIMITS.maxTags,
      maxChars: WORKFLOW_META_LIMITS.maxTagChars,
      token: false,
    },
    problems,
  );
  checkList(
    template,
    'requiredCapabilities',
    '必需能力',
    {
      maxItems: WORKFLOW_META_LIMITS.maxCapabilities,
      maxChars: WORKFLOW_META_LIMITS.maxCapabilityChars,
      token: true,
    },
    problems,
  );
  checkList(
    template,
    'expectedDeliverables',
    '预期交付物',
    {
      maxItems: WORKFLOW_META_LIMITS.maxDeliverables,
      maxChars: WORKFLOW_META_LIMITS.maxDeliverableChars,
      token: false,
    },
    problems,
  );
  checkList(
    template,
    'acceptanceCriteria',
    '验收标准',
    {
      maxItems: WORKFLOW_META_LIMITS.maxCriteria,
      maxChars: WORKFLOW_META_LIMITS.maxCriterionChars,
      token: false,
    },
    problems,
  );
  if (template.riskLevel !== undefined && template.riskLevel !== null) {
    if (typeof template.riskLevel !== 'string' || !RISK_LEVELS.includes(template.riskLevel)) {
      problems.push(`模板风险等级只能是：${RISK_LEVELS.join('、')}`);
    }
  }
  checkList(
    template,
    'recommendedHarnesses',
    '推荐 Harness',
    {
      maxItems: WORKFLOW_META_LIMITS.maxRecommendedHarnesses,
      maxChars: WORKFLOW_META_LIMITS.maxHarnessIdChars,
      token: true,
    },
    problems,
  );
  const policy = template.reviewPolicy;
  if (policy !== undefined && policy !== null) {
    if (typeof policy === 'string') {
      if (!['none', 'off', 'optional', 'required', 'independent'].includes(policy.trim().toLowerCase())) {
        problems.push('模板复核策略取值不合法');
      }
    } else if (typeof policy !== 'object' || Array.isArray(policy)) {
      problems.push('模板复核策略必须是对象');
    } else {
      if (policy.required !== undefined && typeof policy.required !== 'boolean') {
        problems.push('模板复核策略的 required 必须是布尔值');
      }
      if (
        policy.independence !== undefined &&
        !REVIEW_INDEPENDENCE.includes(String(policy.independence).trim().toLowerCase())
      ) {
        problems.push(`模板复核独立性只能是：${REVIEW_INDEPENDENCE.join('、')}`);
      }
      if (policy.maxRevisions !== undefined) {
        const n = Number(policy.maxRevisions);
        if (!Number.isInteger(n) || n < 0 || n > WORKFLOW_META_LIMITS.maxReviewRevisions) {
          problems.push(`模板复核上限必须是 0..${WORKFLOW_META_LIMITS.maxReviewRevisions} 的整数`);
        }
      }
    }
  }
  return problems;
}

/** 只挑元数据字段的快照，用于运行记录的模板快照/版本历史。 */
export function workflowMetaSnapshot(template) {
  return normalizeWorkflowMeta(template);
}
