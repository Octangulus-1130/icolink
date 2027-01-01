/* eslint-disable complexity -- OpenAI 兼容 API 客户端的状态映射/超时/响应上限/重定向拒绝集中核对。 */
/**
 * G3.2 规划 LLM 的自有 OpenAI 兼容 API 客户端。
 *
 * 安全边界：
 * - 只允许 http/https Base URL，拒绝凭据、查询串与片段；
 * - 不跟随重定向（3xx 直接拒绝），密钥只放到 Authorization 请求头；
 * - 响应体硬上限 256KB，超时使用 AbortController；
 * - 任何错误文本都不包含 API Key、请求头或响应正文。
 */

export const PLANNER_API_PROVIDERS = Object.freeze({
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  custom: {
    id: 'custom',
    label: '自定义',
    baseUrl: '',
    defaultModel: '',
  },
});

import { nonNegativeNumberOrNull } from '../measure.js';

const PLANNER_API_DEFAULT_TIMEOUT_MS = 30_000;
export const PLANNER_API_MAX_RESPONSE_BYTES = 256 * 1024;

export function sanitizePlannerBaseUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim().slice(0, 300);
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (url.search || url.hash) return '';
  if (!url.hostname) return '';
  return url.toString().replace(/\/+$/, '');
}

function sanitizePlannerModelName(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .slice(0, 80)
    .replace(/[\u0000-\u001f\u007f]/g, '');
}

function clampTimeout(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1000, Math.min(120_000, Math.round(n)));
}

/** 把任意输入收口成 settings.planner.llm.api（永远不含密钥）。 */
export function sanitizePlannerApiConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const provider = ['deepseek', 'openai', 'custom'].includes(source.provider) ? source.provider : 'deepseek';
  const preset = PLANNER_API_PROVIDERS[provider];
  const baseUrlRaw = sanitizePlannerBaseUrl(source.baseUrl);
  const baseUrl = baseUrlRaw || (provider === 'custom' ? '' : preset.baseUrl);
  const model = sanitizePlannerModelName(source.model);
  return {
    provider,
    baseUrl,
    model,
    timeoutMs: clampTimeout(source.timeoutMs, PLANNER_API_DEFAULT_TIMEOUT_MS),
  };
}

export function plannerApiDisplayName(api) {
  const cfg = sanitizePlannerApiConfig(api);
  const preset = PLANNER_API_PROVIDERS[cfg.provider] || PLANNER_API_PROVIDERS.custom;
  const model = cfg.model || preset.defaultModel || '模型';
  return `${preset.label} · ${model}`;
}

/** 审计只记 host（含端口），不记路径、查询串或密钥。 */
export function plannerApiHost(baseUrl) {
  const clean = sanitizePlannerBaseUrl(baseUrl);
  if (!clean) return '';
  try {
    return new URL(clean).host.toLowerCase();
  } catch {
    return '';
  }
}

export function plannerApiEndpoint(api) {
  const cfg = sanitizePlannerApiConfig(api);
  const base = cfg.baseUrl;
  if (!base) return '';
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base.replace(/\/+$/, '')}/chat/completions`;
}

function shortErrorFromStatus(status) {
  if (status === 401 || status === 403)
    return { code: 'unauthorized', message: '规划 API 鉴权失败，请检查 API Key' };
  if (status === 429) return { code: 'rate_limited', message: '规划 API 请求过于频繁，请稍后重试' };
  if (status === 404) return { code: 'bad_request', message: '规划 API 地址或模型不存在' };
  if (status >= 400 && status < 500)
    return { code: 'bad_request', message: '规划 API 请求被拒绝，请检查模型名和地址' };
  if (status >= 500) return { code: 'error', message: '规划 API 服务暂时不可用' };
  return { code: 'error', message: '规划 API 调用失败' };
}

async function readBodyLimited(res, limit) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return { ok: false, tooLarge: true, text: '' };
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > limit) return { ok: false, tooLarge: true, text: '' };
  return { ok: true, text };
}

/**
 * 调用一次 Chat Completions 兼容接口。返回值只含文本/用量/耗时或人话错误。
 */
export async function callPlannerApi({
  api,
  apiKey,
  system,
  user,
  timeoutMs,
  fetchImpl = null,
  maxResponseBytes = PLANNER_API_MAX_RESPONSE_BYTES,
  signal = null,
  maxTokens = null,
} = {}) {
  const cfg = sanitizePlannerApiConfig(api);
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return { ok: false, code: 'no_key', message: '还没有配置规划 API 密钥' };
  const endpoint = plannerApiEndpoint(cfg);
  if (!endpoint) return { ok: false, code: 'bad_url', message: '规划 API 地址不可用，请填写 http(s) 地址' };
  const model = cfg.model || PLANNER_API_PROVIDERS[cfg.provider]?.defaultModel || '';
  if (!model) return { ok: false, code: 'bad_request', message: '请填写规划 API 的模型名' };
  const effectiveTimeout = clampTimeout(timeoutMs, cfg.timeoutMs);
  if (signal?.aborted) {
    return { ok: false, code: 'cancelled', message: '已取消规划', durationMs: 0 };
  }
  const controller = new AbortController();
  let timeoutResolve = null;
  let timedOut = false;
  let cancelled = false;
  const watchdog = new Promise((resolve) => {
    timeoutResolve = resolve;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    timeoutResolve?.({ ok: false, watchdog: true });
  }, effectiveTimeout);
  const onAbort = () => {
    cancelled = true;
    controller.abort();
    timeoutResolve?.({ ok: false, cancelled: true });
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const started = Date.now();
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const tokenLimit = Number(maxTokens);
  const body = {
    model,
    messages: [
      { role: 'system', content: String(system || '') },
      { role: 'user', content: String(user || '') },
    ],
    temperature: 0,
    stream: false,
    ...(Number.isFinite(tokenLimit) && tokenLimit > 0
      ? { max_tokens: Math.max(1, Math.min(4096, Math.round(tokenLimit))) }
      : {}),
    ...(cfg.provider === 'custom' ? {} : { response_format: { type: 'json_object' } }),
  };
  try {
    const res = await Promise.race([
      Promise.resolve().then(() =>
        fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: 'manual',
        }),
      ),
      watchdog,
    ]);
    const durationMs = Date.now() - started;
    if (res?.watchdog === true) {
      return { ok: false, code: 'timeout', message: '规划 API 响应超时', durationMs };
    }
    if (res?.cancelled === true) {
      return { ok: false, code: 'cancelled', message: '已取消规划', durationMs };
    }
    const status = Number(res?.status) || 0;
    if (status >= 300 && status < 400) {
      return {
        ok: false,
        code: 'redirect_refused',
        status,
        message: '规划 API 返回了重定向，出于密钥安全已拒绝跟随；请直接填写最终地址',
        durationMs,
      };
    }
    if (!res || res.ok !== true) {
      const mapped = shortErrorFromStatus(status);
      return { ok: false, code: mapped.code, status, message: mapped.message, durationMs };
    }
    const read = await readBodyLimited(res, maxResponseBytes);
    if (!read.ok && read.tooLarge) {
      return { ok: false, code: 'response_too_large', status, message: '规划 API 响应过大', durationMs };
    }
    let data;
    try {
      data = JSON.parse(read.text);
    } catch {
      return { ok: false, code: 'bad_json', status, message: '规划 API 返回了无法解析的内容', durationMs };
    }
    const content = data?.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content : '';
    if (!text.trim()) {
      return { ok: false, code: 'bad_json', status, message: '规划 API 没有返回文字内容', durationMs };
    }
    const promptTokens = nonNegativeNumberOrNull(data?.usage?.prompt_tokens, 1e12);
    const completionTokens = nonNegativeNumberOrNull(data?.usage?.completion_tokens, 1e12);
    const totalTokens = nonNegativeNumberOrNull(data?.usage?.total_tokens, 1e12);
    const tokens =
      totalTokens !== null
        ? Math.round(totalTokens)
        : promptTokens !== null && completionTokens !== null
          ? Math.round(promptTokens + completionTokens)
          : null;
    return {
      ok: true,
      text,
      usage:
        tokens === null ? null : { tokens, costUsd: null, tokensSource: 'measured', costSource: 'unknown' },
      durationMs,
      status,
      provider: cfg.provider,
      model,
    };
  } catch (error) {
    const durationMs = Date.now() - started;
    if (cancelled || signal?.aborted) {
      return { ok: false, code: 'cancelled', message: '已取消规划', durationMs };
    }
    if (timedOut || controller.signal.aborted || error?.name === 'AbortError') {
      return { ok: false, code: 'timeout', message: '规划 API 响应超时', durationMs };
    }
    return { ok: false, code: 'error', message: '无法连接规划 API，请检查网络和地址', durationMs };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function testPlannerConnection({ api, apiKey, fetchImpl, timeoutMs, signal } = {}) {
  const result = await callPlannerApi({
    api,
    apiKey,
    system: '你是连通性测试助手。只输出 JSON 对象：{"ok":true}',
    user: '请返回 {"ok":true}',
    timeoutMs: timeoutMs || 15_000,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(signal ? { signal } : {}),
  });
  if (!result.ok) return { ok: false, code: result.code || 'error', message: result.message || '连接失败' };
  let parsedOk = false;
  try {
    const match = /\{[\s\S]*\}/.exec(result.text);
    parsedOk = Boolean(match && JSON.parse(match[0]).ok === true);
  } catch {
    parsedOk = false;
  }
  if (!parsedOk) {
    return { ok: false, code: 'bad_json', message: 'API 已连接，但返回格式不符合要求，请确认模型可用' };
  }
  return {
    ok: true,
    message: '连接成功',
    durationMs: result.durationMs || 0,
    provider: result.provider,
    model: result.model,
    tokens: result.usage?.tokens ?? null,
  };
}

export function plannerApiFailureMessage(code) {
  switch (code) {
    case 'no_key':
      return '还没有配置规划 API 密钥';
    case 'cancelled':
      return '已取消规划';
    case 'timeout':
      return '规划 API 响应超时';
    case 'unauthorized':
      return '规划 API 鉴权失败，请检查 API Key';
    case 'rate_limited':
      return '规划 API 请求过于频繁，请稍后重试';
    case 'bad_url':
      return '规划 API 地址不可用';
    case 'redirect_refused':
      return '规划 API 返回重定向，已拒绝跟随';
    case 'response_too_large':
      return '规划 API 响应过大';
    case 'bad_json':
      return '规划 API 返回格式不符合要求';
    default:
      return '规划 API 暂时不可用';
  }
}
