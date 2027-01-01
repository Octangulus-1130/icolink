/**
 * 成果导出路由（Batch 2 第二组）。
 *
 * 只保留一条运行导出：解析 include/dir、在导出锁内构建包并写盘。导出目录的
 * 授权判定仍走 `resolveExportDir`，路由层不自行拼路径。
 */

import { HttpError, SECURITY_HEADERS } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendExport, sendJson } from '../http/response.js';
import { buildRunBundle, resolveExportDir, writeBundle } from '../export.js';
import { buildProvenanceReport, renderProvenanceReport } from '../provenance-report.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { renderRunHtmlReport, reportFileName } from '../report-html.js';

const RUN_ID_PATH = 'run_[A-Za-z0-9_-]{4,40}';

/** 直接读取某次运行的溯源报告（只读，不写盘、不重建产物索引）。 */
async function provenanceReportFor(core, run) {
  const artifacts = core.artifacts.list({ runId: run.id });
  return buildProvenanceReport({ run, artifacts, exportedAt: new Date().toISOString() });
}

export function createExportRoutes({ core, withExportLock }) {
  return async function handleExport(req, res, { pathname, method }) {
    // P1-6：单文件 HTML 报告（离线打开、内联 CSS、零外部依赖）。只读生成，
    // 沿用令牌鉴权与下载安全头；附件下载不内联渲染。
    const reportMatch = new RegExp(`^/api/runs/(${RUN_ID_PATH})/report\\.html$`).exec(pathname);
    if (reportMatch && method === 'GET') {
      const run = readSanitizedRun(core.store, reportMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const artifacts = core.artifacts?.list ? core.artifacts.list({ runId: run.id }) : [];
      let knowledge = [];
      try {
        knowledge = core.orchestrator?.knowledgeOf?.(run.id)?.entries || [];
      } catch {
        knowledge = [];
      }
      let board = null;
      try {
        board = core.board?.snapshot?.(run.id, { limitPerEntry: 2000 }) || null;
      } catch {
        board = null;
      }
      const html = renderRunHtmlReport({
        run,
        artifacts,
        knowledge,
        board,
        exportedAt: new Date().toISOString(),
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Content-Disposition': `attachment; filename="${reportFileName(run.id)}"`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      });
      res.end(html);
      return true;
    }

    const provenanceMatch = new RegExp(`^/api/runs/(${RUN_ID_PATH})/provenance(?:\\.(md|json))?$`).exec(
      pathname,
    );
    if (provenanceMatch && method === 'GET') {
      const run = readSanitizedRun(core.store, provenanceMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const report = await provenanceReportFor(core, run);
      if (provenanceMatch[2] === 'md') {
        const markdown = renderProvenanceReport(report);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Length': Buffer.byteLength(markdown),
          'Content-Disposition': `attachment; filename="provenance-${run.id}.md"`,
        });
        res.end(markdown);
        return true;
      }
      sendJson(res, 200, report);
      return true;
    }

    const runExportMatch = new RegExp(`^/api/runs/(${RUN_ID_PATH})/export$`).exec(pathname);
    if (runExportMatch && method === 'POST') {
      const run = readSanitizedRun(core.store, runExportMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const body = await readJsonBody(req);
      if (Array.isArray(body.include) && body.include.length === 0) {
        throw new HttpError(400, '至少选择要导出的内容', 'export_include_empty');
      }
      await withExportLock(async () => {
        // 导出要带附件：先按需登记，失败不阻断元数据导出。
        try {
          await core.artifacts.indexRun(run);
        } catch {
          /* 没有附件元数据仍然可以导出报告与记录 */
        }
        const knowledge = core.orchestrator.knowledgeOf(run.id)?.entries || [];
        let board = null;
        try {
          board = core.board?.snapshot?.(run.id, { limitPerEntry: 2000 }) || null;
        } catch {
          board = null;
        }
        const bundle = await buildRunBundle({
          run,
          manager: core.artifacts,
          knowledge,
          include: body.include,
          board,
        });
        // 有项目归属的运行时，导出目录也要落在项目范围里；项目已不存在时
        // 不能退回全局根——那等于让一条旧记录重新获得更大的写权限。
        let extraRoots = null;
        if (run.projectId) {
          const project = core.projects.get(run.projectId);
          if (!project) throw new HttpError(409, '运行所属的项目已不存在', 'project_missing');
          extraRoots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
        }
        const dir = resolveExportDir(core, typeof body.dir === 'string' ? body.dir : '', extraRoots);
        const written = await writeBundle({
          entries: bundle.entries,
          dir,
          baseName: `icolink-${run.id}`,
        });
        sendExport(res, written, bundle.manifest);
      });
      return true;
    }

    return false;
  };
}
