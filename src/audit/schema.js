/**
 * 审计记录的形状（A-410）。
 *
 * 审计流是新的事实来源：一旦写入就可能被长期保留、导出、拿去做合规说明。
 * 所以形状必须在这里单点定义——写入方只负责说「发生了什么」，
 * 不允许自己决定记哪些字段、留多长。
 *
 * 与 `run.events` 的关系：那是内存里的最近 200 条（会被裁掉），这是落盘的长期流。
 * 两者不是副本关系；审计不依赖前者重建，前者也不因为审计存在而变大。
 */
import { sanitizeNoteParts } from '../note-parts.js';
import { redactAuditText, sanitizeDetail } from './redact.js';

export const AUDIT_SCHEMA_VERSION = 1;

/** 封闭词表：新增类型必须同时改这里与读侧的分组，不能靠自由字符串。 */
export const AUDIT_TYPES = Object.freeze([
  'run',
  'agent',
  'tool',
  'budget',
  'perm',
  'error',
  'recovery',
  'audit',
  'draft',
  'planner',
  'automation',
]);

export const AUDIT_OUTCOMES = Object.freeze(['ok', 'failed', 'cancelled', 'skipped', 'unknown']);

/** 单条序列化上限。超过就不是「一条审计」，而是一份报告。 */
export const MAX_RECORD_CHARS = 2048;
/**
 * detail 的第一级压缩阈值。
 *
 * 6 个键时 `run.end` 刚好被截（它现在有 state/durationMs/stepCount/failures/
 * budgetPolicy/budgetUsed/budgetUnknown + 材料与引用的 5 个计数）；截了会置
 * `truncated:true`，读的人得知道「还有字段被丢了」。上限放到 12 之后，
 * 现有事件都能完整落盘，而 2048 字符的单条上限仍然兜底。
 */
const DETAIL_KEYS = 12;
const DETAIL_CHARS = 120;

const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const EVENT_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const ID_RE = /^[A-Za-z0-9_:-]{1,40}$/;

function text(value, max = 160) {
  if (value === undefined || value === null) return '';
  return redactAuditText(value, max);
}

function id(value) {
  const out = String(value ?? '').trim();
  return ID_RE.test(out) ? out : '';
}

/** 结构化原因的字符串参数也要脱敏：它们会写进长期保留的审计文件（第三轮 B-07）。 */
function scrubPartValue(value, depth = 0) {
  if (typeof value === 'string') return redactAuditText(value, 200);
  if (depth >= 3) return '';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubPartValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= 12) break;
      const name = String(key).slice(0, 24);
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
      // defineProperty 防止原型 setter。
      Object.defineProperty(out, name, {
        value: scrubPartValue(item, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      count += 1;
    }
    return out;
  }
  return value;
}

function scrubReasonParts(raw) {
  return sanitizeNoteParts(raw).map((part) => ({
    code: part.code,
    params: scrubPartValue(part.params || {}),
  }));
}

function normalizeScope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['runId', 'projectId', 'stepId', 'taskId', 'parentRunId', 'triggerId']) {
    const value = id(raw[key]);
    if (value) out[key] = value;
  }
  for (const key of ['harnessId', 'role', 'source']) {
    const value = text(raw[key], 40);
    if (value) out[key] = value;
  }
  for (const key of ['round', 'attempt']) {
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value >= 0 && value < 10000) out[key] = Math.floor(value);
  }
  return Object.keys(out).length ? out : null;
}

function normalizeActor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = ['user', 'mcp', 'trigger', 'orchestrator', 'cli', 'system'].includes(raw.kind) ? raw.kind : '';
  if (!kind) return null;
  const out = { kind };
  const who = text(raw.id, 40);
  if (who) out.id = who;
  const pid = Number(raw.pid);
  if (Number.isFinite(pid) && pid > 0) out.pid = Math.floor(pid);
  return out;
}

/**
 * 把调用方的松散输入压成一条合法记录。
 *
 * 不合法就返回 `null`，由调用方决定是丢弃还是降级——审计不该因为一条坏记录
 * 就中断整次运行，但也不该把明显不对的东西写进长期流。
 */
export function normalizeAuditRecord(raw, { now = () => new Date() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = AUDIT_TYPES.includes(raw.type) ? raw.type : '';
  if (!type) return null;
  const event = EVENT_RE.test(String(raw.event || '')) ? String(raw.event) : '';
  if (!event) return null;
  const reasonParts = scrubReasonParts(raw.reasonParts);

  // `now: null` = 不允许回填时间。读侧用这个：文件里的 `at` 缺失或格式不对时，
  // 硬填一个「当前时间」等于伪造证据时间（旧记录会跳到时间线最顶部）。
  const validAt = AT_RE.test(String(raw.at || ''));
  if (!validAt && now === null) {
    return {
      v: AUDIT_SCHEMA_VERSION,
      at: '',
      invalidAt: true,
      type,
      event,
      ...(normalizeActor(raw.actor) ? { actor: normalizeActor(raw.actor) } : {}),
      ...(normalizeScope(raw.scope) ? { scope: normalizeScope(raw.scope) } : {}),
      ...(AUDIT_OUTCOMES.includes(raw.outcome) ? { outcome: raw.outcome } : {}),
      ...(text(raw.reason, 160) ? { reason: text(raw.reason, 160) } : {}),
      ...(reasonParts.length ? { reasonParts } : {}),
      ...(sanitizeDetail(raw.detail) ? { detail: sanitizeDetail(raw.detail) } : {}),
    };
  }
  const at = validAt ? String(raw.at) : now().toISOString();

  const record = {
    v: AUDIT_SCHEMA_VERSION,
    at,
    type,
    event,
  };

  const actor = normalizeActor(raw.actor);
  if (actor) record.actor = actor;
  const scope = normalizeScope(raw.scope);
  if (scope) record.scope = scope;

  if (AUDIT_OUTCOMES.includes(raw.outcome)) record.outcome = raw.outcome;
  const reason = text(raw.reason, 160);
  if (reason) record.reason = reason;
  if (reasonParts.length) record.reasonParts = reasonParts;

  const detail = sanitizeDetail(raw.detail);
  if (detail) record.detail = detail;

  // 标记「这条记录经过脱敏」。不标记的话，读的人无法区分
  // 「本来就是占位符」与「这里原本有东西被换掉了」。
  if (
    record.reason?.includes('[已隐藏') ||
    JSON.stringify(record.detail || {}).includes('[已隐藏') ||
    JSON.stringify(record.reasonParts || []).includes('[已隐藏')
  ) {
    record.redacted = true;
  }
  return record;
}

/** 第一级压缩：值截到 120、键压到 6 个，并显式标记被压缩过。 */
function trimDetail(detail) {
  if (!detail) return { detail: null, trimmed: false };
  let trimmed = false;
  const out = {};
  for (const [key, value] of Object.entries(detail)) {
    if (Object.keys(out).length >= DETAIL_KEYS) {
      trimmed = true;
      break;
    }
    if (typeof value === 'string' && value.length > DETAIL_CHARS) {
      out[key] = `${value.slice(0, DETAIL_CHARS - 1)}…`;
      trimmed = true;
      continue;
    }
    out[key] = value;
  }
  if (trimmed) out.truncated = true;
  return { detail: out, trimmed };
}

/**
 * 编码成一行。三级策略，保证每一条都是**完整可解析的 JSON**：
 *   1) detail 值截断、键压缩；
 *   2) 仍超长时把 detail 压成 `{truncated:true}`，摘要信息留在顶层字段里；
 *   3) 极端情况下丢掉 detail 与 reason——顶层字段（at/type/event/scope）本身很短。
 *
 * 不允许用 `slice(0, 2048)` 硬切：切出来的半行 JSON 会让整个文件从这一行
 * 开始读不出来，而审计是 append-only，没有「重写一份」的机会。
 */
export function encodeAuditRecord(record) {
  const first = trimDetail(record.detail);
  const candidate = { ...record };
  if (first.detail) candidate.detail = first.detail;
  else delete candidate.detail;

  let line = JSON.stringify(candidate);
  if (line.length <= MAX_RECORD_CHARS) return line;

  const second = { ...record, detail: { truncated: true } };
  if (!record.detail) delete second.detail;
  line = JSON.stringify(second);
  if (line.length <= MAX_RECORD_CHARS) return line;

  const third = {
    v: record.v,
    at: record.at,
    type: record.type,
    event: record.event,
    redacted: record.redacted === true,
    detail: { truncated: true },
  };
  if (record.scope) third.scope = record.scope;
  if (record.outcome) third.outcome = record.outcome;
  line = JSON.stringify(third);
  // 顶层字段都过白名单且极短，走到这里还不合格说明 scope 被写坏了；
  // 宁可丢这一条，也不写半行。
  return line.length <= MAX_RECORD_CHARS ? line : '';
}
