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
 */

const TASK_DONE = 'COMPLETED';

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** 任务是否可以作为「已完成成果」复用：完成且不欠人工确认。 */
function reusable(task) {
  return task?.status === TASK_DONE && task?.needsHuman !== true;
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
 * 返回 `{ ok, tasks, completed, artifacts, problems }`：
 * - `tasks` 要重跑的任务，依赖已收敛到「只依赖同样要重跑的任务」；
 * - `completed` 可复用的成果，带产出文件与摘要；
 * - `artifacts` 全部可复用文件的并集。
 *
 * `ok: false` 时 `problems` 说明原因，调用方应当停下来给用户看，而不是硬跑。
 */
export function buildResumePlan(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const problems = [];

  if (!tasks.length) {
    return {
      ok: false,
      tasks: [],
      completed: [],
      artifacts: [],
      problems: [{ kind: 'no_graph', detail: '这次运行没有任务图，无法按任务续跑' }],
    };
  }

  // 落盘的图最多留 16 个任务。被裁掉的那部分里如果还有没做完的，这里看不见——
  // 汇总起来就成了「所有任务都已完成」，而父运行其实还有活。宁可拒绝，也不猜。
  if (Number(run?.graph?.truncated) > 0) {
    return {
      ok: false,
      tasks: [],
      completed: [],
      artifacts: [],
      problems: [{
        kind: 'graph_truncated',
        detail: `这次运行只记录了前 ${tasks.length} 个任务，另外 ${run.graph.truncated} 个没有存下来，无法安全续跑`,
      }],
    };
  }

  const byId = new Map(tasks.map((task) => [text(task?.id, 40), task]).filter(([id]) => id));
  const completed = [];
  const pending = new Set();

  for (const task of tasks) {
    const id = text(task?.id, 40);
    if (!id) continue;
    if (reusable(task)) {
      completed.push({
        id,
        title: text(task.title, 80),
        artifacts: Array.isArray(task.artifacts)
          ? task.artifacts.filter((f) => typeof f === 'string').slice(0, 8).map((f) => f.slice(0, 200))
          : [],
        outputDigest: digestOf(task, lastStepFor(steps, id)),
      });
    } else {
      pending.add(id);
    }
  }

  if (!pending.size) {
    return {
      ok: false,
      tasks: [],
      completed,
      artifacts: [...new Set(completed.flatMap((item) => item.artifacts))],
      problems: [{ kind: 'nothing_to_resume', detail: '所有任务都已完成，没有需要继续的部分' }],
    };
  }

  const cycle = findCycle(pending, byId);
  if (cycle.length) {
    problems.push({ kind: 'cycle', detail: `任务依赖成环：${cycle.join(' → ')}`, taskIds: cycle });
  }

  const completedById = new Map(completed.map((item) => [item.id, item]));
  const planned = [];

  for (const id of pending) {
    const task = byId.get(id);
    if (!task) continue;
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
      });
    }

    planned.push({
      id,
      title: text(task.title, 60),
      description: text(task.description, 4000),
      assignedHarness: text(task.assignedHarness, 40),
      requires: Array.isArray(task.requires) ? task.requires.slice(0, 9) : [],
      expectedOutput: Array.isArray(task.expectedOutput) ? task.expectedOutput.slice(0, 16) : [],
      reviewer: text(task.reviewer, 40),
      reviewPolicy: task.reviewPolicy && typeof task.reviewPolicy === 'object'
        ? { maxRevisions: Number(task.reviewPolicy.maxRevisions) || 0 }
        : { maxRevisions: 0 },
      retryPolicy: task.retryPolicy && typeof task.retryPolicy === 'object'
        ? {
          maxAttempts: Number(task.retryPolicy.maxAttempts) || 1,
          fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
        }
        : undefined,
      dependencies,
      // 复用的材料：不是依赖边，是「这些文件已经存在，直接读」。
      seeded,
      needsHuman: task.needsHuman === true,
      previousError: text(task.error, 300),
    });
  }

  return {
    ok: problems.length === 0,
    tasks: planned,
    completed,
    artifacts: [...new Set(completed.flatMap((item) => item.artifacts))],
    problems,
  };
}

/** 一句话说明这次续跑打算做什么，给运行说明与界面用。 */
export function describeResume(plan) {
  if (!plan) return '';
  if (!plan.ok) {
    return plan.problems.map((item) => item.detail).filter(Boolean).join('；') || '无法续跑';
  }
  const done = plan.completed.length;
  const todo = plan.tasks.length;
  const files = plan.artifacts.length;
  return `复用 ${done} 个已完成任务${files ? `（${files} 个文件）` : ''}，继续执行 ${todo} 个未完成任务`;
}
