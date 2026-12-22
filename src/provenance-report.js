/**
 * 结构化溯源报告构建器（B-04）。
 *
 * 只报告记录里真实存在的事实：缺失字段留空或标 unknown/UNREVIEWED，绝不
 * 根据任务状态或 Harness 名字猜「已验证 / 已独立复核」。材料只出现编号、
 * 名称、状态与哈希摘要，不包含材料正文；输出路径只展示运行目录内相对路径。
 */

import { APP_VERSION } from './appinfo.js';
import { parseCitations } from './citations.js';
import { publicRun } from './store/public-shape.js';
import {
  PROVENANCE_LIMITS,
  compactCitation,
  displayPathOf,
  fileStateOf,
  finalConclusionOf,
  reviewRecordOf,
  safeSha,
  sanitizeReportValue,
  str,
} from './provenance-shape.js';

export { PROVENANCE_LIMITS } from './provenance-shape.js';
export { renderProvenanceReport } from './provenance-markdown.js';

export const PROVENANCE_REPORT_SCHEMA = 1;

function newOutputEntry(display) {
  return {
    path: display,
    artifactId: '',
    taskId: '',
    harnessId: '',
    generatedAt: '',
    sha256: '',
    size: null,
    mediaType: '',
    shared: false,
    claimedBy: '',
    currentState: 'unknown',
    generator: '',
  };
}

function ensureOutput(map, run, rawPath) {
  const display = displayPathOf(run, rawPath);
  if (!display) return null;
  let entry = map.get(display);
  if (!entry) {
    entry = newOutputEntry(display);
    map.set(display, entry);
  }
  return entry;
}

function applyPublicArtifact(entry, item) {
  if (item.taskId) entry.taskId = str(item.taskId, 40);
  if (item.harnessId) entry.harnessId = str(item.harnessId, 60);
  if (item.shared === true) entry.shared = true;
  if (item.claimedBy) entry.claimedBy = str(item.claimedBy, 40);
}

function addPublicArtifacts(map, run, pub) {
  for (const item of Array.isArray(pub?.artifacts) ? pub.artifacts : []) {
    const entry = ensureOutput(map, run, item?.path);
    if (entry) applyPublicArtifact(entry, item);
  }
}

function managerArtifactAllowed(item, pub) {
  if (!item || typeof item !== 'object') return false;
  if (item.scope === 'input') return false;
  if (item.runId && pub?.id && item.runId !== pub.id) return false;
  return Boolean(item.path);
}

function applyManagerArtifact(entry, item) {
  if (item.artifactId) entry.artifactId = str(item.artifactId, 60);
  if (item.taskId) entry.taskId = str(item.taskId, 40);
  const harness = item.sourceHarness || item.harnessId;
  if (harness) entry.harnessId = str(harness, 60);
  if (item.sha256) entry.sha256 = safeSha(item.sha256);
  if (Number.isFinite(Number(item.size))) entry.size = Math.max(0, Number(item.size));
  if (item.mediaType) entry.mediaType = str(item.mediaType, 80);
  if (item.shared === true) entry.shared = true;
  if (item.claimedBy) entry.claimedBy = str(item.claimedBy, 40);
  const at = item.updatedAt || item.createdAt || item.generatedAt || '';
  if (at && !entry.generatedAt) entry.generatedAt = str(at, 40);
}

function addManagerArtifacts(map, run, pub, artifacts) {
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    if (!managerArtifactAllowed(item, pub)) continue;
    const entry = ensureOutput(map, run, item.path);
    if (entry) applyManagerArtifact(entry, item);
  }
}

function addTaskPathArtifacts(map, run, task) {
  for (const file of Array.isArray(task?.artifacts) ? task.artifacts : []) {
    const entry = ensureOutput(map, run, file);
    if (!entry) continue;
    if (task.id && !entry.taskId) entry.taskId = str(task.id, 40);
    if (task.assignedHarness && !entry.harnessId) {
      entry.harnessId = str(task.assignedHarness, 60);
    }
  }
}

function applyProvenanceItem(entry, item, task) {
  if (item.by && !entry.harnessId) entry.harnessId = str(item.by, 60);
  if (item.at && !entry.generatedAt) entry.generatedAt = str(item.at, 40);
  if (item.sha256 && !entry.sha256) entry.sha256 = safeSha(item.sha256);
  if (item.shared === true) entry.shared = true;
  if (item.claimedBy && !entry.claimedBy) entry.claimedBy = str(item.claimedBy, 40);
  if (task?.id && !entry.taskId) entry.taskId = str(task.id, 40);
  const provHarness = task?.provenance?.harnessId;
  if (provHarness && !entry.harnessId) entry.harnessId = str(provHarness, 60);
}

function addTaskProvenanceArtifacts(map, run, task) {
  const provenance = task?.provenance && typeof task.provenance === 'object' ? task.provenance : {};
  for (const item of Array.isArray(provenance.artifacts) ? provenance.artifacts : []) {
    if (!item || typeof item.path !== 'string') continue;
    const entry = ensureOutput(map, run, item.path);
    if (entry) applyProvenanceItem(entry, item, task);
  }
}

function addTaskArtifacts(map, run, pub) {
  for (const task of Array.isArray(pub?.graph?.tasks) ? pub.graph.tasks : []) {
    addTaskPathArtifacts(map, run, task);
    addTaskProvenanceArtifacts(map, run, task);
  }
}

function collectOutputFiles(run, pub, artifacts) {
  const map = new Map();
  addPublicArtifacts(map, run, pub);
  addManagerArtifacts(map, run, pub, artifacts);
  addTaskArtifacts(map, run, pub);
  const list = [...map.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, PROVENANCE_LIMITS.maxOutputFiles);
  for (const entry of list) {
    entry.generator = entry.harnessId || entry.taskId || '';
    entry.currentState = fileStateOf(run, entry.path);
  }
  return list;
}

function lastStepByTask(pub) {
  const map = new Map();
  for (const step of Array.isArray(pub?.steps) ? pub.steps : []) {
    if (step && typeof step.taskId === 'string' && step.taskId) map.set(step.taskId, step);
  }
  return map;
}

function provenanceBrief(provenance) {
  if (!provenance) return null;
  return {
    runId: str(provenance.runId, 60),
    projectId: str(provenance.projectId, 40),
    harnessId: str(provenance.harnessId, 60),
    tracked: provenance.tracked === true,
    truncated: provenance.truncated === true,
    sharedCount: Number.isFinite(Number(provenance.sharedCount))
      ? Math.max(0, Number(provenance.sharedCount))
      : 0,
  };
}

function taskArtifactSummary(run, task, provenance) {
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
  const count = Number(provenance?.artifactCount);
  return {
    artifacts: artifacts.slice(0, 16).map((file) => displayPathOf(run, file)),
    artifactCount: Number.isFinite(count) ? count : artifacts.length,
    artifactsTruncated: provenance?.artifactsTruncated === true,
  };
}

function taskTiming(provenance, step) {
  return {
    startedAt: str(provenance?.startedAt || step?.startedAt, 40),
    endedAt: str(provenance?.endedAt || step?.endedAt, 40),
    durationMs: Number.isFinite(Number(step?.durationMs)) ? Number(step.durationMs) : null,
  };
}

function taskReviewStatus(task) {
  const reviews = Array.isArray(task.reviews) ? task.reviews : [];
  if (!reviews.length) return 'UNREVIEWED';
  return str(reviews[reviews.length - 1]?.status || 'UNREVIEWED', 20);
}

function taskExecutionRecord(run, task, step) {
  const provenance = task.provenance && typeof task.provenance === 'object' ? task.provenance : null;
  const executor = str(task.assignedHarness || provenance?.harnessId || step?.harnessId || '', 60);
  const artifactSummary = taskArtifactSummary(run, task, provenance);
  return {
    kind: 'task',
    id: str(task.id, 40),
    taskId: str(task.id, 40),
    title: str(task.title || task.id, 120),
    executor,
    harnessId: executor,
    status: task.skipped ? 'SKIPPED' : str(task.status, 20),
    attempts: Number.isFinite(Number(task.attempts)) ? Number(task.attempts) : 0,
    ...taskTiming(provenance, step),
    error: str(task.error || step?.error, 400),
    ...artifactSummary,
    provenance: provenanceBrief(provenance),
    reviewStatus: taskReviewStatus(task),
    revisions: reportsRevision(task),
  };
}

function reportsRevision(task) {
  let max = 0;
  for (const review of Array.isArray(task?.reviews) ? task.reviews : []) {
    const value = Number(review?.revision);
    if (Number.isFinite(value) && value > max) max = Math.floor(value);
  }
  return max;
}

function synthesisExecutionRecord(synthesis) {
  return {
    kind: 'synthesis',
    id: str(synthesis.id, 40),
    taskId: '',
    title: str(synthesis.label || '汇总', 120),
    executor: str(synthesis.name || synthesis.harnessId || '', 80),
    harnessId: str(synthesis.harnessId, 60),
    status: str(synthesis.state, 20),
    attempts: Number.isFinite(Number(synthesis.attempt)) ? Number(synthesis.attempt) : 1,
    startedAt: str(synthesis.startedAt, 40),
    endedAt: str(synthesis.endedAt, 40),
    durationMs: Number.isFinite(Number(synthesis.durationMs)) ? Number(synthesis.durationMs) : null,
    error: str(synthesis.error, 400),
    reason: str(synthesis.reason, 120),
    failure: synthesis.failure ? sanitizeReportValue(synthesis.failure, 400) : null,
    artifacts: [],
    artifactCount: 0,
    artifactsTruncated: false,
    provenance: null,
    reviewStatus: null,
    revisions: 0,
  };
}

function stepExecutionRecord(step) {
  return {
    kind: 'step',
    id: str(step.id, 40),
    taskId: step.taskId ? str(step.taskId, 40) : '',
    title: str(step.label || step.name || step.id, 120),
    executor: str(step.name || step.harnessId || '', 80),
    harnessId: str(step.harnessId, 60),
    status: str(step.state, 20),
    attempts: Number.isFinite(Number(step.attempt)) ? Number(step.attempt) : 1,
    startedAt: str(step.startedAt, 40),
    endedAt: str(step.endedAt, 40),
    durationMs: Number.isFinite(Number(step.durationMs)) ? Number(step.durationMs) : null,
    error: str(step.error, 400),
    reason: str(step.reason, 120),
    artifacts: [],
    artifactCount: 0,
    artifactsTruncated: false,
    provenance: null,
    reviewStatus: null,
    revisions: 0,
  };
}

function executionRecordsOf(run, pub) {
  const steps = Array.isArray(pub?.steps) ? pub.steps : [];
  const byTask = lastStepByTask(pub);
  const taskIds = new Set();
  const records = [];
  for (const task of Array.isArray(pub?.graph?.tasks) ? pub.graph.tasks : []) {
    if (!task?.id) continue;
    taskIds.add(task.id);
    records.push(taskExecutionRecord(run, task, byTask.get(task.id) || null));
  }
  if (pub?.synthesis?.id) records.push(synthesisExecutionRecord(pub.synthesis));
  for (const step of steps) {
    if (!step?.id) continue;
    if (step.taskId && taskIds.has(step.taskId)) continue;
    if (pub?.synthesis && step.id === pub.synthesis.id) continue;
    records.push(stepExecutionRecord(step));
  }
  return records.slice(0, PROVENANCE_LIMITS.maxExecutions);
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cleanIssue(issue) {
  const clean = {};
  for (const [key, value] of Object.entries(issue ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    if (DANGEROUS_KEYS.has(key)) continue;
    const cleanKey = str(key, 60) || 'field';
    if (DANGEROUS_KEYS.has(cleanKey)) continue;
    const cleanValue = typeof value === 'string' ? str(value, 500) : sanitizeReportValue(value, 500);
    Object.defineProperty(clean, cleanKey, {
      value: cleanValue,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return clean;
}

function makeIssuePush(issues) {
  return (issue) => {
    if (issues.length >= PROVENANCE_LIMITS.maxIssues) return;
    const clean = cleanIssue(issue);
    if (Object.keys(clean).length) issues.push(clean);
  };
}

function pushRunIssues(push, run, pub) {
  if (run?.state && run.state !== 'COMPLETED') {
    push({
      kind: 'run',
      status: str(run.state, 20),
      title: '运行未正常完成',
      detail: str(pub?.note || run.note || run.outcome || '', 400),
    });
  } else if (pub?.outcome === 'partial') {
    push({ kind: 'run', status: 'partial', title: '运行只部分完成', detail: str(pub?.note, 400) });
  }
}

function pushTaskIssues(push, pub) {
  for (const task of Array.isArray(pub?.graph?.tasks) ? pub.graph.tasks : []) {
    const status = task.skipped ? 'SKIPPED' : str(task.status, 20);
    if (['FAILED', 'TIMED_OUT', 'BLOCKED'].includes(status)) {
      push({
        kind: 'task',
        taskId: task.id,
        status,
        title: `任务 ${task.id} 未完成`,
        detail: str(task.error || status, 400),
      });
    } else if (task.needsHuman === true) {
      push({
        kind: 'task',
        taskId: task.id,
        status,
        title: `任务 ${task.id} 等待人工处理`,
        detail: str(task.error || '', 400),
      });
    }
  }
}

function pushQualityIssues(push, pub, qualityBlocked) {
  const quality = pub?.quality;
  if (!quality || (!qualityBlocked && quality.verdict !== 'attention')) return;
  push({
    kind: 'quality',
    status: str(quality.verdict, 20),
    title: qualityBlocked ? '质量结论为「有问题」' : '质量结论需要留意',
    detail: str(quality.summary || (quality.reasons || []).join('；') || '', 400),
  });
  for (const reason of Array.isArray(quality.reasons) ? quality.reasons : []) {
    push({ kind: 'quality_reason', title: str(reason, 300) });
  }
  const checks = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
  for (const check of checks) {
    if (check.level === 'info') continue;
    push({
      kind: 'quality_check',
      taskId: check.taskId || '',
      status: check.level,
      title: str(check.detail || check.id, 300),
    });
  }
  for (const line of Array.isArray(quality.modelReview?.contradictions)
    ? quality.modelReview.contradictions
    : []) {
    push({ kind: 'quality_contradiction', title: str(line, 300) });
  }
}

function pushReviewStatusIssue(push, record) {
  const final = record.finalReview;
  if (final.status === 'UNREVIEWED') {
    push({
      kind: 'review',
      taskId: record.taskId,
      status: final.status,
      title: `任务 ${record.taskId} 未经有效复核`,
      detail: str(final.reason || final.reasonCode || '没有复核记录', 300),
    });
    return;
  }
  if (['REJECT', 'REQUEST_CHANGES'].includes(final.status)) {
    push({
      kind: 'review',
      taskId: record.taskId,
      status: final.status,
      title: `任务 ${record.taskId} 复核结论为 ${final.status}`,
      detail: str(final.summary || final.reason || '', 300),
    });
    return;
  }
  if (final.independenceOk !== true) {
    push({
      kind: 'review_independence',
      taskId: record.taskId,
      status: final.status,
      title: `任务 ${record.taskId} 复核独立性未确认`,
      detail: `策略 ${record.policy} · 复核者 ${record.reviewer || '未记录'}`,
    });
  }
}

function pushReviewDetailIssues(push, record) {
  const final = record.finalReview;
  for (const issue of final.issues) {
    const description = issue.description || issue.title || issue.id || '';
    push({
      kind: 'review_issue',
      taskId: record.taskId,
      status: issue.severity || '',
      title: str(description, 300),
      detail: str([description, issue.suggestion || ''].filter(Boolean).join(' · '), 500),
    });
  }
  for (const criterion of final.criteria) {
    if (criterion.status === 'PASS') continue;
    push({
      kind: 'review_criterion',
      taskId: record.taskId,
      status: criterion.status,
      title: str(criterion.name, 120),
      detail: str(criterion.reason, 300),
    });
  }
  for (const item of final.unverified) {
    push({
      kind: 'review_unverified',
      taskId: record.taskId,
      status: 'UNVERIFIED',
      title: '复核无法确认',
      detail: str(item, 300),
    });
  }
  for (const problem of final.problems) {
    push({
      kind: 'review_problem',
      taskId: record.taskId,
      status: 'UNREVIEWED',
      title: '复核过程问题',
      detail: str(problem, 300),
    });
  }
}

function pushReviewIssues(push, reviewRecords) {
  for (const record of reviewRecords) {
    pushReviewStatusIssue(push, record);
    pushReviewDetailIssues(push, record);
  }
}

function pushMaterialIssues(push, pub) {
  for (const item of Array.isArray(pub?.materials) ? pub.materials : []) {
    const status = str(item?.status, 20);
    if (!status || ['text', 'extracted', 'image'].includes(status)) continue;
    push({
      kind: 'material',
      status,
      title: `材料 ${item?.id || '?'} 无法作为完整正文证据`,
      detail: `${str(item?.name, 120)}${item?.reason ? ` · ${str(item.reason, 200)}` : ''}`,
    });
  }
}

function buildUnresolved({ run, pub, qualityBlocked, reviewRecords }) {
  const issues = [];
  const push = makeIssuePush(issues);
  pushRunIssues(push, run, pub);
  pushTaskIssues(push, pub);
  pushQualityIssues(push, pub, qualityBlocked);
  pushReviewIssues(push, reviewRecords);
  pushMaterialIssues(push, pub);
  return { issues, push };
}

function rangeKey(item) {
  const from = Number(item?.from) > 0 ? Math.floor(Number(item.from)) : 0;
  const to = Number(item?.to) > 0 ? Math.floor(Number(item.to)) : from;
  return { from, to, key: `${item?.type}:${item?.id}:${from}-${to}` };
}

function buildCitationLookup(citations) {
  const byKey = new Map();
  const byTypeId = new Map();
  for (const item of citations) {
    if (!item) continue;
    const { key } = rangeKey(item);
    byKey.set(key, item);
    const typeId = `${item.type}:${item.id}`;
    const list = byTypeId.get(typeId) || [];
    list.push(item);
    byTypeId.set(typeId, list);
  }
  return (parsed) => {
    const { key } = rangeKey(parsed);
    const hit = byKey.get(key);
    if (hit) return [hit];
    const same = byTypeId.get(`${parsed.type}:${parsed.id}`) || [];
    return same.length === 1 ? same : [];
  };
}

function tokenHasValidRecord(token, records, qualityBlocked, blockedTasks) {
  if (qualityBlocked) return false;
  if (token.type === 'external') return false;
  if (token.type === 'task' && blockedTasks.has(token.id)) return false;
  return records.some((item) => item.valid === true && item.status === 'valid');
}

function tokenReason(token, records, qualityBlocked, blockedTasks) {
  if (qualityBlocked) return '质量结论为 defective';
  if (!records.length) return `${token.raw || `[${token.type}:${token.id}]`} 没有对应的引用记录`;
  const anyValid = records.some((item) => item.valid === true && item.status === 'valid');
  if (!anyValid) {
    const first = records[0];
    return `${first.raw || token.raw || token.id}：${first.reason || first.status || '无效'}`;
  }
  if (token.type === 'task' && blockedTasks.has(token.id)) return `${token.id} 的复核未通过`;
  if (token.type === 'external') return `${token.raw || token.id} 是未验证的外部来源`;
  return '';
}

function toggleFence(trimmed, state) {
  const fence = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!fence) return state;
  const marker = fence[1][0];
  if (!state.inFence) return { inFence: true, marker };
  return marker === state.marker ? { inFence: false, marker: '' } : state;
}

function parseFinalConclusion({ pub, finalConclusion, qualityBlocked, reviewRecords, push }) {
  const verified = [];
  const blockedTasks = new Set(
    reviewRecords
      .filter((record) => ['REJECT', 'REQUEST_CHANGES'].includes(record.finalReview.status))
      .map((record) => record.taskId),
  );
  const recordsOf = buildCitationLookup(Array.isArray(pub?.citations) ? pub.citations : []);
  let fence = { inFence: false, marker: '' };
  let verifiedCount = 0;
  for (const rawLine of String(finalConclusion.text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    fence = toggleFence(trimmed, fence);
    if (fence.inFence || !trimmed) continue;
    const parsed = parseCitations(trimmed, { sources: pub?.sources || [] });
    if (!parsed.length) continue;
    const resolved = parsed.map((token) => ({ token, records: recordsOf(token) }));
    const valid = resolved.every(({ token, records }) =>
      tokenHasValidRecord(token, records, qualityBlocked, blockedTasks),
    );
    const lineText = str(trimmed, PROVENANCE_LIMITS.maxLineChars);
    const citations = resolved
      .flatMap(({ records }) => records.map((item) => compactCitation(item)).filter(Boolean))
      .slice(0, 16);
    if (valid && verifiedCount < PROVENANCE_LIMITS.maxVerifiedConclusions) {
      verifiedCount += 1;
      verified.push({ text: lineText, citations });
      continue;
    }
    const reasons = new Set(
      resolved
        .map(({ token, records }) => tokenReason(token, records, qualityBlocked, blockedTasks))
        .filter(Boolean),
    );
    push({
      kind: 'conclusion_unverified',
      status: 'unverified',
      title: '结论行未能通过验证',
      detail: lineText,
      reason: [...reasons].slice(0, 4).join('；') || '引用无效或缺乏有效来源',
    });
  }
  return verified;
}

function invalidCitationsOf(pub) {
  const citations = Array.isArray(pub?.citations) ? pub.citations : [];
  return citations
    .filter((item) => item && (item.valid !== true || item.status !== 'valid'))
    .slice(0, PROVENANCE_LIMITS.maxLimitsItems)
    .map((item) => {
      const compact = compactCitation(item);
      if (!compact) return null;
      return {
        type: compact.type,
        id: compact.id,
        raw: compact.raw,
        from: compact.from,
        to: compact.to,
        status: compact.status,
        reason: compact.reason,
        ...(compact.path ? { path: compact.path } : {}),
      };
    })
    .filter(Boolean);
}

function externalSourceItem(source) {
  return {
    id: str(source.id, 120),
    title: str(source.name || source.title, 80),
    status: 'unverified',
    reason: '外部来源尚无生产闭环，保持未验证',
    ...(str(source.url, 300) ? { url: str(source.url, 300) } : {}),
  };
}

function externalCitationItem(item) {
  return {
    id: str(item.id, 120),
    title: '',
    status: str(item.status || 'unverified', 20),
    reason: str(item.reason || '外部来源尚无生产闭环，保持未验证', 200),
    ...(str(item.path, 300) ? { url: str(item.path, 300) } : {}),
  };
}

function externalOf(pub) {
  const seen = new Set();
  const out = [];
  for (const source of Array.isArray(pub?.sources) ? pub.sources : []) {
    if (!source || source.type !== 'external' || !source.id) continue;
    const key = str(source.id, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(externalSourceItem(source));
  }
  for (const item of Array.isArray(pub?.citations) ? pub.citations : []) {
    if (!item || item.type !== 'external' || !item.id) continue;
    const key = str(item.id, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(externalCitationItem(item));
  }
  return out;
}

function truncatedOf(pub) {
  const sources = Array.isArray(pub?.sources) ? pub.sources : [];
  const tasks = Array.isArray(pub?.graph?.tasks) ? pub.graph.tasks : [];
  const materials = Array.isArray(pub?.materials) ? pub.materials : [];
  const steps = Array.isArray(pub?.steps) ? pub.steps : [];
  return {
    tasks: Number(pub?.graph?.truncated) > 0,
    sources: sources.some((item) => item?.artifactsTruncated === true),
    provenance: tasks.some((task) => task?.provenance?.artifactsTruncated === true),
    materials: materials.some((item) => item?.truncated === true),
    conclusions: pub?.synthesis?.truncated === true || steps.some((step) => step?.truncated === true),
  };
}

function buildUnknowns({ pub, external, invalidCitations, truncated, reviewRecords, outputFiles }) {
  const unknowns = [];
  const add = (value) => {
    if (!value || unknowns.includes(value) || unknowns.length >= PROVENANCE_LIMITS.maxLimitsItems) {
      return;
    }
    unknowns.push(str(value, 300));
  };
  const tasks = Array.isArray(pub?.graph?.tasks) ? pub.graph.tasks : [];
  if (external.length) {
    add('外部来源没有可验证闭环，引用保持 unverified，不当作已验证结论依据。');
  }
  if (invalidCitations.length) {
    add(`有 ${invalidCitations.length} 条引用不是有效状态，不能作为已验证结论依据。`);
  }
  if (truncated.tasks) add('任务图记录被截断，未记录的任务不在本报告中。');
  if (truncated.sources) add('来源索引的产物列表被截断，未列出的产物无法仅凭索引确认。');
  if (truncated.provenance) add('部分任务的 provenance 产物列表被截断，产出归属可能不完整。');
  if (truncated.materials) add('部分材料正文被截断，行号校验只覆盖已读部分。');
  if (truncated.conclusions) add('最终结论或步骤正文被截断，报告中的引用只基于已保留内容。');
  if (tasks.length && tasks.some((task) => !task?.provenance)) {
    add('部分旧任务记录缺少 provenance 字段，生成者/产物归属无法确认。');
  }
  if (tasks.length && reviewRecords.some((record) => record.revisionCount === 0)) {
    add('部分任务没有复核记录，按 UNREVIEWED 处理。');
  }
  if (
    reviewRecords.some(
      (record) =>
        ['different-provider', 'different-family'].includes(record.policy) &&
        record.finalReview.independenceOk !== true,
    )
  ) {
    add('独立复核策略依赖 provider/family 元数据，元数据缺失时按 UNREVIEWED 处理。');
  }
  if (outputFiles.some((item) => item.currentState === 'missing')) {
    add('有输出文件当前已不在磁盘上，sha256 只代表记录时的索引值。');
  } else if (
    outputFiles.some((item) => item.currentState === 'unknown' || item.currentState === 'unverified')
  ) {
    add('部分输出文件当前状态无法安全确认（缺少运行目录或路径不在范围内）。');
  }
  if (outputFiles.some((item) => !item.sha256)) {
    add('部分输出文件没有 sha256 记录（可能超出哈希上限或尚未索引）。');
  }
  return unknowns;
}

function buildLimits({ pub, outputFiles, reviewRecords }) {
  const invalidCitations = invalidCitationsOf(pub);
  const unverifiedExternal = externalOf(pub);
  const truncated = truncatedOf(pub);
  const unknowns = buildUnknowns({
    pub,
    external: unverifiedExternal,
    invalidCitations,
    truncated,
    reviewRecords,
    outputFiles,
  });
  return {
    invalidCitations,
    unverifiedExternal,
    truncated,
    unknowns,
  };
}

function overviewOf(pub) {
  return {
    runId: str(pub.id, 60),
    projectId: str(pub.projectId, 40),
    title: str(pub.title || pub.id || '协作记录', 200),
    mode: str(pub.mode, 20),
    state: str(pub.state, 20),
    outcome: pub.outcome ? str(pub.outcome, 20) : null,
    createdAt: str(pub.createdAt, 40),
    endedAt: str(pub.endedAt, 40),
    harnessIds: Array.isArray(pub.harnessIds) ? pub.harnessIds.slice(0, 20).map((id) => str(id, 40)) : [],
    prompt: str(pub.prompt, 8000),
    quality: pub.quality
      ? {
          verdict: str(pub.quality.verdict, 20),
          summary: str(pub.quality.summary, 300),
          reasons: (pub.quality.reasons || []).slice(0, 20).map((item) => str(item, 240)),
        }
      : null,
  };
}

/**
 * 构建结构化溯源报告对象（纯数据，可序列化为 provenance.json）。
 *
 * @param {object} input
 * @param {object} input.run 原始运行记录（或公开快照）
 * @param {Array} [input.artifacts] 产物索引元数据（ArtifactManager.list 形状）
 * @param {string} [input.exportedAt]
 */
export function buildProvenanceReport({ run, artifacts = [], exportedAt = new Date().toISOString() } = {}) {
  const pub = publicRun(run) || {};
  const qualityBlocked = pub.quality?.verdict === 'defective';
  const reviewRecords = (Array.isArray(pub.graph?.tasks) ? pub.graph.tasks : []).map((task) =>
    reviewRecordOf(task, task?.assignedHarness),
  );
  const finalConclusion = finalConclusionOf(run, pub);
  const outputFiles = collectOutputFiles(run, pub, artifacts);
  const executionRecords = executionRecordsOf(run, pub);
  const { issues: unresolvedIssues, push } = buildUnresolved({
    run,
    pub,
    qualityBlocked,
    reviewRecords,
  });
  const verifiedConclusions = parseFinalConclusion({
    pub,
    finalConclusion,
    qualityBlocked,
    reviewRecords,
    push,
  });
  return {
    schema: PROVENANCE_REPORT_SCHEMA,
    kind: 'provenance',
    generatedAt: str(exportedAt, 40),
    tool: 'icolink',
    toolVersion: APP_VERSION,
    overview: overviewOf(pub),
    finalConclusion,
    verifiedConclusions,
    unresolvedIssues,
    outputFiles,
    executionRecords,
    reviewRecords,
    limits: buildLimits({ pub, outputFiles, reviewRecords }),
  };
}

/** 报告摘要（用于 manifest / 提示）。 */
export function describeProvenanceReport(report) {
  if (!report || typeof report !== 'object') return '';
  const verified = Array.isArray(report.verifiedConclusions) ? report.verifiedConclusions.length : 0;
  const issues = Array.isArray(report.unresolvedIssues) ? report.unresolvedIssues.length : 0;
  const outputs = Array.isArray(report.outputFiles) ? report.outputFiles.length : 0;
  return `已验证结论 ${verified} 条 · 未决问题 ${issues} 条 · 输出文件 ${outputs} 个`;
}
