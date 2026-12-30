/* eslint-disable complexity -- 分类器按护栏/trivial/模型输出/保守回退的固定顺序收口。 */
/**
 * G3.3 复杂度判定：安全护栏 + 规划模型轻量分类。
 *
 * 顺序：fullAccess/材料/附件 → 高影响关键词护栏（一律复杂） → 规划模型输出 JSON
 * {level:'simple'|'complex', reason}；模型不可用、超时或坏输出时保守回退复杂，
 * 只有明显 trivial 的短问答/翻译/算术才允许 simple。
 */
import { HIGH_IMPACT_RE } from './complexity.js';
import { rankHarnesses } from './rules.js';
import { callPlannerModelRaw, choosePlannerHarness, plannerLlmSettings } from './llm.js';
import { parsePlannerJson } from './parse.js';
import { sanitizeHumanText } from './structured.js';

export const COMPLEX_GUARD_REASON = '涉及软件、代码、文件、系统或多步改动，按复杂任务处理';
export const COMPLEX_FALLBACK_REASON = '暂时无法判断任务复杂度，保守按复杂任务处理';

export function isTrivialPrompt(prompt) {
  const text = String(prompt ?? '').trim();
  if (!text || text.length > 80) return false;
  if (HIGH_IMPACT_RE.test(text)) return false;
  if (
    /^(?:1\s*\+\s*1|2\s*\+\s*2|3\s*[+*x×]\s*3|\d+\s*[+\-*/]\s*\d+)\s*(?:=|等于|是多少)?[?？]?$/i.test(text)
  ) {
    return true;
  }
  if (/^(?:只回复|请回复|回复)\s*[A-Za-z0-9\u4e00-\u9fa5]{1,12}[。.!！]?$/.test(text)) return true;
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
    '- 只要涉及软件、代码、文件、系统、优化、改进、设计、计划、规划、调研、研究、分析、评估、重构、修复、安装、删除、部署、开发、配置、界面、测试、文档、项目、多步操作、写入或执行，一律 complex。',
    '- 拿不准时一律选 complex。',
  ].join('\n');
  return system;
}

/**
 * 返回 { level, reason, source, code?, harnessId?, provider?, model? }；不抛技术异常。
 */
export async function classifyPromptComplexity(
  core,
  request = {},
  { prompt = '', fullAccess = false, materials = [], attachments = false } = {},
) {
  const text = String(prompt ?? request.prompt ?? '').trim();
  const base = (level, reason, source, extra = {}) => ({
    level,
    score: level === 'complex' ? 4 : 0,
    signals: [source],
    reason,
    source,
    ...extra,
  });
  if (fullAccess || attachments || (Array.isArray(materials) && materials.length > 0)) {
    const result = base('complex', '本次任务带有完全访问、材料或附件，按复杂任务处理', 'guard', {
      code: 'full_access_or_materials',
    });
    writeClassifyAudit(core, result);
    return result;
  }
  if (HIGH_IMPACT_RE.test(text)) {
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
  const harnessId = choosePlannerHarness(ranked, settings.harnessId);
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
  const timeoutMs = Math.max(3000, Math.min(30_000, Number(classifier.timeoutMs) || 15_000));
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
  });
  const modelExtra = {
    modelSource: response.source || settings.source,
    harnessId: response.harnessId || harnessId || '',
    provider: response.provider || '',
    model: response.model || '',
  };
  if (!response.ok) {
    const result = trivial
      ? base('simple', '明显是单步只读/纯回答任务', 'trivial', { code: response.code || 'error' })
      : base('complex', COMPLEX_FALLBACK_REASON, 'fallback', { code: response.code || 'error' });
    writeClassifyAudit(core, result);
    return result;
  }
  const parsed = parsePlannerJson(response.text);
  const level =
    parsed.ok && typeof parsed.value?.level === 'string' ? parsed.value.level.trim().toLowerCase() : '';
  if (level !== 'simple' && level !== 'complex') {
    const result = trivial
      ? base('simple', '明显是单步只读/纯回答任务', 'trivial', { code: 'invalid_output' })
      : base('complex', COMPLEX_FALLBACK_REASON, 'fallback', { code: 'invalid_output' });
    writeClassifyAudit(core, result);
    return result;
  }
  // 模型若误把高影响请求判成 simple，安全护栏仍然兜底为 complex。
  if (level === 'simple' && HIGH_IMPACT_RE.test(text)) {
    const result = base('complex', COMPLEX_GUARD_REASON, 'guard', { code: 'model_simple_overridden' });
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
