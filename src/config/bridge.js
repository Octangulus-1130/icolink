/**
 * 协议转译判断（Batch 1 抽离）。
 *
 * 这里只根据 Harness 配置回答「provider 与端点是不是同一种协议、要不要开转译」。
 * 不读写配置文件、不碰进程；ConfigStore 只负责保存用户选择。
 */

import { dshProviderFrom, providerApiOf } from '../runner.js';

/** 这个 Harness 该不该出现「协议转译」开关。 */
export function bridgeAppliesTo(harness) {
  return Boolean(harness?.baseUrlEnv) && harness?.wire === 'anthropic';
}

/**
 * 从地址推断端点说的是哪种协议。
 *
 * 只认有把握的形状：`/anthropic`、anthropic.com 是 Anthropic；`/v1`、
 * openai.com、学校网关是 OpenAI。其余返回空串——不知道就别猜，猜错会把
 * 请求翻译成对方看不懂的形状，比不转译更糟。
 */
export function endpointProtocolOf(url) {
  const value = String(url || '')
    .trim()
    .toLowerCase();
  if (!value) return '';
  if (value.includes('anthropic.com') || value.includes('/anthropic')) return 'anthropic-messages';
  if (value.includes('openai.com') || value.includes('/v1') || value.includes('/openai')) {
    return 'openai-completions';
  }
  // 学校网关（westlake）是 OpenAI-only；这条是实测出来的，不是猜的。
  if (value.includes('westlake.edu.cn')) return 'openai-completions';
  return '';
}

/** 这个 Harness 实际会发出的协议：provider-overlay 看 provider，其余看 wire。 */
function providerProtocolOf(harness) {
  if (harness?.baseUrlVia === 'provider-overlay') {
    const provider = dshProviderFrom(harness.modelPatch, harness.model || '');
    return providerApiOf(harness.modelPatch, provider) || '';
  }
  return harness?.wire === 'anthropic' ? 'anthropic-messages' : '';
}

/**
 * 该不该开转译：由「provider 协议」与「端点协议」是否一致决定。
 *
 * 转译层两个方向都支持；协议未知时返回 unknown，让调用方保留用户的手动选择，
 * 而不是硬开一个可能失败的开关。
 */
export function decideBridge(harness) {
  const providerApi = providerProtocolOf(harness);
  const endpointApi = endpointProtocolOf(harness?.baseUrl);
  const base = { providerApi, endpointApi };
  if (!bridgeAppliesTo(harness)) return { ...base, auto: false, reason: 'unsupported' };
  if (!harness?.baseUrl) return { ...base, auto: false, reason: 'no_url' };
  if (!providerApi || !endpointApi) return { ...base, auto: false, reason: 'unknown' };
  if (providerApi === endpointApi) return { ...base, auto: false, reason: 'matched' };
  if (providerApi === 'anthropic-messages' && endpointApi === 'openai-completions') {
    return { ...base, auto: true, reason: 'mismatch' };
  }
  if (providerApi === 'openai-completions' && endpointApi === 'anthropic-messages') {
    return { ...base, auto: true, reason: 'mismatch_reverse' };
  }
  return { ...base, auto: false, reason: 'unknown' };
}

/** 手动模式：auto 是默认，on/off 覆盖自动判断；旧字段 bridge 仍兼容。 */
function bridgeModeOf(override = {}) {
  if (override.bridgeMode === 'on' || override.bridgeMode === 'off' || override.bridgeMode === 'auto') {
    return override.bridgeMode;
  }
  if (override.bridge === true) return 'on';
  if (override.bridge === false) return 'off';
  return 'auto';
}

/** 把模式与自动判断合成最终结果。界面、执行、转译层共用这一处。 */
export function bridgePlan(harness, override = {}) {
  const decision = decideBridge(harness);
  const mode = bridgeModeOf(override);
  const on = bridgeAppliesTo(harness) && (mode === 'on' || (mode === 'auto' && decision.auto));
  return { ...decision, mode, on };
}

export function bridgeSuggestedFor(harness) {
  if (!bridgeAppliesTo(harness)) return false;
  if (harness?.baseUrlVia !== 'provider-overlay') return true;
  const provider = dshProviderFrom(harness.modelPatch, harness.model || '');
  const api = providerApiOf(harness.modelPatch, provider);
  // 协议未知时不吓唬人：没读到 profile 不代表用不上转译。
  if (!api) return true;
  return api === 'anthropic-messages';
}
