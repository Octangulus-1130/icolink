/** 任务失败历史的有界脱敏投影（最多 8 条；落盘与公开快照共用）。 */

import { clampInt, redact } from '../util.js';

export const MAX_TASK_HISTORY = 8;

export function sanitizeTaskHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  return raw
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .slice(-MAX_TASK_HISTORY)
    .map((item) => ({
      attempt: clampInt(item.attempt, 0, 100, 0),
      revision: clampInt(item.revision, 0, 32, 0),
      harnessId: text(item.harnessId, 40),
      error: text(item.error, 120),
      kind: text(item.kind, 20),
      retryable: item.retryable === true,
      reason: text(item.reason, 120),
      at: text(item.at, 40),
    }));
}
