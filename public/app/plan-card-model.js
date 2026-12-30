/**
 * Phase F1 计划卡纯模型：可用模型、节点执行者目标、结构化 GraphPatch ops 构造。
 * 不读写 DOM、不发请求；便于单测与控制器复用。所有可见文案由控制器经 t() 输出。
 */

export { addTriggerOp } from './trigger-model.js';
import { harnessDisplayName } from './format.js';

export const MODULE_LABEL = {
  mod_single_task: '单任务',
  mod_parallel_compare: '并行对比+汇总',
  mod_review_revise: '独立复核',
  mod_panel_discuss: '讨论/圆桌',
  mod_plan_execute_summary: '计划→执行→总结',
  mod_broadcast: '独立作答+汇总',
  mod_relay: '链式接力',
  mod_discussion_until: '讨论直到条件达成',
  mod_test_fix_loop: '测试-修复循环',
  mod_research_cite: '多来源调研+引用合成',
  mod_research_synth: '调研合成',
  mod_approval_gate: '人工确认闸门',
  mod_approval_flow: '带审批流程',
  mod_trigger_flow: '自动运行流程',
  mod_fallback_chain: '失败 fallback 链',
  mod_fanout_map: '并行展开/映射',
  mod_transform_pipeline: '模板/字段变换',
};

export const KIND_LABEL = {
  agent: '任务',
  verify: '验证',
  condition: '条件',
  input: '文件输入',
  output: '文件产出',
  join: '汇合',
  subflow: '子工作流',
  panel: '讨论/圆桌',
  parallel: '并行组',
  review: '独立复核',
  loop: '循环',
  aggregate: '汇总主持',
  trigger: '自动运行',
  switch: '多分支条件',
  'fan-out': '并行映射',
  approval: '人工确认',
  transform: '字段变换',
  ask_user: '向你提问',
};

export const KIND_ICON = {
  agent: 'i-kind-agent',
  verify: 'i-kind-verify',
  condition: 'i-kind-condition',
  input: 'i-kind-input',
  output: 'i-kind-output',
  join: 'i-kind-join',
  subflow: 'i-kind-subflow',
  panel: 'i-kind-join',
  parallel: 'i-kind-join',
  review: 'i-kind-verify',
  loop: 'i-refresh',
  aggregate: 'i-spark',
  trigger: 'i-play',
  switch: 'i-kind-condition',
  'fan-out': 'i-kind-join',
  approval: 'i-check',
  transform: 'i-edit',
  ask_user: 'i-edit',
};

const COMPOSITE_PARAM_TARGETS = {
  aggregate: 'synthesizerHarness',
  review: 'reviewerHarness',
};

/** 可用模型列表：来自 /api/state 的已检测 Harness；缺失时回退草稿默认列表。 */
export function availableModels(draft, harnesses = []) {
  const out = [];
  const seen = new Set();
  const push = (id, name) => {
    const key = String(id || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ id: key, name: String(name || key) });
  };
  for (const item of Array.isArray(harnesses) ? harnesses : []) {
    if (!item || !item.id) continue;
    if (item.detected === false || item.enabled === false || item.probeOk === false) continue;
    push(item.id, harnessDisplayName(item.id, harnesses) || item.name || item.id);
  }
  if (!out.length) {
    const defaults = Array.isArray(draft?.defaults?.harnesses) ? draft.defaults.harnesses : [];
    for (const id of defaults) push(id, harnessDisplayName(id, harnesses) || id);
    for (const entry of Array.isArray(draft?.rationale?.assignment) ? draft.rationale.assignment : []) {
      if (entry?.harnessId)
        push(entry.harnessId, harnessDisplayName(entry.harnessId, harnesses) || entry.harnessId);
    }
  }
  return out;
}

/** 节点的“执行者”目标：普通节点字段 / 复合块参与者 / 参数型执行者。 */
export function executorTargets(node) {
  if (!node || typeof node !== 'object') return [];
  const kind = node.kind || 'agent';
  if (kind === 'panel' || kind === 'parallel') {
    const list = Array.isArray(node.params?.participants) ? node.params.participants : [];
    return list.map((p, index) => ({
      kind: 'participant',
      index,
      harnessId: String(p?.harnessId || ''),
    }));
  }
  const paramField = COMPOSITE_PARAM_TARGETS[kind];
  if (paramField) {
    return [{ kind: 'param', field: paramField, harnessId: String(node.params?.[paramField] || '') }];
  }
  // 只有真正把 assignedHarness 编译为执行者的节点类型才提供执行者编辑；其余（审批/变换/并行映射等）只做只读说明。
  if (kind === 'agent' || kind === 'verify') {
    return [{ kind: 'field', field: 'assignedHarness', harnessId: String(node.assignedHarness || '') }];
  }
  return [];
}

export function executorOp(node, target, harnessId) {
  const id = String(harnessId || '').trim();
  if (!node || !target || !id) return null;
  if (target.kind === 'participant') {
    return {
      op: 'updateParticipant',
      nodeId: node.id,
      action: 'update',
      index: Number(target.index),
      participant: { harnessId: id },
    };
  }
  if (target.kind === 'param') {
    return { op: 'updateNode', id: node.id, patch: { params: { [target.field]: id } } };
  }
  return { op: 'updateNode', id: node.id, patch: { [target.field || 'assignedHarness']: id } };
}

export function removeNodeOp(node) {
  if (!node?.id) return null;
  return { op: 'removeNode', id: node.id };
}

export function roundsOp(node, rounds) {
  const value = Number(rounds);
  if (!Number.isInteger(value) || value < 1 || value > 5) return null;
  if (node?.kind === 'panel' && value !== Number(node.params?.maxRounds ?? 2)) {
    return { op: 'updateNode', id: node.id, patch: { params: { maxRounds: value } } };
  }
  if (node?.kind === 'loop' && value !== Number(node.params?.maxIterations ?? 1)) {
    return { op: 'updateNode', id: node.id, patch: { params: { maxIterations: value } } };
  }
  return null;
}

export function consensusOp(node, strategy) {
  const allowed = ['all', 'quorum', 'judge', 'until'];
  if (node?.kind !== 'panel' || !allowed.includes(strategy)) return null;
  const current =
    node.params?.consensus && typeof node.params.consensus === 'object' ? node.params.consensus : {};
  if ((current.strategy || 'all') === strategy) return null;
  const participants = Array.isArray(node.params?.participants) ? node.params.participants.length : 0;
  let quorum = 0;
  if (strategy === 'quorum') {
    const min = Math.max(2, Math.ceil(Math.max(2, participants) / 2));
    quorum = Math.min(Math.max(2, participants || 2), Math.max(Number(current.quorum) || 0, min));
  }
  return {
    op: 'updateNode',
    id: node.id,
    patch: {
      params: {
        consensus: {
          strategy,
          quorum,
          untilField: current.untilField || 'continue',
        },
      },
    },
  };
}

export function reviewerOp(node, reviewerHarness) {
  if (!node || node.kind !== 'agent') return null;
  const next = String(reviewerHarness || '').trim();
  const current = String(node.reviewer || '').trim();
  if (next === current) return null;
  if (next && !current) {
    return { op: 'addReview', targetId: node.id, reviewerHarness: next, maxRevisions: 1 };
  }
  return { op: 'updateNode', id: node.id, patch: { reviewer: next || null } };
}

function parseLimit(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : NaN;
}

// eslint-disable-next-line complexity -- 预算输入三态（未填/非法/有效）、策略与上限合并集中校验，便于单测覆盖。
export function budgetOp(draft, { maxTokens, maxCostUsd, policy } = {}) {
  const before = draft?.defaults?.budget || null;
  const beforeLimits = before?.limits && typeof before.limits === 'object' ? before.limits : {};
  const nextPolicy = ['stop', 'ask', 'degrade'].includes(policy) ? policy : before?.policy || 'stop';
  const limits = { ...beforeLimits };
  const tokens = parseLimit(maxTokens);
  const cost = parseLimit(maxCostUsd);
  if (Number.isNaN(tokens) || Number.isNaN(cost) || tokens === 0 || cost === 0) return null;
  if (tokens === null) delete limits.maxTokens;
  else limits.maxTokens = tokens;
  if (cost === null) delete limits.maxCostUsd;
  else limits.maxCostUsd = cost;
  const changed =
    nextPolicy !== (before?.policy || 'stop') ||
    JSON.stringify(limits.maxTokens ?? null) !== JSON.stringify(beforeLimits.maxTokens ?? null) ||
    JSON.stringify(limits.maxCostUsd ?? null) !== JSON.stringify(beforeLimits.maxCostUsd ?? null);
  if (!changed) return null;
  return { op: 'updateBudget', budget: { policy: nextPolicy, limits } };
}

/** 当前流程末端：没有后继依赖的节点（多个并行末端则全部作为新步骤的上游）。 */
export function flowTailIds(tasks) {
  const list = (Array.isArray(tasks) ? tasks : []).filter((node) => node?.id && node.kind !== 'trigger');
  const referenced = new Set();
  for (const node of list) {
    for (const dep of node?.dependencies || []) referenced.add(dep);
  }
  const tails = list.map((node) => node.id).filter((id) => !referenced.has(id));
  return tails.length ? tails : list.map((node) => node.id).slice(-1);
}

export function addTaskOp(draft, models) {
  const first = (Array.isArray(models) ? models : [])[0];
  if (!first?.id) return null;
  const tails = flowTailIds(draft?.graph?.tasks);
  const task = {
    kind: 'agent',
    title: '新任务',
    description: '补充任务',
    assignedHarness: first.id,
    dependencies: tails,
  };
  return { op: 'addNode', node: task };
}

export function addReviewOp(target, reviewerHarness) {
  if (!target?.id) return null;
  const reviewer = String(reviewerHarness || '').trim();
  if (!reviewer) return null;
  return { op: 'addReview', targetId: target.id, reviewerHarness: reviewer, maxRevisions: 1 };
}

/** 把「每行一个选项」解析成 2–6 个合法选项（去重、有界）；0 行表示只让用户输入。 */
export function parseAskOptionLines(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return { ok: true, options: [] };
  if (lines.length > 6) return { ok: false, reason: 'too_many', options: [] };
  if (lines.length < 2) return { ok: false, reason: 'too_few', options: [] };
  const seen = new Set();
  const options = [];
  for (let i = 0; i < lines.length; i += 1) {
    const label = lines[i].slice(0, 120);
    const key = label.toLowerCase();
    if (seen.has(key)) return { ok: false, reason: 'duplicate', options: [] };
    seen.add(key);
    options.push({ id: `opt${i + 1}`, label });
  }
  return { ok: true, options };
}

/** H1.2 计划卡「+ 添加步骤 → 向你提问」：人话小表单 → addNode(ask_user)。 */
export function addAskUserOp(draft, form = {}) {
  const question = String(form.question || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 500);
  if (!question) return { ok: false, error: 'question_required' };
  const existing = (Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : []).filter(
    (node) => node?.kind === 'ask_user',
  );
  if (existing.length >= 3) return { ok: false, error: 'limit_exceeded' };
  const parsed = parseAskOptionLines(form.optionsText);
  if (!parsed.ok) return { ok: false, error: parsed.reason };
  const allowFreeText = form.allowFreeText !== false;
  if (!parsed.options.length && !allowFreeText) return { ok: false, error: 'no_answer_channel' };
  const node = {
    kind: 'ask_user',
    title: `向你提问：${question}`.slice(0, 60),
    question,
    options: parsed.options,
    allowMultiple: form.allowMultiple === true,
    allowFreeText,
    dependencies: flowTailIds(draft?.graph?.tasks),
  };
  return { ok: true, op: { op: 'addNode', node } };
}

/** ask_user 行内编辑 → updateNode patch（保留已有选项 id/描述/推荐项）。 */
// eslint-disable-next-line complexity -- 选项 id/描述/推荐项保留与校验分支集中一处。
export function askUserEditPatch(node, draftValue = {}) {
  const question = String(draftValue.question ?? node?.question ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 500);
  if (!question) return { ok: false, error: 'question_required' };
  const rawText = draftValue.optionsText ?? (node?.options || []).map((item) => item.label).join('\n');
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 1 || lines.length > 6) return { ok: false, error: 'options_range' };
  const current = Array.isArray(node?.options) ? node.options : [];
  const options = [];
  const seenLabels = new Set();
  const usedIds = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const label = lines[i].slice(0, 120);
    const key = label.toLowerCase();
    if (seenLabels.has(key)) return { ok: false, error: 'duplicate' };
    seenLabels.add(key);
    const matched = current.find((item) => item.label === label);
    let id = matched?.id || (current[i]?.id && !usedIds.has(current[i].id) ? current[i].id : `opt${i + 1}`);
    while (usedIds.has(id)) id = `opt${i + 1}_${options.length + 1}`;
    usedIds.add(id);
    options.push({
      id,
      label,
      ...(matched?.description ? { description: matched.description } : {}),
    });
  }
  const allowFreeText = draftValue.allowFreeText !== false;
  if (!options.length && !allowFreeText) return { ok: false, error: 'no_answer_channel' };
  const recommendedId = options.some((item) => item.id === node?.recommendedId) ? node.recommendedId : '';
  const patch = {};
  if (question !== String(node?.question || '')) patch.question = question;
  if (JSON.stringify(options) !== JSON.stringify(current)) patch.options = options;
  const allowMultiple = draftValue.allowMultiple === true;
  if (allowMultiple !== (node?.allowMultiple === true)) patch.allowMultiple = allowMultiple;
  if (allowFreeText !== (node?.allowFreeText !== false)) patch.allowFreeText = allowFreeText;
  if (recommendedId !== String(node?.recommendedId || '')) patch.recommendedId = recommendedId;
  if (question !== String(node?.question || '')) {
    const title = `向你提问：${question}`.slice(0, 60);
    if (title !== String(node?.title || '')) patch.title = title;
  }
  return { ok: true, patch };
}

/** 该 agent 是否已被独立 review/verify 节点覆盖（含 targetId 或依赖关系）。 */
export function hasReviewCoverage(tasks, nodeId) {
  return (Array.isArray(tasks) ? tasks : []).some((node) => {
    if (node?.kind !== 'review' && node?.kind !== 'verify') return false;
    if (node.params?.targetId === nodeId) return true;
    return (node.dependencies || []).includes(nodeId);
  });
}

export function canAddReview(tasks, node) {
  return Boolean(node?.kind === 'agent' && !node.reviewer && !hasReviewCoverage(tasks, node.id));
}

/** 选第一个可加独立复核的 agent 节点（无 reviewer、没有独立 review/verify 依赖它）。 */
export function pickReviewTarget(tasks, _models = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  return list.find((node) => canAddReview(list, node)) || null;
}

export function addDiscussionOp(draft, models) {
  const list = Array.isArray(models) ? models : [];
  if (list.length < 2) return null;
  const roles = ['proposer', 'red-team', 'participant'];
  const participants = list.slice(0, 3).map((item, index) => ({
    harnessId: item.id,
    role: roles[index] || 'participant',
  }));
  return {
    op: 'addDiscussion',
    title: '讨论/圆桌',
    topic: String(draft?.title || draft?.prompt || '讨论主题').slice(0, 500),
    participants,
    from: flowTailIds(draft?.graph?.tasks),
    maxRounds: 2,
    minRounds: 1,
    consensus: { strategy: 'all', quorum: 0, untilField: 'continue' },
  };
}

export function addParallelOp(draft, models) {
  const list = Array.isArray(models) ? models : [];
  if (list.length < 2) return null;
  return {
    op: 'addParallelGroup',
    title: '并行组',
    participants: list.slice(0, 2).map((item) => ({ harnessId: item.id, title: '', prompt: '' })),
    aggregate: true,
    synthesizerHarness: list[0].id,
    instruction: String(draft?.title || draft?.prompt || '').slice(0, 1000),
    connectFrom: flowTailIds(draft?.graph?.tasks),
  };
}

export function budgetSummaryParts(budget) {
  if (!budget || typeof budget !== 'object') return [];
  const limits = budget.limits && typeof budget.limits === 'object' ? budget.limits : {};
  const parts = [];
  if (limits.maxTokens !== null && limits.maxTokens !== undefined) parts.push(`${limits.maxTokens} tokens`);
  if (limits.maxCostUsd !== null && limits.maxCostUsd !== undefined) parts.push(`$${limits.maxCostUsd}`);
  return parts;
}

export function moduleText(draft) {
  const rationale = draft?.rationale || {};
  const ids =
    Array.isArray(rationale.modules) && rationale.modules.length
      ? rationale.modules
      : rationale.moduleId
        ? [rationale.moduleId]
        : [];
  const names = ids.map((id) => MODULE_LABEL[id] || '').filter(Boolean);
  if (names.length) return names.join(' + ');
  const planner = draft?.planner?.mode;
  if (planner === 'template') return '模板';
  if (planner === 'blank') return '空白草稿';
  return '自定义计划';
}
