/**
 * 运行说明的结构化片段（A-10 收尾）。
 *
 * `run.note` 是给人看的中文整句，落盘、CLI、MCP 导出都还在用它；但界面要切
 * 英文时不能靠中文整句反查词表——带数字、路径、执行者名字的句子永远查不到。
 * 所以每次写说明时同时带上一份稳定结构：`[{ code, params }]`，前端按当前语言
 * 拼句。两者必须一起写，文字保持原样（老客户端与测试仍读 `note`）；结构化参数
 * 落盘前一律递归脱敏并限制深度/条数/长度（第三轮复审 B1）。
 */

import { redact } from './util.js';
import { redactValue } from './redact-value.js';

const NOTE_PARAMS_MAX_CHARS = 2000;

/** 结构化说明的参数：递归脱敏、限深/限量/限长，可 JSON 往返且总长有上限。 */
export function sanitizeNoteParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  let safe;
  try {
    safe = redactValue(raw, {
      maxDepth: 16,
      maxNodes: 500,
      maxString: 300,
      maxItems: 50,
      maxKeys: 50,
      maxKey: 60,
    });
  } catch {
    return {};
  }
  if (!safe || typeof safe !== 'object' || Array.isArray(safe)) return {};
  try {
    const json = JSON.stringify(safe);
    if (!json || json.length > NOTE_PARAMS_MAX_CHARS) return {};
    return JSON.parse(json);
  } catch {
    return {};
  }
}

/** 运行说明的结构化片段（A-10 收尾）：code + params，最多 6 段。 */
export function sanitizeNoteParts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((part) => part && typeof part === 'object' && typeof part.code === 'string' && part.code.trim())
    .slice(0, 6)
    .map((part) => ({
      code: redact(part.code.trim()).slice(0, 60),
      params: sanitizeNoteParams(part.params),
    }));
}

/** 质量检查理由的结构化条目（第三轮 B-01）：id + taskId + params，最多 20 条。 */
export function sanitizeReasonItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
    .slice(0, 20)
    .map((item) => ({
      id: redact(item.id).slice(0, 40),
      // N1：taskId 也是自由文本，统一脱敏限长。
      taskId: typeof item.taskId === 'string' ? redact(item.taskId).slice(0, 40) : '',
      params: sanitizeNoteParams(item.params),
    }));
}

/** 覆盖式写入一句说明。 */
export function notePatch(code, params, text) {
  return {
    note: typeof text === 'string' ? redact(text).slice(0, 400) : '',
    noteParts: sanitizeNoteParts([{ code, params: params || {} }]),
  };
}

/** 追加式写入一句说明：保留前面已经写下的部分（并统一重新清洗）。 */
export function appendNotePatch(run, code, params, text) {
  const parts = Array.isArray(run?.noteParts) ? [...run.noteParts] : [];
  parts.push({ code, params: params || {} });
  const base = typeof run?.note === 'string' ? redact(run.note) : '';
  const extra = typeof text === 'string' ? redact(text) : '';
  return {
    note: (base ? `${base}；${extra}` : extra).slice(0, 400),
    noteParts: sanitizeNoteParts(parts),
  };
}
