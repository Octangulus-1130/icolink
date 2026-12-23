/**
 * MCP 客户端权限路由（Batch 2 第八组）。
 *
 * 权限变更必须进审计：HTTP 不能成为绕过 CLI 那条规则的旁路。响应只回
 * 客户端配置本身，不夹带任何一次调用的凭据。
 */

import { HttpError } from '../security.js';
import { defaultMcpClient } from '../mcp-permissions.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';

export function createMcpClientRoutes({ core }) {
  return async function handleMcpClients(req, res, { pathname, method }) {
    // MCP 客户端权限（A-402 / C02）：此前只有 CLI，界面无法查看「这个客户端
    // 到底能做什么」。权限变更必须进审计——HTTP 不能成为绕过那条规则的旁路。
    const mcpClientMatch = /^\/api\/mcp-clients(?:\/([a-z0-9_-]{1,40}))?$/.exec(pathname);
    if (mcpClientMatch) {
      const clientId = mcpClientMatch[1] || '';
      if (method === 'GET' && !clientId) {
        sendJson(res, 200, {
          // default 是内置身份，不可改；单独返回，界面才能把它标成「兼容旧版」。
          default: defaultMcpClient(),
          clients: core.config.mcpClients || [],
        });
        return true;
      }
      if (method === 'POST' && !clientId) {
        const body = await readJsonBody(req);
        const result = core.config.upsertMcpClient(body);
        const scopeSize = (value) => {
          if (value === '*') return 'all';
          return String(Array.isArray(value) ? value.length : 0);
        };
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: result.created ? 'mcp.client.create' : 'mcp.client.update',
          detail: {
            client: result.client.id,
            harnesses: scopeSize(result.client.allow?.harnesses),
            projects: scopeSize(result.client.allow?.projects),
            actions: Object.entries(result.client.actions || {})
              .filter(([, on]) => on === true)
              .map(([name]) => name)
              .join(','),
            workflowRead: result.client.workflows?.read === true,
            workflowRun: result.client.workflows?.run === true,
            workflowIds: Array.isArray(result.client.workflows?.allowedIds)
              ? result.client.workflows.allowedIds.length
              : 0,
            workflowProjects:
              result.client.workflows?.projects == null
                ? 'inherit'
                : scopeSize(result.client.workflows.projects),
            workflowConfirm: result.client.workflows?.requireConfirm === true,
            confirm: result.client.requireConfirm === true,
          },
        });
        sendJson(res, result.created ? 201 : 200, {
          client: result.client,
          created: result.created,
        });
        return true;
      }
      if (method === 'DELETE' && clientId) {
        const result = core.config.removeMcpClient(clientId);
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: 'mcp.client.remove',
          detail: {
            client: result.before.id,
            actions: Object.entries(result.before.actions || {})
              .filter(([, on]) => on === true)
              .map(([name]) => name)
              .join(','),
          },
        });
        sendJson(res, 200, { removed: true });
        return true;
      }
      throw new HttpError(405, '不支持的方法', 'method_not_allowed');
    }

    return false;
  };
}
