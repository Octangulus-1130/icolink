/* eslint-disable complexity -- 确定性规则按意图关键词分支匹配，便于逐条对照契约模组。 */
import { instantiateModule } from '../modules/registry.js';
import { evidenceOf, EVIDENCE } from '../task-graph/assign.js';
import { cnToInt } from './complexity.js';
import {
  MISSING_REVIEWER_TEXT,
  MISSING_VERIFIER_TEXT,
  SUBSET_INSUFFICIENT_TEXT,
  activeRoster,
  makeWarnings,
  missingReviewerWarning,
  missingVerifierWarning,
  selectedHarnessIds,
  subsetInsufficientWarning,
} from './warnings.js';

export { MISSING_REVIEWER_TEXT, MISSING_VERIFIER_TEXT, SUBSET_INSUFFICIENT_TEXT };

const CAP_REQUIRES = [''];

function insufficientSingle(ctx, warning) {
  const base = singleRule(ctx, { ruleId: 'single', mode: 'fast-path' });
  const extra = warning ? [warning] : [];
  return { ...base, warnings: makeWarnings(ctx, [...(base.warnings || []), ...extra]) };
}

function rosterPool(ctx) {
  const profiles = ctx.capabilityProfiles || {};
  const patterns = ctx.scores && typeof ctx.scores === 'object' ? ctx.scores : {};
  const preference = new Map(selectedHarnessIds(ctx).map((id, index) => [id, index]));
  const items = [];
  for (const item of activeRoster(ctx)) {
    const id = item.id;
    const profile = profiles[id] || null;
    let hardReject = false;
    let proven = 0;
    let declared = 0;
    let unknown = 0;
    for (const key of ctx.requires || CAP_REQUIRES) {
      if (!key) continue;
      const level = evidenceOf(profile, key);
      if (level === EVIDENCE.ABSENT) {
        hardReject = true;
        break;
      }
      if (level === EVIDENCE.PROVEN) proven += 1;
      else if (level === EVIDENCE.DECLARED) declared += 1;
      else unknown += 1;
    }
    if (hardReject) continue;
    const capScore = 50 + proven * 6 - declared * 2 - unknown * 5;
    const empirical = Number(patterns[id]?.score);
    const pref = preference.has(id) ? preference.get(id) : 999;
    items.push({
      id,
      name: item.name || id,
      pref,
      capScore,
      empirical: Number.isFinite(empirical) ? empirical : null,
      why: '',
    });
  }
  items.sort((a, b) => {
    if (a.pref !== b.pref) return a.pref - b.pref;
    if (b.capScore !== a.capScore) return b.capScore - a.capScore;
    return a.id.localeCompare(b.id);
  });
  return items;
}

export function rankHarnesses(ctx) {
  const items = rosterPool(ctx);
  return items.map((item, index) => ({
    ...item,
    why:
      item.pref !== 999
        ? '用户指定'
        : item.empirical !== null
          ? `能力评分 ${item.capScore}；评分建议（suggest，不改选择）${item.empirical}`
          : index === 0
            ? `能力命中排序第一（评分 ${item.capScore}）`
            : `自动填充（评分 ${item.capScore}）`,
  }));
}

function findRosterByName(roster, token) {
  const t = String(token || '')
    .trim()
    .toLowerCase();
  if (!t) return null;
  for (const item of roster || []) {
    if (!item || !item.id) continue;
    if (String(item.id).toLowerCase() === t) return item;
    if (item.name && String(item.name).toLowerCase() === t) return item;
  }
  // 名称前缀匹配仅用于足够长的名字（如 "Claude" 命中 "Claude Code"），避免单字母误命中。
  if (t.length >= 3) {
    for (const item of roster || []) {
      if (!item || !item.id || !item.name) continue;
      const name = String(item.name).toLowerCase();
      if (name.startsWith(`${t} `) || name.startsWith(`${t}-`) || name.startsWith(`${t}_`)) return item;
    }
  }
  return null;
}

function mentionsInOrder(prompt, roster) {
  const text = String(prompt || '').toLowerCase();
  const hits = [];
  for (const item of roster || []) {
    if (!item || !item.id || item.detected === false) continue;
    const needles = [item.id, item.name]
      .filter((n) => typeof n === 'string' && n.length >= 2)
      .map((n) => n.toLowerCase());
    let at = -1;
    for (const needle of needles) {
      const pos = text.indexOf(needle);
      if (pos !== -1 && (at === -1 || pos < at)) at = pos;
    }
    if (at !== -1) hits.push({ item, at });
  }
  hits.sort((a, b) => a.at - b.at || String(a.item.id).localeCompare(String(b.item.id)));
  const out = [];
  for (const hit of hits) if (!out.some((x) => x.id === hit.item.id)) out.push(hit.item);
  return out;
}

function parseNamedPerson(prompt, roster, { review = false, implement = false } = {}) {
  const text = String(prompt || '');
  const patterns = [];
  if (review) {
    patterns.push(
      /让\s*([A-Za-z][A-Za-z0-9_-]{1,39}|[\u4e00-\u9fa5]{1,6})\s*(?:独立)?(?:复核|审查|评审|检查|测试)/,
    );
    patterns.push(/([A-Za-z][A-Za-z0-9_-]{1,39})\s*(?:独立)?(?:复核|审查|评审|测试)/);
  }
  if (implement) {
    patterns.push(/让\s*([A-Za-z][A-Za-z0-9_-]{1,39})\s*(?:实现|执行|写|做)/);
  }
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const token = m[1];
    const item = findRosterByName(roster, token);
    if (item) return { item, token, resolved: true };
    return { item: null, token, resolved: false };
  }
  return null;
}

function parseRounds(prompt, fallback = 2) {
  const m = /(?:讨论|辩论|圆桌|迭代|最多改?|改)?\s*([一二两三四五12345])\s*轮/.exec(String(prompt || ''));
  if (!m) return fallback;
  const n = cnToInt(m[1]);
  return Number.isFinite(n) ? Math.max(1, Math.min(5, n)) : fallback;
}

function parseMaxRevisions(prompt, fallback = 1) {
  const m = /最多?改?\s*([一二两三四五0-9])\s*轮/.exec(String(prompt || ''));
  if (!m) return fallback;
  const n = cnToInt(m[1]);
  return Number.isFinite(n) ? Math.max(1, Math.min(3, n === 0 ? 1 : n)) : fallback;
}

function parseConsensus(prompt) {
  const text = String(prompt || '');
  if (/直到|until|收敛|达成后(?:停止|结束)/i.test(text)) return { strategy: 'until' };
  if (/投票|quorum|过半|够数/.test(text)) {
    const m = /([2-8])\s*(?:票|人同意|个同意)|quorum\s*([2-8])/i.exec(text);
    return { strategy: 'quorum', quorum: m ? Number(m[1] || m[2]) : 0 };
  }
  if (/裁判|judge/i.test(text)) return { strategy: 'judge' };
  return { strategy: 'all' };
}

function parseUntilField(prompt) {
  const m = /(?:字段|field)\s*[:：]?\s*([A-Za-z_][A-Za-z0-9_.-]{0,39})/i.exec(String(prompt || ''));
  return m ? m[1] : 'continue';
}

function scoreWhy(ctx, harnessId, base) {
  const score = Number(ctx?.scores?.[harnessId]?.score);
  if (Number.isFinite(score)) {
    return `${base}；评分建议（suggest，不改选择）${Math.round(score)}`.slice(0, 120);
  }
  return base;
}

function singleRule(ctx, { ruleId = 'single', mode = 'fast-path' } = {}) {
  const ranked = rankHarnesses(ctx);
  const harness = ranked[0]?.id || (ctx.harnessIds || [])[0] || '';
  const result = instantiateModule(
    'mod_single_task',
    {
      harnessId: harness,
      instruction: '',
      title: ctx.title || String(ctx.prompt || '').slice(0, 60),
    },
    ctx,
    'm1',
  );
  const reasons = [];
  if (ctx.harnessIds?.length)
    reasons.push({ code: 'user_named_harness', text: `使用你指定的执行者 ${harness}` });
  else if (harness) reasons.push({ code: 'file_scope', text: `按能力/评分自动选择执行者 ${harness}` });
  return {
    ruleId,
    mode,
    nodes: result.nodes,
    moduleIds: ['mod_single_task'],
    moduleId: 'mod_single_task',
    summary: harness ? `单任务委托给 ${harness}` : '单任务委托',
    reasons,
    warnings: makeWarnings(ctx, result.warnings || []),
    assignment: harness
      ? [
          {
            nodeId: 'm1_task',
            role: 'maker',
            harnessId: harness,
            why: ctx.harnessIds?.length ? '用户指定' : '能力命中；自动填充',
          },
        ]
      : [],
    estimates: null,
  };
}

export function singleTaskFallback(ctx, { ruleId = 'single', mode = 'fallback' } = {}) {
  return singleRule(ctx, { ruleId, mode });
}

function pickParticipants(ctx, ranked, excludeIds, count) {
  const pool = ranked.map((x) => x.id).filter((id) => !excludeIds.has(id));
  return pool.slice(0, Math.max(0, count));
}

function discussRule(ctx, mode) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const reviewHit = parseNamedPerson(ctx.prompt, activeRoster(ctx), { review: true });
  const unresolved = [];
  const reviewer = reviewHit?.item?.id || '';
  if (reviewHit && !reviewHit.resolved) {
    unresolved.push(reviewHit.token);
    ctx = { ...ctx, unresolvedText: `未找到 Harness「${reviewHit.token}」，已按能力自动选择` };
  }
  const exclude = new Set([reviewer].filter(Boolean));
  let participantIds = mentions.map((x) => x.id).filter((id) => !exclude.has(id));
  const wantedFromCount = /(两|二|三|四|2|3|4)\s*(?:人|位)/.exec(ctx.prompt || '');
  const wantCount = wantedFromCount ? Math.max(2, Math.min(5, cnToInt(wantedFromCount[1]))) : 3;
  if (participantIds.length < 2) {
    const extra = pickParticipants(
      ctx,
      ranked,
      new Set([...exclude, ...participantIds]),
      Math.max(2, wantCount) - participantIds.length,
    );
    participantIds = [...participantIds, ...extra];
  }
  participantIds = [...new Set(participantIds)].slice(0, 8);
  if (participantIds.length < 2) {
    return insufficientSingle(ctx, subsetInsufficientWarning(ctx));
  }
  const rounds = parseRounds(ctx.prompt, 2);
  const consensus = parseConsensus(ctx.prompt);
  if (consensus.strategy === 'quorum' && !consensus.quorum) {
    consensus.quorum = Math.min(participantIds.length, Math.max(2, Math.ceil(participantIds.length / 2) + 1));
  }
  const participants = participantIds.map((id, index) => ({
    harnessId: id,
    role: index === 0 ? 'proposer' : index === 1 ? 'red-team' : 'participant',
    name: '',
    promptOverride: '',
  }));
  // 若裁判策略，裁判独立于所有参与者：若没有独立 Harness 则降级为 all
  if (consensus.strategy === 'judge') {
    const used = new Set(participantIds);
    if (!ranked.some((h) => !used.has(h.id))) consensus.strategy = 'all';
  }
  const panel = instantiateModule(
    'mod_panel_discuss',
    {
      topic: String(ctx.prompt || '').slice(0, 500),
      participants,
      maxRounds: rounds,
      minRounds: 1,
      consensus: {
        strategy: consensus.strategy,
        quorum: consensus.quorum || 0,
        untilField: parseUntilField(ctx.prompt),
      },
      readKnowledge: true,
    },
    ctx,
    'm1',
  );
  const nodes = [...panel.nodes];
  const panelId = panel.nodes[0]?.id || 'm1_panel';
  const modules = ['mod_panel_discuss'];
  const assignment = participantIds.map((id, i) => ({
    nodeId: `${panelId}_r1_p${i + 1}`,
    role: participants[i].role,
    harnessId: id,
    why: scoreWhy(ctx, id, mentions.some((m) => m.id === id) ? '用户点名' : '能力/评分自动填充'),
  }));
  let lastDep = panelId;
  if (reviewer && reviewer !== participantIds[0]) {
    nodes.push({
      id: 'm2_review',
      kind: 'agent',
      title: '独立复核',
      description: '独立复核讨论产出的共识、分歧与证据引用，指出遗漏与风险，不改写讨论记录。',
      assignedHarness: reviewer,
      dependencies: [panelId],
      requires: ['review'],
    });
    modules.push('mod_review_revise');
    assignment.push({
      nodeId: 'm2_review',
      role: 'verifier',
      harnessId: reviewer,
      why: scoreWhy(ctx, reviewer, reviewHit?.resolved ? '用户点名' : '自动填充（与参与者独立）'),
    });
    lastDep = 'm2_review';
    nodes.push({
      id: 'm3_agg',
      kind: 'aggregate',
      title: '汇总主持',
      description: '',
      dependencies: [lastDep],
      params: {
        mode: 'all',
        synthesizerHarness: ranked.find((h) => h.id !== reviewer)?.id || participantIds[0],
        instruction: '汇总讨论共识、分歧、复核结论、未验证项与建议。',
        outputContract: ['summary', 'consensus', 'openQuestions'],
      },
    });
    modules.push('mod_plan_execute_summary');
    lastDep = 'm3_agg';
  }
  return {
    ruleId:
      mode === 'auto' && mentions.length === 0 && !reviewHit && !wantedFromCount
        ? 'discuss_auto'
        : 'discuss_rounds',
    mode: 'module',
    nodes,
    moduleIds: modules,
    moduleId: 'mod_panel_discuss',
    summary: `${participantIds.length} 人讨论 ${rounds} 轮（${consensus.strategy}）${reviewer ? '后独立复核并汇总' : ''}`,
    reasons: [
      { code: 'multi_participant', text: `参与者：${participantIds.join('、')}` },
      ...(reviewer ? [{ code: 'explicit_review', text: `独立复核：${reviewer}` }] : []),
    ],
    warnings: makeWarnings(ctx, [
      ...unresolved.map(() => 'token_unresolved'),
      ...(participantIds.some((id) => !mentions.some((m) => m.id === id)) ? ['harness_auto_filled'] : []),
      ...(panel.nodes.length * rounds > 16 && rounds > 3
        ? [{ code: 'panel_large', text: '讨论规模较大，预计调用次数较多' }]
        : []),
    ]),
    assignment,
    estimates: null,
  };
}

function parallelCompareRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const reviewHit = parseNamedPerson(ctx.prompt, activeRoster(ctx), { review: true });
  const exclude = new Set([reviewHit?.item?.id].filter(Boolean));
  let ids = mentions.map((x) => x.id).filter((id) => !exclude.has(id));
  const versionCount = /([两二三四])\s*版/.exec(ctx.prompt || '');
  const want = versionCount ? Math.min(4, Math.max(2, cnToInt(versionCount[1]) || 2)) : 2;
  if (ids.length < 2) {
    ids = [...ids, ...pickParticipants(ctx, ranked, new Set([...exclude, ...ids]), want - ids.length)];
  }
  ids = [...new Set(ids)].slice(0, 8);
  if (ids.length < 2) return insufficientSingle(ctx, subsetInsufficientWarning(ctx));
  const synthesizer = reviewHit?.item?.id || ranked.find((h) => !ids.includes(h.id))?.id || ids[0];
  const result = instantiateModule(
    'mod_parallel_compare',
    {
      participants: ids.map((id) => ({ harnessId: id })),
      mode: 'same',
      instruction: String(ctx.prompt || '').slice(0, 2000),
      synthesizerHarness: synthesizer,
    },
    ctx,
    'm1',
  );
  const unresolved = reviewHit && !reviewHit.resolved ? [reviewHit.token] : [];
  return {
    ruleId: 'parallel_compare',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_parallel_compare'],
    moduleId: 'mod_parallel_compare',
    summary: `${ids.length} 个执行者并行对比方案，由 ${synthesizer} 汇总`,
    reasons: [{ code: 'parallel_compare', text: `并行参与者：${ids.join('、')}` }],
    warnings: makeWarnings(
      {
        ...ctx,
        unresolvedText: unresolved.length ? `未找到 Harness「${unresolved[0]}」，已按能力自动选择` : '',
      },
      [
        ...unresolved.map(() => 'token_unresolved'),
        ...(ids.some((id) => !mentions.some((m) => m.id === id)) ? ['harness_auto_filled'] : []),
      ],
    ),
    assignment: [
      ...ids.map((id, i) => ({
        nodeId: `m1_parallel_p${i + 1}`,
        role: 'participant',
        harnessId: id,
        why: mentions.some((m) => m.id === id) ? '用户点名' : '自动填充',
      })),
      {
        nodeId: 'm1_parallel_agg',
        role: 'synthesizer',
        harnessId: synthesizer,
        why: reviewHit?.resolved ? '用户指定' : '评分/能力推荐',
      },
    ],
    estimates: null,
  };
}

function planExecuteRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const reviewHit = parseNamedPerson(ctx.prompt, activeRoster(ctx), { review: true });
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const exclude = new Set([reviewHit?.item?.id].filter(Boolean));
  let execIds = mentions.map((x) => x.id).filter((id) => !exclude.has(id));
  const planner = execIds.length
    ? ranked.find((h) => !exclude.has(h.id))?.id || ranked[0]?.id
    : ranked[0]?.id || '';
  if (!execIds.length) {
    execIds = ranked
      .map((h) => h.id)
      .filter((id) => !exclude.has(id))
      .slice(0, 2);
  }
  if (!execIds.length) return singleRule(ctx, { ruleId: 'single', mode: 'fast-path' });
  let reviewer = reviewHit?.item?.id || '';
  if (!reviewer) reviewer = ranked.find((h) => h.id !== planner && !execIds.includes(h.id))?.id || '';
  const result = instantiateModule(
    'mod_plan_execute_summary',
    {
      plannerHarness: planner,
      executors: execIds.map((id) => ({ harnessId: id })),
      reviewerHarness: reviewer,
      summarize: true,
      instruction: String(ctx.prompt || '').slice(0, 2000),
      synthesizerHarness: planner,
    },
    ctx,
    'm1',
  );
  const unresolved = reviewHit && !reviewHit.resolved ? [reviewHit.token] : [];
  return {
    ruleId: 'plan_parallel_review',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_plan_execute_summary'],
    moduleId: 'mod_plan_execute_summary',
    summary: `先规划，再并行执行，${reviewer ? `由 ${reviewer} 独立复核后` : ''}总结`,
    reasons: [
      { code: 'multi_step', text: '计划 → 执行 → 总结' },
      ...(reviewer ? [{ code: 'explicit_review', text: `复核者：${reviewer}` }] : []),
    ],
    warnings: makeWarnings(
      {
        ...ctx,
        unresolvedText: unresolved.length ? `未找到 Harness「${unresolved[0]}」，已按能力自动选择` : '',
      },
      [
        ...unresolved.map(() => 'token_unresolved'),
        ...(execIds.some((id) => !mentions.some((m) => m.id === id)) ? ['harness_auto_filled'] : []),
        ...(reviewer ? [] : ['planner_no_reviewer']),
      ],
    ),
    assignment: [
      { nodeId: 'm1_plan', role: 'lead', harnessId: planner, why: '能力/评分自动选择' },
      ...execIds.map((id, i) => ({
        nodeId: `m1_exec${i + 1}`,
        role: 'maker',
        harnessId: id,
        why: mentions.some((m) => m.id === id) ? '用户点名' : '自动填充',
      })),
      ...(reviewer
        ? [
            {
              nodeId: 'm1_review',
              role: 'verifier',
              harnessId: reviewer,
              why: reviewHit?.resolved ? '用户指定' : '与执行者不同的 Harness',
            },
          ]
        : []),
    ],
    estimates: null,
  };
}

function reviewRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const reviewHit = parseNamedPerson(ctx.prompt, activeRoster(ctx), { review: true });
  const maker = mentions[0]?.id || ranked[0]?.id || '';
  let reviewer = reviewHit?.item?.id || '';
  if (!reviewer) reviewer = ranked.find((h) => h.id !== maker)?.id || '';
  if (!reviewer && selectedHarnessIds(ctx).length) {
    return insufficientSingle(ctx, missingReviewerWarning(ctx));
  }
  const unresolved = reviewHit && !reviewHit.resolved ? [reviewHit.token] : [];
  const parsedRevisions = parseMaxRevisions(ctx.prompt, 1);
  const result = instantiateModule(
    'mod_review_revise',
    {
      targetInstruction: String(ctx.prompt || '').slice(0, 2000),
      makerHarness: maker,
      reviewerHarness: reviewer,
      maxRevisions: parsedRevisions,
      independence: 'different-harness',
      acceptance: `只评审实现节点自身产出是否满足该任务要求（不要把未执行的下游步骤/整段流程当作本节点缺失）：${String(ctx.prompt || '').slice(0, 300)}`,
    },
    ctx,
    'm1',
  );
  return {
    ruleId: 'review_loop',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_review_revise'],
    moduleId: 'mod_review_revise',
    summary: `${maker} 实现，${reviewer || '独立复核者'} 复核并最多修订 ${parsedRevisions} 轮`,
    reasons: [
      { code: 'explicit_review', text: `复核者：${reviewer || '自动选择'}` },
      { code: 'rounds_choice', text: `最多修订 ${parsedRevisions} 轮（来自指令/默认 1，上限 3）` },
    ],
    warnings: makeWarnings(
      {
        ...ctx,
        unresolvedText: unresolved.length ? `未找到 Harness「${unresolved[0]}」，已按能力自动选择` : '',
      },
      [
        ...unresolved.map(() => 'token_unresolved'),
        ...(reviewer ? [] : [{ code: 'harness_auto_filled', text: '只有一个可用 Harness，无法独立复核' }]),
      ],
    ),
    assignment: [
      {
        nodeId: 'm1_impl',
        role: 'maker',
        harnessId: maker,
        why: scoreWhy(ctx, maker, mentions.length ? '用户点名' : '能力/评分自动选择'),
      },
      ...(reviewer
        ? [
            {
              nodeId: 'm1_review',
              role: 'verifier',
              harnessId: reviewer,
              why: scoreWhy(
                ctx,
                reviewer,
                reviewHit?.resolved ? '用户指定' : '与 maker 不同的 Harness（独立性约束）',
              ),
            },
          ]
        : []),
    ],
    estimates: null,
  };
}

function testFixRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const fixer = mentions[0]?.id || ranked[0]?.id || '';
  const distinctVerifier = ranked.find((h) => h.id !== fixer)?.id || '';
  if (!distinctVerifier) return insufficientSingle(ctx, missingVerifierWarning(ctx));
  const verifier = distinctVerifier;
  const maxIterations = Math.max(1, Math.min(5, parseRounds(ctx.prompt, 2) || 2));
  const result = instantiateModule(
    'mod_test_fix_loop',
    {
      testInstruction: String(ctx.prompt || '').slice(0, 2000),
      maxIterations,
      fixerHarness: fixer,
      verifierHarness: verifier,
      instruction: String(ctx.prompt || '').slice(0, 2000),
      acceptance: 'PASS',
    },
    ctx,
    'm1',
  );
  return {
    ruleId: 'test_fix_loop',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_test_fix_loop', 'mod_review_revise'],
    moduleId: 'mod_test_fix_loop',
    summary: `测试-修复循环（最多 ${maxIterations} 轮，验证者 ${verifier || '自动'}，修复者 ${fixer || '自动'}）`,
    reasons: [
      { code: 'module_choice', text: '命中测试-修复循环模组：有界 loop + when 早停（PASS）' },
      { code: 'rounds_choice', text: `最多 ${maxIterations} 轮（默认 2，上限 5）` },
      { code: 'verifier_independent', text: '验证者优先选择与修复者不同的 Harness' },
    ],
    warnings: makeWarnings(ctx, []),
    assignment: [
      {
        nodeId: 'm1_loop_r1_fix',
        role: 'maker',
        harnessId: fixer,
        why: scoreWhy(ctx, fixer, mentions.length ? '用户点名' : '能力/评分自动选择'),
      },
      {
        nodeId: 'm1_loop_r1_test',
        role: 'verifier',
        harnessId: verifier,
        why: scoreWhy(ctx, verifier, '与修复者不同的验证者（独立性）'),
      },
    ],
    estimates: null,
  };
}

function researchRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const sources = (mentions.length ? mentions.map((m) => m.id) : ranked.map((h) => h.id)).slice(0, 6);
  if (!sources.length) return singleRule(ctx, { ruleId: 'single', mode: 'fast-path' });
  const synthesizer = ranked.find((h) => !sources.includes(h.id))?.id || sources[0];
  const result = instantiateModule(
    'mod_research_cite',
    {
      sources: sources.map((harnessId) => ({ harnessId })),
      requireCitations: true,
      topic: String(ctx.prompt || '').slice(0, 500),
      instruction: String(ctx.prompt || '').slice(0, 2000),
      synthesizerHarness: synthesizer,
    },
    ctx,
    'm1',
  );
  return {
    ruleId: 'research_cite',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_research_cite', 'mod_parallel_compare'],
    moduleId: 'mod_research_cite',
    summary: `${sources.length} 个来源并行调研并强制引用合成`,
    reasons: [
      { code: 'module_choice', text: '命中多来源调研+引用合成模组' },
      { code: 'citations_required', text: '要求每条关键结论带证据引用，不允许编造' },
    ],
    warnings: makeWarnings(ctx, []),
    assignment: [
      ...sources.map((id, index) => ({
        nodeId: `m1_research_p${index + 1}`,
        role: 'researcher',
        harnessId: id,
        why: scoreWhy(ctx, id, mentions.some((m) => m.id === id) ? '用户点名' : '能力/评分自动填充'),
      })),
      {
        nodeId: 'm1_research_agg',
        role: 'synthesizer',
        harnessId: synthesizer,
        why: scoreWhy(ctx, synthesizer, '合成者（独立于来源或评分推荐）'),
      },
    ],
    estimates: null,
  };
}

function approvalRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const harness = ranked[0]?.id || (ctx.harnessIds || [])[0] || '';
  const promptText = String(ctx.prompt || '')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  const result = instantiateModule(
    'mod_approval_flow',
    {
      prompt: '请确认是否继续执行该任务',
      timeoutMs: 1800000,
      onTimeout: 'cancel',
      instruction: String(ctx.prompt || '').slice(0, 2000),
      harnessId: harness,
      title: `确认后执行：${promptText || '任务'}`.slice(0, 60),
    },
    ctx,
    'm1',
  );
  return {
    ruleId: 'approval_flow',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_approval_flow', 'mod_approval_gate', 'mod_single_task'],
    moduleId: 'mod_approval_flow',
    summary: `先人工确认（超时取消），再由 ${harness || '自动执行者'} 执行`,
    reasons: [
      { code: 'module_choice', text: '命中人工确认闸门：确认前不执行任务' },
      { code: 'timeout_choice', text: '默认等待 30 分钟，超时按 cancel 处理，不伪造批准' },
    ],
    warnings: makeWarnings(ctx, []),
    assignment: harness
      ? [
          {
            nodeId: 'm1_task',
            role: 'maker',
            harnessId: harness,
            why: scoreWhy(ctx, harness, '用户指定/能力评分'),
          },
        ]
      : [],
    estimates: null,
  };
}

function fanoutRule(ctx) {
  const ranked = rankHarnesses(ctx);
  const mentions = mentionsInOrder(ctx.prompt, activeRoster(ctx));
  const participants = (
    mentions.length
      ? mentions.map((m) => ({ harnessId: m.id }))
      : ranked.slice(0, 3).map((h) => ({ harnessId: h.id }))
  ).slice(0, 8);
  const items = [];
  const listMatch = /\[([^\]]{1,400})\]/.exec(String(ctx.prompt || ''));
  if (listMatch) {
    for (const part of listMatch[1]
      .split(/[,，\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 16)) {
      items.push(part.slice(0, 200));
    }
  }
  const result = instantiateModule(
    'mod_fanout_map',
    {
      participants: items.length ? [] : participants,
      items,
      itemVar: 'item',
      maxItems: Math.max(1, Math.min(16, items.length || participants.length || 8)),
      instruction: String(ctx.prompt || '').slice(0, 2000),
    },
    ctx,
    'm1',
  );
  return {
    ruleId: 'fanout_map',
    mode: 'module',
    nodes: result.nodes,
    moduleIds: ['mod_fanout_map'],
    moduleId: 'mod_fanout_map',
    summary: items.length
      ? `按列表并行展开 ${items.length} 项（有界 ≤16）`
      : `按参与者并行展开 ${participants.length} 项`,
    reasons: [{ code: 'module_choice', text: '命中 fan-out/map 模组：展开为普通并行任务' }],
    warnings: makeWarnings(ctx, []),
    assignment: participants.slice(0, 4).map((p, i) => ({
      nodeId: `m1_fanout_i${i + 1}`,
      role: 'participant',
      harnessId: p.harnessId,
      why: scoreWhy(ctx, p.harnessId, '并行展开参与者'),
    })),
    estimates: null,
  };
}

/**
 * 确定性规则快路径：按具体程度依次匹配，命中即返回。
 */
export function selectRule(ctx, { planMode = 'auto' } = {}) {
  const prompt = String(ctx.prompt || '');
  if (planMode === 'single') return singleRule(ctx, { ruleId: 'single', mode: 'fast-path' });
  const hasDiscuss = /讨论|圆桌|辩论|共识|投票|discuss|debate|consensus|round\s*table/i.test(prompt);
  const hasReview = /复核|审查|评审|挑错|独立测试|verify|review|audit/i.test(prompt);
  const hasPlan =
    /先.*(?:计划|方案|规划)|规划.*执行|计划.*执行|plan/i.test(prompt) &&
    /再|然后|执行|实现|总结|then/i.test(prompt);
  const hasParallel = /并行|对比|比较|两版|多版|alternative|parallel|compare/i.test(prompt);
  const hasReviewLoop = /最多?改?\s*[一二两三四五0-9]\s*轮|修订|复核|审查|评审|独立测试|review|verify/i.test(
    prompt,
  );
  const hasTestFix =
    /(?:测试|验证).{0,8}(?:修复|修正)|(?:修复|修正).{0,8}(?:测试|验证)|测试修复|test[-\s]?fix/i.test(
      prompt,
    ) && /(?:测试|验证|修复|通过|PASS)/i.test(prompt);
  const hasResearch =
    /调研|研究|多来源|research|引用合成|文献综述/i.test(prompt) &&
    /(?:调研|研究|多来源|research|引用|合成|来源)/i.test(prompt);
  const hasApproval = /人工确认|审批|approval/i.test(prompt);
  const hasFanout = /fan[-\s]?out|并行映射|映射并行|逐项并行|按列表并行/i.test(prompt);
  if (hasDiscuss) return discussRule(ctx, 'auto');
  if (hasTestFix) return testFixRule(ctx);
  if (hasApproval) return approvalRule(ctx);
  if (hasResearch) return researchRule(ctx);
  if (hasFanout) return fanoutRule(ctx);
  if (hasPlan && (hasParallel || hasReview || hasReviewLoop)) return planExecuteRule(ctx);
  if (hasParallel) return parallelCompareRule(ctx);
  if (hasReviewLoop && hasReview) return reviewRule(ctx);
  if (hasPlan) return planExecuteRule(ctx);
  return singleRule(ctx, { ruleId: 'single', mode: 'fast-path' });
}

export { singleRule as buildSingleRule, makeWarnings };
