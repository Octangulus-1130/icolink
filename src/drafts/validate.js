/* eslint-disable complexity, max-lines-per-function -- 草稿图校验按节点类型逐项检查，单函数便于对照契约错误码。 */
import {
  BASE_NODE_KINDS,
  COMPOSITE_KINDS,
  DRAFT_LIMITS,
  NODE_ID_RE,
  PANEL_ROLES,
  PHASE_GATED_KINDS,
  RESERVED_NODE_IDS,
  normalizeDraft,
  normalizeNode,
  validateDraftShape,
} from './schema.js';
import { expandComposites } from './expand.js';
import { isSafePattern } from '../task-graph/schema.js';

const MAX_PROBLEMS = 12;

function add(problems, code, message, nodeId = '') {
  if (problems.length < 64) problems.push({ code, message, ...(nodeId ? { nodeId } : {}) });
}

function isReserved(id) {
  return id.startsWith('__') || RESERVED_NODE_IDS.has(id);
}

/** 复合块参数的原值边界：normalize 会夹紧，必须在归一前抓住越界输入。 */
function validateRawCompositeBounds(rawTasks, problems) {
  if (!Array.isArray(rawTasks)) return;
  for (const raw of rawTasks) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' ? raw.id : '';
    const params = raw.params && typeof raw.params === 'object' ? raw.params : {};
    if (raw.kind === 'panel') {
      if (
        !Array.isArray(params.participants) ||
        params.participants.length < 2 ||
        params.participants.length > 8
      ) {
        add(problems, 'panel_participants_invalid', '讨论参与者必须是 2–8 人', id);
      }
      if (params.maxRounds !== undefined) {
        const v = Number(params.maxRounds);
        if (!Number.isInteger(v) || v < 1 || v > 5)
          add(problems, 'panel_rounds_invalid', '讨论轮数必须是 1–5', id);
      }
      if (params.minRounds !== undefined) {
        const v = Number(params.minRounds);
        const max = Number(params.maxRounds) || 2;
        if (!Number.isInteger(v) || v < 1 || v > Math.max(1, max)) {
          add(problems, 'panel_rounds_invalid', '最小轮数必须不超过最大轮数', id);
        }
      }
      if (!params.topic || typeof params.topic !== 'string' || !params.topic.trim()) {
        add(problems, 'panel_topic_required', '讨论需要一个主题', id);
      }
      const roles = Array.isArray(params.participants) ? params.participants : [];
      for (const p of roles) {
        if (p && typeof p === 'object' && p.role !== undefined && !PANEL_ROLES.includes(p.role)) {
          add(problems, 'panel_role_invalid', `讨论角色不合法：${String(p.role).slice(0, 20)}`, id);
        }
      }
      const strategy = params.consensus?.strategy || 'all';
      if (strategy === 'quorum') {
        const q = Number(params.consensus?.quorum);
        if (!Number.isInteger(q) || q < 2 || q > Math.max(2, roles.length)) {
          add(problems, 'panel_quorum_invalid', 'quorum 必须介于 2 与参与者人数之间', id);
        }
      }
    }
    if (raw.kind === 'parallel') {
      if (
        !Array.isArray(params.participants) ||
        params.participants.length < 2 ||
        params.participants.length > 8
      ) {
        add(problems, 'parallel_participants_invalid', '并行组参与者必须是 2–8 人', id);
      }
    }
    if (raw.kind === 'review') {
      const max = Number(params.maxRevisions ?? 1);
      if (!Number.isInteger(max) || max < 0 || max > 3) {
        add(problems, 'draft_invalid', '复核修订轮数必须是 0–3', id);
      }
    }
    if (raw.kind === 'loop') {
      const max = Number(params.maxIterations ?? 2);
      if (!Number.isInteger(max) || max < 1 || max > 5)
        add(problems, 'loop_rounds_invalid', '循环次数必须是 1–5', id);
      const min = Number(params.minIterations ?? 1);
      if (!Number.isInteger(min) || min < 1 || min > Math.max(1, max)) {
        add(problems, 'loop_rounds_invalid', '最小循环次数不合法', id);
      }
      const body = Array.isArray(params.body?.tasks) ? params.body.tasks : [];
      if (!body.length || body.length > 8) add(problems, 'loop_body_invalid', '循环体需要 1–8 个节点', id);
      for (const item of body) {
        if (!item || typeof item !== 'object') continue;
        if (['loop', 'panel', 'parallel'].includes(item.kind)) {
          add(problems, 'loop_nested_unsupported', '循环体内不允许嵌套 loop/panel/parallel', id);
        }
        if (!BASE_NODE_KINDS.includes(item.kind) && !['review', 'aggregate'].includes(item.kind)) {
          add(problems, 'loop_body_invalid', `循环体不支持节点类型 ${String(item.kind).slice(0, 20)}`, id);
        }
      }
    }
    if (raw.kind === 'aggregate') {
      const mode = params.mode || 'all';
      if (!['all', 'any', 'quorum'].includes(mode))
        add(problems, 'aggregate_mode_invalid', '汇总模式不合法', id);
      if (mode === 'quorum') {
        const q = Number(params.quorum);
        if (!Number.isInteger(q) || q < 2 || q > 32)
          add(problems, 'aggregate_quorum_invalid', '汇总 quorum 不合法', id);
      }
    }
    if (raw.kind === 'trigger') {
      const type = raw.trigger?.type || 'manual';
      if (type !== 'manual') {
        add(
          problems,
          'trigger_type_phase_gated',
          `Phase 1 仅支持 manual 触发器：${String(type).slice(0, 20)}`,
          id,
        );
      }
      if (raw.trigger?.secret !== undefined) {
        add(problems, 'draft_invalid', '密钥不允许写入草稿', id);
      }
      if (
        raw.trigger?.type === undefined &&
        raw.trigger &&
        typeof raw.trigger === 'object' &&
        raw.trigger.enabled === true
      ) {
        // manual + enabled 合法，仅记录
      }
    }
  }
}

/** 归一化后的 Draft 图结构校验。 */
export function validateDraftGraph(tasks, { harnessIds = [], rawTasks = null, skipExpand = false } = {}) {
  const problems = [];
  const list = Array.isArray(tasks) ? tasks : [];
  validateRawCompositeBounds(rawTasks, problems);
  if (!list.length) {
    add(problems, 'draft_empty', '草稿图是空的');
    return { ok: false, code: 'draft_empty', problems: problems.slice(0, MAX_PROBLEMS) };
  }
  if (list.length > DRAFT_LIMITS.maxNodes) add(problems, 'draft_too_many_nodes', '草稿节点不能超过 32 个');
  let edges = 0;
  for (const node of list) edges += Array.isArray(node.dependencies) ? node.dependencies.length : 0;
  if (edges > DRAFT_LIMITS.maxEdges) add(problems, 'draft_too_many_edges', '草稿依赖边不能超过 96 条');

  const byId = new Map();
  for (const node of list) {
    const id = String(node.id || '');
    if (isReserved(id)) add(problems, 'draft_id_reserved', `节点 id 是保留名：${id}`, id);
    else if (!NODE_ID_RE.test(id))
      add(problems, 'draft_id_invalid', `节点 id 不合法：${id.slice(0, 40)}`, id);
    if (id && byId.has(id)) add(problems, 'draft_id_duplicate', `节点 id 重复：${id}`, id);
    if (id) byId.set(id, node);
    const kind = node.kind;
    if (PHASE_GATED_KINDS.includes(kind)) {
      add(problems, 'logical_node_phase_gated', `节点类型 ${kind} 在 Phase 3 才启用`, id);
    } else if (!BASE_NODE_KINDS.includes(kind) && !COMPOSITE_KINDS.includes(kind) && kind !== 'trigger') {
      add(problems, 'draft_node_kind_invalid', `未知节点类型：${String(kind).slice(0, 24)}`, id);
    }
    if (node.when?.field) {
      add(problems, 'logical_node_phase_gated', 'when.field 字段条件在 Phase 3 才启用', id);
    }
    if (kind === 'trigger' && node.trigger?.type && node.trigger.type !== 'manual') {
      add(problems, 'trigger_type_phase_gated', 'Phase 1 仅支持 manual 触发器', id);
    }
  }

  const triggers = list.filter((n) => n.kind === 'trigger');
  if (triggers.length > 1) add(problems, 'trigger_multiple', '每份草稿最多一个 trigger 节点', triggers[1].id);
  for (const trig of triggers) {
    if ((trig.dependencies || []).length)
      add(problems, 'trigger_has_input', 'trigger 必须是起点（无入边）', trig.id);
    const hasOut = list.some((n) => n.id !== trig.id && (n.dependencies || []).includes(trig.id));
    if (!hasOut) add(problems, 'trigger_no_output', 'trigger 至少要连出一个节点', trig.id);
  }

  // 依赖引用 / 自环 / 悬空
  for (const node of list) {
    for (const dep of node.dependencies || []) {
      if (dep === node.id) add(problems, 'draft_self_loop', `节点 ${node.id} 依赖了自己`, node.id);
      else if (!byId.has(dep))
        add(problems, 'draft_dangling_ref', `节点 ${node.id} 依赖了不存在的节点 ${dep}`, node.id);
    }
    if (node.when?.ref) {
      if (!byId.has(node.when.ref))
        add(problems, 'draft_dangling_ref', `条件引用了不存在的节点 ${node.when.ref}`, node.id);
      else if (!(node.dependencies || []).includes(node.when.ref)) {
        add(problems, 'draft_dangling_ref', `条件依赖 ${node.when.ref} 没有出现在依赖中`, node.id);
      }
    }
    if (node.branch?.ref) {
      const cond = byId.get(node.branch.ref);
      if (!cond) add(problems, 'draft_dangling_ref', `分支引用了不存在的条件 ${node.branch.ref}`, node.id);
      else if (cond.kind !== 'condition')
        add(problems, 'draft_dangling_ref', `分支来源 ${node.branch.ref} 不是条件节点`, node.id);
      if (!(node.dependencies || []).includes(node.branch.ref)) {
        add(problems, 'draft_dangling_ref', `分支依赖 ${node.branch.ref} 没有出现在依赖中`, node.id);
      }
    }
  }

  // 环检测（三色 DFS）
  const color = new Map();
  const stack = [];
  let cycle = null;
  const dfs = (id) => {
    if (cycle) return;
    color.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    for (const dep of node?.dependencies || []) {
      if (!byId.has(dep)) continue;
      const c = color.get(dep) || 0;
      if (c === 1) {
        const at = stack.indexOf(dep);
        cycle = stack.slice(at >= 0 ? at : 0).concat(dep);
        return;
      }
      if (c === 0) dfs(dep);
      if (cycle) return;
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const node of list) if (!color.get(node.id)) dfs(node.id);
  if (cycle) add(problems, 'draft_cycle', `图中存在环：${cycle.join(' → ')}`, cycle[0]);

  // 节点级规则
  for (const node of list) {
    const id = node.id;
    if (node.kind === 'agent') {
      if (!node.description) add(problems, 'draft_invalid', '任务节点缺少说明', id);
      if (node.branch && node.when) add(problems, 'draft_invalid', '分支与直接条件只能二选一', id);
      if (node.when && !['contains', 'notContains', 'equals', 'matches'].includes(node.when.op)) {
        add(problems, 'draft_invalid', 'when 算子不合法', id);
      }
      if (node.when?.op === 'matches' && node.when.value) {
        if (!isSafePattern(node.when.value)) add(problems, 'draft_invalid', 'when 正则不安全或过长', id);
        try {
          new RegExp(node.when.value, 'u');
        } catch {
          add(problems, 'draft_invalid', 'when 正则不合法', id);
        }
      }
      if (
        node.reviewer &&
        node.reviewer === node.assignedHarness &&
        (node.reviewPolicy?.independence || 'different-harness') === 'different-harness'
      ) {
        add(problems, 'review_not_independent', '复核者不能与被复核任务使用同一个 Harness', id);
      }
    } else if (node.kind === 'condition') {
      if ((node.dependencies || []).length !== 1)
        add(problems, 'draft_invalid', '条件节点只能有一个上游', id);
      else if (byId.get(node.dependencies[0])?.kind !== 'agent') {
        add(problems, 'draft_invalid', '条件节点的上游必须是任务', id);
      }
      if (!node.condition?.value) add(problems, 'draft_invalid', '条件节点缺少匹配内容', id);
      if (node.condition?.op === 'matches') {
        if (!isSafePattern(node.condition.value || '')) {
          add(problems, 'draft_invalid', '条件正则不安全或过长', id);
        }
        try {
          new RegExp(node.condition.value || '', 'u');
        } catch {
          add(problems, 'draft_invalid', '条件正则不合法', id);
        }
      }
    } else if (node.kind === 'verify') {
      if ((node.dependencies || []).length !== 1)
        add(problems, 'draft_invalid', '验证节点只能有一个上游', id);
      else {
        const up = byId.get(node.dependencies[0]);
        if (!up || up.kind !== 'agent') add(problems, 'draft_invalid', '验证节点的上游必须是任务', id);
        else {
          if (up.reviewer) add(problems, 'draft_review_conflict', '任务已有复核者，不能再挂验证节点', id);
          if (node.assignedHarness && up.assignedHarness === node.assignedHarness) {
            add(problems, 'review_not_independent', '验证者与上游任务使用同一个 Harness', id);
          }
        }
      }
      if (!node.assignedHarness) add(problems, 'draft_invalid', '验证节点需要指定验证者', id);
    } else if (node.kind === 'join') {
      if ((node.dependencies || []).length < 2)
        add(problems, 'draft_invalid', '汇合节点至少需要两个上游', id);
      if (
        node.joinMode === 'quorum' &&
        Number(node.joinCount) > Math.max(2, (node.dependencies || []).length)
      ) {
        add(problems, 'draft_invalid', '汇合成功数超过上游数量', id);
      }
    } else if (node.kind === 'panel') {
      const p = node.params;
      if (!p.topic) add(problems, 'panel_topic_required', '讨论需要一个主题', id);
      if (p.participants.length < 2 || p.participants.length > 8) {
        add(problems, 'panel_participants_invalid', '讨论参与者必须是 2–8 人', id);
      }
      for (const participant of p.participants) {
        if (!PANEL_ROLES.includes(participant.role))
          add(problems, 'panel_role_invalid', '讨论角色不合法', id);
        if (!participant.harnessId && !p.autoAssign) {
          add(problems, 'panel_participants_invalid', '参与者尚未指定 Harness（或设置 autoAssign）', id);
        }
      }
      if (p.maxRounds < 1 || p.maxRounds > 5) add(problems, 'panel_rounds_invalid', '讨论轮数必须是 1–5', id);
      if (p.minRounds < 1 || p.minRounds > p.maxRounds)
        add(problems, 'panel_rounds_invalid', '最小轮数不合法', id);
      if (p.consensus.strategy === 'quorum') {
        if (p.consensus.quorum < 2 || p.consensus.quorum > p.participants.length) {
          add(problems, 'panel_quorum_invalid', 'quorum 必须介于 2 与参与者人数之间', id);
        }
      }
      if (p.consensus.strategy === 'judge' && harnessIds.length) {
        const used = new Set(p.participants.map((x) => x.harnessId).filter(Boolean));
        if (!harnessIds.some((h) => !used.has(h))) {
          add(problems, 'panel_judge_not_independent', '讨论裁判必须与所有参与者使用不同的 Harness', id);
        }
      }
    } else if (node.kind === 'parallel') {
      const p = node.params;
      if (p.participants.length < 2 || p.participants.length > 8) {
        add(problems, 'parallel_participants_invalid', '并行组参与者必须是 2–8 人', id);
      }
    } else if (node.kind === 'review') {
      const targetId = node.params.targetId || (node.dependencies.length === 1 ? node.dependencies[0] : '');
      const target = byId.get(targetId);
      if (!target || target.kind !== 'agent') {
        add(problems, 'draft_review_conflict', '复核目标必须是任务节点', id);
      } else {
        if (target.reviewer) add(problems, 'draft_review_conflict', '任务已有复核者', id);
        if (
          list.some(
            (n) =>
              n.id !== id &&
              n.kind === 'review' &&
              (n.params.targetId || (n.dependencies.length === 1 ? n.dependencies[0] : '')) === targetId,
          )
        ) {
          add(problems, 'draft_review_conflict', '同一任务挂了多个复核', id);
        }
        if (list.some((n) => n.kind === 'verify' && n.dependencies?.[0] === targetId)) {
          add(problems, 'draft_review_conflict', '任务同时有验证节点与复核', id);
        }
        const reviewer = node.params.reviewerHarness;
        const independence = node.params.independence;
        if (
          reviewer &&
          reviewer === target.assignedHarness &&
          ['different-harness', 'different-provider', 'different-family'].includes(independence)
        ) {
          add(problems, 'review_not_independent', '复核者不能与被复核任务使用同一个 Harness', id);
        } else if (reviewer && ['different-provider', 'different-family'].includes(independence)) {
          add(problems, 'review_not_independent', '缺少 provider/family 元数据，无法证明复核独立性', id);
        }
      }
    } else if (node.kind === 'loop') {
      const p = node.params;
      if (p.maxIterations < 1 || p.maxIterations > 5)
        add(problems, 'loop_rounds_invalid', '循环次数必须是 1–5', id);
      if (!p.body.tasks.length) add(problems, 'loop_body_invalid', '循环体不能为空', id);
      if (p.body.tasks.length > 8) add(problems, 'loop_body_invalid', '循环体不能超过 8 个节点', id);
      for (const inner of p.body.tasks) {
        if (['loop', 'panel', 'parallel'].includes(inner.kind)) {
          add(problems, 'loop_nested_unsupported', '循环体内不允许嵌套 loop/panel/parallel', id);
        }
      }
      const innerById = new Map();
      for (const inner of p.body.tasks) {
        if (innerById.has(inner.id)) add(problems, 'loop_body_invalid', '循环体内节点 id 重复', id);
        innerById.set(inner.id, inner);
      }
      for (const inner of p.body.tasks) {
        for (const dep of inner.dependencies || []) {
          if (dep === inner.id || !innerById.has(dep)) {
            add(problems, 'loop_body_invalid', '循环体内存在自环或悬空依赖', id);
          }
        }
        if (inner.when?.ref && !innerById.has(inner.when.ref)) {
          add(problems, 'loop_body_invalid', '循环体内 when 引用了不存在的节点', id);
        }
        if (inner.branch?.ref && !innerById.has(inner.branch.ref)) {
          add(problems, 'loop_body_invalid', '循环体内 branch 引用了不存在的节点', id);
        }
      }
      const untilNode = innerById.get(p.until.refId);
      const untilHasDependents =
        untilNode &&
        p.body.tasks.some((n) => n.id !== untilNode.id && (n.dependencies || []).includes(untilNode.id));
      if (!untilNode || untilHasDependents) {
        add(problems, 'loop_until_invalid', 'until 必须引用循环体的出口节点', id);
      }
    } else if (node.kind === 'aggregate') {
      if (!(node.dependencies || []).length)
        add(problems, 'aggregate_no_inputs', '汇总主持至少需要一个上游', id);
      if (node.params.mode === 'quorum' && node.params.quorum < 2) {
        add(problems, 'aggregate_quorum_invalid', '汇总 quorum 必须 ≥ 2', id);
      }
    } else if (node.kind === 'input' || node.kind === 'output') {
      if (!(node.files || []).length) add(problems, 'draft_invalid', '文件节点缺少文件', id);
    } else if (node.kind === 'subflow') {
      if (!node.templateId) add(problems, 'draft_invalid', '子工作流缺少模板', id);
    }
  }

  let expanded = null;
  if (
    !skipExpand &&
    !problems.some((p) => ['draft_empty', 'draft_too_many_nodes', 'draft_cycle'].includes(p.code))
  ) {
    const res = expandComposites(list, { harnessIds, problems: [] });
    for (const problem of res.problems) add(problems, problem.code, problem.message, problem.nodeId || '');
    expanded = res;
  }
  const unique = [];
  const seenCodes = new Set();
  for (const p of problems) {
    const key = `${p.code}:${p.nodeId || ''}:${p.message}`;
    if (seenCodes.has(key)) continue;
    seenCodes.add(key);
    unique.push(p);
  }
  const code = unique[0]?.code || '';
  return {
    ok: unique.length === 0,
    code,
    problems: unique.slice(0, MAX_PROBLEMS),
    ...(expanded ? { expanded } : {}),
  };
}

/** 对尚未保存的原始输入做归一 + 校验（保留原始参数边界检查）。 */
export function validateRawDraft(raw, options = {}) {
  const draft = normalizeDraft(raw, options);
  const rawTasks = Array.isArray(raw?.graph?.tasks) ? raw.graph.tasks : null;
  const graphCheck = validateDraftGraph(draft.graph.tasks, {
    harnessIds: options.harnessIds || [],
    rawTasks,
  });
  return { draft, ...graphCheck };
}

export { normalizeNode, validateDraftShape };
