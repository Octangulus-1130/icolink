/**
 * 溯源报告的共享清洗/形状助手（B-04）。
 *
 * 只做脱敏、限长、路径折算与记录投影，不读业务状态；构建器与 Markdown
 * 渲染器共用同一份限制，避免两边口径漂移。
 */

import { lstatSync } from 'node:fs';
import path from 'node:path';

import { isSensitiveCredentialName, redactCredentialAssignments } from './util.js';
import { isMetricKeyField } from './metric-keys.js';
import { redactBoundedText, truncateRedactedText } from './redact-value.js';

export const PROVENANCE_LIMITS = Object.freeze({
  maxFinalConclusionChars: 12_000,
  maxLineChars: 500,
  maxVerifiedConclusions: 40,
  maxUnverifiedLines: 20,
  maxIssues: 60,
  maxOutputFiles: 200,
  maxExecutions: 60,
  maxReviewHistory: 8,
  maxLimitsItems: 40,
  maxExcerptChars: 240,
});

const SHA256_RE = /^[a-f0-9]{64}$/;
const QUOTED_PATH_RE =
  /(?:"((?:[A-Za-z]:[\\/]|\\\\|file:|\/)(?:[^"\\\r\n]|\\.)*)"|'((?:[A-Za-z]:[\\/]|\\\\|file:|\/)(?:[^'\\\r\n]|\\.)*)')/g;
const PATH_PLACEHOLDER = '[已隐藏:路径]';
const CREDENTIAL_PLACEHOLDER = '[已隐藏:凭据]';
const PATH_KEY_RE = /([A-Za-z_][A-Za-z0-9_.-]{0,40}):(?=\/|[A-Za-z]:[\\/]|\\\\)/y;
const URL_SCHEME_KEYS = new Set([
  'http',
  'https',
  'ftp',
  'ftps',
  'ws',
  'wss',
  'mailto',
  'data',
  'javascript',
  'blob',
  'ssh',
  'git',
]);
const PATH_STOP_CHARS = new Set([
  '\r',
  '\n',
  '<',
  '>',
  '`',
  '|',
  '，',
  '。',
  '；',
  ',',
  ';',
  '!',
  '"',
  '{',
  '}',
  '‘',
  '’',
  '“',
  '”',
  '「',
  '」',
  '《',
  '》',
]);
const PATHISH_CHARS = new Set(['\\', '/', '=', '&', '#', '?', '(', ')', '[', ']', ':', '.', '~', '%']);
const PATH_PROSE_WORDS = new Set([
  'after',
  'afterwards',
  'again',
  'all',
  'also',
  'and',
  'any',
  'are',
  'as',
  'at',
  'before',
  'but',
  'by',
  'can',
  'content',
  'done',
  'end',
  'error',
  'errors',
  'extra',
  'followed',
  'following',
  'for',
  'from',
  'here',
  'info',
  'in',
  'is',
  'just',
  'less',
  'like',
  'log',
  'logs',
  'message',
  'more',
  'next',
  'no',
  'normal',
  'not',
  'note',
  'notes',
  'now',
  'of',
  'ok',
  'on',
  'only',
  'or',
  'other',
  'otherwise',
  'output',
  'please',
  'quiet',
  'result',
  'rest',
  'separated',
  'should',
  'some',
  'still',
  'tail',
  'text',
  'than',
  'that',
  'the',
  'then',
  'there',
  'this',
  'to',
  'trailing',
  'warning',
  'warnings',
  'was',
  'were',
  'will',
  'with',
  'yes',
]);

function isPathContinuationToken(token) {
  const core = String(token ?? '').replace(/[.,;:!?]+$/, '');
  if (!core) return false;
  if (/^[A-Z0-9]/.test(core)) return true;
  if ([...core].some((ch) => PATHISH_CHARS.has(ch))) return true;
  if (!/^[a-z][a-z0-9_-]*$/i.test(core)) return false;
  return !core
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean)
    .some((word) => PATH_PROSE_WORDS.has(word));
}

function isDriveColonAt(input, start, index) {
  if (input[index] !== ':') return false;
  return /^(?:\/+)?[A-Za-z]$/.test(input.slice(start, index)) && /[\\/]/.test(input[index + 1] || '');
}

function pathDotContinues(input, index) {
  const next = input[index + 1];
  return next !== undefined && !/\s/.test(next) && !PATH_STOP_CHARS.has(next) && next !== ')';
}

function pathTokenEndAt(input, from) {
  let end = from;
  while (
    end < input.length &&
    input[end] !== ' ' &&
    input[end] !== '\t' &&
    !PATH_STOP_CHARS.has(input[end])
  ) {
    end += 1;
  }
  return end;
}

function pathSpaceContinuation(input, index) {
  let next = index;
  while (next < input.length && (input[next] === ' ' || input[next] === '\t')) next += 1;
  if (next >= input.length || PATH_STOP_CHARS.has(input[next])) return -1;
  const tokenEnd = pathTokenEndAt(input, next);
  const token = input.slice(next, tokenEnd);
  // 空格后面是另一个绝对路径（盘符/UNC/前导斜杠）时，不是上一个路径里的空格文件名。
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(token)) return -1;
  return isPathContinuationToken(token) ? next : -1;
}

function pathStructuralStep(input, start, index, state) {
  const ch = input[index];
  if (ch === '[') {
    state.square += 1;
    return index + 1;
  }
  if (ch === ']') {
    if (state.square === 0) return -1;
    state.square -= 1;
    return index + 1;
  }
  if (ch === '?') return -1;
  if (ch === ':') return isDriveColonAt(input, start, index) ? index + 1 : -1;
  if (ch === '\\' && (input[index + 1] === '"' || input[index + 1] === "'")) return -1;
  if (ch === '(') {
    state.depth += 1;
    return index + 1;
  }
  if (ch === ')') {
    if (state.depth === 0) return -1;
    state.depth -= 1;
    return index + 1;
  }
  if (ch === '.') return pathDotContinues(input, index) ? index + 1 : -1;
  return 0;
}

function findUnquotedPathEnd(input, start) {
  let index = start;
  const state = { depth: 0, square: 0 };
  while (index < input.length) {
    const ch = input[index];
    if (PATH_STOP_CHARS.has(ch)) break;
    if (ch === ' ' || ch === '\t') {
      const next = pathSpaceContinuation(input, index);
      if (next === -1) break;
      index = next;
      continue;
    }
    const step = pathStructuralStep(input, start, index, state);
    if (step === -1) break;
    index = step > 0 ? step : index + 1;
  }
  return index;
}

function precededOutsidePath(input, index, excluded) {
  if (index === 0) return true;
  return !excluded.test(input[index - 1]);
}

function matchKeyedPathStart(input, index) {
  if (!precededOutsidePath(input, index, /[A-Za-z0-9_./\\-]/)) return -1;
  PATH_KEY_RE.lastIndex = index;
  const match = PATH_KEY_RE.exec(input);
  if (!match) return -1;
  const key = match[1].toLowerCase();
  if (URL_SCHEME_KEYS.has(key)) return -1;
  if (key.length === 1) return -1;
  return index + match[0].length;
}

function unquotedPathStart(input, index) {
  const ch = input[index];
  if (/[A-Za-z_]/.test(ch)) {
    const keyed = matchKeyedPathStart(input, index);
    if (keyed !== -1) return keyed;
    if (
      /[A-Za-z]/.test(ch) &&
      input[index + 1] === ':' &&
      /[\\/]/.test(input[index + 2] || '') &&
      precededOutsidePath(input, index, /[A-Za-z0-9_]/)
    ) {
      return index;
    }
    return -1;
  }
  if (ch === '/' && input[index + 1] !== '/') {
    // 普通正文里的斜杠（`结论/建议`、`foo / bar`、`250 / 100`）不是绝对路径：
    // 前面不能紧跟字母/数字/中文等路径字符，后面不能是空白或结束符。
    const prev = index > 0 ? input[index - 1] : '';
    if (/[\u3400-\u9fff]/.test(prev)) return -1;
    if (!precededOutsidePath(input, index, /[A-Za-z0-9_:./\\<>-]/)) return -1;
    const next = input[index + 1];
    if (!next || /[\s"'`<>|，。；）)\]]/.test(next)) return -1;
    return index;
  }
  if ((ch === '/' || ch === '\\') && input[index + 1] === ch) {
    return precededOutsidePath(input, index, /[A-Za-z0-9_.:/-]/) ? index : -1;
  }
  return -1;
}

function normalizeAbsolutePathForms(value) {
  return value
    .replace(/\\\\\?\\UNC\\/gi, '\\\\')
    .replace(/\\\\\?\\/g, '')
    .replace(/(^|[\s("'=:，。；])\/([A-Za-z])\//g, (_match, prefix, drive) => `${prefix}${drive}:/`);
}

export function redactAbsolutePaths(value) {
  const normalized = normalizeAbsolutePathForms(value);
  const quotedSafe = normalized.replace(QUOTED_PATH_RE, (_match, doubleQuoted) =>
    doubleQuoted !== undefined ? `"${PATH_PLACEHOLDER}"` : `'${PATH_PLACEHOLDER}'`,
  );
  let out = '';
  let cursor = 0;
  let index = 0;
  while (index < quotedSafe.length) {
    const start = unquotedPathStart(quotedSafe, index);
    if (start !== -1) {
      const end = findUnquotedPathEnd(quotedSafe, start);
      if (end > start) {
        out += quotedSafe.slice(cursor, start) + PATH_PLACEHOLDER;
        cursor = end;
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return cursor ? out + quotedSafe.slice(cursor) : quotedSafe;
}

/**
 * 溯源报告统一文本清洗：先有界脱敏凭据（含完整 PEM 私钥块与 URL 敏感 query），
 * 再脱敏环境变量/Authorization 赋值与宿主绝对路径，最后按上限截断。
 * 相对路径（含产物相对路径）与普通 http/https 外链保持不变。
 */
export function sanitizeReportText(value, max = 400) {
  if (typeof value !== 'string') return '';
  const cap = Math.max(0, Math.floor(Number(max) || 0));
  if (!cap) return '';
  let out = redactBoundedText(value, cap + 512);
  try {
    out = redactCredentialAssignments(redactAbsolutePaths(out));
  } catch {
    return '[已隐藏:脱敏失败，内容已丢弃]';
  }
  return truncateRedactedText(out, cap);
}

/** 递归清洗嵌套 JSON/数组字段：对象与 JSON 字符串同样经过路径/凭据脱敏。 */
export function sanitizeReportValue(value, maxString = 500, depth = 0) {
  if (typeof value === 'string') return sanitizeReportText(value, maxString);
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[已截断:嵌套过深]';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeReportValue(item, maxString, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= 20) break;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const cleanKey = str(key, 60) || `field${count + 1}`;
      const cleanValue =
        isSensitiveCredentialName(key) && !isMetricKeyField(key, item)
          ? CREDENTIAL_PLACEHOLDER
          : sanitizeReportValue(item, maxString, depth + 1);
      Object.defineProperty(out, cleanKey, {
        value: cleanValue,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      count += 1;
    }
    return out;
  }
  return '';
}

export const text = (value, max) => sanitizeReportText(value, max);
export const str = (value, max) => text(typeof value === 'string' ? value : '', max);
export const safeSha = (value) => {
  const lower = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SHA256_RE.test(lower) ? lower : '';
};

export function fileStateOf(run, displayPath) {
  if (!displayPath) return 'unknown';
  const cwd = typeof run?.cwd === 'string' ? run.cwd : '';
  if (!cwd) return 'unknown';
  const parts = String(displayPath)
    .split(/[\\/]+/)
    .filter((part) => part && part !== '.');
  if (!parts.length || parts.includes('..') || /^[A-Za-z]:/.test(parts[0])) {
    return 'unknown';
  }
  try {
    let current = path.resolve(cwd);
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]);
      let info;
      try {
        info = lstatSync(current);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
        return 'unverified';
      }
      if (info.isSymbolicLink()) return 'unverified';
      if (index === parts.length - 1) return info.isFile() ? 'present' : 'unverified';
      if (!info.isDirectory()) return 'unverified';
    }
    return 'unknown';
  } catch {
    return 'unverified';
  }
}

/** 输出路径只展示运行目录内的相对路径；目录外/绝对路径只留叶子名。 */
export function displayPathOf(run, raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  const cwd = typeof run?.cwd === 'string' ? run.cwd : '';
  const normalized = value.replace(/\\/g, '/');
  const absolute = path.isAbsolute(value) || /^[A-Za-z]:\//.test(normalized);
  if (absolute) {
    if (cwd) {
      const rel = path.relative(path.resolve(cwd), value).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return text(rel, 300);
    }
    return text(path.basename(value.replace(/\\/g, '/')), 300);
  }
  let rel = normalized;
  if (rel.startsWith('./')) rel = rel.slice(2);
  if (rel.split('/').includes('..')) return text(path.basename(normalized), 300);
  return text(rel, 300);
}

export function compactCitation(item, maxExcerpt = PROVENANCE_LIMITS.maxExcerptChars) {
  if (!item || typeof item !== 'object') return null;
  const from = Number(item.from) > 0 ? Math.floor(Number(item.from)) : 0;
  const to = Number(item.to) > 0 ? Math.floor(Number(item.to)) : from;
  return {
    type: str(item.type || 'material', 20),
    id: str(item.id, 300),
    raw: str(item.raw, 120),
    from,
    to,
    valid: item.valid === true,
    status: str(item.status || (item.valid === true ? 'valid' : 'invalid'), 20),
    reason: str(item.reason, 300),
    excerpt: item.valid === true ? str(item.excerpt, maxExcerpt) : '',
    ...(safeSha(item.sha256) ? { sha256: safeSha(item.sha256) } : {}),
    ...(safeSha(item.textSha256) ? { textSha256: safeSha(item.textSha256) } : {}),
    ...(str(item.path, 300) ? { path: str(item.path, 300) } : {}),
  };
}

function lastCompletedOutput(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (!step || step.deliverable === false) continue;
    if (step.state !== 'COMPLETED') continue;
    const output = typeof step.output === 'string' ? step.output : '';
    if (output.trim()) return { step, output };
  }
  return null;
}

export function finalConclusionOf(run, pub) {
  const synthesisOutput = typeof run?.synthesis?.output === 'string' ? run.synthesis.output : '';
  if (synthesisOutput.trim()) {
    return {
      available: true,
      source: 'synthesis',
      label: str(pub?.synthesis?.name || pub?.synthesis?.harnessId || '汇总', 80),
      text: sanitizeReportText(synthesisOutput, PROVENANCE_LIMITS.maxFinalConclusionChars),
      truncated:
        synthesisOutput.length > PROVENANCE_LIMITS.maxFinalConclusionChars ||
        pub?.synthesis?.truncated === true,
    };
  }
  const found = lastCompletedOutput(run);
  if (!found) {
    return { available: false, source: 'none', label: '', text: '', truncated: false };
  }
  const { step, output } = found;
  return {
    available: true,
    source: 'step',
    label: str(step.label || step.name || step.harnessId || step.id || '', 80),
    text: sanitizeReportText(output, PROVENANCE_LIMITS.maxFinalConclusionChars),
    truncated: output.length > PROVENANCE_LIMITS.maxFinalConclusionChars || step.truncated === true,
  };
}

function cleanIssues(raw) {
  return Array.isArray(raw)
    ? raw.slice(0, 8).map((issue) => ({
        id: str(issue?.id, 40),
        severity: str(issue?.severity, 20),
        description: str(issue?.description || issue?.title || issue?.detail, 400),
        suggestion: str(issue?.suggestion, 240),
      }))
    : [];
}

function cleanCriteria(raw) {
  return Array.isArray(raw)
    ? raw.slice(0, 8).map((item) => ({
        name: str(item?.name, 80),
        status: str(item?.status || 'UNVERIFIED', 20),
        reason: str(item?.reason, 200),
      }))
    : [];
}

function stringList(raw, maxItems, maxLength) {
  return Array.isArray(raw) ? raw.slice(0, maxItems).map((item) => str(item, maxLength)) : [];
}

export function compactReviewFinal(final, fallback) {
  if (!final || typeof final !== 'object') {
    return {
      status: 'UNREVIEWED',
      reasonCode: 'no_review_record',
      reason: '没有复核记录',
      policy: 'unknown',
      independenceOk: false,
      reviewerId: '',
      reviewerHarnessId: '',
      summary: '',
      criteria: [],
      issues: [],
      unverified: [],
      approvedArtifacts: [],
      problems: [],
      at: '',
    };
  }
  return {
    status: str(final.status || 'UNREVIEWED', 20),
    reasonCode: str(final.reasonCode, 40),
    reason: str(final.reason, 300),
    policy: str(final.policy || 'unknown', 40),
    independenceOk: final.independenceOk === true,
    reviewerId: str(final.reviewerId || fallback?.reviewer || '', 40),
    reviewerHarnessId: str(final.reviewerHarnessId || final.reviewerId || '', 40),
    executorId: str(final.executorId || fallback?.executor || '', 40),
    executorHarnessId: str(final.executorHarnessId || final.executorId || '', 40),
    requestedReviewer: str(final.requestedReviewer, 40),
    summary: str(final.summary, 600),
    criteria: cleanCriteria(final.criteria),
    issues: cleanIssues(final.issues),
    unverified: stringList(final.unverified, 6, 160),
    approvedArtifacts: stringList(final.approvedArtifacts, 16, 200),
    problems: stringList(final.problems, 8, 200),
    at: str(final.at, 40),
  };
}

export function reviewRecordOf(task, fallbackExecutor) {
  const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
  const history = reviews.slice(-PROVENANCE_LIMITS.maxReviewHistory).map((review) => ({
    revision: Number.isFinite(Number(review?.revision)) ? Number(review.revision) : 0,
    status: str(review?.status || 'UNREVIEWED', 20),
    executorId: str(review?.executorId, 40),
    reviewerId: str(review?.reviewerId, 40),
    reviewerHarnessId: str(review?.reviewerHarnessId || review?.reviewerId, 40),
    policy: str(review?.policy || 'unknown', 40),
    independenceOk: review?.independenceOk === true,
    reasonCode: str(review?.reasonCode, 40),
    reason: str(review?.reason, 300),
    summary: str(review?.summary, 400),
    at: str(review?.at, 40),
  }));
  const finalRaw = reviews.length ? reviews[reviews.length - 1] : null;
  const finalReview = compactReviewFinal(finalRaw, { executor: fallbackExecutor });
  const askedRevision = Number(finalRaw?.revision);
  const finalRevision = finalRaw
    ? Number.isFinite(askedRevision)
      ? Math.max(0, Math.floor(askedRevision))
      : (history.at(-1)?.revision ?? 0)
    : null;
  return {
    taskId: str(task?.id, 40),
    title: str(task?.title || task?.id, 120),
    executor: str(task?.assignedHarness || finalRaw?.executorId || fallbackExecutor || '', 60),
    reviewer: finalReview.reviewerId || finalReview.reviewerHarnessId || '',
    policy: finalReview.policy,
    independenceOk: finalReview.independenceOk,
    revisions: history.map((item) => item.revision),
    revisionCount: reviews.length,
    finalRevision,
    finalReview,
    history,
  };
}
