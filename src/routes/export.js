/**
 * 成果导出路由（Batch 2 第二组）。
 *
 * 只保留一条运行导出：解析 include/dir、在导出锁内构建包并写盘。导出目录的
 * 授权判定仍走 `resolveExportDir`，路由层不自行拼路径。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendExport } from '../http/response.js';
import { buildRunBundle, resolveExportDir, writeBundle } from '../export.js';

export function createExportRoutes({ core, withExportLock }) {
  return async function handleExport(req, res, { pathname, method }) {
    const runExportMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/export$/.exec(pathname);
    if (runExportMatch && method === 'POST') {
      const run = core.store.get(runExportMatch[1]);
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
        const bundle = await buildRunBundle({
          run,
          manager: core.artifacts,
          knowledge,
          include: body.include,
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
