/**
 * 更多 Harness 的 usage 解析与能力标注（P1-3 阶段 A1）。
 *
 * 原则与预算层一致：
 * - 只解析能从 CLI 输出里可靠识别的字段；拿不到就是 unknown，不按字符数编造；
 * - 有费用数据才给费用；Aider 页脚自报的 session 费用是它自己估算的，标 estimated；
 * - 解析器有硬行长度与状态上限，异常/超长输出不会拖慢事件循环或涨内存。
 *
 * 纯文本 Harness 的扫描与 StreamParser 解耦：输出正文照常流式展示，
 * 这里只旁路挑出 usage 行，不改变任何展示内容。
 */

import { nonNegativeNumberOrNull } from './measure.js';

/** 单行最长处理长度：usage 页脚/状态行远小于它；超长行直接丢弃。 */
const MAX_USAGE_LINE = 512;

/** 允许的倍率后缀（Aider 用 k / M 简写 token 数）。 */
function scaleNumber(raw, suffix) {
  const n = Number(String(raw ?? '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  const unit = String(suffix || '').toLowerCase();
  const factor = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : unit === 'b' ? 1_000_000_000 : 1;
  const value = n * factor;
  if (!Number.isFinite(value) || value > 1e15) return null;
  return Math.round(value);
}

/** 纯文本 Harness 是否支持从输出里解析 usage；返回解析模式名或空串。 */
export function plainUsageModeFor(harness) {
  if (!harness || typeof harness !== 'object') return '';
  const format = harness.streamFormat || 'plain';
  if (format !== 'plain') return '';
  if (harness.id === 'codex') return 'codex';
  if (harness.id === 'aider') return 'aider';
  return '';
}

/**
 * 某个 Harness 的 usage 可控能力（供运行前提示 / 文档使用）。
 *
 * tokens / cost 取值：measured（CLI 真回报）、estimated（CLI 自己估算）、
 * none（不回报，这一项预算不可控）。`controllable` 是它的布尔投影。
 */
export function usageSupportFor(harness) {
  const harnessId = harness && typeof harness.id === 'string' ? harness.id.slice(0, 40) : '';
  const name = harness && typeof harness.name === 'string' ? harness.name.slice(0, 80) : '';
  let tokens = 'none';
  let cost = 'none';
  const format = harness?.streamFormat || 'plain';
  if (format === 'claude-json') {
    tokens = 'measured';
    // stream-json 的 result 事件可能带 total_cost_usd；没有时则为 unknown。
    cost = 'measured';
  } else if (format === 'dsh-json') {
    tokens = 'measured';
  } else {
    const mode = plainUsageModeFor(harness);
    if (mode === 'codex') tokens = 'measured';
    else if (mode === 'aider') {
      tokens = 'measured';
      cost = 'estimated';
    }
  }
  return {
    harnessId,
    name,
    tokens,
    cost,
    controllable: { tokens: tokens !== 'none', cost: cost !== 'none' },
  };
}

/** 汇总一组 Harness 的 usage 可控程度（all / partial / none）。 */
export function summarizeUsageSupport(harnesses) {
  const list = (Array.isArray(harnesses) ? harnesses : []).map((item) =>
    item && typeof item === 'object' && item.controllable && typeof item.controllable === 'object'
      ? item
      : usageSupportFor(item),
  );
  const dim = (key) => {
    if (!list.length) return 'none';
    const count = list.filter((item) => item.controllable?.[key] === true).length;
    if (count === list.length) return 'all';
    return count > 0 ? 'partial' : 'none';
  };
  return {
    tokens: dim('tokens'),
    cost: dim('cost'),
    uncontrollable: list
      .filter((item) => item.controllable?.tokens !== true || item.controllable?.cost !== true)
      .map((item) => ({
        harnessId: item.harnessId,
        name: item.name || '',
        tokens: item.controllable?.tokens !== true,
        cost: item.controllable?.cost !== true,
      })),
  };
}

/**
 * 创建一个纯文本 usage 扫描器。
 *
 * 目前支持：
 * - codex：`tokens used` 行 + 下一行数字（可带千分位 `1,694`），或单行 `tokens used: 1,694`；
 * - aider：`Tokens: 6.6k sent, 176 received.` 与 `Cost: $0.02 message, $0.03 session.`。
 *
 * 回调是同步的；抛异常不影响正文。回调返回非空时由调用方处理（本模块不关心）。
 */
export function createUsageScanner(mode, { onUsage = null } = {}) {
  const handler = typeof onUsage === 'function' ? onUsage : null;
  let buffer = '';
  let discarding = false;
  let pendingCodexTokens = false;
  let pendingCodexValue = null;
  let tokens = null;
  let costUsd = null;
  let lastEmitted = '';

  function emit() {
    if (!handler) return;
    if (tokens === null && costUsd === null) return;
    const key = `${tokens}|${costUsd}`;
    if (key === lastEmitted) return;
    lastEmitted = key;
    const codex = mode === 'codex';
    try {
      handler({
        tokens,
        costUsd,
        source: 'measured',
        // 没有价格数据时费用保持 unknown；Aider 自报费用标 estimated。
        costSource: costUsd === null ? 'unknown' : 'estimated',
        note: codex ? 'Codex 回报的 token 用量' : 'Aider 回报的 token 用量',
        costNote:
          costUsd === null
            ? tokens !== null
              ? '费用未知（API 未返回计价）'
              : ''
            : 'Aider 估算的费用，不是账单金额',
      });
    } catch {
      // 用量回调坏了不影响正文解析。
    }
  }

  function parseCodexLine(line) {
    const trim = line.trim();
    if (pendingCodexTokens) {
      pendingCodexTokens = false;
      if (/^\d{1,15}(?:,\d{3})*$/.test(trim)) {
        const value = Number(trim.replace(/,/g, ''));
        if (Number.isFinite(value) && value >= 0) pendingCodexValue = Math.round(value);
      }
      return;
    }
    if (/^tokens used$/i.test(trim)) {
      pendingCodexTokens = true;
      return;
    }
    const oneLine = /^tokens used\s*[:：]\s*(\d{1,15}(?:,\d{3})*)$/i.exec(trim);
    if (oneLine) {
      const value = Number(oneLine[1].replace(/,/g, ''));
      if (Number.isFinite(value) && value >= 0) pendingCodexValue = Math.round(value);
    }
  }

  function applyCost(rawCost) {
    const sessionCost = nonNegativeNumberOrNull(rawCost, 1e6);
    if (sessionCost !== null) {
      costUsd = Number(sessionCost.toFixed(6));
    }
  }

  function parseAiderLine(line) {
    const trim = line.trim();
    // 真实 Aider 把 Token 与费用打在**同一行**：
    // Tokens: 12,345 sent, 678 received. Cost: $0.02 message, $0.05 session.
    // 也兼容旧的两行页脚（Cost 行单独出现）与 `request` 字样。
    const tokenMatch =
      /^Tokens:\s+(\d[\d,]*(?:\.\d+)?)\s*([kmbKMB]?)\s+sent,\s+(\d[\d,]*(?:\.\d+)?)\s*([kmbKMB]?)\s+received\.?(.*)$/.exec(
        trim,
      );
    if (tokenMatch) {
      const sent = scaleNumber(tokenMatch[1], tokenMatch[2]);
      const received = scaleNumber(tokenMatch[3], tokenMatch[4]);
      if (sent !== null && received !== null) tokens = sent + received;
      const rest = String(tokenMatch[5] || '').trim();
      if (rest) {
        const inlineCost =
          /^Cost:\s+\$(\d[\d,]*(?:\.\d+)?)\s+(?:message|request),\s+\$(\d[\d,]*(?:\.\d+)?)\s+session\.?$/i.exec(
            rest,
          );
        if (inlineCost) applyCost(inlineCost[2]);
      }
      if (tokens !== null) emit();
      return;
    }
    const costMatch =
      /^Cost:\s+\$(\d[\d,]*(?:\.\d+)?)\s+(?:message|request),\s+\$(\d[\d,]*(?:\.\d+)?)\s+session\.?$/i.exec(
        trim,
      );
    if (costMatch) {
      applyCost(costMatch[2]);
      emit();
    }
  }

  function handleLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > MAX_USAGE_LINE) {
      pendingCodexTokens = false;
      return;
    }
    if (mode === 'codex') parseCodexLine(line);
    else if (mode === 'aider') parseAiderLine(line);
  }

  return {
    push(chunk) {
      if (!chunk) return;
      let text = typeof chunk === 'string' ? chunk : String(chunk);
      if (discarding) {
        const nl = text.indexOf('\n');
        if (nl === -1) return;
        discarding = false;
        text = text.slice(nl + 1);
      }
      buffer += text;
      let start = 0;
      let index = buffer.indexOf('\n', start);
      while (index !== -1) {
        handleLine(buffer.slice(start, index));
        start = index + 1;
        index = buffer.indexOf('\n', start);
      }
      if (start > 0) buffer = buffer.slice(start);
      if (buffer.length > MAX_USAGE_LINE) {
        buffer = '';
        discarding = true;
        pendingCodexTokens = false;
      }
    },
    flush() {
      if (discarding) {
        discarding = false;
        buffer = '';
      } else if (buffer) {
        const line = buffer;
        buffer = '';
        handleLine(line);
      }
      // Codex 的 `tokens used` 是 transcript 结尾的收尾行：等到流结束再上报，
      // 避免正文中偶然出现同名两行时被提前当真并误触发中途熔断。
      if (mode === 'codex' && pendingCodexValue !== null) {
        tokens = pendingCodexValue;
        emit();
      }
    },
  };
}
