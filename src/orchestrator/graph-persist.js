/* icolink · 把任务图结果落成运行快照
   runGraph 结束后要落三件事：节点状态（画布/任务列表读它）、质量报告、
   以及一句给人看的说明（复核到上限、质量不过关）。

   写 note 的规矩是「追加不覆盖」：一次运行可能同时「预算用尽」和「有任务待人工」，
   后者顶掉前者，用户就只看到一半的事实。 */

import { appendNotePatch, notePatch } from '../note-parts.js';

/**
 * @param {object} deps
 * @param {string} deps.runId
 * @param {object} deps.outcome           runGraph 的返回值
 * @param {object|null} deps.nodeMap      设计节点 → 运行时任务的映射（A-404）
 * @param {object} deps.store             运行存储
 * @param {(record:{ok:boolean, allFailed:boolean})=>void} deps.setOutcome
 *        把「这次图跑成什么样」记回实例（全失败才判 FAILED，部分成功算 partial）
 */
export function persistGraph({ runId, outcome, nodeMap = null, store, setOutcome }) {
  const snapshot = outcome?.graph?.snapshot?.();
  if (!snapshot) return;
  const tasks = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).map((task) => ({
    ...task,
    ok: task.status === 'COMPLETED',
  }));
  const quality = outcome?.quality || null;
  store.updateRun(runId, {
    graph: {
      ...snapshot,
      tasks,
      // 设计节点 → 运行时任务（A-404）：验证节点没有自己的任务，
      // 不带上它，界面就没法把复核结果贴回验证节点。
      ...(nodeMap && typeof nodeMap === 'object' ? { nodeMap } : {}),
      ok: Boolean(outcome?.ok),
    },
    quality,
  });
  setOutcome({
    ok: Boolean(outcome?.ok),
    // 「全失败」= 没有一个任务留下可用成果。只有这种情况才把运行判成 FAILED，
    // 一部分成功时是 partial——这和 step 层的口径一致。
    allFailed:
      tasks.length > 0 && tasks.every((task) => task.status === 'FAILED' || task.status === 'BLOCKED'),
  });

  const needsHuman = tasks.filter((task) => task.needsHuman && !(task.workspace?.conflicts?.length > 0));
  if (needsHuman.length) {
    // 追加而不是覆盖：这次运行可能同时「预算用尽」，两条原因都要留下——
    // 后一条顶掉前一条，用户就只看到一半的事实。
    const run = store.get(runId);
    const titles = needsHuman.map((task) => task.title || task.id);
    const extra = `${needsHuman.length} 个任务复核到修改上限仍未通过，需要人工处理：${titles.join('、')}`;
    store.updateRun(
      runId,
      appendNotePatch(run, 'review_needs_human', { count: needsHuman.length, titles }, extra),
    );
    return;
  }
  if (quality && quality.verdict !== 'ok' && quality.reasons?.length) {
    // 已经有更具体的 note（比如预算用尽）时不覆盖：那句比质量原因更该先看到。
    const run = store.get(runId);
    if (!run?.note) {
      store.updateRun(
        runId,
        notePatch('quality_failed', { reason: quality.reasons[0] }, `质量检查：${quality.reasons[0]}`),
      );
    }
  }
}
