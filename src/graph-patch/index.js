/* eslint-disable complexity, max-lines, max-lines-per-function -- 结构改图按 op 类型逐项校验与落盘，集中一处便于核对原子性。 */
import { clampBudgetToCeiling, normalizeLimits, normalizePolicy } from '../budget.js';
import {
  COMPOSITE_KINDS,
  LOGICAL_KINDS,
  NODE_ID_RE,
  PANEL_ROLES,
  RESERVED_NODE_IDS,
} from '../drafts/schema.js';
import { normalizeNode, DRAFT_LIMITS } from '../drafts/schema.js';
import { validateAskUserSpec } from '../ask-user.js';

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
  'updateParticipant',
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
  'moduleId',
  'params',
  'switch',
  'fanOut',
  'approval',
  'transform',
  'position',
  'question',
  'options',
  'allowMultiple',
  'allowFreeText',
  'recommendedId',
  'timeoutMs',
  'onTimeout',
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
    if (nodeKind === 'ask_user') {
      const checked = validateAskUserSpec(
        raw.askUser && typeof raw.askUser === 'object' ? { askUser: raw.askUser } : raw,
      );
      if (!checked.ok) {
        return fail(
          checked.problems[0]?.code || 'ask_user_invalid',
          checked.problems[0]?.message || '向你提问不合法',
          {
            problems: checked.problems,
          },
        );
      }
    }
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
      if (!COMPOSITE_KINDS.includes(target.kind) && target.kind !== 'subflow')
        return fail('patch_invalid', '只有复合块或子流程支持 params');
      if (!patch.params || typeof patch.params !== 'object' || Array.isArray(patch.params))
        return fail('patch_invalid', 'params 必须是对象');
      target.params = { ...(target.params || {}), ...clone(patch.params) };
    }
    const rest = clone(patch);
    delete rest.params;
    if (rest.reviewPolicy && typeof rest.reviewPolicy === 'object') {
      rest.reviewPolicy = { ...(target.reviewPolicy || {}), ...rest.reviewPolicy };
    }
    if (rest.retryPolicy && typeof rest.retryPolicy === 'object') {
      rest.retryPolicy = { ...(target.retryPolicy || {}), ...rest.retryPolicy };
    }
    Object.assign(target, rest);
    if (
      target.kind === 'agent' &&
      target.description !== undefined &&
      !String(target.description || '').trim()
    ) {
      return fail('patch_invalid', '任务节点需要描述');
    }
    if (
      target.kind === 'agent' &&
      target.reviewer &&
      target.reviewer === target.assignedHarness &&
      (target.reviewPolicy?.independence || 'different-harness') === 'different-harness'
    ) {
      return fail('review_not_independent', '复核者不能与被复核任务使用同一个 Harness');
    }
    if (target.kind === 'ask_user') {
      const checked = validateAskUserSpec({
        question: target.question,
        options: target.options,
        allowMultiple: target.allowMultiple,
        allowFreeText: target.allowFreeText,
        recommendedId: target.recommendedId,
        timeoutMs: target.timeoutMs,
        onTimeout: target.onTimeout,
      });
      if (!checked.ok) {
        return fail(
          checked.problems[0]?.code || 'ask_user_invalid',
          checked.problems[0]?.message || '向你提问不合法',
          {
            problems: checked.problems,
          },
        );
      }
    }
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
        (t.kind === 'review' &&
          (t.params?.targetId === target.id || (t.dependencies || []).includes(target.id))) ||
        (t.kind === 'loop' && t.params?.until?.refId === target.id) ||
        (t.kind === 'switch' &&
          (t.switch?.on?.ref === target.id ||
            (t.switch?.cases || []).some((c) => Array.isArray(c.to) && c.to.includes(target.id)) ||
            (t.switch?.defaultTo || []).includes(target.id))) ||
        (t.kind === 'fan-out' &&
          (t.fanOut?.participants || []).length === 0 &&
          (t.dependencies || []).includes(target.id)),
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
            (t.params?.targetId === target.id || (t.dependencies || []).includes(target.id))) ||
          (t.kind === 'loop' &&
            (t.params?.until?.refId === target.id ||
              (t.params?.body?.tasks || []).some((x) => x.id === target.id))),
      );
      if (blocking.length) return fail('patch_reference_conflict', '复合块仍引用被删除节点');
      // 传递式计算级联删除集合：被删节点自身 + 因此失去全部上游的 verify/condition 单入节点。
      const removedIds = new Set([target.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const node of tasks) {
          if (removedIds.has(node.id)) continue;
          if (!['verify', 'condition'].includes(node.kind)) continue;
          const remainingDeps = (node.dependencies || []).filter((d) => !removedIds.has(d));
          if (!remainingDeps.length) {
            removedIds.add(node.id);
            grew = true;
          }
        }
        for (const node of tasks) {
          if (removedIds.has(node.id) || node.kind !== 'switch') continue;
          const ref = node.switch?.on?.ref || (node.dependencies || [])[0];
          const remaining = (node.dependencies || []).filter((d) => !removedIds.has(d));
          if ((ref && removedIds.has(ref)) || !remaining.length) {
            removedIds.add(node.id);
            grew = true;
          }
        }
      }
      // 级联节点若被复合块参数引用，整体拒绝，避免悬空引用落盘。
      const blockingCascade = tasks.filter(
        (t) =>
          !removedIds.has(t.id) &&
          ((t.kind === 'review' &&
            ((t.params?.targetId && removedIds.has(t.params.targetId)) ||
              (t.dependencies || []).some((d) => removedIds.has(d)))) ||
            (t.kind === 'loop' &&
              ((t.params?.until?.refId && removedIds.has(t.params.until.refId)) ||
                (t.params?.body?.tasks || []).some((x) => removedIds.has(x.id))))),
      );
      if (blockingCascade.length) return fail('patch_reference_conflict', '复合块仍引用被删除节点');
      const kept = [];
      for (const node of tasks) {
        if (removedIds.has(node.id)) continue;
        const nextDeps = (node.dependencies || []).filter((d) => !removedIds.has(d));
        const branch = node.branch && removedIds.has(node.branch.ref) ? null : node.branch;
        const when = node.when && removedIds.has(node.when.ref) ? null : node.when;
        let next = { ...node, dependencies: nextDeps, branch, when };
        if (node.kind === 'switch' && node.switch) {
          const strip = (list) => (Array.isArray(list) ? list.filter((d) => !removedIds.has(d)) : []);
          next = {
            ...next,
            switch: {
              ...node.switch,
              cases: (node.switch.cases || []).map((c) => ({ ...c, to: strip(c.to) })),
              defaultTo: strip(node.switch.defaultTo),
            },
          };
        }
        kept.push(next);
      }
      state.tasks = kept;
      return { ok: true };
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
    let externalDeps = [];
    let downstreamIds = [];
    if (Array.isArray(op.targetNodeIds) && op.targetNodeIds.length) {
      const moved = new Set(op.targetNodeIds);
      bodyTasks = tasks.filter((t) => moved.has(t.id));
      if (!bodyTasks.length) return fail('patch_invalid', 'targetNodeIds 没有匹配节点');
      const movedIds = new Set(bodyTasks.map((t) => t.id));
      for (const t of bodyTasks) {
        for (const dep of t.dependencies || []) {
          if (!movedIds.has(dep) && !externalDeps.includes(dep)) externalDeps.push(dep);
        }
        t.dependencies = (t.dependencies || []).filter((d) => movedIds.has(d));
      }
      state.tasks = tasks.filter((t) => !movedIds.has(t.id));
      for (const t of state.tasks) {
        const had = (t.dependencies || []).some((d) => movedIds.has(d));
        if (had) {
          t.dependencies = (t.dependencies || []).filter((d) => !movedIds.has(d));
          downstreamIds.push(t.id);
        }
        if (t.branch?.ref && movedIds.has(t.branch.ref)) t.branch = null;
        if (t.when?.ref && movedIds.has(t.when.ref)) t.when = null;
      }
    } else if (op.body?.tasks && Array.isArray(op.body.tasks)) {
      bodyTasks = op.body.tasks;
    } else {
      return fail('patch_invalid', 'addIteration 需要 body 或 targetNodeIds');
    }
    if (bodyTasks.length < 1 || bodyTasks.length > 8) return fail('patch_invalid', '循环体需要 1–8 个节点');
    if (bodyTasks.some((t) => ['loop', 'panel', 'parallel'].includes(t.kind)))
      return fail('patch_invalid', '循环体不支持嵌套');
    const loopDeps = Array.isArray(op.from) ? op.from : externalDeps;
    for (const dep of loopDeps)
      if (!state.tasks.some((t) => t.id === dep)) return fail('patch_dangling_ref', '循环依赖节点不存在');
    const node = normalizeNode(
      {
        id,
        kind: 'loop',
        title: op.title || '有界迭代',
        dependencies: loopDeps,
        params: {
          maxIterations: Number(op.maxIterations),
          minIterations: Number(op.minIterations) || 1,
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
    const toIds = new Set([...(Array.isArray(op.to) ? op.to : []), ...downstreamIds]);
    for (const toId of toIds) {
      const target = state.tasks.find((t) => t.id === toId);
      if (target && target.id !== id)
        target.dependencies = [...new Set([...(target.dependencies || []), id])];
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
    if (rawParticipants.length > 8) return fail('patch_invalid', '讨论参与者最多 8 人');
    const participants = rawParticipants.length
      ? rawParticipants
      : (ctx.harnessIds || []).slice(0, 3).map((harnessId, i) => ({
          harnessId,
          role: i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant',
        }));
    if (participants.length < 2) return fail('patch_invalid', '讨论需要至少 2 个参与者');
    for (const p of participants) {
      if (p && p.role !== undefined && !PANEL_ROLES.includes(p.role)) {
        return fail('patch_invalid', `讨论角色不合法：${String(p.role).slice(0, 20)}`);
      }
    }
    const rawRounds = op.maxRounds === undefined ? 2 : Number(op.maxRounds);
    if (!Number.isInteger(rawRounds) || rawRounds < 1 || rawRounds > 5) {
      return fail('patch_invalid', '讨论轮数必须是 1–5');
    }
    const rawMin = op.minRounds === undefined ? 1 : Number(op.minRounds);
    if (!Number.isInteger(rawMin) || rawMin < 1 || rawMin > rawRounds) {
      return fail('patch_invalid', '最小轮数必须不超过最大轮数');
    }
    const consensus =
      op.consensus && typeof op.consensus === 'object'
        ? op.consensus
        : { strategy: 'all', quorum: 0, untilField: 'continue' };
    if (
      consensus.strategy !== undefined &&
      !['all', 'quorum', 'judge', 'until'].includes(consensus.strategy)
    ) {
      return fail('patch_invalid', '共识策略不合法');
    }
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
          maxRounds: rawRounds,
          minRounds: rawMin,
          consensus,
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
      const keys = new Set(['title', 'promptTemplate', 'defaults', 'prompt']);
      for (const key of Object.keys(params)) {
        if (FORBIDDEN_NODE_KEYS.has(key)) return fail('patch_field_forbidden', `禁止修改字段：${key}`);
        if (!keys.has(key)) return fail('patch_unsupported', `草稿级 updateParams 不支持 ${key}`);
      }
      if (params.title !== undefined) state.draftFields.title = String(params.title).slice(0, 60);
      if (params.prompt !== undefined) state.draftFields.prompt = String(params.prompt).slice(0, 8000);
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
    state.draftFields.budgetTouched = true;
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
      policy: normalizePolicy(op.budget.policy, state.draftFields.budget?.policy || 'stop'),
      limits: normalizeLimits(limits || {}),
    };
    let finalBudget = normalized;
    if (ctx.budgetCeiling) {
      const clamped = clampBudgetToCeiling(ctx.budgetCeiling, normalized);
      if (clamped) finalBudget = clamped;
      if (JSON.stringify(finalBudget.limits) !== JSON.stringify(normalized.limits)) {
        state.warnings.push({ code: 'budget_clamped', text: '预算已按全局上限夹紧' });
      }
    }
    state.draftFields.budget = finalBudget;
    return { ok: true };
  }
  if (kind === 'updateParticipant') {
    const node = tasks.find((t) => t.id === op.nodeId);
    if (!node || !['panel', 'parallel'].includes(node.kind))
      return fail('patch_invalid', '参与者操作只支持 panel/parallel 复合块');
    const list = Array.isArray(node.params?.participants) ? [...node.params.participants] : [];
    const action = op.action || 'update';
    const forbidden = [];
    collectForbidden(op, forbidden);
    if (forbidden.length) return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`);
    const findIndex = () => {
      if (
        op.index !== undefined &&
        op.index !== null &&
        op.index !== '' &&
        Number.isInteger(Number(op.index)) &&
        Number(op.index) >= 0 &&
        Number(op.index) < list.length
      ) {
        return Number(op.index);
      }
      if (typeof op.matchHarnessId === 'string' && op.matchHarnessId) {
        const idx = list.findIndex((p) => p.harnessId === op.matchHarnessId);
        if (idx !== -1) return idx;
      }
      if (typeof op.matchName === 'string' && op.matchName) {
        const idx = list.findIndex(
          (p) => p.name === op.matchName || p.title === op.matchName || p.harnessId === op.matchName,
        );
        if (idx !== -1) return idx;
      }
      return -1;
    };
    if (action === 'remove') {
      const idx = findIndex();
      if (idx === -1) return fail('patch_invalid', '找不到要移除的参与者');
      if (list.length <= 2) return fail('patch_invalid', '参与者至少需要 2 人');
      list.splice(idx, 1);
      node.params = { ...(node.params || {}), participants: list };
      return { ok: true };
    }
    const raw = op.participant && typeof op.participant === 'object' ? op.participant : op;
    if (action === 'add') {
      if (list.length >= 8) return fail('patch_invalid', '参与者最多 8 人');
      const harnessId = String(raw.harnessId || '')
        .trim()
        .slice(0, 40);
      if (!harnessId && node.kind !== 'panel') return fail('patch_invalid', '并行参与者需要指定 Harness');
      if (node.kind === 'panel') {
        const role = typeof raw.role === 'string' && raw.role ? raw.role : 'participant';
        if (!PANEL_ROLES.includes(role)) return fail('patch_invalid', '讨论角色不合法');
        list.push({
          harnessId,
          role,
          name: String(raw.name || '').slice(0, 40),
          promptOverride: String(raw.promptOverride || '').slice(0, 1000),
        });
      } else {
        list.push({
          harnessId,
          title: String(raw.title || '').slice(0, 60),
          prompt: String(raw.prompt || '').slice(0, 2000),
        });
      }
      node.params = { ...(node.params || {}), participants: list };
      return { ok: true };
    }
    if (action !== 'update') return fail('patch_invalid', 'updateParticipant action 不合法');
    const idx = findIndex();
    if (idx === -1) return fail('patch_invalid', '找不到要修改的参与者');
    const current = { ...list[idx] };
    if (raw.harnessId !== undefined)
      current.harnessId = String(raw.harnessId || '')
        .trim()
        .slice(0, 40);
    if (node.kind === 'panel') {
      if (raw.role !== undefined) {
        if (!PANEL_ROLES.includes(raw.role)) return fail('patch_invalid', '讨论角色不合法');
        current.role = raw.role;
      }
      if (raw.name !== undefined) current.name = String(raw.name || '').slice(0, 40);
      if (raw.promptOverride !== undefined)
        current.promptOverride = String(raw.promptOverride || '').slice(0, 1000);
    } else {
      if (raw.title !== undefined) current.title = String(raw.title || '').slice(0, 60);
      if (raw.prompt !== undefined) current.prompt = String(raw.prompt || '').slice(0, 2000);
    }
    list[idx] = current;
    node.params = { ...(node.params || {}), participants: list };
    return { ok: true };
  }
  if (kind === 'updateTrigger') {
    const forbidden = [];
    const trigger = op.trigger && typeof op.trigger === 'object' ? op.trigger : null;
    if (!trigger) return fail('patch_invalid', '缺少 trigger');
    // permissions 仅在 trigger 下允许 fullAccess（必须 false）/sandboxMode（白名单）；
    // 其它位置仍按禁止字段拒绝，避免把 permissions 当成越权入口。
    if (trigger.permissions !== undefined) {
      if (
        !trigger.permissions ||
        typeof trigger.permissions !== 'object' ||
        Array.isArray(trigger.permissions)
      ) {
        return fail('patch_invalid', 'trigger.permissions 不合法');
      }
      const unknownPerm = Object.keys(trigger.permissions).find(
        (key) => key !== 'fullAccess' && key !== 'sandboxMode',
      );
      if (unknownPerm) {
        return fail('patch_field_forbidden', `禁止修改字段：trigger.permissions.${unknownPerm}`);
      }
      if (trigger.permissions.fullAccess !== undefined && trigger.permissions.fullAccess !== false) {
        return fail('patch_field_forbidden', 'automation_full_access_forbidden');
      }
    }
    if (trigger.params !== undefined) {
      if (!trigger.params || typeof trigger.params !== 'object' || Array.isArray(trigger.params)) {
        return fail('patch_invalid', 'trigger.params 不合法');
      }
      const keys = Object.keys(trigger.params);
      if (keys.length > 12) return fail('patch_invalid', 'trigger.params 最多 12 个');
      for (const key of keys) {
        if (
          ['__proto__', 'constructor', 'prototype', 'secret', 'fullAccess'].includes(key) ||
          !/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key)
        ) {
          return fail('patch_field_forbidden', `禁止修改字段：trigger.params.${key}`);
        }
        const value = trigger.params[key];
        if (typeof value === 'string') {
          if (value.length > 200) return fail('patch_invalid', 'trigger.params 字符串超过 200 字');
        } else if (typeof value === 'number') {
          if (!Number.isFinite(value)) return fail('patch_invalid', 'trigger.params 数值不合法');
        } else if (typeof value !== 'boolean') {
          return fail('patch_invalid', 'trigger.params 只接受标量');
        }
      }
    }
    if (trigger.runComplete !== undefined) {
      if (
        !trigger.runComplete ||
        typeof trigger.runComplete !== 'object' ||
        Array.isArray(trigger.runComplete)
      ) {
        return fail('patch_invalid', 'trigger.runComplete 不合法');
      }
      const rc = trigger.runComplete;
      const unknownRc = Object.keys(rc).find((key) => key !== 'target' && key !== 'onStates');
      if (unknownRc) {
        return fail('patch_field_forbidden', `禁止修改字段：trigger.runComplete.${unknownRc}`);
      }
      if (rc.target !== undefined) {
        if (!rc.target || typeof rc.target !== 'object' || Array.isArray(rc.target)) {
          return fail('patch_invalid', 'trigger.runComplete.target 不合法');
        }
        const targetKeys = Object.keys(rc.target);
        const unknownTarget = targetKeys.find((key) => !['runId', 'threadId', 'automationId'].includes(key));
        if (unknownTarget) {
          return fail('patch_field_forbidden', `禁止修改字段：trigger.runComplete.target.${unknownTarget}`);
        }
        if (
          rc.target.runId !== undefined &&
          (typeof rc.target.runId !== 'string' || !/^run_[A-Za-z0-9_-]{4,40}$/.test(rc.target.runId))
        ) {
          return fail('patch_invalid', 'trigger.runComplete.target.runId 不合法');
        }
        if (
          rc.target.threadId !== undefined &&
          (typeof rc.target.threadId !== 'string' ||
            !/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(rc.target.threadId))
        ) {
          return fail('patch_invalid', 'trigger.runComplete.target.threadId 不合法');
        }
        if (
          rc.target.automationId !== undefined &&
          (typeof rc.target.automationId !== 'string' ||
            !/^(?:trg_|aut_)[a-z0-9]{8,16}$/.test(rc.target.automationId))
        ) {
          return fail('patch_invalid', 'trigger.runComplete.target.automationId 不合法');
        }
      }
      if (rc.onStates !== undefined) {
        if (
          !Array.isArray(rc.onStates) ||
          rc.onStates.length > 4 ||
          rc.onStates.some((state) => !['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state))
        ) {
          return fail('patch_invalid', 'trigger.runComplete.onStates 不合法');
        }
      }
    }
    const {
      permissions: _triggerPermissions,
      params: _triggerParams,
      runComplete: _triggerRunComplete,
      ...triggerRest
    } = trigger;
    collectForbidden({ ...op, trigger: triggerRest }, forbidden);
    if (forbidden.length) return fail('patch_field_forbidden', `禁止修改字段：${forbidden[0]}`);
    const allowedTypes = ['manual', 'schedule', 'file', 'webhook', 'runComplete', 'mcp'];
    if (trigger.type !== undefined && trigger.type === 'github') {
      return fail('patch_invalid', 'trigger_type_phase_gated');
    }
    if (trigger.type !== undefined && !allowedTypes.includes(trigger.type)) {
      return fail('patch_invalid', 'trigger_type_invalid');
    }
    if (trigger.secret !== undefined) return fail('patch_field_forbidden', 'secret 不允许写入草稿');
    if (trigger.permissions?.fullAccess === true) {
      return fail('patch_field_forbidden', 'automation_full_access_forbidden');
    }
    if (
      trigger.permissions?.sandboxMode !== undefined &&
      !['inherit', 'off', 'prefer', 'required'].includes(trigger.permissions.sandboxMode)
    ) {
      return fail('patch_invalid', 'automation_sandbox_invalid');
    }
    let node = op.nodeId ? tasks.find((t) => t.id === op.nodeId) : tasks.find((t) => t.kind === 'trigger');
    const createdTrigger = !node;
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
    const prev = node.trigger || {};
    const nextType = trigger.type || prev.type || 'manual';
    node.trigger = {
      ...prev,
      ...clone(trigger),
      type: nextType,
      ...(trigger.schedule || prev.schedule
        ? { schedule: { ...(prev.schedule || {}), ...(trigger.schedule || {}) } }
        : {}),
      ...(trigger.files || prev.files ? { files: { ...(prev.files || {}), ...(trigger.files || {}) } } : {}),
      ...(trigger.limits || prev.limits
        ? { limits: { ...(prev.limits || {}), ...(trigger.limits || {}) } }
        : {}),
      ...(trigger.params || prev.params
        ? { params: { ...(prev.params || {}), ...(trigger.params || {}) } }
        : {}),
      ...(trigger.permissions || prev.permissions
        ? { permissions: { ...(prev.permissions || {}), ...(trigger.permissions || {}), fullAccess: false } }
        : {}),
      ...(trigger.inboxPolicy || prev.inboxPolicy
        ? { inboxPolicy: { ...(prev.inboxPolicy || {}), ...(trigger.inboxPolicy || {}) } }
        : {}),
      ...(trigger.runComplete || prev.runComplete
        ? { runComplete: { ...(prev.runComplete || {}), ...(trigger.runComplete || {}) } }
        : {}),
    };
    // 仅新建 trigger 时自动接到当前根节点（满足起点/出边校验）；启停已有 trigger 不改图结构。
    const hasOut = tasks.some((t) => t.id !== node.id && (t.dependencies || []).includes(node.id));
    if (createdTrigger && !hasOut) {
      const roots = tasks.filter(
        (t) => t.id !== node.id && !(t.dependencies || []).some((d) => d !== node.id),
      );
      const targets = roots.length ? roots : tasks.filter((t) => t.id !== node.id).slice(0, 1);
      for (const target of targets) {
        target.dependencies = [...new Set([node.id, ...(target.dependencies || [])])];
      }
    }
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
      prompt: draft?.prompt || '',
      promptTemplate: draft?.promptTemplate || '',
      budget: draft?.defaults?.budget ?? null,
      // 区分「未触碰预算」与「显式设为 null」：未触碰保持原预算。
      budgetTouched: false,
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

export function diffDrafts(before, after, options = {}) {
  const { agentCallsBefore = 0, agentCallsAfter = 0, budgetCeiling = null } = options;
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
    'question',
    'options',
    'allowMultiple',
    'allowFreeText',
    'recommendedId',
    'condition',
    'joinMode',
    'joinCount',
    'files',
    'templateId',
    'moduleId',
    'trigger',
    'switch',
    'fanOut',
    'approval',
    'transform',
    'dependencies',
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

  // ── 风险分级（契约 §5.3/5.4）──
  const reasons = [];
  let risk = 'low';
  const bump = (level) => {
    if (level === 'high') risk = 'high';
    else if (level === 'medium' && risk === 'low') risk = 'medium';
  };
  const nonLayoutChanges = changed.filter((c) => c.fields.some((f) => f !== 'position'));
  if (removed.length >= 2) {
    bump('high');
    reasons.push('removed_multiple_nodes');
  }
  if (added.length > 4) {
    bump('high');
    reasons.push('added_many_nodes');
  }
  if (edgesAdded.length + edgesRemoved.length >= 4) {
    bump('high');
    reasons.push('bulk_reconnect');
  }
  const triggerChanged =
    added.some((n) => n.kind === 'trigger') ||
    removed.some((n) => n.kind === 'trigger') ||
    nonLayoutChanges.some((c) => c.fields.includes('trigger'));
  if (triggerChanged) {
    bump('high');
    reasons.push('trigger_changed');
  }
  // 预算显著提高：相对原值 > 1.5 倍，或超过全局上限一半
  const beforeBudget = before?.defaults?.budget || null;
  const afterBudget = after?.defaults?.budget || null;
  const ceilingLimits =
    budgetCeiling && typeof budgetCeiling === 'object'
      ? budgetCeiling.limits || budgetCeiling
      : budgetCeiling || {};
  let budgetRaised = false;
  if (afterBudget && typeof afterBudget === 'object') {
    const beforeLimits = beforeBudget?.limits || {};
    const afterLimits = afterBudget.limits || {};
    for (const key of [
      'maxCostUsd',
      'maxTokens',
      'maxDurationMs',
      'maxAgents',
      'maxConcurrent',
      'maxOutputChars',
    ]) {
      const prev = Number(beforeLimits[key]);
      const next = Number(afterLimits[key]);
      if (!Number.isFinite(next) || next <= 0) continue;
      if (Number.isFinite(prev) && prev > 0 && next > prev * 1.5) {
        budgetRaised = true;
        break;
      }
      const cap = Number(ceilingLimits[key]);
      if (Number.isFinite(cap) && cap > 0 && next > cap / 2 && (!Number.isFinite(prev) || next > prev)) {
        budgetRaised = true;
        break;
      }
    }
  }
  if (budgetRaised) {
    bump('high');
    reasons.push('budget_raised');
  }
  if (
    beforeBudget &&
    afterBudget &&
    beforeBudget.policy &&
    afterBudget.policy &&
    beforeBudget.policy !== afterBudget.policy
  ) {
    const order = { stop: 0, ask: 1, degrade: 2 };
    if ((order[afterBudget.policy] ?? 0) > (order[beforeBudget.policy] ?? 0)) {
      bump('medium');
      reasons.push('budget_policy_relaxed');
    }
  }
  // 参数变化细粒度：轮数/参与者/共识等
  for (const c of nonLayoutChanges) {
    if (!c.fields.includes('params')) continue;
    const prevParams = c.before.params || {};
    const nextParams = c.after.params || {};
    const prevRounds = Number(prevParams.maxRounds ?? prevParams.maxIterations ?? 0);
    const nextRounds = Number(nextParams.maxRounds ?? nextParams.maxIterations ?? 0);
    const roundDelta = Math.abs(nextRounds - prevRounds);
    if (roundDelta > 1) {
      bump('medium');
      reasons.push('rounds_changed');
    }
    const prevParticipants = Array.isArray(prevParams.participants) ? prevParams.participants.length : 0;
    const nextParticipants = Array.isArray(nextParams.participants) ? nextParams.participants.length : 0;
    if (prevParticipants && nextParticipants && prevParticipants !== nextParticipants) {
      bump('medium');
      reasons.push('participants_changed');
    }
    const prevConsensus = JSON.stringify(prevParams.consensus ?? null);
    const nextConsensus = JSON.stringify(nextParams.consensus ?? null);
    if (prevConsensus !== nextConsensus) {
      bump('medium');
      reasons.push('consensus_changed');
    }
    const prevReviewer = prevParams.reviewerHarness ?? '';
    const nextReviewer = nextParams.reviewerHarness ?? '';
    if (prevReviewer !== nextReviewer) bump('medium');
    const prevRole = JSON.stringify((prevParams.participants || []).map((p) => p.role || ''));
    const nextRole = JSON.stringify((nextParams.participants || []).map((p) => p.role || ''));
    if (prevRole !== nextRole) bump('medium');
    const changedKeys = Object.keys(nextParams).filter(
      (k) => JSON.stringify(prevParams[k] ?? null) !== JSON.stringify(nextParams[k] ?? null),
    );
    const onlyHarmless = changedKeys.every((k) =>
      [
        'timeoutSec',
        'instruction',
        'topic',
        'promptOverride',
        'name',
        'title',
        'outputContract',
        'readKnowledge',
        'finalSynthesizer',
        'synthesizerHarness',
      ].includes(k),
    );
    if (!onlyHarmless) bump('medium');
  }
  // 去掉复核/验证属于降低质量保障 → medium
  if (
    nonLayoutChanges.some(
      (c) =>
        (c.fields.includes('reviewer') && c.before.reviewer && !c.after.reviewer) ||
        (c.fields.includes('reviewPolicy') &&
          Number(c.before.reviewPolicy?.maxRevisions ?? 0) >
            Number(c.after.reviewPolicy?.maxRevisions ?? 0) &&
          !c.after.reviewer),
    ) ||
    removed.some((n) => n.kind === 'review' || n.kind === 'verify')
  ) {
    bump('medium');
    reasons.push('review_removed');
  }
  if (removed.length >= 1) bump('medium');
  if (added.length >= 1) bump('medium');
  if (edgesAdded.length || edgesRemoved.length) bump('medium');
  if (semanticChange && risk === 'low' && reasons.length === 0) {
    // 单字段更新（换执行者/加复核/改标题/预算内调整/轮数 ±1 等）保持 low；
    // 其余未分类的 params/结构变化保守按 medium 处理。
    const suspicious = nonLayoutChanges.some((c) =>
      c.fields.some(
        (f) =>
          ![
            'title',
            'description',
            'assignedHarness',
            'reviewer',
            'reviewPolicy',
            'retryPolicy',
            'when',
            'branch',
            'condition',
            'joinMode',
            'joinCount',
            'files',
            'templateId',
            'dependencies',
            'trigger',
          ].includes(f),
      ),
    );
    if (suspicious) bump('medium');
  }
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
      riskReasons: reasons.slice(0, 8),
      requiresRiskAck: risk === 'high',
      semanticChange: Boolean(semanticChange),
    },
  };
}
