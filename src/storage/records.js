/**
 * 运行记录的结构（P-301）。
 *
 * v1 的会话文件是一棵「什么都往里塞」的树：run 里嵌 steps、graph、events、
 * quality、sources，彼此之间靠字段名暗示关系。读的时候能用，**改的时候会出事**：
 *
 * - 一个步骤属于哪个任务，只能靠 `label` 去猜（现在补了 `taskId`，但没有约束）；
 * - 一个产物是谁写的，只能从 `graph.tasks[].artifacts` 反推；
 * - 事件里的 `id` 有时是 run、有时是 step、有时是 synthesis，`kind` 才说明它是什么。
 *
 * 这个模块把关系写死成可检查的形式：
 *
 *   Run 1 ── n Task（任务图）
 *   Run 1 ── n Step（执行记录）
 *   Task 1 ── n Step（`step.taskId`）
 *   Step 1 ── n Artifact（`artifact.stepId`，由 `harnessId` 说明谁写的）
 *
 * 它不负责清洗字段（那是 `sanitizeStoredRun` 的事），只回答两个问题：
 * 「这次运行产出了哪些文件、分别归谁」和「记录里的外键有没有指向不存在的东西」。
 */

import { summarizeTitle } from '../title.js';

/** 记录格式版本。加字段不必动它，改语义才动。 */
export const RUN_SCHEMA = 2;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** 任务 id 在图里是否存在。 */
function taskIdsOf(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  return new Set(tasks.map((task) => text(task?.id, 40)).filter(Boolean));
}

/**
 * 找出某个任务「最后一次」执行它的步骤。
 *
 * 重试与返工都会给同一个 taskId 再建一个 step，取最后一个才是「最终那次」。
 * 顺序按 step 在数组里的先后，不按时间戳：同一毫秒内建两个 step 时，
 * 时间戳分不出先后，数组顺序可以。
 */
export function lastStepForTask(run, taskId) {
  if (!taskId) return null;
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.taskId === taskId) return steps[i];
  }
  return null;
}

/**
 * 把「这次运行产出了哪些文件」摊平成一张表。
 *
 * 每个产物带四条边：属于哪个任务、由哪个步骤产出、谁执行的、是不是与别人共享。
 * 没有 taskId 的产物（广播/接力没有任务图）保留，`taskId` 为空串——
 * 它们是这次运行的真实产出，不能因为「没有图」就被丢掉。
 */
function indexKind(run) {
  return text(run?.kind, 20) || 'run';
}

export function buildArtifactIndex(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  // 按**路径**去重，不按「任务 + 路径」：一个文件在磁盘上只有一份，两个任务
  // 都记录它（一个写、一个改或校验）时，用户要的是「这份归谁」，不是两行。
  const byPath = new Map();
  const out = [];

  const push = (file, { taskId = '', stepId = '', harnessId = '', shared = false, claimedBy = '' } = {}) => {
    const filePath = text(file, 300);
    if (!filePath) return;
    const existing = byPath.get(filePath);
    if (existing) {
      // 第二个任务也认领了同一份文件：保留第一个产出者，标成共享。
      if (taskId && existing.taskId && taskId !== existing.taskId) {
        existing.shared = true;
        if (!existing.claimedBy) existing.claimedBy = existing.taskId;
      }
      if (shared === true) existing.shared = true;
      if (!existing.shared && claimedBy) existing.claimedBy = text(claimedBy, 40);
      return;
    }
    const item = {
      path: filePath,
      taskId,
      stepId,
      harnessId,
      shared: shared === true,
      claimedBy: text(claimedBy, 40),
    };
    byPath.set(filePath, item);
    out.push(item);
  };

  for (const task of tasks) {
    const taskId = text(task?.id, 40);
    const step = lastStepForTask(run, taskId);
    // 落盘里是 `artifactsShared`（带 owner 的对象）；界面快照里是
    // `sharedArtifacts`（只有路径）。两种都要认，否则换一条读路径就丢标记。
    const sharedOf = new Map();
    for (const item of Array.isArray(task?.artifactsShared) ? task.artifactsShared : []) {
      if (item && typeof item.path === 'string') sharedOf.set(item.path, text(item.owner, 40));
    }
    for (const file of Array.isArray(task?.sharedArtifacts) ? task.sharedArtifacts : []) {
      if (typeof file === 'string' && !sharedOf.has(file)) sharedOf.set(file, '');
    }
    // `artifacts` 与 `artifactsShared` 是各自截断的：共享文件可能排在
    // artifacts 的第 7 位而没进那份列表，只在共享列表里。按并集遍历，
    // 否则这个文件会整条从索引里消失（不是丢标记，是丢记录）。
    const files = Array.isArray(task?.artifacts) ? [...task.artifacts] : [];
    for (const file of sharedOf.keys()) {
      if (!files.includes(file)) files.push(file);
    }
    for (const file of files) {
      push(file, {
        taskId,
        stepId: text(step?.id, 40),
        // 谁执行的以任务为准：`assignedHarness` 是调度最终采用的人，
        // 而不是规划时点名的人（重试可能换了人）。
        harnessId: text(task?.assignedHarness, 40) || text(step?.harnessId, 40),
        shared: sharedOf.has(file),
        claimedBy: sharedOf.get(file) || '',
      });
    }
  }

  // 步骤自己带的产物（将来人工接管、部分成果回填会走这条路）。
  for (const step of Array.isArray(run?.steps) ? run.steps : []) {
    for (const file of Array.isArray(step?.artifacts) ? step.artifacts : []) {
      push(file, {
        taskId: text(step?.taskId, 40),
        stepId: text(step?.id, 40),
        harnessId: text(step?.harnessId, 40),
      });
    }
  }

  return out;
}

/** 索引条目：只放列表页需要的字段，体积要小。 */
/** 同一话题的多轮对话字段：抽成助手，避免把复杂度堆进 toIndexEntry。 */
function indexThreadFields(run) {
  const turn = Number(run?.turn);
  return {
    threadId: text(run?.threadId, 40) || text(run?.id, 40),
    turn: Number.isInteger(turn) && turn > 0 ? turn : 1,
    continuedFrom: text(run?.continuedFrom, 40) || null,
  };
}

/** 工作空间归属与归档标记：索引行要带给侧栏分组与折叠。 */
function indexSessionFields(run) {
  return {
    workspace: text(run?.workspace ?? run?.cwd, 400),
    archivedAt: text(run?.archivedAt, 40) || null,
  };
}

export function toIndexEntry(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  return {
    id: text(run?.id, 40),
    kind: indexKind(run),
    ...indexThreadFields(run),
    state: text(run?.state, 20),
    outcome: run?.outcome ? text(run.outcome, 20) : null,
    mode: text(run?.mode, 20),
    // 项目归属（P-309）：兼容保留；侧栏现在按工作空间分组。
    projectId: text(run?.projectId, 40),
    // 工作空间归属（cwd / 显式空串=无归属）与归档标记：侧栏分组与归档折叠只读这里。
    ...indexSessionFields(run),
    // 续跑出来的运行在列表里要能看出「它接着谁」，否则历史会像一堆重复任务。
    parentRunId: text(run?.parentRunId, 40) || null,
    // 标题是「这次在干什么」的一行摘要。跑起来之前 prompt 可能还没摘要过，
    // 空着就空着，不拿 prompt 的前 80 字硬凑一个。
    title: text(run?.title, 80) || text(summarizeTitle(run?.prompt), 80),
    createdAt: text(run?.createdAt, 40),
    updatedAt: text(run?.updatedAt || run?.createdAt, 40),
    endedAt: text(run?.endedAt, 40),
    harnessIds: Array.isArray(run?.harnessIds) ? run.harnessIds.slice(0, 12) : [],
    stepCount: steps.length,
    taskCount: tasks.length,
    artifacts: buildArtifactIndex(run).length,
  };
}

/**
 * 外键自检：记录里有没有指向不存在对象的引用。
 *
 * 这不是「防恶意输入」，而是防**我们自己写错**：造记录时把 taskId 写成了
 * 上一个任务、或者删任务时忘了清步骤，都会在这里留下一条。测试与 doctor
 * 可以用它守住不变量；运行时不拿它阻断任何东西——一条记录关系不对，
 * 也不该让用户打不开历史。
 */
export function relationProblems(run) {
  const problems = [];
  const runId = text(run?.id, 40) || '(no-run-id)';
  const tasks = taskIdsOf(run);
  // 落盘的图最多留 16 个任务（32 个是调度上限）：被截掉的那些任务的步骤
  // 一定查不到，报出来全是假问题。只在图完整时做存在性检查。
  const truncated = Number(run?.graph?.truncated) > 0;
  const stepIds = new Set(
    (Array.isArray(run?.steps) ? run.steps : []).map((step) => text(step?.id, 40)).filter(Boolean),
  );

  for (const step of Array.isArray(run?.steps) ? run.steps : []) {
    const taskId = text(step?.taskId, 40);
    if (!taskId || truncated) continue;
    if (!tasks.has(taskId)) {
      problems.push({ kind: 'step_task_missing', runId, stepId: text(step?.id, 40), taskId });
    }
  }

  for (const artifact of buildArtifactIndex(run)) {
    if (artifact.taskId && !truncated && !tasks.has(artifact.taskId)) {
      problems.push({ kind: 'artifact_task_missing', runId, path: artifact.path, taskId: artifact.taskId });
    }
    if (artifact.stepId && !stepIds.has(artifact.stepId)) {
      problems.push({ kind: 'artifact_step_missing', runId, path: artifact.path, stepId: artifact.stepId });
    }
  }

  return problems;
}
