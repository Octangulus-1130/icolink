/* 正向转换：Anthropic Messages 请求 → OpenAI Chat Completions 请求。
 *
 * 只做形状转换，不发请求、不碰 socket；`report.warn(code)` 只记录降到什么
 * 程度，拦不拦由 protocols.js 的预检决定（那里能看到完整路径，错误更具体）。
 */

import { documentToText } from './document.js';
import { BRIDGE_LIMITS } from '../protocols.js';
import { normalizeToolArguments } from './wire.js';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Anthropic 的 image 块 → OpenAI 的 image_url 分片；转不了时返回 null。 */
function openAIImagePart(block) {
  const source = block?.source || {};
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    const media = String(source.media_type || 'image/png');
    return { type: 'image_url', image_url: { url: `data:${media};base64,${source.data}` } };
  }
  if (source.type === 'url' && source.url) {
    return { type: 'image_url', image_url: { url: String(source.url) } };
  }
  return null;
}

/**
 * 把 Anthropic 的 content block 摊平成 OpenAI 的 role/content/tool_calls。
 *
 * `report.warn(code)` 只记录「降到什么程度」，不负责拦请求：拦不拦由
 * protocols.js 的预检决定（那里能看到完整路径，错误信息更具体）。
 */
/** 一条消息里的 block 归类：正文/图片、工具调用、工具结果。 */
// eslint-disable-next-line complexity -- 各 content block 类型的线性分支
function collectOpenAIParts(message, warn) {
  // 文本与图片要保持原有顺序：多模态消息里「先图后文」和「先文后图」
  // 对模型的影响不同，拆成两条消息会把顺序改掉。
  const parts = [];
  const toolCalls = [];
  const toolResults = [];
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text });
    } else if (block?.type === 'image') {
      const part = openAIImagePart(block);
      if (part) parts.push(part);
      else warn('unsupported_image_source');
    } else if (block?.type === 'document') {
      const converted = documentToText(block);
      if (converted.ok) {
        const label = String(block?.title || converted.mediaType || '文档').slice(0, 80);
        parts.push({
          type: 'text',
          text: `【文档 ${label}${converted.truncated ? '（已截断）' : ''}】\n${converted.text}`,
        });
        warn('document_degraded_to_text');
      } else {
        warn('unsupported_document');
      }
    } else if (block?.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
          arguments: JSON.stringify(block.input || {}),
        },
      });
    } else if (block?.type === 'tool_result') {
      // is_error 在 OpenAI 的 tool 消息里没有对应字段。丢掉它，模型会把
      // 「命令失败了」当成「命令输出就是这个」——所以宁可加一个显式前缀。
      const bodyText = textOf(block.content) || JSON.stringify(block.content ?? '');
      toolResults.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        content: block.is_error === true ? '[tool_error] ' + bodyText : bodyText,
      });
    } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
      warn('thinking_block_dropped');
    } else if (block?.type) {
      warn('unsupported_block');
    }
  }
  return { parts, toolCalls, toolResults };
}

/** 按 OpenAI 的顺序落消息：tool 消息必须紧跟对应的 tool_calls，反了会被拒。 */
function assembleOpenAIMessage(message, { parts, toolCalls, toolResults }) {
  const out = [];
  if (toolResults.length) out.push(...toolResults);
  if (!parts.length && !toolCalls.length) return out;
  const hasImage = parts.some((part) => part.type === 'image_url');
  const content = hasImage ? parts : parts.map((part) => part.text).join('\n') || null;
  const entry = { role: message.role, content };
  if (toolCalls.length) entry.tool_calls = toolCalls;
  out.push(entry);
  return out;
}

function toOpenAIMessages(body, report) {
  const warn = (code) => report?.warn?.(code);
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof message?.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    messages.push(...assembleOpenAIMessage(message, collectOpenAIParts(message, warn)));
  }
  return messages;
}

export function toOpenAIRequest(body, report) {
  if (!body || typeof body !== 'object') {
    return { model: '', messages: [], max_tokens: 4096, stream: true };
  }
  const payload = {
    model: body.model,
    messages: toOpenAIMessages(body, report),
    max_tokens: Math.min(Number(body.max_tokens) || 4096, BRIDGE_LIMITS.maxOutputTokens),
    // 跟着调用方要的形状走：它要 JSON 就去要 JSON，别拿一份流回去让上层解析失败。
    stream: body.stream !== false,
  };
  // null / '' 经 Number() 会变成 0，等于把模型静默改成确定性输出；Anthropic 的
  // temperature 上限是 1，OpenAI 允许到 2，超了会被上游 400。
  if (body.temperature != null && Number.isFinite(Number(body.temperature))) {
    payload.temperature = Math.max(0, Math.min(1, Number(body.temperature)));
  }
  if (body.top_p != null && Number.isFinite(Number(body.top_p))) {
    payload.top_p = Math.max(0.01, Math.min(1, Number(body.top_p)));
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    payload.stop = body.stop_sequences.slice(0, BRIDGE_LIMITS.stopSequences['openai-chat']);
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools
      .filter((tool) => tool?.name)
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          parameters: tool.input_schema || { type: 'object', properties: {} },
        },
      }));
    // 「必须调工具」这类意图要一起转过去，否则上游按默认的 auto 处理，
    // 直接回一段文本、不给 tool_use，调用方拿不到结构化结果还看不出原因。
    const pick = body.tool_choice;
    if (pick?.type === 'any') payload.tool_choice = 'required';
    else if (pick?.type === 'tool' && pick.name) {
      payload.tool_choice = { type: 'function', function: { name: pick.name } };
    } else if (pick?.type === 'none') payload.tool_choice = 'none';
  }
  return payload;
}

/** OpenAI 的 finish_reason → Anthropic 的 stop_reason。 */
function stopReasonOf(finishReason) {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

/**
 * 上游回完整 JSON（多半是网关不认 stream 参数）时，把它折成同序的 block 列表。
 * 返回 `{ok:true, blocks}` 或 `{ok:false, error}`：调用方统一走 fail()，
 * 免得每个校验点都在 handler 里写一遍「回错误并 return」。
 */
function jsonChoiceBlocks(data) {
  if (!data || !Array.isArray(data.choices) || !data.choices.length) {
    return { ok: false, error: '上游返回的 JSON 缺少 choices' };
  }
  const choice = data.choices[0] || {};
  const message = choice.message || {};
  if (message.tool_calls !== undefined && message.tool_calls !== null && !Array.isArray(message.tool_calls)) {
    return { ok: false, error: '上游返回的 tool_calls 不是数组' };
  }
  const blocks = [];
  if (typeof message.content === 'string' && message.content) {
    blocks.push({ type: 'text', text: message.content });
  }
  if (blocks.length + (message.tool_calls || []).length > BRIDGE_LIMITS.maxToolSlots) {
    return { ok: false, error: '上游一次返回的工具调用过多，已停止转发' };
  }
  for (const call of message.tool_calls || []) {
    // 上游给的 arguments 必须是 JSON 对象。坏 JSON 不能降级成 {}：
    // 那会让调用方拿一个「没有参数的工具调用」去执行。
    const parsed = normalizeToolArguments(call?.function?.arguments);
    if (!parsed.ok) {
      return {
        ok: false,
        error: `上游返回的工具参数不是合法 JSON（${call?.function?.name || '未命名工具'}）`,
      };
    }
    if (parsed.json.length > BRIDGE_LIMITS.maxToolArguments) {
      return { ok: false, error: '上游返回的工具参数超过 1 MB 上限，已停止转发' };
    }
    blocks.push({
      type: 'tool_use',
      id: String(call.id || '').slice(0, BRIDGE_LIMITS.maxNameChars),
      name: String(call.function?.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
      input: parsed.json,
    });
  }
  return { ok: true, blocks };
}

export { stopReasonOf, jsonChoiceBlocks };
