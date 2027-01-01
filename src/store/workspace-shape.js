/**
 * 工作区隔离的数据形状清洗（批次 7 / C2）。
 *
 * 落盘与公开投影共用同一套白名单，核心保证：只允许安全相对路径与哈希，
 * 绝不回传隔离目录绝对路径、任何 `task.workspace.dir` 字段在清洗时直接丢弃。
 */

import { redact } from '../util.js';
import { normalizeRelativePath } from '../storage/workspace-guard.js';
import { normalizeWorkspaceIsolation } from '../workspace-isolation-policy.js';

const HASH_RE = /^[a-f0-9]{64}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const OPS = new Set(['add', 'modify', 'delete']);
const DECISIONS = new Set(['keep-base', 'mark-resolved', 'accept-task']);

const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
const relPath = (value) => {
  if (typeof value !== 'string') return '';
  return normalizeRelativePath(redact(value)) || '';
};
const hashOf = (value) => (typeof value === 'string' && HASH_RE.test(value) ? value : '');
const taskIdOf = (value) => (typeof value === 'string' && TASK_ID_RE.test(value) ? value : '');
const skippedPath = (value) => {
  if (typeof value !== 'string') return '<invalid>';
  const normalized = normalizeRelativePath(redact(value));
  if (normalized) return normalized;
  return value === '<unsafe>' ? '<unsafe>' : '<invalid>';
};

export function sanitizeWorkspaceIsolation(value) {
  return normalizeWorkspaceIsolation(value);
}

function sanitizeChange(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rel = relPath(item.path);
  if (!rel || !OPS.has(item.op)) return null;
  const size = Number(item.size);
  return {
    path: rel,
    op: item.op,
    sha256: item.op === 'delete' ? '' : hashOf(item.sha256),
    size: Number.isFinite(size) && size >= 0 ? Math.min(Math.floor(size), 64 * 1024 * 1024) : 0,
  };
}

function sanitizeSkipped(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  return {
    path: skippedPath(item.path),
    reason: text(item.reason, 40) || 'skipped',
  };
}

export function sanitizeConflictEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rel = skippedPath(item.path);
  const taskId = taskIdOf(item.taskId);
  if (!taskId) return null;
  const otherTaskId = taskIdOf(item.otherTaskId);
  const rollbackErrors = Array.isArray(item.rollbackErrors)
    ? item.rollbackErrors.slice(0, 20).map((entry) => ({
        path: skippedPath(entry?.path),
        reason: text(entry?.reason, 40) || 'restore_failed',
      }))
    : [];
  return {
    path: rel,
    taskId,
    ...(otherTaskId ? { otherTaskId } : {}),
    reason: text(item.reason, 40) || 'conflict',
    baseSha256: hashOf(item.baseSha256),
    taskSha256: hashOf(item.taskSha256),
    ...(hashOf(item.otherSha256) ? { otherSha256: hashOf(item.otherSha256) } : {}),
    currentSha256: hashOf(item.currentSha256),
    ...(rollbackErrors.length ? { rollbackErrors } : {}),
    resolved: item.resolved === true,
  };
}

export function sanitizeTaskWorkspace(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const copied = Array.isArray(raw.copied) ? raw.copied.map(relPath).filter(Boolean).slice(0, 100) : [];
  const skipped = Array.isArray(raw.skipped)
    ? raw.skipped.map(sanitizeSkipped).filter(Boolean).slice(0, 100)
    : [];
  const changeSet = Array.isArray(raw.changeSet)
    ? raw.changeSet.map(sanitizeChange).filter(Boolean).slice(0, 200)
    : [];
  const conflicts = Array.isArray(raw.conflicts)
    ? raw.conflicts.map(sanitizeConflictEntry).filter(Boolean).slice(0, 100)
    : [];
  return {
    baseFingerprint: hashOf(raw.baseFingerprint),
    copied,
    skipped,
    changeSet,
    mergedAt: typeof raw.mergedAt === 'string' && raw.mergedAt ? text(raw.mergedAt, 40) : null,
    mergeInto: 'baseline',
    conflicts,
    truncated: raw.truncated === true,
  };
}

export function sanitizeMergeReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const applied = Array.isArray(raw.applied)
    ? raw.applied
        .map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
          const rel = relPath(item.path);
          const taskId = taskIdOf(item.taskId);
          if (!rel || !taskId || !OPS.has(item.op)) return null;
          return {
            path: rel,
            taskId,
            op: item.op,
            sha256: item.op === 'delete' ? '' : hashOf(item.sha256),
          };
        })
        .filter(Boolean)
        .slice(0, 200)
    : [];
  const conflicts = Array.isArray(raw.conflicts)
    ? raw.conflicts.map(sanitizeConflictEntry).filter(Boolean).slice(0, 100)
    : [];
  const decisions = Array.isArray(raw.decisions)
    ? raw.decisions
        .map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
          const rel = relPath(item.path);
          const taskId = taskIdOf(item.taskId);
          if (!rel || !taskId || !DECISIONS.has(item.action)) return null;
          return {
            path: rel,
            taskId,
            action: item.action,
            note: text(item.note, 200),
            at: text(item.at, 40),
            ...(item.applied === true ? { applied: true } : {}),
            ...(hashOf(item.sha256) ? { sha256: hashOf(item.sha256) } : {}),
          };
        })
        .filter(Boolean)
        .slice(0, 100)
    : [];
  return {
    applied,
    conflicts,
    decisions,
    // 只要还有未解决的冲突就保持 needsHuman；不允许调用方靠把 needsHuman 传 false 掩盖。
    needsHuman: raw.needsHuman === true || conflicts.some((item) => item.resolved !== true),
  };
}
