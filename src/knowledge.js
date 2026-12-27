/**
 * 结构化知识空间 / 交接黑板 v1（O-209 + C1）。
 *
 * 黑板（board.js）解决「别人在说什么」；这里给出有 ID、有来源、有验证状态、
 * 有证据引用与显式冲突的交接条目。旧五类 fact/conclusion/question/failure/
 * suggestion 保持兼容，新增 claim/decision/evidence/todo/review_finding/
 * open_question 六种 kind：
 * 1. 草稿与确认分开：Agent 提交一律 pending + draft，verified/confirmed/
 *    resolved（人工）只能由编排层或用户修改。
 * 2. 失败也是证据：旧 failure 映射到 evidence(blocked)，保留原 type 字段。
 * 3. 冲突显式化：conflictsWith 双向补齐并标 open，人工 resolve/close/supersede。
 * 4. 摘要角色化：未决冲突置顶，checker 只收证据/产物；预算硬上限。
 *
 * 纯内存，生命周期为一次运行；跨运行持久化由 KnowledgeStore 负责。
 */

import {
  CONFLICT_STATES,
  EVIDENCE_KINDS,
  HANDOFF_BRIEF_BUDGET,
  HANDOFF_KINDS,
  HANDOFF_STATUSES,
  KIND_LABELS,
  MAX_CONTENT,
  MAX_PROBLEMS,
  STAGE,
  VERIFICATION,
  cleanText,
  cleanupRelations,
  mapTypeToKind,
  normalizeHandoffFields,
  normalizeStatus,
  renderHandoffBrief,
  sanitizeContent,
  sanitizeEvidence,
  syncConflicts,
  validateEntryRelations,
} from './knowledge-handoff.js';
import { redact } from './util.js';

export {
  CONFLICT_STATES,
  EVIDENCE_KINDS,
  HANDOFF_BRIEF_BUDGET,
  HANDOFF_KINDS,
  HANDOFF_STATUSES,
  KIND_LABELS,
  STAGE,
  VERIFICATION,
};

/** 旧五类条目类型：保留导出与旧断言，不把新 kind 混进这个枚举。 */
export const ENTRY_TYPES = Object.freeze({
  FACT: 'fact',
  CONCLUSION: 'conclusion',
  QUESTION: 'question',
  FAILURE: 'failure',
  SUGGESTION: 'suggestion',
});

const MAX_ENTRIES = 200;
const MAX_REFS = 12;
const REVIEW_ACTIONS = new Set([
  'verify',
  'dispute',
  'confirm',
  'draft',
  'edit',
  'resolve',
  'close',
  'supersede',
]);

const CITATION = /@(knowledge-\d{1,4})\b/g;
const SUBMISSION = /```knowledge\s*\n([\s\S]*?)(?:```|$)/g;

/**
 * 内存与落盘同一套脱敏口径：知识条目/备注/problems 在进入内存时就隐藏凭据，
 * 避免运行中 GET/POST 响应、交接摘要与重启后的检索结果不一致。
 */
function memoryScrub(value, max, options) {
  const cleaned = cleanText(value, max, options);
  return redact(cleaned).slice(0, max).trim();
}

/**
 * 一个运行内的知识空间。不是单例：每次运行一个实例，跑完即弃。
 */
export class KnowledgeSpace {
  constructor({ now = Date.now } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    /** @type {Map<string, object>} 保持插入顺序，渲染时天然按时间排。 */
    this.entries = new Map();
    this.seq = 0;
    /** 最近一次收集中无法解析/被拒绝的提交行（有界）。 */
    this.problems = [];
  }

  get size() {
    return this.entries.size;
  }

  /**
   * 从持久化快照恢复：旧记录缺新字段补默认、保留旧 type、清洗越界/成环引用。
   * 无效条目直接忽略。
   */
  load(snapshot = {}) {
    const list = Array.isArray(snapshot)
      ? snapshot
      : Array.isArray(snapshot?.entries)
        ? snapshot.entries
        : [];
    this.entries.clear();
    this.seq = 0;
    this.problems = Array.isArray(snapshot?.problems)
      ? snapshot.problems
          .filter((item) => typeof item === 'string')
          .slice(-MAX_PROBLEMS)
          .map((item) => memoryScrub(item, 200, { multiline: true }))
          .filter(Boolean)
      : [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const id = typeof raw.id === 'string' && /^knowledge-\d{1,4}$/.test(raw.id) ? raw.id : '';
      if (!id || this.entries.size >= MAX_ENTRIES) continue;
      const fields = normalizeHandoffFields({ ...raw, id }, { scrub: memoryScrub });
      if (!fields.content) continue;
      const at = fields.createdAt || this.#stamp();
      const entry = {
        id,
        ...fields,
        createdAt: at,
        updatedAt: fields.updatedAt || at,
        references: fields.references.slice(-MAX_REFS),
      };
      this.entries.set(entry.id, entry);
      const n = Number(id.slice(id.lastIndexOf('-') + 1));
      if (Number.isFinite(n) && n > this.seq) this.seq = Math.floor(n);
    }
    cleanupRelations(this.entries);
    return this;
  }

  #stamp() {
    return new Date(this.now()).toISOString();
  }

  #nextId() {
    this.seq += 1;
    return `knowledge-${String(this.seq).padStart(3, '0')}`;
  }

  #create(args = {}, { fromAgent = false } = {}) {
    const content = memoryScrub(args.content, MAX_CONTENT, { multiline: true });
    if (!content) return { entry: null, reason: '条目内容为空或空间已满' };
    if (this.entries.size >= MAX_ENTRIES) return { entry: null, reason: '条目内容为空或空间已满' };
    const fields = normalizeHandoffFields({ ...args, content }, { fromAgent, scrub: memoryScrub });
    const relation = validateEntryRelations(fields, this.entries, '');
    if (!relation.ok) return { entry: null, reason: relation.error };
    if (fromAgent) {
      for (const target of fields.conflictsWith) {
        const other = this.entries.get(target);
        if (other && (other.conflictState === 'resolved' || other.status === 'superseded')) {
          return {
            entry: null,
            reason: `不能对已裁决或已作废条目声明冲突：${target}`,
          };
        }
      }
    }
    const id = this.#nextId();
    const at = this.#stamp();
    const entry = {
      id,
      ...fields,
      createdAt: at,
      updatedAt: at,
      references: [],
    };
    this.entries.set(entry.id, entry);
    syncConflicts(this.entries);
    return { entry, reason: '' };
  }

  /**
   * 新增一条。
   *
   * Agent 提交内容不允许直接设成 verified：一条自己说「我已验证」的记录等于
   * 没有验证，所以 collect() 走 fromAgent 强制 pending + draft。
   */
  add(args = {}) {
    return this.#create(args, { fromAgent: false }).entry;
  }

  get(id) {
    return this.entries.get(String(id || '')) || null;
  }

  /** 改内容/状态/类型/证据/关联。`updatedAt` 必须跟着动。 */
  update(id, patch = {}) {
    const entry = this.get(id);
    if (!entry || entry.status === 'superseded') return null;
    if (patch.content !== undefined && !memoryScrub(patch.content, MAX_CONTENT, { multiline: true })) {
      return null;
    }
    const merged = { ...entry, ...patch };
    if (patch.kind !== undefined && patch.type === undefined) merged.type = patch.kind;
    if (patch.type !== undefined && patch.kind === undefined) merged.kind = mapTypeToKind(patch.type);
    const fields = normalizeHandoffFields(merged, { scrub: memoryScrub });
    if (!fields.content) return null;
    const relationPatch =
      patch.relatesTo !== undefined || patch.supersedes !== undefined || patch.conflictsWith !== undefined;
    if (relationPatch) {
      const relation = validateEntryRelations(fields, this.entries, entry.id);
      if (!relation.ok) return null;
    }
    Object.assign(entry, fields);
    if (patch.status === undefined && patch.kind === undefined && patch.type === undefined) {
      entry.status = normalizeStatus(entry.status, entry.kind, { fallback: entry.status });
    }
    entry.id = id;
    entry.references = entry.references.slice(-MAX_REFS);
    entry.updatedAt = this.#stamp();
    if (relationPatch || fields.conflictsWith.length) syncConflicts(this.entries);
    return entry;
  }

  /**
   * 标记验证结果。确认（confirmed）与 verified 联动：disputed 不能同时已确认。
   */
  verify(id, { verdict = VERIFICATION.VERIFIED, by = '' } = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    if (entry.status === 'superseded') return null;
    if (![VERIFICATION.VERIFIED, VERIFICATION.DISPUTED].includes(verdict)) return null;
    entry.verification = verdict;
    entry.stage = verdict === VERIFICATION.VERIFIED ? STAGE.CONFIRMED : STAGE.DRAFT;
    entry.verifiedBy =
      String(by || '')
        .trim()
        .slice(0, 40) ||
      entry.verifiedBy ||
      '';
    entry.updatedAt = this.#stamp();
    return entry;
  }

  /** 记一次引用：同一个人反复引用同一条只记一次。 */
  cite(id, { by = '' } = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    const who =
      String(by || '')
        .trim()
        .slice(0, 40) || 'unknown';
    if (entry.references.some((ref) => ref.by === who)) return entry;
    entry.references.push({ by: who, at: this.#stamp() });
    if (entry.references.length > MAX_REFS) {
      entry.references.splice(0, entry.references.length - MAX_REFS);
    }
    return entry;
  }

  list({ type = '', kind = '', status = '', conflict = '', stage = '', verification = '', task = '' } = {}) {
    const out = [];
    for (const entry of this.entries.values()) {
      if (type && entry.type !== type) continue;
      if (kind && entry.kind !== kind) continue;
      if (status && entry.status !== status) continue;
      if (conflict && entry.conflictState !== conflict) continue;
      if (stage && entry.stage !== stage) continue;
      if (verification && entry.verification !== verification) continue;
      if (task && entry.sourceTask !== task && entry.taskId !== task) continue;
      out.push(entry);
    }
    return out;
  }

  /** 给 Agent 看的角色化交接摘要（预算有界，旧摘要行为尽量兼容）。 */
  brief(options = {}) {
    return renderHandoffBrief(this.entries.values(), options);
  }

  /**
   * 人工裁决（reviewKnowledge 的后端状态机）。
   * 返回 `{ ok, entry }` 或 `{ ok:false, code, error }`；不抛异常，方便 HTTP
   * 路由与单测共用同一套状态校验。
   */
  // eslint-disable-next-line complexity -- 人工裁决动作白名单与终态校验集中在一个状态机。
  applyReview(id, { action = '', content = '', note = '', by = 'user' } = {}) {
    const entry = this.get(id);
    if (!entry) return { ok: false, code: 'knowledge_entry_missing', error: '找不到这条知识' };
    if (!REVIEW_ACTIONS.has(action)) {
      return {
        ok: false,
        code: 'knowledge_action_invalid',
        error: 'action 只能是 verify / dispute / confirm / draft / edit / resolve / close / supersede',
      };
    }
    if (entry.status === 'superseded') {
      return { ok: false, code: 'knowledge_terminal', error: '这条已作废，不能再修改' };
    }
    const who = memoryScrub(by || '', 40) || 'user';
    const at = this.#stamp();
    const cleanNote = memoryScrub(note, 200, { multiline: true });
    const finish = () => {
      entry.updatedAt = at;
      return { ok: true, entry };
    };
    if (action === 'verify') {
      entry.verification = VERIFICATION.VERIFIED;
      entry.stage = STAGE.CONFIRMED;
      entry.verifiedBy = who;
      return finish();
    }
    if (action === 'dispute') {
      entry.verification = VERIFICATION.DISPUTED;
      entry.stage = STAGE.DRAFT;
      entry.verifiedBy = who;
      return finish();
    }
    if (action === 'confirm') {
      if (entry.verification === VERIFICATION.DISPUTED) {
        return {
          ok: false,
          code: 'knowledge_disputed',
          error: '这条还有争议，先确认或撤销争议再标为已确认',
        };
      }
      entry.stage = STAGE.CONFIRMED;
      return finish();
    }
    if (action === 'draft') {
      entry.stage = STAGE.DRAFT;
      return finish();
    }
    if (action === 'edit') {
      const next = memoryScrub(content, MAX_CONTENT, { multiline: true });
      if (!next) return { ok: false, code: 'knowledge_content_invalid', error: '内容不能为空' };
      entry.content = next;
      return finish();
    }
    if (action === 'resolve' || action === 'close') {
      if (entry.status === 'resolved' && entry.conflictState !== 'open') {
        return { ok: false, code: 'knowledge_already_resolved', error: '这条已经解决或关闭' };
      }
      if (entry.conflictState === 'open') {
        this.#closeConflicts(entry, { by: who, at, note: cleanNote });
      }
      entry.status = 'resolved';
      if (action === 'resolve') entry.stage = STAGE.CONFIRMED;
      return finish();
    }
    // action === 'supersede'
    if (entry.conflictState === 'open') {
      this.#closeConflicts(entry, { by: who, at, note: cleanNote || '已由新条目替代' });
    }
    entry.status = 'superseded';
    return finish();
  }

  /** 关闭一条上的全部显式冲突：两端都标 resolved 并写同一份人工裁决。 */
  #closeConflicts(entry, { by, at, note }) {
    const resolution = { by, at, note };
    entry.conflictState = 'resolved';
    entry.resolution = resolution;
    for (const otherId of entry.conflictsWith || []) {
      const other = this.entries.get(otherId);
      if (!other || other.id === entry.id) continue;
      other.conflictState = 'resolved';
      other.resolution = { ...resolution };
      other.updatedAt = at;
    }
    entry.updatedAt = at;
  }

  #addProblem(problems, message) {
    const safe = redact(message).slice(0, 300);
    problems.push(safe);
    this.problems.push(safe);
    if (this.problems.length > MAX_PROBLEMS) {
      this.problems.splice(0, this.problems.length - MAX_PROBLEMS);
    }
  }

  /**
   * 从一段 Agent 输出里收下它提交的条目。
   *
   * 支持 ```knowledge 围栏里的两种写法：一行一个 JSON（兼容旧 {type,content}
   * 并支持 kind/status/evidence/conflictsWith/supersedes 等可选字段），或每行
   * `类型: 内容`。解析失败/引用非法/内容为空的行进入 problems 与 space.problems，
   * 不静默丢。Agent 提交一律落成 pending + draft，不能自带 verified/confirmed/
   * resolved/resolution。
   */
  // eslint-disable-next-line complexity -- 逐行容错解析兼容 JSON/文本两种写法。
  collect(body, { sourceHarness = '', sourceTask = '', authorRole = '', stepId = '', round = null } = {}) {
    const source = String(body || '');
    const added = [];
    const problems = [];
    SUBMISSION.lastIndex = 0;
    let match = SUBMISSION.exec(source);
    while (match) {
      const block = match[1].trim();
      if (block) {
        for (const line of block.split('\n')) {
          const row = line.trim().replace(/^[-*]\s*/, '');
          if (!row) continue;
          let item = null;
          if (row.startsWith('{')) {
            try {
              const parsed = JSON.parse(row);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) item = parsed;
            } catch {
              item = null;
            }
            if (!item) {
              this.#addProblem(problems, `无法解析的条目：${row.slice(0, 60)}`);
              continue;
            }
          } else {
            const split = /^([a-z_]+)\s*[:：]\s*(.+)$/i.exec(row);
            if (split) item = { type: split[1].toLowerCase(), content: split[2] };
          }
          if (!item) {
            this.#addProblem(problems, `无法解析的条目：${row.slice(0, 60)}`);
            continue;
          }
          const payload = {
            ...item,
            sourceHarness,
            sourceTask,
            authorHarnessId: sourceHarness,
            taskId: sourceTask || item.taskId,
            authorRole: authorRole || item.authorRole,
            stepId: stepId || item.stepId,
            round: round ?? item.round,
          };
          const { entry, reason } = this.#create(payload, { fromAgent: true });
          if (entry) added.push(entry);
          else this.#addProblem(problems, `${reason || '条目无效'}：${row.slice(0, 60)}`);
        }
      }
      if (!match[0].endsWith('```')) {
        this.#addProblem(problems, 'knowledge 提交块缺少闭合围栏，已按到结尾解析');
      }
      match = SUBMISSION.exec(source);
    }
    return { added, problems };
  }

  /** 从输出里找出 `@knowledge-xxx` 形式的引用，逐个记账。 */
  collectCitations(body, { by = '' } = {}) {
    const used = [];
    const source = String(body || '');
    CITATION.lastIndex = 0;
    let match = CITATION.exec(source);
    while (match) {
      const entry = this.cite(match[1], { by });
      if (entry) used.push(entry.id);
      match = CITATION.exec(source);
    }
    return [...new Set(used)];
  }

  toJSON() {
    const entries = [...this.entries.values()].map((entry) => ({
      ...entry,
      evidence: entry.evidence.map((item) => ({ ...item })),
      relatesTo: [...entry.relatesTo],
      supersedes: [...entry.supersedes],
      conflictsWith: [...entry.conflictsWith],
      resolution: entry.resolution ? { ...entry.resolution } : null,
      references: entry.references.map((ref) => ({ ...ref })),
    }));
    return {
      entries,
      counts: {
        total: entries.length,
        confirmed: this.list({ stage: STAGE.CONFIRMED }).length,
        disputed: this.list({ verification: VERIFICATION.DISPUTED }).length,
        openConflicts: this.list({ conflict: 'open' }).length,
      },
      problems: [...this.problems],
    };
  }
}

// 供需要直接构造/测试状态机的调用方使用，避免重复实现归一。
export { sanitizeContent, sanitizeEvidence, normalizeHandoffFields, mapTypeToKind };
