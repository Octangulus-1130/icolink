/**
 * 批次 8A：有界派活审计（task.assignmentAudit）的白名单清洗与公开摘要。
 *
 * 纪律：
 * - 只保留代码、ID、计数与有界分数/负载，绝不接收任务描述、提示词或输出正文；
 * - 每个任务最多保留最近 32 条；每条候选摘要最多 8 个；
 * - 对外投影只给摘要（不含 candidates 明细）。
 */

import { redact } from '../util.js';
import { bucketKeyOf, normalizeRole } from '../harness-score/policy.js';

export const MAX_ASSIGNMENT_AUDIT = 32;
export const MAX_AUDIT_CANDIDATES = 8;
export const MAX_PUBLIC_AUDIT = 8;

const controlRe = /[\u0000-\u001f\u007f]/g;

function safeText(value, max) {
  if (typeof value !== 'string') return '';
  return redact(value).replace(controlRe, '').trim().slice(0, max);
}

function safeScore(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.max(-1_000_000, Math.min(1_000_000, n)) * 100) / 100;
}

function safeCount(value, max = 1_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

function safeLoad(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(10_000, Math.floor(n)));
}

function safeCi(raw) {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const lo = safeScore(raw[0]);
  const hi = safeScore(raw[1]);
  if (lo === null || hi === null) return null;
  return [Math.min(lo, hi), Math.max(lo, hi)];
}

function sanitizeCandidate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = safeText(raw.id, 40);
  if (!id) return null;
  return {
    id,
    capScore: safeScore(raw.capScore),
    empScore: safeScore(raw.empScore),
    empLower: safeScore(raw.empLower),
    nEff: safeScore(raw.nEff),
    ci: safeCi(raw.ci),
    load: safeLoad(raw.load),
    rejectedWhy: safeText(raw.rejectedWhy, 80),
  };
}

/** 一条派活审计记录的白名单形状；非法输入返回 null。 */
export function sanitizeAssignmentAuditRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const exploration = raw.exploration === true;
  const candidates = Array.isArray(raw.candidates)
    ? raw.candidates.slice(0, MAX_AUDIT_CANDIDATES).map(sanitizeCandidate).filter(Boolean)
    : [];
  return {
    taskId: safeText(raw.taskId, 40),
    bucket: safeText(raw.bucket, 80),
    role: safeText(raw.role, 20),
    policyVersion: safeText(raw.policyVersion, 40),
    at: safeText(raw.at, 40),
    override: raw.override === 'user' ? 'user' : '',
    chosen: safeText(raw.chosen, 40),
    exploration,
    reasonCode: exploration && raw.reasonCode === 'exploration_sample' ? 'exploration_sample' : '',
    candidateCount: safeCount(raw.candidateCount),
    rejectedCount: safeCount(raw.rejectedCount),
    fallbackFrom: safeText(raw.fallbackFrom, 40),
    candidates,
  };
}

/** 任务级审计数组：最多保留最近 32 条；旧记录缺失时为 []。 */
export function sanitizeAssignmentAudit(raw) {
  if (!Array.isArray(raw)) return [];
  const list = raw.map(sanitizeAssignmentAuditRecord).filter(Boolean);
  return list.length > MAX_ASSIGNMENT_AUDIT ? list.slice(-MAX_ASSIGNMENT_AUDIT) : list;
}

/** 追加一条审计（保持有界，保留最新 32 条）。 */
export function appendAssignmentAudit(existing, record) {
  const base = sanitizeAssignmentAudit(existing);
  const clean = sanitizeAssignmentAuditRecord(record);
  if (!clean) return base;
  const next = [...base, clean];
  return next.length > MAX_ASSIGNMENT_AUDIT ? next.slice(-MAX_ASSIGNMENT_AUDIT) : next;
}

/** 由分配结果构造一条有界审计记录（不含任何任务正文）。 */
// eslint-disable-next-line complexity -- 审计记录逐字段白名单投影，集中一处便于核对隐私边界。
export function makeAssignmentAuditRecord({
  task,
  picked,
  prefer = '',
  ctx = {},
  resolved = {},
  at = '',
} = {}) {
  const ranking = Array.isArray(picked?.ranking) ? picked.ranking : [];
  const rejected = Array.isArray(picked?.rejected) ? picked.rejected : [];
  const rawScores =
    resolved?.scores && typeof resolved.scores === 'object' && !Array.isArray(resolved.scores)
      ? resolved.scores
      : {};
  const firstRequires = Array.isArray(task?.requires)
    ? task.requires.find((item) => typeof item === 'string' && item.trim()) || ''
    : '';
  const role = normalizeRole(task?.role);
  const mode = resolved?.mode || ctx?.mode || 'lead';
  const bucket =
    typeof resolved?.bucket === 'string' && resolved.bucket
      ? resolved.bucket
      : bucketKeyOf(task?.taskType || firstRequires || '', mode, role);
  const harnessId = typeof picked?.harnessId === 'string' ? picked.harnessId : '';
  const exploration = picked?.exploration === true;
  const candidates = ranking.slice(0, MAX_AUDIT_CANDIDATES).map((item) => {
    const card = rawScores[item?.id] || null;
    const lo = safeScore(card?.scoreLower ?? item?.empirical?.scoreLower);
    const hi = safeScore(card?.scoreUpper);
    return {
      id: item?.id,
      capScore: item?.score,
      empScore: item?.empirical?.score ?? card?.score,
      empLower: item?.empirical?.scoreLower ?? card?.scoreLower,
      nEff: item?.empirical?.nEff ?? card?.nEff,
      ci: lo !== null && hi !== null ? [lo, hi] : null,
      load: item?.load,
    };
  });
  const totalCandidates =
    Array.isArray(resolved?.candidates) && resolved.candidates.length
      ? resolved.candidates.length
      : ranking.length + rejected.length;
  return sanitizeAssignmentAuditRecord({
    taskId: task?.id,
    bucket,
    role,
    policyVersion: resolved?.policyVersion || '',
    at,
    override: prefer && harnessId === prefer ? 'user' : '',
    chosen: harnessId,
    exploration,
    reasonCode: exploration ? 'exploration_sample' : '',
    candidateCount: totalCandidates,
    rejectedCount: rejected.length,
    fallbackFrom: '',
    candidates,
  });
}

/** 对外公开摘要：只保留计数/ID/代码类字段，不含候选明细与正文。 */
export function publicAssignmentAuditSummary(raw) {
  const list = sanitizeAssignmentAudit(raw);
  return list.slice(-MAX_PUBLIC_AUDIT).map((item) => ({
    taskId: item.taskId,
    bucket: item.bucket,
    role: item.role,
    policyVersion: item.policyVersion,
    at: item.at,
    override: item.override,
    chosen: item.chosen,
    exploration: item.exploration,
    reasonCode: item.reasonCode,
    candidateCount: item.candidateCount,
  }));
}
