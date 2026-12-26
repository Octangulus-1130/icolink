/**
 * 项目路由（Batch 2 第八组）。
 *
 * 列表/创建/详情/改名/归档/历史/任务/导出。项目只负责「收窄范围」，
 * 目录是否可用仍由 globalRoots 与项目自身的 roots 共同决定；导出走项目
 * 范围（extraRoots），项目范围失效时拒绝而不是退回全局根。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendExport, sendJson } from '../http/response.js';
import { buildProjectBundle, resolveExportDir, writeBundle } from '../export.js';
import { runMatchesProject } from '../projects.js';

function projectRunEntries(core, project) {
  const globalRoots = core.config.settings.workspaceRoots || [];
  return core.store.list(40).filter((run) => runMatchesProject(core.projects, run, project, globalRoots));
}

function projectRunsOf(core, project) {
  return projectRunEntries(core, project)
    .map((run) => core.store.get(run.id))
    .filter(Boolean);
}

export function createProjectRoutes({ core, withExportLock }) {
  return async function handleProjects(req, res, { pathname, method }) {
    if (pathname === '/api/projects' && method === 'GET') {
      sendJson(res, 200, { projects: core.projects.list({ includeArchived: true }) });
      return true;
    }

    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.projects.create(body, {
        globalRoots: core.config.settings.workspaceRoots,
      });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      sendJson(res, 201, { project: result.project });
      return true;
    }

    const projectMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})(\/archive|\/runs|\/tasks|\/export)?$/.exec(
      pathname,
    );
    if (projectMatch) {
      const projectId = projectMatch[1];
      const action = projectMatch[2] || '';
      const project = core.projects.get(projectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');

      if (!action && method === 'GET') {
        sendJson(res, 200, { project });
        return true;
      }

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        const result = core.projects.update(projectId, body, {
          globalRoots: core.config.settings.workspaceRoots,
        });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 200, { project: result.project });
        return true;
      }

      if (action === '/archive' && method === 'POST') {
        const body = await readJsonBody(req);
        // 只认显式的 false：没有 body 时按「归档」处理，与按钮语义一致。
        const updated = core.projects.archive(projectId, body.archived !== false);
        sendJson(res, 200, { project: updated });
        return true;
      }

      if (action === '/runs' && method === 'GET') {
        // 历史仍以运行索引为准：项目只负责筛选，不另存一份。
        // 旧记录没有 projectId 时按 cwd 回退匹配项目范围（P1-01）。
        sendJson(res, 200, {
          runs: projectRunEntries(core, project),
        });
        return true;
      }

      if (action === '/tasks' && method === 'GET') {
        const rows = [];
        const entries = new Map(projectRunEntries(core, project).map((item) => [item.id, item]));
        for (const run of projectRunsOf(core, project)) {
          if (!Array.isArray(run?.graph?.tasks)) continue;
          const entry = entries.get(run.id) || run;
          for (const task of run.graph.tasks) {
            rows.push({
              runId: run.id,
              runTitle: entry.title || run.title || '',
              taskId: task.id,
              title: task.title || task.id,
              status: task.status || '',
              harnessId: task.assignedHarness || '',
              attempts: Number(task.attempts) || 0,
              artifacts: Array.isArray(task.artifacts) ? task.artifacts.slice(0, 8) : [],
              updatedAt: run.updatedAt || run.createdAt,
            });
          }
        }
        rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        sendJson(res, 200, { tasks: rows });
        return true;
      }

      if (action === '/export' && method === 'POST') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.include) && body.include.length === 0) {
          throw new HttpError(400, '至少选择要导出的内容', 'export_include_empty');
        }
        const runs = projectRunsOf(core, project);
        if (!runs.length) {
          throw new HttpError(400, '这个项目还没有运行记录，无法导出', 'project_empty');
        }
        await withExportLock(async () => {
          // 先登记产出：导出要带附件，而附件元数据是按需索引的。
          for (const run of runs) {
            try {
              await core.artifacts.indexRun(run);
            } catch {
              /* 单个运行的登记失败不阻断整包导出 */
            }
          }
          const bundle = await buildProjectBundle({
            project,
            runs,
            manager: core.artifacts,
            knowledgeOf: (runId) => core.orchestrator.knowledgeOf(runId)?.entries || [],
            boardOf: (runId) => {
              try {
                return core.board?.snapshot?.(runId, { limitPerEntry: 2000 }) || null;
              } catch {
                return null;
              }
            },
            include: body.include,
          });
          const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
          const dir = resolveExportDir(core, typeof body.dir === 'string' ? body.dir : '', roots);
          const written = await writeBundle({
            entries: bundle.entries,
            dir,
            baseName: `icolink-${project.id}`,
          });
          sendExport(res, written, bundle.manifest);
        });
        return true;
      }
    }

    return false;
  };
}
