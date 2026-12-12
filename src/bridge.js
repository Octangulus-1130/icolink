/* Anthropic Messages ⇄ OpenAI Chat Completions 的本机转换层（双向）。
 *
 * 方向由路径决定：
 * - /messages           → 上游 OpenAI   （Anthropic 形状的 CLI）
 * - /chat/completions   → 上游 Anthropic（OpenAI 形状的 provider）
 * 两个方向共用同一个监听、同一个一次性令牌，按 Harness id 找各自的上游。
 *
 * 为什么需要它：DeepSeek Harness 只会说 Anthropic Messages，而西湖网关的
 * Anthropic 面只给 Qwen_claude 出正文，deepseek-flash 这类模型只回思考块
 * （同一个网关的 OpenAI 面却是正常的）。于是由 icolink 在自己家里翻译一次，
 * CLI 拿到的仍是一个标准的 Anthropic 端点，模型与密钥都不用改。
 *
 * 边界：
 * - 只监听 127.0.0.1，且路径带一次性随机令牌，本机其它进程猜不到。
 * - 不存密钥：上游鉴权直接用调用方（CLI）发来的那一个，转发完即止。
 * - 只允许打 getUpstream() 给出的地址，不跟随重定向，避免变成任意 SSRF 跳板。
 * - 不做工具执行、不做缓存，只做协议形状转换。
 * - 一个监听带多个 Harness：路径第二段是 Harness id，各自转发到各自的网关，
 *   这样 claude 和 dsh 可以接不同上游而互不影响。
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';

import {
  BRIDGE_LIMITS,
  DIRECTION_FORWARD,
  DIRECTION_REVERSE,
  analyzeRequest,
  describeCapabilities,
  mapUpstreamError,
  summarizeIssues,
} from './protocols.js';

const MAX_BODY = BRIDGE_LIMITS.maxBodyBytes;
/** 错误正文只留开头：上游回一个巨型 HTML 错误页时，不该整份读进内存。 */
const MAX_ERROR_BODY = 64 * 1024;
/** 成功响应是完整 JSON（非流上游），给一个比请求体宽松、但仍然有上限的值。 */
const MAX_JSON_BODY = 16 * 1024 * 1024;
/** 单条 SSE data 行：正常事件只有几 KB；上限要容得下一整块工具参数（1 MB）+ 帧开销。 */
const MAX_SSE_LINE = 2 * 1024 * 1024;
/** 非流客户端要把正文攒回一个 message；再长就不该由转换层替上游兜底。 */
const MAX_COLLECTED_TEXT = 8 * 1024 * 1024;
/**
 * 上游超时改成分段计时。
 *
 * 以前是一个固定的 600 秒总超时：一次长回答只要流超过 10 分钟就被掐断，
 * 用户看到的是「连接超时」，但上游其实一直在正常吐字。现在拆成两个闸：
 * - 空闲超时：连续 5 分钟一个字节都没有，才认定连接卡死；
 * - 总上限：2 小时兜底，防止一个永远不结束的流把进程拖住。
 * 每收到一块数据就重置空闲计时，长回答不再被总时长误杀。
 */
const UPSTREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UPSTREAM_MAX_MS = 2 * 60 * 60 * 1000;
/** 和 registry / server 路由用的是同一套 id 规则，宽松一点没关系，能用就行。 */
const HARNESS_ID = /^[A-Za-z0-9_-]{1,40}$/;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 读上游正文，带字节上限。
 *
 * `response.text()` / `.json()` 是「上游发多少读多少」：一个坏掉的上游
 * 用 4xx 回 200 MB，进程就跟着吃 200 MB。错误正文只需要开头一段；
 * 成功响应也应当有界，否则一次请求就能把内存顶上去。
 */
async function readBodyLimited(response, maxBytes, onActivity) {
  if (!response.body) return { text: '', truncated: false };
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      onActivity?.();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxBytes - total;
      if (room <= 0) {
        await response.body.cancel?.().catch(() => {});
        return { text: Buffer.concat(chunks).toString('utf8'), truncated: true };
      }
      if (buffer.length > room) {
        chunks.push(buffer.subarray(0, room));
        total = maxBytes;
        await response.body.cancel?.().catch(() => {});
        return { text: Buffer.concat(chunks).toString('utf8'), truncated: true };
      }
      chunks.push(buffer);
      total += buffer.length;
    }
  } catch {
    // 读一半失败：把已读到的交回去，调用方按上游错误处理。
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
}

/**
 * 把上游/对端给的工具参数归一化成「JSON 对象字符串」。
 *
 * 三种合法输入：空（无参数工具）、对象（有些网关直接给对象）、JSON 字符串。
 * 其余一律 ok:false ——调用方必须报错，不能拿 {} 顶替。
 */
function normalizeToolArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, json: '{}' };
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    try {
      return { ok: true, json: JSON.stringify(raw) };
    } catch {
      return { ok: false };
    }
  }
  if (typeof raw !== 'string') return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  return { ok: true, json: JSON.stringify(parsed) };
}

/** Anthropic 的 image 块 → OpenAI 的 image_url 分片；转不了时返回 null。 */function openAIImagePart(block) {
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
  const content = hasImage
    ? parts
    : (parts.map((part) => part.text).join('\n') || null);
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

function stopReasonOf(finishReason) {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function anthropicError(type, message) {
  return JSON.stringify({ type: 'error', error: { type, message } });
}

/**
 * 在基址后面接一段路径，**保留 query**。
 *
 * 直接做字符串拼接会把 `https://gw/v1?key=xxx` 变成
 * `https://gw/v1?key=xxx/chat/completions`——query 把后半段吃掉了，
 * 实际请求仍是 /v1，上游 404，而错误信息看起来像「路径写错」。
 */
function appendPath(base, suffix) {
  const raw = String(base || '').trim();
  try {
    const url = new URL(raw);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
    return url.toString();
  } catch {
    return `${trimSlash(raw)}${suffix}`;
  }
}

/** 上游可能写成 .../v1 或 .../v1/，统一去掉尾巴再拼 /chat/completions。 */
function chatCompletionsUrl(base) {
  return appendPath(base, '/chat/completions');
}

/**
 * Anthropic 的 Messages 路径。
 *
 * 标准写法是 `{基址}/v1/messages`：官方基址 `https://api.anthropic.com`、
 * dsh 的 `https://api.deepseek.com/anthropic` 都属于这种。只有基址已经写到
 * `/v1`（或直接给了 `/messages`）时才不重复补，否则会拼成 `/anthropic/messages`
 * ——上游 404，而错误信息看起来像「地址填错了」，很难查。
 */
function messagesUrl(base) {
  const raw = String(base || '').trim();
  try {
    // 走 URL 解析：基址带 query（网关常见 ?key=…）时也能只改 pathname，
    // 不会把 query 后面的内容当成路径。
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/messages')) return url.toString();
    url.pathname = pathname.endsWith('/v1') ? `${pathname}/messages` : `${pathname}/v1/messages`;
    return url.toString();
  } catch {
    const root = trimSlash(raw);
    if (root.endsWith('/messages')) return root;
    if (root.endsWith('/v1')) return `${root}/messages`;
    return `${root}/v1/messages`;
  }
}

/* ── 反向：OpenAI 形状 ⇄ Anthropic 形状 ───────────────── */

function openAIError(message) {
  return JSON.stringify({ error: { message: String(message || '转译失败'), type: 'api_error' } });
}

/** 去掉地址末尾的斜杠；不用正则，避免路径里出现反斜杠时的转义歧义。 */
function trimSlash(value) {
  let text = String(value || '').trim();
  while (text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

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
    if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string' && part.text) {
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

/**
 * 错误正文会写进 CLI 的日志与运行历史。上游拿到过调用方的密钥，完全可能
 * 在错误里把它回显出来；地址里的 query 也可能带 key。两样都抹掉。
 */
function scrubSecrets(text, key, upstream) {
  let out = String(text ?? '');
  if (key && key.length >= 8) out = out.split(key).join('[redacted]');
  const base = String(upstream || '');
  if (base) out = out.split(base).join('{上游地址}');
  return out;
}

/** 读请求体：超限 413、JSON 坏 400；失败时已经写好响应，返回 undefined。 */
async function readJsonBody(req, res, { maxBody, sendError }) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBody) {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(sendError('请求体过大'));
    return undefined;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(sendError('请求体过大'));
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(sendError('请求体不是合法 JSON'));
    return undefined;
  }
}

/**
 * 客户端断开 + 上游空闲/总时长两道闸。
 * 断开时要立刻掐掉上游，否则网关那边会按 token 继续跑到超时；不能用 req 的
 * close，它在请求体读完时就触发了。空闲计时器每收到一块流就重置。
 */
function createUpstreamGuard(res) {
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) clientGone.abort();
  });
  const upstreamAbort = new AbortController();
  let idleTimer = null;
  let maxTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_idle')), UPSTREAM_IDLE_TIMEOUT_MS);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    idleTimer = null;
    maxTimer = null;
  };
  armIdle();
  maxTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_max')), UPSTREAM_MAX_MS);
  if (typeof maxTimer.unref === 'function') maxTimer.unref();
  return { clientGone, upstreamAbort, armIdle, clearTimers };
}

/** 预检警告：先写响应头；流已开始后只能追加 SSE 注释行。 */
function trackWarnings(review, res, wantsStream) {
  const codes = new Set(review.warnings.map((item) => item.code));
  const applyWarnings = () => {
    if (codes.size) res.setHeader('x-icolink-warnings', [...codes].join(','));
  };
  const noteWarn = (code) => {
    if (codes.has(code)) return;
    codes.add(code);
    if (wantsStream && res.headersSent) res.write(`: icolink-warning ${code}\n\n`);
  };
  applyWarnings();
  return { noteWarn, applyWarnings };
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
  if (message.tool_calls !== undefined && message.tool_calls !== null
    && !Array.isArray(message.tool_calls)) {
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
      return { ok: false, error: `上游返回的工具参数不是合法 JSON（${call?.function?.name || '未命名工具'}）` };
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

/**
 * 建一个转换层实例。`getUpstream(id)` 每次请求才读，改了地址不用重建。
 */
export function createBridge({ getUpstream }) {
  const token = randomBytes(16).toString('hex');
  let server = null;
  let base = '';
  let starting = null;

  const handleMessages = async (req, res, harnessId) => {
    const body = await readJsonBody(req, res, {
      maxBody: MAX_BODY,
      sendError: (message) => anthropicError('invalid_request_error', message),
    });
    if (body === undefined) return;

    // 预检必须在读上游、发任何字节之前：不支持的块要在这里 400，
    // 而不是先转发一份缺了图片的请求、再让模型按错误前提回答。
    const review = analyzeRequest(DIRECTION_FORWARD, body);
    if (review.fatal.length) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: summarizeIssues(review.fatal),
          detail: review.fatal.slice(0, 20),
        },
      }));
      return;
    }
    const wantsStream = body.stream === true;
    // 流式响应的头已经发出去了，之后才发现的降级只能走 SSE 注释行。
    // 注释按 SSE 规范会被客户端忽略，不会破坏事件解析。
    const { noteWarn, applyWarnings } = trackWarnings(review, res, wantsStream);

    const upstream = String(getUpstream(harnessId) || '');
    if (!upstream) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', '没有配置上游接口地址'));
      return;
    }

    // 直接把 CLI 带来的凭据转给上游；转换层自己不留任何密钥。
    const key = String(
      req.headers['x-api-key']
      || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || '',
    );

    // 客户端断开（用户点停止、关掉窗口）时要立刻掐掉上游，否则网关那边会
    // 按 token 继续跑到超时。不能用 req 的 close：它在请求体读完时就触发了。
    // 空闲计时器：每收到一块流数据就重置。总上限只兜底，不参与正常判断。
    const { clientGone, upstreamAbort, armIdle, clearTimers } = createUpstreamGuard(res);

    let response;
    try {
      response = await fetch(chatCompletionsUrl(upstream), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(toOpenAIRequest(body, { warn: noteWarn })),
        redirect: 'error',
        signal: AbortSignal.any([upstreamAbort.signal, clientGone.signal]),
      });
    } catch (error) {
      clearTimers();
      const message = upstreamAbort.signal.aborted
        ? (String(upstreamAbort.signal.reason?.message || '') === 'upstream_max'
          ? '上游请求超过 2 小时总上限'
          : '上游长时间没有响应（5 分钟无数据）')
        : `上游请求失败：${error?.message || error}`;
      // 错误里可能带 URL/query（含密钥），写回客户端前先抹掉。
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', clientGone.signal.aborted ? '客户端已断开' : scrubSecrets(message, key, upstream)));
      return;
    }

    if (!response.ok) {
      // 先读完错误体，再清计时器。清早了的话，上游发一个 4xx 头然后卡着不吐 body，
      // 这次请求就再也没有截止时间——改动之前那个 600 秒的 AbortSignal.timeout
      // 至少还兜着这一层。计时器活着时，到点 abort 会让 response.text() 直接失败。
      const { text } = await readBodyLimited(response, MAX_ERROR_BODY, armIdle);
      clearTimers();
      // 错误类型按调用方（Anthropic）的词汇表给：CLI 靠 type 决定是重试还是
      // 提示用户改密钥。上游的 type 是 OpenAI 词汇（rate_limit_exceeded 之类），
      // 直接塞过去它不认识。
      const mapped = mapUpstreamError(DIRECTION_FORWARD, response.status, text);
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.setHeader('retry-after', retryAfter);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      // 404 补一句路径提示，但不要把完整地址拼进去：地址允许带 query，
      // 那里面可能有密钥，而这段文字会进运行输出并存进历史。
      const hint = response.status === 404
        ? '（上游没有这个路径：OpenAI 面是 {接口地址}/chat/completions，检查地址是不是少了 /v1）'
        : '';
      res.end(anthropicError(mapped.type, scrubSecrets(mapped.message, key, upstream) + hint));
      return;
    }

    // 注意：这里不能按「客户端要不要流」来选出口。网关不认 stream 参数是常事
    // （这个转译层就是为行为不一致的网关准备的），所以下面只看上游回了什么形状，
    // 两个出口共用同一套 block 序列。
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }

    const blocks = new Map();
    let summary = null;

    const send = (event, data) => {
      if (wantsStream) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return;
      }
      if (event === 'content_block_start') {
        blocks.set(data.index, { block: { ...data.content_block }, json: '' });
      } else if (event === 'content_block_delta') {
        const slot = blocks.get(data.index);
        if (!slot) return;
        if (data.delta.type === 'text_delta') slot.block.text = (slot.block.text || '') + data.delta.text;
        else if (data.delta.type === 'input_json_delta') slot.json += data.delta.partial_json || '';
      } else if (event === 'message_delta') {
        summary = data;
      }
    };

    const finish = () => {
      clearTimers();
      if (wantsStream) {
        res.end();
        return;
      }
      const content = [...blocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, slot]) => {
          if (slot.block.type !== 'tool_use') return { type: 'text', text: slot.block.text || '' };
          const parsed = normalizeToolArguments(slot.json);
          return {
            type: 'tool_use',
            id: slot.block.id,
            name: slot.block.name,
            input: parsed.ok ? JSON.parse(parsed.json) : {},
          };
        });
      // 流式上游 + 非流客户端：动态警告（reasoning 等）要补进响应头，
      // 此时头还没发出去。
      applyWarnings();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content,
        stop_reason: summary?.delta?.stop_reason || 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: summary?.usage?.input_tokens || 0, output_tokens: summary?.usage?.output_tokens || 0 },
      }));
    };

    const fail = (message) => {
      clearTimers();
      if (wantsStream) {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
        send('error', { type: 'error', error: { type: 'api_error', message } });
        res.end();
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(anthropicError('api_error', message));
    };

    send('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    /**
     * 上游回完整 JSON（多半是不认 stream 参数的网关）：拆成同序的 block 事件
     * 交给 send，流客户端拿到的仍是一条正常的 Anthropic 流。
     */
    async function relayJsonBody(response) {

      const { text: raw, truncated } = await readBodyLimited(response, MAX_JSON_BODY, armIdle);
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        fail(truncated ? '上游响应超过 16 MB 上限' : '上游返回的不是合法 JSON');
        return;
      }
      clearTimers();
      // HTTP 200 + {"error":...} 是网关的常见形状（额度、鉴权、内容审核）。
      // 不认它，就会变成「200 + 空回答」，问题全被藏起来。
      if (data?.error) {
        fail(scrubSecrets(data.error.message || '上游返回错误', key, upstream));
        return;
      }
      if (!data || !Array.isArray(data.choices) || !data.choices.length) {
        fail('上游返回的 JSON 缺少 choices');
        return;
      }
      const choice = data.choices[0] || {};
      const converted = jsonChoiceBlocks(data);
      if (!converted.ok) {
        fail(converted.error);
        return;
      }
      const whole = converted.blocks;
      whole.forEach((block, slot) => {
        const contentBlock = block.type === 'tool_use'
          ? { type: 'tool_use', id: block.id, name: block.name, input: {} }
          : { type: 'text', text: '' };
        send('content_block_start', { type: 'content_block_start', index: slot, content_block: contentBlock });
        if (block.type === 'tool_use') {
          send('content_block_delta', {
            type: 'content_block_delta',
            index: slot,
            delta: { type: 'input_json_delta', partial_json: block.input },
          });
        } else {
          send('content_block_delta', {
            type: 'content_block_delta',
            index: slot,
            delta: { type: 'text_delta', text: block.text },
          });
        }
        send('content_block_stop', { type: 'content_block_stop', index: slot });
      });
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReasonOf(choice.finish_reason), stop_sequence: null },
        usage: {
          input_tokens: data.usage?.prompt_tokens || 0,
          output_tokens: data.usage?.completion_tokens || 0,
        },
      });
      send('message_stop', { type: 'message_stop' });
      finish();
      return;
    
    }

    if (!/text\/event-stream/i.test(response.headers.get('content-type') || '')) {
      await relayJsonBody(response);
      return;
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let index = 0;
    let textOpen = false;
    let chars = 0;
    let stopReason = 'end_turn';
    // 上游在最后一块里报的真实用量。没报时退回字符数估算——它不是 token，
    // 但比「一律 0」更能让上层看出「这一轮确实产出了东西」。
    let upstreamUsage = null;
    // Anthropic 的 content block 是串行的，OpenAI 的 tool_calls 分片却是
    // 按 index 交错到达，所以先攒齐、最后一次性按顺序发出去。
    const tools = new Map();
    // 单个槽位 1 MB 不够：64 个槽位仍然可以凑到 64 MB。给合计也设一道闸。
    let totalToolArgs = 0;

    const closeText = () => {
      if (!textOpen) return;
      send('content_block_stop', { type: 'content_block_stop', index });
      textOpen = false;
      index += 1;
    };

    try {
      for await (const chunk of response.body) {
        armIdle();
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length > MAX_SSE_LINE) {
            closeText();
            fail('上游数据行过长，已停止转发');
            return;
          }
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let event;
          try { event = JSON.parse(payload); } catch { continue; }
          // 网关在流里报错时给的是 {"error":{...}}，没有 choices。吞掉它的话
          // 客户端只会看到「200 + 空回答」，额度与限流问题全被掩盖成「模型没说话」。
          if (event.error) {
            closeText();
            fail(scrubSecrets(event.error.message || '上游返回错误', key, upstream));
            return;
          }
          if (event.usage && Number.isFinite(Number(event.usage.completion_tokens))) {
            upstreamUsage = {
              input: Number(event.usage.prompt_tokens) || 0,
              output: Number(event.usage.completion_tokens) || 0,
            };
          }
          const choice = event.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta || {};
          // DeepSeek 一类网关会把思维链放在 reasoning_content 里。它不是正文，
          // 不能混进 text_delta（会污染回答），但凭空消失也要留痕。
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            noteWarn('reasoning_dropped');
          }
          // 结构化输出被拒时，OpenAI 用 refusal 字段给理由。丢掉它，用户只看到
          // 一个空回答，会以为模型坏了。
          const piece = typeof delta.content === 'string' && delta.content
            ? delta.content
            : (typeof delta.refusal === 'string' && delta.refusal ? delta.refusal : '');
          if (piece) {
            if (typeof delta.refusal === 'string' && delta.refusal) noteWarn('refusal_as_text');
            if (!textOpen) {
              textOpen = true;
              send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
            }
            chars += piece.length;
            send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const slot = call.index ?? 0;
              if (!tools.has(slot)) {
                if (tools.size >= BRIDGE_LIMITS.maxToolSlots) {
                  closeText();
                  fail('上游一次返回的工具调用过多，已停止转发');
                  return;
                }
                tools.set(slot, { id: '', name: '', args: '' });
              }
              const item = tools.get(slot);
              if (call.id) item.id = String(call.id).slice(0, BRIDGE_LIMITS.maxNameChars);
              if (call.function?.name) {
                item.name = (item.name + call.function.name).slice(0, BRIDGE_LIMITS.maxNameChars);
              }
              // 对象型 arguments 在分片流里没有标准位置，出现就视为坏上游。
              if (call.function?.arguments !== undefined
                && typeof call.function.arguments !== 'string') {
                closeText();
                fail('上游返回的工具参数不是字符串，无法拼接');
                return;
              }
              if (typeof call.function?.arguments === 'string') {
                item.args += call.function.arguments;
                totalToolArgs += call.function.arguments.length;
                // 分片是上游想发多少就发多少；不设上限时，一个坏掉的上游
                // 能靠持续吐参数把进程内存吃光。
                if (totalToolArgs > BRIDGE_LIMITS.maxBodyBytes) {
                  closeText();
                  fail('上游返回的工具参数合计超过 8 MB，已停止转发');
                  return;
                }
                if (item.args.length > BRIDGE_LIMITS.maxToolArguments) {
                  closeText();
                  fail('上游返回的工具参数超过 1 MB 上限，已停止转发');
                  return;
                }
              }
            }
          }
          if (choice.finish_reason) stopReason = stopReasonOf(choice.finish_reason);
        }
        // 一条永远不换行的 data 行会把 buffer 无限撑大。
        if (buffer.length > MAX_SSE_LINE) {
          closeText();
          fail('上游数据行过长，已停止转发');
          return;
        }
      }
    } catch (error) {
      closeText();
      fail(scrubSecrets(`上游流中断：${error?.message || error}`, key, upstream));
      return;
    }

    closeText();
    clearTimers();
    for (const [slot, item] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
      if (!item.name) continue;
      // 分片拼起来的参数必须能解析成对象；否则客户端拿到的是一个会抛
      // JSON.parse 的 tool_use，而且错误现场在流里，几乎无法定位。
      const parsed = normalizeToolArguments(item.args);
      if (!parsed.ok) {
        fail(`上游返回的工具参数不是合法 JSON（${item.name}）`);
        return;
      }
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: item.id || `toolu_${slot}`, name: item.name, input: {} },
      });
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: parsed.json } });
      send('content_block_stop', { type: 'content_block_stop', index });
      index += 1;
    }
    if (tools.size) stopReason = 'tool_use';

    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: upstreamUsage
        ? { input_tokens: upstreamUsage.input, output_tokens: upstreamUsage.output }
        : { output_tokens: chars },
    });
    send('message_stop', { type: 'message_stop' });
    finish();
  };

  /**
   * 反方向：OpenAI Chat Completions → Anthropic Messages。
   *
   * 用于「provider 说 OpenAI、端点只收 Anthropic」的组合。与正向共用同一个
   * 监听与令牌，按路径区分：正向是 /messages，反向是 /chat/completions。
   */
  const handleChatCompletions = async (req, res, harnessId) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(openAIError('请求体过大'));
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(openAIError('请求体过大'));
        return;
      }
      chunks.push(chunk);
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(openAIError('请求体不是合法 JSON'));
      return;
    }

    const review = analyzeRequest(DIRECTION_REVERSE, body);
    if (review.fatal.length) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          message: summarizeIssues(review.fatal),
          type: 'invalid_request_error',
          code: 'unsupported_feature',
          detail: review.fatal.slice(0, 20),
        },
      }));
      return;
    }
    const wantsStream = body.stream === true;
    const warningCodes = new Set(review.warnings.map((item) => item.code));
    const applyWarnings = () => {
      if (warningCodes.size) res.setHeader('x-icolink-warnings', [...warningCodes].join(','));
    };
    const noteWarn = (code) => {
      if (warningCodes.has(code)) return;
      warningCodes.add(code);
      if (wantsStream && res.headersSent) res.write(`: icolink-warning ${code}\n\n`);
    };
    applyWarnings();

    const upstream = String(getUpstream(harnessId) || '');
    if (!upstream) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(openAIError('没有配置上游接口地址'));
      return;
    }

    // OpenAI 客户端用 Authorization: Bearer；Anthropic 上游要 x-api-key。
    // 只做头部换名，密钥不落地。
    const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || String(req.headers['x-api-key'] || '');
    const clientGone = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) clientGone.abort();
    });

    const upstreamAbort = new AbortController();
    let idleTimer = null;
    let maxTimer = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_idle')), UPSTREAM_IDLE_TIMEOUT_MS);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };
    const clearTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      idleTimer = null;
      maxTimer = null;
    };
    armIdle();
    maxTimer = setTimeout(() => upstreamAbort.abort(new Error('upstream_max')), UPSTREAM_MAX_MS);
    if (typeof maxTimer.unref === 'function') maxTimer.unref();

    let forwarded;
    try {
      forwarded = toAnthropicRequest(body, { warn: noteWarn });
    } catch {
      // 预检应当已经挡住所有会让转换抛异常的形状；走到这里说明有缺口。
      // 明确回 400，而不是 500，也不要留下跑着的计时器。
      clearTimers();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(openAIError('请求内容无法安全转换成 Anthropic Messages'));
      return;
    }
    if (!forwarded.messages.length) {
      clearTimers();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(openAIError('请求里没有可转发的消息（messages 为空，或只包含无法转换的内容）'));
      return;
    }

    let response;
    try {
      response = await fetch(messagesUrl(upstream), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { 'x-api-key': key } : {}),
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(forwarded),
        redirect: 'error',
        signal: AbortSignal.any([upstreamAbort.signal, clientGone.signal]),
      });
    } catch (error) {
      clearTimers();
      const message = upstreamAbort.signal.aborted
        ? (String(upstreamAbort.signal.reason?.message || '') === 'upstream_max'
          ? '上游请求超过 2 小时总上限'
          : '上游长时间没有响应（5 分钟无数据）')
        : `上游请求失败：${error?.message || error}`;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(openAIError(clientGone.signal.aborted ? '客户端已断开' : scrubSecrets(message, key, upstream)));
      return;
    }

    if (!response.ok) {
      const { text } = await readBodyLimited(response, MAX_ERROR_BODY, armIdle);
      clearTimers();
      const mapped = mapUpstreamError(DIRECTION_REVERSE, response.status, text);
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.setHeader('retry-after', retryAfter);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      const hint = response.status === 404
        ? '（上游没有这个路径：Anthropic 面是 {接口地址}/messages，检查地址是不是少了 /v1 或 /anthropic）'
        : '';
      res.end(openAIError(scrubSecrets(mapped.message, key, upstream) + hint));
      return;
    }

    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
    }

    const id = `chatcmpl_${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const emit = (delta, finishReason = null, usage = null) => {
      if (!wantsStream) return;
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: body.model || '',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      if (usage) chunk.usage = usage;
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    // OpenAI 的流第一条要先给 role，客户端据此建好消息对象。
    if (wantsStream) emit({ role: 'assistant' });

    // 上游回完整 JSON（不认 stream 的网关）：要么整包回，要么拆成一条流。
    if (!/text\/event-stream/i.test(response.headers.get('content-type') || '')) {
      const { text: raw, truncated } = await readBodyLimited(response, MAX_JSON_BODY, armIdle);
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        clearTimers();
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(openAIError(truncated ? '上游响应超过 16 MB 上限' : '上游返回的不是合法 JSON'));
        return;
      }
      clearTimers();
      if (data?.error || data?.type === 'error') {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(openAIError(scrubSecrets(data.error?.message || data.message || '上游返回错误', key, upstream)));
        return;
      }
      if (!data || typeof data !== 'object' || (data.content !== undefined && !Array.isArray(data.content))) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(openAIError('上游返回的 JSON 形状不对（content 必须是数组）'));
        return;
      }
      const full = toOpenAIResponse(data, body.model, { warn: noteWarn });
      if (!wantsStream) {
        applyWarnings();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(full));
        return;
      }
      const message = full.choices[0].message;
      emit({ content: message.content });
      (message.tool_calls || []).forEach((call, index) => {
        emit({ tool_calls: [{ index, id: call.id, type: 'function', function: call.function }] });
      });
      emit({}, full.choices[0].finish_reason, full.usage);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let blockIndex = 0;
    const toolSlots = new Map();
    // 非流客户端遇到流式上游时要攒回一个完整 message；流客户端只透传。
    const collected = new Map();
    // collected 在流式客户端下是空的，不能拿它判断「有没有收到内容」，
    // 否则一条正常结束但没发 message_stop 的流会被误报成空流。
    let sawContent = false;
    // 单个槽位 1 MB、最多 64 个槽位；合计再设一道闸，避免 64 MB/请求。
    let totalToolArgs = 0;
    let toolIndex = -1;
    let stopReason = 'end_turn';
    let usage = null;

    const collectedMessage = () => {
      const content = [...collected.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, block]) => {
          if (block.type === 'tool_use') {
            let input = {};
            try { input = JSON.parse(block.args || '{}'); } catch { input = {}; }
            return { type: 'tool_use', id: block.id, name: block.name, input };
          }
          return { type: 'text', text: block.text || '' };
        });
      return { content, stop_reason: stopReason, usage: { input_tokens: usage?.prompt_tokens || 0, output_tokens: usage?.completion_tokens || 0 } };
    };

    // 上游可能在参数分片发完前就断开：这时 slot 里是半截 JSON。
    // 按「已收齐」返回，等于把坏参数交给客户端去 JSON.parse 抛错。
    const brokenArguments = () => {
      for (const slot of toolSlots.values()) {
        if (slot.overflow) return true;
        try {
          const parsed = JSON.parse(slot.args || '{}');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
        } catch {
          return true;
        }
      }
      return false;
    };
    const unfinishedTool = () => [...toolSlots.values()].some((slot) => !slot.done);

    try {
      for await (const chunk of response.body) {
        armIdle();
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length > MAX_SSE_LINE) {
            clearTimers();
            const message = '上游数据行过长，已停止转发';
            if (wantsStream) {
              res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
              res.end();
            } else {
              res.writeHead(502, { 'content-type': 'application/json' });
              res.end(openAIError(message));
            }
            return;
          }
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let event;
          try { event = JSON.parse(payload); } catch { continue; }

          if (event.type === 'error' || event.error) {
            clearTimers();
            const streamError = scrubSecrets(event.error?.message || '上游返回错误', key, upstream);
            if (wantsStream) {
              res.write(`data: ${openAIError(streamError)}\n\n`);
              res.end();
            } else {
              res.writeHead(502, { 'content-type': 'application/json' });
              res.end(openAIError(streamError));
            }
            return;
          }
          if (event.type === 'message_start') {
            const used = event.message?.usage || event.usage;
            if (used) {
              const input = Number(used.input_tokens) || 0;
              const output = Number(used.output_tokens) || 0;
              usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
            }
            continue;
          }
          if (event.type === 'content_block_stop') {
            const index = Number(event.index) || 0;
            const slot = toolSlots.get(index);
            const kept = collected.get(index);
            if (!slot) continue;
            // 工具参数在这里才真正成立：前面收的都是分片，拼起来可能根本
            // 不是合法 JSON。直接转给客户端的话，它那边的 JSON.parse 会抛，
            // 而错误现场在流里，很难定位。宁可在这里明确报错。
            const args = slot.args || '{}';
            let parsed = null;
            if (!slot.overflow) {
              try {
                parsed = JSON.parse(args);
              } catch {
                parsed = null;
              }
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              clearTimers();
              const message = slot.overflow
                ? '上游返回的工具参数超过 1 MB 上限，已停止转发'
                : '上游返回的工具参数不是合法的 JSON 对象，已停止转发';
              if (wantsStream) {
                res.write(`data: ${openAIError(message)}\n\n`);
                res.end();
              } else {
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(openAIError(message));
              }
              return;
            }
            // 无参数工具不会发 input_json_delta：补一个 "{}"，否则客户端
            // 拿到 arguments: ""，JSON.parse 直接抛。
            slot.args = args;
            slot.done = true;
            if (kept) kept.args = args;
            emit({ tool_calls: [{ index: slot.index, function: { arguments: args } }] });
            continue;
          }
          if (event.type === 'content_block_start') {
            const block = event.content_block || {};
            blockIndex = Number(event.index) || 0;
            if (block.type === 'tool_use') {
              sawContent = true;
              if (!wantsStream) {
                collected.set(blockIndex, {
                  type: 'tool_use',
                  id: String(block.id || '').slice(0, BRIDGE_LIMITS.maxNameChars),
                  name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
                  args: '',
                });
              }
            } else if (block.type === 'text') {
              sawContent = true;
              if (!wantsStream) collected.set(blockIndex, { type: 'text', text: '' });
            } else {
              // thinking / redacted_thinking / server_tool_use：Anthropic 独有，
              // OpenAI 的 delta 里没有对应形状。正文不受影响，但要让调用方知道。
              noteWarn(block.type === 'thinking' || block.type === 'redacted_thinking'
                ? 'thinking_block_dropped'
                : 'unsupported_block');
              continue;
            }
            if (block.type === 'tool_use') {
              if (toolSlots.size >= BRIDGE_LIMITS.maxToolSlots) {
                clearTimers();
                const message = '上游一次返回的工具调用过多，已停止转发';
                if (wantsStream) {
                  res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
                  res.end();
                } else {
                  res.writeHead(502, { 'content-type': 'application/json' });
                  res.end(openAIError(message));
                }
                return;
              }
              toolIndex += 1;
              const initial = block.input && Object.keys(block.input).length
                ? JSON.stringify(block.input)
                : '';
              const tooLarge = initial.length > BRIDGE_LIMITS.maxToolArguments;
              toolSlots.set(blockIndex, {
                index: toolIndex,
                id: block.id,
                name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars),
                args: tooLarge ? '' : initial,
                overflow: tooLarge,
              });
              // 参数先留空，等 content_block_stop 校验完再一次性给出完整 JSON。
              // 分片先发出去就没法在发现坏 JSON 时收回了。
              emit({
                tool_calls: [{
                  index: toolIndex,
                  id: block.id,
                  type: 'function',
                  function: { name: String(block.name || '').slice(0, BRIDGE_LIMITS.maxNameChars), arguments: '' },
                }],
              });
            }
            continue;
          }
          if (event.type === 'content_block_delta') {
            const index = Number(event.index) || 0;
            const delta = event.delta || {};
            if (delta.type === 'text_delta' && delta.text) {
              const kept = collected.get(index);
              if (kept) {
                kept.text += delta.text;
                if (kept.text.length > MAX_COLLECTED_TEXT) {
                  clearTimers();
                  const message = '上游正文超过 8 MB 上限，已停止转发';
                  if (wantsStream) {
                    res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
                    res.end();
                  } else {
                    res.writeHead(502, { 'content-type': 'application/json' });
                    res.end(openAIError(message));
                  }
                  return;
                }
              }
              emit({ content: delta.text });
            } else if (delta.type === 'input_json_delta' && delta.partial_json) {
              const slot = toolSlots.get(index);
              if (slot && !slot.overflow) {
                slot.args += delta.partial_json;
                totalToolArgs += delta.partial_json.length;
                // 超限后停止累积：继续收只会让内存一直涨，而结论已经定了。
                if (slot.args.length > BRIDGE_LIMITS.maxToolArguments
                  || totalToolArgs > BRIDGE_LIMITS.maxBodyBytes) {
                  slot.overflow = true;
                  slot.args = '';
                }
              }
              const kept = collected.get(index);
              // 非流那份副本也只在不溢出时累积，否则等于绕过了上面的上限。
              if (kept && slot && !slot.overflow) kept.args += delta.partial_json;
            } else if (delta.type === 'thinking_delta' || delta.type === 'signature_delta') {
              noteWarn('thinking_block_dropped');
            }
            continue;
          }
          if (event.type === 'message_delta') {
            if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
            if (event.usage) {
              const input = Number(event.usage.input_tokens) || usage?.prompt_tokens || 0;
              const output = Number(event.usage.output_tokens) || usage?.completion_tokens || 0;
              usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
            }
            continue;
          }
          if (event.type === 'message_stop') {
            clearTimers();
            // 上游可以只发半截参数就 message_stop：不检查就会把空参数
            // 当成一次成功的工具调用交出去。
            if (unfinishedTool() || brokenArguments()) {
              const message = '上游在工具参数收齐前就结束了连接';
              if (wantsStream) {
                res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
                res.end();
              } else {
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(openAIError(message));
              }
              return;
            }
            if (wantsStream) {
              emit({}, finishReasonOf(stopReason), usage);
              res.write('data: [DONE]' + String.fromCharCode(10, 10));
            } else {
              applyWarnings();
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(toOpenAIResponse(collectedMessage(), body.model, { warn: noteWarn })));
            }
            res.end();
            return;
          }
        }
        if (buffer.length > MAX_SSE_LINE) {
          clearTimers();
          const message = '上游数据行过长，已停止转发';
          if (wantsStream) {
            res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
            res.end();
          } else {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(openAIError(message));
          }
          return;
        }
      }
    } catch (error) {
      clearTimers();
      if (wantsStream) {
        res.write(`data: ${openAIError(scrubSecrets(`上游流中断：${error?.message || error}`, key, upstream))}\n\n`);
        res.end();
      } else {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(openAIError(scrubSecrets(`上游流中断：${error?.message || error}`, key, upstream)));
      }
      return;
    }
    // 上游没有发 message_stop 就结束：按已收到的内容收尾，不要留一条半截流。
    clearTimers();
    // 但工具参数没走到 content_block_stop 就是没收齐，无论客户端要不要流，
    // 都不能当成一次正常结束。
    if (unfinishedTool() || brokenArguments()) {
      const message = '上游在工具参数收齐前就结束了连接';
      if (wantsStream) {
        res.write(`data: ${openAIError(message)}${String.fromCharCode(10, 10)}`);
        res.end();
      } else {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(openAIError(message));
      }
      return;
    }
    if (wantsStream && !sawContent) {
      // 一个块都没收到就结束：不能回 role + stop + [DONE]，那看起来像
      // 「模型没说话」，把上游故障藏起来。
      res.write(`data: ${openAIError('上游流意外结束（没有收到内容）')}${String.fromCharCode(10, 10)}`);
      res.end();
    } else if (wantsStream) {
      emit({}, finishReasonOf(stopReason), usage);
      res.write('data: [DONE]' + String.fromCharCode(10, 10));
      res.end();
    } else if (collected.size) {
      // 上游没发 message_stop 就断了，但内容已经收齐：给完整结果，别丢。
      applyWarnings();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(toOpenAIResponse(collectedMessage(), body.model, { warn: noteWarn })));
    } else {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(openAIError('上游流意外结束'));
    }
  };

  const handle = async (req, res) => {
    // 路径里的一次性令牌就是鉴权：没有它连路由都不匹配。
    const pathname = String(req.url || '/').split('?')[0];
    if (!pathname.startsWith(`/${token}/`)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(anthropicError('not_found_error', '没有这个接口'));
      return;
    }
    const rest = pathname.slice(token.length + 2);
    // 只读的协议能力表：告诉调用方「哪些能转、哪些会降级、哪些直接 400」。
    // GET 本来就不能打 /messages，因此不会和 Harness 路由冲突。
    if (req.method === 'GET' && (rest === 'capabilities' || rest === 'capabilities/')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(describeCapabilities(), null, 2));
      return;
    }
    const slash = rest.indexOf('/');
    const harnessId = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? '' : rest.slice(slash + 1);
    if (!HARNESS_ID.test(harnessId)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(anthropicError('not_found_error', '没有这个接口'));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(anthropicError('invalid_request_error', '只接受 POST'));
      return;
    }
    if (tail.endsWith('chat/completions')) {
      await handleChatCompletions(req, res, harnessId);
      return;
    }
    if (tail.endsWith('messages')) {
      await handleMessages(req, res, harnessId);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(anthropicError('not_found_error', '没有这个接口'));
  };

  const start = () => {
    if (starting) return starting;
    starting = (async () => {
      const created = http.createServer((req, res) => {
        handle(req, res).catch(() => {
          const message = '转换层内部错误';
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(anthropicError('api_error', message));
            return;
          }
          // 头已经发出去了：此时再写一段裸 JSON 会破坏 SSE 解析。
          // 流里只允许 data 帧；这一帧同时带 type 与 error 两个字段，
          // 两个方向的客户端都能识别成错误。
          const streaming = String(res.getHeader('content-type') || '').includes('text/event-stream');
          if (streaming) {
            const payload = JSON.stringify({ type: 'error', error: { type: 'api_error', message } });
            try {
              res.write(`event: error\ndata: ${payload}\n\n`);
            } catch {
              /* 连接已经断了 */
            }
          }
          res.end();
        });
      });
      // Node 默认的 requestTimeout 是 5 分钟；长连接与慢速大请求不该被这条
      // 默认值掐断。请求体本身有 MAX_BODY 上限，不需要靠 socket 超时兜底。
      created.requestTimeout = 0;
      created.headersTimeout = 60_000;
      created.timeout = 0;
      await new Promise((resolve, reject) => {
        const onError = (error) => { created.off('listening', onListening); reject(error); };
        const onListening = () => { created.off('error', onError); resolve(); };
        created.once('error', onError);
        created.once('listening', onListening);
        created.listen(0, '127.0.0.1');
      });
      const address = created.address();
      server = created;
      base = `http://127.0.0.1:${address.port}/${token}`;
      // 不 unref 的话，`icolink run` 这种一次性命令会被这个监听拖住不退。
      created.unref();
      return base;
    })();
    // 起来失败时把状态清掉，下次还有机会重试；否则会永久卡在一个失败的 promise 上。
    starting.catch(() => { starting = null; });
    return starting;
  };

  return {
    /** 给某个 Harness 用的端点前缀；没起来时返回空串，调用方据此回落到直连。 */
    baseUrlFor(harnessId) {
      if (!server || !base) return '';
      return `${base}/${harnessId}`;
    },
    get running() {
      return Boolean(server);
    },
    start,
    ready: () => starting || Promise.resolve(''),
    async close() {
      const closing = server;
      server = null;
      base = '';
      starting = null;
      if (!closing) return;
      await new Promise((resolve) => closing.close(resolve));
    },
  };
}
