/* icolink · 单步收尾
   一步跑完之后要做的四件事：把产出收进知识空间、记账、给黑板贴状态、
   把结果（含失败分类）落盘，然后把这一份结果交回调用方。

   这段不碰取消信号与控制器——那些属于 #runStep 的排队与执行阶段，
   所以它可以单独成文件：读到的都是这一步自己的结果，写出去的也只有这一条记录。 */

import { classifyFailure } from '../task-graph/errors.js';
import { STATES, boardStatusOf } from '../status.js';
import { nowIso } from '../util.js';
import { persistStepRaw } from '../raw-store.js';
import { normalizeStepUsage } from '../usage-normalize.js';

/**
 * @param {object} deps
 * @param {string} deps.runId
 * @param {object} deps.step                建 step 时的记录
 * @param {object} deps.harness
 * @param {string} deps.taskId              对应任务（可为空）
 * @param {string} deps.label
 * @param {object} deps.result              执行器返回（state/exitCode/error/durationMs/…）
 * @param {string} deps.stderrText          单独留存的 stderr（失败分类要用）
 * @param {object} deps.store
 * @param {object|null} deps.board
 * @param {object|null} deps.budget
 * @param {(entry:object)=>void} deps.collectKnowledge
 * @param {()=>void} deps.syncBudget
 * @param {(verdict:object)=>void} deps.stopForBudget
 */
// eslint-disable-next-line complexity -- 单步收尾的预算/失败分类/落盘字段线性组装。
export function finishStep({
  runId,
  step,
  harness,
  taskId,
  label,
  result,
  stderrText,
  store,
  board,
  budget,
  usageApplied = null,
  collectKnowledge,
  syncBudget,
  stopForBudget,
}) {
  // 先把这一步说了什么收进知识空间，再记预算：collect 只做内存操作，
  // 放在预算判定之前，被预算截断的那一刻也仍然留下它已经产出的事实。
  collectKnowledge({ harness, taskId, label, result, step });
  if (budget) {
    budget.noteStep({
      durationMs: result.durationMs,
      outputChars: String(result.output || '').length,
      harnessId: harness.id,
    });
    // Harness 回报的 token / 费用（DSH --json、WorkBuddy result、Codex/Aider 页脚等）
    // 累进这次运行的账。中途熔断按增量实时入账过，这里只补尚未入账的剩余部分：
    // 否则同一份累计快照会在步骤结束时被再加一遍。
    if (result.usage) {
      const rawUsage = result.usage;
      const usage = normalizeStepUsage(rawUsage);
      let tokens = usage.tokens;
      let costUsd = usage.costUsd;
      if (usageApplied && typeof usageApplied === 'object') {
        // 中途熔断按增量实时入账过，这里只补尚未入账的剩余部分；
        // 流式守卫从未上报过（seen=false）时保留完整值（含真实 0）。
        if (tokens !== null) {
          const tokensSeen =
            typeof usageApplied.tokensSeen === 'boolean'
              ? usageApplied.tokensSeen
              : Number(usageApplied.tokens) > 0;
          const applied = Number.isFinite(Number(usageApplied.tokens)) ? Number(usageApplied.tokens) : 0;
          if (tokensSeen) {
            const remainder = Math.max(0, Math.round(tokens) - Math.round(applied));
            tokens = remainder > 0 ? remainder : null;
          }
        }
        if (costUsd !== null) {
          const costSeen =
            typeof usageApplied.costSeen === 'boolean'
              ? usageApplied.costSeen
              : Number(usageApplied.costUsd) > 0;
          const applied = Number.isFinite(Number(usageApplied.costUsd)) ? Number(usageApplied.costUsd) : 0;
          if (costSeen) {
            const remainder = Math.max(0, Number((costUsd - applied).toFixed(6)));
            costUsd = remainder > 0 ? remainder : null;
          }
        }
      }
      if (!usageApplied || tokens !== null || costUsd !== null) {
        budget.addUsage({
          ...rawUsage,
          tokens,
          costUsd,
          source: usage.tokensSource,
          costSource: usage.costSource,
          note: typeof rawUsage.note === 'string' ? rawUsage.note : '',
          costNote: typeof rawUsage.costNote === 'string' ? rawUsage.costNote : '',
        });
      }
    }
    syncBudget();
    // 只在「步前闸门」判是不够的：广播模式下所有任务同时开跑，没有下一个
    // 闸门可等，输出超限就永远没人发现。所以跑完立刻再判一次。
    // 这里只处理 stop：`pause` 需要一个明确的等待点，交给下一个闸门；
    // 而 `degrade` 只是不再开新活，不需要打断眼前的这一步。
    // 流式守卫已经落过 stop 决定（并排了运行级停止）时只同步快照，避免重复结算。
    const decisionBefore = budget.decision;
    const verdictNow = budget.evaluate();
    if (verdictNow.action === 'stop' && decisionBefore?.action !== 'stop') stopForBudget(verdictNow);
  }
  board?.markStatus(runId, step.id, boardStatusOf(result.state, result.reason));
  // 失败时把分类一起落盘：界面能直接说「鉴权失败，检查密钥」，
  // 而不是把整段原始报文丢给用户去读。取消不是失败，不分类。
  const failure =
    result.state === STATES.FAILED || result.state === STATES.TIMED_OUT
      ? classifyFailure({
          error: result.error,
          reason: result.reason,
          // CLI 的报错在 stderr 里，不在 error 里（后者只有「进程退出码 N」）。
          stderr: stderrText || result.stderr,
          output: result.output,
          status: result.state === STATES.TIMED_OUT ? 'timeout' : '',
        })
      : null;
  // P0-1 / P0-2：先写独立原始输出 sidecar，再把结构化标记与原 stderr 留档元数据
  // 写进 step 记录（原始正文不进运行记录与公开快照）。
  // P2-5：输出超过展示软上限但步骤继续完成时，把截断/落盘元数据写进 step（不带溢出正文）。
  const outputLimit =
    result.outputLimit && typeof result.outputLimit === 'object' ? result.outputLimit : null;
  const rawMeta = persistStepRaw(store, runId, step.id, result);
  store.updateStep(runId, step.id, {
    state: result.state,
    exitCode: result.exitCode,
    error: result.error,
    failure,
    // 结构化原因一路带到持久化记录里：前端和排查都不该靠截 error 文案。
    reason: result.reason || '',
    durationMs: result.durationMs,
    // 步骤级用量三态：只有 Harness 回报才记 measured/estimated，否则保持 unknown。
    usage: normalizeStepUsage(result.usage),
    truncated: result.truncated,
    stdinMode: result.stdinMode,
    // A-407：这一步到底隔离没有、用的什么机制、可写到哪。
    sandbox: result.sandbox || null,
    // A-407：这一步的资源上限（内存 / 进程数 / CPU）。
    limits: result.limits || null,
    ...rawMeta,
    ...(outputLimit
      ? {
          outputLimitChars: Number(outputLimit.limitChars) || 0,
          outputSpilledChars: Number(outputLimit.spilledChars) || 0,
          outputSpillSaved: outputLimit.spillSaved === true,
          outputSpillTruncated: outputLimit.spillTruncated === true,
        }
      : {}),
    endedAt: nowIso(),
  });
  // stderr 一并带回去：任务图的重试判定也要用它，否则同一次失败会被
  // 判成两种结论（界面说鉴权、执行器说未知）。原始输出正文（raw / filtering）只走
  // sidecar，不随返回值扩散给后续 spreads。
  const {
    raw: _raw,
    filtering: _filtering,
    rawTruncated: _rawTruncated,
    stderrTruncated: _stderrTruncated,
    ...safeResult
  } = result;
  return { ...step, ...safeResult, stderr: stderrText || result.stderr || '' };
}
