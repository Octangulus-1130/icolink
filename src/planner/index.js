/* eslint-disable complexity, max-lines, max-lines-per-function -- 规划入口按确定性规则、模块、单次 LLM、回退的固定顺序收口。 */
import { HttpError } from '../security.js';
import { clampBudgetToCeiling } from '../budget.js';
import { normalizeDraft, normalizeNode } from '../drafts/schema.js';
import { validateDraftGraph } from '../drafts/validate.js';
import { expandComposites } from '../drafts/expand.js';
import { scoreComplexity, overlapThresholds } from './complexity.js';
import { rankHarnesses, selectRule, singleTaskFallback, makeWarnings } from './rules.js';
import { callPlannerLlm, choosePlannerHarness } from './llm.js';
import { sanitizeHumanText } from './structured.js';
import { instantiateModule } from '../modules/registry.js';

const FALLBACK_WARNING_TEXT =
  '规划模型暂时不可用或响应超时，已先用通用多步流程；可在设置里更换规划模型或重试。';

function normalizeComparable(value) {
  return String(value ?? '')
    .replace(/\s+/g, '')
    .replace(/[，。,.!?！？；;：:"'「」『』()（）【】[\]]/g, '')
    .toLowerCase();
}

function isOriginalPromptNode(node, prompt) {
  const p = normalizeComparable(prompt);
  if (!p) return false;
  const title = normalizeComparable(node?.title);
  const description = normalizeComparable(node?.description);
  if (title && title === p) return true;
  if (description && description === p) return true;
  if (title && p.length >= 8 && (title.includes(p) || p.includes(title))) {
    const ratio = Math.min(title.length, p.length) / Math.max(title.length, p.length);
    if (ratio >= 0.85) return true;
  }
  return false;
}

function validateComplexPlanDetail(nodes, prompt, ctx = {}) {
  const raw = Array.isArray(nodes) ? nodes : [];
  let expanded = raw;
  try {
    const exp = expandComposites(raw, { harnessIds: ctx.harnessIds || [] });
    if (Array.isArray(exp?.tasks) && exp.tasks.length) expanded = exp.tasks;
  } catch {
    expanded = raw;
  }
  const list = expanded.filter((node) =>
    ['agent', 'verify', 'panel', 'parallel', 'aggregate', 'review', 'loop', 'ask_user'].includes(
      node?.kind || 'agent',
    ),
  );
  if (list.length < 3 || list.length > 7) {
    return { ok: false, message: '复杂任务需要 3–7 个具体步骤' };
  }
  if (raw.length === 1 && (raw[0]?.kind || 'agent') === 'agent' && isOriginalPromptNode(raw[0], prompt)) {
    return { ok: false, message: '不能直接把用户原话当作唯一节点' };
  }
  const titles = new Set(list.map((node) => normalizeComparable(node?.title)).filter(Boolean));
  if (titles.size < 2) return { ok: false, message: '步骤标题需要具体可执行' };
  return { ok: true };
}

function genericComplexTitle(prompt) {
  const text = String(prompt || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/软件|系统|应用|程序|产品/.test(text) && /优化|改进|升级/.test(text)) return '软件优化方案设计';
  if (/重构|修复|排查|调试/.test(text)) return '问题修复与重构计划';
  if (/调研|研究|分析|评估/.test(text)) return '调研分析计划';
  if (/设计|方案|规划|计划/.test(text)) return '方案设计与执行计划';
  if (!text) return '多步任务计划';
  return text.length > 18 ? `${text.slice(0, 16)}…` : text;
}

function genericComplexNodes(ctx) {
  const ranked = rankHarnesses(ctx);
  const ids = ranked.map((item) => item.id).filter(Boolean);
  const idsWithFallback = ids.length
    ? ids
    : (ctx.harnessIds || []).filter(Boolean).length
      ? [...new Set(ctx.harnessIds.filter(Boolean))]
      : (ctx.roster || [])
          .filter((item) => item && item.id && item.detected !== false && item.enabled !== false)
          .map((item) => item.id);
  if (!idsWithFallback.length) return [];
  const maker1 = idsWithFallback[0];
  const maker2 = idsWithFallback[1] || maker1;
  const reviewer =
    idsWithFallback.find((id) => id !== maker2 && id !== maker1) ||
    idsWithFallback.find((id) => id !== maker2) ||
    '';
  const brief = sanitizeHumanText(ctx.prompt, 120) || '当前需求';
  const nodes = [
    {
      id: 'g1_clarify',
      kind: 'agent',
      title: '梳理现状与目标',
      description: `先围绕「${brief}」梳理当前情况、约束与要达成的结果，列出关键问题与验收标准。`,
      assignedHarness: maker1,
      dependencies: [],
    },
    {
      id: 'g2_design',
      kind: 'agent',
      title: '设计可执行方案',
      description: '基于梳理结果给出可落地的分步方案：范围、改动点、执行顺序、风险与验证方式。',
      assignedHarness: maker1,
      dependencies: ['g1_clarify'],
    },
    {
      id: 'g3_execute',
      kind: 'agent',
      title: '按方案实施改动',
      description: '按已确认的方案逐项实现或调整，保留可审查的改动说明与产物；遇到不确定点先记录再处理。',
      assignedHarness: maker2,
      dependencies: ['g2_design'],
    },
  ];
  if (reviewer) {
    nodes.push({
      id: 'g4_review',
      kind: 'agent',
      title: '独立复核与验证',
      description: '独立检查实施结果是否满足目标与验收标准，指出遗漏、风险与需要修正的问题。',
      assignedHarness: reviewer,
      dependencies: ['g3_execute'],
    });
  }
  nodes.push({
    id: reviewer ? 'g5_deliver' : 'g4_deliver',
    kind: 'agent',
    title: '整理交付与说明',
    description: '汇总改动、验证结果、已知风险与后续建议，形成面向普通人的交付说明。',
    assignedHarness: maker1,
    dependencies: reviewer ? ['g3_execute', 'g4_review'] : ['g3_execute'],
  });
  return nodes;
}

const DEFAULT_THRESHOLDS = { simpleMax: 1, moduleMax: 3, llmMin: 4, llmLongPrompt: 160 };

function rosterOf(core, request) {
  if (Array.isArray(request.roster) && request.roster.length) return request.roster;
  try {
    const merged = core?.config?.mergeHarnesses?.() || [];
    const list = merged.map((item) => {
      const m = item?.merged || item;
      return { id: m.id, name: m.name || m.id, detected: m.detected !== false && m.enabled !== false };
    });
    if (list.length) return list;
    const direct = core?.config?.listHarnesses?.() || [];
    if (Array.isArray(direct) && direct.length) {
      return direct.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        detected: m.detected !== false && m.enabled !== false,
      }));
    }
    if (!list.length && Array.isArray(request.harnessIds)) {
      // 无配置信息的嵌入式/测试 core：按请求里点名的 Harness 作为可用集合（生产 core 总有 mergeHarnesses）。
      return request.harnessIds
        .filter((id) => typeof id === 'string' && id.trim())
        .map((id) => ({ id: id.trim(), name: id.trim(), detected: true }));
    }
    return list;
  } catch {
    return [];
  }
}

function resolveHarnessIds(request, roster) {
  const available = new Set(
    roster
      .filter((item) => item && item.id && item.detected !== false && item.enabled !== false)
      .map((item) => item.id),
  );
  const known = new Map(roster.filter((item) => item && item.id).map((item) => [item.id, item]));
  const asked = Array.isArray(request.harnessIds)
    ? [
        ...new Set(
          request.harnessIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()),
        ),
      ].slice(0, 8)
    : [];
  for (const id of asked) {
    if (!known.has(id)) throw new HttpError(400, `无法识别的 Harness：${id}`, 'harness_unknown');
    if (!available.has(id)) throw new HttpError(400, `这个 Harness 没有安装：${id}`, 'harness_missing');
  }
  if (!available.size) {
    throw new HttpError(
      400,
      '这台机器没有可用的 Harness，请先在设置里添加或检测 Harness',
      'harness_required',
    );
  }
  return asked;
}

function computeEstimates(nodes, ctx) {
  const exp = expandComposites(nodes, { harnessIds: ctx.harnessIds || [] });
  const agents = exp.tasks.filter((t) => t.kind === 'agent');
  const min = agents.filter((t) => !t.approval && !t.transform).length;
  let extra = 0;
  for (const agent of agents) {
    if (agent.approval || agent.transform) continue;
    if (agent.fanOut?.over) {
      extra += Math.min(16, Math.max(1, Number(agent.fanOut.maxItems) || 16)) - 1;
      continue;
    }
    const retries = Math.max(0, (Number(agent.retryPolicy?.maxAttempts) || 2) - 1);
    extra += Math.min(5, retries);
    if (agent.reviewer) {
      const rev = Math.max(0, Number(agent.reviewPolicy?.maxRevisions) || 0);
      extra += Math.min(3, rev) * 2;
    }
  }
  for (const node of nodes) {
    if (node.kind === 'review') {
      const rev = Math.max(0, Number(node.params?.maxRevisions) || 0);
      extra += Math.min(3, rev) * 2;
    }
  }
  const max = Math.min(999, min + extra);
  return {
    agentCalls: min,
    minAgentCalls: min,
    maxAgentCalls: Math.max(min, max),
    note: '估算非保证，实际受重试/复核修订影响',
  };
}

export function estimateFromNodes(nodes, ctx = {}) {
  return computeEstimates(
    (Array.isArray(nodes) ? nodes : []).map((node, index) => normalizeNode(node, index)),
    ctx,
  );
}

function buildRationale(rule, nodes, ctx, estimates, { llm = null, fallback = null, warnings = [] } = {}) {
  const assignment = [];
  const seen = new Set();
  for (const item of rule.assignment || []) {
    if (!item || !item.harnessId) continue;
    const key = `${item.nodeId}:${item.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    assignment.push(item);
  }
  for (const node of nodes) {
    if (!node.assignedHarness) continue;
    if (assignment.some((a) => a.nodeId === node.id)) continue;
    if (assignment.length >= 32) break;
    assignment.push({
      nodeId: node.id,
      role: node.kind === 'agent' ? 'maker' : node.kind,
      harnessId: node.assignedHarness,
      why: (ctx.harnessIds || []).includes(node.assignedHarness) ? '用户指定' : '能力命中；自动填充',
    });
  }
  const allWarnings = [...(rule.warnings || []), ...warnings];
  if (fallback) {
    allWarnings.push({
      code: 'planner_fallback',
      text: FALLBACK_WARNING_TEXT,
    });
  }
  const reasons = [...(rule.reasons || [])];
  if (llm && !reasons.length) {
    reasons.unshift({ code: 'llm_plan', text: '根据你的需求拆成多步，并按各模型特点分工' });
  }
  const modules = Array.isArray(rule.moduleIds) ? rule.moduleIds.slice(0, 4) : [];
  if (!llm && modules.length && !reasons.some((r) => /module|模组/i.test(`${r.code} ${r.text}`))) {
    reasons.push({ code: 'module_choice', text: `选择模组：${modules.join('、')}` });
  }
  if (!reasons.some((r) => r.code === 'estimate_budget')) {
    reasons.push({
      code: 'estimate_budget',
      text: `预计调用 ${estimates.minAgentCalls ?? estimates.agentCalls}–${estimates.maxAgentCalls ?? estimates.agentCalls} 次（含重试/复核/早停上限估算）`,
    });
  }
  const scoreRows = Object.entries(ctx.scores && typeof ctx.scores === 'object' ? ctx.scores : {})
    .filter(([id, row]) => id && row && Number.isFinite(Number(row.score)))
    .sort((a, b) => Number(b[1].score) - Number(a[1].score));
  if (!llm && scoreRows.length && reasons.length < 8) {
    const [topId, row] = scoreRows[0];
    reasons.push({
      code: 'score_suggest',
      text: `评分建议（suggest，不改选择）：${topId} 保守分 ${Math.round(Number(row.score))}`.slice(0, 160),
    });
  }
  return {
    summary: String(rule.summary || (llm ? '模型规划的协作计划' : '单任务计划')).slice(0, 500),
    reasons: reasons.slice(0, 8),
    warnings: allWarnings.slice(0, 8),
    moduleId: rule.moduleId || '',
    modules,
    assignment: assignment.slice(0, 32),
    estimates: { ...estimates, planningCalls: llm ? 1 : 0 },
  };
}

function normalizePlannerNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : []).map((item, index) => normalizeNode(item, index));
}

function addHarnessRef(used, value) {
  if (typeof value === 'string' && value) used.add(value);
}

function addHarnessItems(used, list) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (typeof item === 'string') addHarnessRef(used, item);
    else if (item && typeof item === 'object') addHarnessRef(used, item.harnessId);
  }
}

function collectParamsRefs(used, params, visit) {
  if (!params || typeof params !== 'object') return;
  for (const key of ['participants', 'sources', 'executors']) addHarnessItems(used, params[key]);
  for (const key of [
    'harnessId',
    'makerHarness',
    'reviewerHarness',
    'fixerHarness',
    'verifierHarness',
    'plannerHarness',
    'synthesizerHarness',
    'finalSynthesizer',
    'primary',
  ]) {
    addHarnessRef(used, params[key]);
  }
  addHarnessItems(used, params.fallbacks);
  if (params.body && Array.isArray(params.body.tasks)) params.body.tasks.forEach(visit);
}

function collectHarnessRefs(nodes) {
  const used = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const key of [
      'assignedHarness',
      'reviewer',
      'reviewerHarness',
      'synthesizerHarness',
      'finalSynthesizer',
    ]) {
      addHarnessRef(used, node[key]);
    }
    addHarnessItems(used, node.participants);
    if (node.retryPolicy && typeof node.retryPolicy === 'object') {
      addHarnessRef(used, node.retryPolicy.fallbackHarness);
      addHarnessItems(used, node.retryPolicy.fallbackChain);
    }
    if (node.fanOut && typeof node.fanOut === 'object') addHarnessItems(used, node.fanOut.participants);
    collectParamsRefs(used, node.params, visit);
    if (Array.isArray(node.tasks)) node.tasks.forEach(visit);
  };
  (Array.isArray(nodes) ? nodes : []).forEach(visit);
  return used;
}

function validateBuilt(ctx, nodes) {
  if (!nodes.length)
    return { ok: false, code: 'draft_empty', problems: [{ code: 'draft_empty', message: '规划未产出节点' }] };
  const check = validateDraftGraph(nodes, { harnessIds: ctx.harnessIds || [] });
  if (!check.ok) return check;
  // 自动规划的每个执行者/参与者/复核者都必须落在可用范围：
  // 勾选非空时只能是勾选集合；未勾选时只能是已探测可用的 roster。
  const allowed = new Set(
    (ctx.harnessIds || []).length
      ? ctx.harnessIds
      : (ctx.roster || [])
          .filter((item) => item && item.id && item.detected !== false && item.enabled !== false)
          .map((item) => item.id),
  );
  if (allowed.size) {
    const outside = [...collectHarnessRefs(nodes)].filter((id) => !allowed.has(id));
    if (outside.length) {
      return {
        ok: false,
        code: 'harness_outside_selection',
        problems: [
          {
            code: 'harness_outside_selection',
            message: `自动规划只能使用已选/可用 Harness，越界：${outside.slice(0, 4).join('、')}`,
          },
        ],
      };
    }
  }
  return check;
}

function fallbackPlan(
  ctx,
  { from, reason, message, harnessId, usage, durationMs, complexity, source, provider, model },
) {
  const needsDetail =
    complexity?.level === 'complex' ||
    (complexity?.signals || []).some((signal) => signal === 'open_goal' || signal === 'high_impact');
  const genericNodes = needsDetail ? normalizePlannerNodes(genericComplexNodes(ctx)) : [];
  const useGeneric = needsDetail && genericNodes.length >= 3;
  const base = useGeneric
    ? {
        ruleId: 'generic_complex',
        mode: 'fallback',
        nodes: genericNodes,
        moduleIds: ['mod_plan_execute_summary'],
        moduleId: 'mod_plan_execute_summary',
        summary: '通用多步计划',
        reasons: [{ code: 'generic_complex', text: '把复杂需求拆成梳理、方案、实施、复核与交付等多步' }],
        warnings: [],
        assignment: [],
      }
    : singleTaskFallback(ctx, { ruleId: 'single', mode: 'fallback' });
  const rawNodes = base.nodes;
  const nodes = normalizePlannerNodes(rawNodes);
  const estimates = computeEstimates(nodes, ctx);
  const fallback = { from: from || 'llm', reason: reason || 'error', at: new Date().toISOString() };
  const rationale = buildRationale(base, nodes, ctx, estimates, {
    fallback,
    warnings: [],
  });
  if (useGeneric) ctx.title = genericComplexTitle(ctx.prompt);
  return {
    nodes,
    mode: 'fallback',
    ruleId: useGeneric ? 'generic_complex' : 'single',
    moduleIds: base.moduleIds || ['mod_single_task'],
    rationale,
    estimates: rationale.estimates,
    warnings: rationale.warnings,
    fallback,
    llm:
      harnessId || source || provider || model
        ? {
            harnessId: harnessId || '',
            usage: usage || null,
            durationMs: durationMs || 0,
            attempts: 1,
            message: message || '',
            source: source || 'local',
            provider: provider || '',
            model: model || '',
          }
        : null,
    complexity,
  };
}

async function writePlannerAudit(core, request, plan) {
  try {
    if (typeof core?.audit?.append !== 'function') return;
    core.audit.append({
      type: 'planner',
      event: 'planner.planned',
      actor: { kind: 'orchestrator' },
      scope: { projectId: request?.target?.projectId || '', source: 'planner' },
      outcome: plan.mode === 'fallback' ? 'failed' : 'ok',
      detail: {
        threadId: request?.threadId || '',
        mode: plan.mode,
        ruleId: plan.ruleId || '',
        moduleIds: Array.isArray(plan.moduleIds) ? plan.moduleIds.join(',') : '',
        harnessId: plan.llm?.harnessId || '',
        tokens: plan.llm?.usage?.tokens ?? null,
        costUsd: plan.llm?.usage?.costUsd ?? null,
        durationMs: plan.plannerDurationMs || 0,
        fallback: plan.fallback?.reason || '',
        complexityScore: plan.complexity?.score ?? 0,
      },
    });
  } catch {
    /* 审计失败不阻断规划 */
  }
  if (plan.llm?.usage && plan.llm.usage.tokens !== null) {
    try {
      const ledger = core?.projectUsage;
      const payload = {
        projectId: request?.target?.projectId || '',
        tokens: {
          value: plan.llm.usage.tokens,
          source: plan.llm.usage.tokensSource || 'unknown',
        },
        cost: {
          value: plan.llm.usage.costUsd,
          source: plan.llm.usage.costSource || 'unknown',
        },
        durationMs: plan.llm.durationMs || 0,
        steps: 1,
      };
      // 规划不是一次 run：优先写独立规划口径，旧账本也没有 recordRun 兜底伪造 run 次数。
      if (typeof ledger?.recordPlannerUsage === 'function') ledger.recordPlannerUsage(payload);
    } catch {
      /* 账本写入失败不影响规划结果 */
    }
  }
}

/**
 * 规划器主入口。只产草稿，绝不创建 run / 调用 orchestrator.start。
 */
export async function planDraft(core, request = {}) {
  const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
  if (!prompt) throw new HttpError(400, '请先写下你的需求', 'prompt_required');
  if (prompt.length > 8000) throw new HttpError(400, '需求原文最多 8000 字', 'prompt_too_long');

  const fullRoster = rosterOf(core, request);
  const harnessIds = resolveHarnessIds(request, fullRoster);
  // 用户勾选了子集（非空）时，自动规划/补足只能看到这份子集；未勾选才用全部已探测 roster。
  const roster = harnessIds.length
    ? fullRoster.filter((item) => item && harnessIds.includes(item.id))
    : fullRoster;
  const settings = request.settings?.planner || core?.config?.settings?.planner || {};
  const thresholds = { ...DEFAULT_THRESHOLDS, ...overlapThresholds(settings.thresholds || {}) };
  const llmEnabled = settings.llm?.enabled === 'off' ? 'off' : 'auto';
  const capabilityProfiles =
    request.capabilityProfiles ||
    (() => {
      try {
        return core?.config?.capabilityProfiles?.() || {};
      } catch {
        return {};
      }
    })();
  const constraints =
    request.constraints && typeof request.constraints === 'object' ? request.constraints : {};
  const planMode = ['auto', 'single', 'module', 'llm-off'].includes(request.planMode)
    ? request.planMode
    : ['auto', 'single', 'module', 'llm-off'].includes(constraints.planMode)
      ? constraints.planMode
      : 'auto';
  const moduleId =
    typeof request.moduleId === 'string' && request.moduleId.trim()
      ? request.moduleId.trim()
      : typeof constraints.moduleId === 'string'
        ? constraints.moduleId.trim()
        : '';
  const templateId = typeof constraints.templateId === 'string' ? constraints.templateId : '';

  const ctx = {
    prompt,
    title: prompt.replace(/\s+/g, ' ').slice(0, 60),
    roster,
    harnessIds,
    capabilityProfiles,
    scores: request.scores || null,
    requires: Array.isArray(request.requires) ? request.requires.slice(0, 9) : [],
    materials: request.materials || [],
  };

  let complexity = scoreComplexity(prompt, {
    roster,
    harnessIds,
    materials: request.materials || [],
    thresholds,
    moduleId: moduleId || undefined,
    templateId: templateId || undefined,
  });
  const override =
    request.complexityOverride && typeof request.complexityOverride === 'object'
      ? request.complexityOverride
      : null;
  if (override && (override.level === 'simple' || override.level === 'complex')) {
    const signals = [...(complexity.signals || [])];
    if (override.level === 'complex') {
      for (const sig of [
        'classifier_complex',
        ...(Array.isArray(override.signals) ? override.signals : []),
      ]) {
        if (sig && !signals.includes(sig)) signals.push(sig);
      }
      complexity = {
        ...complexity,
        score: Math.max(complexity.score, 4),
        level: 'complex',
        signals,
        classifier: { source: override.source || '', reason: override.reason || '' },
      };
    } else if (complexity.level === 'simple') {
      // LLM 只能在确定性判断本来就简单时确认 simple；多步/模组类信号保持复杂，不降级。
      complexity = {
        ...complexity,
        level: 'simple',
        signals,
        classifier: { source: override.source || '', reason: override.reason || '' },
      };
    }
  }

  let rule;
  let mode;
  let ruleId;
  let moduleIds;
  let llmMeta = null;
  let fallback = null;
  let usedLlm = false;

  const ranked = rankHarnesses(ctx);

  const presetRule =
    complexity.level === 'complex' && prompt.length <= thresholds.llmLongPrompt
      ? selectRule(ctx, { planMode: 'module' })
      : null;
  const highImpact = (complexity.signals || []).includes('high_impact');
  const deterministicModule = Boolean(presetRule && presetRule.ruleId !== 'single');
  const hasOpenGoal =
    (complexity.signals || []).some((signal) => ['open_goal', 'classifier_complex'].includes(signal)) ||
    (highImpact && !deterministicModule);
  const complexTarget = complexity.level === 'complex' || hasOpenGoal;
  // 确定性快路径继续负责真正简单/常见短指令与显式模组短指令；
  // 开放式/多步骤/需要拆解的目标（即使字面不长、规则关键词没命中）交给 LLM 主规划。
  const deterministicScore = complexity.score - (highImpact ? 4 : 0);
  const shortDeterministic =
    presetRule &&
    presetRule.ruleId !== 'single' &&
    !hasOpenGoal &&
    prompt.length <= thresholds.llmLongPrompt &&
    deterministicScore <= 9;
  const plannerSource = settings.llm?.source === 'api' ? 'api' : 'local';
  const llmHarness = choosePlannerHarness(ranked, settings.llm?.harnessId || '');

  if (planMode === 'single') {
    rule = singleTaskFallback(ctx, { ruleId: 'single', mode: 'fast-path' });
    mode = 'fast-path';
    ruleId = 'single';
  } else if (moduleId) {
    // 用户显式指定模组始终优先，尊重用户选择（不经过 LLM 路由）。
    const result = instantiateModule(moduleId, request.paramsOverride || {}, ctx, 'm1');
    if (!result.ok) {
      rule = singleTaskFallback(ctx, { ruleId: 'single', mode: 'fallback' });
      mode = 'fallback';
      ruleId = 'single';
      fallback = { from: 'module', reason: result.code || 'invalid_request', at: new Date().toISOString() };
    } else {
      rule = {
        ruleId: 'module',
        mode: 'module',
        nodes: result.nodes,
        moduleIds: [moduleId],
        moduleId,
        summary: `使用模组 ${moduleId}`,
        reasons: [{ code: 'user_named_harness', text: `你显式选择了模组 ${moduleId}` }],
        warnings: makeWarnings(ctx, result.warnings || []),
        assignment: [],
      };
      mode = 'module';
      ruleId = 'module';
    }
  } else if (complexity.level === 'complex' && shortDeterministic && planMode === 'auto') {
    // 常见短指令确定性快路径优先（不耗模型）。
    rule = presetRule;
    mode = 'module';
    ruleId = rule.ruleId;
  } else if (planMode === 'module' || planMode === 'llm-off') {
    rule = selectRule(ctx, { planMode: 'module' });
    mode = 'module';
    ruleId = rule.ruleId;
  } else if (
    planMode === 'auto' &&
    llmEnabled !== 'off' &&
    (plannerSource === 'api' || llmHarness) &&
    complexTarget &&
    !shortDeterministic
  ) {
    // 主规划器：LLM 只调用一次、可关闭；任何失败/不合法输出回退通用多步规划（不抛技术错误）。
    const llmResult = await callPlannerLlm({ core, request, ctx, harnessId: llmHarness });
    usedLlm = true;
    const durationMs = llmResult.durationMs || 0;
    if (llmResult.ok) {
      const nodes = normalizePlannerNodes(llmResult.nodes);
      const check = validateBuilt(ctx, nodes);
      const detailCheck =
        check.ok && complexTarget ? validateComplexPlanDetail(nodes, prompt, ctx) : { ok: true };
      if (check.ok && detailCheck.ok) {
        llmMeta = {
          harnessId: llmResult.harnessId || llmHarness || '',
          source: llmResult.source || plannerSource,
          provider: llmResult.provider || '',
          model: llmResult.model || '',
          usage: llmResult.usage,
          durationMs,
          attempts: llmResult.attempts || 1,
        };
        const llmSummary =
          sanitizeHumanText(llmResult.rationale?.summary, 500) ||
          sanitizeHumanText(llmResult.summary, 200) ||
          '根据你的需求生成的计划';
        const llmReasons = (Array.isArray(llmResult.rationale?.reasons) ? llmResult.rationale.reasons : [])
          .map((item) => ({
            code: 'llm_plan',
            text: sanitizeHumanText(typeof item === 'string' ? item : item?.text, 200),
          }))
          .filter((item) => item.text)
          .slice(0, 8);
        rule = {
          ruleId: 'llm',
          mode: 'llm',
          nodes,
          moduleIds: llmResult.moduleIds || [],
          moduleId: llmResult.moduleIds?.[0] || '',
          summary: llmSummary,
          reasons: llmReasons,
          warnings: (llmResult.warnings || [])
            .map((item) => sanitizeHumanText(typeof item === 'string' ? item : item?.text, 200))
            .filter(Boolean)
            .slice(0, 8)
            .map((text) => ({ code: 'planner_warning', text })),
          assignment: [],
        };
        const rawTitle = llmResult.title ? sanitizeHumanText(llmResult.title, 60) : '';
        const comparableTitle = normalizeComparable(rawTitle);
        const comparablePrompt = normalizeComparable(prompt);
        const titleIsPrompt =
          Boolean(comparableTitle) &&
          (comparableTitle === normalizeComparable(prompt.slice(0, 60)) ||
            (comparableTitle.length >= 8 &&
              (comparablePrompt.startsWith(comparableTitle) || comparableTitle === comparablePrompt)));
        if (titleIsPrompt) ctx.title = genericComplexTitle(prompt);
        else if (rawTitle) ctx.title = rawTitle;
        else if (complexTarget) ctx.title = genericComplexTitle(prompt);
        mode = 'llm';
        ruleId = null;
        moduleIds = rule.moduleIds;
      } else {
        fallback = {
          from: 'llm',
          reason: 'invalid_output',
          message: !check.ok
            ? check.problems?.[0]?.message || '规划输出未通过校验'
            : detailCheck.message || '规划步骤不够具体',
          at: new Date().toISOString(),
          harnessId: llmResult.harnessId || llmHarness || '',
          usage: llmResult.usage,
          durationMs,
          source: llmResult.source || plannerSource,
          provider: llmResult.provider || '',
          model: llmResult.model || '',
        };
      }
    } else {
      fallback = {
        from: 'llm',
        reason: llmResult.reason || 'error',
        message: llmResult.message || '',
        at: new Date().toISOString(),
        harnessId: llmResult.harnessId || llmHarness || '',
        usage: llmResult.usage,
        durationMs,
        source: llmResult.source || plannerSource,
        provider: llmResult.provider || '',
        model: llmResult.model || '',
      };
    }
  } else if (complexity.level === 'complex') {
    // complex 但 LLM 关闭/无可用执行者：确定性规则模组兜底；若仍只有单节点则用通用多步流程。
    rule = selectRule(ctx, { planMode: 'module' });
    if (rule.ruleId === 'single' && !(Array.isArray(rule.warnings) && rule.warnings.length)) {
      fallback = {
        from: 'rule',
        reason: 'generic_fallback',
        message: '复杂任务需要通用多步流程',
        at: new Date().toISOString(),
      };
      rule = null;
    } else {
      mode = rule.ruleId === 'single' ? 'fast-path' : 'module';
      ruleId = rule.ruleId;
    }
  } else {
    rule = selectRule(ctx, { planMode: 'auto' });
    mode = rule.ruleId === 'single' ? 'fast-path' : 'module';
    ruleId = rule.ruleId;
  }

  if (!rule) {
    const fb = fallbackPlan(ctx, {
      from: fallback?.from || 'llm',
      reason: fallback?.reason || 'error',
      message: fallback?.message || '',
      harnessId: fallback?.harnessId,
      usage: fallback?.usage,
      durationMs: fallback?.durationMs,
      complexity,
      source: fallback?.source,
      provider: fallback?.provider,
      model: fallback?.model,
    });
    const draft = await finalizeDraft(core, request, ctx, fb, complexity, {
      llmMeta: fb.llm
        ? {
            harnessId: fb.llm.harnessId,
            usage: fb.llm.usage,
            durationMs: fb.llm.durationMs || 0,
            source: fb.llm.source,
            provider: fb.llm.provider,
            model: fb.llm.model,
          }
        : llmMeta,
      fallback: { ...fb.fallback, message: fb.llm?.message || fallback?.message || '' },
      usedLlm,
      title: ctx.title || genericComplexTitle(prompt),
    });
    return draft;
  }

  const nodes = normalizePlannerNodes(rule.nodes);
  let check = validateBuilt(ctx, nodes);
  if (!check.ok) {
    const fb = fallbackPlan(ctx, {
      from: mode === 'llm' ? 'llm' : 'rule',
      reason: mode === 'llm' ? 'invalid_output' : 'invalid_graph',
      message: check.problems?.[0]?.message || '',
      harnessId: llmMeta?.harnessId,
      usage: llmMeta?.usage,
      durationMs: llmMeta?.durationMs,
      complexity,
      source: llmMeta?.source,
      provider: llmMeta?.provider,
      model: llmMeta?.model,
    });
    const draft = await finalizeDraft(core, request, ctx, fb, complexity, {
      llmMeta: fb.llm
        ? {
            harnessId: fb.llm.harnessId,
            usage: fb.llm.usage,
            durationMs: fb.llm.durationMs || 0,
            source: fb.llm.source,
            provider: fb.llm.provider,
            model: fb.llm.model,
          }
        : llmMeta,
      fallback: { ...fb.fallback, message: fb.llm?.message || '' },
      usedLlm,
      title: ctx.title || genericComplexTitle(prompt),
    });
    return draft;
  }

  const estimates = computeEstimates(nodes, ctx);
  const rationale = buildRationale(rule, nodes, ctx, estimates, {
    llm: llmMeta,
    warnings: [],
  });
  const finalRule = {
    ...rule,
    nodes,
    moduleIds: Array.isArray(moduleIds) ? moduleIds : rule.moduleIds || [],
    rationale,
    estimates: rationale.estimates,
    warnings: rationale.warnings,
  };
  const draft = await finalizeDraft(core, request, ctx, finalRule, complexity, {
    mode: mode || 'fast-path',
    ruleId: ruleId ?? rule.ruleId ?? null,
    moduleIds: finalRule.moduleIds,
    llmMeta,
    fallback: null,
    usedLlm,
    title:
      complexTarget &&
      (!ctx.title || normalizeComparable(ctx.title) === normalizeComparable(prompt.slice(0, 60)))
        ? genericComplexTitle(prompt)
        : ctx.title,
  });
  return draft;
}

async function finalizeDraft(core, request, ctx, rule, complexity, options = {}) {
  const nodes = rule.nodes || [];
  const estimates = rule.estimates || computeEstimates(nodes, ctx);
  const rationale =
    rule.rationale ||
    buildRationale(rule, nodes, ctx, estimates, {
      llm: options.llmMeta,
      warnings: rule.warnings || [],
    });
  const now = new Date().toISOString();
  const mode = options.mode || rule.mode || 'fast-path';
  const planner = {
    mode: mode === 'fallback' ? 'fast-path' : mode,
    ruleId: options.ruleId ?? rule.ruleId ?? null,
    moduleIds: options.moduleIds || rule.moduleIds || [],
    harnessId: options.llmMeta?.harnessId || null,
    source: options.llmMeta ? options.llmMeta.source || 'local' : null,
    provider: options.llmMeta?.provider || '',
    model: options.llmMeta?.model || '',
    usage: options.llmMeta?.usage || null,
    durationMs: options.llmMeta?.durationMs || 0,
    fallback: options.fallback
      ? {
          from: options.fallback.from || 'llm',
          reason: options.fallback.reason || 'error',
          ...(options.fallback.message ? { message: String(options.fallback.message).slice(0, 200) } : {}),
          at: options.fallback.at || now,
        }
      : null,
    plannedAt: now,
  };
  const budget =
    request.budget && typeof request.budget === 'object'
      ? clampBudgetToCeiling(core?.config?.settings?.budget || {}, request.budget)
      : null;
  const target = request.target && typeof request.target === 'object' ? request.target : {};
  const rawDraft = {
    schema: 1,
    graphVersion: 1,
    threadId: request.threadId || '',
    source: 'auto-plan',
    title: (options.title || ctx.title || '未命名计划').slice(0, 60),
    prompt: ctx.prompt.slice(0, 8000),
    graph: { tasks: nodes },
    defaults: {
      harnesses: (ctx.harnessIds || []).length ? ctx.harnessIds : [],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 0,
      budget,
    },
    params: [],
    promptTemplate: '',
    rationale,
    planner,
    target: {
      projectId: target.projectId || '',
      cwd: target.cwd || '',
      workspace: target.workspace || '',
      imports: [],
      dependsOnRuns: [],
    },
  };
  const draft = normalizeDraft(rawDraft, { now });
  const plan = {
    mode: options.fallback ? 'fallback' : mode,
    ruleId: planner.ruleId,
    moduleIds: planner.moduleIds,
    complexity,
    rationale: draft.rationale,
    estimates: draft.rationale?.estimates || estimates,
    warnings: draft.rationale?.warnings || [],
    problems: [],
    fallback: options.fallback
      ? {
          from: options.fallback.from,
          reason: options.fallback.reason,
          message: options.fallback.message || '',
        }
      : null,
    llm: options.llmMeta
      ? {
          harnessId: options.llmMeta.harnessId || '',
          source: options.llmMeta.source || 'local',
          provider: options.llmMeta.provider || '',
          model: options.llmMeta.model || '',
          usage: options.llmMeta.usage,
          durationMs: options.llmMeta.durationMs || 0,
          attempts: options.llmMeta.attempts || 1,
        }
      : null,
  };
  // 审计（不含 prompt 正文）
  const auditPlan = {
    mode: plan.mode,
    ruleId: plan.ruleId,
    moduleIds: plan.moduleIds,
    llm: options.llmMeta
      ? {
          harnessId: options.llmMeta.harnessId || '',
          source: options.llmMeta.source || 'local',
          provider: options.llmMeta.provider || '',
          model: options.llmMeta.model || '',
          usage: options.llmMeta.usage || null,
          durationMs: options.llmMeta.durationMs || 0,
        }
      : null,
    fallback: plan.fallback,
    complexity,
    plannerDurationMs: options.llmMeta?.durationMs || 0,
  };
  await writePlannerAudit(core, request, auditPlan);
  try {
    if (core && typeof core === 'object') {
      core.plannerCalls = core.plannerCalls && typeof core.plannerCalls === 'object' ? core.plannerCalls : {};
      const key = request.threadId || 'global';
      core.plannerCalls[key] = (core.plannerCalls[key] || 0) + (options.usedLlm ? 1 : 0);
    }
  } catch {
    /* ignore */
  }
  return { ok: true, draft, plan };
}
