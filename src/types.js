/**
 * 跨模块共用的数据结构（只有 JSDoc 类型，没有运行时导出）。
 *
 * 用法是注释里的类型引用，不产生 import（从别的目录引用时按相对路径写）：
 *
 *     @returns {import('./types.js').PublicRun}
 *
 * 为什么单开一个文件：这些结构横跨 store / orchestrator / config /
 * mcp-permissions / triggers / workflows，写进任何一个实现文件，都会让另一个
 * 方向多出一条「为了类型而依赖实现」的边。类型不是运行时依赖，集中一处也能
 * 让「对外到底承诺了哪些字段」一眼看完。
 *
 * 字段名与截断上限以各自的清洗/投影函数为准，改字段时两处一起改：
 * - `RunRecord` / `StepRecord` ← `store/sanitizers.js`（sanitizeStoredRun / sanitizeStoredStep）
 * - `PublicRun` / `PublicStep` / `PublicEvent` ← `store/public-shape.js`
 * - `TaskSnapshot` / `TaskGraph` ← `task-graph/schema.js` + `store/sanitizers.js`
 * - `HarnessProfile` ← `config.js#decorateHarness`（含 registry.js#inspectHarness）
 * - `Trigger` ← `triggers/schema.js#normalizeTrigger`
 * - `WorkflowTemplate` / `DesignTask` ← `workflows/schema.js`
 * - `McpClientProfile` ← `mcp-permissions.js#sanitizeMcpClient`
 */

export {};

/* ── 运行记录：内存与落盘的那一份 ─────────────────────────── */

/**
 * 一个步骤（某个 Harness 的一次真实调用）。
 *
 * 与 `PublicStep` 的区别是 `output` 换成 `outputLength`，且对外快照不带
 * `sandbox`：正文走 chunk 事件，沙箱结论只留在本地。`state` 的取值见
 * `status.js#STATES`，不是小写字符串。
 *
 * @typedef {object} StepRecord
 * @property {string} id `stp_` 前缀
 * @property {string} harnessId 执行者 id
 * @property {string} name 展示名
 * @property {string} monogram 两个字母的标记
 * @property {string} role `maker`/`checker`/`verifier`/`synthesizer`/`lead`/`merger`/`member`；旧值 `member` / `lead` / `worker` / `synthesis` 兼容读取
 * @property {number} round 第几轮（1 起）
 * @property {number} [attempt] 第几次尝试（含第一次，1 起；重试后才有）
 * @property {string} label 用户可读的一句话说明
 * @property {{kind: string, reason: string, retryable: boolean}|null} [failure] 失败分类；成功/取消为 null
 * @property {string} taskId 对应任务图的哪个任务；空串表示广播/接力这类没有图的任务
 * @property {boolean} deliverable false 表示这一步是排产（主管的拆解），不是交付物
 * @property {string} state `STATES` 之一
 * @property {string|null} stateAt 最后一次状态变化时间
 * @property {'lane'|'slot'|null} waitingOn 排队时在等什么
 * @property {string|null} startedAt
 * @property {string|null} endedAt
 * @property {number|null} durationMs
 * @property {number|null} exitCode
 * @property {string} error 面向人的错误句子（已截断）
 * @property {string} reason 结构化退出原因；判断时读它，不要匹配 error 里的中文
 * @property {boolean} truncated 输出是否被截断
 * @property {boolean} stdinMode 是否走 stdin 传 prompt
 * @property {string} output 完整输出（落盘上限见 `store/constants.js`）
 * @property {string} thinking 思考过程（与正文分开存，不参与协作材料）
 * @property {number} [filteredLines] 展示过滤隐藏的行数
 * @property {number} [filteredChars] 展示过滤隐藏的字符数
 * @property {boolean} [droppedAnswer] 是否有回答内容被安全过滤丢弃
 * @property {string} [dropReason] 丢弃原因码
 * @property {number} [diagnosticsTruncated] 被预算截断的诊断续行数
 * @property {number} [parserUnknownEvents] 结构化解析遇到的未知 JSON 事件数
 * @property {number} [parserNonJsonLines] 结构化解析遇到的非 JSON 行数
 * @property {string} [retryOf] 重跑尝试指向被替代的旧步骤 id
 * @property {string} [supersededBy] 被重跑尝试替代时指向新步骤 id
 * @property {boolean} [rawSaved] 是否已保存原始输出 sidecar
 * @property {boolean} [rawTruncated] 原始输出是否被截断
 * @property {boolean} [stderrSaved] 是否保存了脱敏 stderr
 * @property {boolean} [stderrTruncated] stderr 是否被截断
 * @property {object|null} [context] 上下文压缩统计；null 表示没有注入材料
 * @property {object|null} [sandbox] 沙箱结论；null 表示没记录，不等于没隔离
 * @property {object|null} [limits] 资源上限；null 表示没记录
 */

/**
 * 一条运行记录（Store 内存里的那一份，也是落盘形状）。
 *
 * 所有对外出口都先过 `publicRun()`：直接用这个类型的地方只有 Store、
 * 编排层与审计。`events` 在内存里是**原始事件**（`publicEvent` 只在推流与
 * 读盘时投影），`steps[].output` 也还在——所以它不能直接发给界面。
 *
 * @typedef {object} RunRecord
 * @property {string} id `run_` 前缀
 * @property {'run'|'trial'} [kind] 运行种类：trial 为真实 Harness 试运行，不进入正式统计
 * @property {string} threadId 同一话题的串：多轮协作的每一轮共享它（首轮就是自己的 id）
 * @property {number} turn 第几轮对话（1 起）；同一 threadId 内递增
 * @property {string|null} continuedFrom 上一轮的运行 id；首轮为 null
 * @property {string} prompt 原始任务描述（已脱敏、截断）
 * @property {string} mode `MODES` 之一：broadcast / relay / roundtable / lead
 * @property {Array<{harnessId?:string,role?:string,objective:string,deliverable?:string,boundaries?:string,handoffContract?:string,autoAssigned?:boolean,assignmentReasons?:string[]}>} [relaySegments] 接力分工契约（可选）
 * @property {Array<{harnessId:string,role?:string,stance?:string,focus?:string}>} [roundtableRoles] 圆桌角色化评审配置（可选）
 * @property {string} projectId `prj_…`；空串表示「没有指定项目」，不是默认项目
 * @property {string} [workflowId] 来源工作流模板 id；旧运行/普通运行为空
 * @property {string} [workflowName] 来源工作流模板名称（启动当时）
 * @property {number|null} [workflowVersion] 启动当时的模板版本号
 * @property {string} [workflowFingerprint] 执行内容 SHA-256 指纹
 * @property {{id:string,name:string,version:number|null,fingerprint:string}|null} [workflow] 工作流归属摘要
 * @property {object|null} [workflowSnapshot] 模板设计内容快照（不含运行图）
 * @property {{decision:'accepted'|'modified'|'rejected', at:string, note:string}|null} [userDecision] 用户确认结果
 * @property {object[]} [steerLog] 批次 6B 受控插话队列（有界；正文脱敏，落盘 ≤20 条）
 * @property {Array<{taskId:string, findingId:string, action:'waived'|'accepted-risk', at:string, note:string}>} [findingDecisions] C3 人工 finding 决策（不改写原 review 记录）
 * @property {object|null} [decisionGate] 工作流用户决定闸门快照（默认关闭；等待/已决定状态）
 * @property {string|null} [reworkRunId] 「需修改」后发起的返工运行
 * @property {string|null} parentRunId 续跑/分支的来源运行
 * @property {object|null} resumedFrom 恢复血缘：原因、第几次、从哪里续
 * @property {object|null} branchOf 分支来源：从哪条运行分出来、改了哪些参数
 * @property {string} cwd 运行工作目录
 * @property {string} workspace 工作空间归属（空串 = 无归属会话）
 * @property {string|null} archivedAt 会话归档时间；null 表示未归档
 * @property {number} ownerPid 哪个进程在跑；跨进程取消靠它判断归属
 * @property {string[]} harnessIds 本次参与者
 * @property {string} state `STATES` 之一
 * @property {'ok'|'partial'|null} outcome 只有 COMPLETED 才有意义
 * @property {string} note 收尾说明（由编排层写入）
 * @property {Array<{code: string, params: object}>} [noteParts] 说明的结构化片段（A-10 收尾），界面按语言拼句
 * @property {boolean} cancelled 是否被取消
 * @property {number} rounds 讨论轮数
 * @property {boolean} synthesize 是否汇总
 * @property {string|null} synthesizerId 汇总执行者
 * @property {number} timeoutMs 单步超时；0 表示没指定，用各 Harness 自己的配置
 * @property {boolean} timeoutExplicit 0 是「没指定」还是「用户明确写的」
 * @property {object|null} budget 预算快照；null 表示没有记录
 * @property {'stop'|'broadcast'} planFallback 规划失败后的处置
 * @property {'shared'|'task'} workspaceIsolation 工作区隔离模式（批次 7；默认 shared，旧记录按 shared 读）
 * @property {object|null} mergeReport 合并报告：applied/conflicts/decisions/needsHuman（无记录为 null）
 * @property {TaskGraph|null} graph 任务图快照
 * @property {object|null} design 设计图（模板运行时才有）
 * @property {object[]|null} materials 输入材料清单（不存正文）
 * @property {object[]|null} crossProject 跨项目数据流向
 * @property {Array<{runId: string, projectId: string, stateAtStart: string}>|null} dependsOn 依赖的其他运行与启动时状态
 * @property {object[]|null} citations 结论对材料的引用
 * @property {object|null} recovery 恢复结论
 * @property {object|null} quality 质量报告
 * @property {object[]} sources 汇总的来源索引
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string|null} startedAt
 * @property {string|null} endedAt
 * @property {object|null} permission 授权快照；null 表示「当时没有记录」，不是默认权限
 * @property {object} envPolicy 注入子进程的变量名（不含值）
 * @property {boolean|null} [persistEvents] 本次运行事件落盘开关（null 跟随全局设置）
 * @property {object[]} events 原始状态事件；对外投影见 `PublicEvent`
 * @property {number} seq 事件序号
 * @property {object[]} failures 单个 Agent 的失败清单（不是整次任务失败）
 * @property {object|null} retry 重试上下文：第几次、从谁换到谁
 * @property {StepRecord[]} steps 已登记的步骤
 * @property {StepRecord|null} synthesis 汇总步骤
 */

/* ── 对外快照：HTTP / MCP / 导出共用的边界 ───────────────── */

/**
 * 状态事件。`detail` / `attempt` / `childRunId` 只在有值时出现，
 * 既有事件的形状保持不变。
 *
 * @typedef {object} PublicEvent
 * @property {number} seq
 * @property {string} at
 * @property {string} kind `run` / `step` / `synthesis` / `recovery`
 * @property {string} id
 * @property {string} name
 * @property {string} harnessId
 * @property {string|null} from 状态迁移前的那一档
 * @property {string} state
 * @property {string} reason
 * @property {boolean} rejected 被状态机拒绝的回退（只应出现在排查里）
 * @property {string} attempted 被拒绝时想迁到哪一档
 * @property {string} [detail] 恢复事件的原因（≤300 字）
 * @property {number} [attempt] 恢复的第几次
 * @property {string} [childRunId] 恢复到哪条运行
 * @property {string} [code] 结构化事件代码（assignment.decided / review.finding）
 * @property {string} [taskId] 关联任务 ID
 * @property {string} [role] 关联本地编排角色
 * @property {number} [round] 轮次
 * @property {number} [count] 计数
 * @property {string} [findingId] 关联 finding ID
 * @property {string} [status] 状态码
 * @property {string} [fromStatus] 变化前状态码
 * @property {string} [action] 动作码
 * @property {string} [category] finding 类别码
 * @property {string} [severity] finding 严重级别码
 * @property {number} [revision] 修订轮次
 * @property {string} [steerId] 批次 6B 插话记录 ID（只 ID，不含正文）
 * @property {string} [stepId] 批次 6B 插话应用到的步骤/检查点 ID
 * @property {number} [chars] 批次 6B 插话字符数（只计数）
 * @property {boolean} [exploration] 批次 8A 派活是否来自探索抽样
 * @property {string} [reasonCode] 批次 8A 派活原因码（exploration_sample 等短代码）
 */

/**
 * 步骤的对外投影：没有 `output`，只给长度。
 *
 * @typedef {object} PublicStep
 * @property {string} id
 * @property {string} harnessId
 * @property {string} name
 * @property {string} monogram
 * @property {string} role
 * @property {number} round
 * @property {number} attempt
 * @property {string} label
 * @property {object|null} failure
 * @property {string} taskId
 * @property {boolean} deliverable
 * @property {string} state
 * @property {string|null} stateAt
 * @property {'lane'|'slot'|null} waitingOn
 * @property {string|null} startedAt
 * @property {string|null} endedAt
 * @property {number|null} durationMs
 * @property {number|null} exitCode
 * @property {string} error
 * @property {string} reason
 * @property {boolean} truncated
 * @property {boolean} stdinMode
 * @property {number} filteredLines 展示过滤隐藏的行数
 * @property {number} filteredChars 展示过滤隐藏的字符数
 * @property {boolean} droppedAnswer 是否有回答内容被安全过滤丢弃
 * @property {string} dropReason 丢弃原因码（如 codex_unsafe_fence）
 * @property {number} diagnosticsTruncated 被预算截断的诊断续行数
 * @property {number} [parserUnknownEvents] 结构化解析遇到的未知 JSON 事件数
 * @property {number} [parserNonJsonLines] 结构化解析遇到的非 JSON 行数
 * @property {boolean} rawAvailable 是否有本地原始输出 sidecar
 * @property {boolean} rawTruncated 原始输出是否超出留档上限被截断
 * @property {boolean} stderrAvailable 是否保存了脱敏 stderr
 * @property {boolean} stderrTruncated stderr 是否被截断
 * @property {number} outputLimitChars 单步展示输出软上限触发值（0 表示未触发）
 * @property {number} outputSpilledChars 溢出落盘字数
 * @property {boolean} outputSpillSaved 溢出是否成功落盘
 * @property {boolean} outputSpillTruncated 溢出落盘是否触到硬上限
 * @property {number} outputLength 正文字符数；正文本身不在这里
 * @property {number} thinkingLength 思考过程字符数；思考正文也不在这里
 * @property {object|null} context
 * @property {object|null} limits
 * @property {{role:string,stance:string,focus:string}} [roundtableRole] 圆桌角色快照（角色化评审时才有）
 * @property {Array<{kind:string,text:string}>} [roleFindings] 角色化评审的结构化 finding（有界）
 * @property {'agree'|'disagree'|'abstain'|'unknown'} [roleVote] 角色化评审的结构化投票
 */

/**
 * `publicRun()` 的返回值：界面、MCP、导出看到的运行。
 *
 * 与 `RunRecord` 的差别都是刻意的：多了 `title`（按当前规则即时概括，不落盘）、
 * `artifacts`（产物索引）；`graph.tasks[].description` 截到 200 字；
 * `events` 只带最近 24 条；`steps[].output` 换成 `outputLength`。
 *
 * @typedef {object} PublicRun
 * @property {string} id
 * @property {'run'|'trial'} [kind] 运行种类（C-02）
 * @property {boolean} [trial] kind === 'trial' 的布尔投影
 * @property {string|null} [draftId] Phase 1 来源草稿 id（旧记录 null）
 * @property {number|null} [draftRevision] Phase 1 确认的草稿版本
 * @property {string|null} [confirmedBy] Phase 1 确认人（local-user / automation:<id>）
 * @property {string|null} [confirmedAt] Phase 1 确认时间
 * @property {string|null} [confirmedHash] Phase 1 确认的语义哈希
 * @property {number|null} [graphVersion] Phase 1 图模型版本（旧记录 null）
 * @property {{kind:'user'|'automation'|'legacy'|'rerun'}} [origin] Phase 1 运行来源
 * @property {string} threadId 同一话题的串（多轮协作）
 * @property {number} turn 第几轮对话（1 起）
 * @property {string|null} continuedFrom 上一轮的运行 id；首轮为 null
 * @property {object|null} forkedFrom 分叉来源（threadId / runId / turn / copiedTurns）或 null
 * @property {string} prompt
 * @property {string} projectId
 * @property {string} [workflowId] 来源工作流模板 id
 * @property {string} [workflowName] 来源工作流模板名称
 * @property {number|null} [workflowVersion] 启动当时的模板版本
 * @property {string} [workflowFingerprint] 执行内容指纹
 * @property {{id:string,name:string,version:number|null,fingerprint:string}|null} [workflow]
 * @property {object|null} [workflowSnapshot]
 * @property {{decision:'accepted'|'modified'|'rejected', at:string, note:string}|null} [userDecision]
 * @property {Array<{taskId:string, findingId:string, action:'waived'|'accepted-risk', at:string, note:string}>} [findingDecisions]
 * @property {object|null} decisionGate 工作流用户决定闸门快照
 * @property {object[]} [approvals] Phase 3 人工确认（approval）状态列表
 * @property {object[]} [askUsers] H1.2 向你提问（ask_user）等待/回答状态列表
 * @property {object|null} followup H2 运行中追问/断点续规划状态（仅摘要，不含正文；无则为 null）
 * @property {object[]} steerLog 批次 6B 受控插话队列/历史（有界，正文脱敏 ≤2000 字，无插话时为空数组）
 * @property {string|null} reworkRunId 「需修改」后发起的返工运行
 * @property {string} title 侧栏显示的概括，由 `summarizeTitle(prompt)` 现算
 * @property {string} mode
 * @property {boolean} [simpleRun] G4.2 简单只读直跑标记（隔离临时 cwd、不接触用户材料）
 * @property {string|null} parentRunId
 * @property {object|null} resumedFrom
 * @property {object|null} branchOf
 * @property {string} cwd
 * @property {string} workspace 工作空间归属（空串 = 无归属会话）
 * @property {string|null} archivedAt 会话归档时间；null 表示未归档
 * @property {string[]} harnessIds
 * @property {string} state
 * @property {'ok'|'partial'|null} outcome
 * @property {string} note
 * @property {Array<{code: string, params: object}>} [noteParts] 说明的结构化片段（A-10 收尾）
 * @property {boolean} cancelled
 * @property {number} rounds
 * @property {boolean} synthesize
 * @property {string|null} synthesizerId
 * @property {number} timeoutMs
 * @property {object|null} budget
 * @property {'stop'|'broadcast'} planFallback
 * @property {'shared'|'task'} workspaceIsolation 工作区隔离模式（默认 shared）
 * @property {object|null} mergeReport 合并报告（applied/conflicts/decisions/needsHuman）
 * @property {TaskGraph|null} graph
 * @property {object|null} recovery
 * @property {object[]} artifacts 产物索引（`buildArtifactIndex`）
 * @property {object[]|null} materials
 * @property {object[]|null} citations
 * @property {object[]|null} crossProject 只有引用与路径条数，不含绝对路径
 * @property {Array<{runId: string, projectId: string, stateAtStart: string}>|null} dependsOn
 * @property {object|null} quality
 * @property {object[]} sources
 * @property {string} createdAt
 * @property {string|null} startedAt
 * @property {string|null} endedAt
 * @property {string} updatedAt
 * @property {object|null} permission
 * @property {object} envPolicy
 * @property {object[]} failures
 * @property {boolean|null} [persistEvents] 事件按需落盘开关（null 跟随全局设置，true/false 为本次运行显式状态）
 * @property {PublicEvent[]} events 最近 24 条
 * @property {object|null} retry
 * @property {PublicStep[]} steps
 * @property {PublicStep|null} synthesis
 */

/* ── 任务图 ──────────────────────────────────────────────── */

/**
 * 任务图里的一个节点。
 *
 * 三种投影共用一个类型，按**最全的运行时形状**声明：`normalizeTask` 与执行器
 * 产出的字段最全；落盘（`sanitizeTaskGraph`）把 `output` 换成 `outputDigest`，
 * 并裁掉 `history` / `inputArtifacts`；对外（`publicGraph`）再裁掉 `requires` /
 * `expectedOutput` / `when` 与重试、复核策略。被裁掉的一律标为可选——按最全的
 * 形状读，缺的那一层就是没有。`status` 取值见 `task-graph/schema.js#TASK_STATUS`。
 *
 * @typedef {object} TaskSnapshot
 * @property {string} id
 * @property {string} title
 * @property {string} description
 * @property {string|null} assignedHarness 空表示「还没指定」，由分配器或用户决定
 * @property {string[]} dependencies
 * @property {string[]} [requires] 能力需求（词表 key）；对外快照不带
 * @property {string} [taskType] 任务类型/领域（批次 5 起模板 domain 可带入；缺省不出现）
 * @property {number} [contextBudgetChars] 任务级上下文预算覆盖（批次 6A；上限 400k）
 * @property {string[]} [expectedOutput] 对外快照不带
 * @property {string[]} [inputArtifacts] 落盘与对外都不带
 * @property {{ref: string, op: string, value: string, negate: boolean}|null} [when] 条件执行；对外也投影（脱敏限长）
 * @property {{mode: 'any'|'quorum', count: number, done?: number}|null} join 汇合策略；null 等于「都完成」
 * @property {boolean} [recoverySafe] 崩溃后重跑是否安全；对外快照不带
 * @property {boolean} [conditionEvaluated] 条件是否真的求过值；对外快照不带
 * @property {string} status `TASK_STATUS` 之一
 * @property {{maxAttempts: number, fallbackHarness: string|null}|null} [retryPolicy] 旧记录或对外快照为 null / 缺失
 * @property {string|null} [reviewer] 对外快照不带
 * @property {{maxRevisions: number, independence?: 'different-harness'|'different-provider'|'different-family'}} [reviewPolicy] 对外快照不带
 * @property {object[]} reviews 审查记录，一次修订一条：包含 revision/status、执行者与复核者身份
 *   （executorId/reviewerId/executorHarnessId/reviewerHarnessId、provider/family/model，未知为
 *   `unknown`）、策略 policy、independenceOk、失败原因 reason，以及结构化结论
 *   issues/criteria/summary/unverified/approvedArtifacts（A-01/A-02，限长限量）
 * @property {number} attempts 已尝试次数
 * @property {string} error
 * @property {string} [output] 完整输出；落盘与对外都不带（对外给 outputDigest）
 * @property {string[]} artifacts
 * @property {object[]} [history] 每一轮的失败原因与换人记录；落盘与对外都不带
 * @property {object|null} provenance 谁产出的、什么时候、产出了哪些文件
 * @property {boolean} [writesFiles] 节点声明的写文件白名单（模板；旧任务缺失）
 * @property {string} [kind] 节点/task kind（可选；旧任务缺失）
 * @property {string} [role] 本地编排角色标签（可选；旧任务缺失）
 * @property {'low'|'medium'|'high'} [riskLevel] 批次 8A 任务级风险等级（可选；高风险禁用探索采样）
 * @property {object|null} workspace 批次 7 任务级隔离记录（仅相对路径；默认 null）
 * @property {boolean} [ok] 执行器收尾时写的成败标记
 * @property {boolean} [needsHuman] 复核多轮未通过，需要人工处理
 * @property {boolean} [skipped] 条件不满足而跳过（与「完成」分开）
 * @property {object|null} [approval] Phase 3 人工确认闸门定义
 * @property {string} [approvalState] Phase 3 人工确认状态（pending/approved/rejected/expired/orphaned）
 * @property {object|null} [askUser] H1.2 向你提问定义（question/options/allowMultiple/allowFreeText/…）
 * @property {string} [askUserState] H1.2 提问状态（pending/answered/cancelled/expired/orphaned）
 * @property {object|null} [askUserAnswer] H1.2 用户回答（selected/freeText/text/at/by）
 * @property {object|null} [fanOut] Phase 3 运行期有界 fan-out 元数据
 * @property {object|null} [transform] Phase 3 确定性 transform 输出定义
 * @property {string} [outputDigest] 输出摘要（落盘、对外用）
 * @property {string[]} [assignmentReasons] 分配理由（落盘、对外用）
 * @property {object[]} [assignmentAudit] 批次 8A 有界派活审计（最多 32 条；公开只给摘要）
 * @property {string[]} [sharedArtifacts] 共享文件的路径列表
 * @property {Array<{path: string, owner: string}>} [artifactsShared] 共享文件与归属
 */

/**
 * 任务图快照。
 *
 * 运行时（`normalizeGraph`）与落盘快照（`sanitizeTaskGraph`）共用一个名字：
 * 前者带 `maxTasks` / `declared`，后者带 `nodeMap` / `truncated` / `ok` /
 * `progress`，所以这些字段都是可选的。
 *
 * @typedef {object} TaskGraph
 * @property {TaskSnapshot[]} tasks
 * @property {Object<string, string[]>} [nodeMap] 设计节点 → 运行时任务 id（验证节点会映射到被验证的任务）
 * @property {number} [maxTasks] 规划时的节点上限
 * @property {number} [declared] 原始条数：判断「是不是被截断了」
 * @property {number} [truncated] 被裁掉的任务数
 * @property {boolean} [ok] 质检结论
 * @property {Object<string, number>|null} [progress] 进度统计
 */

/**
 * 模板里的设计节点：`normalizeTask` 的**子集** + 画布字段。
 *
 * 不是完整的 `TaskSnapshot`：`normalizeDesignTask` 只保留执行意图，不含
 * `status` / `attempts` / `output` / `artifacts` 等运行时字段。用 Pick 明确
 * 列出这 13 个字段，而不是交叉整个 `TaskSnapshot`——后者会让读类型的人以为
 * 模板里也有运行状态。
 *
 * @typedef {Pick<TaskSnapshot, 'id'|'title'|'description'|'assignedHarness'|'dependencies'|'requires'|'expectedOutput'|'inputArtifacts'|'when'|'recoverySafe'|'retryPolicy'|'reviewer'|'reviewPolicy'> & DesignTaskFields} DesignTask
 */

/**
 * @typedef {object} DesignTaskFields
 * @property {'agent'|'input'|'output'|'condition'|'join'|'verify'|'subflow'} kind
 * @property {{x: number, y: number}|null} position 未布局时为 null，由界面自动布局
 * @property {string[]} files 输入/输出节点绑定的文件
 * @property {object|null} condition 条件节点表达式
 * @property {object|null} branch 分支节点
 * @property {'all'|'any'|'quorum'|null} joinMode
 * @property {number} joinCount
 * @property {string} templateId 子流程引用的模板 id
 */

/* ── 配置 ────────────────────────────────────────────────── */

/**
 * 一个 Harness 的完整画像：预设 + 用户覆盖 + 探测结论 + 前端要用的推导。
 *
 * 由 `config.js#listHarnesses()` 产出；`server.js#publicHarness` 再从中挑一部分
 * 给 `/api/state`。`auth` 里可能含凭据引用，但**永远不含密钥值**。
 *
 * @typedef {object} HarnessProfile
 * @property {string} id
 * @property {string} name
 * @property {string} monogram
 * @property {string} command 启动命令（可能已被用户覆盖）
 * @property {string[]} args
 * @property {string[]} [versionArgs] 探测版本用的参数
 * @property {string[]} [helpArgs] 读能力用的参数（子命令下的 --help）
 * @property {string[]} [probeArgs] 显式覆盖的探测参数
 * @property {string[]} [probePrefix]
 * @property {'argv'|'stdin'} promptTransport
 * @property {number} timeoutMs
 * @property {string} [baseUrlEnv] 自定义地址注入的变量名；空表示这个 CLI 没有
 * @property {'env'|'provider-overlay'} [baseUrlVia]
 * @property {string} [modelEnv]
 * @property {string[]} [modelArgs] 按次追加的模型参数模板（含 `{model}`）；不选模型时不传
 * @property {string} [wire] CLI 说的协议（`anthropic` / `openai`）
 * @property {{mode: string, credentialPaths?: string[], loginArgs?: string[], hint?: string, envKeys?: string[], homeEnv?: string, homeDefault?: string, configChecks?: {file: string, pattern: RegExp, jsonc?: boolean}[], credentialRefs?: {file: string, keys?: string[], providerFrom?: {file?: string, id?: string, fallback?: string}, defaultKey?: string}}} [auth] 凭据方式；自定义 Harness 可能没有
 * @property {string} [note]
 * @property {Object<string, string>} [env] 预设声明的环境变量
 * @property {string[]} envPassthrough
 * @property {string[]} envBlocked
 * @property {boolean} [enabled]
 * @property {string|null} resolvedCommand 实际解析到的可执行文件
 * @property {boolean} detected 是否安装
 * @property {string} version
 * @property {boolean} probeOk
 * @property {'none'|'ready'|'missing'|'conflict'|'unknown'} authStatus 凭据状态；`none` 表示这个 CLI 不需要凭据
 * @property {''|'secret'|'env'|'config'|'credential'} [authSource] login 型已检测到的凭据来源（界面措辞用）
 * @property {string} authDetail 凭据冲突的一句话说明；空串表示没有冲突
 * @property {string[]} [authDetailKeys] 冲突涉及的凭据键；界面按语言拼句（A-10）
 * @property {boolean} authUsesStore 这个 CLI 是否以自己的凭据库为准
 * @property {string} model 配的模型名；用不上时已被清空
 * @property {boolean} modelApplies 模型名会不会真的传给 CLI
 * @property {object} [modelPatch] 模型 overlay 的生成规格（flag / file / yaml 等），不是布尔；是否生效看 modelApplies
 * @property {boolean} bridgeApplies 界面上有没有转译开关
 * @property {boolean} bridgeSuggested
 * @property {'off'|'on'|'auto'} bridgeMode
 * @property {boolean} bridgeAuto
 * @property {string} bridgeReason
 * @property {boolean} bridge 现在开着没有
 * @property {boolean} launchOverridden 启动命令/参数是否被改过
 * @property {{confirmed: number, declared: number, unknown: number, total: number, source: string, at: string, stale: boolean, runtime: object|null, runtimeNote: string}} capabilitySummary
 */

/**
 * 一个 MCP 客户端的权限画像（身份）。`default` 是内置身份，配置里不能覆盖。
 *
 * `allow.*` 与 `actions.*` 是两道独立的闸：前者管「能碰哪些对象」，
 * 后者管「能做哪些动作」，两个都要过。
 *
 * @typedef {object} McpClientProfile
 * @property {string} id 小写字母/数字/-/_，2–32 字
 * @property {string} name
 * @property {boolean} implicit 是否由「没指定客户端」推出来的
 * @property {{harnesses: string[]|'*', projects: string[]|'*', workspaceRoots: string[], modes: string[]|'*'}} allow
 * @property {{read: boolean, dispatch: boolean, cancel: boolean, budget: boolean}} actions
 * @property {{read: boolean, run: boolean, allowedIds: string[], projects: string[]|'*'|null, requireConfirm: boolean}} workflows
 * @property {{maxActiveRuns: number, maxDispatchesPerMinute: number}} limits 0 表示不限
 * @property {boolean} requireConfirm
 */

/* ── 模板与触发器 ────────────────────────────────────────── */

/**
 * 一个工作流模板（画布上保存下来的那份设计图）。
 *
 * @typedef {object} WorkflowTemplate
 * @property {string} id `wf_` 前缀
 * @property {string} name
 * @property {string} description
 * @property {number} version 每次保存自增
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {Array<{name: string, label: string, type: string, required: boolean, default: string|number|boolean|null, options: string[], pattern: string, maxLength: number}>} params 运行参数声明（数组，已去重）
 * @property {{harnesses: string[], mode: string, rounds: number, synthesize: boolean, timeoutSec: number}} defaults
 * @property {string} [domain] 模板领域（C-01）
 * @property {string[]} [tags] 模板标签（D3，去重限长，旧模板默认为 []）
 * @property {string[]} [requiredCapabilities] 必需能力 token（C-01）
 * @property {string[]} [expectedDeliverables] 预期交付物（C-01）
 * @property {string[]} [acceptanceCriteria] 验收标准（C-01）
 * @property {'low'|'medium'|'high'} [riskLevel] 风险等级（C-01）
 * @property {string[]} [recommendedHarnesses] 推荐 Harness（C-01，建议性质）
 * @property {{required: boolean, independence: string, maxRevisions: number}} [reviewPolicy] 模板级复核策略（C-01）
 * @property {string} promptTemplate
 * @property {{tasks: DesignTask[], declared: number}} graph
 */

/**
 * 一条自动触发器：什么时候跑 + 跑哪个模板 + 用什么参数/预算。
 *
 * 触发器自己不执行任何东西，启动走 `workflows/launch.js`（与 HTTP 同一套校验）。
 * `secret` 只在 `type === 'webhook'` 时有意义，且**从不回传**给界面
 * （对外摘要由 `triggerSummary` 生成）。
 *
 * @typedef {object} Trigger
 * @property {string} id `trg_` 前缀
 * @property {string} name
 * @property {string} workflowId
 * @property {'schedule'|'file'|'webhook'|'manual'|'runComplete'|'mcp'|'github'} type 只取一种，不叠加
 * @property {boolean} enabled
 * @property {Object<string, string|number|boolean>} params 只收标量
 * @property {string} projectId
 * @property {string} cwd
 * @property {string[]} harnesses
 * @property {{everySec: number}} schedule
 * @property {{paths: string[], debounceSec: number, recursive: boolean}} files
 * @property {{minIntervalSec: number, maxRunsPerHour: number}} limits
 * @property {{policy: string, limits: object}|null} budget
 * @property {string} secret Webhook 口令；不落对外摘要
 * @property {{fullAccess: false, sandboxMode: 'inherit'|'off'|'prefer'|'required'}} permissions 自动化权限（fullAccess 永远 false）
 * @property {{approvalTimeoutMs?: number, onApprovalTimeout: 'cancel'|'complete', notifyOnFailure: boolean}} inboxPolicy 收件箱策略
 * @property {'pinned'|'latest'} graphPin 模板版本绑定策略（默认 pinned）
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {{lastRunAt: string, lastRunId: string, lastThreadId: string, threadIds: string[], eventKeys: string[], lastReason: string, lastState: string, lastError: string, runs: object[], failures: object[], runTimes: number[]}} stats
 */
