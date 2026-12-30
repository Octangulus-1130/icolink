/* icolink · 一次运行最终算成功还是失败
   把 run.steps、任务图结论与「是否被取消」折成一个终态。这段逻辑原本内联在
   #execute 里，分支多且互相影响，抽出来之后可以逐格检验。

   三条口径：
   1. **单个 Agent 失败不等于整次失败**：有人交出可用产出，就是 COMPLETED +
      partial；只有全员都没拿到东西才算 FAILED。
   2. **主管的拆解不算交付物**（deliverable: false）：它只产出一份 JSON 分工。
      算进分母的话，三个 worker 全挂时仍有一条 COMPLETED，会误判成「部分完成」。
   3. **任务图的结论优先于 step 状态**：执行成功但复核两次没过时，step 仍是
      COMPLETED，图里那个任务是 FAILED——只看 step 会把没过审的成果报成 ok。 */

import { OUTCOMES, STATES } from '../status.js';

const isBad = (state) => state === STATES.FAILED || state === STATES.TIMED_OUT || state === STATES.CANCELLED;

/**
 * @param {object} input
 * @param {object} input.run            运行快照（steps / graph / cancelled / note）
 * @param {{ok:boolean, allFailed:boolean}|null} input.graphOutcome  任务图结论
 * @returns {{state:string, outcome:string|null, note:string}}
 *          note 非空表示需要补一句说明（目前只有「全部因条件不成立而跳过」）
 */
// eslint-disable-next-line complexity -- 终态判定按顺序分支收口。
export function finalVerdict({ run, graphOutcome = null }) {
  // P1-7：被重跑替代的旧尝试不参与终态判定，只看最新尝试。
  const currentSteps = (run.steps || []).filter((step) => !step?.supersededBy);
  const deliverables = currentSteps.filter((step) => step.deliverable !== false);
  const considered = deliverables.length ? deliverables : currentSteps;
  const states = considered.map((step) => step.state);

  let state = STATES.COMPLETED;
  let outcome = OUTCOMES.OK;
  let note = '';

  // 所有节点都在条件不成立的一侧：没有 step，但这不是失败。
  // 不单独判的话会落进下面的 !states.length，一次正确的服务端分支会被记成失败。
  const graphTasks = run.graph?.tasks || [];
  const allSkipped =
    graphTasks.length > 0 && graphTasks.every((task) => task.skipped === true && task.status === 'COMPLETED');
  if (!states.length && allSkipped && !run.note) {
    note = '所有节点都在条件不成立的一侧，本次没有执行任何任务';
  }

  if (run.cancelled) {
    state = STATES.CANCELLED;
    outcome = null;
  } else if (!states.length && graphOutcome?.ok === true) {
    // 只有等待/确定性节点（例如单独的「向你提问」或人工确认）时没有 Agent step，
    // 但任务图已全部完成，应算完成而不是失败。
    state = STATES.COMPLETED;
    outcome = OUTCOMES.OK;
  } else if (!states.length && allSkipped) {
    state = STATES.COMPLETED;
    outcome = OUTCOMES.OK;
  } else if (!states.length || states.every(isBad)) {
    // 降级预算下当前步骤可能以 CANCELLED/budget_degraded 落盘，但已经产出的
    // 正文仍是可用成果：记为部分完成，而不是把降级误报成整次失败。
    const degradedWork = considered.some(
      (step) => step?.reason === 'budget_degraded' && String(step.output || '').trim(),
    );
    if (degradedWork) {
      state = STATES.COMPLETED;
      outcome = OUTCOMES.PARTIAL;
    } else {
      // 全员都没跑成时再分一层：全部是超时，任务本身就是「超时」；
      // 只要混入别的失败原因，就只能笼统地说「失败」。
      state =
        states.length && states.every((item) => item === STATES.TIMED_OUT) ? STATES.TIMED_OUT : STATES.FAILED;
      outcome = null;
    }
  } else if (states.some(isBad)) {
    outcome = OUTCOMES.PARTIAL;
  }

  if (state === STATES.COMPLETED && graphOutcome && graphOutcome.ok === false) {
    if (graphOutcome.allFailed) {
      // 图里没有一个任务拿到可用成果（全失败 / 全被阻断），这次就是失败。
      state = STATES.FAILED;
      outcome = null;
    } else {
      outcome = OUTCOMES.PARTIAL;
    }
  }

  return { state, outcome, note };
}
