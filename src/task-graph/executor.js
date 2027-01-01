/**
 * 依赖驱动的调度器。
 *
 * 它唯一知道的事是「哪些任务现在能跑」，其余全部由外部注入：
 * - `execute(task, ctx)`：怎么把一件事真正做出来（起 CLI、等结果）；
 * - `assign(task, ctx)`：这件事交给谁（O-205 的能力匹配从这里插进来）；
 * - `onEvent(event)`：进度怎么报出去。
 *
 * 这三样都不在这里实现，是刻意的。O-201 第 13 条要求「调度逻辑与具体 Harness
 * 适配逻辑分离」——一旦这个文件 import 了 runner 或 registry，换一个执行后端
 * 就得改调度器，而调度器恰恰是最不该跟着变的那一层。
 *
 * 并行度由**依赖边**决定，不是按执行者分组。旧实现是「同一个 Harness 串行、
 * 不同 Harness 并行」，那等于用一个和任务语义无关的维度去切并行——两个互不
 * 依赖的任务分给同一个 Harness 会白等，两个有依赖的任务分给不同 Harness 却
 * 会一起跑。这里的规则只有一条：依赖都完成了就能跑。
 */

import { TaskGraph } from './graph.js';
import { TASK_STATUS } from './schema.js';
import { backoffMs, classifyFailure } from './errors.js';
import {
  REVIEW_STATUS,
  formatReviewFeedback,
  isApproved,
  normalizeReviewIndependence,
  sanitizeReviewRecord,
} from './review.js';
import { assessQuality, checkExpectedArtifacts } from './quality.js';
import { advanceFindings } from './findings.js';

/** 合并产物清单并去重。失败重试时两轮的成果要合在一起，不是覆盖。 */
function mergeArtifacts(existing, incoming) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(out.map((item) => item.toLowerCase()));
  for (const item of Array.isArray(incoming) ? incoming : []) {
    if (typeof item !== 'string' || !item) continue;
    // 大小写不同也算同一个文件：Windows 上 a.md 与 A.md 是同一个。
    if (seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item);
  }
  return out;
}

/**
 * @param {object} normalized normalizeGraph 的产物（须先通过 validateGraph）
 * @param {object} options
 * @param {(task: object, ctx: object) => Promise<{ok: boolean, output?: string, artifacts?: string[], error?: string}>} options.execute
 * @param {(task: object, ctx: object) => Promise<string|null>|string|null} [options.assign]
 * @param {(task: object, ctx: object) => Promise<{status: string, issues?: Array, raw?: string}>} [options.review]
 *   独立复核（O-207）。不给就不复核，任务完成即完成。
 * @param {boolean} [options.quality] 收尾时跑规则校验（O-208）
 * @param {number} [options.concurrency] 同时在跑的任务上限
 * @param {AbortSignal} [options.signal]
 * @param {(event: object) => void} [options.onEvent]
 */
export async function runGraph(
  normalized,
  {
    execute,
    assign = null,
    review = null,
    quality = true,
    // 模型评审（O-208 第 7 条）：规则校验之外的主观判断。由调用方注入，因为
    // 「用哪个 Harness、走不走闸门」是编排层的决定；不注入就保持 null。
    qualityReview = null,
    concurrency = 4,
    signal = null,
    onEvent = null,
    // 可选：给定工作目录时，收尾质量规则会检查预期产物在磁盘上真实存在/可读。
    // 不传保持纯内存规则（旧调用/单测兼容）。
    cwd = '',
    // 可选：调用方传入已解析的引用记录，规则层会检查无效引用。
    citations = null,
    // 可选：收尾质量校验前由编排层按任务产出解析引用（真实运行才会产出
    // invalid_citations），再交给 assessQuality。回调失败时退回 citations。
    resolveCitations = null,
    // 节点级进度（A-406）：每个节点定局后交出一份快照，由编排层写成检查点。
    // 与 onEvent 分开：事件是给界面/事件流用的高频信号，快照是给崩溃恢复用的
    // 低频存档，两者的调用时机与体积要求都不一样。
    onProgress = null,
  } = {},
) {
  if (typeof execute !== 'function') throw new Error('runGraph 需要 execute 回调');
  const graph = new TaskGraph(normalized);
  /**
   * 哪些事件之后要落一份检查点。
   *
   * `task_start` 必须在里面：只在「定局」时写盘的话，崩溃瞬间正在执行的那个
   * 节点在检查点里仍然是 PENDING，恢复时会被当成「还没开始」直接重跑——
   * 而它可能已经写了一半文件。记下「它开始过」，才轮得到幂等守卫说话。
   */
  const settled = new Set([
    'task_start',
    'task_retry',
    'task_done',
    'task_failed',
    'task_cancelled',
    'task_review_exhausted',
  ]);
  const emit = (event) => {
    if (onProgress && settled.has(event?.type)) {
      try {
        onProgress(graph.snapshot(), event);
      } catch {
        /* 检查点写失败不该让任务停下 */
      }
    }
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch {
      /* 事件回调出错不该让整张图停下 */
    }
  };

  const limit = Math.max(
    1,
    Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 4, Math.max(graph.size, 1)),
  );
  const stats = {
    started: 0,
    completed: 0,
    failed: 0,
    blocked: 0,
    retried: 0,
    cancelled: 0,
    /** 条件不成立而跳过的任务（A-404）。与 completed 分开。 */
    skipped: 0,
    /** 按审查意见改了几版（O-207 第 7 条）。 */
    revised: 0,
    /** 改到上限仍不过、需要人看一眼的任务数（O-207 第 9 条）。 */
    reviewExhausted: 0,
    /** 要求复核但没审成（没有独立复核者、进程失败、JSON 非法）。 */
    reviewUnreviewed: 0,
  };
  const running = new Map();

  emit({ type: 'graph_start', total: graph.size, concurrency: limit });

  /**
   * 跑一个任务：失败重试 + 审查修订。
   *
   * 两层循环共用一个执行体，因为这两件事在语义上是并列的——「这次没做好，
   * 再来一次」。区别只在**为什么重来**：执行层是故障（超时、崩溃），
   * 审查层是质量（要求没覆盖）。所以用 `attempt` 与 `revision` 两个计数器分别
   * 设限，再叠一个 `executions` 硬上限防止两者互相触发导致无限循环。
   */
  const runOne = async (task) => {
    // 总尝试次数，含第一次：1 = 不重试，2 = 失败后再试一次。
    const maxAttempts = Math.max(1, task.retryPolicy?.maxAttempts ?? 1);
    const maxRevisions = Math.max(0, task.reviewPolicy?.maxRevisions ?? 0);
    const hardLimit = maxAttempts + maxRevisions + 1;
    let lastError = '';
    let attempt = 0;
    let revision = 0;
    let executions = 0;
    let previousReview = '';
    let findingLedger = [];

    /** 把一次执行结果里的产出并进任务（含失败时的中间成果，O-206 第 3 条）。 */
    const absorb = (list) => {
      if (!Array.isArray(list) || !list.length) return;
      task.artifacts = mergeArtifacts(task.artifacts, list);
    };

    try {
      while (executions < hardLimit) {
        if (signal?.aborted) break;
        executions += 1;

        let harnessId = task.assignedHarness || null;
        // O-206 第 4 条：重试时优先换上备用执行者。它是否真的支持这项任务，
        // 由 assign（O-205 的能力筛选）确认——这里只表达「想换人」的意图。
        const chain = Array.isArray(task.retryPolicy?.fallbackChain)
          ? task.retryPolicy.fallbackChain.filter(Boolean)
          : [];
        const fallback =
          (attempt > 0 && chain.length
            ? chain[Math.min(attempt - 1, chain.length - 1)]
            : task.retryPolicy?.fallbackHarness) || '';
        if (attempt > 0 && fallback && fallback !== harnessId) {
          emit({
            type: 'task_fallback',
            taskId: task.id,
            from: harnessId,
            to: fallback,
          });
          harnessId = fallback;
        }
        if (assign) {
          // 装了分配器，就以它为准。它返回空表示「没有谁能满足要求」——
          // 这是一条真结论，必须失败并把理由说出来，不能退回「随便找一个」。
          try {
            const picked = await assign(task, { graph, attempt, revision, prefer: harnessId });
            if (!picked) {
              lastError = '没有满足任务要求的执行者';
              break;
            }
            harnessId = picked;
          } catch (error) {
            lastError = `分配执行者失败：${String(error?.message || error)}`;
            break;
          }
        }
        // 没装分配器、任务也没指定执行者时**不算失败**：执行者选择是 O-205 的
        // 职责，调度层不该假设它一定发生过。这时候 harnessId 为 null 传下去，
        // 由 execute 自己决定用谁（或按顺序挑一个）。
        graph.start(task.id, harnessId);
        stats.started += 1;
        emit({
          type: 'task_start',
          taskId: task.id,
          harnessId,
          attempt: attempt + 1,
          revision,
        });

        let result;
        try {
          result = await execute(task, {
            graph,
            harnessId,
            attempt,
            revision,
            previousReview,
            signal,
          });
        } catch (error) {
          // 追踪层在抛错时会带上已经落盘的中间成果：任务失败但产出了一半，
          // 那半个结果对排查与人工接管都有用，不能因为抛错就一起丢掉。
          absorb(error?.artifacts?.artifacts);
          result = { ok: false, error: String(error?.message || error), status: error?.status };
        }

        if (result?.ok) {
          absorb(result.artifacts);

          // 条件跳过（A-404）：任务没有执行，占位输出不是「待复核的成果」。
          // 交给复核只会让验证节点跑一次空审，复核不过还会把这条合法的
          // 跳过改成失败。直接完成，由进度里的 skipped 单独计数。
          if (task.skipped === true || result?.skipped === true) {
            // 以 result.skipped 通知时也要落到 task 上：进度、快照与续跑
            // 都看 task.skipped，只看本地变量会让「跳过」被记成「完成」。
            task.skipped = true;
            graph.complete(task.id, { output: result.output, artifacts: task.artifacts });
            stats.skipped += 1;
            emit({
              type: 'task_done',
              taskId: task.id,
              harnessId,
              artifacts: task.artifacts,
              skipped: true,
            });
            return;
          }

          // 没配复核就是不复核，完成即完成。
          if (!review) {
            graph.complete(task.id, { output: result.output, artifacts: task.artifacts });
            stats.completed += 1;
            emit({
              type: 'task_done',
              taskId: task.id,
              harnessId,
              artifacts: task.artifacts,
            });
            return;
          }

          let verdict;
          try {
            // 一定要把 `result.output` 显式传过去：此刻 `task.output` 还没写，
            // 读它会让复核者只看到「（结果为空）」。这一处曾经真的漏了，
            // 复核看起来跑了，其实什么都没审。
            verdict = await review(task, {
              executorId: harnessId,
              revision,
              previousReview,
              output: result.output,
              artifacts: task.artifacts,
            });
          } catch (error) {
            // 复核者自己挂了不该让任务完成：记成「未审查」并给出 review_error，
            // 与「独立性校验失败」区分开，绝不冒充 PASS。
            verdict = {
              status: REVIEW_STATUS.UNREVIEWED,
              issues: [],
              raw: String(error?.message || error),
              reasonCode: 'review_error',
            };
          }
          // 返回 null 表示「这个任务不需要复核」——与「复核了但没跑成」
          // （UNREVIEWED）是两件事，前者不该在记录里留下任何审查痕迹。
          if (verdict === null) {
            graph.complete(task.id, { output: result.output, artifacts: task.artifacts });
            stats.completed += 1;
            emit({
              type: 'task_done',
              taskId: task.id,
              harnessId,
              artifacts: task.artifacts,
            });
            return;
          }
          let status = verdict?.status || REVIEW_STATUS.UNREVIEWED;
          // L-1：带 reviewer 的任务只有显式 `independenceOk === true` 才允许 PASS。
          // 显式 false 是独立性校验失败；缺失/非布尔是回调契约失败，分别记录原因。
          const requiresIndependence = Boolean(task.reviewer);
          const contractMissing =
            requiresIndependence &&
            isApproved(status) &&
            verdict?.independenceOk !== true &&
            verdict?.independenceOk !== false;
          const independenceRefused =
            requiresIndependence && isApproved(status) && verdict?.independenceOk === false;
          if (contractMissing || independenceRefused) status = REVIEW_STATUS.UNREVIEWED;
          let reasonCode = typeof verdict?.reasonCode === 'string' ? verdict.reasonCode : '';
          if (contractMissing) reasonCode = 'independence_missing';
          else if (independenceRefused) reasonCode = reasonCode || 'independence_failed';
          const reasonFallback = contractMissing
            ? '复核回调没有明确声明独立性校验结果（independenceOk），不能判为通过'
            : independenceRefused
              ? '独立性校验未通过，不能判为通过'
              : '';
          const reasonText = String(
            verdict?.reason ||
              verdict?.raw ||
              (Array.isArray(verdict?.problems) ? verdict.problems.join('；') : '') ||
              reasonFallback,
          ).slice(0, 300);
          // C3：跨修订维护 finding 生命周期（纯派生，无额外模型调用）。
          const outcomeNeedsHuman =
            status === REVIEW_STATUS.UNREVIEWED ||
            (status === REVIEW_STATUS.REQUEST_CHANGES && revision >= maxRevisions);
          const previousFindings = findingLedger;
          findingLedger = advanceFindings(
            previousFindings,
            Array.isArray(verdict?.issues) ? verdict.issues : [],
            {
              revision,
              reviewStatus: status,
              reviewerHarnessId: verdict?.reviewerHarnessId ?? verdict?.reviewerId ?? '',
              needsHuman: outcomeNeedsHuman,
            },
          );
          const findingChanges = diffFindingChanges(previousFindings, findingLedger);
          if (findingChanges.length) {
            emit({
              type: 'review_finding',
              taskId: task.id,
              revision,
              reviewStatus: status,
              changes: findingChanges,
            });
          }
          // O-207 第 10 条 + A-01/A-02：审查记录带上身份/策略/结构化结论与
          // 对应 revision；持久化时按 REVIEW_LIMITS 截断。
          const record = sanitizeReviewRecord({
            revision,
            status,
            checkerRole: 'checker',
            executorId: verdict?.executorId ?? harnessId ?? '',
            reviewerId: verdict?.reviewerId ?? '',
            executorHarnessId: verdict?.executorHarnessId ?? harnessId ?? '',
            reviewerHarnessId: verdict?.reviewerHarnessId ?? verdict?.reviewerId ?? '',
            executorProvider: verdict?.executorProvider ?? 'unknown',
            reviewerProvider: verdict?.reviewerProvider ?? 'unknown',
            executorFamily: verdict?.executorFamily ?? 'unknown',
            reviewerFamily: verdict?.reviewerFamily ?? 'unknown',
            executorModel: verdict?.executorModel ?? 'unknown',
            reviewerModel: verdict?.reviewerModel ?? 'unknown',
            policy: verdict?.policy ?? normalizeReviewIndependence(task.reviewPolicy?.independence),
            independenceOk: verdict?.independenceOk === true,
            requestedReviewer: verdict?.requestedReviewer ?? task.reviewer ?? '',
            reasonCode,
            reason: reasonText || reasonFallback,
            issues: verdict?.issues,
            findings: findingLedger,
            criteria: verdict?.criteria,
            summary: verdict?.summary,
            unverified: verdict?.unverified,
            approvedArtifacts: verdict?.approvedArtifacts,
            problems: verdict?.problems,
            raw: verdict?.raw || '',
            at: new Date().toISOString(),
            // 只存摘要：完整输出已经在 task.output 里，审查记录再存一份纯属浪费。
            outputDigest: String(result.output || '').slice(0, 1200),
          });
          task.reviews.push(record);
          emit({
            type: 'task_review',
            taskId: task.id,
            status,
            revision,
            issues: record.issues,
            findings: record.findings,
            criteria: record.criteria,
            unverified: record.unverified,
            summary: record.summary,
            policy: record.policy,
            reviewerId: record.reviewerId,
            reason: record.reason,
          });

          if (isApproved(status)) {
            graph.complete(task.id, { output: result.output, artifacts: task.artifacts });
            stats.completed += 1;
            emit({
              type: 'task_done',
              taskId: task.id,
              harnessId,
              artifacts: task.artifacts,
              reviewed: true,
            });
            return;
          }

          if (status === REVIEW_STATUS.UNREVIEWED) {
            // 任务点名要独立复核，但复核没有真正发生（没有独立的人、
            // 复核进程失败、返回非法 JSON）。这不是「审过了」，不能
            // 当作完成放行；否则质量报告会把一份未经复核的产出判成 OK。
            task.needsHuman = true;
            lastError = `任务要求独立复核，但复核未完成：${task.reviews.at(-1)?.reason || task.reviews.at(-1)?.raw || '没有独立复核者'}`;
            stats.reviewUnreviewed += 1;
            emit({
              type: 'task_unreviewed',
              taskId: task.id,
              harnessId,
              reason: task.reviews.at(-1)?.reason || task.reviews.at(-1)?.raw || '',
              needsHuman: true,
            });
            break;
          }

          if (status === REVIEW_STATUS.REJECT) {
            // 方向性错误：改措辞没有意义，交给用户重新拆任务。
            lastError = `复核未通过（REJECT）：${firstIssue(record.issues)}`;
            break;
          }

          // REQUEST_CHANGES
          if (revision >= maxRevisions) {
            // 改到上限还不过 = 需要人看一眼，**不是**完成。旧写法直接
            // `graph.complete()`，下游会把这份没过审的产出当成可依赖成果继续跑，
            // 「交给人」实际上等于没发生。现在按未通过处理：阻断下游，并在
            // 任务上留 `needsHuman`，汇总时能单独列出来。
            task.needsHuman = true;
            lastError = `复核改了 ${revision} 版仍未通过，需要人工处理：${firstIssue(task.reviews.at(-1)?.issues)}`;
            stats.reviewExhausted += 1;
            emit({
              type: 'task_review_exhausted',
              taskId: task.id,
              harnessId,
              revisions: revision,
              issues: task.reviews.at(-1)?.issues || [],
              needsHuman: true,
            });
            break;
          }

          revision += 1;
          stats.revised += 1;
          // M-1：修订反馈必须用 parse 级的 verdict（保留 9+ 条问题、更长描述与
          // 第 3 条证据）；落盘的 record 仍由 sanitizeReviewRecord 限长限量。
          previousReview = formatReviewFeedback(verdict);
          emit({
            type: 'task_revision',
            taskId: task.id,
            revision,
            executorId: harnessId,
          });
          continue;
        }

        // 运行已经被取消：执行器回的不是「任务失败」。把它当失败会写入
        // FAILED/BLOCKED，取消统计也会跟着错；这里按取消结算。
        if (result?.cancelled === true) {
          graph.cancel(task.id, '已取消');
          stats.cancelled += 1;
          emit({ type: 'task_cancelled', taskId: task.id });
          return;
        }

        // 执行失败：先分类，再决定要不要重试（O-206 第 1 条）。
        absorb(result?.artifacts);
        lastError = String(result?.error || '执行失败');
        // CLI 的报错在 output 里，`error` 往往只有「进程退出码 N」。只传 error
        // 会把限流、鉴权都判成不认识的失败，重试策略就形同虚设。
        const verdictInfo = classifyFailure({
          error: lastError,
          stderr: result?.stderr,
          output: result?.output,
          status: result?.status,
        });
        task.history.push({
          attempt: attempt + 1,
          revision,
          harnessId,
          // 保留原始 error（「进程退出码 N」）与分类依据的摘要，两者都别丢。
          error: lastError,
          kind: verdictInfo.kind,
          retryable: verdictInfo.retryable,
          reason: verdictInfo.reason,
          at: new Date().toISOString(),
        });
        emit({
          type: 'task_failure_classified',
          taskId: task.id,
          kind: verdictInfo.kind,
          retryable: verdictInfo.retryable,
          reason: verdictInfo.reason,
        });

        if (signal?.aborted) break;
        // 不可重试就别耗时间：让用户看到原始报错，比反复撞同一堵墙有用。
        if (!verdictInfo.retryable) break;
        // attempt 是「已经失败过几次」。总次数 2 时只允许补跑一次。
        if (attempt >= maxAttempts - 1) break;

        attempt += 1;
        stats.retried += 1;
        emit({
          type: 'task_retry',
          taskId: task.id,
          attempt: attempt + 1,
          error: lastError,
          reason: verdictInfo.reason,
        });
        await pause(backoffMs(attempt - 1));
      }

      if (signal?.aborted) {
        graph.cancel(task.id, '已取消');
        stats.cancelled += 1;
        emit({ type: 'task_cancelled', taskId: task.id });
        return;
      }
      // 失败传播的返回值是被连带 BLOCKED 的任务，一起报出去：用户需要知道
      // 「挂掉一个、连带 N 个没跑」，而不是只看到一条失败。
      const blocked = graph.fail(task.id, lastError);
      stats.failed += 1;
      stats.blocked += blocked.length;
      emit({
        type: 'task_failed',
        taskId: task.id,
        error: lastError,
        blocked,
      });
    } finally {
      running.delete(task.id);
    }
  };

  while (!graph.isSettled()) {
    if (signal?.aborted) {
      // cancelAll 返回它真正改掉的节点。只改图不计数会让 outcome.stats 与
      // graph.progress() 对不上：进度里是 5 个取消，统计里只记了 1 个。
      const cancelled = graph.cancelAll('已取消');
      stats.cancelled += cancelled.length;
      for (const id of cancelled) emit({ type: 'task_cancelled', taskId: id, reason: '已取消' });
      break;
    }
    // 填满并发：每轮重新取 ready()，因为上一轮可能刚好有任务完成、放出了后继。
    while (running.size < limit) {
      const next = graph.ready().find((task) => !running.has(task.id));
      if (!next) break;
      const promise = runOne(next);
      running.set(next.id, promise);
    }
    if (running.size === 0) break;
    // 等「任意一个」结束，而不是等全部：等全部会让并行退化成批处理，
    // 一批里最慢的那个会挡住下一批的启动。
    await Promise.race([...running.values()]);
  }

  // 取消后仍要把在飞的任务等回来，否则调用方会以为已经收尾，而子进程还在跑。
  if (running.size) await Promise.allSettled([...running.values()]);

  // 走到这里还没 settled，说明剩下的 PENDING 任务永远等不到依赖（理论上
  // validateGraph 已经拦住环与缺失依赖，这里是兜底）。不能让他们静默留在
  // PENDING——那会让「任务跑完了吗」永远答不上来。
  if (!graph.isSettled()) {
    const stuck = graph.tasks.filter((task) => task.status === TASK_STATUS.PENDING);
    for (const task of stuck) {
      graph.cancel(task.id, '依赖无法满足，未执行');
      stats.cancelled += 1;
      emit({ type: 'task_cancelled', taskId: task.id, reason: '依赖无法满足' });
    }
  }

  const progress = graph.progress();
  // 条件跳过的任务不算「完成」，但也不该让整张图变失败：
  // 「该做的都做了，另一支不需要做」是一次成功。
  const ok =
    graph.size > 0 &&
    progress.failed === 0 &&
    progress.blocked === 0 &&
    progress.cancelled === 0 &&
    progress.completed + progress.skipped === graph.size;

  // O-208：收尾时跑一次规则校验。结论只由规则决定；模型评审若能拿到就作为
  // 附加信息带出去。`quality: false` 时不跑——单测里大量假 execute 产出的
  // 结果本来就没有文件，跑一遍只会得到一堆噪音。
  //
  // 模型评审的定位是「附加信息」：它既不能把规则判过的结果翻成失败，也不能
  // 因为自己挂了就影响收尾。所以这里吞掉异常、只记 null。
  let modelReview = null;
  if (quality && typeof qualityReview === 'function') {
    try {
      modelReview =
        (await qualityReview({
          prompt: normalized?.prompt || '',
          results: graph.tasks.map((task) => ({
            id: task.id,
            title: task.title || '',
            output: String(task.output || ''),
          })),
        })) || null;
    } catch {
      modelReview = null;
    }
  }
  let artifactChecks = null;
  if (quality && typeof cwd === 'string' && cwd.trim()) {
    try {
      artifactChecks = await checkExpectedArtifacts(graph, { cwd });
    } catch {
      artifactChecks = null;
    }
  }
  let resolvedCitations = citations;
  if (quality && typeof resolveCitations === 'function') {
    try {
      const supplied = await resolveCitations(graph);
      if (Array.isArray(supplied)) resolvedCitations = supplied;
    } catch {
      resolvedCitations = citations;
    }
  }
  const qualityReport = quality
    ? assessQuality(graph, { modelReview, artifactChecks, citations: resolvedCitations })
    : null;
  if (qualityReport && qualityReport.verdict !== 'ok') {
    emit({
      type: 'quality_attention',
      verdict: qualityReport.verdict,
      reasons: qualityReport.reasons,
    });
  }

  emit({ type: 'graph_done', progress, ok });
  return {
    graph,
    stats,
    progress,
    ok,
    quality: qualityReport,
  };
}

/** 睡一会儿。signal 中止时不提前唤醒也没关系——外层每轮都会检查 aborted。 */
function pause(ms) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 取第一条问题的描述，用来给失败原因一个具体说法。 */
function firstIssue(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const first = list.find((item) => item?.description);
  return first ? String(first.description).slice(0, 200) : '未给出具体问题';
}

/** 批次 6A：finding 状态变化只带 id/状态/严重级别/类别，不含描述正文。 */
function diffFindingChanges(previous, next) {
  const before = new Map();
  for (const item of Array.isArray(previous) ? previous : []) {
    if (item && typeof item.id === 'string') before.set(item.id, String(item.status || ''));
  }
  const changes = [];
  for (const item of Array.isArray(next) ? next : []) {
    if (!item || typeof item.id !== 'string') continue;
    const from = before.get(item.id);
    const to = String(item.status || '');
    if (!to || from === to) continue;
    changes.push({
      id: item.id.slice(0, 40),
      from: from || '',
      to: to.slice(0, 24),
      severity: String(item.severity || '').slice(0, 12),
      category: String(item.category || '').slice(0, 24),
    });
    if (changes.length >= 8) break;
  }
  return changes;
}
