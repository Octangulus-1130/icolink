/**
 * 结构化知识空间（O-209）。
 *
 * 黑板（board.js）解决的是「别人在说什么」：它把输出流落成 markdown，让同一轮
 * 里的 Agent 能读到彼此的原话。但它只是一堆散文——想知道「项目用的是哪个框架」
 * 必须把几份几千字的输出读一遍，还分不清哪句是事实、哪句是猜测、哪句已经被
 * 别人推翻。
 *
 * 这里补上另一半：一条结论、一个事实、一个待验证的问题，都是一条**有 ID、
 * 有来源、有验证状态**的记录。Agent 可以按 ID 引用，也可以提交新条目；下游
 * 只需要读这一小段摘要，不用重读原文。
 *
 * 三条设计取舍：
 *
 * 1. **草稿与确认分开**。Agent 随手写的一句推测不能和「已验证的结论」混在
 *    一起展示，否则下游会把它当事实用。`stage` 只有两档：draft / confirmed。
 * 2. **失败也是知识**。「这条路走不通、因为 X」比一条成功结论更省后来人的时间，
 *    所以失败单独成一类，而不是混进结论里。
 * 3. **引用要能被别人看见**。条目被谁引用过记在 `references` 里：一条从来没人
 *    用的「结论」，很可能根本没人信。
 *
 * 纯内存，不落盘：知识空间的生命周期就是一次运行。跨运行复用属于 v1.3 的
 * 共享工作空间（P-308）。
 */

/** 条目类型。与 O-209 的五种要求一一对应，不多不少。 */
export const ENTRY_TYPES = Object.freeze({
  FACT: 'fact',
  CONCLUSION: 'conclusion',
  QUESTION: 'question',
  FAILURE: 'failure',
  SUGGESTION: 'suggestion',
});

const TYPE_SET = new Set(Object.values(ENTRY_TYPES));

const TYPE_LABELS = Object.freeze({
  fact: '事实',
  conclusion: '结论',
  question: '待验证',
  failure: '失败',
  suggestion: '建议',
});

/** 验证状态。`pending` 不是「没问题」，只是「还没人验过」。 */
export const VERIFICATION = Object.freeze({
  PENDING: 'pending',
  VERIFIED: 'verified',
  DISPUTED: 'disputed',
});

const VERIFY_SET = new Set(Object.values(VERIFICATION));

/** 草稿 / 确认。只有 confirmed 的条目才会被当成可直接依赖的结论。 */
export const STAGE = Object.freeze({
  DRAFT: 'draft',
  CONFIRMED: 'confirmed',
});

const STAGE_SET = new Set(Object.values(STAGE));

const MAX_CONTENT = 600;
const MAX_ENTRIES = 200;
const MAX_REFS = 12;

/** 引用写法：`@knowledge-003`。前后不能紧贴字母数字，避免误配邮箱之类。 */
const CITATION = /@(knowledge-\d{1,4})\b/g;

/** Agent 提交条目的约定：围栏代码块，语言标记 knowledge。 */
const SUBMISSION = /```knowledge\s*\n([\s\S]*?)```/g;

function text(value, max = MAX_CONTENT) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * 一个运行内的知识空间。
 *
 * 不是单例：每次运行一个实例，跑完即弃。这样「上一次任务的结论」不会被
 * 下一次悄悄继承——跨任务复用需要用户明确同意，那是 v1.3 的事。
 */
export class KnowledgeSpace {
  constructor({ now = Date.now } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    /** @type {Map<string, object>} 保持插入顺序，渲染时天然按时间排。 */
    this.entries = new Map();
    this.seq = 0;
  }

  get size() {
    return this.entries.size;
  }

  /**
   * 从持久化快照恢复（P1-1）：进程重启后人工核验或查看历史知识要用。
   * 只接受白名单字段并保持原 ID / 时间戳；无效条目直接忽略。
   */
  load(snapshot = {}) {
    const list = Array.isArray(snapshot)
      ? snapshot
      : Array.isArray(snapshot?.entries)
        ? snapshot.entries
        : [];
    this.entries.clear();
    this.seq = 0;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const id = typeof raw.id === 'string' && /^knowledge-\d{1,4}$/.test(raw.id) ? raw.id : '';
      const body = text(raw.content);
      if (!id || !body || this.entries.size >= MAX_ENTRIES) continue;
      const at = typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 40) : this.#stamp();
      const entry = {
        id,
        type: TYPE_SET.has(raw.type) ? raw.type : ENTRY_TYPES.FACT,
        content: body,
        sourceHarness: text(raw.sourceHarness, 40),
        sourceTask: text(raw.sourceTask, 40),
        verification: VERIFY_SET.has(raw.verification) ? raw.verification : VERIFICATION.PENDING,
        stage: STAGE_SET.has(raw.stage) ? raw.stage : STAGE.DRAFT,
        references: Array.isArray(raw.references)
          ? raw.references
              .filter((ref) => ref && typeof ref === 'object')
              .slice(-MAX_REFS)
              .map((ref) => ({
                by: text(ref.by, 40) || 'unknown',
                at: typeof ref.at === 'string' ? ref.at.slice(0, 40) : '',
              }))
          : [],
        createdAt: at,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 40) : at,
      };
      if (typeof raw.verifiedBy === 'string' && raw.verifiedBy.trim()) {
        entry.verifiedBy = text(raw.verifiedBy, 40);
      }
      this.entries.set(entry.id, entry);
      const n = Number(id.slice(id.lastIndexOf('-') + 1));
      if (Number.isFinite(n) && n > this.seq) this.seq = Math.floor(n);
    }
    return this;
  }

  #stamp() {
    return new Date(this.now()).toISOString();
  }

  #nextId() {
    this.seq += 1;
    return `knowledge-${String(this.seq).padStart(3, '0')}`;
  }

  /**
   * 新增一条。
   *
   * `verification` 与 `stage` 都由调用方给，但**不允许**由 Agent 的提交内容
   * 直接设成 verified：一条自己说「我已验证」的记录，等于没有验证。
   * 所以 Agent 提交一律落成 pending + draft，只有编排层（或人）能改。
   */
  add({
    type = ENTRY_TYPES.FACT,
    content = '',
    sourceHarness = '',
    sourceTask = '',
    verification = VERIFICATION.PENDING,
    stage = STAGE.DRAFT,
  } = {}) {
    const body = text(content);
    if (!body) return null;
    if (this.entries.size >= MAX_ENTRIES) return null;
    const at = this.#stamp();
    const entry = {
      id: this.#nextId(),
      type: TYPE_SET.has(type) ? type : ENTRY_TYPES.FACT,
      content: body,
      sourceHarness: text(sourceHarness, 40),
      sourceTask: text(sourceTask, 40),
      verification: VERIFY_SET.has(verification) ? verification : VERIFICATION.PENDING,
      stage: STAGE_SET.has(stage) ? stage : STAGE.DRAFT,
      references: [],
      createdAt: at,
      updatedAt: at,
    };
    this.entries.set(entry.id, entry);
    return entry;
  }

  get(id) {
    return this.entries.get(String(id || '')) || null;
  }

  /** 改内容或状态。`updatedAt` 必须跟着动，否则「什么时候改的」无从查起。 */
  update(id, patch = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    if (patch.content !== undefined) {
      const body = text(patch.content);
      if (!body) return null;
      entry.content = body;
    }
    if (TYPE_SET.has(patch.type)) entry.type = patch.type;
    if (VERIFY_SET.has(patch.verification)) entry.verification = patch.verification;
    if (STAGE_SET.has(patch.stage)) entry.stage = patch.stage;
    entry.updatedAt = this.#stamp();
    return entry;
  }

  /**
   * 标记验证结果。确认（confirmed）与 verified 联动：标成 disputed 的条目
   * 不能同时是「已确认」，那会自相矛盾。
   */
  verify(id, { verdict = VERIFICATION.VERIFIED, by = '' } = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    if (!VERIFY_SET.has(verdict) || verdict === VERIFICATION.PENDING) return null;
    entry.verification = verdict;
    entry.stage = verdict === VERIFICATION.VERIFIED ? STAGE.CONFIRMED : STAGE.DRAFT;
    entry.verifiedBy = text(by, 40) || entry.verifiedBy || '';
    entry.updatedAt = this.#stamp();
    return entry;
  }

  /**
   * 记一次引用（O-209 第 10 条）。
   *
   * 同一个人反复引用同一条只记一次：界面要回答的是「有没有别人在用」，
   * 重复计数会把一次长输出里的多次提及放大成很多次独立使用。
   */
  cite(id, { by = '' } = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    const who = text(by, 40) || 'unknown';
    if (entry.references.some((ref) => ref.by === who)) return entry;
    entry.references.push({ by: who, at: this.#stamp() });
    if (entry.references.length > MAX_REFS) {
      entry.references.splice(0, entry.references.length - MAX_REFS);
    }
    return entry;
  }

  list({ type = '', stage = '', verification = '', task = '' } = {}) {
    const out = [];
    for (const entry of this.entries.values()) {
      if (type && entry.type !== type) continue;
      if (stage && entry.stage !== stage) continue;
      if (verification && entry.verification !== verification) continue;
      if (task && entry.sourceTask !== task) continue;
      out.push(entry);
    }
    return out;
  }

  /**
   * 给 Agent 看的摘要。
   *
   * 排序是「有争议 → 已确认 → 待验证 → 草稿」，同类按时间倒序：窗口很宝贵，
   * 先给能直接依赖的东西，但有争议的排最前——「这条可能有问题」比「这条可能
   * 对」更该被看到。
   */
  brief({ limit = 24, maxContent = 140 } = {}) {
    const rank = (entry) => {
      if (entry.verification === VERIFICATION.DISPUTED) return 0;
      if (entry.stage === STAGE.CONFIRMED) return 1;
      if (entry.verification === VERIFICATION.VERIFIED) return 1;
      if (entry.verification === VERIFICATION.PENDING) return 2;
      return 3;
    };
    const ordered = [...this.entries.values()]
      .sort((a, b) => rank(a) - rank(b) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
    if (!ordered.length) return '';
    const lines = ordered.map((entry) => {
      const mark =
        entry.verification === VERIFICATION.VERIFIED
          ? '已确认'
          : entry.verification === VERIFICATION.DISPUTED
            ? '有争议'
            : '待验证';
      const stage = entry.stage === STAGE.CONFIRMED ? '' : '（草稿）';
      const body =
        entry.content.length > maxContent ? `${entry.content.slice(0, maxContent)}…` : entry.content;
      const from = entry.sourceHarness ? ` · 来自 ${entry.sourceHarness}` : '';
      return `- ${entry.id} [${TYPE_LABELS[entry.type]}]（${mark}）${stage}${from}：${body}`;
    });
    return ['## 已知条目（可直接引用，引用时写 @条目ID）', ...lines].join('\n');
  }

  /**
   * 从一段 Agent 输出里收下它提交的条目。
   *
   * 支持两种写法，都在 ```knowledge 围栏里：
   * - 一行一个 JSON：`{"type":"fact","content":"..."}`
   * - 每行 `类型: 内容`
   *
   * 解析失败的块要**报出来**（返回 `problems`），不能悄悄丢掉——Agent 以为
   * 自己提交成功了，结果一条都没有，这种沉默最难查。
   */
  collect(body, { sourceHarness = '', sourceTask = '' } = {}) {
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
              item = JSON.parse(row);
            } catch {
              problems.push(`无法解析的条目：${row.slice(0, 60)}`);
              continue;
            }
          } else {
            const split = /^([a-z]+)\s*[:：]\s*(.+)$/i.exec(row);
            if (split) item = { type: split[1].toLowerCase(), content: split[2] };
          }
          if (!item) {
            problems.push(`无法解析的条目：${row.slice(0, 60)}`);
            continue;
          }
          // 提交一律是 pending + draft：自己说「已验证」不算验证。
          const entry = this.add({
            type: item.type,
            content: item.content,
            sourceHarness,
            sourceTask,
          });
          if (entry) added.push(entry);
          else problems.push(`条目内容为空或空间已满：${row.slice(0, 60)}`);
        }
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
    return {
      entries: [...this.entries.values()].map((entry) => ({ ...entry, references: [...entry.references] })),
      counts: {
        total: this.entries.size,
        confirmed: this.list({ stage: STAGE.CONFIRMED }).length,
        disputed: this.list({ verification: VERIFICATION.DISPUTED }).length,
      },
    };
  }
}
