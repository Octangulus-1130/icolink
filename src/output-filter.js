/* icolink · 纯文本 Harness 输出的展示过滤
 *
 * 有些 CLI 会把启动横幅、会话参数和钩子状态一起打在输出里，例如 Codex 的
 *   Reading additional input from stdin...
 *   OpenAI Codex v0.167.0-alpha.3.2
 *   --------
 *   workdir: ...
 *   model: ...
 *   provider: ...
 *   approval: ...
 *   sandbox: ...
 *   --------
 *   user
 *   <提示词回显>
 *   hook: SessionStart
 *   codex
 *   <模型回答>
 * 这些是 Harness 的运行元数据，不是给用户的回答。这里按行把它们滤掉，
 * 让会话记录、黑板、SSE、复制与下载读到的都是同一份正文。
 *
 * 只用于 plain 输出；claude-json / dsh-json 的解析器本来就只投影正文。
 * stdout 与 stderr 各用一个实例：行缓冲和状态不能跨流共享，否则 stderr 的
 * 一行半截文本会拼进 stdout 的正文里，流归属也会错。
 *
 * 过滤是流式的：普通正文不攒行，来一块发一块；只对可能命中规则的行才等换行，
 * 且等待长度有硬上限（不会对超长行反复全量匹配）。
 */

import { createAnsiStripper } from './ansi-stripper.js';
import { createFilterStats, recordCodexDrop } from './output-filter-report.js';
import {
  CODEX_CAPTURE_LIMIT,
  CODEX_STATUS,
  TOOL_PHASE_HOOKS,
  hookParts,
  isCodexCommandLine,
  isDiagnosticLine,
  isHookFailure,
  isHookLine,
  isKnownHook,
  isTokensUsedLine,
} from './codex-protocol.js';
// prettier-ignore
import { AIDER_BANNER, CODEX_BANNER, MAX_DIAG_FRAMES, MAX_HOLD, MAX_META_CHARS, MAX_META_LINES, OTHER_BANNER, READING_LINE, SEPARATOR, addCodexDiag, classifySuspendedDiag, decideEchoHold, fenceCloseEffect, fenceOf, handleTentativeLine, handleTentativeTail, isBodyFenceClose, isFenceTailEvidence, isFooterLine, isHeaderMeta, isHoldCandidate, isHookDropLine, isMetaLine, isOpenCodeHeader, isStopOrSessionFailure, isTailHook, mergeRetainedDiag, recoverFenceCodexBody, releaseCodexText } from './output-filter-rules.js';

class OutputFilter {
  #channel;
  #promptLines;
  #ansi;
  #lineMode = 'start';
  #lineBuf = '';
  #skipNumber = false;
  #fence = null;
  #sawVisible = false;
  #startup = true;
  #startupPending = [];
  #startupChars = 0;
  #startupMeta = 0;
  #startupSeparator = false;
  #codex = false;
  #codexStage = -1;
  #aider = false;
  #aiderHeader = false;
  #echo = null;
  // Codex transcript 工具块 / 回答体状态：
  // - idle / command / output：普通 transcript 与工具块（exec → 命令行 → 输出）
  // - bodyExec：回答体里遇到独立 exec 行，等下一行确认是不是工具调用
  // - codexSuspended：扣住回答体（stderr 里与 stdout 重复，收尾时由共享状态去重）
  #codexTool = 'idle';
  #codexPendingLine = '';
  #codexSuspended = false;
  #tentativeBody = false;
  #tentativeHook = '';
  #tentativeStop = false;
  #tentativeTokens = false;
  #tentativeTokensTail = false;
  #tentativeDirty = false;
  #codexLeadingBlank = false;
  #codexPendingLeadingBlank = false;
  #codexMarkerTrusted = false;
  #sawBodyFence = false;
  #pendingToolHook = '';
  #toolPhasePairDone = false;
  #bodyFence = null;
  #fenceHook = '';
  #fenceTailHint = false;
  #fenceHintDirty = false;
  #fenceToolPair = false;
  #fenceAnchorPolluted = false;
  #fenceCodexIndex = -1;
  #fenceCodexPending = -1;
  #deferredCodex = false;
  #codexBody = [];
  #codexBodyChars = 0;
  #codexBodyEof = false;
  #codexDiagLines = [];
  #codexRetainedDiag = [];
  #diagContinuation = false;
  #diagFrames = 0;
  #sawAnyHook = false;
  #pendingCodexCheck = false;
  #shared;
  #stats;

  constructor({ prompt = '', ansiStripped = false, channel = 'out', shared = null } = {}) {
    this.#channel = channel === 'err' ? 'err' : 'out';
    const normalized = String(prompt ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n+$/, '');
    this.#promptLines = normalized ? normalized.split('\n') : [];
    this.#ansi = ansiStripped ? null : createAnsiStripper();
    this.#shared = shared && typeof shared === 'object' ? shared : null;
    this.#stats = createFilterStats();
  }

  // prettier-ignore
  #noteVisible(text) { if (String(text ?? '').trim()) this.#sawVisible = true; }
  // prettier-ignore
  #visibleLine(line, eof) { this.#noteVisible(line); return line + (eof ? '' : '\n'); }

  #isCodexNoise(trim) {
    if (this.#codex || this.#channel === 'err') {
      if (isHookLine(trim)) {
        if (this.#codex) this.#sawAnyHook = true;
        if (!isHookFailure(trim)) return true;
      }
      if (isTokensUsedLine(trim)) {
        this.#skipNumber = true;
        return true;
      }
    }
    if (this.#aider && isFooterLine(trim)) return true;
    return false;
  }

  #beginEcho() {
    if (!this.#promptLines.length) return false;
    this.#echo = { index: 0 };
    // 进入回显窗口后头部阶段就结束了；否则回显结束后的正文首行是独立
    // `user` 时会被 stage 2 再次当成回显起点吞掉。
    this.#codexStage = -1;
    return true;
  }

  #beginCodexBody(tentative = false) {
    this.#codexSuspended = true;
    this.#tentativeBody = Boolean(tentative);
    this.#tentativeHook = '';
    this.#tentativeStop = false;
    this.#tentativeTokens = false;
    this.#tentativeTokensTail = false;
    this.#tentativeDirty = false;
    this.#codexLeadingBlank = false;
    this.#codexPendingLeadingBlank = Boolean(tentative);
    this.#codexMarkerTrusted = false;
    this.#sawBodyFence = false;
    this.#pendingToolHook = '';
    this.#toolPhasePairDone = false;
    this.#codexTool = 'idle';
    this.#codexPendingLine = '';
    this.#bodyFence = null;
    this.#skipNumber = false;
    this.#pendingCodexCheck = false;
    this.#deferredCodex = false;
  }

  #endCodexBody() {
    this.#codexSuspended = false;
    this.#tentativeBody = false;
    this.#tentativeHook = '';
    this.#tentativeStop = false;
    this.#tentativeTokens = false;
    this.#tentativeTokensTail = false;
    this.#tentativeDirty = false;
    this.#resetFence();
    this.#deferredCodex = false;
    this.#codexPendingLine = '';
    this.#diagContinuation = false;
    this.#diagFrames = 0;
    this.#pendingCodexCheck = false;
  }

  /** 暂定的回答体其实是工具输出：丢掉正文，但保留里面已经识别的诊断。 */
  #discardTentative() {
    // prettier-ignore
    if (this.#codexBodyChars > 0) this.#stats.dropAnswer('codex_tentative_discarded', this.#codexBodyChars, this.#codexBody.length);
    mergeRetainedDiag(this.#codexDiagLines, this.#codexRetainedDiag, this.#stats);
    this.#codexDiagLines = [];
    this.#codexBody = [];
    this.#codexBodyChars = 0;
    this.#codexBodyEof = false;
    this.#endCodexBody();
    this.#codexTool = 'output';
  }

  // prettier-ignore
  #noteCodexDiag(line) { if (addCodexDiag(this.#codexDiagLines, line) === 'full') this.#stats.noteDiagTruncated(1); }

  // prettier-ignore
  #captureCodexBody(line, eof) { if (this.#codexBodyChars >= CODEX_CAPTURE_LIMIT || (!this.#codexBody.length && !line.trim())) return; this.#codexBody.push(line); this.#codexBodyChars += line.length + 1; this.#codexBodyEof = Boolean(eof); }

  /** 释放回答体：去掉尾部 transcript 的 hook / tokens used 噪声，保留正文里同名行。 */
  #releaseCodexBody(trimStopFailure = false) {
    if (!this.#codexBody.length) return '';
    const text = releaseCodexText(this.#codexBody, this.#codexBodyEof, trimStopFailure);
    this.#codexBody = [];
    this.#codexBodyChars = 0;
    this.#codexBodyEof = false;
    return text;
  }

  /** 暂定回答体里的 hook 行（规则在 output-filter-rules.js，这里只注入状态操作）。 */
  #handleTentativeLine(line, eof) {
    return handleTentativeLine(
      {
        tokensSeen: () => this.#tentativeTokens,
        stopSeen: () => this.#tentativeStop,
        markDirty: () => {
          this.#tentativeDirty = true;
        },
        markStop: () => {
          this.#tentativeStop = true;
        },
        invalidateTokens: () => this.#invalidateTokensTail(),
        hook: () => this.#tentativeHook,
        setHook: (value) => {
          this.#tentativeHook = value;
        },
        noteDiag: (value, valueTrim) => this.#noteSuspendedDiag(value, valueTrim),
        capture: (value, valueEof) => this.#captureCodexBody(value, valueEof),
        discard: () => this.#discardTentative(),
      },
      line,
      eof,
    );
  }

  // prettier-ignore
  #noteSuspendedDiag(line, trim) { const kind = classifySuspendedDiag(line, trim, this.#diagContinuation); if (kind === 'diag') { this.#noteCodexDiag(line); this.#diagContinuation = true; this.#diagFrames = 0; } else if (kind === 'cont' && this.#diagFrames < MAX_DIAG_FRAMES) { this.#noteCodexDiag(line); this.#diagFrames += 1; } else if (kind === 'cont') { this.#stats.noteDiagTruncated(1); } else { this.#diagContinuation = false; this.#diagFrames = 0; } }

  /** 暂定回答遇到 Stop 后的收尾行（规则在 output-filter-rules.js，这里只注入状态操作）。 */
  #handleTentativeTail(line, eof, trim) {
    return handleTentativeTail(
      {
        discard: () => this.#discardTentative(),
        begin: () => this.#beginCodexBody(true),
        noteDiag: (value, valueTrim) => this.#noteSuspendedDiag(value, valueTrim),
        markTokens: () => {
          this.#tentativeTokens = true;
        },
      },
      line,
      eof,
      trim,
    );
  }

  #invalidateTokensTail() {
    if (this.#tentativeTokens && this.#tentativeTokensTail) {
      this.#tentativeTokensTail = false;
      this.#tentativeDirty = true;
    }
  }

  /** 暂定回答里 tokens used 的收尾证据：只有后面不再跟实质正文（位于真实尾部）才算数。 */
  #trackTokensLine(trim) {
    if (isTokensUsedLine(trim)) {
      if (this.#tentativeBody) {
        this.#tentativeTokens = true;
        this.#tentativeTokensTail = true;
      }
      return;
    }
    if (!this.#tentativeBody || !this.#tentativeTokens || !this.#tentativeTokensTail) return;
    const tailNoise = trim === '' || /^[\d,]+$/.test(trim) || isTailHook(trim);
    if (!tailNoise) this.#invalidateTokensTail();
  }

  /** 暂定回答体内的代码围栏：成对 hook 与 codex 先记账，围栏最终未闭合才在收尾处理。 */
  #suspendFenceLine(line, eof, trim) {
    if (this.#tentativeBody) {
      // 围栏内 `codex` 后紧跟空行才视为新回答段起点（重置前段工具证据）；
      // 否则把 codex 当作回答正文里的字面行保留。
      if (this.#fenceCodexPending >= 0) {
        if (trim === '') {
          this.#fenceCodexIndex = this.#fenceCodexPending;
          this.#fenceAnchorPolluted = this.#fenceHintDirty || this.#fenceTailHint || this.#fenceToolPair;
          this.#fenceHintDirty = false;
          this.#fenceTailHint = false;
          this.#fenceToolPair = false;
        } else {
          // 围栏内 codex 后被正文打断（未空行确认）：按工具输出污染 fail-closed。
          this.#fenceHintDirty = true;
        }
        this.#fenceCodexPending = -1;
      }
      if (trim === 'codex') this.#fenceCodexPending = this.#codexBody.length;
      const parts = isHookLine(trim) && isKnownHook(trim) ? hookParts(trim) : null;
      if (parts && TOOL_PHASE_HOOKS.has(parts.base)) {
        if (!parts.suffix) this.#fenceHook = parts.base;
        else if (this.#fenceHook === parts.base) {
          this.#fenceCodexPending = -1;
          if (this.#fenceCodexIndex < 0) this.#fenceToolPair = true;
          if (isHookFailure(trim)) this.#noteSuspendedDiag(line, trim);
        }
      }
      this.#noteSuspendedDiag(line, trim);
      if (this.#fenceTailHint) {
        const tailNoise =
          trim === '' ||
          /^[\d,]+$/.test(trim) ||
          isTokensUsedLine(trim) ||
          isTailHook(trim) ||
          isFenceTailEvidence(trim) ||
          isStopOrSessionFailure(trim);
        if (!tailNoise) {
          this.#fenceTailHint = false;
          this.#fenceHintDirty = true;
        }
      }
      if (isFenceTailEvidence(trim)) this.#fenceTailHint = true;
    }
    this.#captureCodexBody(line, eof);
    if (isBodyFenceClose(line, this.#bodyFence)) this.#finishFenceClose();
    return '';
  }

  // prettier-ignore
  #resetFence() { this.#bodyFence = null; this.#fenceHook = ''; this.#fenceTailHint = false; this.#fenceHintDirty = false; this.#fenceToolPair = false; this.#fenceAnchorPolluted = false; this.#fenceCodexIndex = -1; this.#fenceCodexPending = -1; }

  // prettier-ignore
  #finishFenceClose() { if (this.#tentativeBody) { const effect = fenceCloseEffect(this.#codexBody, this.#fenceCodexIndex, this.#fenceAnchorPolluted, this.#fenceToolPair); if (effect.body) { this.#codexBody = effect.body; this.#codexBodyChars = effect.chars; this.#codexBodyEof = false; this.#codexMarkerTrusted = true; this.#sawBodyFence = false; } if (effect.dirty) this.#tentativeDirty = true; } this.#resetFence(); }

  /** 未闭合围栏里的真实 codex 标记之后才是回答正文（规则见 output-filter-rules.js）。 */
  #recoverFenceCodexBody() {
    const text = recoverFenceCodexBody(this.#codexBody, this.#fenceCodexIndex);
    this.#codexBody = [];
    this.#codexBodyChars = 0;
    this.#codexBodyEof = false;
    return text;
  }

  /** transcript 里的 `codex` 回答体：先扣住；暂定时遇到工具阶段的 hook 配对则丢弃。 */
  #suspendLine(line, eof) {
    if (this.#codexTool === 'bodyExec') {
      if (isCodexCommandLine(line)) {
        this.#codexPendingLine = '';
        if (this.#tentativeBody) this.#discardTentative();
        else {
          this.#endCodexBody();
          this.#codexTool = 'output';
        }
        return '';
      }
      const pending = this.#codexPendingLine;
      this.#codexPendingLine = '';
      this.#codexTool = 'idle';
      if (pending) this.#captureCodexBody(pending, false);
      return this.#suspendLine(line, eof);
    }
    const trim = line.trim();
    if (this.#codexPendingLeadingBlank) {
      this.#codexLeadingBlank = trim === '';
      this.#codexPendingLeadingBlank = false;
    }
    if (isHookLine(trim)) this.#sawAnyHook = true;
    if (this.#bodyFence) return this.#suspendFenceLine(line, eof, trim);
    if (this.#deferredCodex) {
      // 无 hook transcript 的暂定体内遇到独立 codex 行：下一行是空行才算新回答起点，
      // 否则按正文内容保留（见 #suspendLine 暂定分支）。
      this.#deferredCodex = false;
      if (trim === '' && !this.#sawAnyHook && !this.#tentativeStop) {
        this.#discardTentative();
        this.#beginCodexBody(true);
        return '';
      }
      this.#captureCodexBody('codex', false);
    }
    if (this.#tentativeBody) {
      if (trim === 'codex' && (this.#sawAnyHook || this.#tentativeStop)) {
        // 暂定正文里又出现 codex 标记：前一段是工具输出，重新开始捕获回答体。
        const trusted = this.#toolPhasePairDone;
        this.#discardTentative();
        this.#beginCodexBody(true);
        this.#codexMarkerTrusted = trusted;
        return '';
      }
      if (trim === 'codex' && !this.#sawAnyHook) {
        this.#deferredCodex = true;
        return '';
      }
      const handled = this.#handleTentativeLine(line, eof);
      if (handled !== null) return handled;
      if (this.#tentativeStop) return this.#handleTentativeTail(line, eof, trim);
    }
    this.#trackTokensLine(trim);
    const info = fenceOf(line);
    if (info) {
      this.#resetFence();
      this.#bodyFence = { marker: info.marker, length: info.length };
      if (this.#tentativeBody) this.#sawBodyFence = true;
      this.#tentativeHook = '';
      this.#captureCodexBody(line, eof);
      return '';
    }
    this.#noteSuspendedDiag(line, trim);
    if (isHookLine(trim) && !isHookFailure(trim)) return '';
    if (trim === 'exec') {
      this.#codexTool = 'bodyExec';
      this.#codexPendingLine = line;
      return '';
    }
    this.#captureCodexBody(line, eof);
    return '';
  }

  /** 工具块：exec → 命令行 → 状态行 / 工具输出；只放行行首诊断行，其余都隐藏。 */
  #codexToolLine(line) {
    const trim = line.trim();
    if (this.#codexTool === 'command') {
      if (trim === '') return '';
      this.#codexTool = 'output';
      if (CODEX_STATUS.test(trim)) return '';
      return isDiagnosticLine(line) ? null : '';
    }
    if (this.#pendingCodexCheck) {
      this.#pendingCodexCheck = false;
      if (trim === '') {
        this.#beginCodexBody(true);
        this.#codexPendingLeadingBlank = false;
        this.#codexLeadingBlank = true;
        return '';
      }
      if (isHookLine(trim)) return this.#codexToolLine(line);
      return isDiagnosticLine(line) ? null : '';
    }
    if (CODEX_STATUS.test(trim)) return '';
    if (isHookLine(trim)) {
      this.#sawAnyHook = true;
      if (isKnownHook(trim)) {
        const parts = hookParts(trim);
        if (TOOL_PHASE_HOOKS.has(parts.base)) {
          if (!parts.suffix) this.#pendingToolHook = parts.base;
          else if (this.#pendingToolHook === parts.base) this.#toolPhasePairDone = true;
        }
      }
      return isHookFailure(trim) ? null : '';
    }
    if (trim === 'exec') {
      this.#toolPhasePairDone = false;
      this.#pendingToolHook = '';
      return '';
    }
    if (trim === 'codex') {
      if (this.#sawAnyHook) {
        // 有 hook 的 transcript：先按暂定回答扣住；工具输出里的同名行之后遇到
        // 真实工具阶段 hook 配对会被整段丢弃。
        const trusted = this.#toolPhasePairDone;
        this.#beginCodexBody(true);
        this.#codexMarkerTrusted = trusted;
        return '';
      }
      // 没有出现过 hook：用下一行是否为空行区分真实回答与工具输出里的同名行。
      this.#pendingCodexCheck = true;
      return '';
    }
    if (isTokensUsedLine(trim)) return '';
    if (isDiagnosticLine(line)) return null;
    return '';
  }

  #codexLine(line, eof) {
    if (this.#codexSuspended) return this.#suspendLine(line, eof);
    if (this.#codexTool !== 'idle') return this.#codexToolLine(line, eof);
    const trim = line.trim();
    if (trim === 'codex') {
      this.#beginCodexBody(false);
      return '';
    }
    if (trim === 'exec') {
      this.#codexTool = 'command';
      return '';
    }
    return null;
  }

  #finalizeStartup() {
    const recognized =
      this.#aider || (this.#startupSeparator && this.#startupMeta >= 2) || this.#startupMeta >= 3;
    const out = recognized ? '' : this.#startupPending.map((line) => `${line}\n`).join('');
    this.#startupPending = [];
    this.#startupChars = 0;
    this.#startup = false;
    return out;
  }

  #holdStartupLine(line) {
    this.#startupPending.push(line);
    this.#startupChars += line.length + 1;
    if (this.#startupPending.length > MAX_META_LINES || this.#startupChars > MAX_META_CHARS) {
      return this.#finalizeStartup();
    }
    return '';
  }

  #consumeStartup(line, eof) {
    const trim = line.trim();
    if (trim === '') return '';
    if (READING_LINE.test(trim)) return '';
    if (CODEX_BANNER.test(trim)) {
      const prefix = this.#finalizeStartup();
      this.#codex = true;
      this.#codexStage = 0;
      return prefix;
    }
    if (AIDER_BANNER.test(trim)) {
      const prefix = this.#finalizeStartup();
      this.#aider = true;
      this.#aiderHeader = true;
      return prefix;
    }
    if (OTHER_BANNER.test(trim)) return '';
    if (isOpenCodeHeader(trim)) return this.#finalizeStartup();
    if (SEPARATOR.test(trim)) {
      this.#startupSeparator = true;
      return this.#holdStartupLine(line);
    }
    if (isMetaLine(line)) {
      this.#startupMeta += 1;
      return this.#holdStartupLine(line);
    }
    const prefix = this.#finalizeStartup();
    return prefix + this.#consumeVisible(line, eof);
  }

  #consumeHeader(line) {
    const trim = line.trim();
    if (this.#codexStage === 0) {
      if (SEPARATOR.test(trim)) {
        this.#codexStage = 1;
        return '';
      }
      if (isHeaderMeta(line)) return '';
      if (trim === 'user' && this.#beginEcho()) return '';
      this.#codexStage = -1;
      return null;
    }
    if (this.#codexStage === 1) {
      if (SEPARATOR.test(trim)) {
        this.#codexStage = 2;
        return '';
      }
      if (isHeaderMeta(line)) return '';
      if (trim === 'user' && this.#beginEcho()) return '';
      this.#codexStage = -1;
      return null;
    }
    if (trim === '') return '';
    if (trim === 'user' && this.#beginEcho()) return '';
    if (this.#isCodexNoise(trim)) return '';
    this.#codexStage = -1;
    return null;
  }

  #consumeEchoLine(line) {
    const echo = this.#echo;
    if (!echo) return null;
    if (echo.index < this.#promptLines.length) {
      if (line === this.#promptLines[echo.index]) {
        echo.index += 1;
        return '';
      }
      // 和已知提示词对不上：不是回显（多半是延迟报错/诊断），放行这行。
      this.#echo = null;
      return null;
    }
    const trim = line.trim();
    if (trim === '') return '';
    if (trim.toLowerCase() === 'codex') {
      this.#echo = null;
      this.#beginCodexBody();
      return '';
    }
    if (this.#isCodexNoise(trim)) return '';
    this.#echo = null;
    return null;
  }

  #consumeVisible(line, eof) {
    const trim = line.trim();
    if (CODEX_BANNER.test(trim)) {
      this.#codex = true;
      this.#codexStage = 0;
      return '';
    }
    if (this.#skipNumber) {
      if (trim !== '' && /^[\d,]+$/.test(trim)) {
        this.#skipNumber = false;
        return '';
      }
      this.#skipNumber = false;
    }
    if (trim === '') {
      if (!this.#sawVisible) return '';
      return this.#visibleLine(line, eof);
    }
    if (READING_LINE.test(trim)) return '';
    if (isOpenCodeHeader(trim)) return '';
    if (AIDER_BANNER.test(trim)) {
      this.#aider = true;
      this.#aiderHeader = true;
      return '';
    }
    if (OTHER_BANNER.test(trim)) return '';
    if (this.#isCodexNoise(trim)) return '';
    const info = fenceOf(line);
    if (info) this.#fence = { marker: info.marker, length: info.length };
    return this.#visibleLine(line, eof);
  }

  #consumeLine(line, eof) {
    if (this.#echo) {
      const echoed = this.#consumeEchoLine(line);
      if (echoed !== null) return echoed;
    }
    if (this.#codex && !this.#fence) {
      const handled = this.#codexLine(line, eof);
      if (handled !== null) return handled;
    }
    return this.#consumeLineCore(line, eof);
  }

  #consumeLineCore(line, eof) {
    if (this.#fence) {
      const info = fenceOf(line);
      if (
        info &&
        info.info === '' &&
        info.marker === this.#fence.marker &&
        info.length >= this.#fence.length
      ) {
        this.#fence = null;
      }
      return this.#visibleLine(line, eof);
    }
    if (this.#codexStage >= 0) {
      const header = this.#consumeHeader(line);
      if (header !== null) return header;
    }
    if (this.#aiderHeader) {
      if (line.trim() === '' || isMetaLine(line)) return '';
      this.#aiderHeader = false;
    }
    if (this.#startup) return this.#consumeStartup(line, eof);
    return this.#consumeVisible(line, eof);
  }

  #holdCodexCandidate(start) {
    if (this.#codexSuspended || this.#codexTool !== 'idle' || this.#pendingCodexCheck || this.#bodyFence) {
      return true;
    }
    const lower = start.toLowerCase();
    // 半行也要按前缀扣住：逐字符到达时 `e` / `ex` 必须等到 `exec` 完整再判定。
    return 'exec'.startsWith(lower) || 'codex'.startsWith(lower);
  }

  #decideHold(buf) {
    const echoDecision = decideEchoHold(buf, this.#echo, this.#promptLines);
    if (echoDecision === 'emit') this.#echo = null;
    if (echoDecision) return echoDecision;
    if (this.#codexStage === 0 || this.#codexStage === 1) return 'hold';
    const trim = buf.trim();
    if (trim === '') return 'hold';
    if (this.#skipNumber) {
      if (/^[\d,]+$/.test(trim)) return 'hold';
      this.#skipNumber = false;
    }
    const start = buf.trimStart();
    if (this.#codex && !this.#fence && this.#holdCodexCandidate(start)) return 'hold';
    const holdState = {
      fence: this.#fence,
      aiderHeader: this.#aiderHeader,
      codexStage: this.#codexStage,
      startup: this.#startup,
    };
    if (isHoldCandidate(start, trim, holdState)) return 'hold';
    return 'emit';
  }

  #emitBuf(pieces) {
    const prefix = this.#startup ? this.#finalizeStartup() : '';
    if (prefix) pieces.push(prefix);
    this.#noteVisible(this.#lineBuf);
    // 这一行没有走完协议判定就被当作正文流出了：头部窗口到此结束。
    if (this.#codexStage >= 0) this.#codexStage = -1;
    this.#aiderHeader = false;
    pieces.push(this.#lineBuf);
    this.#lineBuf = '';
    this.#lineMode = 'emit';
  }

  #forceHeldLine(pieces) {
    if (this.#echo) this.#echo = null;
    if (this.#codex && !this.#fence && this.#codexSuspended) {
      // 超长回答行：捕获到上限后剩下的同一行丢弃，不把半截内容当作正文流出。
      this.#captureCodexBody(this.#lineBuf, false);
      this.#lineBuf = '';
      this.#lineMode = 'drop';
      return;
    }
    if (this.#codex && !this.#fence && this.#codexTool !== 'idle') {
      // 超长工具命令行 / 工具输出：丢弃，不把 command 回显出来。
      this.#lineBuf = '';
      this.#lineMode = 'drop';
      return;
    }
    if (!this.#fence && isHookDropLine(this.#lineBuf.trimStart(), this.#codex, this.#channel)) {
      this.#lineBuf = '';
      this.#lineMode = 'drop';
      return;
    }
    if (this.#codexStage === 0 || this.#codexStage === 1) this.#codexStage = -1;
    this.#emitBuf(pieces);
  }

  push(chunk) {
    const raw = String(chunk ?? '');
    const clean = this.#ansi ? this.#ansi.push(raw) : raw;
    if (!clean) return '';
    let text = clean;
    const pieces = [];
    while (text) {
      if (this.#lineMode === 'emit') {
        const nl = text.indexOf('\n');
        if (nl === -1) {
          pieces.push(text);
          this.#noteVisible(text);
          text = '';
          break;
        }
        const piece = text.slice(0, nl + 1);
        pieces.push(piece);
        this.#noteVisible(piece);
        text = text.slice(nl + 1);
        this.#lineMode = 'start';
        continue;
      }
      if (this.#lineMode === 'drop') {
        const nl = text.indexOf('\n');
        if (nl === -1) {
          text = '';
          break;
        }
        text = text.slice(nl + 1);
        this.#lineMode = 'start';
        continue;
      }
      if (this.#lineMode === 'start') {
        const nl = text.indexOf('\n');
        if (nl !== -1) {
          const line = text.slice(0, nl);
          text = text.slice(nl + 1);
          const visible = this.#consumeLine(line, false);
          if (visible) pieces.push(visible);
          continue;
        }
        this.#lineBuf = text;
        text = '';
        const decision = this.#decideHold(this.#lineBuf);
        if (decision === 'drop') {
          this.#lineBuf = '';
          this.#lineMode = 'drop';
        } else if (decision === 'emit') {
          this.#emitBuf(pieces);
        } else {
          this.#lineMode = 'hold';
        }
        break;
      }
      // hold
      const nl = text.indexOf('\n');
      if (nl !== -1) {
        this.#lineBuf += text.slice(0, nl);
        text = text.slice(nl + 1);
        const line = this.#lineBuf;
        this.#lineBuf = '';
        this.#lineMode = 'start';
        const visible = this.#consumeLine(line, false);
        if (visible) pieces.push(visible);
        continue;
      }
      this.#lineBuf += text;
      text = '';
      const expected = this.#echo ? this.#promptLines[this.#echo.index] : undefined;
      if (this.#echo && expected !== undefined && this.#lineBuf.length > expected.length) {
        this.#echo = null;
        this.#emitBuf(pieces);
        break;
      }
      const holdLimit = this.#codexSuspended ? CODEX_CAPTURE_LIMIT : MAX_HOLD;
      if (this.#lineBuf.length >= holdLimit) this.#forceHeldLine(pieces);
      break;
    }
    return pieces.join('');
  }

  #fenceOutcome() {
    if (!this.#tentativeBody || !this.#bodyFence) return '';
    if (this.#fenceHintDirty || !this.#fenceTailHint) return 'drop';
    if (this.#fenceCodexIndex >= 0) return 'recover';
    if (this.#fenceToolPair) return 'drop';
    // 未闭合围栏且无锚点：只有受信 codex 标记（紧跟工具阶段 hook 配对）且后跟空行
    // 的常规回答形态才 release；工具输出伪造 codex + 未闭合围栏按 fail-closed 丢弃。
    return this.#codexMarkerTrusted && this.#codexLeadingBlank ? 'release' : 'drop';
  }

  #tentativeDrop(fenceOutcome) {
    if (!this.#tentativeBody) return false;
    if (this.#tentativeDirty || fenceOutcome === 'drop') return true;
    const fenced = fenceOutcome === '' ? this.#sawBodyFence : true;
    if (fenced && fenceOutcome !== 'recover' && !this.#codexMarkerTrusted) return true;
    const stopped = this.#tentativeStop || fenceOutcome === 'release' || fenceOutcome === 'recover';
    const tokensOk = this.#tentativeTokens && this.#tentativeTokensTail;
    return !stopped && !tokensOk;
  }

  /** 收尾时释放 Codex 回答体：out 保留自己的；err 按 stdout 文本去重并保留诊断。 */
  #flushCodex(pieces) {
    if (!this.#codex) return;
    // 回答体末尾悬空的 exec 行是未确认的工具标记：直接丢掉，不把它当正文放出去。
    this.#codexPendingLine = '';
    this.#pendingCodexCheck = false;
    if (this.#deferredCodex) {
      this.#deferredCodex = false;
      if (this.#tentativeBody) this.#captureCodexBody('codex', false);
    }
    const shared = this.#shared || {};
    const outText = String(shared.outText || '');
    const trimmedOut = outText.trim();
    const fenceOutcome = this.#fenceOutcome();
    let body =
      fenceOutcome === 'recover'
        ? this.#recoverFenceCodexBody()
        : this.#releaseCodexBody(fenceOutcome === 'release');
    const trimmedBody = body.trim();
    let drop = this.#tentativeDrop(fenceOutcome);
    if (this.#channel === 'err') {
      drop = drop || shared.outAnswer === true;
      // 只有 stdout 非实质正文（诊断样式）时，仅接受整段完全相等；不能用
      // 子串包含去猜，否则 stdout 一句短诊断命中答案正文会误删整段回答。
      if (!drop && trimmedOut) drop = Boolean(trimmedBody && trimmedBody === trimmedOut);
    }
    const candidates = [...this.#codexDiagLines, ...this.#codexRetainedDiag];
    const bodyLines = drop ? new Set() : new Set(body.split('\n').map((value) => value.trim()));
    const outLines = new Set(outText.split('\n').map((value) => value.trim()));
    const seen = new Set();
    const lines = [];
    for (const line of candidates) {
      const text = line.trimEnd();
      const norm = text.trim();
      if (!norm || seen.has(norm) || outLines.has(norm) || bodyLines.has(norm)) continue;
      seen.add(norm);
      lines.push(text);
    }
    this.#codexDiagLines = [];
    this.#codexRetainedDiag = [];
    // prettier-ignore
    recordCodexDrop(this.#stats, { dropped: drop, channel: this.#channel, shared, trimmedBody, trimmedOut, fenceOutcome, sawBodyFence: this.#sawBodyFence, markerTrusted: this.#codexMarkerTrusted, bodyChars: body.length, bodyLines: body.split('\n').length });
    if (drop) body = '';
    const diag = lines.length ? `${lines.join('\n')}\n` : '';
    if (diag) pieces.push(diag);
    if (body) pieces.push(body);
    this.#endCodexBody();
    this.#codexTool = 'idle';
  }

  flush() {
    if (this.#ansi) this.#ansi.flush();
    const pieces = [];
    if (this.#lineMode === 'emit') {
      if (this.#lineBuf) pieces.push(this.#lineBuf);
      this.#lineBuf = '';
      this.#lineMode = 'start';
    } else if (this.#lineMode === 'drop') {
      this.#lineBuf = '';
      this.#lineMode = 'start';
    } else if (this.#lineBuf) {
      const visible = this.#consumeLine(this.#lineBuf, true);
      this.#lineBuf = '';
      this.#lineMode = 'start';
      if (visible) {
        const glued = this.#codexSuspended && !visible.endsWith('\n');
        pieces.push(glued ? `${visible}\n` : visible);
      }
    }
    this.#flushCodex(pieces);
    if (this.#startup) {
      const tail = this.#finalizeStartup();
      if (tail) pieces.push(tail.replace(/\n$/, ''));
    }
    return pieces.join('');
  }

  // prettier-ignore
  stats() { return this.#stats.snapshot(); }
}

/** 创建一个流式展示过滤器；每次 Harness 调用每个流各用一个实例。 */
export function createOutputFilter(options = {}) {
  return new OutputFilter(options);
}

/** 一次性过滤整段文本（测试 / 兜底用）。 */
export function filterOutputText(text, options = {}) {
  const filter = createOutputFilter(options);
  return filter.push(String(text ?? '')) + filter.flush();
}
