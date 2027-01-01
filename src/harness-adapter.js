/**
 * 统一 HarnessAdapter 契约（3.x B04）。
 *
 * 这里不替换现有 registry/runner：它们已经承载真实探测、启动与取消细节。
 * 本模块提供稳定的上层 contract 和结果归一化，让调度器/未来适配器不必依赖
 * 某个 CLI 的原始返回形状，同时保留 raw/stderr/usage/parser 等诊断字段。
 */

export const ADAPTER_METHODS = Object.freeze([
  'detect',
  'capability',
  'auth',
  'prepare',
  'execute',
  'stream',
  'cancel',
  'resume',
  'normalizeResult',
]);

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

function finiteMetric(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function finiteUsage(raw) {
  if (!raw || typeof raw !== 'object') return { tokens: null, costUsd: null, source: 'unknown' };
  return {
    ...raw,
    tokens: finiteMetric(raw.tokens),
    costUsd: finiteMetric(raw.costUsd),
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'unknown',
  };
}

/**
 * 归一化一次 Harness 执行结果。
 * - 保留 Harness 特有扩展字段；只规范上层已知语义。
 * - 部分完成、超时、取消、空输出不伪装成成功。
 * - completion 是比 state 更细的终态说明：complete / partial / empty / failed / timed_out / cancelled。
 */
// eslint-disable-next-line complexity -- 结果归一化逐字段处理终态/截断/扩展信息，集中一处便于审计。
export function normalizeHarnessResult(raw = {}, { harnessId = '' } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const state = String(source.state || 'FAILED').toUpperCase();
  const safeState = TERMINAL_STATES.has(state) ? state : 'FAILED';
  const output = typeof source.output === 'string' ? source.output : '';
  const truncated = source.truncated === true || source.outputLimit?.spillTruncated === true;
  const hasOutput = output.trim().length > 0 || String(source.thinking || '').trim().length > 0;
  let completion = 'failed';
  if (safeState === 'COMPLETED') {
    if (truncated || source.partial === true) completion = 'partial';
    else if (!hasOutput) completion = 'empty';
    else completion = 'complete';
  } else if (safeState === 'TIMED_OUT') completion = 'timed_out';
  else if (safeState === 'CANCELLED') completion = 'cancelled';
  return {
    ...source,
    ...(harnessId ? { harnessId: String(source.harnessId || harnessId) } : {}),
    state: safeState,
    exitCode:
      source.exitCode === null || source.exitCode === undefined || source.exitCode === ''
        ? null
        : Number.isFinite(Number(source.exitCode))
          ? Number(source.exitCode)
          : null,
    reason: typeof source.reason === 'string' ? source.reason : '',
    output,
    outputEmpty: !hasOutput,
    completion,
    partial: completion === 'partial',
    truncated,
    error: typeof source.error === 'string' ? source.error : source.error ? String(source.error) : '',
    durationMs: Number.isFinite(Number(source.durationMs)) ? Math.max(0, Number(source.durationMs)) : 0,
    usage: finiteUsage(source.usage),
    warnings: Array.isArray(source.warnings) ? source.warnings : [],
  };
}

/**
 * 造一个可验证的 HarnessAdapter。所有方法都必须在创建时给出；缺失立即报错，
 * 而不是等到某条偶发路径（例如取消或恢复）才在运行时发现。
 */
export function createHarnessAdapter(parts = {}) {
  const id = String(parts.id || '').trim();
  if (!id) throw new Error('HarnessAdapter 需要 id');
  const missing = ADAPTER_METHODS.filter((key) => typeof parts[key] !== 'function');
  if (missing.length) throw new Error(`HarnessAdapter ${id} 缺少方法：${missing.join('、')}`);
  const normalize = parts.normalizeResult;
  return Object.freeze({
    id,
    detect: (...args) => parts.detect(...args),
    capability: (...args) => parts.capability(...args),
    auth: (...args) => parts.auth(...args),
    prepare: (...args) => parts.prepare(...args),
    execute: async (...args) => {
      const result = await parts.execute(...args);
      const normalized = normalize(result || {}, { harnessId: id });
      // 自定义 normalizeResult 只在原结果上补充，不允许丢掉核心不变量。
      return normalizeHarnessResult(normalized || result || {}, { harnessId: id });
    },
    stream: (...args) => parts.stream(...args),
    cancel: (...args) => parts.cancel(...args),
    resume: (...args) => parts.resume(...args),
    normalizeResult: (result) =>
      normalizeHarnessResult(normalize(result || {}, { harnessId: id }) || result || {}, { harnessId: id }),
  });
}
