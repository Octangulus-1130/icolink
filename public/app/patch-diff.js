/* eslint-disable complexity -- 差异人话渲染/候选归一化按字段逐项分支，集中一处便于核对文案。 */
/**
 * Phase F2 纯模型：对话改图差异人话渲染、风险/影响、输入路由、歧义/未知 Harness 候选与幂等键。
 * 不读 DOM、不发请求，供差异卡、版本抽屉与单元测试复用；所有可见文案经 t() 输出。
 */
import { t } from '../i18n.js';
import { harnessDisplayName } from './format.js';
import { KIND_LABEL, executorTargets } from './plan-card-model.js';

const CONSENSUS_LABEL = {
  all: '全部一致',
  quorum: '够数即可',
  judge: '裁判判定',
  until: '条件达成',
};
const POLICY_LABEL = { stop: '停止', ask: '询问', degrade: '降级' };
const RISK_LABEL = { low: '低风险', medium: '中风险', high: '高风险' };
const OP_LABEL = {
  addNode: '新增节点',
  updateNode: '修改节点',
  removeNode: '删除节点',
  addEdge: '新增连线',
  removeEdge: '移除连线',
  addParallelGroup: '添加并行组',
  addIteration: '添加循环',
  addReview: '添加独立复核',
  addDiscussion: '添加讨论/圆桌',
  updateParams: '调整参数',
  updateBudget: '调整预算',
  updateTrigger: '调整自动化',
  updateLayout: '调整布局',
  updateParticipant: '调整参与者',
};
const KNOWN_OPS = new Set(Object.keys(OP_LABEL));

export function riskLabel(risk) {
  return t(RISK_LABEL[risk] || '低风险');
}

export function requiresRiskAck(risk) {
  return risk === 'high';
}

export function formatTokenBudget(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  if (Math.abs(n) >= 1000) {
    const k = n / 1000;
    const text = Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, '');
    return `${text}k`;
  }
  return String(n);
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return `$${n}`;
}

function modelName(id, models) {
  if (!id) return '';
  const list = Array.isArray(models) ? models : [];
  const found = list.find((item) => item && item.id === id);
  const display = harnessDisplayName(id, list);
  if (display && display !== String(id)) return display;
  return found?.name || String(id);
}

function kindText(kind) {
  return t(KIND_LABEL[kind] || '任务');
}

function taskLookup(drafts) {
  const map = new Map();
  for (const draft of drafts) {
    for (const node of draft?.graph?.tasks || []) {
      if (node?.id && !map.has(node.id)) map.set(node.id, node);
    }
  }
  return map;
}

function nodeTitle(id, lookup, fallback = '') {
  return fallback || lookup.get(id)?.title || id || t('未命名节点');
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function describeParamChanges(nodeTitleText, before = {}, after = {}, models = [], push) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const generic = [];
  for (const key of keys) {
    const b = before?.[key];
    const a = after?.[key];
    if (sameJson(b, a)) continue;
    if (key === 'maxRounds') {
      push(
        'params',
        t('「{title}」轮数：{from} → {to}', { title: nodeTitleText, from: b ?? '—', to: a ?? '—' }),
      );
    } else if (key === 'maxIterations') {
      push(
        'params',
        t('「{title}」最多轮数：{from} → {to}', { title: nodeTitleText, from: b ?? '—', to: a ?? '—' }),
      );
    } else if (key === 'maxRevisions') {
      push(
        'params',
        t('「{title}」最多修订：{from} → {to}', { title: nodeTitleText, from: b ?? '—', to: a ?? '—' }),
      );
    } else if (key === 'consensus') {
      const bs = b?.strategy || 'all';
      const as = a?.strategy || 'all';
      if (bs !== as) {
        push(
          'params',
          t('「{title}」共识策略：{from} → {to}', {
            title: nodeTitleText,
            from: t(CONSENSUS_LABEL[bs] || bs),
            to: t(CONSENSUS_LABEL[as] || as),
          }),
        );
      } else if (b?.quorum !== a?.quorum || b?.untilField !== a?.untilField) {
        push('params', t('「{title}」共识设置已调整', { title: nodeTitleText }));
      }
    } else if (key === 'participants') {
      const bl = Array.isArray(b) ? b : [];
      const al = Array.isArray(a) ? a : [];
      if (bl.length === al.length) {
        const changed = bl
          .map((item, index) => [item, al[index], index])
          .filter(([one, two]) => !sameJson(one, two));
        if (changed.length) {
          const [one, two] = changed[0];
          const who = (item) =>
            item?.harnessId ? modelName(item.harnessId, models) : item?.name || item?.role || t('参与者');
          const left = who(one);
          const right = who(two);
          push(
            'params',
            t('「{title}」参与者：{from} → {to}', { title: nodeTitleText, from: left, to: right }),
          );
        }
      } else {
        push(
          'params',
          t('「{title}」参与者：{from} 位 → {to} 位', {
            title: nodeTitleText,
            from: bl.length,
            to: al.length,
          }),
        );
      }
    } else if (key === 'reviewerHarness') {
      push(
        'params',
        t('「{title}」复核者：{from} → {to}', {
          title: nodeTitleText,
          from: b ? modelName(b, models) : t('无'),
          to: a ? modelName(a, models) : t('无'),
        }),
      );
    } else if (key === 'timeoutSec') {
      const fmt = (value) => (Number(value) > 0 ? t('{n} 秒', { n: value }) : t('默认'));
      push('params', t('「{title}」超时：{from} → {to}', { title: nodeTitleText, from: fmt(b), to: fmt(a) }));
    } else if (key === 'targetId') {
      push('params', t('「{title}」复核目标已调整', { title: nodeTitleText }));
    } else if (key === 'topic') {
      push('params', t('「{title}」主题已修改', { title: nodeTitleText }));
    } else if (key === 'until' || key === 'untilField' || key === 'body') {
      push('params', t('「{title}」循环条件已调整', { title: nodeTitleText }));
    } else if (key === 'instruction' || key === 'promptOverride' || key === 'prompt') {
      push('params', t('「{title}」指令已修改', { title: nodeTitleText }));
    } else if (key === 'maxItems' || key === 'over' || key === 'items') {
      push('params', t('「{title}」并行映射已调整', { title: nodeTitleText }));
    } else {
      generic.push(key);
    }
  }
  if (generic.length) {
    push(
      'params',
      t('「{title}」参数已调整：{keys}', {
        title: nodeTitleText,
        keys: generic.slice(0, 4).join(', '),
      }),
    );
  }
}

function describeChangedNode(change, models, push) {
  const title = change.title || change.id || t('未命名节点');
  const before = change.before || {};
  const after = change.after || {};
  const fields = Array.isArray(change.fields) ? change.fields : Object.keys(after);
  const nodeId = change.id || '';
  const pushNode = (kind, text) => push(kind, text, nodeId);
  if (fields.includes('assignedHarness') && !sameJson(before.assignedHarness, after.assignedHarness)) {
    pushNode(
      'executor',
      t('「{title}」执行者：{from} → {to}', {
        title,
        from: before.assignedHarness ? modelName(before.assignedHarness, models) : t('自动选择'),
        to: after.assignedHarness ? modelName(after.assignedHarness, models) : t('自动选择'),
      }),
    );
  }
  if (fields.includes('title') && !sameJson(before.title, after.title)) {
    pushNode(
      'title',
      t('「{from}」改名为「{to}」', { from: before.title || change.id, to: after.title || '' }),
    );
  }
  if (fields.includes('description') && !sameJson(before.description, after.description)) {
    pushNode('prompt', t('「{title}」提示词/指令已修改', { title: after.title || title }));
  }
  if (fields.includes('reviewer') && !sameJson(before.reviewer, after.reviewer)) {
    if (!before.reviewer && after.reviewer) {
      pushNode(
        'reviewer',
        t('「{title}」新增复核：{name}', { title, name: modelName(after.reviewer, models) }),
      );
    } else if (before.reviewer && !after.reviewer) {
      pushNode('reviewer', t('「{title}」移除复核', { title }));
    } else {
      pushNode(
        'reviewer',
        t('「{title}」复核者：{from} → {to}', {
          title,
          from: modelName(before.reviewer, models),
          to: modelName(after.reviewer, models),
        }),
      );
    }
  }
  if (fields.includes('trigger')) {
    pushNode('trigger', t('修改「{title}」的自动化', { title }));
  }
  if (fields.includes('params')) {
    describeParamChanges(
      after.title || title,
      before.params || {},
      after.params || {},
      models,
      (kind, text) => pushNode(kind, text),
    );
  }
  if (fields.includes('dependencies')) {
    pushNode('edge', t('调整「{title}」的连线', { title }));
  }
  if (
    fields.some((key) =>
      ['when', 'branch', 'condition', 'switch', 'fanOut', 'approval', 'transform'].includes(key),
    )
  ) {
    pushNode('params', t('修改「{title}」的条件/逻辑设置', { title }));
  }
  if (fields.some((key) => ['files', 'inputArtifacts', 'expectedOutput', 'requires'].includes(key))) {
    pushNode('params', t('修改「{title}」的输入输出', { title }));
  }
  if (
    fields.some((key) =>
      [
        'question',
        'options',
        'allowMultiple',
        'allowFreeText',
        'recommendedId',
        'timeoutMs',
        'onTimeout',
      ].includes(key),
    )
  ) {
    pushNode('params', t('修改「{title}」的提问内容或选项', { title }));
  }
  if (fields.some((key) => ['reviewPolicy', 'retryPolicy'].includes(key))) {
    pushNode('params', t('修改「{title}」的复核/重试策略', { title }));
  }
  if (fields.some((key) => ['templateId', 'moduleId'].includes(key))) {
    pushNode('params', t('修改「{title}」的子流程引用', { title }));
  }
  const covered = new Set([
    'assignedHarness',
    'title',
    'description',
    'reviewer',
    'trigger',
    'params',
    'dependencies',
    'when',
    'branch',
    'condition',
    'switch',
    'fanOut',
    'approval',
    'transform',
    'files',
    'inputArtifacts',
    'expectedOutput',
    'requires',
    'reviewPolicy',
    'retryPolicy',
    'templateId',
    'moduleId',
    'position',
    'question',
    'options',
    'allowMultiple',
    'allowFreeText',
    'recommendedId',
    'timeoutMs',
    'onTimeout',
  ]);
  const extras = fields.filter((key) => !covered.has(key));
  if (extras.length) {
    pushNode(
      'other',
      t('修改「{title}」：{fields}', {
        title: after.title || title,
        fields: extras.slice(0, 4).join(', '),
      }),
    );
  }
}

function describeBudget(beforeBudget, afterBudget, push) {
  if (!beforeBudget && !afterBudget) return;
  const bl = beforeBudget?.limits || {};
  const al = afterBudget?.limits || {};
  if (!sameJson(bl.maxTokens, al.maxTokens)) {
    const from =
      bl.maxTokens === null || bl.maxTokens === undefined ? t('未设置') : formatTokenBudget(bl.maxTokens);
    const to =
      al.maxTokens === null || al.maxTokens === undefined ? t('未设置') : formatTokenBudget(al.maxTokens);
    push('budget', t('预算：{from} → {to}', { from, to }));
  }
  if (!sameJson(bl.maxCostUsd, al.maxCostUsd)) {
    const from = bl.maxCostUsd === null || bl.maxCostUsd === undefined ? t('未设置') : money(bl.maxCostUsd);
    const to = al.maxCostUsd === null || al.maxCostUsd === undefined ? t('未设置') : money(al.maxCostUsd);
    push('budget', t('费用上限：{from} → {to}', { from, to }));
  }
  const otherLimitKeys = ['maxDurationMs', 'maxAgents', 'maxConcurrent', 'maxOutputChars'];
  for (const key of otherLimitKeys) {
    if (sameJson(bl[key], al[key])) continue;
    push('budget', t('预算限额已调整：{key}', { key }), undefined);
  }
  if ((beforeBudget?.policy || 'stop') !== (afterBudget?.policy || 'stop')) {
    const from = beforeBudget?.policy || 'stop';
    const to = afterBudget?.policy || 'stop';
    push(
      'budget',
      t('超限策略：{from} → {to}', { from: t(POLICY_LABEL[from] || from), to: t(POLICY_LABEL[to] || to) }),
    );
  }
}

function describeDraftFields(before, after, push) {
  if (!before || !after) return;
  if (!sameJson(before.title, after.title) && before.title && after.title) {
    push('title', t('草稿标题：{from} → {to}', { from: before.title, to: after.title }));
  }
  if (!sameJson(before.prompt, after.prompt) || !sameJson(before.promptTemplate, after.promptTemplate)) {
    push('prompt', t('草稿提示词/指令已修改'));
  }
}

function fallbackOpItems(ops, push, { onlyUnknown = true } = {}) {
  const list = Array.isArray(ops) ? ops : [];
  for (const op of list) {
    const name = String(op?.op || '').slice(0, 40) || 'unknown';
    if (KNOWN_OPS.has(name)) {
      if (!onlyUnknown) push('other', t(OP_LABEL[name]));
    } else {
      push('other', t('其他改动：{op}', { op: name }));
    }
  }
}

export function describeDiff({ diff, before = null, after = null, ops = [], models = [] } = {}) {
  const items = [];
  const seen = new Set();
  const push = (kind, text, nodeId) => {
    if (!text) return;
    const key = `${kind}|${nodeId || ''}|${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ kind, text, nodeId: nodeId || '' });
  };
  const lookup = taskLookup([after, before]);
  if (diff) {
    const addedIds = new Set((diff.nodes?.added || []).map((node) => node.id));
    const removedIds = new Set((diff.nodes?.removed || []).map((node) => node.id));
    for (const node of diff.nodes?.added || []) {
      const title = nodeTitle(node.id, lookup, node.title);
      if (node.kind === 'review') {
        push('add', t('新增独立复核节点「{title}」', { title }), node.id);
      } else {
        push('add', t('新增{kind}节点「{title}」', { kind: kindText(node.kind), title }), node.id);
      }
    }
    for (const node of diff.nodes?.removed || []) {
      const title = nodeTitle(node.id, lookup, node.title);
      if (node.kind === 'review') {
        push('remove', t('删除独立复核节点「{title}」', { title }), node.id);
      } else {
        push('remove', t('删除{kind}节点「{title}」', { kind: kindText(node.kind), title }), node.id);
      }
    }
    for (const change of diff.nodes?.changed || []) {
      describeChangedNode(change, models, push);
    }
    for (const edge of diff.edges?.added || []) {
      const [from, to] = Array.isArray(edge) ? edge : [];
      if (addedIds.has(from) || addedIds.has(to) || removedIds.has(from) || removedIds.has(to)) continue;
      push(
        'edge',
        t('新增连线「{from} → {to}」', {
          from: nodeTitle(from, lookup),
          to: nodeTitle(to, lookup),
        }),
      );
    }
    for (const edge of diff.edges?.removed || []) {
      const [from, to] = Array.isArray(edge) ? edge : [];
      if (removedIds.has(from) || removedIds.has(to)) continue;
      push(
        'edge',
        t('移除连线「{from} → {to}」', {
          from: nodeTitle(from, lookup),
          to: nodeTitle(to, lookup),
        }),
      );
    }
    describeBudget(diff.budget?.before, diff.budget?.after, push);
  }
  describeDraftFields(before, after, push);
  const list = Array.isArray(ops) ? ops : [];
  const unknownOps = list.some((op) => !KNOWN_OPS.has(String(op?.op || '')));
  if (!diff && list.length) fallbackOpItems(list, push, { onlyUnknown: false });
  else if (unknownOps) fallbackOpItems(list, push, { onlyUnknown: true });
  if (!items.length && list.length) fallbackOpItems(list, push, { onlyUnknown: false });
  return items;
}

export function impactLine(impact, diff = null) {
  if (!impact || typeof impact !== 'object') return '';
  const bits = [];
  if (impact.nodesAdded) bits.push(t('新增 {n} 节点', { n: impact.nodesAdded }));
  if (impact.nodesRemoved) bits.push(t('删除 {n} 节点', { n: impact.nodesRemoved }));
  if (impact.nodesChanged) bits.push(t('修改 {n} 节点', { n: impact.nodesChanged }));
  if (impact.edgesAdded) bits.push(t('新增 {n} 连线', { n: impact.edgesAdded }));
  if (impact.edgesRemoved) bits.push(t('移除 {n} 连线', { n: impact.edgesRemoved }));
  const before = Number(impact.agentCallsBefore);
  const after = Number(impact.agentCallsAfter);
  if (Number.isFinite(before) && Number.isFinite(after) && (before !== after || after > 0)) {
    bits.push(t('调用 {from} → {to} 次', { from: before, to: after }));
  }
  const bl = diff?.budget?.before?.limits || {};
  const al = diff?.budget?.after?.limits || {};
  if (!sameJson(bl.maxTokens, al.maxTokens)) {
    bits.push(
      t('预算 {from} → {to}', {
        from: bl.maxTokens ?? '—',
        to: al.maxTokens ?? '—',
      }),
    );
  }
  return bits.join(' · ');
}

export function routeComposerInput(text, { hasDraft = false } = {}) {
  const raw = String(text ?? '').trim();
  const forcedEdit = /^\/(?:改图|flow)(?:\s+|$)/i.exec(raw);
  if (forcedEdit) {
    return { mode: 'patch', instruction: raw.slice(forcedEdit[0].length).trim(), forced: true };
  }
  const replan = /^\/replan(?:\s+|$)/i.exec(raw);
  if (replan) {
    return { mode: 'replan', instruction: raw.slice(replan[0].length).trim(), forced: true };
  }
  if (hasDraft) return { mode: 'preview', instruction: raw, forced: false };
  return { mode: 'message', instruction: raw, forced: false };
}

export function isNotEditInstruction(error) {
  return Boolean(error && error.code === 'patch_unsupported' && error.reason === 'not_edit_instruction');
}

export function buildCandidateChips(error, { draft = null, models = [] } = {}) {
  const raw = Array.isArray(error?.candidates) ? error.candidates.slice(0, 8) : [];
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (item.harnessId) {
      const id = String(item.harnessId);
      const key = `harness:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const display = modelName(id, models);
      const name = display && display !== id ? display : item.name || id;
      out.push({ kind: 'harness', harnessId: id, name, label: name, meta: t('模型') });
      continue;
    }
    if (item.nodeId) {
      const key = `node:${item.nodeId}`;
      if (seen.has(key)) continue;
      const node = tasks.find((one) => one.id === item.nodeId);
      const label = item.title || node?.title || item.nodeId;
      const kind = item.kind || node?.kind || '';
      const meta = [kind ? t(KIND_LABEL[kind] || '任务') : '', item.role || '', item.nodeId]
        .filter(Boolean)
        .join(' · ');
      seen.add(key);
      out.push({ kind: 'node', nodeId: item.nodeId, label, meta });
      continue;
    }
    const label = item.name || item.title || item.label || item.id || '';
    if (!label) continue;
    const key = `other:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'other', label, meta: item.role || item.kind || '' });
  }
  return out.slice(0, 8);
}

export function parseUnknownHarnessRef(error, instruction) {
  const text = `${error?.serverMessage || ''}\n${error?.message || ''}`;
  const source = String(instruction || '');
  const quoted = /[「『"'《]([^」』"'《》\n]+)[」』"'》]/.exec(text);
  if (quoted?.[1] && source.includes(quoted[1])) return quoted[1];
  const plain = /(?:Harness|harness)[：:\s]*([^\s，。；;]+)/.exec(text);
  if (plain?.[1] && source.includes(plain[1])) return plain[1];
  const connector = /(?:换成|替换为|换为|改为|改成|使用|用|让|由|交给|换到)\s*([@\w\u4e00-\u9fa5-]+)/g;
  let found = '';
  let hit;
  while ((hit = connector.exec(source))) found = hit[1];
  if (found) return found;
  return quoted?.[1] || plain?.[1] || '';
}

function replaceRefInInstruction(instruction, ref, replacement) {
  const source = String(instruction || '');
  if (!ref) return source;
  if (source.includes(ref)) return source.split(ref).join(replacement);
  const pattern = new RegExp(ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return source.replace(pattern, replacement);
}

export function resolveCandidate({
  instruction = '',
  selectedNodeId = '',
  candidate,
  error = null,
  models = [],
} = {}) {
  if (!candidate) return { instruction, selectedNodeId, label: '' };
  if (candidate.kind === 'node') {
    return { instruction, selectedNodeId: candidate.nodeId, label: candidate.label || candidate.nodeId };
  }
  if (candidate.kind === 'harness') {
    const ref = parseUnknownHarnessRef(error, instruction) || '';
    const replacement = candidate.name || candidate.harnessId || modelName(candidate.harnessId, models);
    const next = ref ? replaceRefInInstruction(instruction, ref, replacement) : instruction;
    return {
      instruction: next,
      selectedNodeId,
      label: candidate.label || replacement,
    };
  }
  return { instruction, selectedNodeId, label: candidate.label || '' };
}

export function candidateNeedsClear(candidate) {
  return Boolean(candidate && (candidate.kind === 'node' || candidate.kind === 'harness' || candidate.label));
}

let requestSeq = 0;
export function makeRequestId(prefix = 'f2req') {
  requestSeq += 1;
  const safePrefix =
    String(prefix || 'f2req')
      .replace(/[^A-Za-z0-9_.:]/g, '')
      .slice(0, 16) || 'f2req';
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .padStart(6, '0');
  const id = `${safePrefix}_${Date.now().toString(36)}_${requestSeq.toString(36)}_${rand}`;
  if (id.length >= 8) return id;
  return `${id}_${'0'.repeat(8 - id.length)}`;
}

export function selectedNodeLabel(draft, nodeId) {
  if (!nodeId) return '';
  const node = (draft?.graph?.tasks || []).find((item) => item.id === nodeId);
  return node?.title || node?.id || nodeId;
}

export function targetsForNode(node) {
  return executorTargets(node);
}

export { KNOWN_OPS };
