/* eslint-disable complexity -- 规划模型调用内的模型选择/超时/安全边界/解析错误分类集中处理。 */
import path from 'node:path';
import { executeHarness } from '../runner.js';
import { authorizeCwd } from '../security.js';
import { resolveSandboxPolicy } from '../sandbox/policy.js';
import { resolveLimitsPolicy } from '../sandbox/limits.js';
import { buildPlannerPrompt } from './prompt.js';
import { expandPlanBlocks, parsePlannerJson } from './parse.js';
import { sanitizeHumanText, validateStructuredPlan } from './structured.js';
import { callPlannerApi, plannerApiFailureMessage } from './api.js';

const DEFAULT_TIMEOUT_MS = 75_000;
const MAX_TIMEOUT_MS = 120_000;

/** G3.2：默认规划模型优先快速可靠项，避免默认落到最慢的 Codex。 */
export const PLANNER_HARNESS_PREFERENCE = [
  'dsh',
  'workbuddy',
  'opencode',
  'claude',
  'qwen',
  'gemini',
  'cursor',
  'codex',
];

export function choosePlannerHarness(ranked, wanted = '') {
  const list = Array.isArray(ranked) ? ranked.filter((item) => item && item.id) : [];
  const ids = list.map((item) => item.id);
  if (wanted && ids.includes(wanted)) return wanted;
  for (const id of PLANNER_HARNESS_PREFERENCE) {
    if (ids.includes(id)) return id;
  }
  return ids[0] || '';
}

export function plannerLlmSettings(core, request) {
  const planner = request?.settings?.planner || core?.config?.settings?.planner || {};
  const llm = planner.llm && typeof planner.llm === 'object' ? planner.llm : {};
  const source = llm.source === 'api' ? 'api' : 'local';
  const timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(llm.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const api = llm.api && typeof llm.api === 'object' ? llm.api : {};
  return {
    enabled: llm.enabled === 'off' ? 'off' : llm.enabled === 'on' ? 'on' : 'auto',
    source,
    harnessId: typeof llm.harnessId === 'string' ? llm.harnessId.trim() : '',
    timeoutMs,
    maxPromptChars: Number(llm.maxPromptChars) || 6000,
    maxOutputChars: Number(llm.maxOutputChars) || 24000,
    api,
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' };
  }
  const tokens = Number(raw.tokens);
  const cost = Number(raw.costUsd);
  const source = ['measured', 'estimated'].includes(raw.source)
    ? raw.source
    : ['measured', 'estimated'].includes(raw.tokensSource)
      ? raw.tokensSource
      : 'unknown';
  const costSource = ['measured', 'estimated'].includes(raw.costSource) ? raw.costSource : 'unknown';
  return {
    tokens: Number.isFinite(tokens) && tokens >= 0 ? Math.round(tokens) : null,
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    tokensSource: Number.isFinite(tokens) ? source : 'unknown',
    costSource: Number.isFinite(cost) ? costSource : 'unknown',
  };
}

function writeApiAudit(core, detail) {
  try {
    core?.audit?.append?.({
      type: 'planner',
      event: 'planner.api_call',
      actor: { kind: 'orchestrator' },
      scope: { source: 'planner' },
      outcome: detail.ok ? 'ok' : 'failed',
      detail: {
        provider: detail.provider || '',
        model: detail.model || '',
        status: Number(detail.status) || 0,
        code: detail.code || '',
        durationMs: Number(detail.durationMs) || 0,
        tokens: detail.tokens ?? null,
      },
    });
  } catch {
    /* 审计失败不阻断规划 */
  }
}

async function defaultPlannerCall({
  core,
  harness,
  prompt,
  cwd,
  timeoutMs,
  sandbox,
  limitsPolicy,
  cwdGuard,
}) {
  if (!core?.config || !harness) return { ok: false, code: 'error', message: 'planner runner unavailable' };
  if (!cwd || typeof cwd !== 'string') {
    return { ok: false, code: 'error', message: 'planner cwd missing' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const merged = core.config.mergeHarnesses?.().find((x) => (x.merged || x).id === harness.id);
    const spec = merged?.merged || harness;
    let secrets = {};
    try {
      secrets = core.config.runtimeSecrets?.(spec) || {};
    } catch {
      secrets = {};
    }
    let extraEnv = null;
    if (spec.bridge === true && spec.baseUrlEnv && typeof core.config.bridgeEndpoint === 'function') {
      const endpoint = core.config.bridgeEndpoint(spec.id);
      if (endpoint) extraEnv = { [spec.baseUrlEnv]: endpoint };
    }
    const result = await executeHarness({
      harness: spec,
      prompt,
      cwd,
      timeoutMs: Math.max(1000, timeoutMs),
      signal: controller.signal,
      secrets,
      extraEnv,
      envPassthrough: Array.isArray(spec.envPassthrough) ? spec.envPassthrough : [],
      maxOutputChars: 24000,
      ...(sandbox ? { sandbox } : {}),
      ...(limitsPolicy ? { limitsPolicy } : {}),
      ...(typeof cwdGuard === 'function' ? { cwdGuard } : {}),
    });
    if (result?.state === 'COMPLETED') {
      return {
        ok: true,
        text: result.output || '',
        usage: result.usage || null,
        durationMs: result.durationMs || 0,
      };
    }
    return {
      ok: false,
      code: result?.reason === 'timeout_idle' || result?.reason === 'timeout_total' ? 'timeout' : 'error',
      message: result?.error || result?.reason || 'planner call failed',
      durationMs: result?.durationMs || 0,
    };
  } catch (error) {
    return {
      ok: false,
      code: controller.signal.aborted ? 'timeout' : 'error',
      message: String(error?.message || error).slice(0, 200),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 规划模型原始调用（CLI 或自有 OpenAI 兼容 API），供主规划与轻量复杂度分类共用。
 * 只返回文本/用量/耗时/错误类别，不抛技术错误，不泄露密钥与请求内容。
 */
export async function callPlannerModelRaw({
  core,
  request,
  ctx,
  system = '',
  user = '',
  prompt = '',
  timeoutMs,
  harnessId = '',
  customCall = null,
  purpose = 'plan',
}) {
  const settings = plannerLlmSettings(core, request);
  const ceiling = core?.config?.settings?.budget?.limits || {};
  if (ceiling.maxTokens === 0 || ceiling.maxCostUsd === 0) {
    return { ok: false, code: 'budget', message: '规划预算不足', source: settings.source, usage: null };
  }
  const wantedTimeout =
    timeoutMs !== undefined && timeoutMs !== null
      ? Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
      : settings.timeoutMs;
  if (settings.source === 'api') {
    const api = settings.api || {};
    const apiKey = typeof core?.config?.plannerApiKey === 'function' ? core.config.plannerApiKey() : '';
    const apiTimeout = Math.max(
      1000,
      Math.min(MAX_TIMEOUT_MS, Number(api.timeoutMs) || Math.min(wantedTimeout, 30_000)),
    );
    const result = await callPlannerApi({
      api,
      apiKey,
      system,
      user,
      timeoutMs: Math.min(wantedTimeout, apiTimeout),
      fetchImpl: core?.__plannerFetch || null,
    });
    const usage = result.ok ? result.usage || null : null;
    writeApiAudit(core, {
      ok: result.ok === true,
      code: result.code || '',
      status: result.status || 0,
      provider: result.provider || api.provider || '',
      model: result.model || api.model || '',
      durationMs: result.durationMs || 0,
      tokens: usage?.tokens ?? null,
    });
    if (!result.ok) {
      return {
        ok: false,
        code: result.code || 'error',
        message: plannerApiFailureMessage(result.code) || result.message || '规划 API 暂不可用',
        durationMs: result.durationMs || 0,
        source: 'api',
        provider: result.provider || api.provider || '',
        model: result.model || api.model || '',
        usage: null,
      };
    }
    return {
      ok: true,
      text: result.text || '',
      usage,
      durationMs: result.durationMs || 0,
      source: 'api',
      provider: result.provider || api.provider || '',
      model: result.model || api.model || '',
      harnessId: '',
      purpose,
    };
  }

  const harness = (ctx?.roster || []).find((item) => item.id === harnessId);
  if (!harness) {
    return { ok: false, code: 'no_harness', message: '找不到规划执行者', source: 'local', harnessId };
  }
  let cwd = typeof request?.target?.cwd === 'string' ? request.target.cwd : '';
  let sandboxPolicy = null;
  let limitsPolicy = null;
  let cwdGuard = null;
  const useDefault = !customCall && !request?.llmCall && !core?.__plannerLlmCall;
  if (useDefault) {
    // 规划器也是真实 Harness 调用：必须落在已授权的工作目录内，并沿用运行时的沙箱/资源上限。
    const roots = core?.config?.settings?.workspaceRoots || [];
    try {
      if (!cwd) throw new Error('missing cwd');
      cwd = authorizeCwd(cwd, roots).real;
    } catch {
      return {
        ok: false,
        code: 'error',
        message: '规划工作目录未授权',
        attempts: 0,
        source: 'local',
        harnessId,
      };
    }
    const rawSandboxProbe = core?.orchestrator?.sandboxProbe;
    const sandboxProbe =
      typeof rawSandboxProbe === 'function' ? rawSandboxProbe() : rawSandboxProbe || undefined;
    sandboxPolicy = resolveSandboxPolicy({
      requested: core?.config?.settings?.sandbox,
      probe: sandboxProbe,
    });
    if (sandboxPolicy.ok === false) {
      return {
        ok: false,
        code: 'error',
        message: sandboxPolicy.reason || '规划器沙箱不可用',
        attempts: 0,
        source: 'local',
        harnessId,
      };
    }
    const rawLimitsProbe = core?.orchestrator?.limitsProbe;
    const limitsProbe = typeof rawLimitsProbe === 'function' ? rawLimitsProbe() : rawLimitsProbe || undefined;
    limitsPolicy = resolveLimitsPolicy({
      requested: core?.config?.settings?.resourceLimits,
      probe: limitsProbe,
    });
    if (limitsPolicy.ok === false) {
      return {
        ok: false,
        code: 'error',
        message: limitsPolicy.reason || '规划器资源上限不可用',
        attempts: 0,
        source: 'local',
        harnessId,
      };
    }
    cwdGuard = () => authorizeCwd(cwd, roots).real;
  }
  const call = customCall || request?.llmCall || core?.__plannerLlmCall || defaultPlannerCall;
  const promptText = prompt || `${system}\n\n${user}`;
  const started = Date.now();
  let response;
  let watchdog = null;
  try {
    const timerPromise = new Promise((resolve) => {
      watchdog = setTimeout(
        () => resolve({ ok: false, code: 'timeout', message: '规划超时' }),
        wantedTimeout + 500,
      );
    });
    response = await Promise.race([
      Promise.resolve(
        call({
          core,
          harness,
          prompt: promptText,
          system,
          user,
          timeoutMs: wantedTimeout,
          cwd,
          sandbox: sandboxPolicy
            ? { policy: sandboxPolicy, readOnlyRoots: [cwd, path.join(cwd, '.git')] }
            : sandboxPolicy,
          limitsPolicy,
          cwdGuard,
          purpose,
        }),
      ),
      timerPromise,
    ]);
  } catch (error) {
    response = { ok: false, code: 'error', message: String(error?.message || error).slice(0, 200) };
  } finally {
    if (watchdog) clearTimeout(watchdog);
  }
  const durationMs = Date.now() - started;
  if (!response || !response.ok) {
    const code = response?.code === 'timeout' ? 'timeout' : response?.code === 'budget' ? 'budget' : 'error';
    return {
      ok: false,
      code,
      message: String(response?.message || '').slice(0, 200),
      durationMs,
      attempts: 1,
      usage: normalizeUsage(response?.usage),
      source: 'local',
      harnessId,
    };
  }
  return {
    ok: true,
    text: response.text || '',
    usage: normalizeUsage(response.usage),
    durationMs,
    source: 'local',
    harnessId,
  };
}

/**
 * 规划 LLM 调用：失败会重试一次，连续失败才回退通用多步并人话提示。
 */
export async function callPlannerLlm({ core, request, ctx, harnessId }) {
  const settings = plannerLlmSettings(core, request);
  const prompt = buildPlannerPrompt(request, ctx);
  const maxAttempts = 2;
  let totalDuration = 0;
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await callPlannerModelRaw({
      core,
      request,
      ctx,
      system: prompt.system,
      user: prompt.user,
      prompt: prompt.text,
      timeoutMs: settings.timeoutMs,
      harnessId,
      purpose: 'plan',
    });
    totalDuration += response.durationMs || 0;
    const base = {
      source: response.source || settings.source,
      harnessId: response.harnessId || harnessId || '',
      provider: response.provider || '',
      model: response.model || '',
    };
    if (!response.ok) {
      const reason =
        response.code === 'timeout'
          ? 'timeout'
          : response.code === 'budget'
            ? 'budget'
            : response.code === 'no_key'
              ? 'no_key'
              : response.code === 'no_harness'
                ? 'no_harness'
                : 'error';
      last = {
        ok: false,
        reason,
        message: String(response.message || '').slice(0, 200),
        durationMs: totalDuration,
        attempts: attempt,
        usage: response.usage || normalizeUsage(null),
        ...base,
        code: response.code || 'error',
      };
      const nonRetryable = [
        'no_key',
        'no_harness',
        'budget',
        'bad_url',
        'bad_request',
        'unauthorized',
        'redirect_refused',
        'timeout',
      ].includes(response.code);
      if (nonRetryable || attempt >= maxAttempts) return last;
      continue;
    }
    const parse = parsePlannerJson(response.text);
    if (!parse.ok) {
      last = {
        ok: false,
        reason: 'invalid_output',
        message: parse.message || '规划输出不合法',
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(response.usage),
        ...base,
      };
      if (attempt >= maxAttempts) return last;
      continue;
    }
    try {
      let expanded;
      if (Object.prototype.hasOwnProperty.call(parse.value, 'nodes')) {
        const structured = validateStructuredPlan(parse.value, ctx);
        if (!structured.ok) {
          last = {
            ok: false,
            reason: 'invalid_output',
            message: structured.message || '规划输出不合法',
            durationMs: totalDuration,
            attempts: attempt,
            usage: normalizeUsage(response.usage),
            ...base,
          };
          if (attempt >= maxAttempts) return last;
          continue;
        }
        expanded = structured;
      } else {
        expanded = expandPlanBlocks(parse.value, ctx);
        if (!expanded.ok) {
          last = {
            ok: false,
            reason: 'invalid_output',
            message: expanded.message || '规划块不合法',
            durationMs: totalDuration,
            attempts: attempt,
            usage: normalizeUsage(response.usage),
            ...base,
          };
          if (attempt >= maxAttempts) return last;
          continue;
        }
        // 旧 blocks/tasks 形态也统一清理成面向普通人的理由，不暴露 JSON/内部 id。
        const legacySummary = sanitizeHumanText(expanded.rationale?.summary, 500);
        const legacyReasons = (expanded.rationale?.reasons || [])
          .map((item) => sanitizeHumanText(item?.text, 200))
          .filter(Boolean)
          .slice(0, 8)
          .map((text) => ({ code: 'llm_plan', text }));
        expanded = {
          ...expanded,
          rationale: {
            summary: legacySummary || expanded.rationale?.summary || '',
            reasons: legacyReasons,
          },
          warnings: (expanded.warnings || []).map((item) => String(item).slice(0, 200)),
        };
      }
      return {
        ok: true,
        nodes: expanded.nodes,
        warnings: expanded.warnings,
        title: expanded.title,
        rationale: expanded.rationale,
        moduleIds: expanded.moduleIds,
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(response.usage),
        ...base,
      };
    } catch (error) {
      last = {
        ok: false,
        reason: 'invalid_output',
        message: String(error?.message || error).slice(0, 200),
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(response.usage),
        ...base,
      };
      if (attempt >= maxAttempts) return last;
    }
  }
  return (
    last || {
      ok: false,
      reason: 'error',
      message: '规划模型调用失败',
      durationMs: totalDuration,
      attempts: maxAttempts,
      usage: normalizeUsage(null),
      source: settings.source,
      harnessId: harnessId || '',
      provider: '',
      model: '',
    }
  );
}
