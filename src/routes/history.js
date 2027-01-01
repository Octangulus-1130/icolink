/**
 * 运行历史检索与运行对比路由（P1-1a / 批次 6C）。
 *
 * GET /api/runs?query&projectId&mode&from&to&cursor&limit
 *   —— 分页搜索磁盘上保留的运行历史；令牌 / Host 校验由 server 统一完成。
 * GET /api/runs/compare?ids=a,b,c&projectId=
 *   —— 2–4 条运行并排对比矩阵（任务对齐/产物 diff/同题族推荐）。
 * GET /api/runs/:id/compare/:otherId
 *   —— 旧两两对比，行为保持不变。
 */

import { HttpError, authorizeCwd } from '../security.js';
import { sendJson } from '../http/response.js';
import { publicRun } from '../store.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { parseRunListQuery, filterAndPageRuns } from '../history-search.js';
import { compareRuns } from '../run-compare.js';
import { artifactHashesForCore, buildCompareMatrix, parseCompareIds } from '../run-compare-matrix.js';
import { projectOwnerForCwd } from '../projects.js';

const RUN_ID = 'run_[A-Za-z0-9_-]{4,40}';
const COMPARE_PATH = new RegExp(`^/api/runs/(${RUN_ID})/compare/(${RUN_ID})$`);
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_READS = 120;

function historyOf(core) {
  try {
    if (typeof core.store?.historyRuns === 'function') return core.store.historyRuns();
    if (typeof core.store?.list === 'function') {
      return { runs: core.store.list(500) || [], degraded: false, reason: '' };
    }
  } catch (error) {
    return {
      runs: [],
      degraded: true,
      reason: '历史记录读取失败',
      reasonCode: 'history_read_failed',
      reasonParams: { detail: error?.message || '' },
    };
  }
  return { runs: [], degraded: false, reason: '' };
}

function knowledgeTextFor(core) {
  const budget = { bytes: 0, exhausted: false };
  return (runId) => {
    try {
      if (typeof core.knowledge?.textForRun === 'function') {
        return core.knowledge.textForRun(runId, budget);
      }
      const record = core.knowledge?.getRun?.(runId);
      if (record?.entries?.length) {
        return record.entries.map((entry) => entry.content || '').join('\n');
      }
      const knowledge = core.orchestrator?.knowledgeOf?.(runId);
      if (knowledge?.entries?.length) {
        return knowledge.entries.map((entry) => entry.content || '').join('\n');
      }
    } catch {
      // 知识读不到不影响运行历史搜索
    }
    return '';
  };
}

function getRuns(req, res, { core, url }) {
  const parsed = parseRunListQuery(url);
  if (!parsed.ok) throw new HttpError(400, parsed.error.message, parsed.error.code);
  const filters = parsed.filters;
  const history = historyOf(core) || {};
  const runs = Array.isArray(history.runs) ? history.runs : [];
  const projectOwnerOf =
    filters.projectId && typeof core.projects?.list === 'function'
      ? (cwd) => projectOwnerForCwd(core.projects, cwd, core.config?.settings?.workspaceRoots || [])?.id || ''
      : null;
  const result = filterAndPageRuns(runs, filters, {
    knowledgeTextOf: filters.query ? knowledgeTextFor(core) : null,
    projectOwnerOf,
  });
  const projected = result.items.map((item) => {
    const pub = publicRun(item.run) || { id: item.run?.id || '' };
    return item.matches?.length ? { ...pub, matches: item.matches } : pub;
  });
  const settings = core.config?.settings || {};
  sendJson(res, 200, {
    runs: projected,
    nextCursor: result.nextCursor,
    total: result.total,
    scanned: result.scanned,
    retention: {
      retentionRuns: Number(settings.historyRetentionRuns) || 0,
      scanned: result.scanned,
      degraded: history.degraded === true,
      reason: history.reason || '',
      reasonCode: history.reasonCode || '',
      reasonParams: history.reasonParams || null,
    },
    filters: {
      query: filters.query,
      projectId: filters.projectId,
      mode: filters.mode,
      from: filters.from,
      to: filters.to,
      limit: filters.limit,
    },
  });
  return true;
}

function getCompare(req, res, { core, runA, runB }) {
  const left = readSanitizedRun(core.store, runA);
  if (!left) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const right = readSanitizedRun(core.store, runB);
  if (!right) throw new HttpError(404, '找不到要对比的运行', 'run_missing');
  sendJson(res, 200, compareRuns(left, right));
  return true;
}

function idsParam(url) {
  const params = url?.searchParams;
  if (!params) return null;
  const all = typeof params.getAll === 'function' ? params.getAll('ids') : [];
  if (all.length > 1) return all.join(',');
  return params.get('ids');
}

function assertReadableRun(core, run) {
  if (!run?.projectId) return;
  if (typeof core.projects?.get !== 'function') return;
  const project = core.projects.get(run.projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  if (project.archivedAt) {
    throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  }
  if (typeof core.projects.rootsFor !== 'function') return;
  const roots = core.projects.rootsFor(project, core.config?.settings?.workspaceRoots || []);
  if (!Array.isArray(roots) || !roots.length) {
    throw new HttpError(409, '项目的文件范围已失效，请编辑项目后重试', 'project_roots_empty');
  }
  if (run.cwd) authorizeCwd(run.cwd, roots);
}

function runBelongsToProject(core, run, projectId) {
  if (run.projectId) return run.projectId === projectId;
  if (typeof core.projects?.list !== 'function') return false;
  const roots = core.config?.settings?.workspaceRoots || [];
  const owner = projectOwnerForCwd(core.projects, run.cwd || run.workspace || '', roots);
  return owner?.id === projectId;
}

function getCompareMatrix(req, res, { core, url, checkReadRate }) {
  checkReadRate(req);
  const parsed = parseCompareIds(idsParam(url));
  if (!parsed.ok) throw new HttpError(400, parsed.error.message, parsed.error.code);
  const askedProject = String(url?.searchParams?.get('projectId') || '').trim();
  if (askedProject && !PROJECT_ID_RE.test(askedProject)) {
    throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
  }
  const runs = [];
  for (const id of parsed.ids) {
    const run = readSanitizedRun(core.store, id);
    if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
    runs.push(run);
  }
  if (askedProject) {
    for (const run of runs) {
      if (!runBelongsToProject(core, run, askedProject)) {
        throw new HttpError(403, '这条运行不属于该项目', 'project_scope_denied');
      }
    }
  }
  for (const run of runs) assertReadableRun(core, run);
  const history = historyOf(core) || {};
  const candidates = Array.isArray(history.runs) ? history.runs : runs;
  const artifactHashes = Object.fromEntries(runs.map((run) => [run.id, artifactHashesForCore(core, run)]));
  const matrix = buildCompareMatrix(runs, {
    candidates,
    artifactHashes,
    roots: core.config?.settings?.workspaceRoots || [],
  });
  sendJson(res, 200, matrix);
  return true;
}

export function createHistoryRoutes({ core }) {
  const readBuckets = new Map();
  function checkReadRate(req) {
    const key = req.socket?.remoteAddress || 'local';
    const now = Date.now();
    if (readBuckets.size > 64) {
      for (const [bucketKey, times] of readBuckets) {
        if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) readBuckets.delete(bucketKey);
      }
    }
    const bucket = (readBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_READS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    readBuckets.set(key, bucket);
  }

  return async function handleHistory(req, res, { url, pathname, method }) {
    if (method !== 'GET') return false;
    if (pathname === '/api/runs') {
      return getRuns(req, res, { core, url });
    }
    if (pathname === '/api/runs/compare') {
      return getCompareMatrix(req, res, { core, url, checkReadRate });
    }
    const compareMatch = COMPARE_PATH.exec(pathname);
    if (compareMatch) {
      return getCompare(req, res, { core, runA: compareMatch[1], runB: compareMatch[2] });
    }
    return false;
  };
}
