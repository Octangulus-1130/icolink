/* 协议模型与请求兼容性检查（P-311）。
 *
 * 这个模块只回答三件事，不碰网络、不碰磁盘：
 *   1. 两个协议各自是什么形状，哪些能力能一一对应（PROTOCOL_MODEL）；
 *   2. 一次请求里有没有「转不过去」或「只能降级」的东西（analyzeRequest）；
 *   3. 上游的错误怎么落成对端协议的错误类型（mapUpstreamError）。
 *
 * 为什么要把「能力表」写成数据而不是散在 if/else 里：
 * 转译层最坏的行为是静默——图片被丢掉、tool_result 的失败标记被抹平、
 * 参数不是 JSON 时悄悄换成 {}。这些都不会抛异常，只会让模型收到一份
 * 少了几块内容的对话，然后给出一个看起来正常、其实基于错误前提的回答。
 * 把能力声明成一张表，检查就能逐条对着表走，测试也能逐条对着表验。
 *
 * 级别定义：
 *   native      —— 两边都有，原样表达
 *   converted   —— 形状不同但有忠实映射（例如 Anthropic image → image_url）
 *   degraded    —— 有损，但内容主体保留（例如去掉 thinking 块、is_error 改前缀）
 *   unsupported —— 没有等价物，必须明确报错（例如 document / input_audio）
 *   ignored     —— 与语义无关的传输提示（cache_control、metadata），直接忽略
 *
 * 「必须报错」的判定标准：丢掉它会让对端**改变行为**（工具以空参数执行、
 * 图片消失导致多模态任务变成纯文本任务）。只少一点元信息的不算。
 */

/* eslint-disable max-lines -- 协议能力表与双向预检集中一处，便于逐项对照能力表 */
import { documentToText } from './bridge/document.js';

export const PROTOCOL_ANTHROPIC = 'anthropic-messages';
export const PROTOCOL_OPENAI = 'openai-chat';
export const DIRECTION_FORWARD = 'anthropic-to-openai';
export const DIRECTION_REVERSE = 'openai-to-anthropic';

export const BRIDGE_LIMITS = Object.freeze({
  maxOutputTokens: 32_768,
  maxBodyBytes: 8 * 1024 * 1024,
  // 工具参数是流式累积的，上游可以一直发；不设上限就是一条内存 DoS 路径。
  maxToolArguments: 1024 * 1024,
  // 单张图片的 base64 长度。请求体本身有 8 MB 上限，但一张图会在
  // chunks → Buffer → 字符串 → JSON 之间被复制好几份，单独收紧更稳。
  maxImageBytes: 4 * 1024 * 1024,
  // json_schema 会被拼进 system prompt；限制大小与序列化失败的情况。
  maxSchemaBytes: 64 * 1024,
  maxToolSlots: 64,
  maxNameChars: 256,
  stopSequences: { [PROTOCOL_ANTHROPIC]: 8, [PROTOCOL_OPENAI]: 4 },
  imageMediaTypes: Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
});

/** 能力表。每一行都会被 README 与 /capabilities 端点原样暴露。 */
export const PROTOCOL_MODEL = Object.freeze({
  schema: 1,
  protocols: {
    [PROTOCOL_ANTHROPIC]: {
      id: PROTOCOL_ANTHROPIC,
      label: 'Anthropic Messages',
      version: '2023-06-01',
      wire: 'JSON / SSE',
      request: {
        roles: ['user', 'assistant'],
        system: '顶层 system 字段（字符串或文本块数组）',
        contentBlocks: [
          'text',
          'image',
          'tool_use',
          'tool_result',
          'thinking',
          'redacted_thinking',
          'document',
          'server_tool_use',
          'web_search_tool_result',
        ],
        required: ['model', 'max_tokens', 'messages'],
      },
      response: {
        contentBlocks: ['text', 'tool_use', 'thinking', 'redacted_thinking'],
        events: [
          'message_start',
          'content_block_start',
          'content_block_delta',
          'content_block_stop',
          'message_delta',
          'message_stop',
          'error',
        ],
      },
    },
    [PROTOCOL_OPENAI]: {
      id: PROTOCOL_OPENAI,
      label: 'OpenAI Chat Completions',
      version: '2024-06-01',
      wire: 'JSON / SSE',
      request: {
        roles: ['system', 'developer', 'user', 'assistant', 'tool'],
        contentParts: ['text', 'input_text', 'image_url', 'input_audio', 'file'],
        required: ['model', 'messages'],
      },
      response: {
        choices: 'choices[].message（text / tool_calls）',
        events: ['role delta', 'content delta', 'tool_calls delta', 'finish_reason', '[DONE]'],
      },
    },
  },
  directions: {
    [DIRECTION_FORWARD]: {
      from: PROTOCOL_ANTHROPIC,
      to: PROTOCOL_OPENAI,
      endpoint: '/v1/messages → {上游}/chat/completions',
      features: [
        { key: 'text', support: 'native', note: '文本与多段文本按到达顺序拼接' },
        { key: 'system', support: 'converted', note: '顶层 system → system 消息（多段用空行连接）' },
        { key: 'image-base64', support: 'converted', note: 'image/base64 → image_url data URI' },
        { key: 'image-url', support: 'converted', note: 'image/url → image_url { url }' },
        {
          key: 'tool-use',
          support: 'converted',
          note: 'tool_use → tool_calls（input 序列化成 JSON 字符串）',
        },
        {
          key: 'tool-result',
          support: 'converted',
          note: 'tool_result → role:tool，紧跟同轮 tool_calls 之前',
        },
        {
          key: 'tool-result-is-error',
          support: 'degraded',
          note: 'is_error 没有对应字段，正文前加 [tool_error] 前缀',
        },
        {
          key: 'tool-result-image',
          support: 'unsupported',
          note: 'OpenAI 的 tool 消息只收文本，图片无法忠实表达 → 400',
        },
        {
          key: 'thinking',
          support: 'degraded',
          note: 'thinking / redacted_thinking 丢弃并给出警告，正文不受影响',
        },
        { key: 'thinking-parameter', support: 'degraded', note: 'thinking.enabled 参数无对应物，丢弃并警告' },
        {
          key: 'document',
          support: 'degraded',
          note: 'Anthropic document 块自动抽取文本（文本/内容块/可提取的 PDF）后转发并告警；无法抽取时才 400',
        },
        {
          key: 'server-tool',
          support: 'unsupported',
          note: 'server_tool_use / web_search 结果是 Anthropic 侧执行记录 → 400',
        },
        { key: 'citations', support: 'degraded', note: '正文保留，引用标注丢弃并警告' },
        { key: 'cache-control', support: 'ignored', note: '缓存提示只影响计费与延迟，不参与语义' },
        { key: 'metadata', support: 'ignored', note: 'user_id 等元数据不转发' },
        { key: 'max-tokens', support: 'converted', note: '必填；超过 32768 时按上限转发并警告' },
        { key: 'stop-sequences', support: 'converted', note: 'OpenAI 只收 4 个，多出的截断并警告' },
        { key: 'tool-choice', support: 'converted', note: 'any→required、tool→指定函数、none→none' },
        {
          key: 'parallel-tool-use',
          support: 'degraded',
          note: 'disable_parallel_tool_use 无法强制，警告后忽略',
        },
        {
          key: 'reasoning-content',
          support: 'degraded',
          note: '上游的 reasoning_content 不进正文，丢弃并警告',
        },
      ],
    },
    [DIRECTION_REVERSE]: {
      from: PROTOCOL_OPENAI,
      to: PROTOCOL_ANTHROPIC,
      endpoint: '/v1/chat/completions → {上游}/v1/messages',
      features: [
        { key: 'text', support: 'native', note: 'content 字符串与 text 分片' },
        { key: 'system', support: 'converted', note: 'system / developer → 顶层 system' },
        { key: 'image-url', support: 'converted', note: 'image_url（data URI 或 http(s)）→ image 块' },
        {
          key: 'tool-calls',
          support: 'converted',
          note: 'tool_calls → tool_use；arguments 必须是 JSON 对象，否则 400',
        },
        {
          key: 'tool-result',
          support: 'converted',
          note: 'role:tool → tool_result，连续多条合并成一条 user 消息',
        },
        {
          key: 'tool-result-image',
          support: 'unsupported',
          note: 'Anthropic 的 tool_result 图片无法从 OpenAI tool 消息表达 → 400',
        },
        { key: 'tool-choice', support: 'converted', note: 'required→any、指定函数→tool、none→none' },
        {
          key: 'max-tokens',
          support: 'converted',
          note: '缺省补 4096 并警告；max_completion_tokens 视同 max_tokens',
        },
        {
          key: 'response-format-json',
          support: 'converted',
          note: 'json_object → 在 system 末尾追加「只输出 JSON」的要求',
        },
        {
          key: 'response-format-schema',
          support: 'degraded',
          note: 'json_schema 只能把结构写成文字提示，警告后降级',
        },
        { key: 'n', support: 'unsupported', note: '只支持 n=1；要多个候选请分多次请求 → 400' },
        { key: 'input-audio', support: 'unsupported', note: 'Anthropic Messages 没有音频输入 → 400' },
        { key: 'file', support: 'unsupported', note: 'OpenAI 的 file 分片没有等价物 → 400' },
        { key: 'logprobs', support: 'ignored', note: 'Anthropic 不返回对数概率，警告后忽略' },
        {
          key: 'parallel-tool-calls',
          support: 'degraded',
          note: 'parallel_tool_calls=false 无法强制，警告后忽略',
        },
      ],
    },
  },
  limits: BRIDGE_LIMITS,
  notes: [
    '警告会写进响应头 x-icolink-warnings（逗号分隔的 code），流式响应还会补 : icolink-warning 注释行。',
    'unsupported 的能力一律在转发前 400，错误体里的 detail 指出具体路径，不会先转发再丢。',
    'token 用量：上游报了就用上游的；没报时，流式转译的 output_tokens 是字符数估算，不是真实 token。',
  ],
});

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function push(list, code, path, message, hint) {
  // 错误正文会进响应、日志和历史；即便只是回显用户给的 type 字符串，
  // 也不能让它无限长。截断后仍然能定位问题。
  const clean = (value, max) => {
    const text = String(value ?? '');
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };
  list.push({
    code,
    path: clean(path, 120),
    message: clean(message, 300),
    ...(hint ? { hint: clean(hint, 300) } : {}),
  });
}

/** 把问题列表压成一句能直接显示、又能定位的话。 */
export function summarizeIssues(issues, limit = 3) {
  const list = Array.isArray(issues) ? issues : [];
  return list
    .slice(0, limit)
    .map((item) => `${item.path || '请求'}：${item.message}${item.hint ? `（${item.hint}）` : ''}`)
    .join('；');
}

/* ── 请求预检：Anthropic → OpenAI ─────────────────────── */

function checkAnthropicImage(block, path, fatal) {
  const source = isObject(block.source) ? block.source : null;
  if (!source) {
    push(fatal, 'unsupported_image_source', `${path}.source`, '图片缺少 source');
    return;
  }
  if (source.type === 'base64') {
    if (!BRIDGE_LIMITS.imageMediaTypes.includes(String(source.media_type || ''))) {
      push(
        fatal,
        'unsupported_image_media',
        `${path}.source.media_type`,
        `不支持的图片类型：${String(source.media_type || '（未声明）')}`,
        `支持 ${BRIDGE_LIMITS.imageMediaTypes.join(' / ')}`,
      );
    }
    if (typeof source.data !== 'string' || !source.data) {
      push(fatal, 'image_data_missing', `${path}.source.data`, '图片 base64 数据为空');
    } else if (source.data.length > BRIDGE_LIMITS.maxImageBytes) {
      push(
        fatal,
        'image_too_large',
        `${path}.source.data`,
        `单张图片超过 ${Math.round(BRIDGE_LIMITS.maxImageBytes / 1024 / 1024)} MB 上限`,
      );
    }
    return;
  }
  if (source.type === 'url') {
    if (!/^https?:\/\//i.test(String(source.url || ''))) {
      push(fatal, 'unsupported_image_source', `${path}.source.url`, '图片 URL 必须是 http(s)');
    }
    return;
  }
  push(
    fatal,
    'unsupported_image_source',
    `${path}.source.type`,
    `不支持的图片来源：${String(source.type)}`,
    '只支持 base64 与 url',
  );
}

function checkAnthropicToolResult(block, path, fatal, warnings) {
  if (typeof block.tool_use_id !== 'string' || !block.tool_use_id) {
    push(fatal, 'tool_result_missing_id', `${path}.tool_use_id`, 'tool_result 必须带 tool_use_id');
  }
  const content = block.content;
  if (typeof content === 'string') {
    // 正常形状
  } else if (Array.isArray(content)) {
    content.forEach((part, index) => {
      const at = `${path}.content[${index}]`;
      if (!isObject(part)) {
        push(fatal, 'tool_result_content_invalid', at, 'tool_result 的内容块必须是对象');
      } else if (part.type === 'image') {
        // OpenAI 的 role:tool 消息只能装文本。硬塞 image_url 会被上游拒或静默丢，
        // 那样模型会以为工具没返回图片，继续按「没有截图」推理。
        push(
          fatal,
          'unsupported_tool_result_image',
          at,
          '工具结果的图片无法转给 OpenAI（tool 消息只收文本）',
          '把图片另存为附件后作为 user 图片消息发送，或先让工具返回文字描述',
        );
      } else if (part.type !== 'text' || typeof part.text !== 'string') {
        push(fatal, 'tool_result_content_invalid', at, `不支持的 tool_result 内容块：${String(part?.type)}`);
      }
    });
  } else if (content !== undefined && content !== null) {
    push(
      fatal,
      'tool_result_content_invalid',
      `${path}.content`,
      'tool_result 的 content 必须是字符串或内容块数组',
    );
  }
  if (block.is_error === true) {
    push(
      warnings,
      'tool_result_error_flag_dropped',
      `${path}.is_error`,
      'is_error 没有对应字段，改为在正文前加 [tool_error]',
    );
  }
}

// eslint-disable-next-line complexity -- 请求块类型逐项预检的线性分支
function analyzeAnthropic(body) {
  const fatal = [];
  const warnings = [];
  // JSON.parse('null') 是合法输入；不先挡住，后面的 body.system 会抛 TypeError，
  // 请求就变成 500 而不是 400。
  if (!isObject(body)) {
    push(fatal, 'body_invalid', '请求', '请求体必须是一个 JSON 对象');
    return { fatal, warnings };
  }

  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (!messages || !messages.length) {
    push(fatal, 'messages_required', 'messages', '请求必须包含至少一条 messages');
  } else {
    messages.forEach((message, mi) => {
      const at = `messages[${mi}]`;
      if (!isObject(message)) {
        push(fatal, 'message_invalid', at, '消息必须是对象');
        return;
      }
      if (message.role !== 'user' && message.role !== 'assistant') {
        push(
          fatal,
          'unsupported_role',
          `${at}.role`,
          `不支持的 role：${String(message.role)}`,
          'system 请放在顶层 system 字段',
        );
        return;
      }
      const content = message.content;
      if (typeof content === 'string') return;
      if (!Array.isArray(content)) {
        push(fatal, 'content_invalid', `${at}.content`, 'content 必须是字符串或内容块数组');
        return;
      }
      content.forEach((block, bi) => {
        const path = `${at}.content[${bi}]`;
        if (!isObject(block)) {
          push(fatal, 'content_invalid', path, '内容块必须是对象');
          return;
        }
        switch (block.type) {
          case 'text':
            if (typeof block.text !== 'string') {
              push(fatal, 'content_invalid', `${path}.text`, 'text 必须是字符串');
            }
            if (Array.isArray(block.citations) && block.citations.length) {
              push(warnings, 'citations_dropped', `${path}.citations`, '引用标注不会转发，正文保留');
            }
            break;
          case 'image':
            checkAnthropicImage(block, path, fatal);
            break;
          case 'tool_use':
            if (typeof block.id !== 'string' || !block.id) {
              push(fatal, 'tool_use_missing_id', `${path}.id`, 'tool_use 必须带 id');
            }
            if (typeof block.name !== 'string' || !block.name) {
              push(fatal, 'tool_use_missing_name', `${path}.name`, 'tool_use 必须带 name');
            }
            if (block.input !== undefined && !isObject(block.input)) {
              push(fatal, 'tool_use_input_invalid', `${path}.input`, 'tool_use 的 input 必须是对象');
            }
            break;
          case 'tool_result':
            checkAnthropicToolResult(block, path, fatal, warnings);
            break;
          case 'thinking':
          case 'redacted_thinking':
            push(warnings, 'thinking_block_dropped', path, '思考块不会转发给 OpenAI 上游，正文不受影响');
            break;
          case 'document': {
            const converted = documentToText(block);
            if (converted.ok) {
              push(
                warnings,
                'document_degraded_to_text',
                path,
                `文档块已自动抽取${converted.kind === 'extracted' ? ' PDF ' : ''}文本后转发${converted.truncated ? '（超长已截断）' : ''}`,
                '版式/图片等非文本信息不会保留',
              );
            } else {
              push(
                fatal,
                'unsupported_document',
                path,
                `文档块无法降级为文本：${converted.reason}`,
                '先把 PDF/文本抽成 text 块，或把页面转成图片块',
              );
            }
            break;
          }
          case 'server_tool_use':
          case 'web_search_tool_result':
            push(
              fatal,
              'unsupported_server_tool',
              path,
              `Anthropic 侧的工具执行记录（${String(block.type)}）没有 OpenAI 等价物`,
            );
            break;
          default:
            push(fatal, 'unsupported_block', path, `不支持的 content block：${String(block.type)}`);
        }
      });
    });
  }

  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system === 'string') {
      // 正常
    } else if (Array.isArray(body.system)) {
      body.system.forEach((block, index) => {
        if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string') {
          push(fatal, 'system_block_invalid', `system[${index}]`, 'system 只支持文本块');
        }
      });
    } else {
      push(fatal, 'system_block_invalid', 'system', 'system 必须是字符串或文本块数组');
    }
  }

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) {
      push(fatal, 'tools_invalid', 'tools', 'tools 必须是数组');
    } else {
      body.tools.forEach((tool, index) => {
        if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name) {
          push(fatal, 'tool_without_name', `tools[${index}]`, '工具必须有 name');
        } else if (tool.input_schema !== undefined && !isObject(tool.input_schema)) {
          push(fatal, 'tool_schema_invalid', `tools[${index}].input_schema`, 'input_schema 必须是对象');
        }
      });
    }
  }

  const pick = body.tool_choice;
  if (pick !== undefined && pick !== null) {
    if (!isObject(pick)) {
      push(fatal, 'tool_choice_invalid', 'tool_choice', 'tool_choice 必须是对象');
    } else if (!['auto', 'any', 'tool', 'none'].includes(pick.type)) {
      push(fatal, 'tool_choice_invalid', 'tool_choice.type', `不支持的 tool_choice：${String(pick.type)}`);
    } else if (pick.type === 'tool' && (typeof pick.name !== 'string' || !pick.name)) {
      push(fatal, 'tool_choice_invalid', 'tool_choice.name', 'tool_choice.type=tool 时必须给 name');
    } else if (pick.disable_parallel_tool_use === true) {
      push(
        warnings,
        'parallel_tool_calls_not_enforced',
        'tool_choice.disable_parallel_tool_use',
        'OpenAI 上游无法强制禁用并行工具，已忽略',
      );
    }
  }

  if (isObject(body.thinking) && body.thinking.type === 'enabled') {
    push(warnings, 'thinking_parameter_ignored', 'thinking', 'thinking 参数没有 OpenAI 等价物，已忽略');
  }

  const max = Number(body.max_tokens);
  if (body.max_tokens === undefined || body.max_tokens === null) {
    push(fatal, 'max_tokens_required', 'max_tokens', 'Anthropic Messages 要求 max_tokens 必填', '例如 4096');
  } else if (!Number.isFinite(max) || max <= 0) {
    push(fatal, 'max_tokens_invalid', 'max_tokens', 'max_tokens 必须是正数');
  } else if (max > BRIDGE_LIMITS.maxOutputTokens) {
    push(
      warnings,
      'max_tokens_clamped',
      'max_tokens',
      `max_tokens 超过转换层上限 ${BRIDGE_LIMITS.maxOutputTokens}，将按上限转发`,
    );
  }

  if (body.stop_sequences !== undefined && body.stop_sequences !== null) {
    if (
      !Array.isArray(body.stop_sequences) ||
      body.stop_sequences.some((item) => typeof item !== 'string' || !item)
    ) {
      push(fatal, 'stop_sequences_invalid', 'stop_sequences', 'stop_sequences 必须是非空字符串数组');
    } else if (body.stop_sequences.length > BRIDGE_LIMITS.stopSequences[PROTOCOL_OPENAI]) {
      push(
        warnings,
        'stop_sequences_clamped',
        'stop_sequences',
        `OpenAI 最多接受 ${BRIDGE_LIMITS.stopSequences[PROTOCOL_OPENAI]} 个停用词，多出的会被丢掉`,
      );
    }
  }

  for (const [key, min, maxValue, code] of [
    ['temperature', 0, 1, 'temperature_clamped'],
    ['top_p', 0, 1, 'top_p_clamped'],
  ]) {
    if (body[key] === undefined || body[key] === null) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value)) {
      push(fatal, `${key}_invalid`, key, `${key} 必须是数字`);
    } else if (value < min || value > maxValue) {
      push(warnings, code, key, `${key}=${value} 超出 [${min}, ${maxValue}]，将被夹到边界`);
    }
  }

  return { fatal, warnings };
}

/* ── 请求预检：OpenAI → Anthropic ─────────────────────── */

function checkOpenAIContentPart(part, path, fatal) {
  if (typeof part === 'string') {
    if (!part) push(fatal, 'unsupported_content_part', path, '空字符串分片没有内容');
    return;
  }
  if (!isObject(part)) {
    push(fatal, 'unsupported_content_part', path, '内容分片必须是对象');
    return;
  }
  switch (part.type) {
    case 'text':
    case 'input_text':
      if (typeof part.text !== 'string')
        push(fatal, 'unsupported_content_part', `${path}.text`, 'text 分片缺少 text');
      break;
    case 'image_url': {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url !== 'string' || !url) {
        push(fatal, 'unsupported_content_part', `${path}.image_url`, 'image_url 缺少 url');
      } else if (/^https?:\/\//i.test(url)) {
        // 正常
      } else if (url.startsWith('data:')) {
        const comma = url.indexOf(',');
        const meta = comma < 0 ? '' : url.slice(5, comma);
        const media = meta.split(';')[0].toLowerCase();
        if (!BRIDGE_LIMITS.imageMediaTypes.includes(media)) {
          push(
            fatal,
            'unsupported_image_media',
            `${path}.image_url.url`,
            `不支持的 data URI 类型：${media || '（未声明）'}`,
            `支持 ${BRIDGE_LIMITS.imageMediaTypes.join(' / ')}`,
          );
        } else if (!/;base64/i.test(meta)) {
          // 非 base64 的 data URI 转不成 Anthropic 的 image.source。
          push(
            fatal,
            'unsupported_image_source',
            `${path}.image_url.url`,
            'data URI 必须是 base64 编码',
            '用 data:image/png;base64,… 的形式',
          );
        } else if (comma >= 0 && url.length - comma > BRIDGE_LIMITS.maxImageBytes) {
          push(
            fatal,
            'image_too_large',
            `${path}.image_url.url`,
            `单张图片超过 ${Math.round(BRIDGE_LIMITS.maxImageBytes / 1024 / 1024)} MB 上限`,
          );
        }
      } else {
        push(fatal, 'unsupported_image_source', `${path}.image_url.url`, '图片必须是 http(s) 或 data URI');
      }
      break;
    }
    case 'input_audio':
      push(fatal, 'unsupported_input_audio', path, 'Anthropic Messages 没有音频输入');
      break;
    case 'file':
      push(fatal, 'unsupported_file_part', path, 'OpenAI 的 file 分片没有 Anthropic 等价物');
      break;
    default:
      push(fatal, 'unsupported_content_part', path, `不支持的内容分片：${String(part.type)}`);
  }
}

function checkToolArguments(call, path, fatal) {
  const args = call?.function?.arguments;
  if (args === undefined || args === null || args === '') return;
  if (isObject(args)) return;
  if (typeof args !== 'string') {
    push(
      fatal,
      'tool_arguments_invalid',
      `${path}.function.arguments`,
      'function.arguments 必须是 JSON 字符串',
    );
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    // 不能退回 {}：那会让工具以「没有参数」执行，比报错危险得多。
    push(
      fatal,
      'tool_arguments_invalid',
      `${path}.function.arguments`,
      '工具参数不是合法 JSON，无法安全转换',
      '检查客户端是否正确序列化了 arguments',
    );
    return;
  }
  if (!isObject(parsed)) {
    push(
      fatal,
      'tool_arguments_not_object',
      `${path}.function.arguments`,
      '工具参数必须是 JSON 对象',
      `收到的是 ${Array.isArray(parsed) ? 'array' : typeof parsed}`,
    );
  }
}

// eslint-disable-next-line complexity, max-lines-per-function -- 反向请求预检的线性分支
function analyzeOpenAI(body) {
  const fatal = [];
  const warnings = [];
  if (!isObject(body)) {
    push(fatal, 'body_invalid', '请求', '请求体必须是一个 JSON 对象');
    return { fatal, warnings };
  }

  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (!messages || !messages.length) {
    push(fatal, 'messages_required', 'messages', '请求必须包含至少一条 messages');
  } else {
    messages.forEach((message, mi) => {
      const at = `messages[${mi}]`;
      if (!isObject(message)) {
        push(fatal, 'message_invalid', at, '消息必须是对象');
        return;
      }
      const role = message.role;
      if (!['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(role)) {
        push(fatal, 'unsupported_role', `${at}.role`, `不支持的 role：${String(role)}`);
        return;
      }
      if (role === 'tool' || role === 'function') {
        if (typeof message.tool_call_id !== 'string' || !message.tool_call_id) {
          push(fatal, 'tool_result_missing_id', `${at}.tool_call_id`, 'tool 消息必须带 tool_call_id');
        }
        if (Array.isArray(message.content)) {
          message.content.forEach((part, index) => {
            const partPath = `${at}.content[${index}]`;
            if (isObject(part) && part.type === 'image_url') {
              push(
                fatal,
                'unsupported_tool_result_image',
                partPath,
                '工具结果的图片无法转成 Anthropic 的 tool_result',
              );
            } else {
              checkOpenAIContentPart(part, partPath, fatal);
            }
          });
        } else if (
          typeof message.content !== 'string' &&
          message.content !== null &&
          message.content !== undefined
        ) {
          push(fatal, 'content_invalid', `${at}.content`, 'tool 消息的 content 必须是字符串或文本分片数组');
        }
      } else if (Array.isArray(message.content)) {
        message.content.forEach((part, index) =>
          checkOpenAIContentPart(part, `${at}.content[${index}]`, fatal),
        );
      } else if (
        typeof message.content !== 'string' &&
        message.content !== null &&
        message.content !== undefined
      ) {
        push(fatal, 'content_invalid', `${at}.content`, 'content 必须是字符串或分片数组');
      }

      if (message.tool_calls !== undefined && message.tool_calls !== null) {
        if (!Array.isArray(message.tool_calls)) {
          // 字符串会被 for...of 逐字符迭代，凭空造出一串空名工具调用。
          push(fatal, 'tool_call_invalid', `${at}.tool_calls`, 'tool_calls 必须是数组');
        } else {
          message.tool_calls.forEach((call, index) => {
            const callPath = `${at}.tool_calls[${index}]`;
            if (!isObject(call) || !isObject(call.function)) {
              push(fatal, 'tool_call_invalid', callPath, 'tool_calls 项必须是带 function 的对象');
              return;
            }
            if (typeof call.id !== 'string' || !call.id) {
              // Anthropic 的 tool_use 必须带 id，缺了上游会 400；在这里说清楚。
              push(fatal, 'tool_call_invalid', `${callPath}.id`, 'tool_calls 缺少 id');
            }
            if (typeof call.function.name !== 'string' || !call.function.name) {
              push(fatal, 'tool_call_invalid', `${callPath}.function.name`, 'tool_calls 缺少函数名');
            } else if (call.function.name.length > BRIDGE_LIMITS.maxNameChars) {
              push(fatal, 'tool_call_invalid', `${callPath}.function.name`, '函数名过长');
            }
            checkToolArguments(call, callPath, fatal);
          });
        }
      }
    });
  }

  const count = Number(body.n);
  if (Number.isFinite(count) && count > 1) {
    push(fatal, 'n_unsupported', 'n', '转换层只支持 n=1', '要多个候选请分多次请求');
  }

  if (body.response_format !== undefined && body.response_format !== null) {
    const kind = body.response_format?.type;
    if (kind === 'json_schema') {
      const schema = body.response_format?.json_schema?.schema;
      let serialized = '';
      let tooDeep = false;
      try {
        // 不美化：带缩进的序列化会随嵌套深度近似平方增长（几千层就能放大到 MB）。
        serialized = JSON.stringify(schema ?? {});
      } catch {
        tooDeep = true;
      }
      if (tooDeep || typeof serialized !== 'string') {
        push(
          fatal,
          'response_format_invalid',
          'response_format.json_schema.schema',
          'schema 无法序列化（嵌套过深或含循环引用）',
        );
      } else if (serialized.length > BRIDGE_LIMITS.maxSchemaBytes) {
        push(
          fatal,
          'response_format_too_large',
          'response_format.json_schema.schema',
          `schema 超过 ${Math.round(BRIDGE_LIMITS.maxSchemaBytes / 1024)} KB，无法拼进 system 提示`,
        );
      } else {
        push(
          warnings,
          'response_format_degraded',
          'response_format',
          'json_schema 只能写成文字提示，结构约束不保证',
        );
      }
    } else if (kind !== 'json_object' && kind !== 'text') {
      push(
        fatal,
        'response_format_invalid',
        'response_format.type',
        `不支持的 response_format：${String(kind)}`,
      );
    }
  }

  const rawMax = body.max_tokens ?? body.max_completion_tokens;
  if (rawMax === undefined || rawMax === null) {
    push(warnings, 'max_tokens_defaulted', 'max_tokens', 'Anthropic 要求 max_tokens，未提供时按 4096 转发');
  } else {
    const max = Number(rawMax);
    if (!Number.isFinite(max) || max <= 0) {
      push(
        fatal,
        'max_tokens_invalid',
        body.max_tokens !== undefined ? 'max_tokens' : 'max_completion_tokens',
        'max_tokens 必须是正数',
      );
    } else if (max > BRIDGE_LIMITS.maxOutputTokens) {
      push(
        warnings,
        'max_tokens_clamped',
        'max_tokens',
        `max_tokens 超过转换层上限 ${BRIDGE_LIMITS.maxOutputTokens}，将按上限转发`,
      );
    }
  }

  if (body.stop !== undefined && body.stop !== null) {
    if (!Array.isArray(body.stop) || body.stop.some((item) => typeof item !== 'string' || !item)) {
      push(fatal, 'stop_sequences_invalid', 'stop', 'stop 必须是非空字符串数组');
    }
  }

  if (body.temperature !== undefined && body.temperature !== null) {
    const value = Number(body.temperature);
    if (!Number.isFinite(value)) {
      push(fatal, 'temperature_invalid', 'temperature', 'temperature 必须是数字');
    } else if (value < 0 || value > 1) {
      push(warnings, 'temperature_clamped', 'temperature', 'Anthropic 的 temperature 上限是 1，将夹到边界');
    }
  }
  if (body.top_p !== undefined && body.top_p !== null) {
    const value = Number(body.top_p);
    if (!Number.isFinite(value)) {
      push(fatal, 'top_p_invalid', 'top_p', 'top_p 必须是数字');
    } else if (value < 0 || value > 1) {
      push(warnings, 'top_p_clamped', 'top_p', 'top_p 必须在 [0,1]，将夹到边界');
    }
  }

  if (body.parallel_tool_calls === false) {
    push(
      warnings,
      'parallel_tool_calls_not_enforced',
      'parallel_tool_calls',
      'Anthropic 无法强制单工具调用，已忽略',
    );
  }
  if (body.logprobs === true || Number(body.top_logprobs) > 0) {
    push(warnings, 'logprobs_ignored', 'logprobs', 'Anthropic 不返回对数概率');
  }

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) {
      push(fatal, 'tools_invalid', 'tools', 'tools 必须是数组');
    } else {
      body.tools.forEach((tool, index) => {
        if (
          !isObject(tool) ||
          !isObject(tool.function) ||
          typeof tool.function.name !== 'string' ||
          !tool.function.name
        ) {
          push(fatal, 'tool_without_name', `tools[${index}]`, '工具必须有 function.name');
        }
      });
    }
  }

  const pick = body.tool_choice;
  if (pick !== undefined && pick !== null) {
    const allowed = ['auto', 'none', 'required'];
    if (typeof pick === 'string') {
      if (!allowed.includes(pick))
        push(fatal, 'tool_choice_invalid', 'tool_choice', `不支持的 tool_choice：${pick}`);
    } else if (isObject(pick)) {
      if (pick.type !== 'function' || typeof pick.function?.name !== 'string' || !pick.function.name) {
        push(fatal, 'tool_choice_invalid', 'tool_choice', 'tool_choice 只支持 function 类型并指定函数名');
      }
    } else {
      push(fatal, 'tool_choice_invalid', 'tool_choice', 'tool_choice 形状不对');
    }
  }

  return { fatal, warnings };
}

/**
 * 预检一次请求。
 *
 * 只看「会不会丢语义」，不检查鉴权、限额、网络——那些是调用方与上游的事。
 */
export function analyzeRequest(direction, body) {
  if (direction === DIRECTION_FORWARD) return analyzeAnthropic(body);
  if (direction === DIRECTION_REVERSE) return analyzeOpenAI(body);
  throw new Error(`未知的转换方向：${direction}`);
}

/* ── 上游错误 → 对端协议的错误类型 ─────────────────────── */

const ANTHROPIC_ERROR_BY_STATUS = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
  500: 'api_error',
  529: 'overloaded_error',
};

const OPENAI_ERROR_BY_STATUS = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'invalid_request_error',
  413: 'invalid_request_error',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
  500: 'server_error',
  529: 'server_error',
};

/**
 * 把上游的错误正文落成调用方协议的错误。
 *
 * 三件事必须保留：对端的错误类型（CLI 据此决定重试还是提示用户）、
 * 上游的原话（否则「为什么 400」永远查不出来）、HTTP 状态码。
 * 上游给的是 JSON 就取 message，是 HTML/纯文本就截断原文。
 */
export function mapUpstreamError(direction, status, rawText = '') {
  const text = String(rawText || '').slice(0, 800);
  let message = '';
  let upstreamType = '';
  if (text) {
    try {
      const data = JSON.parse(text);
      if (typeof data?.error === 'string') {
        message = data.error;
      } else if (isObject(data?.error)) {
        message = String(data.error.message || '');
        upstreamType = String(data.error.type || '');
      } else if (typeof data?.message === 'string') {
        message = data.message;
      }
    } catch {
      message = text;
    }
  }
  const table = direction === DIRECTION_REVERSE ? OPENAI_ERROR_BY_STATUS : ANTHROPIC_ERROR_BY_STATUS;
  return {
    status,
    type: table[status] || 'api_error',
    message: message || `上游返回 ${status}`,
    upstreamType,
  };
}

/** 给 `GET /{token}/capabilities` 与测试用的只读快照。 */
export function describeCapabilities() {
  return {
    schema: PROTOCOL_MODEL.schema,
    limits: PROTOCOL_MODEL.limits,
    protocols: PROTOCOL_MODEL.protocols,
    directions: PROTOCOL_MODEL.directions,
    notes: PROTOCOL_MODEL.notes,
  };
}
