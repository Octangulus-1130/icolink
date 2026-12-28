# Phase 4 后端收尾：trigger 节点与自动化融合、收件箱、旧模式退场与 CLI/MCP 对齐

- 日期：2026-12-29
- 范围：后端重构 Phase 4（后端收尾）及 Phase 1–4 后端总览；不做大规模前端 UI（Phase F）。
- 权威契约：`Phase0-契约冻结-2026-12-27.md`（A5/API、C 自动化/触发器/权限/Inbox、§2.4 自动化预授权/Q4、§3 API/CLI/MCP、§7 测试矩阵）、`架构重构计划-静默自动规划与确认运行-2026-12-27.md`（Phase 4、§0.1 后端优先）、`统一交互架构与双视窗设计-2026-12-27.md`（C 自动化融合、G 修订：自动化 = 流内 trigger 节点 + 低层级总览）。

## 0. Phase 1–4 后端总览（新流程）

```
用户需求
  → POST /api/threads（/threads/:id/turns）：Planner/模组生成 DraftGraph（不执行）
  → 用户手动编辑(PATCH / drafts) 或 对话改图(POST /api/drafts/:id/apply-patch)
  → 确认并运行（POST /api/drafts/:id/run {confirmedRevision, confirm:true}）
  → 编译 Draft → GraphRun（orchestrator.start + task-graph 唯一内核）
  → 普通 Thread / Turn 事件与线程 SSE（/api/threads/:id/stream）
```

- **唯一执行路径**：任何新执行都必须经过已确认的 DraftGraph；旧 `/api/run`、`/api/runs/:id/turns`、`/api/workflows/:id/run|trial` 等兼容入口在缺少 `confirm:true` 时只返回 `202` 草稿计划（`X-Icolink-Deprecated`），不创建 run。
- **旧四模式退场**：`broadcast/relay/roundtable/lead`（`discuss` 归一 `roundtable`）不再是外部模式/专用运行时。旧 `mode` 请求只作为兼容语义映射到内置普通模组（`mod_broadcast` / `mod_relay` / `mod_panel_discuss` / `mod_plan_execute_summary`）生成 DraftGraph，并继续走确认门；旧策略引擎保留为旧运行只读投影与兼容路径，文档与 UI 不再提供模式选择入口。内置预设模板/模组只是普通图/模板片段，可查看、编辑、复制、删除，没有特殊类型。
- **自动化预授权**：带启用 `trigger` 节点的模板/流程版本 + 参数/权限/预算/收件箱策略 = 自动化（`triggers.json` 原地 schema v2 扩展，旧记录缺省内存补默认、不重写旧文件直到下次保存）。授权绑定模板版本 + 内容指纹（默认 `graphPin:'pinned'`），模板产生新版本后默认不自动跟随，需要重新授权（`automation_reauthorization_required`）；`fullAccess` 强制 `false`；预算按全局上限夹紧。
- **收件箱**：派生自有运行/决定闸门/预算暂停/审批/待人工复核/知识冲突/自动化失败，不成为第二套 run 状态；仅把已读/忽略/处置结果写入有界的 `inbox-state.json`（≤500 条）。

## 1. Phase 4 交付明细

### 1.1 trigger 节点与自动化融合

- **DraftGraph trigger 节点**（`src/drafts/schema.js`、`src/drafts/validate.js`）：
  - 支持 `type`：`manual | schedule | file | webhook | runComplete | mcp`；`github` 在 Phase 4 保持门控/默认关闭（`trigger_type_phase_gated`），不新增任何外网监听或经 `network.js` 出站请求。
  - 必须是流起点（`dependencies=[]`、无入边）、至少一条出边、每草稿最多 1 个；不计入展开任务数但计入节点上限；`compileDraft` 跳过它；`save-template` 不把 trigger 写进模板。
  - 属性：`enabled`、`schedule.everySec`（60–604800）、`files.{paths≤8×300,debounceSec,recursive}`、`limits.{minIntervalSec,maxRunsPerHour}`、`params`（≤12 标量，原型键拒绝）、`permissions.{fullAccess:false,sandboxMode}`、`budget`、`inboxPolicy`、`graphPin`、`runComplete.{target,onStates}`。`secret` 永不进入草稿/模板/公开响应，只落 `triggers.json` 只写字段。
  - GraphPatch `updateTrigger` 与自然语言改图解除非 manual 门控：可设置/编辑 schedule/file/webhook/runComplete/mcp；仍拒绝 `secret`、`fullAccess:true`、非法 sandboxMode、GitHub 与禁止字段；高风险规则不变。
- **自动化服务与 API**（`src/automations/service.js`、`src/routes/triggers.js`，统一处理 `/api/automations` 与旧 `/api/triggers`，旧路径带 `X-Icolink-Deprecated: legacy-triggers`）：
  - `GET/POST /api/automations`、`GET/PATCH/DELETE /api/automations/:id`、`POST /api/automations/:id/pause|resume|run|fire|test|cancel-last|cancel`、`GET /api/automations/:id/runs|history`；旧 `/api/triggers*` 保留别名与字段兼容。
  - 列表每项含 `kind:'automation'`、摘要 + `status{armed,paused,templateMissing,missingHarness,nextRunAt,lastRunAt,lastRunId,lastThreadId,lastState,lastError,lastSkipCode,graphPin,templateVersionPinned,templateVersionCurrent,needsReauthorization,permissions,graphSummary}`；`secret` 只回 `hasSecret`。
  - 创建/修改/启用需 `confirm:true`（仅停用是收紧权限无需确认）；`pause` 直接停用；`resume` 需 `confirm:true` 并重新绑定当前模板版本/指纹并写审计 `automation.authorization_updated`。请求体中的 `stats` 被忽略（服务器持有统计/去重键）；删除与停止最近运行写 `automation.deleted`/`automation.cancelled` 审计。
  - `save-automation` 从草稿 trigger 节点与请求体合并属性，强制 `fullAccess=false`、校验 sandboxMode、预算夹紧、绑定保存时模板版本/指纹，写 `automation.authorized` 审计。
  - **触发运行**：`TriggerManager.fire` 仍受限频（`minIntervalSec`、`maxRunsPerHour`）、事件去重（文件/定时/Webhook 使用内存时间窗；`runComplete` 与 MCP `eventId` 额外写持久 `stats.eventKeys`，避免重启重复但不影响文件触发器后续变化）、模板/版本/指纹/项目/工作区/参数/预算校验；启动后通过 `launchWorkflow` 生成普通 Thread + Turn + 内部 Draft（`source:'run-snapshot'`、`confirmedBy:'automation:<id>'`、`consumedByRunId`）+ GraphRun（`origin.kind='automation'`、`automation{...}`，含草稿/确认溯源）；`stats.lastThreadId/threadIds` 与 `nextRunAt` 派生可查；审计 `automation.fired`（`manual_fire` 区分人工立即运行）。`runComplete` 回放按触发器授权时间过滤，不把授权前的历史终态运行当作新事件。
  - **权限/安全**：无人值守 `fullAccess` 禁止（API 409 `automation_full_access_forbidden`、草稿校验/触发双重拒绝）；沙箱策略只能继承全局或更严（`off < prefer < required`）；`required` 在本机无可用机制时触发前 fail-closed 跳过（`automation_sandbox_unavailable`，记录 skip 与 `automation.skipped` 审计，进收件箱失败通知），并把有效沙箱策略传给编排层强制生效；触发变量白名单替换（`{{trigger.name}}`/`{{trigger.type}}`/`{{trigger.id}}`/`{{event.at}}`/`{{event.id}}`/`{{event.state}}`/`{{event.runId}}`/`{{event.path}}`/`{{event.name}}`/`{{event.reason}}`，去控制字符/花括号/限长，未知占位原样保留）；文件监听路径仍须 realpath 落在授权根内；并发 single-flight `#firing`。
- **runComplete 触发**：`TriggerManager.start` 订阅 `Store.onEvent`，任何运行进入终态时匹配已启用 `runComplete` 触发器（target `runId/threadId/automationId` + `onStates` 默认 COMPLETED/FAILED/TIMED_OUT）；同一上游 run 持久去重（`eventKey`）；自动链深度 ≤3（`origin.chainDepth`，超限 `automation_chain_depth`）；限频/小时上限/预算/审计沿用同一 `fire` 路径；必须显式启动常驻服务才运行（CLI 一次性命令不调度）。
- **mcp 触发**：MCP 客户端通过 `icolink_automations_fire`（需 `dispatch` 权限、`confirm:true`、配额、项目/工作区/Harness 范围）触发自动化；`eventId` 持久幂等；不新增监听端口；与本地 `/api/automations/:id/run` 共用同一 `fireAutomation` 服务层校验。
- `schedule/file/webhook/manual` 继续沿用既有入口与限频/去重；`manual`（或 `/run` 默认 `manual:true`）是一次用户显式动作，允许暂停状态下立即运行一次但不重新启用，仍受预算/审批/限频/权限约束。

### 1.2 收件箱（Inbox）

- **服务**：`src/inbox/service.js`；**路由**：`src/routes/inbox.js`。
- 六类派生项（按优先级排序，上限 200 项，默认 pending）：
  - `decision`：`run.decisionGate.pending=true` 且非终态；超时后显示 `expired`（不自动批准/不伪造 `userDecision`）；动作 `accept/modify/reject`。
  - `budget`：`run.budget.paused=true` 且策略 `ask`；动作 `grant/deny`；`grant.limits` 再经全局预算上限夹紧。
  - `approval`：`run.approvals[]` 中 `status=pending` 且非终态；动作 `approve/reject`；HTTP 409/跨进程错误如实透传。
  - `review_human`：运行任务 `needsHuman=true`；动作 `acknowledge/ignore`（仅记录处置状态，不改运行）。
  - `knowledge_conflict`：知识条目 `conflictState='open'`；动作 `resolve/close/supersede`，分发给 `orchestrator.reviewKnowledge`。
  - `automation_failure`：自动化失败环与安全跳过（sandbox 不可用/fullAccess/需重新授权）；通知类，动作 `ignore` 或 `POST /api/inbox/read`；`inboxPolicy.notifyOnFailure=false` 可关闭。
- **API**：
  - `GET /api/inbox?state=pending|all&kind=&projectId=&limit<=100&cursor=&` → `{items[], countsByKind, pending, total, state, nextCursor}`；`GET /api/inbox/count` 返回 `{pending, countsByKind}`；`POST /api/inbox/read {ids}` 只作用于通知类。只读 120/min、写 30/min、server token/Origin 校验。
  - 条目投影白名单：`id/kind/state/threadId/runId/nodeId/automationId/projectId/title/summary(≤200)/createdAt/expiresAt/actions/read/resolvedAt/resolution`；不返回 prompt 原文、任务描述、知识正文或原始错误正文。
  - `POST /api/inbox/:itemId/resolve {action, note?, limits?, content?}`：严格解析 itemId（按 kind 的固定正则，防伪造跨 run/跨节点操作），重新从实时来源派生校验存在/状态/过期，再分发到既有 service（决定闸门/预算授权/审批/知识裁决/忽略记录）。
  - **幂等/冲突**：已解决条目同动作重复调用返回 `200 {reused:true}` 且不重复分发；不同动作返回 `409 inbox_already_resolved`；来源缺失 `404 inbox_item_missing`；过期 `409 inbox_item_expired`；阻塞类不能 `ignore`（`400 inbox_action_invalid`）。
  - 审计 `inbox.resolved`（只记 itemId/kind/action/reused/runId/automationId/projectId/hasNote，不含备注或正文）；状态文件 `inbox-state.json` 原子写、归档上限 500 条。

### 1.3 旧四模式清理与兼容映射

- 外部 UI 模式入口已在 R5 移除；后端 `createThreadWithPlan` / `legacyModuleId/legacyModuleParams` 将旧 `mode` 映射为内置普通模组 DraftGraph（`broadcast→mod_broadcast`、`relay→mod_relay`、`roundtable/discuss→mod_panel_discuss`、`lead→mod_plan_execute_summary`），无 `mode` 的新 `/api/run` 兼容请求按单任务映射；未确认一律 202 草稿不运行。
- 旧策略引擎保留仅用于旧运行读取/投影/续跑兼容（文档标 deprecated），不再作为新功能载体；旧数据只读兼容、不迁移、不重写旧文件直到用户显式操作。
- 内置预设模板/模组为普通模块与普通模板（同一 DraftGraph schema、可保存/编辑/删除），没有模式专用类型/运行时；文档不再把四模式作为推荐入口。

### 1.4 CLI / MCP 全量对齐

- **CLI**（`bin/commands/*`，写操作沿用 `withWrite` 写入租约、`--json` 纯 JSON、脱敏）：
  - `icolink threads list|show|new`
  - `icolink drafts create|get|show|patch|edit|apply|versions|history|replan|confirm|run|modules|undo`
  - `icolink automations list|show|add|enable|disable|pause|resume|update|run|fire|test|history|cancel-last|rm`；旧 `icolink triggers` 保留 `list/add/enable/disable/fire/rm` 兼容并把 `show/pause/resume/test/history/run/cancel-last/update` 转发到同一实现；`triggers fire` 视为手动动作（暂停状态也可跑一次）。
  - `icolink inbox list|count|resolve`（resolve 必须 `--yes/--confirm`，否则退出码 2）
  - `icolink nodes approve|reject|rerun|reassign|steer <runId> <nodeId> --confirm [--note] [--harness] [--json]`（缺 `--confirm` 退出码 2；跨进程/终态错误如实输出）。
- **MCP**（`src/mcp-tools.js`、`src/mcp-tools/phase4.js`、`src/mcp-permissions.js`，与 HTTP/CLI 共用 service 层校验）：
  - 只读：`icolink_threads_list`、`icolink_thread_get`、`icolink_draft_get`（已有）、`icolink_automations_list`、`icolink_inbox_list`；均按客户端项目/工作区/Harness 范围过滤，不返回敏感正文/绝对路径。
  - 高权限（`dispatch` 权限 + `confirm:true` + 范围 + 配额/审计）：`icolink_draft_update`（=`draft_patch` 别名，实际可达）、`icolink_draft_run`（=`draft_confirm_run` 别名，实际可达）、`icolink_automations_fire`（需同时具备 `workflow:run` 权限 + 工作流白名单精确包含该模板 + 项目交集/工作区/触发覆盖 `harnesses`/配额；`eventId` 持久幂等）、`icolink_inbox_resolve`（按解析出的 runId/automationId 直接做范围校验，不依赖分页列表；按 item 类型校验动作）、`icolink_nodes_decide|rerun|reassign|steer`（运行项目/工作区/工作流/执行者范围校验）；高风险写操作在启动前做审计可写预检（写不进去即拒绝），并把 runId/projectId 写入审计。
  - 确认门/审批/预算/fullAccess 禁止规则与 HTTP 完全一致；不新增 MCP 监听端口。
  - `graphPin:'latest'` 可选但仅为显式 opt-out（仍需 `confirm:true` 创建/修改）；默认 `pinned` 绑定模板版本+指纹，模板变更必须重新授权。

### 1.5 安全与限制（Phase 4）

- 所有新 HTTP 路由沿用 token/Host/Origin/限频/错误脱敏；无新增出站网络或公网 webhook；GitHub 触发保持关闭（需网络台账与批准，可由用户本机桥接器调用本地 `/fire` 带 secret/eventId）。
- 自动化 `fullAccess` 永远禁止；`sandboxMode=required` 无机制 fail-closed；模板版本默认 pinned，改版本需重新授权；预算双层夹紧；参数/触发变量白名单转义；密钥只写不回显。
- 收件箱不自动批准、不伪造决定/`userDecision`；阻塞项必须真正解决；通知类可忽略；状态文件有界。
- **已知限制/未做项**：
  1. **Phase F 大规模前端 UI 未做**：线程视图、计划卡完整编辑、对话改图 diff 卡、Workbench 草稿编辑/版本、黑板/finding/收件箱 UI、自动化总览抽屉、trigger 节点画布属性等留待 Phase F；本批只保证现有最小界面/旧接口不回归。
  2. `icolink_nodes_steer` / MCP `icolink_nodes_steer` 目前只写入有界 `run.steerLog`（queued）并审计，运行期“下一检查点自动注入模型上下文”的调度注入尚未实现（留后续）。
  3. `nodes_reassign` 改派当前更新任务图 `assignedHarness`（仅 PENDING/QUEUED、持有进程校验）；对已在队列中的执行器内部状态不做热替换。
  4. GitHub 只读轮询未启用（默认关闭、无网络请求）；工作区隔离合并、auto 派活/探索采样、公网 webhook、真实签名/公证、真实 Harness 额度/真机升级验证不在本批范围。
  5. 运行期原生 `loop` 仍采用 Phase 3 的展开式等价实现；模板保存继续展开复合块（不保留折叠元数据）。
  6. `runComplete` 去重/深度持久化在触发器 `stats.eventKeys` 与运行 `origin.chainDepth`；服务重启后内存去重表清空但持久去重保留。

## 2. 测试与验收（Phase 4 新增）

- `test/automation-phase4.test.js`：trigger 节点类型/门控、save-automation 非 manual/预算夹紧/沙箱保留/fullAccess 拒绝/版本 pin 重授权、`/api/automations` 列表/暂停/恢复/立即运行/历史、Thread/Draft/Run 谱系、sandbox required fail-closed、runComplete 触发/持久去重/深度≤3/审计、触发变量白名单替换与注入防护。
- `test/inbox-phase4.test.js`：六类派生/计数/过滤/分页/无敏感正文/鉴权、决定/预算/审批/知识冲突/忽略分发、幂等重放、不同动作 409、伪造 itemId、过期 409、阻塞项不可忽略、审计、不伪造 `userDecision`。
- `test/inbox-integration-phase4.test.js`：真实 Orchestrator approval 等待 → inbox 派生 approval 项 → resolve approve → 运行继续完成且 `userDecision=null`。
- `test/phase4-cli-mcp.test.js`：CLI threads/drafts create/automations 全套/triggers 别名/inbox/nodes 确认门；MCP 新工具注册与权限映射、只读/写工具、确认门、automations_fire 幂等、inbox_resolve 范围与处置、nodes 工具分发与 Harness 范围。
- `test/legacy-mode-phase4.test.js`：旧四模式 `/api/run` 映射为普通模块草稿且未 confirm 不运行、旧 `/turns` 确认门；v1 triggers.json 兼容映射/旧授权拒触发/重新授权、旧接口 deprecated 头；webhook 口令只写不回显/限频。

## 3. 验证结果

见交付回复 / 最终仓库检查：
- 全量 `node scripts/test-run.mjs`（基线 2686/2658/28 skip/0 fail）。
- e2e 全部（`npm run test:e2e`，106 现有用例）与 desktop 相关测试、`npm run visual:check`。
- `npm run lint`（0 error，warning ≤61 基线）、Prettier `--check .`、`npm run deps:check`、`npm run check:secrets`、`npm audit`。
- ECC `code-reviewer` 与 `security-reviewer` 最终源码哈希 PASS；重建 `D:/Apps/icolink` 并 `doctor` 核对指纹。
