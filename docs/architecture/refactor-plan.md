# 结构治理计划（Batch 1–5）

基线：`162c98b`；Batch 0 后：`09fc781`；Batch 1 第一刀后：`6dafc22`；
store 抽离后：见 git 历史。

原则：**一次只改一个边界，先补回归再搬代码**。不按行数切文件，只按业务
归属切；安全边界（Host / Origin / 令牌 / 请求体限制 / 错误结构）始终保留
唯一入口。

## 当前状态

| 模块 | 行数 | 已做 | 下一步 |
| --- | ---: | --- | --- |
| `src/orchestrator.js` | 1,960 | **Batch 5 进行中**：十六块已迁出（含 Harness 参数重算） | cancel / start 族 |
| `src/server.js` | 593 | **Batch 2 完成**：`src/http/` + 16 组领域路由；handle 仅剩闸门/state/分发 | `orchestrator` 并发（Batch 5） |
| `public/app.js` | 604 | **Batch 4c 完成**：`app.js` 只剩常量、state、共享服务与一次装配 | —（主入口达标） |
| `src/store.js` | 1,123 | 公开形状与清洗已抽到 `src/store/` | `Store` 状态机内部整理 |
| `src/config.js` | 958 | Bridge 与 Harness schema 已抽到 `src/config/` | `ConfigStore` 内部整理 |
| `public/workflows.js` | 1,707 | **Batch 4d 基本完成**：表单 / 状态 / 几何 / 连线 / 小地图 / 卡片 / 状态栏 / 检查器 / 模板面板已迁出 | 画布事件（bindNode、平移缩放、连线）与保存轮询 |
| `bin/icolink.js` | 206 | **Batch 3 完成**：`bin/commands/` 8 个命令模块 | — |
| `src/mcp-tools.js` | 494 | **Batch 3 完成**：`queries.js` / `dispatch.js` | — |

## 进度总览（2026-12-12）

基线 `162c98b` → 当前。八个入口文件合计 **21,382 → 7,678 行（-64%）**：

| 文件 | 基线 | 现在 | 缩减 | 状态 |
| --- | ---: | ---: | ---: | --- |
| `public/app.js` | 7,215 | 604 | 92% | Batch 4c 完成 |
| `bin/icolink.js` | 1,253 | 206 | 84% | Batch 3 完成 |
| `src/server.js` | 2,596 | 626 | 76% | Batch 2 完成 |
| `src/store.js` | 2,189 | 1,123 | 49% | 序列化/清洗已抽出 |
| `src/orchestrator.js` | 3,495 | 1,960 | 44% | Batch 5 进行中（16 模块） |
| `src/mcp-tools.js` | 794 | 494 | 38% | Batch 3 完成 |
| `public/workflows.js` | 2,583 | 1,707 | 34% | Batch 4d 基本完成（剩画布交互） |
| `src/config.js` | 1,257 | 958 | 24% | bridge / harness schema 已抽出 |

模块（各自职责见对应目录）：`src/orchestrator` 16、`src/routes` 16、
`src/task-graph` 10、`public/workflows` 9、`bin/commands` 8、`src/audit` 6、
`public/app` 5、`src/sandbox` 4、`src/http` 3、`src/store` 3、`src/config` 2、
`src/mcp-tools` 2。

单测：本轮开始时 1,346 通过 → 现在 **1,391 通过 / 0 失败**（18 跳过）。
E2E 7/7、lint 0 error（157 warning，低于基线 161）、依赖图 203 模块 / 659 依赖 / 0 环。

批次完成度：Batch 1–3 100%；Batch 4 ≈95%（画布交互仍在 `workflows.js`）；
Batch 5 ≈85%（剩 `cancel` 与 `start/branchRun/resumeRun/retryTask`）。

## Batch 1（续）：纯逻辑抽离

### 1a. `store.js` 序列化/清洗

已完成：

- `src/store/sanitizers.js`：`sanitizeBudget`、`sanitizeTaskGraph`、
  `sanitizeMaterials`、`sanitizeCitations`、`sanitizeNodeMap`、
  `sanitizeStoredRun` / `sanitizeStoredStep`、`collectFailures`；
- `src/store/public-shape.js`：`publicRun`、`publicStep`、`publicGraph`、
  `publicEvent`；
- `src/store/constants.js`：`MAX_EVENTS` / `MAX_STEP_OUTPUT`（Store 与清洗层
  共用同一组上限）。

约束：

- `Store` 仍是唯一状态迁移入口，`#record()` 的状态校验不能外移；
- 落盘字段名、截断上限、兼容逻辑逐字保持；
- 不改变 `publicRun` 的字段集合（server / MCP / 导出共用）。

验收：`test/b16-api.test.js`、`test/p301-output.test.js`、
`test/audit-store-sink.test.js`、`test/lifecycle.test.js` 与全量单测通过；
`store.js` 已降到 1,123 行。

### 1b. `config.js` Bridge 与 Harness 纯函数

已完成：

- `src/config/bridge.js`：`endpointProtocolOf`、`decideBridge`、
  `bridgePlan`、`bridgeSuggestedFor`、`bridgeAppliesTo`；
- `src/config/harness-schema.js`：`sanitizeCustomHarness`、`sanitizeCommand` /
  参数与环境变量清洗、`parseBaseUrl`、`sanitizeModel`、`SECRET_KEYS`。

约束：`config.js` 继续负责原子写入、备份、兼容迁移与实例状态；只搬纯函数，
配置文件名与字段不变。

验收：`test/config.test.js` 全过；`endpointProtocolOf` / `bridgePlan` 的
现有断言不改。

## Batch 4a 已完成（产物 / 工作空间 / 统计审计）

- `public/app/dom.js`：`elem` 从 `app.js` 移出，控制器与主入口共用；
- `public/app/format.js`：`formatBytes`、`extractLabel`（跨控制器共用的展示层）；
- `public/app/controllers/artifacts.js`：产物列表、分页预览、原件下载；
- `public/app/controllers/workspace.js`：运行工作空间面板（P-308）；
- `public/app/controllers/audit.js`：统计与审计共用一个 sheet；
- 控制器都是「模块级函数 + `ctx` 依赖注入」，工厂只负责组装；
- `app.js` 7,215 → **6,519** 行；`bindEvents` 不再逐块绑这三块入口；
- `STATIC_FILES` 补 5 个模块，`test/static-files.test.js` 改为递归扫描
  `public/**`（漏登记子目录模块会直接失败）；
- E2E 新增「产物 / 工作空间 / 统计审计三个面板各自打开」，总数 6/6；
- 验证：全量 1,346 通过 / 0 失败；lint 0 error（164 warning，低于基线 166）；
  依赖图 167 模块 / 549 依赖 / 0 环；`visual:check` 通过。

## Batch 4b 第一部分：项目与共享

- `public/app/controllers/projects.js`：项目下拉与对话框、共享目录浏览、
  预检（含疑似凭据确认）、建立与撤销；共享路径只写文本框，仍由预检把关。
- 跨模块动作（刷新执行者/模式/输入区/历史、打开导出）由主入口以回调注入，
  控制器不反向 import `app.js`。
- `app.js` 6,519 → **6,149** 行；`renderProjects` 的两个外部调用点改走
  控制器实例（`applyState` 与 `updateHeader` 同步项目选择处）。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6（原有项目弹窗与共享路径用例覆盖）；
  lint 0 error（163 warning，继续低于基线）；依赖图 0 环。

## Batch 4b 完成：项目 / Harness / 设置

- `controllers/projects.js`：项目下拉与对话框、共享浏览/预检/建立/撤销。
- `controllers/harnesses.js`：新增自定义 Harness、详情表单、模型清单、
  凭据保存与登录终端、能力自检/运行时自检；`harnessById` 仍留在主入口，
  因为执行者列表与运行详情共用同一份查找。
- `controllers/settings.js`：全局设置、预算/沙箱、MCP 客户端与权限范围选择器、
  网络行为表、更新检查、「本次工作目录」。
- 跨模块动作全部以回调注入（`renderHarnesses` / `refreshState` /
  `refreshComposer` / `applyTheme` / `renderHistory` / `openExport` 等）。
- `app.js` 6,149 → **4,527** 行（Batch 4b 完成时）；`bindEvents` 从 445 行降到 353 行，
  只剩装配、导航与确属全局的快捷键。
- 测试：`P-312` 的界面断言改查新控制器，并新增「主入口已装配
  `createSettingsController`」，防止渲染逻辑变成死代码。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6；lint 0 error（163 warning，
  低于基线）；依赖图 168 模块 / 558 依赖 / 0 环；`visual:check` 通过。

## Batch 4c-1 完成：导出（P-307）

- `public/app/controllers/export.js`：运行/项目共用的导出面板、内容勾选、
  目标目录与结果展示；项目控制器通过 `openExport` 回调复用同一入口。
- `app.js` 4,527 → **4,462** 行（含新增的控制器装配与 import）。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6；lint 0 error（163 warning）；
  依赖图 169 模块 / 561 依赖 / 0 环。

## Batch 4c-2 完成：输入区

- `public/app/controllers/composer.js`：附件上传与 chip 列表（含抽取状态、
  移除、点开预览）、文件/目录二选一菜单、整窗拖拽、执行环境摘要、
  composer 刷新与合成人下拉；`envAutoOpened` 随摘要一起迁走。
- **顺手修正一处历史错位**：`bindAttachments()` 里混着全局快捷键
  （⌘1/2/3 切目的地、工作流 Esc 返回、模态让位）。它与附件无关，已拆成
  独立 `bindGlobalKeys()`，留在主入口的导航层。
- `app.js` 4,462 → **4,074** 行；`refreshComposer` 的 22 处调用与
  `renderAttachments` 的外部调用改走控制器实例，三个既有控制器拿到的
  `refreshComposer` 回调改为 `() => composerController.refresh()`。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6；lint 0 error（163 warning）；
  依赖图 170 模块 / 566 依赖 / 0 环；`visual:check` 通过。

## Batch 4c-3/4/5 完成：动作、引导、频道

- `controllers/run-actions.js`：续跑（计划 → 确认 → 跟随）、分支、存为模板；
  `followRun` 由主入口注入，动作层不关心后续是 SSE 还是轮询。
- `controllers/onboarding.js`：空状态入口卡片、四步向导、示例任务、F1/? 帮助。
  这一块采用「整块搬移 + 依赖别名」的迁移方式，业务函数一行未改；
  依赖放在模块作用域，单窗口只有一个实例。
- `controllers/channels.js`：频道卡片创建/状态同步/增量字符/错误行/合成区。
  纯渲染为主，下载单步输出与复制仍由主入口注入。
- `app.js` 4,074 → **3,352** 行；`bindEvents` 只剩装配与导航类绑定。
- **教训**：`channels.js` 第一次提交前漏登记 `STATIC_FILES`，静态白名单测试
  立刻报「这些模块没登记」，E2E 全红——白名单式静态路由的代价，测试兜住了。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6；lint 0 error（162 warning）；
  依赖图 173 模块 / 573 依赖 / 0 环；`visual:check` 通过。

## Batch 4c-6 完成：运行视图与材料

- `controllers/run-view.js`（817 行）：标题与预算、运行概况、任务/时间线、
  历史轮询、恢复条、质量面板。采用「整块搬移 + 模块级依赖注入」，
  业务函数原样保留；`setRunView` / `applyRun` / `settleRunUI` / `mergeRunList` /
  `loadOlderEvents` / 恢复三函数都对外暴露。
- `controllers/materials.js`（159 行）：输入材料列表与按份预览（A-408）。
  抽取时发现它被划进了运行区间，单独拆出——材料是独立功能，不该混在运行视图里。
- `app.js` 3,352 → **2,519** 行。
- 验证：全量 1,346 通过 / 0 失败；E2E 6/6（任务视图与时间线用例直接覆盖）；
  lint 0 error（162 warning）；依赖图 175 模块 / 580 依赖 / 0 环；
  `visual:check` 通过。

## 续做顺序（下一轮直接从此处开始）

Batch 4c 已完成。`public/app.js` 7,215 → **604** 行，主入口只保留常量、`state`、
共享服务（api / toast / prefs / 格式化 / 对话框开关 / 主题）和一次
`createShell({…}).start()`；视图切换、事件装配、启动与现场恢复都在
`public/app/shell.js`。

**Batch 4d（基本完成）**：`public/workflows.js` 2,572 → **1,707** 行（-34%）。

迁出的九个模块都在 `public/workflows/`：`fields`（表单与网格）、`status`（节点状态
折算）、`geometry`（端点/贝塞尔/吸附）、`edges`（连线层）、`minimap`（小地图）、
`node-card`（节点卡片与状态类）、`footer-state`（状态栏判定）、`inspector`
（说明卡与属性面板，内部再分内容/执行两段）、`template-panel`（模板设置）。

留在编辑器里的都是**必须与画布状态同生共死**的部分：
`bindNode` 的指针手势、平移/缩放、连线与多选、`renderPreview`、保存与轮询。
它们共享 `state` 的 zoom/pan/selectedId/multi/connecting/dragging，按计划不复制。

下一步的取舍：

1. **转 Batch 5**（推荐）：`src/orchestrator.js` 2,843 行是审计里点名的第三处，
   收益高于继续拆画布事件；4d 剩下的 `bindNode`（113 行）与 `renderPreview`
   （复杂度 29）可以留到之后单独处理。
2. 若继续 4d：先 `renderPreview`（纯渲染，低风险），最后才是 `bindNode`。

**Batch 5（进行中）**：`src/orchestrator.js` 2,843 → **2,145** 行（-24.5%）。

- 已迁出十二个模块：`prompts`、`concurrency`、`permissions`、`admission`、
  `strategies`、`context`、`lead-execute`、`lead-review`、`graph-persist`、
  `synthesis`、`dependencies`、`budget-gate`。
- `budget-gate` 把「等授权」的 waiter 表收进模块：sync / gate / stop / pause /
  grant / deny / settle。取消与清理里原本各自手写一遍的 waiter 收尾，现在都走
  `settle`，少了两处容易漏的重复。
- `step-finish` 把单步收尾（知识、预算记账与跑后复判、黑板状态、失败分类、
  落盘）从 `#runStep` 里摘出来——这是五段里唯一不碰取消信号的一段。
- `synthesis-attempt` 把「换人后真正跑的那一趟」也搬了出去：建记录与卡片、
  拿槽、沙箱与资源上限、流式落盘、失败分类、引用校验。
- `final-verdict`（12 项用例）把「成功 / 部分完成 / 失败 / 超时 / 取消」的折算
  从 `#execute` 里摘出来；三处反直觉规则（拆解不算交付物、全跳过不是失败、
  任务图结论优先）各有专门用例。
- `harness-overrides`（5 项）：完全访问临时改 CLI 参数、开了转译换端点，
  两者都不写回配置。
- 剩：`#runStep` 主体（建 step / 闸门 / 拿槽 / 执行 + finally）、`#execute`、
  `cancel`、`start/branchRun/resumeRun/retryTask`。
- 外移 `#runStep` 主体前的安全网（已就位）：
  - 排队中被取消：`B07-R` 三条（立刻收敛、lane 立即归还、多任务同时取消）；
  - 执行中超时：`T-102` 接力超时中止、`lifecycle` 的 TIMED_OUT 终态；
  - **槽位不泄漏**：新增「失败 / 超时 / 成功三种终态之后 queueStats 必须归零」，
    专防 `releaseSlots` 漏调——这是把「拿槽 + 执行 + finally」整体外移时最容易
    断的一根线。

- Host / Origin / Bearer 校验；
- `readJsonBody` 的大小上限与 JSON 错误；
- `HttpError` → 状态码/错误码的统一映射；
- 安全响应头与 `Cache-Control`；
- SSE 的连接生命周期、错误帧与断开清理。

验收：逐组路由跑 API 回归；重点覆盖权限、Origin、SSE、上传、导出、取消。
每拆一组，`server.js` 行数必须下降，且 `routes/` 不得 import 彼此。

## Batch 3：MCP 与 CLI

- `mcp-tools.js` 只保留身份、权限门禁、作用域校验、幂等、配额与错误转换；
  工具分支按运行派发 / 查询 / 取消与预算 / 黑板与工作空间分组。
- `bin/icolink.js` 只保留参数解析、命令路由、退出码与统一错误输出；
  `bin/commands/*.js` 每个命令一个模块。

验收：权限顺序、幂等键、配额、退出码与帮助文本保持不变；MCP 相关测试与
CLI smoke 全过。

## Batch 4：前端主控制器

`app.js` 改成装配层，先建共享基础服务，再创建控制器：

```
public/app/
  state.js        // 仅共享状态与订阅
  api.js          // fetch + 错误归一
  navigation.js   // 目的地切换与快捷键
  controllers/
    sessions.js projects.js workspace.js artifacts.js
    audit.js settings.js harnesses.js recovery.js
```

迁移顺序：`projects` → `audit` → `artifacts` → `workspace` → `settings`
→ `sessions`（最大，最后做）。

约束：

- 事件绑定跟着业务归属走，不再集中到 500 行的 `bindEvents()`；
- 轮询/流式订阅的启动与清理必须成对，切页与关闭窗口要能释放；
- 未保存保护、键盘操作、主题/语言切换保持现有行为；
- 共享的 `state`/`ui` 只读传递，控制器之间不互相 import。

`workflows.js` 在此之后拆 `canvas` / `canvas-events` / `edges` /
`inspector` / `template-panel`，缩放、选择、拖动状态仍由单个编辑器实例持有。

验收：现有 E2E 全过，并为每个控制器补一条独立交互回归；`app.js` 降到
800 行以内。

## Batch 5：Orchestrator 深度拆分

顺序不能反：

1. **并发**：`Semaphore`、Harness lane、排队/取消 → `orchestrator/concurrency.js`；
2. **运行前置**：项目/范围/材料/共享/预算校验 → `orchestrator/admission.js`；
3. **策略**：broadcast / relay / roundtable / lead 各自一个模块；
4. **合成**：候选、重试、引用校验、质量报告 → `orchestrator/synthesis.js`。

`Orchestrator` 保留 `start / cancel / resume` 等统一入口与运行状态所有权。
每一步都必须先有针对性回归：槽位归还、lane 排队、取消、预算停止、恢复、
任务图进度、复核、合成候选。

验收：相关测试全过；并发与取消路径无新增 flaky；`orchestrator.js` 降到
1,200 行以内。

## 每批的固定动作

1. 先补/确认回归，再搬代码；
2. 新文件跑 `npx prettier --write <files>`，不留格式债；
3. `npm run lint` 不新增 warning，`npm run deps:check` 0 环；
4. `npm test` + `npm run test:e2e` + `npm run visual:check`；
5. 更新本文件与 `CHANGELOG.md` 的行数/告警刻度。

### 调度骨架的所有权（动 `#runStep` / `#execute` / `cancel` 之前先看这张表）

| 资源 | 谁创建 | 谁释放 | 不能外移的理由 |
| --- | --- | --- | --- |
| 运行级 `AbortController` | `#runStep`、`#attemptSynthesis` 各建一个 | 同一个函数的 `finally` | `cancel()` 靠 `controllers.size` 判断「还有没有人在跑」，漏删一个死信号会让整次运行永远收不了尾 |
| 全局信号量 / Harness lane / 运行额度 | `#acquireSlots` | 返回的 `releaseSlots`，在 `finally` 里调 | 三条槽位要按「lane → 全局 → 预算」逆序归还；只搬 acquire 不搬 finally 必然泄漏（已有用例：三种终态后 `queueStats` 必须归零） |
| 每运行临时表（`sandboxPlans` / `limitPlans` / `materialPrompts` / `materialsByRun` / `crossProjectChecks`） | `start()` | `#execute` 的 `finally` | 它们只对一趟运行有效，释放点必须与「模式跑完」同一处，否则重试会读到上一趟的沙箱结论 |
| 预算账本 `budgets` | `start()` | 运行结束时 `#cleanup` | 闸门、记账、授权三处都读它，搬走任何一处都会出现「界面显示已授权、闸门仍判超限」 |

已落地的一半：执行段（建控制器 → 拿槽 → 执行 → finally 归还）已收进
`#runOnce`，控制器与 `releaseSlots` 的配对只出现在那一处；`#runStep` 的复杂度
告警（原 42）随之消失。外移成模块仍待做，但边界已经清楚了。

推论：`#runStep` 主体可以外移，但必须**整段（含 finally）**搬，并且把
`controllers()` 与 `releaseSlots` 的配对作为模块的返回契约；`cancel()` 与
`start` 族留到最后，它们只依赖这些表，不依赖具体步骤实现。
