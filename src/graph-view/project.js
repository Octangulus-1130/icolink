/* eslint-disable complexity -- 纯投影按来源分支与白名单字段组装。 */
import { summarizeTitle } from '../title.js';
import {
  MODE_LABELS,
  GRAPH_VIEW_LIMITS,
  text,
  idText,
  finiteNumber,
  safeStatus,
  normalizeMode,
  safeList,
  summarizeBudget,
  nodeFromParts,
  pickCurrentStep,
  durationOf,
  roleFor,
  assignLayout,
  edgeOf,
  finalizeEdges,
  hashOf,
} from './common.js';

// ── 分支：显式 design / 显式 graph / 旧模式 steps ──────────────────

function buildFromDesign(run, designTasks, runtimeTasks, nodeMapInput, knowledge) {
  const cwd = run.cwd || '';
  const runtimeById = new Map(runtimeTasks.map((task) => [task.id, task]));
  const allSteps = Array.isArray(run.steps) ? run.steps : [];
  const stepsByTask = new Map();
  for (const stepItem of allSteps) {
    if (!stepItem || typeof stepItem !== 'object') continue;
    const key = String(stepItem.taskId || '');
    if (!key) continue;
    if (!stepsByTask.has(key)) stepsByTask.set(key, []);
    stepsByTask.get(key).push(stepItem);
  }
  const nodes = [];
  const nodeIds = new Set();
  const mappedTaskIds = new Set();
  const designById = new Map();
  for (const design of designTasks) {
    if (!design || typeof design.id !== 'string' || !design.id) continue;
    if (designById.has(design.id)) continue;
    designById.set(design.id, design);
  }
  for (const design of designById.values()) {
    if (nodes.length >= GRAPH_VIEW_LIMITS.maxNodes) break;
    const nodeMap = nodeMapInput && typeof nodeMapInput === 'object' ? nodeMapInput : {};
    const rawMap = nodeMap[design.id];
    const mappedIds = (Array.isArray(rawMap) ? rawMap : []).filter((id) => typeof id === 'string');
    const taskList = mappedIds.map((id) => runtimeById.get(id)).filter(Boolean);
    const primaryTask = taskList[0] || runtimeById.get(design.id) || { id: design.id, status: 'PENDING' };
    const stepList = [];
    for (const taskId of new Set([...mappedIds, design.id, primaryTask.id])) {
      mappedTaskIds.add(taskId);
      for (const item of stepsByTask.get(taskId) || []) stepList.push(item);
    }
    const kind = text(design.kind || 'agent', 20) || 'agent';
    const deliverable = !['condition', 'join', 'input'].includes(kind);
    const node = nodeFromParts({
      id: idText(design.id, 40),
      title: design.title,
      kind,
      role: roleFor(kind, pickCurrentStep(stepList)),
      harnessId: design.assignedHarness || primaryTask.assignedHarness || '',
      rawStatus: primaryTask.status,
      steps: stepList,
      task: primaryTask,
      design,
      runState: run.state || '',
      cwd,
      knowledge,
      legacy: false,
      extra: {
        taskId: primaryTask.id,
        deliverable,
        skipped: primaryTask.skipped === true,
        needsHuman: primaryTask.needsHuman === true,
        durationMs: primaryTask.durationMs,
      },
    });
    nodes.push(node);
    nodeIds.add(node.id);
  }
  // 运行图里有、设计图没映射到的任务补成节点。
  for (const task of runtimeTasks) {
    if (!task || typeof task.id !== 'string' || nodes.length >= GRAPH_VIEW_LIMITS.maxNodes) continue;
    if (mappedTaskIds.has(task.id)) continue;
    if (nodeIds.has(task.id)) continue;
    const stepList = stepsByTask.get(task.id) || [];
    const kind =
      text(
        task.approval
          ? 'approval'
          : task.askUser
            ? 'ask_user'
            : task.transform
              ? 'transform'
              : task.fanOut
                ? 'fan-out'
                : task.taskType || 'agent',
        20,
      ) || 'agent';
    const node = nodeFromParts({
      id: idText(task.id, 40),
      title: task.title,
      kind,
      role:
        kind === 'approval'
          ? 'approval'
          : kind === 'transform'
            ? 'transform'
            : roleFor(kind, pickCurrentStep(stepList)),
      harnessId: task.assignedHarness || '',
      rawStatus: task.status,
      steps: stepList,
      task,
      runState: run.state || '',
      cwd,
      knowledge,
      legacy: false,
      extra: { taskId: task.id, skipped: task.skipped === true },
    });
    nodes.push(node);
    nodeIds.add(node.id);
  }
  const edges = [];
  for (const design of designById.values()) {
    if (!nodeIds.has(design.id)) continue;
    for (const dep of safeList(design.dependencies, 24, 40)) {
      if (designById.has(dep) && nodeIds.has(dep) && dep !== design.id) {
        edges.push(edgeOf('dependency', dep, design.id));
      }
    }
    if (design.branch && typeof design.branch.ref === 'string' && nodeIds.has(design.branch.ref)) {
      edges.push(edgeOf('dependency', design.branch.ref, design.id));
    }
  }
  for (const task of runtimeTasks) {
    if (!nodeIds.has(task.id)) continue;
    for (const dep of safeList(task.dependencies, 24, 40)) {
      if (nodeIds.has(dep) && dep !== task.id) edges.push(edgeOf('dependency', dep, task.id));
    }
  }
  return { nodes, edges, derivedFrom: 'design' };
}

function buildFromGraph(run, runtimeTasks, knowledge) {
  const cwd = run.cwd || '';
  const allSteps = Array.isArray(run.steps) ? run.steps : [];
  const stepsByTask = new Map();
  for (const stepItem of allSteps) {
    if (!stepItem || typeof stepItem !== 'object') continue;
    const key = String(stepItem.taskId || '');
    if (!key) continue;
    if (!stepsByTask.has(key)) stepsByTask.set(key, []);
    stepsByTask.get(key).push(stepItem);
  }
  const nodes = [];
  const nodeIds = new Set();
  for (const task of runtimeTasks.slice(0, GRAPH_VIEW_LIMITS.maxNodes)) {
    if (!task || typeof task.id !== 'string' || !task.id || nodeIds.has(task.id)) continue;
    const stepList = stepsByTask.get(task.id) || [];
    const node = nodeFromParts({
      id: idText(task.id, 40),
      title: task.title,
      kind: task.taskType || 'agent',
      role: roleFor(task.taskType || 'agent', pickCurrentStep(stepList)),
      harnessId: task.assignedHarness || '',
      rawStatus: task.status,
      steps: stepList,
      task,
      runState: run.state || '',
      cwd,
      knowledge,
      legacy: false,
      extra: { taskId: task.id, skipped: task.skipped === true },
    });
    nodes.push(node);
    nodeIds.add(node.id);
  }
  const edges = [];
  for (const task of runtimeTasks) {
    if (!nodeIds.has(task.id)) continue;
    for (const dep of safeList(task.dependencies, 24, 40)) {
      if (nodeIds.has(dep) && dep !== task.id) edges.push(edgeOf('dependency', dep, task.id));
    }
  }
  return { nodes, edges, derivedFrom: 'graph' };
}

function buildLegacy(run, knowledge) {
  const mode = normalizeMode(run.mode);
  const cwd = run.cwd || '';
  const allSteps = (Array.isArray(run.steps) ? run.steps : []).filter(
    (item) => item && typeof item === 'object',
  );
  const deliverable = allSteps.filter((item) => item.deliverable !== false);
  let picked = deliverable;
  let planSteps = [];
  if (mode === 'lead') {
    planSteps = allSteps.filter(
      (item) => item.deliverable === false && (item.role === 'lead' || item.role === 'planner'),
    );
    picked = deliverable;
  }
  // 分组：同一逻辑节点（重试/多尝试）合并 stepIds，当前步骤取最新尝试。
  const groups = [];
  const groupByKey = new Map();
  const keyFor = (item, index) => {
    if (mode === 'roundtable') {
      return `r:${Math.max(1, Math.floor(finiteNumber(item.round, 1)))}:${item.harnessId || item.id || index}`;
    }
    if (mode === 'relay') return `relay:${item.harnessId || item.taskId || item.id || index}`;
    if (mode === 'lead' && item.taskId) return `task:${item.taskId}`;
    return `m:${item.harnessId || item.id || index}`;
  };
  const addGroup = (item, index, { kind = 'step', deliverableFlag = true } = {}) => {
    const key = keyFor(item, index);
    let group = groupByKey.get(key);
    if (!group) {
      group = { key, steps: [], kind, deliverable: deliverableFlag, round: Number(item.round) || 1 };
      groupByKey.set(key, group);
      groups.push(group);
    }
    group.steps.push(item);
    return group;
  };
  for (const item of planSteps) addGroup(item, groups.length, { kind: 'plan', deliverableFlag: false });
  picked.forEach((item, index) => addGroup(item, index, { kind: 'step', deliverableFlag: true }));

  const nodes = [];
  const nodeIds = new Set();
  const nodeByGroup = new Map();
  for (const group of groups) {
    if (nodes.length >= GRAPH_VIEW_LIMITS.maxNodes) break;
    const current = pickCurrentStep(group.steps);
    if (!current) continue;
    const nodeId = idText(`n_${group.key.replace(/[^A-Za-z0-9_-]+/g, '_')}`.slice(0, 60), 60);
    if (nodeIds.has(nodeId)) continue;
    const roundtableRound = mode === 'roundtable' ? group.round : null;
    const node = nodeFromParts({
      id: nodeId,
      title: current.label || current.name || current.harnessId || nodeId,
      kind: group.kind,
      role: roleFor(group.kind, current, current.role || 'member'),
      harnessId: current.harnessId || '',
      rawStatus: current.state,
      steps: group.steps,
      task: null,
      design: null,
      runState: run.state || '',
      cwd,
      knowledge,
      legacy: true,
      round: roundtableRound,
      extra: {
        deliverable: group.deliverable,
        durationMs: durationOf(current),
        skipped: false,
      },
    });
    node.legacy = true;
    node.parallel = mode === 'broadcast';
    if (mode !== 'roundtable') node.round = null;
    nodes.push(node);
    nodeIds.add(node.id);
    nodeByGroup.set(group.key, node);
  }

  const edges = [];
  if (run.synthesis && typeof run.synthesis === 'object') {
    const syn = run.synthesis;
    const synNode = nodeFromParts({
      id: 'n_summary',
      title: syn.label || syn.name || '汇总',
      kind: 'summary',
      role: 'synthesizer',
      harnessId: syn.harnessId || '',
      rawStatus: syn.state,
      steps: [syn],
      task: null,
      design: null,
      runState: run.state || '',
      cwd,
      knowledge,
      legacy: true,
      extra: { deliverable: true, durationMs: durationOf(syn) },
    });
    if (!nodeIds.has('n_summary') && nodes.length < GRAPH_VIEW_LIMITS.maxNodes) {
      nodes.push(synNode);
      nodeIds.add('n_summary');
      for (const node of nodes) {
        if (node.id === 'n_summary') continue;
        edges.push(edgeOf('summary', node.id, 'n_summary'));
      }
    }
  }
  const memberNodes = nodes.filter((node) => node.id !== 'n_summary');
  if (mode === 'relay') {
    for (let i = 1; i < memberNodes.length; i += 1) {
      edges.push(edgeOf('sequence', memberNodes[i - 1].id, memberNodes[i].id));
    }
  } else if (mode === 'roundtable') {
    for (const node of memberNodes) {
      if ((node.round || 1) === 1) edges.push(edgeOf('round', null, node.id, '第 1 轮'));
    }
    const byHarness = new Map();
    for (const node of memberNodes) {
      const key = node.harnessId || node.id;
      if (!byHarness.has(key)) byHarness.set(key, []);
      byHarness.get(key).push(node);
    }
    for (const list of byHarness.values()) {
      list.sort((a, b) => (a.round || 1) - (b.round || 1));
      for (let i = 1; i < list.length; i += 1) {
        edges.push(edgeOf('round', list[i - 1].id, list[i].id, `第 ${list[i].round || 1} 轮`));
      }
    }
  } else if (mode === 'lead') {
    const planNodes = memberNodes.filter((node) => node.kind === 'plan');
    const workNodes = memberNodes.filter((node) => node.kind !== 'plan');
    if (planNodes.length && workNodes.length) {
      for (const plan of planNodes) {
        for (const work of workNodes) edges.push(edgeOf('dependency', plan.id, work.id));
      }
    } else {
      for (let i = 1; i < memberNodes.length; i += 1) {
        edges.push(edgeOf('sequence', memberNodes[i - 1].id, memberNodes[i].id));
      }
    }
  } else {
    // broadcast：成员并行；从隐式根到每个成员一条 parallel 边，便于画布画并行泳道。
    for (const node of memberNodes) edges.push(edgeOf('parallel', null, node.id));
  }
  return { nodes, edges, derivedFrom: nodes.length ? 'steps' : 'none', legacyMode: mode };
}

/**
 * 把任意运行投影为统一 GraphView。
 * @param {object|null} run
 * @param {{knowledge?: object|Array}} [options]
 */
export function buildGraphView(run, options = {}) {
  if (!run || typeof run !== 'object') {
    return {
      v: 1,
      runId: '',
      threadId: '',
      title: '',
      mode: '',
      modeLabel: '',
      state: '',
      outcome: null,
      cancelled: false,
      derivedFrom: 'none',
      legacy: false,
      legacyMode: '',
      revision: hashOf('empty'),
      counts: { total: 0, done: 0, failed: 0, active: 0, blocked: 0, skipped: 0, needsHuman: 0 },
      nodes: [],
      edges: [],
      stepMap: {},
      layers: 0,
      budget: null,
      decision: null,
      labels: { legacyNotice: '' },
      createdAt: null,
      updatedAt: null,
      startedAt: null,
      endedAt: null,
    };
  }
  const knowledge = options?.knowledge || null;
  const designTasks = Array.isArray(run.design?.tasks)
    ? run.design.tasks.slice(0, GRAPH_VIEW_LIMITS.maxNodes)
    : [];
  const runtimeTasks = Array.isArray(run.graph?.tasks)
    ? run.graph.tasks.slice(0, GRAPH_VIEW_LIMITS.maxNodes)
    : [];
  const nodeMap = run.graph?.nodeMap || null;
  const mode = normalizeMode(run.mode);
  let built;
  if (designTasks.length) {
    built = buildFromDesign(run, designTasks, runtimeTasks, nodeMap, knowledge);
  } else if (runtimeTasks.length) {
    built = buildFromGraph(run, runtimeTasks, knowledge);
  } else {
    built = buildLegacy(run, knowledge);
  }
  const nodes = built.nodes.slice(0, GRAPH_VIEW_LIMITS.maxNodes);
  const decisions = Array.isArray(run.findingDecisions) ? run.findingDecisions : [];
  if (decisions.length) {
    for (const node of nodes) {
      if (!Array.isArray(node.findings) || !node.findings.length) continue;
      const taskId = node.taskId || node.id || '';
      node.findings = node.findings.map((item) => {
        if (item.source === 'knowledge') return item;
        const merged = mergeFindingsWithDecisions([item], decisions, taskId)[0] || item;
        return {
          ...merged,
          // 人工决策只影响 open 类状态的投影，不改写原 review。
          status: merged.status || item.status || 'open',
          ...(merged.decision ? { decision: merged.decision } : {}),
        };
      });
    }
  }
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = finalizeEdges(built.edges, nodeIds);
  assignLayout(nodes, edges);
  // 历史模式用层号表达轮次，覆盖默认拓扑层；委托 assignLayout 后再按 round 修正。
  if (built.legacyMode === 'roundtable') {
    for (const node of nodes) {
      if (node.round) node.layer = Math.max(node.layer, (node.round || 1) - 1);
    }
  }
  const stepMap = {};
  for (const node of nodes) {
    for (const stepId of node.stepIds) {
      if (!stepId || Object.hasOwn(stepMap, stepId)) continue;
      // 用 defineProperty 防止特殊键（如 __proto__）污染原型链。
      Object.defineProperty(stepMap, stepId, {
        value: node.id,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  const legacy = !designTasks.length && !runtimeTasks.length;
  const counts = {
    total: nodes.length,
    done: nodes.filter((node) => node.status === 'COMPLETED').length,
    failed: nodes.filter((node) => node.status === 'FAILED' || node.status === 'TIMED_OUT').length,
    active: nodes.filter((node) => ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(node.status)).length,
    blocked: nodes.filter((node) => node.status === 'BLOCKED').length,
    skipped: nodes.filter((node) => node.status === 'SKIPPED').length,
    needsHuman: nodes.filter((node) => node.needsHuman).length,
  };
  const layers = nodes.reduce((max, node) => Math.max(max, node.layer), 0) + (nodes.length ? 1 : 0);
  const state = safeStatus(run.state, String(run.state || '').toUpperCase() || 'PENDING');
  const decisionGate =
    run.decisionGate && typeof run.decisionGate === 'object'
      ? {
          pending: run.decisionGate.pending === true,
          expiresAt: text(run.decisionGate.expiresAt || '', 40) || null,
        }
      : null;
  // revision 覆盖整份有界视图（标题/状态/发现/产物/预算等任意字段变化都换版本），
  // 避免 ETag 304 或 SSE graph.node 的 revision 在内容已变时仍保持不变。
  const base = {
    v: 1,
    runId: idText(run.id || '', 60),
    threadId: idText(run.threadId || run.id || '', 60),
    title: text(summarizeTitle(run.prompt || '') || '', 80),
    mode,
    modeLabel: MODE_LABELS[mode] || mode,
    state,
    outcome: typeof run.outcome === 'string' ? text(run.outcome, 20) || null : null,
    cancelled: run.cancelled === true || state === 'CANCELLED',
    derivedFrom: built.derivedFrom,
    legacy,
    legacyMode: legacy ? built.legacyMode || mode : '',
    counts,
    nodes,
    edges,
    stepMap,
    layers,
    budget: summarizeBudget(run.budget),
    decision: decisionGate,
    labels: {
      legacyNotice: legacy ? '旧模式推导视图' : '',
    },
    createdAt: text(run.createdAt || '', 40) || null,
    updatedAt: text(run.updatedAt || run.createdAt || '', 40) || null,
    startedAt: text(run.startedAt || '', 40) || null,
    endedAt: text(run.endedAt || '', 40) || null,
  };
  base.revision = hashOf(base);
  return base;
}

/**
 * 强制 GraphView 有界：裁剪节点/边/发现/产物/字符串，最后按字节预算收缩。
 */
export function boundGraphView(view) {
  if (!view || typeof view !== 'object') return view;
  const out = {
    ...view,
    nodes: (Array.isArray(view.nodes) ? view.nodes : []).slice(0, GRAPH_VIEW_LIMITS.maxNodes).map((node) => ({
      ...node,
      title: text(node.title || '', 80),
      error: text(node.error || '', 120),
      findings: (Array.isArray(node.findings) ? node.findings : [])
        .slice(0, GRAPH_VIEW_LIMITS.maxFindingsPerNode)
        .map((item) => ({ ...item, text: text(item.text || '', 120) })),
      artifacts: {
        count: Math.max(0, Math.floor(finiteNumber(node.artifacts?.count, 0))),
        items: (Array.isArray(node.artifacts?.items) ? node.artifacts.items : [])
          .slice(0, GRAPH_VIEW_LIMITS.maxArtifactsPerNode)
          .map((item) => text(item, 120)),
      },
      stepIds: (Array.isArray(node.stepIds) ? node.stepIds : []).slice(
        0,
        GRAPH_VIEW_LIMITS.maxStepIdsPerNode,
      ),
    })),
    edges: (Array.isArray(view.edges) ? view.edges : []).slice(0, GRAPH_VIEW_LIMITS.maxEdges),
  };
  if (graphViewBytes(out) <= GRAPH_VIEW_LIMITS.maxBytes) return out;
  // 字节预算收缩：先裁掉复核/发现明细与多余边，再压短文本。
  for (const node of out.nodes) {
    node.reviews = { ...node.reviews, findings: [], verdicts: (node.reviews?.verdicts || []).slice(-4) };
    node.findings = node.findings.slice(0, 2).map((item) => ({ ...item, text: text(item.text, 64) }));
    node.artifacts = { count: node.artifacts.count, items: node.artifacts.items.slice(0, 2) };
    node.stepIds = node.stepIds.slice(0, 6);
  }
  out.edges = out.edges.slice(0, 40);
  if (graphViewBytes(out) <= GRAPH_VIEW_LIMITS.maxBytes) return out;
  out.edges = out.edges.slice(0, 24);
  for (const node of out.nodes) {
    node.findings = [];
    node.reviews = {
      count: node.reviews?.count || 0,
      status: node.reviews?.status || '',
      verdicts: [],
      issueCount: node.reviews?.issueCount || 0,
      summary: '',
      findings: [],
    };
    node.artifacts = { count: node.artifacts.count, items: [] };
    node.error = '';
    node.title = text(node.title, 40);
  }
  if (graphViewBytes(out) <= GRAPH_VIEW_LIMITS.maxBytes) return out;
  out.edges = out.edges.slice(0, 12);
  out.stepMap = {};
  // 最后兜底：极端长标题/ID 场景继续收缩直到硬字节预算内。
  while (out.nodes.length && graphViewBytes(out) > GRAPH_VIEW_LIMITS.maxBytes) {
    const last = out.nodes[out.nodes.length - 1];
    if (last.title && last.title.length > 8) {
      last.title = last.title.slice(0, 8);
      continue;
    }
    if (last.harnessId) {
      last.harnessId = '';
      continue;
    }
    out.nodes.pop();
  }
  if (out.nodes.length !== (Array.isArray(view.nodes) ? view.nodes.length : 0)) {
    const nodes = out.nodes;
    out.counts = {
      total: nodes.length,
      done: nodes.filter((node) => node.status === 'COMPLETED').length,
      failed: nodes.filter((node) => node.status === 'FAILED' || node.status === 'TIMED_OUT').length,
      active: nodes.filter((node) => ['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(node.status))
        .length,
      blocked: nodes.filter((node) => node.status === 'BLOCKED').length,
      skipped: nodes.filter((node) => node.status === 'SKIPPED').length,
      needsHuman: nodes.filter((node) => node.needsHuman === true).length,
    };
    out.layers = nodes.reduce((max, node) => Math.max(max, node.layer || 0), 0) + (nodes.length ? 1 : 0);
    out.truncated = true;
  }
  return out;
}

export function graphViewBytes(view) {
  try {
    return Buffer.byteLength(JSON.stringify(view), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** 计算相邻两份 GraphView 的节点增量；结构变化（节点集/边/推导来源）单独标出。 */
export function diffGraphViews(prev, next) {
  if (!prev) {
    return {
      structural: true,
      nodes: Array.isArray(next?.nodes) ? next.nodes : [],
      edges: Array.isArray(next?.edges) ? next.edges : [],
      removed: [],
      revision: next?.revision || '',
    };
  }
  if (!next) return { structural: false, nodes: [], edges: [], removed: [], revision: '' };
  const prevById = new Map((prev.nodes || []).map((node) => [node.id, node]));
  const nextById = new Map((next.nodes || []).map((node) => [node.id, node]));
  const changed = [];
  for (const node of next.nodes || []) {
    const before = prevById.get(node.id);
    if (!before || JSON.stringify(before) !== JSON.stringify(node)) changed.push(node);
  }
  const removed = [...prevById.keys()].filter((id) => !nextById.has(id));
  const structural =
    prev.derivedFrom !== next.derivedFrom ||
    prev.mode !== next.mode ||
    JSON.stringify(prev.edges || []) !== JSON.stringify(next.edges || []) ||
    removed.length > 0 ||
    [...nextById.keys()].some((id) => !prevById.has(id));
  return {
    structural,
    nodes: changed,
    edges: structural ? next.edges || [] : [],
    removed,
    revision: next.revision || '',
  };
}
