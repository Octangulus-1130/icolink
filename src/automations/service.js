/**
 * Phase 4：自动化（= 带启用 trigger 节点的模板版本 + 参数/权限/预算/收件箱策略）
 * 统一服务层。HTTP 路由、CLI、MCP 共用这里的校验与审计，不各写一套。
 */
/* eslint-disable complexity -- 授权/版本绑定/预算夹紧/沙箱校验集中一处便于核对安全边界。 */
import { HttpError } from '../security.js';
import { publicRun } from '../store.js';
import { clampBudgetToCeiling } from '../budget.js';
import { templateFingerprint } from '../workflows/fingerprint.js';
import { PHASE4_TRIGGER_TYPES, TRIGGER_ID_RE, triggerSummary, validateTrigger } from '../triggers/schema.js';
import { knownHarnessIds } from '../workflows/launch.js';

const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;

export function ensureAutomationStores(core) {
  if (!core.triggers) throw new HttpError(503, '自动化存储未初始化', 'automation_store_missing');
  core.triggers.reloadIfChanged?.();
}

export function publicAutomation(core, trigger, now = Date.now()) {
  const template = core.workflows?.get?.(trigger.workflowId) || null;
  const summary = triggerSummary(trigger, template?.name || '', now);
  const status = core.triggerManager?.statusOf?.(trigger) || {
    armed: false,
    paused: trigger.enabled === false,
    templateMissing: !template,
    missingHarness: [],
  };
  const item = { ...summary, budget: trigger.budget || null };
  return { ...item, status };
}

export function listAutomations(core, query = {}) {
  ensureAutomationStores(core);
  const projectId = typeof query.projectId === 'string' ? query.projectId.trim() : '';
  if (projectId && !PROJECT_ID_RE.test(projectId)) {
    throw new HttpError(400, '项目 ID 不合法', 'project_id_invalid');
  }
  const enabledFilter = query.enabled;
  const now = Date.now();
  let items = (core.triggers.all?.() || []).map((t) => publicAutomation(core, t, now));
  if (projectId) items = items.filter((t) => t.projectId === projectId);
  if (enabledFilter === true || enabledFilter === 'true' || enabledFilter === '1') {
    items = items.filter((t) => t.enabled === true);
  } else if (enabledFilter === false || enabledFilter === 'false' || enabledFilter === '0') {
    items = items.filter((t) => t.enabled === false);
  }
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return {
    automations: items,
    triggers: items,
    running: core.triggerManager?.running === true,
  };
}

function authPin(template, now = new Date().toISOString()) {
  const fingerprint = template ? template.fingerprint || templateFingerprint(template) : '';
  return {
    automationVersion: 2,
    ...(template ? { workflowVersion: template.version || 1 } : {}),
    ...(fingerprint ? { workflowFingerprint: fingerprint } : {}),
    authorizedBy: 'local-user',
    authorizedAt: now,
  };
}

function rejectFullAccess(core, body, existing = null) {
  if (
    body?.fullAccess === true ||
    body?.permissions?.fullAccess === true ||
    existing?.permissions?.fullAccess === true
  ) {
    audit(
      core,
      'automation.rejected',
      existing || {
        id: '',
        workflowId: typeof body?.workflowId === 'string' ? body.workflowId : '',
        type: typeof body?.type === 'string' ? body.type : '',
      },
      { code: 'automation_full_access_forbidden' },
      { outcome: 'failed' },
    );
    throw new HttpError(409, '自动化不允许完全访问权限', 'automation_full_access_forbidden');
  }
}

function checkSandboxMode(body) {
  const raw = body?.permissions?.sandboxMode;
  if (raw !== undefined && !['inherit', 'off', 'prefer', 'required'].includes(raw)) {
    throw new HttpError(400, '沙箱模式只能是 inherit/off/prefer/required', 'automation_sandbox_invalid');
  }
}

function checkType(type) {
  if (type === 'github') {
    throw new HttpError(
      400,
      'GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准）',
      'trigger_type_phase_gated',
    );
  }
  if (!PHASE4_TRIGGER_TYPES.includes(type)) {
    throw new HttpError(400, '未知触发器类型', 'trigger_invalid');
  }
}

function audit(core, event, trigger, extra = {}, { outcome = 'ok' } = {}) {
  try {
    core.audit?.append?.({
      type: 'automation',
      event,
      actor: { kind: 'user' },
      outcome,
      detail: {
        automationId: trigger.id,
        workflowId: trigger.workflowId,
        workflowVersion: trigger.workflowVersion || 0,
        triggerType: trigger.type,
        ...extra,
      },
    });
  } catch {
    /* 审计失败不阻断自动化配置 */
  }
}

function clampsBudget(core, budget) {
  if (!budget || typeof budget !== 'object') return null;
  return clampBudgetToCeiling(core?.config?.settings?.budget || {}, budget);
}

export function createAutomation(core, body = {}) {
  ensureAutomationStores(core);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '自动化参数不合法', 'trigger_invalid');
  }
  if (body.confirm !== true) {
    throw new HttpError(400, '创建自动化需要显式确认：请传 confirm:true。', 'confirm_required');
  }
  rejectFullAccess(core, body);
  checkSandboxMode(body);
  const type = typeof body.type === 'string' && body.type ? body.type : body.trigger?.type || 'manual';
  checkType(type);
  const workflowId = typeof body.workflowId === 'string' ? body.workflowId.trim() : '';
  const template = workflowId ? core.workflows?.get?.(workflowId) || null : null;
  if (!workflowId || !template) {
    throw new HttpError(400, `绑定的模板不存在：${workflowId || '(空)'}`, 'trigger_invalid');
  }
  const safeBody = { ...body };
  delete safeBody.stats;
  delete safeBody.createdAt;
  const raw = {
    ...safeBody,
    type,
    workflowId,
    permissions: { fullAccess: false, sandboxMode: body.permissions?.sandboxMode || 'inherit' },
    budget: clampsBudget(core, body.budget),
    graphPin: body.graphPin === 'latest' ? 'latest' : 'pinned',
    ...authPin(template),
  };
  const result = core.triggers.create(raw, {
    workflow: template,
    harnessIds: knownHarnessIds(core),
    validate: (t, ctx) => validateTrigger(t, ctx),
  });
  if (!result.ok) {
    throw new HttpError(
      result.code === 'trigger_limit' ? 409 : 400,
      result.error,
      result.code || 'trigger_invalid',
    );
  }
  audit(core, 'automation.authorized', result.trigger, { enabled: result.trigger.enabled !== false });
  core.triggerManager?.refresh?.();
  const item = publicAutomation(core, result.trigger);
  return { automation: item, trigger: item, status: item.status };
}

export function getAutomation(core, id) {
  ensureAutomationStores(core);
  if (!TRIGGER_ID_RE.test(String(id || ''))) {
    throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  }
  const trigger = core.triggers.get(id);
  if (!trigger) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  const item = publicAutomation(core, trigger);
  return { automation: item, trigger: item, status: item.status };
}

export function pauseAutomation(core, id) {
  ensureAutomationStores(core);
  const existing = core.triggers.get(id);
  if (!existing) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  const result = core.triggers.setEnabled(id, false);
  if (!result.ok) throw new HttpError(404, result.error, result.code || 'trigger_missing');
  audit(core, 'automation.paused', result.trigger);
  core.triggerManager?.refresh?.();
  const item = publicAutomation(core, result.trigger);
  return { automation: item, trigger: item, status: item.status };
}

export function resumeAutomation(core, id, body = {}) {
  ensureAutomationStores(core);
  const existing = core.triggers.get(id);
  if (!existing) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  if (body?.confirm !== true) {
    throw new HttpError(400, '恢复/启用自动化需要显式确认：请传 confirm:true。', 'confirm_required');
  }
  rejectFullAccess(core, body, existing);
  checkSandboxMode(body);
  const template = core.workflows?.get?.(existing.workflowId);
  if (!template) {
    throw new HttpError(
      409,
      `绑定的模板 ${existing.workflowId} 已不存在，无法启用`,
      'trigger_template_missing',
    );
  }
  const result = core.triggers.update(
    id,
    {
      enabled: true,
      permissions: {
        fullAccess: false,
        sandboxMode: body.permissions?.sandboxMode || existing.permissions?.sandboxMode || 'inherit',
      },
      ...authPin(template),
    },
    {
      workflow: template,
      harnessIds: knownHarnessIds(core),
      validate: (t, ctx) => validateTrigger(t, ctx),
    },
  );
  if (!result.ok) throw new HttpError(400, result.error, result.code || 'trigger_invalid');
  audit(core, 'automation.authorization_updated', result.trigger, { enabled: true });
  core.triggerManager?.refresh?.();
  const item = publicAutomation(core, result.trigger);
  return { automation: item, trigger: item, status: item.status };
}

export function patchAutomation(core, id, body = {}) {
  ensureAutomationStores(core);
  const existing = core.triggers.get(id);
  if (!existing) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '自动化参数不合法', 'trigger_invalid');
  }
  // 仅停用是收紧权限，不需要 confirm；其余修改视为重新授权。
  if (Object.keys(body).length === 1 && body.enabled === false) {
    return pauseAutomation(core, id);
  }
  if (body.confirm !== true) {
    throw new HttpError(400, '修改或启用自动化需要显式确认：请传 confirm:true。', 'confirm_required');
  }
  rejectFullAccess(core, body, existing);
  checkSandboxMode(body);
  const nextType = body.type !== undefined ? body.type : body.trigger?.type || existing.type;
  checkType(nextType);
  const workflowId =
    typeof body.workflowId === 'string' && body.workflowId ? body.workflowId : existing.workflowId;
  const template = core.workflows?.get?.(workflowId);
  if (!template) throw new HttpError(400, `绑定的模板不存在：${workflowId}`, 'trigger_invalid');
  const safeBody = { ...body };
  delete safeBody.stats;
  delete safeBody.confirm;
  const merged = {
    ...safeBody,
    type: nextType,
    workflowId,
    budget: body.budget !== undefined ? clampsBudget(core, body.budget) : existing.budget,
    permissions: {
      fullAccess: false,
      sandboxMode: body.permissions?.sandboxMode || existing.permissions?.sandboxMode || 'inherit',
    },
    graphPin:
      body.graphPin === 'pinned'
        ? 'pinned'
        : body.graphPin === 'latest'
          ? 'latest'
          : existing.graphPin === 'latest'
            ? 'latest'
            : 'pinned',
    ...authPin(template),
  };
  delete merged.confirm;
  const result = core.triggers.update(id, merged, {
    workflow: template,
    harnessIds: knownHarnessIds(core),
    validate: (t, ctx) => validateTrigger(t, ctx),
  });
  if (!result.ok) throw new HttpError(400, result.error, result.code || 'trigger_invalid');
  audit(core, 'automation.authorization_updated', result.trigger, {
    enabled: result.trigger.enabled !== false,
  });
  core.triggerManager?.refresh?.();
  const item = publicAutomation(core, result.trigger);
  return { automation: item, trigger: item, status: item.status };
}

export function deleteAutomation(core, id) {
  ensureAutomationStores(core);
  const existing = core.triggers.get(id);
  if (!existing) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  const result = core.triggers.remove(id);
  if (!result.ok) throw new HttpError(404, result.error, result.code || 'trigger_missing');
  audit(core, 'automation.deleted', existing);
  core.triggerManager?.refresh?.();
  return { ok: true };
}

export async function fireAutomation(core, id, options = {}) {
  ensureAutomationStores(core);
  const trigger = core.triggers.get(id);
  if (!trigger) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  const manual = options.manual === true;
  const eventId = typeof options.eventId === 'string' ? options.eventId.trim().slice(0, 80) : '';
  const eventKey =
    typeof options.eventKey === 'string' && options.eventKey
      ? options.eventKey
      : eventId
        ? `event:${trigger.type}:${id}:${eventId}`
        : '';
  const result = await core.triggerManager.fire(id, {
    reason:
      typeof options.reason === 'string' && options.reason.trim()
        ? options.reason.trim().slice(0, 120)
        : manual
          ? '手动触发'
          : trigger.type === 'mcp'
            ? 'MCP 触发'
            : '触发',
    reasonCode: manual ? 'trigger_reason_manual' : options.reasonCode || '',
    reasonParams: options.reasonParams || {},
    eventKey,
    dedupeSec: Number(options.dedupeSec) > 0 ? Number(options.dedupeSec) : 600,
    manual,
    eventId,
    eventSummary: options.eventSummary || '',
  });
  return result;
}

export async function testAutomation(core, id) {
  ensureAutomationStores(core);
  return core.triggerManager.test(id);
}

export function cancelLastAutomation(core, id) {
  ensureAutomationStores(core);
  const trigger = core.triggers.get(id);
  const result = core.triggerManager.cancelLast(id);
  if (trigger) audit(core, 'automation.cancelled', trigger, { already: result?.already === true });
  return result;
}

export function automationHistory(core, id, { limit = 50, offset = 0 } = {}) {
  ensureAutomationStores(core);
  const trigger = core.triggers.get(id);
  if (!trigger) throw new HttpError(404, '找不到这个自动化', 'trigger_missing');
  const allRuns = (() => {
    try {
      const hist = core.store?.historyRuns?.({ limit: 500 });
      const list = Array.isArray(hist?.runs) ? hist.runs : [];
      if (list.length) return list;
    } catch {
      /* fall through */
    }
    try {
      return core.store?.list?.(200) || [];
    } catch {
      return [];
    }
  })();
  const runs = [];
  for (const raw of allRuns) {
    const full =
      raw && raw.origin
        ? raw
        : (() => {
            try {
              return core.store?.get?.(raw.id) || raw;
            } catch {
              return raw;
            }
          })();
    const origin = full.origin || {};
    const automationId = origin.automationId || full.automation?.id || '';
    if (automationId !== id && origin.triggerId !== id) continue;
    runs.push({
      runId: full.id,
      threadId: full.threadId || full.id,
      state: full.state || '',
      startedAt: full.createdAt || full.startedAt || '',
      endedAt: full.endedAt || '',
      triggerReason: origin.eventSummary || origin.triggerType || 'manual',
      triggerType: origin.triggerType || '',
    });
  }
  runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  const total = runs.length;
  const page = runs.slice(offset, offset + limit);
  const threadIds = [
    ...new Set([...(trigger.stats.threadIds || []), ...runs.map((r) => r.threadId).filter(Boolean)]),
  ].slice(-50);
  return {
    automationId: id,
    runs: page,
    threadIds,
    total,
    nextCursor: offset + limit < total ? String(offset + limit) : '',
  };
}

export { publicRun };
