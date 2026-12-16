/**
 * 运行说明的结构化片段（A-10 收尾）。
 *
 * `run.note` 是给人看的中文整句，落盘、CLI、MCP 导出都还在用它；但界面要切
 * 英文时不能靠中文整句反查词表——带数字、路径、执行者名字的句子永远查不到。
 * 所以每次写说明时同时带上一份稳定结构：`[{ code, params }]`，前端按当前语言
 * 拼句。两者必须一起写，文字保持原样（老客户端与测试仍读 `note`）。
 */

/** 结构化说明的参数：只留可 JSON 往返的普通对象，长度有上限。 */
export function sanitizeNoteParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  try {
    const json = JSON.stringify(raw);
    if (!json || json.length > 2000) return {};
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
    .map((part) => ({ code: part.code.trim().slice(0, 60), params: sanitizeNoteParams(part.params) }));
}

/** 质量检查理由的结构化条目（第三轮 B-01）：id + taskId + params，最多 20 条。 */
export function sanitizeReasonItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
    .slice(0, 20)
    .map((item) => ({
      id: item.id.slice(0, 40),
      taskId: typeof item.taskId === 'string' ? item.taskId.slice(0, 40) : '',
      params: sanitizeNoteParams(item.params),
    }));
}

/** 覆盖式写入一句说明。 */
export function notePatch(code, params, text) {
  return { note: text, noteParts: [{ code, params: params || {} }] };
}

/** 追加式写入一句说明：保留前面已经写下的部分。 */
export function appendNotePatch(run, code, params, text) {
  const parts = Array.isArray(run?.noteParts) ? [...run.noteParts] : [];
  parts.push({ code, params: params || {} });
  return { note: run?.note ? `${run.note}；${text}` : text, noteParts: parts };
}
