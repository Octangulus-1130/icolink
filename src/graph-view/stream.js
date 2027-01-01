/* eslint-disable complexity -- 流内快照层层裁剪与字段白名单组装。 */
/**
 * SSE 瘦身快照与输出切分（批次 1a）。
 *
 * 流内 run 快照以 publicRun 的字段白名单为基线（保留旧前端依赖的
 * citations/sources/materials/graph.nodeMap/步骤诊断字段等），再按字节预算
 * 裁剪大对象：不携带输出正文/原始输出/stderr/上下文大对象，也不返回被重跑
 * 替代的旧步骤。旧字段形状不变，旧客户端无感。
 */

import { publicRun } from '../store/public-shape.js';
import { maskReportText } from '../path-redact.js';
import { GRAPH_VIEW_LIMITS, text } from './common.js';

const SMALL_JSON_LIMIT = 4096;

function boundedJsonValue(value) {
  if (!value) return value;
  try {
    return JSON.stringify(value).length <= SMALL_JSON_LIMIT ? value : null;
  } catch {
    return null;
  }
}

/** 预清洗：把已知巨型字段（步骤上下文、超大工作流快照）先摘掉，避免白名单投影时做无谓深脱敏。 */
function prepareForPublic(run) {
  if (!run || typeof run !== 'object') return null;
  const steps = Array.isArray(run.steps)
    ? run.steps.map((step) => {
        if (!step || typeof step !== 'object') return step;
        if (!step.context) return step;
        return { ...step, context: null };
      })
    : run.steps;
  const pre = { ...run, steps };
  if (run.workflow !== undefined) pre.workflow = boundedJsonValue(run.workflow);
  if (run.workflowSnapshot !== undefined) pre.workflowSnapshot = boundedJsonValue(run.workflowSnapshot);
  return pre;
}

function trimTask(task, level) {
  if (!task || typeof task !== 'object') return task;
  const out = {
    ...task,
    error: text(task.error || '', level >= 2 ? 80 : 160),
    title: text(task.title || '', level >= 2 ? 40 : 80),
    description: level >= 2 ? '' : text(task.description || '', 120),
    artifacts: level >= 2 ? [] : (task.artifacts || []).slice(0, 4),
    sharedArtifacts: level >= 2 ? [] : (task.sharedArtifacts || []).slice(0, 4),
    artifactsShared: level >= 2 ? [] : (task.artifactsShared || []).slice(0, 4),
    reviews:
      level >= 2
        ? []
        : (task.reviews || []).slice(-2).map((review) => ({
            status: review?.status || '',
            revision: review?.revision || 0,
            summary: text(review?.summary || '', 80),
            issues: (review?.issues || []).slice(0, 2).map((issue) => ({
              id: issue?.id || '',
              severity: issue?.severity || '',
              description: text(issue?.description || '', 80),
            })),
          })),
    history: level >= 2 ? [] : (task.history || []).slice(-2),
    provenance: level >= 2 ? null : task.provenance || null,
    assignmentReasons: level >= 2 ? [] : (task.assignmentReasons || []).slice(0, 2),
    outputDigest: level >= 2 ? '' : text(task.outputDigest || '', 80),
  };
  if (out.when && typeof out.when === 'object')
    out.when = { ...out.when, value: text(out.when.value || '', 80) };
  return out;
}

function trimStep(step, level) {
  if (!step || typeof step !== 'object') return step;
  const out = {
    ...step,
    context: null,
    error: text(step.error || '', level >= 2 ? 80 : 160),
    label: text(step.label || '', level >= 2 ? 40 : 80),
    name: text(step.name || '', 60),
    reason: text(step.reason || '', 80),
    dropReason: text(step.dropReason || '', 60),
    failure:
      step.failure && typeof step.failure === 'object'
        ? {
            kind: text(step.failure.kind || '', 30),
            reason: text(step.failure.reason || '', level >= 2 ? 60 : 160),
            retryable: step.failure.retryable === true,
          }
        : null,
  };
  if (level >= 2) {
    out.limits = null;
    out.usage = undefined;
  }
  return out;
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 递归脱敏所有字符串并遮蔽绝对路径（按原长度截断，避免二次膨胀；超深截断不原样返回）。 */
function maskSlimStrings(value, depth = 0) {
  if (typeof value === 'string') {
    if (!value) return value;
    return maskReportText(value, { max: Math.min(4096, Math.max(1, value.length)) });
  }
  if (depth > 32) return '[嵌套过深已截断]';
  if (Array.isArray(value)) {
    return value.map((item) => maskSlimStrings(item, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const safeKey = maskReportText(key, { max: Math.min(256, Math.max(1, key.length)) }) || key;
    if (DANGEROUS_KEYS.has(safeKey)) continue;
    Object.defineProperty(out, safeKey, {
      value: maskSlimStrings(item, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function byteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function trimRun(slim, level) {
  slim.prompt = text(slim.prompt || '', level >= 2 ? 200 : 2000);
  slim.note = text(slim.note || '', 200);
  slim.steps = (slim.steps || []).slice(0, level >= 2 ? 32 : 48).map((step) => trimStep(step, level));
  if (slim.graph && Array.isArray(slim.graph.tasks)) {
    slim.graph = {
      ...slim.graph,
      tasks: slim.graph.tasks.slice(0, level >= 2 ? 32 : 32).map((task) => trimTask(task, level)),
      nodeMap: level >= 2 ? slim.graph.nodeMap : slim.graph.nodeMap,
    };
  }
  if (slim.synthesis) slim.synthesis = trimStep(slim.synthesis, level);
  if (Array.isArray(slim.steerLog)) {
    // 批次 6B：插话队列随快照传输也受预算约束（正文按级别截短、条数有界）。
    slim.steerLog = slim.steerLog
      .slice(level >= 2 ? -3 : -6)
      .map((item) =>
        item && typeof item === 'object'
          ? { ...item, text: text(item.text || '', level >= 2 ? 160 : 400) }
          : item,
      );
  }
  if (level >= 1) {
    slim.workflow = null;
    slim.workflowSnapshot = null;
    slim.materials = Array.isArray(slim.materials) ? slim.materials.slice(0, 12) : slim.materials;
    slim.citations = Array.isArray(slim.citations) ? slim.citations.slice(0, 24) : slim.citations;
    slim.events = (slim.events || []).slice(-8);
    slim.failures = (slim.failures || []).slice(-8);
    slim.artifacts = (slim.artifacts || []).slice(0, 8);
  }
  if (level >= 2) {
    slim.sources = (slim.sources || []).slice(0, 4);
    slim.noteParts = (slim.noteParts || []).slice(0, 4);
    slim.events = [];
    slim.recovery = null;
    slim.retry = null;
    slim.envPolicy = null;
    // 续跑上下文/依赖/跨项目/分支/决定/质量可携带大对象，预算裁剪时优先丢弃。
    slim.resumedFrom = null;
    slim.dependsOn = null;
    slim.crossProject = null;
    slim.branchOf = null;
    slim.userDecision = null;
    slim.quality = null;
  }
  if (level >= 3) {
    slim.sources = [];
    slim.materials = [];
    slim.citations = [];
    slim.failures = [];
    slim.noteParts = [];
    slim.decisionGate = null;
    slim.permission = null;
    slim.steps = slim.steps.slice(0, 8);
    slim.graph = slim.graph
      ? {
          tasks: slim.graph.tasks.slice(0, 8).map((task) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            assignedHarness: task.assignedHarness,
            dependencies: [],
            attempts: task.attempts,
            needsHuman: task.needsHuman,
            skipped: task.skipped,
            artifacts: [],
          })),
          ok: slim.graph.ok === true,
        }
      : null;
  }
  return slim;
}

/** 流内 run 快照瘦身：保留旧 publicRun 字段形状，但受硬字节预算约束且不含正文。 */
export function slimRunForStream(run) {
  const prepared = prepareForPublic(run);
  if (!prepared) return null;
  let slim;
  try {
    slim = publicRun(prepared);
  } catch {
    return null;
  }
  if (!slim || typeof slim !== 'object') return null;
  slim.steps = (slim.steps || []).map((step) => ({ ...step, context: null }));
  trimRun(slim, 0);
  slim = maskSlimStrings(slim);
  if (byteSize(slim) <= GRAPH_VIEW_LIMITS.streamSnapshotBytes) return slim;
  trimRun(slim, 1);
  if (byteSize(slim) <= GRAPH_VIEW_LIMITS.streamSnapshotBytes) return slim;
  trimRun(slim, 2);
  if (byteSize(slim) <= GRAPH_VIEW_LIMITS.streamSnapshotBytes) return slim;
  trimRun(slim, 3);
  // 硬预算兜底：按字段优先级继续裁剪，保证任何输入都不会超过单条快照预算。
  for (let guard = 0; guard < 24 && byteSize(slim) > GRAPH_VIEW_LIMITS.streamSnapshotBytes; guard += 1) {
    if (slim.resumedFrom) {
      slim.resumedFrom = null;
      continue;
    }
    if (slim.dependsOn) {
      slim.dependsOn = null;
      continue;
    }
    if (slim.crossProject) {
      slim.crossProject = null;
      continue;
    }
    if (slim.branchOf) {
      slim.branchOf = null;
      continue;
    }
    if (slim.userDecision) {
      slim.userDecision = null;
      continue;
    }
    if (slim.quality) {
      slim.quality = null;
      continue;
    }
    if (slim.envPolicy) {
      slim.envPolicy = null;
      continue;
    }
    if (slim.permission) {
      slim.permission = null;
      continue;
    }
    if (slim.decisionGate) {
      slim.decisionGate = null;
      continue;
    }
    if (Array.isArray(slim.noteParts) && slim.noteParts.length) {
      slim.noteParts = [];
      continue;
    }
    if (Array.isArray(slim.events) && slim.events.length) {
      slim.events = [];
      continue;
    }
    if (Array.isArray(slim.steerLog) && slim.steerLog.length) {
      slim.steerLog = [];
      continue;
    }
    if (slim.workflow) {
      slim.workflow = null;
      continue;
    }
    if (slim.workflowSnapshot) {
      slim.workflowSnapshot = null;
      continue;
    }
    if (slim.graph?.nodeMap) {
      slim.graph = { ...slim.graph, nodeMap: null };
      continue;
    }
    if (Array.isArray(slim.graph?.tasks) && slim.graph.tasks.length > 1) {
      slim.graph = {
        ...slim.graph,
        tasks: slim.graph.tasks.slice(0, Math.max(1, Math.floor(slim.graph.tasks.length / 2))),
      };
      continue;
    }
    if (Array.isArray(slim.steps) && slim.steps.length > 1) {
      slim.steps = slim.steps.slice(0, Math.max(1, Math.floor(slim.steps.length / 2)));
      continue;
    }
    if (slim.note) {
      slim.note = '';
      continue;
    }
    if (slim.prompt) {
      slim.prompt = '';
      continue;
    }
    if (Array.isArray(slim.artifacts) && slim.artifacts.length) {
      slim.artifacts = [];
      continue;
    }
    if (Array.isArray(slim.sources) && slim.sources.length) {
      slim.sources = [];
      continue;
    }
    if (Array.isArray(slim.materials) && slim.materials.length) {
      slim.materials = [];
      continue;
    }
    if (Array.isArray(slim.citations) && slim.citations.length) {
      slim.citations = [];
      continue;
    }
    if (Array.isArray(slim.failures) && slim.failures.length) {
      slim.failures = [];
      continue;
    }
    if (Array.isArray(slim.graph?.tasks) && slim.graph.tasks.length > 1) {
      slim.graph = { ...slim.graph, tasks: slim.graph.tasks.slice(0, 1) };
      continue;
    }
    if (Array.isArray(slim.steps) && slim.steps.length > 1) {
      slim.steps = slim.steps.slice(0, 1);
      continue;
    }
    if (slim.synthesis) {
      slim.synthesis = null;
      continue;
    }
    break;
  }
  return slim;
}

/** 把长输出片段切成不超过 maxBytes 的块（保留完整文本）。 */
export function splitChunkText(value, maxBytes = GRAPH_VIEW_LIMITS.chunkBytes) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  if (!source) return [];
  const limit = Math.max(64, Math.floor(Number(maxBytes) || GRAPH_VIEW_LIMITS.chunkBytes));
  if (Buffer.byteLength(source, 'utf8') <= limit) return [source];
  const parts = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of source) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (current && currentBytes + bytes > limit) {
      parts.push(current);
      current = '';
      currentBytes = 0;
    }
    current += ch;
    currentBytes += bytes;
  }
  if (current) parts.push(current);
  return parts;
}
