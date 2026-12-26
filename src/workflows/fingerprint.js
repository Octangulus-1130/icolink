import { createHash } from 'node:crypto';

/**
 * 工作流模板内容指纹（C-03 / C-04）。
 *
 * 只对「设计内容」取哈希：名称、说明、元数据、参数、默认值与图；版本号与
 * createdAt/updatedAt 这类元信息不参与，否则同一份内容另存一次就会得到
 * 不同指纹。对象键按字典序展开，保证跨进程/跨平台稳定。
 */

function canonical(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (item === undefined) continue;
    out[key] = canonical(item);
  }
  return out;
}

/** 取参与指纹的模板设计内容。 */
export function fingerprintContent(template) {
  const source = template && typeof template === 'object' ? template : {};
  const tags = Array.isArray(source.tags) ? source.tags : [];
  return canonical({
    name: source.name || '',
    description: source.description || '',
    domain: source.domain || '',
    // 空 tags 不写进哈希：保持旧模板（无 tags 字段）的历史指纹兼容；
    // 只要标签非空就参与指纹，标签变更不会被当成“内容一致”。
    ...(tags.length ? { tags } : {}),
    requiredCapabilities: Array.isArray(source.requiredCapabilities) ? source.requiredCapabilities : [],
    expectedDeliverables: Array.isArray(source.expectedDeliverables) ? source.expectedDeliverables : [],
    acceptanceCriteria: Array.isArray(source.acceptanceCriteria) ? source.acceptanceCriteria : [],
    riskLevel: source.riskLevel || '',
    recommendedHarnesses: Array.isArray(source.recommendedHarnesses) ? source.recommendedHarnesses : [],
    reviewPolicy: source.reviewPolicy || null,
    params: Array.isArray(source.params) ? source.params : [],
    defaults: source.defaults || null,
    promptTemplate: source.promptTemplate || '',
    graph: source.graph?.tasks ?? source.graph ?? [],
  });
}

/** 64 位十六进制 SHA-256 指纹。 */
export function templateFingerprint(template) {
  return createHash('sha256')
    .update(JSON.stringify(fingerprintContent(template)))
    .digest('hex');
}
