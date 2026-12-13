/**
 * 沙箱策略（A-407）：把「用户要求」和「本机实际能力」合成一个结论。
 *
 * 三条原则，都是计划里写死的：
 * 1. **默认可关**：`mode: 'off'` 是默认值，普通任务不该被沙箱折腾。
 * 2. **要求即强制**：`mode: 'required'` 且本机没有可用机制时**拒绝启动**，
 *    绝不静默降级成普通进程——那等于把「我以为隔离了」变成一次假安全。
 * 3. **不夸大**：`prefer` 只在有机制时启用；结论里带上机制名与它能覆盖的维度，
 *    让界面能说清「这只是文件隔离，网络没关」。
 */

import { probeSandbox } from './probe.js';

export const SANDBOX_MODES = Object.freeze(['off', 'prefer', 'required']);

/** 默认策略：不隔离。要隔离得显式写。 */
export const DEFAULT_SANDBOX_POLICY = Object.freeze({
  mode: 'off',
  // 是否允许联网。只有机制支持 network 维度时才可能真的关掉。
  allowNetwork: true,
});

/**
 * 归一化用户输入。
 *
 * 非法 mode 回落到 `off` 而不是 `required`：宁可少隔离一次，也不要因为一个拼写
 * 错误让所有任务起不来——但 `required` 写错时用户可以立刻看到没生效吗？看不到。
 * 所以未知值单独记在 `reason` 里，由调用方决定要不要提示。
 */
export function normalizeSandboxPolicy(raw, base = DEFAULT_SANDBOX_POLICY) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawMode = source.mode === undefined ? base.mode : String(source.mode).trim().toLowerCase();
  const mode = SANDBOX_MODES.includes(rawMode) ? rawMode : base.mode;
  const allowNetwork =
    source.allowNetwork === undefined ? base.allowNetwork === true : source.allowNetwork === true;
  return {
    mode,
    allowNetwork,
    ...(SANDBOX_MODES.includes(rawMode)
      ? {}
      : { reason: `未知的沙箱模式「${rawMode}」，按 ${base.mode} 处理` }),
  };
}

/**
 * 结算这次运行的沙箱策略。
 *
 * @param {{requested?: object, probe?: object}} input
 * @returns {{ok: boolean, mode: 'off'|'enforced', mechanism: string, levels: string[],
 *   allowNetwork: boolean, reason: string}}
 *   `ok:false` 表示「要求隔离但做不到」，调用方必须拒绝启动。
 */
export function resolveSandboxPolicy({ requested = null, probe = null } = {}) {
  const policy = normalizeSandboxPolicy(requested);
  const capability = probe || probeSandbox();

  // 枚举外的值**不能静默回落 off**：用户写了「require」「strict」这类拼错时，
  // 他要的是「必须有沙箱」，而回落 off 会给他一次未隔离的真实运行，只在
  // reason 里留一句话。与「要求隔离但做不到」同等对待：拒绝启动。
  const rawMode =
    requested && typeof requested === 'object' && requested.mode !== undefined
      ? String(requested.mode).trim().toLowerCase()
      : '';
  if (rawMode && !SANDBOX_MODES.includes(rawMode)) {
    return {
      ok: false,
      mode: 'off',
      mechanism: '',
      mechanismPath: '',
      levels: [],
      allowNetwork: policy.allowNetwork,
      reason: `未知的沙箱模式「${requested.mode}」（只认 ${SANDBOX_MODES.join(' / ')}）`,
    };
  }

  if (policy.mode === 'off') {
    return {
      ok: true,
      mode: 'off',
      mechanism: '',
      levels: [],
      allowNetwork: policy.allowNetwork,
      reason: policy.reason || '未要求沙箱',
    };
  }

  if (!capability.best) {
    const why = capability.note || '本机没有可用的系统级沙箱机制';
    if (policy.mode === 'required') {
      return {
        ok: false,
        mode: 'off',
        mechanism: '',
        levels: [],
        allowNetwork: policy.allowNetwork,
        reason: `要求沙箱但无法提供：${why}`,
      };
    }
    return {
      ok: true,
      mode: 'off',
      mechanism: '',
      levels: [],
      allowNetwork: policy.allowNetwork,
      reason: `没有可用的沙箱机制（${why}），按未隔离运行`,
    };
  }

  const levels = [...(capability.levels || [])];
  const notes = [];
  // 机制找到了，但二进制本身不可信（拿不到实路径 / 同组或其他用户可写）：
  // 这种「enforced」是假的，任何人都能换掉那个文件。失败关闭优先。
  const bestInfo = (capability.mechanisms || []).find((item) => item.id === capability.best) || null;
  const distrust =
    bestInfo && (bestInfo.trusted === false || bestInfo.realpathFailed || bestInfo.writableByOthers)
      ? `沙箱程序不可信（${bestInfo.path || '未知路径'}：${
          bestInfo.trustReason || (bestInfo.writableByOthers ? '同组或其他用户可写' : '无法解析实路径')
        }）`
      : '';
  if (distrust) {
    if (policy.mode === 'required') {
      return {
        ok: false,
        mode: 'off',
        mechanism: '',
        mechanismPath: '',
        levels: [],
        allowNetwork: policy.allowNetwork,
        reason: `要求沙箱但无法提供：${distrust}`,
      };
    }
    return {
      ok: true,
      mode: 'off',
      mechanism: '',
      mechanismPath: '',
      levels: [],
      allowNetwork: policy.allowNetwork,
      reason: `${distrust}，按未隔离运行`,
    };
  }
  // 用户关掉网络，但这个机制不支持 network 维度：必须说出来，不能默认「已关」。
  if (policy.allowNetwork === false && !levels.includes('network')) {
    notes.push('该机制不支持限制网络，联网仍可用');
  }
  return {
    ok: true,
    mode: 'enforced',
    mechanism: capability.best,
    // 绝对实路径：启动时直接用它，不再让 spawn 按 PATH 重新解析。
    mechanismPath: bestInfo?.path || '',
    levels,
    // 「只读」只对写成立：sandbox-exec 下读是全开的，界面与审计要能区分。
    readScope: bestInfo?.readScope || 'restricted',
    allowNetwork: policy.allowNetwork,
    reason: [`使用 ${capability.best} 隔离`, ...notes].join('；'),
  };
}
