/**
 * 证据与溯源视图的数据整理（B-03）。
 *
 * 纯函数、不碰 DOM：把运行快照里的 citations / sources / graph.tasks
 * （provenance + reviews） / materials / artifacts / quality 归一成界面
 * 可以直接渲染的分组，并识别正文里的 [M1:12-18] / [t1] / [artifact:...] /
 * [external:...] 引用 token。旧记录缺字段时按「未验证 / 未记录」降级，
 * 不补造已验证或已复核的结论。
 */

export const EVIDENCE_STATUS_TEXT = Object.freeze({
  valid: '有效',
  invalid: '无效',
  stale: '已过期',
  unverified: '未验证',
  missing: '缺少引用记录',
});

export const EVIDENCE_KIND_TEXT = Object.freeze({
  material: '材料',
  task: '任务',
  artifact: '产物',
  external: '外部来源',
});

export const EVIDENCE_TAB_TEXT = Object.freeze({
  citations: '结论引用',
  tasks: '任务与复核',
  materials: '材料',
  artifacts: '产物',
  external: '外部来源',
  quality: '质量',
});

const MATERIAL_ID_RE = /^M[0-9]{1,7}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const ARTIFACT_HASH_ID_RE = /^art_[a-f0-9]{16}$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function parseRange(value) {
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(String(value || ''));
  if (!match) return null;
  const from = Number(match[1]);
  const to = match[2] ? Number(match[2]) : from;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0) return null;
  return { from, to };
}

function safeRelative(value) {
  if (typeof value !== 'string' || !value || value.length > 200) return '';
  if (CONTROL_CHARS.test(value) || /[<>:"|?*`[\]{}]/.test(value)) return '';
  if (value.trim() !== value || value.startsWith('/') || value.includes('\\')) return '';
  if (value.includes('..')) return '';
  return value;
}

function normalizeId(type, raw) {
  if (typeof raw !== 'string' || !raw || CONTROL_CHARS.test(raw)) return '';
  if (raw === '__proto__' || raw === 'constructor' || raw === 'prototype') return '';
  if (type === 'material') return MATERIAL_ID_RE.test(raw) ? raw : '';
  if (type === 'task') return TASK_ID_RE.test(raw) ? raw : '';
  if (type === 'artifact') {
    if (ARTIFACT_HASH_ID_RE.test(raw)) return raw;
    return safeRelative(raw);
  }
  if (type === 'external') {
    if (!EXTERNAL_ID_RE.test(raw) || raw.includes('..')) return '';
    return raw;
  }
  return '';
}

function parseMaterialContent(rest, raw) {
  const parts = /^([^:]+)(?::(.+))?$/.exec(rest);
  const id = normalizeId('material', parts ? parts[1] : '');
  if (!id) return null;
  let range = { from: 0, to: 0 };
  if (parts && parts[2] !== undefined) {
    const parsed = parseRange(parts[2]);
    if (!parsed) return null;
    range = parsed;
  }
  return { type: 'material', id, from: range.from, to: range.to, raw };
}

function parseArtifactContent(rest, raw) {
  let base = rest;
  let range = { from: 0, to: 0 };
  const colon = /^(.*?):(\d{1,5}(?:-\d{1,5})?)$/.exec(rest);
  if (colon && colon[1]) {
    const parsed = parseRange(colon[2]);
    if (parsed) {
      base = colon[1];
      range = parsed;
    }
  }
  const id = normalizeId('artifact', base);
  return id ? { type: 'artifact', id, from: range.from, to: range.to, raw } : null;
}

function parseExplicitContent(content, raw) {
  const explicit = /^(material|task|artifact|external|ext):(.+)$/i.exec(content);
  if (!explicit) return null;
  const asked = explicit[1].toLowerCase();
  const type = asked === 'ext' ? 'external' : asked;
  const rest = explicit[2];
  if (!rest || rest.length > 240) return null;
  if (type === 'material') return parseMaterialContent(rest, raw);
  if (type === 'artifact') return parseArtifactContent(rest, raw);
  const id = normalizeId(type, rest);
  return id ? { type, id, from: 0, to: 0, raw } : null;
}

function parseKnownContent(content, raw, known) {
  for (const type of ['task', 'artifact', 'external']) {
    if (!known[type].has(content)) continue;
    const id = normalizeId(type, content);
    if (id) return { type, id, from: 0, to: 0, raw };
  }
  return null;
}

function parseShorthandContent(content, raw, known) {
  const mat = /^(M[0-9]{1,7})(?::(\d{1,5})(?:-(\d{1,5}))?)?$/.exec(content);
  if (mat) {
    const from = mat[2] ? Number(mat[2]) : 0;
    const to = mat[3] ? Number(mat[3]) : from;
    return { type: 'material', id: normalizeId('material', mat[1]), from, to, raw };
  }
  if (/^[tT][0-9]{1,39}$/.test(content)) {
    const id = normalizeId('task', content);
    return id ? { type: 'task', id, from: 0, to: 0, raw } : null;
  }
  const art = /^(art_[a-f0-9]{16})(?::(\d{1,5})(?:-(\d{1,5}))?)?$/.exec(content);
  if (art) {
    const from = art[2] ? Number(art[2]) : 0;
    const to = art[3] ? Number(art[3]) : from;
    return { type: 'artifact', id: normalizeId('artifact', art[1]), from, to, raw };
  }
  return parseKnownContent(content, raw, known);
}

function parseContent(content, raw, known) {
  if (!content || content.length > 240 || CONTROL_CHARS.test(content)) return null;
  return parseExplicitContent(content, raw) || parseShorthandContent(content, raw, known);
}

function knownIds(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value[Symbol.iterator] === 'function') {
    try {
      return [...value];
    } catch {
      return [];
    }
  }
  return [];
}

function knownSets(options = {}) {
  const known = { task: new Set(), artifact: new Set(), external: new Set() };
  for (const source of Array.isArray(options.sources) ? options.sources.slice(0, 64) : []) {
    if (!source || typeof source.id !== 'string' || !source.id) continue;
    const asked = typeof source.type === 'string' ? source.type.trim().toLowerCase() : '';
    const type = asked === 'artifact' || asked === 'external' ? asked : asked === 'material' ? '' : 'task';
    if (type) known[type].add(source.id);
  }
  const addIds = (type, ...lists) => {
    for (const list of lists) {
      for (const id of knownIds(list)) {
        if (typeof id === 'string' && id) known[type].add(id);
      }
    }
  };
  addIds('task', options.knownTaskIds, options.taskIds);
  addIds('artifact', options.knownArtifactIds, options.artifactIds);
  addIds('external', options.knownExternalIds, options.externalIds);
  return known;
}

/**
 * 外部来源链接：与服务端 safeExternalUrl 一致，仅接受 http/https，并剥离 userinfo。
 * 非法协议/控制字符/超长/无法解析都返回空串。
 */
export function safeExternalLink(value, max = 300) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > max || CONTROL_CHARS.test(raw) || /\s/.test(raw)) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
  }
  const out = redactUrlQuerySecrets(parsed.toString());
  return out && out.length <= max ? out : '';
}

const URL_CREDENTIAL_WORDS = new Set([
  'token',
  'key',
  'apikey',
  'secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'passcode',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'jwt',
  'session',
  'sessionid',
  'sig',
  'signature',
  'bearer',
]);
const URL_CREDENTIAL_COMPACT = new Set([
  'apikey',
  'accesskey',
  'secretkey',
  'sessionid',
  'sessionkey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'clientsecret',
  'jsessionid',
  'phpsessid',
  'passphrase',
  'passcode',
  'token',
  'password',
  'passwd',
  'secret',
  'apikey',
]);

function splitNameParts(value) {
  return String(value ?? '')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function nameParts(raw) {
  const text = String(raw ?? '');
  const parts = splitNameParts(text);
  const lower = text.toLowerCase();
  return lower === text ? parts : [...parts, ...splitNameParts(lower)];
}

const URL_DECODE_MAX_ROUNDS = 16;

function decodeUrlComponent(raw) {
  let current = String(raw).replace(/\+/g, ' ');
  for (let round = 0; round < URL_DECODE_MAX_ROUNDS; round += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) return { text: current, overflow: false };
      current = next;
    } catch {
      return { text: current, overflow: String(raw).includes('%') };
    }
  }
  try {
    if (decodeURIComponent(current) !== current) return { text: current, overflow: true };
  } catch {
    return { text: current, overflow: true };
  }
  return { text: current, overflow: false };
}

function partSensitive(part, set) {
  if (set.has(part)) return true;
  const base = String(part).replace(/\d+$/, '');
  return base !== part && base.length > 0 && set.has(base);
}

function countBackslashesBefore(input, index) {
  let count = 0;
  for (let at = index - 1; at >= 0 && input[at] === '\\'; at -= 1) count += 1;
  return count;
}

function isClosingQuoteRun(count, openingBackslashes) {
  if (count < openingBackslashes) return false;
  const base = openingBackslashes + 1;
  if ((base & (base - 1)) === 0) return (count - openingBackslashes) % (base * 2) === 0;
  return count === openingBackslashes;
}

function quoteDelimiterAt(input, start) {
  let index = start;
  while (input[index] === '\\') index += 1;
  const quote = input[index];
  if (quote !== '"' && quote !== "'") return null;
  const backslashes = index - start;
  return { quote, backslashes, prefix: backslashes + 1 };
}

function findClosingQuoteIndex(input, start, delimiter) {
  for (let index = start; index < input.length; index += 1) {
    if (input[index] !== delimiter.quote) continue;
    const count = countBackslashesBefore(input, index);
    if (isClosingQuoteRun(count, delimiter.backslashes)) return index;
  }
  return -1;
}

export function isSensitiveUrlQueryName(raw) {
  const decodedInfo = decodeUrlComponent(
    String(raw ?? '')
      .trim()
      .replace(/^["']|["']$/g, ''),
  );
  if (decodedInfo.overflow) return true;
  const decoded = decodedInfo.text;
  if (!decoded) return false;
  const compact = decoded.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (partSensitive(compact, URL_CREDENTIAL_COMPACT) || partSensitive(compact, URL_CREDENTIAL_WORDS)) {
    return true;
  }
  return nameParts(decoded).some((part) => part && partSensitive(part, URL_CREDENTIAL_WORDS));
}

function urlValueEnd(input, start) {
  const delimiter = quoteDelimiterAt(input, start);
  if (delimiter) {
    const contentStart = start + delimiter.prefix;
    const quoteIndex = findClosingQuoteIndex(input, contentStart, delimiter);
    if (quoteIndex !== -1) return quoteIndex + 1;
    let index = contentStart;
    while (index < input.length) {
      const ch = input[index];
      if (ch === '\r' || ch === '\n' || ch === '&' || ch === '#') break;
      index += 1;
    }
    return index;
  }
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '"' || ch === "'") {
      if (countBackslashesBefore(input, index) % 2 === 1) {
        index += 1;
        continue;
      }
      break;
    }
    if (/[\s`<>&#)]/.test(ch)) break;
    index += 1;
  }
  return index;
}

const URL_QUERY_NAME_BREAK_RE = /[&#;?\s"'<>]/;

function encodedEqualsLength(input, index) {
  if (input[index] !== '%') return 0;
  let at = index + 1;
  while (input[at] === '2' && input[at + 1] === '5') at += 2;
  if (input[at] === '3' && (input[at + 1] === 'D' || input[at + 1] === 'd')) {
    return at + 2 - index;
  }
  return 0;
}

function findUrlQuerySeparator(input, start) {
  for (let at = start; at < input.length; at += 1) {
    if (input[at] === '=') return { nameEnd: at, valueStart: at + 1 };
    const encoded = encodedEqualsLength(input, at);
    if (encoded) return { nameEnd: at, valueStart: at + encoded };
    if (URL_QUERY_NAME_BREAK_RE.test(input[at])) return null;
  }
  return null;
}

/** URL 查询/片段里敏感参数（含引号/转义/编码值）跨度；供脱敏与流式切口共用。 */
export function urlQuerySensitiveSpans(value) {
  const input = String(value ?? '');
  const spans = [];
  for (let index = 0; index < input.length; index += 1) {
    const lead = input[index];
    if (lead !== '?' && lead !== '&' && lead !== '#' && lead !== ';') continue;
    const nameStart = index + 1;
    const sep = findUrlQuerySeparator(input, nameStart);
    if (!sep) continue;
    const rawName = input.slice(nameStart, sep.nameEnd);
    if (!rawName || !isSensitiveUrlQueryName(rawName)) continue;
    const valueStart = sep.valueStart;
    const valueEnd = urlValueEnd(input, valueStart);
    spans.push({ lead: index, nameStart, nameEnd: sep.nameEnd, start: valueStart, end: valueEnd });
    index = valueEnd - 1;
  }
  return spans;
}

/** 与服务端 redactUrlQuerySecrets 完全同口径：按参数名精确/规范化匹配，处理引号/转义/编码值。 */
export function redactUrlQuerySecrets(value) {
  const input = String(value ?? '');
  const spans = urlQuerySensitiveSpans(input);
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += input.slice(cursor, span.start) + '[已隐藏:凭据]';
    cursor = span.end;
  }
  return cursor ? out + input.slice(cursor) : input;
}

/** 任务状态配色语义：完成才是有效成功色；失败/超时/阻断用错误色；其余不冒充成功。 */
export function taskStatusTone(status) {
  const asked = String(status || '').toUpperCase();
  if (asked === 'COMPLETED') return 'valid';
  if (asked === 'FAILED' || asked === 'TIMED_OUT' || asked === 'BLOCKED') return 'invalid';
  if (asked === 'CANCELLED' || asked === 'SKIPPED') return 'stale';
  return 'pending';
}

/**
 * 从一段纯文本中找出引用 token（带原文字符下标），供安全地替换成可点击 chip。
 * 识别规则与服务端 parseCitations 保持一致，但不认识的方括号文本原样保留。
 */
export function parseCitationTokens(text, options = {}) {
  const source = String(text ?? '').slice(0, 1_000_000);
  if (!source || !source.includes('[')) return [];
  const known = knownSets(options);
  const out = [];
  for (const match of source.matchAll(/\[([^[\]\r\n]{1,240})\]/g)) {
    const raw = match[0];
    const parsed = parseContent(match[1], raw, known);
    if (!parsed || !parsed.id) continue;
    out.push({
      ...parsed,
      start: match.index ?? 0,
      end: (match.index ?? 0) + raw.length,
    });
    if (out.length >= 32) break;
  }
  return out;
}

export function citationRange(citation) {
  const from = Number(citation?.from) > 0 ? Math.floor(Number(citation.from)) : 0;
  const to = Number(citation?.to) > 0 ? Math.floor(Number(citation.to)) : from;
  if (!from) return '';
  return to && to !== from ? `${from}-${to}` : String(from);
}

export function citationRecordKey(citation) {
  const type = citation?.type || 'material';
  const from = Number(citation?.from) > 0 ? Math.floor(Number(citation.from)) : 0;
  const to = Number(citation?.to) > 0 ? Math.floor(Number(citation.to)) : from;
  return `${type}:${citation?.id || ''}:${from}-${to}`;
}

export function citationStatusOf(record, token = null) {
  if (!record) return 'unverified';
  const askedType = record.type || token?.type || 'material';
  if (record.valid === true && (!record.status || record.status === 'valid')) return 'valid';
  const status = String(record.status || '').toLowerCase();
  if (status === 'stale') return 'stale';
  if (status === 'unverified' || askedType === 'external') return 'unverified';
  return status === 'invalid' ? 'invalid' : 'invalid';
}

/** 在运行记录里找某个 token 对应的引用记录；找不到返回 null（界面标未验证）。 */
export function findCitationRecord(run, token) {
  const list = Array.isArray(run?.citations) ? run.citations : [];
  if (!token || !token.id) return null;
  const type = token.type || 'material';
  const matches = list.filter((item) => {
    if (!item) return false;
    return (item.type || 'material') === type && item.id === token.id;
  });
  if (!matches.length) return null;
  const from = Number(token.from) > 0 ? Math.floor(Number(token.from)) : 0;
  const to = Number(token.to) > 0 ? Math.floor(Number(token.to)) : from;
  const exact = matches.find((item) => {
    const itemFrom = Number(item.from) > 0 ? Math.floor(Number(item.from)) : 0;
    const itemTo = Number(item.to) > 0 ? Math.floor(Number(item.to)) : itemFrom;
    return itemFrom === from && itemTo === to;
  });
  if (exact) return exact;
  if (matches.length === 1) return matches[0];
  return matches.find((item) => Number(item.from || 0) === from) || matches[0];
}

function reviewOf(task) {
  const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
  const finalReview = reviews.length ? reviews[reviews.length - 1] : null;
  return {
    reviews,
    finalReview,
    status: finalReview?.status || 'UNREVIEWED',
    hasReview: Boolean(finalReview),
    independenceOk: finalReview?.independenceOk === true,
    policy: finalReview?.policy || 'unknown',
    reviewer: finalReview?.reviewerId || finalReview?.reviewerHarnessId || '',
    revisions: reviews.map((item) => {
      const n = Number(item?.revision);
      return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
    }),
    issues: Array.isArray(finalReview?.issues) ? finalReview.issues : [],
    criteria: Array.isArray(finalReview?.criteria) ? finalReview.criteria : [],
    unverified: Array.isArray(finalReview?.unverified) ? finalReview.unverified : [],
    summary: typeof finalReview?.summary === 'string' ? finalReview.summary : '',
  };
}

function normalizeCitations(run) {
  return (Array.isArray(run?.citations) ? run.citations : [])
    .filter((item) => item && typeof item === 'object')
    .slice(0, 64)
    .map((item) => {
      const type = ['task', 'artifact', 'external'].includes(item.type) ? item.type : 'material';
      const normalized = { ...item, type };
      return {
        ...normalized,
        statusKey: citationStatusOf(normalized),
        key: citationRecordKey(normalized),
        range: citationRange(normalized),
      };
    });
}

function normalizeTasks(run) {
  return (Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [])
    .filter((task) => task && typeof task === 'object')
    .slice(0, 60)
    .map((task) => {
      const provenance = task.provenance && typeof task.provenance === 'object' ? task.provenance : null;
      return {
        id: task.id || '',
        title: task.title || task.id || '',
        status: task.skipped ? 'SKIPPED' : task.status || 'PENDING',
        executor: task.assignedHarness || provenance?.harnessId || '',
        attempts: Number.isFinite(Number(task.attempts)) ? Number(task.attempts) : 0,
        error: task.error || '',
        artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
        provenance,
        review: reviewOf(task),
      };
    });
}

function normalizeMaterials(run) {
  return (Array.isArray(run?.materials) ? run.materials : [])
    .filter((item) => item && typeof item === 'object')
    .slice(0, 64)
    .map((item) => ({
      id: item.id || '',
      name: item.name || '',
      status: item.status || '',
      reason: item.reason || '',
      reasonCode: item.reasonCode || '',
      reasonParams: item.reasonParams || null,
      textChars: Number(item.textChars) || 0,
      mediaType: item.mediaType || '',
      path: item.path || '',
      sha256: item.sha256 || '',
      textSha256: item.textSha256 || '',
      truncated: item.truncated === true,
      mediaCategory: item.mediaCategory || '',
    }));
}

function normalizeArtifacts(run) {
  return (Array.isArray(run?.artifacts) ? run.artifacts : [])
    .filter((item) => item && typeof item === 'object')
    .slice(0, 200)
    .map((item) => ({
      path: item.path || '',
      taskId: item.taskId || '',
      harnessId: item.harnessId || '',
      shared: item.shared === true,
      claimedBy: item.claimedBy || '',
    }));
}

function externalFromSources(sourceList, externalMap) {
  for (const source of sourceList) {
    if (!source || typeof source !== 'object' || source.type !== 'external' || !source.id) continue;
    externalMap.set(source.id, {
      id: source.id,
      title: source.name || source.title || '',
      url: source.url || source.path || '',
      statusKey: 'unverified',
      reason: source.reason || '外部来源尚无生产闭环，保持未验证',
    });
  }
}

function externalFromCitations(citations, externalMap) {
  for (const item of citations) {
    if (item.type !== 'external' || !item.id || externalMap.has(item.id)) continue;
    externalMap.set(item.id, {
      id: item.id,
      title: '',
      url: item.path || '',
      statusKey: item.statusKey,
      reason: item.reason || '外部来源尚无生产闭环，保持未验证',
    });
  }
}

function countsOf(citations, tasks, materials, artifacts, external) {
  const byStatus = (key) => citations.filter((item) => item.statusKey === key).length;
  return {
    citations: citations.length,
    valid: byStatus('valid'),
    invalid: byStatus('invalid'),
    stale: byStatus('stale'),
    unverified: byStatus('unverified'),
    tasks: tasks.length,
    materials: materials.length,
    artifacts: artifacts.length,
    external: external.length,
    invalidTotal: citations.filter((item) => item.statusKey !== 'valid').length,
  };
}

function reviewSummaryOf(tasks) {
  const count = (fn) => tasks.filter(fn).length;
  return {
    total: tasks.length,
    reviewed: count((item) => item.review.hasReview),
    unreviewed: count((item) => !item.review.hasReview),
    rejected: count((item) => ['REJECT', 'REQUEST_CHANGES'].includes(item.review.status)),
    independenceUnconfirmed: count((item) => item.review.hasReview && !item.review.independenceOk),
  };
}

/** 把一次运行快照整理成证据面板需要的分组与计数（纯函数）。 */
export function collectEvidence(run) {
  const citations = normalizeCitations(run);
  const tasks = normalizeTasks(run);
  const materials = normalizeMaterials(run);
  const artifacts = normalizeArtifacts(run);
  const sourceList = Array.isArray(run?.sources) ? run.sources : [];
  const taskSources = sourceList.filter(
    (item) => item && typeof item === 'object' && item.type !== 'external',
  );
  const externalMap = new Map();
  externalFromSources(sourceList, externalMap);
  externalFromCitations(citations, externalMap);
  const external = [...externalMap.values()];
  const counts = countsOf(citations, tasks, materials, artifacts, external);
  const hasAny = Boolean(
    citations.length ||
    tasks.length ||
    materials.length ||
    artifacts.length ||
    external.length ||
    taskSources.length ||
    run?.quality,
  );
  return {
    runId: run?.id || '',
    citations,
    tasks,
    taskSources,
    materials,
    artifacts,
    external,
    quality: run?.quality && typeof run.quality === 'object' ? run.quality : null,
    counts,
    reviewSummary: reviewSummaryOf(tasks),
    hasAny,
  };
}
