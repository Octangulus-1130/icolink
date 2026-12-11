/* icolink · 协作策略：广播与接力
   两种「一句话怎么分给大家」的走法。这里只写流程本身：谁先谁后、拿到什么上下文、
   什么情况下提前收尾。

   与外界的三件事都靠注入：
   - runStep(harness, options)  —— 真正跑一个参与者（并发、预算、落库都在那里面）
   - runSynthesis(...)          —— 汇总
   - onNote(text) / isCancelled() —— 给运行写一句说明、以及「用户是否已经停掉」

   这样策略可以脱离 Orchestrator 单独测试，也不会悄悄改运行状态。 */

import { relayPrompt, relaySlots } from './prompts.js';
import { STATES, isTerminal } from '../status.js';

/**
 * 广播：同一句话同时发给所有人，可选的汇总在全部结束后进行。
 *
 * 失败不在这里处理：单个参与者失败会落在自己的 step 上，整体结果由调用方
 * 根据 steps 折算（部分完成也是完成）。
 */
export async function runBroadcast({ harnesses, prompt, synthesize, synthesizer, runStep, runSynthesis }) {
  const results = await Promise.all(harnesses.map((harness) => runStep(harness, { prompt })));
  if (synthesize) await runSynthesis(synthesizer, results, prompt, harnesses);
  return results;
}

/**
 * 接力：上一棒的输出作为下一棒的上下文，空产出或失败即停。
 *
 * 位置由 relaySlots 一次算清，循环体里不再出现任何下标运算：
 * 「谁是最后一棒」是这里唯一容易写错的一行，别让它混在取 prompt、判空的逻辑里。
 */
export async function runRelay({ harnesses, prompt, runStep, onNote, isCancelled }) {
  let previous = '';
  let previousName = '';
  for (const { harness, isLast } of relaySlots(harnesses)) {
    if (isCancelled()) return;
    const stepPrompt = previous ? relayPrompt(prompt, previousName, previous) : prompt;
    const result = await runStep(harness, { prompt: stepPrompt, isLast });
    if (result.output && String(result.output).trim()) {
      previous = result.output;
      previousName = harness.name;
    } else if (result.reason === 'budget_exceeded') {
      // 预算收口与「跑挂」不是一回事：前者是「不再往下派」，后者是「这一棒没成功」。
      // 都写成「没有产出」会让用户以为模型出了问题。
      onNote('预算用尽，已按降级策略用已有产出收尾（接力未跑完）');
      return;
    } else if (isTerminal(result.state) && result.state !== STATES.COMPLETED) {
      onNote(`${harness.name} 没有产出，接力在这里停下`);
      return;
    }
  }
}
