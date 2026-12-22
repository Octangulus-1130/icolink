/**
 * 来源索引（run.sources）与任务 provenance 的统一落盘/公开形状（B-01/B-02）。
 *
 * 两个出口（store/sanitizers 与 store/public-shape）必须口径一致，否则会再次
 * 出现「界面有、续跑丢」的字段漂移。这里只做白名单、脱敏与限长；旧记录缺
 * type 时按 task 读（历史 sources 本来就是任务来源索引），缺 runId/projectId
 * 时为空白，不补猜测值。
 */

import { redactBoundedText } from './redact-value.js';
import { normalizeCitationId, normalizeCitationType, safeExternalUrl } from './citations.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

const text = (value, max) => (typeof value === 'string' ? redactBoundedText(value, max) : '');

function safeSha(value) {
  return typeof value === 'string' && SHA256_RE.test(value.toLowerCase()) ? value.toLowerCase() : '';
}

/** 来源索引（run.sources）：最多 16 条，字段固定、文本全部脱敏限长。 */
export function sanitizeSourceList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 16)
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const type = normalizeCitationType(item.type, 'task');
      const id = normalizeCitationId(type, typeof item.id === 'string' ? item.id : '');
      if (!id) return null;
      const rawArtifacts = Array.isArray(item.artifacts)
        ? item.artifacts.filter((file) => typeof file === 'string' && file)
        : [];
      const artifacts = rawArtifacts.slice(0, 6).map((file) => text(file, 200));
      const claimedCount = Number(item.artifactCount);
      const artifactCount = Number.isFinite(claimedCount)
        ? Math.max(artifacts.length, rawArtifacts.length, Math.min(Math.floor(claimedCount), 100_000))
        : Math.max(artifacts.length, rawArtifacts.length);
      const rawUrl = typeof item.url === 'string' ? safeExternalUrl(item.url, 300) : '';
      const rawPath = type === 'external' ? safeExternalUrl(item.path, 300) : '';
      const filePath =
        type === 'external'
          ? rawPath
            ? text(rawPath, 300)
            : ''
          : typeof item.path === 'string' && item.path
            ? text(item.path, 300)
            : '';
      const url = rawUrl ? text(rawUrl, 300) : '';
      return {
        type,
        id,
        harnessId: text(item.harnessId, 40),
        name: text(item.name || item.title, 80),
        artifacts,
        artifactCount,
        artifactsTruncated:
          item.artifactsTruncated === true ||
          artifactCount > artifacts.length ||
          rawArtifacts.length > artifacts.length,
        runId: typeof item.runId === 'string' && RUN_ID_RE.test(item.runId) ? item.runId : '',
        projectId:
          typeof item.projectId === 'string' && PROJECT_ID_RE.test(item.projectId) ? item.projectId : '',
        status: text(item.status, 20),
        ...(safeSha(item.sha256) ? { sha256: safeSha(item.sha256) } : {}),
        ...(filePath ? { path: filePath } : {}),
        ...(url ? { url } : {}),
      };
    })
    .filter(Boolean);
}

/** 任务 provenance 的落盘/公开形状：旧记录没有 runId/projectId 时补空串。 */
export function sanitizeProvenanceShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawArtifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts.filter((item) => item && typeof item.path === 'string' && item.path)
    : [];
  const artifacts = rawArtifacts.slice(0, 16).map((item) => ({
    path: text(item.path, 300),
    by: text(item.by, 40),
    at: text(item.at, 40),
    shared: item.shared === true,
    ...(item.claimedBy ? { claimedBy: text(String(item.claimedBy), 40) } : {}),
    ...(safeSha(item.sha256) ? { sha256: safeSha(item.sha256) } : {}),
  }));
  const claimedCount = Number(raw.artifactCount);
  const artifactCount = Number.isFinite(claimedCount)
    ? Math.max(artifacts.length, rawArtifacts.length, Math.min(Math.floor(claimedCount), 100_000))
    : Math.max(artifacts.length, rawArtifacts.length);
  return {
    runId: typeof raw.runId === 'string' && RUN_ID_RE.test(raw.runId) ? raw.runId : '',
    projectId: typeof raw.projectId === 'string' && PROJECT_ID_RE.test(raw.projectId) ? raw.projectId : '',
    harnessId: text(raw.harnessId, 40),
    startedAt: text(raw.startedAt, 40),
    endedAt: text(raw.endedAt, 40),
    tracked: raw.tracked === true,
    truncated: raw.truncated === true,
    artifactCount,
    artifactsTruncated:
      raw.artifactsTruncated === true ||
      artifactCount > artifacts.length ||
      rawArtifacts.length > artifacts.length,
    sharedCount: Number.isFinite(Number(raw.sharedCount)) ? Math.max(0, Number(raw.sharedCount)) : 0,
    artifacts,
  };
}
