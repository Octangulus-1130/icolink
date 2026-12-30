/* eslint-disable complexity -- 唯一一次 LLM 调用内的超时/解析/错误分类集中处理。 */
import path from 'node:path';
import { executeHarness } from '../runner.js';
import { authorizeCwd } from '../security.js';
import { resolveSandboxPolicy } from '../sandbox/policy.js';
import { resolveLimitsPolicy } from '../sandbox/limits.js';
import { buildPlannerPrompt } from './prompt.js';
import { expandPlanBlocks, parsePlannerJson } from './parse.js';
import { sanitizeHumanText, validateStructuredPlan } from './structured.js';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_TIMEOUT_MS = 120_000;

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
 * 规划 LLM 调用：严格最多 1 次、不创建 run、不写 run/store、不重试。
 */
export async function callPlannerLlm({ core, request, ctx, harnessId }) {
  const settings =
    (request.settings && request.settings.planner?.llm) || core?.config?.settings?.planner?.llm || {};
  const timeoutMs = Math.max(
    1000,
    Math.min(MAX_TIMEOUT_MS, Number(settings.timeoutMs) || DEFAULT_TIMEOUT_MS),
  );
  const prompt = buildPlannerPrompt(request, ctx);
  const harness = (ctx.roster || []).find((item) => item.id === harnessId);
  if (!harness) return { ok: false, reason: 'no_harness', message: '找不到规划执行者' };
  // 预算预检：上限为 0 时直接回退，不调用
  const ceiling = core?.config?.settings?.budget?.limits || {};
  if (ceiling.maxTokens === 0 || ceiling.maxCostUsd === 0) {
    return { ok: false, reason: 'budget', message: '规划预算不足' };
  }
  const useDefault = !request.llmCall && !core?.__plannerLlmCall;
  let cwd = typeof request.target?.cwd === 'string' ? request.target.cwd : '';
  let sandboxPolicy = null;
  let limitsPolicy = null;
  let cwdGuard = null;
  if (useDefault) {
    // 规划器也是真实 Harness 调用：必须落在已授权的工作目录内，并沿用运行时的沙箱/资源上限。
    const roots = core?.config?.settings?.workspaceRoots || [];
    try {
      if (!cwd) throw new Error('missing cwd');
      cwd = authorizeCwd(cwd, roots).real;
    } catch {
      return { ok: false, reason: 'error', message: '规划工作目录未授权', attempts: 0 };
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
        reason: 'error',
        message: sandboxPolicy.reason || '规划器沙箱不可用',
        attempts: 0,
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
        reason: 'error',
        message: limitsPolicy.reason || '规划器资源上限不可用',
        attempts: 0,
      };
    }
    cwdGuard = () => authorizeCwd(cwd, roots).real;
  }
  const call = request.llmCall || core?.__plannerLlmCall || defaultPlannerCall;
  const started = Date.now();
  let response;
  let watchdog = null;
  try {
    const timerPromise = new Promise((resolve) => {
      watchdog = setTimeout(
        () => resolve({ ok: false, code: 'timeout', message: '规划超时' }),
        timeoutMs + 500,
      );
    });
    response = await Promise.race([
      Promise.resolve(
        call({
          core,
          harness,
          prompt: prompt.text,
          system: prompt.system,
          user: prompt.user,
          timeoutMs,
          cwd,
          sandbox: sandboxPolicy
            ? { policy: sandboxPolicy, readOnlyRoots: [cwd, path.join(cwd, '.git')] }
            : sandboxPolicy,
          limitsPolicy,
          cwdGuard,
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
      reason: code,
      message: String(response?.message || '').slice(0, 200),
      durationMs,
      attempts: 1,
      usage: normalizeUsage(response?.usage),
    };
  }
  const parse = parsePlannerJson(response.text);
  if (!parse.ok) {
    return {
      ok: false,
      reason: 'invalid_output',
      message: parse.message || '规划输出不合法',
      durationMs,
      attempts: 1,
      usage: normalizeUsage(response.usage),
    };
  }
  try {
    let expanded;
    if (Object.prototype.hasOwnProperty.call(parse.value, 'nodes')) {
      const structured = validateStructuredPlan(parse.value, ctx);
      if (!structured.ok) {
        return {
          ok: false,
          reason: 'invalid_output',
          message: structured.message || '规划输出不合法',
          durationMs,
          attempts: 1,
          usage: normalizeUsage(response.usage),
        };
      }
      expanded = structured;
    } else {
      expanded = expandPlanBlocks(parse.value, ctx);
      if (!expanded.ok) {
        return {
          ok: false,
          reason: 'invalid_output',
          message: expanded.message || '规划块不合法',
          durationMs,
          attempts: 1,
          usage: normalizeUsage(response.usage),
        };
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
      durationMs,
      attempts: 1,
      usage: normalizeUsage(response.usage),
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid_output',
      message: String(error?.message || error).slice(0, 200),
      durationMs,
      attempts: 1,
      usage: normalizeUsage(response.usage),
    };
  }
}
