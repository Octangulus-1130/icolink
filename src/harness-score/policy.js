/**
 * Harness 实证评分口径（批次 1）。
 *
 * 口径集中在这里：权重、先验强度、维度键、角色/模式归一、任务类型与桶键清洗、
 * 设置 `empiricalScoring` 白名单清洗。评分引擎、账本、API/CLI 都从这里读同一份
 * 定义，避免「接口显示一套、内部算另一套」。
 *
 * 评分默认以 `assignInfluence: 'assist'` 低权重辅助派活：只使用可信下界，
 * 低置信度不加分；用户仍可显式设为 `off` 完全关闭影响。
 */

import { createHash } from 'node:crypto';

export const SCORE_SCHEMA = 1;
export const POLICY_VERSION = '1.0-batch1';

/** 6 个对外维度与默认权重（合计 1）。 */
export const DIMENSION_WEIGHTS = Object.freeze({
  reliability: 0.24,
  quality: 0.28,
  review: 0.16,
  efficiency: 0.14,
  stability: 0.12,
  collaboration: 0.06,
});

export const DIMENSION_KEYS = Object.freeze(Object.keys(DIMENSION_WEIGHTS));

export const DIMENSION_LABELS = Object.freeze({
  reliability: '完成可靠性',
  quality: '产出质量',
  review: '复核通过率',
  efficiency: '效率',
  stability: '稳定性',
  collaboration: '协作行为',
});

/** 角色桶差异化权重（checker/verifier 提 V/C 降 E；synthesizer 提 Q/E）。 */
export const ROLE_WEIGHTS = Object.freeze({
  maker: DIMENSION_WEIGHTS,
  checker: Object.freeze({
    reliability: 0.2,
    quality: 0.24,
    review: 0.26,
    efficiency: 0.08,
    stability: 0.1,
    collaboration: 0.12,
  }),
  verifier: Object.freeze({
    reliability: 0.2,
    quality: 0.26,
    review: 0.24,
    efficiency: 0.08,
    stability: 0.1,
    collaboration: 0.12,
  }),
  synthesizer: Object.freeze({
    reliability: 0.2,
    quality: 0.34,
    review: 0.14,
    efficiency: 0.18,
    stability: 0.1,
    collaboration: 0.04,
  }),
  lead: DIMENSION_WEIGHTS,
});

/** Q 子维权重（按有样本的子维重归一化）。 */
export const QUALITY_SUB_WEIGHTS = Object.freeze({
  quality_rule: 0.45,
  quality_deliverable: 0.25,
  quality_citations: 0.15,
  quality_confirm: 0.15,
});

/** C 子维权重（MVP 只做 finding 修复率与结构化交接合规）。 */
export const COLLAB_SUB_WEIGHTS = Object.freeze({
  collab_fix: 0.6,
  collab_handoff: 0.4,
});

export const QUALITY_SUB_DIMS = Object.freeze(Object.keys(QUALITY_SUB_WEIGHTS));
export const COLLAB_SUB_DIMS = Object.freeze(Object.keys(COLLAB_SUB_WEIGHTS));

/** 内部观测维度键（对外合并为 6 维）。 */
export const INTERNAL_DIMS = Object.freeze([
  'reliability',
  ...QUALITY_SUB_DIMS,
  'review',
  'efficiency',
  'stability',
  ...COLLAB_SUB_DIMS,
]);

/** 二值/比例维度（Beta 共轭收缩与可信区间）。 */
export const RATIO_DIMS = Object.freeze(
  new Set(['reliability', ...QUALITY_SUB_DIMS, 'review', ...COLLAB_SUB_DIMS]),
);

/** 默认设置与可接受范围。 */
export const DEFAULT_EMPIRICAL_SCORING = Object.freeze({
  enabled: true,
  assignInfluence: 'assist',
  halfLifeDays: 30,
  thetaPrior: 4,
  resetAt: '',
  excludeHarnesses: [],
  // 批次 8A：探索采样概率，默认 0（关闭）；仅在低样本、非首选、非高风险任务时生效。
  explorationRate: 0,
});

export const HALF_LIFE_MIN = 7;
export const HALF_LIFE_MAX = 180;
export const THETA_MIN = 0.5;
export const THETA_MAX = 12;
export const MAX_EXCLUDED_HARNESSES = 24;
export const EXPLORATION_RATE_MIN = 0;
export const EXPLORATION_RATE_MAX = 0.5;

/** 探索率只接受 0..0.5 的有限数值；任何非法/缺失值都回默认 0（关闭），不夹到上限。 */
export function normalizeExplorationRate(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  if (raw < EXPLORATION_RATE_MIN || raw > EXPLORATION_RATE_MAX) return 0;
  return Math.round(raw * 10000) / 10000;
}

export const UNTYPED = '未标注';
export const ROLES = Object.freeze(['maker', 'checker', 'verifier', 'synthesizer', 'lead']);
export const MODES = Object.freeze(['broadcast', 'relay', 'roundtable', 'lead']);

const ROLE_ALIASES = Object.freeze({
  maker: 'maker',
  worker: 'maker',
  member: 'maker',
  checker: 'checker',
  verifier: 'verifier',
  synthesizer: 'synthesizer',
  synthesis: 'synthesizer',
  lead: 'lead',
});

const MODE_ALIASES = Object.freeze({
  broadcast: 'broadcast',
  relay: 'relay',
  roundtable: 'roundtable',
  lead: 'lead',
  resume: 'lead',
});

const SAFE_KEY_RE = /^[A-Za-z0-9_.\-\u4e00-\u9fa5]{1,40}$/;
const HARNESS_ID_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeRole(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase();
  return ROLE_ALIASES[key] || 'maker';
}

export function normalizeMode(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase();
  return MODE_ALIASES[key] || 'lead';
}

/** 旧记录 member/worker 读取兼容：映射到 maker；未知角色不报错。 */
export function canonicalRole(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase();
  return ROLE_ALIASES[key] || '';
}

/** 任务类型/桶段安全词：去掉控制字符与分隔符，截 40 字；空值归「未标注」。 */
export function safeToken(raw, fallback = UNTYPED) {
  const text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f|]/g, '')
    .trim();
  if (!text) return fallback;
  if (DANGEROUS.has(text)) return fallback;
  const cleaned = text.replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 40);
  return cleaned || fallback;
}

export function isSafeToken(raw) {
  return (
    typeof raw === 'string' &&
    raw !== '*' &&
    !raw.includes('..') &&
    SAFE_KEY_RE.test(raw) &&
    !DANGEROUS.has(raw)
  );
}

/**
 * 任务类型规范化为桶键段：未标注保留；纯 ASCII 标识符（能力键/常见领域）保持可读；
 * 其他自由文本（中文短语、带空白等）只保留稳定短哈希，避免任务描述进入账本/接口。
 */
export function normalizeTaskType(raw) {
  if (typeof raw !== 'string') return UNTYPED;
  const text = raw.trim();
  if (!text) return UNTYPED;
  if (text === UNTYPED) return UNTYPED;
  if (/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(text) && !DANGEROUS.has(text) && !text.includes('..')) {
    return text;
  }
  return `t_${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
}

export function sanitizeHarnessId(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text === '.' || text === '..' || text.includes('..') || DANGEROUS.has(text)) {
    return '';
  }
  return HARNESS_ID_RE.test(text) ? text : '';
}

/** 版本键：保留点/加号/连字符（例如 1.2.3-rc.1），其余替换为下划线。 */
export function normalizeVersionKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === 'unknown') return 'unknown';
  const cleaned = text.replace(/[^A-Za-z0-9_.+-]/g, '_').slice(0, 40);
  return cleaned && !DANGEROUS.has(cleaned) ? cleaned : 'unknown';
}

export function bucketKeyOf(taskType, mode, role) {
  return `${normalizeTaskType(taskType)}|${normalizeMode(mode)}|${normalizeRole(role)}`;
}

export function parseBucketKey(key) {
  const parts = String(key || '').split('|');
  if (parts.length !== 3) return null;
  if (!parts.every((part) => isSafeToken(part))) return null;
  return { taskType: parts[0], mode: parts[1], role: parts[2] };
}

/**
 * 解析查询里的 bucket / role / mode 过滤条件。
 *
 * bucket 支持 1 段（taskType）、2 段（taskType|role）、3 段（taskType|mode|role）；
 * 每段可以是 `*` 或安全 token。role/mode 单独参数优先覆盖 bucket 对应段。
 */
// eslint-disable-next-line complexity -- bucket/role/mode 三段筛选解析的白名单校验。
export function parseSelection({ bucket = '', role = '', mode = '', taskType = '' } = {}) {
  const out = { taskType: '', mode: '', role: '' };
  const rawBucket = typeof bucket === 'string' ? bucket.trim() : '';
  if (rawBucket) {
    const parts = rawBucket.split('|').map((part) => part.trim());
    if (parts.length > 3 || parts.some((part) => !(part === '*' || part === '' || isSafeToken(part)))) {
      return { ok: false, code: 'score_bucket_invalid', message: 'bucket 格式不合法' };
    }
    if (parts.length === 1) out.taskType = parts[0] === '*' ? '' : parts[0];
    else if (parts.length === 2) {
      out.taskType = parts[0] === '*' ? '' : parts[0];
      out.role = parts[1] === '*' ? '' : parts[1];
    } else {
      out.taskType = parts[0] === '*' ? '' : parts[0];
      out.mode = parts[1] === '*' ? '' : parts[1];
      out.role = parts[2] === '*' ? '' : parts[2];
    }
  }
  if (typeof taskType === 'string' && taskType.trim()) {
    const value = taskType.trim();
    if (value !== '*') {
      if (!isSafeToken(value)) return { ok: false, code: 'score_bucket_invalid', message: '任务类型不合法' };
      out.taskType = value;
    }
  }
  if (typeof role === 'string' && role.trim()) {
    const canonical = canonicalRole(role);
    if (!canonical) return { ok: false, code: 'score_role_invalid', message: 'role 不合法' };
    out.role = canonical;
  } else if (out.role) {
    const canonical = canonicalRole(out.role);
    if (!canonical) return { ok: false, code: 'score_role_invalid', message: 'role 不合法' };
    out.role = canonical;
  }
  if (typeof mode === 'string' && mode.trim()) {
    const raw = mode.trim().toLowerCase();
    if (raw !== 'resume' && !MODES.includes(raw) && raw !== '*') {
      return { ok: false, code: 'score_mode_invalid', message: 'mode 不合法' };
    }
    if (raw !== '*') out.mode = MODE_ALIASES[raw] || 'lead';
  } else if (out.mode) {
    const raw = out.mode.toLowerCase();
    if (!MODE_ALIASES[raw]) return { ok: false, code: 'score_mode_invalid', message: 'mode 不合法' };
    out.mode = MODE_ALIASES[raw];
  }
  return { ok: true, selection: out };
}

/** 严格清洗 `empiricalScoring` 设置；未知键丢弃，assignInfluence 只保留 assist/off（默认 assist）。 */
export function sanitizeEmpiricalScoring(raw) {
  const base = { ...DEFAULT_EMPIRICAL_SCORING, excludeHarnesses: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  let halfLifeDays = base.halfLifeDays;
  if (typeof raw.halfLifeDays === 'number' && Number.isFinite(raw.halfLifeDays)) {
    halfLifeDays = Math.min(HALF_LIFE_MAX, Math.max(HALF_LIFE_MIN, Math.round(raw.halfLifeDays)));
  }
  let thetaPrior = base.thetaPrior;
  if (typeof raw.thetaPrior === 'number' && Number.isFinite(raw.thetaPrior)) {
    thetaPrior = Math.min(THETA_MAX, Math.max(THETA_MIN, Number(raw.thetaPrior.toFixed(2))));
  }
  let resetAt = '';
  if (typeof raw.resetAt === 'string') {
    const text = raw.resetAt.trim().slice(0, 40);
    if (!text || Number.isFinite(Date.parse(text))) resetAt = text;
  }
  const seen = new Set();
  const excludeHarnesses = [];
  if (Array.isArray(raw.excludeHarnesses)) {
    for (const item of raw.excludeHarnesses.slice(0, MAX_EXCLUDED_HARNESSES * 2)) {
      const id = sanitizeHarnessId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      excludeHarnesses.push(id);
      if (excludeHarnesses.length >= MAX_EXCLUDED_HARNESSES) break;
    }
  }
  return {
    enabled,
    // 默认低权重辅助派活；只有显式 off 才关闭评分对派活的影响。
    assignInfluence: raw.assignInfluence === 'off' ? 'off' : 'assist',
    halfLifeDays,
    thetaPrior,
    resetAt,
    excludeHarnesses,
    explorationRate: normalizeExplorationRate(raw.explorationRate),
  };
}

/**
 * 构造生效 policy（权重、先验强度、公式说明）。集中返回给评分卡与解释抽屉。
 */
export function buildPolicy(settings = DEFAULT_EMPIRICAL_SCORING) {
  const clean = sanitizeEmpiricalScoring(settings);
  const theta = clean.thetaPrior;
  return {
    policyVersion: POLICY_VERSION,
    weights: { ...DIMENSION_WEIGHTS },
    roleWeights: JSON.parse(JSON.stringify(ROLE_WEIGHTS)),
    qualitySubWeights: { ...QUALITY_SUB_WEIGHTS },
    collabSubWeights: { ...COLLAB_SUB_WEIGHTS },
    halfLifeDays: clean.halfLifeDays,
    thetaPrior: theta,
    alphas: {
      reliability: theta,
      quality: theta,
      review: Number((theta / 2).toFixed(2)),
      efficiency: theta,
      stability: theta,
      collaboration: theta,
      quality_rule: theta,
      quality_deliverable: theta,
      quality_citations: theta,
      quality_confirm: theta,
      collab_fix: theta,
      collab_handoff: theta,
    },
    versionDriftWeight: 0.3,
    assignInfluence: clean.assignInfluence,
    explorationRate: clean.explorationRate,
    excludeHarnesses: [...clean.excludeHarnesses],
    formulas: {
      reliability:
        'COMPLETED 且产出非空（有 expectedOutput 时需产物存在）=1，否则 0；排除用户取消、预算截断、BLOCKED、外部配额/账单类失败',
      quality: 'Q = 0.45×规则质量 + 0.25×交付物齐套 + 0.15×引用有效 + 0.15×用户确认（有样本的子分重归一化）',
      review:
        '仅认 independenceOk===true 的终审：首版 PASS=1，经历 REQUEST_CHANGES/REJECT 后最终 PASS=0.5，终审未通过=0；无复核=未知',
      efficiency:
        '同桶同模式耗时/成本中位数 m：e=clamp(m/x,0,2)/2；E=0.6×耗时+0.4×成本（成本未知只用耗时；estimated 半权）',
      stability:
        '步骤级运行卫生：自身失败=0，完成=1，解析降级=0.5；外部额度/环境类失败不计分子；失败步骤只计一次，history 重试不重复计样本',
      collaboration: 'C = 0.6×finding 修复率（经历 REQUEST_CHANGES 后最终 PASS）+ 0.4×结构化交接块合规',
      shrinkage:
        'p̃=(α·p0+Σw·y)/(α+Σw)，w=2^(-Δt/H)；比例维度 Beta(αp0+Σwy, α(1-p0)+Σw-Σwy) 95% 可信区间；E/S 用加权标准误近似',
      prior:
        '按任务类型的单条能力证据：proven→CapFit=0.6(p0=0.535)，declared→0.4667(p0=0.4883)，unknown→0.4167(p0=0.4708)，显式不支持→p0=0.325；无画像/未标注/未筛选任务类型 p0=0.5；p0=0.5+0.35·(CapFit-0.5)',
      overall:
        'S=100·Σ(w_d·s_d)/Σw_d（仅对有效观测维度重归一化）；置信档：n_eff<3 或半宽>0.35 样本不足，n_eff<10 或半宽>0.15 初步，否则较稳定',
      decay: 'w_i=2^(-Δt_i/H)，H=halfLifeDays；days=0 查看全期时不衰减；版本不一致的历史样本权重再乘 0.3',
    },
  };
}
