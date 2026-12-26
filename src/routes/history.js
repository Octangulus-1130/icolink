/**
 * 运行历史检索与运行对比路由（P1-1a）。
 *
 * GET /api/runs?query&projectId&mode&from&to&cursor&limit
 *   —— 分页搜索磁盘上保留的运行历史；令牌 / Host 校验由 server 统一完成。
 * GET /api/runs/:id/compare/:otherId
 *   —— 对比两次运行的状态、失败、耗时、Token/费用与结论差异。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import { publicRun } from '../store.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { parseRunListQuery, filterAndPageRuns } from '../history-search.js';
import { compareRuns } from '../run-compare.js';
import { projectOwnerForCwd } from '../projects.js';

const RUN_ID = 'run_[A-Za-z0-9_-]{4,40}';
const COMPARE_PATH = new RegExp(`^/api/runs/(${RUN_ID})/compare/(${RUN_ID})$`);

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

export function createHistoryRoutes({ core }) {
  return async function handleHistory(req, res, { url, pathname, method }) {
    if (method !== 'GET') return false;
    if (pathname === '/api/runs') {
      return getRuns(req, res, { core, url });
    }
    const compareMatch = COMPARE_PATH.exec(pathname);
    if (compareMatch) {
      return getCompare(req, res, { core, runA: compareMatch[1], runB: compareMatch[2] });
    }
    return false;
  };
}
