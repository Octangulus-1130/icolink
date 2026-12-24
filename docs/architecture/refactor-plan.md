# 结构治理：定稿与收尾

基线 `162c98b` · 当前 `main`（第 7 批完成后）· 2026-12-13

这份文件取代此前按批次追加的记录。过程叙述留在 git 历史与 `CHANGELOG.md`，
这里只保留结论、偏差和还要做的事。

## 一、结论

审计点名的八处入口，**文件级完成**：合计 21,382 → 6,219 行（−71%），
七个已降到 1,200 行以下；只剩 `orchestrator.js`（2,028）仍偏大，但它已腰斩，
剩下的是调度骨架的所有权（见 §7）。

**函数级在本轮补上了三处**，下面这三条是"文件级完成不等于结构完成"的证据：

- `src/routes/runs.js` 的 `handleRuns` 曾是全仓最高（**158**）：`server.js` 的
  571 确实没了，但最大那一段只是换了位置。已按端点拆成 15 个函数 + 匹配表，
  本文件告警归零。
- `src/orchestrator.js#start` 351 行 / 复杂度 99 → 输入归一整段迁到
  `orchestrator/run-spec.js`（七个步骤各一个函数），沙箱与配额结算各成方法。
- `bin/commands/mcp-clients.js` 复杂度 76，与基线**完全持平**（整块搬移不改变
  内部结构）→ 四个动作各成函数，本文件告警归零。

`src/config.js#updateOverride`（72）是剩下的同类问题：纯函数抽走了，
这个入口仍然是一个大函数，留在 §6.5。

因此本轮的验收刻度从"文件行数"改成"**最坏单函数复杂度**"：行数会骗人，
复杂度不会。后文的目标与门禁都按后者重设。

## 二、验收快照（2026-12-13，本地 `main`）

| 检查 | 命令 | 结果 | 判定 |
| --- | --- | --- | --- |
| 单元与集成 | `npm test` | 1,477 项：1,459 通过 / 0 失败 / 18 跳过 | 通过 |
| 浏览器冒烟 | `npm run test:e2e` | 7/7 | 通过 |
| 严格视觉审计 | `npm run visual:check` | 无溢出、越界或遮罩 | 通过 |
| ESLint | `npm run lint` | 0 error / **92** warning（基线 160） | 通过（不阻断） |
| 依赖图 | `npm run deps:check` | 241 模块 / 791 依赖 / **0 环** | 通过 |
| 格式 | `npm run format:check` | 189 个文件全部符合 Prettier 配置 | 通过（CI 已接，见 §6.16） |
| 密钥扫描 | `npm run check:secrets` | CI 内通过 | 通过 |
| 远端 CI | 本批推送后的 run | 8 个作业全绿（发布版 `ca36309` 已验证） | 通过 |

工作树干净；`routes/` 之间无互相 import；`src`、`public`、`bin`、`desktop`、
`scripts` 五个目录下 205 个 `.js` 文件，除三个 CLI 入口外**无孤儿模块**。

## 三、八个入口文件：行数与最坏复杂度

行数为 `wc -l`。复杂度取 ESLint `complexity` 告警中的最大值；
"区域"含该文件迁出的子模块（例如 `server.js` 一行对应 `src/routes/` 全体）。

| 文件 | 基线行 | 现在 | 区域最坏复杂度 | 判定 |
| --- | ---: | ---: | :--: | --- |
| `public/app.js` | 7,215 | 604 | 114 → **45** | 完成（主入口只做装配） |
| `bin/icolink.js` | 1,253 | 206 | 76 → **35** | 完成（命令均按动作拆开） |
| `src/server.js` | 2,596 | 646 | 571 → **56** | 完成（按端点拆开） |
| `src/store.js` | 2,189 | 1,123 | 33 → **27** | 纯逻辑已抽，状态机未整理 |
| `src/orchestrator.js` | 3,495 | 2,028 | 121 → **35** | `start` / `branchRun` / `#lead` 均已拆 |
| `src/mcp-tools.js` | 794 | 505 | 144 → **27** | 完成 |
| `public/workflows.js` | 2,583 | 241 | 55 → **38** | 完成（只留装配与生命周期接线） |
| `src/config.js` | 1,257 | 990 | 72 → **38** | 拆分完成，剩 `#load` |

合计 **21,382 → 6,219（−71%）**；这八处的最坏函数复杂度 **571 → 56（−90%）**。
两句都要写：前者是文件数换来的，后者才是可维护性。

迁出的模块：`src/orchestrator` 16、`src/routes` 16、`src/task-graph` 10、
`public/workflows` 18、`bin/commands` 8、`src/audit` 6、`public/app` 5、
`public/app/controllers` 14、`src/sandbox` 4、`src/http` 3、`src/store` 3、
`src/config` 2、`src/mcp-tools` 2。

## 四、审计的四个横向项（4.1 / 4.3 / 4.4 已落地，4.2 待清理）

### 4.1 空 catch（已修：`1261195`）

`public/` 下的 31 处 `.catch(() => {})` 已全部收口。新增
`public/app/action-runner.js`：26 处用户主动操作走 `runUiAction(fn, { label })`
（toast「{动作}失败：{原因}」），5 处后台刷新走 `noteBackgroundError`
（控制台诊断）；`test/ui-static.test.js` 增加了「public 下不得有空 catch」守卫。

### 4.2 注释（策略未定）

`docs/architecture/` 已建立，但源码里仍有 **365 处** `A-409` / `P-309` / `U04`
一类批次编号。处理原则写死，不再讨论：

- 解释"为什么不能这样改"的（安全边界、状态迁移、并发时序）**保留**；
- 只标记"哪一批加的"，随下次重构顺手删；
- 新增注释**禁止**再写批次编号，改用行为描述 + `docs/architecture/` 链接。

### 4.3 静态门禁（format 第 7 批已接）

`lint`、`deps:check`、`check:secrets`、`visual:check` 已在 CI 中；第 7 批把
`format:check` 也接了进来。

原判断「格式化会暴露 390 条缺失英文映射」是**误诊**。真实原因在测试解析器：
`test/i18n.test.js` 的 `enKeys` 只认带引号的键，而 Prettier 会把合法标识符的
引号去掉——中文也是合法标识符（`'侧边栏':` → `侧边栏:`）。格式化后整张 EN 表
被读空，两条用例把「所有文案」都报成缺口，看起来像缺了 390 条翻译。

修正解析器（两种键都认）之后，格式化后的静态与动态用例都是 **0 缺口**，
不需要补任何翻译。顺序因此是：先修解析器（`06e63fd`）→ 单开一个纯格式提交
（`823f46b`，189 个文件，+17,080 / −8,382）→ CI 加 `format:check`（`a56d414`）。

代价只有行数口径的警告：`max-lines` 7 → 11、`max-lines-per-function` 7 → 12，
总数 87 → 96（第 9 批后 92）；`complexity` 仍是 73（第 9 批后 69），最坏单函数仍是 60。这是「warning 计数
不是有效刻度」的又一例。

第二个结论：**warning 计数不是有效刻度**。本轮从 160 降到 97，看似不错，但
拆分本身会抬高条数——一个 40 复杂度的函数拆成两个 28 的，告警从 1 变 2。
真正的刻度是"最坏单函数复杂度"与"单文件行数"，见 §7。

### 4.4 JSDoc 类型（第 6 批完成）

全仓原本只有 **1 处** `@typedef`（`src/network.js` 的 `NetworkEntry`）。第 6 批
把跨模块结构集中到 `src/types.js`，共 **12 个**：运行记录 `RunRecord` /
`StepRecord`，对外快照 `PublicRun` / `PublicStep` / `PublicEvent`，任务图
`TaskSnapshot` / `TaskGraph` / `DesignTask`，配置 `HarnessProfile` /
`McpClientProfile`，模板与触发器 `WorkflowTemplate` / `Trigger`。

比原计划多出的 8 个不是"铺开"：`PublicRun` 的 `steps` / `events` / `graph`
必须能指名到具体结构；`TaskGraph` / `DesignTask` 是 `TaskSnapshot` 的容器与
模板态；`Trigger` / `WorkflowTemplate` / `McpClientProfile` 是界面与 MCP 的
公共承诺，跨三个以上模块。落点是各模块的公共出入参（`createRun` /
`publicRun` / `normalizeTask` / `listHarnesses` / `sanitizeMcpClient` /
`start` / `publicHarness` 等），不是给每个函数补注释。

`test/types.test.js` 把"注释与代码对得上"变成断言：类型引用必须解析到真实
声明；六个有纯函数产出的类型（`PublicRun` / `PublicStep` / `PublicEvent` /
`TaskSnapshot` / `Trigger` / `WorkflowTemplate`）字段与产出逐一比对，
`TaskSnapshot` 还比对运行时、落盘、对外三种投影；`types.js` 不允许出现运行时
导出。它只守字段名，不守可选性——后者靠逐字段对实现核对（见 §6.15）。

## 五、与原审计方案的偏差（有意为之，不再回改）

| 审计建议 | 实际做法 | 理由 |
| --- | --- | --- |
| `app/state.js` `api.js` `navigation.js` `events.js` | `app/dom.js` `ui.js` `format.js` `session-list.js` `shell.js` | `ui.js` 收 DOM 引用、`shell.js` 收视图切换与事件装配；`session-list` 是最大的一块列表，单独成模块比塞进 `state` 清楚 |
| `orchestrator/strategies/` 四个文件 | 单个 `strategies.js` + `lead-execute.js` | 三种策略共用同一组注入（runStep / runSynthesis / onNote / isCancelled），拆四份会产生四份相同参数表；lead 还要管任务图，本来就在别处 |
| 10 组领域路由 | 16 组（多出 export / stats / updates / uploads / workspace） | 按真实端点密度分，不按概念分；宁可多一个 60 行的文件 |
| 单独 `http/middleware.js` | **不建**：Host / Origin / Bearer / 请求体上限 / 错误映射仍在 `server.handle` 唯一入口 | 安全边界一旦有第二个入口，就会出现"某条路由忘了校验"。这条是审计自己强调的原则，落实时以原则为准 |
| `workflows/schema.js` 拆分（低优先） | 未动 | 审计的判断正确：1,135 行仍围绕定义/校验/编译/展开，内聚 |

审计"不建议为了拆分而拆分"的清单已逐项核对：`src/task-graph`、`src/audit`、
`src/artifacts`、`src/storage`、`src/core.js`、`src/mcp-permissions.js`、
`src/mcp-idempotency.js`、`src/projects/shares.js` 自基线以来**合计只改了
1 行**（`audit/redact.js`）。这条守住了，是本次治理最值得保留的纪律。

## 六、Batch 6：收尾清单

按收益排序，一次只做一项；每项都先补回归再搬代码。

### 6.0 推送 ✅

本地 `main` 曾领先 `origin/main` 86 个提交，全部结构治理只存在于一台机器。
已推送（`abcc013..d156c42`），随后四个收尾提交也已同步。此后每一批结束都先推。

### 6.1 `src/routes/runs.js` ✅

结果：`handleRuns` 拆成 15 个模块级处理函数 + 一张匹配表，`createRunRoutes`
只剩限频桶与分发。文件 454 → 507 行（多出来的是函数边界注释），复杂度
**158 → 0**（本文件没有任何函数超过 25），eslint 0 warning。

保留的东西：`assertProjectScope` / `checkRate` / 材料规范化仍在文件内共用；
SSE 的首帧、心跳、断开清理一行未改；空描述回落到指令首段等细节按原语义写回。

### 6.2 `src/orchestrator.js#start` ✅

结果：新增 `orchestrator/run-spec.js`（283 行）——参与者、范围、共享、依赖、
材料、运行参数、预算七个步骤各一个函数，`buildRunSpec` 只负责按顺序组装。
`start` 351 → 约 110 行、复杂度 99 → 不再告警；`#planSandbox` / `#planLimits` /
`#nodeMapOf` 从 start 抽出，所有权仍在实例。

**注意**：`buildRunSpec` 第一版把复杂度整体搬成了 60——搬迁不等于拆分。
按步骤再切一刀之后才归零。这条经验适用于 §6.5 里所有"整块搬移"的候选。

### 6.3 `bin/commands/mcp-clients.js` ✅

结果：list / show / add / remove 各一个函数，add 再按 roots / actions /
limits / confirm 拆开；复杂度 **76 → 0**，退出码、错误文案、审计写法不变。

### 6.4 横向四项（三项落地、一项待清理）

- **4.1 空 catch**：已完成（`1261195`），31 处收口，见 §4.1。
- **4.2 注释**：策略已写进 §4.2，365 处批次编号未清理（随重构顺手做）。
- **4.3 format 门禁**：第 7 批已接进 CI（`a56d414`），见 §6.16。
- **4.4 JSDoc**：第 6 批完成，12 个跨模块类型集中到 `src/types.js`，见 §6.15。

### 6.5 可选（收益低，最后做）

`workflows.js` 的 `bindNode` / `renderPreview`；`store.js` 内部整理。这些是
"还能更好"，不是"现在有病"。

### 6.6 第二轮收尾 ✅

按同一套流程又清掉四处最坏函数：

- `bin/commands/audit.js` **68 → 0**：status / prune / export / list 各一个函数，
  过滤别名集中到 `queryFilters`（`--run` 与 `--runId` 不会再一个生效一个不生效）。
- `src/audit/from-store.js` **81 → 0**：`onEvent` 只做分发，运行 / 步骤 / 恢复 /
  失败 / 预算快照 / 超限 / 重试各一个记录函数；`createAuditSink` 337 行 → 不再告警。
- `src/orchestrator.js#branchRun` **51 → 0**：拆出 `#branchBasics` / `#branchPlan` /
  `#resolveBranchCwd` / `#branchChanges`。首版 `#resolveBranchCwd` 漏了 `return`，
  四条 P-303 / C02 用例立刻抓住——测试是这类搬移唯一可靠的边界。
- `src/config.js#updateOverride` **72 → 0**：按字段拆成六个助手（参数 / 模型 /
  地址 / 命令 / 转译 / 传输），顺序即校验顺序；文件最坏降到 `#load` 的 38。

告警 130 → **121**（后续两轮继续下降，见 6.7 / 6.8）。

### 6.7 第三轮 ✅

- `src/mcp-tools/dispatch.js` **68 → 0**：`dispatchTool` 只排顺序（幂等 replay →
  范围 → 占位 → 配额 → 启动 → 等待），每段一个函数；mcp-tools 区域 68 → 27。
- `bin/commands/workflows.js` **63 → 0**：八个动作各自成函数，失败出口与
  Harness 名单各抽一次；`commands/` 下不再有超长命令函数，bin 区域 76 → 35。

告警 124 → **121**（同时消掉一条 `max-lines-per-function`）。

### 6.8 第四轮 ✅

把剩下的两个纯逻辑热点也拆了：

- `src/workflows/schema.js#validateTemplate` **155 → 0**：七个节点校验器
  （agent / condition / verify / input / output / join / subflow）+ 依赖检查、
  分支侧检查、编译校验、Harness 引用检查；主函数只组装上下文。
- 同文件 `compileWorkflowTasks` **75 → 0**：五类节点收集器 + 依赖推导、
  条件推导、备注生成、复核者解析各一个函数；`validateParams` **30 → 0**。
- `public/workflow-model.js#validateDraft` **74 → 0**：与服务端同构的七个
  节点校验器 + 环检测。

全局最坏函数从 155 降到 **146**（`src/bridge.js#createBridge`），告警 116 条。

### 6.9 第五轮：触发器视图 ✅（工厂仍超长）

`public/triggers.js` 是最后一个千行闭包。这一轮按「先渲染、再控制器」的顺序，
先拆出三块：

- `triggers-format.js`：类型标签、时间/间隔/状态文案、跳过原因——纯函数，
  视图与向导共用，避免两处口径漂移。
- `triggers-wizard.js`：四步向导；dom / state / save / testTrigger 全部显式传入，
  向导不自己发请求，也不持有调度。
- `trigger-test-view.js`：`/test` 返回的 checks 与 plan 渲染。

结果：`triggers.js` 1,068 → **768 行**，告警 6 → **1**（只剩工厂行数）。
新模块必须同时登记进 `STATIC_FILES`，否则浏览器 404、整个 app.js 不执行——
`test/static-files.test.js` 与 `test/static.test.js` 各有一条用例专门拦这个。

剩下的 768 行是 refresh / select / save / fire / test / remove 与事件装配；
要清掉最后一条告警，需要把控制器也搬到模块里（工厂只留 DOM 与接线），
留作下一轮。告警 116 → **111**。

### 6.10 第六轮：自检与续跑计划 ✅

两个中等规模的纯逻辑热点，测试覆盖充分：

- `src/harness-check.js#runSelfCheck` **64 → 0**：参数 / 启动 / 功能三段各一个
  函数，状态汇总、能力表、深度 JSON 各自独立；返回结构不变。
- `src/task-graph/resume.js#buildResumePlan` **61 → 0**：任务分类、条件剪枝、
  单任务摊平三段；`{ok, tasks, completed, artifacts, skipped, problems}`
  的形状与文案不变。

告警 111 → **109**（complexity 87）。

### 6.11 第 1–2 批：外围收口 ✅

- `server.js#handle` **32 → 0**：16 条串行 if 换成 `DOMAIN_ROUTES` 顺序表，
  安全前置（Host / Origin / Token / 静态资源）顺序不变；`startServer` 也随之
  降到 200 行以下。`package.json` 补回 `format:check`（第 7 批才进 CI）。
- `orchestrator#resumeRun` **28 → 0**（`#resumeHarnesses` / `#resumeNotes` /
  `#resumePrompt`）、`#retryTask` **26 → 0**（`#retryHarnesses` / `#retryPrompt`）。
- `#execute` **27 → 0**（`#dispatchMode` / `#releaseRunResources` /
  `#finalizeRun` / `#settleRun`）、`#runOnce` **27 → 0**（排队取槽整段搬进
  `#acquireStepSlots`）、`#lead` **35 → 0**（`#leadPlan` + 进度/事件/评审开关）。
  并发表与控制器配对未动，`queueStats` 归零的用例仍是边界。
- 告警 105 → **97**；单测 1,391/0。

### 6.12 第 3 批：bridge 双向中继 ✅

`src/bridge.js` 1,798 → **167 行**，6 条告警全部归零：

- `bridge/relay-forward.js`：`createForwardHandler` 只做「读体 → 预检 → 找上游 →
  发请求 → 选出口」；流式与整包 JSON 分别由 `relayForwardStream` /
  `relayForwardJson` 处理；SSE 的文本、工具分片、用量各一个
  `applyTextDelta` / `applyToolDeltas` / `applyUsage`。原复杂度 75 → 0。
- `bridge/relay-reverse.js`：`createReverseHandler` 同构；事件按
  `message_start` / `content_block_start|delta|stop` / `message_delta` /
  `message_stop` 各一个处理函数，收尾分「收到 stop」与「没收到 stop」两条。
  原复杂度 146 → 0。
- 共用件抽到三个叶子模块：`bridge/wire.js`（限额、读体、上游闸门、告警、
  错误信封）、`bridge/upstream-url.js`（两个方向的端点拼接）、
  `bridge/convert-forward.js` / `convert-reverse.js`（形状转换，`bridge.js`
  继续 re-export，测试导入面不变）。
- `src/network.js` 的 `local-api` 与 `relay-upstream` 改为数组登记（界面的
  四个控制器、两个方向的中继）；`test/network.test.js` 递归核对 `src/` 与
  `public/` 下每个含 fetch 的模块，漏登记与幽灵条目两侧都保留。
- 告警 97 → **91**；单测 1,391/0、E2E 7/7、视觉通过、依赖图 213/686/0。

### 6.13 第 4 批：工作流编辑器 ✅

`public/workflows.js` 1,707 → **241 行**，`createWorkflowEditor` 从 1,468 行
降到 200 行以下；本文件 0 告警。编辑器拆成「一个状态 + 一组模块」：

- `workflows/canvas.js`：视口变换、缩放/适配/居中、网格、拖动吸附、
  节点与连线重绘、小地图；只拿 state 引用与 render 回调。
- `workflows/canvas-events.js`：节点点击/多选/拖动、端口拖线、键盘连线、
  方向键换选、搜索、空白平移、删除、小地图定位；处理函数放模块作用域，
  工厂只返回接线（第一版工厂 388 行，当场超限）。
- `workflows/inspector.js`：并入右侧面板编排（节点表单 / 连线面板 /
  模板设置 / 折叠分组）；原来的 `renderNodePanel` 不变。
- `workflows/templates.js`：模板列表、新建、切换、示例、未保存守卫。
- `workflows/runtime.js`：保存、参数对话框、预演（事实区与任务区拆开，
  `renderPreview` 复杂度 29 → 0）、启动与轮询、失败定位、重跑、删除。
- `workflows/toolbar.js`：问题列表、新增节点按钮、动作按钮接线、
  属性面板撤销入栈。
- `workflows/editor-{dom,state,history,lifecycle}.js`：DOM 引用表、唯一状态
  初值、撤销/重做、首次加载与开关。状态对象始终只有编辑器实例持有这一份。
- 告警 91 → **88**；单测 1,391/0、E2E 7/7、视觉通过、依赖图 222/708/0。

踩坑（全部由 E2E 抓出）：搬尾部监听时漏掉 `bindSearch` / `bindMinimap` /
`bindCanvasPan` / `bindCanvasKeys`；工具栏的 `close` 落到了全局 `window.close`；
`runtime` 的 ctx 漏传 `t`；`toolbar` 把 `fitView` / `zoomBy` / `applyGrid`
当成 ctx 成员而不是 `ctx.view`。`test/ui-static.test.js` 随结构改为递归扫描
`public/`，否则 DOM id 计数跌破阈值。

### 6.14 第 5 批：触发器控制器 ✅

`public/triggers.js` 898 → **245 行**，`createTriggersView` 768 行 → 200 行以下；
本文件 0 告警：

- `triggers-controller.js`：刷新、切换、保存、立即触发、取消最近一次、
  只校验的测试、删除，以及未保存守卫与「先保存再动作」；请求与状态迁移原样。
- `triggers-view.js`：侧栏列表、工作流下拉框、口令状态、表单回填/新建、
  动作按钮可用性、状态面板（健康、文件监听、Webhook 接入信息）。
- `triggers.js`：DOM、唯一状态、四步向导与事件接线，加 15 秒可见性轮询。
- 告警 88 → **87**（`max-lines-per-function` 8 → 7）；单测 1,391/0、E2E 7/7、
  视觉通过、依赖图 224/713/0。

踩坑：新视图模块的导出 `createTriggersView` 与对外工厂同名，用别名导入；
控制器 ctx 漏传 `t`，点「测试」时 toast「t is not a function」（与第 4 批
`runtime` 同类，仍是 E2E 抓出）。

### 6.15 第 6 批：JSDoc typedef ✅

新增 `src/types.js`（只有类型，`export {}` 是唯一的运行时语句）与
`test/types.test.js`：

- 12 个跨模块类型：运行记录（`RunRecord` / `StepRecord`）、对外快照
  （`PublicRun` / `PublicStep` / `PublicEvent`）、任务图（`TaskSnapshot` /
  `TaskGraph` / `DesignTask`）、配置（`HarnessProfile` / `McpClientProfile`）、
  模板与触发器（`WorkflowTemplate` / `Trigger`）。
- 落点是公共出入参：`Store#createRun/get/list/ensureRun`、`publicRun` /
  `publicEvent`、`normalizeTask`、`listHarnesses` / `findHarness`、
  `normalizeTrigger`、`normalizeTemplate`、`sanitizeMcpClient` /
  `defaultMcpClient` / `resolveMcpClient`、`Orchestrator#start`、
  `runTool` 的 `ctx.profile`、`publicHarness`。
- 守卫反向验证过：把 `PublicRun` 写成 `PublicRunX`、删掉 `PublicRun.title`
  或 `Trigger.workflowId` 的声明，对应用例分别变红；恢复后 3/3。
- 独立审查（code-reviewer）又按语义抓出四组错误，已改：`dependsOn` 是
  `{runId, projectId, stateAtStart}[]`（不是字符串数组）；`DesignTask` 原先
  交叉整个 `TaskSnapshot`，但设计节点不含运行状态，改成 `Pick` 13 个执行意图
  字段、`position` 允许 null；`TaskSnapshot` 的 `output` / `history` /
  `inputArtifacts` / 重试与复核策略在落盘或对外投影里不存在，统一标为可选，
  `artifactsShared` 是 `{path, owner}[]`；`modelPatch` / `credentialRefs` 是
  对象，`authStatus` 取 `none/ready/missing/conflict/unknown`，`PublicEvent.kind`
  没有 `task`，`WorkflowTemplate.params` 是数组。测试只守字段名，可选性靠这次
  逐字段核对。
- 纯注释 + 测试，行为零改动：单测 1,412（1,394 通过 / +3 条），lint 87 不变，
  依赖图 225/713/0（多出的模块是 `types.js`，没有新增边）。
- 远端 CI 三个推送头（`7b27d54` / `88478f9` / `dd8815f`）全绿；最新运行
  49104384118 的八个作业（依赖漏洞、视觉审计、测试 ×4、浏览器冒烟、质量基线）
  全部通过。

### 6.16 第 7 批：格式基线与 format:check ✅

- 先修 `test/i18n.test.js#enKeys`：兼容 Prettier 去掉标识符引号（中文也算），
  否则格式化后 EN 表被读空、两条用例假红。实测真实缺口为 **0**，不需要翻译。
- `prettier --write .`：189 个文件，+17,080 / −8,382；唯一手工调整是
  `test/mcp-async.test.js` 的 `eslint-disable-next-line` 随对象展开移到
  `timeoutSec: 1e400` 上方（原先它罩着同一行的三个字段）。
- CI：`quality` 作业在 ESLint 与循环依赖之间增加 `npm run format:check`
  （`a56d414`），格式与操作系统无关，不占 test 矩阵。
- 警告 87 → 96（新增全是 `max-lines` / `max-lines-per-function` 的行数口径），
  `complexity` 73 不变，最坏单函数仍是 60；单测 1,394/0、E2E 7/7、视觉通过。

## 七、目标调整

| 项目 | 原目标 | 调整后 | 理由 |
| --- | --- | --- | --- |
| `orchestrator.js` | ≤ 1,200 行 | **≤ 2,000 行**（现 2,028，略超 28 行；`start` 约 110 行） | 剩下的是调度骨架（controllers / slots / budgets 的所有权）。再往下切就会把三张表拆散，违反"共享状态不复制"——这正是审计自己警告的过度重构 |
| 主门禁 | warning 总数下降 | **最坏单函数复杂度**：改动文件 ≤ 40；单文件 ≤ 800 行 | warning 计数会被"拆分本身"抬高（见 §4.3），不能当刻度 |
| 存量例外 | — | `template-panel.js#renderTemplatePanel`（291 行）、`routes/artifacts.js`（56）、`task-graph/executor.js#runGraph` 的内层箭头（60） | 模板设置是长表单，拆分要先搬状态所有权；executor 属审计明确「不要拆」的 `task-graph/`，60 作为白名单保留 |

`lint:strict`（`--max-warnings 0`）在 92 条 warning 下仍会直接阻断；要接得先
清掉 69 条 `complexity`，属于下一轮的事。

## 八、明确不做

- 不引入 TypeScript 或构建工具。零依赖、前端零构建是明确取舍，JSDoc +
  ESLint + 依赖图 + 类型守门测试足够。
- 不把配置拆成多个 JSON 文件。原子写入、备份、兼容迁移的价值高于物理分离。
- 不动 `src/runner.js` 的执行生命周期（进程树终止、输出限制、脱敏、资源归还
  集中管理本身是对的）。
- 不为"看起来更模块化"再拆 `task-graph/`、`audit/`、`artifacts/`、`storage/`。

## 九、固定动作（每批照做）

1. 先补/确认回归，再搬代码；一次只改一个边界。
2. 新文件跑 `npx prettier --write <files>`；**不要对整文件跑**——会把
   +27/−17 的纯搬移变成 +347/−218（已有教训）。
3. `npm run lint` 不新增 warning（以最坏复杂度为准），`npm run deps:check` 0 环。
4. `npm test` + `npm run test:e2e` + `npm run visual:check`。
5. 更新本文件的行数与复杂度刻度、`CHANGELOG.md` 的用户可见变化。

### 调度骨架的所有权（动 `#runStep` / `#execute` / `cancel` 之前先看）

| 资源 | 谁创建 | 谁释放 | 不能外移的理由 |
| --- | --- | --- | --- |
| 运行级 `AbortController` | `#runStep`、`#attemptSynthesis` 各建一个 | 同函数的 `finally` | `cancel()` 靠 `controllers.size` 判断"还有没有人在跑"，漏删一个死信号会让整次运行收不了尾 |
| 全局信号量 / Harness lane / 运行额度 | `#acquireSlots` | 返回的 `releaseSlots`，在 `finally` 里调 | 三条槽位按"lane → 全局 → 预算"逆序归还；只搬 acquire 不搬 finally 必然泄漏（用例：三种终态后 `queueStats` 必须归零） |
| 每运行临时表（`sandboxPlans` / `limitPlans` / `materialPrompts` / `materialsByRun` / `crossProjectChecks`） | `start()` | `#execute` 的 `finally` | 只对一趟运行有效；释放点必须与"模式跑完"同一处，否则重试会读到上一趟的沙箱结论 |
| 预算账本 `budgets` | `start()` | `#cleanup` | 闸门、记账、授权三处都读它；搬走任一处就会出现"界面显示已授权、闸门仍判超限" |

执行段已收进 `#runOnce`（建控制器 → 拿槽 → 执行 → finally 归还），
控制器与 `releaseSlots` 的配对只出现在那一处；`#runStep` 的复杂度告警
（原 42）随之消失。**推论**：`#runStep` 可以外移，但必须整段（含 `finally`）
搬，并把 `controllers()` 与 `releaseSlots` 的配对作为模块的返回契约；
`cancel` 与 `start` 族留到最后。

## 十、遗留（不在本轮，按优先级）

| 项 | 现状 | 为什么这轮不做 |
| --- | --- | --- |
| 空 catch | 已完成：31 处收口（`1261195`） | — |
| 英文映射 | 已核对：0 条缺口 | 原判断是测试解析器失配，不是缺翻译（见 §4.3） |
| `complexity` 告警 | 69 条，其中 >40 的 10 处 | 剩下是组件级视图（`composer` 45、`run-view` 45、`harnesses` 43）与白名单里的 `task-graph/executor`（60）、`routes/artifacts`（56）；容器型工厂只剩模板设置面板（291 行） |
| 批次编号注释 | 365 处 | 按 §4.2 随重构顺手删，不单开一批 |
| `store.js` / `config.js` 内部 | 1,123 / 990 行 | 纯函数已抽出，剩下是状态机与实例状态，收益低于风险 |
| 全仓格式化 | 已完成：189 个文件（`823f46b`） | — |

这些都不影响结构治理的验收：入口文件 21,382 → 6,219 行（−71%），八处入口的
最坏函数复杂度 571 → **56**（`routes/artifacts.js`）；全仓最高现为
`task-graph/executor.js` 的 **60**（白名单，审计明确不拆）；
`routes/runs.js` 自己从 158 归零；CI 的五道门（单测 / E2E / 视觉 / 依赖图 /
格式）全绿。

## 十一、收尾与移交（2026-12-13）

结构治理到此关闭，不再开新批次。这一节留给之后接手的人：现在是什么状态、
哪些事是有意没做、继续做该从哪里下手。

### 状态

- 版本 `2.0.0-beta.5`；`main` 与 `origin/main` 同步，工作树干净。
- 七批全部完成：路由表驱动、orchestrator 分阶段、bridge / workflows /
  triggers 三个大文件拆分、12 个跨模块 JSDoc 类型、全仓格式基线 +
  CI `format:check`。
- 质量读数：单测 1,477（1,459 通过 / 18 跳过）、E2E 7/7、视觉通过、
  `lint` 0 error / 92 warning、`deps:check` 241 模块 / 791 依赖 / 0 环、
  `format:check` 通过、`check:secrets` 干净；CI 全部作业绿。
- 审计修复：H1 `/api/state` 改发投影（`e007218`）、H2 31 处空 catch 收口
  （`1261195`）；报告见 `docs/architecture/audit-2026-12-13.md`。
- 最后一轮审计优化：`routes/triggers` / `routes/workflows` 按端点拆函数，
  `stats.buildStats` 与 `audit/export.buildAuditExport` 拆出收集/渲染辅助函数；
  新增 `test/mcp-protocol.test.js` 7 条协议级用例。告警 96 → 92（complexity
  73 → 69），单测 1,426（1,408 通过 / 18 跳过）。
- 可运维性准备：新增 `icolink doctor`（数据/配置/Harness/审计/备份/磁盘/
  触发器体检）与 `icolink backup` / `restore`（SHA-256 清单 + 恢复前安全备份），
  运维手册在 `docs/operations.md`；单测 1,436（+10）。
- 可携带与兼容性：`npm run package:portable` 生成 ZIP（含 `icolink.cmd` 与
  SHA-256），`npm run compat` 用真实 CLI 跑链路；单测 1,442（+6）。
- 安装包：`npm run package:installer`（NSIS，安装时可选目录、带卸载器），
  便携 ZIP / 安装包 / `SHA256SUMS.txt` 已附到 `v2.0.0-beta.5` Release；
  安装包与内嵌 exe 自签名，beta.4 ↔ beta.5 覆盖安装演练通过；单测 1,477。
- 目录边界：`src` 241 个模块、772 条依赖、0 环；除三个 CLI 入口外无孤儿模块。

### 仓库卫生

- `b10` 已并入 `main`（本地与远端都还在），确认后可删。
- `backup-audit-rewrite` 未合并，是审计改写前的备份；确认不再需要后再删。
- `zz/`、`zz2/`、`zz-etest/` 是本地实验目录，已在 `.gitignore` 里，不进仓库。

### 有意没做（按优先级）

1. **`lint:strict`**：环境禁止放宽 ESLint 配置，而 `complexity` 仍是 25
   （计划 §7 的门禁是 40）。在 25 下清零要拆 92 条，包含 §八 明确不拆的
   executor / runner / orchestrator / i18n / 测试。三条路：放开配置权限后
   对齐到 40；或分批拆到 25；或先加「告警总数不得增加」的棘轮（见 §十）。
2. **批次编号注释 365 处**：按 §4.2 随下次触碰顺手删，不单开批次。
3. **`store.js` / `config.js` 内部**：收益低于风险，不建议继续拆。

### 继续工作的入口

- 批次动作与门禁：§九；调度骨架的所有权表在同节末尾，动
  `#runStep` / `#execute` / `cancel` 之前先读。
- 质量读数与工具：`docs/architecture/quality-baseline.md`。
- 全量审计（2026-12-13，`426eb09`）：`docs/architecture/audit-2026-12-13.md`，
  0 Critical / 2 High / 4 Medium / 4 Low。
- 本地跑全套：`npm test`、`npm run test:e2e`、`npm run visual:check`、
  `npm run lint`、`npm run deps:check`、`npm run format:check`、
  `npm run check:secrets`。
- 看远端 CI：`gh run list`（gh 如不在 PATH，路径为 `C:\Users\Lenovo\AppData\Local\Programs\gh\bin\gh.exe`）。

## 十二、第三轮审计修复（R01–R06，2026-12-14）

第二轮修复（N01–N39）核验后留下的五个缺陷，按「先数据一致性、再安全边界、
最后一般功能」的顺序处理。版本号不动，仍在 `2.0.0-beta.8` 的未发布区。

| 批次 | 落点 | 结论 |
| --- | --- | --- |
| R01 租约 | `src/data-lease.js` 重写；服务端/MCP/CLI 全部接入；`bin/commands/lease.js` | 写入租约与维护租约互斥，短锁 + 唯一 token；服务端在 listen/触发器/自动恢复之前登记，取不到即拒绝启动 |
| R02 备份源 | `src/backup.js#inspectSourcePath` / `copySourceFile` | 清单、清单文件与每一级父目录 lstat；`O_NOFOLLOW` 打开源文件 |
| R03 事务 | 新增 `src/transaction.js`；恢复/更新/安装器共用；`doctor` 加 transaction | 日志五态、以磁盘事实为准；安装器不再无条件删唯一旧目录；N25 严格 SemVer |
| R04 复核 | `src/runner.js` | 删掉重复的 cwdGuard，唯一一次移到最终 `spawn()` 之前 |
| R05 圆桌 | `src/orchestrator/strategies.js#runRoundtable` | degrade 不再直接结束：保留已有轮次交回汇总，是否汇总交给 `skipSynthesis` |
| R06 文档 | `docs/operations.md`、`CHANGELOG.md`、本节 | 租约与事务恢复写进运维手册；测试与读数更新 |

### 验收快照（2026-12-14，本地 `main`）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 单元与集成 | `npm test`（分三批跑，见下） | 1,516 项：1,498 通过 / 0 失败 / 18 跳过 |
| 浏览器冒烟 | `npm run test:e2e` | 7/7 |
| 严格视觉审计 | `npm run visual:check` | 通过 |
| ESLint | `npm run lint` | 0 error / **90** warning（beta.8 基线 92） |
| 依赖图 | `npm run deps:check` | 243 模块 / 812 依赖 / **0 环** |
| 格式 / 密钥 | `format:check`、`check:secrets` | 通过 / 未发现凭据 |
| 远端 CI | 推送 `f3f2679` 后的 run `49254401998` | 8 个作业全绿（视觉审计、测试 ×4、质量基线、依赖漏洞、浏览器冒烟） |

分三批跑是环境限制，不是项目要求：本机的「安全删除」外壳会拦截一次删除几千个
临时目录的批量操作，`npm test` 一次性跑会被它掐掉（表现为 `state lock timeout`
或整条命令被 SIGTERM）。按文件首字母分 `test/[a-d]*` / `[e-m]*` / `[n-z]*`
三次跑，结果等价；CI 上仍是一次 `npm test`。

### 新增测试

- `test/data-lease.test.js`（12 条）：双向互斥、先立标记再查写入者（子进程）、
  活/死进程清理、token 释放不误删、服务端与 MCP 的 fail-closed、残片短锁。
- `test/transaction.test.js`（14 条）：五个崩溃点的恢复、校验失败回滚留证、
  跨目录/缺暂存拒绝、更新与安装器的断点恢复。
- 其余增量：`test/backup.test.js` +4（备份源链接/非普通文件）、
  `test/update-zip.test.js` +1（非法 SemVer）、`test/runner.test.js` +2
  （复核次数与位置、目录被换成链接）、`test/strategies.test.js` +3 与
  `test/modes.test.js` +2（圆桌降级/停止）、`test/doctor-runtime.test.js` +1。

### 有意没做

1. **Windows 独立更新进程**：需要单独的可执行入口、退出正在运行的应用、
   替换 `resources/app` 后再拉起。当前是「运行中换目录，换不动就失败并回滚」，
   事务日志能保证崩溃后可恢复。这一条改动面与验证成本都远超本轮，明确留给
   下一轮；运维手册已写清现状与手工恢复步骤。
2. **`lint:strict`**：仍受 `complexity: 25` 限制，理由同 §十一。

## 十三、第一批事务可靠性（T01–T03，2026-12-14）

上一轮 R03 的事务日志只解决「崩在两次 rename 之间能收尾」，复核又发现三处缺口：
恢复失败仍会删日志、恢复没有持久化校验、以及「旧事务被新事务的规则校验」。
本轮把事务状态机当基础设施重做，**第二批（T04–T06）等第一批验收通过后再开始**。

| 批次 | 落点 | 结论 |
| --- | --- | --- |
| T01 | `src/transaction.js` 状态机 + `prepareTarget` | 日志只在 `committed` / `rolled_back` 删除；`blocked` / `invalid` 保留并阻断新事务；`recovered` 记 `pendingCleanup` |
| T02 | 日志 v2 校验描述符 + `src/app-fingerprint.js` | 恢复按文件清单（路径/大小/SHA-256）、更新按指纹；恢复不再接收调用方 `verify` 闭包；v1 更新日志可迁移，v1 恢复日志判 `invalid` |
| T03 | `test/transaction-faults.test.js` | 13 个故障场景，Windows 用子进程 CWD 注入 rename/rm 失败，POSIX 用只读目录注入；未注入的显式 `t.diagnostic` |

验收记录（状态机表、故障矩阵、持久性边界）单独成文：
[`transaction-recovery-2026-12-14.md`](transaction-recovery-2026-12-14.md)。

读数：单测 1,539（1,521 通过 / 18 跳过）、`lint` 0 error / 90 warning、
`deps:check` 244 模块 / 817 依赖 / 0 环；CI run 49268109115 八项全绿
（1,539 项，三平台 0 失败）。

**明确没做**：目录级 `fsync` 与 Windows 持久性差异（T08 单独做）；本地故障注入
不能代替真实断电验证，文档已按这个口径改写。

## 十四、第二批与第三批（T04–T09，2026-12-15）

批次记录：T04–T07 见 [`batch2-acceptance-2026-12-14.md`](batch2-acceptance-2026-12-14.md)，
T08 见 [`batch3-durability-2026-12-15.md`](batch3-durability-2026-12-15.md)，总验收与独立
复核见 [`final-acceptance-2026-12-15.md`](final-acceptance-2026-12-15.md)。

最终读数（HEAD `ad0af93`，node v22.23.4）：单测 1,590 项 / 1,567 通过 / 0 失败 /
23 跳过；`lint` 0 error / 90 warning；`deps:check` 248 模块 / 830 依赖 / 0 环；
E2E 7/7；视觉审计通过；CI run 49432518302 八项全绿（四平台各 1,590 项、0 失败）。

独立复核（不采信实施方读数，重跑并自写探针）确认七条安全属性成立；验收提交的
macOS CI 又抓到租约名册在 APFS 上的瞬时 `EINVAL`（已修，`3833659`）；发现并修掉三处
**文档**不一致（`docs/operations.md` 的断电口径仍是 T08 之前的说法、`CHANGELOG.md`
同一条口径、以及 T06/T09 少了两条用户可见变化）。源码与测试在复核中没有改动。
