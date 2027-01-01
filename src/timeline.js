/**
 * 批次 6A：协作时间线只读投影（纯函数，无正文）。
 *
 * 从 steps / graph.reviews / events / knowledge 派生「谁在什么时候做了什么、
 * 卡在等什么、复核结论如何、finding 处于什么状态、当前进行到哪一步」。
 * 所有字符串都有界、脱敏并遮蔽绝对路径；不复制 prompt/output/error/描述/摘要/
 * raw/知识正文，只保留角色、状态码、ID 与计数。
 */

import { maskReportText } from './path-redact.js';
import { FINDING_STATUSES, projectRunFindings } from './task-graph/findings.js';

export const TIMELINE_LIMITS = Object.freeze({
  defaultLimit: 50,
  maxLimit: 100,
  maxEntries: 240,
  maxSteps: 240,
  maxReviews: 128,
  maxEvents: 120,
  maxFindingItems: 64,
  maxRoles: 12,
  maxKnowledgeKinds: 16,
});

const KNOWN_ROLES = new Set([
  'maker',
  'checker',
  'verifier',
  'synthesizer',
  'lead',
  'merger',
  'member',
  'user',
  'system',
]);
const ACTIVE_STATES = new Set(['PENDING', 'QUEUED', 'RUNNING', 'RETRYING']);
const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const REVIEW_VERDICTS = new Set(['PASS', 'REQUEST_CHANGES', 'REJECT', 'UNREVIEWED']);

function cleanText(value, max = 80) {
  if (typeof value !== 'string') return '';
  return maskReportText(value, { max });
}

function idOf(value, max = 40) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !/^[A-Za-z0-9_.:-]{1,80}$/.test(raw)) return '';
  return raw.slice(0, max);
}

function codeOf(value, max = 40) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !/^[A-Za-z0-9_.:-]{1,64}$/.test(raw)) return '';
  return raw.slice(0, max);
}

function isoOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  return new Date(at).toISOString();
}

function clampInt(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function statusOf(value, fallback = 'UNKNOWN') {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z_]{1,24}$/.test(upper) ? upper : fallback;
}

function gameRoleOf(value, fallback = 'member') {
  const role = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (role === 'worker') return 'maker';
  if (role === 'planner') return 'lead';
  if (role === 'synthesis') return 'synthesizer';
  return KNOWN_ROLES.has(role) ? role : fallback;
}

function inferRole(step, task) {
  const role = gameRoleOf(step?.role, '');
  if (role && role !== 'member') return role;
  const label = String(step?.label || '');
  if (/复核|审查/.test(label)) return 'checker';
  if (/汇总|总结/.test(label)) return 'synthesizer';
  if (/拆解|规划/.test(label)) return 'lead';
  if (task || step?.taskId) return 'maker';
  return 'member';
}

function stepEntry(step, task, index) {
  if (!step || typeof step !== 'object') return null;
  const stepId = idOf(step.id);
  const attempt = clampInt(step.attempt, 1, 16, 1);
  const waitingOn = step.waitingOn === 'lane' || step.waitingOn === 'slot' ? step.waitingOn : null;
  return {
    id: `step:${stepId || index}`,
    kind: 'step',
    action: 'step',
    at: isoOf(step.startedAt) || isoOf(step.stateAt) || isoOf(step.endedAt),
    endedAt: isoOf(step.endedAt),
    role: inferRole(step, task),
    status: statusOf(step.state, 'PENDING'),
    taskId: idOf(step.taskId),
    stepId,
    harnessId: idOf(step.harnessId),
    round: clampInt(step.round, 1, 999, 1),
    attempt,
    waitingOn,
    retry: attempt > 1 || Boolean(step.retryOf),
    deliverable: step.deliverable !== false,
    superseded: Boolean(step.supersededBy),
    reason: codeOf(step.reason),
    title: cleanText(task?.title || '', 80),
  };
}

function reviewEntry(review, task, taskIndex, index) {
  if (!review || typeof review !== 'object') return null;
  const taskId = idOf(task?.id);
  const verdictRaw = statusOf(review.status || review.verdict, 'UNREVIEWED');
  const verdict = REVIEW_VERDICTS.has(verdictRaw) ? verdictRaw : 'UNREVIEWED';
  const revision = clampInt(review.revision, 0, 999, 0);
  const issues = Array.isArray(review.issues) ? review.issues : [];
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const high = [...issues, ...findings].filter(
    (item) => String(item?.severity || '').toLowerCase() === 'high',
  ).length;
  return {
    id: `review:${taskId || taskIndex}:${revision}:${index}`,
    kind: 'review',
    action: 'review',
    at: isoOf(review.at),
    endedAt: null,
    role: 'checker',
    status: verdict,
    taskId,
    stepId: '',
    harnessId: idOf(review.reviewerHarnessId || review.reviewerId || ''),
    round: 1,
    attempt: 1,
    revision,
    waitingOn: null,
    retry: revision > 0,
    reason: codeOf(review.reasonCode),
    title: cleanText(task?.title || '', 80),
    counts: {
      issues: Math.min(issues.length, 999),
      findings: Math.min(findings.length, 999),
      high: Math.min(high, 999),
    },
  };
}

function eventEntry(event, index, taskTitleOf) {
  if (!event || typeof event !== 'object') return null;
  const code = codeOf(event.code);
  if (code === 'assignment.decided') {
    const harnessId = idOf(event.harnessId || '');
    const reasonCode = codeOf(event.reason || event.action);
    return {
      id: `event:${clampInt(event.seq, 0, 1_000_000_000, index)}`,
      kind: 'event',
      action: 'assignment',
      at: isoOf(event.at),
      endedAt: null,
      role: 'lead',
      status: harnessId ? 'DECIDED' : 'NO_CANDIDATE',
      taskId: idOf(event.taskId),
      stepId: '',
      harnessId,
      round: 1,
      attempt: clampInt(event.attempt, 0, 16, 0),
      waitingOn: null,
      retry: false,
      reason: reasonCode,
      actionCode: codeOf(event.action),
      count: clampInt(event.count, 0, 1_000_000, 0),
      title: cleanText(taskTitleOf(idOf(event.taskId)), 80),
    };
  }
  if (code === 'review.finding') {
    const manual = event.origin === 'manual' || event.action === 'decision';
    return {
      id: `event:${clampInt(event.seq, 0, 1_000_000_000, index)}`,
      kind: 'event',
      action: 'finding',
      at: isoOf(event.at),
      endedAt: null,
      role: manual ? 'user' : gameRoleOf(event.role, 'checker'),
      status: statusOf(event.status, 'OPEN'),
      fromStatus: statusOf(event.fromStatus || '', ''),
      taskId: idOf(event.taskId),
      stepId: '',
      harnessId: idOf(event.harnessId || ''),
      findingId: idOf(event.findingId),
      severity: codeOf(String(event.severity || '').toLowerCase(), 12),
      category: codeOf(event.category, 24),
      round: 1,
      attempt: 1,
      revision: clampInt(event.revision, 0, 999, 0),
      waitingOn: null,
      retry: false,
      actionCode: manual ? 'decision' : 'transition',
      title: cleanText(taskTitleOf(idOf(event.taskId)), 80),
    };
  }
  return null;
}

function summarizeKnowledge(knowledge) {
  const entries = Array.isArray(knowledge)
    ? knowledge
    : Array.isArray(knowledge?.entries)
      ? knowledge.entries
      : [];
  const counts = new Map();
  let latestAt = null;
  for (const entry of entries.slice(0, 512)) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = codeOf(String(entry.kind || entry.type || 'unknown').toLowerCase(), 24) || 'unknown';
    counts.set(kind, (counts.get(kind) || 0) + 1);
    const at = isoOf(entry.createdAt || entry.updatedAt || entry.at);
    if (at && (!latestAt || at > latestAt)) latestAt = at;
  }
  const kinds = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TIMELINE_LIMITS.maxKnowledgeKinds)
    .map(([kind, count]) => ({ kind, count }));
  return { total: entries.length, kinds, latestAt };
}

function summarizeFindings(run) {
  let projection = null;
  try {
    projection = projectRunFindings(run);
  } catch {
    projection = null;
  }
  const counts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
  if (projection?.counts) {
    for (const status of FINDING_STATUSES) counts[status] = Number(projection.counts[status]) || 0;
  }
  const rows = Array.isArray(projection?.findings) ? projection.findings : [];
  const items = rows.slice(0, TIMELINE_LIMITS.maxFindingItems).map((row) => ({
    id: idOf(row.id),
    taskId: idOf(row.taskId),
    severity: codeOf(String(row.severity || '').toLowerCase(), 12),
    category: codeOf(row.category, 24),
    status: statusOf(row.status, 'OPEN'),
    baseStatus: statusOf(row.baseStatus || row.status, 'OPEN'),
    firstRevision: clampInt(row.firstRevision, 0, 999, 0),
    lastRevision: clampInt(row.lastRevision, 0, 999, 0),
    occurrences: clampInt(row.occurrences, 1, 100, 1),
    raisedByHarnessId: idOf(row.raisedByHarnessId),
  }));
  return {
    total: Number(projection?.total) || rows.length,
    counts,
    items,
    truncated: (projection?.truncated === true || rows.length > items.length) && items.length > 0,
  };
}

function deriveStage(run, steps, tasks) {
  const state = statusOf(run?.state, 'PENDING');
  if (state === 'COMPLETED') return { phase: 'done', currentStage: 'completed' };
  if (state === 'FAILED' || state === 'TIMED_OUT') return { phase: 'failed', currentStage: 'failed' };
  if (state === 'CANCELLED') return { phase: 'cancelled', currentStage: 'cancelled' };
  if (tasks.some((task) => task && task.needsHuman === true)) {
    return { phase: 'waiting', currentStage: 'waiting_human' };
  }
  if (steps.some((step) => step && (step.state === 'QUEUED' || step.waitingOn))) {
    return { phase: 'waiting', currentStage: 'queued' };
  }
  const running = steps.filter((step) => step && step.state === 'RUNNING');
  if (running.length) {
    const roles = new Set(running.map((step) => inferRole(step, null)));
    const currentStage = roles.has('checker')
      ? 'reviewing'
      : roles.has('verifier')
        ? 'verifying'
        : roles.has('synthesizer')
          ? 'synthesizing'
          : roles.has('lead')
            ? 'planning'
            : 'executing';
    return { phase: 'active', currentStage };
  }
  if (state === 'PENDING') return { phase: 'pending', currentStage: 'starting' };
  if (!steps.length && !tasks.length) return { phase: 'active', currentStage: 'executing' };
  if (TERMINAL_STATES.has(state)) return { phase: 'done', currentStage: 'completed' };
  return { phase: 'active', currentStage: ACTIVE_STATES.has(state) ? 'executing' : 'starting' };
}

function deriveWaitingOn(steps) {
  const waiting = steps.filter(
    (step) => step && (step.waitingOn === 'lane' || step.waitingOn === 'slot') && step.state === 'QUEUED',
  );
  if (!waiting.length) return null;
  const slot = waiting.find((step) => step.waitingOn === 'slot');
  const kind = slot ? 'slot' : 'lane';
  return { kind, count: waiting.filter((step) => step.waitingOn === kind).length };
}

/**
 * 构建完整时间线投影（页面分页由路由层切片）。
 *
 * @param {object} run
 * @param {{knowledge?: object|Array|null}} [options]
 */
// eslint-disable-next-line complexity -- 从步骤/复核/事件/知识派生并按时间排序，集中一处便于核对顺序。
export function buildTimeline(run, { knowledge = null } = {}) {
  const source = run && typeof run === 'object' ? run : {};
  const tasks = Array.isArray(source.graph?.tasks)
    ? source.graph.tasks.slice(0, 32).filter((task) => task && typeof task === 'object')
    : [];
  const taskById = new Map();
  for (const task of tasks) {
    const id = idOf(task.id);
    if (id) taskById.set(id, task);
  }
  const taskTitleOf = (taskId) => taskById.get(taskId)?.title || '';
  const steps = Array.isArray(source.steps)
    ? source.steps.slice(0, TIMELINE_LIMITS.maxSteps).filter((step) => step && typeof step === 'object')
    : [];
  const entries = [];
  let order = 0;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const entry = stepEntry(step, taskById.get(idOf(step.taskId)), index);
    if (entry) entries.push({ ...entry, _order: (order += 1) });
  }
  let reviewCount = 0;
  for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
    const task = tasks[taskIndex];
    const reviews = Array.isArray(task.reviews) ? task.reviews.slice(-8) : [];
    for (let index = 0; index < reviews.length; index += 1) {
      if (reviewCount >= TIMELINE_LIMITS.maxReviews) break;
      const entry = reviewEntry(reviews[index], task, taskIndex, index);
      if (!entry) continue;
      reviewCount += 1;
      entries.push({ ...entry, _order: (order += 1) });
    }
  }
  const events = Array.isArray(source.events) ? source.events.slice(-TIMELINE_LIMITS.maxEvents) : [];
  for (let index = 0; index < events.length; index += 1) {
    const entry = eventEntry(events[index], index, taskTitleOf);
    if (entry) entries.push({ ...entry, _order: (order += 1) });
  }
  const knowledgeSummary = summarizeKnowledge(knowledge);
  if (knowledgeSummary.total > 0) {
    entries.push({
      id: 'knowledge:summary',
      kind: 'knowledge',
      action: 'handoff',
      at: knowledgeSummary.latestAt,
      endedAt: null,
      role: 'member',
      status: 'AVAILABLE',
      taskId: '',
      stepId: '',
      harnessId: '',
      round: 1,
      attempt: 1,
      waitingOn: null,
      retry: false,
      count: knowledgeSummary.total,
      title: '',
      _order: (order += 1),
    });
  }
  const ordered = entries
    .map((entry) => {
      const time = entry.at ? Date.parse(entry.at) : NaN;
      return { entry, time: Number.isFinite(time) ? time : Number.POSITIVE_INFINITY };
    })
    .sort((a, b) => a.time - b.time || a.entry._order - b.entry._order)
    .map((item) => {
      const { _order: _ignored, ...rest } = item.entry;
      return rest;
    });
  const truncatedEntries = ordered.length > TIMELINE_LIMITS.maxEntries;
  const boundedEntries = truncatedEntries ? ordered.slice(-TIMELINE_LIMITS.maxEntries) : ordered;
  const roleCounts = new Map();
  for (const entry of boundedEntries) {
    const role = entry.role || 'member';
    roleCounts.set(role, (roleCounts.get(role) || 0) + 1);
  }
  const roles = [...roleCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TIMELINE_LIMITS.maxRoles)
    .map(([role, count]) => ({ role, count }));
  const findings = summarizeFindings(source);
  const stage = deriveStage(source, steps, tasks);
  const waitingOn = deriveWaitingOn(steps);
  return {
    runId: idOf(source.id || '', 60),
    state: statusOf(source.state, 'PENDING'),
    outcome: typeof source.outcome === 'string' ? codeOf(source.outcome, 20) || null : null,
    phase: stage.phase,
    currentStage: stage.currentStage,
    waitingOn,
    counts: {
      entries: boundedEntries.length,
      steps: Math.min(steps.length, TIMELINE_LIMITS.maxSteps),
      reviews: reviewCount,
      tasks: tasks.length,
      events: Math.min(events.length, TIMELINE_LIMITS.maxEvents),
      knowledge: knowledgeSummary.total,
      findings: findings.total,
    },
    roles,
    findings,
    knowledge: {
      total: knowledgeSummary.total,
      kinds: knowledgeSummary.kinds,
    },
    entries: boundedEntries,
    totalEntries: boundedEntries.length,
    truncated: truncatedEntries || findings.truncated === true,
  };
}
