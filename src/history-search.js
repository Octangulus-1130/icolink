/**
 * 运行历史分页搜索（P1-1a）。
 *
 * 纯函数层：查询参数校验、游标编解码、字段匹配与分页。HTTP 路由只负责
 * 读历史、调用这里、把结果投影成 publicRun；这样分页和匹配规则能被单测钉死。
 */

import { buildArtifactIndex } from './storage/records.js';
import { answerOfRun } from './thread.js';
import { redactBoundedText } from './redact-value.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const MODE_RE = /^[a-z][a-z0-9_-]{0,19}$/;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
const MAX_QUERY = 100;
const FIELD_SCAN_LIMIT = 200_000;
const SNIPPET_CHARS = 140;

function normalizeMode(value) {
  return value === 'discuss' ? 'roundtable' : value;
}

/** 游标只包含 createdAt + id，二者都是列表排序键；校验与编码必须对称。 */
export function encodeRunCursor(run) {
  if (!run || typeof run !== 'object') return '';
  const id = typeof run.id === 'string' ? run.id : '';
  const createdAt = typeof run.createdAt === 'string' ? run.createdAt : '';
  if (!RUN_ID_RE.test(id) || !createdAt || createdAt.length > 40) return '';
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), 'utf8').toString('base64url');
}

export function decodeRunCursor(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 256) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.c !== 'string' || !parsed.c || parsed.c.length > 40) return null;
  if (typeof parsed.i !== 'string' || !RUN_ID_RE.test(parsed.i)) return null;
  const canonical = Buffer.from(JSON.stringify({ c: parsed.c, i: parsed.i }), 'utf8').toString('base64url');
  if (canonical !== raw) return null;
  return { createdAt: parsed.c, id: parsed.i };
}

function errorResult(code, message) {
  return { ok: false, filters: null, error: { code, message } };
}

function queryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function resolveParams(url) {
  if (url && url.searchParams) return url.searchParams;
  try {
    return new URL(String(url)).searchParams;
  } catch {
    throw queryError('query_invalid', '查询参数无法解析');
  }
}

function readTimeParam(params, name) {
  const value = (params.get(name) || '').trim();
  if (!value) return { raw: '', ms: null };
  if (value.length > 40 || !Number.isFinite(Date.parse(value))) {
    throw queryError('time_filter_invalid', `${name} 不是合法时间`);
  }
  return { raw: value, ms: Date.parse(value) };
}

function readLimitParam(params) {
  const raw = params.get('limit');
  if (raw == null || raw === '') return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw queryError('limit_invalid', `limit 必须是 1 到 ${MAX_LIMIT} 的整数`);
  }
  return n;
}

function readProjectParam(params) {
  const projectId = (params.get('projectId') || '').trim();
  if (projectId && (projectId.length > 40 || !PROJECT_ID_RE.test(projectId))) {
    throw queryError('project_id_invalid', '项目 id 不合法');
  }
  return projectId;
}

function readFilters(params) {
  const query = (params.get('query') ?? params.get('q') ?? '').trim();
  if (query.length > MAX_QUERY) {
    throw queryError('query_invalid', `query 最长 ${MAX_QUERY} 个字符`);
  }
  const rawMode = (params.get('mode') || '').trim().toLowerCase();
  if (rawMode && !MODE_RE.test(rawMode)) throw queryError('mode_invalid', 'mode 不合法');
  const from = readTimeParam(params, 'from');
  const to = readTimeParam(params, 'to');
  if (from.ms != null && to.ms != null && from.ms > to.ms) {
    throw queryError('time_filter_invalid', 'from 不能晚于 to');
  }
  const cursor = params.get('cursor') || '';
  if (cursor && !decodeRunCursor(cursor)) throw queryError('bad_cursor', 'cursor 不合法');
  const trialsRaw = params.get('includeTrials');
  return {
    query,
    projectId: readProjectParam(params),
    mode: rawMode ? normalizeMode(rawMode) : '',
    from: from.raw,
    to: to.raw,
    fromMs: from.ms,
    toMs: to.ms,
    cursor,
    limit: readLimitParam(params),
    includeTrials: trialsRaw === '1' || trialsRaw === 'true',
  };
}

/** 解析并严格校验 GET /api/runs 的查询参数。 */
export function parseRunListQuery(url) {
  try {
    const filters = readFilters(resolveParams(url));
    return { ok: true, error: null, filters };
  } catch (error) {
    return errorResult(error?.code || 'query_invalid', error?.message || '查询参数无法解析');
  }
}

function snippetOf(text, index) {
  const value = String(text || '');
  if (!value) return '';
  const start = Math.max(0, Math.min(index, value.length - 1) - 40);
  const end = Math.min(value.length, start + SNIPPET_CHARS);
  const head = start > 0 ? '…' : '';
  const tail = end < value.length ? '…' : '';
  return redactBoundedText(`${head}${value.slice(start, end)}${tail}`, SNIPPET_CHARS + 8);
}

function fieldHit(field, text, query) {
  if (!text) return null;
  const hay = String(text);
  const index = hay.toLowerCase().indexOf(query);
  if (index === -1) return null;
  return { field, snippet: snippetOf(hay, index) };
}

function matchRun(run, query, knowledgeTextOf) {
  const queryLower = query.toLowerCase();
  const fields = [];
  const title = typeof run.title === 'string' && run.title ? run.title : String(run.prompt || '');
  fields.push(['title', title]);
  fields.push(['prompt', String(run.prompt || '')]);
  fields.push(['note', String(run.note || '')]);
  if (run.synthesis?.output)
    fields.push(['conclusion', String(run.synthesis.output).slice(0, FIELD_SCAN_LIMIT)]);
  if (!run.synthesis?.output) {
    const answer = answerOfRun(run);
    if (answer.text) fields.push(['conclusion', answer.text.slice(0, FIELD_SCAN_LIMIT)]);
  }
  if (typeof knowledgeTextOf === 'function') {
    let text = '';
    try {
      text = String(knowledgeTextOf(run.id) || '');
    } catch {
      text = '';
    }
    if (text) fields.push(['knowledge', text.slice(0, FIELD_SCAN_LIMIT)]);
  }
  const artifacts = buildArtifactIndex(run)
    .map((item) => item.path)
    .filter(Boolean)
    .join('\n');
  if (artifacts) fields.push(['artifact', artifacts.slice(0, FIELD_SCAN_LIMIT)]);

  const matches = [];
  for (const [field, text] of fields) {
    const hit = fieldHit(field, text, queryLower);
    if (hit) matches.push(hit);
    if (matches.length >= 6) break;
  }
  return matches;
}

function isBeforeCursor(run, cursor) {
  const c = String(run.createdAt || '');
  if (c !== cursor.createdAt) return c < cursor.createdAt;
  return String(run.id || '') < cursor.id;
}

function normalizeFilters(filters) {
  const rawLimit = Number(filters.limit);
  const cursorRaw = filters.cursor;
  let cursor = null;
  if (typeof cursorRaw === 'string' && cursorRaw) cursor = decodeRunCursor(cursorRaw);
  else if (cursorRaw && typeof cursorRaw === 'object' && typeof cursorRaw.id === 'string') cursor = cursorRaw;
  const fromMs = Number.isFinite(filters.fromMs)
    ? filters.fromMs
    : filters.from
      ? Date.parse(filters.from)
      : null;
  const toMs = Number.isFinite(filters.toMs) ? filters.toMs : filters.to ? Date.parse(filters.to) : null;
  return {
    query: String(filters.query || '')
      .trim()
      .toLowerCase(),
    projectId: String(filters.projectId || ''),
    mode: normalizeMode(String(filters.mode || '')),
    includeTrials: filters.includeTrials === true,
    fromMs,
    toMs,
    limit: Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= MAX_LIMIT ? rawLimit : DEFAULT_LIMIT,
    cursor,
    projectOwnerOf: typeof filters.projectOwnerOf === 'function' ? filters.projectOwnerOf : null,
  };
}

function passesRunFilters(run, filters) {
  if (!filters.includeTrials && (run.kind === 'trial' || run.trial === true)) return false;
  if (filters.projectId) {
    const direct = run.projectId === filters.projectId;
    // P1-01：旧运行没有 projectId 时按唯一归属匹配，与项目列表/导出/知识口径一致。
    const legacy =
      !run.projectId &&
      typeof filters.projectOwnerOf === 'function' &&
      filters.projectOwnerOf(run.cwd || run.workspace || '') === filters.projectId;
    if (!direct && !legacy) return false;
  }
  if (filters.mode && normalizeMode(String(run.mode || '')) !== filters.mode) return false;
  if (filters.fromMs == null && filters.toMs == null) return true;
  const at = Date.parse(String(run.createdAt || ''));
  if (!Number.isFinite(at)) return false;
  if (filters.fromMs != null && at < filters.fromMs) return false;
  if (filters.toMs != null && at > filters.toMs) return false;
  return true;
}

function sortRunsDesc(a, b) {
  const byTime = String(b.run.createdAt || '').localeCompare(String(a.run.createdAt || ''));
  if (byTime !== 0) return byTime;
  return String(b.run.id || '').localeCompare(String(a.run.id || ''));
}

/**
 * 过滤 + 匹配 + 稳定排序 + 游标分页。
 * 返回的 items 为 `{ run, matches }`，matches 只在有查询词时非空。
 */
export function filterAndPageRuns(
  runs,
  filters = {},
  { knowledgeTextOf = null, projectOwnerOf = null } = {},
) {
  const list = (Array.isArray(runs) ? runs : []).filter((run) => run && typeof run === 'object');
  const f = normalizeFilters(projectOwnerOf ? { ...filters, projectOwnerOf } : filters);
  const matched = [];
  for (const run of list) {
    if (!passesRunFilters(run, f)) continue;
    const matches = f.query ? matchRun(run, f.query, knowledgeTextOf) : [];
    if (f.query && !matches.length) continue;
    matched.push({ run, matches });
  }
  matched.sort(sortRunsDesc);
  const total = matched.length;
  const afterCursor = f.cursor ? matched.filter((item) => isBeforeCursor(item.run, f.cursor)) : matched;
  const page = afterCursor.slice(0, f.limit);
  const last = page[page.length - 1];
  const nextCursor = afterCursor.length > f.limit && last ? encodeRunCursor(last.run) || null : null;
  return { items: page, total, scanned: list.length, nextCursor };
}
