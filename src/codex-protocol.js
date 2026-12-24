/* icolink · Codex 纯文本 transcript 的协议判定
 *
 * Codex CLI 在纯文本模式（`codex exec`）里把启动横幅、工具调用块与回答一起
 * 打到 stderr（最终答案另写 stdout）。这里集中协议行判定：哪些是工具状态行、
 * 哪些是 hook、哪些行首诊断可以放行给用户看。
 *
 * 诊断正则整体行首锚定：工具输出里普通日志即使包含 `permission denied` 之类
 * 字样也不会被当成诊断放行；只有行首的 Error/Warn/4xx/5xx/明确错误短语才放行。
 */

export const CODEX_DIAG =
  /^\s*(?:(?:error|errors|warn|warning|fatal|panic|critical|exception|traceback)\b[:\s]|\[(?:error|warn|warning|fatal)\b[^\]]*\]|(?:failed|failure)\b[:\s]|failed to\b|(?:http\s*)?[45]\d\d\b|(?:unauthorized|forbidden|rate limit|too many requests|permission denied|quota exceeded|not logged in|invalid api key|no api key|authentication required|please use \/login|missing_credential|api key not set|has no endpoint url configured|no endpoint url|model not configured|invalid model|econnrefused|econnreset|etimedout|enotfound|eai_again|socket hang up|connection refused|refused to connect|command exited with code|unhandled rejection|segmentation fault|context deadline exceeded)\b)/i;
const TIMESTAMP_DIAG =
  /^\s*\[?\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ]\d{1,2}:\d{2}(?::\d{2})?\]?.*\b(?:error|errors|warn|warning|failed|failure|exception|timeout|refused|denied)\b/i;

// P0-2a：Go / Rust 的运行时诊断首行（行首锚定，长度有界，避免长行回溯）。
const RUNTIME_DIAG = [
  /^\s*goroutine\s+\d+\s+\[[^\]\n]{0,80}\]:/i,
  /^\s*thread\s+[^\n]{1,160}\bpanicked\b/i,
  /^\s*stack backtrace:\s*$/i,
];
export const CODEX_STATUS = /^(?:succeeded|failed) in\s+\S+:$/;
export const CODEX_CAPTURE_LIMIT = 2 * 1024 * 1024;

// Codex 的 hook 事件名是固定的；工具输出里伪造的 `hook: Fake` 不参与工具边界判定。
const KNOWN_HOOKS = new Set([
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SubagentStop',
  'Notification',
  'PermissionRequest',
]);
export const TOOL_PHASE_HOOKS = new Set(['PostToolUse', 'PreToolUse', 'SessionStart', 'UserPromptSubmit']);

export function hookParts(trim) {
  const raw = trim.replace(/^hook:\s*/i, '').trim();
  // 单字符空白 + 锚定后缀：不能用 `\s+`，长空白行会退化成 O(n²) 回溯。
  const suffix = /\s(Completed|Failed|Failure|Error)$/i.exec(raw);
  return {
    raw,
    base: suffix ? raw.slice(0, suffix.index).trim() : raw,
    suffix: suffix ? suffix[1].toLowerCase() : '',
  };
}

export function isKnownHook(trim) {
  return KNOWN_HOOKS.has(hookParts(trim).base);
}

export function isHookLine(trim) {
  return /^hook:\s/i.test(trim);
}

export function isHookFailure(trim) {
  return isHookLine(trim) && /\b(?:fail|failed|failure|error|denied|timeout|exception)\b/i.test(trim);
}

export function isDiagnosticLine(line) {
  const trim = String(line ?? '').trim();
  if (!trim) return false;
  return (
    CODEX_DIAG.test(trim) || TIMESTAMP_DIAG.test(trim) || RUNTIME_DIAG.some((pattern) => pattern.test(trim))
  );
}

/** stdout 是否有真正的回答正文（排除诊断行与紧随其后的缩进续行）。 */
export function hasSubstantiveLine(text) {
  let inDiagnostic = false;
  for (const line of String(text ?? '').split('\n')) {
    const trim = line.trim();
    if (!trim) {
      inDiagnostic = false;
      continue;
    }
    if (isDiagnosticLine(line)) {
      inDiagnostic = true;
      continue;
    }
    if (inDiagnostic && /^\s+\S/.test(line)) continue;
    return true;
  }
  return false;
}

export function isTokensUsedLine(trim) {
  return /^tokens used$/i.test(trim);
}

/** Codex 执行工具时打印的命令行：`"<程序>" -Command '...' in <工作目录>`。 */
export function isCodexCommandLine(line) {
  const value = line.trim();
  if (value.length < 6) return false;
  // 命令行可能很长（内联脚本）：只看尾部是否带 ` in <绝对路径>`，不整行截断。
  const tail = value.length > 600 ? value.slice(-600) : value;
  return /\sin\s(?:[A-Za-z]:[\\/]|[\\/])/.test(tail);
}
