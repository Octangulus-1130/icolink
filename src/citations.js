/**
 * 结论里的引用解析（A-408 第 4 条：图片与文本之间的引用关系）。
 *
 * 汇总时我们让模型用 `[M1]` / `[M1:12]` / `[M1:12-18]` 标注来源。这里负责把它
 * 变成**可校验的记录**：
 *
 * - 引用了不存在的编号 → `valid: false`，理由写清；
 * - 材料没有正文（图片未 OCR、解析为空）→ `valid: false`，不假装能定位；
 * - 行号超出正文范围 → `valid: false`，并告诉它一共多少行；
 * - 合法引用 → 摘出那几行的正文，跟着记录一起落库（有上限）。
 *
 * 为什么不在提示词里让模型自己「小心一点」：模型会编引用。校验必须发生在我们
 * 这一侧，而且**无效引用要留在记录里**——静默丢弃会让「结论可追溯」变成一句空话。
 */

export const CITATION_LIMITS = Object.freeze({
  /** 一次汇总最多保留多少条引用：再多就不是「可追溯」，是噪音。 */
  maxRefs: 32,
  /** 每条引用摘录的正文上限（字符）。 */
  excerptChars: 240,
});

/**
 * `[M1]` / `[M1:12]` / `[M1:12-18]`。
 *
 * 编号放到四位是**故意的**：材料最多 12 份，所以 `[M999]` 一定是模型编的。
 * 如果正则只认一到两位，这种编造会连候选都进不了，`resolveCitations` 也就
 * 没机会记下「引用了不存在的编号」——静默丢弃与模块头声明的规则相反。
 */
const CITATION_PATTERN = /\[(M\d{1,4})(?::(\d{1,5})(?:-(\d{1,5}))?)?\]/g;

/** 从一段文本里抽出引用，按「编号 + 行范围」去重并保序。 */
export function parseCitations(text) {
  const out = [];
  const seen = new Set();
  const source = String(text || '');
  for (const match of source.matchAll(CITATION_PATTERN)) {
    const id = match[1];
    const from = match[2] ? Number(match[2]) : 0;
    const to = match[3] ? Number(match[3]) : from;
    const key = `${id}:${from}-${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, from, to, raw: match[0] });
    if (out.length >= CITATION_LIMITS.maxRefs) break;
  }
  return out;
}

/**
 * 校验引用并摘出对应正文。
 *
 * @param {Array<{id: string, from: number, to: number}>} refs
 * @param {Array<object>} materials 材料清单（含 text；摘要版没有 text，会判无效）
 * @param {{excerptChars?: number}} options
 */
export function resolveCitations(refs, materials, { excerptChars = CITATION_LIMITS.excerptChars } = {}) {
  const byId = new Map(
    (Array.isArray(materials) ? materials : [])
      .filter((item) => item && item.id)
      .map((item) => [item.id, item]),
  );

  return (Array.isArray(refs) ? refs : []).map((ref) => {
    const base = { id: ref.id, from: ref.from || 0, to: ref.to || 0 };
    const material = byId.get(ref.id);
    if (!material) {
      return { ...base, valid: false, reason: '没有这个材料编号', excerpt: '' };
    }
    if (!material.text) {
      return {
        ...base,
        valid: false,
        reason: material.reason || '这份材料没有正文，无法定位引用',
        excerpt: '',
      };
    }
    const lines = String(material.text).split('\n');
    const total = lines.length;
    let from = Number(ref.from) > 0 ? Number(ref.from) : 1;
    // 只写 `[M1]` 时摘开头几行即可：它表达的是「来自这份材料」，不是精确行。
    let to =
      Number(ref.to) > 0 ? Number(ref.to) : Number(ref.from) > 0 ? Number(ref.from) : Math.min(total, 5);
    if (from > total || to < from) {
      return {
        ...base,
        valid: false,
        // 正文被截断时不能说「这份材料共 N 行」——N 只是我们读过的那部分，
        // Agent 从纯文本副本读到全文后引用第 200 行，会被这句误判成造假。
        reason: material.truncated
          ? `行号超出可校验范围（正文有截断，当前只校验到 ${total} 行）`
          : `行号超出范围（这份材料共 ${total} 行）`,
        excerpt: '',
      };
    }
    to = Math.min(to, total);
    return {
      ...base,
      from,
      to,
      valid: true,
      reason: '',
      excerpt: lines
        .slice(from - 1, to)
        .join('\n')
        .slice(0, excerptChars),
    };
  });
}

/** 落库形状：字段固定、条数有界；无效引用保留，附原因。 */
export function citationsForRecord(resolved) {
  return (Array.isArray(resolved) ? resolved : [])
    .slice(0, CITATION_LIMITS.maxRefs)
    .map((item) => ({
      id: String(item?.id || '').slice(0, 4),
      from: Number.isFinite(Number(item?.from)) ? Math.max(0, Number(item.from)) : 0,
      to: Number.isFinite(Number(item?.to)) ? Math.max(0, Number(item.to)) : 0,
      valid: item?.valid === true,
      reason: typeof item?.reason === 'string' ? item.reason.slice(0, 200) : '',
      excerpt: typeof item?.excerpt === 'string' ? item.excerpt.slice(0, CITATION_LIMITS.excerptChars) : '',
    }))
    .filter((item) => item.id);
}
