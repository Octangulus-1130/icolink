/**
 * Planner 选择集合与警告文案（纯函数）。
 * 勾选非空时自动规划/补足只考虑勾选且在册可用的 Harness；未勾选才使用全部可用 roster。
 */

export const SUBSET_INSUFFICIENT_TEXT =
  '已选模型集合不足以组成并行/讨论，已降级为单任务；不会自动使用未勾选 Harness，可在计划卡手动改派。';
export const MISSING_REVIEWER_TEXT =
  '已选模型集合缺少独立复核所需的其他 Harness；未执行独立复核（不会同 Harness 自审），可在计划卡手动改派或勾选更多模型。';
export const MISSING_VERIFIER_TEXT =
  '已选模型集合缺少独立验证所需的其他 Harness；已降级为单任务（不会同 Harness 自验），可在计划卡手动改派或勾选更多模型。';

/** 用户显式勾选的非空集合（未勾选/空数组表示自动使用全部已探测可用 Harness）。 */
export function selectedHarnessIds(ctx) {
  return [...new Set((ctx?.harnessIds || []).filter((id) => typeof id === 'string' && id))];
}

/** 自动规划/补足可用的 Harness：勾选集合非空时只取勾选且在册可用的；否则取全部可用。 */
export function activeRoster(ctx) {
  const selected = new Set(selectedHarnessIds(ctx));
  const roster = Array.isArray(ctx?.roster) ? ctx.roster : [];
  return roster.filter(
    (item) =>
      item &&
      item.id &&
      item.detected !== false &&
      item.enabled !== false &&
      (!selected.size || selected.has(item.id)),
  );
}

export function subsetInsufficientWarning(ctx) {
  return selectedHarnessIds(ctx).length
    ? { code: 'selected_subset_insufficient', text: SUBSET_INSUFFICIENT_TEXT }
    : null;
}

export function missingReviewerWarning(ctx) {
  return selectedHarnessIds(ctx).length
    ? { code: 'selected_subset_missing_reviewer', text: MISSING_REVIEWER_TEXT }
    : {
        code: 'planner_no_reviewer',
        text: '没有找到与被复核任务不同的独立复核者；已省略独立复核（不会同 Harness 自审），可手动改派。',
      };
}

export function missingVerifierWarning(ctx) {
  return selectedHarnessIds(ctx).length
    ? { code: 'selected_subset_missing_verifier', text: MISSING_VERIFIER_TEXT }
    : {
        code: 'planner_no_verifier',
        text: '没有找到与修复者不同的独立验证者；已省略独立验证（不会同 Harness 自验），可手动改派。',
      };
}

function warningForCode(ctx, item) {
  if (item === 'token_unresolved') {
    return {
      code: 'token_unresolved',
      text: ctx.unresolvedText || '未找到指定 Harness，已按能力自动选择',
    };
  }
  if (item === 'harness_auto_filled') {
    return { code: 'harness_auto_filled', text: '参与者未全部指定，已按能力自动补足' };
  }
  if (item === 'value_clamped') {
    return { code: 'value_clamped', text: '参数超出范围，已自动调整' };
  }
  if (item === 'planner_no_reviewer' || item === 'selected_subset_missing_reviewer') {
    return missingReviewerWarning(ctx);
  }
  if (item === 'planner_no_verifier' || item === 'selected_subset_missing_verifier') {
    return missingVerifierWarning(ctx);
  }
  if (item === 'selected_subset_insufficient') return subsetInsufficientWarning(ctx);
  return { code: 'planner_warning', text: String(item).slice(0, 200) };
}

export function makeWarnings(ctx, warnCodes) {
  const out = [];
  for (const item of warnCodes) {
    if (!item) continue;
    if (typeof item === 'string') {
      const warning = warningForCode(ctx, item);
      if (warning) out.push(warning);
    } else if (item && item.code) out.push(item);
  }
  return out;
}
