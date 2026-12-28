/* eslint-disable complexity, max-lines, max-lines-per-function -- 自然语言改图规则（并行/迭代/条件/连线/参与者/节点/更换）。 */
import {
  parseNumberToken,
  cleanRef,
  clampInt,
  nodeCandidates,
  resolveNodeRef,
  harnessCatalog,
  resolveHarnessRef,
  harnessTokensInText,
  uniqueList,
  ok,
  fail,
  ambiguous,
  lastAgentOf,
  findCompositeNode,
  nextId,
  parseRounds,
  buildParticipantsFromText,
  resolveNodeList,
} from './nl-helpers.js';
import { unknownHarness, buildReviewOps, compileReviewerChange } from './nl-rules-a.js';

export function buildWrapParallelOps(nodes, draft, roster, harnessIds, text) {
  if (!nodes.length) return fail('patch_invalid', '没有可包进并行组的节点');
  if (nodes.length > 8) return fail('patch_invalid', '并行组最多 8 个参与者');
  const nodeIds = new Set(nodes.map((n) => n.id));
  const tasks = draft.graph.tasks || [];
  const commonDeps = uniqueList(nodes.flatMap((n) => n.dependencies || [])).filter((d) => !nodeIds.has(d));
  const downstream = tasks.filter(
    (t) => !nodeIds.has(t.id) && (t.dependencies || []).some((d) => nodeIds.has(d)),
  );
  const participants = nodes.map((n) => ({
    harnessId: n.assignedHarness || '',
    title: n.title || n.id,
    prompt: (n.description || '').slice(0, 2000),
  }));
  if (participants.length < 2) {
    const catalog = harnessCatalog(roster, harnessIds);
    const explicit = uniqueList(harnessTokensInText(text, roster, harnessIds));
    const alt =
      explicit.find((h) => h !== participants[0].harnessId) ||
      catalog.find((h) => h.id !== participants[0].harnessId);
    if (alt) {
      participants.push({ harnessId: typeof alt === 'string' ? alt : alt.id, title: '并行任务', prompt: '' });
    } else {
      return fail(
        'patch_unsupported',
        '并行组至少需要 2 个参与者，请指定第二个执行者（如“让 Alpha 和 Beta 并行”）',
      );
    }
  }
  const id = nextId(tasks, 'par');
  const ops = [
    {
      op: 'addParallelGroup',
      id,
      title: '并行组',
      participants,
      aggregate: true,
      connectFrom: commonDeps,
      ...(downstream.length ? { connectTo: downstream.map((t) => t.id) } : {}),
    },
  ];
  for (const node of nodes) ops.push({ op: 'removeNode', id: node.id, cascade: true });
  return ok(ops, `把 ${nodes.length} 个节点包进并行组`, 'wrap_parallel');
}

export function compileParallelClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  const wrapIntent = /(包成|包进|放进|合并成|合并为|改成|变成|做成)\s*(?:一个|个)?\s*并行(?:组|块)?/.test(
    text,
  );
  const addIntent = /(加|添加|新增|增加|新建|创建)\s*(?:一个|个)?\s*并行(?:组|块)/.test(text);
  const letParallel = /让\s*(.+?)\s*(?:并行|各自|分别|同时)/.test(text);
  const compareIntent = /并行对比/.test(text);
  const twoSteps = /把这?两步并行|把这?两步(?:变成|改成|包成)并行|让这?两步并行/.test(text);
  if (!wrapIntent && !addIntent && !letParallel && !compareIntent && !twoSteps) return null;

  // 2 个节点包裹（"把 X 和 Y 包进并行"/"把这两步并行"）
  if (wrapIntent || twoSteps) {
    let nodes;
    if (
      twoSteps &&
      !/[@#\w\u4e00-\u9fa5]+\s*(?:和|与|、)\s*[@#\w\u4e00-\u9fa5]+/.test(text.replace(/这?两步/g, ''))
    ) {
      const nonTrigger = (draft.graph.tasks || []).filter((t) => t.kind !== 'trigger');
      if (nonTrigger.length === 2) {
        nodes = nonTrigger;
      } else if (selectedNodeId) {
        const sel = nonTrigger.find((t) => t.id === selectedNodeId);
        if (sel) nodes = [sel];
      }
      if (!nodes) {
        return ambiguous('不确定“这两步”指哪两个节点，请用 @节点 指定', nodeCandidates(nonTrigger));
      }
    } else {
      const m =
        /(?:把|将)\s*(.+?)\s*(?:包成|包进|放进|合并成|合并为|改成|变成|做成)\s*(?:一个|个)?\s*并行/.exec(
          text,
        );
      if (m) {
        const r = resolveNodeList(draft, m[1], { selectedNodeId });
        if (r.ok) {
          nodes = r.nodes;
        } else if (harnessTokensInText(text, roster, harnessIds).length >= 2 && !/@|#/.test(m[1])) {
          // 左侧写的是 Harness 名称时，按“新建并行组”处理（如“把 Alpha 和 Beta 包进并行组”）。
          const participants = buildParticipantsFromText(text, draft, roster, harnessIds, {
            min: 2,
            max: 8,
            roles: false,
          });
          const from = selectedNodeId ? [selectedNodeId] : [];
          return ok(
            [
              {
                op: 'addParallelGroup',
                id: nextId(draft.graph.tasks || [], 'par'),
                title: '并行组',
                participants,
                aggregate: true,
                connectFrom: from,
              },
            ],
            `添加并行组（${participants.length} 位参与者）`,
            'add_parallel',
          );
        } else if (/选中的?节点|选中节点/.test(m[1]) && selectedNodeId) {
          const sel = (draft.graph.tasks || []).find((t) => t.id === selectedNodeId);
          if (sel) nodes = [sel];
          else return ambiguous('请先选中要包进并行组的节点', nodeCandidates(draft.graph.tasks || []));
        } else {
          return ambiguous(`不确定要包进并行组的节点「${m[1]}」`, r.candidates);
        }
      } else {
        const sel = selectedNodeId ? (draft.graph.tasks || []).find((t) => t.id === selectedNodeId) : null;
        if (!sel) return ambiguous('请先选中要包进并行组的节点', nodeCandidates(draft.graph.tasks || []));
        nodes = [sel];
      }
    }
    return buildWrapParallelOps(nodes, draft, roster, harnessIds, text);
  }

  // 新建并行组：参与者来自点名 Harness，或自动补 2 个
  const participants = buildParticipantsFromText(text, draft, roster, harnessIds, {
    min: 2,
    max: 8,
    roles: false,
  });
  const fromM = /在\s*(.+?)\s*(?:后面|之后|后)/.exec(text);
  let from = [];
  if (fromM) {
    const r = resolveNodeRef(draft, fromM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定在哪个节点后加并行组「${fromM[1]}」`, r.candidates);
    from = [r.node.id];
  } else if (selectedNodeId && draft.graph.tasks?.some((t) => t.id === selectedNodeId)) {
    from = [selectedNodeId];
  }
  const id = nextId(draft.graph.tasks || [], 'par');
  const warnings = [];
  if (participants.some((p) => !p.harnessId)) {
    warnings.push({ code: 'harness_auto_filled', text: '并行参与者不足，将由规划器自动补足' });
  }
  return ok(
    [
      {
        op: 'addParallelGroup',
        id,
        title: '并行组',
        participants,
        aggregate: true,
        connectFrom: from,
      },
    ],
    `添加并行组（${participants.length} 位参与者）`,
    'add_parallel',
    warnings,
  );
}

export function compileIterationClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  const wrapM = /(?:把|将)\s*(.+?)\s*(?:包进|包成|放进|做成)\s*(?:一个|个)?\s*(?:迭代|循环|loop)/i.exec(text);
  const letM = /(?:加|添加|新增|增加|新建|创建)\s*(?:一个|个)?\s*(?:迭代|循环|loop)(?:块)?/i.test(text);
  if (!wrapM && !letM && !/(包进|包成).*(迭代|循环|loop)/i.test(text)) return null;
  let nodes;
  if (wrapM) {
    const r = resolveNodeList(draft, wrapM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定要包进迭代的节点「${wrapM[1]}」`, r.candidates);
    nodes = r.nodes;
  } else if (selectedNodeId) {
    const sel = (draft.graph.tasks || []).find((t) => t.id === selectedNodeId);
    if (!sel) return ambiguous('请先选中要包进迭代的节点', nodeCandidates(draft.graph.tasks || []));
    nodes = [sel];
  } else {
    const tasks = draft.graph.tasks || [];
    if (tasks.length === 1) nodes = tasks;
    else return ambiguous('请先选中要包进迭代的节点', nodeCandidates(tasks));
  }
  if (!nodes.length) return fail('patch_invalid', '没有可包进迭代的节点');
  if (nodes.some((n) => ['loop', 'panel', 'parallel'].includes(n.kind))) {
    return fail('patch_invalid', '循环体内不支持嵌套 loop/panel/parallel');
  }
  const rounds =
    parseRounds(text) ??
    parseNumberToken((/([0-9]+|[一二两三四五六七八九十]+)\s*次/.exec(text) || [])[1] || '');
  const rawN = rounds === null ? 2 : rounds;
  const maxIterations = clampInt(rawN, 1, 5);
  const warnings = [];
  if (maxIterations !== rawN)
    warnings.push({ code: 'value_clamped', text: `循环次数已调整为 ${maxIterations}` });
  const id = nextId(draft.graph.tasks || [], 'loop');
  const bodyIds = nodes.map((n) => n.id);
  const lastId = bodyIds[bodyIds.length - 1];
  return ok(
    [
      {
        op: 'addIteration',
        id,
        title: '迭代循环',
        maxIterations,
        minIterations: 1,
        until: { refId: lastId, op: 'contains', value: 'PASS', negate: true },
        targetNodeIds: bodyIds,
      },
    ],
    `把 ${nodes.length} 个节点包进迭代（最多 ${maxIterations} 次）`,
    'wrap_loop',
    warnings,
  );
}

export function compileConditionClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  if (!/(条件|判断|分支)/.test(text)) return null;
  if (!/(加|添加|新增|增加|在.+后)/.test(text)) return null;
  const fromM = /在\s*(.+?)\s*(?:后面|之后|后)/.exec(text);
  let fromNode = null;
  if (fromM) {
    const r = resolveNodeRef(draft, fromM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定在哪个节点后加条件「${fromM[1]}」`, r.candidates);
    fromNode = r.node;
  } else {
    fromNode = lastAgentOf(draft, selectedNodeId);
  }
  if (!fromNode) return fail('patch_unsupported', '加条件前需要至少一个上游任务节点');
  let op = 'contains';
  let value = 'PASS';
  const rest = text
    .replace(/^.*?(?:条件|判断|分支)(?:节点)?\s*/u, '')
    .replace(/^[:：]\s*/, '')
    .trim();
  if (rest) {
    if (/不包含/.test(rest)) {
      op = 'notContains';
      value = rest.replace(/^.*?不包含\s*/, '').split(/\s*(?:则|就|时)\s*/)[0] || 'PASS';
    } else if (/等于/.test(rest)) {
      op = 'equals';
      value = rest.replace(/^.*?等于\s*/, '').split(/\s*(?:则|就|时)\s*/)[0] || 'PASS';
    } else if (/匹配/.test(rest)) {
      op = 'matches';
      value = rest.replace(/^.*?匹配\s*/, '').split(/\s*(?:则|就|时)\s*/)[0] || 'PASS';
    } else if (/包含/.test(rest)) {
      value = rest.replace(/^.*?包含\s*/, '').split(/\s*(?:则|就|时)\s*/)[0] || 'PASS';
    } else {
      value = rest.split(/\s*(?:则|就|时)\s*/)[0] || 'PASS';
    }
  }
  const id = nextId(draft.graph.tasks || [], 'cond');
  return ok(
    [
      {
        op: 'addNode',
        node: {
          id,
          kind: 'condition',
          title: '条件判断',
          dependencies: [fromNode.id],
          condition: { op, value: String(value).trim().slice(0, 200) || 'PASS' },
        },
      },
    ],
    `在「${fromNode.title || fromNode.id}」后加条件判断`,
    'add_condition',
  );
}

export function compileEdgeClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  // 断开/取消连线
  const cutM =
    /(?:断开|取消|去掉|删除|移除)\s*(.+?)\s*(?:和|与|到|->|→|至|之间的?)\s*(.+?)(?:\s*(?:的)?(?:连线|连接|边))?$/.exec(
      text,
    );
  if (
    cutM &&
    /(断开|取消|连线|连接|边)/.test(text) &&
    !/(节点|任务|步骤|参与者|讨论|并行|迭代|循环|复核)/.test(text)
  ) {
    const a = resolveNodeList(draft, cutM[1], { selectedNodeId });
    const b = resolveNodeList(draft, cutM[2].replace(/(?:的)?(?:连线|连接|边)$/u, ''), { selectedNodeId });
    if (!a.ok || !b.ok) {
      return ambiguous('不确定要断开哪两个节点之间的连线', (a.candidates || b.candidates || []).slice(0, 8));
    }
    const from = a.nodes[0];
    const to = b.nodes[0];
    return ok([{ op: 'removeEdge', from: from.id, to: to.id }], `断开 ${from.id} → ${to.id}`, 'remove_edge');
  }
  // 连线：把 X 连接到 Y / X 连到 Y / 连接 X 和 Y / X -> Y
  const linkPatterns = [
    /(?:把|将)?\s*(.+?)\s*(?:和|与|跟)\s*(.+?)\s*(?:连起来|连接起来|连上|相连)$/,
    /(?:把|将)?\s*(.+?)\s*(?:连接到|连到|连上|指向|作为)\s*(.+?)(?:\s*(?:的)?(?:前置|上游))?$/,
    /(?:连接|连起来|串起来)\s*(.+?)\s*(?:和|与|跟|到)\s*(.+?)$/,
    /(.+?)\s*(?:->|→)\s*(.+?)$/,
    /让\s*(.+?)\s*(?:依赖|接在|跟在)\s*(.+?)$/,
    /让\s*(.+?)\s*在\s*(.+?)\s*(?:后面|之后|后)$/,
  ];
  for (let i = 0; i < linkPatterns.length; i += 1) {
    const m = linkPatterns[i].exec(text);
    if (!m) continue;
    if (
      /(节点|任务|步骤|参与者|讨论|并行|迭代|循环|复核|条件|触发器)/.test(text) &&
      !/(连接到|连到|连起来|连接|->|→|依赖|后面|之后)/.test(text)
    )
      continue;
    const leftRef = i === 4 ? m[2] : m[1];
    const rightRef = i === 4 ? m[1] : m[2];
    const a = resolveNodeList(draft, leftRef, { selectedNodeId });
    const b = resolveNodeList(draft, rightRef, { selectedNodeId });
    if (!a.ok || !b.ok) {
      if (!/(连接|连到|连起来|->|→|依赖)/.test(text)) continue;
      return ambiguous('不确定要连接哪两个节点', (a.candidates || b.candidates || []).slice(0, 8));
    }
    const from = a.nodes[0];
    const to = b.nodes[0];
    if (from.id === to.id) return fail('patch_invalid', '不能把节点连到自己');
    return ok([{ op: 'addEdge', from: from.id, to: to.id }], `连接 ${from.id} → ${to.id}`, 'add_edge');
  }
  return null;
}

export function compileParticipantClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  if (!/参与者|participant|角色/i.test(text)) return null;
  const target = findCompositeNode(draft, ['panel', 'parallel'], { selectedNodeId });
  if (!target.ok) return ambiguous('有多个讨论/并行块，请先选中要改的块', target.candidates);
  if (!target.node) return fail('patch_unsupported', '当前草稿没有讨论或并行块');
  const node = target.node;
  if (/(加|添加|新增|增加|加上|再加)/.test(text)) {
    const rest = text
      .replace(/^.*?(?:加上|加|添加|新增|增加)\s*/u, '')
      .replace(/^参与者\s*/u, '')
      .trim();
    const h = resolveHarnessRef(rest.split(/[\s，,。]/)[0] || rest, roster, harnessIds);
    if (!h.ok) return unknownHarness(rest, h.candidates);
    return ok(
      [
        {
          op: 'updateParticipant',
          nodeId: node.id,
          action: 'add',
          harnessId: h.harnessId,
          role: 'participant',
        },
      ],
      `给「${node.title || node.id}」加参与者 ${h.harnessId}`,
      'participant_add',
    );
  }
  if (/(去掉|移除|删掉|删除|减少|减掉|减)/.test(text)) {
    const rest = text
      .replace(/^.*?(?:去掉|移除|删掉|删除|减少|减掉|减)\s*/u, '')
      .replace(/^参与者\s*/u, '')
      .trim();
    const h = resolveHarnessRef(rest.split(/[\s，,。]/)[0] || rest, roster, harnessIds);
    if (!h.ok) return unknownHarness(rest, h.candidates);
    const has = (node.params?.participants || []).some((p) => p.harnessId === h.harnessId);
    if (!has) return fail('patch_unsupported', `参与者里没有 ${h.harnessId}`);
    return ok(
      [{ op: 'updateParticipant', nodeId: node.id, action: 'remove', matchHarnessId: h.harnessId }],
      `从「${node.title || node.id}」移除参与者 ${h.harnessId}`,
      'participant_remove',
    );
  }
  const replaceM = /参与者\s*(?:里)?\s*(?:的)?\s*(.+?)\s*(?:换成|改为|改成|替换为|换为)\s*(.+)$/i.exec(text);
  if (replaceM) {
    const oldH = resolveHarnessRef(replaceM[1], roster, harnessIds);
    const newH = resolveHarnessRef(replaceM[2], roster, harnessIds);
    if (!newH.ok) return unknownHarness(replaceM[2], newH.candidates);
    if (!oldH.ok) return unknownHarness(replaceM[1], oldH.candidates);
    return ok(
      [
        {
          op: 'updateParticipant',
          nodeId: node.id,
          action: 'update',
          matchHarnessId: oldH.harnessId,
          harnessId: newH.harnessId,
        },
      ],
      `把「${node.title || node.id}」的参与者 ${oldH.harnessId} 换成 ${newH.harnessId}`,
      'participant_update',
    );
  }
  // 改角色：让 X 只挑错/红队/judge/...
  const roleM =
    /(?:(?:让|把|将)\s*([@\w\u4e00-\u9fa5-]+)\s*的?\s*)?(?:角色)\s*(?:改成|改为|设为|变成|为)?\s*(proposer|red-team|participant|verifier|judge|提议者|红队|参与者|验证者|裁判)(?:\s|$)/i.exec(
      text,
    );
  if (roleM) {
    const roleMap = {
      proposer: 'proposer',
      提议者: 'proposer',
      'red-team': 'red-team',
      红队: 'red-team',
      participant: 'participant',
      参与者: 'participant',
      verifier: 'verifier',
      验证者: 'verifier',
      judge: 'judge',
      裁判: 'judge',
    };
    const role = roleMap[roleM[2].toLowerCase()] || roleMap[roleM[2]] || roleM[2];
    let matchHarnessId = '';
    if (roleM[1]) {
      const h = resolveHarnessRef(roleM[1], roster, harnessIds);
      if (!h.ok) return unknownHarness(roleM[1], h.candidates);
      matchHarnessId = h.harnessId;
    } else {
      const first = (node.params?.participants || [])[0];
      if (selectedNodeId && node.kind !== 'panel') {
        /* noop */
      }
      matchHarnessId = first?.harnessId || '';
    }
    if (!matchHarnessId) {
      return ok(
        [
          {
            op: 'updateParticipant',
            nodeId: node.id,
            action: 'update',
            index: 0,
            role,
          },
        ],
        `把「${node.title || node.id}」首位参与者角色改为 ${role}`,
        'participant_role',
      );
    }
    return ok(
      [
        {
          op: 'updateParticipant',
          nodeId: node.id,
          action: 'update',
          matchHarnessId,
          role,
        },
      ],
      `把参与者 ${matchHarnessId} 的角色改为 ${role}`,
      'participant_role',
    );
  }
  return null;
}

export function compileReviewRoleClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  const m = /让\s*([@\w\u4e00-\u9fa5-]+)\s*(?:只挑错|只审查|只找问题|不改稿|只挑毛病)/.exec(text);
  if (!m) return null;
  const h = resolveHarnessRef(m[1], roster, harnessIds);
  if (!h.ok) return unknownHarness(m[1], h.candidates);
  const tasks = draft.graph?.tasks || [];
  const panel = tasks.find(
    (t) => t.kind === 'panel' && (t.params?.participants || []).some((p) => p.harnessId === h.harnessId),
  );
  if (panel) {
    return ok(
      [
        {
          op: 'updateParticipant',
          nodeId: panel.id,
          action: 'update',
          matchHarnessId: h.harnessId,
          role: 'red-team',
          promptOverride: '只挑错、只审查，不修改稿件',
        },
      ],
      `让 ${h.harnessId} 在讨论中只挑错不改稿`,
      'participant_role',
    );
  }
  const target = lastAgentOf(draft, selectedNodeId);
  if (!target) return fail('patch_unsupported', '没有可设置只挑错复核的任务');
  return buildReviewOps(
    target,
    h.harnessId,
    `${text} 最多改0轮`,
    draft,
    { ...ctx, forceZeroRevisions: true },
    'review_add',
  );
}

export function compilePromptTitleClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  const titleM =
    /(?:把|将)?\s*(.+?)\s*的\s*(?:标题|名字)\s*(?:改成|改为|换成|设为|设成|叫)\s*(.+)$/u.exec(text) ||
    /(?:把|将)?\s*(.+?)\s*(?:标题|名字)\s*(?:改成|改为|换成|设为|设成)\s*(.+)$/u.exec(text);
  if (titleM) {
    const r = resolveNodeRef(draft, titleM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定要改哪个节点的标题「${titleM[1]}」`, r.candidates);
    const title = cleanRef(titleM[2]).slice(0, 60);
    if (!title) return fail('patch_invalid', '标题不能为空');
    return ok(
      [{ op: 'updateNode', id: r.node.id, patch: { title } }],
      `把「${r.node.title || r.node.id}」标题改为「${title}」`,
      'update_title',
    );
  }
  const promptM =
    /(?:把|将)?\s*(.+?)\s*的\s*(?:提示词|描述|说明|instruction)\s*(?:改成|改为|换成|设为|设成|更新为)\s*(.+)$/iu.exec(
      text,
    ) || /(?:修改|更新|改)\s*(.+?)\s*的\s*(?:提示词|描述|说明)\s*(?:为|成|:|：)\s*(.+)$/u.exec(text);
  if (promptM) {
    const r = resolveNodeRef(draft, promptM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定要改哪个节点的提示词「${promptM[1]}」`, r.candidates);
    const desc = promptM[2].trim().slice(0, 4000);
    if (!desc) return fail('patch_invalid', '描述不能为空');
    return ok(
      [{ op: 'updateNode', id: r.node.id, patch: { description: desc } }],
      `更新「${r.node.title || r.node.id}」的提示词`,
      'update_prompt',
    );
  }
  return null;
}

export function compileRemoveNodeClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  const m = /^(?:请)?(?:把|将)?\s*(?:去掉|删掉|删除|移除|删了|不要了?|remove|delete)\s*(.+)$/iu.exec(text);
  if (!m) return null;
  const targetText = m[1].trim();
  if (/(复核|审查|参与者|连线|连接|边|触发器|预算|超时)/.test(targetText)) return null;
  if (/(所有|全部|一切)节点/.test(targetText) || /^全部$/.test(targetText)) {
    return fail('patch_rejected', '不能一次删除所有节点', { reason: 'delete_all_rejected' });
  }
  const r = resolveNodeList(draft, targetText, { selectedNodeId });
  if (!r.ok) return ambiguous(`不确定要删除哪个节点「${targetText}」`, r.candidates);
  if ((draft.graph.tasks || []).length <= r.nodes.length) {
    return fail('patch_rejected', '不能删除全部节点', { reason: 'delete_all_rejected' });
  }
  return ok(
    r.nodes.map((n) => ({ op: 'removeNode', id: n.id, cascade: true })),
    `删除节点 ${r.nodes.map((n) => n.title || n.id).join('、')}`,
    'remove_node',
  );
}

export function compileAddNodeClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  const afterM =
    /在\s*(.+?)\s*(?:后面|之后|后)\s*(?:加|添加|新增|增加|再来|补)\s*(?:一个|个)?\s*(?:任务|步骤|节点)?\s*(.*)$/u.exec(
      text,
    );
  if (afterM) {
    const r = resolveNodeRef(draft, afterM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定在哪个节点后加任务「${afterM[1]}」`, r.candidates);
    const rest = afterM[2].trim();
    const title = cleanRef(rest).slice(0, 60) || '新任务';
    const id = nextId(draft.graph.tasks || [], 'n');
    const description = rest ? `完成：${rest}`.slice(0, 4000) : `完成步骤：${title}`;
    const ops = [
      {
        op: 'addNode',
        node: { id, kind: 'agent', title, description, assignedHarness: null, dependencies: [r.node.id] },
      },
    ];
    return ok(ops, `在「${r.node.title || r.node.id}」后添加任务「${title}」`, 'add_node');
  }
  const addM = /(?:加|添加|新增|增加|新建|创建)\s*(?:一个|个)?\s*(?:任务|步骤|节点)\s*(.*)$/u.exec(text);
  if (addM) {
    const rest = addM[1].trim();
    const title = cleanRef(rest).slice(0, 60) || '新任务';
    const id = nextId(draft.graph.tasks || [], 'n');
    const description = rest ? `完成：${rest}`.slice(0, 4000) : `完成步骤：${title}`;
    const deps = [];
    if (selectedNodeId && draft.graph.tasks?.some((t) => t.id === selectedNodeId)) deps.push(selectedNodeId);
    return ok(
      [
        {
          op: 'addNode',
          node: { id, kind: 'agent', title, description, assignedHarness: null, dependencies: deps },
        },
      ],
      `添加任务「${title}」`,
      'add_node',
    );
  }
  return null;
}

export function compileChangeClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  // 让 X 做 Y（X=harness，Y=节点）
  const letDoM = /让\s*([@\w\u4e00-\u9fa5-]+)\s*(?:来|去)?做\s*(.+)$/u.exec(text);
  if (letDoM) {
    const h = resolveHarnessRef(letDoM[1], roster, harnessIds);
    if (!h.ok) return unknownHarness(letDoM[1], h.candidates);
    const targetRef = letDoM[2].trim();
    const r = resolveNodeRef(draft, targetRef, { selectedNodeId });
    if (r.ok) {
      if (r.node.kind === 'agent') {
        return ok(
          [{ op: 'updateNode', id: r.node.id, patch: { assignedHarness: h.harnessId } }],
          `让 ${h.harnessId} 做「${r.node.title || r.node.id}」`,
          'change_executor',
        );
      }
      if (r.node.kind === 'verify') {
        return ok(
          [{ op: 'updateNode', id: r.node.id, patch: { assignedHarness: h.harnessId } }],
          `让 ${h.harnessId} 做「${r.node.title || r.node.id}」`,
          'change_executor',
        );
      }
    }
    // 不是节点引用：把 Y 当成新任务标题/描述追加给该执行者? 若 X 是 harness 且 Y 非节点 → addNode
    return fail('patch_ambiguous', `不确定「${targetRef}」指哪个任务节点`, {
      candidates: nodeCandidates(draft.graph.tasks || []),
    });
  }
  // 把 X 换成 Y（可能是节点执行者、参与者、复核）
  const replaceM =
    /^(?:把|将)?\s*(.+?)\s*(?:换成|替换为|换为|改为|改成)\s*(.+)$/u.exec(text) ||
    /^(?:change|replace)\s+(.+?)\s+(?:to|with)\s+(.+)$/i.exec(text);
  if (replaceM) {
    const left = replaceM[1].trim();
    const right = replaceM[2].trim();
    if (/复核|审查|reviewer/i.test(left)) {
      return compileReviewerChange(right, text, draft, ctx);
    }
    if (/执行者|执行人|harness/i.test(left)) {
      const h = resolveHarnessRef(right, roster, harnessIds);
      if (!h.ok) return unknownHarness(right, h.candidates);
      const targetPart = left
        .replace(/\s*(?:的)?\s*(?:执行者|执行人|harness)\s*$/i, '')
        .replace(/^(?:它的?|选中的?)\s*/u, '')
        .trim();
      let target;
      if (targetPart) {
        const r = resolveNodeRef(draft, targetPart, { selectedNodeId });
        if (!r.ok) return ambiguous(`不确定要更换哪个节点的执行者「${targetPart}」`, r.candidates);
        target = r.node;
      } else {
        target = lastAgentOf(draft, selectedNodeId);
      }
      if (!target) return fail('patch_unsupported', '当前草稿没有可更换执行者的任务');
      if (!['agent', 'verify'].includes(target.kind)) {
        return fail('patch_unsupported', '只有任务/验证节点可以更换执行者');
      }
      return ok(
        [{ op: 'updateNode', id: target.id, patch: { assignedHarness: h.harnessId } }],
        `把「${target.title || target.id}」的执行者换成 ${h.harnessId}`,
        'change_executor',
      );
    }
    const leftNode = resolveNodeRef(draft, left, { selectedNodeId });
    const rightHarness = resolveHarnessRef(right, roster, harnessIds);
    if (leftNode.ok) {
      if (!rightHarness.ok) return unknownHarness(right, rightHarness.candidates);
      const node = leftNode.node;
      if (node.kind === 'agent' || node.kind === 'verify') {
        return ok(
          [{ op: 'updateNode', id: node.id, patch: { assignedHarness: rightHarness.harnessId } }],
          `把「${node.title || node.id}」的执行者换成 ${rightHarness.harnessId}`,
          'change_executor',
        );
      }
      if (node.kind === 'review') {
        return ok(
          [
            {
              op: 'updateParams',
              scope: 'node',
              nodeId: node.id,
              params: { reviewerHarness: rightHarness.harnessId },
            },
          ],
          `把复核块「${node.title || node.id}」的复核者换成 ${rightHarness.harnessId}`,
          'reviewer_change',
        );
      }
      return fail('patch_ambiguous', `节点「${node.title || node.id}」有多个参与者，请说明要替换哪个参与者`, {
        candidates: (node.params?.participants || []).slice(0, 8).map((p, i) => ({
          nodeId: node.id,
          title: p.harnessId || p.name || p.title || `participant-${i + 1}`,
          kind: node.kind,
          score: 50,
        })),
      });
    }
    // 左边不是节点 id：可能是草稿中某个 harness 的引用（唯一则替换）
    const leftHarness = resolveHarnessRef(left, roster, harnessIds);
    if (!leftHarness.ok) {
      if (leftNode.unknownTarget) {
        return ambiguous(`不确定要修改哪个节点「${left}」`, leftNode.candidates);
      }
      return ambiguous(`不确定要修改哪个节点「${left}」`, leftNode.candidates);
    }
    if (!rightHarness.ok) return unknownHarness(right, rightHarness.candidates);
    const tasks = draft.graph?.tasks || [];
    const entries = [];
    const candidates = [];
    for (const node of tasks) {
      if (node.kind === 'agent' && node.assignedHarness === leftHarness.harnessId) {
        candidates.push({ nodeId: node.id, title: node.title || node.id, kind: node.kind, score: 80 });
        entries.push({
          nodeId: node.id,
          op: {
            op: 'updateNode',
            id: node.id,
            patch: { assignedHarness: rightHarness.harnessId },
          },
        });
      }
      if (['panel', 'parallel'].includes(node.kind)) {
        const idx = (node.params?.participants || []).findIndex((p) => p.harnessId === leftHarness.harnessId);
        if (idx !== -1) {
          candidates.push({ nodeId: node.id, title: node.title || node.id, kind: node.kind, score: 80 });
          entries.push({
            nodeId: node.id,
            op: {
              op: 'updateParticipant',
              nodeId: node.id,
              action: 'update',
              index: idx,
              harnessId: rightHarness.harnessId,
            },
          });
        }
      }
      if (node.reviewer === leftHarness.harnessId) {
        if (
          rightHarness.harnessId === node.assignedHarness &&
          (node.reviewPolicy?.independence || 'different-harness') === 'different-harness'
        ) {
          return fail('review_not_independent', '复核者不能与被复核任务使用同一个 Harness');
        }
        candidates.push({ nodeId: node.id, title: node.title || node.id, kind: node.kind, score: 80 });
        entries.push({
          nodeId: node.id,
          op: {
            op: 'updateNode',
            id: node.id,
            patch: {
              reviewer: rightHarness.harnessId,
              reviewPolicy: {
                ...(node.reviewPolicy || {}),
                independenceExplicit: true,
              },
            },
          },
        });
      }
    }
    if (!entries.length) {
      return fail('patch_unsupported', `当前草稿里没有使用 ${leftHarness.harnessId} 的节点或参与者`);
    }
    let chosen = entries;
    if (entries.length > 1) {
      if (!selectedNodeId) {
        return ambiguous(
          `草稿中有 ${entries.length} 处使用 ${leftHarness.harnessId}，请用 @节点 指定`,
          candidates,
        );
      }
      chosen = entries.filter((entry) => entry.nodeId === selectedNodeId);
      if (!chosen.length) {
        return ambiguous(
          `草稿中有 ${entries.length} 处使用 ${leftHarness.harnessId}，与选中节点无关，请用 @节点 指定`,
          candidates,
        );
      }
    }
    return ok(
      chosen.map((entry) => entry.op),
      `把 ${leftHarness.harnessId} 换成 ${rightHarness.harnessId}`,
      'change_harness',
    );
  }
  // 把 X 的执行者换成 Y
  const targetExecM =
    /(?:把|将)?\s*(.+?)\s*的?\s*(?:执行者|执行人|harness)\s*(?:改成|改为|换成|设为|调成|用)\s*(.+)$/i.exec(
      text,
    );
  if (targetExecM) {
    const r = resolveNodeRef(draft, targetExecM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定要更换哪个节点的执行者「${targetExecM[1]}」`, r.candidates);
    const h = resolveHarnessRef(targetExecM[2], roster, harnessIds);
    if (!h.ok) return unknownHarness(targetExecM[2], h.candidates);
    if (!['agent', 'verify'].includes(r.node.kind)) {
      return fail('patch_unsupported', '只有任务/验证节点可以更换执行者');
    }
    return ok(
      [{ op: 'updateNode', id: r.node.id, patch: { assignedHarness: h.harnessId } }],
      `把「${r.node.title || r.node.id}」的执行者换成 ${h.harnessId}`,
      'change_executor',
    );
  }
  // 执行者改成 Y（针对选中/最后任务）
  const execM = /^(?:把|将)?(?:它的?|选中的?)?\s*执行者\s*(?:改成|改为|换成|设为|调成|用)\s*(.+)$/u.exec(
    text,
  );
  if (execM) {
    const h = resolveHarnessRef(execM[1], roster, harnessIds);
    if (!h.ok) return unknownHarness(execM[1], h.candidates);
    const target = lastAgentOf(draft, selectedNodeId);
    if (!target) return fail('patch_unsupported', '当前草稿没有可更换执行者的任务');
    return ok(
      [{ op: 'updateNode', id: target.id, patch: { assignedHarness: h.harnessId } }],
      `把「${target.title || target.id}」的执行者换成 ${h.harnessId}`,
      'change_executor',
    );
  }
  return null;
}
