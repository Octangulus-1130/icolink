/** 频道摘要纯函数：从输出正文提取 1–2 行短摘要（去掉 Markdown 标记、代码与 knowledge 提交块）。 */
export function compactSummary(text, max = 140) {
  let value = String(text || '');
  value = value.replace(/```knowledge[\s\S]*?```/gi, ' ');
  value = value.replace(/```[\s\S]*?```/g, ' ');
  value = value.replace(/`([^`]*)`/g, '$1');
  value = value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  value = value.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  value = value.replace(/^#{1,6}\s*/gm, '');
  value = value.replace(/^[>\-*+]\s+/gm, '');
  value = value.replace(/[*_~]{1,3}/g, '');
  value = value.replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}
