/**
 * 结论里的来源引用解析与校验（A-408，B-01/B-02 扩展）。
 * 来源统一为 material / task / artifact / external；旧 [M1:12-18] 与缺 type
 * 的旧记录仍按 material 处理。每条引用保留类型、id、行号/路径定位、所属
 * runId/projectId、valid/status/reason 与 sha256 指纹；无效引用保留原文。
 * 安全边界：id 按类型限长且只收安全字符；自由文本脱敏限长；本模块纯逻辑
 * 不读盘，文件存在/哈希校验在 citation-validation.js 沿既有边界完成。
 */

import { redactBoundedText } from './redact-value.js';
import { redactUrlQuerySecrets } from './util.js';

export const CITATION_TYPES = Object.freeze(['material', 'task', 'artifact', 'external']);

export const CITATION_LIMITS = Object.freeze({
  /** 一次汇总最多保留多少条引用：再多就不是「可追溯」，是噪音。 */
  maxRefs: 32,
  /** 每条引用摘录的正文上限（字符）。 */
  excerptChars: 240,
  /** 原始引用文本上限：保留原样但防止被塞进超长内容。 */
  rawChars: 240,
  /** 校验原因上限。 */
  reasonChars: 200,
  /** 来源路径/位置上限。 */
  pathChars: 300,
  /** 按来源类型限制 id 长度（旧 4 字符截断会切坏 [t12] 与 art_ id）。 */
  maxIdChars: Object.freeze({ material: 8, task: 40, artifact: 200, external: 120 }),
  /** 单文件哈希上限与单次校验总预算（实际校验在 citation-validation.js）。 */
  maxHashBytes: 16 * 1024 * 1024,
  maxTotalHashBytes: 64 * 1024 * 1024,
  /** 单个来源文件校验的超时上限；超时按 unverified 失败关闭。 */
  checkTimeoutMs: 10_000,
  /** 截断材料按需读全文校验的上限（沿用旧编排层的 500k）。 */
  fullTextChars: 500_000,
});

const DANGEROUS_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MATERIAL_ID_RE = /^M[0-9]{1,7}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const ARTIFACT_HASH_ID_RE = /^art_[a-f0-9]{16}$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const UNSAFE_PATH_CHARS = /[<>:"|?*`[\]{}]/;

/**
 * 外部来源链接只接受 http/https，并去掉 userinfo（避免把凭据写进引用/导出）；
 * file/javascript/data 等协议一律拒绝。
 */
export function safeExternalUrl(value, max = CITATION_LIMITS.pathChars) {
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

/** 相对展示路径（允许非 ASCII 文件名，但不允许绝对路径/穿越/控制符）。 */
function safeRelativePath(value, max = CITATION_LIMITS.pathChars) {
  if (typeof value !== 'string' || !value || value.length > max) return '';
  if (CONTROL_CHARS.test(value) || UNSAFE_PATH_CHARS.test(value)) return '';
  if (value.trim() !== value) return '';
  if (value.startsWith('/') || value.includes('\\') || hasTraversal(value)) return '';
  return value;
}

function safeCitationPath(value) {
  if (typeof value !== 'string' || !value) return '';
  const url = safeExternalUrl(value);
  if (url) return safeText(url, CITATION_LIMITS.pathChars);
  const relative = safeRelativePath(value);
  return relative ? safeText(relative, CITATION_LIMITS.pathChars) : '';
}

function safeText(value, max) {
  return typeof value === 'string' ? redactBoundedText(value, max) : '';
}

function safeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), 999_999);
}

function safeSha(value) {
  return typeof value === 'string' && SHA256_RE.test(value.toLowerCase()) ? value.toLowerCase() : '';
}

function hasTraversal(value) {
  return (
    value === '..' ||
    value.startsWith('../') ||
    value.includes('/../') ||
    value.endsWith('/..') ||
    value.includes('..')
  );
}

/** 归一化来源类型：旧记录/旧解析结果缺失 type 时按 material 读。 */
export function normalizeCitationType(value, fallback = 'material') {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return CITATION_TYPES.includes(raw) ? raw : fallback;
}

/**
 * 归一化并校验引用/来源 id。非法（控制符、空白、注入字符、路径穿越、原型键、
 * 超长）一律返回空串，由调用方丢弃或判无效。
 */
export function normalizeCitationId(type, raw) {
  const kind = normalizeCitationType(type);
  if (typeof raw !== 'string' || !raw) return '';
  const max = CITATION_LIMITS.maxIdChars[kind] || 40;
  if (raw.length > max) return '';
  if (CONTROL_CHARS.test(raw)) return '';
  if (DANGEROUS_IDS.has(raw)) return '';
  if (kind === 'material') return MATERIAL_ID_RE.test(raw) ? raw : '';
  if (kind === 'task') return TASK_ID_RE.test(raw) ? raw : '';
  if (kind === 'artifact') {
    if (ARTIFACT_HASH_ID_RE.test(raw)) return raw;
    return safeRelativePath(raw, max) ? raw : '';
  }
  if (kind === 'external') {
    if (!EXTERNAL_ID_RE.test(raw)) return '';
    if (hasTraversal(raw)) return '';
    return raw;
  }
  return '';
}

function parseLineRange(value) {
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(String(value || ''));
  if (!match) return null;
  const from = Number(match[1]);
  const to = match[2] ? Number(match[2]) : from;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0) return null;
  return { from, to };
}

function parseMaterialRest(rest, raw) {
  const parts = /^([^:]+)(?::(.+))?$/.exec(rest);
  const id = normalizeCitationId('material', parts ? parts[1] : '');
  if (!id) return null;
  let from = 0;
  let to = 0;
  if (parts && parts[2] !== undefined) {
    const range = parseLineRange(parts[2]);
    if (!range) return null;
    ({ from, to } = range);
  }
  return { type: 'material', id, from, to, raw };
}

function parseArtifactRest(rest, raw) {
  let base = rest;
  let from = 0;
  let to = 0;
  const colon = /^(.*?):(\d{1,5}(?:-\d{1,5})?)$/.exec(rest);
  if (colon && colon[1]) {
    const range = parseLineRange(colon[2]);
    if (range) {
      base = colon[1];
      ({ from, to } = range);
    }
  }
  const id = normalizeCitationId('artifact', base);
  return id ? { type: 'artifact', id, from, to, raw } : null;
}

function parseExplicitToken(content, raw) {
  const explicit = /^(material|task|artifact|external|ext):(.+)$/i.exec(content);
  if (!explicit) return null;
  const kind = explicit[1].toLowerCase() === 'ext' ? 'external' : explicit[1].toLowerCase();
  const rest = explicit[2];
  if (!rest || rest.length > CITATION_LIMITS.rawChars) return null;
  if (kind === 'material') return parseMaterialRest(rest, raw);
  if (kind === 'artifact') return parseArtifactRest(rest, raw);
  const id = normalizeCitationId(kind, rest);
  return id ? { type: kind, id, from: 0, to: 0, raw } : null;
}

function parseMaterialShorthand(content, raw) {
  // 旧 [M1] / [M1:12] / [M1:12-18]（保持旧正则的宽容空间，让编造编号也进记录）。
  const mat = /^(M[0-9]{1,7})(?::(\d{1,5})(?:-(\d{1,5}))?)?$/.exec(content);
  if (!mat) return null;
  const id = normalizeCitationId('material', mat[1]);
  if (!id) return null;
  const from = mat[2] ? Number(mat[2]) : 0;
  const to = mat[3] ? Number(mat[3]) : from;
  return { type: 'material', id, from, to, raw };
}

function parseArtifactShorthand(content, raw) {
  // [art_xxxxxxxxxxxxxxxx] 或 [art_...:12-18]。
  const art = /^(art_[a-f0-9]{16})(?::(\d{1,5})(?:-(\d{1,5}))?)?$/.exec(content);
  if (!art) return null;
  const id = normalizeCitationId('artifact', art[1]);
  if (!id) return null;
  const from = art[2] ? Number(art[2]) : 0;
  const to = art[3] ? Number(art[3]) : from;
  return { type: 'artifact', id, from, to, raw };
}

function parseKnownToken(content, raw, known) {
  // 调用方传入的已知长 id（如 [task-001]）只在明确登记过时才当引用，
  // 避免把普通方括号文本误判成来源。
  for (const [type, ids] of [
    ['task', known.taskIds],
    ['artifact', known.artifactIds],
    ['external', known.externalIds],
  ]) {
    if (!ids.has(content)) continue;
    const id = normalizeCitationId(type, content);
    if (id) return { type, id, from: 0, to: 0, raw };
  }
  return null;
}

/**
 * 解析单个方括号 token。只接受可识别且有界的写法；普通 `[结论]` 不会被当作引用。
 */
function parseCitationToken(content, known) {
  if (!content || content.length > CITATION_LIMITS.rawChars) return null;
  if (CONTROL_CHARS.test(content)) return null;
  const raw = `[${content}]`;
  const explicit = parseExplicitToken(content, raw);
  if (explicit) return explicit;
  const material = parseMaterialShorthand(content, raw);
  if (material) return material;
  if (/^[tT][0-9]{1,39}$/.test(content)) {
    const id = normalizeCitationId('task', content);
    if (id) return { type: 'task', id, from: 0, to: 0, raw };
  }
  const artifact = parseArtifactShorthand(content, raw);
  if (artifact) return artifact;
  return parseKnownToken(content, raw, known);
}

function knownSet(value) {
  return new Set(
    (Array.isArray(value) ? value : value && typeof value[Symbol.iterator] === 'function' ? [...value] : [])
      .filter((item) => typeof item === 'string' && item)
      .slice(0, 128),
  );
}

/**
 * 从一段文本里抽出引用，按「类型 + 编号 + 行范围」去重并保序。
 *
 * @param {string} text
 * @param {{taskIds?: string[], artifactIds?: string[], externalIds?: string[], sources?: object[]}} [options]
 */
export function parseCitations(text, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const known = {
    taskIds: knownSet(opts.taskIds),
    artifactIds: knownSet(opts.artifactIds),
    externalIds: knownSet(opts.externalIds),
  };
  for (const source of Array.isArray(opts.sources) ? opts.sources.slice(0, 64) : []) {
    if (!source || typeof source.id !== 'string') continue;
    const type = normalizeCitationType(source.type, 'task');
    if (type === 'task') known.taskIds.add(source.id);
    else if (type === 'artifact') known.artifactIds.add(source.id);
    else if (type === 'external') known.externalIds.add(source.id);
  }
  const out = [];
  const seen = new Set();
  const source = String(text || '').slice(0, 1_000_000);
  for (const match of source.matchAll(/\[([^[\]\r\n]{1,240})\]/g)) {
    const parsed = parseCitationToken(match[1], known);
    if (!parsed) continue;
    const key = `${parsed.type}:${parsed.id}:${parsed.from}-${parsed.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= CITATION_LIMITS.maxRefs) break;
  }
  return out;
}

function indexMap(list, keyOf) {
  const map = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    const key = keyOf(item);
    if (key) map.set(key, item);
  }
  return map;
}

function displayPathKey(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/').replace(/^\.\//, '') : '';
}

function checkFor(checks, ...keys) {
  if (!checks) return null;
  for (const key of keys) {
    if (!key) continue;
    if (typeof checks.get === 'function') {
      const hit = checks.get(key);
      if (hit) return hit;
    }
    if (Object.hasOwn(checks, key)) return checks[key];
  }
  return null;
}

function resolveMaterialRef(ref, ctx, base) {
  const material = ctx.materials.get(ref.id);
  if (!material) {
    return { ...base, valid: false, status: 'invalid', reason: '没有这个材料编号', excerpt: '' };
  }
  if (!material.text) {
    return {
      ...base,
      valid: false,
      status: 'invalid',
      reason:
        typeof material.reason === 'string' && material.reason
          ? safeText(material.reason, CITATION_LIMITS.reasonChars)
          : '这份材料没有正文，无法定位引用',
      excerpt: '',
    };
  }
  const lines = String(material.text).split('\n');
  const total = lines.length;
  const fromInput = Number(ref.from) > 0 ? Number(ref.from) : 0;
  let from = fromInput > 0 ? fromInput : 1;
  // 只写 `[M1]` 时摘开头几行即可：它表达的是「来自这份材料」，不是精确行。
  let to = Number(ref.to) > 0 ? Number(ref.to) : fromInput > 0 ? fromInput : Math.min(total, 5);
  if (from > total || to < from) {
    return {
      ...base,
      valid: false,
      status: 'invalid',
      // 正文被截断时不能说「这份材料共 N 行」——N 只是我们读过的那部分，
      // Agent 从纯文本副本读到全文后引用第 200 行，会被这句误判成造假。
      reason: material.truncated
        ? `行号超出可校验范围（正文有截断，当前只校验到 ${total} 行）`
        : `行号超出范围（这份材料共 ${total} 行）`,
      excerpt: '',
    };
  }
  to = Math.min(to, total);
  return {
    ...base,
    from,
    to,
    valid: true,
    status: 'valid',
    reason: '',
    excerpt: safeText(lines.slice(from - 1, to).join('\n'), ctx.excerptChars),
  };
}

function invalidCitation(base, reason, status = 'invalid') {
  return { ...base, valid: false, status, reason, excerpt: '' };
}

function taskStateProblem(task, id) {
  if (task.skipped === true) return `任务「${id}」已跳过，没有可用产出`;
  if (task.needsHuman === true) return `任务「${id}」需要人工确认，产出未通过复核`;
  const status = typeof task.status === 'string' ? safeText(task.status, 20) : '';
  return status && status !== 'COMPLETED' ? `任务「${id}」尚未完成（${status}）` : '';
}

function taskSourceProblem(source, id) {
  if (source.valid === false || source.status === 'stale') {
    const stale = source.status === 'stale';
    return {
      status: stale ? 'stale' : 'invalid',
      reason:
        typeof source.reason === 'string' && source.reason
          ? safeText(source.reason, CITATION_LIMITS.reasonChars)
          : stale
            ? '任务来源已经过期'
            : '这个任务来源已失效',
    };
  }
  const status = typeof source.status === 'string' ? source.status : '';
  if (status && status !== 'COMPLETED') {
    return {
      status: 'invalid',
      reason: `任务「${id}」尚未完成（${safeText(status, 20)}）`,
    };
  }
  return null;
}

function resolveTaskRef(ref, ctx, base) {
  const task = ctx.tasks.get(ref.id) || ctx.tasksById.get(ref.id) || null;
  const source = ctx.sourcesById.get(ref.id) || null;
  if (!task && !source) return invalidCitation(base, '没有这个任务来源');
  const sourceProblem = source ? taskSourceProblem(source, ref.id) : null;
  if (sourceProblem) return invalidCitation(base, sourceProblem.reason, sourceProblem.status);
  const problem = task ? taskStateProblem(task, ref.id) : '';
  if (problem) return invalidCitation(base, problem);
  const ownerRunId =
    base.runId || validRunId(source?.runId) || validRunId(task?.provenance?.runId) || ctx.runId;
  const ownerProjectId =
    base.projectId ||
    validProjectId(source?.projectId) ||
    validProjectId(task?.provenance?.projectId) ||
    ctx.projectId;
  return {
    ...base,
    runId: ownerRunId,
    projectId: ownerProjectId,
    valid: true,
    status: 'valid',
    reason: '',
    excerpt: '',
  };
}

function lookupArtifact(ref, ctx) {
  const normalized = normalizeCitationId('artifact', ref.id);
  if (!normalized) return ctx.artifactsById.get(ref.id) || null;
  const direct = ctx.artifactsById.get(normalized);
  if (direct) return direct;
  const byPath = ctx.artifactsByPath.get(displayPathKey(normalized));
  if (byPath) return byPath;
  // 允许引用产物文件名（在本次运行来源路径中的唯一 basename 匹配），
  // 但只匹配已登记的产物，不会去读任意路径。
  const byBase = ctx.artifactsByBase.get(displayPathKey(normalized)) || [];
  return byBase.length === 1 ? byBase[0] : null;
}

function validRunId(value) {
  return typeof value === 'string' && RUN_ID_RE.test(value) ? value : '';
}

function validProjectId(value) {
  return typeof value === 'string' && PROJECT_ID_RE.test(value) ? value : '';
}

function applySourceCheck(resolved, check, fallbackReason = '引用校验未通过') {
  if (!check) return resolved;
  const checkedBase = {
    ...resolved,
    sha256: safeSha(check.sha256) || resolved.sha256,
    textSha256: safeSha(check.textSha256) || resolved.textSha256,
    observedTextSha256: safeSha(check.observedTextSha256) || resolved.observedTextSha256,
    runId: validRunId(check.runId) || resolved.runId,
    projectId: validProjectId(check.projectId) || resolved.projectId,
    path:
      typeof check.path === 'string' && check.path
        ? safeCitationPath(check.path) || resolved.path
        : resolved.path,
  };
  const observedSha256 = safeSha(check.observedSha256) || undefined;
  if (check.valid === false) {
    const status =
      check.status === 'stale' ? 'stale' : check.status === 'unverified' ? 'unverified' : 'invalid';
    return {
      ...checkedBase,
      // 失败的文件类引用不再保留可能来自宿主环境的原始路径；相对路径也不冒充证据。
      ...(resolved.type === 'artifact' ? { path: '' } : {}),
      observedSha256,
      valid: false,
      status,
      reason:
        typeof check.reason === 'string' && check.reason
          ? safeText(check.reason, CITATION_LIMITS.reasonChars)
          : status === 'stale'
            ? '来源已经过期'
            : status === 'unverified'
              ? '来源无法完成校验'
              : fallbackReason,
      excerpt: '',
    };
  }
  const ok = resolved.valid === true;
  return {
    ...checkedBase,
    observedSha256,
    valid: ok,
    status: ok ? 'valid' : resolved.status || 'invalid',
  };
}

function resolveArtifactRef(ref, ctx, base) {
  const artifact = lookupArtifact(ref, ctx);
  if (!artifact) {
    return ctx.artifactTruncated
      ? {
          ...base,
          valid: false,
          status: 'unverified',
          reason: '产物来源列表已被截断，无法确认这个产物引用',
          excerpt: '',
        }
      : { ...base, valid: false, status: 'invalid', reason: '没有这个产物来源', excerpt: '' };
  }
  const check = checkFor(
    ctx.sourceChecks,
    `artifact:${ref.id}`,
    `artifact:${artifact.artifactId || ''}`,
    `artifact:${artifact.path || ''}`,
  );
  const path = artifact.path || '';
  const outBase = {
    ...base,
    id: ref.id,
    path: safeCitationPath(path) || base.path,
    runId: base.runId || validRunId(artifact.runId) || ctx.runId,
    projectId: base.projectId || validProjectId(artifact.projectId) || ctx.projectId,
    sha256: base.sha256 || safeSha(artifact.sha256),
    valid: true,
    status: 'valid',
    reason: '',
    excerpt: '',
  };
  return applySourceCheck(outBase, check, '这个产物来源已失效');
}

function resolveExternalRef(ref, ctx, base) {
  const source = ctx.externalById.get(ref.id);
  if (!source) {
    return { ...base, valid: false, status: 'invalid', reason: '没有登记这个外部来源', excerpt: '' };
  }
  const rawUrl =
    typeof source.url === 'string' ? source.url : typeof source.path === 'string' ? source.path : '';
  const url = rawUrl ? safeExternalUrl(rawUrl) : '';
  const invalidUrlReason = rawUrl
    ? !url
      ? '外部来源链接协议不受支持或内容不合法（仅允许 http/https）'
      : ''
    : '';
  const title = safeText(
    typeof source.title === 'string' ? source.title : typeof source.name === 'string' ? source.name : '',
    120,
  );
  const out = {
    ...base,
    path: safeText(url, CITATION_LIMITS.pathChars),
    runId: base.runId || validRunId(source.runId) || ctx.runId,
    projectId: base.projectId || validProjectId(source.projectId) || ctx.projectId,
    excerpt: title.slice(0, ctx.excerptChars),
  };
  if (invalidUrlReason) {
    return { ...out, valid: false, status: 'invalid', reason: invalidUrlReason };
  }
  // 当前没有外部资料的抓取/复核闭环：登记了元数据也不伪装成已验证。
  // external 引用只做协议/长度白名单检查，状态保持 unverified（fail-closed）。
  // 只允许 http/https（由 safeExternalUrl 强制执行），拒绝 file/javascript/data。
  return {
    ...out,
    valid: false,
    status: 'unverified',
    reason: '外部来源尚无可验证闭环（仅登记元数据，内容未验证）',
  };
}

function indexArtifacts(opts) {
  const list = [
    ...(Array.isArray(opts.artifacts) ? opts.artifacts : []),
    ...(Array.isArray(opts.artifactSources) ? opts.artifactSources : []),
  ];
  const artifactsById = new Map();
  const artifactsByPath = new Map();
  const artifactsByBase = new Map();
  for (const artifact of list) {
    if (!artifact || typeof artifact !== 'object') continue;
    const artifactId = typeof artifact.artifactId === 'string' ? artifact.artifactId : '';
    const filePath = typeof artifact.path === 'string' ? artifact.path : '';
    if (artifactId) artifactsById.set(artifactId, artifact);
    if (!filePath) continue;
    const key = displayPathKey(filePath);
    if (!artifactsByPath.has(key)) artifactsByPath.set(key, artifact);
    const base = key.split('/').pop();
    if (!base) continue;
    const bucket = artifactsByBase.get(base) || [];
    bucket.push(artifact);
    artifactsByBase.set(base, bucket);
  }
  return { artifactsById, artifactsByPath, artifactsByBase };
}

function buildResolveContext(opts, materials) {
  const excerptChars = Number.isFinite(Number(opts.excerptChars))
    ? Math.max(0, Math.min(Number(opts.excerptChars), 4000))
    : CITATION_LIMITS.excerptChars;
  const materialList = Array.isArray(materials) ? materials.filter(Boolean) : [];
  const materialMap = indexMap(materialList, (item) => normalizeCitationId('material', item.id) || item.id);
  const taskList = Array.isArray(opts.tasks)
    ? opts.tasks
    : Array.isArray(opts.graph?.tasks)
      ? opts.graph.tasks
      : [];
  const tasksById = indexMap(taskList, (item) => item.id);
  const tasksMap = new Map(tasksById);
  const sourcesById = new Map();
  const externalById = new Map();
  const addSource = (source, fallbackType) => {
    if (!source || typeof source !== 'object') return;
    const type = normalizeCitationType(source.type, fallbackType);
    const id = normalizeCitationId(type, source.id);
    if (!id) return;
    if (type === 'task') {
      sourcesById.set(id, source);
      if (!tasksMap.has(id)) tasksMap.set(id, source);
    } else if (type === 'external') {
      externalById.set(id, source);
    }
  };
  for (const source of Array.isArray(opts.sources) ? opts.sources : []) addSource(source, 'task');
  for (const source of Array.isArray(opts.externalSources) ? opts.externalSources : []) {
    addSource(source, 'external');
  }
  for (const source of Array.isArray(opts.external) ? opts.external : []) addSource(source, 'external');
  return {
    excerptChars,
    materials: materialMap,
    tasks: tasksMap,
    tasksById,
    sourcesById,
    externalById,
    ...indexArtifacts(opts),
    sourceChecks: opts.sourceChecks || null,
    artifactTruncated: opts.artifactTruncated === true,
    runId: typeof opts.runId === 'string' ? opts.runId : typeof opts.run?.id === 'string' ? opts.run.id : '',
    projectId:
      typeof opts.projectId === 'string'
        ? opts.projectId
        : typeof opts.run?.projectId === 'string'
          ? opts.run.projectId
          : '',
  };
}

function inferCitationType(item) {
  if (typeof item.type === 'string') return normalizeCitationType(item.type);
  const id = String(item.id || '');
  return id.startsWith('art_') ? 'artifact' : 'material';
}

function citationBaseOf(item, type) {
  const id = normalizeCitationId(type, item.id);
  const from = safeInt(item.from);
  const to = safeInt(item.to) || (from > 0 && !safeInt(item.to) ? from : 0);
  return {
    type,
    id: id || (typeof item.id === 'string' ? item.id.slice(0, CITATION_LIMITS.maxIdChars[type] || 40) : ''),
    raw: safeText(typeof item.raw === 'string' ? item.raw : '', CITATION_LIMITS.rawChars),
    from,
    to,
    path: safeCitationPath(item.path),
    runId: validRunId(item.runId),
    projectId: validProjectId(item.projectId),
    sha256: safeSha(item.sha256),
    textSha256: safeSha(item.textSha256),
  };
}

function fillMaterialDetails(resolved, base, ctx) {
  resolved.runId = resolved.runId || ctx.runId;
  resolved.projectId = resolved.projectId || ctx.projectId;
  const material = ctx.materials.get(base.id);
  if (material?.sha256 && !resolved.sha256) resolved.sha256 = safeSha(material.sha256);
  if (material?.textSha256 && !resolved.textSha256) {
    resolved.textSha256 = safeSha(material.textSha256);
  }
  if (!resolved.path && resolved.valid) {
    const filePath =
      typeof material?.path === 'string' && material.path
        ? material.path
        : typeof material?.textPath === 'string'
          ? material.textPath
          : '';
    resolved.path = safeCitationPath(filePath);
  }
  return resolved;
}

function resolveTypedCitation(item, type, base, ctx) {
  const ref = { ...item, id: base.id };
  if (type === 'material') {
    return fillMaterialDetails(
      resolveMaterialRef({ ...ref, from: base.from, to: base.to }, ctx, base),
      base,
      ctx,
    );
  }
  if (type === 'task') return resolveTaskRef(ref, ctx, base);
  if (type === 'artifact') return resolveArtifactRef(ref, ctx, base);
  return resolveExternalRef(ref, ctx, base);
}

function resolveOneCitation(ref, ctx) {
  const item = ref && typeof ref === 'object' ? ref : {};
  const type = inferCitationType(item);
  const base = citationBaseOf(item, type);
  if (!base.id) {
    return { ...base, valid: false, status: 'invalid', reason: '引用编号不合法', excerpt: '' };
  }
  const check = checkFor(ctx.sourceChecks, `${type}:${base.id}`, base.id);
  return applySourceCheck(resolveTypedCitation(item, type, base, ctx), check);
}

export function resolveCitations(refs, materials, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ctx = buildResolveContext(opts, materials);
  return (Array.isArray(refs) ? refs : [])
    .slice(0, CITATION_LIMITS.maxRefs)
    .map((ref) => resolveOneCitation(ref, ctx));
}

/**
 * 单条引用落库/公开形状：字段固定、id 按类型限长、所有自由文本脱敏并限长。
 * 旧记录缺 type / raw / status / runId 等字段时按 material 与派生状态补齐。
 */
export function citationForRecord(item, { excerptChars = CITATION_LIMITS.excerptChars } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const type = normalizeCitationType(item.type);
  const id = normalizeCitationId(type, typeof item.id === 'string' ? item.id : '');
  if (!id) return null;
  const from = safeInt(item.from);
  const to = safeInt(item.to) || (from > 0 && !safeInt(item.to) ? from : 0);
  const valid = item.valid === true;
  const requestedStatus = typeof item.status === 'string' ? item.status : '';
  const status = valid
    ? 'valid'
    : requestedStatus === 'stale'
      ? 'stale'
      : requestedStatus === 'unverified'
        ? 'unverified'
        : 'invalid';
  const out = {
    type,
    id,
    raw: safeText(typeof item.raw === 'string' ? item.raw : '', CITATION_LIMITS.rawChars),
    from,
    to,
    valid,
    status,
    reason: safeText(item.reason, CITATION_LIMITS.reasonChars),
    excerpt:
      typeof item.excerpt === 'string'
        ? redactBoundedText(item.excerpt, Math.min(excerptChars, CITATION_LIMITS.excerptChars))
        : '',
    path: safeCitationPath(typeof item.path === 'string' ? item.path : ''),
    runId: typeof item.runId === 'string' && RUN_ID_RE.test(item.runId) ? item.runId : '',
    projectId: typeof item.projectId === 'string' && PROJECT_ID_RE.test(item.projectId) ? item.projectId : '',
    sha256: safeSha(item.sha256),
    textSha256: safeSha(item.textSha256),
  };
  const observed = safeSha(item.observedSha256);
  if (observed) out.observedSha256 = observed;
  const observedText = safeSha(item.observedTextSha256);
  if (observedText) out.observedTextSha256 = observedText;
  return out;
}

/** 引用列表落库/公开形状：条数有界；无效引用保留并附原因。 */
export function sanitizeCitationList(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .slice(0, CITATION_LIMITS.maxRefs)
    .map((item) => citationForRecord(item))
    .filter(Boolean);
  return list.length ? list : null;
}

/** 落库形状（旧导出名兼容）：字段固定、条数有界；无效引用保留，附原因。 */
export function citationsForRecord(resolved) {
  const list = (Array.isArray(resolved) ? resolved : [])
    .slice(0, CITATION_LIMITS.maxRefs)
    .map((item) => citationForRecord(item))
    .filter(Boolean);
  return list;
}

/** 把已落库引用转回可重新解析/校验的 refs（续跑/恢复时使用）。 */
export function citationRefsFromRecords(records) {
  const out = [];
  for (const raw of Array.isArray(records) ? records : []) {
    if (!raw || typeof raw !== 'object') continue;
    const type = normalizeCitationType(raw.type);
    let id = normalizeCitationId(type, typeof raw.id === 'string' ? raw.id : '');
    let from = safeInt(raw.from);
    let to = safeInt(raw.to);
    let parsedRaw = typeof raw.raw === 'string' ? raw.raw.slice(0, CITATION_LIMITS.rawChars) : '';
    if (!id && parsedRaw) {
      const [parsed] = parseCitations(parsedRaw);
      if (parsed) {
        id = parsed.id;
        from = from || parsed.from;
        to = to || parsed.to;
      }
    }
    if (!id) continue;
    out.push({
      type,
      id,
      from,
      to,
      raw: parsedRaw || `[${id}${from ? `:${from}${to && to !== from ? `-${to}` : ''}` : ''}]`,
      path: typeof raw.path === 'string' ? raw.path : '',
      sha256: safeSha(raw.sha256),
      textSha256: safeSha(raw.textSha256),
      runId: typeof raw.runId === 'string' ? raw.runId : '',
      projectId: typeof raw.projectId === 'string' ? raw.projectId : '',
    });
    if (out.length >= CITATION_LIMITS.maxRefs) break;
  }
  return out;
}
