/* icolink · 最终汇总的选人与换人重试
   四个协作模式最后都走这里：挑一个合适的人把大家的产出合成一份答案。

   这里只做三件事：
   1. 过滤出真正可用的产出（失败或空的条目就算带了文字也不要，那是报错不是答案）；
   2. 按「用户点名的优先，其余按名单顺序」挑候选；
   3. 逐个尝试，失败就换人，并把换人这件事写进运行状态（RUNNING → RETRYING）。

   真正的调用（并发闸门、预算、取消、落库）由注入的 attempt() 完成。 */

import { STATES } from '../status.js';
import { notePatch } from '../note-parts.js';
import { synthesisCandidates } from './prompts.js';

/** 汇总最多试几个人。每试一次都是一次完整调用加一份大 prompt，三次足够覆盖
 *  「工具全关 / 限流 / 超时」这类互相独立的故障，再多就是拿用户的时间赌运气。 */
const MAX_SYNTH_ATTEMPTS = 3;

/**
 * @param {object} deps
 * @param {object} deps.synthesizer          用户点名的汇总者
 * @param {Array} deps.results               各参与者的步骤结果
 * @param {Array} deps.harnesses             全部参与者
 * @param {Array|Set|null} deps.spokenIds    真正发过言的人（含主管的拆解）
 * @param {boolean} deps.skipSynthesis       预算降级是否要求跳过汇总
 * @param {()=>string} deps.getNote          当前运行 note（成功后可恢复）
 * @param {()=>Array} [deps.getNoteParts]    当前运行 note 的结构化片段（A-10 收尾）
 * @param {(patch:object)=>void} deps.updateRun
 * @param {(author:object, options:object)=>Promise<object|null>} deps.attempt
 */
export async function runSynthesis({
  synthesizer,
  results,
  harnesses = [],
  spokenIds = null,
  task,
  sources = [],
  skipSynthesis = false,
  getNote,
  getNoteParts = () => [],
  updateRun,
  attempt,
}) {
  // 降级策略切掉了汇总时，这里必须真的不做（O-210 第 8 条）。放在入口而不是
  // 每个调用点：四个模式都会走到这里，漏一处就等于降级没生效。
  if (skipSynthesis) {
    updateRun({ note: '预算用尽，已按降级策略跳过最终汇总' });
    return null;
  }
  // 只认状态为 ok 的产出：失败或空的条目就算带了文字也不要，
  // 那是报错信息而不是答案。
  const usable = results.filter(
    (item) => item.state === STATES.COMPLETED && item.output && item.output.trim(),
  );
  if (!usable.length) {
    updateRun({ note: '没有可汇总的有效产出' });
    return null;
  }

  // 候选顺序：用户点名的优先，其余真发过言的人按名单顺序兜底。
  // spokenIds 由调用方给：主管模式里主管的拆解不在 results 里，光看 usable
  // 会把点名的汇总者当成「没发过言」，汇总就静默换成了一个 worker。
  const spoken = spokenIds == null ? new Set(usable.map((item) => item.harnessId)) : new Set(spokenIds);
  const candidates = synthesisCandidates(synthesizer, spoken, harnesses);
  if (!candidates.length) {
    updateRun({ note: '没有可汇总的有效产出' });
    return null;
  }

  // 每次尝试失败都把原因写进 note：换人重试可能要跑好几分钟，中间一声不吭，
  // 界面上就只是「汇总 · 正在运行」，谁也看不出第一个人已经跑空了。
  // 成功之后再把 note 恢复成原文 —— note 不是汇总专用的，模式逻辑也在写它
  // （「主管没有给出可解析的分工」「全员给出 [共识]，讨论提前结束」），
  // 清空会把唯一能解释「这次为什么没拆解」的那句话抹掉。
  const priorNote = String(getNote() || '');
  const priorParts = Array.isArray(getNoteParts()) ? [...getNoteParts()] : [];
  let last = null;
  let failures = 0;
  for (const [index, author] of candidates.slice(0, MAX_SYNTH_ATTEMPTS).entries()) {
    last = await attempt(author, { usable, task, attempt: index + 1, sources });
    // 用户点了停止就别再换人重试了，那不是故障。
    if (last?.state === STATES.CANCELLED) break;
    if (last?.state === STATES.COMPLETED) {
      if (failures) updateRun({ note: priorNote, noteParts: priorParts });
      break;
    }
    failures += 1;
    if (index + 1 < Math.min(candidates.length, MAX_SYNTH_ATTEMPTS)) {
      const next = candidates[index + 1];
      // 换人重试是一个真实的状态：RUNNING → RETRYING → RUNNING。
      // 这段时间里没有任何进程在跑，如果还标着 RUNNING，界面会显示「输出中」
      // 却一个字都不动。retry 快照同时记下「从谁换到谁」。
      updateRun({
        state: STATES.RETRYING,
        reason: 'synthesis_retry',
        retry: {
          attempt: index + 1,
          from: author.name,
          fromId: author.id,
          to: next.name,
          toId: next.id,
          reason: last?.reason || '',
        },
        ...notePatch(
          'synthesis_retry',
          { index: index + 1, error: last?.error || '' },
          `第 ${index + 1} 个汇总者没给出内容（${last?.error || '没有输出'}），正在换人重试`,
        ),
      });
    }
  }

  if (!last) return null;
  if (last.state === STATES.CANCELLED) {
    // 预算中途熔断已经写下预算说明，不能再被「汇总已取消」覆盖。
    if (!['budget_exceeded', 'budget_paused', 'budget_degraded'].includes(String(last.reason || ''))) {
      updateRun({ note: '汇总已取消' });
    }
  } else if (last.state !== STATES.COMPLETED) {
    const tried = failures > 1 ? `（试了 ${failures} 个 Harness）` : '';
    // 追加而不是覆盖：这条运行可能同时留下了「有任务没过复核」或「预算用尽」，
    // 直接盖掉会让用户只看到最后一个原因。
    const prior = getNote() || '';
    const extra = `汇总失败：${last.error || '没有输出'}${tried}`;
    const parts = Array.isArray(getNoteParts()) ? [...getNoteParts()] : [];
    parts.push({ code: 'synthesis_failed', params: { error: last.error || '', failures } });
    updateRun({ note: prior ? `${prior}；${extra}` : extra, noteParts: parts });
  }
  return last;
}
