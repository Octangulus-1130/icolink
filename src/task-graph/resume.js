/**
 * 续跑计划（P-302）。
 *
 * 历史运行结束之后，用户想要的通常不是「重跑一遍」，而是「把没做完的那部分
 * 接着做完」。这件事的难点不在执行，而在**判断哪些能复用**：
 *
 * - 已完成的任务不该再跑一次——重跑会覆盖已经确认的产出，还要再付一次费用；
 * - 未完成的任务依赖某个已完成任务时，依赖边要断掉，改成「材料引用」；
 * - 依赖一个已经不存在的任务（图被截断、记录被人改过）时，必须停下来报清楚，
 *   不能假装它满足；
 * - 未完成任务之间如果成环，直接拒绝——这不是能靠重试解决的问题。
 *
 * 这个模块只做判断，不执行、不写盘。它产出的是「要跑什么、能拿什么当输入」，
 * 由编排层决定怎么跑。
 *
 * C02 起补了一件事：判断「能不能复用」除了看历史状态，还要看**文件还在不在**。
 * 用户完全可能在两次运行之间删掉产出。核对只读不写，判断的结论（哪些任务要
 * 降级重跑）仍然由调用方决定怎么用。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeReviewIndependence } from './review.js';

const TASK_DONE = 'COMPLETED';

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
/** 任务是否可以作为「已完成成果」复用：完成且不欠人工确认。 */
function reusable(task) {
  // 条件跳过的任务状态也是 COMPLETED，但它没有产出：当成可复用成果会
  // 把「跳过」算进「复用 N 个已完成任务」，下游还会收到一份不存在的材料。
  return task?.status === TASK_DONE && task?.needsHuman !== true && task?.skipped !== true;
}

/** 从任务或步骤里找一段能说明「它产出了什么」的摘要。 */
function digestOf(task, step) {
  const fromTask = text(task?.outputDigest, 200);
  if (fromTask) return fromTask;
  const output = text(step?.output, 200);
  return output.trim();
}

function lastStepFor(steps, taskId) {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.taskId === taskId) return steps[i];
  }
  return null;
}

/** 未完成任务之间是否成环。返回参与环的任务 id。 */
function findCycle(pending, byId) {
  const state = new Map(); // 0=未访问 1=在栈上 2=已完成
  const stack = [];
  const cycle = [];

  const visit = (id) => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) {
      const from = stack.indexOf(id);
      cycle.push(...stack.slice(from > -1 ? from : 0), id);
      return true;
    }
    state.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    for (const dep of task?.dependencies || []) {
      if (!pending.has(dep)) continue;
      if (visit(dep)) return true;
    }
    stack.pop();
    state.set(id, 2);
    return false;
  };

  for (const id of pending) {
    if (visit(id)) break;
  }
  return [...new Set(cycle)];
}

/**
 * 从一次历史运行算出续跑计划。
 *
 * `demote` 是「成果已经失效、必须重新执行」的任务 id。判定不在这里做——这里
 * 不碰文件系统；调用方先核对成果（见 `planResumeWithCheck`），再把结论传进来。
 *
 * 返回 `{ ok, tasks, completed, artifacts, problems }`：
 * - `tasks` 要重跑的任务，依赖已收敛到「只依赖同样要重跑的任务」；
 * - `completed` 可复用的成果，带产出文件与摘要；
 * - `artifacts` 全部可复用文件的并集。
 *
 * `ok: false` 时 `problems` 说明原因，调用方应当停下来给用户看，而不是硬跑。
 */
function rejectPlan(kind, detail, params = {}) {
  return { ok: false, tasks: [], completed: [], artifacts: [], problems: [{ kind, detail, params }] };
}

function nothingToResume({ completed, skipped, detail, params = {} }) {
  return {
    ok: false,
    tasks: [],
    completed,
    artifacts: [...new Set(completed.flatMap((item) => item.artifacts))],
    skipped,
    problems: [{ kind: 'nothing_to_resume', detail, params }],
  };
}

/** 把父运行的任务分成「可复用」「要重跑」「条件跳过」三堆。 */
function classifyTasks({ tasks, demoted, steps }) {
  const completed = [];
  const pending = new Set();
  const skippedByCondition = new Set();

  for (const task of tasks) {
    const id = text(task?.id, 40);
    if (!id) continue;
    // 父运行里因条件不成立跳过的任务：默认既不执行也不复用。
    // 但如果用户明确要求重跑它（demote），说明条件的上游很可能也一起重跑，
    // 结论要重新求；先放进 pending，由下面的条件检查决定留还是再跳过。
    if (task.skipped === true) {
      if (demoted.has(id)) pending.add(id);
      else skippedByCondition.add(id);
      continue;
    }
    if (reusable(task) && !demoted.has(id)) {
      completed.push({
        id,
        title: text(task.title, 80),
        artifacts: Array.isArray(task.artifacts)
          ? task.artifacts
              .filter((f) => typeof f === 'string')
              .slice(0, 8)
              .map((f) => f.slice(0, 200))
          : [],
        outputDigest: digestOf(task, lastStepFor(steps, id)),
      });
    } else {
      pending.add(id);
    }
  }
  return { completed, pending, skippedByCondition };
}

/**
 * 条件分支（A-404）：决定不成立的一侧不该被续跑。
 *
 * 判断依据是**父运行的记录**，不是重新比较输出：落盘时完整输出被截成
 * 120 字摘要，拿它重判会和运行时的 8000 字比较得出不同结论（关键词在
 * 后面时误判为「不成立」，反向条件还会误判为「成立」）。
 *
 * - 父运行里 skip 过 → 不执行（它属于不成立的一侧）；
 * - 父运行里执行过（COMPLETED/FAILED/TIMED_OUT）→ 条件当时已判定成立，
 *   清掉 `when`，新图里没有上游任务也不会再求值；
 * - 从没跑过（PENDING/CANCELLED/BLOCKED）→ 没有记录可依据，报错让人
 *   连同条件上游一起重跑，不猜。
 *
 * 返回「条件已判定成立」的任务 id 集合。
 */
function prunePending({ pending, byId, skippedByCondition, problems }) {
  const conditionDecided = new Set();
  const unverifiedReported = new Set();
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const id of [...pending]) {
      const task = byId.get(id);
      if (!task) continue;
      const skippedUpstream = (task.dependencies || []).find((dep) => skippedByCondition.has(dep));
      if (skippedUpstream) {
        pending.delete(id);
        skippedByCondition.add(id);
        pruned = true;
        continue;
      }
      if (!task.when || pending.has(task.when.ref)) continue;
      // 父运行里它就是被跳过的，且条件上游这次不重跑：结论不变，继续跳过。
      if (task.skipped === true) {
        pending.delete(id);
        skippedByCondition.add(id);
        pruned = true;
        continue;
      }
      // 只有真的求过值才算「条件已判定成立」。分配不到执行者时任务也会
      // FAILED，但 execute 根本没进，条件从未求值。
      if (task.conditionEvaluated === true) {
        conditionDecided.add(id);
        continue;
      }
      if (unverifiedReported.has(id)) continue;
      unverifiedReported.add(id);
      problems.push({
        kind: 'condition_unverified',
        taskId: id,
        detail: `任务「${id}」没有条件求值记录（上游「${task.when.ref}」不会重跑），请连同条件上游一起重跑`,
        params: { taskId: id, whenRef: task.when.ref },
      });
    }
  }
  return conditionDecided;
}

/** 把一个待跑任务按运行时认识的结构摊平（依赖收敛、汇合策略、复用材料）。 */
function planTask(task, { id, pending, completedById, conditionDecided, problems }) {
  const dependencies = [];
  const seeded = [];

  for (const depId of task.dependencies || []) {
    const dep = text(depId, 40);
    if (!dep) continue;
    if (pending.has(dep)) {
      dependencies.push(dep);
      continue;
    }
    const seed = completedById.get(dep);
    if (seed) {
      seeded.push({
        taskId: seed.id,
        title: seed.title,
        artifacts: [...seed.artifacts],
        outputDigest: seed.outputDigest,
      });
      continue;
    }
    // 既不在待跑集合、也不是可复用成果：这条依赖无从满足。
    problems.push({
      kind: 'missing_dependency',
      taskId: id,
      detail: `任务「${id}」依赖的「${dep}」既没有完成，也不在可以重跑的列表里`,
      params: { taskId: id, dep },
    });
  }

  // 汇合策略：依赖集合被重建之后，判定方式也得跟着带过来，
  // 否则 any 汇合续跑后变成「都等齐」，永远等不到。
  // done 是累计的：上一张图里已经成功的分支（task.join.done）+ 这次变成
  // 材料的依赖。只写 seeded.length 会在「续跑的续跑」里把更早的成功丢掉。
  let joinPolicy = null;
  if (task.join && (task.join.mode === 'any' || task.join.mode === 'quorum')) {
    const count = Math.max(1, Math.min(32, Number(task.join.count) || 1));
    const carried = Math.max(0, Number(task.join.done) || 0);
    const done = Math.min(count, carried + seeded.length);
    joinPolicy = { mode: task.join.mode, count, ...(done > 0 ? { done } : {}) };
  }

  return {
    id,
    title: text(task.title, 60),
    description: text(task.description, 4000),
    assignedHarness: text(task.assignedHarness, 40),
    requires: Array.isArray(task.requires) ? task.requires.slice(0, 9) : [],
    expectedOutput: Array.isArray(task.expectedOutput) ? task.expectedOutput.slice(0, 16) : [],
    reviewer: text(task.reviewer, 40),
    reviewPolicy:
      task.reviewPolicy && typeof task.reviewPolicy === 'object'
        ? {
            maxRevisions: Number(task.reviewPolicy.maxRevisions) || 0,
            independence: normalizeReviewIndependence(task.reviewPolicy.independence),
          }
        : { maxRevisions: 0, independence: normalizeReviewIndependence() },
    retryPolicy:
      task.retryPolicy && typeof task.retryPolicy === 'object'
        ? {
            maxAttempts: Number(task.retryPolicy.maxAttempts) || 1,
            fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
          }
        : undefined,
    dependencies,
    join: joinPolicy,
    // 条件执行（A-404）：上游会重跑时保留条件；上游已完成、条件已在
    // 计划阶段判定成立时清空——新图里没有那个上游任务，留着只会在
    // 运行时被判成「引用不存在」而失败。
    when:
      task.when && typeof task.when === 'object' && !conditionDecided.has(id)
        ? {
            ref: text(task.when.ref, 40),
            op: text(task.when.op, 16),
            value: text(task.when.value, 200),
            negate: task.when.negate === true,
          }
        : null,
    // 复用的材料：不是依赖边，是「这些文件已经存在，直接读」。
    seeded,
    needsHuman: task.needsHuman === true,
    previousError: text(task.error, 300),
  };
}

export function buildResumePlan(run, { demote = [] } = {}) {
  const demoted = new Set((Array.isArray(demote) ? demote : []).map((id) => text(id, 40)).filter(Boolean));
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const problems = [];

  if (!tasks.length) {
    return rejectPlan('no_graph', '这次运行没有任务图，无法按任务续跑');
  }
  // 落盘的图最多留 16 个任务。被裁掉的那部分里如果还有没做完的，这里看不见——
  // 汇总起来就成了「所有任务都已完成」，而父运行其实还有活。宁可拒绝，也不猜。
  if (Number(run?.graph?.truncated) > 0) {
    return rejectPlan(
      'graph_truncated',
      `这次运行只记录了前 ${tasks.length} 个任务，另外 ${run.graph.truncated} 个没有存下来，无法安全续跑`,
      { tasks: tasks.length, truncated: Number(run.graph.truncated) || 0 },
    );
  }

  const byId = new Map(tasks.map((task) => [text(task?.id, 40), task]).filter(([id]) => id));
  const { completed, pending, skippedByCondition } = classifyTasks({ tasks, demoted, steps });

  if (!pending.size) {
    const skipped = [...skippedByCondition];
    return nothingToResume({
      completed,
      skipped,
      detail: skipped.length
        ? '剩下的任务都在条件不成立的一侧，本次没有需要执行的部分'
        : '所有任务都已完成，没有需要继续的部分',
      params: { variant: skipped.length ? 'skipped' : 'done' },
    });
  }

  const cycle = findCycle(pending, byId);
  if (cycle.length) {
    problems.push({
      kind: 'cycle',
      detail: `任务依赖成环：${cycle.join(' → ')}`,
      taskIds: cycle,
      params: { path: cycle.join(' → ') },
    });
  }

  const conditionDecided = prunePending({ pending, byId, skippedByCondition, problems });

  if (!pending.size && skippedByCondition.size) {
    return nothingToResume({
      completed,
      skipped: [...skippedByCondition],
      detail: '剩下的任务都在条件不成立的一侧，本次没有需要执行的部分',
      params: { variant: 'skipped' },
    });
  }

  const completedById = new Map(completed.map((item) => [item.id, item]));
  const planned = [];
  for (const id of pending) {
    const task = byId.get(id);
    if (!task) continue;
    planned.push(planTask(task, { id, pending, completedById, conditionDecided, problems }));
  }

  return {
    ok: problems.length === 0,
    tasks: planned,
    completed,
    artifacts: [...new Set(completed.flatMap((item) => item.artifacts))],
    // 因条件不成立而跳过的任务：不执行，也不计入「复用」。
    skipped: [...skippedByCondition],
    problems,
  };
}

/* ── 成果核对（C02 / P-302） ───────────────────────────── */

/**
 * 默认的存在性判断：能 lstat 到、是普通文件、且不是链接。
 *
 * 只判「存在」不够：路径可能被换成一个目录，下游按文件读只会得到一个
 * EISDIR，而错误会落在任务里，看起来像是 Agent 无能。
 *
 * 链接单独拒绝：`stat` 会跟随它，一条指向工作区外（甚至已不存在的目标）的
 * 链接会被这里判成「材料可用」，可它随时可能被第三方改写。材料复核要回答的
 * 是「这次续跑能交付哪些文件」，不是「系统上还能不能读到某个字节」。
 */
async function defaultExists(full) {
  try {
    const info = await fs.lstat(full);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * 核对续跑计划里「会被下游读取」的材料还在不在。
 *
 * 只查 `tasks[].seeded`：那是即将注入给下游任务的文件清单。已完成但没有被
 * 任何待跑任务引用的成果不在此列——它不影响这次续跑能不能正确完成。
 *
 * @returns {Promise<{ok: boolean, checked: number, missing: Array<{taskId: string, taskTitle: string, path: string, reason: string}>}>}
 */
export async function verifyResumeArtifacts(plan, { cwd = '', exists = defaultExists } = {}) {
  const missing = [];
  let checked = 0;
  for (const task of Array.isArray(plan?.tasks) ? plan.tasks : []) {
    for (const seed of Array.isArray(task.seeded) ? task.seeded : []) {
      for (const file of Array.isArray(seed.artifacts) ? seed.artifacts : []) {
        if (typeof file !== 'string' || !file) continue;
        checked += 1;
        const full = path.isAbsolute(file) ? file : path.resolve(cwd || '.', file);
        if (await exists(full)) continue;
        missing.push({
          taskId: text(seed.taskId, 40),
          taskTitle: text(seed.title, 80),
          path: file,
          reason: 'missing',
        });
      }
    }
  }
  return { ok: missing.length === 0, checked, missing };
}

/**
 * 带成果核对的续跑计划。
 *
 * 规则：一个已完成任务的材料**全部**失效时，它不能再当成果复用——降级成
 * 「要重跑」，依赖它的任务恢复成真依赖。只丢了一部分时保留任务，但把缺失
 * 清单交回去，让调用方在运行说明里讲清楚「这次少读了哪些文件」。
 *
 * 为什么不直接整单拒绝：用户删掉一个文件就整次续跑做不了，代价太大；而完全
 * 不管又会让下游基于不存在的材料产出结论。降级重跑是这两者中间唯一诚实的选择。
 *
 * @returns {Promise<{plan: object, demoted: string[], missing: Array}>}
 */
export async function planResumeWithCheck(run, { cwd = '', exists, demote = [] } = {}) {
  // 显式要求重跑的任务（重跑指定节点）先降级，再核对材料：
  // 不先降级的话，buildResumePlan 会把它们当成可复用成果，
  // 「重跑」变成「什么都没跑」。
  const forced = Array.isArray(demote) ? demote.filter((id) => typeof id === 'string' && id) : [];
  const first = buildResumePlan(run, { demote: forced });
  if (!first.ok) return { plan: first, demoted: [], missing: [] };

  const check = await verifyResumeArtifacts(first, { cwd, exists });
  if (check.ok) return { plan: first, demoted: [], missing: [] };

  const totalByTask = new Map();
  for (const task of first.tasks) {
    for (const seed of Array.isArray(task.seeded) ? task.seeded : []) {
      const total = Array.isArray(seed.artifacts)
        ? seed.artifacts.filter((file) => typeof file === 'string' && file).length
        : 0;
      if (!total) continue;
      totalByTask.set(seed.taskId, (totalByTask.get(seed.taskId) || 0) + total);
    }
  }
  const missingByTask = new Map();
  for (const item of check.missing) {
    missingByTask.set(item.taskId, (missingByTask.get(item.taskId) || 0) + 1);
  }
  const demoted = [...missingByTask.keys()].filter(
    (id) => (missingByTask.get(id) || 0) >= (totalByTask.get(id) || 0),
  );

  const plan = demoted.length
    ? buildResumePlan(run, { demote: [...new Set([...forced, ...demoted])] })
    : first;

  // 缺了的那几个文件要从材料清单里摘掉：下游读到一条死路径不会报错，只会
  // 「什么也没读到」然后继续编——那比直接说「这个文件没了」更糟。
  const missingPaths = new Set(check.missing.map((item) => item.path));
  for (const task of plan.tasks) {
    for (const seed of Array.isArray(task.seeded) ? task.seeded : []) {
      if (Array.isArray(seed.artifacts))
        seed.artifacts = seed.artifacts.filter((file) => !missingPaths.has(file));
    }
  }

  return { plan, demoted, missing: check.missing };
}

/** 一句话说明这次续跑打算做什么，给运行说明与界面用。 */
export function describeResume(plan) {
  if (!plan) return '';
  if (!plan.ok) {
    return (
      plan.problems
        .map((item) => item.detail)
        .filter(Boolean)
        .join('；') || '无法续跑'
    );
  }
  const done = plan.completed.length;
  const todo = plan.tasks.length;
  const files = plan.artifacts.length;
  const skipped = Array.isArray(plan.skipped) ? plan.skipped.length : 0;
  return (
    `复用 ${done} 个已完成任务${files ? `（${files} 个文件）` : ''}，继续执行 ${todo} 个未完成任务` +
    (skipped ? `；${skipped} 个任务在条件不成立的一侧，本次不执行` : '')
  );
}

/**
 * 一个任务连同它的全部下游（A-404 第 13 条：重跑指定节点）。
 *
 * 重跑一个节点时，它的下游必须跟着重跑：下游的产出是基于旧结果做的，
 * 只重跑中间那一个、让下游保持「已完成」，等于把过期结论留在流程里。
 *
 * 返回顺序不保证拓扑序，调用方只把它当作集合用。
 */
export function descendantsOf(tasks, ids) {
  const list = Array.isArray(tasks) ? tasks.filter((task) => task && typeof task.id === 'string') : [];
  const roots = (Array.isArray(ids) ? ids : [ids]).map((id) => text(id, 40)).filter(Boolean);
  const wanted = new Set();
  const queue = [...roots];
  // 先收集「谁依赖了当前节点」的反向边，再 BFS。
  const children = new Map();
  for (const task of list) {
    for (const dep of Array.isArray(task.dependencies) ? task.dependencies : []) {
      if (!children.has(dep)) children.set(dep, []);
      children.get(dep).push(task.id);
    }
  }
  while (queue.length) {
    const id = queue.shift();
    if (wanted.has(id)) continue;
    wanted.add(id);
    for (const child of children.get(id) || []) {
      if (!wanted.has(child)) queue.push(child);
    }
  }
  return [...wanted];
}
