/**
 * 有界、线性扫描的 JSON 对象提取（A-03 / 第三轮复审修复）。
 *
 * 模型回复常在 JSON 前后夹解释文字或多层花括号。旧实现用「最后一个 } 往前
 * 回退再整体 JSON.parse」：每个 `}` 都要重扫/重解析整段，遇到几十万字符或
 * 大量未闭合 `{` 就退化成二次复杂度。这里单次线性配对花括号（正确处理字符串
 * 与转义），限制扫描长度、候选起点数与嵌套深度，超限快速失败。
 */

export const JSON_EXTRACT_LIMITS = Object.freeze({
  maxChars: 200_000,
  maxCandidates: 8,
  maxDepth: 64,
});

function scanBalanced(text, start, limit, maxDepth) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < limit; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      if (depth > maxDepth) return -1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * 从可能夹带说明文字的回复里提取第一个合法 JSON 对象。
 * 找不到/超限/不是对象都返回 null（调用方按各自语义降级为 UNREVIEWED 或 null）。
 */
export function extractJsonObject(
  raw,
  {
    maxChars = JSON_EXTRACT_LIMITS.maxChars,
    maxCandidates = JSON_EXTRACT_LIMITS.maxCandidates,
    maxDepth = JSON_EXTRACT_LIMITS.maxDepth,
  } = {},
) {
  const source = String(raw ?? '');
  const limit = Math.min(
    source.length,
    Math.max(1, Math.floor(Number(maxChars) || JSON_EXTRACT_LIMITS.maxChars)),
  );
  const candidates = Math.max(1, Math.floor(Number(maxCandidates) || JSON_EXTRACT_LIMITS.maxCandidates));
  let from = 0;
  for (let attempt = 0; attempt < candidates; attempt += 1) {
    const start = source.indexOf('{', from);
    if (start === -1 || start >= limit) return null;
    const end = scanBalanced(source, start, limit, maxDepth);
    if (end !== -1) {
      try {
        const parsed = JSON.parse(source.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        /* 继续尝试下一个候选起点（仍受 maxCandidates 约束） */
      }
    }
    from = start + 1;
  }
  return null;
}
