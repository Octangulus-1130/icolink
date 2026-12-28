/**
 * 统一草稿 GraphPatch（R2 预留 + 最小自然语言改图）。
 *
 * 纯函数、不读 DOM：右侧工作台、store reducer 与后续对话改图都走这里，
 * 输出仍是普通 workflow-model 节点，没有第二套编辑器状态。
 */

import { t } from '../i18n.js';
import { autoLayout, connect, createNode, disconnect, nextNodeId, removeNodes } from '../workflow-model.js';

function cloneNodes(nodes) {
  return (nodes || []).map((node) => ({
    ...node,
    dependencies: [...(node.dependencies || [])],
    retryPolicy: { ...(node.retryPolicy || {}) },
    reviewPolicy: { ...(node.reviewPolicy || {}) },
    condition: node.condition ? { ...node.condition } : null,
    branch: node.branch ? { ...node.branch } : null,
    files: Array.isArray(node.files) ? [...node.files] : node.files,
    position: node.position ? { ...node.position } : null,
  }));
}

function applyAddNode(state, op) {
  const raw = op.node && typeof op.node === 'object' ? op.node : op;
  const kind = raw.kind || 'agent';
  const id = raw.id || nextNodeId(state.nodes);
  if (state.nodes.some((node) => node.id === id)) {
    state.problems.push(t('节点 id 重复：{id}', { id }));
    return;
  }
  const existing = new Set(state.nodes.map((node) => node.id));
  const node = {
    ...createNode(kind),
    ...raw,
    kind,
    id,
    dependencies: (raw.dependencies || []).filter((dep) => existing.has(dep)),
    position: raw.position ? { ...raw.position } : null,
  };
  state.nodes = [...state.nodes, node];
  state.selectedId = id;
  state.applied.push({ op: 'addNode', id });
}

function applyUpdateNode(state, op) {
  const id = op.id || op.nodeId;
  const index = state.nodes.findIndex((node) => node.id === id);
  if (index < 0) {
    state.problems.push(t('找不到节点：{id}', { id: id || '' }));
    return;
  }
  const patch = op.patch && typeof op.patch === 'object' ? op.patch : {};
  const current = state.nodes[index];
  const existing = new Set(state.nodes.map((node) => node.id));
  const next = { ...current, ...patch, id: current.id };
  if (Array.isArray(patch.dependencies)) {
    next.dependencies = patch.dependencies.filter((dep) => existing.has(dep));
  }
  state.nodes = state.nodes.map((node, itemIndex) => (itemIndex === index ? next : node));
  state.applied.push({ op: 'updateNode', id });
}

function applyEdge(state, op, add) {
  const result = add
    ? connect(state.nodes, op.from, op.to, { matches: op.matches !== false })
    : disconnect(state.nodes, op.from, op.to);
  if (!result.ok) {
    state.problems.push(result.error || t('连接失败'));
    return;
  }
  state.nodes = result.nodes;
  state.applied.push({ op: add ? 'addEdge' : 'removeEdge', from: op.from, to: op.to });
}

/**
 * 对草稿应用 GraphPatch。
 * @param {{nodes: Array}} draft
 * @param {{ops: Array}|Array} patch
 * @returns {{ok: boolean, draft: object, applied: Array, problems: string[]}}
 */
export function applyGraphPatch(draft, patch) {
  const ops = Array.isArray(patch) ? patch : Array.isArray(patch?.ops) ? patch.ops : [];
  const state = {
    nodes: cloneNodes(draft?.nodes || []),
    selectedId: draft?.selectedId || '',
    applied: [],
    problems: [],
  };
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.op === 'addNode') applyAddNode(state, op);
    else if (op.op === 'updateNode') applyUpdateNode(state, op);
    else if (op.op === 'removeNode') {
      const id = op.id || op.nodeId;
      state.nodes = removeNodes(state.nodes, [id]);
      if (state.selectedId === id) state.selectedId = '';
      state.applied.push({ op: 'removeNode', id });
    } else if (op.op === 'addEdge') applyEdge(state, op, true);
    else if (op.op === 'removeEdge') applyEdge(state, op, false);
    else state.problems.push(t('不支持的图改动：{op}', { op: String(op.op || '') }));
  }
  return {
    ok: state.problems.length === 0,
    draft: {
      ...(draft || {}),
      nodes: state.nodes,
      selectedId: state.selectedId,
    },
    applied: state.applied,
    problems: state.problems,
  };
}

/** 把 harnesses 归一化成可用 id 列表；没有列表时返回空。 */
export function usableHarnessIds(harnesses) {
  const out = [];
  for (const item of Array.isArray(harnesses) ? harnesses : []) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
    else if (item && typeof item === 'object' && item.id) {
      if (item.detected === false || item.authStatus === 'missing') continue;
      out.push(String(item.id));
    }
  }
  return [...new Set(out)];
}

function resolveHarness(token, harnesses) {
  const wanted = String(token || '').trim();
  if (!wanted) return '';
  const list = Array.isArray(harnesses) ? harnesses : [];
  const ids = usableHarnessIds(harnesses);
  const lower = wanted.toLowerCase();
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (item.toLowerCase() === lower) return item;
      continue;
    }
    if (String(item.id).toLowerCase() === lower) return String(item.id);
    if (String(item.name || '').toLowerCase() === lower) return String(item.id);
  }
  if (!ids.length) return wanted;
  return ids.find((id) => id.toLowerCase() === lower) || '';
}

function differentHarness(upstream, harnesses) {
  const ids = usableHarnessIds(harnesses);
  if (!ids.length) return '';
  const used = upstream?.assignedHarness || '';
  return ids.find((id) => id !== used) || '';
}

function lastNodeOf(nodes, predicate) {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (!predicate || predicate(nodes[index])) return nodes[index];
  }
  return null;
}

function resolveTarget(nodes, selectedId, predicate = (node) => node.kind === 'agent') {
  const selected = nodes.find((node) => node.id === selectedId);
  if (selected && predicate(selected)) return selected;
  return lastNodeOf(nodes, predicate);
}

function makeIdFactory(nodes) {
  let temp = [...nodes];
  return () => {
    const id = nextNodeId(temp);
    temp = [...temp, { id }];
    return id;
  };
}

function rewireDependents(nodes, fromId, toId) {
  return nodes.map((node) => {
    if (node.kind !== 'agent') return node;
    if (!Array.isArray(node.dependencies) || !node.dependencies.includes(fromId)) return node;
    if (node.id === toId) return node;
    return {
      ...node,
      dependencies: node.dependencies.map((dep) => (dep === fromId ? toId : dep)),
    };
  });
}

function buildReviewOps(nodes, selectedId, harnesses) {
  let list = cloneNodes(nodes);
  const nextId = makeIdFactory(list);
  let upstream = resolveTarget(list, selectedId);
  const ops = [];
  if (!upstream) {
    const firstId = nextId();
    const harness = usableHarnessIds(harnesses)[0] || null;
    ops.push({
      op: 'addNode',
      node: {
        id: firstId,
        kind: 'agent',
        title: t('任务 1'),
        description: t('完成这一步任务并说明结果。'),
        assignedHarness: harness,
        dependencies: [],
      },
    });
    upstream = { id: firstId, kind: 'agent', title: t('任务 1'), assignedHarness: harness };
    list = [...list, { id: firstId, kind: 'agent', assignedHarness: harness }];
    ops.push({
      op: 'addNode',
      node: {
        id: nextId(),
        kind: 'verify',
        title: t('独立复核'),
        dependencies: [firstId],
        assignedHarness: differentHarness(upstream, harnesses) || undefined,
      },
    });
    const verifyId = ops[ops.length - 1].node.id;
    if (!ops[ops.length - 1].node.assignedHarness)
      return { ok: false, reason: t('需要至少两个不同的执行者来做独立复核') };
    list = [...list, { id: verifyId, kind: 'verify' }];
    return { ok: true, ops, summary: t('加了一步独立复核') };
  }
  const reviewer = differentHarness(upstream, harnesses);
  if (!reviewer) return { ok: false, reason: t('需要至少两个不同的执行者来做独立复核') };
  const verifyId = nextId();
  ops.push({
    op: 'addNode',
    node: {
      id: verifyId,
      kind: 'verify',
      title: t('独立复核'),
      dependencies: [upstream.id],
      assignedHarness: reviewer,
      reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
    },
  });
  const rewired = rewireDependents(list, upstream.id, verifyId);
  for (const node of rewired) {
    const before = list.find((item) => item.id === node.id);
    if (before && before.dependencies?.join('\u0000') !== node.dependencies.join('\u0000')) {
      ops.push({ op: 'updateNode', id: node.id, patch: { dependencies: node.dependencies } });
    }
  }
  return { ok: true, ops, summary: t('加了一步独立复核') };
}

function buildChangeExecutorOps(nodes, selectedId, harnesses, targetWord, executorWord) {
  const harness = resolveHarness(executorWord, harnesses);
  if (!harness) return { ok: false, reason: t('没有找到执行者「{name}」', { name: executorWord }) };
  let target = null;
  const genericTarget = /^(?:执行者|验证者|复核者|执行人|节点|当前节点|当前|选中节点|the)$/i.test(
    String(targetWord || ''),
  );
  if (targetWord && !genericTarget) {
    const lower = targetWord.toLowerCase();
    if (/复核|验证|审查|review|verify/.test(lower)) {
      target = resolveTarget(nodes, selectedId, (node) => node.kind === 'verify');
      if (!target) return { ok: false, reason: t('还没有复核节点，请先加一步复核') };
    } else {
      target =
        nodes.find(
          (node) =>
            node.id.toLowerCase() === lower ||
            String(node.title || '')
              .toLowerCase()
              .includes(lower) ||
            String(node.assignedHarness || '').toLowerCase() === lower,
        ) || null;
      if (!target) return { ok: false, reason: t('没有找到节点「{name}」', { name: targetWord }) };
    }
  } else {
    target = resolveTarget(nodes, selectedId, (node) => node.kind === 'agent' || node.kind === 'verify');
    if (!target) return { ok: false, reason: t('右侧还没有节点，请先添加一个节点') };
  }
  const isVerify = target.kind === 'verify';
  const ops = [{ op: 'updateNode', id: target.id, patch: { assignedHarness: harness } }];
  const summary = isVerify
    ? t('已把复核执行者改为 {name}', { name: harness })
    : t('已把「{title}」的执行者改为 {name}', { title: target.title || target.id, name: harness });
  return { ok: true, ops, summary };
}

function buildAddTaskOps(nodes, selectedId, harnesses) {
  const list = cloneNodes(nodes);
  const nextId = makeIdFactory(list);
  const selected = list.find((node) => node.id === selectedId);
  const anchor = selected || lastNodeOf(list, (node) => node.kind === 'agent');
  const id = nextId();
  const harness = usableHarnessIds(harnesses)[0] || null;
  const count = list.filter((node) => node.kind === 'agent').length + 1;
  const ops = [
    {
      op: 'addNode',
      node: {
        id,
        kind: 'agent',
        title: t('任务 {n}', { n: count }),
        description: t('完成这一步任务并说明结果。'),
        assignedHarness: harness,
        dependencies: anchor ? [anchor.id] : [],
      },
    },
  ];
  return { ok: true, ops, summary: t('加了一步任务'), anchorId: anchor?.id || '' };
}

/**
 * 解析最小自然语言改图指令。
 * handled=false 表示不是改图指令，应按普通对话发送。
 */
export function parseDraftCommand(text, ctx = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { handled: false };
  const nodes = Array.isArray(ctx.nodes) ? ctx.nodes : [];
  const selectedId = ctx.selectedId || '';
  const harnesses = ctx.harnesses || [];

  if (
    /^(?:请|帮我)?\s*(?:加|添加|新增|增加|来)(?:一个|一步|个)?\s*(?:独立的?)?\s*复核/.test(raw) ||
    /\badd\s+(?:a\s+|an\s+)?(?:independent\s+)?review\b/i.test(raw)
  ) {
    const built = buildReviewOps(nodes, selectedId, harnesses);
    return built.ok
      ? { handled: true, ok: true, patch: { ops: built.ops }, summary: built.summary }
      : { handled: true, ok: false, reason: built.reason };
  }

  if (
    /^(?:请|帮我)?\s*(?:加|添加|新增|增加|来)(?:一个|一步|个)?\s*(?:普通)?\s*任务/.test(raw) ||
    /^\s*add\s+(?:a\s+)?task\b/i.test(raw)
  ) {
    const built = buildAddTaskOps(nodes, selectedId, harnesses);
    return { handled: true, ok: true, patch: { ops: built.ops }, summary: built.summary };
  }

  const patterns = [
    {
      re: /^(?:请|帮我)?\s*(?:把|将)\s*([^\s，,。]+?)\s*(?:的)?\s*(?:执行者|验证者|复核者|执行人)?\s*(?:换|改|设|调整)(?:成|为)\s*([A-Za-z0-9_\-\u4e00-\u9fa5]+)/i,
      word: true,
    },
    {
      re: /^(?:请|帮我)?\s*(?:把|将)?\s*(?:当前)?(?:选中)?(?:节点)?(?:的)?\s*(?:执行者|验证者|复核者|harness)\s*(?:换|改|设|调整)(?:成|为)?\s*([A-Za-z0-9_\-\u4e00-\u9fa5]+)/i,
      word: false,
    },
    {
      re: /^\s*(?:change|set|switch)\s+(?:the\s+)?(?:(executor|reviewer|harness)\s+)?(?:of\s+([^\s]+)\s+)?(?:to|as)\s+([A-Za-z0-9_-]+)/i,
      en: true,
    },
  ];
  for (const item of patterns) {
    const match = item.re.exec(raw);
    if (!match) continue;
    let targetWord = '';
    let executorWord = '';
    if (item.en) {
      targetWord = match[1] ? '' : match[2] || '';
      executorWord = match[3] || '';
    } else if (item.word) {
      targetWord = match[1] || '';
      executorWord = match[2] || '';
    } else {
      executorWord = match[1] || '';
    }
    const built = buildChangeExecutorOps(nodes, selectedId, harnesses, targetWord, executorWord);
    return built.ok
      ? { handled: true, ok: true, patch: { ops: built.ops }, summary: built.summary }
      : { handled: true, ok: false, reason: built.reason };
  }
  return { handled: false };
}

function intentSegments(text) {
  return String(text || '')
    .split(/\s*(?:→|->|=>|；|;|\n|,|，|\bthen\b|然后|接着)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * 空画布自然语言入口：把一句短语拆成可运行的普通节点链（最多 6 步）。
 * 不是特殊模板/专用运行时，生成结果与手动搭出的图完全同构。
 */
export function parseFlowIntent(text, ctx = {}) {
  const segments = intentSegments(text).slice(0, 6);
  if (!segments.length) return { ok: false, reason: t('先描述想要的流程') };
  const ids = usableHarnessIds(ctx.harnesses);
  const nodes = [];
  let lastId = '';
  let lastAgentId = '';
  let agentCount = 0;
  let harnessCursor = 0;
  for (const segment of segments) {
    const isReview = /复核|验证|审查|review|verify|检查/i.test(segment) && nodes.length > 0;
    if (isReview) {
      const upstream = nodes.find((node) => node.id === lastAgentId) || null;
      if (!upstream) continue;
      const used = upstream.assignedHarness || '';
      const reviewer = ids.find((id) => id !== used) || ids[0] || '';
      if (!reviewer) return { ok: false, reason: t('没有可用的执行者') };
      const id = nextNodeId([...nodes]);
      nodes.push({
        ...createNode('verify'),
        id,
        kind: 'verify',
        title: t('独立复核'),
        description: '',
        dependencies: [upstream.id],
        assignedHarness: reviewer,
        reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
      });
      lastId = id;
      continue;
    }
    const isSummary =
      /汇总|总结|主持|综合|裁决|summary|summarize|aggregate/i.test(segment) && nodes.length > 0;
    const harness = ids.length ? ids[harnessCursor % ids.length] : null;
    const id = nextNodeId([...nodes]);
    if (isSummary) {
      const leafAgents = nodes.filter(
        (node) =>
          node.kind === 'agent' && !nodes.some((other) => (other.dependencies || []).includes(node.id)),
      );
      const deps = (leafAgents.length ? leafAgents : nodes.filter((node) => node.kind === 'agent')).map(
        (node) => node.id,
      );
      nodes.push({
        ...createNode('agent'),
        id,
        kind: 'agent',
        title: t('汇总'),
        description: t('汇总上游结果，给出结论与下一步建议。'),
        dependencies: [...new Set(deps)],
        assignedHarness: harness,
      });
      lastId = id;
      continue;
    }
    agentCount += 1;
    harnessCursor += 1;
    const titleText = segment.length > 18 ? `${segment.slice(0, 17)}…` : segment;
    const deps = [];
    if (lastId) deps.push(lastId);
    nodes.push({
      ...createNode('agent'),
      id,
      kind: 'agent',
      title: titleText || t('任务 {n}', { n: agentCount }),
      description: segment,
      dependencies: deps,
      assignedHarness: harness,
    });
    lastId = id;
    lastAgentId = id;
  }
  if (!nodes.length) return { ok: false, reason: t('先描述想要的流程') };
  return { ok: true, nodes: autoLayout(nodes), summary: t('已根据描述生成 {n} 个节点', { n: nodes.length }) };
}
