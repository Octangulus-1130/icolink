/**
 * 自动触发器路由（Batch 2 第三组）。
 *
 * 创建/更新/启停/测试/触发/取消六类操作都在这里；口令只保护外部 webhook
 * 入口，界面「立即触发」走 Bearer 令牌，所以 manual 请求不校验口令。
 * 响应只回摘要，明文口令永远不回到客户端。
 */

import { HttpError } from '../security.js';
import { publicRun } from '../store.js';
import { safeEqual } from '../util.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { knownHarnessIds as machineHarnessIds } from '../workflows/launch.js';
import { triggerSummary, validateTrigger } from '../triggers/schema.js';

export function createTriggerRoutes({ core }) {
  return async function handleTriggers(req, res, { pathname, method }) {
    const triggerWorkflow = (id) => core.workflows?.get?.(id) || null;
    // 响应只回摘要：口令是只写字段，创建/更新后也不该把明文再发回客户端。
    const publicTrigger = (item) => triggerSummary(item, triggerWorkflow(item.workflowId)?.name || '');
    // 不能引用下面工作流区块里的同名局部函数：那个 `const` 在本分支返回前还没初始化（TDZ）。
    const triggerHarnessIds = () => machineHarnessIds(core);
    const validateForStore = (trigger, { workflow, harnessIds }) =>
      validateTrigger(trigger, {
        workflow,
        harnessIds,
      });

    if (pathname === '/api/triggers' && method === 'GET') {
      const items = core.triggers.list((workflowId) => triggerWorkflow(workflowId)?.name || '');
      // armed 与实际状态分开报：禁用的、模板被删的、执行者被卸的都还在列表里，
      // 但用户要能一眼看出「它现在其实跑不起来」。
      const details = items.map((item) => {
        const full = core.triggers.get(item.id);
        return { ...item, status: core.triggerManager.statusOf(full) };
      });
      sendJson(res, 200, { triggers: details, running: core.triggerManager.running });
      return true;
    }

    if (pathname === '/api/triggers' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.triggers.create(body, {
        workflow: triggerWorkflow(body?.workflowId),
        harnessIds: triggerHarnessIds(),
        validate: validateForStore,
      });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      core.triggerManager.refresh();
      sendJson(res, 201, { trigger: publicTrigger(result.trigger) });
      return true;
    }

    const triggerMatch = /^\/api\/triggers\/(trg_[a-z0-9]{8,16})(\/fire|\/cancel|\/test)?$/.exec(pathname);
    if (triggerMatch) {
      const triggerId = triggerMatch[1];
      const action = triggerMatch[2] || '';
      const trigger = core.triggers.get(triggerId);
      if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');

      if (!action && method === 'GET') {
        sendJson(res, 200, {
          trigger: publicTrigger(trigger),
          status: core.triggerManager.statusOf(trigger),
        });
        return true;
      }

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        // 开关单独走一条：PATCH 里带 enabled 也认，但 setEnabled 不重校验模板，
        // 「模板暂时不可用」不该阻止用户先把触发器关掉。
        if (body && Object.keys(body).length === 1 && typeof body.enabled === 'boolean') {
          const result = core.triggers.setEnabled(triggerId, body.enabled);
          if (!result.ok) throw new HttpError(404, result.error, result.code);
          core.triggerManager.refresh();
          sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
          return true;
        }
        const workflowId = body?.workflowId !== undefined ? body.workflowId : trigger.workflowId;
        const result = core.triggers.update(triggerId, body, {
          workflow: triggerWorkflow(workflowId),
          harnessIds: triggerHarnessIds(),
          validate: validateForStore,
        });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        core.triggerManager.refresh();
        sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
        return true;
      }

      if (!action && method === 'DELETE') {
        const result = core.triggers.remove(triggerId);
        if (!result.ok) throw new HttpError(404, result.error, result.code);
        core.triggerManager.refresh();
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (action === '/test' && method === 'POST') {
        // 测试触发：只校验（模板/执行者/项目/参数/目录/口令），不启动运行、
        // 不记触发、不占去重与限频窗口。返回检查清单 + 运行计划摘要。
        sendJson(res, 200, await core.triggerManager.test(triggerId));
        return true;
      }

      if (action === '/fire' && method === 'POST') {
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
        const result = await core.triggerManager.fire(triggerId, {
          reason:
            typeof body?.reason === 'string' && body.reason.trim()
              ? body.reason.trim().slice(0, 120)
              : '手动触发',
          // 外部事件用它做幂等：同一个 eventId 在去抖窗口内只跑一次。
          eventKey: eventId ? `webhook:${triggerId}:${eventId}` : '',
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
          sendJson(res, 200, { skipped: true, reason: result.reason });
          return true;
        }
        // 与其它运行接口一样只回公开形状：内部记录里有 design、permission
        // 这些不该由一次触发回给调用方的东西。
        sendJson(res, 201, { run: publicRun(result.run) });
        return true;
      }

      if (action === '/cancel' && method === 'POST') {
        const result = core.triggerManager.cancelLast(triggerId);
        sendJson(res, 200, result);
        return true;
      }

      throw new HttpError(405, '这个触发器不支持该操作', 'method_not_allowed');
    }

    return false;
  };
}
