/* 反向转换：OpenAI Chat Completions ⇄ Anthropic Messages。
 *
 * 请求方向把 OpenAI 的形状翻成 Anthropic 的；响应方向把 Anthropic 的
 * content block 折回 OpenAI 的 message。与正向一样，只做形状转换。
 */

import { BRIDGE_LIMITS } from '../protocols.js';
import { normalizeToolArguments } from './wire.js';

function finishReasonOf(stopReason) {
  if (stopReason === 'max_tokens') return 'length';
  if (stopReason === 'tool_use') return 'tool_calls';
  if (stopReason === 'refusal') return 'content_filter';
  return 'stop';
}

/** OpenAI 的 content 既可能是字符串，也可能是 [{type:'text'}]。 */
function textOfOpenAI(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

function imageBlockOf(part) {
  const url = String(part?.image_url?.url || part?.image_url || '');
  if (/^https?:\/\//i.test(url)) {
    // Anthropic 支持直接给 URL；丢掉会让「只发图片」的消息变成空消息。
    return { type: 'image', source: { type: 'url', url } };
  }
  if (!/^data:/i.test(url)) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const [media, ...flags] = meta.split(';');
  // 预检用 /;base64/i，这里也必须大小写不敏感，否则大小写不同就会被静默丢图。
  if (!flags.some((flag) => flag.toLowerCase() === 'base64')) return null;
  const data = url.slice(comma + 1);
  if (!data) return null;
  const clean = String(media || '').toLowerCase();
  if (!BRIDGE_LIMITS.imageMediaTypes.includes(clean)) return null;
  return {
    type: 'image',
    source: { type: 'base64', media_type: clean, data },
  };
}

function blocksOfOpenAI(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const blocks = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (
      (part?.type === 'text' || part?.type === 'input_text') &&
      typeof part.text === 'string' &&
      part.text
    ) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part?.type === 'image_url') {
      const image = imageBlockOf(part);
      if (image) blocks.push(image);
    }
  }
  return blocks;
}

/** assistant 消息里的工具调用：对象原样用，字符串按 JSON 解析（坏 JSON 留警告）。 */
function assistantBlocks(message, report) {
  const blocks = blocksOfOpenAI(message.content);
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const raw = call?.function?.arguments;
    let input = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      // 有些客户端直接给对象（非标准但意图明确），原样使用即可，
      // 不要 JSON.parse 一个对象再 catch 成 {}。
      input = raw;
    } else {
      const parsed = normalizeToolArguments(raw);
      if (parsed.ok) {
        input = JSON.parse(parsed.json);
      } else {
        // 预检已经把这种请求拦成 400 了（见 protocols.js），这里只是不让
        // 直接调用转换函数的代码拿到一个会抛异常的半成品。仍然要留痕：
        // 静默换成 {} 会让工具以空参数执行。
        report?.warn?.('tool_arguments_invalid');
      }
    }
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: String(call.function?.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
      input,
    });
  }
  return blocks;
}

/**
 * 逐条消息转换。Anthropic 要求同一轮的多个 tool_result 放在一条 user 消息里；
 * 连续 push 多条 user 会被上游判成角色不交替。
 */
function convertMessages(body, report) {
  const systemParts = [];
  const messages = [];
  let pendingToolResults = [];

  const flushToolResults = () => {
    if (!pendingToolResults.length) return;
    messages.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message) continue;
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOfOpenAI(message.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (message.role === 'tool' || message.role === 'function') {
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: message.tool_call_id || '',
        content: textOfOpenAI(message.content) || String(message.content ?? ''),
      });
      continue;
    }
    flushToolResults();
    if (message.role === 'assistant') {
      const blocks = assistantBlocks(message, report);
      if (blocks.length) messages.push({ role: 'assistant', content: blocks });
      continue;
    }
    const blocks = blocksOfOpenAI(message.content);
    if (blocks.length) messages.push({ role: 'user', content: blocks });
  }
  flushToolResults();
  return { systemParts, messages };
}

/**
 * Anthropic 没有 JSON 模式，只能用一句系统指令表达同样的意图。
 * 这不是等价物：json_object 能保证语法，提示词只能尽量。
 */
function formatInstruction(body, report) {
  const format = body.response_format?.type;
  if (format === 'json_object') {
    return '请只输出一个合法的 JSON 对象，不要包含 Markdown 代码块或任何解释文字。';
  }
  if (format !== 'json_schema') return '';
  const schema = body.response_format?.json_schema?.schema;
  // 不美化：缩进会让序列化结果随嵌套深度近似平方增长。
  let serialized = '{}';
  try {
    serialized = JSON.stringify(schema ?? {});
  } catch {
    report?.warn?.('response_format_degraded');
    serialized = '{}';
  }
  report?.warn?.('response_format_degraded');
  return '请只输出一个合法的 JSON，并且符合下面的 JSON Schema：\n' + serialized;
}

/** OpenAI 的 tools / tool_choice → Anthropic 的 tools / tool_choice。 */
function convertTools(body) {
  if (!Array.isArray(body.tools) || !body.tools.length) return {};
  const tools = body.tools
    .filter((tool) => tool?.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      input_schema: tool.function.parameters || { type: 'object', properties: {} },
    }));
  const pick = body.tool_choice;
  let toolChoice;
  if (pick === 'required') toolChoice = { type: 'any' };
  else if (pick === 'none') toolChoice = { type: 'none' };
  else if (pick && typeof pick === 'object' && pick.function?.name) {
    toolChoice = { type: 'tool', name: pick.function.name };
  }
  return { tools, toolChoice };
}

export function toAnthropicRequest(body, report) {
  if (!body || typeof body !== 'object') {
    return { model: '', max_tokens: 4096, messages: [], stream: false };
  }
  const { systemParts, messages } = convertMessages(body, report);
  const instruction = formatInstruction(body, report);
  if (instruction) systemParts.push(instruction);
  const { tools, toolChoice } = convertTools(body);

  const payload = {
    model: body.model,
    // OpenAI 的 max_tokens 可选，Anthropic 必填；max_completion_tokens 是新名字。
    max_tokens: Math.min(
      Number(body.max_tokens ?? body.max_completion_tokens) || 4096,
      BRIDGE_LIMITS.maxOutputTokens,
    ),
    messages,
    stream: body.stream === true,
  };
  if (systemParts.length) payload.system = systemParts.join('\n\n');
  // Anthropic 的 temperature 只接受 [0,1]；OpenAI 允许到 2，直接转发会 400。
  if (Number.isFinite(Number(body.temperature))) {
    payload.temperature = Math.max(0, Math.min(1, Number(body.temperature)));
  }
  if (Number.isFinite(Number(body.top_p))) {
    payload.top_p = Math.max(0.01, Math.min(1, Number(body.top_p)));
  }
  if (Array.isArray(body.stop) && body.stop.length) {
    payload.stop_sequences = body.stop.slice(0, BRIDGE_LIMITS.stopSequences['anthropic-messages']);
  }
  if (tools) payload.tools = tools;
  if (toolChoice) payload.tool_choice = toolChoice;
  return payload;
}

/** 把 Anthropic 的 content 块分成正文与工具调用；不支持的块只留一条警告。 */
function collectOpenAIBlocks(content, report) {
  const texts = [];
  const toolCalls = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && block.text) texts.push(block.text);
    else if (block?.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input || {}) },
      });
    } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
      // 思考块不属于正文；丢掉它不影响回答内容，但要让调用方知道少了一块。
      report?.warn?.('thinking_block_dropped');
    } else if (block?.type) {
      report?.warn?.('unsupported_block');
    }
  }
  return { texts, toolCalls };
}

export function toOpenAIResponse(data, model, report) {
  const { texts, toolCalls } = collectOpenAIBlocks(data?.content, report);
  const message = { role: 'assistant', content: texts.join('') || (toolCalls.length ? null : '') };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const input = Number(data?.usage?.input_tokens) || 0;
  const output = Number(data?.usage?.output_tokens) || 0;
  return {
    id: `chatcmpl_${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || data?.model || '',
    choices: [{ index: 0, message, finish_reason: finishReasonOf(data?.stop_reason) }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  };
}

export { finishReasonOf };
