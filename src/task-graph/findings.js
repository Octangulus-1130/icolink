/**
 * C3 finding 生命周期 v1（纯派生 + 有界持久化投影，无模型调用）。
 *
 * 口径：
 * - 每条 finding 有受限状态与来源；跨修订优先按显式 issue id 匹配，
 *   没有显式 id 时才按规范化描述 hash 保守匹配（不同 id 同描述不合并）。
 * - REQUEST_CHANGES 后上一轮有、本轮无 → fixed；后续或本轮 PASS 才 verified。
 * - UNREVIEWED 不关闭任何 finding；PASS 仍列出的 finding 保持未关闭。
 * - REJECT → rejectedNeedHuman；改满上限/任务 needsHuman → needsHuman。
 * - 人工 waive/accept-risk 只存运行级 findingDecisions，不改写原 review 记录。
 */

import { createHash } from 'node:crypto';
import { redact } from '../util.js';

export const FINDING_STATUSES = Object.freeze([
  'open',
  'fixed',
  'verified',
  'reopened',
  'accepted-risk',
  'waived',
  'needsHuman',
  'rejectedNeedHuman',
]);

export const FINDING_LIMITS = Object.freeze({
  maxFindings: 8,
  maxProjectedFindings: 128,
  maxDecisions: 32,
  id: 40,
  category: 24,
  description: 300,
  suggestion: 200,
  evidenceItems: 2,
  evidenceChars: 160,
  note: 200,
  at: 40,
});

const STATUS_SET = new Set(FINDING_STATUSES);
const ACTIVE_STATUSES = new Set(['open', 'reopened', 'needsHuman', 'rejectedNeedHuman']);
const EFFECTIVE_STATUSES = new Set(['verified', 'fixed', 'waived', 'accepted-risk']);
const SEVERITIES = new Set(['low', 'medium', 'high']);
const DECISION_ACTIONS = new Set(['waived', 'accepted-risk']);
const SAFE_REF_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const CATEGORY_RE = /^[a-z0-9_.-]{1,24}$/;

function safeText(value, limit) {
  return redact(typeof value === 'string' ? value : '')
    .trim()
    .slice(0, limit);
}

function clampRevision(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(32, Math.floor(n))) : 0;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

const STATUS_ALIASES = Object.freeze({
  open: 'open',
  fixed: 'fixed',
  verified: 'verified',
  reopened: 'reopened',
  waived: 'waived',
  'accepted-risk': 'accepted-risk',
  accepted_risk: 'accepted-risk',
  acceptedrisk: 'accepted-risk',
  needshuman: 'needsHuman',
  rejectedneedhuman: 'rejectedNeedHuman',
});

export function normalizeFindingStatus(raw, fallback = 'open') {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  return STATUS_ALIASES[value] || (STATUS_SET.has(value) ? value : fallback);
}

/** 规范化描述：NFKC + 小写 + 去空白/标点/符号，只用于保守匹配。 */
export function normalizeFindingDescription(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

export function findingDescriptionHash(value) {
  const normalized = normalizeFindingDescription(value);
  if (!normalized) return '';
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

export function isActiveFindingStatus(status) {
  return ACTIVE_STATUSES.has(String(status || ''));
}

export function isEffectiveFindingStatus(status) {
  return EFFECTIVE_STATUSES.has(String(status || ''));
}

function normalizeCategory(raw) {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  return CATEGORY_RE.test(value) ? value : 'review';
}

/**
 * 归一化单条 finding；文本默认脱敏截断。`clean` 可替换为复核记录自己的清洗函数。
 */
export function normalizeFinding(raw, { limits = FINDING_LIMITS, clean = safeText } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const description = clean(raw.description, limits.description);
  if (!description) return null;
  const id = clean(raw.id, limits.id) || `finding-${findingDescriptionHash(description) || 'x'}`;
  const severityRaw = String(raw.severity || '')
    .trim()
    .toLowerCase();
  const severity = SEVERITIES.has(severityRaw) ? severityRaw : severityRaw ? 'high' : 'medium';
  const evidenceRaw = Array.isArray(raw.evidence)
    ? raw.evidence
    : typeof raw.evidence === 'string'
      ? [raw.evidence]
      : [];
  const evidence = evidenceRaw
    .map((entry) => clean(entry, limits.evidenceChars))
    .filter(Boolean)
    .slice(0, limits.evidenceItems);
  const firstRevision = clampRevision(raw.firstRevision);
  const lastRevision = clampRevision(raw.lastRevision ?? raw.firstRevision);
  return {
    id,
    severity,
    category: normalizeCategory(raw.category),
    status: normalizeFindingStatus(raw.status, 'open'),
    description,
    evidence,
    suggestion: clean(raw.suggestion, limits.suggestion),
    explicitId: raw.explicitId === true,
    firstRevision,
    lastRevision,
    occurrences: clampInt(raw.occurrences, 1, 100, 1),
    raisedByHarnessId: clean(raw.raisedByHarnessId ?? raw.reviewerHarnessId ?? '', limits.id),
  };
}

export function normalizeFindings(
  raw,
  { max = FINDING_LIMITS.maxFindings, limits = FINDING_LIMITS, clean = safeText } = {},
) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const cap = clampInt(max, 1, FINDING_LIMITS.maxFindings, FINDING_LIMITS.maxFindings);
  for (const item of list) {
    const finding = normalizeFinding(item, { limits, clean });
    if (!finding) continue;
    out.push(finding);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 旧记录（没有 findings 字段）从 issues 保守派生：只标 open / rejectedNeedHuman，
 * 不补造「已修复」或「已验证」。
 */
export function findingsFromReview(review) {
  if (!review || typeof review !== 'object') return [];
  if (Array.isArray(review.findings)) {
    return normalizeFindings(review.findings, { max: FINDING_LIMITS.maxFindings });
  }
  const issues = Array.isArray(review.issues) ? review.issues : [];
  const status = String(review.status || '').toUpperCase() === 'REJECT' ? 'rejectedNeedHuman' : 'open';
  const revision = clampRevision(review.revision);
  const raisedBy = safeText(review.reviewerHarnessId ?? review.reviewerId ?? '', FINDING_LIMITS.id);
  const out = [];
  for (const raw of issues) {
    if (!raw || typeof raw !== 'object') continue;
    const finding = normalizeFinding(
      {
        id: raw.id,
        severity: raw.severity,
        category: raw.category || 'review',
        status,
        description: raw.description,
        evidence: raw.evidence,
        suggestion: raw.suggestion,
        explicitId: false,
        firstRevision: revision,
        lastRevision: revision,
        occurrences: 1,
        raisedByHarnessId: raisedBy,
      },
      { max: FINDING_LIMITS.maxFindings },
    );
    if (!finding) continue;
    out.push(finding);
    if (out.length >= FINDING_LIMITS.maxFindings) break;
  }
  return out;
}

/** 任务当前 finding 列表：优先最新含 findings 的复核记录，否则回退旧 issues。 */
export function latestTaskFindings(task) {
  const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    if (review && Array.isArray(review.findings)) return findingsFromReview(review);
  }
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    if (!review || typeof review !== 'object') continue;
    const derived = findingsFromReview(review);
    if (derived.length) return derived;
  }
  return [];
}

function normalizeIssueInputs(raw, max) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const finding = normalizeFinding(
      {
        ...item,
        status: 'open',
        explicitId:
          typeof item?.explicitId === 'boolean'
            ? item.explicitId
            : typeof item?.id === 'string' && Boolean(item.id.trim()),
        category: item?.category || 'review',
        firstRevision: 0,
        lastRevision: 0,
        occurrences: 1,
      },
      { max: FINDING_LIMITS.maxFindings },
    );
    if (!finding) continue;
    out.push(finding);
    if (out.length >= max) break;
  }
  return out;
}

function statusPriority(status) {
  if (ACTIVE_STATUSES.has(status)) return 0;
  if (status === 'fixed') return 1;
  return 2;
}

function capLedger(entries, max) {
  if (entries.length <= max) return entries;
  const ranked = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const pa = statusPriority(a.entry.status);
      const pb = statusPriority(b.entry.status);
      if (pa !== pb) return pa - pb;
      if (a.entry.lastRevision !== b.entry.lastRevision) return b.entry.lastRevision - a.entry.lastRevision;
      return a.index - b.index;
    })
    .slice(0, max)
    .sort((a, b) => a.index - b.index)
    .map((item) => item.entry);
  return ranked;
}

function stripInternal(finding) {
  const { _hash: _h, _matched: _m, _order: _o, ...rest } = finding;
  return rest;
}

/**
 * 维护跨修订的 finding 表。
 *
 * @param {Array} previousRaw 上一轮 finding 表
 * @param {Array} issuesRaw 本轮复核 issues（可带 explicitId / category）
 * @param {object} options
 */
// eslint-disable-next-line complexity -- 修订循环跨版本状态机集中一处，便于核对匹配/关闭规则。
export function advanceFindings(previousRaw = [], issuesRaw = [], options = {}) {
  const max = clampInt(options.max, 1, FINDING_LIMITS.maxFindings, FINDING_LIMITS.maxFindings);
  const revision = clampRevision(options.revision);
  const reviewStatus = String(options.reviewStatus || 'UNREVIEWED')
    .trim()
    .toUpperCase();
  const reviewerHarnessId = safeText(options.reviewerHarnessId ?? '', FINDING_LIMITS.id);
  const needsHuman = options.needsHuman === true;
  const previous = normalizeFindings(previousRaw, { max });
  const issues = normalizeIssueInputs(issuesRaw, FINDING_LIMITS.maxFindings * 2);

  const entries = previous.map((item, index) => ({
    ...item,
    _hash: findingDescriptionHash(item.description),
    _matched: false,
    _order: index,
  }));
  const matchedIndexForCurrent = new Map();
  for (let index = 0; index < issues.length; index += 1) {
    const current = issues[index];
    const currentHash = findingDescriptionHash(current.description);
    let matchIndex = -1;
    if (current.explicitId) {
      // 显式 id：同 id 必须匹配；不同 id 即使同描述也不能合并。
      matchIndex = entries.findIndex(
        (entry) => !entry._matched && entry.explicitId && entry.id === current.id,
      );
    } else {
      matchIndex = entries.findIndex(
        (entry) => !entry._matched && entry._hash && entry._hash === currentHash,
      );
    }
    if (matchIndex >= 0) {
      entries[matchIndex]._matched = true;
      matchedIndexForCurrent.set(index, matchIndex);
    }
  }

  const result = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const currentIndex = [...matchedIndexForCurrent.entries()].find(([, value]) => value === index)?.[0];
    if (typeof currentIndex === 'number') {
      const current = issues[currentIndex];
      const previousStatus = normalizeFindingStatus(entry.status, 'open');
      let nextStatus = previousStatus;
      if (reviewStatus === 'UNREVIEWED') {
        nextStatus = previousStatus;
      } else if (reviewStatus === 'REJECT') {
        nextStatus = 'rejectedNeedHuman';
      } else if (reviewStatus === 'PASS') {
        nextStatus = ACTIVE_STATUSES.has(previousStatus)
          ? previousStatus
          : ['fixed', 'verified', 'waived', 'accepted-risk'].includes(previousStatus)
            ? 'reopened'
            : 'reopened';
      } else {
        // REQUEST_CHANGES 及未知状态：仍在的问题保持 open/reopened。
        if (previousStatus === 'open' || previousStatus === 'reopened') nextStatus = previousStatus;
        else if (previousStatus === 'fixed' || previousStatus === 'verified') nextStatus = 'reopened';
        else nextStatus = entry.occurrences > 1 ? 'reopened' : 'open';
      }
      result.push({
        id: entry.id,
        severity: current.severity,
        category: current.category,
        status: nextStatus,
        description: current.description,
        evidence: current.evidence,
        suggestion: current.suggestion,
        explicitId: entry.explicitId || current.explicitId,
        firstRevision: entry.firstRevision,
        lastRevision: Math.max(entry.lastRevision, revision),
        occurrences: Math.min(100, entry.occurrences + 1),
        raisedByHarnessId: entry.raisedByHarnessId || reviewerHarnessId,
        _order: entry._order,
      });
      continue;
    }
    // 本轮未出现的历史 finding
    let nextStatus = normalizeFindingStatus(entry.status, 'open');
    if (reviewStatus === 'UNREVIEWED') {
      nextStatus = normalizeFindingStatus(entry.status, 'open');
    } else if (reviewStatus === 'REJECT') {
      if (ACTIVE_STATUSES.has(nextStatus)) nextStatus = 'rejectedNeedHuman';
    } else if (reviewStatus === 'REQUEST_CHANGES') {
      if (ACTIVE_STATUSES.has(nextStatus)) nextStatus = 'fixed';
    } else if (reviewStatus === 'PASS') {
      if (ACTIVE_STATUSES.has(nextStatus) || nextStatus === 'fixed') nextStatus = 'verified';
    }
    result.push({ ...entry, status: nextStatus, _order: entry._order });
  }

  // 本轮新出现的问题
  for (let index = 0; index < issues.length; index += 1) {
    if (matchedIndexForCurrent.has(index)) continue;
    const current = issues[index];
    result.push({
      id: current.id,
      severity: current.severity,
      category: current.category,
      status: reviewStatus === 'REJECT' ? 'rejectedNeedHuman' : 'open',
      description: current.description,
      evidence: current.evidence,
      suggestion: current.suggestion,
      explicitId: current.explicitId,
      firstRevision: revision,
      lastRevision: revision,
      occurrences: 1,
      raisedByHarnessId: reviewerHarnessId,
      _order: previous.length + index,
    });
  }

  if (needsHuman) {
    for (const item of result) {
      if (ACTIVE_STATUSES.has(item.status) || item.status === 'fixed') item.status = 'needsHuman';
    }
  }

  return capLedger(result, max).map((item) => stripInternal(normalizeFinding(item) || item));
}

/** 运行级人工决策：有界、校验动作、去重（同 taskId+findingId 保留最新）。 */
export function sanitizeFindingDecisions(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const deduped = new Map();
  for (const item of list.slice(-128)) {
    if (!item || typeof item !== 'object') continue;
    const taskId = safeText(item.taskId, FINDING_LIMITS.id);
    const findingId = safeText(item.findingId ?? item.id, FINDING_LIMITS.id);
    if (!SAFE_REF_RE.test(taskId) || !SAFE_REF_RE.test(findingId)) continue;
    const rawAction = String(item.action || item.decision || '')
      .trim()
      .toLowerCase();
    const action =
      rawAction === 'waive' || rawAction === 'waived'
        ? 'waived'
        : rawAction === 'accept-risk' || rawAction === 'accepted-risk' || rawAction === 'accept_risk'
          ? 'accepted-risk'
          : '';
    if (!DECISION_ACTIONS.has(action)) continue;
    const entry = {
      taskId,
      findingId,
      action,
      at: safeText(item.at, FINDING_LIMITS.at),
      note: safeText(item.note, FINDING_LIMITS.note),
    };
    const key = `${taskId}\u0000${findingId}`;
    if (deduped.has(key)) deduped.delete(key);
    deduped.set(key, entry);
  }
  return [...deduped.values()].slice(-FINDING_LIMITS.maxDecisions);
}

function decisionMapOf(raw) {
  const map = new Map();
  for (const item of sanitizeFindingDecisions(raw)) map.set(`${item.taskId}\u0000${item.findingId}`, item);
  return map;
}

/** 把人工决策投影到 finding 副本（不改写传入数组）。 */
export function mergeFindingsWithDecisions(findings, decisions, taskId = '') {
  const list = Array.isArray(findings) ? findings : [];
  const map = decisionMapOf(decisions);
  const normalizedTaskId = safeText(taskId, FINDING_LIMITS.id);
  return list.map((finding) => {
    const baseStatus = normalizeFindingStatus(finding?.status, 'open');
    const decision = map.get(`${normalizedTaskId}\u0000${safeText(finding?.id, FINDING_LIMITS.id)}`);
    if (!decision || !ACTIVE_STATUSES.has(baseStatus)) return { ...finding, baseStatus };
    return {
      ...finding,
      status: decision.action,
      baseStatus,
      decision: { action: decision.action, at: decision.at },
    };
  });
}

// eslint-disable-next-line complexity -- 运行级投影逐任务应用人工决策并组装有界行。
function projectFindingsFromRun(run, { applyDecisions = true } = {}) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks.slice(0, 32) : [];
  const decisions = applyDecisions ? sanitizeFindingDecisions(run?.findingDecisions) : [];
  const rows = [];
  let truncated = false;
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const taskId = safeText(task.id, FINDING_LIMITS.id);
    const taskTitle = safeText(task.title || task.id || '', 80);
    const reviews = Array.isArray(task.reviews) ? task.reviews : [];
    let checkerRole = '';
    let reviewerHarnessId = '';
    for (let index = reviews.length - 1; index >= 0; index -= 1) {
      const review = reviews[index];
      if (!review || typeof review !== 'object') continue;
      if (!reviewerHarnessId)
        reviewerHarnessId = safeText(review.reviewerHarnessId ?? review.reviewerId ?? '', FINDING_LIMITS.id);
      if (!checkerRole) checkerRole = safeText(review.checkerRole, 24);
      if (reviewerHarnessId && checkerRole) break;
    }
    const baseList = mergeFindingsWithDecisions(latestTaskFindings(task), decisions, taskId);
    for (const finding of baseList) {
      if (rows.length >= FINDING_LIMITS.maxProjectedFindings) {
        truncated = true;
        break;
      }
      rows.push({
        taskId,
        taskTitle,
        id: safeText(finding.id, FINDING_LIMITS.id),
        severity: SEVERITIES.has(String(finding.severity)) ? String(finding.severity) : 'medium',
        category: normalizeCategory(finding.category),
        status: normalizeFindingStatus(finding.status, 'open'),
        baseStatus: normalizeFindingStatus(finding.baseStatus ?? finding.status, 'open'),
        description: safeText(finding.description, FINDING_LIMITS.description),
        evidence: (Array.isArray(finding.evidence) ? finding.evidence : [])
          .slice(0, FINDING_LIMITS.evidenceItems)
          .map((item) => safeText(item, FINDING_LIMITS.evidenceChars)),
        suggestion: safeText(finding.suggestion, FINDING_LIMITS.suggestion),
        explicitId: finding.explicitId === true,
        firstRevision: clampRevision(finding.firstRevision),
        lastRevision: clampRevision(finding.lastRevision),
        occurrences: clampInt(finding.occurrences, 1, 100, 1),
        raisedByHarnessId: safeText(finding.raisedByHarnessId, FINDING_LIMITS.id),
        reviewerHarnessId,
        checkerRole,
        ...(finding.status === 'waived' || finding.status === 'accepted-risk'
          ? { decision: finding.decision || null }
          : {}),
      });
    }
    if (truncated) break;
  }
  const counts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  return {
    runId: safeText(run?.id || '', 40),
    findings: rows,
    counts,
    total: rows.length,
    truncated,
  };
}

/** GET /api/runs/:id/findings 的只读有界投影（无 raw/outputDigest/绝对路径）。 */
export function projectRunFindings(run) {
  return projectFindingsFromRun(run, { applyDecisions: true });
}

/**
 * 人工决策（waive / accept-risk）：返回 {ok:true, decision, decisions} 或
 * {ok:false, status, code, message}，路由与测试共用同一套校验。
 */
export function applyFindingDecision(run, input = {}) {
  const taskId = safeText(input?.taskId, FINDING_LIMITS.id);
  const findingId = safeText(input?.findingId, FINDING_LIMITS.id);
  const rawAction = String(input?.action ?? '')
    .trim()
    .toLowerCase();
  const action =
    rawAction === 'waive' || rawAction === 'waived'
      ? 'waived'
      : rawAction === 'accept-risk' || rawAction === 'accepted-risk' || rawAction === 'accept_risk'
        ? 'accepted-risk'
        : '';
  if (!DECISION_ACTIONS.has(action)) {
    return {
      ok: false,
      status: 400,
      code: 'finding_action_invalid',
      message: 'action 只能是 waive 或 accept-risk',
    };
  }
  if (!SAFE_REF_RE.test(taskId) || !SAFE_REF_RE.test(findingId)) {
    return {
      ok: false,
      status: 400,
      code: 'finding_ref_invalid',
      message: '需要提供合法的 taskId 与 findingId',
    };
  }
  const baseProjection = projectFindingsFromRun(run, { applyDecisions: false });
  const row = baseProjection.findings.find((item) => item.taskId === taskId && item.id === findingId);
  if (!row) {
    return { ok: false, status: 404, code: 'finding_missing', message: '找不到这条复核问题' };
  }
  if (row.baseStatus === 'fixed' || row.baseStatus === 'verified') {
    return {
      ok: false,
      status: 409,
      code: 'finding_not_open',
      message: '这条问题已修复或已验证，不能再标记豁免/接受风险',
    };
  }
  const decision = {
    taskId,
    findingId,
    action,
    at: safeText(input?.at || new Date().toISOString(), FINDING_LIMITS.at),
    note: safeText(input?.note, FINDING_LIMITS.note),
  };
  const existing = sanitizeFindingDecisions(run?.findingDecisions).filter(
    (item) => !(item.taskId === taskId && item.findingId === findingId),
  );
  const decisions = sanitizeFindingDecisions([...existing, decision]);
  const saved = decisions.find((item) => item.taskId === taskId && item.findingId === findingId) || decision;
  return { ok: true, decision: saved, decisions };
}
