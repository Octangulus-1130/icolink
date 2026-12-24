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
import { applyBaseline, baselineSummary, restoreBaseline } from '../safety-baseline.js';
import { probeLimitRuntime } from '../sandbox/limits.js';

export function createSettingsRoutes({ core, publicHarness }) {
  // 同一时刻只跑一次检测，后来者复用在跑的那次结果。
  let detectInflight = null;

  // eslint-disable-next-line complexity -- 设置路由按 method/pathname 线性分派，拆分反而增加跳转成本。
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

    // P2-6 批次 3：安全/资源边界摘要与推荐基线（只在用户显式调用时改设置）。
    if (pathname === '/api/settings/safety-baseline' && method === 'POST') {
      const body = await readJsonBody(req);
      const action = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
      if (action !== 'apply' && action !== 'restore') {
        throw new HttpError(400, 'action 只能是 apply 或 restore', 'baseline_action_invalid');
      }
      const before = core.config.settings;
      let limitsSupported = false;
      if (action === 'apply' && process.platform === 'linux') {
        try {
          const probe = await probeLimitRuntime();
          limitsSupported = probe?.runtime === true;
        } catch {
          limitsSupported = false;
        }
      }
      const result =
        action === 'apply'
          ? applyBaseline(before, { limitsSupported, now: new Date().toISOString() })
          : restoreBaseline(before);
      if (!result.patch) {
        sendJson(res, 200, {
          settings: before,
          applied: false,
          restored: false,
          changed: false,
          limitations: [],
          limitationsEn: [],
          summary: baselineSummary(before),
        });
        return true;
      }
      const settings = core.config.updateSettings(result.patch);
      let retention = null;
      if (settings.historyRetentionRuns !== before.historyRetentionRuns) {
        retention = core.store?.setRetention?.({ maxRuns: settings.historyRetentionRuns }) || null;
      }
      if (core.audit?.append) {
        core.audit.append({
          type: 'perm',
          event: 'perm.change',
          reason: action === 'apply' ? 'safetyBaseline.apply' : 'safetyBaseline.restore',
          detail: {
            sandboxMode: settings.sandbox?.mode || 'off',
            allowNetwork: settings.sandbox?.allowNetwork !== false,
            limits: settings.resourceLimits || {},
            budgetPolicy: settings.budget?.policy || 'stop',
          },
        });
      }
      sendJson(res, 200, {
        settings,
        retention,
        applied: action === 'apply',
        restored: action === 'restore' && result.restored === true,
        changed: true,
        limitations: result.limitations || [],
        limitationsEn: result.limitationsEn || [],
        summary: baselineSummary(settings),
      });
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
      // 返回设置后同步自动更新检查的开关状态（关闭时清掉已排的定时器）。
      try {
        core.updateChecker?.sync?.();
      } catch {
        /* 不影响设置保存 */
      }
      // 调小会立刻删除超出部分：把删了多少条明确回给界面，而不是让用户猜。
      sendJson(res, 200, { settings, retention, audit: auditPruned });
      return true;
    }

    return false;
  };
}
