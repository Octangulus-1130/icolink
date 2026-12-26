/**
 * D3 工作流模板检索：查询参数解析与有界过滤。
 *
 * 只加可选过滤参数，旧的无参列表响应保持兼容；所有输入都有长度/枚举上限，
 * 过滤只在已经加载到内存的模板摘要上进行，不额外扫描磁盘。
 */

import { RISK_LEVELS } from './meta.js';

export const WORKFLOW_FILTER_LIMITS = Object.freeze({
  query: 100,
  domain: 60,
  tag: 40,
  category: 60,
  risk: 20,
});

function readParam(input, names) {
  if (!input) return '';
  const readOne = (name) => {
    if (typeof input.get === 'function') return input.get(name);
    return input[name] != null ? input[name] : null;
  };
  let fallback = null;
  for (const name of names) {
    const value = readOne(name);
    if (value == null) continue;
    if (String(value).trim()) return value;
    if (fallback == null) fallback = value;
  }
  return fallback == null ? '' : fallback;
}

/** 解析 query/q、domain、risk、tag、category；非法值返回明确错误。 */
export function parseWorkflowFilters(input, { allowCategory = true } = {}) {
  const query = String(readParam(input, ['query', 'q']) || '').trim();
  if (query.length > WORKFLOW_FILTER_LIMITS.query) {
    return {
      ok: false,
      code: 'workflow_filter_invalid',
      error: `query 最长 ${WORKFLOW_FILTER_LIMITS.query} 个字符`,
    };
  }
  const domain = String(readParam(input, ['domain']) || '')
    .trim()
    .toLowerCase();
  if (domain.length > WORKFLOW_FILTER_LIMITS.domain) {
    return {
      ok: false,
      code: 'workflow_filter_invalid',
      error: `domain 最长 ${WORKFLOW_FILTER_LIMITS.domain} 个字符`,
    };
  }
  const tag = String(readParam(input, ['tag']) || '')
    .trim()
    .toLowerCase();
  if (tag.length > WORKFLOW_FILTER_LIMITS.tag) {
    return {
      ok: false,
      code: 'workflow_filter_invalid',
      error: `tag 最长 ${WORKFLOW_FILTER_LIMITS.tag} 个字符`,
    };
  }
  const category = allowCategory
    ? String(readParam(input, ['category']) || '')
        .trim()
        .toLowerCase()
    : '';
  if (category.length > WORKFLOW_FILTER_LIMITS.category) {
    return {
      ok: false,
      code: 'workflow_filter_invalid',
      error: `category 最长 ${WORKFLOW_FILTER_LIMITS.category} 个字符`,
    };
  }
  const riskRaw = String(readParam(input, ['risk', 'riskLevel']) || '')
    .trim()
    .toLowerCase();
  if (riskRaw.length > WORKFLOW_FILTER_LIMITS.risk) {
    return { ok: false, code: 'workflow_filter_invalid', error: 'risk 取值不合法' };
  }
  if (riskRaw && !RISK_LEVELS.includes(riskRaw)) {
    return { ok: false, code: 'workflow_filter_invalid', error: `risk 只能是：${RISK_LEVELS.join('、')}` };
  }
  return { ok: true, filters: { query, domain, risk: riskRaw, tag, category } };
}

function lowerList(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').map((item) => item.toLowerCase())
    : [];
}

/** 模板摘要过滤：query 匹配名称/描述/领域/标签；domain/risk/tag 精确（大小写不敏感）。 */
export function filterWorkflowSummaries(list, rawFilters = {}) {
  const filters = rawFilters && typeof rawFilters === 'object' ? rawFilters : {};
  const query = String(filters.query || '')
    .trim()
    .toLowerCase();
  const domain = String(filters.domain || '')
    .trim()
    .toLowerCase();
  const risk = String(filters.risk || '')
    .trim()
    .toLowerCase();
  const tag = String(filters.tag || '')
    .trim()
    .toLowerCase();
  return (Array.isArray(list) ? list : []).filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (domain && String(item.domain || '').toLowerCase() !== domain) return false;
    if (risk && String(item.riskLevel || 'medium').toLowerCase() !== risk) return false;
    const tags = lowerList(item.tags);
    if (tag && !tags.includes(tag)) return false;
    if (!query) return true;
    const haystack = [
      item.name,
      item.description,
      item.domain,
      ...(Array.isArray(item.tags) ? item.tags : []),
    ]
      .filter((part) => typeof part === 'string')
      .join('\n')
      .toLowerCase();
    return haystack.includes(query);
  });
}
