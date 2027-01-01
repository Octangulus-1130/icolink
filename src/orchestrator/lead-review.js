/* icolink · lead 模式下的复核与质量评审
   两个「额外一次完整调用」的意图：
   - review：任务点名了 reviewer 时，找一位独立的人复核这一份产出；
   - qualityReview：用户显式打开时，让第一个人对整体结果做一次质量评审。

   两者都不是交付物，算进「有没有结果」会让汇总误判；但调用本身仍走 runStep，
   所以并发闸门、超时、取消、落盘与其它步骤一致。

   迁移说明：两段回调从 #lead 的 runGraph 选项里搬出来，依赖改成显式参数。 */

import {
  REVIEW_STATUS,
  buildReviewPrompt,
  candidateId,
  parseReview,
  selectReviewer,
} from '../task-graph/review.js';
import { buildQualityPrompt, parseQualityReview } from '../task-graph/quality.js';
import { buildContextSlice, contextRecordForSlice } from '../context-slice.js';
import { resolveContextBudget } from '../context-budget.js';
import { STATES } from '../status.js';

/** 把复核者选择结果整理成 verdict/记录共用的一组身份与策略字段。 */
function reviewMeta(selection) {
  return {
    executorId: selection.executorId || '',
    reviewerId: selection.reviewerId || '',
    executorHarnessId: selection.executorHarnessId || selection.executorId || '',
    reviewerHarnessId: selection.reviewerHarnessId || selection.reviewerId || '',
    executorProvider: selection.executorProvider || 'unknown',
    reviewerProvider: selection.reviewerProvider || 'unknown',
    executorFamily: selection.executorFamily || 'unknown',
    reviewerFamily: selection.reviewerFamily || 'unknown',
    executorModel: selection.executorModel || 'unknown',
    reviewerModel: selection.reviewerModel || 'unknown',
    policy: selection.policy || 'different-harness',
    independenceOk: selection.ok === true,
    requestedReviewer: selection.requestedReviewer || '',
    reasonCode: selection.reasonCode || '',
    checkerRole: 'checker',
  };
}

/** 没跑成 / 独立性不满足时统一返回明确的 UNREVIEWED 与失败原因。 */
function unreviewed(meta, reason) {
  return {
    status: REVIEW_STATUS.UNREVIEWED,
    issues: [],
    approvedArtifacts: [],
    criteria: [],
    summary: '',
    unverified: [],
    problems: [],
    raw: reason,
    reason,
    ...meta,
  };
}

/**
 * 独立复核。
 *
 * @param {object} deps
 * @param {Array} deps.roster        可参与的成员
 * @param {(harness:object, options:object)=>Promise<object>} deps.runStep
 * @returns {(task:object, ctx:object)=>Promise<object|null>}
 */
export function createTaskReviewer({ roster, runStep, settings = null, resolveCwd = null }) {
  return async (task, { executorId, previousReview, output, artifacts }) => {
    // 条件跳过（A-404）：任务根本没执行，占位输出不是「待复核的成果」。
    // 不挡住的话，验证节点会对「【已跳过】…」启动一次完整复核，复核不过
    // 还会把这条本来合法的跳过改成失败，连带下游全部阻塞。
    if (task.skipped === true) return null;
    if (!task.reviewer) return null;
    const selection = selectReviewer(task, roster, executorId);
    const meta = reviewMeta(selection);
    // 点名了要复核却挑不出满足独立性策略的人：这是「没审」，不是「不需要审」。
    // 返回 null 会让记录里连一条审查痕迹都没有，事后看不出这里被跳过；
    // 返回 UNREVIEWED 既能留痕，又不会被当成 PASS。
    if (!selection.reviewerId) {
      return unreviewed(meta, selection.reason || '没有独立的复核者');
    }
    const reviewer = (Array.isArray(roster) ? roster : []).find(
      (worker) => candidateId(worker) === selection.reviewerId,
    );
    if (!reviewer) return unreviewed(meta, `找不到复核者 ${selection.reviewerId}`);
    // 批次 6A：checker 切片只含任务原文/预期产出/产物清单/输出摘要，不含 maker 全上下文。
    const slice = buildContextSlice({
      role: 'checker',
      task,
      artifacts: Array.isArray(artifacts) ? artifacts : task.artifacts,
      output,
      harness: reviewer,
      settings,
    });
    const budget = resolveContextBudget({ harness: reviewer, settings });
    // 批次 7：复核写文件任务时切到该任务的隔离目录（由编排层校验根内），
    // 否则复核者只看得到基线旧/缺文件；非隔离/共享任务保持原 cwd 不变。
    const reviewCwd = typeof resolveCwd === 'function' ? resolveCwd(task) : '';
    const step = await runStep(reviewer, {
      prompt: buildReviewPrompt(task, { previousReview, output, artifacts }),
      role: 'checker',
      label: `复核 ${task.title}`.slice(0, 40),
      // 复核不是交付物：它不产出成果，算进「有没有结果」会让汇总误判。
      deliverable: false,
      taskId: task.id || '',
      context: contextRecordForSlice(slice, { budgetSource: budget.source }),
      ...(reviewCwd ? { cwd: reviewCwd } : {}),
    });
    if (step.state !== STATES.COMPLETED) {
      return {
        ...unreviewed(meta, step.error || step.note || '复核步骤未完成'),
        reasonCode: 'review_step_failed',
      };
    }
    const parsed = parseReview(step.output);
    const reason = (parsed.problems || []).join('；');
    return {
      ...parsed,
      ...meta,
      reason,
      ...(parsed.status === REVIEW_STATUS.UNREVIEWED
        ? {
            raw: reason || '复核输出不是合法 JSON',
            reasonCode: 'review_invalid_output',
          }
        : {}),
    };
  };
}

/**
 * 整体质量评审（O-208）。默认关闭，只有用户显式打开才会产生这个回调。
 *
 * @param {object} deps
 * @param {Array} deps.roster
 * @param {(harness:object, options:object)=>Promise<object>} deps.runStep
 * @returns {(summary:string)=>Promise<object|null>}
 */
export function createQualityReviewer({ roster, runStep, resolveCwd = null }) {
  return async (summary) => {
    const reviewer = roster[0];
    const reviewCwd = typeof resolveCwd === 'function' ? resolveCwd() : '';
    const step = await runStep(reviewer, {
      prompt: buildQualityPrompt(summary),
      role: 'verifier',
      label: '结果质量评审',
      deliverable: false,
      ...(reviewCwd ? { cwd: reviewCwd } : {}),
    });
    if (step.state !== STATES.COMPLETED) return null;
    return parseQualityReview(step.output);
  };
}
