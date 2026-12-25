/**
 * 成本预算预检与累计查询路由（P1-3 阶段 A1）。
 *
 * - POST /api/budget/preflight：运行前展示本次生效上限、不可控项、项目累计与
 *   同类历史运行参考区间；只读，不创建运行、不消耗额度。
 * - GET /api/budget/usage?projectId=：项目/工作区本周/本月累计与周期剩余。
 *
 * 参数校验 fail-closed：项目 id 形状不对 → 400，显式项目不存在 → 404；
 * 响应只含计数、区间与上限，不包含 prompt、文件正文或密钥。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import {
  buildPreflightPayload,
  pickBudgetProject,
  resolveEffectiveBudget,
  scopeKeyForProject,
} from '../budget-preflight.js';
import { emptyUsageSummary, remainingFromBucket } from '../project-usage.js';
import { DEFAULT_PROJECT_ID, PROJECT_ID_RE } from '../projects.js';

const HARNESS_ID_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_HISTORY_SCAN = 120;

function normalizeProjectId(raw, { required = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new HttpError(400, '项目 id 不能为空', 'project_id_invalid');
    return '';
  }
  if (typeof raw !== 'string' || !PROJECT_ID_RE.test(raw.trim())) {
    throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
  }
  return raw.trim();
}

function resolveExplicitProject(core, projectId) {
  if (!projectId) return null;
  const getter = core?.projects && typeof core.projects.get === 'function' ? core.projects : null;
  if (!getter) throw new HttpError(404, '找不到这个项目', 'project_missing');
  const project = getter.get(projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  if (project.archivedAt) throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  return project;
}

function historyRunsOf(core) {
  try {
    if (core?.store && typeof core.store.historyRuns === 'function') {
      const loaded = core.store.historyRuns({ limit: MAX_HISTORY_SCAN });
      if (Array.isArray(loaded?.runs)) return loaded.runs;
    }
    if (core?.store && typeof core.store.list === 'function') {
      const list = core.store.list(50);
      return Array.isArray(list) ? list : [];
    }
  } catch {
    /* 历史读取失败时按「无历史」处理，不阻断运行前预检 */
  }
  return [];
}

function currentBudgetView(core, project) {
  const effective = resolveEffectiveBudget({
    settings: core?.config?.settings || {},
    project: project || null,
    request: null,
  });
  return {
    policy: effective.policy,
    limits: effective.limits,
    sources: effective.sources,
    projectBudgetApplied: effective.projectBudgetApplied,
  };
}

function usageSummaryOf(core, projectId, now) {
  const store = core?.projectUsage;
  if (store && typeof store.summary === 'function') {
    try {
      return store.summary(projectId, { now });
    } catch {
      /* 落盘账本读失败时退回空摘要，不编造累计数 */
    }
  }
  return emptyUsageSummary(projectId, now);
}

/**
 * 给某次运行所属项目/工作区生成预算累计视图（GET /api/runs/:id 与工作空间复用）。
 * 没有注入累计账本（测试替身/旧调用方）时返回 null，不改变既有响应形状。
 */
// eslint-disable-next-line complexity -- 预算累计视图的归属与范围解析集中在一处。
export function scopedBudgetView(
  core,
  { projectId = '', budgetProjectId = '', workspace = '', cwd = '' } = {},
) {
  if (!core?.projectUsage || typeof core.projectUsage.summary !== 'function') return null;
  const pinned = PROJECT_ID_RE.test(String(budgetProjectId || '')) ? budgetProjectId : '';
  const explicitPinned =
    pinned && typeof core.projects?.get === 'function' ? core.projects.get(pinned) : null;
  const project = pinned
    ? explicitPinned
    : pickBudgetProject(core.projects || null, {
        projectId: typeof projectId === 'string' ? projectId : '',
        cwd: cwd || workspace || '',
      });
  const scopeProjectId =
    pinned || project?.id || (PROJECT_ID_RE.test(String(projectId || '')) ? projectId : DEFAULT_PROJECT_ID);
  const now = Date.now();
  const budget = currentBudgetView(core, project);
  const usage = usageSummaryOf(core, scopeProjectId, now);
  const scope = {
    projectId: scopeProjectId,
    name: typeof project?.name === 'string' ? project.name.slice(0, 60) : '',
    workspaceDefault: scopeProjectId === DEFAULT_PROJECT_ID,
  };
  return {
    scope,
    budget: { ...budget, scope },
    scopeKey: usage.scopeKey,
    week: usage.week,
    month: usage.month,
    remaining: {
      week: remainingFromBucket(usage.week, budget.limits),
      month: remainingFromBucket(usage.month, budget.limits),
    },
  };
}

export function createBudgetRoutes({ core }) {
  // eslint-disable-next-line complexity -- 两个只读接口按 method/pathname 线性分派。
  return async function handleBudget(req, res, { url, pathname, method }) {
    if (pathname === '/api/budget/preflight' && method === 'POST') {
      const body = await readJsonBody(req);
      if (body.harnessIds !== undefined && !Array.isArray(body.harnessIds)) {
        throw new HttpError(400, 'harnessIds 必须是数组', 'harness_ids_invalid');
      }
      const harnessIds = Array.isArray(body.harnessIds)
        ? [
            ...new Set(body.harnessIds.filter((id) => typeof id === 'string' && HARNESS_ID_RE.test(id))),
          ].slice(0, 8)
        : [];
      const projectId = normalizeProjectId(body.projectId);
      const explicitProject = resolveExplicitProject(core, projectId);
      if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== 'string') {
        throw new HttpError(400, 'cwd 必须是字符串', 'cwd_invalid');
      }
      const cwd = typeof body.cwd === 'string' && body.cwd.length <= 400 ? body.cwd.trim() : '';
      const project =
        explicitProject ||
        pickBudgetProject(core.projects || null, {
          projectId,
          cwd: cwd || explicitProject?.cwd || '',
        });
      const harnesses = harnessIds
        .map((id) => {
          try {
            return core.config?.findHarness ? core.config.findHarness(id) : { id };
          } catch {
            return { id };
          }
        })
        .filter(Boolean);
      const payload = buildPreflightPayload({
        settings: core.config?.settings || {},
        project,
        harnesses,
        usageStore: core.projectUsage || null,
        runs: historyRunsOf(core),
        input: {
          harnessIds,
          projectId,
          cwd,
          mode: typeof body.mode === 'string' ? body.mode.slice(0, 20) : '',
          workflowId: typeof body.workflowId === 'string' ? body.workflowId.slice(0, 40) : '',
          budget:
            body.budget && typeof body.budget === 'object' && !Array.isArray(body.budget)
              ? body.budget
              : null,
        },
        now: Date.now(),
      });
      sendJson(res, 200, payload);
      return true;
    }

    if (pathname === '/api/budget/usage' && method === 'GET') {
      const hinted = normalizeProjectId(url.searchParams.get('projectId') || '');
      const explicitProject = resolveExplicitProject(core, hinted);
      const cwdRaw = url.searchParams.get('cwd') || '';
      if (cwdRaw.length > 400) throw new HttpError(400, 'cwd 参数过长', 'cwd_invalid');
      const project =
        explicitProject ||
        pickBudgetProject(core.projects || null, {
          projectId: hinted,
          cwd: cwdRaw.trim(),
        });
      const scopeProjectId = project?.id || hinted || DEFAULT_PROJECT_ID;
      const budget = currentBudgetView(core, project);
      const usage = usageSummaryOf(core, scopeProjectId, Date.now());
      sendJson(res, 200, {
        budget: {
          ...budget,
          scope: {
            projectId: scopeKeyForProject(scopeProjectId).slice('project:'.length),
            name: typeof project?.name === 'string' ? project.name.slice(0, 60) : '',
            workspaceDefault:
              scopeProjectId === DEFAULT_PROJECT_ID ||
              scopeKeyForProject(scopeProjectId) === `project:${DEFAULT_PROJECT_ID}`,
          },
        },
        usage: {
          scopeKey: usage.scopeKey,
          projectId: usage.projectId,
          week: usage.week,
          month: usage.month,
          remaining: {
            week: remainingFromBucket(usage.week, budget.limits),
            month: remainingFromBucket(usage.month, budget.limits),
          },
        },
      });
      return true;
    }

    return false;
  };
}
