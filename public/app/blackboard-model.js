/**
 * Phase F3 纯模型：typed 黑板/交接条目归一、过滤、冲突与 finding 摘要。
 * 纯文本输出；不读 DOM、不发请求；不暴露敏感绝对路径。
 */
import { t } from '../i18n.js';

export const HANDOFF_KINDS = Object.freeze([
  'claim',
  'decision',
  'evidence',
  'todo',
  'open_question',
  'review_finding',
]);

export const KIND_LABEL = {
  claim: '主张',
  decision: '决策',
  evidence: '证据',
  todo: '待办',
  open_question: '未决问题',
  review_finding: '复核发现',
};

const LEGACY_KIND = {
  fact: 'claim',
  conclusion: 'decision',
  question: 'open_question',
  failure: 'evidence',
  suggestion: 'todo',
};

export const STATUS_LABEL = {
  open: '待处理',
  pending: '待验证',
  supported: '已支持',
  refuted: '被反驳',
  resolved: '已解决',
  superseded: '已取代',
  blocked: '受阻',
  closed: '已关闭',
  acknowledged: '已确认',
};

export const CONFLICT_LABEL = {
  open: '冲突未决',
  resolved: '冲突已解决',
};

export const BLACKBOARD_LONG_TEXT = 180;

export function canonicalKind(entry) {
  const raw = String(entry?.kind || entry?.type || '')
    .trim()
    .toLowerCase();
  if (HANDOFF_KINDS.includes(raw)) return raw;
  if (LEGACY_KIND[raw]) return LEGACY_KIND[raw];
  return 'claim';
}

const ABS_REF_MASK_RE =
  /(?:^|(?<![A-Za-z0-9]))(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root|etc|opt|tmp|srv|var|usr|private|mnt|Volumes|Library|data|media)\/)[^\s"'<>|]*/g;

/** 证据引用脱敏：绝对路径只保留末段名，避免暴露本机绝对路径。 */
export function sanitizeRef(ref) {
  const text = String(ref ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  if (!text) return '';
  const masked = text.replace(ABS_REF_MASK_RE, (match) => {
    const parts = match.split(/[\\/]/).filter(Boolean);
    const last = parts[parts.length - 1] || '';
    return last ? `…/${last.slice(0, 80)}` : '…';
  });
  return masked.slice(0, 160);
}

function sanitizeText(value, max = 600) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

// eslint-disable-next-line complexity -- 条目字段归一/脱敏/冲突状态线性分支。
export function normalizeBlackboardEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id || '').slice(0, 60);
  if (!id) return null;
  const kind = canonicalKind(entry);
  const content = sanitizeText(entry.content ?? entry.summary ?? entry.text ?? '', 2000);
  if (!content) return null;
  const evidence = (Array.isArray(entry.evidence) ? entry.evidence : [])
    .slice(0, 6)
    .map((item) => ({
      kind: sanitizeText(item?.kind || '', 20),
      ref: sanitizeRef(item?.ref || ''),
      note: sanitizeText(item?.note || '', 120),
    }))
    .filter((item) => item.ref || item.note);
  const conflictsWith = (Array.isArray(entry.conflictsWith) ? entry.conflictsWith : [])
    .filter((value) => typeof value === 'string' && value)
    .slice(0, 8);
  const status = String(entry.status || 'open').toLowerCase();
  const conflictState = conflictsWith.length
    ? entry.conflictState === 'resolved' || entry.conflictState === 'open'
      ? entry.conflictState
      : 'open'
    : entry.conflictState === 'resolved'
      ? 'resolved'
      : 'none';
  return {
    id,
    kind,
    kindLabel: t(KIND_LABEL[kind]),
    content,
    long: content.length > BLACKBOARD_LONG_TEXT,
    status,
    statusLabel: t(STATUS_LABEL[status] || status || '待处理'),
    conflictState,
    conflictLabel:
      conflictState === 'open' || conflictState === 'resolved' ? t(CONFLICT_LABEL[conflictState]) : '',
    conflictsWith,
    evidence,
    sourceHarness: sanitizeText(entry.authorHarnessId || entry.sourceHarness || '', 40),
    sourceTask: sanitizeText(entry.sourceTask || entry.taskId || '', 40),
    authorRole: sanitizeText(entry.authorRole || '', 40),
    round: Number.isInteger(Number(entry.round)) && Number(entry.round) >= 0 ? Number(entry.round) : null,
    stepId: sanitizeText(entry.stepId || '', 40),
    createdAt: sanitizeText(entry.createdAt || entry.updatedAt || '', 40),
    resolution: entry.resolution?.note ? sanitizeText(entry.resolution.note, 160) : '',
  };
}

export function normalizeBlackboard(knowledge) {
  const raw = Array.isArray(knowledge)
    ? knowledge
    : Array.isArray(knowledge?.entries)
      ? knowledge.entries
      : [];
  const entries = raw.map(normalizeBlackboardEntry).filter(Boolean);
  const problems = (Array.isArray(knowledge?.problems) ? knowledge.problems : [])
    .map((item) => sanitizeRef(String(item || '')).slice(0, 180))
    .filter(Boolean);
  return { entries, problems };
}

export function filterBlackboardEntries(entries, { kind = '', status = '', conflict = '', query = '' } = {}) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (kind && entry.kind !== kind) return false;
    if (status && entry.status !== status) return false;
    if (conflict && entry.conflictState !== conflict) return false;
    if (!q) return true;
    const hay = [
      entry.content,
      entry.kind,
      entry.kindLabel,
      entry.sourceHarness,
      entry.sourceTask,
      entry.authorRole,
      entry.statusLabel,
      ...entry.evidence.map((item) => `${item.kind} ${item.ref} ${item.note}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function blackboardKindsPresent(entries) {
  const present = new Set((Array.isArray(entries) ? entries : []).map((entry) => entry.kind));
  return HANDOFF_KINDS.filter((kind) => present.has(kind));
}

/** 冲突对：按 id 去重；同一对冲突只展示一次，标记 open/resolved。 */
export function buildConflicts(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map(list.map((entry) => [entry.id, entry]));
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    for (const otherId of entry.conflictsWith) {
      const key = [entry.id, otherId].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const other = byId.get(otherId) || null;
      const open = entry.conflictState === 'open' || other?.conflictState === 'open';
      const state = open ? 'open' : 'resolved';
      out.push({
        key,
        state,
        stateLabel: t(CONFLICT_LABEL[state]),
        left: { id: entry.id, kindLabel: entry.kindLabel, text: entry.content.slice(0, 80) },
        right: other
          ? { id: other.id, kindLabel: other.kindLabel, text: other.content.slice(0, 80) }
          : { id: otherId, kindLabel: t('条目'), text: t('（未在当前记录中找到）') },
      });
    }
  }
  return out;
}

/**
 * 容量/超限提示：KnowledgeSpace 上限 200 条/600 字，problems 来自后端可见提示。
 * 返回 { items, count, truncated }；最多展示 3 条，避免铺满。
 */
export function blackboardProblems(knowledge, normalized = null) {
  const entries = normalized?.entries || normalizeBlackboard(knowledge).entries;
  const problems = normalized?.problems || normalizeBlackboard(knowledge).problems;
  const items = [];
  if (entries.length >= 200) items.push(t('黑板已达 200 条上限，较新的条目可能未写入。'));
  if (entries.some((entry) => entry.content.length >= 599)) {
    items.push(t('有条目超过 600 字上限，内容已被截断。'));
  }
  for (const problem of problems) {
    if (items.length >= 3) break;
    if (!items.includes(problem)) items.push(problem);
  }
  return { items: items.slice(0, 3), count: problems.length, truncated: problems.length > 3 };
}

/** 从运行输出中提取最后一个结构化共识 JSON（主持人的机器可读尾块，解析失败返回 null）。 */
// eslint-disable-next-line complexity -- 从输出尾部提取结构化 JSON，容错分支集中一处。
export function extractPanelStructured(outputs) {
  const texts = Array.isArray(outputs)
    ? outputs
    : outputs && typeof outputs === 'object'
      ? Object.values(outputs)
      : [];
  let found = null;
  for (const raw of texts) {
    const text = String(raw || '');
    if (!text) continue;
    const starts = [];
    for (let i = 0; i < text.length; i += 1) if (text[i] === '{') starts.push(i);
    for (const start of starts.reverse()) {
      const end = text.indexOf('}', start);
      if (end < 0) continue;
      for (
        let candidateEnd = text.lastIndexOf('}', text.length);
        candidateEnd > start;
        candidateEnd = text.lastIndexOf('}', candidateEnd - 1)
      ) {
        const slice = text.slice(start, candidateEnd + 1);
        if (!slice.includes('"consensus"') && !slice.includes('"continue"')) continue;
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (
              Array.isArray(parsed.consensus) ||
              Array.isArray(parsed.disagreements) ||
              Array.isArray(parsed.unresolved) ||
              typeof parsed.continue === 'boolean'
            ) {
              found = parsed;
              break;
            }
          }
        } catch {
          /* 尝试更短的片段 */
        }
        if (found) break;
      }
      if (found) break;
    }
    if (found) break;
  }
  if (!found) return null;
  const list = (value) =>
    (Array.isArray(value) ? value : [])
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, 6)
      .map((item) => sanitizeText(item, 120));
  return {
    consensus: list(found.consensus),
    disagreements: list(found.disagreements),
    unresolved: list(found.unresolved),
    continue: typeof found.continue === 'boolean' ? found.continue : null,
  };
}

/** 从任务/步骤 id 提取 panel 最大轮次与早停信息（展开式 panel 任务 id 形如 xxx_r1_p1 / xxx_r1_h）。 */
// eslint-disable-next-line complexity -- 轮次/早停/共识从任务 id 与输出推导，集中一处便于核对。
export function panelRoundInfo(run, outputs) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  let maxRounds = 0;
  let executedRounds = 0;
  for (const task of tasks) {
    const id = String(task?.id || '');
    const m = /_r(\d+)(?:_p\d+|_h|_final)?$/.exec(id) || /_r(\d+)(?:_p\d+|_h|_final)?(?:_|$)/.exec(id);
    if (!m) continue;
    const round = Number(m[1]);
    if (!Number.isInteger(round) || round < 1) continue;
    if (/_r\d+_/.test(id) || /_r\d+$/.test(id)) maxRounds = Math.max(maxRounds, round);
    if (task?.status && task.status !== 'PENDING' && task.status !== 'SKIPPED' && task.status !== 'QUEUED') {
      executedRounds = Math.max(executedRounds, round);
    }
  }
  // 设计图里的 panel maxRounds 作为期望轮次
  const draftDesign = Array.isArray(run?.design?.tasks) ? run.design.tasks : [];
  const panelDesign = draftDesign.find((node) => node?.kind === 'panel');
  const plannedRounds = Number(panelDesign?.params?.maxRounds) || 0;
  const structured = extractPanelStructured(outputs);
  const skippedAfter = tasks.some((task) => task?.status === 'SKIPPED');
  const earlyStopped =
    Boolean(structured && structured.continue === false) ||
    (plannedRounds > 0 && executedRounds > 0 && executedRounds < plannedRounds && skippedAfter);
  return {
    isPanel: Boolean(panelDesign) || maxRounds > 0 || Boolean(structured),
    rounds: executedRounds || maxRounds,
    maxRounds: plannedRounds || maxRounds,
    earlyStopped,
    earlyReason: earlyStopped
      ? structured?.continue === false
        ? t('主持人输出 CONTINUE: false，满足早停条件')
        : t('后续轮次已跳过')
      : '',
    consensus: structured?.consensus || [],
    disagreements: structured?.disagreements || [],
    unresolved: structured?.unresolved || [],
    continue: structured?.continue ?? null,
  };
}

/**
 * 线程/结果层 finding 摘要：克制、折叠，不把黑板全文铺进时间线。
 * 返回空对象（hasAny=false）时不显示面板。
 */
export function buildFindingSummary({ knowledge = null, graphView = null, outputs = null, run = null } = {}) {
  const { entries } = normalizeBlackboard(knowledge);
  const graphFindings = [];
  for (const node of Array.isArray(graphView?.nodes) ? graphView.nodes : []) {
    for (const item of Array.isArray(node?.findings) ? node.findings : []) {
      if (item?.kind !== 'review_finding' || !item.text) continue;
      // 知识来源的复核发现已在 entries 中列出，避免重复计数。
      if (item.source === 'knowledge') continue;
      graphFindings.push({
        id: `${node.id}:${graphFindings.length}`,
        text: sanitizeText(item.text, 140),
        source: node.title || node.id,
        status: item.status || '',
        category: item.category || '',
      });
    }
  }
  const conflicts = buildConflicts(entries);
  const openConflicts = conflicts.filter((item) => item.state === 'open');
  const reviewEntries = entries.filter((entry) => entry.kind === 'review_finding');
  const openQuestions = entries.filter(
    (entry) => entry.kind === 'open_question' && entry.status !== 'superseded',
  );
  const panel = panelRoundInfo(run, outputs);
  const reviewList = [
    ...reviewEntries.map((entry) => ({
      id: entry.id,
      text: entry.content.slice(0, 120),
      source: entry.sourceHarness || entry.sourceTask || '',
      status: entry.status || '',
    })),
    ...graphFindings,
  ].slice(0, 4);
  const counts = { total: entries.length };
  for (const kind of HANDOFF_KINDS) counts[kind] = entries.filter((entry) => entry.kind === kind).length;
  const hasAny =
    entries.length > 0 ||
    graphFindings.length > 0 ||
    panel.isPanel ||
    (Array.isArray(panel.consensus) && panel.consensus.length > 0);
  return {
    hasAny,
    counts,
    total: entries.length,
    reviewFindings: reviewList,
    reviewCount: reviewEntries.length + graphFindings.length,
    openQuestions: openQuestions.slice(0, 3),
    openQuestionCount: openQuestions.length,
    conflicts,
    openConflictCount: openConflicts.length,
    problems: blackboardProblems(knowledge, normalizeBlackboard(knowledge)),
    panel,
    hasBlackboard: entries.length > 0,
  };
}
