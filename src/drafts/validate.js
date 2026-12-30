/* eslint-disable complexity, max-lines-per-function -- 草稿图校验按节点类型逐项检查，单函数便于对照契约错误码。 */
import {
  APPROVAL_TIMEOUT_MAX,
  APPROVAL_TIMEOUT_MIN,
  BASE_NODE_KINDS,
  COMPOSITE_KINDS,
  DRAFT_LIMITS,
  LOGICAL_EXEC_KINDS,
  MAX_APPROVAL_NODES,
  NODE_ID_RE,
  PANEL_ROLES,
  RESERVED_NODE_IDS,
  SWITCH_CASE_ID_RE,
  SWITCH_OPS,
  TRANSFORM_NAME_RE,
  TRANSFORM_PLACEHOLDER_RE,
  normalizeDraft,
  normalizeNode,
  validateDraftShape,
} from './schema.js';
import { expandComposites } from './expand.js';
import { WHEN_FIELD_RE, WHEN_OPS, isSafePattern } from '../task-graph/schema.js';
import { MAX_ASK_USER_NODES, validateAskUserSpec } from '../ask-user.js';

const MAX_PROBLEMS = 12;
const FIELD_FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_TRANSFORM_TEXT = /(<script|javascript:|process\.env|require\s*\(|eval\s*\(|child_process)/i;
const KNOWN_KINDS_SET = new Set([...BASE_NODE_KINDS, ...COMPOSITE_KINDS, ...LOGICAL_EXEC_KINDS, 'trigger']);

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
      // Phase 4：支持 manual/schedule/file/webhook/runComplete/mcp；github 保持门控。
      if (type === 'github') {
        add(problems, 'trigger_type_phase_gated', 'GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准）', id);
      } else if (!['manual', 'schedule', 'file', 'webhook', 'runComplete', 'mcp'].includes(type)) {
        add(problems, 'draft_invalid', `未知触发器类型：${String(type).slice(0, 20)}`, id);
      }
      if (raw.trigger?.secret !== undefined) {
        add(problems, 'draft_invalid', '密钥不允许写入草稿', id);
      }
      if (raw.trigger?.permissions?.fullAccess === true) {
        add(problems, 'automation_full_access_forbidden', '自动化不允许完全访问权限', id);
      }
      if (
        raw.trigger?.permissions?.sandboxMode !== undefined &&
        !['inherit', 'off', 'prefer', 'required'].includes(raw.trigger.permissions.sandboxMode)
      ) {
        add(problems, 'automation_sandbox_invalid', '沙箱模式只能是 inherit/off/prefer/required', id);
      }
      if (type === 'file') {
        const paths = Array.isArray(raw.trigger?.files?.paths) ? raw.trigger.files.paths : [];
        if (!paths.length) add(problems, 'trigger_files_invalid', '文件触发器至少需要一个路径', id);
        if (paths.length > 8) add(problems, 'trigger_files_invalid', '文件触发器最多 8 个路径', id);
        for (const p of paths) {
          if (
            typeof p !== 'string' ||
            !p ||
            p.length > 300 ||
            p.includes('..') ||
            /[\u0000-\u001f]/.test(p)
          ) {
            add(problems, 'trigger_files_invalid', '文件触发路径不合法', id);
          }
        }
      }
      if (type === 'schedule') {
        const every = Number(raw.trigger?.schedule?.everySec ?? 900);
        if (!Number.isFinite(every) || every < 60 || every > 604800) {
          add(problems, 'trigger_schedule_invalid', '定时触发器间隔必须在 60–604800 秒之间', id);
        }
      }
    }
    if (raw.kind === 'approval' || raw.approval) {
      const timeout = Number(params.timeoutMs ?? raw.approval?.timeoutMs ?? 1800000);
      if (!Number.isFinite(timeout) || timeout < APPROVAL_TIMEOUT_MIN || timeout > APPROVAL_TIMEOUT_MAX) {
        add(problems, 'approval_timeout_invalid', '审批超时必须在 60000–604800000 毫秒之间', id);
      }
      const when = raw.approval?.when;
      if (when !== undefined && !['before', 'after'].includes(when)) {
        add(problems, 'draft_invalid', 'approval.when 只能是 before 或 after', id);
      }
      const onTimeout = raw.approval?.onTimeout;
      if (onTimeout !== undefined && !['cancel', 'complete'].includes(onTimeout)) {
        add(problems, 'draft_invalid', 'approval.onTimeout 只能是 cancel 或 complete', id);
      }
    }
    if (raw.kind === 'switch') {
      const sw = raw.switch && typeof raw.switch === 'object' ? raw.switch : {};
      if (!Array.isArray(sw.cases) || !sw.cases.length || sw.cases.length > 8) {
        add(problems, 'switch_no_cases', 'switch 分支必须为 1–8 个', id);
      }
      const seenIds = new Set();
      for (const c of Array.isArray(sw.cases) ? sw.cases : []) {
        if (!c || typeof c !== 'object') continue;
        if (c.op !== undefined && !SWITCH_OPS.includes(c.op)) {
          add(problems, 'switch_op_invalid', `switch 算子不合法：${String(c.op).slice(0, 16)}`, id);
        }
        const cid = c.id;
        if (
          cid !== undefined &&
          (typeof cid !== 'string' || !SWITCH_CASE_ID_RE.test(cid) || seenIds.has(cid))
        ) {
          add(problems, 'switch_case_invalid', 'switch 分支 id 不合法或重复', id);
        }
        if (typeof cid === 'string') seenIds.add(cid);
      }
    }
    if (raw.kind === 'fan-out' || raw.fanOut) {
      const fo = raw.fanOut && typeof raw.fanOut === 'object' ? raw.fanOut : {};
      const participants = Array.isArray(fo.participants) ? fo.participants : [];
      const items = Array.isArray(fo.items) ? fo.items : [];
      if (!participants.length && !items.length && !fo.over) {
        add(problems, 'fanout_item_invalid', 'fan-out 需要参与者、items 列表或 over 字段', id);
      }
      if (participants.length > 16 || items.length > 16) {
        add(problems, 'fanout_too_large', 'fan-out 单次展开不能超过 16 项', id);
      }
      if (fo.maxItems !== undefined) {
        const m = Number(fo.maxItems);
        if (!Number.isInteger(m) || m < 1 || m > 32) {
          add(problems, 'fanout_too_large', 'fan-out maxItems 必须是 1–32', id);
        }
      }
    }
    if (raw.kind === 'transform' || raw.transform) {
      const tr = raw.transform && typeof raw.transform === 'object' ? raw.transform : {};
      const outputs = Array.isArray(tr.outputs) ? tr.outputs : [];
      if (!outputs.length || outputs.length > 8) {
        add(problems, 'transform_template_invalid', 'transform 需要 1–8 个输出', id);
      }
      let total = 0;
      const names = new Set();
      for (const out of outputs) {
        if (!out || typeof out !== 'object') continue;
        const name = typeof out.name === 'string' ? out.name.trim() : '';
        if (
          !TRANSFORM_NAME_RE.test(name) ||
          names.has(name) ||
          ['__proto__', 'constructor', 'prototype'].includes(name)
        ) {
          add(problems, 'transform_template_invalid', 'transform 输出名不合法或重复', id);
        }
        names.add(name);
        const template = typeof out.template === 'string' ? out.template : '';
        if (!template || template.length > 500) {
          add(problems, 'transform_template_invalid', 'transform 模板必须为 1–500 字', id);
        }
        total += template.length;
        if (UNSAFE_TRANSFORM_TEXT.test(template)) {
          add(problems, 'transform_unsafe_expression', 'transform 模板包含不安全表达式', id);
        }
        for (const m of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
          const token = `{{${m[1]}}}`;
          if (!TRANSFORM_PLACEHOLDER_RE.test(token)) {
            add(problems, 'transform_unsafe_expression', 'transform 只允许白名单占位符', id);
            continue;
          }
          const body = m[1].trim();
          const parts = body.split('.');
          if (parts.some((p) => FIELD_FORBIDDEN.has(p))) {
            add(problems, 'transform_unsafe_expression', 'transform 占位符禁止原型键', id);
          }
        }
        if (
          /[{}]/.test(
            template.replace(/\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}/g, ''),
          )
        ) {
          add(problems, 'transform_unsafe_expression', 'transform 模板只能使用白名单占位符', id);
        }
      }
      if (total > 16000) add(problems, 'transform_too_large', 'transform 模板总长度超限', id);
    }
    if (raw.kind === 'ask_user' || raw.askUser) {
      const rawSpec =
        raw.askUser && typeof raw.askUser === 'object'
          ? { askUser: raw.askUser }
          : {
              question: raw.question,
              options: raw.options,
              allowMultiple: raw.allowMultiple,
              allowFreeText: raw.allowFreeText,
              recommendedId: raw.recommendedId,
              timeoutMs: raw.timeoutMs,
              onTimeout: raw.onTimeout,
            };
      const checked = validateAskUserSpec(rawSpec);
      for (const problem of checked.problems || []) add(problems, problem.code, problem.message, id);
    }
    if (raw.kind === 'subflow') {
      if (
        raw.moduleId !== undefined &&
        raw.moduleId !== '' &&
        !/^mod_[a-z][a-z0-9_]{2,39}$/.test(String(raw.moduleId))
      ) {
        add(problems, 'draft_invalid', '模块调用 id 不合法', id);
      }
      if (raw.params !== undefined && (typeof raw.params !== 'object' || Array.isArray(raw.params))) {
        add(problems, 'draft_invalid', '子流程参数必须是对象', id);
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
    if (!KNOWN_KINDS_SET.has(kind)) {
      add(problems, 'draft_node_kind_invalid', `未知节点类型：${String(kind).slice(0, 24)}`, id);
    }
    if (kind === 'trigger' && node.trigger?.type === 'github') {
      add(problems, 'trigger_type_phase_gated', 'GitHub 触发器在 Phase 4 保持关闭', id);
    }
    if (kind === 'trigger' && node.trigger?.permissions?.fullAccess === true) {
      add(problems, 'automation_full_access_forbidden', '自动化不允许完全访问权限', id);
    }
  }
  const approvals = list.filter((n) => n.kind === 'approval');
  if (approvals.length > MAX_APPROVAL_NODES) {
    add(problems, 'approval_limit_exceeded', '每张图最多 8 个人工确认节点', approvals[MAX_APPROVAL_NODES].id);
  }
  const askUsers = list.filter((n) => n.kind === 'ask_user');
  if (askUsers.length > MAX_ASK_USER_NODES) {
    add(
      problems,
      'ask_user_limit_exceeded',
      `每张图最多 ${MAX_ASK_USER_NODES} 个「向你提问」节点`,
      askUsers[MAX_ASK_USER_NODES].id,
    );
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
    if (node.when?.field) {
      if (
        !WHEN_FIELD_RE.test(node.when.field) ||
        node.when.field.split('.').some((p) => FIELD_FORBIDDEN.has(p))
      ) {
        add(problems, 'draft_invalid', 'when.field 字段名不合法', node.id);
      }
    }
    if (node.when?.op && !WHEN_OPS.includes(node.when.op) && node.when.op !== 'noneOf') {
      add(problems, 'draft_invalid', 'when 算子不合法', node.id);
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
      if (
        node.when &&
        !['contains', 'notContains', 'equals', 'matches', 'gt', 'gte', 'lt', 'lte', 'noneOf'].includes(
          node.when.op,
        )
      ) {
        add(problems, 'draft_invalid', 'when 算子不合法', id);
      }
      if (node.when?.op === 'noneOf') {
        if (!Array.isArray(node.when.cases) || !node.when.cases.length || node.when.cases.length > 8) {
          add(problems, 'draft_invalid', '默认分支条件需要 1–8 条比较', id);
        }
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
      if (!node.condition?.value && node.condition?.op !== 'noneOf')
        add(problems, 'draft_invalid', '条件节点缺少匹配内容', id);
      if (node.condition?.op === 'noneOf') {
        if (
          !Array.isArray(node.condition.cases) ||
          !node.condition.cases.length ||
          node.condition.cases.length > 8
        ) {
          add(problems, 'draft_invalid', '默认分支条件需要 1–8 条比较', id);
        }
      }
      if (
        node.condition?.field &&
        (!WHEN_FIELD_RE.test(node.condition.field) ||
          node.condition.field.split('.').some((p) => FIELD_FORBIDDEN.has(p)))
      ) {
        add(problems, 'draft_invalid', '条件字段名不合法', id);
      }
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
      if (!node.templateId && !node.moduleId) add(problems, 'draft_invalid', '子工作流缺少模板或模组', id);
      if (node.moduleId && !/^mod_[a-z][a-z0-9_]{2,39}$/.test(node.moduleId)) {
        add(problems, 'draft_invalid', '模块调用 id 不合法', id);
      }
    } else if (node.kind === 'switch') {
      const sw = node.switch || {};
      const ref = sw.on?.ref || ((node.dependencies || []).length === 1 ? node.dependencies[0] : '');
      if (!ref || !byId.has(ref) || byId.get(ref).kind !== 'agent') {
        add(problems, 'switch_ref_invalid', 'switch 必须引用一个存在的上游任务节点', id);
      } else if (!(node.dependencies || []).includes(ref)) {
        add(problems, 'switch_ref_invalid', 'switch 的上游任务必须在依赖中', id);
      }
      if (
        sw.on?.field &&
        (!WHEN_FIELD_RE.test(sw.on.field) || sw.on.field.split('.').some((p) => FIELD_FORBIDDEN.has(p)))
      ) {
        add(problems, 'draft_invalid', 'switch 字段名不合法', id);
      }
      const cases = sw.cases || [];
      if (!cases.length) add(problems, 'switch_no_cases', 'switch 至少需要 1 个分支', id);
      const caseIds = new Set();
      for (const c of cases) {
        if (c.id && caseIds.has(c.id)) add(problems, 'switch_case_invalid', 'switch 分支 id 重复', id);
        if (c.id) caseIds.add(c.id);
        if (!SWITCH_OPS.includes(c.op)) add(problems, 'switch_op_invalid', `switch 算子不合法：${c.op}`, id);
        if (c.op === 'matches') {
          if (!isSafePattern(c.value || '')) add(problems, 'draft_invalid', 'switch 正则不安全', id);
          try {
            new RegExp(c.value || '', 'u');
          } catch {
            add(problems, 'draft_invalid', 'switch 正则不合法', id);
          }
        }
      }
      if (sw.default && !caseIds.has(sw.default)) {
        add(problems, 'switch_case_invalid', 'switch 默认分支必须引用已有分支 id', id);
      }
      const dependents = list.filter((n) => (n.dependencies || []).includes(id));
      const targetsOf = (c) => [...(Array.isArray(c?.to) ? c.to : [])];
      const defaultTargets = [
        ...(Array.isArray(sw.defaultTo) ? sw.defaultTo : []),
        ...targetsOf(cases.find((c) => c.id === sw.default)),
      ];
      const allTargets = new Set();
      for (const c of cases) {
        if (c.id === sw.default) continue;
        const targets = targetsOf(c);
        if (!targets.length) {
          if (cases.length === 1 && !sw.default && dependents.length) {
            for (const d of dependents) allTargets.add(d.id);
            continue;
          }
          add(problems, 'switch_target_invalid', `switch 分支「${c.id || '?'}」没有下游目标`, id);
          continue;
        }
        for (const t of targets) {
          const target = byId.get(t);
          if (!target || target.kind !== 'agent') {
            add(
              problems,
              'switch_target_invalid',
              `switch 分支目标必须是任务节点：${String(t).slice(0, 40)}`,
              id,
            );
          }
          if (allTargets.has(t))
            add(problems, 'switch_target_invalid', 'switch 同一目标任务不能属于多个分支', id);
          allTargets.add(t);
        }
      }
      if (sw.default || defaultTargets.length) {
        const targets = defaultTargets.length ? defaultTargets : dependents.map((d) => d.id);
        if (!targets.length) add(problems, 'switch_target_invalid', 'switch 默认分支没有下游目标', id);
        for (const t of targets) {
          const target = byId.get(t);
          if (!target || target.kind !== 'agent') {
            add(
              problems,
              'switch_target_invalid',
              `switch 默认分支目标必须是任务节点：${String(t).slice(0, 40)}`,
              id,
            );
          }
          if (allTargets.has(t))
            add(problems, 'switch_target_invalid', 'switch 同一目标任务不能属于多个分支', id);
          allTargets.add(t);
        }
      }
      if (!allTargets.size) add(problems, 'switch_target_invalid', 'switch 至少需要一个下游目标', id);
    } else if (node.kind === 'fan-out') {
      const cfg = node.fanOut || {};
      if (!cfg.participants?.length && !cfg.items?.length && !cfg.over) {
        add(problems, 'fanout_item_invalid', 'fan-out 需要参与者、items 列表或 over 字段', id);
      }
      if (cfg.participants?.length > 16 || cfg.items?.length > 16) {
        add(problems, 'fanout_too_large', 'fan-out 单次展开不能超过 16 项', id);
      }
      if (cfg.over) {
        const ups = (node.dependencies || []).map((d) => byId.get(d)).filter(Boolean);
        if (!ups.some((u) => u.kind === 'agent')) {
          add(problems, 'fanout_item_invalid', 'fan-out over 需要依赖一个上游任务节点', id);
        }
      }
    } else if (node.kind === 'approval') {
      const a = node.approval || {};
      if (a.when === 'after') {
        const ups = (node.dependencies || []).map((d) => byId.get(d)).filter(Boolean);
        if (!ups.some((u) => u.kind === 'agent' || u.kind === 'approval' || u.kind === 'fan-out')) {
          add(problems, 'approval_target_invalid', 'after 审批必须指向被确认的任务', id);
        }
      }
      if (!a.prompt) add(problems, 'draft_invalid', '审批提示不能为空', id);
    } else if (node.kind === 'transform') {
      const tr = node.transform || {};
      const outputs = tr.outputs || [];
      if (!outputs.length || outputs.length > 8) {
        add(problems, 'transform_template_invalid', 'transform 需要 1–8 个输出', id);
      }
      const names = new Set();
      for (const out of outputs) {
        if (
          !TRANSFORM_NAME_RE.test(out.name || '') ||
          names.has(out.name) ||
          ['__proto__', 'constructor', 'prototype'].includes(out.name)
        ) {
          add(problems, 'transform_template_invalid', 'transform 输出名不合法或重复', id);
        }
        names.add(out.name);
        const template = out.template || '';
        if (!template || template.length > 500) {
          add(problems, 'transform_template_invalid', 'transform 模板必须为 1–500 字', id);
        }
        if (UNSAFE_TRANSFORM_TEXT.test(template)) {
          add(problems, 'transform_unsafe_expression', 'transform 模板包含不安全表达式', id);
        }
        const scrubbed = template.replace(
          /\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}/g,
          '',
        );
        if (/[{}]/.test(scrubbed)) {
          add(problems, 'transform_unsafe_expression', 'transform 只允许白名单占位符', id);
        }
        for (const m of template.matchAll(/\{\{\s*([A-Za-z0-9_.-]{1,80})\s*\}\}/g)) {
          if (m[1].split('.').some((p) => FIELD_FORBIDDEN.has(p))) {
            add(problems, 'transform_unsafe_expression', 'transform 占位符禁止原型键', id);
          }
        }
        for (const m of template.matchAll(/\{\{\s*steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g)) {
          if (!byId.has(m[1])) {
            add(problems, 'transform_template_invalid', `transform 引用了不存在的节点 ${m[1]}`, id);
          }
        }
      }
    } else if (node.kind === 'ask_user') {
      const checked = validateAskUserSpec({
        question: node.question,
        options: node.options,
        allowMultiple: node.allowMultiple,
        allowFreeText: node.allowFreeText,
        recommendedId: node.recommendedId,
        timeoutMs: node.timeoutMs,
        onTimeout: node.onTimeout,
      });
      for (const problem of checked.problems || []) add(problems, problem.code, problem.message, id);
      if (typeof node.assignedHarness === 'string' && node.assignedHarness) {
        add(problems, 'ask_user_invalid', '「向你提问」节点不需要指定执行者', id);
      }
    }
    // 归一化后的 agent 节点可能携带 approval/transform/fanOut（模板/运行期逻辑元数据）：
    // 同样执行与独立逻辑节点一致的安全/边界校验，避免 agent 形态绕过。
    if (node.kind === 'agent' && (node.approval || node.transform || node.fanOut)) {
      if (node.approval) {
        const a = node.approval;
        if (a.when === 'after') {
          const ups = (node.dependencies || []).map((d) => byId.get(d)).filter(Boolean);
          if (!ups.some((u) => u.kind === 'agent' || u.kind === 'approval' || u.kind === 'fan-out')) {
            add(problems, 'approval_target_invalid', 'after 审批必须指向被确认的任务', id);
          }
        }
        if (!a.prompt) add(problems, 'draft_invalid', '审批提示不能为空', id);
      }
      if (node.fanOut) {
        const cfg = node.fanOut;
        if (!cfg.participants?.length && !cfg.items?.length && !cfg.over) {
          add(problems, 'fanout_item_invalid', 'fan-out 需要参与者、items 列表或 over 字段', id);
        }
        if (cfg.participants?.length > 16 || cfg.items?.length > 16) {
          add(problems, 'fanout_too_large', 'fan-out 单次展开不能超过 16 项', id);
        }
        if (cfg.over) {
          const ups = (node.dependencies || []).map((d) => byId.get(d)).filter(Boolean);
          if (!ups.some((u) => u.kind === 'agent')) {
            add(problems, 'fanout_item_invalid', 'fan-out over 需要依赖一个上游任务节点', id);
          }
        }
      }
      if (node.transform) {
        const outputs = node.transform.outputs || [];
        if (!outputs.length || outputs.length > 8) {
          add(problems, 'transform_template_invalid', 'transform 需要 1–8 个输出', id);
        }
        const names = new Set();
        for (const out of outputs) {
          if (!TRANSFORM_NAME_RE.test(out.name || '') || names.has(out.name)) {
            add(problems, 'transform_template_invalid', 'transform 输出名不合法或重复', id);
          }
          names.add(out.name);
          const template = out.template || '';
          if (!template || template.length > 500) {
            add(problems, 'transform_template_invalid', 'transform 模板必须为 1–500 字', id);
          }
          if (UNSAFE_TRANSFORM_TEXT.test(template)) {
            add(problems, 'transform_unsafe_expression', 'transform 模板包含不安全表达式', id);
          }
          const scrubbed = template.replace(
            /\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}/g,
            '',
          );
          if (/[{}]/.test(scrubbed)) {
            add(problems, 'transform_unsafe_expression', 'transform 只允许白名单占位符', id);
          }
          for (const m of template.matchAll(/\{\{\s*([A-Za-z0-9_.-]{1,80})\s*\}\}/g)) {
            if (m[1].split('.').some((p) => FIELD_FORBIDDEN.has(p))) {
              add(problems, 'transform_unsafe_expression', 'transform 占位符禁止原型键', id);
            }
          }
          for (const m of template.matchAll(/\{\{\s*steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g)) {
            if (!byId.has(m[1])) {
              add(problems, 'transform_template_invalid', `transform 引用了不存在的节点 ${m[1]}`, id);
            }
          }
        }
      }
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
