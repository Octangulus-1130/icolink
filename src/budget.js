/**
 * 任务预算（O-210）。
 *
 * 目标不是「省」，而是**让一次运行的成本可预期、可解释**。三条硬规矩：
 *
 * 1. **拿不到就是未知**。绝大多数 CLI 不回报 token 用量与费用，这时必须标
 *    `unknown`，不能按字符数估一个数再当真的用。`unknown` 既不等于 0，也不
 *    等于超限——它只表示「这一项我判断不了」，与 B10 的能力三态、B12 的
 *    `tracked: false` 是同一条原则。
 * 2. **不许静默突破**。每次超限都要留下一条事件，并把处置结果（停止 / 等授权 /
 *    降级）写回运行记录。用户不该在任务结束后才发现跑了两个小时。
 * 3. **停止与降级不是一回事**。`stop` 是中断（已经跑了的部分不再往下走，结果
 *    记为取消）；`degrade` 是收口（不再开新活，用已有产出做一个部分完成）。
 *    把两者混成一个，用户就没法表达「超了就别再添加，但把手上这些给我」。
 *
 * 只做纯计算：时钟可注入，不读文件、不发请求，因此能被单测完全钉死。
 */

/** 超限后的处置策略。 */
export const BUDGET_POLICIES = Object.freeze({
  /** 立即停止整次运行。 */
  STOP: 'stop',
  /** 暂停，等用户授权追加预算；用户拒绝则按停止处理。 */
  ASK: 'ask',
  /** 收口：不再开新任务，用已有产出收尾（结果记为部分完成）。 */
  DEGRADE: 'degrade',
});

const POLICY_SET = new Set(Object.values(BUDGET_POLICIES));

/**
 * 每一项上限的元数据。`min`/`max` 是硬边界：配置里写 0 或负数不是「不限」，
 * 而是「写错了」——按不限处理会让一个笔误变成一次没有上限的运行。
 */
export const LIMIT_SPECS = Object.freeze([
  { key: 'maxDurationMs', label: '总时长', unit: 'ms', min: 10_000, max: 86_400_000 },
  { key: 'maxRounds', label: '协作轮数', unit: '轮', min: 1, max: 12, integer: true },
  { key: 'maxAgents', label: '参与 Agent', unit: '个', min: 1, max: 8, integer: true },
  { key: 'maxOutputChars', label: '输出总量', unit: '字', min: 1_000, max: 50_000_000 },
  { key: 'maxConcurrent', label: '并发任务', unit: '个', min: 1, max: 12, integer: true },
  { key: 'maxTokens', label: 'Token 用量', unit: 'token', min: 1, max: 1_000_000_000 },
  { key: 'maxCostUsd', label: '费用', unit: 'USD', min: 0.01, max: 100_000 },
]);

const SPEC_BY_KEY = new Map(LIMIT_SPECS.map((spec) => [spec.key, spec]));

/** 运行预算行的稳定说明码（P1-05）：界面按当前语言取文案，不直接渲染后端中文 note。 */
const NOTE_CODE_BY_TEXT = Object.freeze({
  '该 CLI 没有回报 token 用量': 'no_token_usage',
  '没有用量数据，无法计算费用': 'no_cost_usage',
  '按字符数估算，不是 CLI 回报的真实用量': 'tokens_estimated',
  '按单价估算，不是账单金额': 'cost_estimated',
  'Harness 回报的 token 用量': 'tokens_measured',
  'Harness 回报的费用': 'cost_measured',
  '只有 Token 回报、没有价格数据，费用未知': 'tokens_only_cost_unknown',
  '费用未知（API 未返回计价）': 'cost_unknown_pricing',
  'Codex 回报的 token 用量': 'codex_tokens',
  'Aider 回报的 token 用量': 'aider_tokens',
  'Aider 估算的费用，不是账单金额': 'aider_cost_estimated',
  峰值并发: 'peak_concurrent',
});

/** 费用未知的统一说明（API 未返回计价，不编造金额）。 */
export const COST_UNKNOWN_NOTE = '费用未知（API 未返回计价）';

export function budgetNoteCode(note) {
  return NOTE_CODE_BY_TEXT[String(note || '').trim()] || '';
}

/** 用到几成开始提示。0.8 是提前量：真到 100% 才提示，用户已经没有选择余地。 */
export const WARN_RATIO = 0.8;

/** 事件最多留多少条。预算事件用于解释「为什么停了」，不需要无限增长。 */
const MAX_EVENTS = 40;

/**
 * 归一化上限。只收有限的正数，越界就夹到边界；`null` 表示没设这一项。
 *
 * 这里**不**把「没设」当成 0：0 在判定里意味着「一开头就超」，而用户的真实
 * 意图是「这一项我不限制」。两种情况必须能分开。
 */
export function normalizeLimits(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const limits = {};
  for (const spec of LIMIT_SPECS) {
    const value = source[spec.key];
    if (value === null || value === undefined || value === '') {
      limits[spec.key] = null;
      continue;
    }
    // 只认真正的数字或纯数字字符串。Number(true) === 1、Number([2]) === 2，
    // 用 Number() 会把「写错了」悄悄变成一个有效上限。
    const numeric =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())
          ? Number(value)
          : NaN;
    if (!Number.isFinite(numeric) || numeric <= 0) {
      limits[spec.key] = null;
      continue;
    }
    const bounded = Math.min(spec.max, Math.max(spec.min, numeric));
    limits[spec.key] = spec.integer ? Math.floor(bounded) : bounded;
  }
  return limits;
}

/** 策略的保守度：数字越小越保守。 */
const POLICY_ORDER = { stop: 0, ask: 1, degrade: 2 };

export function moreConservativePolicy(a, b) {
  const left = POLICY_ORDER[a] ?? 99;
  const right = POLICY_ORDER[b] ?? 99;
  return left <= right ? a : b;
}

/**
 * 逐项取 `min(上限, 请求)`，策略只能更保守。
 *
 * 自动化入口（MCP 客户端、触发器）不能靠参数把用户设置的预算闸抬掉：
 * `resolveLimits` 的语义是「请求覆盖设置」，对界面上的用户是合理的，对
 * 一段没人看着就跑起来的自动化不是。
 */
export function clampBudgetToCeiling(ceilingRaw, requested) {
  if (!requested || typeof requested !== 'object') return undefined;
  // 调用方传进来的可能是 `{policy, limits}`，也可能只是 limits 本身。
  // 认错了会把上限当成「没设」，于是夹紧静默失效——这正是要防的事。
  const ceilingLimits =
    ceilingRaw && typeof ceilingRaw === 'object' && ceilingRaw.limits ? ceilingRaw.limits : ceilingRaw || {};
  const ceiling = normalizeLimits(ceilingLimits);
  const asked = normalizeLimits(requested.limits || requested);
  const limits = {};
  for (const spec of LIMIT_SPECS) {
    const value = asked[spec.key];
    if (value == null) continue;
    const cap = ceiling[spec.key];
    limits[spec.key] = cap != null && Number(cap) < Number(value) ? cap : value;
  }
  const ceilingPolicy = normalizePolicy(ceilingRaw?.policy, BUDGET_POLICIES.STOP);
  const askedPolicy = requested.policy ? normalizePolicy(requested.policy, ceilingPolicy) : ceilingPolicy;
  return { policy: moreConservativePolicy(ceilingPolicy, askedPolicy), limits };
}

export function normalizePolicy(value, fallback = BUDGET_POLICIES.STOP) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return POLICY_SET.has(key) ? key : fallback;
}

/** 把毫秒说成人话。界面与事件文案共用，避免两处各写一遍换算。 */
export function humanMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '0 秒';
  if (value < 60_000) return `${Math.round(value / 1000)} 秒`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

/** 把某一项的用量说成一行可读文本，事件与界面提示都用它。 */
function describe(spec, used, limit) {
  if (spec.key === 'maxDurationMs') return `${humanMs(used)} / ${humanMs(limit)}`;
  if (spec.key === 'maxCostUsd') return `$${Number(used).toFixed(4)} / $${Number(limit).toFixed(2)}`;
  const fmt = (n) =>
    spec.key === 'maxOutputChars' || spec.key === 'maxTokens'
      ? Math.round(n).toLocaleString('en-US')
      : String(Math.round(n));
  return `${fmt(used)} / ${fmt(limit)} ${spec.unit}`;
}

/**
 * 一次运行的预算账本。
 *
 * 用法（在编排器里）：
 *   const budget = new RunBudget({ limits, policy });
 *   budget.noteAgents(harnesses.length);
 *   budget.noteRound(2);
 *   const verdict = budget.evaluate();      // 每步之前
 *   if (verdict.action !== 'continue') …    // 停止 / 等授权 / 收口
 *   budget.noteStep({ durationMs, outputChars });
 */
/** 只接受真正的非负数值（或纯数字字符串）；null / 空串 / NaN / 负数 / boolean / 数组返回 null。 */
function measureNumberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/** 把一次回报的用量并进已有实测值；null / 负数 / 非数值 / 显式 unknown 不贡献也不清空。 */
function addMeasure(current, delta, { kind, note, fallbackNote, round }) {
  const n = measureNumberOrNull(delta);
  if (n === null || kind === 'unknown') return current;
  const base = current.source === 'unknown' || current.value == null ? 0 : current.value;
  const sum = base + n;
  return {
    value: round ? Math.round(sum) : Number(sum.toFixed(6)),
    source: current.source === 'estimated' || kind === 'estimated' ? 'estimated' : 'measured',
    note: note || fallbackNote,
  };
}

/**
 * 把任意历史/接口形状的用量测量归一成三态。
 *
 * 旧记录可能缺 `source`，这时只有数值存在才按 measured 兼容读取；
 * `null` / 非数值 / 显式 unknown 一律保持「未知」，不补 0。
 */
export function normalizeMeasure(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: null, source: 'unknown', note: '' };
  }
  const rawValue = raw.value;
  const n = measureNumberOrNull(rawValue);
  const finite = n !== null;
  const rawSource = raw.source;
  const source = ['measured', 'estimated', 'unknown'].includes(rawSource)
    ? rawSource
    : finite
      ? 'measured'
      : 'unknown';
  const note = typeof raw.note === 'string' ? raw.note : '';
  if (!finite || source === 'unknown') return { value: null, source: 'unknown', note };
  return { value: n, source, note };
}

/**
 * 费用测量兼容读取（P1-3a）。
 *
 * 旧版本在「只回报 Token、没有价格数据」时把 cost 写成
 * `{ value: 0, source: 'measured', note: 'Harness 回报的 token 用量' }`，
 * 界面会显示成确定的 $0.0000。按 note / token 数据来源识别这类旧误报并降级
 * 为 unknown；真正回报 $0（note 为费用口径）仍保留 measured。
 */
export function normalizeCostMeasure(cost, tokens = null) {
  const view = normalizeMeasure(cost);
  if (view.source === 'unknown') {
    return { ...view, note: view.note.trim() ? view.note : COST_UNKNOWN_NOTE };
  }
  const note = String(view.note || '');
  const tokenView = tokens ? normalizeMeasure(tokens) : null;
  const tokenOnly =
    /token/i.test(note) ||
    (!note.trim() &&
      Boolean(tokenView) &&
      tokenView.source === 'measured' &&
      /token/i.test(String(tokenView.note || '')));
  if (view.source === 'measured' && view.value === 0 && tokenOnly) {
    return {
      value: null,
      source: 'unknown',
      note: '只有 Token 回报、没有价格数据，费用未知',
      legacyZeroCost: true,
    };
  }
  return view;
}

export class RunBudget {
  /**
   * @param {object} [options]
   * @param {object} [options.limits] 见 LIMIT_SPECS；未设置的项为 null
   * @param {string} [options.policy] stop | ask | degrade
   * @param {() => number} [options.now] 注入时钟（测试用）
   */
  constructor({ limits = {}, policy = BUDGET_POLICIES.STOP, now = Date.now, projectId = '' } = {}) {
    this.limits = normalizeLimits(limits);
    this.policy = normalizePolicy(policy);
    this.now = typeof now === 'function' ? now : Date.now;
    this.startedAt = this.now();
    this.endedAt = null;
    // 起跑时钉住预算所属项目/工作区，累计落账与运行页展示都以它为准。
    this.projectId = typeof projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(projectId) ? projectId : '';

    this.used = {
      durationMs: 0,
      rounds: 0,
      agents: 0,
      outputChars: 0,
      // 并发有两个数：当前正在跑几个（瞬时），以及这一趟最多同时跑过几个（峰值）。
      // 判定用峰值：一次 0.2 秒的三路并发在瞬时采样里很容易被漏掉。
      concurrent: 0,
      peakConcurrent: 0,
      steps: 0,
    };

    // token / 费用默认未知。`value: null` 是「不知道」，不是 0。
    this.usageTokens = { value: null, source: 'unknown', note: '该 CLI 没有回报 token 用量' };
    this.usageCost = { value: null, source: 'unknown', note: COST_UNKNOWN_NOTE };

    this.agentIds = new Set();
    this.events = [];
    /** 已经做出的处置决定；同一次运行里只决定一次，授权后可被清空。 */
    this.decision = null;
    /** 降级已经切掉的项，供编排器读取。 */
    this.degraded = null;
    /** 等待授权时置位：编排器据此暂停而不是继续。 */
    this.paused = false;
  }

  get elapsedMs() {
    return this.endedAt == null ? Math.max(0, this.now() - this.startedAt) : this.used.durationMs;
  }

  #event(kind, spec, detail = '') {
    this.events.push({
      at: new Date(this.now()).toISOString(),
      kind,
      key: spec?.key || '',
      label: spec?.label || '',
      detail,
      policy: this.policy,
    });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  /** 参与者数量。传数组或数量都行，数组按 id 去重。 */
  noteAgents(value) {
    if (Array.isArray(value)) {
      for (const id of value) if (id) this.agentIds.add(String(id));
      this.used.agents = this.agentIds.size;
    } else {
      const n = Number(value);
      if (Number.isFinite(n) && n > this.used.agents) this.used.agents = Math.floor(n);
    }
    return this.used.agents;
  }

  /** 轮次是「已经开始的轮数」，由编排器在每轮开头报一次。 */
  noteRound(round) {
    const n = Number(round);
    if (Number.isFinite(n) && n > this.used.rounds) this.used.rounds = Math.floor(n);
    return this.used.rounds;
  }

  /** 并发瞬时值；峰值自己维护，调用方只管报当前值。 */
  setConcurrent(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return this.used.peakConcurrent;
    this.used.concurrent = Math.floor(n);
    if (this.used.concurrent > this.used.peakConcurrent) {
      this.used.peakConcurrent = this.used.concurrent;
    }
    return this.used.peakConcurrent;
  }

  /**
   * 记一步的实际消耗。
   *
   * 时长与输出量都是**实测**（跑完才知道），所以这里只累加；判定留到下一次
   * `evaluate()`。这样不会因为「跑到一半刚好踩线」把一个本来能跑完的步杀掉。
   */
  noteStep({ durationMs = 0, outputChars = 0, harnessId = '' } = {}) {
    const ms = Number(durationMs);
    if (Number.isFinite(ms) && ms > 0) this.used.durationMs += Math.floor(ms);
    const chars = Number(outputChars);
    if (Number.isFinite(chars) && chars > 0) this.used.outputChars += Math.floor(chars);
    this.used.steps += 1;
    if (harnessId) this.agentIds.add(String(harnessId));
    this.used.agents = Math.max(this.used.agents, this.agentIds.size);
    return this.used;
  }

  /**
   * 记 token / 费用。
   *
   * `source` 三态：
   * - `measured`：CLI 真报了数；
   * - `estimated`：由字符数等推算，会在提示里写明「估算」；
   * - `unknown`：没有数据。
   *
   * 传 `null`/非数值一律落到 `unknown`，**不**退化成 0——0 会在界面上显示成
   * 「用了 0 token」，比「不知道」更容易误导。
   */
  noteUsage({ tokens = null, costUsd = null, source = 'measured', note = '' } = {}) {
    const kind = source === 'estimated' ? 'estimated' : source === 'measured' ? 'measured' : 'unknown';
    // null / 空串不能走 Number(null) === 0：那会把「没有回报」写成确定的 0。
    // 显式 unknown 也不携带数值，避免把来源不明的数当成实测。
    const t = kind === 'unknown' ? null : measureNumberOrNull(tokens);
    if (t !== null) {
      this.usageTokens = {
        value: Math.round(t),
        source: kind,
        note: note || (kind === 'estimated' ? '按字符数估算，不是 CLI 回报的真实用量' : ''),
      };
    } else {
      this.usageTokens = { value: null, source: 'unknown', note: note || this.usageTokens.note };
    }
    const c = kind === 'unknown' ? null : measureNumberOrNull(costUsd);
    if (c !== null) {
      this.usageCost = {
        value: Number(c.toFixed(6)),
        source: kind,
        note: note || (kind === 'estimated' ? '按单价估算，不是账单金额' : ''),
      };
    } else {
      this.usageCost = { value: null, source: 'unknown', note: note || this.usageCost.note };
    }
    return { tokens: this.usageTokens, cost: this.usageCost };
  }

  /**
   * 把一次 Harness 调用回报的用量并进总数（多步 / 多轮累加）。
   *
   * 与 noteUsage 的区别：noteUsage 是覆盖写入（单次快照），addUsage 是在已有
   * 实测值上累加。拿不到（null / 非数值）的那一步不贡献数值，也不把已有数据
   * 清空——「一部分有回报」比「全部未知」有用，note 会说明口径。
   */
  addUsage({
    tokens = null,
    costUsd = null,
    source = 'measured',
    costSource = '',
    note = '',
    costNote = '',
  } = {}) {
    const kind = ['measured', 'estimated'].includes(source) ? source : 'unknown';
    const askedCostKind = ['measured', 'estimated'].includes(costSource)
      ? costSource
      : costSource === 'unknown'
        ? 'unknown'
        : kind;
    const tokenInput = measureNumberOrNull(tokens);
    this.usageTokens = addMeasure(this.usageTokens, tokens, {
      kind,
      note,
      fallbackNote:
        kind === 'estimated' ? '按字符数估算，不是 CLI 回报的真实用量' : 'Harness 回报的 token 用量',
      round: true,
    });
    const costInput = measureNumberOrNull(costUsd);
    let nextCost = addMeasure(this.usageCost, costUsd, {
      kind: askedCostKind,
      note: costNote || note,
      fallbackNote: askedCostKind === 'estimated' ? '按单价估算，不是账单金额' : 'Harness 回报的费用',
      round: false,
    });
    // 费用未知时保留诚实说明：有 Token 回报说明「API 未返回计价」，不写 0。
    if (
      (costInput === null || askedCostKind === 'unknown') &&
      (this.usageCost.source === 'unknown' || nextCost.source === 'unknown')
    ) {
      const fallbackNote =
        tokenInput !== null && kind !== 'unknown' ? COST_UNKNOWN_NOTE : nextCost.note || COST_UNKNOWN_NOTE;
      nextCost = { ...nextCost, note: costNote || fallbackNote };
    }
    this.usageCost = nextCost;
    return { tokens: this.usageTokens, cost: this.usageCost };
  }

  /**
   * 单步超时也要受总时长约束。
   *
   * 没有这一层时，一个剩余 10 秒的预算会看着一个 5 分钟的单步跑完——总时长
   * 上限就只是一句事后才知道的结论。
   */
  stepTimeoutMs(requested) {
    const asked = Number(requested);
    const limit = this.limits.maxDurationMs;
    if (!Number.isFinite(asked) || asked <= 0) return asked;
    if (limit == null) return asked;
    const left = limit - this.elapsedMs;
    // 剩下的时间可能已经不够一个最小的有效调用；给 1 秒下限，让它至少能启动
    // 并留下「预算耗尽」的记录，而不是立刻被杀死、看不出原因。
    return Math.max(1_000, Math.min(asked, Math.floor(left)));
  }

  /** 当前是否还能再开一个新任务。 */
  canStartStep() {
    const { maxAgents, maxDurationMs } = this.limits;
    if (maxDurationMs != null && this.elapsedMs >= maxDurationMs) return false;
    // Agent 上限只拦「还没出现过的新人」：已经参与的不能再开新任务并不合理，
    // 那会让一个超限的运行连收尾都做不了。
    if (maxAgents != null && this.used.agents >= maxAgents) {
      // 已达上限但不禁止继续用已有的人；是否停止由 evaluate() 决定。
      return this.used.steps === 0 ? false : true;
    }
    return true;
  }

  /**
   * 逐项账本。返回的每一行都带 `source`：
   * `measured` / `estimated` / `unknown` / `unset`（这一项没设上限）。
   *
   * 界面按 `status` 上色，按 `source` 决定要不要加「未知」标记——不能把
   * unknown 画成绿色（看起来像「还很有余量」）。
   */
  usage() {
    const rows = [];
    const push = (spec, used, source, note = '') => {
      const limit = this.limits[spec.key];
      let status;
      if (limit == null) status = 'unset';
      else if (source === 'unknown') status = 'unknown';
      else if (used > limit) status = 'exceeded';
      else if (used >= limit * WARN_RATIO) status = 'warning';
      else status = 'ok';
      rows.push({
        key: spec.key,
        label: spec.label,
        unit: spec.unit,
        limit,
        used,
        source,
        status,
        note,
        noteCode: budgetNoteCode(note),
        text:
          source === 'unknown' || used == null
            ? '未知'
            : limit == null
              ? spec.key === 'maxCostUsd'
                ? `$${Number(used).toFixed(4)}`
                : spec.key === 'maxTokens'
                  ? Math.round(used).toLocaleString('en-US')
                  : `${Math.round(used)} ${spec.unit}`
              : describe(spec, used, limit),
      });
    };

    for (const spec of LIMIT_SPECS) {
      if (spec.key === 'maxDurationMs') {
        push(spec, this.elapsedMs, 'measured');
      } else if (spec.key === 'maxRounds') {
        push(spec, this.used.rounds, 'measured');
      } else if (spec.key === 'maxAgents') {
        push(spec, this.used.agents, 'measured');
      } else if (spec.key === 'maxOutputChars') {
        push(spec, this.used.outputChars, 'measured');
      } else if (spec.key === 'maxConcurrent') {
        push(spec, this.used.peakConcurrent, 'measured', '峰值并发');
      } else if (spec.key === 'maxTokens') {
        push(spec, this.usageTokens.value, this.usageTokens.source, this.usageTokens.note);
      } else if (spec.key === 'maxCostUsd') {
        push(spec, this.usageCost.value, this.usageCost.source, this.usageCost.note);
      }
    }
    return rows;
  }

  /**
   * 判定。
   *
   * 只有 `measured`/`estimated` 的项会判超限；`unknown` 永远不进 breaches，
   * 但会进 `unknowns`，由调用方提示「这项判断不了」，而不是假装通过。
   */
  check() {
    const breaches = [];
    const warnings = [];
    const unknowns = [];
    for (const row of this.usage()) {
      if (row.status === 'exceeded') breaches.push(row);
      else if (row.status === 'warning') warnings.push(row);
      else if (row.status === 'unknown' && row.limit != null) unknowns.push(row);
    }
    return { breaches, warnings, unknowns };
  }

  /**
   * 按策略给出处置。同一次运行只决定一次：`stop`/`degrade` 反复触发只会刷日志，
   * 而 `pause` 之后要等 `grant()` 才能再判。
   */
  evaluate() {
    if (this.decision) return this.decision;
    const { breaches, warnings, unknowns } = this.check();
    if (!breaches.length) return { action: 'continue', warnings, unknowns };
    const breach = breaches[0];

    if (this.policy === BUDGET_POLICIES.ASK) {
      this.paused = true;
      this.decision = { action: 'pause', breach, warnings };
      this.#event('pause', SPEC_BY_KEY.get(breach.key), `${breach.text}：等待授权`);
      return this.decision;
    }

    if (this.policy === BUDGET_POLICIES.DEGRADE) {
      const changes = this.#degradePlan(breach);
      if (changes) {
        this.degraded = changes;
        this.decision = { action: 'degrade', breach, changes, warnings };
        this.#event('degrade', SPEC_BY_KEY.get(breach.key), `${breach.text}：${changes.reason}`);
        return this.decision;
      }
      // 没有可降级的东西时不能假装降级：那等于悄悄继续跑。
      this.decision = { action: 'stop', breach, note: '没有可降级的内容，按停止处理', warnings };
      this.#event('stop', SPEC_BY_KEY.get(breach.key), `${breach.text}：无可降级`);
      return this.decision;
    }

    this.decision = { action: 'stop', breach, warnings };
    this.#event('stop', SPEC_BY_KEY.get(breach.key), breach.text);
    return this.decision;
  }

  /**
   * 降级能切掉什么。
   *
   * 只有「往后还要花的钱」能切：剩下的轮次、还没做的汇总、还没开的并发。
   * 已经花掉的时长与输出量切不掉，所以时长超限只能停。
   */
  #degradePlan(breach) {
    const actions = [];
    // 稳定动作码与中文说明一一对应（A-10 收尾）：界面按当前语言拼句，
    // 不再去反查运行时拼出来的整句。
    const codes = [];
    if (breach.key === 'maxRounds' && this.used.rounds > 0) {
      actions.push('不再开启新的协作轮');
      codes.push('new_rounds');
    }
    if (
      breach.key === 'maxOutputChars' ||
      breach.key === 'maxRounds' ||
      breach.key === 'maxTokens' ||
      breach.key === 'maxCostUsd'
    ) {
      actions.push('跳过最终汇总，直接用已有产出收尾');
      codes.push('skip_synthesis');
    }
    if (breach.key === 'maxConcurrent' && this.used.peakConcurrent > 1) {
      actions.push('并发降到 1');
      codes.push('concurrency_one');
    }
    if (breach.key === 'maxAgents') {
      actions.push('不再引入新的执行者');
      codes.push('no_new_agents');
    }
    if (!actions.length) return null;
    return {
      reason: actions.join('；'),
      actions: codes,
      stopNewRounds: true,
      skipSynthesis: ['maxOutputChars', 'maxRounds', 'maxTokens', 'maxCostUsd'].includes(breach.key),
      concurrency: breach.key === 'maxConcurrent' ? 1 : null,
      freezeAgents: breach.key === 'maxAgents',
    };
  }

  /**
   * 授权追加预算（策略为 `ask` 时用户点了「继续」）。
   *
   * `extra` 里的项会**加到**当前上限上，而不是替换：用户点的是「再给一点」，
   * 不是「重新定一个我也不知道该多少的数」。清空决定与暂停位，运行继续。
   */
  grant(extra = {}) {
    const added = normalizeLimits(extra);
    const applied = [];
    // 结构化结果（A-10 收尾）：界面用 key + 数值拼当前语言的句子。
    const appliedItems = [];
    for (const spec of LIMIT_SPECS) {
      const delta = added[spec.key];
      if (delta == null) continue;
      const current = this.limits[spec.key];
      // 原来没设上限的项不因为一次授权就长出上限：授权是「放宽」，不是「收紧」。
      if (current == null) continue;
      this.limits[spec.key] = Math.min(spec.max, current + delta);
      applied.push(`${spec.label} +${delta}`);
      appliedItems.push({ key: spec.key, delta });
    }
    // 一项都没加成时，也要让运行能往前走：否则用户点了「继续」却什么都没发生。
    if (!applied.length && this.decision?.breach) {
      const key = this.decision.breach.key;
      const spec = SPEC_BY_KEY.get(key);
      if (spec) {
        const current = this.limits[key];
        // 默认翻倍。这不是精确控制，是「我认了，继续」的最小可用语义。
        this.limits[key] = current == null ? null : Math.min(spec.max, Math.max(current * 2, current + 1));
        applied.push(`${spec.label} 放宽到 ${this.limits[key]}`);
        if (current != null) appliedItems.push({ key: spec.key, widenedTo: this.limits[key] });
      }
    }
    this.decision = null;
    this.paused = false;
    this.#event('grant', null, applied.join('；') || '已授权继续');
    return { ok: applied.length > 0, applied, appliedItems, limits: { ...this.limits } };
  }

  /** 拒绝授权：等同停止。 */
  deny(reason = '用户未授权追加预算') {
    this.paused = false;
    const spec = this.decision?.breach ? SPEC_BY_KEY.get(this.decision.breach.key) : null;
    this.decision = { action: 'stop', breach: this.decision?.breach || null, note: reason };
    this.#event('stop', spec, reason);
    return this.decision;
  }

  /** 收尾：冻结时长。之后 `elapsedMs` 不再随墙上时钟增长。 */
  finish() {
    if (this.endedAt != null) return this.used.durationMs;
    this.used.durationMs = Math.max(this.used.durationMs, this.elapsedMs);
    this.endedAt = this.now();
    return this.used.durationMs;
  }

  /** 给界面 / 会话记录用的快照。字段名与 `publicRun().budget` 对齐。 */
  toJSON() {
    const rows = this.usage();
    const breached = rows.filter((row) => row.status === 'exceeded');
    return {
      policy: this.policy,
      projectId: this.projectId || '',
      limits: { ...this.limits },
      usage: rows,
      // 给一个总判定，界面不必自己遍历：ok / warning / exceeded。
      status: breached.length ? 'exceeded' : rows.some((row) => row.status === 'warning') ? 'warning' : 'ok',
      // 有上限但判定不了的项：界面必须显式提示，不能画成通过。
      unknown: rows.filter((row) => row.status === 'unknown').map((row) => row.key),
      decision: this.decision ? { ...this.decision, breach: this.decision.breach || null } : null,
      degraded: this.degraded || null,
      paused: this.paused,
      events: this.events.slice(),
      tokens: { ...this.usageTokens },
      cost: { ...this.usageCost },
      steps: this.used.steps,
      elapsedMs: this.elapsedMs,
    };
  }
}

/**
 * 从落盘快照恢复预算账本（P1-7 原地重跑）：保留原上限/策略与已消耗用量，
 * 让重跑继续受同一份预算约束而不是悄悄清零。
 */
export function restoreBudget(snapshot, { now = Date.now } = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const budget = new RunBudget({
    limits: snap.limits || {},
    policy: snap.policy,
    now,
    projectId: snap.projectId,
  });
  const int = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const rowUsed = (key) => {
    const row = (Array.isArray(snap.usage) ? snap.usage : []).find((item) => item?.key === key);
    return int(row?.used);
  };
  const priorMs = int(snap.elapsedMs ?? rowUsed('maxDurationMs'));
  budget.used.durationMs = priorMs;
  // 让 elapsedMs 在重跑期间继续从「已消耗时长」往前累计。
  budget.startedAt = now() - priorMs;
  budget.used.steps = int(snap.steps);
  budget.used.outputChars = rowUsed('maxOutputChars');
  budget.used.agents = rowUsed('maxAgents');
  budget.used.rounds = rowUsed('maxRounds');
  budget.used.peakConcurrent = rowUsed('maxConcurrent');
  budget.usageTokens = normalizeMeasure(snap.tokens);
  budget.usageCost = normalizeCostMeasure(snap.cost, snap.tokens);
  return budget;
}

/**
 * 从配置与本次请求里算出最终生效的上限。
 *
 * 顺序：设置里的默认 → 本次请求覆盖。请求只能**收紧或放宽已设的项**，
 * 不能把「设置里没限制」变成「这次有上限」——那会让用户在界面上看到一条
 * 自己没设过的限制。
 */
export function resolveLimits(settings = {}, request = {}) {
  const base = normalizeLimits(settings?.budget?.limits || settings?.budget || {});
  const override = normalizeLimits(request?.limits || request || {});
  const out = { ...base };
  for (const spec of LIMIT_SPECS) {
    if (override[spec.key] != null) out[spec.key] = override[spec.key];
  }
  return out;
}
