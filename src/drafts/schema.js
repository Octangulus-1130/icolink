/* eslint-disable complexity, max-lines -- 草稿节点/参数规范化按字段逐项收窄，集中一处便于与契约表对照；含 H2 续规划字段。 */
import { randomBytes } from 'node:crypto';
import { clampInt, redact } from '../util.js';
import { normalizeLimits, normalizePolicy } from '../budget.js';
import { DEFAULT_REVIEW_INDEPENDENCE, normalizeReviewIndependence } from '../task-graph/review.js';
import { WHEN_OPS, isSafePattern } from '../task-graph/schema.js';
import { normalizeAskUserSpec } from '../ask-user.js';
import { nonNegativeNumberOrNull } from '../measure.js';

export const DRAFT_ID_RE = /^drf_[a-z0-9]{8,16}$/;
export const THREAD_ID_RE = /^(thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/;
export const TURN_ID_RE = /^trn_[a-z0-9]{8,16}$/;
export const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
export const CONFIRMED_BY_RE = /^(local-user|automation:(trg_|aut_)[a-z0-9]{8,16})$/;

export const DRAFT_SCHEMA = 1;
export const GRAPH_VERSION = 1;
export const BASE_NODE_KINDS = ['agent', 'verify', 'condition', 'input', 'output', 'join', 'subflow'];
export const COMPOSITE_KINDS = ['panel', 'parallel', 'review', 'loop', 'aggregate'];
export const LOGICAL_EXEC_KINDS = ['switch', 'fan-out', 'approval', 'transform', 'ask_user'];
export const LOGICAL_KINDS = [...BASE_NODE_KINDS, ...COMPOSITE_KINDS, ...LOGICAL_EXEC_KINDS, 'trigger'];
export const KNOWN_NODE_KINDS = new Set(LOGICAL_KINDS);
// Phase 3 解除逻辑节点门控；保留导出以兼容旧测试/引用（为空表示无门控 kind）。
export const PHASE_GATED_KINDS = [];
export const SWITCH_OPS = ['equals', 'contains', 'notContains', 'matches', 'gt', 'gte', 'lt', 'lte'];
export const SWITCH_CASE_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
export const TRANSFORM_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;
export const TRANSFORM_PLACEHOLDER_RE = /^\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}$/;
export const TRANSFORM_PLACEHOLDER_GLOBAL =
  /\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}/g;
export const APPROVAL_TIMEOUT_MIN = 60_000;
export const APPROVAL_TIMEOUT_MAX = 604_800_000;
export const APPROVAL_TIMEOUT_DEFAULT = 1_800_000;
export const MAX_APPROVAL_NODES = 8;
export const PANEL_ROLES = ['proposer', 'red-team', 'participant', 'verifier', 'judge'];
export const PANEL_CONSENSUS = ['all', 'quorum', 'judge', 'until'];
export const TRIGGER_TYPES = ['manual', 'schedule', 'file', 'webhook', 'mcp', 'runComplete', 'github'];
export const RESERVED_NODE_IDS = new Set(['__trigger', '__start', '__end', 'sys']);

export const DRAFT_LIMITS = {
  maxFileBytes: 4 * 1024 * 1024,
  maxDrafts: 100,
  maxDraftBytes: 128 * 1024,
  maxHistoryFiles: 10,
  maxHistoryFileBytes: 128 * 1024,
  maxHistoryBytes: 2 * 1024 * 1024,
  maxThreadsFileBytes: 1 * 1024 * 1024,
  maxThreads: 200,
  maxTurnsPerThread: 100,
  maxNodes: 32,
  maxEdges: 96,
  maxParams: 12,
  maxPromptChars: 8000,
  maxTitleChars: 60,
  maxDescriptionChars: 4000,
  maxConfirmations: 10,
  maxHistoryMeta: 20,
  maxRationaleReasons: 8,
  maxRationaleWarnings: 8,
  maxAssignment: 32,
  maxDraftConfirmHistory: 5,
  maxRevision: 9999,
};

export function newDraftId() {
  return `drf_${randomBytes(6).toString('hex')}`;
}

export function newThreadId() {
  return `thr_${randomBytes(6).toString('hex')}`;
}

export function newTurnId() {
  return `trn_${randomBytes(6).toString('hex')}`;
}

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const cleanTitle = (value, max) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';
const intOr = (value, min, max, fallback) => clampInt(value, min, max, fallback);
const stringList = (value, maxItems, maxLength) => {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const one = item.trim().slice(0, maxLength);
    if (one && !out.includes(one)) out.push(one);
    if (out.length >= maxItems) break;
  }
  return out;
};
const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function normalizePos(raw) {
  if (!isObj(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: intOr(Math.round(x), -100000, 100000, 0),
    y: intOr(Math.round(y), -100000, 100000, 0),
  };
}

function normalizeBudget(raw) {
  if (!isObj(raw)) return null;
  return {
    policy: normalizePolicy(raw.policy, 'stop'),
    limits: normalizeLimits(raw.limits || {}),
  };
}

function normalizeWhen(raw) {
  if (!isObj(raw)) return null;
  const out = {
    ref: str(raw.ref, 40),
    op: raw.op === 'noneOf' || WHEN_OPS.includes(raw.op) ? raw.op : 'contains',
    value: str(raw.value, 200),
    negate: raw.negate === true,
  };
  if (raw.field !== undefined && raw.field !== null && raw.field !== '') out.field = str(raw.field, 40);
  if (out.op === 'noneOf') {
    out.cases = (Array.isArray(raw.cases) ? raw.cases : [])
      .filter((item) => isObj(item))
      .slice(0, 8)
      .map((item) => ({
        op: WHEN_OPS.includes(item.op) ? item.op : 'contains',
        value: str(item.value, 200),
      }));
  }
  return out;
}

function normalizeSwitchCase(raw, index, defaultId) {
  const source = isObj(raw) ? raw : {};
  const id = str(source.id, 32);
  const value =
    typeof source.value === 'number' ? String(source.value).slice(0, 200) : str(source.value, 200);
  return {
    id: id && SWITCH_CASE_ID_RE.test(id) ? id : `case${index + 1}${defaultId ? '' : ''}`,
    op: SWITCH_OPS.includes(source.op) ? source.op : 'equals',
    value,
    to: stringList(source.to, 32, 40),
  };
}

function normalizeSwitchConfig(raw, rawId, fallbackDep) {
  const source = isObj(raw) ? raw : {};
  const on = isObj(source.on) ? source.on : {};
  const casesRaw = Array.isArray(source.cases) ? source.cases.slice(0, 8) : [];
  const cases = casesRaw.map((item, i) => normalizeSwitchCase(item, i));
  return {
    on: {
      ref: str(on.ref, 40) || str(fallbackDep, 40),
      field: str(on.field, 40),
    },
    cases,
    default: str(source.default, 32),
    defaultTo: stringList(source.defaultTo, 32, 40),
    maxBranches: intOr(source.maxBranches, 1, 8, Math.max(1, cases.length || 1)),
  };
}

function normalizeFanOut(raw) {
  const source = isObj(raw) ? raw : {};
  const participants = (Array.isArray(source.participants) ? source.participants.slice(0, 32) : []).map(
    (item) => {
      const p = isObj(item) ? item : {};
      return {
        harnessId: str(p.harnessId, 40),
        title: str(p.title, 60),
        prompt: str(p.prompt, 2000),
      };
    },
  );
  const items = (Array.isArray(source.items) ? source.items.slice(0, 32) : [])
    .filter((item) => ['string', 'number', 'boolean'].includes(typeof item))
    .map((item) => String(item).slice(0, 200));
  const itemVarRaw = typeof source.itemVar === 'string' ? source.itemVar.trim() : '';
  return {
    over: str(source.over, 40),
    participants,
    items,
    itemVar: /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(itemVarRaw) ? itemVarRaw : 'item',
    maxItems: intOr(source.maxItems, 1, 32, 16),
  };
}

function normalizeApproval(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    when: source.when === 'after' ? 'after' : 'before',
    prompt: str(source.prompt, 200) || '请确认是否继续',
    timeoutMs: intOr(source.timeoutMs, APPROVAL_TIMEOUT_MIN, APPROVAL_TIMEOUT_MAX, APPROVAL_TIMEOUT_DEFAULT),
    onTimeout: source.onTimeout === 'complete' ? 'complete' : 'cancel',
  };
}

function normalizeTransform(raw) {
  const source = isObj(raw) ? raw : {};
  const outputs = (Array.isArray(source.outputs) ? source.outputs.slice(0, 8) : [])
    .filter(
      (item) => isObj(item) && typeof item.name === 'string' && TRANSFORM_NAME_RE.test(item.name.trim()),
    )
    .map((item) => ({
      name: item.name.trim().slice(0, 32),
      template: typeof item.template === 'string' ? item.template.slice(0, 500) : '',
    }));
  return { outputs, writeKnowledge: source.writeKnowledge === true };
}

function normalizeSubflowParams(raw) {
  const source = isObj(raw) ? raw : {};
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(source)) {
    if (count >= 12) break;
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 2000);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else continue;
    count += 1;
  }
  return out;
}

function normalizeReviewPolicy(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    maxRevisions: intOr(source.maxRevisions, 0, 8, 1),
    independence: normalizeReviewIndependence(source.independence || DEFAULT_REVIEW_INDEPENDENCE),
    independenceExplicit: source.independenceExplicit === true,
  };
}

function normalizeRetry(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    maxAttempts: intOr(source.maxAttempts, 1, 5, 2),
    fallbackHarness: str(source.fallbackHarness, 40) || null,
    fallbackChain: stringList(source.fallbackChain, 4, 40),
  };
}

function normalizePanelParams(raw, node) {
  const source = isObj(raw) ? raw : {};
  const rawParticipants = Array.isArray(source.participants) ? source.participants.slice(0, 8) : [];
  const participants = rawParticipants.map((item) => {
    const p = isObj(item) ? item : {};
    const role = typeof p.role === 'string' && p.role.trim() ? p.role.trim().slice(0, 20) : 'participant';
    return {
      harnessId: str(p.harnessId, 40),
      role,
      name: str(p.name, 40),
      promptOverride: str(p.promptOverride, 1000),
    };
  });
  const maxRounds = intOr(source.maxRounds, 1, 5, 2);
  const minRounds = intOr(source.minRounds, 1, maxRounds, 1);
  const consensusRaw = isObj(source.consensus) ? source.consensus : {};
  const strategy = PANEL_CONSENSUS.includes(consensusRaw.strategy) ? consensusRaw.strategy : 'all';
  const quorum = Math.floor(Number(consensusRaw.quorum));
  const consensus = {
    strategy,
    quorum: Number.isFinite(quorum) && quorum > 0 ? Math.min(quorum, 8) : strategy === 'quorum' ? 2 : 0,
    untilField: str(consensusRaw.untilField, 40) || 'continue',
  };
  const outputContract = stringList(source.outputContract, 8, 40);
  return {
    topic: str(source.topic, 500) || str(node.description, 500),
    participants,
    maxRounds,
    minRounds,
    consensus,
    outputContract: outputContract.length
      ? outputContract
      : ['position', 'summary', 'evidence', 'openQuestions'],
    readKnowledge: source.readKnowledge !== false,
    writeKnowledge: true,
    finalSynthesizer: str(source.finalSynthesizer, 40),
    independence: normalizeReviewIndependence(source.independence || DEFAULT_REVIEW_INDEPENDENCE),
    budget: normalizeBudget(source.budget),
    timeoutSec: Number(source.timeoutSec) > 0 ? intOr(source.timeoutSec, 10, 3600, 0) : 0,
    maxOutputChars: intOr(source.maxOutputChars, 500, 20000, 8000),
    autoAssign: source.autoAssign === true,
  };
}

function normalizeParallelParams(raw) {
  const source = isObj(raw) ? raw : {};
  const participants = (Array.isArray(source.participants) ? source.participants.slice(0, 8) : []).map(
    (item) => {
      const p = isObj(item) ? item : {};
      return {
        harnessId: str(p.harnessId, 40),
        title: str(p.title, 60),
        prompt: str(p.prompt, 2000),
      };
    },
  );
  return {
    participants,
    aggregate: source.aggregate !== false,
    synthesizerHarness: str(source.synthesizerHarness, 40),
    instruction: str(source.instruction, 2000),
  };
}

function normalizeReviewParams(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    targetId: str(source.targetId, 40),
    reviewerHarness: str(source.reviewerHarness, 40),
    maxRevisions: intOr(source.maxRevisions, 0, 3, 1),
    independence: normalizeReviewIndependence(source.independence || DEFAULT_REVIEW_INDEPENDENCE),
    instruction: str(source.instruction, 1000),
  };
}

function normalizeLoopParams(raw) {
  const source = isObj(raw) ? raw : {};
  const maxIterations = intOr(source.maxIterations, 1, 5, 2);
  const minIterations = intOr(source.minIterations, 1, maxIterations, 1);
  const untilRaw = isObj(source.until) ? source.until : {};
  const bodyRaw = isObj(source.body) && Array.isArray(source.body.tasks) ? source.body.tasks : [];
  const bodyTasks = bodyRaw
    .filter((item) => isObj(item))
    .slice(0, 8)
    .map((item, i) => normalizeNode(item, i));
  const untilOut = {
    refId: str(untilRaw.refId, 40),
    op: untilRaw.op === 'noneOf' || WHEN_OPS.includes(untilRaw.op) ? untilRaw.op : 'contains',
    value: str(untilRaw.value, 200),
    negate: untilRaw.negate === true,
  };
  if (untilRaw.field !== undefined && untilRaw.field !== null && untilRaw.field !== '')
    untilOut.field = str(untilRaw.field, 40);
  if (untilOut.op === 'noneOf') {
    untilOut.cases = (Array.isArray(untilRaw.cases) ? untilRaw.cases : [])
      .filter((item) => isObj(item))
      .slice(0, 8)
      .map((item) => ({
        op: WHEN_OPS.includes(item.op) ? item.op : 'contains',
        value: str(item.value, 200),
      }));
  }
  return {
    maxIterations,
    minIterations,
    until: untilOut,
    body: { tasks: bodyTasks },
  };
}

function normalizeAggregateParams(raw) {
  const source = isObj(raw) ? raw : {};
  const mode = ['all', 'any', 'quorum'].includes(source.mode) ? source.mode : 'all';
  const quorum = Math.floor(Number(source.quorum));
  return {
    mode,
    quorum: Number.isFinite(quorum) && quorum > 0 ? Math.min(quorum, 32) : mode === 'quorum' ? 2 : 0,
    synthesizerHarness: str(source.synthesizerHarness, 40),
    instruction: str(source.instruction, 2000),
    outputContract: stringList(source.outputContract, 8, 40),
  };
}

function normalizeTrigger(raw) {
  const source = isObj(raw) ? raw : {};
  const schedule = isObj(source.schedule) ? source.schedule : {};
  const files = isObj(source.files) ? source.files : {};
  const limits = isObj(source.limits) ? source.limits : {};
  const params = {};
  if (isObj(source.params)) {
    let count = 0;
    for (const [key, value] of Object.entries(source.params)) {
      if (count >= 12) break;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key)) continue;
      if (typeof value === 'string') params[key] = value.slice(0, 200);
      else if (typeof value === 'boolean') params[key] = value;
      else if (typeof value === 'number' && Number.isFinite(value)) params[key] = value;
      else continue;
      count += 1;
    }
  }
  return {
    type: typeof source.type === 'string' ? source.type.trim().slice(0, 20) : 'manual',
    enabled: source.enabled === true,
    schedule: { everySec: intOr(schedule.everySec, 60, 604800, 900) },
    files: {
      paths: stringList(files.paths, 8, 300),
      debounceSec: intOr(files.debounceSec, 0, 300, 30),
      recursive: files.recursive !== false,
    },
    limits: {
      minIntervalSec: intOr(limits.minIntervalSec, 0, 3600, 60),
      maxRunsPerHour: intOr(limits.maxRunsPerHour, 1, 240, 6),
    },
    permissions: {
      fullAccess: false,
      sandboxMode: ['inherit', 'off', 'prefer', 'required'].includes(source.permissions?.sandboxMode)
        ? source.permissions.sandboxMode
        : 'inherit',
    },
    ...(source.budget && typeof source.budget === 'object'
      ? {
          budget: {
            policy: ['stop', 'ask', 'degrade'].includes(source.budget.policy) ? source.budget.policy : 'stop',
            limits:
              source.budget.limits && typeof source.budget.limits === 'object'
                ? { ...source.budget.limits }
                : {},
          },
        }
      : {}),
    ...(source.inboxPolicy && typeof source.inboxPolicy === 'object'
      ? {
          inboxPolicy: {
            onApprovalTimeout: source.inboxPolicy.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
            notifyOnFailure: source.inboxPolicy.notifyOnFailure !== false,
            ...(Number.isFinite(Number(source.inboxPolicy.approvalTimeoutMs))
              ? {
                  approvalTimeoutMs: Math.max(
                    60000,
                    Math.min(604800000, Math.trunc(Number(source.inboxPolicy.approvalTimeoutMs))),
                  ),
                }
              : {}),
          },
        }
      : {}),
    graphPin: source.graphPin === 'latest' ? 'latest' : 'pinned',
    ...(source.runComplete && typeof source.runComplete === 'object'
      ? {
          runComplete: {
            target: {
              ...(typeof source.runComplete.target?.runId === 'string' &&
              /^run_[A-Za-z0-9_-]{4,40}$/.test(source.runComplete.target.runId)
                ? { runId: source.runComplete.target.runId }
                : {}),
              ...(typeof source.runComplete.target?.threadId === 'string' &&
              /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(source.runComplete.target.threadId)
                ? { threadId: source.runComplete.target.threadId }
                : {}),
              ...(typeof source.runComplete.target?.automationId === 'string' &&
              /^(?:trg_|aut_)[a-z0-9]{8,16}$/.test(source.runComplete.target.automationId)
                ? { automationId: source.runComplete.target.automationId }
                : {}),
            },
            onStates: Array.isArray(source.runComplete.onStates)
              ? [
                  ...new Set(
                    source.runComplete.onStates.filter((s) =>
                      ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(s),
                    ),
                  ),
                ].slice(0, 4)
              : ['COMPLETED', 'FAILED', 'TIMED_OUT'],
          },
        }
      : {}),
    params,
  };
}

export function normalizeNode(raw, index = 0) {
  const source = isObj(raw) ? raw : {};
  const rawKind = typeof source.kind === 'string' && source.kind.trim() ? source.kind.trim() : 'agent';
  const kind = (rawKind === 'fanout' ? 'fan-out' : rawKind).slice(0, 24);
  const base = {
    id: str(source.id, 40),
    kind,
    title: cleanTitle(source.title, 60) || `任务 ${index + 1}`,
    description: typeof source.description === 'string' ? source.description.trim().slice(0, 4000) : '',
    assignedHarness: str(source.assignedHarness, 40) || null,
    dependencies: stringList(source.dependencies, 32, 40),
    requires: stringList(source.requires, 9, 20),
    expectedOutput: stringList(source.expectedOutput, 16, 200),
    inputArtifacts: stringList(source.inputArtifacts, 16, 200),
    retryPolicy: normalizeRetry(source.retryPolicy),
    reviewer: str(source.reviewer, 40) || null,
    reviewPolicy: normalizeReviewPolicy(source.reviewPolicy),
    when: normalizeWhen(source.when),
    recoverySafe: source.recoverySafe === true,
    files: stringList(source.files, 16, 200),
    condition: null,
    branch: null,
    joinMode: null,
    joinCount: 0,
    templateId: '',
    position: normalizePos(source.position),
  };
  if (kind === 'condition') {
    const c = isObj(source.condition) ? source.condition : {};
    base.condition = {
      op: c.op === 'noneOf' || WHEN_OPS.includes(c.op) ? c.op : 'contains',
      value: str(c.value, 200),
    };
    if (c.field !== undefined && c.field !== null && c.field !== '') base.condition.field = str(c.field, 40);
    if (base.condition.op === 'noneOf') {
      base.condition.cases = (Array.isArray(c.cases) ? c.cases : [])
        .filter((item) => isObj(item))
        .slice(0, 8)
        .map((item) => ({
          op: WHEN_OPS.includes(item.op) ? item.op : 'contains',
          value: str(item.value, 200),
        }));
    }
  }
  if (kind === 'agent' && isObj(source.branch)) {
    base.branch = { ref: str(source.branch.ref, 40), matches: source.branch.matches !== false };
  }
  if (kind === 'join') {
    const mode = ['all', 'any', 'quorum'].includes(source.joinMode) ? source.joinMode : 'all';
    base.joinMode = mode;
    base.joinCount = mode === 'all' ? 0 : mode === 'any' ? 1 : intOr(source.joinCount, 1, 32, 2);
  }
  if (kind === 'subflow') {
    base.templateId = str(source.templateId, 40);
    base.moduleId = /^mod_[a-z][a-z0-9_]{2,39}$/.test(String(source.moduleId || ''))
      ? String(source.moduleId)
      : '';
    base.params = normalizeSubflowParams(source.params);
  }
  if (kind === 'switch') base.switch = normalizeSwitchConfig(source.switch, source.id, null);
  if (kind === 'fan-out' || (kind === 'agent' && isObj(source.fanOut)))
    base.fanOut = normalizeFanOut(source.fanOut);
  if (kind === 'approval' || (kind === 'agent' && isObj(source.approval))) {
    base.approval = normalizeApproval(source.approval);
  }
  if (kind === 'transform' || (kind === 'agent' && isObj(source.transform))) {
    base.transform = normalizeTransform(source.transform);
  }
  if (COMPOSITE_KINDS.includes(kind)) {
    const rawParams = isObj(source.params) ? source.params : {};
    if (kind === 'panel') base.params = normalizePanelParams(rawParams, source);
    else if (kind === 'parallel') base.params = normalizeParallelParams(rawParams);
    else if (kind === 'review') base.params = normalizeReviewParams(rawParams);
    else if (kind === 'loop') base.params = normalizeLoopParams(rawParams);
    else if (kind === 'aggregate') base.params = normalizeAggregateParams(rawParams);
  }
  if (kind === 'trigger') base.trigger = normalizeTrigger(source.trigger);
  if (kind === 'ask_user') {
    const spec = normalizeAskUserSpec(isObj(source.askUser) ? source.askUser : source);
    base.question = spec.question;
    base.options = spec.options;
    base.allowMultiple = spec.allowMultiple;
    base.allowFreeText = spec.allowFreeText;
    base.recommendedId = spec.recommendedId;
    base.timeoutMs = spec.timeoutMs;
    base.onTimeout = spec.onTimeout;
    // 用户可见节点行统一显示为「向你提问：<问题摘要>」，不暴露内部 id。
    if (!(typeof source.title === 'string' && source.title.trim())) {
      base.title = spec.question ? `向你提问：${spec.question}`.slice(0, 60) : `任务 ${index + 1}`;
    }
    if (!(typeof source.description === 'string' && source.description.trim())) {
      base.description = spec.question.slice(0, 4000);
    }
  }
  return base;
}

function normalizeTarget(raw) {
  const source = isObj(raw) ? raw : {};
  const models = {};
  if (isObj(source.models)) {
    let count = 0;
    for (const [key, value] of Object.entries(source.models)) {
      if (count >= 8) break;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (typeof value !== 'string' || !value.trim()) continue;
      models[str(key, 40)] = value.trim().slice(0, 80);
      count += 1;
    }
  }
  return {
    projectId:
      typeof source.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(source.projectId)
        ? source.projectId
        : '',
    cwd: typeof source.cwd === 'string' ? source.cwd.slice(0, 400) : '',
    workspace: typeof source.workspace === 'string' ? source.workspace.slice(0, 400) : '',
    models,
    imports: stringList(source.imports, 8, 60),
    dependsOnRuns: stringList(source.dependsOnRuns, 8, 60),
  };
}

export function normalizeDefaults(raw) {
  const source = isObj(raw) ? raw : {};
  const harnesses = stringList(source.harnesses, 8, 40);
  const timeout = Number(source.timeoutSec);
  return {
    harnesses,
    mode: 'lead',
    rounds: intOr(source.rounds, 1, 12, 2),
    synthesize: source.synthesize !== false,
    timeoutSec: Number.isFinite(timeout) && timeout > 0 ? intOr(timeout, 10, 3600, 0) : 0,
    budget: normalizeBudget(source.budget),
    // 批次 7：草稿计划可保留工作区隔离覆盖（仅合法值；旧草稿缺省不补）。
    ...(source.workspaceIsolation === 'task' || source.workspaceIsolation === 'shared'
      ? { workspaceIsolation: source.workspaceIsolation }
      : {}),
  };
}

function normalizeParamsDecl(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isObj(item)) continue;
    const name = str(item.name, 32);
    if (!/^[\p{L}_][\p{L}\p{N}_-]{0,31}$/u.test(name) || seen.has(name)) continue;
    if (['__proto__', 'constructor', 'prototype'].includes(name)) continue;
    const type = ['string', 'number', 'boolean', 'enum'].includes(item.type) ? item.type : 'string';
    const options = type === 'enum' ? stringList(item.options, 20, 60) : [];
    if (type === 'enum' && !options.length) continue;
    let pattern = '';
    if (type === 'string' && typeof item.pattern === 'string' && item.pattern.trim()) {
      const candidate = item.pattern.trim().slice(0, 200);
      try {
        new RegExp(candidate);
        pattern = isSafePattern(candidate) ? candidate : '';
      } catch {
        pattern = '';
      }
    }
    let defaultValue = null;
    if (item.default !== undefined && item.default !== null) {
      if (type === 'number' && Number.isFinite(Number(item.default))) defaultValue = Number(item.default);
      else if (type === 'boolean' && typeof item.default === 'boolean') defaultValue = item.default;
      else if (type === 'enum' && options.includes(item.default)) defaultValue = item.default;
      else if (type === 'string') defaultValue = String(item.default).slice(0, 2000) || null;
    }
    seen.add(name);
    out.push({
      name,
      label: cleanTitle(item.label, 40) || name,
      type,
      required: item.required === true,
      default: defaultValue,
      options,
      pattern,
      maxLength: type === 'string' ? intOr(item.maxLength, 1, 2000, 200) : 0,
    });
    if (out.length >= DRAFT_LIMITS.maxParams) break;
  }
  return out;
}

function normalizeRationale(raw) {
  if (!isObj(raw)) return null;
  const reasons = (Array.isArray(raw.reasons) ? raw.reasons : [])
    .filter((item) => isObj(item) && typeof item.code === 'string')
    .slice(0, 8)
    .map((item) => ({ code: str(item.code, 40), text: str(item.text, 200) }));
  const warnings = (Array.isArray(raw.warnings) ? raw.warnings : [])
    .filter((item) => isObj(item) && typeof item.code === 'string')
    .slice(0, 8)
    .map((item) => ({ code: str(item.code, 40), text: str(item.text, 200) }));
  const assignment = (Array.isArray(raw.assignment) ? raw.assignment : [])
    .filter((item) => isObj(item))
    .slice(0, 32)
    .map((item) => ({
      nodeId: str(item.nodeId, 40),
      role: str(item.role, 20) || 'participant',
      harnessId: str(item.harnessId, 40),
      why: str(item.why, 120),
    }));
  const est = isObj(raw.estimates) ? raw.estimates : {};
  const estimates = {
    agentCalls: intOr(est.agentCalls, 0, 999, 0),
    minAgentCalls: intOr(est.minAgentCalls, 0, 999, 0),
    maxAgentCalls: intOr(est.maxAgentCalls, 0, 999, 0),
    planningCalls: intOr(est.planningCalls, 0, 1, 0),
    note: str(est.note, 200),
  };
  return {
    summary: str(raw.summary, 500),
    reasons,
    warnings,
    moduleId: str(raw.moduleId, 40),
    modules: stringList(raw.modules, 4, 40),
    assignment,
    estimates,
  };
}

function normalizePlanner(raw) {
  if (!isObj(raw)) return null;
  const usage = isObj(raw.usage)
    ? (() => {
        const tokens = nonNegativeNumberOrNull(raw.usage.tokens, 1e12);
        const tokensSourceRaw = ['measured', 'estimated', 'unknown'].includes(raw.usage.tokensSource)
          ? raw.usage.tokensSource
          : raw.usage.source === 'measured' || raw.usage.source === 'estimated'
            ? raw.usage.source
            : 'unknown';
        const rawCostSource = ['measured', 'estimated', 'unknown'].includes(raw.usage.costSource)
          ? raw.usage.costSource
          : raw.usage.source === 'measured' || raw.usage.source === 'estimated'
            ? raw.usage.source
            : 'unknown';
        const rawCost = nonNegativeNumberOrNull(raw.usage.costUsd, 1e6);
        const legacyTokenOnlyZero = !raw.usage.costSource && rawCost === 0 && tokens !== null && tokens > 0;
        const costUsd =
          rawCostSource !== 'unknown' && rawCost !== null && !legacyTokenOnlyZero ? rawCost : null;
        return {
          tokens: tokens !== null ? tokens : null,
          costUsd,
          tokensSource: tokens !== null ? tokensSourceRaw : 'unknown',
          costSource: costUsd !== null ? rawCostSource : 'unknown',
        };
      })()
    : null;
  const fallback = isObj(raw.fallback)
    ? {
        from: str(raw.fallback.from, 20) || 'llm',
        reason: str(raw.fallback.reason, 40),
        at: str(raw.fallback.at, 40),
      }
    : null;
  return {
    mode: ['fast-path', 'module', 'llm', 'template', 'blank', 'fallback'].includes(raw.mode)
      ? raw.mode
      : 'fast-path',
    ruleId: str(raw.ruleId, 40) || null,
    moduleIds: stringList(raw.moduleIds, 4, 40),
    harnessId: str(raw.harnessId, 40) || null,
    source: raw.source === 'api' ? 'api' : raw.source === 'local' ? 'local' : null,
    provider: str(raw.provider, 40) || '',
    model: str(raw.model, 80) || '',
    usage,
    durationMs: intOr(raw.durationMs, 0, 600000, 0),
    fallback,
    plannedAt: str(raw.plannedAt, 40) || '',
  };
}

function normalizeConfirmations(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter(
      (item) =>
        isObj(item) &&
        Number.isInteger(Number(item.revision)) &&
        /^[a-f0-9]{64}$/.test(String(item.hash || '')),
    )
    .slice(-DRAFT_LIMITS.maxConfirmations)
    .map((item) => ({
      revision: intOr(item.revision, 1, 9999, 1),
      hash: String(item.hash),
      confirmedBy: CONFIRMED_BY_RE.test(String(item.confirmedBy || ''))
        ? String(item.confirmedBy)
        : 'local-user',
      confirmedAt: str(item.confirmedAt, 40) || '',
      runId: /^run_[A-Za-z0-9_-]{4,40}$/.test(String(item.runId || '')) ? String(item.runId) : null,
      consumedAt: str(item.consumedAt, 40) || null,
      ...(typeof item.requestId === 'string' && item.requestId
        ? { requestId: item.requestId.slice(0, 128) }
        : {}),
    }));
}

function normalizeHistory(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((item) => isObj(item))
    .slice(-DRAFT_LIMITS.maxHistoryMeta)
    .map((item) => ({
      revision: intOr(item.revision, 1, 9999, 1),
      at: str(item.at, 40),
      source: str(item.source, 20) || 'manual',
      summary: str(item.summary, 200),
      hash: /^[a-f0-9]{64}$/.test(String(item.hash || '')) ? String(item.hash) : '',
    }));
}

function normalizeFollowupDraft(raw) {
  if (!isObj(raw)) return null;
  const mode = raw.mode === 'continue' ? 'continue' : raw.mode === 'next_turn' ? 'next_turn' : '';
  if (!mode) return null;
  const completed = (Array.isArray(raw.completed) ? raw.completed : [])
    .filter((item) => isObj(item))
    .slice(0, 24)
    .map((item) => {
      const title = cleanTitle(redact(cleanTitle(item.title, 60)), 60);
      const summary = cleanTitle(redact(cleanTitle(item.summary, 800)), 800);
      if (!title && !summary) return null;
      return {
        id: str(item.id, 40),
        title: title || str(item.id, 40),
        harnessId: str(item.harnessId, 40),
        summary,
        artifacts: stringList(item.artifacts, 6, 80).map((one) => cleanTitle(redact(one), 80)),
      };
    })
    .filter(Boolean);
  const requestId = /^[A-Za-z0-9_.:-]{8,128}$/.test(String(raw.requestId || '')) ? String(raw.requestId) : '';
  return {
    mode,
    sourceRunId: /^run_[A-Za-z0-9_-]{4,40}$/.test(String(raw.sourceRunId || ''))
      ? String(raw.sourceRunId)
      : '',
    sourceDraftId: DRAFT_ID_RE.test(String(raw.sourceDraftId || '')) ? String(raw.sourceDraftId) : '',
    requestId,
    completedCount: intOr(raw.completedCount, 0, 32, completed.length),
    completed,
    originalPrompt: cleanTitle(redact(cleanTitle(raw.originalPrompt, 1200)), 1200),
    instructionSummary: cleanTitle(redact(cleanTitle(raw.instructionSummary, 200)), 200),
    fallback: str(raw.fallback, 60),
    at: str(raw.at, 40),
  };
}

/** 把任意输入收成 DraftGraph 规范形状（不含派生字段 status/graphView/validation）。 */
export function normalizeDraft(raw, { id = '', now = new Date().toISOString() } = {}) {
  const source = isObj(raw) ? raw : {};
  const rawTasks = Array.isArray(source.graph?.tasks) ? source.graph.tasks : [];
  const tasks = rawTasks.slice(0, 64).map((item, index) => normalizeNode(item, index));
  const sourceKind = ['auto-plan', 'user-edit', 'template', 'blank', 'run-snapshot', 'legacy'].includes(
    source.source,
  )
    ? source.source
    : 'auto-plan';
  const draftId = DRAFT_ID_RE.test(String(id || ''))
    ? id
    : DRAFT_ID_RE.test(String(source.id || ''))
      ? source.id
      : '';
  const materials = (Array.isArray(source.materials) ? source.materials : []).slice(0, 12).map((item) => {
    const m = isObj(item) ? item : {};
    return {
      path: str(m.path, 400),
      name: str(m.name, 200),
      sha256: str(m.sha256, 64),
      textPath: str(m.textPath, 400),
      textStatus: str(m.textStatus, 40),
      kind: str(m.kind, 40),
      mediaCategory: str(m.mediaCategory, 40),
      mediaType: str(m.mediaType, 80),
    };
  });
  return {
    schema: Number.isInteger(Number(source.schema)) ? Number(source.schema) : DRAFT_SCHEMA,
    graphVersion: Number.isInteger(Number(source.graphVersion)) ? Number(source.graphVersion) : GRAPH_VERSION,
    id: draftId,
    threadId: typeof source.threadId === 'string' ? source.threadId.slice(0, 60) : '',
    turnId: typeof source.turnId === 'string' ? source.turnId.slice(0, 60) : '',
    turn: intOr(source.turn, 1, 9999, 1),
    revision: intOr(source.revision, 1, 9999, 1),
    source: sourceKind,
    title: cleanTitle(source.title, 60),
    prompt: typeof source.prompt === 'string' ? source.prompt.trim().slice(0, 8000) : '',
    graph: { tasks },
    defaults: normalizeDefaults(source.defaults),
    params: normalizeParamsDecl(source.params),
    promptTemplate: typeof source.promptTemplate === 'string' ? source.promptTemplate.slice(0, 8000) : '',
    rationale: normalizeRationale(source.rationale),
    planner: normalizePlanner(source.planner),
    followup: normalizeFollowupDraft(source.followup),
    // G2.3：草稿只记录「本次申请完全访问」的意图（唯一来源是输入区勾选后的显式请求）；
    // 真正授权在确认运行时由 runDraft 再次校验全局允许 + 显式确认。
    permissions: { fullAccess: source.permissions?.fullAccess === true },
    confirmedRevision:
      Number.isInteger(Number(source.confirmedRevision)) && Number(source.confirmedRevision) > 0
        ? intOr(source.confirmedRevision, 1, 9999, 1)
        : null,
    confirmedHash: /^[a-f0-9]{64}$/.test(String(source.confirmedHash || ''))
      ? String(source.confirmedHash)
      : null,
    confirmedAt: str(source.confirmedAt, 40) || null,
    confirmedBy: CONFIRMED_BY_RE.test(String(source.confirmedBy || '')) ? String(source.confirmedBy) : null,
    confirmations: normalizeConfirmations(source.confirmations),
    consumedByRunId: /^run_[A-Za-z0-9_-]{4,40}$/.test(String(source.consumedByRunId || ''))
      ? String(source.consumedByRunId)
      : null,
    consumedByRunIds: (Array.isArray(source.consumedByRunIds) ? source.consumedByRunIds : [])
      .filter((runId) => /^run_[A-Za-z0-9_-]{4,40}$/.test(String(runId)))
      .slice(-DRAFT_LIMITS.maxDraftConfirmHistory),
    runClaim:
      isObj(source.runClaim) && /^run_[A-Za-z0-9_-]{4,40}$/.test(String(source.runClaim.runId || ''))
        ? {
            runId: String(source.runClaim.runId),
            at: str(source.runClaim.at, 40),
            pid: intOr(source.runClaim.pid, 0, 9999999, 0),
          }
        : null,
    abandonedAt: str(source.abandonedAt, 40) || null,
    derivedFromDraftId: DRAFT_ID_RE.test(String(source.derivedFromDraftId || ''))
      ? String(source.derivedFromDraftId)
      : null,
    templateId: /^wf_[a-z0-9]{8,16}$/.test(String(source.templateId || ''))
      ? String(source.templateId)
      : null,
    templateVersion:
      Number.isInteger(Number(source.templateVersion)) && Number(source.templateVersion) > 0
        ? intOr(source.templateVersion, 1, 9999, 1)
        : null,
    history: normalizeHistory(source.history),
    appliedRequestIds: (Array.isArray(source.appliedRequestIds) ? source.appliedRequestIds : [])
      .filter((id) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{8,128}$/.test(id))
      .slice(-10),
    target: normalizeTarget(source.target),
    materials,
    createdAt: str(source.createdAt, 40) || now,
    updatedAt: str(source.updatedAt, 40) || now,
  };
}

export function validateDraftShape(draft) {
  const problems = [];
  if (!isObj(draft))
    return {
      ok: false,
      code: 'draft_invalid',
      problems: [{ code: 'draft_invalid', message: '草稿不是对象' }],
    };
  if (draft.schema > DRAFT_SCHEMA) {
    return {
      ok: false,
      code: 'draft_schema_unsupported',
      problems: [{ code: 'draft_schema_unsupported', message: '不支持的草稿 schema 版本' }],
    };
  }
  if (draft.graphVersion > GRAPH_VERSION) {
    return {
      ok: false,
      code: 'draft_schema_unsupported',
      problems: [{ code: 'draft_schema_unsupported', message: '不支持的图模型版本' }],
    };
  }
  if (!DRAFT_ID_RE.test(String(draft.id || ''))) {
    problems.push({ code: 'draft_invalid', message: '草稿 id 不合法' });
  }
  if (typeof draft.prompt === 'string' && draft.prompt.length > DRAFT_LIMITS.maxPromptChars) {
    problems.push({ code: 'draft_invalid', message: '需求原文超过 8000 字' });
  }
  if (draft.revision > DRAFT_LIMITS.maxRevision || draft.revision < 1) {
    problems.push({ code: 'draft_revision_exhausted', message: '草稿版本号超出范围' });
  }
  if (!Array.isArray(draft.params) || draft.params.length > DRAFT_LIMITS.maxParams) {
    problems.push({ code: 'draft_invalid', message: '模板参数超过 12 个' });
  }
  const bytes = Buffer.byteLength(JSON.stringify(draft), 'utf8');
  if (bytes > DRAFT_LIMITS.maxDraftBytes) {
    problems.push({ code: 'draft_too_large', message: '单份草稿超过 128 KB 上限' });
  }
  return {
    ok: problems.length === 0,
    code: problems[0]?.code || '',
    problems: problems.slice(0, 12),
  };
}

export function publicPlanner(planner) {
  if (!isObj(planner)) return null;
  return {
    mode: planner.mode,
    ruleId: planner.ruleId || null,
    moduleIds: Array.isArray(planner.moduleIds) ? [...planner.moduleIds] : [],
    harnessId: planner.harnessId || null,
    source: planner.source === 'api' ? 'api' : planner.source === 'local' ? 'local' : null,
    provider: planner.provider || '',
    model: planner.model || '',
    usage: planner.usage ? { ...planner.usage } : null,
    durationMs: planner.durationMs || 0,
    fallback: planner.fallback ? { ...planner.fallback } : null,
    plannedAt: planner.plannedAt || '',
  };
}
