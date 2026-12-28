/* eslint-disable complexity -- 草稿目标目录/项目/工作区解析集中做多级授权校验。 */
import { HttpError, authorizeCwd } from '../security.js';
import { projectOwnerForCwd } from '../projects.js';

/**
 * 草稿目标解析：与 /api/run 相同的项目/根目录校验，但只解析不启动。
 * defaults 用于线程内追问沿用上一轮目标。
 */
export function resolveDraftTarget(core, body = {}, defaults = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const rawProjectId = source.projectId !== undefined ? source.projectId : defaults.projectId;
  if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
    throw new HttpError(400, '项目 id 必须是字符串', 'project_id_invalid');
  }
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  let project = null;
  const globalRoots = core?.config?.settings?.workspaceRoots || [];
  if (projectId) {
    if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
      throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
    }
    project = core?.projects?.get?.(projectId) || null;
    if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
    if (project.archivedAt) throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  }
  const roots = project ? core.projects.rootsFor(project, globalRoots) : globalRoots;
  if (!roots || !roots.length) {
    throw new HttpError(
      409,
      project ? '项目的文件范围已失效，请编辑项目后重试' : '没有可用的工作目录：请先在设置里添加一个具体目录',
      project ? 'project_roots_empty' : 'roots_empty',
    );
  }
  const wantedCwd = source.cwd !== undefined ? source.cwd : defaults.cwd;
  const rawCwd =
    typeof wantedCwd === 'string' && wantedCwd.trim()
      ? wantedCwd.trim()
      : project?.cwd || defaults.cwd || roots[0];
  let realCwd;
  try {
    realCwd = authorizeCwd(rawCwd, roots).real;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(403, String(error?.message || '工作目录不在允许范围内'), 'cwd_forbidden');
  }
  let resolvedProject = project;
  if (!resolvedProject) {
    const owner = projectOwnerForCwd(core.projects, realCwd, globalRoots);
    if (owner?.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
    if (owner) resolvedProject = owner;
  }
  let workspace;
  if (source.workspace !== undefined) {
    const asked = typeof source.workspace === 'string' ? source.workspace.trim() : '';
    workspace = asked ? realCwd : '';
  } else if (defaults.workspace !== undefined) {
    workspace = defaults.workspace;
  } else {
    workspace = realCwd;
  }
  return {
    projectId: resolvedProject?.id || '',
    cwd: realCwd,
    workspace,
  };
}

export function normalizeMaterialsInput(materials) {
  if (materials === undefined || materials === null) return [];
  if (!Array.isArray(materials)) throw new HttpError(400, '材料必须是数组', 'materials_invalid');
  if (materials.length > 12) {
    throw new HttpError(400, `一次最多带 12 份材料，本次 ${materials.length} 份`, 'materials_too_many');
  }
  return materials.map((item) => ({
    path: typeof item?.path === 'string' ? item.path.slice(0, 400) : '',
    name: typeof item?.name === 'string' ? item.name.slice(0, 200) : '',
    textPath: typeof item?.textPath === 'string' ? item.textPath.slice(0, 400) : '',
    textStatus: typeof item?.textStatus === 'string' ? item.textStatus.slice(0, 40) : '',
    kind: typeof item?.kind === 'string' ? item.kind.slice(0, 40) : '',
    sha256: typeof item?.sha256 === 'string' ? item.sha256.slice(0, 64) : '',
    mediaCategory: typeof item?.mediaCategory === 'string' ? item.mediaCategory.slice(0, 40) : '',
    mediaType: typeof item?.mediaType === 'string' ? item.mediaType.slice(0, 80) : '',
  }));
}
