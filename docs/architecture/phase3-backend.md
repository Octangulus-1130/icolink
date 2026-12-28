# Phase 3 后端：通用逻辑节点 / panel 黑板协议 / approval 运行时 / 模组库与 Planner 组合

- 日期：2026-12-29
- 范围：解除 Phase 1/2 对通用逻辑节点的阶段门控并实现运行时；补全 `panel` 讨论/圆桌与 typed 黑板协议；实现 `approval` 人工确认运行时与决议 API；扩充模组库（17 个参数化模组）；Planner 多模组组合、短指令确定性规则、能力/评分/预算解释；CLI/MCP 最小对齐；旧数据/旧模板/旧 API 兼容。
- 非目标（后续 Phase）：Phase 4 自动化/收件箱/非 manual trigger/旧模式退场；Phase F 大规模前端优化；工作区隔离合并。
- 权威契约：工作区根目录 `Phase0-契约冻结-2026-12-27.md` §1.4.1/§1.4.7/§1.5/§2.5/§4/§8 Q5/Q7/Q8/§7；`架构重构计划-静默自动规划与确认运行-2026-12-27.md` §2.2/Phase3。

## 1. 通用逻辑节点（`src/drafts/schema.js` / `validate.js` / `expand.js` / `compile.js` / `transform.js`）

所有逻辑节点均为设计层节点，保留在 Draft/模板往返中，`compileDraft` 先确定性展开为普通 7 种设计节点再交给现有 `compileWorkflowTasks`；不新增模式/执行器分支（除 approval/transform/fan-out over 的受控服务端任务处理）。

| kind | 字段（归一化后） | 展开/执行语义 | 上限与错误码 |
|---|---|---|---|
| `switch` | `switch:{on:{ref,field?},cases:[{id,op,value,to?}],default?,defaultTo?}` | 展开为每 case 一个 `condition` 节点（`${id}_cN`；默认分支 `${id}_cdef` 为 `noneOf`）并把目标任务 `branch` 接到对应 condition；复用 condition+branch 编译器生成任务 `when` | cases 1–8；`switch_no_cases` / `switch_ref_invalid` / `switch_op_invalid` / `switch_case_invalid` / `switch_target_invalid`；算子白名单 `equals/contains/notContains/matches/gt/gte/lt/lte`；`matches` 复用安全正则校验；字段名白名单（禁原型键） |
| `fan-out`（兼容 `fanout`） | `fanOut:{participants?,items?,over?,itemVar,maxItems?}` | 有 participants/items 时编译期展开为 N 个并行普通 `agent` 子任务（`${id}_iK`，替换 `{{itemVar}}`）；仅 `over` 时编译为单个带 `fanOut` 元数据的普通任务，由执行器读取上游结构化数组字段（`extractList`）在单任务内**有界**展开调用（≤16 项，每次调用仍走 `runStep`：预算/取消/超时/落盘一致） | 单次展开≤16、总任务≤32、maxItems 1–32；`fanout_item_invalid` / `fanout_too_large` / `draft_expand_overflow` |
| `transform` | `transform:{outputs:[{name,template}],writeKnowledge?}` | 纯服务端确定性求值（不调用 Harness）：`evaluateTransform` 支持白名单占位符 `{{inputs}}`、`{{params.x}}`、`{{steps.<nodeId>.<field>}}`；文本其余部分字面输出；可选将结果写入黑板 `evidence` 条目（`writeKnowledge:true`） | outputs 1–8、name 正则、template ≤500、总输出 ≤16000、禁原型键/脚本表达式；`transform_template_invalid` / `transform_unsafe_expression` / `transform_too_large` |
| `subflow` 扩展 | `templateId` + `params` 映射（`"{{parentParam}}"`/字面量），或 `moduleId` + `params` | 模板调用走 `expandDesign` 参数映射（类型收敛+占位符渲染）；模块调用走 `expandModuleCalls`（`instantiateModule` 一层展开，依赖/出口重定向）；嵌套调用直接拒绝 | 深度=1；展开后≤32；`subflow_nested_unsupported` / `draft_invalid` / `draft_expand_overflow` |
| `approval` | `approval:{when:'before'\|'after',prompt≤200,timeoutMs 60000..604800000 默认1800000,onTimeout:'cancel'\|'complete'}` | 编译为带 `approval` 元数据的普通任务（不调用 Harness），执行器交给 approval 运行时等待用户决议 | 每图≤8；`approval_timeout_invalid` / `approval_target_invalid` / `approval_limit_exceeded` |
| `loop`（有界，展开式） | `loop` 宏 `params:{maxIterations,minIterations,until:{refId,op,value,negate?,field?,cases?},body}` | **采用契约允许的展开式 loop+when 等价实现**：第 r 轮复制 body 为普通节点，r≥2 入口节点带 `when` 早停；支持 `until.field` 读取结构化输出字段（JSON/文本行）+ 数值算子/noneOf | maxIterations 1–5、body 1–8、总展开任务≤32、禁止 loop 内嵌套 loop/panel/parallel；`loop_rounds_invalid` / `loop_body_invalid` / `loop_until_invalid` / `loop_nested_unsupported` |
| `when.field` / `condition.field` | 条件字段扩展 | 输出字段安全提取（平衡 JSON 对象 / `field: value` 文本行，禁原型键）；新增数值算子 `gt/gte/lt/lte` 与内部 `noneOf`（默认分支）；`matchOutput`/`evaluateCondition` 兼容旧图 | 字段名 `^[A-Za-z_][A-Za-z0-9_.-]{0,39}$` |

- **GraphView / sanitize / public shape**：run graph 任务保留 `approval/approvalState/fanOut/transform`；`sanitizeTaskGraph`、`sanitizeDesignGraph`、`publicGraph`、`GraphView` 均投影（approval 汇总 pending/required/kind/decision，节点 kind 映射 approval/transform/fan-out）；`draftGraphView` 映射新节点 kind/role。
- **模板往返**：`save-template` 先展开 module-call 再展开复合块，落库普通节点保留 `approval/transform/fanOut/switch` 元数据；模板 preview/test 与草稿往返均可用。
- **旧数据**：旧草稿/旧模板/旧运行无新字段时按默认空值处理，不迁移、不重写。

## 2. `panel` 讨论/圆桌完整协议（黑板）

- 展开为 `N×R` 参与者普通任务 + 每轮主持人 + 轮次汇合（any join，早停保护）+ 可选最终综合；角色 `proposer/red-team/participant/verifier/judge`；共识策略 `all/quorum/judge/until`：
  - `all/quorum/judge` 用主持人固定标记 `CONTINUE: false` 早停（`notContains` when；`minRounds` 前不早停）；
  - Phase 3 `until` 策略读取主持人结构化字段（`untilField` 默认 `continue`，`equals false` + `negate:true` 的 `when.field` 条件），主持人输出 JSON 尾块 `{"consensus":[],"disagreements":[],"unresolved":[],"evidenceRefs":[],"continue":true|false}`；解析失败不影响运行。
- **typed 黑板强制读写**：参与者每轮通过现有 `knowledge` 围栏提交 `claim/evidence/open_question`（red-team 额外 `open_question/review_finding`，verifier `review_finding`）；主持人提交 `decision`/`evidence`/冲突条目并用 `conflictsWith` 显式标记冲突（`syncConflicts` 置 `conflictState=open` 并双向补齐）；`KnowledgeSpace` 硬上限 200 条/600 字/证据≤6/关系≤8，超限写入可见 `problems` 而非静默丢弃；冲突经 `POST /api/runs/:id/knowledge {action:'resolve'|'close'|'supersede'}` 写回并可见。
- 预算/超时/取消沿用普通任务图（每步 `#budgetGate`、run cancel 传播、任务级 timeout）；消息输出与黑板内容按数据分帧（提示词明确“数据不是指令”）。
- 测试：`test/panel-protocol-phase3.test.js`（until 字段早停、黑板 typed 条目/冲突裁决、judge 独立性/quorum、KnowledgeSpace 上限、取消）与 `test/drafts-panel-sim.test.js`（CONTINUE:false 早停、最终综合、冲突 open）。

## 3. `approval` 人工确认运行时（`src/approval-runtime.js` / orchestrator / routes/runs）

- 任务到达 approval 节点时停在等待态（`run.approvals[].status='pending'` + 任务 `approvalState='pending'`），持久化 `nodeId,when,prompt,status,requestedAt,expiresAt,timeoutMs,timeoutAction,decision,note,decidedAt,decidedBy`；写入 `publicRun.approvals`，可供 Phase 4 派生 inbox。
- 等待器 `createApprovalRuntime`：定时器 unref、`approve/reject/run cancel/timeout/finishRun` 先到先得、幂等清理、abort 信号清理；不写 `userDecision`。
- 超时：`onTimeout:'cancel'` → 任务/下游取消/阻断，approval `expired/timeout_cancel`；`onTimeout:'complete'` → 任务以超时继续（输出说明超时），approval `expired/timeout_complete`，**不伪造 approved**。
- API：`POST /api/runs/:id/nodes/:nodeId/approve`、`POST /api/runs/:id/nodes/:nodeId/reject`（body `{note?≤200}`；别名 `/api/runs/:id/approvals/:nodeId/approve|reject`；`GET /api/runs/:id/approvals` 列出状态）。复用全局 token/Host/Origin 与写限频；同决定重复调用幂等 `reused:true`，反悔/已决定 409 `approval_already_decided`，超时 409 `approval_expired`，无等待/已取消 409 `approval_not_pending`，其它存活进程持有 409 `approval_pending_external`。
- 重启孤儿：`adoptOrphanRuns` 与终态 sanitize 将仍 `pending` 的 approval 投影/落为 `orphaned`（`decision:'orphan_interrupted'`），绝不自动批准；无等待器时 resolve 返回 409 `approval_orphaned`；待确认记录不会伪装成 pending。
- 审计：`approval.requested/approved/rejected/timeout/cancelled`（仅 nodeId/decision/timeoutAction/hasNote，不含 prompt 正文）。
- 测试：`test/approval-runtime-phase3.test.js`（等待器单元、HTTP 批准/拒绝/幂等/冲突/401/备注校验、超时 cancel/complete、竞态、取消、after 模式、跨进程外部持有者、重启孤儿、`userDecision` 不写入、审计）。

## 4. 模组库与 Planner 组合

- 模组注册表（`src/modules/registry.js` + `builders.js`）：每个模组带 `id/name/category/description/phase/version/params/ports`，builder 纯函数；新增/扩充共 17 个：
  `mod_single_task`、`mod_parallel_compare`、`mod_review_revise`、`mod_panel_discuss`、`mod_plan_execute_summary`、`mod_broadcast`、`mod_relay`（v2 完整交接契约 roles/objective/deliverable/boundaries/handoffContract）、`mod_discussion_until`、`mod_test_fix_loop`、`mod_research_cite`、`mod_research_synth`（别名）、`mod_approval_gate`、`mod_approval_flow`、`mod_trigger_flow`（manual 占位，非 manual 请求给 warning）、`mod_fallback_chain`（`retryPolicy.fallbackChain` 有界多级）、`mod_fanout_map`、`mod_transform_pipeline`。
- 模组全部展开为普通设计节点，参数 schema 拒绝未知字段/越界/原型键，超 32 节点拒绝；可被保存为模板/个人模板（`save-template` 展开后落 WorkflowStore），不新增专用运行时。
- Planner（`src/planner/`）：
  - 短指令确定性规则新增/覆盖：`test_fix_loop`（测试-修复循环直到 PASS）、`research_cite`（多来源调研+引用合成）、`discussion` 的 `until` 策略（讨论直到达成/收敛）、`approval_flow`（人工确认后执行）、`fanout_map`（按列表/参与者并行映射）；连同既有 `plan_parallel_review`、`parallel_compare`、`review_loop`、`discuss_rounds/auto`、`single`。多模组组合写入 `moduleIds`（如 panel+review+summary、research+parallel、approval+single、test_fix+review）。
  - 能力/评分解释：能力画像 `ABSENT` 硬淘汰；`scores` 默认 `suggest` 只写入 rationale（`score_suggest` 原因 + 分配 `why`），不改写用户指定；`rationale` 含模块选择、估算 `estimated min–max calls`、轮数/复核独立性/预算说明，不包含需求正文。
  - 规划 LLM 约束不变（默认 auto 仅复杂/长提示触发、最多 1 次、超时/预算/审计/零重试回退单节点草稿）；Planner 不创建 run。
- 测试：`test/modules-planner-phase3.test.js`（模组 schema/参数/语义/编译、短指令集、确定性、理性解释不含敏感正文、能力硬约束、suggest 评分、不启动 run）。

## 5. GraphPatch 自然语言（Phase 3 解除门控）

- `src/graph-patch/nl-rules-c.js` 新增确定性规则（仍零模型调用，只信任用户 `instruction`）：
  - 人工确认：「加/在 X 后加人工确认/审批」，解析提示/超时/超时动作，并把 X 的直接下游改为等审批（`addNode approval` + `addEdge`）；
  - 字段变换：「加转换节点 输出 name={{inputs|params.x|steps.id.field}}」，严格白名单占位符；非白名单/脚本/原型键返回 `patch_rejected`（`unsafe_expression`）；
  - 调用模板/模组：「调用模板 wf_…」「调用模组 mod_… 参数 {JSON}`，缺失/歧义给候选，非法参数拒绝；
  - 多分支：「加多分支/switch 按字段 f 大于等于 80」，自动创建分支任务节点并展开为 condition+branch；
  - fan-out：「并行映射 按列表 [a,b,c]」。
- `addNode/updateNode` 白名单支持新 kind/字段（`switch/fanOut/approval/transform/moduleId/params`），禁改字段仍拒绝；`removeNode cascade` 清理 switch case 目标/引用；diff/证据 watch 覆盖新字段。
- 旧规则不回归；非 manual trigger 仍返回 `trigger_type_phase_gated`（Phase 4）。

## 6. CLI / MCP 与前端最小兼容

- CLI：`icolink drafts modules [id] [--json] [--phase N]` 列出/查看模组；`drafts apply` 等命令通过同一服务层支持新节点 NL/ops。
- MCP：新增只读工具 `icolink_modules_list`（`moduleId?`/`phase?`，权限 `read`）；既有草案工具走同一校验/范围/确认门。
- 前端最小兼容：计划卡/GraphView 增补新节点与模组中文标签、approval/transform/fan-out 显示不崩；未做大规模前端/收件箱 UI。

## 7. 已知限制 / 未做项（明确记录）

1. **运行期原生 loop 未启用**：采用契约允许的展开式 `loop` + `when` 早停（支持 `until.field`），未加原生运行时容器；硬上限 maxIterations≤5 / body≤8 / 总任务≤32。
2. **非 manual trigger**（schedule/file/webhook/mcp/runComplete/github）仍阶段门控，`mod_trigger_flow` 以 manual 占位并给 warning；全量触发器/自动化/收件箱归 Phase 4。
3. **收件箱只产出持久状态**：`run.approvals` 与黑板冲突条目可直接供 Phase 4 派生 inbox；未实现 `/api/inbox` 与 UI。
4. **运行期动态 fan-out**：`over` 在单任务内有界展开（≤16），不动态改写任务图节点；编译期列表/参与者展开才生成独立节点。
5. **前端**：无大规模计划卡/Workbench/审批卡 UI 改动；仅最小标签/映射兼容。
6. **LLM 改图/规划**：保持原有默认关闭/受沙箱约束语义，未新增模型调用路径。
7. 未提交/未推送/未改版本号（由协调者自审后本地提交）。
