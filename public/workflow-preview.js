/**
 * 运行预演的视图模型（U01）。
 *
 * 预演不再由前端自己推算执行计划：`/api/workflows/preview` 走的是真正启动用
 * 的 `prepareWorkflowRun`，返回编译后的任务（子工作流已展开）、模式、执行者
 * 候选、工作目录、预算与沙箱结论。前端只把这份计划整理成渲染用的行，不再
 * 自己猜「执行者是谁、任务有几个」。
 *
 * 条件分支的真实走向要等上游输出后才能确定：这里只标出「这一步有条件」，
 * 不假装知道哪条分支会执行。
 */

/** 汇合策略：返回需要翻译的标签与数量，渲染层负责 t()。 */
export function joinView(join) {
  if (!join) return null;
  if (join.mode === 'quorum') {
    return { label: '够数即可', count: Number(join.count) || 0 };
  }
  if (join.mode === 'any') return { label: '任一成功', count: 0 };
  return { label: '全部成功', count: 0 };
}

/**
 * 服务端计划 → 渲染行。字段名保持与 `/api/workflows/preview` 的返回一致，
 * 缺失时按空值处理，不抛异常（预演失败时界面照样要能画出来）。
 */
function assignmentView(task) {
  const raw = task?.assignment;
  if (!raw || typeof raw !== 'object') return null;
  const status = ['explicit', 'suggested', 'needs_harness'].includes(raw.status)
    ? raw.status
    : task?.harness
      ? 'explicit'
      : 'needs_harness';
  return {
    status,
    harnessId: typeof raw.harnessId === 'string' ? raw.harnessId : '',
    suggestedHarness: typeof raw.suggestedHarness === 'string' ? raw.suggestedHarness : '',
    reasons: Array.isArray(raw.reasons)
      ? raw.reasons.filter((item) => typeof item === 'string').slice(0, 4)
      : [],
    warning: typeof raw.warning === 'string' ? raw.warning : '',
  };
}

export function planView(plan) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const rows = tasks.map((task) => ({
    id: task?.id || '',
    title: task?.title || task?.id || '',
    harness: typeof task?.harness === 'string' ? task.harness : '',
    // 没写执行者的任务由编排层在候选里按能力分配，界面上要如实标出来。
    autoAssign: !task?.harness,
    // 批次 5：预演给出建议 harness 与依据；旧计划没有这一项时为 null。
    assignment: assignmentView(task),
    dependencies: Array.isArray(task?.dependencies) ? [...task.dependencies] : [],
    join: task?.join || null,
    when: task?.when || null,
  }));
  return {
    tasks: rows,
    summary: {
      total: rows.length,
      conditional: rows.filter((row) => row.when).length,
      joins: rows.filter((row) => row.join).length,
      autoAssigned: rows.filter((row) => row.autoAssign).length,
      autoSuggested: rows.filter((row) => row.assignment?.status === 'suggested').length,
      mode: plan?.mode || '',
      harnessIds: Array.isArray(plan?.harnessIds) ? [...plan.harnessIds] : [],
      cwd: plan?.cwd || '',
      projectId: plan?.projectId || '',
      subflows: Number(plan?.subflows) || 0,
      budget: plan?.budget || null,
      sandbox: plan?.sandbox || null,
    },
  };
}
