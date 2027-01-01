/* icolink · 汇总的一次尝试（换人重试后真正跑的那一趟）
   每换一个人都会新建一条 synthesis 记录、一张黑板卡片，然后用**与普通步骤同一套**
   闸门去跑：拿槽位、过沙箱与资源上限、流式落盘、失败分类、引用校验。

   从 #attemptSynthesis 搬出来，依赖全部显式给出：
   store / board / controllers / acquireSlots / execute /
   effectiveHarness / envFor / secretsFor / verifyCrossProject /
   citationsFor / materials / sandboxPolicy(runId) / limitsPolicy(runId) / settings。

   递归只用于「严格引用模式再试一次」，所以返回的函数自己调用自己。

   注意：run 对象在排队前后会变（用户可能取消、状态可能从 RETRYING 回到
   RUNNING），所以每次都要重新取，不能提前缓存。 */

import { boardStatusOf, isTerminal, STATES } from '../status.js';
import { isAbortError } from './concurrency.js';
import { classifyFailure } from '../task-graph/errors.js';
import { fitPromptForArgv, stepTimeoutMs, synthPrompt } from './prompts.js';
import { nowIso } from '../util.js';
import { persistStepRaw } from '../raw-store.js';
import { normalizeStepUsage } from '../usage-normalize.js';

/**
 * @param {object} deps
 * @returns {(input:{author:object, usable:Array, task:string, attempt:number, sources?:Array, citationRetry?:boolean})=>Promise<object|null>}
 */
// eslint-disable-next-line max-lines-per-function -- 汇总尝试装配闭包依赖较多，集中一处便于核对接线。
export function createSynthesisAttempt(deps) {
  const {
    store,
    board,
    controllers,
    acquireSlots,
    execute,
    effectiveHarness,
    envFor,
    secretsFor,
    verifyCrossProject,
    citationsFor,
    materials,
    sandboxPolicy,
    limitsPolicy,
    settings,
    cwdGuard,
    spillPath = () => '',
    recordUsage = () => {},
    // P1-3 阶段 A1：汇总也是真实 CLI 调用，同样接入预算账本/流式守卫/超时夹紧。
    budgetOf = () => null,
    createUsageGuard = () => ({
      applied: { tokens: 0, costUsd: 0, tokensSeen: false, costSeen: false },
      guard: null,
    }),
    budgetGate = null,
    evaluateBudget = null,
    // 批次 6B：汇总开始前的插话检查点（返回 { section }；无插话为空串）。
    takeSteer = null,
  } = deps;
  const settingsNow = () => {
    const value = typeof settings === 'function' ? settings() : settings;
    return value && typeof value === 'object' ? value : {};
  };

  // eslint-disable-next-line max-lines-per-function -- 单次汇总尝试的完整生命周期集中在一处。
  const attempt = async ({
    runId,
    author,
    usable,
    task,
    attempt: tryIndex,
    sources = [],
    citationRetry = false,
  }) => {
    const synthesis = store.setSynthesis(runId, {
      harnessId: author.id,
      name: author.name,
      monogram: author.monogram,
      attempt: tryIndex,
    });
    if (!synthesis) return null;
    // 每换一次人都会在黑板里多一张「汇总」卡片。编号写进 label，否则并排三张
    // 文字完全一样，分不出哪张是跑空的第一次。
    board?.declare(runId, { ...synthesis, label: tryIndex > 1 ? `汇总（第 ${tryIndex} 次）` : '汇总' });

    const controller = new AbortController();
    controllers(runId).add(controller);
    // 汇总同样是一次真实的 CLI 调用，必须和普通步骤共用同一道 Harness
    // 闸门，否则「汇总」会和某个 worker 同时开两个会话。
    let releaseSlots;
    try {
      releaseSlots = await acquireSlots(author, controller.signal);
    } catch (error) {
      // 换人换到一半被取消：这一趟根本没跑，收成 CANCELLED 而不是失败，
      // 否则「取消」会被算进汇总失败清单，变成一次假的重试理由。
      if (!isAbortError(error)) throw error;
      store.updateSynthesis(runId, {
        state: STATES.CANCELLED,
        reason: 'cancelled_by_user',
        error: '已取消',
        endedAt: nowIso(),
      });
      board?.markStatus(runId, synthesis.id, 'cancelled');
      controllers(runId).delete(controller);
      return { state: STATES.CANCELLED, reason: 'cancelled_by_user', error: '已取消' };
    }
    try {
      const run = store.get(runId);
      if (!run || run.cancelled) {
        store.updateSynthesis(runId, {
          state: STATES.CANCELLED,
          reason: 'cancelled_by_user',
          error: '已取消',
          endedAt: nowIso(),
        });
        // 黑板条目也要收尾，否则它会永远停在「尚未开始」。
        board?.markStatus(runId, synthesis.id, 'cancelled');
        return { state: STATES.CANCELLED, reason: 'cancelled_by_user', error: '已取消' };
      }
      // 汇总前过预算闸门（错误/重试也会重新过）：stop 会提交取消，degrade
      // 不再执行汇总，ask 在这里挂起等授权；不能因为换了人重试绕过闸门。
      if (typeof budgetGate === 'function') {
        const gate = await budgetGate(runId);
        if (gate.action !== 'continue') {
          const degraded = gate.action === 'degrade';
          const reason = degraded ? 'budget_degraded' : 'budget_exceeded';
          const error = degraded ? '预算降级，未执行汇总' : '预算用尽，未执行汇总';
          store.updateSynthesis(runId, {
            state: STATES.CANCELLED,
            reason,
            error,
            endedAt: nowIso(),
          });
          board?.markStatus(runId, synthesis.id, 'cancelled');
          return { state: STATES.CANCELLED, reason, error, degraded };
        }
      }
      // 之前为了换人把 run 标成了 RETRYING；新一趟真的开跑了要回到 RUNNING，
      // 否则运行会一直显示「正在重试」直到结束。
      if (run.state === STATES.RETRYING) {
        store.updateRun(runId, { state: STATES.RUNNING, reason: 'synthesis_started' });
      }
      // 汇总也是一次真实 spawn：共享路径同样要在挂载前复核。放在标 RUNNING
      // 之前——复核失败时不该留下一条「运行中」的汇总记录。
      verifyCrossProject(runId);
      store.updateSynthesis(runId, { state: STATES.RUNNING, startedAt: nowIso() });
      board?.markStatus(runId, synthesis.id, 'running');
      // 批次 6B：汇总开始前消费排队插话；只注入汇总提示词，不改参与者产出。
      const takenSteer =
        typeof takeSteer === 'function'
          ? takeSteer(runId, { stepId: synthesis.id, checkpoint: 'synthesis' })
          : null;
      const steerSuffix = takenSteer?.section ? `\n\n${takenSteer.section}` : '';
      const rawPrompt =
        synthPrompt(task, usable, { sources, materials: store.get(runId)?.materials || [] }) +
        // A-408 严格引用模式：第一次没标来源，第二次把要求写在最后强调一遍。
        (citationRetry
          ? '\n\n## 引用要求（重要）\n本次带了输入材料。请在每条关键结论后用 [M1:行号] 或 [M1:起-止] 标注来源；无法定位的不要编，宁可写 [M1]。'
          : '') +
        // 插话段放在末尾，fitPromptForArgv 会优先保留它。
        steerSuffix;
      const budget = budgetOf(runId);
      const timeoutBase = stepTimeoutMs(run, author, settingsNow()?.defaultTimeoutMs);
      const usageCtx =
        typeof createUsageGuard === 'function'
          ? createUsageGuard(runId)
          : { applied: { tokens: 0, costUsd: 0, tokensSeen: false, costSeen: false }, guard: null };
      let result = await execute({
        harness: effectiveHarness(author, run),
        prompt: fitPromptForArgv(rawPrompt),
        cwd: run.cwd,
        // 汇总也是一次真实 spawn，必须与 worker 一样在启动前复核工作目录。
        cwdGuard: () => cwdGuard(runId),
        timeoutMs: budget ? budget.stepTimeoutMs(timeoutBase) : timeoutBase,
        signal: controller.signal,
        secrets: secretsFor(author),
        extraEnv: envFor(author),
        envPassthrough: author.envPassthrough || [],
        // 汇总是**另一次真实 CLI 调用**，必须和单步走同一份沙箱结论。
        // 漏了这一行，`required` 下 worker 被包住、汇总者裸跑——正好是
        // 「看起来隔离了」的反面。
        sandbox: sandboxPolicy(runId),
        // 资源上限同理：整次运行只结算一次策略，每一次真实 spawn（含汇总、
        // 汇总重试、换人重试）都要带同一份，否则 `required` 只约束了 worker。
        limitsPolicy: limitsPolicy(runId),
        maxOutputChars: settingsNow()?.stepOutputLimitChars,
        spillPath: spillPath(runId, synthesis.id),
        onChunk: (text, stream) => {
          store.appendSynthesis(runId, text, stream);
          // 思考过程不进黑板/不混入结论；只保留在汇总记录的 thinking 字段里。
          if (stream !== 'think') board?.append(runId, synthesis.id, text, stream);
        },
        onTool: (info) => store.recordToolCall(runId, synthesis.id, info),
        onUsage: usageCtx.guard || undefined,
      });
      if (
        result.state === STATES.CANCELLED &&
        result.reason === 'budget_paused' &&
        typeof budgetGate === 'function'
      ) {
        const gateAfterPause = await budgetGate(runId);
        if (gateAfterPause.action === 'stop') {
          const latest = store.get(runId);
          const userCancelled = latest?.cancelled === true && latest?.reason !== 'budget_exceeded';
          result = userCancelled
            ? { ...result, reason: 'cancelled_by_user', error: '已取消' }
            : { ...result, reason: 'budget_exceeded', error: '预算用尽，已停止' };
        }
      }
      // 流式守卫已经按增量入过账；这里只补剩余增量，避免重复累加。
      if (result.usage && typeof result.usage === 'object') {
        const raw = result.usage;
        const usage = normalizeStepUsage(raw);
        let tokens = usage.tokens;
        let costUsd = usage.costUsd;
        if (usageCtx.guard) {
          if (tokens !== null) {
            const tokensSeen =
              typeof usageCtx.applied?.tokensSeen === 'boolean'
                ? usageCtx.applied.tokensSeen
                : Number(usageCtx.applied?.tokens) > 0;
            const applied = Number.isFinite(Number(usageCtx.applied?.tokens))
              ? Number(usageCtx.applied.tokens)
              : 0;
            if (tokensSeen) {
              const remainder = Math.max(0, Math.round(tokens) - Math.round(applied));
              tokens = remainder > 0 ? remainder : null;
            }
          }
          if (costUsd !== null) {
            const costSeen =
              typeof usageCtx.applied?.costSeen === 'boolean'
                ? usageCtx.applied.costSeen
                : Number(usageCtx.applied?.costUsd) > 0;
            const applied = Number.isFinite(Number(usageCtx.applied?.costUsd))
              ? Number(usageCtx.applied.costUsd)
              : 0;
            if (costSeen) {
              const remainder = Math.max(0, Number((costUsd - applied).toFixed(6)));
              costUsd = remainder > 0 ? remainder : null;
            }
          }
        }
        if (!usageCtx.guard || tokens !== null || costUsd !== null) {
          recordUsage(runId, {
            ...raw,
            tokens,
            costUsd,
            source: usage.tokensSource,
            costSource: usage.costSource,
            note: typeof raw.note === 'string' ? raw.note : '',
            costNote: typeof raw.costNote === 'string' ? raw.costNote : '',
          });
        }
      }
      if (typeof evaluateBudget === 'function') evaluateBudget(runId);
      // 取消/终态代次守卫：execute 或引用校验期间运行被取消/进入终态时，
      // 迟到的 COMPLETED 结果不能覆盖取消备注，也不能把 synthesis 记成完成。
      // 真正取消与其它终态（超时/失败等）必须区分，不能一律记成用户取消。
      const stopStopped = () => {
        const latest = store.get(runId);
        const userCancelled = !latest || latest.cancelled === true || latest.state === STATES.CANCELLED;
        const budgetStopped = latest?.budget?.decision?.action === 'stop';
        const state = userCancelled ? STATES.CANCELLED : latest.state;
        const reason = budgetStopped
          ? 'budget_exceeded'
          : userCancelled
            ? 'cancelled_by_user'
            : latest.reason || 'run_terminal';
        const error = userCancelled ? latest.note || '已取消' : latest.note || '运行已结束';
        board?.markStatus(runId, synthesis.id, boardStatusOf(state, reason));
        store.updateSynthesis(runId, { state, reason, error, endedAt: nowIso() });
        return { state, reason, error };
      };
      const afterExecute = store.get(runId);
      if (!afterExecute || afterExecute.cancelled || isTerminal(afterExecute.state)) {
        return stopStopped();
      }
      // 失败分类必须在**这一步**算：`executeHarness` 的返回值里没有 failure，
      // 只把 result.failure 传下去永远是 null。汇总没有单独的 stderrText，
      // 只能靠 error 与 output 两项，粒度比单步粗，但比空着强。
      const synthesisFailure =
        result.state === STATES.COMPLETED
          ? null
          : classifyFailure({
              error: result.error,
              reason: result.reason,
              stderr: result.stderr || '',
              output: result.output,
              status: result.state === STATES.TIMED_OUT ? 'timeout' : '',
            });
      // A-408：结论里对材料的引用要能定位到具体行。无效引用也记下来并附原因
      // ——静默丢弃会让「结论可追溯」变成一句空话。引用校验可能读文件/算哈希，
      // 完成后再检查一次取消/终态，取消期间不得写 synthesis 或 note。
      let resolved = null;
      if (result.state === STATES.COMPLETED && String(result.output || '').trim()) {
        resolved = await citationsFor(runId, result.output);
      }
      const afterCitations = store.get(runId);
      if (!afterCitations || afterCitations.cancelled || isTerminal(afterCitations.state)) {
        return stopStopped();
      }
      board?.markStatus(runId, synthesis.id, boardStatusOf(result.state, result.reason));
      const rawMeta = persistStepRaw(store, runId, synthesis.id, result);
      store.updateSynthesis(runId, {
        state: result.state,
        exitCode: result.exitCode,
        error: result.error,
        // 结构化原因一路带到持久化记录里：前端和排查都不该靠截 error 文案。
        reason: result.reason || '',
        durationMs: result.durationMs,
        truncated: result.truncated,
        stdinMode: result.stdinMode,
        // 汇总是另一次真实调用：它有没有被沙箱包住，记录里必须能看出来。
        sandbox: result.sandbox || null,
        // 资源限制同样要落进记录：否则「汇总有没有被限住」只能靠读代码回答。
        limits: result.limits || null,
        failure: synthesisFailure,
        // 汇总也是真实调用：步骤级用量沿用同一套三态口径。
        usage: normalizeStepUsage(result.usage),
        ...rawMeta,
        ...(result.outputLimit && typeof result.outputLimit === 'object'
          ? {
              outputLimitChars: Number(result.outputLimit.limitChars) || 0,
              outputSpilledChars: Number(result.outputLimit.spilledChars) || 0,
              outputSpillSaved: result.outputLimit.spillSaved === true,
              outputSpillTruncated: result.outputLimit.spillTruncated === true,
            }
          : {}),
        endedAt: nowIso(),
      });
      if (resolved) {
        const citable = materials(runId).filter((item) => item.text);
        const policy = settingsNow().citationPolicy || 'warn';
        const hasValid = resolved.some((item) => item.valid);
        if (citable.length && !hasValid && policy !== 'off') {
          if (policy === 'strict' && !citationRetry) {
            // 严格模式：再跑一次并把要求写在提示词最后；**只重试一次**，
            // 不因为引用来回烧 token。重试前清掉本轮引用，避免第一轮无效
            // 引用在重试失败/无引用时残留下来冒充最终结论的证据。
            store.updateRun(runId, { citations: null });
            return attempt({
              runId,
              author,
              usable,
              task,
              attempt: tryIndex + 1,
              sources,
              citationRetry: true,
            });
          }
          const latestBeforeNote = store.get(runId);
          if (latestBeforeNote && !latestBeforeNote.cancelled && !isTerminal(latestBeforeNote.state)) {
            store.updateRun(runId, {
              note:
                policy === 'strict'
                  ? '严格引用模式下，结论仍未引用输入材料'
                  : '本次结论没有引用输入材料（设置里可改为严格模式）',
            });
          }
        }
      }
      return result;
    } finally {
      releaseSlots();
      controllers(runId).delete(controller);
    }
  };
  return attempt;
}
