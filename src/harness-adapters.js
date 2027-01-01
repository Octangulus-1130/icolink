/**
 * 统一 HarnessAdapter 的预设适配器（阶段 4B）。
 *
 * 这里不替换现有 registry / runner / parsers，也不改写默认执行路径：
 * 每个预设（以及自定义 Harness）都能拿到一个满足九方法契约的适配器，
 * 各方法只做薄委托，方便调度器/外部壳/测试以同一份契约核对行为。
 */

import { authSourceFor, authStatusFor, inspectHarnessAsync, PRESETS, readHelpAsync } from './registry.js';
import { buildInvocation, executeHarness } from './runner.js';
import { createStreamParser } from './parsers.js';
import { buildProfile, declaredFromPreset } from './capabilities.js';
import { createHarnessAdapter, normalizeHarnessResult } from './harness-adapter.js';

/** 当前 runner 没有会话恢复执行路径；resume 只核对能力证据，绝不伪造恢复成功。 */
export const ADAPTER_RESUME_NOTE = '当前 runner 尚未提供会话恢复执行路径；resume 仅核对能力证据，未执行恢复';

function ownResumeSupport(profile) {
  const entry = profile?.entries?.resume;
  if (!entry || typeof entry !== 'object') return { support: 'unknown', supported: null };
  if (entry.value === false) return { support: 'absent', supported: false };
  if (entry.value !== true) return { support: 'unknown', supported: null };
  if (entry.source === 'probe') return { support: 'proven', supported: true };
  if (entry.source === 'declared') return { support: 'declared', supported: true };
  return { support: 'unknown', supported: null };
}

/**
 * 为一个合并后的 Harness 配置（内置预设、覆盖项或 custom）构造 adapter。
 * deps 是测试与扩展的注入点：任何一项给出时只调用它，不触碰真实探测/执行。
 */
export function adapterFromHarness(harness, deps = {}) {
  if (!harness || typeof harness !== 'object' || Array.isArray(harness)) {
    throw new Error('HarnessAdapter 需要 harness 对象');
  }
  const id = String(harness.id || '').trim();
  if (!id) throw new Error('HarnessAdapter 需要 id');
  const injected = deps && typeof deps === 'object' ? deps : {};
  const defaultSecrets = injected.secrets && typeof injected.secrets === 'object' ? injected.secrets : {};

  return createHarnessAdapter({
    id,
    detect: async (context = {}, options = {}) => {
      if (typeof injected.detect === 'function') return injected.detect(harness, context, options);
      return inspectHarnessAsync(harness, context, options);
    },
    capability: async (options = {}) => {
      if (typeof injected.capability === 'function') return injected.capability(harness, options);
      const requested = options && typeof options === 'object' ? options : {};
      if (requested.profile && typeof requested.profile === 'object') return requested.profile;
      if (injected.profile && typeof injected.profile === 'object') return injected.profile;
      const declared = declaredFromPreset(harness);
      if (requested.probe === true) {
        const readHelp = typeof injected.readHelp === 'function' ? injected.readHelp : readHelpAsync;
        const help = await readHelp(harness, { refresh: requested.refresh === true });
        return buildProfile({
          harnessId: id,
          declared,
          helpText: typeof help?.text === 'string' ? help.text : '',
          version: requested.version || help?.version || '',
        });
      }
      return buildProfile({ harnessId: id, declared, version: requested.version || '' });
    },
    auth: async (providedSecrets = defaultSecrets) => {
      if (typeof injected.auth === 'function') return injected.auth(harness, providedSecrets);
      const secrets = providedSecrets && typeof providedSecrets === 'object' ? providedSecrets : {};
      return {
        status: authStatusFor(harness, secrets),
        source: authSourceFor(harness, secrets),
        mode: harness.auth?.mode || 'none',
      };
    },
    prepare: async (prompt, options = {}) => {
      if (typeof injected.prepare === 'function') return injected.prepare(harness, prompt, options);
      return buildInvocation(harness, prompt);
    },
    execute: async (args = {}) => {
      if (typeof injected.execute === 'function') return injected.execute(harness, args);
      const input = args && typeof args === 'object' ? args : {};
      return executeHarness({ ...input, harness });
    },
    stream: (handlers = {}) => {
      if (typeof injected.stream === 'function') return injected.stream(harness, handlers);
      const format =
        typeof harness.streamFormat === 'string' && harness.streamFormat ? harness.streamFormat : 'plain';
      return createStreamParser(format, handlers);
    },
    cancel: (target) => {
      if (typeof injected.cancel === 'function') return injected.cancel(harness, target);
      const controller = target?.controller || target;
      if (!controller || typeof controller.abort !== 'function') return false;
      if (controller.signal?.aborted === true) return false;
      controller.abort();
      return true;
    },
    resume: async (context = {}) => {
      if (typeof injected.resume === 'function') return injected.resume(harness, context);
      const profile = context?.profile || injected.profile || null;
      const { support, supported } = ownResumeSupport(profile);
      return {
        supported,
        evidence: support,
        status: 'not_implemented',
        resumed: false,
        reason: ADAPTER_RESUME_NOTE,
      };
    },
    normalizeResult: (result) => normalizeHarnessResult(result || {}, { harnessId: id }),
  });
}

/** 为单个内置预设构造 adapter。 */
export function adapterForPreset(preset, deps = {}) {
  return adapterFromHarness(preset, deps);
}

/** 全部内置预设的 adapter（顺序与 PRESETS 一致）。 */
export function listPresetAdapters(deps = {}) {
  return PRESETS.map((preset) => adapterFromHarness(preset, deps));
}

/**
 * 按 id 查询 adapter。默认查内置预设；可传 harnesses 覆盖/附加自定义 Harness。
 */
export function adapterFor(id, { harnesses = PRESETS, deps = {} } = {}) {
  const key = String(id || '').trim();
  if (!key) return null;
  const list = Array.isArray(harnesses) ? harnesses : PRESETS;
  const spec = list.find((item) => item && item.id === key);
  return spec ? adapterFromHarness(spec, deps) : null;
}

/** 批量构造 adapter；默认覆盖所有内置预设。 */
export function listAdapters({ harnesses = PRESETS, deps = {} } = {}) {
  const list = Array.isArray(harnesses) ? harnesses : PRESETS;
  return list
    .filter((item) => item && typeof item === 'object')
    .map((item) => adapterFromHarness(item, deps));
}
