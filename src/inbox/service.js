/**
 * Phase 4：收件箱（推导 + 有界状态文件 + 统一处置服务）。
 *
 * InboxItem 不是第二套 run 状态：每次列表都从运行/知识/自动化派生，
 * 只把「已读/已忽略/已处置记录」写进有界的 inbox-state.json。
 */
/* eslint-disable complexity -- 六类条目派生与处置分发按类型分支，集中一处便于核对状态与安全校验。 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../security.js';
import { isTerminal } from '../status.js';
import { clampBudgetToCeiling } from '../budget.js';
import { canRecordDecision } from '../decision-gate.js';
import { sanitizeUserDecision } from '../store/sanitizers.js';
import { redactBoundedText } from '../redact-value.js';
import { atomicWriteJson } from '../util.js';

export const INBOX_KINDS = Object.freeze([
  'decision',
  'approval',
  'ask_user',
  'budget',
  'review_human',
  'knowledge_conflict',
  'automation_failure',
]);
const NOTIFICATION_KINDS = new Set(['automation_failure']);
const MAX_ITEMS = 200;
const MAX_STATE_ENTRIES = 500;
const SAFETY_SKIP_CODES = new Set([
  'automation_sandbox_unavailable',
  'automation_full_access_forbidden',
  'automation_reauthorization_required',
]);
const KIND_PRIORITY = {
  decision: 0,
  approval: 1,
  ask_user: 1,
  budget: 2,
  review_human: 3,
  knowledge_conflict: 4,
  automation_failure: 5,
};
const ACTIONS = {
  decision: ['accept', 'modify', 'reject'],
  budget: ['grant', 'deny'],
  approval: ['approve', 'reject'],
  ask_user: ['answer'],
  review_human: ['acknowledge', 'ignore'],
  knowledge_conflict: ['resolve', 'close', 'supersede'],
  automation_failure: ['ignore'],
};
const RUN_ID = /^run_[A-Za-z0-9_-]{4,40}$/;
const TRG_ID = /^trg_[a-z0-9]{8,16}$/;
const NODE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const ENTRY_ID = /^knowledge-\d{1,4}$/;
const ITEM_PATTERNS = [
  ['decision', /^decision:(run_[A-Za-z0-9_-]{4,40})$/],
  ['budget', /^budget:(run_[A-Za-z0-9_-]{4,40})$/],
  ['approval', /^approval:(run_[A-Za-z0-9_-]{4,40}):([A-Za-z0-9_-]{1,40})$/],
  ['ask_user', /^ask_user:(run_[A-Za-z0-9_-]{4,40}):([A-Za-z0-9_-]{1,40})$/],
  ['review_human', /^review_human:(run_[A-Za-z0-9_-]{4,40}):([A-Za-z0-9_-]{1,40})$/],
  ['knowledge_conflict', /^knowledge_conflict:(run_[A-Za-z0-9_-]{4,40}):(knowledge-\d{1,4})$/],
  [
    'automation_failure',
    /^automation_failure:(trg_[a-z0-9]{8,16}):(run_[A-Za-z0-9_-]{4,40}|skip:automation_[a-z_]+)$/,
  ],
];

function clean(value, max = 200) {
  return redactBoundedText(String(value || ''), max);
}

function stateFile(core) {
  const file = core?.store?.file || path.join(core?.dir || process.cwd(), 'sessions.json');
  return path.join(path.dirname(file), 'inbox-state.json');
}

function safeId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 120 &&
    !['__proto__', 'constructor', 'prototype'].includes(id)
  );
}

function emptyState() {
  return { schema: 1, read: Object.create(null), resolved: Object.create(null) };
}

export function loadInboxState(core) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(core), 'utf8'));
    if (!raw || typeof raw !== 'object') return emptyState();
    const out = emptyState();
    const resolvedRaw = raw.resolved && typeof raw.resolved === 'object' ? raw.resolved : {};
    for (const [id, rec] of Object.entries(resolvedRaw).slice(-MAX_STATE_ENTRIES)) {
      if (!safeId(id)) continue;
      if (!rec || typeof rec !== 'object') continue;
      out.resolved[id] = {
        action: clean(rec.action, 20),
        at: clean(rec.at, 40),
      };
    }
    const readRaw = raw.read && typeof raw.read === 'object' ? raw.read : {};
    for (const [id, at] of Object.entries(readRaw).slice(-MAX_STATE_ENTRIES)) {
      if (safeId(id)) out.read[id] = clean(at, 40);
    }
    return out;
  } catch {
    return emptyState();
  }
}

function saveInboxState(core, state) {
  try {
    const file = stateFile(core);
    // 有界：只保留最近 500 条；不存在目录时不创建（由数据目录保证）。
    const resolved = Object.fromEntries(Object.entries(state.resolved).slice(-MAX_STATE_ENTRIES));
    const read = Object.fromEntries(Object.entries(state.read).slice(-MAX_STATE_ENTRIES));
    atomicWriteJson(file, { schema: 1, read, resolved }, 0o600);
  } catch {
    /* 状态写入失败不影响派生读取 */
  }
}

function collectRuns(core, limit = 200, threadId = '') {
  const byId = new Map();
  const add = (run) => {
    if (!run || typeof run !== 'object' || !RUN_ID.test(String(run.id || ''))) return;
    if (threadId && (run.threadId || run.id) !== threadId && run.id !== threadId) return;
    const prev = byId.get(run.id);
    if (
      !prev ||
      String(run.updatedAt || run.createdAt || '') >= String(prev.updatedAt || prev.createdAt || '')
    ) {
      byId.set(run.id, run);
    }
  };
  try {
    const hist = core.store?.historyRuns?.({ limit });
    for (const run of hist?.runs || []) add(run);
  } catch {
    /* ignore */
  }
  try {
    for (const summary of core.store?.list?.(limit, { includeTrials: true }) || []) {
      if (threadId && summary.threadId !== threadId && summary.id !== threadId) {
        continue;
      }
      const full = core.store?.get?.(summary.id) || summary;
      add(full);
    }
  } catch {
    /* ignore */
  }
  try {
    for (const run of core.store?.runs?.values?.() || []) add(run);
  } catch {
    /* ignore */
  }
  return [...byId.values()]
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit);
}

function runMeta(run) {
  // 不带 prompt 原文：收件箱摘要只给可公开的短标识（避免正文/密钥进入列表）。
  const label = clean(run.workflowName || run.origin?.automationName || '', 40);
  const title = label ? `${label} · ${run.id.slice(-6)}` : `运行 ${run.id.slice(-10)}`;
  return {
    threadId: run.threadId || run.id,
    runId: run.id,
    projectId: run.projectId || '',
    title,
    createdAt: run.createdAt || '',
  };
}

function expiredCheck(expiresAt, now) {
  const ms = Date.parse(expiresAt || '');
  return Number.isFinite(ms) && ms > 0 && ms < now;
}

function deriveItems(core, now = Date.now(), threadId = '') {
  const items = [];
  const runs = collectRuns(core, MAX_ITEMS, threadId);
  for (const run of runs) {
    const terminal = isTerminal(run.state);
    const meta = runMeta(run);
    const gate = run.decisionGate;
    if (gate?.pending === true && !terminal && !gate.decision && !gate.cancelled) {
      const expired = expiredCheck(gate.expiresAt, now);
      items.push({
        id: `decision:${run.id}`,
        kind: 'decision',
        state: expired ? 'expired' : 'pending',
        ...meta,
        nodeId: '',
        summary: expired ? '决定已超时（未自动批准/未伪造决定）' : '工作流等待用户决定：接受 / 需修改 / 拒绝',
        createdAt: gate.requestedAt || run.createdAt || '',
        expiresAt: gate.expiresAt || '',
        actions: expired ? [] : ACTIONS.decision,
      });
    }
    if (run.budget?.paused === true && !terminal && (run.budget.policy === 'ask' || !run.budget.policy)) {
      items.push({
        id: `budget:${run.id}`,
        kind: 'budget',
        state: 'pending',
        ...meta,
        nodeId: '',
        summary: '预算用尽，等待授权追加预算或停止',
        createdAt: run.updatedAt || run.createdAt || '',
        expiresAt: '',
        actions: ACTIONS.budget,
      });
    }
    if (!terminal && Array.isArray(run.approvals)) {
      for (const ap of run.approvals.slice(0, 8)) {
        if (!ap || ap.status !== 'pending' || !NODE_ID.test(String(ap.nodeId || ''))) continue;
        const expired = expiredCheck(ap.expiresAt, now);
        items.push({
          id: `approval:${run.id}:${ap.nodeId}`,
          kind: 'approval',
          state: expired ? 'expired' : 'pending',
          ...meta,
          nodeId: ap.nodeId,
          summary: clean(ap.prompt || '等待人工确认', 200),
          createdAt: ap.requestedAt || run.createdAt || '',
          expiresAt: ap.expiresAt || '',
          actions: expired ? [] : ACTIONS.approval,
        });
      }
    }
    if (!terminal && Array.isArray(run.askUsers)) {
      for (const ask of run.askUsers.slice(0, 6)) {
        if (!ask || ask.status !== 'pending' || !NODE_ID.test(String(ask.nodeId || ''))) continue;
        const expired = expiredCheck(ask.expiresAt, now);
        items.push({
          id: `ask_user:${run.id}:${ask.nodeId}`,
          kind: 'ask_user',
          state: expired ? 'expired' : 'pending',
          ...meta,
          nodeId: ask.nodeId,
          summary: clean(ask.question || '等待你的回答', 200),
          createdAt: ask.requestedAt || run.createdAt || '',
          expiresAt: ask.expiresAt || '',
          actions: expired ? [] : ACTIONS.ask_user,
          askOptions: (Array.isArray(ask.options) ? ask.options : []).slice(0, 6).map((option) => ({
            id: clean(option?.id, 24),
            label: clean(option?.label, 120),
          })),
          allowMultiple: ask.allowMultiple === true,
          allowFreeText: ask.allowFreeText !== false,
        });
      }
    }
    const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
    for (const task of tasks.slice(0, 32)) {
      if (!task || task.needsHuman !== true || !NODE_ID.test(String(task.id || ''))) continue;
      items.push({
        id: `review_human:${run.id}:${task.id}`,
        kind: 'review_human',
        state: 'pending',
        ...meta,
        nodeId: task.id,
        summary: `步骤需要人工复核：${clean(task.title || task.id, 120)}`,
        createdAt: run.updatedAt || run.createdAt || '',
        expiresAt: '',
        actions: ACTIONS.review_human,
      });
    }
    let space = null;
    try {
      space = core.orchestrator?.knowledgeOf?.(run.id) || null;
    } catch {
      space = null;
    }
    if (!space) {
      try {
        const rec = core.knowledge?.getRun?.(run.id) || null;
        if (rec && Array.isArray(rec.entries)) space = rec;
      } catch {
        space = null;
      }
    }
    for (const entry of space?.entries || []) {
      if (!entry || entry.conflictState !== 'open' || entry.status === 'superseded') continue;
      if (!ENTRY_ID.test(String(entry.id || ''))) continue;
      items.push({
        id: `knowledge_conflict:${run.id}:${entry.id}`,
        kind: 'knowledge_conflict',
        state: 'pending',
        ...meta,
        nodeId: '',
        summary: `知识冲突待裁决（${clean(entry.kind || entry.type || 'entry', 20)}）`,
        createdAt: entry.updatedAt || entry.createdAt || run.updatedAt || '',
        expiresAt: '',
        actions: ACTIONS.knowledge_conflict,
      });
    }
  }

  let triggers = [];
  try {
    triggers = core.triggers?.all?.() || [];
  } catch {
    triggers = [];
  }
  for (const trigger of triggers) {
    if (!trigger || !TRG_ID.test(String(trigger.id || ''))) continue;
    if (trigger.inboxPolicy?.notifyOnFailure === false) continue;
    if (
      threadId &&
      trigger.stats?.lastThreadId !== threadId &&
      !(trigger.stats?.threadIds || []).includes(threadId)
    ) {
      continue;
    }
    const base = {
      kind: 'automation_failure',
      state: 'pending',
      threadId: trigger.stats?.lastThreadId || '',
      runId: '',
      projectId: trigger.projectId || '',
      automationId: trigger.id,
      nodeId: '',
      title: clean(trigger.name || trigger.id, 80),
      expiresAt: '',
      actions: ACTIONS.automation_failure,
    };
    for (const failure of trigger.stats?.failures || []) {
      if (!failure) continue;
      const key = RUN_ID.test(String(failure.runId || '')) ? failure.runId : 'skip:automation_failed';
      const id = `automation_failure:${trigger.id}:${key}`;
      if (items.some((i) => i.id === id)) continue;
      items.push({
        ...base,
        id,
        runId: RUN_ID.test(String(failure.runId || '')) ? failure.runId : '',
        summary: '自动化运行失败（详情见对应线程）',
        createdAt: failure.at || trigger.updatedAt || '',
      });
    }
    const skipCode = trigger.stats?.lastSkipCode || '';
    if (SAFETY_SKIP_CODES.has(skipCode)) {
      items.push({
        ...base,
        id: `automation_failure:${trigger.id}:skip:${skipCode}`,
        summary: `自动化被安全策略跳过（${skipCode}）`,
        createdAt: trigger.stats?.lastRunAt || trigger.updatedAt || '',
      });
    }
  }
  return items.slice(0, MAX_ITEMS);
}

function applyState(items, state) {
  return items.map((item) => {
    const resolved = Object.hasOwn(state.resolved, item.id) ? state.resolved[item.id] : null;
    const read = Object.hasOwn(state.read, item.id);
    if (resolved) {
      return {
        ...item,
        state: 'resolved',
        actions: [],
        read: true,
        resolvedAt: resolved.at,
        resolution: { action: resolved.action, at: resolved.at },
      };
    }
    return {
      ...item,
      ...(read ? { read: true } : {}),
      actions: item.state === 'pending' ? item.actions : [],
    };
  });
}

export function listInbox(core, query = {}) {
  const stateFilter = query.state === 'all' ? 'all' : 'pending';
  const kind = typeof query.kind === 'string' ? query.kind.trim() : '';
  if (kind && !INBOX_KINDS.includes(kind)) {
    throw new HttpError(400, 'kind 不合法', 'inbox_kind_invalid');
  }
  const projectId = typeof query.projectId === 'string' ? query.projectId.trim() : '';
  if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
    throw new HttpError(400, '项目 ID 不合法', 'project_id_invalid');
  }
  const limitRaw = Number(query.limit ?? 50);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : 50;
  const cursorRaw = String(query.cursor ?? '0');
  const offset = /^\d{1,6}$/.test(cursorRaw) ? Number(cursorRaw) : 0;
  const threadId = typeof query.threadId === 'string' ? query.threadId.trim() : '';
  if (threadId && !/^[A-Za-z0-9_-]{4,60}$/.test(threadId)) {
    throw new HttpError(400, 'threadId 不合法', 'thread_id_invalid');
  }
  const now = Date.now();
  const state = loadInboxState(core);
  let items = applyState(deriveItems(core, now, threadId), state);
  const pendingItems = items.filter((i) => i.state === 'pending');
  const countsByKind = Object.fromEntries(INBOX_KINDS.map((k) => [k, 0]));
  for (const item of pendingItems) countsByKind[item.kind] = (countsByKind[item.kind] || 0) + 1;
  if (kind) items = items.filter((i) => i.kind === kind);
  if (projectId) items = items.filter((i) => i.projectId === projectId);
  if (stateFilter === 'pending') items = items.filter((i) => i.state === 'pending');
  items.sort((a, b) => {
    const p = (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9);
    if (p !== 0) return p;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  const total = items.length;
  const page = items.slice(offset, offset + limit).map((item) => ({
    id: item.id,
    kind: item.kind,
    state: item.state,
    threadId: item.threadId || '',
    runId: item.runId || '',
    nodeId: item.nodeId || '',
    automationId: item.automationId || '',
    projectId: item.projectId || '',
    title: item.title || '',
    summary: item.summary || '',
    createdAt: item.createdAt || '',
    expiresAt: item.expiresAt || '',
    actions: item.actions || [],
    read: item.read === true,
    ...(Array.isArray(item.askOptions) && item.askOptions.length ? { askOptions: item.askOptions } : {}),
    ...(item.kind === 'ask_user'
      ? { allowMultiple: item.allowMultiple === true, allowFreeText: item.allowFreeText !== false }
      : {}),
    ...(item.resolvedAt ? { resolvedAt: item.resolvedAt, resolution: item.resolution } : {}),
  }));
  return {
    items: page,
    countsByKind,
    pending: pendingItems.length,
    total,
    state: stateFilter,
    nextCursor: offset + limit < total ? String(offset + limit) : '',
  };
}

export function inboxCount(core) {
  return listInbox(core, { limit: 1 }).pending;
}

/** 按 itemId 直接查派生项（不受分页限制；MCP 范围校验使用）。 */
export function getInboxItem(core, itemId) {
  const parsed = parseInboxItemId(itemId);
  if (!parsed) return null;
  const now = Date.now();
  const state = loadInboxState(core);
  const items = applyState(deriveItems(core, now), state);
  return items.find((item) => item.id === parsed.id) || null;
}

export function parseInboxItemId(itemId) {
  const raw = typeof itemId === 'string' ? itemId : '';
  if (!raw || raw.length > 140) return null;
  for (const [kind, re] of ITEM_PATTERNS) {
    const m = re.exec(raw);
    if (m) return { kind, id: raw, runId: m[1] || '', target: m[2] || '' };
  }
  return null;
}

function canonicalAction(kind, action) {
  const a = typeof action === 'string' ? action.trim().toLowerCase() : '';
  if (kind === 'decision') {
    if (a === 'accept' || a === 'accepted') return 'accepted';
    if (a === 'modify' || a === 'modified') return 'modified';
    if (a === 'reject' || a === 'rejected') return 'rejected';
    return '';
  }
  return ACTIONS[kind]?.includes(a) ? a : '';
}

function auditResolve(core, detail) {
  try {
    core.audit?.append?.({
      type: 'inbox',
      event: 'inbox.resolved',
      actor: { kind: 'user' },
      scope: { runId: detail.runId || '', projectId: detail.projectId || '' },
      outcome: 'ok',
      detail: {
        itemId: detail.itemId,
        kind: detail.kind,
        action: detail.action,
        reused: detail.reused === true,
        hasNote: detail.hasNote === true,
        ...(detail.automationId ? { automationId: detail.automationId } : {}),
      },
    });
  } catch {
    /* 审计失败不推翻已完成的处置 */
  }
}

export async function resolveInboxItem(core, itemId, body = {}) {
  const parsed = parseInboxItemId(itemId);
  if (!parsed) throw new HttpError(400, '收件箱条目 ID 不合法', 'inbox_item_invalid');
  const state = loadInboxState(core);
  const action = canonicalAction(parsed.kind, body?.action);
  if (!action) throw new HttpError(400, '动作不适用于该收件箱条目', 'inbox_action_invalid');
  const existing = Object.hasOwn(state.resolved, parsed.id) ? state.resolved[parsed.id] : null;
  if (existing) {
    if (existing.action === action) {
      auditResolve(core, {
        itemId: parsed.id,
        kind: parsed.kind,
        action,
        runId: parsed.kind === 'automation_failure' ? '' : parsed.runId,
        reused: true,
      });
      return {
        ok: true,
        reused: true,
        item: {
          id: parsed.id,
          kind: parsed.kind,
          state: 'resolved',
          resolution: { action: existing.action, at: existing.at },
        },
      };
    }
    throw new HttpError(409, '这个收件箱条目已经处置过', 'inbox_already_resolved', {
      resolvedAction: existing.action,
    });
  }
  if (
    body?.action &&
    !NOTIFICATION_KINDS.has(parsed.kind) &&
    parsed.kind !== 'review_human' &&
    ['ignore', 'read', 'delete'].includes(String(body.action).toLowerCase())
  ) {
    // 非通知类不能忽略（阻塞项必须真正解决）；review_human 仅解除人工复核提醒，不改运行状态。
    throw new HttpError(400, '阻塞类收件箱条目不能忽略，必须完成处置', 'inbox_action_invalid');
  }
  const now = Date.now();
  const items = applyState(deriveItems(core, now), state);
  const item = items.find((i) => i.id === parsed.id);
  if (!item) throw new HttpError(404, '收件箱条目不存在或已失效', 'inbox_item_missing');
  if (item.state === 'expired') {
    throw new HttpError(409, '收件箱条目已过期，不会自动批准或伪造决定', 'inbox_item_expired');
  }
  if (item.state !== 'pending') {
    throw new HttpError(409, '收件箱条目当前不可处置', 'inbox_item_not_pending');
  }
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 200) : '';
  let resultPayload = {};
  try {
    if (parsed.kind === 'decision') {
      const existingRun = core.store.get(parsed.runId) || core.store.readSanitized?.(parsed.runId) || null;
      if (!existingRun) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const decision = sanitizeUserDecision({ decision: action, at: new Date().toISOString(), note });
      if (!decision) throw new HttpError(400, '决定不合法', 'decision_invalid');
      const allowed = canRecordDecision(existingRun);
      if (!allowed.ok) throw new HttpError(allowed.status, allowed.error, allowed.code);
      if (!allowed.gated) {
        throw new HttpError(409, '这次运行不在决定闸门等待状态', 'decision_gate_closed');
      }
      if (typeof core.orchestrator?.resolveDecisionGate !== 'function') {
        throw new HttpError(409, '当前服务无法提交决定', 'decision_gate_unavailable');
      }
      const finalRun = await core.orchestrator.resolveDecisionGate(parsed.runId, {
        decision: decision.decision,
        note: decision.note,
      });
      if (!finalRun) throw new HttpError(409, '决定闸门已经结束，请刷新运行状态', 'decision_gate_closed');
      resultPayload = { runId: finalRun.id || parsed.runId };
    } else if (parsed.kind === 'budget') {
      if (action === 'grant') {
        const clamped =
          body?.limits && typeof body.limits === 'object'
            ? clampBudgetToCeiling(core.config?.settings?.budget || {}, { limits: body.limits }).limits || {}
            : {};
        const result = core.orchestrator.grantBudget(parsed.runId, clamped);
        resultPayload = { applied: result?.applied !== false };
      } else {
        core.orchestrator.denyBudget(parsed.runId, note || '用户未授权追加预算');
        resultPayload = { stopped: true };
      }
    } else if (parsed.kind === 'approval') {
      if (typeof core.orchestrator?.resolveApproval !== 'function') {
        throw new HttpError(409, '当前服务不支持人工确认', 'approval_runtime_unavailable');
      }
      const result = core.orchestrator.resolveApproval(parsed.runId, parsed.target, action, note);
      resultPayload = { approval: result.approval, runId: parsed.runId };
    } else if (parsed.kind === 'ask_user') {
      if (typeof core.orchestrator?.resolveAskUser !== 'function') {
        throw new HttpError(409, '当前服务不支持向你提问', 'ask_user_runtime_unavailable');
      }
      const result = core.orchestrator.resolveAskUser(parsed.runId, parsed.target, body);
      resultPayload = { askUser: result.askUser, runId: parsed.runId };
    } else if (parsed.kind === 'knowledge_conflict') {
      if (typeof core.orchestrator?.reviewKnowledge !== 'function') {
        throw new HttpError(409, '当前服务不支持知识裁决', 'knowledge_unavailable');
      }
      const entry = core.orchestrator.reviewKnowledge(parsed.runId, {
        id: parsed.target,
        action,
        content: typeof body?.content === 'string' ? body.content.slice(0, 2000) : '',
        note,
      });
      if (!entry) throw new HttpError(404, '找不到这条知识冲突', 'knowledge_entry_missing');
      resultPayload = { entryId: entry.id, status: entry.status, conflictState: entry.conflictState };
    } else {
      // automation_failure / review_human：仅记录已读/忽略，不改运行状态。
      resultPayload = { acknowledged: true };
    }
  } catch (error) {
    if (error instanceof HttpError && error.status === 409 && error.code === 'approval_expired') {
      throw new HttpError(409, '人工确认已过期', 'inbox_item_expired');
    }
    throw error;
  }
  const at = new Date().toISOString();
  state.resolved[parsed.id] = { action, at };
  if (NOTIFICATION_KINDS.has(parsed.kind)) state.read[parsed.id] = at;
  saveInboxState(core, state);
  auditResolve(core, {
    itemId: parsed.id,
    kind: parsed.kind,
    action,
    runId: parsed.kind === 'automation_failure' ? item.runId || '' : parsed.runId,
    automationId: item.automationId || '',
    projectId: item.projectId || '',
    hasNote: Boolean(note),
  });
  return {
    ok: true,
    reused: false,
    item: {
      id: parsed.id,
      kind: parsed.kind,
      state: 'resolved',
      resolution: { action, at },
    },
    ...resultPayload,
  };
}

export function markInboxRead(core, body = {}) {
  const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === 'string').slice(0, 100) : [];
  const state = loadInboxState(core);
  const at = new Date().toISOString();
  let changed = 0;
  for (const id of ids) {
    const parsed = parseInboxItemId(id);
    if (!parsed || !NOTIFICATION_KINDS.has(parsed.kind)) continue;
    if (Object.hasOwn(state.resolved, id)) continue;
    if (!Object.hasOwn(state.read, id)) {
      state.read[id] = at;
      changed += 1;
    }
  }
  if (changed) saveInboxState(core, state);
  return { ok: true, changed };
}
