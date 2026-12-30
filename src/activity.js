/**
 * H1.3 模型实时活动行：纯函数投影与事件归约。
 *
 * 事件 → { kind, summary, commandCount, thoughtMs, workingMs, waitReason }。
 * 只保留当前动作摘要 + 耗时；命令/路径摘要脱敏、家目录缩成 ~、截断 ≤60 字；
 * 没有细粒度事件的 Harness 由状态/stream 降级为「正在执行」，不假装细节。
 */
/* eslint-disable complexity -- 活动事件归约/纯投影按 kind 分支逐项处理，集中一处便于核对。 */
import { redactBoundedText } from './redact-value.js';

export const ACTIVITY_SUMMARY_MAX = 60;
export const ACTIVITY_KINDS = Object.freeze([
  'thinking',
  'command',
  'file_read',
  'file_write',
  'waiting',
  'running',
]);

const HOME_PATH_RE =
  /(?:\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+|\/Users\/[^/\s"'<>|]+|\/home\/[^/\s"'<>|]+|\b[A-Za-z]:[\\/]Documents and Settings[\\/][^\\/\s"'<>|]+)/gi;

function cleanText(value, max) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

/** 脱敏 + 家目录缩写 + 截断（默认 ≤60 字）。 */
export function sanitizeActivitySummary(raw, max = ACTIVITY_SUMMARY_MAX) {
  let text = '';
  try {
    text = redactBoundedText(String(raw ?? ''), 400);
  } catch {
    text = String(raw ?? '').slice(0, 400);
  }
  text = text.replace(HOME_PATH_RE, '~');
  text = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, Math.max(1, max - 1))}…`;
  return text;
}

function toolNameKind(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return 'running';
  if (/todowrite|todo_write/.test(n)) return 'running';
  if (/(bash|shell|command|exec|terminal|powershell|run_command|execute)/.test(n)) return 'command';
  if (/(write|edit|create|patch|replace|apply_patch|applypatch)/.test(n)) return 'file_write';
  if (/(read|view|cat|open_file|glob|list_files|ls|grep|search|notebookread)/.test(n)) return 'file_read';
  return 'running';
}

/**
 * 从工具的 name + input 提取安全摘要类型与原始 detail（尚未脱敏/截断）。
 * 只读取常见字段，不整段复制输入参数。
 */
export function summarizeToolInput(name, input) {
  const kind = toolNameKind(name);
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  let detail = '';
  if (kind === 'command') {
    detail = obj.command ?? obj.cmd ?? obj.script ?? obj.input ?? obj.commandLine ?? '';
  } else if (kind === 'file_write' || kind === 'file_read') {
    detail = obj.file_path ?? obj.filePath ?? obj.path ?? obj.file ?? obj.notebook_path ?? obj.pattern ?? '';
  }
  if (detail && typeof detail !== 'string') detail = String(detail);
  return { kind, detail: detail || '' };
}

export function sanitizeActivitySnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = ACTIVITY_KINDS.includes(raw.kind) ? raw.kind : 'running';
  const number = (value, max) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : 0;
  };
  const startedAt = cleanText(raw.startedAt, 40);
  return {
    kind,
    summary:
      kind === 'running' || kind === 'thinking' || kind === 'waiting'
        ? ''
        : sanitizeActivitySummary(raw.summary, ACTIVITY_SUMMARY_MAX),
    commandCount: number(raw.commandCount, 9999),
    thoughtMs: number(raw.thoughtMs, 86_400_000),
    waitReason:
      kind === 'waiting' ? cleanText(typeof raw.waitReason === 'string' ? raw.waitReason : '', 40) : '',
    startedAt,
    thoughtStartedAt: cleanText(raw.thoughtStartedAt, 40),
    updatedAt: cleanText(raw.updatedAt, 40),
  };
}

function parseTime(iso) {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 归约单个活动事件，返回新快照（不修改入参）。
 * event: {type:'thinking'|'output'|'tool_start'|'tool_end'|'waiting'|'reset', kind?, name?, detail?, reason?}
 */
export function applyActivityEvent(current, event, now = Date.now()) {
  const prev = sanitizeActivitySnapshot(current) || {
    kind: 'running',
    summary: '',
    commandCount: 0,
    thoughtMs: 0,
    waitReason: '',
    startedAt: '',
    thoughtStartedAt: '',
    updatedAt: '',
  };
  const type = String(event?.type || '');
  const nowIso = new Date(now).toISOString();
  const next = {
    ...prev,
    startedAt: prev.startedAt || nowIso,
    updatedAt: nowIso,
  };
  const leaveThinking = () => {
    if (prev.kind === 'thinking' && prev.thoughtStartedAt) {
      next.thoughtMs = Math.min(
        86_400_000,
        prev.thoughtMs + Math.max(0, now - parseTime(prev.thoughtStartedAt)),
      );
    }
    next.thoughtStartedAt = '';
  };
  if (type === 'reset') {
    return sanitizeActivitySnapshot({ kind: 'running', startedAt: nowIso, updatedAt: nowIso });
  }
  if (type === 'thinking') {
    if (prev.kind !== 'thinking' || !prev.thoughtStartedAt) {
      leaveThinking();
      next.kind = 'thinking';
      next.summary = '';
      next.waitReason = '';
      next.thoughtStartedAt = nowIso;
    }
    return sanitizeActivitySnapshot(next);
  }
  if (type === 'output') {
    if (prev.kind === 'thinking') leaveThinking();
    next.kind = 'running';
    next.summary = '';
    next.waitReason = '';
    return sanitizeActivitySnapshot(next);
  }
  if (type === 'waiting') {
    if (prev.kind === 'thinking') leaveThinking();
    next.kind = 'waiting';
    next.summary = '';
    next.waitReason = cleanText(String(event?.reason || ''), 40);
    return sanitizeActivitySnapshot(next);
  }
  if (type === 'tool_start' || type === 'tool') {
    const info = event?.info && typeof event.info === 'object' ? event.info : event;
    const name = info.name || '';
    const classified = summarizeToolInput(name, info.input || info.args || null);
    const kind = ACTIVITY_KINDS.includes(info.kind) && info.kind !== 'running' ? info.kind : classified.kind;
    const detail = info.detail !== undefined && info.detail !== '' ? info.detail : classified.detail;
    if (prev.kind === 'thinking') leaveThinking();
    next.kind = kind;
    next.waitReason = '';
    if (kind === 'command') {
      next.commandCount = Math.min(9999, prev.commandCount + 1);
      next.summary = sanitizeActivitySummary(detail, ACTIVITY_SUMMARY_MAX);
    } else if (kind === 'file_read' || kind === 'file_write') {
      next.summary = sanitizeActivitySummary(detail, ACTIVITY_SUMMARY_MAX);
    } else {
      next.kind = 'running';
      next.summary = '';
    }
    return sanitizeActivitySnapshot(next);
  }
  if (type === 'tool_end' || type === 'tool_done') {
    if (prev.kind === 'thinking') leaveThinking();
    next.kind = 'running';
    next.summary = '';
    next.waitReason = '';
    return sanitizeActivitySnapshot(next);
  }
  return sanitizeActivitySnapshot(next);
}

/**
 * 纯投影：任意步骤/等待状态 → 活动摘要（不直接产出中文文案，文案由界面本地化）。
 * @returns {{kind:string, summary:string, commandCount:number, thoughtMs:number, workingMs:number, waitReason:string}}
 */
export function deriveActivity(step, now = Date.now()) {
  const state = String(step?.state || 'PENDING');
  const activity = sanitizeActivitySnapshot(step?.activity);
  const startMs =
    parseTime(activity?.startedAt) || parseTime(step?.startedAt) || parseTime(step?.stateAt) || now;
  const elapsed = Math.max(0, now - startMs);
  if (state === 'PENDING' || state === 'QUEUED') {
    return {
      kind: 'waiting',
      summary: '',
      commandCount: 0,
      thoughtMs: 0,
      workingMs: elapsed,
      waitReason: step?.waitingOn === 'lane' ? 'lane' : step?.waitingOn === 'slot' ? 'slot' : '',
    };
  }
  if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED', 'BLOCKED'].includes(state)) {
    const doneMs = Number.isFinite(Number(step?.durationMs)) ? Math.max(0, Number(step.durationMs)) : elapsed;
    const thoughtMs =
      (activity?.thoughtMs || 0) +
      (activity?.kind === 'thinking' && activity.thoughtStartedAt
        ? Math.max(0, now - parseTime(activity.thoughtStartedAt))
        : 0);
    return {
      kind: 'done',
      summary: '',
      commandCount: activity?.commandCount || 0,
      thoughtMs,
      workingMs: doneMs,
      waitReason: '',
    };
  }
  // RUNNING / RETRYING
  if (!activity) {
    // 没有细粒度事件的 Harness 降级：只显示已工作 N 秒 · 正在执行（不假装细节）。
    return {
      kind: 'running',
      summary: '',
      commandCount: 0,
      thoughtMs: 0,
      workingMs: elapsed,
      waitReason: '',
    };
  }
  const thinkingNow =
    activity.kind === 'thinking' && activity.thoughtStartedAt
      ? Math.max(0, now - parseTime(activity.thoughtStartedAt))
      : 0;
  return {
    kind: activity.kind,
    summary: activity.summary,
    commandCount: activity.commandCount,
    thoughtMs: Math.min(86_400_000, activity.thoughtMs + thinkingNow),
    workingMs: elapsed,
    waitReason: activity.waitReason,
  };
}
