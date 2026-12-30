import { clampInt, redact } from '../util.js';

/** 运行中追问/断点续规划元数据：只保留状态与关联 id，不存追问正文。 */
export function sanitizeRunFollowup(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const state = ['interrupted', 'pending', 'continued', 'abandoned'].includes(raw.state)
    ? raw.state
    : raw.draftId
      ? 'pending'
      : 'interrupted';
  const draftId = /^drf_[a-z0-9]{8,16}$/.test(String(raw.draftId || '')) ? String(raw.draftId) : null;
  const newRunId = /^run_[A-Za-z0-9_-]{4,40}$/.test(String(raw.newRunId || '')) ? String(raw.newRunId) : null;
  const threadId = /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(String(raw.threadId || ''))
    ? String(raw.threadId)
    : null;
  const requestId = /^[A-Za-z0-9_.:-]{8,128}$/.test(String(raw.requestId || '')) ? String(raw.requestId) : '';
  const out = {
    state,
    mode: 'continue',
    draftId,
    newRunId,
    threadId,
    requestId,
    completedCount: clampInt(raw.completedCount, 0, 32, 0),
    instructionSummary: text(raw.instructionSummary, 120),
    at: text(raw.at, 40),
  };
  // 半写恢复时 interrupted/abandoned 可以没有草稿；pending/continued 必须绑定有效草稿。
  if (!out.draftId && state !== 'interrupted' && state !== 'abandoned') return null;
  return out;
}
