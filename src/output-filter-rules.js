/* icolink · 纯文本 Harness 输出的展示过滤规则
 *
 * 与 src/output-filter.js 的流式状态机拆开：这里放无状态的行级判定
 * （Codex / Aider / OpenCode 横幅、启动参数行、OpenCode 摘要、Aider 页脚）
 * 与暂定回答体收尾的无状态规则。
 */

import {
  TOOL_PHASE_HOOKS,
  hookParts,
  isDiagnosticLine,
  isHookFailure,
  isHookLine,
  isKnownHook,
  isTokensUsedLine,
} from './codex-protocol.js';

export const MAX_HOLD = 64 * 1024;
export const MAX_META_LINES = 64;
export const MAX_DIAG_FRAMES = 20;
export const MAX_META_CHARS = 16 * 1024;

/** 明确属于启动参数的键：不收 name / version / format 这类正文常见词。 */
const META_KEYS = new Set([
  'workdir',
  'working directory',
  'cwd',
  'model',
  'main model',
  'weak model',
  'editor model',
  'provider',
  'provider name',
  'approval',
  'approval mode',
  'sandbox',
  'sandbox mode',
  'reasoning effort',
  'reasoning summaries',
  'session id',
  'sessionid',
  'permission mode',
  'base url',
  'baseurl',
  'endpoint',
  'shell',
  'git repo',
  'repo-map',
  'repo map',
  'edit format',
  'architect',
  'streaming',
]);

const META_PREFIXES = [...META_KEYS].map((key) => `${key}:`);

const NOISE_PREFIXES = [
  'reading additional input from stdin...',
  'openai codex v',
  'aider v',
  'claude code v',
  'gemini cli v',
  'qwen code v',
  'cursor agent v',
  'copilot cli v',
  'github copilot cli v',
  'hook:',
  'tokens used',
  'tokens:',
  'cost:',
];

export const CODEX_BANNER = /^openai codex v[\w.-]+$/i;
export const AIDER_BANNER = /^aider v\d+(?:\.\d+)*$/i;
export const OTHER_BANNER =
  /^(?:Claude Code|Gemini CLI|Qwen Code|Cursor Agent|Copilot CLI|GitHub Copilot CLI)\s+v[\w.-]+$/i;
export const READING_LINE = /^reading additional input from stdin\.\.\.$/i;
const AIDER_TOKENS =
  /^Tokens:\s+\S+\s+sent,\s+\S+\s+received\.?(?:\s+Cost:\s+\$\S+\s+(?:message|request),\s+\$\S+\s+session\.?)?$/i;
const AIDER_COST = /^Cost:\s+\$\S+\s+(?:message|request),\s+\$\S+\s+session\.?$/i;
// 启动参数块的分隔线：Codex 是 8 个连字符；恰好 3 个 `---` 是 YAML front
// matter / Markdown 分隔线，不能当分隔符，否则 front matter 会被整段吞掉。
export const SEPARATOR = /^(?:-{4,}|={3,})$/;

/** 识别行首围栏（允许缩进）；只在行首才可能是围栏，正文里的引用不算。 */
export function fenceOf(line) {
  // 与 knowledge 过滤器 / Markdown 渲染一致：超过 64KB 的行不当作围栏开 / 闭。
  if (line.length > MAX_HOLD) return null;
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return { marker: match[1][0], length: match[1].length, info: match[2].trim() };
}

export function isBodyFenceClose(line, fence) {
  const info = fenceOf(line);
  return Boolean(info && info.info === '' && info.marker === fence.marker && info.length >= fence.length);
}

/** OpenCode 的模式 / 模型摘要行：`> build · deepseek-v4.1-flash-free`。 */
export function isOpenCodeHeader(text) {
  return /^>\s*[A-Za-z0-9_.-]+\s*·\s*\S/.test(text);
}

/** 半行时判断它有没有可能长成 OpenCode 摘要行（普通 Markdown 引用要及时放行）。 */
export function couldBeOpenCodeHeader(text) {
  let index = 1;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  const wordStart = index;
  while (index < text.length && /[A-Za-z0-9_.-]/.test(text[index])) index += 1;
  if (index === text.length) return true;
  if (index === wordStart) return false;
  let probe = index;
  while (probe < text.length && /\s/.test(text[probe])) probe += 1;
  if (probe === text.length) return true;
  return text[probe] === '·';
}

export function isMetaLine(line) {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{0,32}):\s+\S/.exec(line.trim());
  if (!match) return false;
  return META_KEYS.has(match[1].trim().toLowerCase().replace(/\s+/g, ' '));
}

export function couldBeMetaPrefix(text) {
  const lower = text.toLowerCase();
  if (META_PREFIXES.some((prefix) => prefix.startsWith(lower))) return true;
  const match = /^([a-z][a-z0-9 _-]{0,32}):\s/.exec(lower);
  return Boolean(match && META_KEYS.has(match[1].trim()));
}

export function isHeaderMeta(line) {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{0,32}):\s+\S/.exec(line.trim());
  if (!match) return false;
  const key = match[1].trim().toLowerCase().replace(/\s+/g, ' ');
  return !/^(?:error|errors|warn|warning|fatal|exception|failed|fail|panic|critical|auth|authentication)$/.test(
    key,
  );
}

export function isNoisePrefixCandidate(text) {
  const lower = text.toLowerCase();
  return NOISE_PREFIXES.some((prefix) => prefix.startsWith(lower) || lower.startsWith(prefix));
}

export function isFooterLine(text) {
  return AIDER_TOKENS.test(text) || AIDER_COST.test(text);
}

/** 行首候选是否要等整行再判定（围栏 / 参数前缀 / OpenCode 引用 / 启动参数）。 */
export function isHoldCandidate(start, trim, state) {
  if (start.startsWith('`') || start.startsWith('~')) return true;
  if (state.fence) return false;
  if (state.aiderHeader && couldBeMetaPrefix(start)) return true;
  if (state.codexStage === 2 && 'user'.startsWith(start.toLowerCase())) return true;
  if (start.startsWith('>') && couldBeOpenCodeHeader(start)) return true;
  if (state.startup && /^[-=]+$/.test(trim) && trim.length <= 32) return true;
  if (isNoisePrefixCandidate(start)) return true;
  return state.startup && couldBeMetaPrefix(start);
}

/** 整行缓冲里可直接丢弃的非失败 hook 行（失败行要留作诊断）。 */
export function isHookDropLine(start, codex, channel) {
  if (!codex && channel !== 'err') return false;
  const trim = start.trim();
  return isHookLine(trim) && !isHookFailure(trim);
}

/** 收尾阶段允许出现在 tokens used 之后的 hook：只白名单 Stop / SessionEnd。 */
export function isTailHook(trim) {
  if (!isHookLine(trim) || isHookFailure(trim) || !isKnownHook(trim)) return false;
  const base = hookParts(trim).base;
  return base === 'Stop' || base === 'SessionEnd';
}

/** 回答体围栏内出现的收尾证据行：只记 hint，不立刻破围栏（失败行不算收尾证据）。 */
export function isFenceTailEvidence(trim) {
  if (isTokensUsedLine(trim)) return true;
  if (!isHookLine(trim) || !isKnownHook(trim) || isHookFailure(trim)) return false;
  const base = hookParts(trim).base;
  return base === 'Stop' || base === 'SessionEnd';
}

/** 已知 Stop / SessionEnd 收尾 hook 的失败行：不算收尾证据，但仍属尾部噪声。 */
export function isStopOrSessionFailure(trim) {
  if (!isHookLine(trim) || !isKnownHook(trim) || !isHookFailure(trim)) return false;
  const base = hookParts(trim).base;
  return base === 'Stop' || base === 'SessionEnd';
}

/** 暂定回答体里的 hook 行：配对的工具阶段 hook 说明前文是工具输出（deps 注入状态操作）。 */
export function handleTentativeLine(deps, line, eof) {
  const trim = line.trim();
  const parts = isHookLine(trim) && isKnownHook(trim) ? hookParts(trim) : null;
  if (parts && (parts.base === 'Stop' || parts.base === 'SessionEnd')) {
    if (!parts.suffix) {
      if (deps.tokensSeen() && !deps.stopSeen()) deps.markDirty();
      deps.markStop();
      return '';
    }
    if (deps.stopSeen()) return isHookFailure(trim) ? `${line}${eof ? '' : '\n'}` : '';
    // 没有前置 `hook: Stop` 的孤立 Stop Completed / Failed：只当尾噪声丢掉该行。
    deps.invalidateTokens();
    if (isHookFailure(trim)) {
      deps.noteDiag(line, trim);
      deps.capture(line, eof);
      return '';
    }
    return '';
  }
  if (parts && TOOL_PHASE_HOOKS.has(parts.base)) {
    deps.invalidateTokens();
    if (deps.stopSeen()) {
      if (isHookFailure(trim)) deps.noteDiag(line, trim);
      deps.discard();
      return '';
    }
    if (parts.suffix) {
      if (deps.hook() === parts.base) {
        // 配对成立说明前文其实是工具输出：失败行仍要留作诊断，不能随回答体一起吞掉。
        if (isHookFailure(trim)) deps.noteDiag(line, trim);
        deps.discard();
        return '';
      }
      deps.setHook('');
      deps.capture(line, eof);
      return '';
    }
    deps.setHook(parts.base);
    deps.capture(line, eof);
    return '';
  }
  deps.setHook('');
  return null;
}

/** 未闭合围栏里的真实 codex 标记之后才是回答正文；按尾噪声规则裁掉 Stop/tokens/计数。 */
export function recoverFenceCodexBody(lines, index) {
  let text = '';
  if (index >= 0 && index < lines.length) {
    const tail = lines.slice(index + 1);
    let start = 0;
    while (start < tail.length && tail[start].trim() === '') start += 1;
    let end = tail.length;
    while (end > start) {
      const trim = tail[end - 1].trim();
      if (
        !trim ||
        (isHookLine(trim) && !isHookFailure(trim)) ||
        isStopOrSessionFailure(trim) ||
        isTokensUsedLine(trim)
      ) {
        end -= 1;
        continue;
      }
      if (/^[\d,]+$/.test(trim) && end - 1 > start && isTokensUsedLine(tail[end - 2].trim())) {
        end -= 2;
        continue;
      }
      break;
    }
    const kept = tail.slice(start, end);
    if (kept.length) text = `${kept.join('\n')}\n`;
  }
  return text;
}

/** 裁掉回答体尾部 transcript 噪声（hook / tokens used / 计数 / 收尾失败行）。 */
export function trimCodexTail(lines, trimStopFailure) {
  let end = lines.length;
  while (end > 0) {
    const tail = lines[end - 1].trim();
    if (
      !tail ||
      (isHookLine(tail) && !isHookFailure(tail)) ||
      isTokensUsedLine(tail) ||
      (trimStopFailure && isStopOrSessionFailure(tail))
    ) {
      end -= 1;
      continue;
    }
    if (/^[\d,]+$/.test(tail) && end >= 2 && isTokensUsedLine(lines[end - 2].trim())) {
      end -= 2;
      continue;
    }
    break;
  }
  return { kept: lines.slice(0, end), trimmed: end < lines.length };
}

/** 围栏关闭时若已有确认的 codex 回答段，裁掉它之前的工具输出污染前缀。 */
export function trimFenceAnswerPrefix(lines, codexIndex) {
  if (codexIndex < 0 || codexIndex >= lines.length) return null;
  const kept = lines.slice(codexIndex + 1);
  while (kept.length && kept[0].trim() === '') kept.shift();
  return kept;
}

/** 记录一条诊断（去重、最多 50 条；保留行首缩进、去掉行尾空白）。 */
export function addCodexDiag(list, line) {
  if (list.length >= 50) return 'full';
  const value = String(line ?? '').trimEnd();
  const norm = value.trim();
  if (!norm) return 'skip';
  if (list.some((item) => item.trim() === norm)) return 'skip';
  list.push(value);
  return 'added';
}

/** 丢弃暂定回答时，把其中已识别的诊断转存到保留列表（最多 50 条），超出计为截断。 */
export function mergeRetainedDiag(from, to, stats) {
  for (const line of from) {
    if (addCodexDiag(to, line) === 'full') stats?.noteDiagTruncated?.(1);
  }
}

/** P0-2a：栈帧式续行（JS/Python 常见形态 + Go goroutine/func/file:line + Rust backtrace）。 */
export function isStackContinuationLine(line) {
  if (/^(?:\s+at\s|\s+File\s+"|Caused by:|\s*Traceback\b|\s+\.\.\. \d+ more\b)/.test(line)) return true;
  if (/^\t[^\n]{1,300}:\d+(?::\d+)?(?:\s+\+0x[0-9a-fA-F]+)?\s*$/.test(line)) return true;
  if (/^(?:created by\s+)?[\w./$*<>-]{1,200}\([^()\n]{0,400}\)(?:\s+in\s+goroutine\s+\d+)?\s*$/.test(line)) {
    return true;
  }
  if (/^\s*\d{1,4}:\s+\S[^\n]{0,400}$/.test(line)) return true;
  return false;
}

/** 暂定回答体里诊断行的分类：diag 新诊断 / cont 栈帧式续行 / '' 非诊断。 */
export function classifySuspendedDiag(line, trim, continuation) {
  if (isDiagnosticLine(line) || (isHookLine(trim) && isHookFailure(trim))) return 'diag';
  if (continuation && isStackContinuationLine(line)) return 'cont';
  return '';
}

/** 释放回答体文本：裁掉尾部噪声，按是否有截断 / 是否 EOF 补换行。 */
export function releaseCodexText(lines, eof, trimStopFailure) {
  const { kept, trimmed } = trimCodexTail(lines, trimStopFailure);
  if (!kept.length) return '';
  const tail = trimmed || !eof ? '\n' : '';
  return `${kept.join('\n')}${tail}`;
}

/** 关闭围栏后的处理：有污染锚点时裁前缀，成对工具 hook 则标脏。 */
export function fenceCloseEffect(lines, codexIndex, anchorPolluted, toolPair) {
  if (codexIndex >= 0 && anchorPolluted) {
    const kept = trimFenceAnswerPrefix(lines, codexIndex);
    if (kept) {
      const chars = kept.reduce((sum, value) => sum + value.length + 1, 0);
      return { body: kept, chars, dirty: false };
    }
  }
  return { body: null, chars: 0, dirty: toolPair };
}

/** 提示词回显窗口里的半行判定：超过期望行长度即放行，否则继续等待换行。 */
export function decideEchoHold(buf, echo, promptLines) {
  if (!echo) return '';
  const expected = promptLines[echo.index];
  if (expected !== undefined && buf.length > expected.length) return 'emit';
  return 'hold';
}

/** 暂定回答遇到 Stop 后的收尾行：只放行收尾噪声，出现伪造迹象则丢弃正文。 */
export function handleTentativeTail(deps, line, eof, trim) {
  if (trim === '') return '';
  if (trim === 'codex') {
    // 伪造 Stop 之后又出现 codex 标记：真实回答从这里重新开始。
    deps.discard();
    deps.begin();
    return '';
  }
  if (trim === 'exec') {
    deps.discard();
    return '';
  }
  if (isTokensUsedLine(trim)) {
    deps.markTokens();
    return '';
  }
  if (/^[\d,]+$/.test(trim)) return '';
  if (isHookLine(trim)) {
    const hook = isKnownHook(trim) ? hookParts(trim) : null;
    if (hook && (hook.base === 'Stop' || hook.base === 'SessionEnd')) {
      return isHookFailure(trim) ? `${line}${eof ? '' : '\n'}` : '';
    }
    if (isHookFailure(trim)) deps.noteDiag(line, trim);
    deps.discard();
    return '';
  }
  deps.discard();
  return '';
}
