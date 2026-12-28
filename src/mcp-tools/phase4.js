/* eslint-disable complexity -- Phase 4 MCP 工具做权限/范围/确认门校验，分支集中便于核对。 */
/**
 * Phase 4 MCP 工具：只读 threads/drafts/automations/inbox + 高权限运行/自动化/节点/收件箱操作。
 * 所有写工具复用同一 service 层，并受权限动作、范围/项目/工作区、配额、确认门与审计约束。
 */
import { authorizeCwd } from '../security.js';
import {
  projectAllowed,
  scopeAllows,
  checkWorkspaceAccess,
  checkQuota,
  workflowActionAllowed,
  workflowAllowed,
  workflowProjectAllowed,
} from '../mcp-permissions.js';
import { listInbox, parseInboxItemId, resolveInboxItem } from '../inbox/service.js';
import { fireAutomation, getAutomation, listAutomations } from '../automations/service.js';
import { approveNode, reassignNode, rerunNode, steerNode } from '../nodes/service.js';
import { publicThread } from '../drafts/sanitize.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { prepareWorkflowRun } from '../workflows/launch.js';
import { checkWorkflowAuditPreflight } from './workflows.js';

const safe = (error) => ({ message: String(error?.message || error), code: error?.code || 'error' });
const safeText = (value, max = 200) => String(value || '').slice(0, max);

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

function quotaDenied(quota, profile) {
  if (!quota || typeof quota.usage !== 'function') return null;
  const verdict = checkQuota(profile, quota.usage(profile.id) || { active: 0, recent: 0 });
  return verdict.ok ? null : verdict;
}

function jsonDone(done, value, code = 'ok') {
  return done(JSON.stringify(value, null, 2), false, code);
}

/** 高权限写操作审计预检：写不进去就拒绝执行（与 workflow_run 同口径）。 */
function auditPreflight(ctx, tool, action, projectId = '', runId = '') {
  if (!ctx.audit) return '';
  try {
    return checkWorkflowAuditPreflight(ctx, {
      clientId: ctx.profile?.id || '',
      tool,
      action,
      runId,
      projectId,
      ok: true,
      code: 'ok',
    });
  } catch (error) {
    return String(error?.message || error || '审计写入失败');
  }
}

function runHarnesses(run) {
  const set = new Set();
  for (const h of Array.isArray(run?.harnessIds) ? run.harnessIds : []) {
    if (typeof h === 'string' && h) set.add(h);
  }
  for (const task of run?.graph?.tasks || []) {
    for (const key of ['assignedHarness', 'harness', 'reviewer']) {
      if (typeof task?.[key] === 'string' && task[key]) set.add(task[key]);
    }
    if (typeof task?.retryPolicy?.fallbackHarness === 'string' && task.retryPolicy.fallbackHarness) {
      set.add(task.retryPolicy.fallbackHarness);
    }
  }
  return [...set];
}

function runScopeDenied(core, profile, run) {
  if (!projectAllowed(profile?.allow?.projects, run.projectId || '')) {
    return {
      error: `客户端 ${profile.id} 不允许访问项目：${run.projectId || '(无)'}`,
      code: 'project_forbidden',
    };
  }
  if (
    run.workflowId &&
    (!workflowAllowed(profile, run.workflowId) || !workflowProjectAllowed(profile, run.projectId || ''))
  ) {
    return { error: `客户端 ${profile.id} 不允许运行工作流：${run.workflowId}`, code: 'workflow_forbidden' };
  }
  if (!workspaceAllowed(core, profile, run.cwd || '')) {
    return { error: `客户端 ${profile.id} 不允许访问该工作目录。`, code: 'cwd_forbidden' };
  }
  for (const h of runHarnesses(run)) {
    if (!scopeAllows(profile?.allow?.harnesses, h)) {
      return { error: `客户端 ${profile.id} 不允许调用 Harness：${h}`, code: 'harness_forbidden' };
    }
  }
  return null;
}

function projectParam(core, profile, args) {
  if (args.projectId !== undefined && args.projectId !== null && typeof args.projectId !== 'string') {
    return { error: '项目 id 必须是字符串。', code: 'project_id_invalid' };
  }
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
    return { error: '项目 id 格式不正确。', code: 'project_id_invalid' };
  }
  if (!projectAllowed(profile?.allow?.projects, projectId)) {
    return {
      error: `客户端 ${profile.id} 不允许访问项目：${projectId || '(无)'}`,
      code: 'project_forbidden',
    };
  }
  return { projectId };
}

function runScope(core, profile, runId, projectId = '') {
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(id)) {
    return { error: 'runId 格式不正确。', code: 'run_id_invalid' };
  }
  const run = core.store?.get?.(id) || null;
  if (!run) return { error: '找不到这次运行。', code: 'run_missing' };
  if (projectId && run.projectId && projectId !== run.projectId) {
    return { error: '这次运行不属于该项目。', code: 'project_mismatch' };
  }
  const denied = runScopeDenied(core, profile, run);
  if (denied) return denied;
  return { run };
}

export async function threadsListTool(ctx) {
  const { args, core, profile, done } = ctx;
  const project = projectParam(core, profile, args);
  if (project.error) return done(project.error, true, project.code);
  const limitRaw = Number(args.limit ?? 20);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 20;
  const filter = typeof args.filter === 'string' ? args.filter : 'all';
  if (!['all', 'active', 'automation', 'archived'].includes(filter)) {
    return done('filter 不合法。', true, 'filter_invalid');
  }
  try {
    let items = (core.threads?.list?.() || []).map((t) => ({
      id: t.id,
      title: safeText(t.title, 80),
      latestTurn: Number(t.latestTurn) || 1,
      turnCount: Array.isArray(t.turns) ? t.turns.length : 0,
      projectId: t.projectId || '',
      origin: t.origin || { kind: 'user' },
      archivedAt: t.archivedAt || null,
      updatedAt: t.updatedAt || '',
      createdAt: t.createdAt || '',
    }));
    if (project.projectId) items = items.filter((t) => t.projectId === project.projectId);
    if (filter === 'automation')
      items = items.filter((t) => t.origin?.kind === 'automation' && !t.archivedAt);
    else if (filter === 'archived') items = items.filter((t) => t.archivedAt);
    else if (filter === 'active') items = items.filter((t) => !t.archivedAt);
    items = items.filter((t) => projectAllowed(profile?.allow?.projects, t.projectId || ''));
    items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return jsonDone(done, {
      clientId: profile.id,
      count: Math.min(items.length, limit),
      threads: items.slice(0, limit),
    });
  } catch (error) {
    return done(`读取会话列表失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function threadsGetTool(ctx) {
  const { args, core, profile, done } = ctx;
  const id = typeof args.threadId === 'string' ? args.threadId.trim() : '';
  if (!/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(id)) {
    return done('threadId 格式不正确。', true, 'thread_id_invalid');
  }
  try {
    const thread = core.threads?.get?.(id);
    if (!thread) {
      // 旧线程从运行派生只读摘要
      const run = core.store?.get?.(id) || null;
      if (!run) return done('找不到这个会话。', true, 'thread_missing');
      if (!projectAllowed(profile?.allow?.projects, run.projectId || '')) {
        return done('不允许访问这个项目的会话。', true, 'project_forbidden');
      }
      if (!workspaceAllowed(core, profile, run.cwd || '')) {
        return done('不允许访问该工作目录。', true, 'cwd_forbidden');
      }
      return jsonDone(done, {
        thread: {
          id: run.threadId || run.id,
          title: safeText(run.workflowName || run.origin?.automationName || '旧会话', 80),
          legacy: true,
          origin: run.origin || { kind: 'user' },
          latestTurn: Number(run.turn) || 1,
        },
        turns: [{ turn: Number(run.turn) || 1, runId: run.id, state: run.state, draftId: null }],
      });
    }
    if (!projectAllowed(profile?.allow?.projects, thread.projectId || '')) {
      return done('不允许访问这个项目的会话。', true, 'project_forbidden');
    }
    if (!workspaceAllowed(core, profile, thread.cwd || '')) {
      return done('不允许访问该工作目录。', true, 'cwd_forbidden');
    }
    const drafts = (core.drafts?.list?.() || [])
      .filter((d) => d.threadId === thread.id)
      .slice(0, 10)
      .map((d) => ({ id: d.id, revision: d.revision, title: safeText(d.title, 80), status: d.status || '' }));
    return jsonDone(done, { thread: publicThread(thread), drafts });
  } catch (error) {
    return done(`读取会话失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function automationsListTool(ctx) {
  const { args, core, profile, done } = ctx;
  const project = projectParam(core, profile, args);
  if (project.error) return done(project.error, true, project.code);
  try {
    const data = listAutomations(core, { projectId: project.projectId, enabled: args.enabled });
    const automations = data.automations.filter((a) =>
      projectAllowed(profile?.allow?.projects, a.projectId || ''),
    );
    return jsonDone(done, { clientId: profile.id, count: automations.length, automations });
  } catch (error) {
    return done(`读取自动化列表失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function automationsFireTool(ctx) {
  const { args, core, profile, done, quota } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const id = typeof args.automationId === 'string' ? args.automationId.trim() : '';
  if (!/^trg_[a-z0-9]{8,16}$/.test(id))
    return done('automationId 格式不正确。', true, 'automation_id_invalid');
  try {
    const detail = getAutomation(core, id);
    const automation = detail.automation;
    if (!automation.enabled && args.manual !== true) {
      // 自动化 MCP 触发等价手动立即运行：允许暂停状态但需显式 manual:true
      return done('这个自动化已暂停；若要立即运行请显式传 manual: true。', true, 'trigger_disabled');
    }
    if (!projectAllowed(profile?.allow?.projects, automation.projectId || '')) {
      return done(
        `客户端 ${profile.id} 不允许访问项目：${automation.projectId || '(无)'}`,
        true,
        'project_forbidden',
      );
    }
    const raw = core.triggers?.get?.(id);
    if (!raw) return done('找不到这个自动化。', true, 'trigger_missing');
    const workflowId = raw.workflowId || automation.workflowId;
    if (
      !workflowActionAllowed(profile, 'workflow:run') ||
      !workflowAllowed(profile, workflowId) ||
      !workflowProjectAllowed(profile, raw.projectId || automation.projectId || '')
    ) {
      return done(`客户端 ${profile.id} 不允许运行工作流：${workflowId}`, true, 'workflow_forbidden');
    }
    const template = core.workflows?.get?.(workflowId);
    if (!template) return done(`绑定的模板不存在：${workflowId}`, true, 'trigger_invalid');
    // 用与真正启动相同的 prepareWorkflowRun 解析子工作流展开/参数/沙箱/预算，再检查实际执行范围。
    let prepared;
    try {
      prepared = prepareWorkflowRun(core, template, {
        params: raw.params || {},
        ...(raw.projectId || automation.projectId
          ? { projectId: raw.projectId || automation.projectId }
          : {}),
        ...(raw.cwd ? { cwd: raw.cwd } : {}),
        ...(Array.isArray(raw.harnesses) && raw.harnesses.length ? { harnesses: raw.harnesses } : {}),
        ...(raw.budget ? { budget: raw.budget } : {}),
      });
    } catch (error) {
      return done(`自动化无法运行：${safe(error).message}`, true, safe(error).code || 'trigger_blocked');
    }
    const effectiveProjectId = prepared.projectId || raw.projectId || automation.projectId || '';
    if (
      !projectAllowed(profile?.allow?.projects, effectiveProjectId) ||
      !workflowProjectAllowed(profile, effectiveProjectId)
    ) {
      return done(
        `客户端 ${profile.id} 不允许访问项目：${effectiveProjectId || '(无)'}`,
        true,
        'project_forbidden',
      );
    }
    if (!prepared.cwd || !workspaceAllowed(core, profile, prepared.cwd)) {
      return done(`客户端 ${profile.id} 不允许访问该工作目录。`, true, 'cwd_forbidden');
    }
    const mode = typeof prepared.mode === 'string' && prepared.mode ? prepared.mode : 'lead';
    if (!scopeAllows(profile?.allow?.modes, mode)) {
      return done(`客户端 ${profile.id} 不允许使用协作模式：${mode}`, true, 'mode_forbidden');
    }
    const harnessIds = new Set();
    for (const h of prepared.harnessIds || []) if (typeof h === 'string' && h) harnessIds.add(h);
    for (const tasks of [prepared.graph?.tasks, prepared.design?.tasks]) {
      for (const node of Array.isArray(tasks) ? tasks : []) {
        for (const key of ['assignedHarness', 'harness', 'reviewer', 'fallbackHarness']) {
          if (typeof node?.[key] === 'string' && node[key]) harnessIds.add(node[key]);
        }
        if (typeof node?.retryPolicy?.fallbackHarness === 'string' && node.retryPolicy.fallbackHarness) {
          harnessIds.add(node.retryPolicy.fallbackHarness);
        }
        for (const id of Array.isArray(node?.harnessFallbacks) ? node.harnessFallbacks : []) {
          if (typeof id === 'string' && id) harnessIds.add(id);
        }
      }
    }
    for (const harnessId of harnessIds) {
      if (!scopeAllows(profile?.allow?.harnesses, harnessId)) {
        return done(`客户端 ${profile.id} 不允许调用 Harness：${harnessId}`, true, 'harness_forbidden');
      }
    }
    const quotaGate = quotaDenied(quota, profile);
    if (quotaGate) return done(`触发失败：${quotaGate.message}`, true, quotaGate.code);
    ctx.setProject?.(effectiveProjectId);
    const auditErr = auditPreflight(ctx, 'icolink_automations_fire', 'dispatch', effectiveProjectId);
    if (auditErr) return done(`审计记录失败，已拒绝触发：${auditErr}`, true, 'audit_failed');
    const result = await fireAutomation(core, id, {
      manual: args.manual === true,
      eventId: typeof args.eventId === 'string' ? args.eventId : '',
      reason: typeof args.reason === 'string' && args.reason ? args.reason : 'MCP 触发',
      dedupeSec: 600,
    });
    if (result.skipped) {
      if (result.reasonCode === 'trigger_deduped' || result.reasonCode === 'trigger_duplicate_event') {
        return jsonDone(
          done,
          { ok: true, reused: true, skipped: true, automationId: id },
          'idempotent_replay',
        );
      }
      return done(
        `这次没有启动：${result.reason}${result.code ? `（${result.code}）` : ''}`,
        true,
        result.code || 'trigger_blocked',
      );
    }
    quota?.track?.(profile.id, result.run.id);
    ctx.setRun?.(result.run);
    ctx.setProject?.(effectiveProjectId);
    return jsonDone(
      done,
      {
        ok: true,
        automationId: id,
        runId: result.run.id,
        threadId: result.run.threadId || result.run.id,
        state: result.run.state,
      },
      'accepted',
    );
  } catch (error) {
    return done(`触发自动化失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function inboxListTool(ctx) {
  const { args, core, profile, done } = ctx;
  const project = projectParam(core, profile, args);
  if (project.error) return done(project.error, true, project.code);
  try {
    const data = listInbox(core, {
      state: typeof args.state === 'string' ? args.state : 'pending',
      kind: typeof args.kind === 'string' ? args.kind : '',
      projectId: project.projectId,
      limit: args.limit,
      cursor: args.cursor,
    });
    const items = [];
    for (const item of data.items) {
      if (!projectAllowed(profile?.allow?.projects, item.projectId || '')) continue;
      if (item.runId) {
        const run = core.store?.get?.(item.runId);
        if (run && !workspaceAllowed(core, profile, run.cwd || '')) continue;
      }
      items.push(item);
    }
    return jsonDone(done, {
      clientId: profile.id,
      items,
      countsByKind: data.countsByKind,
      pending: data.pending,
      nextCursor: data.nextCursor,
    });
  } catch (error) {
    return done(`读取收件箱失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function inboxResolveTool(ctx) {
  const { args, core, profile, done } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
  const parsed = parseInboxItemId(itemId);
  if (!parsed) return done('收件箱条目 ID 不合法。', true, 'inbox_item_invalid');
  try {
    // 范围检查不依赖分页列表：直接按解析出的 runId / automationId 查来源，找不到即拒绝（fail-closed）。
    let scopeProjectId = '';
    if (parsed.kind === 'automation_failure') {
      const raw = core.triggers?.get?.(parsed.runId);
      if (!raw) return done('收件箱条目不存在或已失效。', true, 'inbox_item_missing');
      scopeProjectId = raw.projectId || '';
      if (!projectAllowed(profile?.allow?.projects, scopeProjectId)) {
        return done(
          `客户端 ${profile.id} 不允许访问项目：${scopeProjectId || '(无)'}`,
          true,
          'project_forbidden',
        );
      }
      const project = scopeProjectId ? core.projects?.get?.(scopeProjectId) : null;
      const roots =
        project && typeof core.projects?.rootsFor === 'function'
          ? core.projects.rootsFor(project, core.config?.settings?.workspaceRoots || [])
          : core.config?.settings?.workspaceRoots || [];
      const effectiveCwd = raw.cwd || project?.cwd || roots[0] || '';
      if (!effectiveCwd || !workspaceAllowed(core, profile, effectiveCwd)) {
        return done(`客户端 ${profile.id} 不允许访问该工作目录。`, true, 'cwd_forbidden');
      }
      ctx.setProject?.(scopeProjectId);
    } else {
      const run = core.store?.get?.(parsed.runId) || readSanitizedRun(core.store, parsed.runId);
      if (!run) return done('收件箱条目不存在或已失效。', true, 'inbox_item_missing');
      scopeProjectId = run.projectId || '';
      const denied = runScopeDenied(core, profile, run);
      if (denied) return done(denied.error, true, denied.code);
      ctx.setProject?.(scopeProjectId);
      ctx.setRun?.({ id: parsed.runId, projectId: scopeProjectId });
    }
    const auditErr = auditPreflight(
      ctx,
      'icolink_inbox_resolve',
      'dispatch',
      scopeProjectId,
      parsed.kind === 'automation_failure' ? '' : parsed.runId,
    );
    if (auditErr) return done(`审计记录失败，已拒绝处置：${auditErr}`, true, 'audit_failed');
    const result = await resolveInboxItem(core, itemId, {
      action: typeof args.action === 'string' ? args.action : '',
      note: typeof args.note === 'string' ? args.note : '',
      ...(args.limits && typeof args.limits === 'object' ? { limits: args.limits } : {}),
      ...(typeof args.content === 'string' ? { content: args.content } : {}),
    });
    if (result.runId) ctx.setRun?.({ id: result.runId, projectId: scopeProjectId });
    return jsonDone(done, result, result.reused ? 'idempotent_replay' : 'ok');
  } catch (error) {
    return done(`处置收件箱失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function nodesDecideTool(ctx) {
  const { args, core, profile, done } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const scoped = runScope(core, profile, args.runId);
  if (scoped.error) return done(scoped.error, true, scoped.code);
  const auditErr = auditPreflight(
    ctx,
    'icolink_nodes_decide',
    'dispatch',
    scoped.run.projectId || '',
    scoped.run.id,
  );
  if (auditErr) return done(`审计记录失败，已拒绝执行：${auditErr}`, true, 'audit_failed');
  try {
    const decision = args.decision === 'reject' ? 'reject' : 'approve';
    const result = approveNode(
      core,
      args.runId,
      args.nodeId,
      decision,
      typeof args.note === 'string' ? args.note : '',
    );
    ctx.setRun?.(result.run || scoped.run);
    return jsonDone(done, {
      ok: true,
      reused: result.reused === true,
      approval: result.approval,
      runId: (result.run || scoped.run).id,
      state: (result.run || scoped.run).state,
    });
  } catch (error) {
    return done(`节点审批失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function nodesRerunTool(ctx) {
  const { args, core, profile, done, quota } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const scoped = runScope(core, profile, args.runId);
  if (scoped.error) return done(scoped.error, true, scoped.code);
  const harnessIds = Array.isArray(args.harnessIds)
    ? args.harnessIds.filter((h) => typeof h === 'string').slice(0, 8)
    : [];
  const runHarnesses = new Set(Array.isArray(scoped.run.harnessIds) ? scoped.run.harnessIds : []);
  for (const task of scoped.run.graph?.tasks || []) {
    for (const key of ['assignedHarness', 'harness', 'reviewer']) {
      if (typeof task?.[key] === 'string' && task[key]) runHarnesses.add(task[key]);
    }
  }
  for (const h of harnessIds) {
    if (!scopeAllows(profile?.allow?.harnesses, h)) {
      return done(`客户端 ${profile.id} 不允许调用 Harness：${h}`, true, 'harness_forbidden');
    }
  }
  for (const h of runHarnesses) {
    if (!scopeAllows(profile?.allow?.harnesses, h)) {
      return done(`客户端 ${profile.id} 不允许调用 Harness：${h}`, true, 'harness_forbidden');
    }
  }
  const quotaGate = quotaDenied(quota, profile);
  if (quotaGate) return done(`节点重跑失败：${quotaGate.message}`, true, quotaGate.code);
  const auditErr = auditPreflight(
    ctx,
    'icolink_nodes_rerun',
    'dispatch',
    scoped.run.projectId || '',
    scoped.run.id,
  );
  if (auditErr) return done(`审计记录失败，已拒绝执行：${auditErr}`, true, 'audit_failed');
  try {
    const result = await rerunNode(core, args.runId, args.nodeId, {
      note: typeof args.note === 'string' ? args.note : '',
      harnessIds,
    });
    ctx.setRun?.(result.run);
    quota?.track?.(profile.id, result.run.id);
    return jsonDone(done, { ok: true, runId: result.run.id, state: result.run.state }, 'accepted');
  } catch (error) {
    return done(`节点重跑失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function nodesReassignTool(ctx) {
  const { args, core, profile, done } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const scoped = runScope(core, profile, args.runId);
  if (scoped.error) return done(scoped.error, true, scoped.code);
  const harnessId = typeof args.harnessId === 'string' ? args.harnessId.trim() : '';
  if (!scopeAllows(profile?.allow?.harnesses, harnessId)) {
    return done(`客户端 ${profile.id} 不允许调用 Harness：${harnessId}`, true, 'harness_forbidden');
  }
  const auditErr = auditPreflight(
    ctx,
    'icolink_nodes_reassign',
    'dispatch',
    scoped.run.projectId || '',
    scoped.run.id,
  );
  if (auditErr) return done(`审计记录失败，已拒绝执行：${auditErr}`, true, 'audit_failed');
  try {
    const result = reassignNode(
      core,
      args.runId,
      args.nodeId,
      harnessId,
      typeof args.note === 'string' ? args.note : '',
    );
    ctx.setRun?.(result.run);
    return jsonDone(done, {
      ok: true,
      runId: result.run.id,
      nodeId: result.nodeId,
      harnessId: result.harnessId,
    });
  } catch (error) {
    return done(`节点改派失败：${safe(error).message}`, true, safe(error).code);
  }
}

export async function nodesSteerTool(ctx) {
  const { args, core, profile, done } = ctx;
  if (args?.confirm !== true) return done('高权限操作需要显式 confirm: true。', true, 'confirm_required');
  const scoped = runScope(core, profile, args.runId);
  if (scoped.error) return done(scoped.error, true, scoped.code);
  const auditErr = auditPreflight(
    ctx,
    'icolink_nodes_steer',
    'dispatch',
    scoped.run.projectId || '',
    scoped.run.id,
  );
  if (auditErr) return done(`审计记录失败，已拒绝执行：${auditErr}`, true, 'audit_failed');
  try {
    const result = steerNode(core, args.runId, args.nodeId, args.text);
    ctx.setRun?.(result.run);
    return jsonDone(done, { ok: true, runId: result.run.id, steer: result.steer });
  } catch (error) {
    return done(`节点插话失败：${safe(error).message}`, true, safe(error).code);
  }
}

export const PHASE4_TOOLS = {
  icolink_threads_list: threadsListTool,
  icolink_thread_get: threadsGetTool,
  icolink_automations_list: automationsListTool,
  icolink_automations_fire: automationsFireTool,
  icolink_inbox_list: inboxListTool,
  icolink_inbox_resolve: inboxResolveTool,
  icolink_nodes_decide: nodesDecideTool,
  icolink_nodes_rerun: nodesRerunTool,
  icolink_nodes_reassign: nodesReassignTool,
  icolink_nodes_steer: nodesSteerTool,
};
