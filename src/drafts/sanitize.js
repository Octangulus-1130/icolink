import { DRAFT_ID_RE, TURN_ID_RE, THREAD_ID_RE, DRAFT_LIMITS, publicPlanner } from './schema.js';
import { semanticHash } from './hash.js';

const RUN_RE = /^run_[A-Za-z0-9_-]{4,40}$/;

export function deriveDraftStatus(draft, { runExists = null, runState = '' } = {}) {
  if (!draft) return 'draft';
  if (draft.abandonedAt) return 'abandoned';
  if (draft.consumedByRunId) {
    const exists = typeof runExists === 'function' ? runExists(draft.consumedByRunId) : true;
    if (exists || runState) return 'consumed';
  }
  if (draft.confirmedHash && draft.confirmedRevision) {
    const hash = semanticHash(draft);
    const record = (draft.confirmations || []).find(
      (item) => item.revision === draft.confirmedRevision && item.hash === draft.confirmedHash,
    );
    if (draft.confirmedHash === hash && record && record.revision <= draft.revision) return 'confirmed';
    if (draft.confirmedRevision !== null) return 'modified';
  }
  if (draft.confirmedRevision !== null) return 'modified';
  return 'draft';
}

/* eslint-disable complexity -- 草稿/线程对外投影按白名单逐字段构造。 */
export function publicDraft(draft, options = {}) {
  if (!draft || typeof draft !== 'object') return null;
  const status = options.status || deriveDraftStatus(draft, options);
  return {
    schema: draft.schema,
    graphVersion: draft.graphVersion,
    id: draft.id,
    threadId: draft.threadId,
    turnId: draft.turnId,
    turn: draft.turn,
    revision: draft.revision,
    source: draft.source,
    status,
    title: draft.title,
    prompt: draft.prompt,
    graph: { tasks: draft.graph?.tasks ? draft.graph.tasks.map((node) => ({ ...node })) : [] },
    defaults: draft.defaults ? JSON.parse(JSON.stringify(draft.defaults)) : null,
    params: Array.isArray(draft.params) ? draft.params.map((p) => ({ ...p })) : [],
    promptTemplate: draft.promptTemplate || '',
    rationale: draft.rationale ? JSON.parse(JSON.stringify(draft.rationale)) : null,
    planner: publicPlanner(draft.planner),
    followup: draft.followup ? JSON.parse(JSON.stringify(draft.followup)) : null,
    permissions: { fullAccess: draft.permissions?.fullAccess === true },
    confirmedRevision: draft.confirmedRevision ?? null,
    confirmedHash: draft.confirmedHash ?? null,
    confirmedAt: draft.confirmedAt ?? null,
    confirmedBy: draft.confirmedBy ?? null,
    confirmations: Array.isArray(draft.confirmations)
      ? draft.confirmations.map((item) => ({
          revision: item.revision,
          hash: item.hash,
          confirmedBy: item.confirmedBy,
          confirmedAt: item.confirmedAt,
          runId: item.runId || null,
          consumedAt: item.consumedAt || null,
        }))
      : [],
    consumedByRunId: draft.consumedByRunId ?? null,
    consumedByRunIds: Array.isArray(draft.consumedByRunIds) ? [...draft.consumedByRunIds] : [],
    abandonedAt: draft.abandonedAt ?? null,
    derivedFromDraftId: draft.derivedFromDraftId ?? null,
    templateId: draft.templateId ?? null,
    templateVersion: draft.templateVersion ?? null,
    history: Array.isArray(draft.history) ? draft.history.map((item) => ({ ...item })) : [],
    target: draft.target
      ? {
          projectId: draft.target.projectId || '',
          cwd: draft.target.cwd || '',
          workspace: draft.target.workspace || '',
          models: { ...(draft.target.models || {}) },
          imports: [...(draft.target.imports || [])],
          dependsOnRuns: [...(draft.target.dependsOnRuns || [])],
        }
      : null,
    materials: Array.isArray(draft.materials) ? draft.materials.map((m) => ({ ...m })) : [],
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
  };
}

export function publicTurn(turn) {
  if (!turn || typeof turn !== 'object') return null;
  return {
    id: turn.id,
    turn: turn.turn,
    promptChars: turn.promptChars || 0,
    status: turn.status || 'draft',
    draftId: turn.draftId || null,
    runId: turn.runId || null,
    createdAt: turn.createdAt || null,
    updatedAt: turn.updatedAt || null,
  };
}

export function publicThread(thread) {
  if (!thread || typeof thread !== 'object') return null;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return {
    id: thread.id,
    title: thread.title || '',
    projectId: thread.projectId || '',
    cwd: thread.cwd || '',
    workspace: thread.workspace || '',
    origin: thread.origin ? { ...thread.origin } : { kind: 'user' },
    activeDraftId: thread.activeDraftId || null,
    latestTurn: thread.latestTurn || 0,
    turnCount: thread.turnCount || turns.length,
    pinned: thread.pinned === true,
    archivedAt: thread.archivedAt || null,
    createdAt: thread.createdAt || null,
    updatedAt: thread.updatedAt || null,
    turns: turns.map(publicTurn),
  };
}

export function publicThreadSummary(thread, { lookupRun = null } = {}) {
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const last = turns[turns.length - 1] || null;
  let state = last ? last.status : 'draft';
  let activeRunId = last?.runId || null;
  if (lookupRun && last?.runId) {
    const run = lookupRun(last.runId);
    if (run) {
      state = run.state || state;
      activeRunId = ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(run.state) ? run.id : null;
    }
  }
  return {
    id: thread.id,
    title: thread.title || '',
    latestTurn: thread.latestTurn || 0,
    state,
    hasDraft: Boolean(thread.activeDraftId),
    draftStatus: last ? last.status : 'draft',
    activeRunId,
    origin: thread.origin ? { ...thread.origin } : { kind: 'user' },
    updatedAt: thread.updatedAt || null,
    createdAt: thread.createdAt || null,
    archivedAt: thread.archivedAt || null,
    projectId: thread.projectId || '',
  };
}

const cleanTitle = (value, max) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';

export function normalizeTurn(raw, now = new Date().toISOString()) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const statuses = ['draft', 'confirmed', 'running', 'completed', 'failed', 'cancelled', 'abandoned'];
  const turnNo =
    Number.isInteger(Number(source.turn)) && Number(source.turn) > 0
      ? Math.min(Number(source.turn), 9999)
      : 1;
  return {
    id: TURN_ID_RE.test(String(source.id || '')) ? source.id : '',
    turn: turnNo,
    promptChars: Number.isInteger(Number(source.promptChars))
      ? Math.min(Math.max(Number(source.promptChars), 0), 20000)
      : 0,
    status: statuses.includes(source.status) ? source.status : 'draft',
    draftId: DRAFT_ID_RE.test(String(source.draftId || '')) ? source.draftId : null,
    runId: RUN_RE.test(String(source.runId || '')) ? source.runId : null,
    createdAt: typeof source.createdAt === 'string' ? source.createdAt.slice(0, 40) : now,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt.slice(0, 40) : now,
  };
}

export function normalizeThread(raw, { id = '', now = new Date().toISOString() } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const threadId = THREAD_ID_RE.test(String(id || ''))
    ? id
    : THREAD_ID_RE.test(String(source.id || ''))
      ? source.id
      : '';
  const originRaw = source.origin && typeof source.origin === 'object' ? source.origin : {};
  const origin = {
    kind: originRaw.kind === 'automation' ? 'automation' : 'user',
    ...(originRaw.kind === 'automation'
      ? {
          automationId: typeof originRaw.automationId === 'string' ? originRaw.automationId.slice(0, 40) : '',
          automationName: cleanTitle(originRaw.automationName, 60),
          triggerId: typeof originRaw.triggerId === 'string' ? originRaw.triggerId.slice(0, 40) : '',
          triggerType: typeof originRaw.triggerType === 'string' ? originRaw.triggerType.slice(0, 20) : '',
        }
      : {}),
  };
  const turns = (Array.isArray(source.turns) ? source.turns : [])
    .slice(-DRAFT_LIMITS.maxTurnsPerThread)
    .map((item) => normalizeTurn(item, now))
    .filter((item) => item.id);
  // 保留的 turn 重新编号/排序，不篡改已有编号
  const latestTurn = Math.max(
    Number(source.latestTurn) || 0,
    turns.reduce((max, item) => Math.max(max, item.turn), 0),
  );
  return {
    id: threadId,
    title: cleanTitle(source.title, 80),
    projectId:
      typeof source.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(source.projectId)
        ? source.projectId
        : '',
    cwd: typeof source.cwd === 'string' ? source.cwd.slice(0, 400) : '',
    workspace: typeof source.workspace === 'string' ? source.workspace.slice(0, 400) : '',
    origin,
    activeDraftId: DRAFT_ID_RE.test(String(source.activeDraftId || '')) ? source.activeDraftId : null,
    latestTurn: Math.min(latestTurn, 9999),
    turnCount: Math.max(Number(source.turnCount) || 0, turns.length),
    pinned: source.pinned === true,
    archivedAt:
      typeof source.archivedAt === 'string' && source.archivedAt ? source.archivedAt.slice(0, 40) : null,
    createdAt: typeof source.createdAt === 'string' ? source.createdAt.slice(0, 40) : now,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt.slice(0, 40) : now,
    turns,
  };
}
