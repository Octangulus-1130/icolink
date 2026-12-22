/**
 * 引用校验中的「来源解析 + 文件指纹核对」（B-01/B-02）。
 *
 * 纯解析与行号校验仍在 `citations.js`；本模块只负责把一次运行/历史记录里的
 * 来源收集起来，并在既有安全边界内核对文件类来源：
 *
 * - 材料沿用 `materials.js` 的 `resolveMaterialFile` / `readMaterialText`：
 *   realpath 必须在本次运行工作目录内、拒绝链接逃逸、按上限读取；
 * - 产物沿用 `artifacts/validation.js` 的 `assertArtifactFile` 与 `metadata.js`
 *   的 `sha256File`（O_NOFOLLOW + 大小上限），只对**被引用**的文件算哈希，
 *   不重扫整棵产物树；产物索引已记录的 sha256 优先复用；
 * - 截断材料仍按需读全文校验行号（旧行为保留）；
 * - 缺少工作目录/来源被移动/删除/哈希不一致时安全降级为 invalid/stale + 原因，
 *   并把原始引用文本保留在结果里；
 * - 哈希只证明文件版本是否一致，不代表内容本身正确，原因文案不夸大。
 */

import path from 'node:path';
import fs from 'node:fs';

import {
  CITATION_LIMITS,
  citationRefsFromRecords,
  citationsForRecord,
  normalizeCitationId,
  normalizeCitationType,
  parseCitations,
  resolveCitations,
} from './citations.js';
import { readMaterialText, resolveMaterialFile } from './materials.js';
import { assertArtifactFile } from './artifacts/validation.js';
import { artifactIdOf, sha256File } from './artifacts/metadata.js';
import { buildArtifactIndex } from './storage/records.js';

const SHA256_RE = /^[a-f0-9]{64}$/;
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;

function safeSha(value) {
  return typeof value === 'string' && SHA256_RE.test(value.toLowerCase()) ? value.toLowerCase() : '';
}

function realDir(dir) {
  if (typeof dir !== 'string' || !dir) return '';
  try {
    const real = fs.realpathSync.native(dir);
    const info = fs.statSync(real);
    return info.isDirectory() ? real : '';
  } catch {
    return '';
  }
}

function displayPath(cwd, full, fallback = '') {
  const rel = typeof fallback === 'string' ? fallback.replace(/\\/g, '/') : '';
  if (!cwd || !full) return rel.slice(0, CITATION_LIMITS.pathChars);
  try {
    const relative = path.relative(cwd, full);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join('/').slice(0, CITATION_LIMITS.pathChars);
    }
  } catch {
    /* 退回原值或 basename */
  }
  if (rel && !path.isAbsolute(rel)) return rel.slice(0, CITATION_LIMITS.pathChars);
  return path.basename(full).slice(0, CITATION_LIMITS.pathChars);
}

function artifactPathKey(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/').replace(/^\.\//, '') : '';
}

function mergeArtifactFields(existing, entry, artifactId) {
  if (!existing) {
    return {
      ...entry,
      artifactId,
      path: entry.path || '',
      sha256: safeSha(entry.sha256),
    };
  }
  return {
    ...existing,
    ...entry,
    sha256: safeSha(entry.sha256) || safeSha(existing.sha256),
    absPath: entry.absPath || existing.absPath || '',
    path: entry.path || existing.path || '',
    artifactId: artifactId || existing.artifactId || '',
    runId: entry.runId || existing.runId || '',
    projectId: entry.projectId || existing.projectId || '',
  };
}

function sameArtifact(item, merged) {
  return (
    item === merged ||
    (Boolean(merged.artifactId) && item.artifactId === merged.artifactId) ||
    (Boolean(merged.path) && item.path === merged.path)
  );
}

function mergeArtifact(target, mapById, mapByPath, entry) {
  if (!entry || typeof entry !== 'object') return;
  const artifactId =
    typeof entry.artifactId === 'string' && /^art_[a-f0-9]{16}$/.test(entry.artifactId)
      ? entry.artifactId
      : '';
  const pathKey = artifactPathKey(entry.path);
  if (!artifactId && !pathKey) return;
  const existing = (artifactId && mapById.get(artifactId)) || (pathKey && mapByPath.get(pathKey)) || null;
  const merged = mergeArtifactFields(existing, entry, artifactId);
  const at = target.findIndex((item) => sameArtifact(item, merged));
  if (at >= 0) target[at] = merged;
  else target.push(merged);
  if (merged.artifactId) mapById.set(merged.artifactId, merged);
  const mergedKey = artifactPathKey(merged.path);
  if (mergedKey) mapByPath.set(mergedKey, merged);
}

function derivedArtifactOf(run, cwd, file, extra = {}) {
  const key = typeof file === 'string' ? file : '';
  if (!key) return null;
  const abs = path.isAbsolute(key) || !cwd ? key : path.resolve(cwd, key);
  let artifactId = '';
  try {
    if (path.isAbsolute(abs)) {
      artifactId = artifactIdOf(fs.existsSync(abs) ? fs.realpathSync.native(abs) : abs);
    }
  } catch {
    artifactId = '';
  }
  return {
    artifactId,
    path: displayPath(cwd, abs, key),
    absPath: path.isAbsolute(abs) ? abs : '',
    runId: RUN_ID_RE.test(String(run.id || '')) ? run.id : '',
    projectId: PROJECT_ID_RE.test(String(run.projectId || '')) ? run.projectId : '',
    taskId: extra.taskId || '',
    sourceHarness: extra.harnessId || '',
    shared: extra.shared === true,
    sha256: safeSha(extra.sha256),
    fromRunIndex: true,
  };
}

function pushSourceArtifacts(push, sources) {
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object' || !Array.isArray(source.artifacts)) continue;
    for (const file of source.artifacts) {
      if (typeof file === 'string' && file) {
        push(file, { taskId: source.id || '', harnessId: source.harnessId || '' });
      }
    }
  }
}

function pushProvenanceArtifacts(push, tasks) {
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const provenance = task && typeof task === 'object' ? task.provenance : null;
    const artifacts = Array.isArray(provenance?.artifacts) ? provenance.artifacts : [];
    for (const item of artifacts) {
      if (!item || typeof item.path !== 'string' || !item.path) continue;
      push(item.path, {
        taskId: String(task.id || ''),
        harnessId: provenance.harnessId || String(task.assignedHarness || ''),
        sha256: item.sha256,
      });
    }
  }
}

function derivedArtifacts(run, cwd) {
  if (!run || typeof run !== 'object') return [];
  const out = [];
  const seen = new Set();
  const push = (file, extra = {}) => {
    const entry = derivedArtifactOf(run, cwd, file, extra);
    if (!entry) return;
    const idKey = entry.artifactId || file;
    if (seen.has(idKey)) return;
    seen.add(idKey);
    out.push(entry);
  };
  for (const item of buildArtifactIndex(run)) {
    push(item.path, {
      taskId: item.taskId || '',
      harnessId: item.harnessId || '',
      shared: item.shared === true,
    });
  }
  // 旧运行/截断图可能只有 run.sources 里的产物路径，也补进可校验清单。
  pushSourceArtifacts(push, run.sources);
  // 展示列表会截到 6 个，但任务 provenance 保留最多 16 个并记录总数；
  // 校验时把 provenance 里的产物也纳入，避免第 7 个起被误判成「不存在」。
  pushProvenanceArtifacts(push, run.graph?.tasks);
  return out;
}

function artifactSourcesTruncated(run, tasks, sources) {
  if (Number(run?.graph?.truncated) > 0) return true;
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || typeof task !== 'object') continue;
    const prov = task.provenance;
    const provCount = Array.isArray(prov?.artifacts) ? prov.artifacts.length : 0;
    if (prov?.artifactsTruncated === true || Number(prov?.artifactCount) > provCount) return true;
    const taskCount = Array.isArray(task.artifacts) ? task.artifacts.length : 0;
    if (task.artifactsTruncated === true || Number(task.artifactCount) > taskCount) return true;
  }
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object') continue;
    const count = Array.isArray(source.artifacts) ? source.artifacts.length : 0;
    if (source.artifactsTruncated === true || Number(source.artifactCount) > count) return true;
  }
  return false;
}

async function collectArtifacts({ run, cwd, artifactsManager, provided = [], extra = [] }) {
  const out = [];
  const byId = new Map();
  const byPath = new Map();
  for (const item of derivedArtifacts(run, cwd)) mergeArtifact(out, byId, byPath, item);
  for (const item of Array.isArray(extra) ? extra : []) {
    mergeArtifact(out, byId, byPath, {
      ...item,
      path: displayPath(cwd, item.absPath || item.path, item.path),
    });
  }
  let managerRecords = [];
  if (artifactsManager && typeof artifactsManager.list === 'function' && run?.id) {
    try {
      managerRecords = artifactsManager.list({ runId: run.id }) || [];
    } catch {
      managerRecords = [];
    }
  }
  const mergeManager = (records) => {
    for (const record of Array.isArray(records) ? records : []) {
      if (!record || typeof record !== 'object') continue;
      const abs = typeof record.path === 'string' ? record.path : '';
      mergeArtifact(out, byId, byPath, {
        artifactId: record.artifactId,
        path: displayPath(cwd, abs, record.name || abs),
        absPath: abs,
        sha256: record.sha256,
        runId: record.runId || '',
        projectId: record.projectId || '',
        taskId: record.taskId || '',
        sourceHarness: record.sourceHarness || record.harnessId || '',
        shared: record.shared === true,
        versions: Array.isArray(record.versions) ? record.versions.slice(-5) : [],
      });
    }
  };
  mergeManager(managerRecords);
  for (const item of Array.isArray(provided) ? provided : []) {
    if (!item || typeof item !== 'object') continue;
    const abs =
      typeof item.absPath === 'string'
        ? item.absPath
        : typeof item.path === 'string' && path.isAbsolute(item.path)
          ? item.path
          : '';
    mergeArtifact(out, byId, byPath, {
      ...item,
      path: displayPath(cwd, abs, item.path),
      absPath: abs || item.absPath || '',
      sha256: item.sha256,
    });
  }
  return { list: out, byId, byPath, managerReady: Boolean(artifactsManager) };
}

function collectExternal({ run, sources, explicit = [] }) {
  const out = [];
  const seen = new Set();
  const add = (item, fallbackType = 'external') => {
    if (!item || typeof item !== 'object') return;
    const type = normalizeCitationType(item.type, fallbackType);
    if (type !== 'external') return;
    const id = normalizeCitationId('external', typeof item.id === 'string' ? item.id : '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      type: 'external',
      title: typeof item.title === 'string' ? item.title : typeof item.name === 'string' ? item.name : '',
      url: typeof item.url === 'string' ? item.url : typeof item.path === 'string' ? item.path : '',
      runId: RUN_ID_RE.test(String(item.runId || run?.id || '')) ? item.runId || run.id : '',
      projectId: PROJECT_ID_RE.test(String(item.projectId || run?.projectId || ''))
        ? item.projectId || run.projectId
        : '',
    });
  };
  for (const item of Array.isArray(run?.sources) ? run.sources : []) add(item, 'task');
  for (const item of Array.isArray(run?.externalSources) ? run.externalSources : []) add(item, 'external');
  for (const item of Array.isArray(sources) ? sources : []) add(item, 'task');
  for (const item of Array.isArray(explicit) ? explicit : []) add(item, 'external');
  return out;
}

function materialListOf({ run, materials }) {
  const list =
    Array.isArray(materials) && materials.length
      ? materials
      : Array.isArray(run?.materials)
        ? run.materials
        : [];
  return list.filter((item) => item && typeof item === 'object' && item.id);
}

/**
 * 按引用按需展开被截断或只有摘要的材料正文（旧行为保留）。
 * 只读已登记材料路径，边界由 `readMaterialText`/`resolveMaterialFile` 负责。
 */
function expandCitedMaterials(list, refs, cwd) {
  const cited = new Set(refs.filter((ref) => ref.type === 'material').map((ref) => ref.id));
  if (!cited.size) return list.map((item) => ({ ...item }));
  return list.map((item) => {
    if (!cited.has(item.id)) return { ...item };
    const readable = item.textPath || (item.status === 'text' ? item.path : '');
    if (!readable || !cwd) return { ...item };
    // 摘要版没有正文，或正文在注入时被截断：按需读全文校验行号。
    if (item.text && !item.truncated) return { ...item };
    const read = readMaterialText(item, { cwd, maxChars: CITATION_LIMITS.fullTextChars });
    if (read.text) return { ...item, text: read.text, truncated: read.truncated };
    return { ...item };
  });
}

function clampHashLimit(value, fallback, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

function clampTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return CITATION_LIMITS.checkTimeoutMs;
  return Math.max(1, Math.min(Math.floor(parsed), 60_000));
}

function hashBudgetOf({ maxHashBytes, maxTotalHashBytes, hashFile }) {
  const perFile = clampHashLimit(maxHashBytes, CITATION_LIMITS.maxHashBytes, CITATION_LIMITS.maxHashBytes);
  const total = clampHashLimit(
    maxTotalHashBytes,
    CITATION_LIMITS.maxTotalHashBytes,
    CITATION_LIMITS.maxTotalHashBytes,
  );
  let remaining = total;
  const runner = typeof hashFile === 'function' ? hashFile : sha256File;
  return {
    async hash(real, size) {
      if (!real || !Number.isFinite(size) || size < 0) {
        return { ok: false, status: 'unverified', reason: '文件大小不可用，无法完成指纹校验' };
      }
      if (size === 0) {
        return { ok: false, status: 'unverified', reason: '文件为空，无法完成指纹校验' };
      }
      if (size > perFile) {
        return {
          ok: false,
          status: 'unverified',
          reason: '文件超过指纹校验上限（16 MB），无法确认版本一致',
        };
      }
      if (size > remaining) {
        return {
          ok: false,
          status: 'unverified',
          reason: '本次引用校验的哈希预算不足，无法完成指纹校验',
        };
      }
      remaining -= size;
      let sha = '';
      try {
        sha = await runner(real, { maxBytes: perFile });
      } catch {
        sha = '';
      }
      if (typeof sha !== 'string' || !SHA256_RE.test(sha.toLowerCase())) {
        return { ok: false, status: 'unverified', reason: '文件指纹读取失败，无法完成校验' };
      }
      return { ok: true, sha256: sha.toLowerCase() };
    },
  };
}

function staleReason(kind) {
  return `${kind}指纹已变化（sha256 不一致；哈希只能证明文件版本一致，不代表内容正确）`;
}

function invalidFinding(reason, status = 'invalid', extra = {}) {
  return { valid: false, status, reason, ...extra };
}

function resolveFailureReason(code, label) {
  if (code === 'outside' || code === 'artifact_forbidden' || code === 'artifact_path_invalid') {
    return `${label}不在本次运行工作目录内或路径不安全，拒绝读取`;
  }
  if (code === 'no_cwd') return '工作目录不可用，无法完成来源校验';
  if (code === 'artifact_symlink') return `${label}是符号链接，拒绝读取`;
  if (code === 'not_file' || code === 'artifact_not_file') return `${label}不是普通文件`;
  if (code === 'missing' || code === 'artifact_missing') return `${label}已移动或删除`;
  return `${label}无法校验`;
}

async function verifyFingerprint({
  real,
  size,
  expected,
  ctx,
  kind,
  field = 'sha256',
  observed = 'observedSha256',
}) {
  const hashed = await ctx.budget.hash(real, size);
  if (!hashed.ok) {
    return invalidFinding(
      hashed.reason,
      hashed.status || 'unverified',
      expected ? { [field]: expected } : {},
    );
  }
  if (expected && expected !== hashed.sha256) {
    return invalidFinding(staleReason(kind), 'stale', {
      [field]: expected,
      [observed]: hashed.sha256,
    });
  }
  return { valid: true, [field]: expected || hashed.sha256 };
}

async function checkMaterialOriginal(item, ref, ctx) {
  if (!ctx.cwd) return invalidFinding('工作目录不可用，无法校验材料来源', 'unverified');
  const declared =
    typeof item.path === 'string' && item.path
      ? item.path
      : item.status === 'text' && typeof item.textPath === 'string'
        ? item.textPath
        : '';
  if (!declared) return invalidFinding('材料缺少可校验的文件路径', 'unverified');
  const resolved = resolveMaterialFile({ ...item, path: declared }, { cwd: ctx.cwd });
  if (!resolved.ok) return invalidFinding(resolveFailureReason(resolved.code, '材料文件'));
  const expected = safeSha(ref.sha256) || safeSha(item.sha256);
  const finding = await verifyFingerprint({
    real: resolved.real,
    size: resolved.size,
    expected,
    ctx,
    kind: '材料文件',
  });
  if (!finding.valid) return finding;
  return { ...finding, path: displayPath(ctx.cwd, resolved.real, declared) };
}

async function checkMaterialTextCopy(item, ref, ctx) {
  if (item.status !== 'extracted') return { valid: true };
  if (!ctx.cwd) return invalidFinding('工作目录不可用，无法校验材料正文副本', 'unverified');
  const textPath = typeof item.textPath === 'string' ? item.textPath : '';
  if (!textPath) return invalidFinding('抽取材料缺少可校验的正文副本路径', 'unverified');
  const resolved = resolveMaterialFile({ path: textPath }, { cwd: ctx.cwd });
  if (!resolved.ok) return invalidFinding(resolveFailureReason(resolved.code, '材料正文副本'));
  const expected = safeSha(ref.textSha256) || safeSha(item.textSha256);
  return verifyFingerprint({
    real: resolved.real,
    size: resolved.size,
    expected,
    ctx,
    kind: '材料正文副本',
    field: 'textSha256',
    observed: 'observedTextSha256',
  });
}

async function checkMaterialFile(item, ref, ctx) {
  const original = await checkMaterialOriginal(item, ref, ctx);
  if (!original.valid) return original;
  const copy = await checkMaterialTextCopy(item, ref, ctx);
  if (!copy.valid) {
    return { ...copy, ...(original.sha256 ? { sha256: original.sha256 } : {}) };
  }
  if (item.status === 'text') return { ...original, textSha256: original.sha256 };
  return { ...original, ...(copy.textSha256 ? { textSha256: copy.textSha256 } : {}) };
}

function outputPathOutside(cwd, relativeOrAbsolute) {
  if (!cwd) return '';
  if (typeof relativeOrAbsolute !== 'string' || !relativeOrAbsolute) return '';
  if (relativeOrAbsolute.includes('\u0000')) return '';
  return path.isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : path.resolve(cwd, relativeOrAbsolute);
}

async function checkArtifactFile(artifact, ref, ctx) {
  if (!ctx.cwd) return invalidFinding('工作目录不可用，无法验证产物文件', 'unverified');
  const abs = outputPathOutside(ctx.cwd, artifact.absPath || artifact.path);
  if (!abs) return invalidFinding('产物缺少可校验的文件路径', 'unverified');
  let info;
  try {
    info = await assertArtifactFile(abs, { roots: [ctx.cwd], allowMissing: true });
  } catch (error) {
    return invalidFinding(resolveFailureReason(error?.code || '', '产物文件'));
  }
  if (!info) return invalidFinding('产物文件已移动或删除');
  const expected = safeSha(ref.sha256) || safeSha(artifact.sha256);
  const finding = await verifyFingerprint({
    real: info.real,
    size: info.size,
    expected,
    ctx,
    kind: '产物文件',
  });
  if (!finding.valid) return finding;
  return {
    ...finding,
    path: displayPath(ctx.cwd, info.real, artifact.path),
    runId: artifact.runId || '',
    projectId: artifact.projectId || '',
  };
}

async function withTimeout(value, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return await value;
  let timer = null;
  try {
    return await Promise.race([
      value,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __timedOut: true }), ms);
        // 不 unref：调用方正在等这次超时，底层 work 未决时计时器必须让事件循环存活。
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function safeCheck(run, ctx) {
  try {
    const result = await withTimeout(Promise.resolve().then(run), ctx.timeoutMs);
    if (result?.__timedOut) {
      return invalidFinding('来源校验超时，无法确认来源仍然有效', 'unverified');
    }
    return result || invalidFinding('来源校验未完成，无法确认来源仍然有效', 'unverified');
  } catch {
    return invalidFinding('来源校验失败，无法确认来源仍然有效', 'unverified');
  }
}

function findArtifact(list, ref) {
  const id = normalizeCitationId('artifact', ref.id);
  if (id) {
    const byId = list.find((item) => item.artifactId && item.artifactId === id);
    if (byId) return byId;
    const normalized = id.replace(/\\/g, '/').replace(/^\.\//, '');
    const byPath = list.find(
      (item) =>
        typeof item.path === 'string' &&
        (item.path.replace(/\\/g, '/').replace(/^\.\//, '') === normalized ||
          item.path.replace(/\\/g, '/').split('/').pop() === normalized),
    );
    if (byPath) return byPath;
  }
  return null;
}

function resolveInputMeta(input) {
  const run = input && typeof input.run === 'object' ? input.run : null;
  const runId =
    typeof input.runId === 'string' ? input.runId : RUN_ID_RE.test(String(run?.id || '')) ? run.id : '';
  const projectId =
    typeof input.projectId === 'string'
      ? input.projectId
      : PROJECT_ID_RE.test(String(run?.projectId || ''))
        ? run.projectId
        : '';
  const cwd = realDir(typeof input.cwd === 'string' ? input.cwd : run?.cwd || '');
  const tasks = Array.isArray(input.tasks)
    ? input.tasks
    : Array.isArray(run?.graph?.tasks)
      ? run.graph.tasks
      : [];
  const sources = Array.isArray(input.sources)
    ? input.sources
    : Array.isArray(run?.sources)
      ? run.sources
      : [];
  const externalSources = collectExternal({
    run,
    sources,
    explicit: [
      ...(Array.isArray(input.externalSources) ? input.externalSources : []),
      ...(Array.isArray(input.external) ? input.external : []),
    ],
  });
  return { run, runId, projectId, cwd, tasks, sources, externalSources };
}

function parseInputRefs(input, { tasks, sources, externalSources, artifacts }) {
  if (Array.isArray(input.targets)) return citationRefsFromRecords(input.targets);
  const known = {
    taskIds: tasks.map((task) => task?.id).filter((id) => typeof id === 'string'),
    artifactIds: artifacts.list.map((item) => item.artifactId || item.path).filter(Boolean),
    externalIds: externalSources.map((item) => item.id),
    sources,
  };
  return parseCitations(input.output || '', known);
}

async function maybeIndexArtifacts(input, meta, artifacts, refs) {
  if (input.readOnly === true) return artifacts;
  if (!refs.some((ref) => ref.type === 'artifact')) return artifacts;
  const manager = input.artifactsManager;
  if (!manager || typeof manager.indexRun !== 'function' || !meta.run?.id) return artifacts;
  const missing = refs.some((ref) => ref.type === 'artifact' && !findArtifact(artifacts.list, ref));
  let existingCount = 0;
  try {
    existingCount = Array.isArray(manager.list?.({ runId: meta.run.id }))
      ? manager.list({ runId: meta.run.id }).length
      : 0;
  } catch {
    existingCount = 0;
  }
  if (!missing && existingCount > 0) return artifacts;
  try {
    await manager.indexRun(meta.run);
    return await collectArtifacts({
      run: meta.run,
      cwd: meta.cwd,
      artifactsManager: manager,
      provided: input.artifacts || null,
    });
  } catch {
    // 索引失败不阻断引用校验：已有来源仍可判定，缺失的会标无效。
    return artifacts;
  }
}

async function checkCitedSources(refs, expandedMaterials, artifacts, ctx) {
  const checks = new Map();
  const cached = new Map();
  const remember = async (cacheKey, run) => {
    if (cached.has(cacheKey)) return cached.get(cacheKey);
    const finding = await safeCheck(run, ctx);
    cached.set(cacheKey, finding);
    return finding;
  };
  for (const ref of refs) {
    if (ref.type === 'material') {
      const item = expandedMaterials.find((entry) => entry.id === ref.id);
      if (!item) continue;
      const cacheKey = [
        'material',
        ref.id,
        ref.sha256 || '',
        ref.textSha256 || '',
        item.sha256 || '',
        item.textSha256 || '',
        item.status || '',
      ].join(':');
      const finding = await remember(cacheKey, () => checkMaterialFile(item, ref, ctx));
      if (finding) checks.set(`material:${ref.id}`, finding);
      continue;
    }
    if (ref.type !== 'artifact') continue;
    const artifact = findArtifact(artifacts.list, ref);
    if (!artifact) continue;
    const sourceKey = artifact.artifactId || artifact.path;
    const cacheKey = [
      'artifact',
      sourceKey,
      ref.sha256 || '',
      artifact.sha256 || '',
      artifact.path || '',
    ].join(':');
    const finding = await remember(cacheKey, () => checkArtifactFile(artifact, ref, ctx));
    checks.set(`artifact:${ref.id}`, finding);
    if (artifact.artifactId) checks.set(`artifact:${artifact.artifactId}`, finding);
    if (artifact.path) checks.set(`artifact:${artifact.path}`, finding);
  }
  return checks;
}

/**
 * 解析并校验一批引用（新输出或既有引用重校验）。
 *
 * @param {object} input
 * @param {object|null} [input.run]
 * @param {string} [input.output]
 * @param {Array<object>|null} [input.materials] 完整材料（含正文）；缺省读 run.materials 摘要并按需读文件
 * @param {Array<object>|null} [input.sources]
 * @param {Array<object>|null} [input.tasks]
 * @param {Array<object>|null} [input.artifacts]
 * @param {object|null} [input.artifactsManager]
 * @param {Array<object>|null} [input.externalSources]
 * @param {Array<object>|null} [input.targets] 既有引用（重校验时传入）
 * @param {boolean} [input.readOnly] 预演/只读计划：禁止触发任何索引写盘副作用
 * @returns {Promise<Array<object>>}
 */
export async function resolveCitationsForRun(input = {}) {
  const meta = resolveInputMeta(input);
  const materials = materialListOf({ run: meta.run, materials: input.materials });

  // 第一轮：先用已有产物元数据解析已知 id；若输出确实引用了产物而管理器尚未
  // 索引本次运行，在非只读路径再让管理器索引一次（只登记运行产物，不重算整树）。
  let artifacts = await collectArtifacts({
    run: meta.run,
    cwd: meta.cwd,
    artifactsManager: input.artifactsManager || null,
    provided: input.artifacts || null,
  });
  const refs = parseInputRefs(input, { ...meta, artifacts });
  artifacts = await maybeIndexArtifacts(input, meta, artifacts, refs);

  const expandedMaterials = expandCitedMaterials(materials, refs, meta.cwd);
  const ctx = {
    cwd: meta.cwd,
    timeoutMs: clampTimeout(input.timeoutMs),
    budget: hashBudgetOf({
      maxHashBytes: input.maxHashBytes,
      maxTotalHashBytes: input.maxTotalHashBytes,
      hashFile: input.hashFile,
    }),
  };
  const checks = await checkCitedSources(refs, expandedMaterials, artifacts, ctx);

  return resolveCitations(refs, expandedMaterials, {
    excerptChars: input.excerptChars,
    tasks: meta.tasks,
    sources: meta.sources,
    externalSources: meta.externalSources,
    artifacts: artifacts.list,
    sourceChecks: checks,
    artifactTruncated: artifactSourcesTruncated(meta.run, meta.tasks, meta.sources),
    runId: meta.runId,
    projectId: meta.projectId,
  });
}

/**
 * 重新校验已落库的引用（续跑/重试/恢复使用，不继承旧 valid 结论）。
 * 保留原始引用内容与定位，按当前任务状态、来源存在性与文件指纹重新判定。
 */
export async function revalidateRunCitations(run, options = {}) {
  if (!run || typeof run !== 'object' || !Array.isArray(run.citations) || !run.citations.length) return [];
  const resolved = await resolveCitationsForRun({
    ...options,
    run,
    targets: run.citations,
  });
  return citationsForRecord(resolved);
}

/** 校验一次运行输出里的引用并返回落库形状（不写盘，调用方决定持久化）。 */
export async function validateRunCitations(input = {}) {
  const resolved = await resolveCitationsForRun(input);
  return citationsForRecord(resolved);
}
