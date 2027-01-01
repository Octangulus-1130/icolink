/**
 * 运行详情的数据整理（C03-2）。
 *
 * 对话视图读的是 step 输出；任务视图与时间线读的是另一组形状：
 * 任务图（graph.tasks）、步骤（steps）、事件（events）。把三者的合并规则
 * 放在这里，渲染层只负责画，不再各自猜「这个任务对应哪一步」。
 */

/**
 * 任务行：优先用任务图，缺步骤时补空；没有任务图（广播/接力）时退回
 * 交付步骤（deliverable !== false），排产步骤不占任务位。
 */
function firstOf(fallback, ...values) {
  for (const value of values) if (value) return value;
  return fallback;
}

function taskRow(task, step) {
  // 条件分支的任务即使被调度器标成 COMPLETED，也仍然是「跳过」。
  // 状态归一放在这里，任务行、状态条、计数才不会各读各的。
  const skipped = task.skipped === true;
  return {
    id: firstOf('', task.id),
    title: firstOf('', task.title, task.id),
    harness: firstOf('', task.assignedHarness, step?.harnessId),
    state: skipped ? 'SKIPPED' : firstOf('PENDING', task.status, step?.state),
    skipped,
    dependencies: Array.isArray(task.dependencies) ? [...task.dependencies] : [],
    attempts: firstOf(1, Number(task.attempts), Number(step?.attempt)),
    durationMs: firstOf(0, Number(step?.durationMs)),
    error: firstOf('', task.error, step?.error),
    failure: firstOf(null, step?.failure, task.failure),
    artifactCount: Array.isArray(task.artifacts) ? task.artifacts.length : 0,
    stepId: firstOf('', step?.id),
    needsHuman: !skipped && task.needsHuman === true,
    // 汇合策略（C04）：任务视图要能说清「它在等几条分支、够几条就开跑」。
    join: firstOf(null, task.join),
    activity: step?.activity || null,
    stepState: step?.state || '',
    stepStartedAt: step?.startedAt || null,
    stepStateAt: step?.stateAt || null,
    waitingOn: ['lane', 'slot'].includes(step?.waitingOn) ? step.waitingOn : null,
    askUserState: typeof task.askUserState === 'string' ? task.askUserState : '',
    approvalState: typeof task.approvalState === 'string' ? task.approvalState : '',
    // 批次 7：任务级隔离摘要（只展示数量，不展示绝对路径/长哈希）。
    workspace:
      task.workspace && typeof task.workspace === 'object'
        ? {
            changeCount: Array.isArray(task.workspace.changeSet) ? task.workspace.changeSet.length : 0,
            conflictCount: Array.isArray(task.workspace.conflicts)
              ? task.workspace.conflicts.filter((item) => item && item.resolved !== true).length
              : 0,
            skippedCount: Array.isArray(task.workspace.skipped) ? task.workspace.skipped.length : 0,
          }
        : null,
  };
}

function stepRow(step) {
  return {
    id: step.taskId || step.id || '',
    title: step.label || step.name || step.id || '',
    harness: step.harnessId || '',
    state: step.state || '',
    skipped: false,
    dependencies: [],
    attempts: Number(step.attempt) || 1,
    durationMs: Number(step.durationMs) || 0,
    error: step.error || '',
    failure: step.failure || null,
    artifactCount: 0,
    stepId: step.id || '',
    needsHuman: false,
    join: null,
    activity: step.activity || null,
    stepState: step.state || '',
    stepStartedAt: step.startedAt || null,
    stepStateAt: step.stateAt || null,
    waitingOn: ['lane', 'slot'].includes(step.waitingOn) ? step.waitingOn : null,
    askUserState: '',
    approvalState: '',
    workspace: null,
  };
}

export function buildTaskRows(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const byTask = new Map();
  for (const step of steps) {
    if (step && typeof step.taskId === 'string' && step.taskId) byTask.set(step.taskId, step);
  }
  const tasks = run?.graph?.tasks;
  if (Array.isArray(tasks) && tasks.length) {
    return tasks.map((task) => taskRow(task, byTask.get(task.id) || null));
  }
  return steps.filter((step) => step && step.deliverable !== false).map(stepRow);
}

/**
 * 合并两段时间线行（U02）：按 at+seq 升序；同一条事件重复出现时用 incoming
 * 覆盖——incoming 是更新的快照，状态/原因可能已经变了。
 */
export function mergeTimelineRows(current, incoming) {
  const keyOf = (row) => `${row.at}|${row.seq}|${row.kind}|${row.id}`;
  const merged = new Map();
  for (const row of Array.isArray(current) ? current : []) merged.set(keyOf(row), row);
  for (const row of Array.isArray(incoming) ? incoming : []) merged.set(keyOf(row), row);
  return [...merged.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.seq - b.seq);
}

/**
 * 运行概况的分桶（UI-04）。
 *
 * 前五个按任务状态分桶（互斥，和总任务数对得上）；「待人工」是其中需要你
 * 处理的那部分，属于子集而不是第六个桶——把失败且等人工的任务从「失败」里
 * 挪走，会让失败数凭空变少。界面上它标成「其中待人工」，不会被当成相加项。
 */
export function overviewCounts(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const stateOf = (row) => String(row.state || '');
  // 跳过优先于状态：条件不成立的任务会被执行器 complete()，数据里可能是
  // { status: 'COMPLETED', skipped: true }。先把它收进跳过桶，再按状态分剩余
  // 的任务，否则「已完成」会凭空多出几条，分布条也在说谎。
  const isSkipped = (row) => row?.skipped === true || stateOf(row) === 'SKIPPED';
  const skipped = list.filter(isSkipped).length;
  const rest = list.filter((row) => !isSkipped(row));
  const count = (states) => rest.filter((row) => states.includes(stateOf(row))).length;
  const done = count(['COMPLETED']);
  const failed = count(['FAILED', 'TIMED_OUT']);
  const blocked = count(['BLOCKED']);
  const active = count(['PENDING', 'RUNNING']);
  // 未知状态不能静默消失：总数减去已分类的，剩下的进「其他」；这样
  // 各段宽度之和永远等于总任务数，堆叠条不会少一截。
  const known = done + failed + skipped + blocked + active;
  return {
    done,
    failed,
    skipped,
    blocked,
    active,
    waiting: rest.filter((row) => row.needsHuman).length,
    other: Math.max(0, list.length - known),
    total: list.length,
  };
}

/**
 * 这次运行有多少个参与者（去重）。
 *
 * 黑板里每个 step / 每轮发言 / 每次汇总各登记一条条目：圆桌 2 人跑 2 轮
 * 再加一条汇总就是 5 条，但它们只属于 2 个参与者；重试、续跑与取消也会
 * 留下多条同一人的记录。所以人数不能拿 entries.length 或 steps.length 算。
 * 优先用启动时去过重的 run.harnessIds；旧记录缺这个字段时退回 steps /
 * synthesis 的 harnessId，再退回黑板条目的 harnessId（没有就按名字），并
 * 跳过汇总卡。只统计非空字符串，重复项只算一次。
 */
export function participantCount(run, entries = []) {
  const ids = new Set();
  const addId = (value) => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (id) ids.add(id);
  };
  if (Array.isArray(run?.harnessIds)) for (const id of run.harnessIds) addId(id);
  if (ids.size) return ids.size;

  const steps = Array.isArray(run?.steps) ? run.steps : [];
  for (const step of steps) addId(step?.harnessId);
  if (ids.size) return ids.size;
  addId(run?.synthesis?.harnessId);
  if (ids.size) return ids.size;

  const list = Array.isArray(entries) ? entries : [];
  const items = list
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const harnessId = typeof entry.harnessId === 'string' ? entry.harnessId.trim() : '';
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (!harnessId && !name) return null;
      return { harnessId, name, synthesis: entry.role === 'synthesis' || entry.role === 'synthesizer' };
    })
    .filter(Boolean);
  // 同一份快照里可能一部分条目有 harnessId、另一部分只有名字（旧数据 / 手工夹具）。
  // 先建「名字 -> 唯一 harnessId」映射，让只有名字的条目归到对应的人；同名对应
  // 多个 harnessId 时不乱合并，退回按名字单独算。
  const nameToId = new Map();
  for (const item of items) {
    if (!item.name || !item.harnessId) continue;
    const known = nameToId.get(item.name);
    if (known === undefined) nameToId.set(item.name, item.harnessId);
    else if (known !== item.harnessId) nameToId.set(item.name, '');
  }
  const countPeople = (includeSynthesis) => {
    const people = new Set();
    for (const item of items) {
      if (item.synthesis && !includeSynthesis) continue;
      if (item.harnessId) people.add(`id:${item.harnessId}`);
      else {
        const mapped = nameToId.get(item.name);
        people.add(mapped ? `id:${mapped}` : `name:${item.name}`);
      }
    }
    return people.size;
  };
  const people = countPeople(false);
  if (people) return people;
  // 只剩汇总卡（例如首个执行步骤登记前就中断）：至少把汇总作者算一位。
  return countPeople(true);
}

/** 概况数字卡/堆叠段的文案键（由界面按当前语言 t()）。 */
export const OVERVIEW_KIND_TEXT = {
  ok: '完成',
  failed: '失败',
  skipped: '跳过',
  blocked: '阻断',
  active: '进行中',
  other: '其他',
  total: '总任务',
};

/**
 * 概况数字卡（UI-04）：按固定顺序只给出非零项，最后总是总数。
 * 文案与语言无关，由渲染层按 kind 查表后 t()，这里只保证计算可测。
 */
export function overviewStats(counts) {
  const rows = [
    ['ok', counts.done],
    ['failed', counts.failed],
    ['skipped', counts.skipped],
    ['blocked', counts.blocked],
    ['active', counts.active],
    ['other', counts.other],
  ];
  const stats = rows.filter(([, value]) => value > 0).map(([kind, value]) => ({ kind, value }));
  stats.push({ kind: 'total', value: counts.total });
  return stats;
}

/** 堆叠条的段：固定顺序（完成/失败/进行中/阻断/跳过/其他），只保留非零值。 */
export function overviewBuckets(counts) {
  return [
    { kind: 'ok', value: counts.done },
    { kind: 'failed', value: counts.failed },
    { kind: 'active', value: counts.active },
    { kind: 'blocked', value: counts.blocked },
    { kind: 'skipped', value: counts.skipped },
    { kind: 'other', value: counts.other },
  ].filter((item) => item.value > 0);
}

/**
 * 时间线行：事件已经是按发生顺序记的，但快照只带最近 24 条，仍按 at+seq
 * 排一次；没有事件（老记录 / 刚开始跑）时用步骤的开始/结束时间兜底。
 */
export function buildTimelineRows(run) {
  const events = Array.isArray(run?.events) ? run.events : [];
  const rows = events
    .filter((event) => event && typeof event.at === 'string' && event.at)
    .map((event) => ({
      at: event.at,
      seq: Number(event.seq) || 0,
      kind: event.kind || 'run',
      id: event.id || '',
      name: event.name || '',
      harnessId: event.harnessId || '',
      state: event.state || '',
      reason: event.reason || '',
    }));
  if (!rows.length) {
    for (const step of Array.isArray(run?.steps) ? run.steps : []) {
      const at = step?.endedAt || step?.startedAt || '';
      if (!at) continue;
      rows.push({
        at,
        seq: 0,
        kind: 'step',
        id: step.id || '',
        name: step.label || step.name || step.id || '',
        harnessId: step.harnessId || '',
        state: step.state || '',
        reason: step.error || '',
      });
    }
  }
  return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.seq - b.seq);
}

/** 任务行的渲染指纹（R2-16）：同一运行的快照内容没变时跳过 DOM 重建。 */
export function taskRowsSignature(runId, rows) {
  return JSON.stringify([
    runId,
    (Array.isArray(rows) ? rows : []).map((row) => [
      row.id,
      row.title,
      row.state,
      row.needsHuman ? 1 : 0,
      row.harness || '',
      row.attempts,
      row.durationMs || 0,
      row.dependencies,
      row.join || null,
      row.artifactCount,
      row.stepId || '',
      row.error || '',
      row.failure || null,
      row.activity || null,
      row.stepState || '',
      row.stepStartedAt || '',
      row.waitingOn || '',
      row.askUserState || '',
      row.approvalState || '',
      row.workspace || null,
    ]),
  ]);
}
