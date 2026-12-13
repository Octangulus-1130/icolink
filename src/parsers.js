/**
 * 把 harness 的结构化流（stream-json）翻译成可读文本片段。
 *
 * 只有 runner.js 会调用这里。util.js 的 StreamRedactor 负责脱敏，职责不同：
 * 这个模块只关心「这行 JSON 属于谁说的话」，不碰密钥。
 *
 * 输出契约：push(chunk) 返回 [{ stream, text }]，stream 为
 *   out —— 主代理正文
 *   sub —— 子代理（subagent）正文
 * 调用方把 stream 原样透传给 store，前端据此分栏渲染。
 */

const MAX_LINE = 1_000_000;

function textFromContent(content, visit = null) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    // 一次遍历同时取正文与工具事件：分两遍会让「文本块在前、工具块在后」
    // 的消息被读两次，且顺序保证不了。
    if (visit) visit(block);
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'content' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('');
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

function createClaudeJsonParser({ onTool = null } = {}) {
  let rest = '';
  let sawMainText = false;
  let sawResult = false;
  // tool_use → tool_result 配对。只记「已经结束」的调用：只有开始没有结果的
  // 那条，说明进程在中途没了，写进去就是一条永远不知道成败的记录。
  const pending = new Map();

  /** 工具事件是旁路：回调抛异常不能影响正文解析。 */
  function reportTool(info) {
    if (typeof onTool !== 'function') return;
    try {
      onTool(info);
    } catch {
      // 审计坏了不该让这次执行失败。
    }
  }

  function visitBlock(block) {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'tool_use' && typeof block.name === 'string') {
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
      reportTool({
        name: start.name,
        argKeys: start.argKeys,
        ms: Math.max(0, Date.now() - start.at),
        ok: block.is_error !== true,
        phase: 'end',
      });
    }
  }

  function readLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return [];

    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      // 不是 JSON（可能是 CLI 的进度提示或警告），原样当作正文。
      return [{ stream: 'out', text: `${line}\n` }];
    }
    if (!event || typeof event !== 'object') return [{ stream: 'out', text: `${line}\n` }];

    const stream = event.parent_tool_use_id ? 'sub' : 'out';

    if (event.type === 'assistant' || event.type === 'user') {
      const text = textFromContent(event.message?.content, visitBlock);
      if (!text) return [];
      if (stream === 'out') sawMainText = true;
      return [{ stream, text: text.endsWith('\n') ? text : `${text}\n` }];
    }

    if (event.type === 'result') {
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

    if (event.type === 'system' || event.type === 'stream_event' || event.type === 'rate_limit_event') {
      return [];
    }

    // 未知类型但带可读文本时兜底放行，避免新版本格式变化导致整段丢失。
    if (typeof event.text === 'string' && event.text) return [{ stream, text: `${event.text}\n` }];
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

export function createStreamParser(format, { onTool = null } = {}) {
  return format === 'claude-json' ? createClaudeJsonParser({ onTool }) : createPlainParser();
}
