/**
 * 运行记录的对外形状（Batch 1 抽离）。
 *
 * `publicRun` 是 HTTP / MCP / 导出共用的唯一边界：这里只做字段投影，不读盘、
 * 不改状态。大段输出仍只走 chunk 事件，不随每次快照重传。
 */

import { summarizeTitle } from '../title.js';
import { buildArtifactIndex } from '../storage/records.js';

/**
 * 一条事件的对外投影。
 *
 * @param {object} event
 * @returns {import('../types.js').PublicEvent|null}
 */
export function publicEvent(event) {
  if (!event || typeof event !== 'object') return null;
  return {
    seq: Number(event.seq) || 0,
    at: typeof event.at === 'string' ? event.at : '',
    kind: typeof event.kind === 'string' ? event.kind : 'run',
    id: typeof event.id === 'string' ? event.id : '',
    name: typeof event.name === 'string' ? event.name : '',
    harnessId: typeof event.harnessId === 'string' ? event.harnessId : '',
    from: typeof event.from === 'string' ? event.from : null,
    state: typeof event.state === 'string' ? event.state : '',
    reason: typeof event.reason === 'string' ? event.reason : '',
    // 被状态机拒绝的回退：只应出现在排查里，正常流程不该有。
    rejected: event.rejected === true,
    attempted: typeof event.attempted === 'string' ? event.attempted : '',
    // 恢复事件（A-406）：原因、第几次、恢复到哪条运行。只在有值时出现，
    // 既有事件的形状保持不变。
    ...(typeof event.detail === 'string' && event.detail ? { detail: event.detail.slice(0, 300) } : {}),
    ...(Number(event.attempt) > 0 ? { attempt: Number(event.attempt) } : {}),
    ...(typeof event.childRunId === 'string' && event.childRunId
      ? { childRunId: event.childRunId.slice(0, 40) }
      : {}),
  };
}

function publicStep(step) {
  if (!step) return null;
  return {
    id: step.id,
    harnessId: step.harnessId,
    name: step.name,
    monogram: step.monogram,
    role: step.role,
    round: step.round,
    // 汇总可能换人重试，第几次得让前端看得见：不然并排几张「汇总」卡片
    // 分不出谁先谁后，排查时也没有序号可对。
    attempt: Number(step.attempt) || 1,
    label: step.label,
    // 失败分类：{ kind, reason, retryable }。取消与成功时为 null。
    failure: step.failure || null,
    // 这一步对应任务图的哪个任务。空串表示广播/接力这类没有图的任务。
    taskId: typeof step.taskId === 'string' ? step.taskId : '',
    // false 表示这一步是排产（主管的拆解），不是交付物。界面可以照常显示，
    // 但「这次任务有没有结果」不能把它算进分母。
    deliverable: step.deliverable !== false,
    // 统一状态。前端只认这一个字段，不再猜 ok / empty / failed 的差别。
    state: step.state,
    // 最后一次状态变化的时间。界面上的「最后更新」读它，不读输出流的写入时间。
    stateAt: step.stateAt || null,
    // 排队时在等什么：lane=同一 Harness 的闸门，slot=全局并发槽。
    // 这不是新状态，只是把「排队」拆开说清楚，避免用户以为卡死了。
    waitingOn: step.waitingOn || null,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    durationMs: step.durationMs,
    exitCode: step.exitCode,
    error: step.error,
    // 结构化退出原因：前端要做判断时读它，不要去匹配 error 里的中文句子。
    reason: typeof step.reason === 'string' ? step.reason : '',
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    outputLength: typeof step.output === 'string' ? step.output.length : 0,
    // 思考过程的长度（和正文分开存）：界面用它判断折叠块要不要出现，
    // 完整内容走 chunk 事件 / getRun 的 thinkingOutputs，不随每次快照重传。
    thinkingLength: typeof step.thinking === 'string' ? step.thinking.length : 0,
    // 这一步的上下文压缩记录（O-211）。null 表示没有注入材料，不是「没压缩」。
    context: step.context || null,
    // 这一次 spawn 是否被资源上限包住（A-407）。汇总是另一次真实调用，
    // 不把它带上，「汇总有没有被限住」就只能靠读代码回答。
    limits: step.limits || null,
  };
}

/**
 * 对外快照永不携带大段输出，输出只走 chunk 事件，避免每次更新都重传。
 *
 * @param {import('../types.js').RunRecord|null} run
 * @returns {import('../types.js').PublicRun|null}
 */
export function publicRun(run) {
  if (!run) return null;
  return {
    id: run.id,
    // 同一话题的多轮对话：threadId 串起每一轮，turn 从 1 递增，continuedFrom
    // 指回上一轮。旧快照 / 摘要没有这两个字段时按「独立话题的第 1 轮」投影。
    threadId: typeof run.threadId === 'string' && run.threadId ? run.threadId : run.id,
    turn: Number.isInteger(Number(run.turn)) && Number(run.turn) > 0 ? Number(run.turn) : 1,
    continuedFrom: typeof run.continuedFrom === 'string' && run.continuedFrom ? run.continuedFrom : null,
    prompt: run.prompt,
    projectId: run.projectId || '',
    // 侧栏「最近」显示的是这句概括，不是原句。放在快照里算而不是落盘：
    // 规则改了之后，已有的历史记录下次读取就跟着变，不用做数据迁移。
    title: summarizeTitle(run.prompt),
    mode: run.mode,
    // 血缘（P-302）：这次是从哪次运行续下来的、复用了什么。
    // 没有血缘时是 null / 空数组，不补一个假的「自己」。
    parentRunId: typeof run.parentRunId === 'string' ? run.parentRunId : null,
    resumedFrom: run.resumedFrom || null,
    // 分支（P-303）：从哪次运行分出来、改了哪些参数。原运行只读，
    // 分支的成果与它彻底分开，只靠这两个字段指回去。
    branchOf: run.branchOf || null,
    cwd: run.cwd,
    // 工作空间归属：显式空串表示无归属会话；旧记录缺字段时回退到 cwd。
    workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
    // 会话级归档时间（话题内各轮共享），null 表示未归档。
    archivedAt: typeof run.archivedAt === 'string' && run.archivedAt ? run.archivedAt : null,
    harnessIds: Array.isArray(run.harnessIds) ? [...run.harnessIds] : [],
    state: run.state,
    // 只有跑完（COMPLETED）才有意义：ok 还是 partial。失败原因另见 failures。
    outcome: run.outcome || null,
    note: run.note,
    // 运行说明的结构化片段（A-10 收尾）：界面按当前语言拼句用。
    noteParts: Array.isArray(run.noteParts) ? run.noteParts : [],
    cancelled: Boolean(run.cancelled),
    rounds: run.rounds,
    synthesize: Boolean(run.synthesize),
    synthesizerId: run.synthesizerId,
    timeoutMs: run.timeoutMs,
    // 预算用量（O-210）。历史记录里没有这一项时是 null，表示「这次没有记录」，
    // 不等于「没有超预算」。
    budget: run.budget || null,
    // 规划失败后的处置方式（O-202）。老记录没有这一项时按 stop 读：
    // 现在默认就是停止，历史行为不该反过来影响新的判断。
    planFallback: run.planFallback === 'broadcast' ? 'broadcast' : 'stop',
    // 任务图与质量报告（O-201/O-208）。老记录没有这两项时是 null，
    // 表示「这次没有记录」，不是「一切正常」。
    graph: publicGraph(run.graph),
    // 恢复结论要给界面看：是「已恢复」「等人确认」还是「放弃了」。
    recovery: run.recovery ? { ...run.recovery } : null,
    // 产物索引：界面要答「这次产出了哪些文件、归谁」。条数由任务数决定，
    // 最多几十条，跟着 run 一起下发比再开一个接口简单。
    artifacts: buildArtifactIndex(run),
    // 输入材料与结论引用（A-408）。所有对外出口都走 publicRun，漏了这两项
    // 的后果不是「少个字段」：前端拿不到清单 → 「材料」按钮永远隐藏、
    // 按份拉正文的入口在界面上不可达，验收里「用户可以查看」整条不成立。
    materials: Array.isArray(run.materials) ? run.materials : null,
    citations: Array.isArray(run.citations) ? run.citations : null,
    // 跨项目数据流向与依赖（A-409）。所有对外出口都走 publicRun：不投影
    // 这两项，HTTP 客户端就永远看不到「这次读了谁的数据、等了谁」。
    // 只给引用与**路径条数**，不回传绝对路径——publicRun 同时是成果导出的
    // 入口，绝对路径会跟着导出的包一起离开这台机器。
    crossProject: Array.isArray(run.crossProject)
      ? run.crossProject.map((item) => ({
          shareId: item.shareId || '',
          fromProjectId: item.fromProjectId || '',
          toProjectId: item.toProjectId || '',
          fingerprint: item.fingerprint || '',
          mode: 'read',
          at: item.at || '',
          pathCount: Array.isArray(item.paths) ? item.paths.length : 0,
        }))
      : null,
    dependsOn: Array.isArray(run.dependsOn) ? run.dependsOn : null,
    quality: run.quality || null,
    sources: Array.isArray(run.sources) ? run.sources : [],
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    // 最后一次状态变化。界面用它回答「这条记录是什么时候停下来的」。
    updatedAt: run.updatedAt || run.createdAt,
    // 这次运行当时用的是哪一档权限、带了哪些环境变量名。审计用：HTTP/CLI
    // 客户端读到的就是当时的事实；值从不落盘，所以这里也不会有任何密钥。
    permission: run.permission || null,
    envPolicy: run.envPolicy || {},
    // 单个 Agent 的失败与整个任务失败是两件事：前者收进 failures，
    // 后者由 state=FAILED 表达。前端不该再把所有 step 失败都算成任务失败。
    failures: Array.isArray(run.failures) ? run.failures.map((item) => ({ ...item })) : [],
    // 只带最近 24 条：够界面画出「谁失败了、换谁重试」，又不至于每次快照重传全程。
    events: Array.isArray(run.events) ? run.events.slice(-24).map(publicEvent).filter(Boolean) : [],
    // 正在重试时的上下文：第几次、从谁换到谁。失败重试结束后保留最后一次，
    // 让人能解释「为什么最终答案是另一个 Harness 给的」。
    retry: run.retry ? { ...run.retry } : null,
    steps: Array.isArray(run.steps) ? run.steps.map(publicStep) : [],
    synthesis: publicStep(run.synthesis),
  };
}

function publicGraph(graph) {
  if (!graph || !Array.isArray(graph.tasks)) return graph || null;
  return {
    ...graph,
    tasks: graph.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      description: typeof task.description === 'string' ? task.description.slice(0, 200) : '',
      status: task.status,
      ok: task.ok,
      assignedHarness: task.assignedHarness,
      dependencies: task.dependencies,
      // 汇合策略跟着图一起下发：界面上「这个任务在等几条分支、够几条就开跑」
      // 只能从这一项读，不能靠依赖条数猜（any 与 quorum 的依赖是同一组边）。
      join: task.join || null,
      attempts: task.attempts,
      needsHuman: task.needsHuman,
      error: task.error,
      artifacts: task.artifacts,
      provenance: task.provenance || null,
      sharedArtifacts: task.sharedArtifacts,
      artifactsShared: task.artifactsShared,
      reviews: task.reviews,
      assignmentReasons: task.assignmentReasons,
      outputDigest: task.outputDigest,
      // A-404：条件跳过要能被界面看到，不能与「完成」混在一起。
      skipped: task.skipped === true,
    })),
  };
}
