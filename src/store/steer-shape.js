import { sanitizeSteerText, STEER_LIMITS, STEER_STATUSES } from '../steer.js';

/** 批次 6B：受控插话日志（steerLog）有界白名单清洗；兼容旧 nodeId 记录。 */
export function sanitizeSteerLog(raw) {
  const list = Array.isArray(raw) ? raw.slice(-STEER_LIMITS.maxEntries) : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const textValue = sanitizeSteerText(item.text, { max: STEER_LIMITS.maxText });
    if (!textValue) continue;
    const legacyNode = typeof item.nodeId === 'string' ? item.nodeId.trim().slice(0, 40) : '';
    const rawTarget = typeof item.target === 'string' ? item.target.trim() : '';
    const target = (rawTarget || legacyNode || 'run').slice(0, STEER_LIMITS.maxTarget);
    let status = String(item.status || '');
    if (status === 'cancelled') status = 'discarded';
    if (!STEER_STATUSES.includes(status)) status = 'queued';
    const entry = {
      id:
        typeof item.id === 'string' && item.id.trim()
          ? item.id.trim().slice(0, 40)
          : `steer_${out.length + 1}`,
      at: typeof item.at === 'string' ? item.at.slice(0, 40) : '',
      target,
      text: textValue,
      status,
    };
    if (legacyNode) entry.nodeId = legacyNode;
    if (typeof item.appliedAt === 'string' && item.appliedAt) {
      entry.appliedAt = item.appliedAt.slice(0, 40);
    }
    if (typeof item.appliedStepId === 'string' && item.appliedStepId) {
      entry.appliedStepId = item.appliedStepId.slice(0, 40);
    }
    if (typeof item.reason === 'string' && item.reason.trim()) {
      entry.reason = item.reason.trim().slice(0, 40);
    }
    out.push(entry);
  }
  return out;
}
