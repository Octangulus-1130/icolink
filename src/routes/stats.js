/**
 * Agent 性能统计路由（Batch 2 第五组）。
 *
 * 统计读磁盘上的全部历史，而不是内存里最近 40 条；返回里带 coverage，
 * 让界面能说明「这次统计覆盖了多少、是否降级」。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import { buildStats } from '../stats.js';

export function createStatsRoutes({ core }) {
  return async function handleStats(req, res, { url, pathname, method }) {
    if (pathname === '/api/stats' && method === 'GET') {
      const projectId = url.searchParams.get('projectId') || '';
      if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
        throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
      }
      const daysParam = url.searchParams.get('days');
      const days = daysParam == null || daysParam === '' ? 30 : Number(daysParam);
      // 统计要覆盖**磁盘上保留的全部历史**（P-310），不是内存里最近那 40 条：
      // 「过去 90 天这个 Agent 表现如何」读内存窗口只会得到一个假的完整性。
      // 索引条目没有任务与步骤，所以仍然读完整记录——代价是一次目录扫描，
      // 只在用户打开统计页时发生。
      const history = core.store.historyRuns();
      const runs = history.runs;
      const stats = buildStats(runs, {
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        days: Number.isFinite(days) ? days : 30,
        projectId,
        // 把「这次统计读的是什么范围」一起带出去：数据完整性是统计的一部分，
        // 只报比率不报覆盖范围，等于让用户相信自己没看到的那部分。
        coverage: {
          retentionRuns: core.config.settings.historyRetentionRuns,
          scanned: runs.length,
          degraded: history.degraded,
          reason: history.reason || '',
          reasonCode: history.reasonCode || '',
          reasonParams: history.reasonParams || null,
        },
      });
      sendJson(res, 200, { stats });
      return true;
    }

    return false;
  };
}
