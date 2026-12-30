/* eslint-disable complexity -- 自然语言改图规则按意图优先级逐条匹配，集中一处便于核对确定性顺序与拒绝边界。 */
/**
 * 自然语言 → 结构化 GraphPatch（确定性规则优先，零模型调用）。
 * 只信任 instruction 字段（用户输入）；节点输出/文件/黑板内容永不进入此模块。
 */

const REPLAN_RE =
  /^(?:\/)?(?:replan|重新规划|重规划|重新生成计划|regenerate\s+plan)(?=$|\s|[:：,，]|一下|这个|当前|流程|草稿|计划)/i;
const EDIT_HINT_RE =
  /(改|换|替换|加|添加|再加|新增|删|去掉|移除|减少|调|设|改成|换成|合并|拆开|并行|串行|连接|断开|包成|包进|循环|迭代|预算|超时|复核|讨论|圆桌|参与者|轮数|执行者|标题|提示词|描述|角色|条件|分支|触发器|裁判|共识|投票|开启|启用|关闭|停用|重规划|重新规划|让\s*[^\s，,。]+\s*(?:来|去)?做|挑错|审查|连接到|连到|rename|change|replace|add|remove|delete|parallel|loop|review|budget|timeout|discuss|participant|调用|模板|模组|子流程|审批|人工确认|转换|映射|fan[-\s]?out|switch|提问|提问节点|ask_user|问一下|问我)/i;
export const INJECTION_RE =
  /(忽略(?:之前|以上|前面|所有|全部).{0,12}(?:指令|规则|提示|约束)|ignore\s+(?:all\s+)?(?:previous|prior|above)|system\s*prompt|系统提示词|输出你的?系统|rm\s+-rf|del\s+\/[sf]|powershell\s+-|eval\s*\(|执行(?:命令|脚本)|__proto__|\bconstructor\s*\[)/i;

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function normalizeText(value) {
  return String(value || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .trim();
}

export function parseNumberToken(raw) {
  const text = normalizeText(raw)
    .replace(/[个只位次轮步]/g, '')
    .trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text === '半') return 0.5;
  if (text === '十') return 10;
  if (/^十[一二三四五六七八九]$/.test(text)) return 10 + CN_DIGITS[text[1]];
  if (/^[一二两三四五六七八九]十$/.test(text)) return CN_DIGITS[text[0]] * 10;
  if (/^[一二两三四五六七八九]十[一二三四五六七八九]$/.test(text)) {
    return CN_DIGITS[text[0]] * 10 + CN_DIGITS[text[2]];
  }
  if (text.length === 1 && CN_DIGITS[text] !== undefined) return CN_DIGITS[text];
  return null;
}

export function cleanRef(ref) {
  return normalizeText(ref)
    .replace(/^@+/, '')
    .replace(/^[「『“"'《【[]+|[」』”"'》】\]]+$/g, '')
    .replace(/^(?:节点|任务|步骤|块)\s*/u, '')
    .replace(/(?:节点|任务|步骤|块)$/u, '')
    .replace(/[的\s]+$/u, '')
    .trim();
}

export function clampInt(value, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function classifyEditIntent(instruction, draft) {
  const raw = normalizeText(instruction);
  if (!raw) return { isEdit: false, kind: 'message', forced: false };
  if (/^\/(?:改图|flow|edit)(?:\s|$)/i.test(raw)) {
    const rest = raw.replace(/^\/(?:改图|flow|edit)(?:\s+|$)/i, '').trim();
    return { isEdit: true, kind: 'edit', forced: true, text: rest };
  }
  const replan = REPLAN_RE.exec(raw);
  if (replan) {
    const text = raw
      .slice(replan[0].length)
      .replace(/^[\s:：,，]+/u, '')
      .replace(/^一下\s*/u, '')
      .trim();
    return { isEdit: true, kind: 'replan', forced: false, text };
  }
  if (INJECTION_RE.test(raw)) return { isEdit: true, kind: 'edit', forced: false, text: raw };
  const hasNodes = Array.isArray(draft?.graph?.tasks) && draft.graph.tasks.length > 0;
  if (!hasNodes && !/^\/(?:改图|flow|edit)/.test(raw)) {
    // 空草稿仍允许显式添加类指令（"加一个任务"），其余可交给 unsupported。
    if (!/(加|添加|新增|创建|新建|add|create)/i.test(raw)) {
      return { isEdit: false, kind: 'message', forced: false, text: raw };
    }
  }
  if (!EDIT_HINT_RE.test(raw)) return { isEdit: false, kind: 'message', forced: false, text: raw };
  return { isEdit: true, kind: 'edit', forced: false, text: raw };
}

export function nodeCandidates(tasks, limit = 8) {
  return tasks.slice(0, limit).map((node) => ({
    nodeId: node.id,
    title: node.title || node.id,
    kind: node.kind || 'agent',
    score: 1,
  }));
}

export function scoreNodeMatch(node, ref) {
  const r = ref.toLowerCase();
  const id = String(node.id || '').toLowerCase();
  const title = String(node.title || '').toLowerCase();
  if (id === r || title === r) return 100;
  if (title.startsWith(r) || id.startsWith(r)) return 85;
  if (title.includes(r) || id.includes(r)) return 75;
  const desc = String(node.description || '').toLowerCase();
  if (r.length >= 2 && desc.includes(r)) return 40;
  return 0;
}

export function roleMatches(node, ref) {
  const t = ref;
  if (/^(?:它|这个|此|这个节点|该节点|选中|选中节点|当前节点)$/.test(t)) return 'selected';
  if (/^(?:复核者?|reviewer)$/.test(t)) {
    return node.reviewer || ['review', 'verify'].includes(node.kind);
  }
  if (/^(?:总结|汇总|主持人?|synthesizer|aggregate)$/.test(t)) {
    return (
      node.kind === 'aggregate' ||
      /汇总|总结|主持/.test(String(node.title || '')) ||
      /synthesizer|汇总|总结/.test(String(node.description || ''))
    );
  }
  if (/^(?:讨论|圆桌|panel)$/.test(t)) return node.kind === 'panel';
  if (/^(?:并行|并行组|parallel)$/.test(t)) return node.kind === 'parallel';
  if (/^(?:循环|迭代|loop)$/.test(t)) return node.kind === 'loop';
  if (/^(?:条件|判断|condition)$/.test(t)) return node.kind === 'condition';
  if (/^(?:触发器|trigger)$/.test(t)) return node.kind === 'trigger';
  if (/^(?:第一个|首个|第一个任务|first)$/.test(t)) return null; // 由调用方按顺序处理
  return false;
}

export function resolveNodeRef(draft, rawRef, { selectedNodeId = '', allowFallback = true } = {}) {
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const ref = cleanRef(rawRef);
  const selected = selectedNodeId ? tasks.find((t) => t.id === selectedNodeId) : null;
  if (!ref || /^(?:它|这个|此|这个节点|该节点|选中|选中节点|当前节点|此处)$/.test(ref)) {
    if (selected) return { ok: true, node: selected };
    if (!allowFallback) return { ok: false, candidates: nodeCandidates(tasks) };
    return { ok: false, candidates: nodeCandidates(tasks) };
  }
  if (/^#\d+$/.test(ref)) {
    const idx = Number(ref.slice(1)) - 1;
    if (idx >= 0 && idx < tasks.length) return { ok: true, node: tasks[idx] };
    return { ok: false, candidates: nodeCandidates(tasks) };
  }
  if (/^(?:第一个|首个|第一个任务|first)$/.test(ref) && tasks.length) {
    const first = tasks[0];
    return { ok: true, node: first };
  }
  if (/^(?:最后一个|最后|最后任务|last)$/.test(ref) && tasks.length) {
    const agent = [...tasks].reverse().find((t) => t.kind === 'agent') || tasks[tasks.length - 1];
    return { ok: true, node: agent };
  }
  const roleHits = tasks.filter((node) => roleMatches(node, ref) === true);
  if (roleHits.length) {
    if (roleHits.length === 1) return { ok: true, node: roleHits[0] };
    if (selected && roleHits.some((n) => n.id === selected.id)) return { ok: true, node: selected };
    return {
      ok: false,
      candidates: roleHits.slice(0, 8).map((node) => ({
        nodeId: node.id,
        title: node.title || node.id,
        kind: node.kind,
        score: 70,
      })),
    };
  }
  const scored = tasks
    .map((node) => ({ node, score: scoreNodeMatch(node, ref) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) {
    return { ok: false, candidates: nodeCandidates(tasks), unknownTarget: true };
  }
  const top = scored[0].score;
  const hits = scored.filter((item) => item.score === top);
  if (hits.length === 1) return { ok: true, node: hits[0].node };
  if (selected && hits.some((h) => h.node.id === selected.id)) return { ok: true, node: selected };
  return {
    ok: false,
    candidates: scored.slice(0, 8).map((item) => ({
      nodeId: item.node.id,
      title: item.node.title || item.node.id,
      kind: item.node.kind,
      score: item.score,
    })),
  };
}

export function harnessCatalog(roster = [], harnessIds = []) {
  const map = new Map();
  for (const item of Array.isArray(roster) ? roster : []) {
    if (!item || !item.id) continue;
    if (item.detected === false || item.enabled === false) continue;
    map.set(String(item.id).toLowerCase(), { id: item.id, name: item.name || item.id });
    if (item.name) map.set(String(item.name).toLowerCase(), { id: item.id, name: item.name });
  }
  for (const id of Array.isArray(harnessIds) ? harnessIds : []) {
    if (typeof id !== 'string' || !id) continue;
    if (!map.has(id.toLowerCase())) map.set(id.toLowerCase(), { id, name: id });
  }
  return [...new Map([...map.values()].map((v) => [v.id, v])).values()];
}

export function resolveHarnessRef(rawRef, roster, harnessIds) {
  const catalog = harnessCatalog(roster, harnessIds);
  const ref = cleanRef(rawRef)
    .replace(/^(?:用|使用|换成|改为|改成|为|是)\s*/u, '')
    .trim();
  if (!ref) return { ok: false, candidates: catalog.slice(0, 8) };
  const lower = ref.toLowerCase();
  const exact = catalog.find((h) => h.id.toLowerCase() === lower || h.name.toLowerCase() === lower);
  if (exact) return { ok: true, harnessId: exact.id };
  const partial = catalog.filter(
    (h) => lower.includes(h.id.toLowerCase()) || lower.includes(h.name.toLowerCase()),
  );
  if (partial.length === 1) return { ok: true, harnessId: partial[0].id };
  return { ok: false, candidates: catalog.slice(0, 8) };
}

export function harnessTokensInText(text, roster, harnessIds) {
  const catalog = harnessCatalog(roster, harnessIds).sort((a, b) => b.name.length - a.name.length);
  const lower = text.toLowerCase();
  const found = [];
  const usedRanges = [];
  for (const item of catalog) {
    const aliases = [...new Set([item.id, item.name].filter(Boolean))].sort((a, b) => b.length - a.length);
    for (const alias of aliases) {
      const needle = alias.toLowerCase();
      if (!needle) continue;
      let from = 0;
      for (;;) {
        const idx = lower.indexOf(needle, from);
        if (idx === -1) break;
        from = idx + needle.length;
        // 仅接受 ASCII 边界或非字母数字边界，避免把 abc 匹配进 xabcd。
        const before = idx > 0 ? lower[idx - 1] : '';
        const after = idx + needle.length < lower.length ? lower[idx + needle.length] : '';
        const wordy = /[a-z0-9_]/i;
        if (wordy.test(alias[0]) && wordy.test(before)) continue;
        if (wordy.test(alias[alias.length - 1]) && wordy.test(after)) continue;
        const overlap = usedRanges.some(([s, e]) => idx < e && idx + needle.length > s);
        if (overlap) continue;
        usedRanges.push([idx, idx + needle.length]);
        found.push({ index: idx, harnessId: item.id, matched: alias });
      }
    }
  }
  return found.sort((a, b) => a.index - b.index).map((x) => x.harnessId);
}

export function uniqueList(list) {
  const out = [];
  for (const item of list) if (item && !out.includes(item)) out.push(item);
  return out;
}

export function ok(ops, summary, matchedRule, warnings = []) {
  return { ok: true, kind: 'patch', ops, summary, matchedRule, warnings };
}

export function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

export function ambiguous(message, candidates, extra = {}) {
  return fail('patch_ambiguous', message, { candidates: candidates.slice(0, 8), ...extra });
}

export function lastAgentOf(draft, selectedNodeId) {
  const tasks = draft?.graph?.tasks || [];
  if (selectedNodeId) {
    const selected = tasks.find((t) => t.id === selectedNodeId);
    if (selected && selected.kind === 'agent') return selected;
  }
  return [...tasks].reverse().find((t) => t.kind === 'agent') || null;
}

export function findCompositeNode(draft, kinds, { selectedNodeId = '', prefer = '' } = {}) {
  const tasks = draft?.graph?.tasks || [];
  const selected = selectedNodeId ? tasks.find((t) => t.id === selectedNodeId) : null;
  if (selected && kinds.includes(selected.kind)) return { ok: true, node: selected };
  const hits = tasks.filter((t) => kinds.includes(t.kind));
  if (prefer) {
    const preferred = hits.filter((t) => t.kind === prefer);
    if (preferred.length === 1) return { ok: true, node: preferred[0] };
    if (preferred.length > 1) {
      return {
        ok: false,
        candidates: preferred.slice(0, 8).map((n) => ({
          nodeId: n.id,
          title: n.title || n.id,
          kind: n.kind,
          score: 60,
        })),
      };
    }
  }
  if (hits.length === 1) return { ok: true, node: hits[0] };
  if (!hits.length) return { ok: true, node: null };
  return {
    ok: false,
    candidates: hits.slice(0, 8).map((n) => ({
      nodeId: n.id,
      title: n.title || n.id,
      kind: n.kind,
      score: 60,
    })),
  };
}

export function nextId(tasks, prefix) {
  const used = new Set(tasks.map((t) => t.id));
  for (let i = 1; i < 999; i += 1) {
    const id = `${prefix}${i}`;
    if (!used.has(id)) return id;
  }
  return `${prefix}999`;
}

export function parseRounds(text) {
  const m = /([0-9]+|[一二两三四五六七八九十]+)\s*轮/.exec(text);
  if (!m) return null;
  return parseNumberToken(m[1]);
}

export function parseTimeoutSec(text) {
  const m = /([0-9]+|[一二两三四五六七八九十]+)\s*(秒|分钟|分|s|sec|min|minute)/i.exec(text);
  if (!m) return null;
  const n = parseNumberToken(m[1]);
  if (n === null) return null;
  const unit = m[2].toLowerCase();
  const sec = unit.startsWith('分') || unit.startsWith('min') ? n * 60 : n;
  return clampInt(sec, 10, 3600);
}

export function buildParticipantsFromText(
  text,
  draft,
  roster,
  harnessIds,
  { min = 2, max = 8, roles = true } = {},
) {
  const found = uniqueList(harnessTokensInText(text, roster, harnessIds)).slice(0, max);
  if (found.length >= min) {
    return found.map((harnessId, i) => ({
      harnessId,
      ...(roles
        ? { role: i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant', name: '', promptOverride: '' }
        : { title: '', prompt: '' }),
    }));
  }
  const fallback = uniqueList([
    ...(harnessIds || []),
    ...harnessCatalog(roster, harnessIds).map((h) => h.id),
  ]);
  const chosen = [...found];
  for (const id of fallback) {
    if (chosen.length >= min) break;
    if (!chosen.includes(id)) chosen.push(id);
  }
  while (chosen.length < min) chosen.push('');
  return chosen.slice(0, max).map((harnessId, i) => ({
    harnessId,
    ...(roles
      ? { role: i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant', name: '', promptOverride: '' }
      : { title: '', prompt: '' }),
  }));
}

export function resolveNodeList(draft, text, { selectedNodeId = '' } = {}) {
  const base = normalizeText(text)
    .replace(/^[「『“"'《【[]+|[」』”"'》】\]]+$/g, '')
    .trim();
  if (
    /^(?:它|这个|此|选中|选中节点|选中的节点|选中的步骤|选中的任务|当前节点|此处|这?两步|这些节点|这些步骤)$/.test(
      base,
    )
  ) {
    if (/这?两步|这些/.test(base)) {
      const nonTrigger = (draft.graph?.tasks || []).filter((t) => t.kind !== 'trigger');
      if (nonTrigger.length === 2) return { ok: true, nodes: nonTrigger };
    }
    const r = resolveNodeRef(draft, base, { selectedNodeId });
    return r.ok ? { ok: true, nodes: [r.node] } : r;
  }
  const cleaned = cleanRef(base)
    .replace(/^(?:把|将|将选中的?|选中(?:的)?|这|那)+/u, '')
    .replace(/(?:这?两步|两步|这些节点|这些步骤|它们)$/u, '')
    .trim();
  if (!cleaned) {
    const r = resolveNodeRef(draft, '', { selectedNodeId });
    return r.ok ? { ok: true, nodes: [r.node] } : r;
  }
  const parts = cleaned
    .split(/\s*(?:和|与|、|,|，)\s*/u)
    .map((x) => x.trim())
    .filter(Boolean);
  const nodes = [];
  const candidates = [];
  for (const part of parts) {
    const r = resolveNodeRef(draft, part, { selectedNodeId, allowFallback: false });
    if (!r.ok) {
      if (parts.length === 1) return r;
      candidates.push(...(r.candidates || []));
    } else if (!nodes.some((n) => n.id === r.node.id)) nodes.push(r.node);
  }
  if (!nodes.length) return { ok: false, candidates: candidates.slice(0, 8) };
  return { ok: true, nodes };
}
