/**
 * 工作流级 MCP 工具（批次 D）。
 *
 * 三个工具都复用现有工作流入口：列表读取 WorkflowStore；预演与运行都调用
 * `workflows/launch.js` 的 `prepareWorkflowRun` / `previewWorkflowRun`，不另起
 * 一套校验，也不绕过项目、工作区、Harness、预算、配额、幂等与审计闸门。
 */

import { authorizeCwd, HttpError } from '../security.js';
import { redactBoundedText, redactValue } from '../redact-value.js';
import { clampInt } from '../util.js';
import {
  McpAuditLog,
  checkQuota,
  checkWorkspaceAccess,
  scopeAllows,
  workflowAllowed,
  workflowIdValid,
  workflowProjectAllowed,
} from '../mcp-permissions.js';
import { fingerprintWorkflow, idempotencyKeyValid } from '../mcp-idempotency.js';
import { prepareWorkflowRun, previewWorkflowRun } from '../workflows/launch.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { createThreadWithPlan, runDraft } from '../drafts/service.js';

const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const MAX_LIST = 50;

function safeText(value, max) {
  return redactBoundedText(value, max);
}

function projectIdOf(args) {
  if (args.projectId !== undefined && args.projectId !== null && typeof args.projectId !== 'string') {
    return { error: '项目 id 必须是字符串。', code: 'project_id_invalid' };
  }
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  if (projectId && !PROJECT_ID_RE.test(projectId)) {
    return { error: '项目 id 不合法。', code: 'project_id_invalid' };
  }
  return { projectId };
}

function paramsOf(args) {
  if (args.params === undefined || args.params === null) return { params: {} };
  if (typeof args.params !== 'object' || Array.isArray(args.params)) {
    return { error: 'params 必须是一个对象。', code: 'workflow_param_invalid' };
  }
  return { params: args.params };
}

function projectDenied(profile, projectId) {
  const message = projectId
    ? `客户端 ${profile.id} 不允许访问项目：${projectId}`
    : `客户端 ${profile.id} 只能访问指定项目，不能运行不属于任何项目的工作流。`;
  return { ok: false, error: message, code: 'project_forbidden', message };
}

function harnessIdsOf(prepared) {
  const out = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) out.add(value.trim());
  };
  for (const id of Array.isArray(prepared.harnessIds) ? prepared.harnessIds : []) add(id);
  for (const task of Array.isArray(prepared.graph?.tasks) ? prepared.graph.tasks : []) {
    add(task?.assignedHarness);
    add(task?.harness);
    add(task?.reviewer);
    add(task?.fallbackHarness);
    add(task?.retryPolicy?.fallbackHarness);
    if (Array.isArray(task?.harnessFallbacks)) for (const id of task.harnessFallbacks) add(id);
  }
  return [...out];
}

/** 与 dispatch 同一套范围检查，但作用在 prepare 之后算出的真实目标上。 */
function checkPreparedAccess(profile, prepared) {
  const projectId = typeof prepared.projectId === 'string' ? prepared.projectId : '';
  if (!workflowProjectAllowed(profile, projectId)) return projectDenied(profile, projectId);
  const cwd = typeof prepared.cwd === 'string' ? prepared.cwd : '';
  if (!cwd) {
    return { ok: false, code: 'cwd_forbidden', message: '工作流没有可用的工作目录。' };
  }
  const ws = checkWorkspaceAccess(profile, cwd, (real, list) => {
    try {
      return authorizeCwd(real, list).root;
    } catch {
      return null;
    }
  });
  if (!ws.ok) return ws;
  for (const id of harnessIdsOf(prepared)) {
    if (!scopeAllows(profile.allow?.harnesses, id)) {
      return {
        ok: false,
        code: 'harness_forbidden',
        message: `客户端 ${profile.id} 不允许调用 Harness：${id}`,
      };
    }
  }
  const mode = typeof prepared.mode === 'string' && prepared.mode ? prepared.mode : 'lead';
  if (!scopeAllows(profile.allow?.modes, mode)) {
    return {
      ok: false,
      code: 'mode_forbidden',
      message: `客户端 ${profile.id} 不允许使用协作模式：${mode}`,
    };
  }
  return { ok: true };
}

function auditErrorOf(audit, result) {
  if (result === false) return audit?.lastError || '审计写入失败';
  if (result && typeof result === 'object' && result.ok === false) {
    return String(result.error || audit?.lastError || '审计写入失败');
  }
  if (typeof audit?.lastError === 'string' && audit.lastError) return audit.lastError;
  return '';
}

/**
 * 写一条审计；调用方可以据此在启动前 fail-closed。普通工具仍按既有策略
 * 降级（记录 lastError），工作流运行则必须在启动前确认审计可用。
 */
export function recordWorkflowAudit(ctx, entry) {
  const audit = ctx?.audit;
  if (!audit || typeof audit.recordCall !== 'function') return '';
  try {
    return auditErrorOf(audit, audit.recordCall(entry));
  } catch (error) {
    return String(error?.message || error || '审计写入失败');
  }
}

/**
 * 启动前审计探测：真实 McpAuditLog 用 checkWritable 不写重复记录；
 * 自定义/被替换的审计对象退回 recordCall，保证失败时不会静默放行。
 */
export function checkWorkflowAuditPreflight(ctx, entry) {
  const audit = ctx?.audit;
  if (!audit) return '';
  const nativeRecordCall = audit.recordCall === McpAuditLog.prototype.recordCall;
  if (nativeRecordCall && typeof audit.checkWritable === 'function') {
    try {
      const result = audit.checkWritable();
      if (result && typeof result === 'object' && result.ok === false) {
        return String(result.error || '审计写入失败');
      }
      if (result === false) return '审计写入失败';
      if (typeof audit.lastError === 'string' && audit.lastError) return audit.lastError;
      return '';
    } catch (error) {
      return String(error?.message || error || '审计写入失败');
    }
  }
  return recordWorkflowAudit(ctx, entry);
}

function summarizeWorkflowForMcp(raw) {
  const nodes = {};
  if (raw.nodes && typeof raw.nodes === 'object' && !Array.isArray(raw.nodes)) {
    for (const [key, value] of Object.entries(raw.nodes).slice(0, 12)) {
      const n = Number(value);
      if (Number.isFinite(n)) nodes[safeText(key, 20)] = n;
    }
  }
  const harnesses = Array.isArray(raw.harnesses)
    ? raw.harnesses
        .filter((id) => typeof id === 'string')
        .slice(0, 16)
        .map((id) => safeText(id, 40))
    : [];
  return {
    id: raw.id,
    name: safeText(raw.name || '', 100),
    description: safeText(raw.description || '', 300),
    version: Number(raw.version) || 0,
    params: Number(raw.params) || 0,
    tasks: Number(raw.tasks) || 0,
    nodes,
    harnesses,
    mode: safeText(raw.mode || '', 20),
    updatedAt: safeText(raw.updatedAt || '', 40),
  };
}

function validateListProject(args, profile) {
  const project = projectIdOf(args);
  if (project.error) return { error: project.error, code: project.code };
  if (!project.projectId) return { projectId: '' };
  if (!workflowProjectAllowed(profile, project.projectId)) {
    return projectDenied(profile, project.projectId);
  }
  return { projectId: project.projectId };
}

export function workflowsListTool(ctx) {
  const { args, core, profile, done } = ctx;
  const project = validateListProject(args, profile);
  if (project.error || project.ok === false) {
    return done(project.error || project.message, true, project.code);
  }
  const all = typeof core.workflows?.list === 'function' ? core.workflows.list() : [];
  const workflows = [];
  for (const raw of Array.isArray(all) ? all : []) {
    if (!raw || !workflowAllowed(profile, raw.id)) continue;
    workflows.push(summarizeWorkflowForMcp(raw));
    if (workflows.length >= MAX_LIST) break;
  }
  return done(
    JSON.stringify({ clientId: profile.id, filtered: true, count: workflows.length, workflows }, null, 2),
    false,
    'ok',
  );
}

function parseWorkflowTarget(profile, args) {
  if (typeof args.workflowId !== 'string' || !args.workflowId.trim()) {
    return { error: '必须提供合法的 workflowId（wf_ 开头）。', code: 'workflow_id_invalid' };
  }
  const workflowId = args.workflowId.trim();
  if (!workflowIdValid(workflowId)) {
    return { error: 'workflowId 格式不正确（wf_ 开头）。', code: 'workflow_id_invalid' };
  }
  if (!workflowAllowed(profile, workflowId)) {
    return { error: `客户端 ${profile.id} 不允许访问工作流：${workflowId}`, code: 'workflow_forbidden' };
  }
  const project = projectIdOf(args);
  if (project.error) return project;
  if (!workflowProjectAllowed(profile, project.projectId)) {
    return projectDenied(profile, project.projectId);
  }
  const params = paramsOf(args);
  if (params.error) return params;
  return { workflowId, projectId: project.projectId, params: params.params };
}

function buildWorkflowBody(args, params, projectId) {
  const body = { params };
  if (projectId) body.projectId = projectId;
  if (typeof args.cwd === 'string') body.cwd = args.cwd;
  if (args.budget && typeof args.budget === 'object' && !Array.isArray(args.budget)) {
    body.budget = args.budget;
  }
  return body;
}

function previewFailureResult(done, preview) {
  const safe = redactValue(preview, { maxString: 2000 });
  return done(
    JSON.stringify(safe, null, 2).slice(0, 12000),
    true,
    safeText(preview.code || 'workflow_preview_failed', 40),
  );
}

function accessOfPreview(profile, plan) {
  return checkPreparedAccess(profile, {
    projectId: plan.projectId || '',
    cwd: plan.cwd || '',
    harnessIds: plan.harnessIds || [],
    mode: plan.mode || '',
    graph: {
      tasks: (Array.isArray(plan.tasks) ? plan.tasks : []).map((task) => ({
        assignedHarness: task?.harness || task?.assignedHarness,
        reviewer: task?.reviewer,
        fallbackHarness: task?.fallbackHarness || task?.retryPolicy?.fallbackHarness,
        harnessFallbacks: task?.harnessFallbacks,
        retryPolicy: task?.retryPolicy,
      })),
    },
  });
}

export function workflowPreviewTool(ctx) {
  const { args, core, profile, done, setProject } = ctx;
  const target = parseWorkflowTarget(profile, args);
  if (target.error) return done(target.error, true, target.code);
  setProject(target.projectId);
  const template = core.workflows?.get?.(target.workflowId) || null;
  if (!template) return done('找不到这个工作流（可能已被删除）。', true, 'workflow_missing');
  const body = buildWorkflowBody(args, target.params, target.projectId);
  const preview = previewWorkflowRun(core, template, body);
  if (!preview.ok) return previewFailureResult(done, preview);
  const access = accessOfPreview(profile, preview.plan || {});
  if (!access.ok) return done(access.message, true, access.code);
  const safe = redactValue(preview, { maxString: 4000 });
  return done(JSON.stringify(safe, null, 2).slice(0, 24000), false, 'ok');
}

function formatAcceptedWorkflow(run, workflowId, { replayed = false } = {}) {
  if (!run) return '找不到这次工作流运行：它可能在等待期间被清理了。';
  const id = safeText(run.id, 60);
  const projectId = safeText(run.projectId || '', 40);
  const projectHint = projectId ? `, projectId: "${projectId}"` : '';
  return [
    replayed
      ? `同一个幂等键：返回已提交的工作流运行 ${id}（没有重复启动）。`
      : `已提交工作流运行 ${id}。任务在后台继续执行，不必等这次调用返回。`,
    `工作流 ${safeText(workflowId || '', 32)} · 状态 ${safeText(run.state || '', 40)} · 模式 ${safeText(
      run.mode || '',
      40,
    )} · 目录 ${safeText(run.cwd || '', 400)}`,
    '',
    '接下来：',
    `- 状态与产出：icolink_get_run({ runId: "${id}"${projectHint} })`,
    `- 增量事件：icolink_get_events({ runId: "${id}"${projectHint}, afterSeq: 0 })`,
    `- 取消：icolink_cancel({ runId: "${id}"${projectHint} })`,
  ].join('\n');
}

function replayLookup(ctx, key, hash, workflowId) {
  const { idempotency, core, done, setRun } = ctx;
  const hit = idempotency?.lookup?.(key, hash);
  if (!hit) return null;
  if (hit.conflict) {
    return {
      result: done(
        `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
        true,
        'idempotency_conflict',
      ),
    };
  }
  if (!hit.replayed) return null;
  const existing = readSanitizedRun(core.store, hit.runId);
  if (existing) {
    setRun(existing);
    return {
      result: done(
        formatAcceptedWorkflow(existing, workflowId, { replayed: true }),
        false,
        'idempotent_replay',
      ),
    };
  }
  return {
    result: done(
      `幂等键 ${key} 对应的运行 ${hit.runId} 已被清理。确认要重跑请换一个键。`,
      true,
      'idempotency_stale',
    ),
  };
}

function replayClaim(ctx, key, hash, workflowId) {
  const { idempotency, core, done, setRun } = ctx;
  const claim = idempotency?.claim?.(key, hash);
  if (!claim) return null;
  if (claim.error) {
    return {
      result: done(`无法记录幂等状态，已拒绝提交：${claim.error}`, true, 'idempotency_storage'),
    };
  }
  if (claim.conflict) {
    return {
      result: done(
        `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
        true,
        'idempotency_conflict',
      ),
    };
  }
  if (claim.pending) {
    return {
      result: done(
        `幂等键 ${key} 的上一次提交还在处理中。稍后用同一个键重试，或先查原运行的状态。`,
        true,
        'idempotency_in_flight',
      ),
    };
  }
  if (!claim.replayed) return null;
  const existing = readSanitizedRun(core.store, claim.runId);
  if (existing) {
    setRun(existing);
    return {
      result: done(
        formatAcceptedWorkflow(existing, workflowId, { replayed: true }),
        false,
        'idempotent_replay',
      ),
    };
  }
  return {
    result: done(
      `幂等键 ${key} 对应的运行 ${claim.runId} 已被清理。确认要重跑请换一个键。`,
      true,
      'idempotency_stale',
    ),
  };
}

async function waitWorkflow(ctx, run, workflowId, timeoutMs, storageNote) {
  const { args, core, profile, done, formatRun, waitForRun, isCancelled } = ctx;
  const fallbackSec = Math.ceil((Number(timeoutMs) || 300_000) / 1000);
  const askedSec =
    args.timeoutSec !== undefined
      ? clampInt(args.timeoutSec, 10, 3600, 300)
      : clampInt(fallbackSec, 10, 3600, 300);
  const final = await waitForRun(
    core,
    run.id,
    Math.max(askedSec * 1000 * 6, 2 * 60 * 60_000) + 60_000,
    isCancelled,
  );
  if (!final) {
    return done(
      `客户端取消了等待；工作流运行 ${run.id} 仍在后台继续。用 get_run 查询，或 cancel 停止它。${storageNote}`,
      false,
      'wait_cancelled',
    );
  }
  const canRead = profile.actions?.read === true || profile.workflows?.read === true;
  if (!canRead || final.budget?.paused) {
    return done(`${formatAcceptedWorkflow(final, workflowId)}${storageNote}`, false, 'ok');
  }
  return done(`${formatRun(final)}${storageNote}`, false, 'ok');
}

function prepareFailureResult(done, error) {
  if (error instanceof HttpError) {
    return done(safeText(error.message || '工作流无法启动', 500), true, error.code || 'workflow_failed');
  }
  return done(safeText(`工作流无法启动：${error?.message || error}`, 500), true, 'workflow_failed');
}

function resolveRunTarget(ctx) {
  const { args, core, profile, done, setProject } = ctx;
  const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (key && !idempotencyKeyValid(key)) {
    return {
      result: done(
        '幂等键格式不正确：8–128 个字符，只允许字母数字与 _ : . -',
        true,
        'idempotency_key_invalid',
      ),
    };
  }
  const target = parseWorkflowTarget(profile, args);
  if (target.error) return { result: done(target.error, true, target.code) };
  setProject(target.projectId);
  const template = core.workflows?.get?.(target.workflowId) || null;
  if (!template) return { result: done('找不到这个工作流（可能已被删除）。', true, 'workflow_missing') };
  const body = buildWorkflowBody(args, target.params, target.projectId);
  let prepared;
  try {
    prepared = prepareWorkflowRun(core, template, body);
  } catch (error) {
    return { result: prepareFailureResult(done, error) };
  }
  const access = checkPreparedAccess(profile, prepared);
  if (!access.ok) return { result: done(access.message, true, access.code) };
  setProject(prepared.projectId || target.projectId);
  return {
    key,
    workflowId: target.workflowId,
    template,
    prepared,
    params: target.params,
  };
}

function runHashOf(key, target) {
  if (!key) return '';
  const { workflowId, template, prepared, params } = target;
  return fingerprintWorkflow({
    workflowId,
    version: template.version,
    params,
    projectId: prepared.projectId || '',
    cwd: prepared.cwd || '',
    harnessIds: prepared.harnessIds || [],
    mode: prepared.mode || '',
    budget: prepared.budget || null,
    timeoutMs: prepared.timeoutMs || 0,
    rounds: prepared.rounds || 0,
    synthesize: prepared.synthesize !== false,
  });
}

function quotaFailureOf(ctx, profile) {
  const { quota } = ctx;
  const gate = (ctx.checkQuota || checkQuota)(
    profile,
    quota?.usage?.(profile.id) || { active: 0, recent: 0 },
  );
  if (gate.ok) return null;
  if (ctx.key) ctx.idempotency?.abort?.(ctx.key);
  return ctx.done(gate.message, true, gate.code);
}

function storageNoteOf(committed) {
  if (!committed || committed.ok !== false) return '';
  return (
    `\n\n注意：运行已启动，但幂等记录写入失败（${committed.error}）。本进程内同键仍会复用；` +
    '重启或换进程后，同一个键可能重复提交。'
  );
}

async function startPreparedRun(ctx, target, prepared, key) {
  const { core, done, idempotency, args } = ctx;
  try {
    const created = await createThreadWithPlan(core, {
      prompt:
        prepared.prompt ||
        target.template?.promptTemplate ||
        `按工作流模板「${target.template?.name || target.workflowId}」执行`,
      templateId: target.workflowId,
      templateVersion: target.template?.version,
      harnessIds: Array.isArray(prepared.harnessIds) ? prepared.harnessIds : [],
      ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
      ...(prepared.projectId ? { projectId: prepared.projectId } : {}),
      ...(prepared.budget ? { budget: prepared.budget } : {}),
    });
    const draft = core.drafts.get(created.draft.id);
    const result = await runDraft(core, draft.id, {
      confirmedRevision: draft.revision,
      confirm: true,
      ...(target.params && Object.keys(target.params).length ? { params: target.params } : {}),
      ...(prepared.budget ? { budget: prepared.budget } : {}),
    });
    void args;
    return { run: result.run };
  } catch (error) {
    if (key) idempotency?.abort?.(key);
    return {
      result: done(
        `启动工作流失败：${safeText(error?.message || error, 500)}`,
        true,
        error?.code || 'workflow_failed',
      ),
    };
  }
}

export async function workflowRunTool(ctx) {
  const { args, profile, done, setRun, idempotency, quota } = ctx;
  // Phase 1 确认门：icolink_workflow_run 必须显式 confirm:true。
  if (args.confirm !== true) {
    return done(
      JSON.stringify({
        error: '确认门：icolink_workflow_run 必须显式传入 confirm: true 才会启动运行；本次未创建运行。',
        code: 'confirm_required',
      }),
      true,
      'confirm_required',
    );
  }
  const target = resolveRunTarget(ctx);
  if (target.result) return target.result;
  const { key, workflowId, template, prepared, params } = target;
  const hash = runHashOf(key, { workflowId, template, prepared, params });
  if (key) {
    const replay = replayLookup(ctx, key, hash, workflowId);
    if (replay) return replay.result;
    const claim = replayClaim(ctx, key, hash, workflowId);
    if (claim) return claim.result;
  }

  const quotaCtx = { ...ctx, key, done };
  const quotaResult = quotaFailureOf(quotaCtx, profile);
  if (quotaResult) return quotaResult;

  const auditError = checkWorkflowAuditPreflight(ctx, {
    clientId: profile.id,
    tool: 'icolink_workflow_run',
    action: 'workflow:run',
    projectId: prepared.projectId || '',
    ok: true,
    code: 'attempt',
    note: `workflow:${workflowId}`,
  });
  if (auditError) {
    if (key) idempotency?.abort?.(key);
    return done(`审计记录失败，已拒绝启动工作流：${safeText(auditError, 200)}`, true, 'audit_failed');
  }

  const started = await startPreparedRun(ctx, target, prepared, key);
  if (started.result) return started.result;
  const run = started.run;
  setRun(run);
  quota?.track?.(profile.id, run.id);
  const committed = key ? idempotency?.commit?.(key, run.id, hash) : null;
  const storageNote = storageNoteOf(committed);
  if (args.wait === true) {
    return waitWorkflow(ctx, run, workflowId, prepared.timeoutMs, storageNote);
  }
  return done(
    `${formatAcceptedWorkflow(run, workflowId)}${storageNote}`,
    false,
    committed?.ok === false ? 'accepted_degraded' : 'accepted',
  );
}

export const WORKFLOW_TOOLS = {
  icolink_workflows_list: workflowsListTool,
  icolink_workflow_preview: workflowPreviewTool,
  icolink_workflow_run: workflowRunTool,
};
