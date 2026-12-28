# Phase 2 后端：GraphPatch / 草稿编辑版本 / 线程事件

- 日期：2026-12-29
- 范围：后端优先补齐 Phase 0 契约中的自然语言改图、草稿编辑/版本/撤销/重规划、线程事件/SSE 与 CLI/MCP 最小对齐；不包含前端完整计划卡/对话改图 UI/Workbench 大改（Phase F）。
- 权威契约：工作区根目录 `Phase0-契约冻结-2026-12-27.md` §1/§3/§5/§7。

## 1. 自然语言 GraphPatch（`src/graph-patch/`）

- `src/graph-patch/nl.js`：确定性规则编译器，零模型调用，只读取用户 `instruction` 与选中节点上下文；节点输出/文件/黑板内容不会进入。
  - 意图分类：普通消息（`not_edit_instruction`）、明确改图、歧义（`patch_ambiguous` + 候选）、不支持（`patch_unsupported` + 建议）、未知 Harness（`patch_unknown_harness` + 候选）、注入/越权（`patch_rejected`）、`/改图`/`/flow`/`/replan`。
  - 指代解析：`@节点id`、标题/id 子串、`#序号`、角色词（复核者/汇总/讨论/并行/循环/条件/触发器/第一个/最后一个）、`selectedNodeId` 消歧；多命中且无选中不静默猜测。
  - 规则覆盖：执行者/复核者/参与者换人、加/去复核、只挑错、加/删任务与级联清理、加/断连线、讨论/圆桌（参与者、轮数、共识 all/quorum/judge、去掉末轮）、并行组（新建/包节点）、迭代（包选中/节点、最多 5 次）、条件节点、预算（减半/翻倍/数值/策略/清空）、超时（秒/分钟/减半/清空）、manual 触发器占位与启停、标题/提示词/参与者角色编辑、重规划。
  - 人工确认 `approval` 与 `switch/fan-out/transform`/运行期 `loop`/非 manual trigger 按阶段门控返回 `patch_unsupported` 或 `trigger_type_phase_gated`。
- `src/graph-patch/llm.js`：可选 LLM patch 回退，默认 `settings.patch.llm.enabled=false` 关闭。开启后仅对“明确改图意图但规则未覆盖”的指令最多调用 1 次（默认超时 30s、上限 60s、默认限频 10 次/分钟、预算上限为 0 时拒绝）；草稿摘要/指令放入单个 JSON 负载并转义 `< > &` 作为数据；输出只解析 JSON 并校验 op 白名单/禁止字段，随后仍走 `applyGraphOps` 事务校验；默认 runner 要求沙箱强制生效（只读/禁网，缺失则失败关闭）、不传 secrets/envPassthrough，测试/嵌入仅通过 `__patchLlmCall` 注入；失败/超时/坏输出/禁用字段回退 `patch_unsupported` 并带 `llmFallback`，审计 `patch.llm`（仅耗时/用量/原因/字符数，不含正文），返回的 usage（含失败）按台账记录，不创建 run。
- `src/graph-patch/index.js`：白名单 op：`addNode/updateNode/removeNode/addEdge/removeEdge/addParallelGroup/addIteration/addReview/addDiscussion/updateParams/updateBudget/updateTrigger/updateLayout/updateParticipant`；禁止字段 `confirmed*/consumed*/runClaim/target/threadId/permissions/imports/fullAccess/secret/rawScript/eval` 等；事务应用（任一失败整体拒绝）；`removeNode cascade` 传递清理被删节点及因此失上游的 verify/condition 以及对它们的下游依赖/分支/条件引用；`updateTrigger` 仅在新建 manual trigger 时自动接到根节点（启停已有 trigger 不改结构）；预算按全局上限夹紧并写 warning；`updateNode.reviewer` 与 Draft 校验强制不同 Harness 独立性。
- 风险分级（`diffDrafts` + `impact.risk`）：low / medium / high（删 ≥2 节点、新增 >4 节点、批量重连 ≥4 边、预算 >1.5× 或超上限一半、**任意 trigger 新增/修改/删除**）；high 的 apply 必须 `riskAck:true`，否则 422 `patch_confirm_required`。

## 2. 草稿编辑 / 版本 / 撤销 / 重规划 API

- `PATCH /api/drafts/:id`：`graph` 与 `ops` 二选一（混传 400 `patch_mixed_input`）；与 `apply-patch.ops` 共用 `computeCandidateFromOps` 校验/哈希/风险/审计/事件；`baseRevision` 乐观锁；默认允许保存非硬校验问题草稿并返回 `validation`，`strict:true` 或硬上限违规 400 不落盘；高风险需 `riskAck`（422 `patch_confirm_required`）。
- `POST /api/drafts/:id/apply-patch`：`{baseRevision, instruction?, ops?, selectedNodeId?, mode?:'preview'|'apply', target?:'draft'|'new-draft', riskAck?, requestId?}`；preview 不落盘；apply 写 `drafts.json` + 历史快照 + 事件 + 审计；`requestId` 8–128 位幂等（NL/LLM 解析前即返回 `reused:true`；new-draft 派生按草稿+requestId 串行防并发重复创建）；旧 `baseRevision` 409 `draft_stale` 附 `currentRevision/currentHash`；运行中默认 409 `draft_running_readonly`，`target:'new-draft'` 基于当前快照派生新草稿并挂到同线程新 Turn（`appliesToRun:false`，201，并广播 draft.created/turn.created/thread.updated）。
- 版本/撤销：`GET /api/drafts/:id/history`（元数据）、`GET /api/drafts/:id/versions`（别名）、`GET /api/drafts/:id/history/:rev`（经 publicDraft 白名单投影的快照）、`GET /api/drafts/:id/diff?from=&to=`（差异）、`POST /api/drafts/:id/undo {baseRevision,toRevision?}`（恢复为新 revision，确认失效，可 redo）、`POST /api/drafts/:id/fork`（新草稿 + 新 Turn，清确认）。
- 重规划：`POST /api/drafts/:id/replan`（`/revise` 别名）`{baseRevision, instruction?, mode?:'preview'|'apply', target?:'draft'|'new-draft', planMode?, moduleId?}`；复用 Planner/模组/估计，不启动 run；默认 preview 返回 `proposedDraft/plan/diff`，apply 写新 revision（`history.source='replan'`，确认失效）或 new-draft 201。`apply-patch {instruction:'重新规划…'}` 只返回预览提案（`applied:false`），不自动替换草稿。
- 确认语义：语义变化清空 active `confirmedRevision/Hash/At/By`；纯 `updateLayout` 仅 `revision++` 保持确认有效与语义哈希不变；undo 后必须重新确认。
- 模板：`save-template` 继续按 Phase 1 约定把复合块展开为普通节点落 `WorkflowStore`（不保留复合块折叠元数据；trigger 不入模板），保留 params/defaults/promptTemplate/graph 与版本历史；模板→草稿→确认运行→运行快照→草稿往返不丢可执行字段。

## 3. 线程事件与 SSE

- `GET /api/threads/:id/stream?afterSeq=`：NDJSON 响应（token 鉴权，只读限频 240/min，并发连接上限 64，断线/错误自动清理订阅，慢客户端长期背压或连接超过 30 分钟主动释放槽位）。
- 包络 `{v:2,seq,ts,threadId,runId,draftId,type,payload}`；seq 线程内单调递增；每线程环形缓冲 500 条或 2 分钟。
- 首次连接/无法补齐（超窗、重启、afterSeq 超前）发 `thread.snapshot {reset:true,seq,...}`；可补齐时只重放 `afterSeq` 之后的事件并订阅实时事件；15s `ping`；同 seq 去重。
- 事件类型：`thread.snapshot/created/updated/title`、`turn.created`、`plan.updated`、`draft.created/updated/patch_applied/confirmed/abandoned`、`graph.snapshot`、`graph.node`（≤12 节点增量，否则快照）、`run.snapshot`（瘦身不超过 48KB，不含步骤长输出/上下文）。
- 负载与脱敏：`draft.updated` 等草稿事件 ≤32KB，超限把 `description` 截到 200 字并带 `truncated:true`；事件统一经 `sanitizeEventPayload` 大小写不敏感剔除 secret/apiKey/token/authorization/headers/env/credentials/confirmations/runClaim/fullAccess 等敏感键、将 `cwd/workspace/textPath/path` 置空、任意字符串内 Windows/UNC/常见 Unix 绝对路径替换为 `[path]`、字符串限长 4000，并拒绝原型键；总线对超过 64KB 的 payload 整体截断，空闲线程状态 2 分钟后回收且总线程状态上限 500。
- 旧 `GET /api/runs/:id/stream` 保持兼容不变。

## 4. CLI / MCP

- CLI：`icolink drafts apply|versions|undo|replan`，`drafts patch --risk-ack/--strict`；`--json` 纯 JSON；写操作走 `withWrite` 写入租约。
- MCP：`icolink_draft_patch`（dispatch）、`icolink_draft_undo`（dispatch）、`icolink_draft_versions`（read）；`icolink_draft_apply_patch` 支持 `instruction/selectedNodeId/riskAck`；权限沿用 `read/dispatch` 与 `requireConfirm`（高风险客户端需 `confirm:true`），继续受项目/工作区/Harness 范围约束；受限客户端的范围/Harness（含子工作流模板与解析后的 target）在服务层事务内、落盘前校验，失败不写入。

## 5. 已知限制

1. 前端完整计划卡编辑、对话改图 UI（diff 卡/候选 chips）、Workbench 编辑/版本 UI 未实现，留待前端大改阶段；当前仅保持 Phase 1 最小计划卡与确认运行。
2. Phase 3/4 逻辑节点（`approval/switch/fan-out/transform`/运行期 `loop`/非 manual `trigger`）仍阶段门控。
3. LLM 改图默认关闭；开启时需可用 Harness，默认 runner 要求强制沙箱（只读/禁网）可用否则失败关闭且不传 secrets/envPassthrough，测试/嵌入仅通过 `__patchLlmCall` 注入。
4. 模板保存按 Phase 1 约定展开复合块，不保留折叠元数据。
5. 线程事件缓冲为进程内存，重启后 seq 归零，客户端依赖 `thread.snapshot reset:true` 恢复。
6. 触发器启停要求草稿已存在 trigger 节点；只有显式添加/占位才新建并接根节点；删除唯一 trigger 也按 high 风险需 riskAck。
7. 重规划检测仅匹配指令前缀（`重新规划…`/`/replan` 等），不会劫持普通改标题/改提示词指令。
