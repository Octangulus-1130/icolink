# 模板与自动化治理缺口审计（阶段 4A）

本文记录阶段 4A 对"模板/自动化版本化、试运行/参数校验、失败通知与重试"现状的审计结论，
区分**已有能力**与**本轮最小补齐**，并列出明确未做项。审计只读，不改变运行时默认行为。

## 1. 已有能力（不重复实现）

### 1.1 模板版本化与对比

- `src/workflows/store.js`：模板每次更新递增版本，保留最近 20 个版本快照（含版本号、时间、
  指纹、`note`/`source` 元信息）；旧数据缺失 `history` 时自动回填当前版本；`restore` 从旧版本
  恢复为新版本（不覆写历史）。导出包含版本历史，导入保留版本。
- `src/workflows/versioning.js`：`compareTemplates` / `compareWorkflowVersions` 纯函数比较节点、
  依赖、复核策略、参数、指令、预算、执行者与元数据；`compareRunsByVersion` 按版本分别汇总
  运行结果，不跨版本混算（每版本 < 3 次提示样本不足）。
- 入口：`/api/workflows/:id/history|versions|compare|diff|restore`、`icolink workflows history/compare/preview`、
  Workbench 历史面板与版本对比；`templateFingerprint` 用于自动化授权绑定与变更检测。
- 模板风险/能力元数据、复核策略、节点重试策略（`maxAttempts` / `fallbackHarness`）已进入
  schema 校验与版本对比。

### 1.2 试运行与参数校验

- 参数 schema（`src/workflows/schema.js`）：最多 12 个参数，支持 string/number/boolean/enum，
  必填、默认值、安全正则 `pattern`（≤200 字符）、`maxLength`；`validateTemplate` /
  `validateParams` / `renderTemplate` 覆盖类型、枚举、长度、正则与子工作流参数映射，非法输入
  返回 400 / `workflow_param_invalid`，不静默忽略。
- 模拟试运行（`src/workflows/simulate.js`，`POST /api/workflows/:id/test|simulate`）：复用同一
  套模板校验与任务图执行器，纯内存、确定性注入 `ok/fail/timeout/error/request_changes/reject/unreviewed`
  结果，验证依赖、条件 `when`、汇合 `all/any/quorum`、参数替换、交付物对比与复核修订；结果
  明确标记 `kind:'simulation'`、`realHarnessesUsed:false`，不写 Store、不创建 run、不调用
  Harness/模型。
- 真实 Harness "试跑"以 `kind:'trial'` 运行隔离（`/api/workflows/:id/trial`）：需显式确认并
  消耗真实额度，trial 不进入正式列表统计/正式评分，校准报告单独对照。

### 1.3 失败通知、状态与重试边界

- `src/triggers/store.js` / `schema.js`：触发记录保存最近 5 条失败（`stats.failures`）、最近
  10 条运行、`lastState/lastError/lastErrorParts/lastSkipCode/lastSkipReasonCode/runTimes`
  等有界摘要；列表与详情直接显示上次失败原因与跳过码。
- 收件箱通知（`src/inbox/service.js`）：`automation_failure` 条目从触发器失败环与安全跳过码
  （`automation_sandbox_unavailable` / `automation_full_access_forbidden` /
  `automation_reauthorization_required`）派生；`inboxPolicy.notifyOnFailure` 默认 `true`，
  设为 `false` 可关闭；该通知仅可"忽略/确认已读"，不伪造运行状态或自动重跑。
- 自动化授权与安全边界（`src/automations/service.js`、`src/triggers/manager.js`）：创建/恢复/
  修改需 `confirm:true`；`fullAccess` 永远拒绝；`sandboxMode=required` 本机无机制时 fail-closed
  跳过并记录跳过码与收件箱通知；模板默认 pinned 到版本 + 指纹，模板更新后旧自动化需重新授权
  （`automation_reauthorization_required`）；`runComplete` 链深最多 3 层、持久去重防环；
  GitHub 触发器保持关闭；审计写 `automation.fired/skipped/authorized/paused/...`。
- 任务级重试由模板节点 `retryPolicy.maxAttempts` 与 `fallbackHarness` 在任务图执行器内完成
  （换人重试沿用既有能力）；触发器层**没有**自动重试同一失败运行：失败后记录并通知，是否重跑
  由用户手动触发，或由用户显式配置 `runComplete`（`onStates` 包含 `FAILED`）的后续自动化处理，
  避免默认自动重复消耗额度。

## 2. 审计结论：本轮补齐的一项缺口

**缺口**：报告/导出此前只有 `run.workflowName/workflowId` 的零散字段，离线 HTML/Markdown 报告
与治理 JSON 摘要没有稳定的模板版本归因；收件箱/自动化并排查看时需要回到运行详情或触发记录
才能确认"这份结果来自哪个模板版本/指纹"。

**最小补齐（低风险、无新运行时行为）**：

- 新增 `src/governance-summary.js` 的 `buildTemplateSummary()`：从 `run.workflowId /
  workflowName / workflowVersion / workflowFingerprint`（兼容 `workflow` 与 `workflowSnapshot`
  旧形状）提取有界模板归因（版本 1–9999、指纹 64 位十六进制）。
- 写入位置：
  - 单文件 HTML 报告摘要表新增"工作流模板"行（名称 + `vN` + 模板 ID）；
  - 导出 Markdown 报告头部新增"- 模板："行；
  - 导出 `summary.json` 的 `template` 字段与 `manifest.json` 的 `summary` 路径/`counts.findings`；
  - 运行包/项目包每个运行目录都生成有界 `summary.json`（旧运行缺字段时为空值，不报错）。
- 未新增任何路由、后台任务、模型调用、额度消耗或运行时默认行为变化。

## 3. 明确未做（边界）

- 触发器级自动重试策略（例如失败后延迟重试 N 次并记录重试决策）未实现：当前只有任务节点级
  `retryPolicy`、`runComplete` 串联与手动重跑；若未来要做，需同时设计额度上限、去重键与
  重试决策审计，避免默认放大消耗。
- 失败通知仅在应用内收件箱/触发器状态展示，不发系统通知、邮件或 Webhook 出站（无新增网络）。
- GitHub 触发器仍关闭；性能/多机调度、多用户审批流不在本阶段范围。
- 模板版本对比/模拟已有完整测试（`test/workflows-c02-testmode.test.js`、
  `test/workflows-c04-history.test.js`、`test/automation-phase4.test.js`、
  `test/inbox-phase4.test.js`、`test/trigger-health.test.js` 等），本轮新增治理摘要测试见
  `test/governance-reporting.test.js`。
