/* icolink · 协作策略：广播与接力
   两种「一句话怎么分给大家」的走法。这里只写流程本身：谁先谁后、拿到什么上下文、
   什么情况下提前收尾。

   与外界的三件事都靠注入：
   - runStep(harness, options)  —— 真正跑一个参与者（并发、预算、落库都在那里面）
   - runSynthesis(...)          —— 汇总
   - onNote(text) / isCancelled() —— 给运行写一句说明、以及「用户是否已经停掉」

   这样策略可以脱离 Orchestrator 单独测试，也不会悄悄改运行状态。 */

import { buildTaskContext, resolveContextBudget } from '../context-budget.js';
import {
  STRATEGY_PROMPT_CAP,
  cleanStepOutput,
  relayPrompt,
  relaySegmentPrompt,
  relaySlots,
  roundtablePrompt,
  roundtableVerdict,
} from './prompts.js';
import { STATES, isTerminal } from '../status.js';

/**
 * 广播：同一句话同时发给所有人，可选的汇总在全部结束后进行。
 *
 * 失败不在这里处理：单个参与者失败会落在自己的 step 上，整体结果由调用方
 * 根据 steps 折算（部分完成也是完成）。
 */
export async function runBroadcast({
  harnesses,
  prompt,
  synthesize,
  synthesizer,
  runStep,
  runSynthesis,
  steerSection = '',
  steerAuto = true,
}) {
  // 批次 6B：整批广播共享一次检查点注入；没有插话时 options 形状与旧版一致。
  const steerOptions = {
    ...(steerSection ? { steerSection } : {}),
    ...(steerAuto === false ? { steerAuto: false } : {}),
  };
  const results = await Promise.all(
    harnesses.map((harness) => runStep(harness, { prompt, ...steerOptions })),
  );
  if (synthesize) await runSynthesis(synthesizer, results, prompt, harnesses);
  return results;
}

/**
 * 接力：上一棒的输出作为下一棒的上下文，空产出或失败即停。
 *
 * 位置由 relaySlots 一次算清，循环体里不再出现任何下标运算：
 * 「谁是最后一棒」是这里唯一容易写错的一行，别让它混在取 prompt、判空的逻辑里。
 */
export async function runRelay({ harnesses, prompt, segments = [], runStep, onNote, isCancelled }) {
  const usingSegments = Array.isArray(segments) && segments.length > 0;
  const slots = usingSegments
    ? segments
        .map((segment, index) => {
          const harness =
            segment?.harness ||
            (Array.isArray(harnesses) ? harnesses.find((item) => item.id === segment?.harnessId) : null);
          return harness ? { harness, segment, index, isLast: index === segments.length - 1 } : null;
        })
        .filter(Boolean)
    : relaySlots(harnesses);
  let previous = '';
  let previousName = '';
  let previousArtifacts = [];
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    const { harness, isLast } = slot;
    if (isCancelled()) return;
    const stepPrompt = usingSegments
      ? relaySegmentPrompt(prompt, slot.segment, {
          index,
          total: slots.length,
          isLast,
          previous: previous ? { output: previous, artifacts: previousArtifacts } : null,
          previousName,
        })
      : previous
        ? relayPrompt(prompt, previousName, previous)
        : prompt;
    const result = await runStep(harness, { prompt: stepPrompt, isLast });
    if (result.output && String(result.output).trim()) {
      previous = result.output;
      previousName = harness.name;
      previousArtifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
    } else if (result.reason === 'budget_exceeded' || result.reason === 'budget_degraded') {
      // 预算收口与「跑挂」不是一回事：前者是「不再往下派」，后者是「这一棒没成功」。
      // 都写成「没有产出」会让用户以为模型出了问题。stop 与 degrade 都要说清，
      // 但 degrade 的说明里不能出现「取消」。
      onNote(
        result.reason === 'budget_degraded'
          ? '预算用尽，已按降级策略用已有产出收尾（接力未跑完）'
          : '预算用尽，已按停止策略用已有产出收尾（接力未跑完）',
      );
      return;
    } else if (isTerminal(result.state) && result.state !== STATES.COMPLETED) {
      onNote(`${harness.name} 没有产出，接力在这里停下`, 'relay_empty', { name: harness.name });
      return;
    }
  }
}

/**
 * 圆桌：每轮把其他人上一轮的发言喂进来，让 Agent 互相回应而不是各写各的。
 * 全员给出 [共识] 时提前收束，避免为了跑满轮次而重复劳动。
 *
 * 预算三态在这里的落点：
 * - `stop` / `pause`：运行已经取消或挂起，既不从开新轮，也不做汇总；
 * - `degrade`：不再开新轮，但**保留已经跑出来的结果**交回汇总。
 *   汇总做不做由预算的降级计划（`skipSynthesis`）决定，策略层不替它决定——
 *   以前这里直接 return，等于把「用已有产出收尾」变成了「连收尾都省了」。
 */
export async function runRoundtable({
  harnesses,
  prompt,
  rounds,
  synthesize,
  synthesizer,
  settings,
  runStep,
  runSynthesis,
  budgetGate,
  noteRound,
  isCancelled,
  onNote,
  roles = [],
  consumeRoundSteer = null,
  finalizeRoundSteer = null,
}) {
  const roleByHarness = new Map();
  for (const roleSpec of Array.isArray(roles) ? roles : []) {
    if (!roleSpec || typeof roleSpec !== 'object') continue;
    const harnessId = typeof roleSpec.harnessId === 'string' ? roleSpec.harnessId.trim() : '';
    if (harnessId && !roleByHarness.has(harnessId)) roleByHarness.set(harnessId, roleSpec);
  }
  let lastResults = [];
  let degraded = false;
  for (let round = 1; round <= rounds; round += 1) {
    // 轮数是「已经开始的轮数」，在这一轮开跑前报，才能在开跑前就判超限。
    const budget = budgetGate ? { noteRound } : null;
    if (budget) {
      budget.noteRound(round);

      const gate = await budgetGate();
      if (gate.action !== 'continue') {
        if (gate.action !== 'degrade') return;
        degraded = true;
        break;
      }
    }
    const previous = lastResults;
    // 批次 6B：圆桌每轮开跑前消费一次排队插话，本轮所有参与者共享同一段。
    const roundSteer = typeof consumeRoundSteer === 'function' ? consumeRoundSteer(round) || null : null;
    const steerOptions =
      typeof consumeRoundSteer === 'function'
        ? { steerAuto: false, ...(roundSteer?.section ? { steerSection: roundSteer.section } : {}) }
        : {};
    let results = [];
    try {
      results = await Promise.all(
        harnesses.map((harness) => {
          const others = previous.filter(
            (item) => item.harnessId !== harness.id && String(item.output || '').trim(),
          );
          // 上一轮谁没吐字，要按人列出来。缺席的人只从名单里消失是不够的：
          // 模型会自己把空位补成「还有一位没说话」。
          const silent =
            round === 1
              ? []
              : harnesses
                  .filter(
                    (item) =>
                      item.id !== harness.id && !others.some((spoken) => spoken.harnessId === item.id),
                  )
                  .map((item) => item.name);
          // 上一轮的发言按这个 Harness 的输入预算组装：完全相同的输出只发一次，
          // 长文本压成首尾摘要，超出预算的部分不再重复注入（O-211）。
          const roundBudget = resolveContextBudget({
            harness,
            settings: settings,
          });
          // 上一轮发言摘要与本轮任务共用同一个策略上限：任务越长，摘要预算越小。
          const digestRoom = Math.max(1_000, STRATEGY_PROMPT_CAP - prompt.length - 1_500);
          const roundCtx =
            round === 1
              ? { text: '', stats: null }
              : buildTaskContext({
                  upstream: others.map((item) => ({
                    id: item.harnessId,
                    title: item.name,
                    output: cleanStepOutput(item.output),
                    artifacts: item.artifacts || [],
                  })),
                  budgetChars: Math.min(roundBudget.chars, digestRoom),
                });
          const roleSpec = roleByHarness.get(harness.id) || null;
          const stepPrompt =
            round === 1
              ? roleSpec
                ? roundtablePrompt(prompt, 1, [], [], '', roleSpec)
                : prompt
              : roundtablePrompt(prompt, round, others, silent, roundCtx.text || '', roleSpec);
          return runStep(harness, {
            prompt: stepPrompt,
            round,
            context: roundCtx.stats,
            // 真的有没有别人的发言，要作为事实传下去：roundtablePrompt 那边已经按
            // others 是否为空改了措辞，协作前言不能还在说「已经附在后面」。
            hasPeerOutput: others.length > 0,
            ...(roleSpec ? { roundtableRole: roleSpec } : {}),
            ...steerOptions,
          });
        }),
      );
    } finally {
      if (roundSteer?.ids?.length && typeof finalizeRoundSteer === 'function') {
        const firstStepId = (Array.isArray(results) ? results : []).find((item) => item?.id)?.id || '';
        finalizeRoundSteer(roundSteer, firstStepId);
      }
    }
    lastResults = results;

    const run = isCancelled();
    if (!run || run.cancelled) return;

    // 提前收束要三个条件同时成立：本轮所有参与者都真的跑完了、都有产出、
    // 最后一行的结论都是 [共识]。results 与本轮 harnesses 一一对应，所以
    // 「有人超时/空输出」会直接让 complete 为 false——以前分母只算有输出
    // 的人，缺席者反而让剩下的人更容易凑成「全员同意」。
    const complete = results.every(
      (item) => item.state === STATES.COMPLETED && String(item.output || '').trim(),
    );
    const unanimous = complete && results.every((item) => roundtableVerdict(item.output) === 'CONSENSUS');
    if (round < rounds && unanimous) {
      onNote(`第 ${round} 轮全员给出 [共识]，讨论提前结束`, 'roundtable_consensus', { round });
      break;
    }
  }
  // 降级发生在第一轮且没有任何产出时不做汇总：那只会把「预算用尽」的说明
  // 覆盖成「没有可汇总的有效产出」，用户反而看不出发生了什么。
  const nothingToWrapUp = degraded && lastResults.length === 0;
  if (synthesize && !nothingToWrapUp) {
    await runSynthesis(synthesizer, lastResults, prompt, harnesses);
  }
}
