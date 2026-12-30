/**
 * 把 harness 的结构化流（stream-json）翻译成可读文本片段。
 *
 * 只有 runner.js 会调用这里。util.js 的 StreamRedactor 负责脱敏，职责不同：
 * 这个模块只关心「这行 JSON 属于谁说的话」，不碰密钥。
 *
 * 输出契约：push(chunk) 返回 [{ stream, text }]，stream 为
 *   out   —— 主代理正文
 *   sub   —— 子代理（subagent）正文
 *   think —— 模型的思考过程（thinking / reasoning），与正文分开落库与渲染
 *   err   —— 非结构化 stderr 的诊断文字（仅 DSH 思考流解析器会产出）
 * 调用方把 stream 原样透传给 store，前端据此分栏渲染。
 */

const MAX_LINE = 1_000_000;
import { summarizeToolInput } from './activity.js';

function pushSegment(list, stream, text) {
  if (!text) return;
  const last = list[list.length - 1];
  if (last && last.stream === stream) last.text += text;
  else list.push({ stream, text });
}

function createPlainParser() {
  return {
    push(chunk) {
      return chunk ? [{ stream: 'out', text: chunk }] : [];
    },
    flush() {
      return [];
    },
  };
}

/**
 * 参数只留键名，不留值。
 *
 * `Read` 的 input 里有 `file_path`，`Bash` 的有 `command`——值本身就是内容，
 * 进了审计等于把 prompt/输出换了个地方存。键名足够回答「它用的是什么能力」。
 */
function argKeysOf(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  return Object.keys(input)
    .filter((key) => typeof key === 'string' && key.length <= 40)
    .slice(0, 12);
}

function usageNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && value !== null && value !== '' ? n : 0;
}

/** Anthropic / WorkBuddy 形状的 usage → token 总数（优先用 total_tokens / totalTokens）。 */
/** 至少有一个可用的非负数值字段才算有效 usage：null / {} / 非数值不算。 */
function claudeUsageTotal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const total = raw.total_tokens ?? raw.totalTokens;
  if (total !== undefined && total !== null && Number.isFinite(Number(total)) && Number(total) >= 0) {
    return Math.round(Number(total));
  }
  let sum = 0;
  let seen = false;
  const add = (value) => {
    if (value === undefined || value === null || value === '') return;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) {
      sum += n;
      seen = true;
    }
  };
  add(raw.input_tokens ?? raw.inputTokens);
  add(raw.output_tokens ?? raw.outputTokens);
  add(raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheReadInputTokens);
  add(raw.cache_creation_input_tokens ?? raw.cacheWriteTokens ?? raw.cacheCreationInputTokens);
  return seen ? Math.round(sum) : null;
}

function claudeUsageTokens(raw) {
  if (!raw || typeof raw !== 'object') return 0;
  const total = raw.total_tokens ?? raw.totalTokens;
  if (total !== undefined && total !== null && Number.isFinite(Number(total)) && Number(total) >= 0) {
    return Math.round(Number(total));
  }
  return Math.round(
    usageNumber(raw.input_tokens ?? raw.inputTokens) +
      usageNumber(raw.output_tokens ?? raw.outputTokens) +
      usageNumber(raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheReadInputTokens) +
      usageNumber(raw.cache_creation_input_tokens ?? raw.cacheWriteTokens ?? raw.cacheCreationInputTokens),
  );
}

/** DSH --json 的 usage 形状：camelCase 字段，totalTokens 已含缓存。 */
function dshUsageTokens(raw) {
  if (!raw || typeof raw !== 'object') return 0;
  const total = raw.totalTokens;
  if (total !== undefined && total !== null && Number.isFinite(Number(total)) && Number(total) >= 0) {
    return Math.round(Number(total));
  }
  return Math.round(
    usageNumber(raw.inputTokens) +
      usageNumber(raw.outputTokens) +
      usageNumber(raw.cacheReadTokens) +
      usageNumber(raw.cacheWriteTokens),
  );
}

/** claude-json 的用量聚合：按消息累计 assistant usage，result 给出汇总时以它为准。 */
function createClaudeUsageTracker(onUsage) {
  const byMessage = new Map();
  let resultTokens = null;
  let resultCost = null;
  let reportedTokens = null;
  let reportedCost = null;

  function report() {
    if (typeof onUsage !== 'function') return;
    let tokens = resultTokens;
    if (tokens === null && byMessage.size) {
      tokens = [...byMessage.values()].reduce((sum, value) => sum + claudeUsageTokens(value), 0);
    }
    const costUsd = resultCost;
    if (tokens === reportedTokens && costUsd === reportedCost) return;
    if (tokens === null && costUsd === null) return;
    reportedTokens = tokens;
    reportedCost = costUsd;
    try {
      onUsage({
        tokens,
        costUsd,
        source: 'measured',
        note: tokens !== null ? 'Harness 回报的 token 用量' : '',
        costNote: costUsd !== null ? 'Harness 回报的费用' : '',
      });
    } catch {
      // 用量回调坏了不影响正文解析。
    }
  }

  return {
    noteMessage(messageId, raw) {
      if (!messageId || !raw || typeof raw !== 'object') return;
      const key = String(messageId).slice(0, 128);
      const prev = byMessage.get(key) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const next = { ...prev };
      const input = raw.input_tokens ?? raw.inputTokens;
      const output = raw.output_tokens ?? raw.outputTokens;
      const cacheRead = raw.cache_read_input_tokens ?? raw.cacheReadTokens;
      const cacheWrite = raw.cache_creation_input_tokens ?? raw.cacheWriteTokens;
      if (input !== undefined) next.input = usageNumber(input);
      if (output !== undefined) next.output = usageNumber(output);
      if (cacheRead !== undefined) next.cacheRead = usageNumber(cacheRead);
      if (cacheWrite !== undefined) next.cacheWrite = usageNumber(cacheWrite);
      if (raw.total_tokens !== undefined || raw.totalTokens !== undefined) {
        next.total = usageNumber(raw.total_tokens ?? raw.totalTokens);
      }
      byMessage.delete(key);
      byMessage.set(key, {
        ...(next.total !== undefined ? { total_tokens: next.total } : {}),
        input_tokens: next.input,
        output_tokens: next.output,
        cache_read_input_tokens: next.cacheRead,
        cache_creation_input_tokens: next.cacheWrite,
      });
      // 只保留最近 128 条消息的用量：防止异常/恶意输出让内存与重算开销无界增长。
      while (byMessage.size > 128) byMessage.delete(byMessage.keys().next().value);
      report();
    },
    noteResult(event) {
      const direct = claudeUsageTotal(event.usage);
      let tokens = direct !== null && direct > 0 ? direct : null;
      if (tokens === null) {
        const items = Array.isArray(event.modelUsage)
          ? event.modelUsage
          : event.modelUsage && typeof event.modelUsage === 'object'
            ? Object.values(event.modelUsage)
            : [];
        const sum = items.reduce((total, item) => total + (claudeUsageTotal(item) || 0), 0);
        if (sum > 0) tokens = sum;
      }
      // 只有拿到真实的正数才覆盖按消息累计的结果：空 / null / 0 的 result usage 不把已有统计清零。
      if (tokens !== null) resultTokens = tokens;
      const rawCost = event.total_cost_usd ?? event.totalCostUsd;
      if (
        rawCost !== undefined &&
        rawCost !== null &&
        Number.isFinite(Number(rawCost)) &&
        Number(rawCost) >= 0
      ) {
        resultCost = Number(Number(rawCost).toFixed(6));
      }
      report();
    },
  };
}

const MAX_CLAUDE_STREAMED = 64;

function markClaudeStreamed(streamed, messageId, kind, stream = 'out') {
  if (!messageId) return;
  const entry = streamed.get(messageId) || {};
  entry[kind] = true;
  if (kind === 'text') entry.stream = stream;
  streamed.delete(messageId);
  streamed.set(messageId, entry);
  while (streamed.size > MAX_CLAUDE_STREAMED) {
    streamed.delete(streamed.keys().next().value);
  }
}

function wasClaudeStreamed(streamed, messageId, kind) {
  return Boolean(messageId && streamed.get(messageId)?.[kind]);
}

/** 解析降级回调统一包一层 try/catch：上报失败不能影响正文解析。 */
function createDegradeReporter(onDegrade) {
  if (typeof onDegrade !== 'function') return () => {};
  return (info) => {
    try {
      onDegrade(info);
    } catch {
      /* 降级上报失败不影响正文解析 */
    }
  };
}

// eslint-disable-next-line max-lines-per-function -- 解析器含工具活动/思考/usage/降级旁路，集中一处。
function createClaudeJsonParser({ onTool = null, onUsage = null, onDegrade = null, onActivity = null } = {}) {
  let rest = '';
  let sawMainText = false;
  let sawResult = false;
  const reportDegrade = createDegradeReporter(onDegrade);
  // tool_use → tool_result 配对。只记「已经结束」的调用：只有开始没有结果的
  // 那条，说明进程在中途没了，写进去就是一条永远不知道成败的记录。
  const pending = new Map();
  // 开了 --include-partial-messages 的 CLI 会先逐块推 stream_event（text_delta /
  // thinking_delta），消息结束时再补一条完整的 assistant。按消息 id + 内容种类记下
  // 哪些已经实时发过，assistant 里就只补没发过的块（例如只出现在完整消息里的
  // thinking），不然同一段正文/思考会被打两遍。只留最近的若干条，长会话不涨内存。
  const streamed = new Map();
  const usage = typeof onUsage === 'function' ? createClaudeUsageTracker(onUsage) : null;

  function markStreamed(messageId, kind, stream = 'out') {
    markClaudeStreamed(streamed, messageId, kind, stream);
  }

  function wasStreamed(messageId, kind) {
    return wasClaudeStreamed(streamed, messageId, kind);
  }

  /** 工具事件是旁路：回调抛异常不能影响正文解析。 */
  function reportTool(info) {
    if (typeof onTool !== 'function') return;
    try {
      onTool(info);
    } catch {
      // 审计坏了不该让这次执行失败。
    }
  }

  /** H1.3 活动摘要是旁路：只报当前工具动作，不携带参数正文整体。 */
  function reportActivity(info) {
    if (typeof onActivity !== 'function') return;
    try {
      onActivity(info);
    } catch {
      // 活动上报失败不影响正文解析。
    }
  }

  function visitBlock(block) {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      const summary = summarizeToolInput(block.name, block.input);
      reportActivity({
        type: 'tool_start',
        name: block.name.slice(0, 60),
        kind: summary.kind,
        detail: summary.detail,
      });
      pending.set(String(block.id || ''), {
        name: block.name.slice(0, 60),
        argKeys: argKeysOf(block.input),
        at: Date.now(),
      });
      return;
    }
    if (block.type === 'tool_result') {
      const id = String(block.tool_use_id || '');
      const start = pending.get(id);
      if (!start) return;
      pending.delete(id);
      reportActivity({ type: 'tool_end', name: start.name, ok: block.is_error !== true });
      reportTool({
        name: start.name,
        argKeys: start.argKeys,
        ms: Math.max(0, Date.now() - start.at),
        ok: block.is_error !== true,
        phase: 'end',
      });
    }
  }

  /** assistant / user 的 message.content：逐块收正文与思考，工具块交给 visitBlock。 */
  function segmentsFromMessage(event) {
    const message = event.message && typeof event.message === 'object' ? event.message : {};
    const messageId = typeof message.id === 'string' ? message.id : '';
    if (message.usage && typeof message.usage === 'object') usage?.noteMessage(messageId, message.usage);
    const stream = event.parent_tool_use_id ? 'sub' : 'out';
    const content = message.content;
    const segments = [];
    if (typeof content === 'string') {
      pushSegment(segments, stream, content);
    } else if (Array.isArray(content)) {
      // 一次遍历同时取正文与工具事件：分两遍会让「文本块在前、工具块在后」
      // 的消息被读两次，且顺序保证不了。
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        visitBlock(block);
        if (block.type === 'text' && typeof block.text === 'string') {
          if (wasStreamed(messageId, 'text')) continue;
          pushSegment(segments, stream, block.text);
        } else if (block.type === 'content' && typeof block.text === 'string') {
          if (wasStreamed(messageId, 'text')) continue;
          pushSegment(segments, stream, block.text);
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          // thinking 块只出现在完整消息里时也要留下来，只是不能混进正文。
          if (wasStreamed(messageId, 'thinking')) continue;
          pushSegment(segments, 'think', block.thinking);
        }
      }
    }
    if (!segments.length) return [];
    if (stream === 'out' && segments.some((item) => item.stream === 'out')) sawMainText = true;
    // 正文沿用原来的约定：每个消息段落以换行收尾，连续消息不会粘成一行。
    // 思考过程按原样保留（它只是折叠区里的文本，不该凭空插入段落分隔）。
    return segments.map((item) =>
      item.stream === 'think'
        ? item
        : { stream: item.stream, text: item.text.endsWith('\n') ? item.text : `${item.text}\n` },
    );
  }

  /** 单个 stream_event 里值得转发的块：正文增量或思考增量（其余返回 null）。 */
  function partialContent(inner) {
    if (inner.type === 'content_block_delta') {
      const delta = inner.delta || {};
      if (delta.type === 'text_delta') return { kind: 'text', text: delta.text };
      if (delta.type === 'thinking_delta') return { kind: 'thinking', text: delta.thinking };
      return null;
    }
    if (inner.type === 'content_block_start') {
      const block = inner.content_block || {};
      if (block.type === 'text') return { kind: 'text', text: block.text };
      if (block.type === 'thinking') return { kind: 'thinking', text: block.thinking };
    }
    return null;
  }

  /** 流式消息的 usage 分散在 message_start（含 input/cache）与 message_delta（output）。 */
  function notePartialUsage(inner, messageId) {
    if (inner.type === 'message_start' && inner.message?.usage) {
      usage?.noteMessage(String(inner.message.id || messageId || 'stream'), inner.message.usage);
    } else if (inner.type === 'message_delta' && inner.usage) {
      usage?.noteMessage(String(messageId || 'stream'), inner.usage);
    }
  }

  /** --include-partial-messages 的逐块增量：只认文本与思考，其余事件忽略。 */
  function segmentsFromPartial(event) {
    const inner = event.event;
    if (!inner || typeof inner !== 'object') return [];
    const messageId = String(event._messageId || event.message_id || '');
    const stream = event.parent_tool_use_id ? 'sub' : 'out';
    notePartialUsage(inner, messageId);
    if (inner.type === 'message_stop') {
      // 增量流没有逐条消息的收尾换行；完整 assistant 又会被去重跳过，
      // 不在这里补，工具调用前后的两段正文会粘成一行。按消息补一次换行。
      const entry = messageId ? streamed.get(messageId) : null;
      if (!entry) return [];
      const segments = [];
      if (entry.thinking) pushSegment(segments, 'think', '\n');
      if (entry.text) pushSegment(segments, entry.stream || stream, '\n');
      return segments;
    }
    const hit = partialContent(inner);
    if (!hit || typeof hit.text !== 'string' || !hit.text) return [];
    markStreamed(messageId, hit.kind, stream);
    const segments = [];
    if (hit.kind === 'thinking') {
      pushSegment(segments, 'think', hit.text);
      return segments;
    }
    pushSegment(segments, stream, hit.text);
    if (stream === 'out') sawMainText = true;
    return segments;
  }

  function readLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return [];

    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      // 不是 JSON（可能是 CLI 的进度提示或警告），原样当作正文。
      reportDegrade({ kind: 'non_json', line: trimmed, stream: 'out', emitted: true });
      return [{ stream: 'out', text: `${line}\n` }];
    }
    if (!event || typeof event !== 'object') {
      reportDegrade({ kind: 'non_json', line: trimmed, stream: 'out', emitted: true });
      return [{ stream: 'out', text: `${line}\n` }];
    }

    const stream = event.parent_tool_use_id ? 'sub' : 'out';

    if (event.type === 'assistant' || event.type === 'user') {
      return segmentsFromMessage(event);
    }

    if (event.type === 'stream_event') {
      return segmentsFromPartial(event);
    }

    if (event.type === 'result') {
      usage?.noteResult(event);
      // assistant 事件已经把正文打过了，result 只是同一内容的收尾副本，跳过。
      if (sawResult || sawMainText) {
        sawResult = true;
        return [];
      }
      sawResult = true;
      const text = typeof event.result === 'string' ? event.result : '';
      if (!text.trim()) return [];
      return [{ stream: 'out', text: text.endsWith('\n') ? text : `${text}\n` }];
    }

    if (event.type === 'system' || event.type === 'rate_limit_event') {
      return [];
    }

    // 未知类型但带可读文本时兜底放行，避免新版本格式变化导致整段丢失；
    // 同时上报降级，让 runner 把脱敏原始行写进 raw 并在界面上明示。
    const type = typeof event.type === 'string' ? event.type.slice(0, 80) : '';
    if (typeof event.text === 'string' && event.text) {
      reportDegrade({ kind: 'unknown_json', type, line: trimmed, stream, emitted: true });
      return [{ stream, text: `${event.text}\n` }];
    }
    reportDegrade({ kind: 'unknown_json', type, line: trimmed, stream, emitted: false });
    return [];
  }

  return {
    push(chunk) {
      if (!chunk) return [];
      rest += chunk;
      const out = [];
      let index = rest.indexOf('\n');
      while (index !== -1) {
        const line = rest.slice(0, index);
        rest = rest.slice(index + 1);
        out.push(...readLine(line));
        index = rest.indexOf('\n');
      }
      if (rest.length > MAX_LINE) {
        out.push({ stream: 'out', text: rest });
        rest = '';
      }
      return out;
    },
    flush() {
      if (!rest) return [];
      const line = rest;
      rest = '';
      return readLine(line);
    },
  };
}

/**
 * DeepSeek Harness 的思考过程走 stderr，而不是 stdout。
 *
 * dsh-headless 每开始一段 reasoning 就写一行 `dsh: reasoning:`，随后把推理正文
 * 直接流在 stderr 上；切到正文/工具调用时只补一个换行，没有单独的结束标记。
 * 这个解析器把标记之后的内容归到 think 流（与真实回答分开），并把后面重复出现
 * 的标记行吃掉；标记之前以及不构成标记的 stderr 诊断文字仍按 err 放行。
 *
 * 必须是有状态的：标记可能被拆在两个 chunk 里，思考文本本身也可能跨 chunk。
 */
export function createDshReasoningParser() {
  const MARKER = 'dsh: reasoning:';
  // DSH 的失败/鉴权/限流提示同样以 `dsh: ` 开头（如 `dsh: AUTH: ...`）：
  // 它们是给用户和失败分类看的诊断，不是思考内容，不能吞进折叠区。
  const DIAGNOSTIC = 'dsh: ';
  let inThink = false;
  let lineStart = true;
  let pending = '';

  /** 行首是否是完整的标记行（含它自己的换行）；是就吃掉并返回 true。 */
  function consumeMarker() {
    if (!lineStart || !pending.startsWith(MARKER)) return false;
    const next = pending[MARKER.length];
    if (next === undefined) return false;
    if (next !== '\n' && next !== '\r') return false;
    pending = pending.slice(MARKER.length).replace(/^\r?\n/, '');
    lineStart = true;
    return true;
  }

  return {
    push(chunk) {
      if (!chunk) return [];
      pending += chunk;
      const out = [];
      for (;;) {
        if (!inThink) {
          let entered = false;
          for (;;) {
            if (!pending) return out;
            if (pending.length < MARKER.length && MARKER.startsWith(pending)) return out;
            if (consumeMarker()) {
              inThink = true;
              entered = true;
              break;
            }
            const nl = pending.indexOf('\n');
            if (nl === -1) {
              pushSegment(out, 'err', pending);
              pending = '';
              return out;
            }
            pushSegment(out, 'err', pending.slice(0, nl + 1));
            pending = pending.slice(nl + 1);
          }
          if (entered) continue;
          return out;
        }
        if (!pending) return out;
        if (lineStart) {
          // 行首可能是标记：先攒够整条标记再判断，别把 `dsh: rea` 当思考先发出去。
          if (pending.length < MARKER.length && MARKER.startsWith(pending)) return out;
          if (consumeMarker()) continue;
          if (pending.startsWith(DIAGNOSTIC)) {
            // 诊断行：结束思考区交回 err，之后若再出现 reasoning 标记会重新进入。
            inThink = false;
            lineStart = true;
            continue;
          }
          const nl = pending.indexOf('\n');
          if (nl === -1) {
            pushSegment(out, 'think', pending);
            pending = '';
            lineStart = false;
            return out;
          }
          pushSegment(out, 'think', pending.slice(0, nl + 1));
          pending = pending.slice(nl + 1);
          lineStart = true;
          continue;
        }
        const nl = pending.indexOf('\n');
        if (nl === -1) {
          pushSegment(out, 'think', pending);
          pending = '';
          return out;
        }
        pushSegment(out, 'think', pending.slice(0, nl + 1));
        pending = pending.slice(nl + 1);
        lineStart = true;
      }
    },
    flush() {
      const out = [];
      if (!pending) return out;
      if (inThink) {
        // 行首残留恰好是标记前缀：它是被截断的标记，不是思考内容。
        const markerish = lineStart && MARKER.startsWith(pending);
        if (!markerish) {
          if (lineStart && pending.startsWith(DIAGNOSTIC)) pushSegment(out, 'err', pending);
          else pushSegment(out, 'think', pending);
        }
      } else {
        pushSegment(out, 'err', pending);
      }
      pending = '';
      return out;
    },
  };
}

/**
 * DeepSeek Harness `--json` 的逐行事件投影解析器。
 *
 * 事件形状（dsh-headless json-stream）：
 *   {type:'thinking', text}                     → think 流（提交后的思考块）
 *   {type:'text', text}                         → out 流（每段回答）
 *   {type:'status', phase:'step_end', usage?}   → 本步 token 用量（每步单独回报，解析器累加）
 *   {type:'final', text, ...}                   → 没有 text 事件时的兜底正文
 *   {type:'error', message}                     → err 流（启动 / 参数错误诊断）
 *   tool_call / tool_result / session           → 忽略
 *
 * 注意：`--json` 模式下 DSH 不再把思考写到 stderr，推理内容只能从这里拿；
 * 它按 assistant 消息提交时才出现（不是逐字增量），但仍与正文分开。
 */
export function createDshJsonParser({ onUsage = null, onDegrade = null, onActivity = null } = {}) {
  let rest = '';
  let sawText = false;
  let usageTotal = 0;
  let usageSteps = 0;
  const reportDegrade = createDegradeReporter(onDegrade);
  const reportActivity = (info) => {
    if (typeof onActivity !== 'function') return;
    try {
      onActivity(info);
    } catch {
      /* 活动上报失败不影响正文 */
    }
  };

  function noteStepUsage(raw) {
    const tokens = dshUsageTokens(raw);
    if (!tokens) return;
    usageTotal += tokens;
    usageSteps += 1;
    if (typeof onUsage !== 'function') return;
    try {
      onUsage({
        tokens: usageTotal,
        costUsd: null,
        source: 'measured',
        note: `DSH 回报的 token 用量（已累计 ${usageSteps} 步）`,
      });
    } catch {
      // 用量回调失败不影响正文。
    }
  }

  // eslint-disable-next-line complexity -- 逐行事件解析含正文/思考/usage/活动摘要分支。
  function readLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      // JSON 模式下 stdout 的杂散文字不是回答，按诊断放行，别混进正文；
      // 同时上报降级，把脱敏原始行保留进 raw。
      reportDegrade({ kind: 'non_json', line: trimmed, stream: 'err', emitted: true });
      return [{ stream: 'err', text: `${line}\n` }];
    }
    if (!event || typeof event !== 'object') {
      reportDegrade({ kind: 'non_json', line: trimmed, stream: 'err', emitted: true });
      return [{ stream: 'err', text: `${line}\n` }];
    }
    if (event.type === 'thinking' && typeof event.text === 'string' && event.text) {
      return [{ stream: 'think', text: event.text }];
    }
    // H1.3：DSH 的 tool_call / tool_result 事件只用于活动摘要，不改变正文。
    if (event.type === 'tool_call' || event.type === 'tool_use' || event.type === 'function_call') {
      const name = String(event.name || event.tool || event.tool_name || event.function?.name || '').slice(
        0,
        60,
      );
      let input = event.input ?? event.arguments ?? event.args ?? event.function?.arguments ?? {};
      if (typeof input === 'string') {
        try {
          input = JSON.parse(input);
        } catch {
          input = { command: input };
        }
      }
      const summary = summarizeToolInput(name, input);
      reportActivity({ type: 'tool_start', name, kind: summary.kind, detail: summary.detail });
      return [];
    }
    if (event.type === 'tool_result' || event.type === 'tool_end') {
      reportActivity({ type: 'tool_end' });
      return [];
    }
    if (event.type === 'text' && typeof event.text === 'string' && event.text) {
      sawText = true;
      const text = event.text.endsWith('\n') ? event.text : `${event.text}\n`;
      return [{ stream: 'out', text }];
    }
    if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
      noteStepUsage(event.usage);
      return [];
    }
    if (event.type === 'final') {
      if (!sawText && typeof event.text === 'string' && event.text.trim()) {
        return [{ stream: 'out', text: event.text.endsWith('\n') ? event.text : `${event.text}\n` }];
      }
      return [];
    }
    if (event.type === 'error') {
      // 参数错误 / 启动失败等也会以 JSON 事件打到 stdout（例如
      // {"type":"error","message":"unknown option '--patch'"}）。以前直接丢掉，
      // 界面只剩「进程退出码 1 / 没有拿到输出」，这里按诊断信息透出来。
      const message = typeof event.message === 'string' ? event.message : trimmed;
      return [{ stream: 'err', text: message.endsWith('\n') ? message : `${message}\n` }];
    }
    // 未知事件：不静默丢弃——上报降级并保留原始行给 raw 兜底。
    const type = typeof event.type === 'string' ? event.type.slice(0, 80) : '';
    reportDegrade({ kind: 'unknown_json', type, line: trimmed, stream: 'out', emitted: false });
    return [];
  }

  return {
    push(chunk) {
      if (!chunk) return [];
      rest += chunk;
      const out = [];
      let index = rest.indexOf('\n');
      while (index !== -1) {
        const line = rest.slice(0, index);
        rest = rest.slice(index + 1);
        out.push(...readLine(line));
        index = rest.indexOf('\n');
      }
      if (rest.length > MAX_LINE) {
        out.push({ stream: 'err', text: rest });
        rest = '';
      }
      return out;
    },
    flush() {
      if (!rest) return [];
      const line = rest;
      rest = '';
      return readLine(line);
    },
  };
}

export function createStreamParser(
  format,
  { onTool = null, onUsage = null, onDegrade = null, onActivity = null } = {},
) {
  if (format === 'claude-json') return createClaudeJsonParser({ onTool, onUsage, onDegrade, onActivity });
  if (format === 'dsh-json') return createDshJsonParser({ onUsage, onDegrade, onActivity });
  return createPlainParser();
}
