/* eslint-disable complexity -- 自然语言改图规则（预算/超时/触发器/复核/轮数/讨论）。 */
import {
  parseNumberToken,
  cleanRef,
  clampInt,
  resolveNodeRef,
  harnessCatalog,
  resolveHarnessRef,
  ok,
  fail,
  ambiguous,
  lastAgentOf,
  findCompositeNode,
  nextId,
  parseRounds,
  parseTimeoutSec,
  buildParticipantsFromText,
} from './nl-helpers.js';

export function compileBudgetClause(text, draft) {
  const policyMap = {
    停止: 'stop',
    stop: 'stop',
    询问: 'ask',
    ask: 'ask',
    降级: 'degrade',
    degrade: 'degrade',
  };
  if (
    /(?:预算(?:去掉|取消|不限|清空|设为无|无限制)|(?:取消|去掉|清空|解除|放宽)预算(?:限制|上限)?)/.test(text)
  ) {
    return ok([{ op: 'updateBudget', budget: null }], '清空预算上限', 'budget_clear');
  }
  const policyMatch =
    /预算(?:策略|policy)?\s*(?:改成|改为|设为|设为|调整为|调成|用)?\s*(stop|ask|degrade|停止|询问|降级)/i.exec(
      text,
    );
  if (policyMatch && !/预算(?:最多|上限|不超过|放宽|提高|减半|翻倍|增加)/.test(text)) {
    return ok(
      [{ op: 'updateBudget', budget: { policy: policyMap[policyMatch[1].toLowerCase()] || policyMatch[1] } }],
      `预算策略改为 ${policyMap[policyMatch[1].toLowerCase()] || policyMatch[1]}`,
      'budget_policy',
    );
  }
  if (/预算(?:减半|减一半|减少一半)/.test(text)) {
    const limits = { ...(draft?.defaults?.budget?.limits || {}) };
    let touched = false;
    for (const key of [
      'maxCostUsd',
      'maxTokens',
      'maxDurationMs',
      'maxAgents',
      'maxConcurrent',
      'maxOutputChars',
    ]) {
      const value = Number(limits[key]);
      if (Number.isFinite(value) && value > 0) {
        limits[key] = Math.max(0.0001, Math.round(value * 0.5 * 1e6) / 1e6);
        touched = true;
      }
    }
    if (!touched) {
      return fail('patch_unsupported', '当前草稿没有可减半的预算上限，请先设置预算或直接说“预算最多 X”');
    }
    return ok(
      [{ op: 'updateBudget', budget: { policy: draft?.defaults?.budget?.policy || 'stop', limits } }],
      '预算减半',
      'budget_half',
    );
  }
  if (/预算(?:翻倍|加倍|提高一倍)/.test(text)) {
    const limits = { ...(draft?.defaults?.budget?.limits || {}) };
    let touched = false;
    for (const key of [
      'maxCostUsd',
      'maxTokens',
      'maxDurationMs',
      'maxAgents',
      'maxConcurrent',
      'maxOutputChars',
    ]) {
      const value = Number(limits[key]);
      if (Number.isFinite(value) && value > 0) {
        limits[key] = Math.round(value * 2 * 1e6) / 1e6;
        touched = true;
      }
    }
    if (!touched) return fail('patch_unsupported', '当前草稿没有可翻倍的预算上限');
    return ok(
      [{ op: 'updateBudget', budget: { policy: draft?.defaults?.budget?.policy || 'stop', limits } }],
      '预算翻倍',
      'budget_double',
    );
  }
  const numeric =
    /预算(?:最多|上限|不超过|限制为|设为|设为最多|改成|改为|调到|调整为|放宽到|提高到)?\s*[:：]?\s*([0-9]+(?:\.[0-9]+)?|[一二两三四五六七八九十]+)\s*(元|块|美元|usd|\$|token|tokens|个?代理|并发|次|agents?)?/i.exec(
      text,
    );
  if (numeric) {
    const n = parseNumberToken(numeric[1]);
    if (n === null || n < 0) return fail('patch_invalid', '预算数值不合法');
    const unit = String(numeric[2] || '').toLowerCase();
    const limits = { ...(draft?.defaults?.budget?.limits || {}) };
    let key = 'maxCostUsd';
    if (/token/.test(unit)) key = 'maxTokens';
    else if (/代理|agent/.test(unit)) key = 'maxAgents';
    else if (/并发/.test(unit)) key = 'maxConcurrent';
    else if (/次/.test(unit)) key = 'maxAgents';
    limits[key] = key === 'maxAgents' || key === 'maxConcurrent' ? Math.floor(n) : n;
    return ok(
      [{ op: 'updateBudget', budget: { policy: draft?.defaults?.budget?.policy || 'stop', limits } }],
      `设置预算 ${key}=${limits[key]}`,
      'budget_set',
    );
  }
  return null;
}

export function compileTimeoutClause(text, draft) {
  if (!/超时/.test(text)) return null;
  if (/超时(?:取消|不限|清零|去掉|关闭)/.test(text)) {
    return ok(
      [{ op: 'updateParams', scope: 'draft', params: { defaults: { timeoutSec: 0 } } }],
      '取消超时限制',
      'timeout_clear',
    );
  }
  if (/超时(?:减半|减一半)/.test(text)) {
    const cur = Number(draft?.defaults?.timeoutSec);
    if (!Number.isFinite(cur) || cur <= 0) return fail('patch_unsupported', '当前草稿没有可减半的超时设置');
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'draft',
          params: { defaults: { timeoutSec: clampInt(cur / 2, 10, 3600) } },
        },
      ],
      '超时减半',
      'timeout_half',
    );
  }
  const sec = parseTimeoutSec(text);
  if (sec !== null) {
    return ok(
      [{ op: 'updateParams', scope: 'draft', params: { defaults: { timeoutSec: sec } } }],
      `超时设为 ${sec} 秒`,
      'timeout_set',
    );
  }
  return fail('patch_unsupported', '请用“超时放宽到 N 分钟/秒”或“超时减半”');
}

export function compileTriggerClause(text, draft) {
  if (!/(触发器|trigger)/i.test(text)) return null;
  const hasTrigger = (draft?.graph?.tasks || []).some((t) => t.kind === 'trigger');
  if (/github/i.test(text)) {
    return fail('patch_invalid', 'GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准）', {
      reason: 'trigger_type_phase_gated',
    });
  }
  if (/(关闭|停用|禁用|disable)/i.test(text)) {
    if (!hasTrigger) {
      return fail('patch_unsupported', '当前草稿还没有触发器，请先说“加一个手动触发器”');
    }
    return ok([{ op: 'updateTrigger', trigger: { enabled: false } }], '关闭触发器', 'trigger_disable');
  }
  if (/(开启|启用|打开|enable)/i.test(text)) {
    if (!hasTrigger) {
      return fail('patch_unsupported', '当前草稿还没有触发器，请先说“加一个手动触发器”');
    }
    return ok([{ op: 'updateTrigger', trigger: { enabled: true } }], '开启触发器', 'trigger_enable');
  }
  if (/(定时|每天|每日|每周|每\s*\d+|schedule|cron)/i.test(text)) {
    const everySec = parseTriggerEverySec(text);
    return ok(
      [
        {
          op: 'updateTrigger',
          trigger: {
            type: 'schedule',
            enabled: true,
            schedule: { everySec: everySec || 900 },
          },
        },
      ],
      `设置定时触发器（每 ${everySec || 900} 秒）`,
      'trigger_schedule',
    );
  }
  if (/(文件|file)/i.test(text) && /(触发|监听|变化)/.test(text)) {
    const paths = [...text.matchAll(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}/g)].map((m) => m[0]).slice(0, 8);
    if (!paths.length) {
      return fail('patch_unsupported', '文件触发器需要写清监听路径，例如“监听 a.txt 变化触发”');
    }
    return ok(
      [{ op: 'updateTrigger', trigger: { type: 'file', enabled: true, files: { paths } } }],
      `设置文件触发器（${paths.join('、')}）`,
      'trigger_file',
    );
  }
  if (/(webhook|外部事件)/i.test(text)) {
    return ok(
      [{ op: 'updateTrigger', trigger: { type: 'webhook', enabled: true } }],
      '设置外部事件触发器',
      'trigger_webhook',
    );
  }
  if (/(运行完成|runcomplete|run_complete)/i.test(text)) {
    return ok(
      [{ op: 'updateTrigger', trigger: { type: 'runComplete', enabled: true } }],
      '设置运行完成触发器',
      'trigger_run_complete',
    );
  }
  if (/\bmcp\b/i.test(text) && /(触发|自动化)/i.test(text)) {
    return ok(
      [{ op: 'updateTrigger', trigger: { type: 'mcp', enabled: true } }],
      '设置 MCP 触发器',
      'trigger_mcp',
    );
  }
  if (/(加|添加|新增|增加|占位|add|设为主?动|手动触发)/i.test(text)) {
    return ok(
      [{ op: 'updateTrigger', trigger: { type: 'manual', enabled: false } }],
      '添加/更新手动触发器占位',
      'trigger_manual',
    );
  }
  return null;
}

function parseTriggerEverySec(text) {
  const minute = /每\s*(\d+)\s*分钟/.exec(text);
  if (minute) return Math.max(60, Math.min(604800, Number(minute[1]) * 60));
  const hour = /每\s*(\d+)\s*小时/.exec(text);
  if (hour) return Math.max(60, Math.min(604800, Number(hour[1]) * 3600));
  const second = /每\s*(\d+)\s*秒/.exec(text) || /every\s*(\d+)/i.exec(text);
  if (second) return Math.max(60, Math.min(604800, Number(second[1])));
  return 0;
}

export function compileReviewClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  // 去掉复核
  if (
    /(去掉|删掉|删除|取消|移除|不要).{0,4}(独立)?(复核|审查|验证)/.test(text) &&
    !/(换成|改为|改成)/.test(text)
  ) {
    const tasks = draft.graph?.tasks || [];
    const target = lastAgentOf(draft, selectedNodeId);
    const ops = [];
    const composites = tasks.filter(
      (t) =>
        (t.kind === 'review' &&
          (!target || t.params?.targetId === target.id || t.dependencies?.includes(target.id))) ||
        (t.kind === 'verify' && (!target || t.dependencies?.includes(target.id))),
    );
    if (target?.reviewer) {
      ops.push({
        op: 'updateNode',
        id: target.id,
        patch: {
          reviewer: null,
          reviewPolicy: {
            maxRevisions: 0,
            independence: target.reviewPolicy?.independence || 'different-harness',
            independenceExplicit: true,
          },
        },
      });
    }
    for (const comp of composites) ops.push({ op: 'removeNode', id: comp.id, cascade: true });
    if (!ops.length) return fail('patch_unsupported', '当前草稿没有找到可去掉的复核');
    return ok(ops, '去掉复核', 'review_remove');
  }
  // 让 X 复核 Y / 由 X 复核
  const targetReviewChange =
    /(?:把|将)?\s*(.+?)\s*的\s*(?:复核者?|审查者?|reviewer)\s*(?:换成|改为|改成|改用|设为)\s*(.+)$/i.exec(
      text,
    );
  if (targetReviewChange) {
    return compileReviewerChange(targetReviewChange[2], text, draft, {
      ...ctx,
      forcedTargetRef: targetReviewChange[1],
    });
  }
  const reviewerChange = /(?:复核者?|审查者?|reviewer)\s*(?:换成|改为|改成|改用|换成|用|设为)\s*(.+)$/i.exec(
    text,
  );
  if (reviewerChange) {
    return compileReviewerChange(reviewerChange[1], text, draft, ctx);
  }
  const letReview = /让\s*([@\w\u4e00-\u9fa5-]+)\s*(?:来|去|负责)?\s*(?:独立)?(?:复核|审查|验证)(.*)$/u.exec(
    text,
  );
  if (letReview) {
    const h = resolveHarnessRef(letReview[1], roster, harnessIds);
    if (!h.ok) return unknownHarness(letReview[1], h.candidates);
    let target;
    const rest = cleanRef(letReview[2] || '')
      .replace(/^(?:一下|节点|任务|步骤)/, '')
      .replace(/^后\s*(?:总结|汇总|收尾).*$/u, '')
      .trim();
    if (rest) {
      const r = resolveNodeRef(draft, rest, { selectedNodeId });
      if (!r.ok) return ambiguous(`不确定要复核哪个节点「${rest}」`, r.candidates);
      target = r.node;
    } else {
      target = lastAgentOf(draft, selectedNodeId);
    }
    if (!target || target.kind !== 'agent') return fail('patch_invalid', '复核目标必须是任务节点');
    return buildReviewOps(target, h.harnessId, text, draft, ctx, 'review_add');
  }
  // 加复核
  if (/(加|添加|增加|再加|补上?)(?:一步|一个|个)?\s*(?:独立)?(?:复核|审查|review)/i.test(text)) {
    let target = lastAgentOf(draft, selectedNodeId);
    const targetM =
      /(?:给|对|为|把)\s*(.+?)\s*(?:加|添加|增加|再加|补上?)(?:一步|一个|个)?\s*(?:独立)?(?:复核|审查)/.exec(
        text,
      ) ||
      /在\s*(.+?)\s*(?:后面|之后|后|上)\s*(?:加|添加|增加|再加|补上?)(?:一步|一个|个)?\s*(?:独立)?(?:复核|审查)/.exec(
        text,
      );
    if (targetM) {
      const r = resolveNodeRef(draft, targetM[1], { selectedNodeId });
      if (!r.ok) return ambiguous(`不确定给哪个节点加复核「${targetM[1]}」`, r.candidates);
      target = r.node;
    }
    if (!target || target.kind !== 'agent') return fail('patch_invalid', '复核目标必须是任务节点');
    let reviewer = '';
    const byM = /(?:让|由|交给)\s*([@\w\u4e00-\u9fa5-]+)\s*(?:来|去)?(?:独立)?(?:复核|审查)/.exec(text);
    if (byM) {
      const h = resolveHarnessRef(byM[1], roster, harnessIds);
      if (!h.ok) return unknownHarness(byM[1], h.candidates);
      reviewer = h.harnessId;
    } else if (!reviewer) {
      const catalog = harnessCatalog(roster, harnessIds);
      const alt = catalog.find((h) => h.id !== target.assignedHarness);
      reviewer = alt ? alt.id : '';
    }
    return buildReviewOps(target, reviewer, text, draft, ctx, 'review_add');
  }
  return null;
}

export function unknownHarness(raw, candidates) {
  return fail('patch_unknown_harness', `无法识别 Harness「${cleanRef(raw)}」`, {
    candidates: (candidates || []).map((h) => ({ harnessId: h.id || h.harnessId, name: h.name || h.id })),
  });
}

export function buildReviewOps(target, reviewer, text, draft, ctx, rule) {
  const independence = 'different-harness';
  if (reviewer && reviewer === target.assignedHarness && independence === 'different-harness') {
    return fail('review_not_independent', '复核者不能与被复核任务使用同一个 Harness');
  }
  const maxMatch = /(?:最多|修订|改)\s*([0-9一二两三四五六七八九十]+)\s*轮/.exec(text);
  const maxRevisions = maxMatch ? clampInt(parseNumberToken(maxMatch[1]) ?? 1, 0, 3) : 1;
  const existingReview = (draft.graph?.tasks || []).find(
    (t) => t.kind === 'review' && (t.params?.targetId === target.id || t.dependencies?.includes(target.id)),
  );
  if (target.reviewer) {
    if (reviewer && reviewer === target.reviewer) return ok([], '复核保持不变', rule);
    return ok(
      [
        {
          op: 'updateNode',
          id: target.id,
          patch: {
            reviewer,
            reviewPolicy: {
              maxRevisions,
              independence,
              independenceExplicit: true,
            },
          },
        },
      ],
      reviewer ? `把「${target.title || target.id}」的复核换成 ${reviewer}` : '更新复核设置',
      rule,
    );
  }
  if (existingReview) {
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: existingReview.id,
          params: { reviewerHarness: reviewer, maxRevisions, independence },
        },
      ],
      `更新复核块 ${existingReview.id}`,
      rule,
    );
  }
  if ((draft.graph?.tasks || []).some((t) => t.kind === 'verify' && t.dependencies?.includes(target.id))) {
    return fail('patch_unsupported', '该任务已有验证节点，请先移除后再加复核');
  }
  return ok(
    [
      {
        op: 'addReview',
        targetId: target.id,
        reviewerHarness: reviewer,
        maxRevisions,
        independence,
      },
    ],
    `给「${target.title || target.id}」加独立复核${reviewer ? `（${reviewer}）` : ''}`,
    rule,
  );
}

export function compileReviewerChange(rawReviewer, text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  const h = resolveHarnessRef(rawReviewer, roster, harnessIds);
  if (!h.ok) return unknownHarness(rawReviewer, h.candidates);
  const tasks = draft.graph?.tasks || [];
  let target = null;
  if (ctx.forcedTargetRef) {
    const r = resolveNodeRef(draft, ctx.forcedTargetRef, { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定哪个节点「${ctx.forcedTargetRef}」`, r.candidates);
    target = r.node;
  }
  if (!target) {
    const withReviewer = tasks.filter((t) => t.reviewer);
    const reviewComposite = tasks.filter((t) => t.kind === 'review');
    const verifyNodes = tasks.filter((t) => t.kind === 'verify');
    if (selectedNodeId) {
      const selected = tasks.find((t) => t.id === selectedNodeId);
      if (selected && (selected.reviewer || ['review', 'verify'].includes(selected.kind))) target = selected;
    }
    if (!target && withReviewer.length + reviewComposite.length + verifyNodes.length === 1) {
      target = withReviewer[0] || reviewComposite[0] || verifyNodes[0];
    }
    if (!target) {
      const candidates = [...withReviewer, ...reviewComposite, ...verifyNodes].slice(0, 8).map((n) => ({
        nodeId: n.id,
        title: n.title || n.id,
        kind: n.kind,
        score: 70,
      }));
      if (!candidates.length) {
        const fallback = lastAgentOf(draft, selectedNodeId);
        if (fallback) return buildReviewOps(fallback, h.harnessId, text, draft, ctx, 'reviewer_change');
        return fail('patch_unsupported', '当前草稿没有可修改复核的节点');
      }
      return ambiguous('有多个复核目标，请用 @节点 指定', candidates);
    }
  }
  if (target.kind === 'review') {
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: target.id,
          params: { reviewerHarness: h.harnessId },
        },
      ],
      `把复核块「${target.title || target.id}」的复核者换成 ${h.harnessId}`,
      'reviewer_change',
    );
  }
  if (target.kind === 'verify') {
    return ok(
      [{ op: 'updateNode', id: target.id, patch: { assignedHarness: h.harnessId } }],
      `把验证节点「${target.title || target.id}」的执行者换成 ${h.harnessId}`,
      'reviewer_change',
    );
  }
  if (target.reviewer) {
    if (h.harnessId === target.assignedHarness) {
      return fail('review_not_independent', '复核者不能与被复核任务使用同一个 Harness');
    }
    return ok(
      [
        {
          op: 'updateNode',
          id: target.id,
          patch: {
            reviewer: h.harnessId,
            reviewPolicy: {
              maxRevisions: Math.max(1, Number(target.reviewPolicy?.maxRevisions) || 1),
              independence: target.reviewPolicy?.independence || 'different-harness',
              independenceExplicit: true,
            },
          },
        },
      ],
      `把「${target.title || target.id}」的复核换成 ${h.harnessId}`,
      'reviewer_change',
    );
  }
  return buildReviewOps(target, h.harnessId, text, draft, ctx, 'reviewer_change');
}

export function compileRoundsClause(text, draft, ctx) {
  const { selectedNodeId } = ctx;
  // “加个讨论两轮/让 A 和 B 讨论两轮…”属于新增讨论，交给讨论规则处理。
  if (
    /(加|添加|新增|增加|让|新建|创建)/.test(text) &&
    /(讨论|圆桌|panel|辩论)/i.test(text) &&
    !/(轮数|改成|改为|调整|设为|从.+轮)/.test(text)
  ) {
    return null;
  }
  const removeRound = /(?:去掉|删掉|删除|不要)\s*第\s*([0-9一二两三四五六七八九十]+)\s*轮/.exec(text);
  if (removeRound) {
    const n = parseNumberToken(removeRound[1]);
    const found = findCompositeNode(draft, ['panel', 'loop'], { selectedNodeId });
    if (!found.ok) return ambiguous('有多个讨论/循环块，请先选中要改的块', found.candidates);
    if (!found.node) return fail('patch_unsupported', '当前草稿没有讨论或循环块');
    if (found.node.kind === 'loop') {
      return fail('patch_unsupported', '循环轮次不能单独删除，请说“把循环改成 N 次”');
    }
    const cur = Number(found.node.params?.maxRounds) || 2;
    if (n !== cur) {
      return fail('patch_unsupported', `只能去掉最后一轮；请说“把轮数改为 ${Math.max(1, cur - 1)}”`);
    }
    const next = clampInt(cur - 1, 1, 5);
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: found.node.id,
          params: { maxRounds: next, minRounds: Math.min(next, Number(found.node.params?.minRounds) || 1) },
        },
      ],
      `把「${found.node.title || found.node.id}」轮数改为 ${next}`,
      'panel_rounds',
    );
  }
  const changePair =
    /(?:从)?\s*([0-9一二两三四五六七八九十]+)\s*轮\s*(?:改成|改为|变成|换成|调成|调整为)\s*([0-9一二两三四五六七八九十]+)\s*轮/.exec(
      text,
    );
  const setRoundsM =
    /(?:最多|至少|改为|改成|设为|调整为|调到|调成|轮数(?:最多)?(?:改成|改为|设为|调成|为)?)\s*([0-9一二两三四五六七八九十]+)\s*轮/.exec(
      text,
    ) || /(?:讨论|辩论|圆桌|迭代|循环|重复)\s*([0-9一二两三四五六七八九十]+)\s*轮/.exec(text);
  const rawN = changePair ? changePair[2] : setRoundsM ? setRoundsM[1] : null;
  if (rawN !== null && /轮/.test(text)) {
    const parsed = parseNumberToken(rawN);
    if (parsed === null) return fail('patch_invalid', '轮数不合法');
    const prefer = /(迭代|循环|loop)/i.test(text) ? 'loop' : /(讨论|圆桌|panel)/i.test(text) ? 'panel' : '';
    const found = findCompositeNode(draft, ['panel', 'loop'], { selectedNodeId, prefer });
    if (!found.ok) return ambiguous('有多个讨论/循环块，请先选中要改的块', found.candidates);
    const warnings = [];
    const n = clampInt(parsed, 1, 5);
    if (n !== parsed) warnings.push({ code: 'value_clamped', text: `轮数已调整为 ${n}` });
    if (found.node) {
      if (found.node.kind === 'panel') {
        const minRounds = Math.min(n, Number(found.node.params?.minRounds) || 1);
        return ok(
          [
            {
              op: 'updateParams',
              scope: 'node',
              nodeId: found.node.id,
              params: { maxRounds: n, minRounds },
            },
          ],
          `把「${found.node.title || found.node.id}」轮数改为 ${n}`,
          'panel_rounds',
          warnings,
        );
      }
      const minIterations = Math.min(n, Number(found.node.params?.minIterations) || 1);
      return ok(
        [
          {
            op: 'updateParams',
            scope: 'node',
            nodeId: found.node.id,
            params: { maxIterations: n, minIterations },
          },
        ],
        `把「${found.node.title || found.node.id}」循环次数改为 ${n}`,
        'loop_rounds',
        warnings,
      );
    }
    if (/(讨论|辩论|圆桌|panel|循环|迭代|loop)/i.test(text)) {
      return fail('patch_unsupported', '当前草稿没有讨论或循环块，可先说“加个讨论/圆桌”或“包进迭代”');
    }
    return ok(
      [{ op: 'updateParams', scope: 'draft', params: { defaults: { rounds: n } } }],
      `默认轮数改为 ${n}`,
      'draft_rounds',
      warnings,
    );
  }
  if (/(找共识|达成一致|一致同意|全员一致|consensus)/i.test(text)) {
    const found = findCompositeNode(draft, ['panel'], { selectedNodeId });
    if (!found.ok) return ambiguous('有多个讨论块，请先选中要改的块', found.candidates);
    if (!found.node) return fail('patch_unsupported', '当前草稿没有讨论块');
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: found.node.id,
          params: { consensus: { strategy: 'all', quorum: 0, untilField: 'continue' } },
        },
      ],
      '讨论共识改为全员一致',
      'panel_consensus',
    );
  }
  if (/(投票|quorum|过半|够数|多数)/i.test(text)) {
    const found = findCompositeNode(draft, ['panel'], { selectedNodeId });
    if (!found.ok) return ambiguous('有多个讨论块，请先选中要改的块', found.candidates);
    if (!found.node) return fail('patch_unsupported', '当前草稿没有讨论块');
    const count = Array.isArray(found.node.params?.participants) ? found.node.params.participants.length : 2;
    const numM = /([0-9一二两三四五六七八九十]+)\s*(?:票|人|个)/.exec(text);
    const parsed = numM ? parseNumberToken(numM[1]) : null;
    const quorum = clampInt(parsed ?? Math.max(2, Math.ceil(count / 2)), 2, Math.max(2, count));
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: found.node.id,
          params: { consensus: { strategy: 'quorum', quorum, untilField: 'continue' } },
        },
      ],
      `讨论共识改为 quorum（${quorum} 人同意）`,
      'panel_consensus',
    );
  }
  if (/(裁判|judge)/i.test(text)) {
    const found = findCompositeNode(draft, ['panel'], { selectedNodeId });
    if (!found.ok) return ambiguous('有多个讨论块，请先选中要改的块', found.candidates);
    if (!found.node) return fail('patch_unsupported', '当前草稿没有讨论块');
    return ok(
      [
        {
          op: 'updateParams',
          scope: 'node',
          nodeId: found.node.id,
          params: { consensus: { strategy: 'judge', quorum: 0, untilField: 'continue' } },
        },
      ],
      '讨论共识改为裁判判定',
      'panel_consensus',
    );
  }
  return null;
}

export function compileDiscussionClause(text, draft, ctx) {
  const { selectedNodeId, roster, harnessIds } = ctx;
  const discussIntent = /(讨论|圆桌|panel|辩论|discuss)/i.test(text);
  if (!discussIntent) return null;
  // 不把“讨论轮数/共识”误当新增讨论
  if (/^(?:把|将)?\s*(?:讨论|圆桌)?\s*(?:轮数|最多|最多轮数|共识)/.test(text)) return null;
  if (
    !/(加|添加|新增|增加|来|搞|做|建|创建|让|在.+后)/.test(text) &&
    !/(讨论|圆桌).*(轮|共识)/.test(text) &&
    !/^(?:让|加|添加|新增|新建|创建)/.test(text)
  ) {
    return null;
  }
  const fromM = /在\s*(.+?)\s*(?:后面|之后|后)/.exec(text);
  let from = [];
  if (fromM) {
    const r = resolveNodeRef(draft, fromM[1], { selectedNodeId });
    if (!r.ok) return ambiguous(`不确定在哪个节点后加讨论「${fromM[1]}」`, r.candidates);
    from = [r.node.id];
  } else if (selectedNodeId && draft.graph.tasks?.some((t) => t.id === selectedNodeId)) {
    from = [selectedNodeId];
  }
  const participants = buildParticipantsFromText(text, draft, roster, harnessIds, {
    min: 2,
    max: 8,
    roles: true,
  });
  const rounds = parseRounds(text);
  const maxRounds = rounds === null ? 2 : clampInt(rounds, 1, 5);
  const topicM = /主题\s*[:：]?\s*(.+)$/.exec(text);
  const topic = (topicM ? topicM[1] : draft.prompt || text).toString().slice(0, 500);
  const warnings = [];
  if (participants.some((p) => !p.harnessId)) {
    warnings.push({ code: 'harness_auto_filled', text: '讨论参与者不足，将由规划器自动补足' });
  }
  const id = nextId(draft.graph.tasks || [], 'panel');
  return ok(
    [
      {
        op: 'addDiscussion',
        id,
        title: '讨论/圆桌',
        from,
        participants,
        topic,
        maxRounds,
        minRounds: Math.min(maxRounds, 1),
        consensus: { strategy: 'all', quorum: 0, untilField: 'continue' },
      },
    ],
    `添加讨论/圆桌（${participants.length} 位参与者，最多 ${maxRounds} 轮）`,
    'add_discussion',
    warnings,
  );
}
