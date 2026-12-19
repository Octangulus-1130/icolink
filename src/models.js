/**
 * 读取某个 Harness 当前可选的模型清单。
 *
 * 各家的「列模型」方式互不相同，没有统一协议：
 *   - WorkBuddy/codebuddy 把清单写死在 `--model` 的 help 文本里；
 *   - Ollama 有真正的 `ollama list`；
 *   - 走兼容网关的（dsh）得直接问网关的 `/models`；
 *   - Claude / Codex / Gemini 之类只有文档，命令行问不出来。
 * 所以这里不发明协议，只按预设里声明的 `modelsFrom` 去取；取不到就如实
 * 回 source='none'，界面回退成手填——比编一份静态列表可靠得多，
 * 静态列表一定会随 CLI 升级而过期，然后把人引到一个根本调不通的模型名上。
 *
 * 探测本身是只读的：只跑 help / list 这类命令，不改任何配置。
 */

import { spawn } from 'node:child_process';
import { probeInvocation, runAsNodeEnv } from './registry.js';
import { buildChildEnv } from './runner.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;
// help 输出里混着 stderr 的噪声日志，留足余量，但不要无限增长。
const MAX_OUTPUT_CHARS = 400_000;
const MAX_MODELS = 200;

/** 同一份清单没必要每次开详情页都重新跑一遍 help（那要加载十几 MB 的 bundle）。 */
const cache = new Map();

function cacheKey(harness) {
  return [
    harness?.id || '',
    harness?.resolvedCommand || harness?.command || '',
    // 换接口地址就是换了一份模型清单，缓存必须跟着失效。
    harness?.baseUrl || '',
  ].join('\u0000');
}

/** 把 {entry} / {root} 占位符换成真实路径；填不上就说明这次探测做不了。 */
function fillTemplates(list, harness) {
  const entry = harness?.resolvedEntry || '';
  const root = harness?.resolvedRoot || '';
  const out = [];
  for (const raw of list || []) {
    const text = String(raw)
      .replace(/\{entry\}/g, entry)
      .replace(/\{root\}/g, root);
    if (/\{(?:entry|root)\}/.test(text)) return null;
    out.push(text);
  }
  return out;
}

function runCapture(command, args, env, passthrough, harness) {
  return new Promise((resolve) => {
    let child;
    try {
      // Windows 的 .cmd/.bat（npm 全局安装的 CLI）不能直接 spawn，走与版本探测
      // 同一个 cmd.exe 包装；参数不安全时 probeInvocation 返回 null，按失败处理。
      const inv = probeInvocation(command, args);
      if (!inv) {
        resolve({ ok: false, text: '', reason: 'unsupported command' });
        return;
      }
      child = spawn(inv.command, inv.args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: Boolean(inv.verbatim),
        // 探测同样是子进程：不能因为它「只是读 help」就把整份 process.env 交出去。
        // 也不给它注入密钥：列模型/读 help 不需要凭据（HTTP 网关那类按 authEnv 单独发头）。
        env: buildChildEnv({ harness, extraEnv: env, passthrough }),
      });
    } catch (error) {
      resolve({ ok: false, text: '', reason: error?.message || 'spawn failed' });
      return;
    }

    let text = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      // 超时后必须真的收掉：help 卡住时子进程会一直占着句柄。
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      finish({ ok: false, text, reason: 'timeout' });
    }, TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    const collect = (chunk) => {
      if (text.length < MAX_OUTPUT_CHARS) text += chunk;
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => finish({ ok: false, text, reason: error?.message || 'spawn failed' }));
    child.on('close', (code) =>
      finish({
        ok: code === 0,
        text,
        reason: code === 0 ? '' : `exit ${code}`,
      }),
    );
  });
}

/** 去重、裁掉空项、限制条目数：清单再长也不该把界面撑爆。 */
function normalizeModels(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const name = String(raw || '').trim();
    if (!name || name.length > 120) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/** 从 help 文本里抓 `Currently supported: (a, b, c)` 这种单行清单。 */
function parseHelp(text, pattern) {
  let regex = pattern;
  if (typeof regex === 'string') {
    try {
      regex = new RegExp(regex);
    } catch {
      return [];
    }
  }
  if (!(regex instanceof RegExp)) return [];
  const matched = String(text || '').match(regex);
  if (!matched || !matched[1]) return [];
  return matched[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 从多行输出里按行抓（例如 `ollama list` 的表格）。 */
function parseLines(text, linePattern, skipLines) {
  let regex = linePattern;
  if (typeof regex === 'string') {
    try {
      regex = new RegExp(regex);
    } catch {
      return [];
    }
  }
  if (!(regex instanceof RegExp)) return [];
  const lines = String(text || '')
    .split(/\r?\n/)
    .slice(Math.max(0, Number(skipLines) || 0));
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const matched = line.match(regex);
    if (matched && matched[1]) out.push(matched[1].trim());
  }
  return out;
}

/**
 * 把 OpenAI 风格的模型清单 JSON 摊平成名字数组。
 *
 * 各家形状略有出入：`{data:[{id}]}` 是 OpenAI/兼容网关的标准形状，
 * `{models:[…]}` 是 Ollama 一系，也见过直接回一个字符串数组的。
 * 三种都收，认不出来就当没读到。
 */
function parseModelJson(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : null;
  if (!rows) return [];
  const out = [];
  for (const row of rows) {
    if (typeof row === 'string') out.push(row);
    else if (row && typeof row === 'object') {
      const name = row.id ?? row.name ?? row.model;
      if (typeof name === 'string') out.push(name);
    }
  }
  return out;
}

/**
 * 问网关要模型清单。
 *
 * 为什么不用 `new URL('/models', baseUrl)`：那样会把 baseUrl 里的路径前缀整个
 * 丢掉。网关的清单在 `https://host/v1/models`，而 `new URL('/models', …)`
 * 得到的是 `https://host/models`——一个回首页 HTML 的地址，JSON 解析必然失败，
 * 界面上就变成「这个 CLI 不提供模型清单」。dsh 自己就是这么拼的，所以它读不到。
 */
async function listModelsViaHttp(harness, spec, secrets, key, _options) {
  const base = String(harness?.baseUrl || harness?.defaultBaseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    return { models: normalizeModels(spec.fallback), source: 'unavailable' };
  }
  const suffix = String(spec.path || '/models');
  const target = `${base}${suffix.startsWith('/') ? '' : '/'}${suffix}`;

  const headers = { accept: 'application/json' };
  const token = spec.authEnv ? secrets?.[spec.authEnv] : '';
  if (token) headers.authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetch(target, {
      headers,
      method: 'GET',
      signal: AbortSignal.timeout(Math.min(Number(spec.timeoutMs) || 8000, TIMEOUT_MS)),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'timeout' : 'network';
    return { models: normalizeModels(spec.fallback), source: 'none', reason };
  }

  if (!response.ok) {
    return {
      models: normalizeModels(spec.fallback),
      source: 'none',
      reason: `HTTP ${response.status}`,
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    // 返回 HTML（打到了站点首页）或空体时走到这里。这是最典型的一种：
    // 地址拼错但服务还在，于是「有响应、没清单」。
    return { models: normalizeModels(spec.fallback), source: 'none', reason: 'not json' };
  }

  const models = normalizeModels(parseModelJson(payload));
  if (models.length) {
    const value = { models, source: 'http', reason: '' };
    cache.set(key, { at: Date.now(), value });
    return value;
  }
  return { models: normalizeModels(spec.fallback), source: 'none', reason: 'empty list' };
}

/**
 * @returns {Promise<{models: string[], source: string, reason?: string}>}
 *   source: 'static' | 'help' | 'lines' | 'http' | 'none' | 'unavailable'
 */
export async function listModels(harness, options = {}) {
  const spec = harness?.modelsFrom;
  if (!spec || typeof spec !== 'object') {
    return { models: [], source: 'none' };
  }

  // 静态声明只用于确实没有查询手段、且清单稳定的 Harness。
  if (Array.isArray(spec.models)) {
    return { models: normalizeModels(spec.models), source: 'static' };
  }

  const key = cacheKey(harness);
  const hit = cache.get(key);
  if (!options.refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.value;
  }

  // 网络探测不依赖本机装没装 CLI：网关通就能列，装之前也能先看到清单。
  if (spec.via === 'http') {
    return listModelsViaHttp(harness, spec, options.secrets || {}, key, options);
  }

  // 读模型清单要执行 CLI：未检测到安装（包括扫描命中但 --version 未通过、
  // 或扫描来源尚未拿到 resolvedCommand 的情况）一律不执行，避免打开详情页
  // 或轮询接口就替用户跑了一个没有通过探测的可执行文件。
  if (harness?.detected === false) {
    return { models: normalizeModels(spec.fallback), source: 'unavailable' };
  }
  if (harness?.installSource === 'scan' && !harness?.resolvedCommand) {
    return { models: normalizeModels(spec.fallback), source: 'unavailable' };
  }

  const command = harness?.resolvedCommand || harness?.command || '';
  // 命令还带着未填充的占位符（没找到安装）时，跑它只会得到一句 ENOENT。
  if (!command || /\{(?:entry|root)\}/.test(command)) {
    return { models: normalizeModels(spec.fallback), source: 'unavailable' };
  }

  const args = fillTemplates(spec.args || [], harness);
  if (!args) {
    return { models: normalizeModels(spec.fallback), source: 'unavailable' };
  }

  // help/list 也是「跑这个 CLI」，同样要过 runAsNodeEnv：打包后命令是宿主本体，
  // 少了 ELECTRON_RUN_AS_NODE 就只会拉起第二个应用实例，输出一片空白。
  const result = await runCapture(
    command,
    args,
    runAsNodeEnv(command, spec.env || {}),
    options.envPassthrough,
    harness,
  );
  const source = spec.via === 'lines' ? 'lines' : 'help';
  let models = [];
  if (result.ok || result.text) {
    models =
      spec.via === 'lines'
        ? parseLines(result.text, spec.linePattern, spec.skipLines)
        : parseHelp(result.text, spec.pattern);
  }
  models = normalizeModels(models);

  const value = models.length
    ? { models, source }
    : { models: normalizeModels(spec.fallback), source: 'none', reason: result.reason || 'no match' };

  cache.set(key, { at: Date.now(), value });
  return value;
}

/** 测试与「重新探测」按钮用：清掉缓存，下次一定重跑。 */
export function clearModelCache() {
  cache.clear();
}
