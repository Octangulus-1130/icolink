/* eslint-disable complexity, max-lines-per-function -- 结构改图按 op 类型逐项校验与落盘，集中一处便于核对原子性。 */
import { normalizeLimits, normalizePolicy } from '../budget.js';
import { COMPOSITE_KINDS, LOGICAL_KINDS, NODE_ID_RE, RESERVED_NODE_IDS } from '../drafts/schema.js';
import { normalizeNode, DRAFT_LIMITS } from '../drafts/schema.js';

const ALLOWED_OPS = new Set([
  'addNode',
  'updateNode',
  'removeNode',
  'addEdge',
  'removeEdge',
  'addParallelGroup',
  'addIteration',
  'addReview',
  'addDiscussion',
  'updateParams',
  'updateBudget',
  'updateTrigger',
  'updateLayout',
]);

const FORBIDDEN_NODE_KEYS = new Set([
  'confirmedRevision',
  'confirmedHash',
  'confirmedAt',
  'confirmedBy',
  'confirmations',
  'consumedByRunId',
  'consumedByRunIds',
  'runClaim',
  'abandonedAt',
  'fullAccess',
  'acknowledgeFullAccess',
  'secret',
  'target',
  'threadId',
  'permissions',
  'imports',
  'dependsOnRuns',
  'rawScript',
  'eval',
]);

const UPDATE_KEYS = new Set([
  'title',
  'description',
  'assignedHarness',
  'reviewer',
  'reviewPolicy',
  'retryPolicy',
  'when',
  'requires',
  'expectedOutput',
  'inputArtifacts',
  'files',
  'condition',
  'branch',
  'joinMode',
  'joinCount',
  'templateId',
  'params',
  'position',
]);

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function collectForbidden(value, problems, path = '') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectForbidden(item, problems, `${path}[${index}]`));
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      problems.push(`${path}${path ? '.' : ''}${key}`);
      continue;
    }
    if (FORBIDDEN_NODE_KEYS.has(key)) problems.push(`${path}${path ? '.' : ''}${key}`);
    else if (item && typeof item === 'object')
      collectForbidden(item, problems, `${path}${path ? '.' : ''}${key}`);
  }
}

function hasCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const color = new Map();
  const visit = (id) => {
    color.set(id, 1);
    for (const dep of byId.get(id)?.dependencies || []) {
      if (!byId.has(dep)) continue;
      if (color.get(dep) === 1) return true;
      if (!color.get(dep) && visit(dep)) return true;
    }
    color.set(id, 2);
    return false;
  };
  for (const task of tasks) if (!color.get(task.id) && visit(task.id)) return true;
  return false;
}

function nextNodeId(tasks, prefix = 'n') {
  let n = 1;
  const used = new Set(tasks.map((t) => t.id));
  while (used.has(`${prefix}${n}`) && n < 999) n += 1;
  return `${prefix}${n}`;
}

function applyOneOp(state, op, ctx) {
  const { tasks } = state;
  const kind = op?.op;
  if (!ALLOWED_OPS.has(kind)) {
    return fail('patch_unsupported', `不支持的改图操作：${String(kind).slice(0, 30)}`);
  }
  if (kind === 'addNode') {
    const raw = op.node;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail('patch_invalid', 'addNode 缺少 node');
    const forbidden = [];
    collectForbidden(raw, forbidden);
    if (forbidden.length)
      return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`, { problems: forbidden });
    const nodeKind = typeof raw.kind === 'string' ? raw.kind : 'agent';
    if (!LOGICAL_KINDS.includes(nodeKind))
      return fail('patch_invalid', `不支持的节点类型：${nodeKind.slice(0, 24)}`);
    const id = typeof raw.id === 'string' && raw.id ? raw.id : nextNodeId(tasks, 'n');
    if (!NODE_ID_RE.test(id) || id.startsWith('__') || RESERVED_NODE_IDS.has(id)) {
      return fail('patch_invalid', '节点 id 不合法或为保留名');
    }
    if (tasks.some((t) => t.id === id)) return fail('patch_invalid', `节点 id 重复：${id}`);
    if (tasks.length >= DRAFT_LIMITS.maxNodes) return fail('patch_too_large', '节点数超过 32 上限');
    const existing = new Set(tasks.map((t) => t.id));
    for (const dep of raw.dependencies || []) {
      if (!existing.has(dep)) return fail('patch_dangling_ref', `依赖的节点不存在：${dep}`);
    }
    const normalized = normalizeNode({ ...raw, id }, tasks.length);
    if (op.index !== undefined && Number.isInteger(op.index) && op.index >= 0) {
      tasks.splice(Math.min(op.index, tasks.length), 0, normalized);
    } else tasks.push(normalized);
    return { ok: true };
  }
  if (kind === 'updateNode') {
    const target = tasks.find((t) => t.id === op.id);
    if (!target) return fail('patch_invalid', `节点不存在：${String(op.id || '').slice(0, 40)}`);
    const patch = op.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      return fail('patch_invalid', 'updateNode 缺少 patch');
    const forbidden = [];
    collectForbidden(patch, forbidden);
    if (forbidden.length)
      return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`, { problems: forbidden });
    for (const key of Object.keys(patch)) {
      if (key === 'kind' || key === 'id' || key === 'dependencies') {
        return fail('patch_field_forbidden', `updateNode 不允许修改 ${key}`);
      }
      if (!UPDATE_KEYS.has(key)) return fail('patch_unsupported', `updateNode 不支持字段 ${key}`);
    }
    if (patch.params !== undefined) {
      if (!COMPOSITE_KINDS.includes(target.kind)) return fail('patch_invalid', '只有复合块支持 params');
    }
    Object.assign(target, clone(patch));
    return { ok: true };
  }
  if (kind === 'removeNode') {
    const index = tasks.findIndex((t) => t.id === op.id);
    if (index === -1) return fail('patch_invalid', `节点不存在：${String(op.id || '').slice(0, 40)}`);
    const target = tasks[index];
    const others = tasks.filter((t) => t.id !== target.id);
    const referencedBy = others.filter((t) => (t.dependencies || []).includes(target.id));
    const semanticRefs = others.filter(
      (t) =>
        t.branch?.ref === target.id ||
        t.when?.ref === target.id ||
        (t.kind === 'review' && (t.params?.targetId === target.id || (t.dependencies || []).length === 1)) ||
        (t.kind === 'loop' && t.params?.until?.refId === target.id),
    );
    if (op.cascade === false) {
      if (
        referencedBy.length ||
        others.some((t) => t.branch?.ref === target.id || t.when?.ref === target.id)
      ) {
        return fail('patch_dangling_ref', '节点仍被其它节点引用');
      }
      if (semanticRefs.some((t) => t.kind === 'review' || t.kind === 'loop')) {
        return fail('patch_reference_conflict', '复合块参数仍引用该节点');
      }
    } else {
      const blocking = others.filter(
        (t) =>
          (t.kind === 'review' &&
            (t.params?.targetId === target.id ||
              ((t.dependencies || []).length === 1 && (t.dependencies || [])[0] === target.id))) ||
          (t.kind === 'loop' &&
            (t.params?.until?.refId === target.id ||
              (t.params?.body?.tasks || []).some((x) => x.id === target.id))),
      );
      if (blocking.length) return fail('patch_reference_conflict', '复合块仍引用被删除节点');
      for (const other of others) {
        if ((other.dependencies || []).includes(target.id)) {
          other.dependencies = other.dependencies.filter((d) => d !== target.id);
        }
        if (other.branch?.ref === target.id) other.branch = null;
        if (other.when?.ref === target.id) other.when = null;
      }
    }
    tasks.splice(index, 1);
    return { ok: true };
  }
  if (kind === 'addEdge') {
    const from = tasks.find((t) => t.id === op.from);
    const to = tasks.find((t) => t.id === op.to);
    if (!from || !to) return fail('patch_invalid', 'addEdge 端点不存在');
    if (from.id === to.id) return fail('patch_invalid', '不能自环');
    const edgeKind = op.kind || 'dep';
    if (!['dep', 'branch-true', 'branch-false'].includes(edgeKind))
      return fail('patch_invalid', '未知边类型');
    if (edgeKind !== 'dep') {
      if (from.kind !== 'condition' || to.kind !== 'agent')
        return fail('patch_invalid', '分支边只能从 condition 指向 agent');
      to.branch = { ref: from.id, matches: edgeKind === 'branch-true' };
    }
    if (
      ['verify', 'condition', 'output'].includes(to.kind) &&
      (to.dependencies || []).length &&
      !(to.dependencies || []).includes(from.id)
    ) {
      return fail('patch_port_limit', '单入节点已有上游');
    }
    if (!(to.dependencies || []).includes(from.id)) to.dependencies = [...(to.dependencies || []), from.id];
    if (hasCycle(tasks)) return fail('patch_invalid', '加边后形成环');
    return { ok: true };
  }
  if (kind === 'removeEdge') {
    const to = tasks.find((t) => t.id === op.to);
    if (!to) return fail('patch_invalid', 'removeEdge 终点不存在');
    const had = (to.dependencies || []).includes(op.from);
    const branch = to.branch?.ref === op.from;
    if (!had && !branch) return fail('patch_invalid', '边不存在');
    to.dependencies = (to.dependencies || []).filter((d) => d !== op.from);
    if (branch) to.branch = null;
    return { ok: true };
  }
  if (kind === 'addParallelGroup') {
    const participants = Array.isArray(op.participants) ? op.participants.slice(0, 8) : [];
    if (participants.length < 2 || participants.length > 8)
      return fail('patch_invalid', '并行组需要 2–8 个参与者');
    const id = typeof op.id === 'string' && op.id ? op.id : nextNodeId(tasks, 'par');
    if (tasks.some((t) => t.id === id)) return fail('patch_invalid', '节点 id 重复');
    const connectsFrom = Array.isArray(op.connectFrom) ? op.connectFrom : op.from ? [op.from] : [];
    for (const dep of connectsFrom)
      if (!tasks.some((t) => t.id === dep)) return fail('patch_dangling_ref', 'connectFrom 节点不存在');
    const node = normalizeNode(
      {
        id,
        kind: 'parallel',
        title: op.title || '并行组',
        dependencies: connectsFrom,
        params: {
          participants: participants.map((p) => ({
            harnessId: p.harnessId || '',
            title: p.title || '',
            prompt: p.prompt || '',
          })),
          aggregate: op.aggregate !== false,
          synthesizerHarness: op.synthesizerHarness || '',
          instruction: op.instruction || '',
        },
      },
      tasks.length,
    );
    tasks.push(node);
    const connectTo = Array.isArray(op.connectTo) ? op.connectTo : [];
    for (const targetId of connectTo) {
      const target = tasks.find((t) => t.id === targetId);
      if (!target) return fail('patch_dangling_ref', 'connectTo 节点不存在');
      target.dependencies = [...new Set([...(target.dependencies || []), id])];
    }
    if (hasCycle(tasks)) return fail('patch_invalid', '加边后形成环');
    return { ok: true };
  }
  if (kind === 'addIteration') {
    if (!(Number(op.maxIterations) >= 1 && Number(op.maxIterations) <= 5))
      return fail('patch_invalid', 'maxIterations 必须是 1–5');
    const id = typeof op.id === 'string' && op.id ? op.id : nextNodeId(tasks, 'loop');
    if (tasks.some((t) => t.id === id)) return fail('patch_invalid', '节点 id 重复');
    let bodyTasks = [];
    if (Array.isArray(op.targetNodeIds) && op.targetNodeIds.length) {
      const moved = new Set(op.targetNodeIds);
      bodyTasks = tasks.filter((t) => moved.has(t.id));
      if (!bodyTasks.length) return fail('patch_invalid', 'targetNodeIds 没有匹配节点');
      state.tasks = tasks.filter((t) => !moved.has(t.id));
      const movedIds = new Set(bodyTasks.map((t) => t.id));
      for (const t of bodyTasks) t.dependencies = (t.dependencies || []).filter((d) => movedIds.has(d));
    } else if (op.body?.tasks && Array.isArray(op.body.tasks)) {
      bodyTasks = op.body.tasks;
    } else {
      return fail('patch_invalid', 'addIteration 需要 body 或 targetNodeIds');
    }
    if (bodyTasks.length < 1 || bodyTasks.length > 8) return fail('patch_invalid', '循环体需要 1–8 个节点');
    if (bodyTasks.some((t) => ['loop', 'panel', 'parallel'].includes(t.kind)))
      return fail('patch_invalid', '循环体不支持嵌套');
    const node = normalizeNode(
      {
        id,
        kind: 'loop',
        title: op.title || '有界迭代',
        dependencies: Array.isArray(op.from) ? op.from : [],
        params: {
          maxIterations: Number(op.maxIterations),
          until: op.until || {
            refId: bodyTasks[bodyTasks.length - 1].id,
            op: 'contains',
            value: 'PASS',
            negate: true,
          },
          body: { tasks: bodyTasks },
        },
      },
      state.tasks.length,
    );
    state.tasks.push(node);
    for (const toId of Array.isArray(op.to) ? op.to : []) {
      const target = state.tasks.find((t) => t.id === toId);
      if (target) target.dependencies = [...new Set([...(target.dependencies || []), id])];
    }
    if (hasCycle(state.tasks)) return fail('patch_invalid', '加边后形成环');
    return { ok: true };
  }
  if (kind === 'addReview') {
    const target = tasks.find((t) => t.id === op.targetId);
    if (!target || target.kind !== 'agent') return fail('patch_invalid', '复核目标必须是任务节点');
    if (target.reviewer) return fail('review_conflict', '任务已有复核者');
    if (
      tasks.some(
        (t) =>
          t.kind === 'review' && (t.params?.targetId === target.id || t.dependencies?.includes(target.id)),
      )
    ) {
      return fail('review_conflict', '任务已有复核');
    }
    if (tasks.some((t) => t.kind === 'verify' && t.dependencies?.includes(target.id))) {
      return fail('review_conflict', '任务已有验证节点');
    }
    const reviewer = typeof op.reviewerHarness === 'string' ? op.reviewerHarness.trim().slice(0, 40) : '';
    const independence = ['different-harness', 'different-provider', 'different-family'].includes(
      op.independence,
    )
      ? op.independence
      : 'different-harness';
    if (reviewer && reviewer === target.assignedHarness && independence === 'different-harness') {
      return fail('review_not_independent', '复核者不能与被复核任务使用同一个 Harness');
    }
    target.reviewer = reviewer || null;
    target.reviewPolicy = {
      maxRevisions: Math.max(0, Math.min(3, Number(op.maxRevisions ?? 1) || 0)),
      independence,
      independenceExplicit: true,
    };
    if (typeof op.instruction === 'string' && op.instruction.trim()) {
      target.description = `${target.description || ''}\n\n复核要求：${op.instruction.trim().slice(0, 1000)}`
        .trim()
        .slice(0, 4000);
    }
    return { ok: true };
  }
  if (kind === 'addDiscussion') {
    const rawParticipants = Array.isArray(op.participants) ? op.participants : [];
    const participants = rawParticipants.length
      ? rawParticipants.slice(0, 8)
      : (ctx.harnessIds || []).slice(0, 3).map((harnessId, i) => ({
          harnessId,
          role: i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant',
        }));
    if (participants.length < 2) return fail('patch_invalid', '讨论需要至少 2 个参与者');
    const id = typeof op.id === 'string' && op.id ? op.id : nextNodeId(tasks, 'panel');
    if (tasks.some((t) => t.id === id)) return fail('patch_invalid', '节点 id 重复');
    const node = normalizeNode(
      {
        id,
        kind: 'panel',
        title: op.title || '讨论/圆桌',
        dependencies: Array.isArray(op.from) ? op.from : [],
        params: {
          topic:
            typeof op.topic === 'string' && op.topic.trim()
              ? op.topic
              : (ctx.prompt || '讨论主题').slice(0, 500),
          participants,
          maxRounds: Number(op.maxRounds) || 2,
          minRounds: Number(op.minRounds) || 1,
          consensus: op.consensus || { strategy: 'all' },
          finalSynthesizer: op.finalSynthesizer || '',
          autoAssign: participants.some((p) => !p.harnessId),
        },
      },
      tasks.length,
    );
    tasks.push(node);
    for (const targetId of Array.isArray(op.connectTo) ? op.connectTo : []) {
      const target = tasks.find((t) => t.id === targetId);
      if (target) target.dependencies = [...new Set([...(target.dependencies || []), id])];
    }
    if (hasCycle(tasks)) return fail('patch_invalid', '加边后形成环');
    return { ok: true };
  }
  if (kind === 'updateParams') {
    if (op.scope === 'draft') {
      const params = op.params && typeof op.params === 'object' ? op.params : {};
      const keys = new Set(['title', 'promptTemplate', 'defaults']);
      for (const key of Object.keys(params)) {
        if (FORBIDDEN_NODE_KEYS.has(key)) return fail('patch_field_forbidden', `禁止修改字段：${key}`);
        if (!keys.has(key)) return fail('patch_unsupported', `草稿级 updateParams 不支持 ${key}`);
      }
      if (params.title !== undefined) state.draftFields.title = String(params.title).slice(0, 60);
      if (params.promptTemplate !== undefined)
        state.draftFields.promptTemplate = String(params.promptTemplate).slice(0, 8000);
      if (params.defaults && typeof params.defaults === 'object')
        state.draftFields.defaultsPatch = { ...params.defaults };
      return { ok: true };
    }
    if (op.scope === 'node') {
      const target = tasks.find((t) => t.id === op.nodeId);
      if (!target) return fail('patch_invalid', '节点不存在');
      if (!COMPOSITE_KINDS.includes(target.kind))
        return fail('patch_unsupported', '只有复合块支持 updateParams');
      if (!op.params || typeof op.params !== 'object' || Array.isArray(op.params))
        return fail('patch_invalid', '缺少 params');
      const forbidden = [];
      collectForbidden(op.params, forbidden);
      if (forbidden.length) return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`);
      target.params = { ...(target.params || {}), ...clone(op.params) };
      return { ok: true };
    }
    return fail('patch_invalid', 'updateParams scope 必须是 draft 或 node');
  }
  if (kind === 'updateBudget') {
    if (op.budget === null) {
      state.draftFields.budget = null;
      return { ok: true };
    }
    if (!op.budget || typeof op.budget !== 'object' || Array.isArray(op.budget))
      return fail('patch_invalid', 'budget 不合法');
    const limits = op.budget.limits;
    if (limits && typeof limits === 'object') {
      for (const value of Object.values(limits)) {
        if (value !== null && value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
          return fail('patch_invalid', '预算不能为负数');
        }
      }
    }
    const normalized = {
      policy: normalizePolicy(op.budget.policy, 'stop'),
      limits: normalizeLimits(limits || {}),
    };
    state.draftFields.budget = normalized;
    state.warnings.push({ code: 'budget_clamped', text: '预算已按全局上限夹紧' });
    return { ok: true };
  }
  if (kind === 'updateTrigger') {
    const forbidden = [];
    collectForbidden(op, forbidden);
    if (forbidden.length) return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`);
    const trigger = op.trigger && typeof op.trigger === 'object' ? op.trigger : null;
    if (!trigger) return fail('patch_invalid', '缺少 trigger');
    if (trigger.type !== undefined && trigger.type !== 'manual') {
      return fail('patch_invalid', 'trigger_type_phase_gated');
    }
    let node = op.nodeId ? tasks.find((t) => t.id === op.nodeId) : tasks.find((t) => t.kind === 'trigger');
    if (!node) {
      const id = op.nodeId || nextNodeId(tasks, 'trg');
      if (tasks.some((t) => t.id === id)) return fail('patch_invalid', '节点 id 重复');
      node = normalizeNode(
        { id, kind: 'trigger', title: '手动触发', trigger: { type: 'manual' } },
        tasks.length,
      );
      tasks.push(node);
    }
    if (node.kind !== 'trigger') return fail('patch_invalid', '目标不是 trigger 节点');
    node.trigger = { ...(node.trigger || {}), ...clone(trigger), type: 'manual' };
    return { ok: true };
  }
  if (kind === 'updateLayout') {
    const positions = op.positions && typeof op.positions === 'object' ? op.positions : {};
    for (const [id, pos] of Object.entries(positions)) {
      const node = tasks.find((t) => t.id === id);
      if (!node) {
        state.warnings.push({ code: 'node_isolated', text: `未知节点 ${id.slice(0, 40)}` });
        continue;
      }
      if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
        node.position = {
          x: Math.max(-100000, Math.min(100000, Math.round(Number(pos.x)))),
          y: Math.max(-100000, Math.min(100000, Math.round(pos.y))),
        };
      }
    }
    if (Array.isArray(op.collapsedBlocks)) {
      state.view = {
        ...(state.view || {}),
        collapsedBlocks: op.collapsedBlocks.filter((x) => typeof x === 'string').slice(0, 32),
      };
    }
    return { ok: true };
  }
  return fail('patch_unsupported', `不支持的改图操作：${kind}`);
}

/** 事务性应用 ops 到草稿深拷贝。 */
export function applyGraphOps(draft, ops, ctx = {}) {
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > 32) {
    return fail('patch_invalid', 'ops 数量必须是 1–32');
  }
  if (Buffer.byteLength(JSON.stringify(ops), 'utf8') > 64 * 1024) {
    return fail('patch_too_large', 'ops 体积超过 64KB');
  }
  const state = {
    tasks: clone(Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : []),
    draftFields: {
      title: draft?.title || '',
      promptTemplate: draft?.promptTemplate || '',
      budget: draft?.defaults?.budget ?? null,
      defaultsPatch: null,
    },
    warnings: [],
    view: null,
  };
  for (const op of ops) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return fail('patch_invalid', 'op 必须是对象');
    let result;
    try {
      result = applyOneOp(state, op, ctx);
    } catch (error) {
      return fail('patch_invalid', String(error?.message || error));
    }
    if (!result?.ok) return result;
  }
  if (!state.tasks.length) return fail('patch_invalid', '不能删除全部节点');
  return {
    ok: true,
    tasks: state.tasks,
    draftFields: state.draftFields,
    warnings: state.warnings,
    view: state.view,
  };
}

function nodeSummary(node) {
  return { id: node.id, kind: node.kind, title: node.title || '' };
}

export function diffDrafts(before, after, { agentCallsBefore = 0, agentCallsAfter = 0 } = {}) {
  const beforeTasks = Array.isArray(before?.graph?.tasks) ? before.graph.tasks : [];
  const afterTasks = Array.isArray(after?.graph?.tasks) ? after.graph.tasks : [];
  const beforeById = new Map(beforeTasks.map((n) => [n.id, n]));
  const afterById = new Map(afterTasks.map((n) => [n.id, n]));
  const added = afterTasks
    .filter((n) => !beforeById.has(n.id))
    .slice(0, 32)
    .map(nodeSummary);
  const removed = beforeTasks
    .filter((n) => !afterById.has(n.id))
    .slice(0, 32)
    .map(nodeSummary);
  const changed = [];
  const watch = [
    'title',
    'description',
    'assignedHarness',
    'reviewer',
    'reviewPolicy',
    'retryPolicy',
    'when',
    'branch',
    'params',
    'position',
    'condition',
    'joinMode',
    'joinCount',
    'files',
    'templateId',
  ];
  for (const node of afterTasks) {
    const prev = beforeById.get(node.id);
    if (!prev) continue;
    const fields = watch.filter(
      (key) => JSON.stringify(prev[key] ?? null) !== JSON.stringify(node[key] ?? null),
    );
    if (fields.length) {
      changed.push({
        id: node.id,
        kind: node.kind,
        title: node.title || '',
        before: Object.fromEntries(fields.map((k) => [k, prev[k] ?? null])),
        after: Object.fromEntries(fields.map((k) => [k, node[k] ?? null])),
        fields,
      });
    }
  }
  const edgesOf = (tasks) => {
    const set = new Map();
    for (const n of tasks) for (const d of n.dependencies || []) set.set(`${d}->${n.id}`, [d, n.id]);
    return set;
  };
  const beforeEdges = edgesOf(beforeTasks);
  const afterEdges = edgesOf(afterTasks);
  const edgesAdded = [...afterEdges.keys()].filter((k) => !beforeEdges.has(k)).map((k) => afterEdges.get(k));
  const edgesRemoved = [...beforeEdges.keys()]
    .filter((k) => !afterEdges.has(k))
    .map((k) => beforeEdges.get(k));
  const semanticChange =
    added.length ||
    removed.length ||
    changed.some((c) => c.fields.some((f) => f !== 'position')) ||
    edgesAdded.length ||
    edgesRemoved.length;
  let risk = 'low';
  if (removed.length >= 2 || added.length > 4) risk = 'high';
  else if (
    removed.length >= 1 ||
    added.length >= 1 ||
    edgesAdded.length ||
    edgesRemoved.length ||
    changed.some((c) => c.fields.includes('params'))
  )
    risk = 'medium';
  return {
    nodes: { added, removed, changed: changed.slice(0, 32) },
    edges: { added: edgesAdded, removed: edgesRemoved },
    params: {
      before: before?.params ?? [],
      after: after?.params ?? [],
    },
    budget: { before: before?.defaults?.budget ?? null, after: after?.defaults?.budget ?? null },
    summary: semanticChange
      ? `修改草稿：+${added.length} −${removed.length} ~${changed.length} 节点`
      : '仅调整布局',
    impact: {
      nodesAdded: added.length,
      nodesRemoved: removed.length,
      nodesChanged: changed.length,
      edgesAdded: edgesAdded.length,
      edgesRemoved: edgesRemoved.length,
      agentCallsBefore,
      agentCallsAfter,
      risk,
      semanticChange: Boolean(semanticChange),
    },
  };
}
