/* eslint-disable complexity -- 分类器按护栏/trivial/模型输出/保守回退的固定顺序收口。 */
/**
 * G3.3 复杂度判定：安全护栏 + 规划模型轻量分类。
 *
 * 顺序：fullAccess/材料/附件 → 高影响关键词护栏（一律复杂） → 规划模型输出 JSON
 * {level:'simple'|'complex', reason}；模型不可用、超时或坏输出时保守回退复杂，
 * 只有明显 trivial 的短问答/翻译/算术才允许 simple。
 */
import { hasStrictComplexGuard } from './complexity.js';
import { rankHarnesses } from './rules.js';
import { callPlannerModelRaw, choosePlannerHarness, plannerLlmSettings } from './llm.js';
import { parsePlannerJson } from './parse.js';
import { sanitizeHumanText } from './structured.js';

export const COMPLEX_GUARD_REASON = '涉及软件、代码、文件、桌面、系统或带副作用的操作，按复杂任务处理';
export const COMPLEX_FALLBACK_REASON = '暂时无法判断任务复杂度，保守按复杂任务处理';

// 请求/祈使标记：即使以问号或「吗/呢」结尾也不当作纯知识问句直跑。
const REQUEST_MARKER_RE = /帮我|替我|给我|请帮|能帮|可以帮|能不能帮|可不可以帮|麻烦|帮(?:忙|一下)|把/;
const PURE_QUESTION_TAIL_RE =
  /(?:[?？]\s*$|(?:吗|呢|么|几|多少|什么|啥|怎么样|怎么|怎样|如何|为什么|为何|哪个?|哪些|哪里|哪儿|谁|何时|几点|是否|是不是|能不能|可不可以|好不好|有没有|对不对)[\s。.!！?？]*$)/;
const PURE_QUESTION_PREFIX_RE =
  /^(?:请问|请)?(?:什么是|什么叫|为什么|为何|如何理解|如何|怎样|怎么|解释|说明|翻译|简述)/;

/** G4.2：自动直跑前的最后一道确定性护栏——命中动作/工具/文件/路径/URL/代码块一律不许直跑；
 *  并且只有「纯文本变换/明确 trivial」或「不含请求标记的短知识问句」两种形态才允许直跑，避免分类模型误判放行新动作。 */
export function isSafeSimplePrompt(prompt) {
  const text = String(prompt ?? '').trim();
  if (!text || text.length > 120) return false;
  if (hasStrictComplexGuard(text)) return false;
  if (/[\r\n]{2,}/.test(text)) return false;
  if (isTrivialPrompt(text)) return true;
  if (REQUEST_MARKER_RE.test(text)) return false;
  return PURE_QUESTION_PREFIX_RE.test(text) || PURE_QUESTION_TAIL_RE.test(text);
}

export function isTrivialPrompt(prompt) {
  const text = String(prompt ?? '').trim();
  if (!text || text.length > 80) return false;
  if (hasStrictComplexGuard(text)) return false;
  if (
    /^(?:1\s*\+\s*1|2\s*\+\s*2|3\s*[+*x×]\s*3|\d+\s*[+\-*/]\s*\d+)\s*(?:=|等于|是多少)?[?？]?$/i.test(text)
  ) {
    return true;
  }
  if (/^(?:只回复|请回复)\s*[A-Za-z0-9\u4e00-\u9fa5]{1,12}[。.!！]?$/.test(text)) return true;
  if (/^(?:请|帮我)?翻译(?:一下|一句|这个|这句)?[^，。；;]{1,40}$/.test(text)) return true;
  if (/^(?:请|帮我)?(?:解释|说明|回答|简述)(?:一下|一句|这个|什么是)?[^，。；;]{1,40}$/.test(text)) {
    return true;
  }
  if (/^(?:请|帮我)?写(?:一句|一段短文|一段短文案|个短句|个短文案|句)[^，。；;]{0,30}$/.test(text)) {
    return true;
  }
  return false;
}

function writeClassifyAudit(core, detail) {
  try {
    core?.audit?.append?.({
      type: 'planner',
      event: 'planner.classified',
      actor: { kind: 'orchestrator' },
      scope: { source: 'planner' },
      outcome: 'ok',
      detail: {
        level: detail.level,
        source: detail.source,
        code: detail.code || '',
        harnessId: detail.harnessId || '',
        provider: detail.provider || '',
        model: detail.model || '',
        durationMs: Number(detail.durationMs) || 0,
        tokens: detail.tokens ?? null,
        timeoutMs: Number(detail.timeoutMs) || 0,
      },
    });
  } catch {
    /* 审计失败不阻断分类 */
  }
}

function classifierPrompt() {
  const system = [
    '你是 iColink 的任务复杂度分类器。只判断用户这一次请求应该「直接回答」还是「拆成多步计划再执行」，不执行任务，不调用工具。',
    '只输出一个 JSON 对象：{"level":"simple"|"complex","reason":"不超过80字的人话理由"}，不要输出代码块或其它文字。',
    '判定规则：',
    '- 只有明确单步、只读或纯回答类、没有任何副作用意图的请求才是 simple，例如一句算术/翻译/解释概念/写一句短文案/只回复某个词。',
    '- 只要涉及软件、代码、文件、桌面、系统、优化、改进、设计、计划、规划、调研、研究、分析、评估、重构、修复、安装、删除、部署、开发、配置、界面、测试、文档、项目、多步操作、写入、执行、发送、消息、邮件、命令、下载、上传、整理、清理、运行、操作、处理，或包含路径、URL、shell 片段、代码块，一律 complex。',
    '- 拿不准时一律选 complex。',
  ].join('\n');
  return system;
}

/**
 * 返回 { level, reason, source, code?, harnessId?, provider?, model?, durationMs? }；不抛技术异常。
 */
export async function classifyPromptComplexity(
  core,
  request = {},
  {
    prompt = '',
    fullAccess = false,
    materials = [],
    attachments = false,
    multiTurn = false,
    history = false,
  } = {},
) {
  const text = String(prompt ?? request.prompt ?? '').trim();
  const base = (level, reason, source, extra = {}) => ({
    level,
    score: level === 'complex' ? 4 : 0,
    signals: [source],
    reason,
    source,
    durationMs: 0,
    ...extra,
  });
  if (fullAccess || attachments || (Array.isArray(materials) && materials.length > 0)) {
    const result = base('complex', '本次任务带有完全访问、材料或附件，按复杂任务处理', 'guard', {
      code: 'full_access_or_materials',
    });
    writeClassifyAudit(core, result);
    return result;
  }
  if (multiTurn || history) {
    const result = base('complex', '这是带上下文的多轮对话，按复杂任务处理', 'guard', {
      code: 'multi_turn',
    });
    writeClassifyAudit(core, result);
    return result;
  }
  if (request?.signal?.aborted) {
    const result = base('complex', '已取消规划', 'cancelled', { code: 'cancelled' });
    writeClassifyAudit(core, result);
    return result;
  }
  if (hasStrictComplexGuard(text)) {
    const result = base('complex', COMPLEX_GUARD_REASON, 'guard', { code: 'high_impact' });
    writeClassifyAudit(core, result);
    return result;
  }
  const trivial = isTrivialPrompt(text);
  const settings = plannerLlmSettings(core, request);
  const planner = request?.settings?.planner || core?.config?.settings?.planner || {};
  const classifier = planner.classifier && typeof planner.classifier === 'object' ? planner.classifier : {};
  if (settings.enabled === 'off' || classifier.enabled === false) {
    const result = trivial
      ? base('simple', '明显是单步只读/纯回答任务', 'trivial')
      : base('complex', COMPLEX_FALLBACK_REASON, 'fallback', { code: 'planner_off' });
    writeClassifyAudit(core, result);
    return result;
  }
  const ctx = {
    roster: Array.isArray(request.roster) ? request.roster : [],
    harnessIds: Array.isArray(request.harnessIds) ? request.harnessIds : [],
    capabilityProfiles: request.capabilityProfiles || {},
    scores: request.scores || null,
    prompt: text,
  };
  const ranked = rankHarnesses(ctx);
  const harnessId = choosePlannerHarness(ranked, settings.harnessId, {
    capabilityProfiles: ctx.capabilityProfiles,
    scores: ctx.scores,
  });
  const system = classifierPrompt();
  const escapedText = String(text)
    .slice(0, 1200)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const user = [
    '<data name="user_request">',
    escapedText,
    '</data>',
    '请只返回 {"level":"simple"|"complex","reason":"..."}。',
  ].join('\n');
  // G4.1：分类是快路径，默认 10 秒上限（最多 12 秒）并限制小 max_tokens，避免拖住整个规划。
  const timeoutMs = Math.max(3000, Math.min(12_000, Number(classifier.timeoutMs) || 10_000));
  const customCall = request.classifierCall || core?.__plannerClassifierCall || null;
  const response = await callPlannerModelRaw({
    core,
    request,
    ctx,
    system,
    user,
    prompt: `${system}\n\n${user}`,
    timeoutMs,
    harnessId,
    customCall,
    purpose: 'classify',
    signal: request?.signal || null,
    maxTokens: 96,
  });
  const modelExtra = {
    modelSource: response.source || settings.source,
    harnessId: response.harnessId || harnessId || '',
    provider: response.provider || '',
    model: response.model || '',
    durationMs: Number(response.durationMs) || 0,
    timeoutMs,
    tokens: response.usage?.tokens ?? null,
  };
  if (request?.signal?.aborted || response.code === 'cancelled') {
    const result = base('complex', '已取消规划', 'cancelled', { code: 'cancelled', ...modelExtra });
    writeClassifyAudit(core, result);
    return result;
  }
  if (!response.ok) {
    const result = trivial
      ? base('simple', '明显是单步只读/纯回答任务', 'trivial', {
          code: response.code || 'error',
          ...modelExtra,
        })
      : base('complex', COMPLEX_FALLBACK_REASON, 'fallback', {
          code: response.code || 'error',
          ...modelExtra,
        });
    writeClassifyAudit(core, result);
    return result;
  }
  const parsed = parsePlannerJson(response.text);
  const level =
    parsed.ok && typeof parsed.value?.level === 'string' ? parsed.value.level.trim().toLowerCase() : '';
  if (level !== 'simple' && level !== 'complex') {
    const result = trivial
      ? base('simple', '明显是单步只读/纯回答任务', 'trivial', { code: 'invalid_output', ...modelExtra })
      : base('complex', COMPLEX_FALLBACK_REASON, 'fallback', { code: 'invalid_output', ...modelExtra });
    writeClassifyAudit(core, result);
    return result;
  }
  // 模型若误把高影响请求判成 simple，安全护栏仍然兜底为 complex。
  if (level === 'simple' && hasStrictComplexGuard(text)) {
    const result = base('complex', COMPLEX_GUARD_REASON, 'guard', {
      code: 'model_simple_overridden',
      ...modelExtra,
    });
    writeClassifyAudit(core, result);
    return result;
  }
  const reason =
    sanitizeHumanText(parsed.value?.reason, 120) ||
    (level === 'simple' ? '单步只读或纯回答任务' : '需要拆成多步计划再执行');
  const result = base(level, reason, 'llm', modelExtra);
  writeClassifyAudit(core, result);
  return result;
}
