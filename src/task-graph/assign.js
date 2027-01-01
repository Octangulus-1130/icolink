/**
 * 按能力需求挑执行者（O-205）。
 *
 * 这一层最要紧的一条规则，来自能力画像本身的语义：
 * **「不知道」不等于「不支持」。**
 *
 * 画像里一项能力有三种状态：本机实测确认（probe）、预设声明（declared）、
 * 完全未知（unknown）。只有**预设显式声明不支持**才会出现 false。如果把
 * unknown 当成「不能用」，某个刚从别的机器装好、还没跑过自检的 CLI 会被凭空
 * 排除，而且不报错——只是全程没参与，用户根本看不出少了谁。
 *
 * 所以筛选只做一件事：**明确写着 false 的淘汰**。其余全部保留，用「有多少项
 * 没验证」去影响排序，而不是影响能不能参加。这个区别是 O-205 与「看起来能
 * 自动分配」之间唯一实质的差别。
 *
 * 排序用可解释的加权，不用黑箱：每条理由都要能摊开给用户看，因为
 * 「为什么这活派给了它」正是自动分配最容易被质疑的地方。
 */

import { appendAssignmentAudit, makeAssignmentAuditRecord } from './assignment-audit.js';

/** 探索采样硬边界（批次 8A）：阈值写在一处，便于解释与测试。 */
export const EXPLORATION_MAX_GAP = 15;
export const EXPLORATION_LOW_SAMPLE_MAX = 10;

/** 可种子随机源（mulberry32），供测试与回放确定性抽样；返回值在 [0, 1)。 */
export function createSeededRandom(seed = 1) {
  let state = Number(seed) >>> 0 || 1;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawRandom(random) {
  const source = typeof random === 'function' ? random : Math.random;
  try {
    const value = Number(source());
    if (Number.isFinite(value)) return Math.min(0.999999, Math.max(0, value));
  } catch {
    /* 随机源失败时保守地不探索 */
  }
  return 1;
}

/** 高风险任务禁用探索：任务/模板 riskLevel=high，或点名了 reviewer/verifier/checker。 */
export function isHighRiskAssignment(task, { riskLevel = '', templateRiskLevel = '' } = {}) {
  const levels = [task?.riskLevel, task?.templateRiskLevel, riskLevel, templateRiskLevel, task?.risk];
  if (
    levels.some(
      (value) =>
        String(value ?? '')
          .trim()
          .toLowerCase() === 'high',
    )
  )
    return true;
  if (task?.highRisk === true) return true;
  for (const key of ['reviewer', 'verifier', 'checker']) {
    const named = task?.[key];
    if (typeof named === 'string' ? named.trim().length > 0 : Boolean(named)) return true;
  }
  return false;
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 找出可参与探索的非首选候选：
 * - 排名非第一（ranking[1..]）；硬约束淘汰的候选已在 ranking 之外；
 * - 有效样本 n_eff < 10（无评分记录按 0 样本处理）；
 * - 排序分 U 与第一名差 ≤15；若双方都有实证下界，下界差也必须 ≤15（更保守）。
 * 权重 = 分数接近度 × 样本稀缺度：越接近首选、样本越少，权重越高，保证正向。
 */
export function explorationCandidates(ranking, top) {
  if (!Array.isArray(ranking) || ranking.length < 2 || !top) return [];
  const topScore = Number(top.score) || 0;
  const topLower = finiteOrNull(top.empirical?.scoreLower);
  const out = [];
  for (let index = 1; index < ranking.length; index += 1) {
    const entry = ranking[index];
    const rawEff = finiteOrNull(entry?.empirical?.nEff);
    const nEff = rawEff === null ? 0 : Math.max(0, rawEff);
    if (nEff >= EXPLORATION_LOW_SAMPLE_MAX) continue;
    const gap = topScore - (Number(entry.score) || 0);
    if (!Number.isFinite(gap) || gap < 0 || gap > EXPLORATION_MAX_GAP) continue;
    const lower = finiteOrNull(entry?.empirical?.scoreLower);
    if (topLower !== null && lower !== null && topLower - lower > EXPLORATION_MAX_GAP) continue;
    const proximity = (EXPLORATION_MAX_GAP - gap + 1) / (EXPLORATION_MAX_GAP + 1);
    const scarcity = 1 / (1 + nEff / 5);
    out.push({
      entry,
      rank: index + 1,
      nEff,
      gap,
      weight: proximity * scarcity,
    });
  }
  return out;
}

function pickWeighted(items, random) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (!(total > 0)) return items[0];
  let roll = drawRandom(random) * total;
  for (const item of items) {
    roll -= item.weight;
    if (roll < 0) return item;
  }
  return items[items.length - 1];
}

/** 一项能力相对某个任务需求的证据等级。 */
export const EVIDENCE = Object.freeze({
  /** 本机跑过 --help 且命中，最可信。 */
  PROVEN: 'proven',
  /** 预设声明支持，本机没验过。 */
  DECLARED: 'declared',
  /** 既没验到也没声明。不能当作不支持。 */
  UNKNOWN: 'unknown',
  /** 预设明确声明不支持。只有这一种会淘汰。 */
  ABSENT: 'absent',
});

/**
 * 取一项能力在某个 Harness 上的证据等级。
 *
 * `profile` 可能是 null（这台机器没测过），这时一律 UNKNOWN：
 * 「没测过」和「不支持」是两件事。
 */
export function evidenceOf(profile, key) {
  const entry = profile?.entries?.[key];
  if (!entry) return EVIDENCE.UNKNOWN;
  if (entry.value === false) return EVIDENCE.ABSENT;
  if (entry.value === true) return entry.source === 'probe' ? EVIDENCE.PROVEN : EVIDENCE.DECLARED;
  return EVIDENCE.UNKNOWN;
}

/** 权重集中在这里，改策略只改这张表。 */
const WEIGHTS = Object.freeze({
  /** 每有一项需求「本机确认」，加分。 */
  proven: 6,
  /** 每有一项需求只是「声明支持」，小幅减分：可能装不上、可能版本不对。 */
  declared: -2,
  /** 每有一项需求「不知道」，明显减分，但不淘汰。 */
  unknown: -5,
  /** 当前负载（正在跑的任务数）每多一个，减分——避免把活全堆给一个人。 */
  load: 3,
  /** 历史成功率（0..1）最多加这么多分；小样本按样本量缩放。 */
  history: 12,
  /** 实证评分只作为低权重辅助：使用 scoreLower 并受置信度限制，避免过拟合。 */
  empirical: 6,
});

/**
 * 为一项任务挑执行者。
 *
 * @param {object} task 归一化后的任务，用它的 `requires`
 * @param {Array<{id: string, name?: string}>} candidates 可派活的 Harness
 * @param {object} ctx
 * @param {Record<string, object>} [ctx.profiles] harnessId → 能力画像
 * @param {Record<string, number>} [ctx.load] harnessId → 当前在跑的任务数
 * @param {Record<string, {ok: number, total: number}>} [ctx.history] harnessId → 历史完成情况
 * @param {Record<string, {score?: number, scoreLower?: number, confidence?: string, nEff?: number}>} [ctx.scores]
 *   harnessId → 实证评分卡；只有达到 preliminary/stable 才进入排序
 * @param {string} [ctx.prefer] 用户点名的执行者；只要它没被硬性淘汰就一定选它
 * @returns {{harnessId: string|null, reasons: string[], rejected: object[], ranking: object[]}}
 */
export function assignHarness(
  task,
  candidates,
  {
    profiles = {},
    load = {},
    history = {},
    scores = {},
    prefer = '',
    explorationRate = 0,
    random = Math.random,
    scoring = null,
    riskLevel = '',
    templateRiskLevel = '',
  } = {},
) {
  const roster = Array.isArray(candidates) ? candidates : [];
  const requires = Array.isArray(task?.requires) ? task.requires : [];
  const rejected = [];
  const ranking = [];
  const reasons = [];

  for (const candidate of roster) {
    const profile = profiles[candidate.id] || null;
    const evidence = {};
    const absent = [];
    for (const key of requires) {
      const level = evidenceOf(profile, key);
      evidence[key] = level;
      if (level === EVIDENCE.ABSENT) absent.push(key);
    }

    // 硬性淘汰：只有预设**明确声明**不支持才算数。unknown 不在此列。
    if (absent.length) {
      rejected.push({
        id: candidate.id,
        why: `明确不支持 ${absent.join('、')}`,
        absent,
      });
      continue;
    }

    const proven = requires.filter((key) => evidence[key] === EVIDENCE.PROVEN).length;
    const declared = requires.filter((key) => evidence[key] === EVIDENCE.DECLARED).length;
    const unknown = requires.filter((key) => evidence[key] === EVIDENCE.UNKNOWN).length;
    const busy = Number(load[candidate.id] || 0);
    const past = history[candidate.id];
    const historyTotal = Math.max(0, Math.floor(Number(past?.total) || 0));
    const historyOk = Math.max(0, Math.min(historyTotal, Math.floor(Number(past?.ok) || 0)));
    const successRate = historyTotal > 0 ? historyOk / historyTotal : null;
    // 小样本完成率不当作稳定结论：1/10 远弱于 500/1000。
    const historyWeight = successRate === null ? 0 : Math.min(1, historyTotal / 5);

    const empiricalRaw = scores?.[candidate.id] || null;
    const empiricalConfidence = String(empiricalRaw?.confidence || 'insufficient');
    const empiricalLower = Number(empiricalRaw?.scoreLower);
    const empiricalUsable =
      empiricalRaw && empiricalConfidence !== 'insufficient' && Number.isFinite(empiricalLower);
    // stable 用完整低权重；preliminary 只保留四分之一。低于 50 的下界不会硬淘汰。
    const empiricalWeight =
      empiricalConfidence === 'stable' ? 1 : empiricalConfidence === 'preliminary' ? 0.25 : 0;
    const empiricalBonus = empiricalUsable
      ? Math.max(
          -WEIGHTS.empirical,
          Math.min(WEIGHTS.empirical, (empiricalLower / 100 - 0.5) * 12 * empiricalWeight),
        )
      : 0;

    const score =
      50 +
      proven * WEIGHTS.proven +
      declared * WEIGHTS.declared +
      unknown * WEIGHTS.unknown -
      busy * WEIGHTS.load +
      (successRate === null ? 0 : successRate * WEIGHTS.history * historyWeight) +
      empiricalBonus;

    ranking.push({
      id: candidate.id,
      name: candidate.name || candidate.id,
      score,
      proven,
      declared,
      unknown,
      load: busy,
      successRate,
      historySamples: historyTotal,
      empirical: empiricalRaw
        ? {
            used: empiricalUsable && empiricalBonus !== 0,
            confidence: empiricalConfidence,
            score: Number.isFinite(Number(empiricalRaw.score)) ? Number(empiricalRaw.score) : null,
            scoreLower: Number.isFinite(empiricalLower) ? empiricalLower : null,
            nEff: Number.isFinite(Number(empiricalRaw.nEff)) ? Number(empiricalRaw.nEff) : null,
            bonus: Math.round(empiricalBonus * 100) / 100,
          }
        : null,
      // 给用户看的证据摘要：哪几项是本机确认的、哪几项只是听说。
      verifiedKeys: requires.filter((key) => evidence[key] === EVIDENCE.PROVEN),
      unverifiedKeys: requires.filter((key) => evidence[key] !== EVIDENCE.PROVEN),
    });
  }

  // 排序：分数高的在前；分数相同时，未验证项少的优先（更确定），再按 id 稳定排序——
  // 不稳定排序会让同一次任务在两次运行里换人，用户会以为系统「记不住」。
  ranking.sort((a, b) => b.score - a.score || a.unknown - b.unknown || a.id.localeCompare(b.id));

  if (!ranking.length) {
    reasons.push(
      requires.length ? `没有任何一个执行者满足这些能力要求：${requires.join('、')}` : '当前没有可用的执行者',
    );
    return {
      harnessId: null,
      reasons,
      rejected,
      ranking,
      exploration: false,
      reasonCode: '',
    };
  }

  // 用户点名优先：只要它没被硬性淘汰就用它。用户可以比画像更了解自己的机器。
  if (prefer) {
    const picked = ranking.find((item) => item.id === prefer);
    if (picked) {
      reasons.push(`按你的指定选了 ${picked.name}`);
      return {
        harnessId: picked.id,
        reasons,
        rejected,
        ranking,
        exploration: false,
        reasonCode: '',
      };
    }
    reasons.push(`${prefer} 不满足任务的硬性能力要求，已改用其他执行者`);
  }

  const top = ranking[0];
  // 批次 8A：探索采样。只有显式概率 >0、评分未关闭/未仅展示、非高风险任务，
  // 且存在合格非首选候选时才可能触发；否则与旧行为逐字一致。
  const scoringGate =
    !scoring || typeof scoring !== 'object' || Array.isArray(scoring)
      ? true
      : scoring.enabled !== false && scoring.assignInfluence !== 'off';
  // 设置层只接受 0..0.5；调用方/测试可显式给 1 表示必定探索。
  const rate =
    scoringGate &&
    typeof explorationRate === 'number' &&
    Number.isFinite(explorationRate) &&
    explorationRate > 0 &&
    explorationRate <= 1
      ? explorationRate
      : 0;
  let chosen = top;
  let exploration = false;
  let reasonCode = '';
  if (rate > 0 && !isHighRiskAssignment(task, { riskLevel, templateRiskLevel })) {
    const eligible = explorationCandidates(ranking, top);
    if (eligible.length && drawRandom(random) < rate) {
      const sampled = pickWeighted(eligible, random);
      chosen = sampled.entry;
      exploration = true;
      reasonCode = 'exploration_sample';
    }
  }
  if (exploration) {
    reasons.push('本次为探索抽样选择该执行者（低样本候选）');
  }
  if (chosen.unknown === 0 && chosen.declared === 0 && requires.length) {
    reasons.push('本机已实测确认它支持这项任务需要的全部能力');
  } else if (chosen.unknown === 0) {
    reasons.push(`所需能力都有依据（其中 ${chosen.declared} 项来自预设声明，未在本机验证）`);
  } else {
    // 这句话必须说出来。自动分配最容易出的错就是把「没测过」讲成「能跑」。
    reasons.push(`有 ${chosen.unknown} 项能力没有验证依据，按未知处理（不是不支持），仅作次优选择`);
  }
  if (chosen.load > 0) reasons.push(`当前有 ${chosen.load} 个任务在跑`);
  if (chosen.successRate !== null) {
    const low = chosen.historySamples < 5 ? '（样本少，仅轻量参考）' : '';
    reasons.push(`历史完成率 ${Math.round(chosen.successRate * 100)}%（${chosen.historySamples} 条）${low}`);
  }
  if (chosen.empirical?.used) {
    reasons.push(
      `实证评分下界 ${Math.round(chosen.empirical.scoreLower)}/100（${chosen.empirical.confidence}，有效样本 ${chosen.empirical.nEff ?? '未知'}）`,
    );
  } else if (chosen.empirical && chosen.empirical.confidence === 'insufficient') {
    reasons.push('实证样本不足，本次未用评分影响排序');
  } else if (chosen.empirical && chosen.empirical.confidence === 'preliminary') {
    reasons.push('实证样本仍在积累，评分只作轻量参考');
  }
  if (ranking.length > 1) {
    reasons.push(`另有 ${ranking.length - 1} 个候选，按分数排序`);
  }
  return {
    harnessId: chosen.id,
    reasons,
    rejected,
    ranking,
    exploration,
    reasonCode,
  };
}

/**
 * 造一个可以传给 `runGraph` 的 `assign` 回调。
 *
 * 单独一个工厂而不是在编排层直接算，是为了让「当前负载」这类会变的东西每次
 * 派活时重新取——在开始时算一次快照，跑到后面就会按过时的负载分活。
 *
 * `resolve` 由调用方提供，返回 `{candidates, profiles, load, history}`。
 */
export function createAssigner(resolve, { onDecided = null, random = null, now = () => new Date() } = {}) {
  if (typeof resolve !== 'function') throw new Error('createAssigner 需要 resolve 回调');
  // eslint-disable-next-line complexity -- 分配器接入：偏好/随机源/审计记录/回调汇总在一处。
  return async (task, ctx = {}) => {
    const resolved = await resolve(task);
    // 调度器传来的 `prefer` 优先于任务自己记的执行者。
    //
    // 这一处漏过：重试时调度器会先把 harnessId 换成备用执行者再调分配器，
    // 而分配器只看 `task.assignedHarness`——于是备用的人又被换回原来那个
    // 刚失败的人，O-206 的换人重试等于没发生。`prefer` 表达的是「这次想用谁」，
    // 它比规划阶段写下的默认值更新。
    const prefer = ctx?.prefer || task.assignedHarness || '';
    const randomFn =
      typeof resolved?.random === 'function' ? resolved.random : typeof random === 'function' ? random : null;
    const picked = assignHarness(task, resolved.candidates || [], {
      ...resolved,
      prefer,
      ...(randomFn ? { random: randomFn } : {}),
    });
    if (picked.harnessId && picked.reasons.length) {
      task.assignmentReasons = picked.reasons;
    }
    if (!picked.harnessId && picked.rejected.length) {
      task.assignmentRejected = picked.rejected;
    }
    let at = '';
    try {
      const stamp = now();
      at = stamp instanceof Date ? stamp.toISOString() : String(stamp || '');
    } catch {
      at = '';
    }
    const record = makeAssignmentAuditRecord({ task, picked, prefer, ctx, resolved, at });
    if (record) task.assignmentAudit = appendAssignmentAudit(task.assignmentAudit, record);
    if (typeof onDecided === 'function') {
      try {
        onDecided({
          task,
          ctx,
          prefer,
          harnessId: picked.harnessId || '',
          candidates: Array.isArray(resolved?.candidates) ? resolved.candidates : [],
          reasons: Array.isArray(picked.reasons) ? picked.reasons : [],
          rejected: Array.isArray(picked.rejected) ? picked.rejected : [],
          exploration: picked.exploration === true,
          reasonCode: picked.reasonCode || '',
          audit: record || null,
        });
      } catch {
        /* 观察回调失败不影响分配结果 */
      }
    }
    return picked.harnessId;
  };
}
