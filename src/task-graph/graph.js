/**
 * 图的状态机：谁现在可以跑、谁在等、谁永远等不到了。
 *
 * 这一层只管**状态**，不管怎么执行。`executor.js` 负责「拿就绪任务去跑」，
 * 具体跑的是哪个 Harness、怎么起进程，那是 orchestrator 的事。三条线分开，
 * 换掉任何一条都不用动另外两条。
 *
 * 最要紧的是失败传播要**传递**：A 失败之后，依赖 A 的 B 不该再跑，依赖 B 的 C
 * 也不该再跑。只处理直接后继会让 C 一直停在 PENDING，而它的依赖永远不会完成——
 * 表现出来就是「整次任务挂在那里，没有报错，也没有进展」。这种沉默的挂起
 * 比报错难查得多，所以这里一次把传递闭包全标掉。
 */

import { TASK_STATUS, isSatisfied, isTerminal } from './schema.js';
import { normalizeReviewIndependence, sanitizeReviewHistory } from './review.js';
import { sanitizeAssignmentAudit } from './assignment-audit.js';

export class TaskGraph {
  #byId = new Map();

  #tasks;

  #maxTasks;

  constructor(graph) {
    this.#tasks = Array.isArray(graph?.tasks) ? graph.tasks : [];
    this.#maxTasks = graph?.maxTasks;
    for (const task of this.#tasks) this.#byId.set(task.id, task);
  }

  get tasks() {
    return this.#tasks;
  }

  get size() {
    return this.#tasks.length;
  }

  get(id) {
    return this.#byId.get(id) || null;
  }

  /**
   * 现在能跑的任务。
   *
   * 默认规则只有一条：**所有依赖都 COMPLETED**。依赖失败的任务不在这里，
   * 因为失败传播已经把它标成 BLOCKED 了；万一没标（比如有人手工构造图），
   * 这里也不会放它出来——`isSatisfied` 只认 COMPLETED。
   *
   * 带汇合策略（join）的任务是例外：`any` 只要一个上游成功，`quorum` 要够
   * N 个。跳过的上游不算成功——条件分支被跳过不是「这条分支做完了」，
   * 拿它去满足 any 会让下游在什么都没产出的情况下开跑。
   */
  ready() {
    return this.#tasks.filter((task) => task.status === TASK_STATUS.PENDING && this.#depsSatisfied(task));
  }

  #depsSatisfied(task) {
    const ups = task.dependencies.map((dep) => this.#byId.get(dep));
    // 缺失依赖在 validateGraph 就该被拦住；真漏到这里就当不满足，
    // 宁可不动，也不要凭猜测开跑。
    if (ups.some((up) => !up)) return false;
    if (!task.join) return ups.every((up) => isSatisfied(up.status));
    if (this.#joinDone(task, ups) >= this.#joinNeed(task)) return true;
    // 上游都结束了、成功数却不够：剩下的都是被条件跳过的分支。放它进调度，
    // 由条件求值把它标成「跳过」——否则它会永远 PENDING，收尾时被当成
    // 「依赖无法满足」取消，一次「两支都没走到」的流程会变成整次运行失败。
    return ups.length > 0 && ups.every((up) => up.status === TASK_STATUS.COMPLETED);
  }

  /**
   * 汇合总共需要几个成功（含续跑带过来的 done）。
   *
   * 上限取「现有依赖数 + 已成功数」：依赖变少只发生在续跑（完成的依赖
   * 变成了材料），把它们算回来才不会因为「边少了」就放宽要求。
   */
  #joinNeed(task) {
    if (!task.join) return task.dependencies.length;
    if (task.join.mode === 'any') return 1;
    const carried = task.join.done || 0;
    return Math.min(task.join.count, task.dependencies.length + carried);
  }

  /**
   * 算得上「成功」的上游个数：跳过的完成不算。
   *
   * `join.done` 是续跑带过来的「上一张图里已经成功的分支数」，见
   * schema.normalizeJoin：那些依赖已经变成材料，没有边了。
   */
  #joinDone(task, ups) {
    const carried = task.join?.done || 0;
    return carried + ups.filter((up) => up && isSatisfied(up.status) && up.skipped !== true).length;
  }

  /**
   * 这个汇合任务还有没有成功的可能。
   *
   * 失败传播用它决定「要不要连带阻断」：any 汇合在第一条分支失败时就判死，
   * 等于没有汇合；反过来，等所有分支都失败才判死，又会让整张图空转。
   * 只有 `join` 任务需要这条——普通任务照旧「上游失败即阻断」。
   */
  #joinPossible(task) {
    if (!task.join) return false;
    const ups = task.dependencies.map((dep) => this.#byId.get(dep));
    const done = this.#joinDone(task, ups);
    const live = ups.filter((up) => up && !isTerminal(up.status)).length;
    return done + live >= this.#joinNeed(task);
  }

  /** 直接后继（谁在等我）。 */
  dependents(id) {
    return this.#tasks.filter((task) => task.dependencies.includes(id));
  }

  /**
   * 拓扑序，给展示与「至少有个确定顺序」用。
   *
   * 正常路径下图已被 validateGraph 证明无环；这里仍保留兜底：万一有人绕过校验
   * 直接构造，环上剩下的人按原顺序追加，而不是丢下他们。丢人会静默少跑任务。
   */
  topoOrder() {
    const indegree = new Map();
    for (const task of this.#tasks) {
      indegree.set(task.id, task.dependencies.filter((dep) => this.#byId.has(dep)).length);
    }
    const queue = this.#tasks.filter((task) => indegree.get(task.id) === 0).map((task) => task.id);
    const order = [];
    while (queue.length) {
      const id = queue.shift();
      order.push(id);
      for (const next of this.dependents(id)) {
        indegree.set(next.id, indegree.get(next.id) - 1);
        if (indegree.get(next.id) === 0) queue.push(next.id);
      }
    }
    if (order.length < this.#tasks.length) {
      const placed = new Set(order);
      for (const task of this.#tasks) if (!placed.has(task.id)) order.push(task.id);
    }
    return order;
  }

  /** PENDING → RUNNING。重复调用是幂等的（执行器可能因为重试又调一次）。 */
  start(id, harnessId = null) {
    const task = this.#byId.get(id);
    if (!task) return null;
    if (task.status !== TASK_STATUS.PENDING && task.status !== TASK_STATUS.RUNNING) return task;
    task.status = TASK_STATUS.RUNNING;
    if (harnessId) task.assignedHarness = harnessId;
    task.attempts += 1;
    return task;
  }

  /**
   * 标记完成，并把产出挂在任务上。
   *
   * `output` 只存摘要（会进日志与汇总），`artifacts` 是真实文件路径，下游任务
   * 靠它引用上游成果（O-201 第 8 条）。
   */
  complete(id, { output = '', artifacts = [] } = {}) {
    const task = this.#byId.get(id);
    if (!task) return null;
    task.status = TASK_STATUS.COMPLETED;
    task.error = '';
    task.output = String(output || '');
    task.artifacts = Array.isArray(artifacts) ? [...artifacts] : [];
    return task;
  }

  /**
   * 标记失败并向后传播。
   *
   * 返回值是被连带标成 BLOCKED 的任务 id：调用方拿它去发事件，用户才知道
   * 「不止这一个任务没跑成」。
   */
  fail(id, error = '') {
    const task = this.#byId.get(id);
    if (!task) return [];
    task.status = TASK_STATUS.FAILED;
    task.error = String(error || '');
    return this.#propagate(id);
  }

  /** 主动取消一个还没跑的任务。 */
  cancel(id, reason = '已取消') {
    const task = this.#byId.get(id);
    if (!task) return [];
    if (isTerminal(task.status)) return [];
    task.status = TASK_STATUS.CANCELLED;
    task.error = String(reason || '');
    return this.#propagate(id);
  }

  /**
   * 把 id 的所有传递后继里还在 PENDING 的标成 BLOCKED。
   *
   * 用 BFS 而不是递归，长链（30 个节点）也不会爆栈。
   * 已经在 RUNNING 的不动：它已经开跑了，打断它属于执行器（取消）的职责，
   * 不该由「上游失败」顺手完成——那会让取消看起来像失败传播的副作用。
   */
  #propagate(id) {
    const blocked = [];
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length) {
      const current = queue.shift();
      for (const next of this.dependents(current)) {
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        // 已经在跑的任务结果未定：它的下游不能因为「另一个上游失败」被提前判死。
        // any 汇合会在部分分支还在跑时就开跑，那条剩下的分支随后失败时正好走到
        // 这里——继续往下传播会把汇合的下游整条阻断，汇合等于白设。
        if (next.status === TASK_STATUS.RUNNING) continue;
        // 已经成功的节点是**传播屏障**：它已经把成果交给下游了，另一条分支
        // 随后失败不能反过来把下游判死。缺这一条时，Join 在并发窗口里已经
        // COMPLETED、下游还是 PENDING，一次迟到的分支失败就会把整条下游标成
        // BLOCKED——用户看到「跑完了」和「下游没跑」同时出现。
        if (next.status === TASK_STATUS.COMPLETED) continue;
        // 汇合任务还有成功的可能：它不该被阻断，它的下游也不能被提前判死
        // ——所以这一支的传播到此为止，等最后一条分支落定再说。
        if (next.status === TASK_STATUS.PENDING && this.#joinPossible(next)) continue;
        queue.push(next.id);
        if (next.status !== TASK_STATUS.PENDING) continue;
        next.status = TASK_STATUS.BLOCKED;
        next.error = next.join
          ? `上游任务没有凑够汇合数量（需要 ${this.#joinNeed(next)} 个成功），本任务未执行`
          : `上游任务 ${current} 没有完成，本任务未执行`;
        blocked.push(next.id);
      }
    }
    return blocked;
  }

  /** 一次取消整张图里所有还没跑的任务（用户按下取消时）。 */
  cancelAll(reason = '已取消') {
    const cancelled = [];
    for (const task of this.#tasks) {
      if (task.status === TASK_STATUS.PENDING) {
        task.status = TASK_STATUS.CANCELLED;
        task.error = String(reason || '');
        cancelled.push(task.id);
      }
      // RUNNING 的交给执行器的 abort 通道：这里强改状态会让在飞的结算
      // 落到一个已经变过的对象上，状态机就对不上了。
    }
    return cancelled;
  }

  progress() {
    const out = {
      total: this.#tasks.length,
      completed: 0,
      // 条件不成立而跳过的任务：它们不是「做完了」，质量检查、复用与
      // 成功率都不该把它们当成成果。
      skipped: 0,
      failed: 0,
      blocked: 0,
      cancelled: 0,
      running: 0,
      pending: 0,
    };
    for (const task of this.#tasks) {
      if (task.status === TASK_STATUS.COMPLETED) {
        if (task.skipped === true) out.skipped += 1;
        else out.completed += 1;
      } else if (task.status === TASK_STATUS.FAILED) out.failed += 1;
      else if (task.status === TASK_STATUS.BLOCKED) out.blocked += 1;
      else if (task.status === TASK_STATUS.CANCELLED) out.cancelled += 1;
      else if (task.status === TASK_STATUS.RUNNING) out.running += 1;
      else out.pending += 1;
    }
    return out;
  }

  isSettled() {
    return this.#tasks.every((task) => isTerminal(task.status));
  }

  /** 还有没有希望再往下走：没有就绪、没有在跑，就说明卡住了或结束了。 */
  isStalled() {
    return this.ready().length === 0 && this.progress().running === 0;
  }

  /** 给日志与接口用的快照，不含运行时的大字段（output 截断）。 */
  snapshot() {
    return {
      maxTasks: this.#maxTasks,
      progress: this.progress(),
      settled: this.isSettled(),
      // eslint-disable-next-line complexity -- 任务快照逐字段投影（含 Phase 3 逻辑节点元数据）。
      tasks: this.#tasks.map((task) => ({
        id: task.id,
        title: task.title,
        // 描述要留着：人工接管与续跑都要靠它重建这次任务的指令。
        // 600 字会砍在中途，续跑等于换了个任务；与 sanitizeTaskGraph 对齐到 1200。
        description: String(task.description || '').slice(0, 1200),
        assignedHarness: task.assignedHarness,
        dependencies: [...task.dependencies],
        requires: [...task.requires],
        expectedOutput: [...task.expectedOutput],
        // 续跑要沿用原来的复核与重试策略。不存这三项，续跑出来的任务
        // reviewer 恒为空、retryPolicy 回落默认——复核被静默跳过。
        reviewer: task.reviewer || '',
        reviewPolicy: {
          ...(task.reviewPolicy || { maxRevisions: 0 }),
          independence: normalizeReviewIndependence(task.reviewPolicy?.independence),
        },
        retryPolicy: task.retryPolicy ? { ...task.retryPolicy } : null,
        // 条件执行（A-404）：不落盘的话，续跑/重跑会把一条分支的条件丢掉，
        // 原本该跳过的那一支会照常执行。
        when: task.when ? { ...task.when } : null,
        approval: task.approval ? { ...task.approval } : null,
        approvalState: task.approvalState || '',
        askUser: task.askUser
          ? {
              ...task.askUser,
              options: (task.askUser.options || []).map((item) => ({ ...item })),
            }
          : null,
        askUserState: task.askUserState || '',
        askUserAnswer: task.askUserAnswer ? { ...task.askUserAnswer } : null,
        fanOut: task.fanOut ? { ...task.fanOut } : null,
        transform: task.transform ? { outputs: task.transform.outputs.map((o) => ({ ...o })) } : null,
        // 汇合策略同理：丢了它，续跑出来的图会退回「所有依赖都等齐」，
        // any/quorum 的分支明明已经够数，却永远等不齐剩下的。
        join: task.join ? { ...task.join } : null,
        conditionEvaluated: task.conditionEvaluated === true,
        // 恢复策略（A-406）：检查点与续跑图都要带上，否则「这一步可以安全
        // 重跑」的声明只活在内存里，崩溃恢复时被当成「未知」而卡住。
        recoverySafe: task.recoverySafe === true,
        // 是否被条件跳过。与「完成」共用状态，但界面上要分开显示：
        // 一个「跳过了」的节点和「做完了」的节点看起来一样会误导。
        skipped: task.skipped === true,
        // 批次 7：隔离声明与任务工作区记录（只相对路径；dir 不在这里）。
        ...(typeof task.writesFiles === 'boolean' ? { writesFiles: task.writesFiles === true } : {}),
        ...(task.kind ? { kind: task.kind } : {}),
        ...(task.role ? { role: task.role } : {}),
        ...(task.riskLevel ? { riskLevel: task.riskLevel } : {}),
        workspace: task.workspace
          ? {
              ...task.workspace,
              copied: [...(task.workspace.copied || [])],
              skipped: (task.workspace.skipped || []).map((item) => ({ ...item })),
              changeSet: (task.workspace.changeSet || []).map((item) => ({ ...item })),
              conflicts: (task.workspace.conflicts || []).map((item) => ({ ...item })),
            }
          : null,
        status: task.status,
        attempts: task.attempts,
        needsHuman: Boolean(task.needsHuman),
        error: task.error,
        artifacts: [...task.artifacts],
        // 与别人共享的文件：可能不是它写的，界面上不能当独占成果展示。
        artifactsShared: (task.artifactsShared || []).map((item) => ({ ...item })),
        // 来源追踪（O-212）：谁产出的、什么时候、哪些文件是共享的。
        // 不放进快照的话，落盘时这一层就没了，「这个文件是谁写的」只能靠
        // artifacts 反推——和 reviewer 那次是同一类错。
        provenance: task.provenance
          ? {
              runId: task.provenance.runId || '',
              projectId: task.provenance.projectId || '',
              harnessId: task.provenance.harnessId || '',
              startedAt: task.provenance.startedAt || '',
              endedAt: task.provenance.endedAt || '',
              tracked: Boolean(task.provenance.tracked),
              truncated: Boolean(task.provenance.truncated),
              artifactCount:
                Number(task.provenance.artifactCount) || (task.provenance.artifacts || []).length,
              artifactsTruncated:
                task.provenance.artifactsTruncated === true ||
                Number(task.provenance.artifactCount) > (task.provenance.artifacts || []).length,
              sharedCount: Number(task.provenance.sharedCount) || 0,
              artifacts: (task.provenance.artifacts || []).slice(0, 16).map((item) => ({
                path: String(item.path || ''),
                by: String(item.by || ''),
                at: String(item.at || ''),
                shared: Boolean(item.shared),
                ...(item.claimedBy ? { claimedBy: String(item.claimedBy) } : {}),
                ...(typeof item.sha256 === 'string' && item.sha256 ? { sha256: item.sha256 } : {}),
              })),
            }
          : null,
        // 审查历史保留身份、策略、结构化结论与失败原因（限长限量）；完整意见
        // 原文仍然看那一步的 review step。修订前后可按 revision / issue id 对照。
        reviews: sanitizeReviewHistory(task.reviews),
        // 分配理由：事后问「为什么这活派给了它」时，这是唯一能回答的字段。
        assignmentReasons: [...(task.assignmentReasons || [])],
        // 批次 8A：有界派活审计随图快照落盘（旧任务缺省为空数组）。
        assignmentAudit: sanitizeAssignmentAudit(task.assignmentAudit),
        output: String(task.output || '').slice(0, 4000),
      })),
    };
  }
}
