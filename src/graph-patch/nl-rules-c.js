/* Phase 3 逻辑节点 NL 规则（switch/transform/approval/模块调用/fan-out），逐条对照安全白名单。 */
import {
  ok,
  fail,
  ambiguous,
  nextId,
  resolveNodeRef,
  lastAgentOf,
  buildParticipantsFromText,
  clampInt,
  cleanRef,
} from './nl-helpers.js';
import { listModules } from '../modules/registry.js';

const UNSAFE_VALUE = /(__proto__|constructor|prototype|process\.|eval\s*\(|require\s*\(|<script|\$\{|=>)/i;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const PLACEHOLDER_RE = /^\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}$/;
const PLACEHOLDER_GLOBAL = /\{\{\s*(?:inputs|(?:params|steps)\.[A-Za-z0-9_.-]{1,40})\s*\}\}/g;

function resolveSource(text, draft, ctx) {
  const afterM = /在\s*(.+?)\s*(?:后面|之后|后)/.exec(text);
  if (afterM) {
    const r = resolveNodeRef(draft, afterM[1], { selectedNodeId: ctx.selectedNodeId });
    if (!r.ok) return { error: ambiguous(`不确定在哪个节点后添加「${afterM[1]}」`, r.candidates) };
    return { node: r.node };
  }
  const node = lastAgentOf(draft, ctx.selectedNodeId);
  return { node: node || null };
}

function parseSwitchOpValue(rest) {
  const s = String(rest || '').trim();
  if (/不包含/.test(s))
    return {
      op: 'notContains',
      value: s.replace(/^.*?不包含\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || 'PASS',
    };
  if (/大于等于|>=/.test(s))
    return {
      op: 'gte',
      value: s.replace(/^.*?(?:大于等于|>=)\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || '1',
    };
  if (/小于等于|<=/.test(s))
    return {
      op: 'lte',
      value: s.replace(/^.*?(?:小于等于|<=)\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || '1',
    };
  if (/大于|>/.test(s))
    return {
      op: 'gt',
      value: s.replace(/^.*?(?:大于|>)\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || '1',
    };
  if (/小于|</.test(s))
    return {
      op: 'lt',
      value: s.replace(/^.*?(?:小于|<)\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || '1',
    };
  if (/等于|==|==/.test(s))
    return {
      op: 'equals',
      value: s.replace(/^.*?(?:等于|==?)\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || 'PASS',
    };
  if (/匹配/.test(s))
    return {
      op: 'matches',
      value: s.replace(/^.*?匹配\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || 'PASS',
    };
  if (/包含/.test(s))
    return {
      op: 'contains',
      value: s.replace(/^.*?包含\s*/, '').split(/\s*(?:则|就|时|走|执行)\s*/)[0] || 'PASS',
    };
  return { op: 'equals', value: s.split(/\s*(?:则|就|时|走|执行)\s*/)[0] || 'PASS' };
}

export function compileApprovalClause(text, draft, ctx) {
  if (!/(人工确认|审批|approval)/i.test(text)) return null;
  if (!/(加|添加|新增|增加|插入|在.+后)/.test(text)) return null;
  const whenAfter = /(?:之后|完成后|执行后|after)/i.test(text) && !/(?:执行前|之前|before)/i.test(text);
  const promptM = /(?:提示|确认语|prompt)\s*[:：]\s*([^，,。；;]{1,200})/i.exec(text);
  const prompt = (promptM ? promptM[1].trim() : '请确认是否继续').slice(0, 200);
  const timeoutM = /(\d{1,7})\s*(分钟|分|秒|min|s)/i.exec(text);
  let timeoutMs = 1_800_000;
  if (timeoutM) {
    const n = Number(timeoutM[1]);
    if (Number.isFinite(n) && n > 0) {
      const ms = /分钟|分|min/i.test(timeoutM[2]) ? n * 60_000 : n * 1000;
      timeoutMs = clampInt(ms, 60_000, 604_800_000);
    }
  }
  const onTimeout = /超时.{0,8}(继续|完成|通过|complete)/i.test(text) ? 'complete' : 'cancel';
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  const id = nextId(draft.graph.tasks || [], 'ap');
  const dependencies = from ? [from.id] : [];
  const ops = [
    {
      op: 'addNode',
      node: {
        id,
        kind: 'approval',
        title: '人工确认',
        description: prompt,
        dependencies,
        approval: {
          when: whenAfter ? 'after' : 'before',
          prompt,
          timeoutMs,
          onTimeout,
        },
      },
    },
  ];
  // 把 from 的直接下游改为等审批（闸门语义）；没有下游时审批节点只作为待确认步骤。
  if (from) {
    const dependents = (draft.graph.tasks || []).filter((t) => (t.dependencies || []).includes(from.id));
    for (const dep of dependents) {
      ops.push({ op: 'addEdge', from: id, to: dep.id });
    }
  }
  return ok(ops, '添加人工确认节点（等待批准/拒绝/超时，不伪造批准）', 'add_approval');
}

export function compileAskUserClause(text, draft, ctx) {
  if (
    !/(向你提问|ask_user|提问节点)/i.test(text) &&
    !/(加|添加|新增|增加|插入|问我|问一下).{0,8}(提问|问题)/.test(text)
  ) {
    return null;
  }
  if (
    !/(加|添加|新增|增加|插入|在.+后|加一个|加个)/.test(text) &&
    !/(向你提问|ask_user|提问节点)/i.test(text)
  ) {
    return null;
  }
  const existing = (draft.graph?.tasks || []).filter((item) => item?.kind === 'ask_user').length;
  if (existing >= 3) return fail('ask_user_limit_exceeded', '每份计划最多 3 个「向你提问」节点');
  const quoted = /[“"「『]([^”"」』]{1,500})[”"」』]/.exec(text);
  const afterColon = /(?:提问|问题|问一下|问|ask)\s*[:：]\s*(.{1,500})/.exec(text);
  const afterAsk = /(?:问一下|问)\s*(.{2,500})/.exec(text);
  const rawQuestion = quoted?.[1] || afterColon?.[1] || afterAsk?.[1] || '';
  const question = rawQuestion
    .split(/\s*(?:选项\s*[:：]|多选|只能选|不要自由|不允许补充|不让补充)/)[0]
    .trim()
    .replace(/[。！!?？]+$/g, '')
    .trim();
  if (!question) {
    return fail('patch_invalid', '请说明要问的问题，例如“加一个提问：先做哪一版？”', {
      suggestions: ['加一个提问：先做哪一版？'],
    });
  }
  let options = [];
  const optMatch = /选项\s*[:：]\s*(.{1,400})/.exec(text);
  if (optMatch) {
    const labels = optMatch[1]
      .split(/[,，、|/]/)
      .map((item) => item.trim().slice(0, 120))
      .filter(Boolean);
    if (labels.length < 2 || labels.length > 6) {
      return fail('ask_user_options_invalid', '选项需要 2–6 个，用 / 或顿号分隔');
    }
    options = labels.map((label, index) => ({ id: `opt${index + 1}`, label }));
  }
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  const id = nextId(draft.graph.tasks || [], 'ask');
  const node = {
    id,
    kind: 'ask_user',
    title: '向你提问',
    question,
    options,
    allowMultiple: /多选/.test(text),
    allowFreeText: !/(只能选|不要自由|不允许补充|不让补充)/.test(text),
    dependencies: from ? [from.id] : [],
  };
  return ok([{ op: 'addNode', node }], '添加「向你提问」节点（等待用户回答后继续）', 'add_ask_user');
}

export function compileTransformClause(text, draft, ctx) {
  if (!/(转换|字段变换|模板变换|transform)/i.test(text)) return null;
  if (!/(加|添加|新增|增加|在.+后)/.test(text)) return null;
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  if (!from) return fail('patch_unsupported', '加转换节点前需要至少一个上游任务节点');
  const outputs = [];
  const pairRe = /([A-Za-z_][A-Za-z0-9_]{0,31})\s*[=＝]\s*(\{\{[^}]+\}\}|[^,，;；。\n]{1,200})/g;
  for (const m of text.matchAll(pairRe)) {
    const name = m[1];
    const template = m[2].trim();
    if (!FIELD_RE.test(name))
      return fail('patch_rejected', '转换输出名不合法', { reason: 'unsafe_expression' });
    if (UNSAFE_VALUE.test(template))
      return fail('patch_rejected', '转换模板包含不安全表达式', { reason: 'unsafe_expression' });
    if (/[{}]/.test(template.replace(PLACEHOLDER_GLOBAL, ''))) {
      return fail('patch_rejected', '转换模板只允许白名单占位符（params.x / inputs / steps.<id>.<field>）', {
        reason: 'unsafe_expression',
      });
    }
    for (const ph of template.matchAll(/\{\{([^}]*)\}\}/g)) {
      if (!PLACEHOLDER_RE.test(`{{${ph[1]}}}`)) {
        return fail('patch_rejected', '转换模板包含非白名单占位符', { reason: 'unsafe_expression' });
      }
      if (
        ph[1]
          .trim()
          .split('.')
          .some((p) => ['__proto__', 'constructor', 'prototype'].includes(p))
      ) {
        return fail('patch_rejected', '转换占位符禁止原型键', { reason: 'unsafe_expression' });
      }
    }
    outputs.push({ name, template: template.slice(0, 500) });
    if (outputs.length >= 8) break;
  }
  if (!outputs.length) {
    if (/[{}]/.test(text.replace(PLACEHOLDER_GLOBAL, ''))) {
      return fail('patch_rejected', '转换模板只允许白名单占位符', { reason: 'unsafe_expression' });
    }
    outputs.push({ name: 'summary', template: '{{inputs}}' });
  }
  const id = nextId(draft.graph.tasks || [], 'tf');
  return ok(
    [
      {
        op: 'addNode',
        node: {
          id,
          kind: 'transform',
          title: '字段变换',
          description: '按白名单模板确定性地变换上游输出（不调用 Harness）',
          dependencies: [from.id],
          transform: { outputs, writeKnowledge: /黑板|knowledge/i.test(text) },
        },
      },
    ],
    `在「${from.title || from.id}」后添加字段变换（${outputs.map((o) => o.name).join('、')}）`,
    'add_transform',
  );
}

export function compileModuleCallClause(text, draft, ctx) {
  if (!/(调用|使用|引用)\s*(?:模板|模组|模块|子流程)|模板调用|模组调用/i.test(text)) return null;
  if (/(去掉|删除|移除)/.test(text)) return null;
  const templateM = /\b(wf_[a-z0-9]{8,16})\b/.exec(text);
  const moduleM = /\b(mod_[a-z][a-z0-9_]{2,39})\b/.exec(text);
  if (!templateM && !moduleM) {
    const candidates = listModules()
      .slice(0, 8)
      .map((m) => ({ nodeId: m.id, title: m.name, kind: 'module', score: 50 }));
    return ambiguous('请指定要调用的模板 id（wf_…）或模组 id（mod_…）', candidates);
  }
  let params = {};
  const paramsM = /参数\s*[:：]?\s*(\{[^}]{1,1000}\})/.exec(text);
  if (paramsM) {
    try {
      const parsed = JSON.parse(paramsM[1]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail('patch_invalid', '子流程参数必须是 JSON 对象');
      }
      for (const [k, v] of Object.entries(parsed).slice(0, 12)) {
        if (['__proto__', 'constructor', 'prototype'].includes(k) || UNSAFE_VALUE.test(k)) {
          return fail('patch_rejected', '参数包含禁止的键', { reason: 'unsafe_expression' });
        }
        if (!['string', 'number', 'boolean'].includes(typeof v)) {
          return fail('patch_invalid', '子流程参数只支持标量值');
        }
        params[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
      }
    } catch {
      return fail('patch_invalid', '子流程参数不是合法 JSON');
    }
  }
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  const id = nextId(draft.graph.tasks || [], 'sub');
  return ok(
    [
      {
        op: 'addNode',
        node: {
          id,
          kind: 'subflow',
          title: moduleM ? `调用模组 ${moduleM[1]}` : `调用模板 ${templateM[1]}`,
          description: '',
          dependencies: from ? [from.id] : [],
          ...(templateM ? { templateId: templateM[1] } : {}),
          ...(moduleM ? { moduleId: moduleM[1] } : {}),
          params,
        },
      },
    ],
    moduleM ? `调用模组 ${moduleM[1]}` : `调用模板 ${templateM[1]}`,
    'call_subflow',
  );
}

export function compileSwitchClause(text, draft, ctx) {
  const isSwitch = /(switch|多分支|多路分支|按字段分支)/i.test(text);
  if (!isSwitch) return null;
  if (!/(加|添加|新增|增加|在.+后)/.test(text)) return null;
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  if (!from) return fail('patch_unsupported', '加多分支条件前需要至少一个上游任务节点');
  const fieldM = /(?:按字段|字段|field)\s*[:：]?\s*([A-Za-z_][A-Za-z0-9_.-]{0,39})/i.exec(text);
  const field = fieldM ? fieldM[1] : '';
  if (
    field &&
    (!FIELD_RE.test(field) ||
      field.split('.').some((p) => ['__proto__', 'constructor', 'prototype'].includes(p)))
  ) {
    return fail('patch_rejected', '字段名不合法', { reason: 'unsafe_expression' });
  }
  const bodyStart = /(?:多分支|多路分支|switch|分支)(?:条件)?\s*(?:节点)?\s*[:：]?/i.exec(text);
  const rest = bodyStart ? text.slice(bodyStart.index + bodyStart[0].length).trim() : text;
  const parsed = parseSwitchOpValue(rest || '等于 PASS');
  if (UNSAFE_VALUE.test(parsed.value)) {
    return fail('patch_rejected', '分支条件包含不安全内容', { reason: 'unsafe_expression' });
  }
  const value =
    String(parsed.value || 'PASS')
      .trim()
      .slice(0, 200) || 'PASS';
  const id = nextId(draft.graph.tasks || [], 'sw');
  const branchId = nextId([...(draft.graph.tasks || []), { id }], `${id}_b`);
  const hasElse = /(否则|其他情况|默认)/.test(rest);
  const defaultId = hasElse
    ? nextId([...(draft.graph.tasks || []), { id }, { id: branchId }], `${id}_d`)
    : '';
  const ops = [
    {
      op: 'addNode',
      node: {
        id,
        kind: 'switch',
        title: '多分支条件',
        description: '',
        dependencies: [from.id],
        switch: {
          on: { ref: from.id, ...(field ? { field } : {}) },
          cases: [{ id: 'case1', op: parsed.op, value, to: [branchId] }],
          ...(defaultId ? { defaultTo: [defaultId] } : {}),
        },
      },
    },
    {
      op: 'addNode',
      node: {
        id: branchId,
        kind: 'agent',
        title: `分支：${value}`.slice(0, 60),
        description: `当「${from.title || from.id}」${parsed.op} ${value} 时执行本分支。`,
        dependencies: [id],
      },
    },
  ];
  if (defaultId) {
    ops.push({
      op: 'addNode',
      node: {
        id: defaultId,
        kind: 'agent',
        title: '默认分支',
        description: `当「${from.title || from.id}」不满足其它分支条件时执行本分支。`,
        dependencies: [id],
      },
    });
  }
  return ok(ops, `在「${from.title || from.id}」后添加多分支条件（${parsed.op} ${value}）`, 'add_switch');
}

export function compileFanOutClause(text, draft, ctx) {
  if (!/(fan[-\s]?out|并行映射|映射并行|逐个映射|按列表并行|并行展开)/i.test(text)) return null;
  if (!/(加|添加|新增|增加|在.+后)/.test(text)) return null;
  const items = [];
  const listM = /\[([^\]]{1,600})\]/.exec(text);
  if (listM) {
    for (const part of listM[1]
      .split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 16)) {
      if (UNSAFE_VALUE.test(part)) {
        return fail('patch_rejected', '列表项包含不安全内容', { reason: 'unsafe_expression' });
      }
      items.push(part.slice(0, 200));
    }
  }
  let participants = buildParticipantsFromText(text, draft, ctx.roster || [], ctx.harnessIds || [], {
    min: 0,
    max: 16,
    roles: false,
  });
  participants = (participants || []).filter((p) => p && p.harnessId).slice(0, 16);
  if (!participants.length && !items.length) {
    return ambiguous(
      'fan-out 需要参与者或列表（如“按列表 [a,b,c] 并行映射”/“让 Alpha 和 Beta 并行展开”）',
      [],
    );
  }
  const source = resolveSource(text, draft, ctx);
  if (source.error) return source.error;
  const from = source.node;
  const id = nextId(draft.graph.tasks || [], 'fo');
  return ok(
    [
      {
        op: 'addNode',
        node: {
          id,
          kind: 'fan-out',
          title: '并行映射',
          description: cleanRef(text).slice(0, 400) || '对每个项执行任务并汇总结果。',
          dependencies: from ? [from.id] : [],
          fanOut: {
            participants,
            items,
            itemVar: 'item',
            maxItems: Math.max(1, Math.min(16, items.length || participants.length || 8)),
          },
        },
      },
    ],
    `添加 fan-out 并行映射（${items.length || participants.length} 项）`,
    'add_fanout',
  );
}
