/**
 * 阶段 4A：报告/导出/诊断共用的治理摘要（纯函数、只读、有界、脱敏）。
 *
 * 输出四类结构化摘要：
 * - handoff：黑板/知识按 kind/status/conflict 的计数、未决冲突与有界脱敏摘要；
 * - findings：finding 生命周期各状态计数与未解决/需人工/接受风险/豁免清单；
 * - conflicts：工作区隔离 task 模式的合并冲突（仅相对路径/原因/任务 ID/决定）；
 * - calibration：只读校准口径摘要（样本充足度/探索/trial/费用未知），不自动改权重。
 *
 * 所有自由文本先过报告同款脱敏（凭据、绝对路径）并截断；不读取正文之外的文件、
 * 不调用模型、不写盘。旧运行缺少这些字段时返回空计数而不是报错。
 */

import { maskReportText } from './path-redact.js';
import { FINDING_STATUSES, projectRunFindings } from './task-graph/findings.js';
import { normalizeStepUsage } from './usage-normalize.js';

export const GOVERNANCE_SUMMARY_SCHEMA = 1;

export const GOVERNANCE_LIMITS = Object.freeze({
  scanEntries: 512,
  handoffEntries: 12,
  handoffConflicts: 6,
  boardEntries: 6,
  findingItems: 16,
  conflictItems: 20,
  decisionItems: 20,
  excerpt: 180,
  description: 240,
  suggestion: 160,
  note: 120,
  calibrationNotes: 2,
  scansRuns: 200,
  scanTasks: 32,
  scanSteps: 240,
});

const KNOWN_VERIFICATIONS = new Set(['pending', 'verified', 'disputed']);
const KNOWN_CONFLICTS = new Set(['none', 'open', 'resolved']);
const KNOWN_FINDING_ITEM_STATUSES = new Set([
  'open',
  'reopened',
  'needsHuman',
  'rejectedNeedHuman',
  'accepted-risk',
  'waived',
]);
const FINDING_STATUS_PRIORITY = Object.freeze({
  needsHuman: 0,
  rejectedNeedHuman: 1,
  open: 2,
  reopened: 3,
  'accepted-risk': 4,
  waived: 5,
});
const CONFLICT_DECISIONS = new Set(['keep-base', 'mark-resolved', 'accept-task']);
const SECRET_SENTINEL_RE = /SECRET_[A-Za-z0-9_-]{2,}/gi;
const CREDENTIAL_PLACEHOLDER = '[已隐藏:凭据]';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function rootsOf(run) {
  return [run?.cwd, run?.workspace]
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
}

function cleanCode(value, max = 40) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !/^[A-Za-z0-9_.:-]{1,80}$/.test(raw)) return '';
  return raw.slice(0, max);
}

function safeText(value, max, roots) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  if (!source) return '';
  const masked = maskReportText(source, { max: max + 128, roots });
  const scrubbed = masked.replace(SECRET_SENTINEL_RE, CREDENTIAL_PLACEHOLDER);
  return scrubbed.length > max ? `${scrubbed.slice(0, max)}…` : scrubbed;
}

function num(value, fallback = 0, max = 1_000_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

function finiteOrNull(value, min = 0, max = 1) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function knowledgeListOf(knowledge) {
  if (Array.isArray(knowledge)) return knowledge;
  if (isObject(knowledge) && Array.isArray(knowledge.entries)) return knowledge.entries;
  return [];
}

function boardEntriesOf(board) {
  return isObject(board) && Array.isArray(board.entries) ? board.entries : [];
}

function normalizeConflictState(entry) {
  const raw = typeof entry?.conflictState === 'string' ? entry.conflictState.trim().toLowerCase() : '';
  if (KNOWN_CONFLICTS.has(raw)) return raw;
  return Array.isArray(entry?.conflictsWith) && entry.conflictsWith.length ? 'open' : 'none';
}

function normalizeVerification(entry) {
  const raw = typeof entry?.verification === 'string' ? entry.verification.trim().toLowerCase() : '';
  return KNOWN_VERIFICATIONS.has(raw) ? raw : 'pending';
}

/** 结构化交接摘要：知识计数/未决冲突/有界条目 + 黑板摘要。 */
export function buildHandoffSummary({ knowledge = [], board = null, run = null } = {}) {
  const roots = rootsOf(run);
  const entries = knowledgeListOf(knowledge).filter(isObject).slice(0, GOVERNANCE_LIMITS.scanEntries);
  const byKind = {};
  const byStatus = {};
  const byConflict = { none: 0, open: 0, resolved: 0 };
  let disputed = 0;
  const normalized = entries.map((entry, index) => {
    const kind = cleanCode(String(entry.kind || entry.type || 'unknown').toLowerCase(), 24) || 'unknown';
    const status = cleanCode(String(entry.status || 'unknown').toLowerCase(), 24) || 'unknown';
    const conflictState = normalizeConflictState(entry);
    const verification = normalizeVerification(entry);
    const stage = cleanCode(String(entry.stage || '').toLowerCase(), 20);
    byKind[kind] = (byKind[kind] || 0) + 1;
    byStatus[status] = (byStatus[status] || 0) + 1;
    byConflict[conflictState] += 1;
    if (verification === 'disputed') disputed += 1;
    return {
      index,
      id: cleanCode(entry.id, 40) || `entry-${index + 1}`,
      kind,
      status,
      verification,
      stage,
      conflictState,
      sourceHarness: cleanCode(entry.sourceHarness || entry.authorHarnessId, 40),
      excerpt: safeText(entry.content, GOVERNANCE_LIMITS.excerpt, roots),
      conflictsWith: (Array.isArray(entry.conflictsWith) ? entry.conflictsWith : [])
        .map((id) => cleanCode(id, 40))
        .filter(Boolean)
        .slice(0, 4),
      createdAt: cleanCode(entry.createdAt || entry.updatedAt, 40),
    };
  });
  const priorityOf = (item) => (item.conflictState === 'open' ? 0 : item.verification === 'disputed' ? 1 : 2);
  const ordered = [...normalized].sort(
    (a, b) =>
      priorityOf(a) - priorityOf(b) ||
      String(b.createdAt).localeCompare(String(a.createdAt)) ||
      a.index - b.index,
  );
  const items = ordered.slice(0, GOVERNANCE_LIMITS.handoffEntries).map((item) => ({
    id: item.id,
    kind: item.kind,
    status: item.status,
    verification: item.verification,
    stage: item.stage,
    conflictState: item.conflictState,
    sourceHarness: item.sourceHarness,
    excerpt: item.excerpt,
    ...(item.conflictsWith.length ? { conflictsWith: item.conflictsWith } : {}),
  }));
  const unresolvedConflicts = ordered
    .filter((item) => item.conflictState === 'open' || item.verification === 'disputed')
    .slice(0, GOVERNANCE_LIMITS.handoffConflicts)
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      status: item.status,
      verification: item.verification,
      conflictState: item.conflictState,
      excerpt: item.excerpt,
      ...(item.conflictsWith.length ? { conflictsWith: item.conflictsWith } : {}),
    }));

  const boardAvailable = isObject(board);
  const boardRaw = boardEntriesOf(board).filter(isObject).slice(0, GOVERNANCE_LIMITS.scanEntries);
  const boardStatuses = {};
  for (const entry of boardRaw) {
    const status = cleanCode(String(entry.status || 'unknown').toLowerCase(), 24) || 'unknown';
    boardStatuses[status] = (boardStatuses[status] || 0) + 1;
  }
  const boardItems = boardAvailable
    ? boardRaw.slice(0, GOVERNANCE_LIMITS.boardEntries).map((entry) => ({
        stepId: cleanCode(entry.stepId, 40),
        harnessId: cleanCode(entry.harnessId, 40),
        name: safeText(entry.name, 80, roots),
        label: safeText(entry.label, 60, roots),
        role: cleanCode(entry.role, 20),
        status: cleanCode(String(entry.status || '').toLowerCase(), 24),
        excerpt: safeText(entry.excerpt, GOVERNANCE_LIMITS.excerpt, roots),
        problem: safeText(entry.problem, 80, roots),
      }))
    : [];
  const boardSummary = {
    available: boardAvailable,
    entries: boardRaw.length,
    statusCounts: boardStatuses,
    items: boardItems,
  };
  if (boardAvailable && typeof board.prompt === 'string' && board.prompt) {
    boardSummary.promptExcerpt = safeText(board.prompt, GOVERNANCE_LIMITS.note, roots);
  }
  if (boardAvailable && typeof board.text === 'string' && board.text) {
    boardSummary.textExcerpt = safeText(board.text, GOVERNANCE_LIMITS.note, roots);
  }

  return {
    available: entries.length > 0 || boardAvailable,
    knowledge: {
      total: entries.length,
      byKind,
      byStatus,
      byConflict: { ...byConflict, disputed },
    },
    unresolvedConflicts,
    entries: items,
    board: boardSummary,
  };
}

function projectionOf(run) {
  try {
    return projectRunFindings(run);
  } catch {
    return null;
  }
}

function countsOfProjection(projection) {
  const counts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
  if (projection?.counts) {
    for (const status of FINDING_STATUSES) counts[status] = num(projection.counts[status], 0);
  }
  return counts;
}

/** Finding 生命周期摘要：各状态计数 + 未解决/需人工/接受风险/豁免清单（有界脱敏）。 */
export function buildFindingsSummary(run) {
  const roots = rootsOf(run);
  const projection = projectionOf(run);
  const counts = countsOfProjection(projection);
  const rows = Array.isArray(projection?.findings) ? projection.findings : [];
  const listed = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => KNOWN_FINDING_ITEM_STATUSES.has(row.status))
    .sort(
      (a, b) =>
        (FINDING_STATUS_PRIORITY[a.row.status] ?? 9) - (FINDING_STATUS_PRIORITY[b.row.status] ?? 9) ||
        a.index - b.index,
    );
  const items = listed.slice(0, GOVERNANCE_LIMITS.findingItems).map(({ row }) => ({
    id: cleanCode(row.id, 40),
    taskId: cleanCode(row.taskId, 40),
    taskTitle: safeText(row.taskTitle, 120, roots),
    severity: cleanCode(row.severity, 12) || 'medium',
    category: cleanCode(row.category, 24) || 'review',
    status: cleanCode(row.status, 24),
    description: safeText(row.description, GOVERNANCE_LIMITS.description, roots),
    ...(row.suggestion ? { suggestion: safeText(row.suggestion, GOVERNANCE_LIMITS.suggestion, roots) } : {}),
    ...(isObject(row.decision)
      ? {
          decision: {
            action: cleanCode(row.decision.action, 20),
            at: cleanCode(row.decision.at, 40),
          },
        }
      : {}),
  }));
  return {
    total: num(projection?.total, rows.length),
    truncated: projection?.truncated === true || listed.length > items.length,
    counts,
    items,
  };
}

function conflictContextOf(run) {
  const isolation = run?.workspaceIsolation === 'task' ? 'task' : 'shared';
  const report = isObject(run?.mergeReport) ? run.mergeReport : null;
  const tasks = Array.isArray(run?.graph?.tasks)
    ? run.graph.tasks.slice(0, GOVERNANCE_LIMITS.scanTasks).filter(isObject)
    : [];
  let rawConflicts = Array.isArray(report?.conflicts) ? report.conflicts.filter(isObject) : [];
  if (!rawConflicts.length) {
    rawConflicts = [];
    for (const task of tasks) {
      const list = Array.isArray(task.workspace?.conflicts) ? task.workspace.conflicts : [];
      for (const conflict of list) {
        if (!isObject(conflict)) continue;
        rawConflicts.push({
          ...conflict,
          taskId: conflict.taskId || task.id,
          taskTitle: task.title || task.id || '',
        });
      }
    }
  }
  const rawDecisions = Array.isArray(report?.decisions) ? report.decisions.filter(isObject) : [];
  const needsHuman =
    report?.needsHuman === true ||
    tasks.some((task) => task.needsHuman === true) ||
    rawConflicts.some((item) => item.resolved !== true);
  return { isolation, report, tasks, rawConflicts, rawDecisions, needsHuman };
}

function conflictPath(value, roots) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  return safeText(raw, 200, roots);
}

/** 合并冲突摘要：仅相对路径、原因、任务 ID 与人工决定；不写绝对路径/哈希。 */
export function buildConflictsSummary(run) {
  const roots = rootsOf(run);
  const context = conflictContextOf(run);
  const items = context.rawConflicts.slice(0, GOVERNANCE_LIMITS.conflictItems).map((item) => ({
    path: conflictPath(item.path, roots),
    taskId: cleanCode(item.taskId, 40),
    ...(cleanCode(item.otherTaskId, 40) ? { otherTaskId: cleanCode(item.otherTaskId, 40) } : {}),
    reason: cleanCode(String(item.reason || 'conflict').toLowerCase(), 40) || 'conflict',
    resolved: item.resolved === true,
  }));
  const decisions = context.rawDecisions.slice(0, GOVERNANCE_LIMITS.decisionItems).map((item) => {
    const action = String(item.action || '').trim();
    return {
      path: conflictPath(item.path, roots),
      taskId: cleanCode(item.taskId, 40),
      action: CONFLICT_DECISIONS.has(action) ? action : cleanCode(action, 40) || 'unknown',
      at: cleanCode(item.at, 40),
      ...(item.note ? { note: safeText(item.note, GOVERNANCE_LIMITS.note, roots) } : {}),
      ...(item.applied === true ? { applied: true } : {}),
    };
  });
  return {
    available: Boolean(context.report) || context.isolation === 'task',
    workspaceIsolation: context.isolation,
    total: context.rawConflicts.length,
    unresolved: context.rawConflicts.filter((item) => item.resolved !== true).length,
    needsHuman: context.needsHuman,
    items,
    decisions,
  };
}

/** 本次运行的派活探索统计（只读计数；与校准报告口径一致）。 */
export function summarizeRunExploration(run) {
  const tasks = Array.isArray(run?.graph?.tasks)
    ? run.graph.tasks.slice(0, GOVERNANCE_LIMITS.scanTasks).filter(isObject)
    : [];
  let totalAssignments = 0;
  let explorationCount = 0;
  let hasAudit = false;
  for (const task of tasks) {
    const audit = Array.isArray(task.assignmentAudit) ? task.assignmentAudit.slice(0, 32) : [];
    if (!audit.length) continue;
    hasAudit = true;
    for (const record of audit) {
      if (!isObject(record)) continue;
      totalAssignments += 1;
      if (record.exploration === true || record.reasonCode === 'exploration_sample') {
        explorationCount += 1;
      }
    }
  }
  if (!hasAudit) {
    const events = Array.isArray(run?.events) ? run.events.slice(-200) : [];
    for (const event of events) {
      if (!isObject(event) || event.code !== 'assignment.decided') continue;
      totalAssignments += 1;
      if (event.exploration === true || event.reasonCode === 'exploration_sample') {
        explorationCount += 1;
      }
    }
  }
  return {
    available: totalAssignments > 0,
    totalAssignments,
    explorationCount,
    explorationRatio: totalAssignments > 0 ? round4(explorationCount / totalAssignments) : null,
  };
}

/** 本次运行的费用未知覆盖（仅计时步骤；未知不按 0 计）。 */
export function summarizeRunCost(run) {
  let observations = 0;
  let measured = 0;
  let estimated = 0;
  let unknown = 0;
  const record = (usage) => {
    observations += 1;
    const source = normalizeStepUsage(usage).costSource;
    if (source === 'measured') measured += 1;
    else if (source === 'estimated') estimated += 1;
    else unknown += 1;
  };
  const steps = Array.isArray(run?.steps) ? run.steps.slice(0, GOVERNANCE_LIMITS.scanSteps) : [];
  for (const step of steps) {
    if (
      isObject(step) &&
      step.durationMs !== null &&
      step.durationMs !== undefined &&
      Number.isFinite(Number(step.durationMs))
    ) {
      record(step.usage);
    }
  }
  const synthesis = isObject(run?.synthesis) ? run.synthesis : null;
  if (
    synthesis &&
    String(synthesis.state || '').toUpperCase() === 'COMPLETED' &&
    synthesis.durationMs !== null &&
    synthesis.durationMs !== undefined &&
    Number.isFinite(Number(synthesis.durationMs))
  ) {
    record(synthesis.usage);
  }
  return {
    available: observations > 0,
    observations,
    measured,
    estimated,
    unknown,
    unknownRate: observations > 0 ? round4(unknown / observations) : null,
  };
}

/** 模板版本信息（C-03/D3）：进入报告、导出 summary 与清单。 */
export function buildTemplateSummary(run) {
  const roots = rootsOf(run);
  const workflow = isObject(run?.workflow) ? run.workflow : {};
  const snapshot = isObject(run?.workflowSnapshot) ? run.workflowSnapshot : {};
  const rawVersion = Number(run?.workflowVersion ?? workflow.version ?? snapshot.version);
  const version = Number.isInteger(rawVersion) && rawVersion > 0 && rawVersion < 10_000 ? rawVersion : null;
  const fingerprintRaw = String(run?.workflowFingerprint || '').trim();
  return {
    kind: run?.kind === 'trial' ? 'trial' : 'run',
    workflowId: cleanCode(run?.workflowId || workflow.id || snapshot.id, 40),
    workflowName: safeText(run?.workflowName || workflow.name || snapshot.name || '', 120, roots),
    workflowVersion: version,
    workflowFingerprint: /^[a-f0-9]{16,64}$/i.test(fingerprintRaw)
      ? fingerprintRaw.toLowerCase().slice(0, 64)
      : '',
  };
}

/**
 * 校准/评估只读摘要：若给入 buildCalibration 结果则压缩为计数与一句提示；
 * 否则从本次运行派生（正式/trial、探索比例、费用未知覆盖），并始终注明只读口径。
 */
export function buildCalibrationSummary({ run = null, calibration = null } = {}) {
  const roots = rootsOf(run);
  const source = isObject(calibration)
    ? isObject(calibration.calibration)
      ? calibration.calibration
      : calibration
    : null;
  const calibrationNote =
    '校准报告只读离线生成：不自动修改权重/先验/策略，不新增模型调用或额度；学校 API 不返回计价时费用按未知处理，不编 0，效率仅按耗时。';
  if (
    source &&
    (source.schema === 1 ||
      source.readOnly === true ||
      isObject(source.samples) ||
      isObject(source.costCoverage))
  ) {
    const overall = isObject(source.samples?.overall) ? source.samples.overall : {};
    const confidence = isObject(overall.confidenceCounts) ? overall.confidenceCounts : {};
    const exploration = isObject(source.exploration) ? source.exploration : {};
    const holdout = isObject(source.holdout) ? source.holdout : {};
    const cost = isObject(source.costCoverage) ? source.costCoverage : {};
    const notes = (Array.isArray(source.notes) ? source.notes : [])
      .slice(0, GOVERNANCE_LIMITS.calibrationNotes)
      .map((note) => safeText(note, GOVERNANCE_LIMITS.description, roots))
      .filter(Boolean);
    return {
      available: true,
      basis: 'calibration',
      readOnly: true,
      changesApplied: false,
      policyVersion: cleanCode(source.policyVersion, 40),
      samples: {
        harnesses: num(overall.harnesses, 0),
        harnessesWithSamples: num(overall.harnessesWithSamples, 0),
        harnessesUnknown: num(overall.harnessesUnknown, 0),
        confidenceCounts: {
          stable: num(confidence.stable, 0),
          preliminary: num(confidence.preliminary, 0),
          insufficient: num(confidence.insufficient, 0),
        },
        unknown: overall.unknown === true,
      },
      exploration: {
        available: exploration.available === true,
        totalAssignments: num(exploration.totalAssignments, 0),
        explorationCount: num(exploration.explorationCount, 0),
        explorationRatio: finiteOrNull(exploration.explorationRatio),
        configuredRate: finiteOrNull(exploration.configuredRate),
      },
      holdout: {
        available: holdout.available === true,
        formalCount: num(holdout.formalCount, 0),
        trialCount: num(holdout.trialCount, 0),
      },
      cost: {
        available: cost.available === true,
        observations: num(cost.observations, 0),
        unknown: num(cost.unknown, 0),
        unknownRate: finiteOrNull(cost.unknownRate),
        durationOnlyRate: finiteOrNull(cost.durationOnlyRate),
      },
      notes,
      note: calibrationNote,
    };
  }
  const exploration = summarizeRunExploration(run);
  const cost = summarizeRunCost(run);
  const trial = run?.kind === 'trial';
  return {
    available: true,
    basis: 'run-derived',
    readOnly: true,
    changesApplied: false,
    policyVersion: '',
    samples: null,
    exploration: { ...exploration, configuredRate: null },
    holdout: {
      available: trial,
      formalCount: trial ? 0 : 1,
      trialCount: trial ? 1 : 0,
    },
    cost: { ...cost, durationOnlyRate: null },
    notes: [],
    note: calibrationNote,
  };
}

/** 一次运行的治理摘要总入口（报告/导出共用）。 */
export function buildRunGovernanceSummary({
  run = null,
  knowledge = [],
  board = null,
  calibration = null,
} = {}) {
  return {
    schema: GOVERNANCE_SUMMARY_SCHEMA,
    redacted: true,
    bounded: true,
    runId: cleanCode(run?.id, 40),
    template: buildTemplateSummary(run),
    handoff: buildHandoffSummary({ knowledge, board, run }),
    findings: buildFindingsSummary(run),
    conflicts: buildConflictsSummary(run),
    calibration: buildCalibrationSummary({ run, calibration }),
  };
}

/** 诊断包用的单运行计数（仅计数/代码，无正文/绝对路径）。 */
export function summarizeRunCounts(run) {
  const projection = projectionOf(run);
  const findingCounts = countsOfProjection(projection);
  const conflictContext = conflictContextOf(run);
  const exploration = summarizeRunExploration(run);
  const cost = summarizeRunCost(run);
  return {
    kind: run?.kind === 'trial' ? 'trial' : 'formal',
    findings: {
      total: num(projection?.total, 0),
      counts: findingCounts,
      truncated: projection?.truncated === true,
    },
    conflicts: {
      total: conflictContext.rawConflicts.length,
      unresolved: conflictContext.rawConflicts.filter((item) => item.resolved !== true).length,
      needsHuman: conflictContext.needsHuman,
    },
    exploration,
    cost,
  };
}

/**
 * 诊断包跨运行计数摘要（最多扫描 200 条运行；只返回计数/比例，无正文）。
 * @param {Array<object>} runs
 * @param {{explorationRate?: number}} [options]
 */
export function aggregateDiagnosticsSummary(runs, { explorationRate = 0 } = {}) {
  const list = (Array.isArray(runs) ? runs : [])
    .filter((run) => isObject(run))
    .slice(0, GOVERNANCE_LIMITS.scansRuns);
  const findingCounts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
  let findingsTotal = 0;
  let findingsTruncated = false;
  let runsWithConflicts = 0;
  let conflictsTotal = 0;
  let conflictsUnresolved = 0;
  let conflictsNeedsHuman = false;
  let formal = 0;
  let trial = 0;
  let totalAssignments = 0;
  let explorationCount = 0;
  let observations = 0;
  let measured = 0;
  let estimated = 0;
  let unknown = 0;
  for (const run of list) {
    if (run.kind === 'trial') trial += 1;
    else formal += 1;
    const projection = projectionOf(run);
    const counts = countsOfProjection(projection);
    for (const status of FINDING_STATUSES) findingCounts[status] += counts[status];
    findingsTotal += num(projection?.total, 0);
    if (projection?.truncated === true) findingsTruncated = true;
    const conflictContext = conflictContextOf(run);
    if (conflictContext.rawConflicts.length) {
      runsWithConflicts += 1;
      conflictsTotal += conflictContext.rawConflicts.length;
      conflictsUnresolved += conflictContext.rawConflicts.filter((item) => item.resolved !== true).length;
      if (conflictContext.needsHuman) conflictsNeedsHuman = true;
    }
    const exploration = summarizeRunExploration(run);
    totalAssignments += exploration.totalAssignments;
    explorationCount += exploration.explorationCount;
    const cost = summarizeRunCost(run);
    observations += cost.observations;
    measured += cost.measured;
    estimated += cost.estimated;
    unknown += cost.unknown;
  }
  const configuredRate = finiteOrNull(explorationRate, 0, 1);
  return {
    runsScanned: list.length,
    runs: { formal, trial },
    findings: {
      total: findingsTotal,
      counts: findingCounts,
      truncated: findingsTruncated,
    },
    conflicts: {
      runsWithConflicts,
      total: conflictsTotal,
      unresolved: conflictsUnresolved,
      needsHuman: conflictsNeedsHuman,
    },
    exploration: {
      available: totalAssignments > 0,
      totalAssignments,
      explorationCount,
      explorationRatio: totalAssignments > 0 ? round4(explorationCount / totalAssignments) : null,
      configuredRate: configuredRate === null ? 0 : configuredRate,
    },
    cost: {
      available: observations > 0,
      observations,
      measured,
      estimated,
      unknown,
      unknownRate: observations > 0 ? round4(unknown / observations) : null,
    },
  };
}
