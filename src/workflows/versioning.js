/**
 * 工作流版本对比（C-04）。
 *
 * 纯函数：传入两份模板内容（或版本快照），输出结构化差异；不读写 Store、
 * 不自动混合版本。对比维度覆盖：节点、依赖、模板与节点复核策略、输入参数/
 * 指令、预算、执行者与 C-01 元数据。已有运行结果按版本分别汇总，不做跨版本
 * 直接混算。
 */

import { normalizeReviewIndependence } from '../task-graph/review.js';
import { normalizeRiskLevel, normalizeTemplateReviewPolicy, normalizeWorkflowMeta } from './meta.js';
import { templateFingerprint } from './fingerprint.js';
import { buildStats } from '../stats.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!isObject(value)) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = clone(item);
  return out;
}

function sortedStrings(value) {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ].sort()
    : [];
}

function jsonOf(value) {
  if (Array.isArray(value)) return value.map(jsonOf);
  if (!isObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = jsonOf(value[key]);
  return out;
}

function same(a, b) {
  return JSON.stringify(jsonOf(a)) === JSON.stringify(jsonOf(b));
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRetryPolicy(raw) {
  const source = isObject(raw) ? raw : {};
  return {
    maxAttempts: numberOr(source.maxAttempts, 2),
    fallbackHarness: typeof source.fallbackHarness === 'string' ? source.fallbackHarness : '',
  };
}

function normalizeNodeReviewPolicy(raw) {
  const source = isObject(raw) ? raw : {};
  return {
    maxRevisions: numberOr(source.maxRevisions, 1),
    independence: normalizeReviewIndependence(source.independence),
  };
}

function normalizeConditionOf(raw) {
  if (!isObject(raw)) return null;
  return { op: String(raw.op || 'contains'), value: String(raw.value || '') };
}

function normalizeBranchOf(raw) {
  if (!isObject(raw)) return null;
  return { ref: String(raw.ref || ''), matches: raw.matches !== false };
}

function normalizeWhenOf(raw) {
  if (!isObject(raw)) return null;
  return {
    ref: String(raw.ref || ''),
    op: String(raw.op || 'contains'),
    value: String(raw.value || ''),
    negate: raw.negate === true,
  };
}

function normalizeNode(node) {
  const source = isObject(node) ? node : {};
  return {
    id: String(source.id || ''),
    kind: typeof source.kind === 'string' && source.kind ? source.kind : 'agent',
    title: typeof source.title === 'string' ? source.title : '',
    description: typeof source.description === 'string' ? source.description : '',
    assignedHarness: typeof source.assignedHarness === 'string' ? source.assignedHarness : '',
    dependencies: sortedStrings(source.dependencies),
    requires: sortedStrings(source.requires),
    expectedOutput: sortedStrings(source.expectedOutput),
    inputArtifacts: sortedStrings(source.inputArtifacts),
    files: sortedStrings(source.files),
    reviewer: typeof source.reviewer === 'string' ? source.reviewer : '',
    retryPolicy: normalizeRetryPolicy(source.retryPolicy),
    reviewPolicy: normalizeNodeReviewPolicy(source.reviewPolicy),
    condition: normalizeConditionOf(source.condition),
    branch: normalizeBranchOf(source.branch),
    joinMode: source.joinMode || null,
    joinCount: Number(source.joinCount) || 0,
    templateId: typeof source.templateId === 'string' ? source.templateId : '',
    when: normalizeWhenOf(source.when),
    recoverySafe: source.recoverySafe === true,
  };
}

function nodeBrief(node) {
  return { id: node.id, kind: node.kind, title: node.title };
}

function nodesOf(template) {
  const tasks = Array.isArray(template?.graph?.tasks) ? template.graph.tasks : [];
  const list = tasks.map(normalizeNode).filter((node) => node.id);
  return new Map(list.map((node) => [node.id, node]));
}

function diffNodes(fromMap, toMap) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const [id, node] of toMap) {
    if (!fromMap.has(id)) added.push(nodeBrief(node));
  }
  for (const [id, node] of fromMap) {
    if (!toMap.has(id)) {
      removed.push(nodeBrief(node));
      continue;
    }
    const next = toMap.get(id);
    const changes = {};
    for (const field of [
      'kind',
      'title',
      'description',
      'assignedHarness',
      'dependencies',
      'requires',
      'expectedOutput',
      'inputArtifacts',
      'files',
      'reviewer',
      'retryPolicy',
      'reviewPolicy',
      'condition',
      'branch',
      'joinMode',
      'joinCount',
      'templateId',
      'when',
      'recoverySafe',
    ]) {
      if (!same(node[field], next[field]))
        changes[field] = { from: clone(node[field]), to: clone(next[field]) };
    }
    if (Object.keys(changes).length) changed.push({ id, title: next.title || node.title, changes });
  }
  // 输出顺序稳定：按 id 排，避免同一份差异在不同顺序下抖动。
  added.sort((a, b) => a.id.localeCompare(b.id));
  removed.sort((a, b) => a.id.localeCompare(b.id));
  changed.sort((a, b) => a.id.localeCompare(b.id));
  return {
    added,
    removed,
    changed,
    addedIds: added.map((item) => item.id),
    removedIds: removed.map((item) => item.id),
    changedIds: changed.map((item) => item.id),
    unchanged: fromMap.size - removed.length - changed.length,
  };
}

function edgePairs(map) {
  const out = [];
  for (const node of map.values()) {
    for (const dep of node.dependencies || []) out.push({ node: node.id, dependency: dep });
  }
  return out;
}

function pairKey(edge) {
  return `${edge.node}->${edge.dependency}`;
}

function diffDependencies(fromMap, toMap) {
  const fromEdges = edgePairs(fromMap);
  const toEdges = edgePairs(toMap);
  const fromKeys = new Set(fromEdges.map(pairKey));
  const toKeys = new Set(toEdges.map(pairKey));
  const added = toEdges.filter((edge) => !fromKeys.has(pairKey(edge)));
  const removed = fromEdges.filter((edge) => !toKeys.has(pairKey(edge)));
  added.sort((a, b) => pairKey(a).localeCompare(pairKey(b)));
  removed.sort((a, b) => pairKey(a).localeCompare(pairKey(b)));
  return {
    added,
    removed,
    addedPairs: added.map(pairKey),
    removedPairs: removed.map(pairKey),
  };
}

function paramMap(template) {
  const params = Array.isArray(template?.params) ? template.params : [];
  const out = new Map();
  for (const param of params) {
    if (!isObject(param) || typeof param.name !== 'string' || !param.name) continue;
    out.set(param.name, {
      name: param.name,
      label: typeof param.label === 'string' ? param.label : '',
      type: typeof param.type === 'string' ? param.type : 'string',
      required: param.required === true,
      default: param.default ?? null,
      options: Array.isArray(param.options) ? [...param.options] : [],
      pattern: typeof param.pattern === 'string' ? param.pattern : '',
      maxLength: Number(param.maxLength) || 0,
    });
  }
  return out;
}

function diffParams(fromTemplate, toTemplate) {
  const fromMap = paramMap(fromTemplate);
  const toMap = paramMap(toTemplate);
  const added = [];
  const removed = [];
  const changed = [];
  for (const [name, param] of toMap) {
    if (!fromMap.has(name)) added.push(clone(param));
  }
  for (const [name, param] of fromMap) {
    if (!toMap.has(name)) {
      removed.push(clone(param));
      continue;
    }
    const next = toMap.get(name);
    const changes = {};
    for (const field of ['label', 'type', 'required', 'default', 'options', 'pattern', 'maxLength']) {
      if (!same(param[field], next[field]))
        changes[field] = { from: clone(param[field]), to: clone(next[field]) };
    }
    if (Object.keys(changes).length) changed.push({ name, changes });
  }
  added.sort((a, b) => a.name.localeCompare(b.name));
  removed.sort((a, b) => a.name.localeCompare(b.name));
  changed.sort((a, b) => a.name.localeCompare(b.name));
  return {
    added,
    removed,
    changed,
    addedNames: added.map((item) => item.name),
    removedNames: removed.map((item) => item.name),
    changedNames: changed.map((item) => item.name),
  };
}

function normalizedBudget(template) {
  const raw = template?.defaults?.budget;
  if (!isObject(raw)) return null;
  const limits = isObject(raw.limits) ? raw.limits : {};
  const normalizedLimits = {};
  for (const key of Object.keys(limits).sort()) {
    const value = limits[key];
    normalizedLimits[key] = value === undefined || value === null ? null : Number(value);
  }
  return {
    policy: ['stop', 'ask', 'degrade'].includes(raw.policy) ? raw.policy : 'stop',
    limits: normalizedLimits,
  };
}

function diffBudget(fromTemplate, toTemplate) {
  const from = normalizedBudget(fromTemplate);
  const to = normalizedBudget(toTemplate);
  const fromLimits = from?.limits || {};
  const toLimits = to?.limits || {};
  const limits = { added: {}, removed: {}, changed: {} };
  for (const key of Object.keys(toLimits)) {
    if (!(key in fromLimits)) limits.added[key] = toLimits[key];
    else if (!same(fromLimits[key], toLimits[key])) {
      limits.changed[key] = { from: fromLimits[key], to: toLimits[key] };
    }
  }
  for (const key of Object.keys(fromLimits)) {
    if (!(key in toLimits)) limits.removed[key] = fromLimits[key];
  }
  const policyChanged = (from?.policy || null) !== (to?.policy || null);
  const limitsChanged =
    Object.keys(limits.added).length > 0 ||
    Object.keys(limits.removed).length > 0 ||
    Object.keys(limits.changed).length > 0;
  const changed = !same(from, to) || policyChanged || limitsChanged;
  return {
    changed,
    from,
    to,
    policy: { from: from?.policy || null, to: to?.policy || null, changed: policyChanged },
    limits,
  };
}

function diffExecutors(fromTemplate, toTemplate, fromMap, toMap) {
  const fromDefaults = sortedStrings(fromTemplate?.defaults?.harnesses);
  const toDefaults = sortedStrings(toTemplate?.defaults?.harnesses);
  const fromSet = new Set(fromDefaults);
  const toSet = new Set(toDefaults);
  const nodeChanges = [];
  for (const [id, next] of toMap) {
    const before = fromMap.get(id);
    if (!before) continue;
    const changes = {};
    for (const [field, pick] of [
      ['assignedHarness', (node) => node.assignedHarness],
      ['reviewer', (node) => node.reviewer],
      ['fallbackHarness', (node) => node.retryPolicy.fallbackHarness],
    ]) {
      if (!same(pick(before), pick(next))) changes[field] = { from: pick(before), to: pick(next) };
    }
    if (Object.keys(changes).length) nodeChanges.push({ id, changes });
  }
  nodeChanges.sort((a, b) => a.id.localeCompare(b.id));
  const defaultHarnesses = {
    from: fromDefaults,
    to: toDefaults,
    added: toDefaults.filter((id) => !fromSet.has(id)),
    removed: fromDefaults.filter((id) => !toSet.has(id)),
  };
  const changed =
    defaultHarnesses.added.length > 0 || defaultHarnesses.removed.length > 0 || nodeChanges.length > 0;
  return { changed, defaultHarnesses, nodeChanges };
}

function diffReviewPolicy(fromTemplate, toTemplate, fromMap, toMap) {
  const from = normalizeTemplateReviewPolicy(fromTemplate?.reviewPolicy);
  const to = normalizeTemplateReviewPolicy(toTemplate?.reviewPolicy);
  const nodeChanges = [];
  for (const [id, next] of toMap) {
    const before = fromMap.get(id);
    if (!before) continue;
    if (!same(before.reviewPolicy, next.reviewPolicy)) {
      nodeChanges.push({ id, from: before.reviewPolicy, to: next.reviewPolicy });
    }
  }
  nodeChanges.sort((a, b) => a.id.localeCompare(b.id));
  const changed = !same(from, to) || nodeChanges.length > 0;
  return { changed, from, to, changes: changed ? { from, to } : null, nodeChanges };
}

function diffMetadata(fromTemplate, toTemplate) {
  const from = normalizeWorkflowMeta(fromTemplate);
  const to = normalizeWorkflowMeta(toTemplate);
  const fields = {
    name: [fromTemplate?.name || '', toTemplate?.name || ''],
    description: [from.description, to.description],
    domain: [from.domain, to.domain],
    tags: [from.tags, to.tags],
    requiredCapabilities: [from.requiredCapabilities, to.requiredCapabilities],
    expectedDeliverables: [from.expectedDeliverables, to.expectedDeliverables],
    acceptanceCriteria: [from.acceptanceCriteria, to.acceptanceCriteria],
    riskLevel: [normalizeRiskLevel(from.riskLevel), normalizeRiskLevel(to.riskLevel)],
    recommendedHarnesses: [from.recommendedHarnesses, to.recommendedHarnesses],
  };
  const changes = {};
  for (const [field, [before, after]] of Object.entries(fields)) {
    if (!same(before, after)) changes[field] = { from: clone(before), to: clone(after) };
  }
  return { changed: Object.keys(changes).length > 0, changes };
}

/** 对比两份模板内容（版本快照或当前模板均可）。 */
export function compareTemplates(fromTemplate, toTemplate) {
  const from = isObject(fromTemplate) ? fromTemplate : {};
  const to = isObject(toTemplate) ? toTemplate : {};
  const fromMap = nodesOf(from);
  const toMap = nodesOf(to);
  const nodes = diffNodes(fromMap, toMap);
  const dependencies = diffDependencies(fromMap, toMap);
  const reviewPolicy = diffReviewPolicy(from, to, fromMap, toMap);
  const params = diffParams(from, to);
  const promptTemplate = {
    changed: (from.promptTemplate || '') !== (to.promptTemplate || ''),
    from: from.promptTemplate || '',
    to: to.promptTemplate || '',
  };
  const budget = diffBudget(from, to);
  const executors = diffExecutors(from, to, fromMap, toMap);
  const metadata = diffMetadata(from, to);
  const changed =
    nodes.added.length > 0 ||
    nodes.removed.length > 0 ||
    nodes.changed.length > 0 ||
    dependencies.added.length > 0 ||
    dependencies.removed.length > 0 ||
    reviewPolicy.changed ||
    params.added.length > 0 ||
    params.removed.length > 0 ||
    params.changed.length > 0 ||
    promptTemplate.changed ||
    budget.changed ||
    executors.changed ||
    metadata.changed;
  const fromFingerprint = from.fingerprint || templateFingerprint(from);
  const toFingerprint = to.fingerprint || templateFingerprint(to);
  return {
    from: { version: Number(from.version) || 0, fingerprint: fromFingerprint, name: from.name || '' },
    to: { version: Number(to.version) || 0, fingerprint: toFingerprint, name: to.name || '' },
    changed,
    unchanged: !changed,
    sameContent: fromFingerprint === toFingerprint,
    nodes,
    dependencies,
    edges: dependencies,
    reviewPolicy,
    inputs: {
      params,
      promptTemplate,
      paramsChanged: params.added.length + params.removed.length + params.changed.length > 0,
    },
    params,
    budget,
    executors,
    metadata,
  };
}

/** 按工作流/版本分别汇总已有运行结果：不同版本不混合计算。 */
export function compareRunsByVersion(runs = [], { workflowId = '', from = null, to = null } = {}) {
  const all = Array.isArray(runs) ? runs : [];
  const scoped = all.filter((run) => {
    if (!run || typeof run !== 'object') return false;
    const id = run.workflowId || run.workflow?.id || '';
    return workflowId ? id === workflowId : true;
  });
  const versionOf = (run) => {
    const n = Number(run.workflowVersion ?? run.workflow?.version);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const summary = (version) => {
    const list = scoped.filter((run) => versionOf(run) === version);
    const official = list.filter((run) => run.kind !== 'trial');
    const stats = buildStats(official, { days: 0 });
    return {
      version,
      runs: official.length,
      trialsExcluded: list.length - official.length,
      sufficient: official.length >= 3,
      insufficient: official.length < 3,
      overall: stats.overall,
      byWorkflowVersion: stats.byWorkflowVersion,
      note: official.length < 3 ? `样本不足（${official.length}/3 次运行）` : '',
    };
  };
  return {
    workflowId,
    mixed: false,
    from: from == null ? null : summary(Number(from)),
    to: to == null ? null : summary(Number(to)),
  };
}

/** 版本对比 + 按版本运行结果。 */
export function compareWorkflowVersions(fromTemplate, toTemplate, { runs = [], workflowId = '' } = {}) {
  const diff = compareTemplates(fromTemplate, toTemplate);
  const id = workflowId || fromTemplate?.id || toTemplate?.id || '';
  return {
    ...diff,
    runs: compareRunsByVersion(runs, {
      workflowId: id,
      from: diff.from.version || null,
      to: diff.to.version || null,
    }),
  };
}

export const diffTemplates = compareTemplates;
export const compareTemplateVersions = compareTemplates;
