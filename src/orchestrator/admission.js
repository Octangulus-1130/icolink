/* icolink · 运行准入：任务图与协作模式
   两件在「建账」之前就必须定下来的事：
   1. 带图来的运行，图是否合法、上限多少；
   2. 这次走哪种协作模式（有图一律 lead）。

   这里只做解析与校验，不读写 store/config；错误用 HttpError 抛出，
   与 HTTP / CLI 两个入口保持同一套 code。 */

import { normalizeMode, MODES } from '../registry.js';
import { GRAPH_LIMITS, normalizeGraph, validateGraph } from '../task-graph/schema.js';
import { HttpError } from '../security.js';

/**
 * 解析这次运行属于哪个项目、能用哪些根。
 *
 * 项目只决定「这次能用哪些根」，不改变权限档位本身。非法 ID 必须明确报错：
 * 以前这里会把形状不合规的值静默换成 ''，等于「用户以为进了 A 项目，实际拿到
 * 一次全局根下的运行」——范围被悄悄放大，而调用方还以为自己限定住了。
 *
 * @param {object} input            运行请求（只用 projectId）
 * @param {object} deps
 * @param {{get:Function, rootsFor:Function}|null} deps.projects
 * @param {string[]} deps.workspaceRoots
 * @returns {{project: object|null, projectId: string, projectRoots: string[]}}
 */
export function resolveProjectScope(input, { projects, workspaceRoots }) {
  const rawProjectId = input.projectId;
  let projectId = '';
  if (rawProjectId !== undefined && rawProjectId !== null && rawProjectId !== '') {
    if (typeof rawProjectId !== 'string' || !/^prj_[a-z0-9]{8,20}$/.test(rawProjectId.trim())) {
      throw new HttpError(400, '项目 ID 格式不正确', 'project_id_invalid');
    }
    projectId = rawProjectId.trim();
  }
  let project = null;
  if (projectId) {
    // 有 ID 却没有项目库（测试替身或早期启动路径）：同样不能装作「没指定项目」。
    if (!projects) throw new HttpError(404, '找不到这个项目', 'project_missing');
    project = projects.get(projectId);
    if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
    if (project.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
  }
  const projectRoots = project ? projects.rootsFor(project, workspaceRoots) : workspaceRoots;
  if (project && !projectRoots.length) {
    throw new HttpError(409, '项目的文件范围已失效，请编辑项目后重试', 'project_roots_empty');
  }
  return { project, projectId, projectRoots };
}

/**
 * @param {object} input 运行请求（只用 graph / mode / resumePlan 三个字段）
 * @returns {{graph: object|null, mode: string}}
 */
export function resolveGraphAndMode(input) {
  // 模板执行（A-403）：带着现成任务图来的，跳过「主管拆解」，按图跑。
  // 图必须先校验：模板里的依赖、执行者可能在保存后被改过（Harness 卸了、
  // 任务被手工删了），到执行时才发现会让运行停在半路。
  let graph = null;
  if (input.graph && typeof input.graph === 'object' && Array.isArray(input.graph.tasks)) {
    // 模板/外部传入的图是显式设计，不是模型规划：用硬上限 32，
    // 而不是规划路径的默认 8。否则画布上放 9 个节点，保存能过、启动却 400。
    graph = normalizeGraph({ tasks: input.graph.tasks }, { maxTasks: GRAPH_LIMITS.hardMaxTasks });
    const verdict = validateGraph(graph);
    if (!verdict.ok) {
      throw new HttpError(400, `任务图不合法：${verdict.problems.slice(0, 3).join('；')}`, 'graph_invalid');
    }
    if (!graph.tasks.length) throw new HttpError(400, '任务图是空的', 'graph_empty');
  }

  // resume 不在四种协作模式里：它不是「怎么协作」，而是「从哪继续」。
  // 单独留一个入口，避免把它塞进 MODES 后，界面上多出一个用户点不了的选项。
  // 只有带着计划来的才是续跑；否则一个 mode=resume 的裸请求会落成
  // 「没有任何血缘、却标着 resume」的记录。
  const requested = input.mode === 'resume' && input.resumePlan ? 'resume' : normalizeMode(input.mode);
  // 有图就必须走 lead：`#lead` 的 preset 分支才是「按现成图执行」，
  // 用 broadcast/relay 会让图里的依赖关系被整份忽略。
  const mode = graph
    ? 'lead'
    : requested === 'resume'
      ? 'resume'
      : MODES.some((item) => item.id === requested)
        ? requested
        : 'broadcast';

  return { graph, mode };
}
