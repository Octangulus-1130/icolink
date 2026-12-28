/**
 * 自动触发器路由（Batch 2 第三组）。
 *
 * 创建/更新/启停/测试/触发/取消六类操作都在这里；口令只保护外部 webhook
 * 入口，界面「立即触发」走 Bearer 令牌，所以 manual 请求不校验口令。
 * 响应只回摘要，明文口令永远不回到客户端。
 *
 * 入口只做匹配与调用：每个动作一个函数，安全校验仍由 server 的统一入口
 * 完成，这里只处理「动作自己的语义」。
 */

import { HttpError } from '../security.js';
import { publicRun } from '../store.js';
import { safeEqual } from '../util.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { knownHarnessIds as machineHarnessIds } from '../workflows/launch.js';
import { templateFingerprint } from '../workflows/fingerprint.js';
import { triggerSummary, validateTrigger } from '../triggers/schema.js';

const TRIGGER_PATH = /^\/api\/triggers\/(trg_[a-z0-9]{8,16})(\/fire|\/cancel|\/test)?$/;

export function createTriggerRoutes({ core }) {
  const triggerWorkflow = (id) => core.workflows?.get?.(id) || null;
  // 响应只回摘要：口令是只写字段，创建/更新后也不该把明文再发回客户端。
  const publicTrigger = (item) => triggerSummary(item, triggerWorkflow(item.workflowId)?.name || '');
  const triggerHarnessIds = () => machineHarnessIds(core);
  const validateForStore = (trigger, { workflow, harnessIds }) =>
    validateTrigger(trigger, { workflow, harnessIds });
  const deps = { core, triggerWorkflow, publicTrigger, triggerHarnessIds, validateForStore };

  return async function handleTriggers(req, res, { pathname, method }) {
    if (pathname === '/api/triggers') {
      if (method === 'GET') return listTriggers(deps, res);
      if (method === 'POST') return createTrigger(deps, req, res);
      return false;
    }

    const match = TRIGGER_PATH.exec(pathname);
    if (!match) return false;
    const triggerId = match[1];
    const action = match[2] || '';
    const trigger = core.triggers.get(triggerId);
    if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');

    if (!action) {
      if (method === 'GET') return getTrigger(deps, res, trigger);
      if (method === 'PATCH') return patchTrigger(deps, req, res, trigger);
      if (method === 'DELETE') return deleteTrigger(deps, res, triggerId);
      throw new HttpError(405, '这个触发器不支持该操作', 'method_not_allowed');
    }
    if (action === '/test' && method === 'POST') return testTrigger(deps, res, triggerId);
    if (action === '/fire' && method === 'POST') return fireTrigger(deps, req, res, trigger);
    if (action === '/cancel' && method === 'POST') return cancelTrigger(deps, res, triggerId);
    throw new HttpError(405, '这个触发器不支持该操作', 'method_not_allowed');
  };
}

function listTriggers({ core }, res) {
  const items = core.triggers.list((workflowId) => core.workflows?.get?.(workflowId)?.name || '');
  // armed 与实际状态分开报：禁用的、模板被删的、执行者被卸的都还在列表里，
  // 但用户要能一眼看出「它现在其实跑不起来」。
  const details = items.map((item) => {
    const full = core.triggers.get(item.id);
    return { ...item, status: core.triggerManager.statusOf(full) };
  });
  sendJson(res, 200, { triggers: details, running: core.triggerManager.running });
  return true;
}

function authorizationPin(template) {
  const now = new Date().toISOString();
  const fingerprint = template ? template.fingerprint || templateFingerprint(template) : '';
  return {
    automationVersion: 2,
    ...(template ? { workflowVersion: template.version || 1 } : {}),
    ...(fingerprint ? { workflowFingerprint: fingerprint } : {}),
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
    authorizedBy: 'local-user',
    authorizedAt: now,
  };
}

async function createTrigger(
  { core, triggerWorkflow, triggerHarnessIds, validateForStore, publicTrigger },
  req,
  res,
) {
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '触发器参数不合法', 'trigger_invalid');
  }
  if (body.confirm !== true) {
    throw new HttpError(400, '创建自动化需要显式确认：请传 confirm:true。', 'confirm_required');
  }
  const template = triggerWorkflow(body.workflowId);
  const { confirm: _confirm, ...input } = body;
  const result = core.triggers.create(
    { ...input, ...authorizationPin(template) },
    {
      workflow: template,
      harnessIds: triggerHarnessIds(),
      validate: validateForStore,
    },
  );
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  try {
    core.audit?.append?.({
      type: 'automation',
      event: 'automation.authorized',
      actor: { kind: 'user' },
      outcome: 'ok',
      detail: {
        automationId: result.trigger.id,
        workflowId: result.trigger.workflowId,
        workflowVersion: result.trigger.workflowVersion || 0,
        triggerType: result.trigger.type,
      },
    });
  } catch {
    /* ignore */
  }
  core.triggerManager.refresh();
  sendJson(res, 201, { trigger: publicTrigger(result.trigger) });
  return true;
}

function getTrigger({ core, publicTrigger }, res, trigger) {
  sendJson(res, 200, {
    trigger: publicTrigger(trigger),
    status: core.triggerManager.statusOf(trigger),
  });
  return true;
}

async function patchTrigger(
  { core, triggerWorkflow, triggerHarnessIds, validateForStore, publicTrigger },
  req,
  res,
  trigger,
) {
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '触发器参数不合法', 'trigger_invalid');
  }
  // 停用是收紧权限，不需要重新确认；启用/改配置属于重新授权，必须显式确认并重新绑定模板版本。
  if (Object.keys(body).length === 1 && body.enabled === false) {
    const result = core.triggers.setEnabled(trigger.id, false);
    if (!result.ok) throw new HttpError(404, result.error, result.code);
    core.triggerManager.refresh();
    sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
    return true;
  }
  if (body.confirm !== true) {
    throw new HttpError(400, '修改或启用自动化需要显式确认：请传 confirm:true。', 'confirm_required');
  }
  const { confirm: _confirm, ...patchBody } = body;
  const workflowId = patchBody.workflowId !== undefined ? patchBody.workflowId : trigger.workflowId;
  const template = triggerWorkflow(workflowId);
  const result = core.triggers.update(
    trigger.id,
    { ...patchBody, ...authorizationPin(template) },
    {
      workflow: template,
      harnessIds: triggerHarnessIds(),
      validate: validateForStore,
    },
  );
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  try {
    core.audit?.append?.({
      type: 'automation',
      event: 'automation.authorization_updated',
      actor: { kind: 'user' },
      outcome: 'ok',
      detail: {
        automationId: trigger.id,
        workflowId: result.trigger.workflowId,
        workflowVersion: result.trigger.workflowVersion || 0,
        enabled: result.trigger.enabled !== false,
      },
    });
  } catch {
    /* ignore */
  }
  core.triggerManager.refresh();
  sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
  return true;
}

function deleteTrigger({ core }, res, triggerId) {
  const result = core.triggers.remove(triggerId);
  if (!result.ok) throw new HttpError(404, result.error, result.code);
  core.triggerManager.refresh();
  sendJson(res, 200, { ok: true });
  return true;
}

async function testTrigger({ core }, res, triggerId) {
  // 测试触发：只校验（模板/执行者/项目/参数/目录/口令），不启动运行、
  // 不记触发、不占去重与限频窗口。返回检查清单 + 运行计划摘要。
  sendJson(res, 200, await core.triggerManager.test(triggerId));
  return true;
}

async function fireTrigger({ core }, req, res, trigger) {
  const body = await readJsonBody(req);
  // 桌面端「立即触发」是内部人工操作，凭 Bearer 令牌授权；口令只保护
  // 外部 webhook 入口。以前不分调用方一律校验口令，导致设了口令的触发器
  // 在界面上永远点不动——界面拿不到、也不该拿到明文口令。
  const manual = body?.manual === true;
  if (!manual && trigger.type === 'webhook' && trigger.secret) {
    const provided = req.headers['x-icolink-trigger-secret'];
    if (!safeEqual(String(provided || ''), trigger.secret)) {
      throw new HttpError(401, '触发器口令不正确', 'trigger_secret_invalid');
    }
  }
  const eventId = typeof body?.eventId === 'string' ? body.eventId.trim().slice(0, 80) : '';
  const result = await core.triggerManager.fire(trigger.id, {
    reason:
      typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 120) : '手动触发',
    // 外部事件用它做幂等：同一个 eventId 在去抖窗口内只跑一次。
    eventKey: eventId ? `webhook:${trigger.id}:${eventId}` : '',
    dedupeSec: 600,
    manual,
  });
  if (result.skipped) {
    // 限频/去重是「这次不跑」，回 200；权限、参数、模板、内部错误要按
    // 真实状态码回：外部调用方才能区分「稍后重试」和「重试无用」。
    if (Number(result.status) >= 400) {
      throw new HttpError(Number(result.status), result.reason, result.code || 'trigger_blocked');
    }
    if (result.code === 'trigger_blocked') {
      throw new HttpError(500, result.reason, 'trigger_blocked');
    }
    sendJson(res, 200, {
      skipped: true,
      reason: result.reason,
      ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
      ...(result.reasonParams ? { reasonParams: result.reasonParams } : {}),
    });
    return true;
  }
  // 与其它运行接口一样只回公开形状：内部记录里有 design、permission
  // 这些不该由一次触发回给调用方的东西。
  sendJson(res, 201, { run: publicRun(result.run) });
  return true;
}

function cancelTrigger({ core }, res, triggerId) {
  sendJson(res, 200, core.triggerManager.cancelLast(triggerId));
  return true;
}
