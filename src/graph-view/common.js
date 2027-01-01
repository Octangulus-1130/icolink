/**
 * 统一 GraphView 投影（批次 1a）。
 *
 * 纯函数：把任意运行记录（显式 graph / 模板 design / 主管 / 旧广播 / 接力 /
 * 圆桌 / 无图旧记录）投影成同一张只读图视图。只做派生与脱敏，不落盘、不改执行。
 * 载荷有界：节点/边/发现/产物/字符串长度都有硬上限，且不包含输出正文、原始
 * 输出、stderr 或绝对路径。
 */

import { maskReportPath, maskReportText } from '../path-redact.js';
import { mergeFindingsWithDecisions } from '../task-graph/findings.js';
import { nonNegativeNumberOrNull } from '../measure.js';

export const GRAPH_VIEW_LIMITS = Object.freeze({
  maxNodes: 32,
  maxEdges: 96,
  maxFindingsPerNode: 8,
  maxArtifactsPerNode: 8,
  maxStepIdsPerNode: 24,
  maxBytes: 32768,
  // SSE 单条 run 快照/整包预算（UTF-8 字节）。
  streamSnapshotBytes: 49152,
  chunkBytes: 8192,
});

const TERMINAL_NODE_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED']);
const STATUSES = new Set([
  'PENDING',
  'QUEUED',
  'RUNNING',
  'RETRYING',
  'COMPLETED',
  'FAILED',
  'TIMED_OUT',
  'CANCELLED',
  'BLOCKED',
  'SKIPPED',
]);
const MODE_LABELS = Object.freeze({
  broadcast: '自动',
  relay: '顺序',
  roundtable: '多轮',
  lead: '规划',
  resume: '续跑',
  discuss: '多轮',
});
const LEGACY_MODES = new Set(['broadcast', 'relay', 'roundtable', 'lead', 'discuss']);

function text(value, max = 120) {
  if (typeof value !== 'string' || !value) return '';
  return maskReportText(value, { max });
}
function idText(value, max = 40) {
  return text(value, max).replace(/\s+/g, ' ').trim();
}
function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function safeStatus(value, fallback = 'PENDING') {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return STATUSES.has(upper) ? upper : fallback;
}
function normalizeMode(mode) {
  const raw = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (raw === 'discuss') return 'roundtable';
  return LEGACY_MODES.has(raw) ? raw : raw || 'broadcast';
}
function safeList(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item)
    .slice(0, maxItems)
    .map((item) => text(item, maxLen));
}
function safePathList(value, cwd, maxItems = GRAPH_VIEW_LIMITS.maxArtifactsPerNode) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) continue;
    let masked = '';
    try {
      masked = maskReportPath(item, { cwd });
    } catch {
      masked = '';
    }
    if (!masked) masked = text(item, 200);
    if (!masked) continue;
    if (/^[A-Za-z]:[\\/]/.test(masked) || /^\\\\/.test(masked) || /^\/(?!\/)/.test(masked)) continue;
    if (seen.has(masked)) continue;
    seen.add(masked);
    out.push(masked);
    if (out.length >= maxItems) break;
  }
  return out;
}

function summarizeBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const limits = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : {};
  const picked = (obj, keys) => {
    const out = {};
    for (const key of keys) {
      const n = nonNegativeNumberOrNull(obj[key], key === 'maxCostUsd' ? 1e6 : 1e12);
      if (n !== null) out[key] = key === 'maxCostUsd' ? Number(n.toFixed(6)) : n;
    }
    return out;
  };
  return {
    policy: ['stop', 'ask', 'degrade'].includes(raw.policy) ? raw.policy : '',
    paused: raw.paused === true,
    limited: raw.limited === true,
    limits: picked(limits, [
      'maxTokens',
      'maxCostUsd',
      'maxDurationMs',
      'maxSteps',
      'maxConcurrent',
      'maxAgents',
    ]),
    usage: picked(usage, ['tokens', 'costUsd', 'durationMs', 'steps']),
  };
}

// eslint-disable-next-line complexity -- 用量投影按 token/cost 三态分别做严格校验，集中一处核对。
function summarizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const tokenObj =
    raw.tokens && typeof raw.tokens === 'object' && !Array.isArray(raw.tokens) ? raw.tokens : null;
  const tokensValue = tokenObj
    ? nonNegativeNumberOrNull(tokenObj.value, 1e12)
    : nonNegativeNumberOrNull(raw.tokens, 1e12);
  const tokensSourceRaw =
    typeof raw.tokensSource === 'string'
      ? raw.tokensSource
      : tokenObj && typeof tokenObj.source === 'string'
        ? tokenObj.source
        : '';
  if (tokensValue !== null && tokensSourceRaw !== 'unknown') {
    out.tokens = Math.round(tokensValue);
    if (tokensSourceRaw && ['measured', 'estimated'].includes(tokensSourceRaw)) {
      out.tokensSource = text(tokensSourceRaw, 20);
    }
  } else if (tokensSourceRaw === 'unknown') {
    out.tokensSource = 'unknown';
  }
  const costObj =
    raw.costUsd && typeof raw.costUsd === 'object' && !Array.isArray(raw.costUsd) ? raw.costUsd : null;
  const costValue = costObj
    ? nonNegativeNumberOrNull(costObj.value, 1e6)
    : nonNegativeNumberOrNull(raw.costUsd, 1e6);
  const costSourceRaw =
    typeof raw.costSource === 'string'
      ? raw.costSource
      : costObj && typeof costObj.source === 'string'
        ? costObj.source
        : typeof raw.source === 'string'
          ? raw.source
          : '';
  const legacyTokenOnlyZero = !raw.costSource && costValue === 0 && tokensValue !== null && tokensValue > 0;
  if (costValue !== null && costSourceRaw !== 'unknown' && !legacyTokenOnlyZero) {
    out.costUsd = Number(costValue.toFixed(6));
    if (['measured', 'estimated'].includes(costSourceRaw)) out.costSource = text(costSourceRaw, 20);
  } else if (costSourceRaw === 'unknown' && typeof raw.costSource === 'string') {
    out.costSource = 'unknown';
  }
  return Object.keys(out).length ? out : null;
}

function summarizeApproval(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    required: raw.required === true || Boolean(raw.when || raw.prompt),
    pending: raw.pending === true,
    kind: text(raw.kind || raw.timing || raw.when || '', 20),
    expiresAt: text(raw.expiresAt || '', 40) || null,
    decision: text(raw.decision || '', 20),
    status: text(raw.status || '', 20),
  };
}

function summarizeReviews(raw) {
  const list = Array.isArray(raw) ? raw.slice(-8) : [];
  const verdicts = [];
  const findings = [];
  let issueCount = 0;
  let status = '';
  let latestWithFindings = null;
  for (const review of list) {
    if (!review || typeof review !== 'object') continue;
    const verdict = text(review.status || review.verdict || '', 24).toUpperCase();
    if (verdict) {
      verdicts.push(verdict);
      status = verdict;
    }
    const issues = Array.isArray(review.issues) ? review.issues : [];
    issueCount += issues.length;
    if (Array.isArray(review.findings)) latestWithFindings = review;
  }
  if (latestWithFindings) {
    // C3：新记录直接投影 finding 生命周期状态（含 open/fixed/verified/waived 等）。
    for (const finding of latestWithFindings.findings) {
      if (findings.length >= GRAPH_VIEW_LIMITS.maxFindingsPerNode) break;
      if (!finding || typeof finding !== 'object') continue;
      const body = text(finding.description || finding.summary || finding.text || '', 160);
      if (!body) continue;
      findings.push({
        source: 'review',
        id: text(finding.id || '', 40),
        kind: 'review_finding',
        severity: text(finding.severity || '', 16),
        category: text(finding.category || 'review', 24),
        status: text(finding.status || 'open', 24),
        baseStatus: text(finding.baseStatus || finding.status || 'open', 24),
        text: body,
      });
    }
  } else {
    for (const review of list) {
      if (!review || typeof review !== 'object') continue;
      const verdict = text(review.status || review.verdict || '', 24).toUpperCase();
      const issues = Array.isArray(review.issues) ? review.issues : [];
      for (const issue of issues) {
        if (findings.length >= GRAPH_VIEW_LIMITS.maxFindingsPerNode) break;
        if (!issue || typeof issue !== 'object') continue;
        const body = text(issue.description || issue.summary || issue.text || '', 160);
        if (!body) continue;
        findings.push({
          source: 'review',
          id: text(issue.id || '', 40),
          kind: 'review_finding',
          severity: text(issue.severity || '', 16),
          category: text(issue.category || 'review', 24),
          status: verdict,
          text: body,
        });
      }
    }
  }
  return {
    count: list.length,
    status,
    verdicts: verdicts.slice(-8),
    issueCount,
    summary: list.length ? text(list[list.length - 1]?.summary || '', 160) : '',
    findings,
  };
}

// eslint-disable-next-line complexity -- 知识条目匹配/有界清洗。
function knowledgeFindings(knowledge, { taskId, nodeId, stepIds }) {
  const entries = Array.isArray(knowledge)
    ? knowledge
    : Array.isArray(knowledge?.entries)
      ? knowledge.entries
      : [];
  const stepSet = new Set(stepIds);
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (out.length >= GRAPH_VIEW_LIMITS.maxFindingsPerNode) break;
    const kind = text(entry.kind || entry.type || '', 24);
    const sourceTask = entry.taskId || entry.sourceTask || '';
    const matchedTask = taskId && String(sourceTask) === taskId;
    const matchedStep = entry.stepId && stepSet.has(String(entry.stepId));
    const matchedNode = nodeId && (entry.nodeId === nodeId || sourceTask === nodeId);
    if (!matchedTask && !matchedStep && !matchedNode) continue;
    const body = text(entry.content || entry.summary || entry.text || '', 160);
    if (!body) continue;
    out.push({
      source: 'knowledge',
      id: text(entry.id || '', 40),
      kind,
      severity: text(entry.severity || '', 16),
      status: text(entry.status || '', 20),
      conflictState: text(entry.conflictState || '', 20),
      text: body,
    });
  }
  return out;
}

function pickCurrentStep(steps) {
  const active = steps.filter((stepItem) => stepItem && !stepItem.supersededBy);
  const pool = active.length ? active : steps;
  let best = null;
  let bestScore = -1;
  for (let index = 0; index < pool.length; index += 1) {
    const item = pool[index];
    if (!item) continue;
    const attempt = Math.max(1, Math.floor(finiteNumber(item.attempt, 1)));
    const score = attempt * 1000 + index;
    if (score >= bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function durationOf(stepItem) {
  if (!stepItem) return null;
  if (Number.isFinite(Number(stepItem.durationMs))) return Math.max(0, Number(stepItem.durationMs));
  const start = Date.parse(String(stepItem.startedAt || ''));
  const end = Date.parse(String(stepItem.endedAt || ''));
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start;
  return null;
}

function effectiveStatus(rawStatus, { runState, skipped }) {
  if (skipped) return 'SKIPPED';
  const status = safeStatus(rawStatus, 'PENDING');
  if (runState === 'CANCELLED' && !TERMINAL_NODE_STATES.has(status)) return 'CANCELLED';
  return status;
}

function roleFor(kind, stepItem, fallbackRole = 'member') {
  const stepRole = stepItem && typeof stepItem.role === 'string' ? stepItem.role : '';
  // 旧记录兼容推断（只展示不反写）：worker/member 或空角色按 deliverable/label/节点类型推断。
  if (!stepRole || stepRole === 'worker' || stepRole === 'member') {
    if (kind === 'verify') return 'verifier';
    if (kind === 'join' || kind === 'summary') return 'synthesizer';
    if (kind === 'plan') return 'lead';
    const label = String(stepItem?.label || '');
    if (stepItem?.deliverable === false) {
      if (/质量评审|quality/i.test(label)) return 'verifier';
      if (/复核|review/i.test(label)) return 'checker';
    }
    return stepRole || fallbackRole;
  }
  return text(stepRole, 24);
}

// eslint-disable-next-line complexity -- 节点投影逐字段白名单组装。
function nodeFromParts(parts) {
  const {
    id,
    title,
    kind = 'agent',
    role = 'member',
    harnessId = '',
    rawStatus,
    steps = [],
    task = null,
    design = null,
    runState = '',
    cwd = '',
    knowledge = null,
    legacy = false,
    round = null,
    layer = 0,
    order = 0,
    extra = {},
  } = parts;
  const stepList = steps.filter(Boolean);
  const current = pickCurrentStep(stepList);
  const skipped = task?.skipped === true || extra.skipped === true;
  const status = effectiveStatus(rawStatus ?? task?.status ?? current?.state, { runState, skipped });
  const stepIds = stepList
    .map((item) => idText(item.id, 40))
    .filter(Boolean)
    .slice(0, GRAPH_VIEW_LIMITS.maxStepIdsPerNode);
  const attempts = Math.max(
    1,
    Math.floor(finiteNumber(task?.attempts, 0)),
    Math.floor(finiteNumber(current?.attempt, 1)),
    ...stepList.map((item) => Math.floor(finiteNumber(item.attempt, 1))),
  );
  const reviewSummary = summarizeReviews(task?.reviews);
  const findings = [...reviewSummary.findings];
  if (knowledge && findings.length < GRAPH_VIEW_LIMITS.maxFindingsPerNode) {
    const taskId = task?.id || extra.taskId || design?.id || '';
    for (const item of knowledgeFindings(knowledge, { taskId, nodeId: id, stepIds })) {
      if (findings.length >= GRAPH_VIEW_LIMITS.maxFindingsPerNode) break;
      findings.push(item);
    }
  }
  const artifactSource = [];
  if (Array.isArray(task?.artifacts)) artifactSource.push(...task.artifacts);
  if (Array.isArray(task?.sharedArtifacts)) artifactSource.push(...task.sharedArtifacts);
  const artifactItems = safePathList(artifactSource, cwd);
  const errorRaw = task?.error || current?.error || '';
  const durationMs =
    durationOf(current) ?? (Number.isFinite(Number(extra.durationMs)) ? Number(extra.durationMs) : null);
  const reviewFindings = reviewSummary.findings;
  const approvalBase = task?.approval || design?.approval || null;
  const approvalSummary = approvalBase
    ? summarizeApproval({
        ...approvalBase,
        required: true,
        pending:
          task?.approvalState === 'pending' || design?.kind === 'approval' || approvalBase.pending === true,
        kind: approvalBase.when || 'before',
        decision: task?.approvalState || approvalBase.decision || 'pending',
      })
    : summarizeApproval(task?.approval || design?.approval);
  const askBase = task?.askUser || (design && design.kind === 'ask_user' ? design : null);
  const askSummary = askBase
    ? {
        question: text(askBase.question || design?.question || '', 500),
        options: (Array.isArray(askBase.options) ? askBase.options : []).slice(0, 6).map((item) => ({
          id: idText(item?.id, 24),
          label: text(item?.label || '', 120),
          ...(item?.description ? { description: text(item.description, 200) } : {}),
        })),
        allowMultiple: askBase.allowMultiple === true,
        allowFreeText: askBase.allowFreeText !== false,
        recommendedId: idText(askBase.recommendedId || '', 24),
        state: text(task?.askUserState || design?.askUserState || '', 20),
        answer:
          task?.askUserAnswer && typeof task.askUserAnswer === 'object'
            ? {
                selected: safeList(task.askUserAnswer.selected, 6, 24),
                freeText: text(task.askUserAnswer.freeText || '', 2000),
                text: text(task.askUserAnswer.text || '', 2400),
              }
            : null,
      }
    : null;
  return {
    id,
    title: text(title || design?.title || task?.title || current?.label || current?.name || id, 80),
    kind:
      text(
        task?.approval
          ? 'approval'
          : task?.askUser || design?.kind === 'ask_user'
            ? 'ask_user'
            : task?.transform
              ? 'transform'
              : task?.fanOut
                ? design?.kind || 'fan-out'
                : design?.kind || task?.taskType || kind,
        20,
      ) || 'agent',
    role,
    harnessId: text(
      harnessId || task?.assignedHarness || design?.assignedHarness || current?.harnessId || '',
      40,
    ),
    status,
    attempts,
    deliverable: extra.deliverable !== undefined ? extra.deliverable === true : true,
    skipped,
    needsHuman: skipped ? false : task?.needsHuman === true || extra.needsHuman === true,
    reviews: {
      count: reviewSummary.count,
      status: reviewSummary.status,
      verdicts: reviewSummary.verdicts,
      issueCount: reviewSummary.issueCount,
      summary: reviewSummary.summary,
      findings: reviewFindings.slice(0, GRAPH_VIEW_LIMITS.maxFindingsPerNode),
    },
    findings: findings.slice(0, GRAPH_VIEW_LIMITS.maxFindingsPerNode),
    artifacts: { count: artifactSource.length, items: artifactItems },
    approval: approvalSummary,
    askUser: askSummary,
    budget:
      summarizeBudget(task?.budget) || (current?.usage ? { usage: summarizeUsage(current.usage) } : null),
    usage: summarizeUsage(current?.usage),
    stepId: idText(current?.id || '', 40),
    stepIds,
    taskId: idText(task?.id || extra.taskId || '', 40),
    round: round !== null ? round : Number.isFinite(Number(current?.round)) ? Number(current.round) : null,
    layer,
    order,
    position:
      design?.position &&
      Number.isFinite(Number(design.position.x)) &&
      Number.isFinite(Number(design.position.y))
        ? {
            x: Math.round(clampNumber(design.position.x, 0, 4000, 0)),
            y: Math.round(clampNumber(design.position.y, 0, 3000, 0)),
          }
        : null,
    durationMs,
    startedAt: text(current?.startedAt || '', 40) || null,
    endedAt: text(current?.endedAt || '', 40) || null,
    error: text(errorRaw, 200),
    join: normalizeJoin(task?.join),
    assignmentReasons: safeList(task?.assignmentReasons || design?.assignmentReasons, 6, 240),
    legacy,
    ...(extra.trigger ? { trigger: true } : {}),
  };
}

function normalizeJoin(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = ['all', 'any', 'quorum'].includes(raw.mode) ? raw.mode : 'all';
  return { mode, count: Math.max(0, Math.min(32, Math.floor(finiteNumber(raw.count, 0)))) };
}

function positionOf(design, layer, order) {
  if (design?.position && typeof design.position === 'object') {
    const x = Number(design.position.x);
    const y = Number(design.position.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x: Math.round(clampNumber(x, 0, 4000, 0)), y: Math.round(clampNumber(y, 0, 3000, 0)) };
    }
  }
  const col = layer;
  const row = order;
  return { x: 60 + col * 260, y: 40 + row * 150 };
}

function assignLayout(nodes, edges) {
  if (!nodes.length) return;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    if (!edge.from || !byId.has(edge.from) || !byId.has(edge.to)) continue;
    if (edge.type === 'parallel') continue;
    incoming.get(edge.to)?.push(edge.from);
  }
  const memo = new Map();
  const visiting = new Set();
  const layerOf = (nodeId, depth = 0) => {
    if (memo.has(nodeId)) return memo.get(nodeId);
    if (visiting.has(nodeId) || depth > 64) return 0;
    visiting.add(nodeId);
    let layer = 0;
    for (const parent of incoming.get(nodeId) || []) {
      if (parent === nodeId) continue;
      layer = Math.max(layer, layerOf(parent, depth + 1) + 1);
    }
    visiting.delete(nodeId);
    const node = byId.get(nodeId);
    if (nodeId === '__summary__') layer = Math.max(layer, 1);
    const own = Number.isInteger(node?.round) && node.round > 1 ? node.round - 1 : 0;
    const finalLayer = Math.min(64, Math.max(layer, own));
    memo.set(nodeId, finalLayer);
    return finalLayer;
  };
  for (const node of nodes) node.layer = layerOf(node.id);
  const perLayer = new Map();
  nodes.forEach((node, index) => {
    const count = perLayer.get(node.layer) || 0;
    perLayer.set(node.layer, count + 1);
    node.order = index;
    if (!node.position) node.position = positionOf(null, node.layer, count);
  });
}

function edgeOf(type, from, to, label = '') {
  const id = `${type}:${from || 'root'}:${to}`;
  return {
    id: idText(id, 120),
    from: from || null,
    to,
    type,
    ...(label ? { label: text(label, 40) } : {}),
  };
}

function finalizeEdges(edges, nodeIds) {
  const seen = new Set();
  const out = [];
  for (const edge of edges) {
    if (!edge || !edge.to || !nodeIds.has(edge.to)) continue;
    if (edge.from && !nodeIds.has(edge.from)) continue;
    if (seen.has(edge.id)) continue;
    seen.add(edge.id);
    out.push(edge);
    if (out.length >= GRAPH_VIEW_LIMITS.maxEdges) break;
  }
  return out;
}

function hashOf(value) {
  let hash = 0x811c9dc5;
  const source = typeof value === 'string' ? value : JSON.stringify(value);
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `g:${hash.toString(16).padStart(8, '0')}`;
}

export {
  MODE_LABELS,
  text,
  idText,
  finiteNumber,
  clampNumber,
  safeStatus,
  normalizeMode,
  safeList,
  safePathList,
  summarizeBudget,
  summarizeUsage,
  summarizeApproval,
  nodeFromParts,
  normalizeJoin,
  pickCurrentStep,
  durationOf,
  roleFor,
  assignLayout,
  edgeOf,
  finalizeEdges,
  hashOf,
};
