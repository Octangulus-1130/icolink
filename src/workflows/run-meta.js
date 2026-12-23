/**
 * 运行记录上的工作流溯源（C-03 隐藏前置）。
 *
 * 从模板启动的运行必须能回答「它来自哪个模板、哪个版本、当时内容指纹是什么」。
 * 旧运行没有这些字段时统一投影为空值/未知，不把它们伪装成「未归属」以外的
 * 任何模板；恢复/重试/分支出来的运行沿用父运行的归属。
 */

import { clampInt, redact } from '../util.js';
import { normalizeTemplateReviewPolicy, normalizeWorkflowMeta } from './meta.js';

const WORKFLOW_ID_RE = /^wf_[a-z0-9]{8,16}$/;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

const text = (value, max) =>
  typeof value === 'string'
    ? redact(value)
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, max)
    : '';

function boundedStringList(raw, maxItems, maxChars) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item === 'string' && item.trim())
    .slice(0, maxItems)
    .map((item) => text(item, maxChars));
}

function sanitizeParams(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => ({
      name: text(item.name, 32),
      label: text(item.label, 40),
      type: ['string', 'number', 'boolean', 'enum'].includes(item.type) ? item.type : 'string',
      required: item.required === true,
      default: item.default === undefined || item.default === null ? null : item.default,
      options: boundedStringList(item.options, 20, 60),
      pattern: text(item.pattern, 200),
      maxLength: clampInt(item.maxLength, 0, 2000, 0),
    }))
    .filter((item) => item.name);
}

function sanitizeDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const budget =
    raw.budget && typeof raw.budget === 'object' && !Array.isArray(raw.budget)
      ? {
          policy: ['stop', 'ask', 'degrade'].includes(raw.budget.policy) ? raw.budget.policy : 'stop',
          limits: raw.budget.limits && typeof raw.budget.limits === 'object' ? raw.budget.limits : {},
        }
      : null;
  return {
    harnesses: boundedStringList(raw.harnesses, 8, 40),
    mode: ['broadcast', 'roundtable', 'relay', 'lead'].includes(raw.mode) ? raw.mode : 'lead',
    rounds: clampInt(raw.rounds, 1, 12, 3),
    synthesize: raw.synthesize !== false,
    timeoutSec: clampInt(raw.timeoutSec, 0, 3600, 0),
    budget,
  };
}

/**
 * 模板快照：只保存设计内容里对追溯/对比有用的部分。完整运行图（graph）与
 * 设计图（design）在运行记录里各自已有快照，不在这里重复存一份大图。
 */
export function sanitizeWorkflowSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = normalizeWorkflowMeta(raw);
  return {
    id: WORKFLOW_ID_RE.test(String(raw.id || '')) ? raw.id : '',
    name: text(raw.name, 60),
    description: meta.description,
    version: clampInt(raw.version, 1, 9999, 1),
    createdAt: text(raw.createdAt, 40),
    updatedAt: text(raw.updatedAt, 40),
    fingerprint: FINGERPRINT_RE.test(String(raw.fingerprint || '')) ? raw.fingerprint : '',
    domain: meta.domain,
    requiredCapabilities: meta.requiredCapabilities,
    expectedDeliverables: meta.expectedDeliverables,
    acceptanceCriteria: meta.acceptanceCriteria,
    riskLevel: meta.riskLevel,
    recommendedHarnesses: meta.recommendedHarnesses,
    reviewPolicy: normalizeTemplateReviewPolicy(raw.reviewPolicy),
    params: sanitizeParams(raw.params),
    defaults: sanitizeDefaults(raw.defaults),
    promptTemplate: text(raw.promptTemplate, 8000),
    taskCount: Array.isArray(raw.graph?.tasks)
      ? Math.min(32, raw.graph.tasks.length)
      : clampInt(raw.taskCount, 0, 32, 0),
  };
}

/**
 * 运行记录的工作流归属形状。
 *
 * 同时接受扁平字段（workflowId/workflowVersion/...）与嵌套 workflow 对象：
 * 存储层写扁平字段，派生运行/旧记录可能只带其中一种。没有合法 workflowId
 * 时一律清空，避免把普通运行算进某个模板。
 */
function nestedWorkflowOf(source) {
  return source.workflow && typeof source.workflow === 'object' && !Array.isArray(source.workflow)
    ? source.workflow
    : {};
}

function attributionIdOf(source, nested) {
  const wanted = source.workflowId ?? nested.id ?? nested.workflowId ?? '';
  return WORKFLOW_ID_RE.test(String(wanted || '')) ? String(wanted) : '';
}

function attributionVersionOf(source, nested) {
  const parsed = Number(source.workflowVersion ?? nested.version ?? nested.workflowVersion);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 9999 ? parsed : null;
}

function attributionFingerprintOf(source, nested) {
  const wanted = source.workflowFingerprint ?? nested.fingerprint ?? nested.workflowFingerprint ?? '';
  return FINGERPRINT_RE.test(String(wanted || '')) ? String(wanted) : '';
}

function attributionNameOf(source, nested) {
  return text(source.workflowName ?? nested.name ?? nested.workflowName ?? '', 60);
}

function attributionSnapshotOf(source, nested) {
  return sanitizeWorkflowSnapshot(
    source.workflowSnapshot ?? nested.snapshot ?? nested.workflowSnapshot ?? null,
  );
}

export function sanitizeWorkflowAttribution(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nested = nestedWorkflowOf(source);
  const workflowId = attributionIdOf(source, nested);
  if (!workflowId) {
    return {
      workflowId: '',
      workflowName: '',
      workflowVersion: null,
      workflowFingerprint: '',
      workflow: null,
      workflowSnapshot: null,
    };
  }
  const workflowVersion = attributionVersionOf(source, nested);
  const workflowFingerprint = attributionFingerprintOf(source, nested);
  const workflowName = attributionNameOf(source, nested);
  const workflowSnapshot = attributionSnapshotOf(source, nested);
  return {
    workflowId,
    workflowName,
    workflowVersion,
    workflowFingerprint,
    workflow: {
      id: workflowId,
      name: workflowName,
      version: workflowVersion,
      fingerprint: workflowFingerprint,
    },
    workflowSnapshot,
  };
}

/** 派生运行继承父运行归属时用的入参。 */
export function workflowAttributionOf(parent) {
  if (!parent || typeof parent !== 'object') return {};
  const meta = sanitizeWorkflowAttribution(parent);
  if (!meta.workflowId) return {};
  return {
    workflowId: meta.workflowId,
    workflowName: meta.workflowName,
    workflowVersion: meta.workflowVersion,
    workflowFingerprint: meta.workflowFingerprint,
    workflowSnapshot: meta.workflowSnapshot,
  };
}
