/**
 * 报告与导出共享的路径/自由文本脱敏（C7）。
 *
 * - 路径字段：\\?\ / UNC / /c/ 归一化后，把 home 折叠为 `~`、已知根折叠为 `<root:n>`；
 *   运行目录内的产物尽量显示相对路径；仍为未知绝对路径的统一替换占位符。
 * - 自由文本：先有界脱敏凭据，再用审计同款 maskTextPaths 折叠已知根，最后把剩余
 *   Windows 盘符/UNC/POSIX 绝对路径替换为 `[已隐藏:路径]`；保留相对路径、引用标记
 *   [M1:1-2] 与 http(s) URL，不误伤正文里的普通斜杠。
 */

import os from 'node:os';
import { maskPath, maskTextPaths } from './audit/redact.js';
import { redactAbsolutePaths } from './provenance-shape.js';
import { redactBoundedText, truncateRedactedText } from './redact-value.js';

export const PATH_PLACEHOLDER = '[已隐藏:路径]';

/** 把同一路径的 \\?\ 与 MSYS `/c/` 写法拉平；只在路径/边界位置替换。 */
export function normalizeReportPathForms(value) {
  return String(value ?? '')
    .replace(/\\\\\?\\UNC\\/gi, '\\\\')
    .replace(/\\\\\?\\/g, '')
    .replace(/(^|[\s("'=:，。；])\/([A-Za-z])\//g, (_match, prefix, drive) => `${prefix}${drive}:/`);
}

function slashPath(value) {
  return normalizeReportPathForms(value).replace(/\\/g, '/').replace(/\/+/g, '/');
}

function relativeInside(child, parent) {
  if (!child || !parent) return '';
  const a = slashPath(child);
  const b = slashPath(parent).replace(/\/$/, '');
  if (!b) return '';
  const driveLike = /^[A-Za-z]:\//.test(a) || /^[A-Za-z]:\//.test(b);
  const la = driveLike ? a.toLowerCase() : a;
  const lb = driveLike ? b.toLowerCase() : b;
  if (la === lb) return '';
  if (!la.startsWith(`${lb}/`)) return '';
  return a.slice(b.length + 1);
}

function looksAbsolutePath(value) {
  return (
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\/.test(value) ||
    (/^\//.test(value) && !/^\/\//.test(value)) ||
    /^\/\//.test(value)
  );
}

/** 路径字段脱敏：运行目录内转相对路径，home/roots 折叠，未知绝对路径替换占位符。 */
export function maskReportPath(value, { home = os.homedir(), roots = [], cwd = '' } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const normalized = normalizeReportPathForms(raw);
  if (cwd) {
    const rel = relativeInside(normalized, cwd);
    if (rel) return rel;
  }
  const masked = maskPath(normalized, { home, roots });
  if (!masked) return '';
  return looksAbsolutePath(masked) ? PATH_PLACEHOLDER : masked;
}

/** 自由文本脱敏：凭据 → 已知根折叠 → 剩余绝对路径占位 → 有界截断。 */
export function maskReportText(value, { max = 500, home = os.homedir(), roots = [] } = {}) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  const cap = Math.max(0, Math.floor(Number(max) || 0));
  if (!cap) return '';
  try {
    let out = redactBoundedText(source, cap + 512);
    out = normalizeReportPathForms(out);
    out = maskTextPaths(out, { home, roots });
    out = redactAbsolutePaths(out);
    return truncateRedactedText(out, cap);
  } catch {
    return '[已隐藏:脱敏失败，内容已丢弃]';
  }
}
