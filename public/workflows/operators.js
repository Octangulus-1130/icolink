/**
 * 右侧简化工作台的“＋ 添加”高阶算子。
 *
 * 所有算子只生成普通 workflow-model 节点并自动接线（默认合理值与自动分配），
 * 不引入专用模板/专用运行时；生成后仍可用高级编辑逐字段修改。
 */

/* eslint-disable complexity -- 算子分派按 op 扁平展开，便于逐项核对自动接线与默认值。 */
import { t } from '../i18n.js';
import { autoLayout, createNode, nextNodeId } from '../workflow-model.js';
import { usableHarnessIds } from '../app/graph-patch.js';

export const OPERATORS = Object.freeze([
  { id: 'task', label: '任务', hint: '添加一个执行任务，自动接在选中节点之后' },
  { id: 'parallel', label: '并行组', hint: '并行添加两个任务，自动从选中节点分叉' },
  { id: 'review', label: '复核', hint: '在选中任务后加一步独立复核' },
  { id: 'condition', label: '条件', hint: '按上游输出走成立/不成立两条分支' },
  { id: 'loop', label: '迭代', hint: '加一个“执行 + 复核返工”的有界迭代' },
  { id: 'aggregate', label: '汇总', hint: '汇总当前所有末端结果并给出结论' },
  { id: 'trigger', label: '自动化', hint: '自动化触发入口（后续批次接入，可在自动化总览配置）' },
]);

const MAX_NODES = 32;

function nextIdFactory(nodes) {
  let temp = [...nodes];
  return () => {
    const id = nextNodeId(temp);
    temp = [...temp, { id }];
    return id;
  };
}

function harnessAt(ids, offset = 0) {
  if (!ids.length) return null;
  return ids[offset % ids.length];
}

function differentHarness(ids, upstreamHarness) {
  if (!ids.length) return '';
  return ids.find((id) => id !== upstreamHarness) || '';
}

function agentNode(id, title, description, deps, harness) {
  return {
    ...createNode('agent'),
    id,
    kind: 'agent',
    title,
    description,
    dependencies: deps,
    assignedHarness: harness,
  };
}

function terminalIds(nodes, kinds = null) {
  const leaves = nodes.filter(
    (node) =>
      (!kinds || kinds.includes(node.kind)) &&
      !nodes.some((other) => (other.dependencies || []).includes(node.id)),
  );
  return leaves.map((node) => node.id);
}

function lastOfKind(nodes, kind) {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (nodes[index].kind === kind) return nodes[index];
  }
  return null;
}

function ensureAgentUpstream(nodes, anchor, ids, nextId) {
  if (anchor?.kind === 'agent') return { upstream: anchor, created: false, id: '' };
  const existing = lastOfKind(nodes, 'agent');
  if (existing) return { upstream: existing, created: false, id: '' };
  const id = nextId();
  const created = agentNode(id, t('任务 1'), t('完成这一步任务并说明结果。'), [], harnessAt(ids, 0));
  return { upstream: created, created: true, id };
}

function rewireAfter(nodes, fromId, toId) {
  return nodes.map((node) => {
    if (node.kind !== 'agent') return node;
    if (node.id === toId || !Array.isArray(node.dependencies)) return node;
    if (!node.dependencies.includes(fromId)) return node;
    return {
      ...node,
      dependencies: node.dependencies.map((dep) => (dep === fromId ? toId : dep)),
    };
  });
}

function finish(fullNodes, selectedId) {
  return { ok: true, nodes: autoLayout(fullNodes), selectedId };
}

/**
 * @param {Array} nodes 当前草稿节点
 * @param {string} op 算子 id
 * @param {{selectedId?: string, harnesses?: Array}} options
 */
export function applyOperator(nodes, op, options = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (list.length >= MAX_NODES) {
    return { ok: false, nodes: list, reason: t('节点数量已达到上限（{n}）', { n: MAX_NODES }) };
  }
  const ids = usableHarnessIds(options.harnesses);
  const selectedId = options.selectedId || '';
  const anchor = list.find((node) => node.id === selectedId) || null;
  const nextId = nextIdFactory(list);

  if (op === 'trigger') {
    return {
      ok: false,
      placeholder: true,
      nodes: list,
      reason: t('自动化节点将在后续批次接入；当前可在自动化总览创建定时自动化。'),
    };
  }

  if (op === 'task') {
    const base = anchor ? list : list;
    const id = nextId();
    const deps = anchor ? [anchor.id] : terminalIds(base).slice(-1);
    const node = agentNode(
      id,
      t('任务 {n}', { n: list.filter((item) => item.kind === 'agent').length + 1 }),
      t('完成这一步任务并说明结果。'),
      deps,
      harnessAt(ids, 0),
    );
    let next = [...list, node];
    if (anchor) next = rewireAfter(next, anchor.id, id);
    return finish(next, id);
  }

  if (op === 'parallel') {
    const idA = nextId();
    const idB = nextId();
    const deps = anchor ? [anchor.id] : terminalIds(list).slice(-1);
    const nodeA = agentNode(
      idA,
      t('并行任务 A'),
      t('从同一上游并行完成其中一份工作。'),
      deps,
      harnessAt(ids, 0),
    );
    const nodeB = agentNode(
      idB,
      t('并行任务 B'),
      t('从同一上游并行完成另一份工作。'),
      deps,
      harnessAt(ids, 1),
    );
    return finish([...list, nodeA, nodeB], idA);
  }

  if (op === 'aggregate') {
    const id = nextId();
    const leafAgents = terminalIds(list, ['agent', 'verify']);
    const deps = leafAgents.length
      ? leafAgents
      : anchor?.kind === 'agent'
        ? [anchor.id]
        : list.filter((item) => item.kind === 'agent').map((item) => item.id);
    const node = agentNode(id, t('汇总'), t('汇总上游结果，给出结论与下一步建议。'), deps, harnessAt(ids, 0));
    return finish([...list, node], id);
  }

  // review / condition / loop 都需要一个任务节点作为上游。
  const prepared = ensureAgentUpstream(list, anchor, ids, nextId);
  const base = prepared.created ? [...list, prepared.upstream] : list;
  const upstream = prepared.upstream;
  const upstreamId = upstream.id;
  if (!upstreamId) {
    return { ok: false, nodes: list, reason: t('请先添加一个任务节点') };
  }

  if (op === 'review') {
    const reviewer = differentHarness(ids, upstream.assignedHarness);
    if (!reviewer) {
      return { ok: false, nodes: list, reason: t('需要至少两个不同的执行者来做独立复核') };
    }
    const id = nextId();
    const verify = {
      ...createNode('verify'),
      id,
      kind: 'verify',
      title: t('独立复核'),
      description: t('独立复核上游结果；不通过时返工。'),
      dependencies: [upstreamId],
      assignedHarness: reviewer,
      reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
    };
    let next = [...base, verify];
    if (!prepared.created) next = rewireAfter(next, upstreamId, id);
    return finish(next, id);
  }

  if (op === 'loop') {
    const reviewer = differentHarness(ids, upstream.assignedHarness);
    if (!reviewer) {
      return { ok: false, nodes: list, reason: t('需要至少两个不同的执行者来做独立复核') };
    }
    const iterId = nextId();
    const verifyId = nextId();
    const iterAgent = agentNode(
      iterId,
      t('迭代任务'),
      t('按上游结果迭代改进，直到复核通过或达到轮次上限。'),
      [upstreamId],
      upstream.assignedHarness || harnessAt(ids, 0),
    );
    const verify = {
      ...createNode('verify'),
      id: verifyId,
      kind: 'verify',
      title: t('迭代复核'),
      description: '',
      dependencies: [iterId],
      assignedHarness: reviewer,
      reviewPolicy: { maxRevisions: 2, independence: 'different-harness' },
    };
    // 先改接原图里的下游，再把迭代两块并进来：避免把新加的迭代任务一起改到复核后面成环。
    const existing = prepared.created ? base : rewireAfter(base, upstreamId, verifyId);
    const next = [...existing, iterAgent, verify];
    return finish(next, iterId);
  }

  if (op === 'condition') {
    const condId = nextId();
    const yesId = nextId();
    const noId = nextId();
    const condition = {
      ...createNode('condition'),
      id: condId,
      kind: 'condition',
      title: t('条件判断'),
      description: '',
      dependencies: [upstreamId],
      condition: { op: 'contains', value: t('通过') },
    };
    const yes = {
      ...agentNode(yesId, t('成立分支'), t('上游输出满足条件时执行这一步。'), [condId], harnessAt(ids, 0)),
      branch: { ref: condId, matches: true },
    };
    const no = {
      ...agentNode(noId, t('不成立分支'), t('上游输出不满足条件时执行这一步。'), [condId], harnessAt(ids, 1)),
      branch: { ref: condId, matches: false },
    };
    const next = [...base, condition, yes, no];
    return finish(next, yesId);
  }

  return { ok: false, nodes: list, reason: t('不支持的操作：{op}', { op: String(op || '') }) };
}
