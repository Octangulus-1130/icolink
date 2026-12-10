/**
 * 设置、密钥与检测路由（Batch 2 第六组）。
 *
 * 保存设置时，保留策略与审计保留当场生效，权限相关变更逐条进审计；
 * 检测用模块内的 in-flight promise 合并重复点击，避免叠加子进程。
 */

import { HttpError } from '../security.js';
import { clearDetectCache } from '../registry.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';

export function createSettingsRoutes({ core, publicHarness }) {
  // 同一时刻只跑一次检测，后来者复用在跑的那次结果。
  let detectInflight = null;

  return async function handleSettings(req, res, { pathname, method }) {
    if (pathname === '/api/secrets' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const key = typeof body.key === 'string' ? body.key : '';
      const result = core.config.setSecret(key, typeof body.value === 'string' ? body.value : '');
      if (!result) throw new HttpError(400, '不支持的密钥名', 'invalid_secret');
      // 只回「是否已配置」，密钥本身不回传。
      sendJson(res, 200, { secrets: core.config.secretsSummary() });
      return true;
    }

    if (pathname === '/api/detect' && method === 'POST') {
      // 探测现在是并发异步的，不再独占事件循环，但也没必要让重复点击
      // 叠加成一堆子进程。同一时刻只跑一次，后来者复用在跑的那次结果。
      if (!detectInflight) {
        detectInflight = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          clearDetectCache();
          return (await core.config.listHarnessesAsync()).map(publicHarness);
        })().finally(() => {
          detectInflight = null;
        });
      }
      sendJson(res, 200, { harnesses: await detectInflight });
      return true;
    }

    if (pathname === '/api/settings' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const before = core.config.settings.historyRetentionRuns;
      const beforeAudit = core.config.settings.auditRetentionDays;
      const beforeFull = core.config.settings.allowFullAccess === true;
      // 沙箱与资源上限的「降级」比开完全访问更隐蔽：required→off 之后每次
      // 运行都裸跑，而界面上只是少了一行提示。变更必须进审计。
      const beforeSandbox = core.config.settings.sandbox?.mode || 'off';
      const beforeLimits = core.config.settings.resourceLimits?.mode || 'off';
      const beforeRoots = Array.isArray(core.config.settings.workspaceRoots)
        ? core.config.settings.workspaceRoots.length
        : 0;
      const settings = core.config.updateSettings(body);
      // 保留策略改完当场生效（P-301）。只写配置文件的话，用户看到的是
      // 「保存成功，但历史还是 40 条」，下次启动才变。
      let retention = null;
      if (settings.historyRetentionRuns !== before) {
        retention = core.store.setRetention({ maxRuns: settings.historyRetentionRuns });
      }
      // 审计保留（A-410）同理：改小了要当场删，否则用户以为已经清了。
      let auditPruned = null;
      if (settings.auditRetentionDays !== beforeAudit && core.audit) {
        core.audit.retentionDays = settings.auditRetentionDays;
        auditPruned = core.audit.prune();
      }
      // 权限开关的变更进审计（A-410 第 5 条）。只记「改了什么」，
      // 不记路径原文——审计文件要能长期保留。
      if (core.audit) {
        if (settings.allowFullAccess !== beforeFull) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'allowFullAccess',
            detail: {
              before: beforeFull,
              after: settings.allowFullAccess === true,
              roots: Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0,
            },
          });
        }
        const afterSandbox = settings.sandbox?.mode || 'off';
        if (afterSandbox !== beforeSandbox) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'sandbox.mode',
            detail: {
              before: beforeSandbox,
              after: afterSandbox,
              allowNetwork: settings.sandbox?.allowNetwork !== false,
            },
          });
        }
        const afterLimits = settings.resourceLimits?.mode || 'off';
        if (afterLimits !== beforeLimits) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'resourceLimits.mode',
            detail: {
              before: beforeLimits,
              after: afterLimits,
              roots: Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0,
            },
          });
        }
        const afterRoots = Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0;
        if (afterRoots !== beforeRoots) {
          // 只记数量：工作区根就是「谁的家目录」，原文不该落进长期文件。
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'workspaceRoots',
            detail: { before: beforeRoots, after: afterRoots },
          });
        }
      }
      // 调小会立刻删除超出部分：把删了多少条明确回给界面，而不是让用户猜。
      sendJson(res, 200, { settings, retention, audit: auditPruned });
      return true;
    }

    return false;
  };
}
