/**
 * 可视化编辑器的画布模型（A-404）。
 *
 * 这里只做「节点、边、坐标」的增删改与自检，不碰 DOM、不发请求——
 * 这样连线规则、自动布局和环路判断可以在 node --test 里直接验证，
 * 不用起浏览器。渲染与交互在 workflows.js。
 *
 * 数据形状与模板一致：节点就是 `graph.tasks[]` 的一项。编辑器不另造一套
 * 中间格式，避免「画布上是对的、保存下来变了」。
 */

import { t } from './i18n.js';

export const KINDS = Object.freeze({
  agent: {
    label: '任务',
    hint: '交给一个 Harness 执行',
    inputs: true,
    outputs: true,
  },
  verify: {
    label: '验证',
    hint: '对上游任务做独立复核，不通过就打回重做',
    inputs: true,
    outputs: true,
  },
  condition: {
    label: '条件',
    hint: '看上游任务的输出，决定走「成立」还是「不成立」那一侧',
    inputs: true,
    // 条件本身不执行，但它是分支边的起点：没有出口就画不出两条分支。
    outputs: true,
    branches: true,
  },
  input: {
    label: '文件输入',
    hint: '把已有文件交给下游任务读',
    inputs: false,
    outputs: true,
  },
  output: {
    label: '文件产出',
    hint: '要求上游任务交付这些文件',
    inputs: true,
    outputs: false,
  },
  join: {
    label: '汇合',
    hint: '多条分支汇到一起，决定下游什么时候开始',
    inputs: true,
    outputs: true,
  },
  subflow: {
    label: '子工作流',
    hint: '把另一份模板当成一个节点，启动前展开成任务',
    inputs: true,
    outputs: true,
  },
  trigger: {
    label: '触发器',
    hint: '流程入口：手动/定时/文件/外部事件/运行完成/MCP，不编译为执行任务',
    inputs: false,
    outputs: true,
  },
});

export const KIND_ORDER = Object.freeze([
  'agent',
  'verify',
  'condition',
  'input',
  'output',
  'join',
  'subflow',
]);

/** 汇合策略：all 是默认（都等齐），any 任一成功，quorum 够数即可。 */
export const JOIN_MODES = Object.freeze({
  all: { label: '全部成功', hint: '所有上游都完成后才开始下游' },
  any: { label: '任一成功', hint: '任意一条上游成功就开始下游，其余不等' },
  quorum: { label: '够数即可', hint: '成功数量达到设定值就开始下游' },
});

/** 复核独立性策略白名单（A-01）。旧模板没有该字段时按不同 Harness 兼容。 */
export const REVIEW_INDEPENDENCE = Object.freeze([
  'different-harness',
  'different-provider',
  'different-family',
]);

/** 复核独立性值 → 界面标签；未知值回落默认不同 Harness。 */
export function reviewIndependenceLabel(value) {
  const key =
    typeof value === 'string' && REVIEW_INDEPENDENCE.includes(value.trim().toLowerCase())
      ? value.trim().toLowerCase()
      : 'different-harness';
  if (key === 'different-provider') return '不同服务提供方';
  if (key === 'different-family') return '不同模型家族';
  return '不同 Harness';
}

/** 节点实际生效的复核独立性：显式设置优先，否则跟随模板策略。 */
export function effectiveIndependenceOf(node, template) {
  const policy = node?.reviewPolicy;
  if (policy?.independenceExplicit === true && REVIEW_INDEPENDENCE.includes(policy.independence)) {
    return policy.independence;
  }
  const templatePolicy = template?.reviewPolicy?.independence;
  if (REVIEW_INDEPENDENCE.includes(templatePolicy)) return templatePolicy;
  const own = policy?.independence;
  return REVIEW_INDEPENDENCE.includes(own) ? own : 'different-harness';
}

function reviewPolicyOf(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawIndependence =
    typeof source.independence === 'string' ? source.independence.trim().toLowerCase() : '';
  const independence = REVIEW_INDEPENDENCE.includes(rawIndependence) ? rawIndependence : 'different-harness';
  const policy = {
    ...source,
    maxRevisions: source.maxRevisions ?? 1,
    independence,
  };
  if (typeof source.independenceExplicit === 'boolean') {
    policy.independenceExplicit = source.independenceExplicit;
  } else {
    delete policy.independenceExplicit;
  }
  return policy;
}

/** 新增节点的默认值。字段与模板保持一致，保存时不用再翻译。 */
export function createNode(kind, position = null) {
  const meta = KINDS[kind] || KINDS.agent;
  return {
    id: '',
    kind: KINDS[kind] ? kind : 'agent',
    title: meta.label,
    description: '',
    assignedHarness: null,
    dependencies: [],
    requires: [],
    expectedOutput: [],
    inputArtifacts: [],
    retryPolicy: { maxAttempts: 2, fallbackHarness: null },
    reviewer: null,
    reviewPolicy: { maxRevisions: 1, independence: 'different-harness' },
    when: null,
    // 崩溃恢复（A-406）：默认不允许自动重跑，见 workflows.js 的说明。
    recoverySafe: false,
    files: kind === 'input' || kind === 'output' ? [] : undefined,
    condition: kind === 'condition' ? { op: 'contains', value: '' } : null,
    trigger:
      kind === 'trigger'
        ? { type: 'manual', enabled: false, permissions: { fullAccess: false, sandboxMode: 'inherit' } }
        : null,
    branch: null,
    // 汇合策略（只对 join 节点有意义），与模板字段同名。
    joinMode: kind === 'join' ? 'all' : null,
    joinCount: kind === 'join' ? 2 : 0,
    // 子工作流引用哪份模板（只对 subflow 节点有意义）。
    templateId: '',
    position: position ? { x: Math.round(position.x), y: Math.round(position.y) } : null,
  };
}

/** 生成一个没被占用的短 id：会进运行时任务 id，只用小写字母数字与下划线。 */
export function nextNodeId(nodes) {
  const used = new Set((nodes || []).map((node) => node.id));
  for (let index = 1; index < 10000; index += 1) {
    const id = `n${index}`;
    if (!used.has(id)) return id;
  }
  return `n${Date.now().toString(36)}`;
}

function clone(nodes) {
  return (nodes || []).map((node) => ({
    ...node,
    dependencies: [...(node.dependencies || [])],
    requires: [...(node.requires || [])],
    expectedOutput: [...(node.expectedOutput || [])],
    inputArtifacts: [...(node.inputArtifacts || [])],
    retryPolicy: { ...(node.retryPolicy || {}) },
    reviewPolicy: { ...(node.reviewPolicy || {}) },
    files: Array.isArray(node.files) ? [...node.files] : node.files,
    condition: node.condition ? { ...node.condition } : null,
    branch: node.branch ? { ...node.branch } : null,
    joinMode: node.joinMode || null,
    joinCount: Number(node.joinCount) || 0,
    templateId: node.templateId || '',
    position: node.position ? { ...node.position } : null,
  }));
}

/** 从模板读出画布节点；旧模板没有 kind 时按任务处理。 */
function copyOr(value, fallback) {
  return value ? { ...value } : fallback;
}

function copyList(value) {
  return Array.isArray(value) ? [...value] : [];
}

function taskPosition(task) {
  const x = Number(task.position?.x);
  const y = Number(task.position?.y);
  return task.position && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function templateCondition(task, kind) {
  if (task.condition) return { ...task.condition };
  return kind === 'condition' ? { op: 'contains', value: '' } : null;
}

function templateJoin(task, kind) {
  if (kind !== 'join') return { joinMode: null, joinCount: 0 };
  return { joinMode: task.joinMode || 'all', joinCount: Number(task.joinCount) || 0 };
}

function taskFromTemplate(task) {
  const kind = KINDS[task.kind] ? task.kind : 'agent';
  const join = templateJoin(task, kind);
  return {
    id: String(task.id || ''),
    kind,
    title: String(task.title || ''),
    description: String(task.description || ''),
    assignedHarness: task.assignedHarness || null,
    dependencies: copyList(task.dependencies),
    requires: copyList(task.requires),
    expectedOutput: copyList(task.expectedOutput),
    inputArtifacts: copyList(task.inputArtifacts),
    retryPolicy: copyOr(task.retryPolicy, { maxAttempts: 2, fallbackHarness: null }),
    reviewer: task.reviewer || null,
    reviewPolicy: reviewPolicyOf(task.reviewPolicy),
    when: copyOr(task.when, null),
    recoverySafe: task.recoverySafe === true,
    files: copyList(task.files),
    condition: templateCondition(task, kind),
    branch: copyOr(task.branch, null),
    joinMode: join.joinMode,
    joinCount: join.joinCount,
    templateId: kind === 'subflow' ? String(task.templateId || '') : '',
    trigger:
      kind === 'trigger' && task.trigger && typeof task.trigger === 'object' ? { ...task.trigger } : null,
    position: taskPosition(task),
  };
}

/** 从模板读出画布节点；旧模板没有 kind 时按任务处理。 */
export function nodesFromTemplate(template) {
  const tasks = Array.isArray(template?.graph?.tasks) ? template.graph.tasks : [];
  return tasks.map(taskFromTemplate);
}

/** 画布节点 → 模板里的任务数组。空字段不写，导出的 JSON 才不会满是 null。 */
export function nodesToTasks(nodes) {
  // eslint-disable-next-line complexity -- 画布节点转任务逐字段保留（含 trigger 透传）。
  return (nodes || []).map((node) => {
    const task = {
      id: node.id,
      kind: node.kind,
      title: node.title,
      description: node.description,
      dependencies: [...(node.dependencies || [])],
    };
    if (node.assignedHarness) task.assignedHarness = node.assignedHarness;
    if (node.requires?.length) task.requires = [...node.requires];
    if (node.expectedOutput?.length) task.expectedOutput = [...node.expectedOutput];
    if (node.inputArtifacts?.length) task.inputArtifacts = [...node.inputArtifacts];
    // 这两个策略总是写出来：验证节点把 maxRevisions 设成 0 时，省略字段
    // 会被服务端按默认值 1 读回，等于「不改」被悄悄改成「改一版」。
    if (node.retryPolicy) task.retryPolicy = { ...node.retryPolicy };
    if (node.reviewPolicy) task.reviewPolicy = reviewPolicyOf(node.reviewPolicy);
    if (node.when) task.when = { ...node.when };
    if (node.recoverySafe === true) task.recoverySafe = true;
    // 文件节点始终写出 files（哪怕是空数组）：省略字段会被服务端按旧模板的
    // inputArtifacts/expectedOutput 回退，清空动作等于没发生。
    if (node.kind === 'input' || node.kind === 'output') task.files = [...(node.files || [])];
    if (node.condition) task.condition = { ...node.condition };
    if (node.branch) task.branch = { ...node.branch };
    // 汇合策略始终写出：省略 joinMode 会被服务端按 all 读回，
    // 用户选的「任一成功」在保存后静默变成「都等齐」。
    if (node.kind === 'join') {
      task.joinMode = node.joinMode || 'all';
      task.joinCount = Number(node.joinCount) || 0;
    }
    // 子工作流的模板引用始终写出：省略等于「没选」，保存后配置就没了。
    if (node.kind === 'subflow') task.templateId = String(node.templateId || '');
    if (node.kind === 'trigger' && node.trigger && typeof node.trigger === 'object') {
      const { secret: _secret, ...rest } = node.trigger;
      task.trigger = {
        ...rest,
        permissions: { ...(rest.permissions || {}), fullAccess: false },
      };
    }
    if (node.position) task.position = { ...node.position };
    return task;
  });
}

function metaOf(node) {
  return KINDS[node?.kind] || KINDS.agent;
}

/** 加一条边会不会成环：从 from 沿依赖往上走，能走到 to 就是环。
 *  （边 from→to 表示 to 依赖 from；若 from 已经依赖 to，再加就闭环。） */
function wouldCycle(nodes, fromId, toId) {
  const byId = new Map((nodes || []).map((node) => [node.id, node]));
  const seen = new Set();
  const stack = [fromId];
  while (stack.length) {
    const id = stack.pop();
    if (id === toId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    for (const dep of node?.dependencies || []) stack.push(dep);
  }
  return false;
}

/**
 * 连一条边。
 *
 * 返回 `{ok, nodes, error}`。四种节点的端口方向在这里统一判断：
 * 输入节点没有入口、产出节点没有出口、条件节点必须指明走哪一侧。
 */
// 验证/条件/产出/汇合只能由任务连入：这些节点的输入语义是「谁的结果」。
const TASK_ONLY_TARGETS = new Set(['verify', 'condition', 'output', 'join']);

function kindLabel(node) {
  return t(metaOf(node).label);
}

function connectBlockedError(from, to, fromId) {
  if (fromId === to.id) return t('不能连到自己');
  if (!metaOf(from).outputs) return t('{kind}不能作为起点', { kind: kindLabel(from) });
  if (!metaOf(to).inputs) return t('{kind}没有入口', { kind: kindLabel(to) });
  // 与保存时的服务端校验保持一致，别让用户画完一条服务端一定会拒的线：
  // 输入只能喂任务；验证/条件/产出只能由任务连入。
  if (from.kind === 'input' && to.kind !== 'agent' && to.kind !== 'subflow') {
    return t('文件输入只能连到任务或子工作流节点');
  }
  if (TASK_ONLY_TARGETS.has(to.kind) && from.kind !== 'agent') {
    return t('{kind}只能由任务节点连入', { kind: kindLabel(to) });
  }
  // 汇合节点的出口只接任务：往下接验证/条件/产出都说不清「谁在等谁」。
  if (from.kind === 'join' && to.kind !== 'agent') return t('汇合只能连到任务节点');
  // 子工作流的入口只接任务或文件输入：展开后的入口必须是任务，
  // 条件/验证接进来会丢掉「走哪一侧」「复核谁」的语义。
  if (to.kind === 'subflow' && from.kind !== 'agent' && from.kind !== 'input') {
    return t('子工作流只能由任务或文件输入连入');
  }
  if (from.kind === 'subflow' && to.kind !== 'agent') return t('子工作流只能连到任务节点');
  return '';
}

export function connect(nodes, fromId, toId, { matches = true } = {}) {
  const from = (nodes || []).find((node) => node.id === fromId);
  const to = (nodes || []).find((node) => node.id === toId);
  if (!from || !to) return { ok: false, nodes, error: t('节点不存在') };
  const blocked = connectBlockedError(from, to, fromId);
  if (blocked) return { ok: false, nodes, error: blocked };
  if ((to.dependencies || []).includes(fromId)) {
    // 条件节点的两个出口画在同一个节点上：从另一个出口再连一次，意思是
    // 「换到那一侧」，不是重复劳动。直接报「已经存在」会逼用户先删再连。
    if (from.kind === 'condition') {
      const next = clone(nodes);
      const target = next.find((node) => node.id === toId);
      target.branch = { ref: fromId, matches: matches !== false };
      return { ok: true, nodes: next, error: '' };
    }
    return { ok: false, nodes, error: t('这条边已经存在') };
  }
  if (wouldCycle(nodes, fromId, toId)) {
    return { ok: false, nodes, error: t('这条边会让流程成环') };
  }
  // 一个节点只能属于一个条件分支：两条不同条件的边会把「什么时候执行」
  // 变成两个互相矛盾的答案。普通依赖不受影响——「先等上游完成，再按条件
  // 决定跑不跑」是可以同时成立的。
  if (from.kind === 'condition' && to.branch && to.branch.ref !== fromId) {
    return { ok: false, nodes, error: t('这个节点已经属于另一个条件分支') };
  }
  const next = clone(nodes);
  const target = next.find((node) => node.id === toId);
  target.dependencies = [...new Set([...(target.dependencies || []), fromId])];
  if (from.kind === 'condition') target.branch = { ref: fromId, matches: matches !== false };
  return { ok: true, nodes: next, error: '' };
}

/** 删一条边。顺着条件分支删时，把分支标记一起清掉。 */
export function disconnect(nodes, fromId, toId) {
  const next = clone(nodes);
  const target = next.find((node) => node.id === toId);
  if (!target) return { ok: false, nodes, error: t('节点不存在') };
  target.dependencies = (target.dependencies || []).filter((id) => id !== fromId);
  if (target.branch?.ref === fromId) target.branch = null;
  return { ok: true, nodes: next, error: '' };
}

/** 删节点：连同所有指向它的边，以及它在条件分支里的引用。 */
export function removeNodes(nodes, ids) {
  const removing = new Set(Array.isArray(ids) ? ids : [ids]);
  const next = clone(nodes).filter((node) => !removing.has(node.id));
  for (const node of next) {
    node.dependencies = (node.dependencies || []).filter((id) => !removing.has(id));
    if (node.branch && removing.has(node.branch.ref)) node.branch = null;
  }
  return next;
}

/**
 * 简单分层布局：按依赖深度从左到右排，同层纵向铺开。
 *
 * 不用力导向：节点少（上限 32）、图是 DAG，分层的结果更可读，也不会每次
 * 打开都换一个样子。
 */
export function autoLayout(nodes) {
  const list = clone(nodes);
  const byId = new Map(list.map((node) => [node.id, node]));
  const depth = new Map();
  const resolving = new Set();

  const depthOf = (id) => {
    if (depth.has(id)) return depth.get(id);
    if (resolving.has(id)) return 0; // 环由校验负责报，布局不能因此死循环
    resolving.add(id);
    const node = byId.get(id);
    const deps = (node?.dependencies || []).filter((dep) => byId.has(dep));
    const value = deps.length ? Math.max(...deps.map((dep) => depthOf(dep))) + 1 : 0;
    resolving.delete(id);
    depth.set(id, value);
    return value;
  };

  for (const node of list) depthOf(node.id);
  const columns = new Map();
  for (const node of list) {
    const level = depth.get(node.id) || 0;
    if (!columns.has(level)) columns.set(level, []);
    columns.get(level).push(node.id);
  }
  const levels = [...columns.keys()].sort((a, b) => a - b);
  for (const level of levels) {
    const ids = columns.get(level);
    ids.forEach((id, index) => {
      const node = byId.get(id);
      node.position = {
        x: 60 + level * 260,
        y: 70 + index * 150 - (ids.length - 1) * 20,
      };
    });
  }
  return list;
}

/** 给还没坐标的节点补一个位置，避免全部叠在左上角。已有坐标的保持不动。 */
export function ensurePositions(nodes) {
  if (!(nodes || []).some((node) => !node.position)) return nodes;
  const laid = autoLayout(nodes);
  return laid.map((node, index) => ({
    ...node,
    // autoLayout 保持输入顺序，按下标取回原来的坐标即可。
    position: nodes[index].position || node.position,
  }));
}

/**
 * 本地自检：和保存时的服务端校验同一套规则，只是提前显示。
 *
 * 服务端仍然是唯一权威——这里漏掉的，保存时会被拒；这里报出来的，
 * 用户不用等一次往返才知道。
 */
function draftProblem(problems, nodeId, key, params) {
  problems.push({ nodeId, message: t(key, params) });
}

function checkDraftDependencies(node, label, { byId, problems }) {
  for (const dep of node.dependencies || []) {
    if (!byId.has(dep)) draftProblem(problems, node.id, '「{label}」 依赖的 {dep} 不存在', { label, dep });
    if (dep === node.id) draftProblem(problems, node.id, '「{label}」 连到了自己', { label });
  }
}

function checkAgentDraft(node, { label, byId, problems }) {
  if (!node.description) draftProblem(problems, node.id, '「{label}」 还没有写任务说明', { label });
  if (node.branch) {
    const cond = byId.get(node.branch.ref);
    if (!cond || cond.kind !== 'condition') {
      draftProblem(problems, node.id, '「{label}」 的分支来源不是条件节点', { label });
    } else if (!(node.dependencies || []).includes(node.branch.ref)) {
      draftProblem(problems, node.id, '「{label}」 没有连到条件节点', { label });
    }
  }
  // 与服务端同一条规则：汇合策略作用在整个依赖集合上，再挂别的执行节点
  // 就没有「等哪几条」的唯一解。文件输入/产出不算执行依赖，不受影响。
  const execDeps = (node.dependencies || [])
    .map((id) => byId.get(id))
    .filter((dep) => dep && dep.kind !== 'input' && dep.kind !== 'output');
  if (execDeps.some((dep) => dep.kind === 'join') && execDeps.length > 1) {
    draftProblem(problems, node.id, '「{label}」 同时依赖汇合与其它节点：汇合策略只能作用于它收拢的分支', {
      label,
    });
  }
}

function checkConditionDraft(node, { label, byId, dependentsOf, problems }) {
  if ((node.dependencies || []).length !== 1) {
    draftProblem(problems, node.id, '「{label}」 只能连一个上游任务', { label });
  } else if (byId.get(node.dependencies[0])?.kind !== 'agent') {
    draftProblem(problems, node.id, '「{label}」 的上游必须是任务节点', { label });
  }
  if (!node.condition?.value) draftProblem(problems, node.id, '「{label}」 还没填要匹配的内容', { label });
  if (!dependentsOf(node.id).length) draftProblem(problems, node.id, '「{label}」 还没有连出分支', { label });
}

function checkVerifyDraft(node, { label, byId, problems }) {
  if ((node.dependencies || []).length !== 1) {
    draftProblem(problems, node.id, '「{label}」 必须且只能连一个任务', { label });
  } else if (byId.get(node.dependencies[0])?.kind !== 'agent') {
    draftProblem(problems, node.id, '「{label}」 的上游必须是任务节点', { label });
  }
  if (node.assignedHarness) {
    const up = byId.get((node.dependencies || [])[0]);
    if (up && up.kind === 'agent' && up.assignedHarness === node.assignedHarness) {
      draftProblem(
        problems,
        node.id,
        '「{label}」 的验证者不能与上游任务使用同一个 Harness：独立复核不允许自我审查',
        { label },
      );
    }
  }
  if (!node.assignedHarness) draftProblem(problems, node.id, '「{label}」 还没选验证者', { label });
}

function checkInputDraft(node, { label, dependentsOf, problems }) {
  if ((node.dependencies || []).length) draftProblem(problems, node.id, '「{label}」 不能有上游', { label });
  if (!(node.files || []).length) draftProblem(problems, node.id, '「{label}」 还没填文件', { label });
  if (!dependentsOf(node.id).length) draftProblem(problems, node.id, '「{label}」 没有连到任务', { label });
  for (const target of dependentsOf(node.id)) {
    if (target.kind !== 'agent') draftProblem(problems, node.id, '「{label}」 只能连到任务节点', { label });
  }
}

function checkOutputDraft(node, { label, problems }) {
  if ((node.dependencies || []).length !== 1) {
    draftProblem(problems, node.id, '「{label}」 必须且只能连一个任务', { label });
  }
  if (!(node.files || []).length) draftProblem(problems, node.id, '「{label}」 还没填文件', { label });
}

function checkSubflowDraft(node, { label, byId, dependentsOf, problems }) {
  if (!node.templateId) {
    draftProblem(problems, node.id, '子工作流「{label}」 还没有选择要引用的模板', { label });
  }
  for (const dep of node.dependencies || []) {
    const up = byId.get(dep);
    if (up && up.kind !== 'agent' && up.kind !== 'input') {
      draftProblem(problems, node.id, '「{label}」 的上游只能是任务或文件输入节点', { label });
    }
  }
  if (!dependentsOf(node.id).length) {
    draftProblem(problems, node.id, '子工作流「{label}」 还没有连到任务', { label });
  }
  for (const target of dependentsOf(node.id)) {
    if (target.kind !== 'agent') {
      draftProblem(problems, node.id, '子工作流「{label}」 只能连到任务节点', { label });
    }
  }
}

function checkJoinDraft(node, { label, byId, dependentsOf, problems }) {
  const ups = node.dependencies || [];
  if (ups.length < 2) {
    draftProblem(problems, node.id, '「{label}」 至少要连两个上游任务', { label });
  }
  for (const dep of ups) {
    if (byId.get(dep)?.kind !== 'agent') {
      draftProblem(problems, node.id, '「{label}」 的上游必须是任务节点', { label });
    }
  }
  if (node.joinMode === 'quorum') {
    const count = Number(node.joinCount) || 0;
    const max = Math.max(2, ups.length);
    if (count < 1 || count > max) {
      draftProblem(problems, node.id, '「{label}」 的成功数量要落在 1..{max}', { label, max });
    }
  }
  if (!dependentsOf(node.id).length) {
    draftProblem(problems, node.id, '「{label}」 还没有连到任务', { label });
  }
  for (const target of dependentsOf(node.id)) {
    if (target.kind !== 'agent') {
      draftProblem(problems, node.id, '「{label}」 只能连到任务节点', { label });
    }
  }
}

const DRAFT_VALIDATORS = {
  agent: checkAgentDraft,
  condition: checkConditionDraft,
  verify: checkVerifyDraft,
  input: checkInputDraft,
  output: checkOutputDraft,
  subflow: checkSubflowDraft,
  join: checkJoinDraft,
};

/** 环：DFS。只报一次，指出环上的节点。 */
function checkCycle(list, byId, problems) {
  const state = new Map();
  const stack = [];
  const walk = (id) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) {
      const at = stack.indexOf(id);
      return [...stack.slice(at > -1 ? at : 0), id];
    }
    state.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    for (const dep of node?.dependencies || []) {
      if (!byId.has(dep)) continue;
      const cycle = walk(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const node of list) {
    const cycle = walk(node.id);
    if (cycle) {
      draftProblem(problems, cycle[0], '流程成环：{path}', { path: cycle.join(' → ') });
      break;
    }
  }
}

export function validateDraft(nodes) {
  const problems = [];
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return [{ nodeId: '', message: t('画布是空的：先添加一个任务节点') }];
  const byId = new Map();
  for (const node of list) {
    if (byId.has(node.id)) draftProblem(problems, node.id, '节点 id 重复：{id}', { id: node.id });
    byId.set(node.id, node);
  }
  const dependentsOf = (id) => list.filter((node) => (node.dependencies || []).includes(id));
  const ctx = { byId, dependentsOf, problems };

  for (const node of list) {
    const label = String(node.title || node.id);
    if (!node.title) draftProblem(problems, node.id, '{id} 没有标题', { id: node.id });
    checkDraftDependencies(node, label, ctx);
    DRAFT_VALIDATORS[node.kind]?.(node, { ...ctx, label });
  }

  checkCycle(list, byId, problems);
  return problems;
}
