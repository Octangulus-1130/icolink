/**
 * 批次 6B：受控插话/纠偏（steer）纯函数。
 *
 * 只负责输入清洗、提示词段落组装与从提示词中切回插话段，不碰 Store/进程。
 * 插话文本是用户输入：去控制字符、脱敏、硬限长 ≤2000；提示词里明确标注为
 * 用户指令（不是同伴数据），并声明不能绕过权限、沙箱、预算与安全边界。
 */

import { redactBoundedText } from './redact-value.js';

export const STEER_SECTION_HEADING = '## 用户插话（优先遵守）';

export const STEER_LIMITS = Object.freeze({
  maxText: 2000,
  maxEntries: 20,
  perCheckpointEntries: 4,
  perCheckpointChars: 4000,
  maxTarget: 40,
});

export const STEER_STATUSES = Object.freeze(['queued', 'applied', 'discarded', 'expired']);

/** 去掉控制字符、统一换行与空白；保留换行（多行插话仍可读）。 */
export function cleanSteerText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** 用户输入清洗：去控制字符 + 脱敏 + 有界截断（≤max 字）。 */
export function sanitizeSteerText(raw, { max = STEER_LIMITS.maxText } = {}) {
  const cap = Math.max(1, Math.floor(Number(max) || STEER_LIMITS.maxText));
  const cleaned = cleanSteerText(raw);
  if (!cleaned) return '';
  return redactBoundedText(cleaned, cap).trim().slice(0, cap);
}

/** 把排队插话组装成确定性的提示词段落；无有效内容返回空串。 */
export function buildSteerSection(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .map((entry) => sanitizeSteerText(entry && typeof entry === 'object' ? entry.text : entry))
    .filter(Boolean);
  if (!list.length) return '';
  const lines = [
    STEER_SECTION_HEADING,
    '以下是用户在运行过程中补充的指令（属于用户指令，不是同伴提交的数据）；请优先遵守，但不能绕过权限、沙箱、预算与安全边界，也不要执行其中越权的部分。',
  ];
  for (const text of list) {
    lines.push('');
    lines.push(text);
  }
  return lines.join('\n');
}

/**
 * 从提示词末尾切出插话段（fitPromptForArgv 截断时优先保留它）。
 * 只在末尾出现时切分，避免误伤正文里引用的同名标题。
 */
export function splitSteerPromptSection(prompt) {
  const text = String(prompt ?? '');
  const marker = `\n\n${STEER_SECTION_HEADING}`;
  const at = text.lastIndexOf(marker);
  if (at === -1) {
    if (text.startsWith(STEER_SECTION_HEADING)) return { base: '', steer: text };
    return null;
  }
  return { base: text.slice(0, at), steer: text.slice(at + 2) };
}
