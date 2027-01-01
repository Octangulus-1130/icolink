/* eslint-disable complexity, max-lines-per-function -- 规划模型调用内的模型选择/超时/安全边界/解析错误分类集中处理。 */
import path from 'node:path';
import { executeHarness } from '../runner.js';
import { authorizeCwd } from '../security.js';
import { resolveSandboxPolicy } from '../sandbox/policy.js';
import { resolveLimitsPolicy } from '../sandbox/limits.js';
import { buildPlannerPrompt } from './prompt.js';
import { expandPlanBlocks, parsePlannerJson } from './parse.js';
import { repairStructuredPlan, sanitizeHumanText, validateStructuredPlan } from './structured.js';
import { callPlannerApi, plannerApiFailureMessage, plannerApiHost } from './api.js';
import { nonNegativeNumberOrNull } from '../measure.js';

const DEFAULT_TIMEOUT_MS = 75_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 75_000;

/** G3.2/G4.1：默认规划模型的“速度/可靠”基础分；还会叠加能力画像与实证评分，不再只靠固定顺序。 */
export const PLANNER_HARNESS_SPEED = Object.freeze({
  dsh: 30,
  workbuddy: 24,
  opencode: 22,
  claude: 20,
  qwen: 18,
  gemini: 16,
  cursor: 12,
  codex: 8,
});

export const PLANNER_HARNESS_PREFERENCE = Object.freeze([
  'dsh',
  'workbuddy',
  'opencode',
  'claude',
  'qwen',
  'gemini',
  'cursor',
  'codex',
]);

function plannerHarnessScore(item, { capabilityProfiles = {}, scores = {} } = {}) {
  const id = item?.id || '';
  let score = Number.isFinite(Number(PLANNER_HARNESS_SPEED[id])) ? Number(PLANNER_HARNESS_SPEED[id]) : 10;
  // 能力画像里对规划有用的声明（结构化输出/标准输入/可切模型/流式）小幅加分；
  // 只是参考，不会把明显较慢的默认项推到前面。
  const profile = capabilityProfiles?.[id];
  const entries = profile && typeof profile.entries === 'object' ? profile.entries : {};
  for (const key of ['jsonOutput', 'stdinPrompt', 'modelSelect', 'streaming']) {
    const entry = entries[key];
    if (entry && entry.value !== false && entry.value !== null && entry.value !== undefined) score += 1.5;
  }
  const empirical = Number(scores?.[id]?.score);
  if (Number.isFinite(empirical)) score += Math.max(-3, Math.min(4, empirical / 25));
  return score;
}

export function choosePlannerHarness(ranked, wanted = '', options = {}) {
  const list = Array.isArray(ranked) ? ranked.filter((item) => item && item.id) : [];
  const ids = list.map((item) => item.id);
  if (wanted && ids.includes(wanted)) return wanted;
  if (!list.length) return '';
  let best = null;
  let bestScore = -Infinity;
  for (const item of list) {
    // 同分时尊重 ranked 的既有顺序（用户勾选顺序/能力评分），不按字母或固定 id 强排。
    const score = plannerHarnessScore(item, options);
    if (score > bestScore) {
      best = item.id;
      bestScore = score;
    }
  }
  return best || ids[0] || '';
}

export function plannerLlmSettings(core, request) {
  const planner = request?.settings?.planner || core?.config?.settings?.planner || {};
  const llm = planner.llm && typeof planner.llm === 'object' ? planner.llm : {};
  const source = llm.source === 'api' ? 'api' : 'local';
  const timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(llm.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const totalTimeoutMs = Math.max(
    3000,
    Math.min(MAX_TIMEOUT_MS, Number(llm.totalTimeoutMs) || DEFAULT_TOTAL_TIMEOUT_MS),
  );
  const api = llm.api && typeof llm.api === 'object' ? llm.api : {};
  return {
    enabled: llm.enabled === 'off' ? 'off' : llm.enabled === 'on' ? 'on' : 'auto',
    source,
    harnessId: typeof llm.harnessId === 'string' ? llm.harnessId.trim() : '',
    timeoutMs,
    totalTimeoutMs,
    maxPromptChars: Number(llm.maxPromptChars) || 6000,
    maxOutputChars: Number(llm.maxOutputChars) || 24000,
    api,
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' };
  }
  const tokens = nonNegativeNumberOrNull(raw.tokens, 1e12);
  const tokensSource =
    raw.tokensSource === 'measured' || raw.tokensSource === 'estimated'
      ? raw.tokensSource
      : raw.tokensSource === 'unknown'
        ? 'unknown'
        : raw.source === 'measured' || raw.source === 'estimated'
          ? raw.source
          : raw.source === 'unknown'
            ? 'unknown'
            : tokens !== null
              ? 'measured'
              : 'unknown';
  const rawCostSource =
    raw.costSource === 'measured' || raw.costSource === 'estimated'
      ? raw.costSource
      : raw.costSource === 'unknown'
        ? 'unknown'
        : raw.source === 'measured' || raw.source === 'estimated'
          ? raw.source
          : 'unknown';
  const rawCost = nonNegativeNumberOrNull(raw.costUsd, 1e6);
  const legacyTokenOnlyZero = !raw.costSource && rawCost === 0 && tokens !== null && tokens > 0;
  const costUsd = rawCostSource !== 'unknown' && rawCost !== null && !legacyTokenOnlyZero ? rawCost : null;
  return {
    tokens: tokens !== null ? Math.round(tokens) : null,
    costUsd,
    tokensSource: tokens !== null ? tokensSource : 'unknown',
    costSource: costUsd !== null ? rawCostSource : 'unknown',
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
        host: detail.host || '',
        hasKey: detail.hasKey === true,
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
  signal,
}) {
  if (!core?.config || !harness) return { ok: false, code: 'error', message: 'planner runner unavailable' };
  if (!cwd || typeof cwd !== 'string') {
    return { ok: false, code: 'error', message: 'planner cwd missing' };
  }
  if (signal?.aborted) return { ok: false, code: 'cancelled', message: '已取消规划' };
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1000, timeoutMs),
  );
  const onAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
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
    const cancelledResult =
      cancelled || /cancel|abort|interrupt/i.test(String(result?.reason || result?.error || ''));
    return {
      ok: false,
      code: cancelledResult
        ? 'cancelled'
        : result?.reason === 'timeout_idle' || result?.reason === 'timeout_total'
          ? 'timeout'
          : 'error',
      message: result?.error || result?.reason || 'planner call failed',
      durationMs: result?.durationMs || 0,
    };
  } catch (error) {
    return {
      ok: false,
      code: cancelled ? 'cancelled' : timedOut || controller.signal.aborted ? 'timeout' : 'error',
      message: String(error?.message || error).slice(0, 200),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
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
  signal = null,
  deadlineAt = 0,
  maxTokens = null,
}) {
  const settings = plannerLlmSettings(core, request);
  const externalSignal = signal || request?.signal || null;
  if (externalSignal?.aborted) {
    return {
      ok: false,
      code: 'cancelled',
      message: '已取消规划',
      durationMs: 0,
      source: settings.source,
      harnessId,
    };
  }
  const ceiling = core?.config?.settings?.budget?.limits || {};
  if (ceiling.maxTokens === 0 || ceiling.maxCostUsd === 0) {
    return { ok: false, code: 'budget', message: '规划预算不足', source: settings.source, usage: null };
  }
  let wantedTimeout =
    timeoutMs !== undefined && timeoutMs !== null
      ? Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
      : settings.timeoutMs;
  const deadline = Number(deadlineAt || request?.deadlineAt) || 0;
  if (deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 50) {
      return {
        ok: false,
        code: 'timeout',
        message: '规划总等待时间已到上限',
        durationMs: 0,
        source: settings.source,
        harnessId,
      };
    }
    wantedTimeout = Math.max(50, Math.min(wantedTimeout, remaining));
  }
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
      signal: externalSignal,
      maxTokens,
    });
    const usage = result.ok ? result.usage || null : null;
    writeApiAudit(core, {
      ok: result.ok === true,
      code: result.code || '',
      status: result.status || 0,
      provider: result.provider || api.provider || '',
      model: result.model || api.model || '',
      host: plannerApiHost(api.baseUrl),
      hasKey: Boolean(apiKey),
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
  let abortHandler = null;
  let abortPromise = null;
  try {
    const timerPromise = new Promise((resolve) => {
      watchdog = setTimeout(
        () => resolve({ ok: false, code: 'timeout', message: '规划超时' }),
        wantedTimeout + 500,
      );
    });
    if (externalSignal) {
      abortPromise = new Promise((resolve) => {
        abortHandler = () => resolve({ ok: false, code: 'cancelled', message: '已取消规划' });
        if (externalSignal.aborted) abortHandler();
        else externalSignal.addEventListener('abort', abortHandler, { once: true });
      });
    }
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
          signal: externalSignal,
          maxTokens,
        }),
      ),
      timerPromise,
      ...(abortPromise ? [abortPromise] : []),
    ]);
  } catch (error) {
    response = {
      ok: false,
      code: externalSignal?.aborted ? 'cancelled' : 'error',
      message: String(error?.message || error).slice(0, 200),
    };
  } finally {
    if (watchdog) clearTimeout(watchdog);
    if (externalSignal && abortHandler) externalSignal.removeEventListener('abort', abortHandler);
  }
  const durationMs = Date.now() - started;
  if (!response || !response.ok) {
    const rawCode = response?.code || '';
    const code = [
      'timeout',
      'budget',
      'cancelled',
      'unauthorized',
      'rate_limited',
      'bad_url',
      'redirect_refused',
      'bad_request',
      'bad_json',
      'response_too_large',
      'error',
    ].includes(rawCode)
      ? rawCode
      : 'error';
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
export async function callPlannerLlm({
  core,
  request,
  ctx,
  harnessId,
  signal = null,
  deadlineAt = 0,
  validateNodes = null,
  maxTokens = null,
}) {
  const settings = plannerLlmSettings(core, request);
  const externalSignal = signal || request?.signal || null;
  const deadline = Number(deadlineAt || request?.deadlineAt) || 0;
  const prompt = buildPlannerPrompt(request, ctx);
  const maxAttempts = 2;
  let totalDuration = 0;
  let last = null;
  const reasonOf = (code) => {
    if (code === 'timeout') return 'timeout';
    if (code === 'budget') return 'budget';
    if (code === 'no_key') return 'no_key';
    if (code === 'no_harness') return 'no_harness';
    if (code === 'cancelled') return 'cancelled';
    if (code === 'bad_json' || code === 'response_too_large') return 'invalid_output';
    return 'error';
  };
  const canRetry = (attempt) => {
    if (attempt >= maxAttempts) return false;
    if (externalSignal?.aborted) return false;
    if (deadline && deadline - Date.now() < 500) return false;
    return true;
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (externalSignal?.aborted) {
      return {
        ok: false,
        reason: 'cancelled',
        code: 'cancelled',
        message: '已取消规划',
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(null),
        source: settings.source,
        harnessId: harnessId || '',
        provider: '',
        model: '',
      };
    }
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
      signal: externalSignal,
      deadlineAt: deadline,
      maxTokens,
    });
    totalDuration += response.durationMs || 0;
    const base = {
      source: response.source || settings.source,
      harnessId: response.harnessId || harnessId || '',
      provider: response.provider || '',
      model: response.model || '',
    };
    if (!response.ok) {
      const reason = reasonOf(response.code);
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
        'rate_limited',
        'redirect_refused',
        'response_too_large',
        'timeout',
        'cancelled',
      ].includes(response.code);
      if (nonRetryable || !canRetry(attempt)) return last;
      continue;
    }
    const parse = parsePlannerJson(response.text);
    if (!parse.ok) {
      last = {
        ok: false,
        reason: 'invalid_output',
        code: 'invalid_output',
        message: parse.message || '规划输出不合法',
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(response.usage),
        ...base,
      };
      if (!canRetry(attempt)) return last;
      continue;
    }
    try {
      let expanded;
      if (Object.prototype.hasOwnProperty.call(parse.value, 'nodes')) {
        const structured = validateStructuredPlan(repairStructuredPlan(parse.value), ctx);
        if (!structured.ok) {
          last = {
            ok: false,
            reason: 'invalid_output',
            code: 'invalid_output',
            message: structured.message || '规划输出不合法',
            durationMs: totalDuration,
            attempts: attempt,
            usage: normalizeUsage(response.usage),
            ...base,
          };
          if (!canRetry(attempt)) return last;
          continue;
        }
        expanded = structured;
      } else {
        expanded = expandPlanBlocks(parse.value, ctx);
        if (!expanded.ok) {
          last = {
            ok: false,
            reason: 'invalid_output',
            code: 'invalid_output',
            message: expanded.message || '规划块不合法',
            durationMs: totalDuration,
            attempts: attempt,
            usage: normalizeUsage(response.usage),
            ...base,
          };
          if (!canRetry(attempt)) return last;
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
      if (typeof validateNodes === 'function') {
        const detail = validateNodes(expanded.nodes);
        if (!detail || detail.ok !== true) {
          last = {
            ok: false,
            reason: 'invalid_output',
            code: 'invalid_output',
            message: detail?.message || '规划步骤不够具体',
            durationMs: totalDuration,
            attempts: attempt,
            usage: normalizeUsage(response.usage),
            ...base,
          };
          if (!canRetry(attempt)) return last;
          continue;
        }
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
        code: 'invalid_output',
        message: String(error?.message || error).slice(0, 200),
        durationMs: totalDuration,
        attempts: attempt,
        usage: normalizeUsage(response.usage),
        ...base,
      };
      if (!canRetry(attempt)) return last;
    }
  }
  return (
    last || {
      ok: false,
      reason: 'error',
      code: 'error',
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
