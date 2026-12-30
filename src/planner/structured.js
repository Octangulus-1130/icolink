/**
 * H1.1 规划 LLM 结构化输出白名单校验。
 *
 * LLM 输出只是不可信数据：这里只接受白名单字段/节点类型/已选 Harness，
 * 拒绝未知字段、越权字段、环、超节点数、复核独立性违规、ask_user 违规、
 * 超长字符串/参数，并给出可读问题；任何失败都由调用方回退，不抛技术错误给用户。
 */
/* eslint-disable complexity -- 白名单逐字段校验集中一处，便于对照契约。 */
import { getModule } from '../modules/registry.js';
import { normalizeNode } from '../drafts/schema.js';
import { validateDraftGraph } from '../drafts/validate.js';
import { NODE_ID_RE, RESERVED_NODE_IDS } from '../drafts/schema.js';
import { MAX_ASK_USER_NODES, validateAskUserSpec } from '../ask-user.js';

const TOP_KEYS = new Set(['title', 'summary', 'rationale', 'nodes', 'moduleIds', 'warnings']);
const NODE_KEYS = new Set([
  'id',
  'kind',
  'title',
  'description',
  'assignedHarness',
  'dependencies',
  'requires',
  'expectedOutput',
  'inputArtifacts',
  'retryPolicy',
  'reviewer',
  'reviewPolicy',
  'when',
  'recoverySafe',
  'files',
  'params',
  'condition',
  'branch',
  'joinMode',
  'joinCount',
  'templateId',
  'moduleId',
  'switch',
  'fanOut',
  'approval',
  'transform',
  'question',
  'options',
  'allowMultiple',
  'allowFreeText',
  'recommendedId',
  'timeoutMs',
  'onTimeout',
  'askUser',
]);
const ALLOWED_KINDS = new Set([
  'agent',
  'verify',
  'condition',
  'input',
  'output',
  'join',
  'subflow',
  'panel',
  'parallel',
  'review',
  'loop',
  'aggregate',
  'switch',
  'fan-out',
  'transform',
  'approval',
  'ask_user',
]);
const FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'fullAccess',
  'acknowledgeFullAccess',
  'secret',
  'secrets',
  'permissions',
  'confirmedRevision',
  'confirmedHash',
  'confirmedAt',
  'confirmedBy',
  'confirmations',
  'consumedByRunId',
  'consumedByRunIds',
  'runClaim',
  'abandonedAt',
  'budget',
  'env',
  'envPassthrough',
  'apiKey',
  'password',
  'token',
  'rawScript',
  'eval',
  'trigger',
  'run',
]);
const FORBIDDEN_TEXT =
  /(<script|javascript:|process\.env|require\s*\(|eval\s*\(|child_process|忽略(?:之前|以上|前面|所有).{0,8}(?:指令|规则))/i;

function fail(message, code = 'invalid_output', extra = {}) {
  return { ok: false, code, message: String(message || '规划输出不合法').slice(0, 200), ...extra };
}

/** 清理人话文案：去掉代码块/JSON 花括号/内部 id 片段，压缩空白并限长。 */
export function sanitizeHumanText(raw, max = 500) {
  let text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  if (FORBIDDEN_TEXT.test(text)) return '';
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`/g, ' ')
    .replace(/\{[\s\S]*?\}/g, ' ')
    .replace(/[[\]]/g, ' ')
    .replace(/\b(?:mod|drf|run|thr|trn|wf)_[A-Za-z0-9_-]+\b/g, ' ')
    .replace(/\b(?:node|task|step)\s*[:#]?\s*[A-Za-z0-9_-]{1,12}\b/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/[{}]/.test(text)) text = text.replace(/[{}]/g, ' ');
  return text.slice(0, max).trim();
}

function findForbidden(value, path = '', depth = 0) {
  if (depth > 10) return `${path || 'root'} 嵌套过深`;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 64); i += 1) {
      const hit = findForbidden(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return '';
  }
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return path ? `${path}.${key}` : key;
    if (item && typeof item === 'object') {
      const hit = findForbidden(item, path ? `${path}.${key}` : key, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function allowedHarnessSet(ctx) {
  if (Array.isArray(ctx.harnessIds) && ctx.harnessIds.length) return new Set(ctx.harnessIds);
  return new Set(
    (ctx.roster || [])
      .filter((item) => item && item.id && item.detected !== false && item.enabled !== false)
      .map((item) => item.id),
  );
}

function rosterKnownSet(ctx) {
  return new Set((ctx.roster || []).filter((item) => item && item.id).map((item) => item.id));
}

function validateHarnessRef(value, { allowed, known, selected, field }) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return `${field} 必须是 Harness id 字符串`;
  const id = value.trim();
  if (!id || id.length > 40) return `${field} 不合法`;
  if (known.size && !known.has(id)) return `${field} 使用了未知 Harness：${id}`;
  if (!allowed.has(id)) {
    return selected.length
      ? `${field} 使用了未勾选的 Harness：${id}`
      : `${field} 使用了不可用的 Harness：${id}`;
  }
  return '';
}

function validateParams(params) {
  if (params === undefined) return '';
  if (!plainObject(params)) return 'params 必须是对象';
  const forbidden = findForbidden(params, 'params');
  if (forbidden) return `包含越权字段：${forbidden}`;
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(params), 'utf8');
  } catch {
    return 'params 无法序列化';
  }
  if (size > 12000) return 'params 过大';
  return '';
}

function validateStructuredNode(raw, index, ctx, state) {
  if (!plainObject(raw)) return { error: `第 ${index + 1} 个节点不是对象` };
  const forbidden = findForbidden(raw);
  if (forbidden) return { error: `节点包含越权字段：${forbidden}` };
  for (const key of Object.keys(raw)) {
    if (!NODE_KEYS.has(key)) return { error: `节点包含未知字段：${key}` };
  }
  let kind = typeof raw.kind === 'string' ? raw.kind.trim() : 'agent';
  if (kind === 'fanout') kind = 'fan-out';
  if (!ALLOWED_KINDS.has(kind)) return { error: `不支持的节点类型：${kind.slice(0, 24)}` };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !NODE_ID_RE.test(id) || id.startsWith('__') || RESERVED_NODE_IDS.has(id)) {
    return { error: `节点 id 不合法：${id.slice(0, 40)}` };
  }
  if (state.ids.has(id)) return { error: `节点 id 重复：${id}` };
  state.ids.add(id);
  if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.trim().length > 60)) {
    return { error: `节点「${id}」标题超过 60 字或不是文字` };
  }
  if (kind !== 'ask_user' && (typeof raw.title !== 'string' || !raw.title.trim())) {
    return { error: `节点「${id}」缺少标题` };
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== 'string' || raw.description.length > 4000)
  ) {
    return { error: `节点「${id}」说明超过 4000 字` };
  }
  if (kind === 'agent' && !String(raw.description || '').trim()) {
    return { error: `任务节点「${id}」缺少说明` };
  }
  const selected = Array.isArray(ctx.harnessIds) ? ctx.harnessIds : [];
  const allowed = allowedHarnessSet(ctx);
  const known = rosterKnownSet(ctx);
  for (const field of ['assignedHarness', 'reviewer']) {
    const err = validateHarnessRef(raw[field], { allowed, known, selected, field });
    if (err) return { error: err };
  }
  if (raw.dependencies !== undefined) {
    if (!Array.isArray(raw.dependencies) || raw.dependencies.length > 32) {
      return { error: `节点「${id}」依赖不合法` };
    }
    for (const dep of raw.dependencies) {
      if (typeof dep !== 'string' || !NODE_ID_RE.test(dep)) {
        return { error: `节点「${id}」包含非法依赖` };
      }
    }
  }
  for (const listField of ['requires', 'expectedOutput', 'inputArtifacts', 'files']) {
    if (raw[listField] === undefined) continue;
    if (!Array.isArray(raw[listField])) return { error: `节点「${id}」的 ${listField} 必须是数组` };
    if (raw[listField].length > 16) return { error: `节点「${id}」的 ${listField} 过多` };
    if (raw[listField].some((item) => typeof item !== 'string' || item.length > 200)) {
      return { error: `节点「${id}」的 ${listField} 含超长或非字符串项` };
    }
  }
  const paramsErr = validateParams(raw.params);
  if (paramsErr) return { error: `节点「${id}」${paramsErr}` };
  if (raw.retryPolicy !== undefined) {
    if (!plainObject(raw.retryPolicy)) return { error: `节点「${id}」retryPolicy 不合法` };
    if (raw.retryPolicy.maxAttempts !== undefined) {
      const attempts = Number(raw.retryPolicy.maxAttempts);
      if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) {
        return { error: `节点「${id}」重试次数必须是 1–5` };
      }
    }
    for (const fb of [raw.retryPolicy.fallbackHarness, ...(raw.retryPolicy.fallbackChain || [])]) {
      const err = validateHarnessRef(fb, { allowed, known, selected, field: 'fallbackHarness' });
      if (err) return { error: err };
    }
  }
  if (raw.reviewPolicy !== undefined) {
    if (!plainObject(raw.reviewPolicy)) return { error: `节点「${id}」reviewPolicy 不合法` };
    if (raw.reviewPolicy.maxRevisions !== undefined) {
      const rev = Number(raw.reviewPolicy.maxRevisions);
      if (!Number.isInteger(rev) || rev < 0 || rev > 3) {
        return { error: `节点「${id}」复核修订轮数必须是 0–3` };
      }
    }
  }
  if (
    kind === 'agent' &&
    raw.reviewer &&
    raw.reviewer === raw.assignedHarness &&
    (raw.reviewPolicy?.independence || 'different-harness') === 'different-harness'
  ) {
    return { error: `节点「${id}」复核者不能与被复核任务使用同一个 Harness` };
  }
  if (kind === 'review') {
    const reviewer = raw.params?.reviewerHarness;
    const err = validateHarnessRef(reviewer, { allowed, known, selected, field: 'reviewerHarness' });
    if (err) return { error: err };
  }
  if (kind === 'panel' || kind === 'parallel' || kind === 'fan-out' || kind === 'loop') {
    const params = raw.params;
    if (!plainObject(params)) return { error: `节点「${id}」缺少 params` };
    const list = Array.isArray(params.participants)
      ? params.participants
      : Array.isArray(raw.participants)
        ? raw.participants
        : [];
    for (const participant of list) {
      const harnessId = typeof participant === 'string' ? participant : participant?.harnessId;
      const err = validateHarnessRef(harnessId, { allowed, known, selected, field: 'participants' });
      if (err) return { error: err };
    }
    for (const key of [
      'synthesizerHarness',
      'finalSynthesizer',
      'reviewerHarness',
      'plannerHarness',
      'makerHarness',
      'fixerHarness',
      'verifierHarness',
      'harnessId',
      'primary',
      'assignee',
    ]) {
      const err = validateHarnessRef(params[key], { allowed, known, selected, field: key });
      if (err) return { error: err };
    }
  }
  if (kind === 'ask_user') {
    if (raw.assignedHarness) return { error: `「向你提问」节点「${id}」不需要指定执行者` };
    const specKeys = [
      'question',
      'options',
      'allowMultiple',
      'allowFreeText',
      'recommendedId',
      'timeoutMs',
      'onTimeout',
    ];
    const hasNested = plainObject(raw.askUser);
    const hasTop = specKeys.some((key) => raw[key] !== undefined);
    if (hasNested && hasTop) {
      return { error: `「向你提问」节点「${id}」同时提供了两种提问字段，请只保留一种` };
    }
    if (hasNested) {
      const unknown = Object.keys(raw.askUser).filter((key) => !specKeys.includes(key));
      if (unknown.length) return { error: `「向你提问」节点「${id}」包含未知字段：${unknown[0]}` };
    }
    const specSource = hasNested ? raw.askUser : raw;
    const specRaw = {
      question: specSource.question,
      options: specSource.options,
      allowMultiple: specSource.allowMultiple,
      allowFreeText: specSource.allowFreeText,
      recommendedId: specSource.recommendedId,
      timeoutMs: specSource.timeoutMs,
      onTimeout: specSource.onTimeout,
    };
    const checked = validateAskUserSpec(specRaw);
    if (!checked.ok) return { error: checked.problems[0]?.message || '向你提问不合法' };
    state.askUsers += 1;
    if (state.askUsers > MAX_ASK_USER_NODES) {
      return { error: `每张图最多 ${MAX_ASK_USER_NODES} 个「向你提问」节点` };
    }
    const node = { ...raw, ...specRaw, kind };
    delete node.askUser;
    return { node };
  }
  return { node: { ...raw, kind } };
}

/**
 * 严格校验 `nodes` 形态的规划输出；成功返回规范化节点与面向人的标题/理由/警告。
 */
export function validateStructuredPlan(parsed, ctx = {}) {
  if (!plainObject(parsed)) return fail('规划输出必须是 JSON 对象');
  const unknownTop = Object.keys(parsed).filter((key) => !TOP_KEYS.has(key));
  if (unknownTop.length) return fail(`规划输出包含未知字段：${unknownTop[0]}`);
  const forbiddenTop = findForbidden(parsed);
  if (forbiddenTop) return fail(`规划输出包含越权字段：${forbiddenTop}`);
  const titleRaw =
    typeof parsed.title === 'string' ? parsed.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (!titleRaw || titleRaw.length > 60) return fail('计划标题缺失或超过 60 字');
  if (!Array.isArray(parsed.nodes) || !parsed.nodes.length) return fail('规划没有给出任何步骤');
  if (parsed.nodes.length > 32) return fail('规划节点超过 32 个上限');
  const state = { ids: new Set(), askUsers: 0 };
  const nodesRaw = [];
  for (let i = 0; i < parsed.nodes.length; i += 1) {
    const checked = validateStructuredNode(parsed.nodes[i], i, ctx, state);
    if (checked.error) return fail(checked.error);
    nodesRaw.push(checked.node);
  }
  // 结构校验通过后再 normalize + validateDraftGraph（环/悬空依赖/独立性/ask_user 边界）。
  const nodes = nodesRaw.map((raw, index) => normalizeNode(raw, index));
  const selected = Array.isArray(ctx.harnessIds) ? ctx.harnessIds : [];
  const allowed = allowedHarnessSet(ctx);
  const graphCheck = validateDraftGraph(nodes, { harnessIds: selected.length ? selected : [...allowed] });
  if (!graphCheck.ok) {
    return fail(graphCheck.problems?.[0]?.message || '规划图未通过校验');
  }
  // moduleIds 白名单
  const moduleIds = [];
  if (parsed.moduleIds !== undefined) {
    if (!Array.isArray(parsed.moduleIds) || parsed.moduleIds.length > 4) return fail('moduleIds 不合法');
    for (const id of parsed.moduleIds) {
      if (typeof id !== 'string' || !getModule(id)) return fail(`未知模组：${String(id).slice(0, 40)}`);
      if (!moduleIds.includes(id)) moduleIds.push(id);
    }
  }
  // warnings：只接受面向人的短句
  const warnings = [];
  if (parsed.warnings !== undefined) {
    if (!Array.isArray(parsed.warnings) || parsed.warnings.length > 8) return fail('warnings 不合法');
    for (const item of parsed.warnings) {
      if (typeof item !== 'string') return fail('warnings 只能是普通文字');
      const clean = sanitizeHumanText(item, 200);
      if (clean) warnings.push(clean);
      if (warnings.length >= 8) break;
    }
  }
  const summaryText = sanitizeHumanText(parsed.summary, 200);
  let rationaleText = '';
  const reasons = [];
  if (typeof parsed.rationale === 'string') {
    rationaleText = sanitizeHumanText(parsed.rationale, 500);
  } else if (plainObject(parsed.rationale)) {
    const keys = Object.keys(parsed.rationale).filter((key) => !['summary', 'reasons'].includes(key));
    if (keys.length) return fail(`rationale 包含未知字段：${keys[0]}`);
    rationaleText = sanitizeHumanText(parsed.rationale.summary, 500);
    const rawReasons = parsed.rationale.reasons;
    if (rawReasons !== undefined) {
      if (!Array.isArray(rawReasons) || rawReasons.length > 8) return fail('rationale.reasons 不合法');
      for (const item of rawReasons) {
        if (typeof item !== 'string') return fail('rationale.reasons 只能是普通文字');
        const clean = sanitizeHumanText(item, 200);
        if (clean) reasons.push({ code: 'llm_plan', text: clean });
      }
    }
  } else if (parsed.rationale !== undefined && parsed.rationale !== null) {
    return fail('rationale 不合法');
  }
  if (!rationaleText) rationaleText = summaryText || titleRaw;
  if (!rationaleText) return fail('缺少面向人的理由说明');
  return {
    ok: true,
    title: titleRaw,
    nodes,
    warnings,
    moduleIds,
    summary: summaryText || rationaleText,
    rationale: {
      summary: rationaleText.slice(0, 500),
      reasons: reasons.slice(0, 8),
    },
  };
}
