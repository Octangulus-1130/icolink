/**
 * 设置、密钥与检测路由（Batch 2 第六组）。
 *
 * 保存设置时，保留策略与审计保留当场生效，权限相关变更逐条进审计；
 * 检测用模块内的 in-flight promise 合并重复点击，避免叠加子进程。
 */

/* eslint-disable max-lines-per-function -- 设置路由按 method/pathname 线性分派，拆分反而增加跳转成本。 */
import { HttpError, authorizeCwd } from '../security.js';
import { clearDetectCache } from '../registry.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { applyBaseline, baselineSummary, restoreBaseline } from '../safety-baseline.js';
import { probeLimitRuntime } from '../sandbox/limits.js';
import { sanitizePlannerApiConfig, testPlannerConnection, plannerApiHost } from '../planner/api.js';
import {
  EXPLORATION_RATE_MAX,
  EXPLORATION_RATE_MIN,
  normalizeExplorationRate,
} from '../harness-score/policy.js';

function sanitizeKeyInput(value) {
  if (typeof value !== 'string') return undefined;
  if (/[\u0000\r\n]/.test(value)) return undefined;
  return value.trim().slice(0, 200);
}

/** 从设置 PATCH 里剥出只写密钥：返回不含 apiKey 的 patch 与待写入的密钥值。 */
function extractPlannerApiKey(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { patch: body, key: undefined, present: false, invalid: false };
  }
  let key;
  let present = false;
  let invalid = false;
  const capture = (raw) => {
    present = true;
    const clean = sanitizeKeyInput(raw);
    if (clean === undefined) invalid = true;
    else key = clean;
  };
  const patch = { ...body };
  if (Object.prototype.hasOwnProperty.call(patch, 'plannerApiKey')) {
    capture(patch.plannerApiKey);
    delete patch.plannerApiKey;
  }
  if (patch.planner && typeof patch.planner === 'object' && !Array.isArray(patch.planner)) {
    const planner = { ...patch.planner };
    if (Object.prototype.hasOwnProperty.call(planner, 'apiKey')) {
      capture(planner.apiKey);
      delete planner.apiKey;
    }
    if (planner.llm && typeof planner.llm === 'object' && !Array.isArray(planner.llm)) {
      const llm = { ...planner.llm };
      if (Object.prototype.hasOwnProperty.call(llm, 'apiKey')) {
        capture(llm.apiKey);
        delete llm.apiKey;
      }
      planner.llm = llm;
    }
    patch.planner = planner;
  }
  return { patch, key, present, invalid };
}

function plannerAudit(core, event, detail = {}, outcome = 'ok') {
  try {
    core.audit?.append?.({
      type: 'planner',
      event,
      actor: { kind: 'user' },
      outcome,
      detail: { ...detail },
    });
  } catch {
    /* 审计失败不阻断设置保存 */
  }
}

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

    if (pathname === '/api/planner/test' && method === 'POST') {
      const body = await readJsonBody(req);
      const apiInput = body?.api && typeof body.api === 'object' ? body.api : body;
      const api = {
        provider: apiInput.provider,
        baseUrl: apiInput.baseUrl,
        model: apiInput.model,
        timeoutMs: apiInput.timeoutMs,
      };
      const safeApi = sanitizePlannerApiConfig(api);
      const savedApi = sanitizePlannerApiConfig(core.config.settings?.planner?.llm?.api || {});
      const keyProvided =
        Object.prototype.hasOwnProperty.call(body || {}, 'apiKey') ||
        Object.prototype.hasOwnProperty.call(apiInput || {}, 'apiKey');
      const rawInlineKey = body?.apiKey ?? apiInput?.apiKey;
      const inlineKey = sanitizeKeyInput(rawInlineKey);
      if (keyProvided && rawInlineKey !== undefined && rawInlineKey !== '' && inlineKey === undefined) {
        plannerAudit(
          core,
          'planner.api_tested',
          {
            ok: false,
            code: 'planner_key_invalid',
            provider: safeApi.provider,
            model: safeApi.model,
            host: plannerApiHost(safeApi.baseUrl),
            hasKey: false,
            durationMs: 0,
            tokens: null,
          },
          'failed',
        );
        sendJson(res, 200, {
          ok: false,
          code: 'planner_key_invalid',
          message: 'API Key 格式不合法',
          durationMs: 0,
          provider: '',
          model: '',
        });
        return true;
      }
      const storedKey = typeof core.config.plannerApiKey === 'function' ? core.config.plannerApiKey() : '';
      const hasInline = Boolean(inlineKey);
      const sameSavedBaseUrl = Boolean(safeApi.baseUrl) && safeApi.baseUrl === savedApi.baseUrl;
      // G4.3：没有重新输入 Key 时，已保存的旧 Key 只能用于已保存的 Base URL，
      // 绝不拿旧 Key 去请求新 host（或新地址），避免地址被改动后密钥被带到别处。
      if (!hasInline && storedKey && !sameSavedBaseUrl) {
        plannerAudit(
          core,
          'planner.api_tested',
          {
            ok: false,
            code: 'planner_key_required',
            provider: safeApi.provider || '',
            model: safeApi.model || '',
            host: plannerApiHost(safeApi.baseUrl),
            hasKey: false,
            durationMs: 0,
            tokens: null,
          },
          'failed',
        );
        sendJson(res, 200, {
          ok: false,
          code: 'planner_key_required',
          message: '更换了 API 地址，请重新输入 API Key 后再测试',
          durationMs: 0,
          provider: safeApi.provider || '',
          model: safeApi.model || '',
        });
        return true;
      }
      const key = hasInline ? inlineKey : storedKey;
      const result = await testPlannerConnection({
        api,
        apiKey: key,
        timeoutMs: body?.timeoutMs || apiInput.timeoutMs || 15_000,
      });
      plannerAudit(
        core,
        'planner.api_tested',
        {
          ok: result.ok === true,
          code: result.code || '',
          provider: safeApi.provider || '',
          model: safeApi.model || '',
          host: plannerApiHost(safeApi.baseUrl),
          hasKey: Boolean(key),
          durationMs: Number(result.durationMs) || 0,
          tokens: result.tokens ?? null,
        },
        result.ok === true ? 'ok' : 'failed',
      );
      sendJson(res, 200, {
        ok: result.ok === true,
        code: result.code || '',
        message: result.message || '',
        durationMs: Number(result.durationMs) || 0,
        provider: result.provider || '',
        model: result.model || '',
      });
      return true;
    }

    if (pathname === '/api/settings' && method === 'PATCH') {
      const rawBody = await readJsonBody(req);
      const {
        patch,
        key: plannerKey,
        present: plannerKeyPresent,
        invalid: plannerKeyInvalid,
      } = extractPlannerApiKey(rawBody);
      const body = patch;
      if (plannerKeyInvalid) {
        throw new HttpError(400, 'API Key 格式不合法', 'planner_key_invalid');
      }
      const before = core.config.settings.historyRetentionRuns;
      const beforeAudit = core.config.settings.auditRetentionDays;
      const beforeFull = core.config.settings.allowFullAccess === true;
      const beforePlanner = core.config.settings.planner || {};
      // 沙箱与资源上限的「降级」比开完全访问更隐蔽：required→off 之后每次
      // 运行都裸跑，而界面上只是少了一行提示。变更必须进审计。
      const beforeSandbox = core.config.settings.sandbox?.mode || 'off';
      const beforeWorkspaceIsolation = core.config.settings.workspaceIsolation === 'task' ? 'task' : 'shared';
      const beforeExplorationRate = normalizeExplorationRate(
        core.config.settings.empiricalScoring?.explorationRate,
      );
      const beforeLimits = core.config.settings.resourceLimits?.mode || 'off';
      const beforeRoots = Array.isArray(core.config.settings.workspaceRoots)
        ? core.config.settings.workspaceRoots.length
        : 0;
      const settingsPatch = { ...(body || {}) };
      delete settingsPatch.cwd;
      // 批次 7：工作区隔离模式显式给非法值时明确 400（不是静默回落默认）。
      if (
        Object.prototype.hasOwnProperty.call(settingsPatch, 'workspaceIsolation') &&
        settingsPatch.workspaceIsolation !== 'shared' &&
        settingsPatch.workspaceIsolation !== 'task'
      ) {
        throw new HttpError(
          400,
          'workspaceIsolation 只支持 shared（共享工作目录）或 task（每个写文件任务独立目录）',
          'workspace_isolation_invalid',
        );
      }
      // 批次 8A：探索采样概率显式非法值 400（不是静默回落 0），拒绝时不落盘。
      if (
        settingsPatch.empiricalScoring &&
        typeof settingsPatch.empiricalScoring === 'object' &&
        !Array.isArray(settingsPatch.empiricalScoring) &&
        Object.prototype.hasOwnProperty.call(settingsPatch.empiricalScoring, 'explorationRate')
      ) {
        const rawRate = settingsPatch.empiricalScoring.explorationRate;
        if (
          typeof rawRate !== 'number' ||
          !Number.isFinite(rawRate) ||
          rawRate < EXPLORATION_RATE_MIN ||
          rawRate > EXPLORATION_RATE_MAX
        ) {
          throw new HttpError(
            400,
            'explorationRate 只支持 0 到 0.5 之间的有限数值（0 表示关闭探索采样）',
            'exploration_rate_invalid',
          );
        }
      }
      // G3.1 / 原子性：在写入配置或密钥前先校验 cwd 是否存在且在允许范围；
      // 不存在/过宽（例如 C:\）直接拒绝，不留下“报错但配置已改”的半保存状态。
      let resolvedCwd;
      if (Object.prototype.hasOwnProperty.call(rawBody || {}, 'cwd') && typeof rawBody.cwd === 'string') {
        const wanted = rawBody.cwd.trim();
        if (wanted) {
          const candidateRoots = Array.isArray(settingsPatch.workspaceRoots)
            ? settingsPatch.workspaceRoots.filter((root) => typeof root === 'string' && root.trim())
            : Array.isArray(core.config.settings.workspaceRoots)
              ? core.config.settings.workspaceRoots
              : [];
          resolvedCwd = authorizeCwd(wanted, candidateRoots).real;
        } else {
          resolvedCwd = '';
        }
      }
      // G4.3：切换 Base URL 到不同 host（含部分 PATCH 让 api 回落到默认 host）时必须同时提供新的
      // API Key；同 host 路径变更可沿用旧 Key。校验在写入任何配置/密钥之前，拒绝时不留半保存状态，
      // 也绝不把旧 Key 带到新 host。
      const beforePlannerApi = sanitizePlannerApiConfig(beforePlanner?.llm?.api || {});
      if (Object.prototype.hasOwnProperty.call(settingsPatch, 'planner')) {
        const incomingPlanner =
          settingsPatch.planner &&
          typeof settingsPatch.planner === 'object' &&
          !Array.isArray(settingsPatch.planner)
            ? settingsPatch.planner
            : {};
        const incomingLlm =
          incomingPlanner.llm &&
          typeof incomingPlanner.llm === 'object' &&
          !Array.isArray(incomingPlanner.llm)
            ? incomingPlanner.llm
            : {};
        const candidateApi = sanitizePlannerApiConfig(incomingLlm.api);
        const beforeHost = plannerApiHost(beforePlannerApi.baseUrl);
        const nextHost = plannerApiHost(candidateApi.baseUrl);
        const incomingKey = plannerKeyPresent && typeof plannerKey === 'string' ? plannerKey.trim() : '';
        if (nextHost !== beforeHost && !incomingKey) {
          throw new HttpError(400, '更换了 API 地址，请重新输入 API Key 后再保存', 'planner_key_required');
        }
      }
      const settings = core.config.updateSettings(settingsPatch);
      if (plannerKeyPresent && plannerKey !== undefined) {
        core.config.setSecret?.('ICOLINK_PLANNER_API_KEY', plannerKey);
      }
      const plannerChanged =
        JSON.stringify(beforePlanner) !== JSON.stringify(settings.planner || {}) || plannerKeyPresent;
      if (plannerChanged) {
        const llm = settings.planner?.llm || {};
        plannerAudit(core, 'planner.config_changed', {
          source: llm.source === 'api' ? 'api' : 'local',
          harnessId: llm.harnessId || '',
          provider: llm.api?.provider || '',
          model: llm.api?.model || '',
          host: plannerApiHost(llm.api?.baseUrl),
          timeoutMs: Number(llm.timeoutMs) || 0,
          hasApiKey: Boolean(
            typeof core.config.plannerApiKey === 'function' ? core.config.plannerApiKey() : '',
          ),
          onboardingDone: settings.onboarding?.plannerDone === true,
        });
      }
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
        const afterWorkspaceIsolation = settings.workspaceIsolation === 'task' ? 'task' : 'shared';
        if (afterWorkspaceIsolation !== beforeWorkspaceIsolation) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'workspaceIsolation',
            detail: { before: beforeWorkspaceIsolation, after: afterWorkspaceIsolation },
          });
        }
        const afterExplorationRate = normalizeExplorationRate(settings.empiricalScoring?.explorationRate);
        if (afterExplorationRate !== beforeExplorationRate) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'empiricalScoring.explorationRate',
            detail: { before: beforeExplorationRate, after: afterExplorationRate },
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
      sendJson(res, 200, {
        settings,
        retention,
        audit: auditPruned,
        ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
        ...(typeof core.config.secretsSummary === 'function'
          ? { secrets: core.config.secretsSummary() }
          : {}),
      });
      return true;
    }

    return false;
  };
}
