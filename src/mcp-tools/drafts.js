/* eslint-disable complexity -- MCP 草稿工具做权限/范围/确认门校验，分支集中便于核对。 */
import { createThreadWithPlan, getDraft, applyDraftPatch, runDraft } from '../drafts/service.js';
import { authorizeCwd } from '../security.js';
import { projectAllowed, scopeAllows, checkWorkspaceAccess, checkQuota } from '../mcp-permissions.js';
import { projectOwnerForCwd } from '../projects.js';

const safe = (error) => ({ message: String(error?.message || error), code: error?.code || 'error' });

/** 与 dispatch/workflow 一致：草稿工具也受客户端项目白名单与工作区收窄约束。 */
function workspaceAllowed(core, profile, cwd) {
  if (!cwd) return true;
  let real = '';
  try {
    real = authorizeCwd(cwd, core?.config?.settings?.workspaceRoots || []).real;
  } catch {
    return false;
  }
  const gate = checkWorkspaceAccess(profile, real, (r, list) => {
    try {
      return authorizeCwd(r, list).root;
    } catch {
      return null;
    }
  });
  return gate.ok === true;
}

function collectHarnessIds(value, ids, key = '') {
  const add = (v) => {
    if (typeof v === 'string' && v.trim()) ids.add(v.trim());
  };
  if (typeof value === 'string') {
    if (/harness|synthesizer|reviewer|judge/i.test(key) || key === 'reviewer' || key === 'finalSynthesizer') {
      add(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && /harness|participants|order/i.test(key)) add(item);
      else collectHarnessIds(item, ids, key);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectHarnessIds(v, ids, k);
  }
}

/** 收集草稿里所有可能触发 Harness 的引用（含子工作流模板内的执行者）。 */
function draftHarnessIds(core, draft, seen = new Set()) {
  const ids = new Set();
  for (const id of draft?.defaults?.harnesses || []) {
    if (typeof id === 'string' && id.trim()) ids.add(id.trim());
  }
  collectHarnessIds({ graph: draft?.graph?.tasks, params: draft?.params, defaults: draft?.defaults }, ids);
  for (const node of draft?.graph?.tasks || []) {
    if (node?.kind !== 'subflow' || !node.templateId) continue;
    if (seen.has(node.templateId) || seen.size > 16) continue;
    seen.add(node.templateId);
    let template = null;
    try {
      template = core?.workflows?.get?.(node.templateId) || null;
    } catch {
      template = null;
    }
    if (!template) continue;
    for (const id of template.defaults?.harnesses || []) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
    collectHarnessIds({ graph: template.graph?.tasks }, ids);
    for (const id of draftHarnessIds(core, template, seen)) ids.add(id);
  }
  return [...ids];
}

/** 受限客户端允许的 Harness 列表；通配/未限制返回 null。 */
export function allowedHarnessIdsFor(core, profile) {
  const allowHarnesses = profile?.allow?.harnesses;
  if (!Array.isArray(allowHarnesses)) return null;
  const roster = [
    ...(core?.config?.mergeHarnesses?.() || []).map((x) => (x.merged || x).id),
    ...(core?.config?.listHarnesses?.() || []).map((m) => m?.id),
  ].filter(Boolean);
  return [...new Set(roster.filter((id) => scopeAllows(allowHarnesses, id)))];
}

function draftScopeMessage(core, profile, draft) {
  const projectId = draft?.target?.projectId || '';
  if (!projectAllowed(profile?.allow?.projects, projectId)) {
    return {
      message: projectId
        ? `客户端 ${profile.id} 不允许访问项目：${projectId}`
        : `客户端 ${profile.id} 只能访问指定项目，不能操作不属于任何项目的草稿。`,
      code: 'project_forbidden',
    };
  }
  const cwd = draft?.target?.cwd || '';
  if (!workspaceAllowed(core, profile, cwd)) {
    return { message: `客户端 ${profile.id} 不允许在工作目录 ${cwd} 下操作。`, code: 'cwd_forbidden' };
  }
  for (const id of draftHarnessIds(core, draft)) {
    if (!scopeAllows(profile?.allow?.harnesses, id)) {
      return { message: `客户端 ${profile.id} 不允许调用 Harness：${id}`, code: 'harness_forbidden' };
    }
  }
  return null;
}

function quotaDenied(quota, profile) {
  if (!quota || typeof quota.usage !== 'function') return null;
  const verdict = checkQuota(profile, quota.usage(profile.id) || { active: 0, recent: 0 });
  return verdict.ok ? null : verdict;
}

function jsonDone(done, value, code = 'ok') {
  return done(JSON.stringify(value, null, 2), false, code);
}

export async function threadsCreateTool(ctx) {
  const { args, core, done, setProject, profile, quota } = ctx;
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
    return done('缺少 prompt。', true, 'prompt_required');
  }
  try {
    const quotaGate = quotaDenied(quota, profile);
    if (quotaGate) return done(`创建草稿失败：${quotaGate.message}`, true, quotaGate.code);
    const allowHarnesses = profile?.allow?.harnesses;
    const requested = Array.isArray(args.harnesses)
      ? [...new Set(args.harnesses.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))]
      : [];
    for (const id of requested) {
      if (!scopeAllows(allowHarnesses, id)) {
        return done(
          `创建草稿失败：客户端 ${profile.id} 不允许调用 Harness：${id}`,
          true,
          'harness_forbidden',
        );
      }
    }
    let allowedHarnessIds = null;
    if (Array.isArray(allowHarnesses)) {
      allowedHarnessIds = allowedHarnessIdsFor(core, profile);
      if (!allowedHarnessIds.length) {
        return done(`创建草稿失败：客户端 ${profile.id} 没有可用的 Harness。`, true, 'harness_forbidden');
      }
    }
    const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
    if (!projectAllowed(profile?.allow?.projects, projectId)) {
      return done(
        projectId
          ? `创建草稿失败：客户端 ${profile.id} 不允许访问项目：${projectId}`
          : `创建草稿失败：客户端 ${profile.id} 只能访问指定项目，不能创建不属于任何项目的草稿。`,
        true,
        'project_forbidden',
      );
    }
    const project = projectId ? core.projects?.get?.(projectId) : null;
    if (projectId && !project) return done('创建草稿失败：找不到这个项目。', true, 'project_missing');
    if (project?.archivedAt) return done('创建草稿失败：这个项目已归档。', true, 'project_archived');
    const globalRoots = core?.config?.settings?.workspaceRoots || [];
    const roots = project ? core.projects?.rootsFor?.(project, globalRoots) || globalRoots : globalRoots;
    const targetCwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : project?.cwd || roots[0] || '';
    let realCwd = '';
    try {
      realCwd = authorizeCwd(targetCwd, roots).real;
    } catch (error) {
      return done(`创建草稿失败：${String(error?.message || error)}`, true, error?.code || 'cwd_forbidden');
    }
    const owner = project ? null : projectOwnerForCwd(core.projects, realCwd, globalRoots);
    if (owner?.archivedAt) return done('创建草稿失败：这个项目已归档。', true, 'project_archived');
    const effectiveProject = project || owner;
    if (!projectAllowed(profile?.allow?.projects, effectiveProject?.id || '')) {
      return done(
        effectiveProject?.id
          ? `创建草稿失败：客户端 ${profile.id} 不允许访问项目：${effectiveProject.id}`
          : `创建草稿失败：客户端 ${profile.id} 只能访问指定项目，不能创建不属于任何项目的草稿。`,
        true,
        'project_forbidden',
      );
    }
    if (!workspaceAllowed(core, profile, realCwd)) {
      return done(
        `创建草稿失败：客户端 ${profile.id} 不允许在工作目录 ${realCwd} 下操作。`,
        true,
        'cwd_forbidden',
      );
    }
    const created = await createThreadWithPlan(
      core,
      {
        prompt: args.prompt,
        harnessIds: requested,
        cwd: realCwd,
        ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
        ...(typeof args.mode === 'string' ? { mode: args.mode } : {}),
      },
      allowedHarnessIds ? { allowedHarnessIds } : {},
    );
    if (created.draft?.target?.projectId) setProject(created.draft.target.projectId);
    return jsonDone(
      done,
      { thread: created.thread, turn: created.turn, draft: created.draft, plan: created.plan },
      'draft_created',
    );
  } catch (error) {
    return done(`创建草稿失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function draftGetTool(ctx) {
  const { args, core, done, profile } = ctx;
  try {
    const detail = getDraft(core, args.draftId, { preview: args.preview === true });
    const denied = draftScopeMessage(core, profile, detail.draft);
    if (denied) return done(`读取草稿失败：${denied.message}`, true, denied.code);
    return jsonDone(done, detail);
  } catch (error) {
    return done(`读取草稿失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function draftApplyPatchTool(ctx) {
  const { args, core, done, profile } = ctx;
  try {
    const current = getDraft(core, args.draftId).draft;
    const denied = draftScopeMessage(core, profile, current);
    if (denied) return done(`改图失败：${denied.message}`, true, denied.code);
    if (Array.isArray(args.ops)) {
      const touched = new Set();
      collectHarnessIds(args.ops, touched);
      for (const id of touched) {
        if (!scopeAllows(profile?.allow?.harnesses, id)) {
          return done(`改图失败：客户端 ${profile.id} 不允许调用 Harness：${id}`, true, 'harness_forbidden');
        }
      }
    }
    const body = {
      baseRevision: args.baseRevision,
      mode: args.mode === 'apply' ? 'apply' : 'preview',
      ...(Array.isArray(args.ops) ? { ops: args.ops } : {}),
      ...(typeof args.instruction === 'string' ? { instruction: args.instruction } : {}),
      ...(args.target === 'new-draft' ? { target: 'new-draft' } : {}),
      ...(args.riskAck === true ? { riskAck: true } : {}),
      ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {}),
    };
    const result = await applyDraftPatch(core, args.draftId, body);
    return jsonDone(done, result, result.ok === false ? result.code || 'patch_invalid' : 'ok');
  } catch (error) {
    return done(`改图失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function draftConfirmRunTool(ctx) {
  const { args, core, done, setRun, quota, profile } = ctx;
  if (args.confirm !== true) {
    return done('确认运行需要显式 confirm: true。', true, 'confirm_required');
  }
  try {
    const draft = getDraft(core, args.draftId).draft;
    const denied = draftScopeMessage(core, profile, draft);
    if (denied) return done(`确认运行失败：${denied.message}`, true, denied.code);
    const quotaGate = quotaDenied(quota, profile);
    if (quotaGate) return done(`确认运行失败：${quotaGate.message}`, true, quotaGate.code);
    const revision = args.confirmedRevision !== undefined ? Number(args.confirmedRevision) : draft.revision;
    const allowedHarnessIds = allowedHarnessIdsFor(core, profile);
    const result = await runDraft(
      core,
      args.draftId,
      {
        confirmedRevision: revision,
        confirm: true,
        ...(typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
      },
      {
        idempotencyKey: typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '',
        ...(allowedHarnessIds ? { allowedHarnessIds } : {}),
      },
    );
    if (result.run?.id) {
      setRun(result.run);
      quota?.track?.(ctx.profile?.id || profile?.id, result.run.id);
    }
    return jsonDone(done, result, result.reused ? 'idempotent_replay' : 'accepted');
  } catch (error) {
    return done(`确认运行失败：${safe(error).message}`, true, safe(error).code);
  }
}

export const DRAFT_TOOLS = {
  icolink_threads_create: threadsCreateTool,
  icolink_draft_get: draftGetTool,
  icolink_draft_apply_patch: draftApplyPatchTool,
  icolink_draft_confirm_run: draftConfirmRunTool,
};
