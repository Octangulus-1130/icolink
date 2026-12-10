/**
 * 审计流路由（Batch 2 第一组）。
 *
 * 只做「解析查询参数 → 调 audit 模块 → 返回数据」；Host / Origin / 令牌
 * 校验仍由 server.handle 在分发之前统一完成。审计读侧掩码与导出掩码共用
 * audit 模块的同一套参数，路由层不再各自拼装。
 */

import path from 'node:path';
import { SECURITY_HEADERS } from '../security.js';
import { sendJson } from '../http/response.js';
import { matchesAuditFilters, readAudit, readMcpAudit } from '../audit/query.js';
import { buildAuditExport } from '../audit/export.js';

export function createAuditRoutes({ core, withExportLock }) {
  return async function handleAudit(req, res, { url, pathname, method }) {
    if (pathname === '/api/audit' && method === 'GET') {
      // 没有审计目录（旧数据目录 / 假 core）时给空页，不要 404：
      // 界面拿到 404 只会显示「加载失败」，而真实情况是「还没有记录」。
      const auditDir = core.audit?.dir || '';
      const result = readAudit(auditDir, {
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        type: url.searchParams.get('type') || '',
        event: url.searchParams.get('event') || '',
        runId: url.searchParams.get('runId') || '',
        harnessId: url.searchParams.get('harnessId') || '',
        projectId: url.searchParams.get('projectId') || '',
        outcome: url.searchParams.get('outcome') || '',
        q: url.searchParams.get('q') || '',
        limit: url.searchParams.get('limit') || 200,
        cursor: url.searchParams.get('cursor') || '',
        // 读侧也掩码（旧文件/被改过的文件不可信）。
        home: core.audit?.home || '',
        roots: core.audit?.roots || [],
      });
      // MCP 的调用与权限变更在另一份文件里（McpAuditLog），这里按需合并。
      // 只在明确要求时合并：两条流的时间线交织后，游标分页的语义会变，
      // 不能让默认查询悄悄换一种排序。
      if (url.searchParams.get('mcp') === '1') {
        const mcpFile = core.config?.file ? path.join(path.dirname(core.config.file), 'mcp-audit.json') : '';
        // 过滤条件与文件流完全一致：只按 type 判的话，「最近 7 天」
        // 还能看到去年的 MCP 调用。
        const extra = readMcpAudit(mcpFile, { limit: 200 }).filter((record) =>
          matchesAuditFilters(record, {
            from: url.searchParams.get('from') || '',
            to: url.searchParams.get('to') || '',
            type: url.searchParams.get('type') || '',
            event: url.searchParams.get('event') || '',
            runId: url.searchParams.get('runId') || '',
            harnessId: url.searchParams.get('harnessId') || '',
            projectId: url.searchParams.get('projectId') || '',
            outcome: url.searchParams.get('outcome') || '',
            q: url.searchParams.get('q') || '',
          }),
        );
        // 分页只对审计文件流有效：MCP 那份没有游标。带上游标时再并入，
        // 每一页都会重复同一批 MCP 记录；所以只在第一页合并，并说明原因。
        if (url.searchParams.get('cursor')) {
          result.mcp = 0;
          result.mcpNote = 'mcp_pagination_unsupported';
        } else {
          result.records = [...result.records, ...extra].sort((a, b) =>
            String(b.at || '').localeCompare(String(a.at || '')),
          );
          result.mcp = extra.length;
        }
      }
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/api/audit/status' && method === 'GET') {
      const status = core.audit?.status?.() || {
        dir: '',
        writable: false,
        files: 0,
        fileNames: [],
        bytes: 0,
        lastError: '',
      };
      // 观察者写坏了是「审计整体失效」，不能只让单条记录失败：
      // 把 store 侧的异常也带出来，界面与 CLI 才有得解释。
      sendJson(res, 200, { ...status, observerError: core.store?.observerError || '' });
      return true;
    }

    if (pathname === '/api/audit/export' && method === 'GET') {
      const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'jsonl';
      // 与成果导出共用一把锁：导出要读整份文件并拼字符串，两个并发请求
      // 能把内存和事件循环同时打满（审计导出以前完全没有闸）。
      const result = await withExportLock(async () =>
        buildAuditExport(core.audit?.dir || '', {
          format,
          from: url.searchParams.get('from') || '',
          to: url.searchParams.get('to') || '',
          type: url.searchParams.get('type') || '',
          event: url.searchParams.get('event') || '',
          runId: url.searchParams.get('runId') || '',
          harnessId: url.searchParams.get('harnessId') || '',
          projectId: url.searchParams.get('projectId') || '',
          outcome: url.searchParams.get('outcome') || '',
          q: url.searchParams.get('q') || '',
          // 与查询侧同一套掩码：导出是数据离开这台机器的最后一道口。
          home: core.audit?.home || '',
          roots: core.audit?.roots || [],
          // 查询支持 ?mcp=1 时，导出也必须能拿到同一份数据——否则用户
          // 按同样的筛选条件导出，会得到一份少了 MCP 记录的「全量」。
          extraRecords:
            url.searchParams.get('mcp') === '1' && core.config?.file
              ? readMcpAudit(path.join(path.dirname(core.config.file), 'mcp-audit.json'), { limit: 200 })
              : [],
        }),
      );
      const body = Buffer.from(result.text, 'utf8');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'Content-Length': body.length,
        // 文件名只含 ASCII（日期范围），与成果导出同一套理由：
        // Node 的 header 不接受非 Latin-1 字符。
        'Content-Disposition': `attachment; filename="${result.filename}"`,
        // 让界面能显示「这份导出是否被截断」，而不必解析文件。
        'X-Audit-Lines': String(result.lines),
        'X-Audit-Truncated': result.truncated ? '1' : '0',
        // 整份文件读不了（超上限/非普通文件）单独报：CSV 没有尾行承载它。
        'X-Audit-Unreadable': String(result.unreadable || 0),
        'X-Audit-Skipped': String(result.skipped || 0),
      });
      res.end(body);
      return true;
    }

    return false;
  };
}
