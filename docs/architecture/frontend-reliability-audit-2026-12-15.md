# iColink 第二轮前端深度审计 · Batch 0 报告

- 日期：2026-12-15
- 基线：`main` @ `31e6bcd`（工作树含第一轮前端重构的未提交改动）
- 性质：**只审计，不修改代码**。本轮 Batch 0 唯一新增的文件就是本文档。
- 前序文档：[`frontend-audit-2026-12-15.md`](./frontend-audit-2026-12-15.md)（第一轮产品审计）、[`frontend-delivery-2026-12-15.md`](./frontend-delivery-2026-12-15.md)（第一轮交付报告）。
- 审计方式：逐文件阅读当前 `public/**`（全部 JS/HTML/CSS 入口与模块）、`desktop/preload.cjs`、`desktop/main.js` 的 UI 部分、`e2e/*`；为确认前端行为的后果，只读查看了 `src/server.js`（静态白名单）、`src/routes/runs.js`（SSE 与派生运行形状）、`src/materials.js`（材料目录校验）。不把第一轮报告的结论当作现状，所有位置按当前代码重新核对。
- 本文所有行号以当前工作树为准。

---

## 0. 摘要与建议

### 0.1 数量

| 级别 | 数量 | 说明 |
| --- | --- | --- |
| P0 | 1 | 可导致错误操作、失去对活动运行的控制 |
| P1 | 11 | 明显状态错误、可重复提交、竞态覆盖 |
| P2 | 22 | 生命周期/资源/无障碍/反馈/维护性；其中 R2-20 待验证、R2-33 为产品确认项 |
| P3 | 1 | i18n 死键清理与翻译边界（记录项） |
| 缺口 | 3 | 测试与桌面验证缺口（不是已确认缺陷） |
| 合计 | 38 | 编号 R2-01 … R2-38 |

### 0.2 最需要先处理的五件事

1. **R2-01（P0）**：`liveRunId` 只在 `send()` 与 `restoreActiveRun()` 写入。续跑、分支、从历史打开一条仍在运行的会话，以及工作流/触发器创建运行，都没有“认领正在运行的那一条”。结果：运行中发送按钮仍可点、停止按钮不出现、3 秒历史轮询不启动；再点发送会把正在跑的流掐掉，后台运行无人看管。
2. **R2-03（P1）**：全局 `Ctrl/Cmd+Enter` 发送快捷键不检查 `dialog[open]`。任何弹窗打开时按它都会把背景输入框里的内容发出去（全访问确认框打开时还会二次触发确认流程）。
3. **R2-04 / R2-05（P1）**：工作流视图的“保存/运行/预演”没有在途锁（双击可生成两份同名模板、启动两次运行；预演第二次 `showModal` 抛 `InvalidStateError` 被当成红色错误提示）；离开工作流视图或取消离开都会停掉运行轮询，而 `open()` 早退不恢复，状态永久停在离开那一刻。
4. **R2-06 / R2-07（P1）**：触发器 `save()` 结束后 `await refresh()`，但 15 秒后台刷新在飞时 `refresh()` 会直接早退，导致新触发器不在 `state.triggers` 中，随后 `select()` 失败；更糟的是在飞的那次刷新返回后会按“当前 id 不在列表”把表单切到别的触发器。添加 Harness / 保存运行目录的 Enter 处理器绕过 `disabled`，能在请求返回前重复提交；授权目录文本框的 Enter 还被当成“保存”，无法用 Enter 换行。
5. **R2-02（P1）**：`resetStage()` 没有隐藏 `#run-overview` 和 `#budget-strip`。点“新建会话”后，空状态上方仍挂着上一次运行的概况（含“查看任务/查看已有产物”旧按钮）和旧预算条。

### 0.3 建议的 Batch 1 范围（只改前端；已于 2026-12-16 执行，见 §14）

R2-01、R2-02、R2-03、R2-04、R2-05、R2-06、R2-07、R2-08、R2-09、R2-10、R2-12，以及对应的 E2E（重复点击、失败恢复、乱序响应、连续切换）。R2-11（项目切换残留附件）建议并入 Batch 4（页面状态）或随 Batch 1 一起做，因为它改动面小但属于状态归属。

---

## 1. 当前前端结构与模块清单

### 1.1 装配链路

`index.html` → `theme.js`（同步设 `data-theme`，防首帧闪烁）→ `app.js`（`type="module"`，defer）：

- `app.js` 持有常量（`TOKEN_KEY`、`CWD_KEY`、`PROJECT_KEY`、`SIDEBAR_KEY`、`LOCALE_KEY`、`THEME_KEY`、`ONBOARD_KEY`、`TERMINAL`、`MAX_RENDER`…）、全局 `state`、工具（`api`、`apiBlob`、`toast`、`prefs`、`showSheet`/`hideSheet`、`insidePath`、`formatDuration` 等），最后调用 `createShell(ctx).start()`。
- `app/shell.js`：`bindEvents()` 装配所有控制器与静态监听，`boot()` 读取 `/api/state`、恢复活动运行、恢复视图与侧栏、绑定 resize/媒体查询；`setView()` 负责三视图切换与未保存守卫；`applyDesktopChrome()` 只由 `start()` 调一次。
- `app/ui.js`：一次性 DOM 引用表；文件尾部另放了「运行目录与授权目录」选择助手（`canPickDirectory` / `fillWorkspaceForm` / `syncWorkspaceValidity` / `bindWorkspacePicker`）与「更多」菜单（`bindRunMoreMenu`）。这是受 `src/server.js:39` 的 `STATIC_FILES` 白名单约束：**不能新增 public 文件**，新增会被 404 导致整页脚本不执行。

### 1.2 模块清单（行数来自当前文件）

| 层 | 文件 | 行数 | 职责 |
| --- | --- | --- | --- |
| 入口 | `public/app.js` | 607 | state/常量/工具/api/toast/对话框开关/装配 |
| 外壳 | `public/app/shell.js` | 940 | 视图切换、事件装配、启动恢复、快捷键、桌面桥绑定 |
| DOM/工具 | `public/app/ui.js`、`dom.js`、`format.js`、`action-runner.js` | 551 / 10 / 40 / 34 | 引用表 + 目录选择 + 更多菜单；建节点；标签抽取；用户操作失败出口 |
| 状态落地/侧栏 | `public/app/session-list.js` | 495 | `/api/state` 落地、模式/Harness/历史渲染、`canSend`/`isRunActive`、发布运行更新 |
| 控制器 | `public/app/controllers/`：`composer` 466、`settings` 955、`harnesses` 861、`run-view` 844、`projects` 629、`run-stream` 487、`onboarding` 433、`channels` 371、`audit` 358、`artifacts` 332、`workspace` 234、`materials` 159、`run-actions` 146、`export` 108 | — | 每个对话框/面板一个控制器；全局只读 `ui`/`state` 引用经 `ctx` 注入 |
| 工作流 | `public/workflows.js` 232 + `workflows/*`：`inspector` 555、`runtime` 504、`canvas-events` 471、`template-panel` 322、`templates` 248、`canvas` 206、`toolbar` 174、`node-card` 169、`edges` 114、`fields` 109、`geometry` 82、`minimap` 80、`status` 76、`editor-lifecycle` 75、`editor-dom` 57、`footer-state` 57、`editor-history` 49、`editor-state` 43 | — | 画布/数字几何/历史/模板/运行侧/工具栏/检查器 |
| 触发器 | `public/triggers.js` 245、`triggers-controller` 289、`triggers-view` 499、`triggers-wizard` 286、`triggers-format` 104、`trigger-draft` 56、`trigger-health` 91、`trigger-status` 19、`trigger-test-view` 63 | — | 视图装配/动作控制器/渲染/向导/刷新决策/健康度 |
| 通用 | `i18n.js` 1860、`error-i18n.js` 188、`confirm.js` 81、`unsaved.js` 75、`pointer-gesture.js` 99、`theme.js` 20、`progress.js` 38、`run-views.js` 148、`workflow-model.js` 552、`workflow-preview.js` 55、`examples.js` 176、`diagnostics.js` 92、`node-explain.js` 70 | — | 文案、错误本地化、确认/未保存弹窗、指针手势、运行数据整理 |
| 桌面 | `desktop/preload.cjs` 33、`desktop/main.js` 425（UI 相关在 125–230、235–320） | — | 5 个窗口/目录桥；窗口、IPC、会话加固 |
| 测试 | `e2e/ui.e2e.mjs`（12 条）、`e2e/visual.mjs`（79 张截图矩阵）、`e2e/desktop.e2e.mjs`（1 条真机）、`e2e/electron-harness.mjs`（测试垫片） | — | 见 §7、§8、§9 与 R2-35/36/37 |

### 1.3 数据流

`/api/state` → `sessionList.applyState`（harnesses/modes/settings/runs/projects/selections）→ 各控制器渲染。运行时：`POST /api/run` → `followRun`（NDJSON 流 `/api/runs/:id/stream`）或降级 `pollRun`（1.8 s）→ `runViewController.applyRun` → `channels` / 概况 / 任务 / 时间线 / 头部。`liveRunId` 决定“谁在跑”，`state.run` 决定“在看谁”。持久化键见 §5。

---

## 2. 异步操作清单（按域）

标记说明：`✓` 有在途保护或序号；`△` 部分保护；`✗` 无保护（对应问题编号）；“in-flight”指请求在途。

| 域 | 操作与入口 | 请求 | 保护 | 失败反馈 | 问题 |
| --- | --- | --- | --- | --- | --- |
| 启动 | `boot` 读状态 / `restoreActiveRun` / `loadRecovery` | GET state / GET run / GET recovery | 一次性 | boot 页 / toast / 静默隐藏恢复条 | `loadRecovery` 任何错误都当作“无恢复” |
| 发送 | `send`（按钮、Enter、Ctrl+Enter、工作流/触发器外部） | POST /api/run | `state.busy` + `canSend` | toast，prompt 保留 | R2-03（快捷键绕过弹窗） |
| 跟随 | `followRun` + `handleEvent` | GET stream（AbortController） | `state.stream === controller` | 异常转 `pollRun` | — |
| 降级 | `pollRun` 1.8 s | GET run | 只比对 `state.run.id` | toast 后停止 | R2-25 |
| 历史观察 | `startHistoryWatch` 3 s | GET state | `watchSeq` + `liveRunId` 比对 | 静默（下一轮重试） | R2-01、R2-12、R2-16 |
| 取消 | `cancelRun` | POST cancel | `cancelPending` | toast | — |
| 历史加载 | `loadRun` | GET run | `loadSeq` | toast（session-list 捕获） | R2-01（未认领 live） |
| 时间线 | `loadOlderEvents` | GET events?before= | `timelineLoading` + 按钮禁用 | toast | — |
| 预算 | `decideBudget` | POST budget | `budgetPending` | toast | — |
| 恢复 | `applyRecovery` / `dropRecovery` | POST/DELETE recovery | 按钮禁用（仅 apply） | toast + 重扫 | — |
| 续跑/分支 | `doResume` / `doBranch` | POST resume/branch | 按钮禁用 | toast | R2-01 |
| 存模板 | `saveAsTemplate`（dialog close） | POST workflow | 无（弹窗关闭后触发一次） | toast | — |
| 黑板 | `openBoard` → `refreshBoard` → 2 s 轮询 | GET board | 无有序号 | 内联错误 | R2-22 |
| 附件 | `uploadFiles`（选文件/文件夹/拖拽） | POST /api/upload（FormData） | 无 | toast | R2-26、R2-27、R2-32 |
| 预览 | `openMaterialText`（image/text） | GET raw（blob）/ GET text | 无 | 内联/ toast | R2-08 |
| 产物 | `openPreview`、`loadPage`（翻页）、下载 | GET preview?offset=、GET download | 下载按钮禁用；翻页无 | 内联 + toast | R2-09 |
| 产物列表 | `artifacts.open` | GET artifacts | 无序号 | 静默保留快照 | R2-09 |
| 工作空间 | `open`/`load`、`freeze`、`archive` | GET workspace、POST freeze/archive | 无 | 内联/toast | R2-09、R2-31 |
| Harness | 侧栏重新探测；详情：能力、模型、密钥、登录、保存、重新检测、重置、移除、自检；新增 | POST detect、GET/POST capabilities、GET models、PATCH secrets、POST login、PATCH/DELETE/POST harness、POST self-check | 能力/模型有 `capsSeq`/`modelSeq`；多数按钮 disabled；新增的 Enter 无 | 内联 note/toast | R2-07；错误 `error.message` 见 R2-28（探测/保存走 errText） |
| 设置 | 保存设置、保存运行目录、清 legacy、MCP CRUD、检查/应用更新 | PATCH settings、GET/POST/DELETE mcp-clients、GET update/check、POST update/apply | 按钮 disabled；运行目录 Enter 绕过；MCP 无序号/删除无锁 | 内联/ toast/更新说明 | R2-07、R2-09、R2-31 |
| 项目 | 保存、归档、共享列表、预检、创建、撤销、目录浏览、目录选择器 | POST/PATCH project、POST archive、GET/POST shares、DELETE share、POST preview、GET browse | 保存/预检/创建/挑选按钮有；撤销、归档、浏览导航无序号或锁 | 内联/ toast | R2-09、R2-11、R2-14、R2-31 |
| 统计审计 | 打开统计、切换范围、切页签、加载更多、导出 | GET stats、GET audit、GET audit/status、GET audit/export | 无 | 内联 hint / toast | R2-09、R2-23 |
| 首次向导 | 完成、重新探测、选择目录 | PATCH settings、POST detect | 按钮 disabled | 内联 note | — |
| 触发器 | 刷新（打开 + 15 s）、保存、触发、停止、测试、删除 | GET triggers+workflows、POST/PATCH trigger、POST fire/cancel/test、DELETE | 刷新 `state.loading` 早退；保存/触发/测试按钮 disabled；删除/停止无锁 | toast / 测试对话框 | R2-06、R2-31 |
| 工作流 | 打开加载上下文/模板、选模板、保存、预演、运行、轮询 1.4 s、重跑、删除、用示例 | GET state/workflows/:id、POST/PATCH workflow、POST preview、POST run、GET run、POST rerun、DELETE | 仅 `rerunning` 与示例按钮；保存/运行/预演/选模板无锁 | toast / 内联 / 对话框 | R2-04、R2-05、R2-09、R2-10 |
| 语言 | 保存设置且 locale 变化 | `window.location.reload()` | — | — | R2-15 |

---

## 3. 交互状态与错误恢复检查表（主要控件）

| 控件 | Idle | Loading | Disabled 原因 | 成功反馈 | 失败反馈 | 恢复/备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 发送 `#send-btn` | 可按 `canSend` 启用 | `aria-busy=true`、文案“发送中…” | 未选 Harness/无运行目录/无文本/运行中/缺凭据全无 | 清空输入、附件、全访问；开始跟随 | toast，输入保留 | 好；但活动运行可能没被认领（R2-01），快捷键可绕过（R2-03） |
| 停止 `#stop-btn` | 无活动运行隐藏 | `cancelPending` 禁用 | 同上 | applyRun + 刷新历史 | toast | 依赖 `liveRunId`（R2-01） |
| 新建会话 `#new-btn` | 无运行禁用 | — | 无 `state.run` | 清舞台、聚焦输入 | — | 少重置两个块（R2-02） |
| 保存设置 `#save-settings` | 正常 | 禁用按钮，无文案变化 | 请求在途 | 关闭弹窗；语言变化则 reload | 内联 `#settings-note` | 无入口级 guard（Enter 由默认按钮语义挡住）；未保存草稿在 reload 丢失（R2-15） |
| 保存运行目录 `#ws-save` | 正常 | 禁用按钮 | 请求在途 | 关闭弹窗 + 必要时 toast | 内联 `#ws-note` | Enter 绕过（R2-07） |
| 保存项目 `#project-save` | 正常 | 禁用按钮 | 请求在途 | 关闭 + toast | 内联 `#project-hint` | 好 |
| 添加 Harness `#add-submit` | 正常 | 禁用按钮，无文案变化 | 请求在途 | 关闭 + toast | 内联 `#add-note` | Enter 绕过（R2-07） |
| 保存 Harness 详情 `#hd-save` | 正常 | 禁用按钮，无文案 | 校验失败提前返回 | 重渲染 + “已保存。” | 内联 `#hd-note` | 好；能力/模型有 seq |
| 触发器保存/触发/测试 | 按 current/dirty 禁用 | 仅按钮禁用，无文案变化 | 未选/有未保存改动（`updateActions`） | toast / 测试框 | toast | 保存与刷新竞态（R2-06）；未走 errorText（R2-28） |
| 工作流保存/运行/预演/删除 | 正常 | **无** | **无** | toast/画布状态 | toast / 内联 | 重复提交与预演异常（R2-04）；轮询不恢复（R2-05） |
| 导出 `#export-go` | 正常 | 禁用 + “正在打包…” | 请求在途 | 内联路径 + toast | 内联 `#export-note` | 好；`exportDir` 清空不记忆（R2-29） |
| 审计导出 / 加载更多 | 正常 | 仅“加载更多”改文案并禁用 | 同上 | toast / 追加行 | toast / 内联 | 导出无禁用、立刻 revoke（R2-23）；无 seq（R2-09） |
| 产物分页 / 预览 | 正常 | 仅首次显示“正在读取…” | 下载按钮按状态禁用 | 渲染 | 内联 + toast | 翻页无锁/无 seq（R2-09） |
| 材料预览 | 正常 | 无 | — | 图片/正文 | 内联 note | 并发/关闭竞态 + blob 泄漏（R2-08） |
| 续跑 / 分支 | 按运行状态隐藏 | 确认按钮禁用 | 非存档/无任务图 | toast + followRun | toast | 成功但不认领 live（R2-01） |
| 快速开始完成 `#onboard-finish` | 正常 | 禁用按钮 | 请求在途 | 关闭 + toast | 内联 `#onboard-note` | 好 |
| 检查/应用更新 | 正常 | 禁用 + 文案 | 请求在途 | 更新说明 | 更新说明 | 应用成功后保持禁用（等待重启） |
| 打开产物/黑板/续跑/质量等 | 正常 | 部分有“正在读取…” | — | 打开弹窗 | 内联/toast | 多处直接 `showModal`（R2-04、R2-19、R2-34） |
| 菜单（更多/附件） | 关闭 | 无 | — | 打开并聚焦首项 | — | 无方向键、Tab 离开不收起（R2-17） |

整体判断：**“按钮被禁用”覆盖较好，“函数入口幂等”覆盖不足**。大量异步函数依赖“按钮 disabled 所以不会被再点”，但 Enter/快捷键/其他入口可以绕过，或在 `await` 前后缺少状态检查。

---

## 4. 弹窗完整生命周期检查表（25 个静态 dialog）

| dialog | 打开入口 / 判重 | 关闭路径 | 焦点 | 表单/状态重置 | 资源与异步收尾 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `settings-dialog` | `openSettings`，直接 `showModal`（未判重，模态挡住鼠标） | X（data-close + 控制器 listener）、保存成功、Esc | 打开聚焦 `#set-locale`；原生恢复 | 每次重填设置、清搜索、读高级偏好 | `loadMcpClients` 无序号，关闭后仍可能写 hint | 基本好；R2-09、R2-15 |
| `harness-dialog` | `openHarness` → `showSheet`（判重） | X（控制器 + 委托）、Esc | 原生恢复 | `renderHarnessDetail` 重填 | 模型/能力有 seq；`close` 事件只清 `detailId`，seq 由 id 比对兜住 | 好 |
| `add-dialog` | `openAdd` → `showSheet` | X、取消、添加成功、Esc | 聚焦 `#add-name` | 每次清空字段与 note | close 清 note | Enter 重复提交（R2-07） |
| `workspace-dialog` | `openWorkspaceDialog` → `showSheet` | X、保存成功、Esc | 聚焦 `#ws-cwd` | `fillWorkspaceForm` 重填 | 无在途请求；`close` 不清理（无资源） | Enter 行为（R2-07） |
| `project-dialog` | `openProjectDialog` → `showSheet` | X、取消、保存、Esc | 保存后焦点由原生恢复 | 重开重填；**归档会重开并重置** | `renderProjectShares`/选目录无 seq；关闭不清理 | R2-09、R2-14 |
| `scope-picker` | `openScopePicker`，直接 `showModal`（嵌在 settings 上） | X、取消、应用 | 原生；搜索框不自动聚焦 | 每次从输入框重建选择 | 无请求 | 可接受 |
| `save-template-dialog` | 按钮直接 `showModal`（先重置 returnValue） | 新增 X、取消（type=button）、回车提交、Esc | 聚焦并全选名称 | 每次重填建议名 | `close` 按 `returnValue==='ok'` 触发保存 | 好 |
| `materials-dialog` | `openMaterials` → `showSheet` | X、完成、Esc | 原生 | 每次渲染行、清预览 | `close` 调 `clearPreview` | 竞态/泄漏（R2-08） |
| `artifact-dialog` | `openPreview` → `showSheet` | X、完成、Esc | 原生 | 每次清空并“正在读取…” | 无 close 清理；`loadPage` 无 seq | R2-09 |
| `artifacts-dialog` | `open` → `showSheet`，先快照后索引 | X、完成、Esc | 原生 | 每次先用快照占位 | 索引请求无 seq；关闭后仍可能渲染 | R2-09 |
| `shared-workspace-dialog` | `open` → `showSheet` | X、完成、Esc | 原生 | 每次清列表 + “正在读取…” | `load` 无 seq；关闭后在途响应仍 render | R2-09 |
| `board-dialog` | `openBoard`，直接 `showModal` | X、完成、Esc→close 事件 | 原生 | 每次刷新 | close 事件停轮询清 `boardOpen`；`openBoard` await 后不复查（R2-22） | 见 R2-22 |
| `quality-dialog` | `openQuality`，直接 `showModal` | X、完成、Esc | 原生默认焦点（关闭按钮） | 每次重建正文 | 无异步 | 可接受 |
| `resume-dialog` | `openResume`（先 GET plan）→ `showSheet` | X、取消、续跑成功、Esc | 原生 | 每次填 summary | 无 close 清理；确认按钮禁用 | 事件在飞时可叠加弹窗（R2-34 类） |
| `branch-dialog` | `openBranch` → `showSheet` | X、取消、创建成功、Esc | 聚焦并选末尾 | 每次重填 prompt/mode | 无 | 好 |
| `export-dialog` | `exportController.open` → `showSheet` | X、取消、Esc | 原生 | 每次重建 include、清 note | 无 close 清理 | 好；R2-29 |
| `stats-dialog` | `openStats`，直接 `showModal` | X、完成、Esc | 原生 | 每次回统计页 | 切换/加载无 seq；页签语义缺口（R2-18） | R2-09、R2-18 |
| `wf-preview-dialog` | `openPreview`（先 POST）→ 直接 `showModal` | X、取消、运行、Esc | 原生 | 每次重建 | 双击→第二次 `showModal` 抛错（R2-04） | R2-04 |
| `wf-example-dialog` | `openExamples`，直接 `showModal` | X、Esc | 原生 | 每次重建示例 | 无 | 好 |
| `trg-wizard` | `wizard.open`，重置字段后直接 `showModal` | X、跳过、finish 成功、Esc | 原生默认焦点（未显式聚焦首字段） | 每次重置 | `finish` 保存失败保留表单 | 基本好；R2-06（save 竞态） |
| `trg-test-dialog` | `renderTestResult`，直接 `showModal` | X、关闭、Esc | 原生 | 每次重建 body | 无 | 可接受（按钮已禁用） |
| `onboard` | `openOnboarding`，重置后直接 `showModal` | X、跳过、完成、Esc | 聚焦 `#onboard-cwd` | 每次回到第 1 步并重置 | 完成请求成功/失败都留在或关闭；无 close 清理 | 好在有 disabled；关闭中完成仍会 toast（低风险） |
| `help-dialog` | `openHelp`，直接 `showModal`；F1 切换 | X、Esc、F1/? | 原生恢复 | — | 无 | F1 可叠在其他弹窗上（R2-19） |
| `confirm-dialog` | `askConfirm`（pending 只留一个） | 确认/取消/Esc；不放 X（有意） | 原生，恢复 | 每次重写文案 | 上一个 pending 解析 false | 语义正确；与 R2-03 联动时注意（见 R2-03） |
| `unsaved-dialog` | `askUnsaved`（同上） | 保存/放弃/取消/Esc；不放 X（有意） | 原生，恢复 | 每次重写文案 | 上一个 pending 解析 cancel | 好 |

动态弹窗：`askParams`（工作流运行参数，`workflows/runtime.js:57-132`）每次新建 `<dialog>` 挂 body，`close` 后 `remove()` 并 resolve；Esc 视为取消，生命周期干净。

全局守卫（e2e 第 9 条）仍成立：除 `confirm-dialog` / `unsaved-dialog` 外，25 个静态 dialog 都有 `[data-close]`。

---

## 5. 页面状态保持检查表

| 状态项 | 归属层 | 存储/恢复 | 结论 |
| --- | --- | --- | --- |
| 当前视图 | 页面级 | `icolink.view`，`boot` 后 `setView` | 好；视图内滚动位置靠隐藏而非销毁，保留 |
| 侧栏折叠 | 会话级偏好 | `icolink.sidebar`；窄屏强制收起不写偏好 | 好（`narrow.change` 只清 show 按钮） |
| 会话配置折叠 | 会话级偏好 | `icolink.session.setup` | 好 |
| 项目筛选 | 会话级偏好 | `icolink.project`；项目失效时回退 `''` | 好；但切换项目不处理舞台/附件（R2-11） |
| 运行目录 | 会话级偏好 + 项目派生 | `icolink.cwd`（保存目录 / 向导完成 / 切换项目）；启动时须在 `workspaceRoots` 内 | 好（服务端最终校验） |
| 语言 / 主题 | 偏好 + 服务端设置 | `icolink.locale` / `icolink.theme`；`theme.js` 首帧；语言变化整页 reload | 好；reload 未走未保存守卫（R2-15） |
| 首次使用完成 | 会话级偏好 | `icolink.onboarded=done`（完成或不再显示） | 好 |
| 设置搜索词/高级开关 | 临时 UI / 偏好 | 搜索词每次清空；高级开关 `icolink.settings.advanced` | 好 |
| 运行视图页签 `runView` | 临时 UI | 仅内存；`resetStage` 归 `chat` | 可接受（不跨刷新/换会话保留） |
| 当前工作流模板 / 网格 | 会话级偏好 | `icolink.workflow`、`GRID_KEY`（`fields.js`） | 好；选模板无 seq（R2-10） |
| 工作流运行状态 | 临时 UI | 仅编辑器 `state.run`；离开视图保留但轮询停（R2-05）；刷新丢失（预期） | R2-05 |
| 工作流未保存草稿 | 临时 UI | 视图内守卫；刷新/语言 reload 丢失 | R2-15；R2-13 |
| 触发器选中与草稿 | 临时 UI（视图实例内） | 离开视图保留；重开时 `refresh` + `decideRefresh` 保留草稿 | 好；R2-06、R2-16 |
| 当前播放运行 `state.run` | 临时 UI | 刷新后由 `restoreActiveRun` 接回活动运行（仅非终态）；否则空舞台 | 好；但不覆盖这 5 类入口（R2-01） |
| 附件列表 / 全访问勾选 | 临时 UI | 仅内存；发送成功清空；刷新丢失（设计如此） | 但切换项目不清（R2-11） |
| 弹窗内输入 | 临时 UI | 除 `settings/harness/add/workspace/save-template` 有 close 清理或打开重置外，多数打开时重填 | 项目归档重开丢输入（R2-14） |
| 后端业务状态 | 服务端 | runs / projects / triggers / workflows / settings | 前端不改语义 |

---

## 6. 资源生命周期检查表

| 资源 | 创建位置 | 释放位置 | 结论 |
| --- | --- | --- | --- |
| 历史轮询 3 s `historyTimer` | `run-view.js:798` | `stopHistoryWatch`（settle、live 清空、`beforeunload`）；`watchSeq` 作废在途 | 好；重绘副作用见 R2-16 |
| 降级轮询 1.8 s `pollTimer` | `run-stream.js:306` | `stopStream`、终态、请求失败；`state.run.id` 比对 | R2-25 |
| 黑板轮询 2 s `boardTimer` | `run-stream.js:454` | `closeBoard`、`stopBoardRefresh`、`settleRunUI`、close 事件 | R2-22（关闭竞态） |
| 触发器刷新 15 s `liveTimer` | `triggers.js:219` | `triggersView.stop()`（离开视图）、`beforeunload`；`setView` 在 next!=='triggers' 时停 | 好；R2-16 重绘焦点 |
| 工作流运行轮询 1.4 s `runTimer` | `runtime.js:156` | `stopPolling`（suspend / 换模板 / 终态 / 失败） | R2-05（停后不恢复） |
| 一次性 timeout：toast、复制文案恢复、下载 revoke、轮数非法清除、resize debounce | 各处 | 自身回调 | 好（`copyText` 对已卸载节点的恢复无副作用） |
| 下载 Blob URL | `app.js:462`、`artifacts.js:95`、`audit.js:307` | 前两者 1 s 后 revoke；审计立即 revoke | R2-23 |
| 材料 Blob URL | `materials.js:116` | `clearMaterialPreview`（打开/关闭/完成） | R2-08 |
| 画布 rAF | `channels.js:273`、`:356` | 不显式 cancel；resetStage 后回调只碰已卸载节点 | 轻微；无累积（一帧） |
| 指针手势监听 | `pointer-gesture.js` | `onEnd/onCancel` 自摘；`suspend`/`switchTemplate` 调 `cancelPointerGestures` | 好 |
| 静态监听（document/window keydown、click、blur、resize、matchMedia） | `shell.js` / `composer.js` / `ui.js` / `onboarding.js` 顶层 | 单页应用全程保留，绑定一次 | 好；注意若未来二次 `bindEvents` 会重复 |
| 动态 `<dialog>`（askParams） | `runtime.js:129` | `close` 后 `remove()` | 好 |
| 预加载桥监听 `icolink:maximized` | `preload.cjs:11` | 页面加载时新 Preload 实例；`onMaximizedChange` 返回取消函数但渲染器未用 | 单窗口无累积；可接受 |
| 恢复条 / 崩溃巡检 | `run-view.js:698` | 只读请求，无定时器 | 好 |
| 桌面前台定时器 | 主进程 | 应用生命周期 | 不在本范围 |

---

## 7. 无障碍问题清单（本轮新发现，按严重度排序）

| 项目 | 位置 | 结论 | 编号 |
| --- | --- | --- | --- |
| 周期重绘打断键盘焦点 | `session-list.js:393-434`（3 s 历史观察每次重画）、`triggers-view.js:34-37`（15 s 刷新清空列表）、`run-view.js:445-544`（每次快照全量重建任务、时间线） | 焦点在列表项/任务行内会掉回 body，读屏丢失位置；不是视觉问题 | R2-16 |
| 菜单键盘行为不完整 | `ui.js:522-551`（更多）、`composer.js:156-194` + `index.html:476-506`、`1850-1880` | `role="menu"` 但无方向键/Home/End；Tab 离开菜单不收起 | R2-17 |
| 统计/审计页签语义 | `index.html:2454-2490`、`audit.js:164-175` | 有 tablist/tab，缺 `aria-controls`、`tabindex` 管理、方向键；面板缺 `tabpanel`/`aria-labelledby` | R2-18 |
| F1/? 可叠加帮助对话框 | `onboarding.js:345-352`、`:327-331`、`:230-244` | 与 `bindGlobalKeys`（`shell.js:170` 早退）不一致；可在确认框/设置弹窗上再开一层 modal | R2-19 |
| 装饰 SVG 未隐藏；内联错误非 live region | `index.html` 52 个 `<svg>` 无 `aria-hidden`；`settings-note`、`project-hint`、`add-note`、`hd-note`、`ws-note`、`share-hint`、`update-note`、`material-note`、`wf-preview-note` 等无 `role="alert"`/`aria-live`/`aria-describedby` | 读屏可能多读图形；字段错误保存后不会被播报 | R2-21 |
| 部分弹窗打开焦点落点 | `openQuality`、`openPreview`（工作流）、`openExamples`、`renderTestResult` 未显式聚焦；`triggers-wizard.open` 未聚焦首字段 | 原生默认首焦点多为右上角关闭按钮，键盘用户要 Tab 一圈 | 观察（P3，随 R2-21 一起调整） |
| 深色焦点环对比余量 | `styles.css:296-299` 用 `var(--accent)`；深色 `--accent:#1a6fd0`（`:143`），对 `--surface:#212125` 3.23:1、`--surface-2:#26262b` 3.03:1、`--bg-window:#161619` 3.64:1 | 数值上 ≥3:1 但余量很小；未用自动对比工具验证全部背景组合 | R2-20（待验证） |
| 其余已在第一轮修复的项目 | 运行页签语义（A-02）、按钮可访问名/表单标签扫描（第 12 条 e2e）、向导 `aria-current`（A-03）、`aria-label`/`title` 一致（A-01） | 当前代码仍然成立（`e2e/ui.e2e.mjs:2111` 扫描通过） | 已覆盖 |

---

## 8. 响应式与视觉测试缺口

现状（`e2e/visual.mjs:449-457`）：`1440×900、1280×800、1024×768、900×700、760×700、560×700、390×844`；浅/深两套（深色画布只拍 100%），英文覆盖首页/设置/工作流/触发器/帮助/向导等；画布缩放 45–160%；检查横向溢出、越界、遮挡；未发现回归。

缺口（对应任务书 R-01/R-02/R-03）：

1. **缺尺寸**：320、360、720、1920 宽度没有截图；**无低高度窗口**（如 1440×600、1024×600）验证。当前无 `max-height` 媒体查询，只能依赖 `.sheet` 的 `max-height: min(760px, calc(100vh - 56px))` 与 `.stage` flex 收缩；是否在低高度下挤压/溢出未验证。
2. **缩放入口**：画布内部缩放有矩阵，但**浏览器/页面缩放 125%、150%、200%**（以及系统 DPI）没有测试；`visual.mjs` 的页面缩放只有画布 `state.zoom`。
3. **状态矩阵不足**：没有真正的 Loading / Error / Disabled / 空列表 / 大量列表截图；`light-status-gallery`、`kind-gallery` 是静态说明画廊，不是交互状态；`run-failed` 是唯一新增的真实状态页。
4. **内容压力**：没有超长项目名/路径/任务名/长段落、大量列表（如 50 条历史/触发器）、大量工作流节点（>30）夹具；`index.html` 压力只能靠代码里的 ellipsis/wrap 规则推断。
5. **弹窗窄屏**：项目/运行目录弹窗有 1440 浅/深截图，没有 390/320 下的弹窗截图（虽然 `.sheet` 有 `100vw - 32px` 与内部滚动）。
6. **主题维度**：`prefers-contrast: more`、`prefers-reduced-motion` 没有截图（后者有行为测试）；`color-scheme` 切换未验证首帧闪烁（`theme.js` 逻辑存在）。

→ 编号 **R2-36**（见 §12）。

---

## 9. 桌面端兼容性审计

已验证成立的点：

- 桥只有 5 个函数：`minimize` / `toggleMaximize` / `close` / `ready` / `pickDirectory` + `onMaximizedChange`（`preload.cjs:21-33`），没有暴露 `ipcRenderer`。
- `applyDesktopChrome` 仅在 `start()` 调用一次并有幂等守卫（`shell.js:151`、`:915-939`）；模块末尾旧调用已删。
- `registerIpc()` 只在 `boot()` 调一次（`desktop/main.js:240`）；`icolink:pick-directory`（`:209-219`）只弹 `['openDirectory','createDirectory']`，取消/无路径返回 `null`，不读写文件；主进程 `sandbox:true`、`contextIsolation:true`、`nodeIntegration:false`、拦截新窗口与非同 URL 导航（`:139-141`、`:179-186`）。
- 浏览器降级：没有 `window.icolinkDesktop` 时，`applyDesktopChrome` 整体跳过；`#ws-cwd-pick`、`#ws-roots-pick`、`#project-cwd-pick`、`#project-roots-pick`、`#onboard-pick-cwd` 初始 `hidden`，仅检测到 `pickDirectory` 才显示；三个控制器的调用都有 `try/catch` 捕获拒绝。
- 真机测试 `e2e/desktop.e2e.mjs`（1 条）覆盖最大化/还原/最小化、关闭、`pick-directory` 全链路（含取消）参数只允许目录；启动限制来自测试垫片，不改应用代码。

缺口与注意事项：

1. **`insidePath` 只是字符串前缀**（`app.js:237-247`）：统一了 `/`→`\`、去尾斜杠、小写，但**不解析 `.` / `..` / 相对路径**。它只用于提示与本地偏好筛选，不参与授权；但 `C:\root\..\other` 会显示“在授权目录内”（误导），实际保存/运行时由服务端按真实路径判断。建议把提示改为“看起来在授权目录内（以保存校验为准）”或做前端规范化后再比较；**不得**把字符串匹配升级成权限判断。
2. `pickDirectory` 调用无在途锁（`ui.js:481-521`、`projects.js:561-589`、`onboarding.js:386-399`）。原生对话框是模态的，正常双击难以触发；但同一时刻有多个选择按钮的视图（项目弹窗里运行目录 + 项目文件范围）在极快连点时是否会叠两个系统对话框，**待真机验证**。
3. **真机未覆盖**：系统原生目录选择窗口的外观、实际鼠标点选、取消按钮行为；只替换了 `dialog.showOpenDialog` 的返回值。窗口全屏/最大化的区分目前不适用（未提供全屏 UI，只有最大化/还原）。
4. `onMaximizedChange` 返回的取消函数未被渲染器保存；单页加载一次，无累积泄漏。若未来热加载/多实例需补。
5. 判定：当前“最小桥接”边界干净，没有越界改动主进程服务/调度；以上是前端提示准确性与测试覆盖的缺口。

→ 编号 **R2-37**（见 §12）。

---

## 10. 产品主流程复杂度分析（D-12）

以“普通用户完成一次典型任务”为路径，逐段记录（不改变业务行为）：

| 步骤 | 现状路径 | 点击/输入成本 | 观察 |
| --- | --- | --- | --- |
| 1. 启动 | `boot` → `/api/state` → 恢复活动运行 → 空状态 | 0 | 空状态为三行引导 + 模式行；首次卡片可跳过。`state.mode` 默认 `broadcast` |
| 2. 选 Harness | 侧栏列表；首次 `applyState` 在未选时自动勾选**所有**可用（非 missing、≤8） | 0（默认全选） | 与“默认广播”叠加：新用户直接发送会对全部本机可用 Harness 并行计费；是否要默认全选属产品判断（R2-33）。取消个别可点方框 |
| 3. 设运行目录 | 输入区目录 pill（显示 basename 或“选择目录”）；点击打开「运行目录与授权目录」 | 1 次点击 + 校验 | 首次无授权目录时 `canSend` 为 false，提示会要求先选；向导第 1 步可完成。概念已统一（第一轮） |
| 4. 写指令与附件 | 输入框、执行选项行、附件主按钮直连文件选择器、箭头开菜单、全局拖拽 | 输入 + 0/1 次选择 | 拖拽在非会话视图/弹窗也生效且不可见（R2-32）；切换项目不清旧附件（R2-11） |
| 5. 发送 | 按钮、输入框 Enter、全局 `Ctrl/Cmd+Enter` | 1 键/1 击 | 快捷键不尊重弹窗（R2-03）；全选广播（R2-33） |
| 6. 看运行 | 头部标题/副标题/进度；对话卡片；任务/时间线页签；概况；预算条 | 0 | 信息齐全，无百分比（有意）；`run-overview` 新建不清理（R2-02）；活动运行认领缺失导致控件错位（R2-01） |
| 7. 看产物/材料/质量/黑板 | 结果组 5 个按钮各开一弹窗；概况里“查看已有产物”快捷入口 | 1–2 次点击 | 第一轮结论保留：不新建“结果总览”聚合弹窗（会改数据语义）；四个面板职责独立 |
| 8. 继续运行（续跑/分支） | “更多”菜单里两项（仅存档且非运行中出现） | 2 次点击 | 低频收纳合理；但认领缺失（R2-01）；概念“续跑 vs 分支”在菜单内无说明（仅按钮） |
| 9. 存为模板 / 导出 | “更多”菜单 → 各一弹窗 | 2 次点击 | `save-template-dialog` 回车已修为保存；导出目录记忆小问题（R2-29） |
| 10. 工作流 | 顶部/侧栏“工作流” → 选模板 → 编辑/预演/运行 | 多次 | 运行后离开再回来状态不更新（R2-05）；保存/运行可双击重复（R2-04）；运行不进会话侧状态（R2-12） |
| 11. 触发器 | “触发器” → 新建向导/表单 → 保存 → 测试/立即触发 | 多次 | 保存与刷新竞态（R2-06）；错误文案不本地化（R2-28） |
| 12. 项目 | 下拉切换、编辑弹窗、共享浏览器、预检/创建/撤销 | 多次 | 切换项目残留旧状态（R2-11）；归档重开丢输入（R2-14）；共享列表/浏览器无 seq（R2-09） |

结论：

- **高频路径短**（默认选好执行者与目录，一次输入即可发送），这是产品当前最大的优点。
- **复杂度主要不在按钮数量，而在“状态谁负责”**：活动运行、运行来源（会话/工作流/触发器）、项目切换后的上下文，三者在多处各自维护且没有统一入口，导致 R2-01、R2-05、R2-06、R2-11、R2-12 这一组问题。
- D-10（入口分级）第一轮已完成主体；本轮不建议再改工具栏结构，先把可靠性问题处理掉。D-11（弹窗 vs 页面）维持现状：统计/审计/设置/详情内容多但都是“短暂、聚焦”的操作；未发现必须改为独立页面的新证据。
- 产品待确认项：默认全选全部 Harness + 广播（R2-33）；触发器/工作流启动的运行是否应与会话侧共用“单活跃运行”约束（影响 R2-01/R2-12 的修复方式）。

---

## 11. 前端代码维护性问题

1. **重复的下载实现 3 处**：`downloadStepOutput`（`app.js:453-478`）、`download`（`artifacts.js:75-108`）、`exportAudit`（`audit.js:292-326`）。释放时机、错误处理、按钮禁用各不相同（R2-23）。→ 可抽一个共享的 `saveBlob(blob, filename, { background })`。
2. **弹窗打开两套语义**：`showSheet`（判重）只在部分控制器使用；另有 10 处直接 `showModal()`：`onboarding.js:240`、`:329`、`run-actions.js:138`、`run-stream.js:472`、`run-view.js:306`、`settings.js:239`、`:639`、`workflows/runtime.js:130`（动态 dialog）、`:401`、`workflows/templates.js:212`、`trigger-test-view.js:61`、`triggers-wizard.js:188`。异步打开路径会叠弹窗或抛错（R2-04、R2-19）。→ 建议统一走一个带判重/带“已被挡住则忽略”的入口（动态 `askParams` 例外）。
3. **错误出口两套**：多数控制器用 `errText`/`errorText`（`localizeApiError` + EN 映射），而 `triggers-controller.js`、`workflows/runtime.js`、`workflows/templates.js` 直接用 `error.message`（R2-28）。
4. **模块级可变依赖**：`run-stream.js:13-32`、`run-view.js:16-40`、`materials.js:9-16`、`session-list.js:11-32` 都在模块顶层声明 `let ui/state` 与未使用的 `const deps = {}` + `Object.assign(deps, ctx)`。当前单实例可用，第二次 `createShell`/工厂调用会互相覆盖；`deps` 在这 4 个文件里从未被读取（`onboarding.js` 才真正使用）。→ 清理死代码，或在文件头注明“单例装配”约束并避免未来复用。
5. **`ui.js` 职责混合**：DOM 引用表 + 目录选择助手 + 更多菜单（551 行）。这是 `STATIC_FILES` 白名单下的现实妥协；建议在这些块上方保留“为什么在这里”的说明（目前有注释），并避免继续把业务逻辑塞进 `ui.js`。
6. **大文件**：`settings.js` 955、`shell.js` 940、`harnesses.js` 861、`run-view.js` 844、`index.html` 3611、`styles.css` 6549。ESLint 的 `max-lines`/`max-lines-per-function` 告警属于既有基线（90 warning）；新增代码不要继续把它顶高（先前几批通过抽 helper 保持不超过）。
7. **CSS**：`@media (max-width: 900px)` 6 块、`@media (max-width: 560px)` 6 块，另有 1120/760/720；`!important` 6 处（其中 4 处为 reduced-motion 的合理用法）。规则分散但未发现直接冲突；本轮不做无差别重写（任务书禁止），新增规则建议集中到文件尾部对应章节。
8. **i18n 存量死键**：至少确认 2 个由第一轮设置搜索改名留下的旧键仍留在 EN 表：`'找到 {n} 个设置分组'`、`'没有匹配的设置；换个关键词试试。'`（当前代码用 `'找到 {n} 组设置'`、`'没有匹配的设置'`）。其余约 90 个疑似无引用（含长句片段，逐条删除前需核对是否为动态拼接的前缀）。不影响运行，属清理项。
9. **`renderProjectShares` 的 catch 直接写 `ui.shareHint`**（`projects.js:153-155`）：即使弹窗已关闭或已换项目也会写；属“异步收尾没楼层归属”的典型（R2-09）。
10. **测试结构**：纯函数模块（`progress`、`run-views`、`trigger-draft`、`workflow-model`、`pointer-gesture`、`action-runner`、`error-i18n`、`i18n`、`ui-static`）有单测；14 个控制器、工作流/触发器的 DOM 交互只能靠 12 条 Playwright 冒烟。E2E 是主防线，因此 R2-35 的缺口比单测更值得先补。

---

## 12. 新发现问题清单（完整字段）

> 通用约定：**“复现”列写“代码路径确认”表示由当前代码的调用链/状态写入点可直接推出，尚未在浏览器里做交互复现**；按任务书要求，不把它写成“已验证”。每条问题的交互复现用例归入其“建议批次”。**“核心代码”列全部为“否”**：以下修复均可只改前端（`public/**`、`e2e/**`，不涉及 `desktop`；如涉及会单独注明）。

### P0

#### R2-01 活动运行只有「发送」与「启动恢复」会认领 `liveRunId`

- **严重度**：P0　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/app/controllers/run-actions.js:39-56`、`:70-93`（`followRun(data.run.id)` 在 48 / 85 行）；`public/app/controllers/run-stream.js:214`（只有 `send()` 写 `liveRunId`）、`:355-395`（`loadRun` 对非终态只 `followRun`，不写 `liveRunId`）；`public/app/session-list.js:462-475`（`isRunActive` / `canSend` 只看 `liveRunId`）；`public/app/shell.js:789`、`:817`（仅 `restoreActiveRun` 认领）；`public/workflows/runtime.js:405-438`；服务端参考 `src/routes/runs.js:270-303`（流首帧会发 `run` 快照，因此界面会显示“运行中”，但控件状态按“没在跑”计算）。
- **触发**：(a) 历史存档 → 更多 → 续跑/分支成功；(b) 在工作流视图运行模板，或从触发器“立即触发”；(c) 在侧栏历史里点击一条仍在运行（被其他窗口/视图启动）的会话。
- **影响**：`runViewController.applyRun` 每次刷新都会 `syncRunControls()` → `stopBtn.hidden = true`、发送按钮解锁（`canSend()` 为真）、`composerHint` 不提示“另一个会话还在运行”、3 秒历史观察不启动。用户在运行结束前再点发送：`beginRun → resetStage → stopStream` 会**中止正在跟随的流并清空舞台**，旧的运行仍在后台继续；字节级输出不再进界面，侧栏也不会自动更新。对“续跑/分支”而言用户刚点完就会看到“停止”不见、还能再次发送。
- **建议**：抽一个前端共享函数 `adoptLiveRun(runId)`（由 shell 注入给 run-actions / run-stream / workflow runtime / triggers fire 回调）：设置 `state.liveRunId`、`state.settled=false`、`startHistoryWatch()`、`renderHistory()`、`composerController.refresh()`。`send()`、`restoreActiveRun()`、`doResume`、`doBranch`、`loadRun`（非终态分支）、`runTemplate`/`rerunSelected`、触发器 `fire` 成功路径都走它。若产品确认“工作流/触发器运行不锁会话”，至少要对 (c) 类（从历史打开活动运行）认领 `liveRunId`，否则不许发送。不改变任何请求语义。

### P1

#### R2-02 「新建会话」不清除运行概况与预算条

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/app/controllers/run-stream.js:65-130`（`resetStage` 隐藏了 channels / runViews / runTasks / runTimeline / synthesis / 运行动作，但没有 `runOverview` 与 `budgetStrip`）；`public/app/controllers/run-view.js:334-443`（`renderRunOverview` 是唯一设置 `ui.runOverview.hidden` 的地方）、`:219-250`（`renderBudget` 是唯一设置 `budgetStrip.hidden` 的地方）；DOM 关系 `public/index.html:582`（`#run-overview` 与 `#empty-state` 是 `#stage` 的兄弟节点）、`:448`（`#budget-strip` 在头部 titles 内）。
- **触发**：看一条有任务图的已完成运行 → 点侧栏「新建会话」（`#new-btn`）。
- **影响**：空状态上方保留了上一次运行的概况卡片（完成/失败计数、主要问题、“查看任务 / 查看已有产物”按钮；按钮点下去任务列表已在 `resetStage` 清空，无处可跳）以及头部的旧预算 chips；用户以为这些数据属于新会话或当前状态。`runTitle` 已变回“新会话”，与保留的概况自相矛盾。
- **建议**：`resetStage` 里补 `if (ui.runOverview) ui.runOverview.hidden = true;` 与 `if (ui.budgetStrip) { ui.budgetStrip.hidden = true; ui.budgetStrip.replaceChildren(); }`。不改数据结构。测试：新建会话后断言两元素 `hidden`。

#### R2-03 弹窗打开时 `Ctrl/Cmd+Enter` 仍会触发发送（快捷键不尊重 modal）

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/app/shell.js:750-767`（全局 `keydown`，`meta && Enter` 调 `runStreamController.send()`，**没有** `dialog[open]` 检查；同文件 `:168-186` 的 `bindGlobalKeys` 有检查）；`public/app/controllers/run-stream.js:142-224`（`send()` 没有弹窗检查；`fullAccess` 时 `await askConfirm` 在 `state.busy = true` 之前）；`public/confirm.js:37-41`（第二个 `askConfirm` 会把前一个 pending 解析为 `false` 并复用同一个 dialog）。
- **触发**：输入框里有文字（未发送）→ 打开任意弹窗（设置 / 项目 / 确认 / 帮助…）→ 在弹窗内按 `Ctrl+Enter`（例如想提交搜索或表单）。若弹窗正好是全访问确认框，再按一次会二次触发 `send()`。
- **影响**：弹窗背后启动了一次真实运行（消耗额度、写入历史），用户没有预期；全访问确认框场景下，第一个 `send()` 以 `ok=false` 返回并把 `state.fullAccess` 清为 `false`，第二个 `send()` 在用户点「仍然运行」后组装请求体时读到 `fullAccess=false`，于是**用户确认了全访问但请求不带 `fullAccess`**（实际未全访问），状态自相矛盾。
- **建议**：在 `meta && Enter`、`meta+B`、`meta+K` 分支开头加 `if (document.querySelector('dialog[open]')) return;`（与 `bindGlobalKeys` 同一守卫）；或在 `send()` 开头把“有 modal 打开”视为不可发送。`askConfirm` 被重入时是否应直接拒绝新请求（而不是复用 dialog）可评估，但先修快捷键守卫即可消除本问题的用户路径。

#### R2-04 工作流「保存 / 运行 / 预演」缺少在途锁：重复模板/运行、预演二次 `showModal` 抛错

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/workflows/runtime.js:18-55`（`save` 无 in-flight 标志；`state.current.id ? PATCH : POST` 在 `await` 前求值）、`:405-438`（`runTemplate` 无锁；`saveNow` 后仍可并发）、`:362-403`（`openPreview` 无锁，`:401` 直接 `showModal()`）；`public/workflows/toolbar.js:88`、`:89-91`、`:94-96`、`:99`（保存/预演/预演运行/运行点击均未禁用按钮）。
- **触发**：网络往返未返回前连点两次「保存」（新建模板时）、连点两次「运行」、连点两次「预演」。
- **影响**：新建模板被 `POST /api/workflows` 两次（两份同名模板）；运行被启动两次（双份执行与成本）；预演发两次 `POST`，第二次响应回来时 dialog 已打开，`showModal()` 抛 `InvalidStateError`，被 toolbar 的 `.catch` 变成一条英文 DOMException 的红色 toast，用户以为预演坏了。
- **建议**：`save` 增加模块级 `saving` 标志（重入直接返回 `false`）、`runTemplate` 增加 `running` 标志（在保存、参数对话框、POST 全程持锁，finally 释放）、`openPreview` 增加 `previewing` 标志且 `if (dom.previewDialog.open) return`（或改用 `showSheet` 语义）；按钮 `disabled` 与 `aria-busy` 同步。不改请求形状。

#### R2-05 工作流运行轮询在离开视图或取消离开后停止且不恢复

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/workflows/editor-lifecycle.js:11-17`（`open()` 在 `state.ready && state.current` 时早退，不重启轮询）、`:50-55`（`suspend()` 调 `stopPolling`）、`:42-47`（`close()` **先** `suspend()` 再 `onClose()`）；`public/app/shell.js:238-288`（`setView` 的未保存守卫在 `switchView` 之后；取消离开不会重新开始轮询；进入 workflows 时调 `open()`）；`public/workflows/runtime.js:134-157`（`startPolling` 只由 `runTemplate`/`rerunSelected` 调用）。
- **触发**：(a) 在工作流视图运行模板 → 切到会话/触发器 → 切回工作流；(b) 在脏草稿上按 Esc 或点“返回会话”，在未保存弹窗里点“取消”；(c) (a) 后刷新/等待完成也不会有任何更新。
- **影响**：`state.run`、节点状态、页脚（`#wf-run-state`、重跑/定位按钮）停在离开那一刻；运行其实仍在继续并结束后，模板列表也不会刷新。取消离开场景中轮询已经停了但视图没走，同样冻结。
- **建议**：`suspend()` 只停计时器、保留 `state.runId`/`state.run`；`open()` 早退前若 `state.run && !TERMINAL.has(state.run.state)` 调 `ctx.run.startPolling(state.run.id)`；`close()` 不要在还未确认离开前就 `suspend()`（把 `suspend` 移到 `setView` 确认离开之后，`onClose` 只触发导航意图）。另外 `startPolling` 的 `tick` 可加“本轮结束前不发下一个”的简单互斥，避免 1.4 s 响应慢时并发。

#### R2-06 触发器保存与 15 秒刷新互斥，保存后表单可能被旧数据替换

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/triggers-controller.js:15-18`（`if (state.loading) return` 静默丢弃刷新）、`:133-166`（`save` 在 POST/PATCH 后 `state.current=data.trigger; state.dirty=false; ...; await refresh(ctx); if (data.trigger?.id) select(ctx, data.trigger.id, ...)`）；`:81-93`（`select` 在 `state.triggers` 找不到就返回 false）；`public/trigger-draft.js:17-33`（`decideRefresh` 对 `currentId` 不在列表且非脏时返回 `select(firstId)`）；`public/triggers.js:219-224`（每 15 秒 `controller.refresh({quiet:true})`）。
- **触发**：15 秒定时刷新的 `Promise.all` 在飞（通常 0–数百毫秒窗口）时点「保存」。
- **影响**：两件事叠加：① `save()` 内的 `await refresh()` 因 `state.loading` 直接返回 → `state.triggers` 仍是旧列表 → `select(newId)` 找不到，不做选中/填充，列表与徽标要等下一轮刷新；② 更糟的是在飞的旧刷新返回时，`state.current` 已是新触发器 id、`dirty=false`，`decideRefresh` 判定“存在吗？不在旧列表里；有 currentId 且非脏 → 选第一条”，于是 **`select(firstId)` 把表单替换成另一条触发器**（若还没有触发器则 `new-draft` 清空表单）。用户刚保存的内容从视野里消失，`state.current` 指向别的条目。
- **建议**：`refresh` 不要丢弃并发调用：保存时记住“有刷新在飞”，让其完成后重跑一次（或返回同一个 in-flight Promise 并在 save 时排队一次 `refresh()`）；`save` 成功后先把 `data.trigger` 合入 `state.triggers`（本地 upsert）再决定回填，不要依赖一次可能被跳过的刷新；`decideRefresh` 对“刚保存的 currentId”应视为可见（或 save 后在 refresh 完成前暂停 15 s 定时器）。此类改动只动前端状态。

#### R2-07 「添加 Harness / 运行目录」的 Enter 绕过 `disabled` 重复提交；授权目录文本框无法 Enter 换行

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/app/controllers/harnesses.js:47-76`（`addCustomHarness` 入口不检查 `ui.addSubmit.disabled`，只有按钮点击在 disabled 时被浏览器拦截）、`:782-788`（`addName/addCommand/addArgs` 的 `keydown Enter` 直接 `addCustomHarness(ctx)`）；`public/app/controllers/settings.js:826-855`（`saveWorkspace` 入口不检查 `ui.wsSave.disabled`）、`:947-953`（`wsCwd` 与 `wsRoots` 的 `keydown Enter`（无 Shift）一律 `preventDefault` 并 `saveWorkspace(ctx)`）。
- **触发**：(a) 添加自定义 Harness 弹窗里输入名称/命令后，网络返回前连按两次 Enter；(b) 运行目录弹窗在 `#ws-cwd` 连按两次 Enter；(c) 在「授权目录（每行一个）」这个 `<textarea id="ws-roots">` 里按 Enter 想换行。
- **影响**：(a) 两次 `POST /api/harnesses` → 创建两个自定义 Harness（第二个成功后 `closeAdd` 已关闭弹窗，`notify` 还可能提示两次）；(b) 两次 `PATCH /api/settings` 并发，先失败的响应可能把 note 写回已关闭/已重开的弹窗，导致状态错乱；(c) 用户按 Enter 本意是新增一行目录，结果整个弹窗被保存关闭（`Shift+Enter` 才能换行，但界面没有任何提示），多目录配置几乎难以用 Enter 逐行录入——且同一次 Enter 还可能造成 (b) 的重复保存。
- **建议**：每个 mutation 在函数首行加 `if (busy) return; busy = true; try { ... } finally { busy = false }`（或至少检查对应按钮 `disabled`）；`wsRoots` 的 Enter 处理器改为只对 `wsCwd` 生效（textarea 保留默认换行；若确实想支持 Ctrl+Enter 保存可显式处理并提示）。同步修文本输入法的 `event.isComposing` 守卫（harness 现有 Enter 处理也没有，属于同类）。

#### R2-08 材料预览：并发点击 / 关闭后响应竞态与 Blob URL 泄漏

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 2
- **位置**：`public/app/controllers/materials.js:105-144`（`openMaterialText` 开始时 `clearMaterialPreview()`，随后 `await apiBlob(...)`，`URL.createObjectURL(blob)` 后写 `ui.materialImage.src` / `dataset.url` / `hidden=false`；无序号、无“对话框是否仍打开”检查）；`:89-102`（`clearMaterialPreview` 只看 `dataset.url`）；`public/app/shell.js:581`（dialog `close` 事件清预览）。
- **触发**：(a) 在材料列表快速依次点 A、B 两份带图材料，A 的 `raw` 响应晚于 B 返回；(b) 点开一份图片材料后在 `raw` 返回前按 Esc / 点 X 关闭对话框；(c) 图片材料 `status === 'extracted'` 时先图后文两段请求，期间切到另一份。
- **影响**：(a) 后返回的旧响应把图片/正文/note 覆写成 A，界面与选中的行不一致；A 的图片 URL 覆盖 B 的 `dataset.url` 后，B 的 URL 再也不会被 `clearMaterialPreview` 看到 → 每次并发泄漏一个 Blob URL；(b) 关闭后仍执行 `URL.createObjectURL` 并给隐藏 `<img>` 赋值，URL 不被释放直到下次打开再关闭；(c) 同上并可能把旧材料的文本写进新材料的 note。属于 F-10/F-12/F-14 的叠加。
- **建议**：模块内 `let previewSeq = 0`；`openMaterialText` 与 `clearMaterialPreview` 均 `const seq = ++previewSeq`，每个 `await` 后 `if (seq !== previewSeq) return`；创建新 URL 前先 revoke 当前 `dataset.url`；仅在 dialog 仍 `open` 时写 DOM（`ui.materialsDialog.open`）。

#### R2-09 六个面板的异步加载没有序号/取消：旧响应覆盖新内容

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1（审计/统计、产物、工作空间）与 Batch 2（项目共享、MCP）
- **位置**：
  - `public/app/controllers/audit.js:125-135`（`loadStats`）、`:245-290`（`loadAudit`；`reset` 与“加载更多”共用，无序号）、`:348-350`（`auditMore` 未在加载中禁用）；
  - `public/app/controllers/artifacts.js:269-300`（`open` 先快照后索引，无 runId/序号检查；关闭后仍 `renderRows`）、`:48-67` + `:313-324`（`loadPage` 翻页按钮不禁用，无序号）；
  - `public/app/controllers/workspace.js:39-50`（`load` 捕获 `run` 后不核对 `state.run.id`）、`:192-219`（`freeze`/`archive` 无禁用）；
  - `public/app/controllers/projects.js:137-156`（`renderProjectShares` 无 projectId/序号检查，catch 写 `shareHint`）、`:180-200`（`loadShareDir` 导航无序号）；
  - `public/app/controllers/settings.js:435-445`（`loadMcpClients` 无序号，重开设置或刚保存后都可能被旧列表覆盖）。
- **触发**：在统计弹窗里快速改「时间范围」；审计里连点「加载更多」或快速改筛选；打开产物/运行工作空间/项目共享后立刻关闭并切到另一条运行再打开；在共享目录浏览器里连点两个目录；在设置里保存 MCP 客户端后立刻重开/再次保存。
- **影响**：界面显示上一筛选/上一运行的数据（例如 A 项目的共享列表出现在 B 项目弹窗里，让人误判授权归属）；审计“加载更多”对同一游标发两次 → 列表出现重复行/游标错位；产物 A 的索引覆盖 B；`shareHint` 把旧错误写在已关闭或新项目上。
- **建议**：统一 `reqSeq` 模式（参照 `harnesses.js` 的 `modelSeq`/`capsSeq`）：`const seq = ++ctx.seq` → await → `if (seq !== ctx.seq) return`；“加载更多”加 `loading` 布尔与按钮禁用；对跨项目的 `renderProjectShares` 同时比对 `state.projectDraft`。这是本轮最“低风险、高收益”的一组修复。

#### R2-10 工作流模板快速切换竞态

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1
- **位置**：`public/workflows/templates.js:65-105`（`selectTemplate`：`await request('/api/workflows/:id')` 之后无条件覆盖 `state.current`/`nodes`/`run` 等）、`:169-173`（`switchTemplate`）、`:113-115`（列表点击带 catch 但无序号）；`public/workflows/editor-lifecycle.js:34`（首次打开也走 `selectTemplate`）。
- **触发**：在模板列表里连续点击两个模板（或首次 `open()` 正在取默认模板时点另一个）。
- **影响**：先点请求晚回 → 画布、检查器、版本号变成先点的模板，与列表高亮（`render()` 按 `state.current.id` 重画后也会跟着错）一致地错，用户以为自己点错了；期间还可能把正在运行模板的轮询用旧选择 `stopPolling()` 掉（与 R2-05 叠加）。
- **建议**：`state.templateSeq` 递增，`selectTemplate` 在 `await` 后失配即返回；`switchTemplate` 的 `confirmDiscard` 之后再取序号也可（保证“最后确认的那个”赢）。不改 API。

#### R2-11 切换项目后残留旧附件与旧舞台运行

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否（只改前端状态；服务端行为仅作影响依据）　**建议批次**：Batch 4（或随 Batch 1 的小改动）
- **位置**：`public/app/controllers/projects.js:50-73`（`applyProjectSelection` 只改 `state.projectId/cwd/selected/mode` 并刷新，不碰 `state.attachments` 与舞台）；`public/app/controllers/composer.js:108-149`、`:46-99`（附件放在 `state.attachments`，chip 只在会话视图输入区显示）；`public/app/shell.js:882-887`（只有 resize 会刷新环境摘要）；影响依据 `src/materials.js:288-291`（材料不在本次 cwd 内时作为“未纳入”记录，而不是报错）。
- **触发**：在项目 A 下上传附件（chip 可见）→ 用侧栏项目下拉切到项目 B → 输入新指令发送；或切到项目 B 后看舞台（还显示着 A 的某条运行）→ 继续发送/查看任务。
- **影响**：(a) 旧附件 chip 仍在输入区，但发送到 B 时服务端全部“未纳入”（运行后材料面板里显示 `outside`），用户不会在发送前得到任何提示；(b) 侧栏历史已经筛选为 B 项目、输入区 cwd 已切到 B，但舞台标题/任务/概况仍是 A 的运行（且不在当前历史列表中），容易在错误的上下文里写指令，或误以为该运行属于 B。
- **建议**：`applyProjectSelection` 切换时：清空 `state.attachments` 并 `renderAttachments()`（或保留但显著标记“属于旧项目目录，将被忽略”）；舞台若 `state.run && state.run.projectId !== state.projectId`，给出提示条并收起/标记，或在切换项目时按既有“打开历史时跟随项目”的相反方向处理（清空舞台或保持并显示所属项目）。建议与产品确认（保持查看 vs 清空），但无论哪种都不应静默混用。

#### R2-12 工作流/触发器创建的运行不会刷新会话侧状态

- **严重度**：P1　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1/4
- **位置**：`public/workflows/runtime.js:405-438`（只更新编辑器自己的 `state.run`/`state.runId`/`state.status`）、`public/workflows/runtime.js:134-157`（轮询只写编辑器状态）；`public/triggers-controller.js:181-201`（`fire` 只 `refresh(ctx)`/通知）；`public/app/shell.js:284`（`setView('sessions')` 只 `composerController.refresh()`，不取 `/api/state`）；`public/app/session-list.js:154-170`（`refreshState` 存在但无人从视图切换路径调用；且它不更新 `state.projects`/`modes`）。
- **触发**：在工作流视图点「运行」或触发器里「立即触发」→ 切回会话视图；或停留在会话视图期间由触发器调度（文件/定时/webhook）产生运行后看侧栏。
- **影响**：侧栏「最近」没有新运行，直到下一次由会话操作触发的 `refreshHistory()`（例如发送/取消/加载已完成运行）或整页刷新才出现；没有正在运行的整体指示（顶部标题仍是旧会话），用户不知道后台在跑；若随后在会话里发送，两个运行并存且彼此不可见（服务端允许并发；是否应当锁见 R2-01 的产品确认）。触发器后台新产生的运行同理。
- **建议**：最小修复：`setView('sessions')` 时异步 `refreshHistory()`（并 `noteBackgroundError`），以及在 `runTemplate`/触发 `fire` 成功后由一个注入回调通知 shell 刷新历史（不一定要认领 `liveRunId`，除非产品要求单活跃）。若采用 R2-01 的 `adoptLiveRun`，这两处一并接入。

### P2

#### R2-13 未保存守卫的失败路径：`discard` 失败未处理且先把 `dirty` 置 false；离开时保存期间可再次触发守卫

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 2/4
- **位置**：`public/app/shell.js:238-255`（`await guard.discard?.()` 没有 try/catch；`switchingView = true` 在守卫之后）；`public/workflows.js:225-229`（`discard` 先 `state.dirty = false` 再 `await selectTemplate(...)`）；`public/workflows/templates.js:65-70`（`selectTemplate` 的 `await request` 无 try/catch）。
- **触发**：工作流有未保存改动 → 切换视图 → 选「放弃修改」，而此时 `/api/workflows/:id` 请求失败（服务短暂不可用/404）；或选「保存并离开」期间再点一次导航（`switchingView` 还没置 true）。
- **影响**：第一种情况 `state.dirty` 已被清为 false，但视图没有离开、画布内容未重置 → 之后再离开/切换模板时不再提示“未保存”，改动会在下一次被无意丢弃；同时产生一个未处理的 Promise rejection（导航点击的返回值没有被 catch），界面没有错误提示。第二种情况可能连续弹出两次未保存守卫并重复保存。
- **建议**：`discard` 先 `await selectTemplate` 成功后再清 `dirty`（或失败时恢复原值），`setView` 在 `try` 里包住守卫动作并 toast 错误；把 `switchingView` 的置位提前到未保存询问开始之前（在 finally 里复位），只影响导航重复触发。

#### R2-14 项目弹窗「归档 / 取消归档」会重开对话框并丢弃未保存输入

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 2
- **位置**：`public/app/controllers/projects.js:536-558`（`toggleProjectArchive` 成功后 `openProjectDialog(ctx, project.id)`），`:462-499`（`openProjectDialog` 从服务端对象重写全部输入并清空 hint）。
- **触发**：在「编辑项目」弹窗里改了名称/目录/默认执行者但未点保存 → 点「归档项目」。
- **影响**：归档请求成功的同时，这些未保存输入被静默替换回服务端值（没有确认也没有“未保存”提示），用户以为改名已生效或输入丢失。归档本身成功，撤销可恢复，但输入需重打。
- **建议**：归档成功后不要重开整个弹窗；只更新标题/按钮文案、提示区与 `project.archivedAt` 的本地状态（或在重开前调用未保存守卫）。另 `toggleProjectArchive` 无在途禁用（见 R2-31）。

#### R2-15 更改语言触发整页 reload，绕过未保存守卫

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 4
- **位置**：`public/app/controllers/settings.js:727-733`（`locale` 变化 → `prefs.set(...)` → `window.location.reload(); return;`）；`public/app.js:769-772`（`beforeunload` 只停流，不询问）；工作流/触发器的未保存状态只在各自视图的 `setView` / `switchTemplate` / `confirmDiscard` 里被询问（`shell.js:241-255`、`triggers.js:182-189`）。
- **触发**：在「工作流」或「触发器」视图有未保存改动（不必离开视图）→ 点侧栏品牌行的设置按钮 → 改语言 → 保存。
- **影响**：整页刷新，工作流画布/触发器表单的草稿直接丢失，且 `settingsDialog` 不会提示；刷新后 `icolink.workflow` 恢复的是上一次保存/选中的模板。其他已保存状态不受影响。
- **建议**：在 `saveSettings` 检测到 locale 变化且 `dirtyGuard()?.isDirty?.()`（或工作流/触发器脏）时，先走已有的 `askUnsaved`（三选一：保存并继续/放弃/取消）；取消则不提交设置或不 reload。不要改变 locale 存储/重载机制本身。

#### R2-16 周期 / 全量重绘导致键盘焦点丢失

- **严重度**：P2　**复现**：代码路径确认（焦点行为可用浏览器手工验证）　**核心代码**：否　**建议批次**：Batch 6
- **位置**：`public/app/controllers/run-view.js:798-827`（`startHistoryWatch` 每 3 s → `renderHistory()`）、`public/app/session-list.js:393-434`（每次 `replaceChildren` 重建全部历史按钮）；`public/triggers.js:219-224` → `triggers-controller.js:15-66`（每 15 s refresh → `view.renderList()`，同时 `select(...keepDirty)` 里的 `fillForm` 又调用一次 `renderList`）、`public/triggers-view.js:34-37`（`dom.list.textContent = ''` 再重建）；`public/app/controllers/run-view.js:445-544`（每次 `applyRun` 全量重建任务按钮与时间线 `li`；流式运行期间 `applyRun` 会跟随每个运行事件到达）。
- **触发**：会话运行中，用 Tab 把焦点移到侧栏某条历史记录上等待 3 秒；在触发器视图把焦点放在左侧列表的某条触发器上等待 15 秒；在运行中的「任务」页签里聚焦某一行等待下一次快照。
- **影响**：焦点掉到 `document.body`，屏幕阅读器/键盘用户失去当前位置；正在进行的回车/空格操作落空；对普通鼠标用户表现为列表闪烁（内容相同也重建）。同时每 3 秒重建整个历史列表是无谓的 DOM 成本。
- **建议**：渲染前比较数据指纹（JSON/关键字段拼接）相同就跳过；或做增量更新（按 id 复用 `<button>`，只改文本与 class）。触发器 `refresh → select → fillForm → renderList` 的重复渲染可先去重。若保持全量重建，至少保留 `document.activeElement` 对应的 `data-id` 并在渲染后恢复焦点。属于纯前端渲染策略。

#### R2-17 运行「更多」与附件菜单的键盘行为不完整

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 6
- **位置**：`public/app/ui.js:522-551`（`bindRunMoreMenu`：只处理 `click`/外部点击/Esc/`blur`，打开后聚焦第一个按钮；无 ArrowUp/Down/Home/End，Tab 离开不关闭）；`public/app/controllers/composer.js:156-194`（附件菜单同样：Esc、点外部、blur；无方向键/focusout 收起）；`public/index.html:476-506`、`:1850-1880`（`role="menu"` + `menuitem`）。
- **触发**：键盘打开菜单后按 ↓ 或 ↑；或从按钮 Tab 到菜单项再 Tab 出菜单。
- **影响**：`role="menu"` 的预期键盘模型（方向键在菜单项间移动、Tab 离开时收起）没有实现；焦点离开后菜单仍悬浮在界面上，直到下一次点击/失焦。不影响鼠标使用。
- **建议**：在 `setOpen` 的键盘处理里补 ArrowUp/ArrowDown/Home/End（循环聚焦可见 `menuitem`），并监听菜单容器 `focusout`：当下一个焦点不在 `more`/`attachPicker` 内时收起。保持现有鼠标行为。

#### R2-18 统计 / 审计页签缺少完整 tab 语义与键盘操作

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 6
- **位置**：`public/index.html:2454-2490`（`role="tablist"` 下两个 `role="tab"`，无 `aria-controls`、无 `tabindex` 管理；`#stats-panel` / `#audit-panel` 无 `role="tabpanel"` / `aria-labelledby`）；`public/app/controllers/audit.js:164-175`（`setTab` 只切 `is-active`/`aria-selected` 与 hidden，没有左右键/Home/End）。
- **触发**：键盘/读屏用户打开统计弹窗并尝试在「统计 / 审计」间切换。
- **影响**：读屏报得出 tab，但 `aria-controls` 缺失且面板无角色，面板与页签关系不明确；键盘只能 Tab 到另一个 tab 再按 Enter（非标准）；与第一轮修好的运行视图页签（A-02）不一致。
- **建议**：照搬运行页签的做法：给 tab 加 `id`/`aria-controls`/`tabindex`，面板加 `role="tabpanel"`+`aria-labelledby`，在 tablist 上监听方向键/Home/End（切换并带焦点）。纯静态+小段 JS。

#### R2-19 F1 / ? 可在其他弹窗之上再开帮助对话框

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 2
- **位置**：`public/app/controllers/onboarding.js:345-352`（模块顶层 `document.addEventListener('keydown')`，仅判断 `event.defaultPrevented` 与 `?` 的非输入目标；不检查已打开的 dialog），`:327-337`（`openHelp`/`closeHelp` 直接 `showModal`/`close`）；对照 `public/app/shell.js:168-170`（`bindGlobalKeys` 在 `dialog[open]` 时整体让位）。
- **触发**：打开确认框（危险操作）、设置、项目等任意弹窗后按 F1（或焦点在按钮上按 `?`）。
- **影响**：第二个 modal 叠在第一个之上（Chromium 允许嵌套顶层级）；确认框被帮助盖住，`Esc` 只关最上层，焦点在两层弹窗间切换，用户可能以为确认框消失了。不改变任何业务操作，但焦点/层级行为不一致。
- **建议**：F1/`?` 处理器里若 `document.querySelector('dialog[open]')` 且不是 `help-dialog` 本身，则不再开新弹窗（或改为只在没有 modal 时响应）。与 `bindGlobalKeys` 的规则统一。

#### R2-20 深色主题焦点环对比余量很小（待验证）

- **严重度**：P2（待验证）　**复现**：数值估算，未用自动对比度工具核实全部背景　**核心代码**：否　**建议批次**：Batch 6
- **位置**：`public/styles.css:296-299`（全局 `:focus-visible { outline: 2px solid var(--accent) }` 以及 `.icon-btn` / `.btn` / … 的重复规则）、`:143`（深色 `--accent: #1a6fd0`）。
- **触发**：深色主题用键盘聚焦 `--surface` / `--surface-2` 背景上的控件。
- **影响**：`#1a6fd0` 对 `#212125` 约 3.23:1、对 `#26262b` 约 3.03:1、对 `#161619` 约 3.64:1（按 WCAG 相对亮度公式估算）。满足非文本 3:1 的临界值但余量极小；不同显示器/低亮度下可能难以辨认。**未确认为缺陷**，列为待验证项。
- **建议**：人工/工具复核全部组合；若需要更稳，可为深色焦点定义单独变量（例如更亮的蓝色，与 `--accent-text` 协调），不改基础配色与主题机制。

#### R2-21 无障碍细节：静态装饰 SVG 未隐藏；内联错误区不是 live region

- **严重度**：P2　**复现**：代码路径确认（静态计数）　**核心代码**：否　**建议批次**：Batch 6
- **位置**：
  - `public/index.html` 中 72 个 `<svg>` 有 52 个没有 `aria-hidden="true"`（动态 `icon()` 生成的全部有：`app.js:181-189`）；它们多数在带文字或 `aria-label` 的按钮内，但 `<svg>` 本身是否进入读屏树取决于浏览器/读屏映射；
  - 内联错误/提示区无 `aria-live`/`role="alert"`/`aria-describedby`：`#settings-note`（`index.html:3218`）、`#project-hint`（`:2331`）、`#add-note`（`:3485`）、`#hd-note`（`:3404`）、`#ws-note`（`:3555`）、`#share-hint`（`:2329`）、`#update-note`（`:3202`）、`#material-note`（`:2082`）、`#wf-preview-note`（`:2117`）等；输入框也没有 `aria-invalid`（除第一轮加的轮数输入）。
- **触发**：读屏用户保存表单失败、或浏览带图标的按钮列表。
- **影响**：保存失败的文字写在按钮旁边但不会主动播报（焦点仍在按钮上）；部分读屏可能在按钮名称后读出无名的 “graphic”。属可访问性打磨，不影响键鼠基本操作。
- **建议**：给静态装饰 SVG 补 `aria-hidden="true"`（可在构建/静态测试里校验：所有 `<svg>` 无 `role="img"` 且无可访问名时必须 `aria-hidden`）；错误提示区按语义加 `role="alert"` 或 `aria-live="assertive"`，并在出错时给对应控件 `aria-invalid="true"` + `aria-describedby`（优先覆盖 `settings-note`、`add-note`、`hd-note`、`ws-note`、`project-hint`）。不要为了通过扫描塞无意义 ARIA。

#### R2-22 关闭黑板后轮询仍可能被启动

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 2
- **位置**：`public/app/controllers/run-stream.js:469-480`（`openBoard`：`await refreshBoard()` 后无条件 `scheduleBoardRefresh()`，不检查 `state.boardOpen`/dialog 是否还开着）、`:454-462`（`scheduleBoardRefresh` 只检查 `state.run.id === state.liveRunId` 即设 2 s 定时器）、`:482-487`（`closeBoard` 停表）、`public/app/shell.js:615-618`（`close` 事件设 `state.boardOpen=false` 并停表）。
- **触发**：运行中打开黑板后立刻按 Esc/点 X（在首次 `GET /api/runs/:id/board` 返回之前）。
- **影响**：`close` 事件先执行时定时器还没建立；随后 `openBoard` 的 `await` 完成，`scheduleBoardRefresh()` 看到“正在看的是 live 运行”就启动了每 2 秒的轮询，对话框已经关闭——后台持续请求直到运行结束（`settleRunUI` 会 `stopBoardRefresh`）或下次打开/关闭。属于定时器竞态泄漏（本轮 `settleRunUI` 兜底，故不是永久泄漏）。
- **建议**：`openBoard` 在 `await refreshBoard()` 之后加 `if (!state.boardOpen || !ui.boardDialog.open) return;`；`closeBoard` 同时递增一个 `boardSeq`，`openBoard` 开头记录并在 await 后比对。与 R2-09 同类的“异步收尾”模式。

#### R2-23 审计导出：按钮无在途禁用，且 `URL.revokeObjectURL` 立即调用

- **严重度**：P2　**复现**：代码路径确认（下载是否受影响待真机/浏览器验证）　**核心代码**：否　**建议批次**：Batch 3
- **位置**：`public/app/controllers/audit.js:292-326`（`:316` 在 `link.click()` 后立即 `URL.revokeObjectURL(url)`；无按钮禁用；失败只 toast“导出失败：HTTP xxx”或网络固定文案）；对照 `public/app.js:472` 与 `public/app/controllers/artifacts.js:102`（都是 1000 ms 后再 revoke）。
- **触发**：连点两次「导出 jsonl」；或文件较大时在部分浏览器/下载管理器接管下载较慢的情况下。
- **影响**：连点触发两次下载请求/两个文件；立即 revoke 与其余两处不一致，存在下载被中止的潜在风险（Chromium 通常已开始下载，但未验证 Electron/大文件）。同一次导出多次点击没有禁用/加载反馈。
- **建议**：导出按钮加 in-flight 禁用 + 完成/失败恢复；与另两处统一为延时 release（抽公共 helper 更好，见 R2-34）；错误文案走 `errText`。

#### R2-24 API 层无超时；`api()` 对成功但非 JSON 的响应无兜底

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1/3
- **位置**：`public/app.js:353-401`（`fetch` 没有 `signal`/超时；`:399-400` `if (response.status === 204) return null; return response.json();` 未 catch JSON 解析异常）；`:418-450`（`apiBlob` 同样无超时）；`public/app/controllers/composer.js:27-44`（`apiUpload` 也无超时）。
- **触发**：本地服务无响应/挂起（进程卡住但未退出）时任何调用；或某接口返回 200 的非 JSON 内容（代理/异常页）。
- **影响**：请求永不 settle → 依赖 `finally` 恢复的按钮永久禁用（如“保存设置”“发送中…”），用户只能杀进程/刷新；非 JSON 响应抛 `SyntaxError: Unexpected token...`，`errText` 找不到 EN 映射，直接以英文技术信息 toast 出来。
- **建议**：`api`/`apiBlob`/`apiUpload` 接收可选 timeout（比如 30–60 s，长任务不在此层做），超时以 `AbortController` 取消并抛 `code:'timeout'` 的可本地化错误（`error-i18n.js` 已有分类可加一条）；`response.json()` 包 try/catch，失败抛带人类文案的 `Error`。不要给 `POST /api/run` 之类本身可能耗时的接口随意加短超时；可只给普通 CRUD 用默认值（按调用传入即可）。

#### R2-25 实时流中断改为轮询后，轮询失败一次即永久停止

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 1/3
- **位置**：`public/app/controllers/run-stream.js:296-299`（流异常 → `pollRun(runId)`）、`:303-335`（`pollRun` 任一 `api()` 异常即 `clearInterval` + toast，不再重试；成功但 `state.run?.id !== runId` 时也是停表返回）。
- **触发**：实时流建立失败/断开后进入降级轮询；轮询期间本地服务短暂不可用或某次返回 500。
- **影响**：一次瞬时失败就让界面停止更新：仍显示“运行中”，停止按钮/发送锁依赖 `liveRunId`；`history watch` 仍在 3 s 后更新列表并在终态清 `liveRunId`，但舞台上的输出、任务、时间线不再刷新，也没有“重试”按钮。用户只能刷新页面。
- **建议**：轮询失败计数 + 指数退避（例如失败后继续每 3 s 重试，最多 N 次/直到终态），并显示一条可重试的内联提示；仅在 `state.run` 已切换或 `liveRunId` 不再匹配时停止。不要改服务端。

#### R2-26 `apiUpload` 绕过统一 `api` 层：不处理 401、不更新连接状态

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 3
- **位置**：`public/app/controllers/composer.js:27-44`（独立 `fetch('/api/upload')`，只做 `response.json().catch` 与 `localizeApiError`；没有 401 → `showBoot`，没有 `setConn(false/true)`，没有 GET 那种离线重试）。
- **触发**：令牌失效（服务重启换 token）时选附件上传；或本地服务已退出时上传。
- **影响**：令牌失效时其他请求会弹出“令牌已失效”启动页，上传却只在输入区弹一条 toast；离线时 `#conn-bar` 不会出现（`setConn` 只在 `api`/`apiBlob` 里调用）；`data.files` 不是数组时 `push(...(data.files || []))` 会抛 TypeError（异常被 catch 成 toast，不算崩溃，但信息不友好）。
- **建议**：让 `apiUpload` 复用 `api()` 的 401/`setConn`/错误本地化逻辑（可让 `api` 支持 `FormData` 时跳过 `Content-Type` 与 `JSON.stringify`，或抽出 `handleResponse`）；对 `data.files` 做 `Array.isArray` 防御。

#### R2-27 并发附件上传互相清除「正在上传…」占位

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 3
- **位置**：`public/app/controllers/composer.js:108-149`（为本次上传向 `#attach-list` append 一个 `busy` chip；`finally { busy.remove(); renderAttachments(ctx); }`）、`:46-99`（`renderAttachments` 用 `ui.attachList.replaceChildren(...state.attachments.map(...))` 整表重建）。
- **触发**：一次选多个文件后马上再拖入一批（或两次选择器操作），两个上传请求并发。
- **影响**：先完成的一批 `renderAttachments()` 重建整张列表，把另一批尚未完成的上传占位 chip 从 DOM 中移除，第二批的用户反馈消失（数据仍会随 push 到达，但用户只知道“没反应”）；若上传失败，错误 toast 仍会出现，但无对应的行。另同一路径重复上传会追加重复 chip（无去重）。
- **建议**：占位 chip 纳入一个与 `state.attachments` 分开的 `pendingUploads` 集合统一渲染（`renderAttachments` 同时画附件与 pending），或 `renderAttachments` 只替换附件 chip 区域、保留独立 pending 容器；同一 path 已存在时去重或替换。

#### R2-28 触发器 / 工作流错误直接显示 `error.message`（英文界面混入中文）

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 3
- **位置**：`public/triggers-controller.js:161`、`:197`、`:211`、`:226`、`:255`；`public/workflows/runtime.js:52`、`:152`、`:234`、`:368`、`:398`、`:436`、`:465`；`public/workflows/templates.js:115`（catch → `ctx.notify(error.message)`）、`:202`（`exampleNote.textContent = error.message`）。对照其它控制器统一用 `errorText`/`errText`（`localizeApiError`）。
- **触发**：英文界面下任意触发器/工作流请求失败。
- **影响**：服务端错误正文统一是中文，`localizeApiError` 能按稳定 code 给英文，但上述位置跳过了它，英文界面出现整句中文；同一类错误在设置/项目/Harness 里是英文，体验不一致（任务书 M-04 / F-16）。
- **建议**：统一经 `ctx.errorText(error)`（或各自已有的 `errText`）；`triggers-controller` 的 `ctx` 需要注入 `errorText`（shell 已有 `errText`）；`templates.js` 的 exampleNote 同样。无需改服务端。

#### R2-29 导出目录清空后重开又回填旧值

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 3
- **位置**：`public/app/controllers/export.js:47-59`（`open` 用 `state.exportDir || ''` 填输入框）、`:83`（只有 `ui.exportDir.value.trim()` 非空时才 `state.exportDir = ...`）。
- **触发**：先导出到某目录（记住）→ 再打开导出，手动清空目录输入框（意图用默认目录）→ 导出成功 → 重新打开导出弹窗。
- **影响**：清空时的导出确实走默认目录，但 `state.exportDir` 仍保留旧值，下次打开又显示旧目录；用户如果只看弹窗会以为上次是用旧目录导出的。小的状态不一致。
- **建议**：成功时无条件 `state.exportDir = ui.exportDir.value.trim()`（空串即清空记忆）；或不持久化空值但重开时不要回填（两者选一，保持一致）。

#### R2-30 每次键入都重建环境摘要、空状态与控件状态

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 7
- **位置**：`public/app/shell.js:629-632`（`#prompt` 的 `input` → `autosizePrompt()` + `composerController.refresh()`）；`public/app/controllers/composer.js:376-427`（`refreshComposer` 每次都调用 `renderEnvSummary`）、`:250-327`（重建 10 行 `env-pair` + 全部 warnings `<li>` + `envBrief`）、`renderEmpty()`（`:425`；内部还会 `onboardingController.card()`）。
- **触发**：在指令框输入/删除任意字符。
- **影响**：每个按键都重建 ~15–20 个 DOM 节点并重算环境摘要（含 `project.allowedRoots`、`settings` 读取与 `selectedHarnesses()` 过滤）；在长指令输入或低端机器上有可感知的输入延迟/布局抖动；也增加后续维护成本（环境摘要实际只在设置/项目/Harness/全访问/模式变化时才变）。
- **建议**：把 `refreshComposer` 拆成“轻量态”（发送按钮、计数、提示）与“重环境态”（环境摘要）；`input` 事件只调用轻量态，环境摘要在 `change`/相关动作后更新。纯前端重构，不改行为。

#### R2-31 次要异步操作没有在途保护（可重复点击发重复请求）

- **严重度**：P2　**复现**：代码路径确认（多数需在确认框后快速连点或双击）　**核心代码**：否　**建议批次**：Batch 3
- **位置与行为**：
  - `settings.js:506-524` `deleteMcpClient`：确认后 DELETE 在途，列表按钮仍可点 → 再次确认 → 重复 DELETE（第二次 404，错误写进 `mcpClientHint`）；
  - `projects.js:431-460` `revokeShare`：同上，DELETE `/api/shares/:id` 无禁用；
  - `projects.js:536-558` `toggleProjectArchive`：无禁用，双击发两次 `/archive`（且每次都会重开弹窗，见 R2-14）；
  - `workspace.js:192-207` `freeze`：无禁用（`wsFreeze` 只在 live 时禁用），双击发两次 freeze，第二次提示“这份快照之前已经冻结”；
  - `workspace.js:209-219` `archive`：动态生成的归档按钮无禁用，双击发两次相同 POST；
  - `workspace.js:39-50` `load`（`wsRefresh`）：无禁用/无 loading（只在 `open` 时显示“正在读取…”）；
  - `triggers-controller.js:203-213` `cancelLast`：无禁用。
- **触发**：在确认对话框点确认后立刻再次点击原按钮（列表/弹窗重新渲染前）；或在没有确认框的操作上双击。
- **影响**：重复请求、后返回的错误覆盖成功状态、重复 toast/提示。服务端多为幂等或会返回 404，但用户体验是“成功后又报错”，且状态提示可能错。
- **建议**：这些函数加在途布尔（和按钮 `disabled` + `aria-busy`），或统一由一个 `withBusy` 包装；与 R2-04/R2-07 的“函数入口 guard”同一模式。

#### R2-32 全局拖拽在任何视图/弹窗都会上传，非会话视图没有任何可见反馈

- **严重度**：P2　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 4
- **位置**：`public/app/controllers/composer.js:206-234`（`window` 级 `dragenter/dragover/dragleave/drop`，无条件调用 `uploadFiles(ctx, event.dataTransfer?.files)`）；`:108-149`（upload 只在 `#attach-list` 显示 pending，成功后只更新 `state.attachments`）；`public/app/shell.js:262`（`#stage` 在非会话视图 `hidden`）。
- **触发**：在「工作流」或「触发器」视图（或任何打开的弹窗上，如设置/项目）把一个文件拖进窗口。
- **影响**：文件被上传到当前 `state.cwd` 的 `.icolink/uploads`，`state.attachments` 增加一项——但用户当前看不到输入区，界面无任何变化（成功无 toast，只有失败 toast；`is-dropping` 高亮只作用于隐藏的 composer）；切回会话才发现多了一个附件，或者完全不知道有这个上传。若当时 cwd 属于别的项目，还会落入 R2-11 的“未纳入”问题。
- **建议**：`drop` 处理里检查当前视图是 `sessions`、没有 `dialog[open]`、且 `ui.stage` 可见；不满足则忽略（注意 Electron 里仍需 `preventDefault` 阻止默认导航，但不上传）。纯前端事件条件。

#### R2-33（产品确认项）首次默认勾选全部可用 Harness + 默认广播

- **严重度**：P2（产品确认，不是代码错误）　**复现**：代码路径确认　**核心代码**：否　**建议批次**：Batch 5（待产品结论）
- **位置**：`public/app/session-list.js:129-139`（`state.selected` 为空时把 `detected && enabled !== false && authStatus !== 'missing'` 的最多 8 个全部加入选择）、`public/app.js:105`（`mode: 'broadcast'`）、`public/app/controllers/run-stream.js:198`（`synthesize: state.synthesize && harnessIds.length > 1`）。
- **触发**：首次打开（`selected` 为空），直接写指令按 Enter。
- **影响**：默认向本机所有可用 Harness 并行发送，并在多选时启用汇总；对按调用计费的用户，一次无意识的 Enter 可能产生 N 份费用。对“多 Harness 协作台”来说这是刻意设计（广播），但新用户未必预期；空状态的三步引导写的是“在左侧勾选参与协作的 Harness”，而实际上已经全选好了。
- **建议**：保留能力但请产品确认默认策略：首次只勾一个（或按创建顺序第一个）、或全选但把“将向 N 个 Harness 并行发送”显示在发送按钮附近/首次发送提示；不改后端默认值与模式列表。

#### R2-34 维护性：重复下载逻辑、两套弹窗入口、未使用依赖、`ui.js` 职责混合、i18n 死键、大文件

- **严重度**：P2　**复现**：代码检查　**核心代码**：否　**建议批次**：Batch 7
- **位置**：见 §11 的第 1、2、4、5、6、8 条（`app.js:453-478` / `artifacts.js:75-108` / `audit.js:292-326`；10 处 `showModal` 列表；`run-stream.js:13-32` 等 4 个文件的未用 `deps`；`ui.js:1-551`；`i18n.js` 的两个确认死键 `'找到 {n} 个设置分组'`、`'没有匹配的设置；换个关键词试试。'`）。
- **影响**：同一行为三份实现/两种语义 → 修复（如 R2-23、R2-04）时容易漏掉副本；新读者难以判断该用 `showSheet` 还是 `showModal`；死键让翻译表持续膨胀。
- **建议**：在对应功能批次内顺手收敛（先抽下载 helper，再统一弹窗入口；`deps` 死代码可单独一笔删除；死键清理前逐条 grep 动态拼接）。不做全仓格式化、不改风格。

### 缺口（不是已确认缺陷）

#### R2-35 交互可靠性测试缺口

- **严重度**：缺口（P1 级验收要求）　**复现**：—　**核心代码**：否　**建议批次**：Batch 1 起每批随修随补
- **现状**：`e2e/ui.e2e.mjs` 的 12 条用例覆盖了首次启动/向导、工作流画布与预演、触发器测试、MCP、任务/时间线翻页、输出流、桌面桥、弹窗约定、输入区、信息架构、无障碍扫描；全文件 **没有** 任何 `page.route` / `setOffline` / 失败注入 / 延迟（grep 为 0）。单测只覆盖纯函数模块（见 §11.10）。
- **缺口**：
  1. 连续点击：保存设置/保存运行目录/添加 Harness/工作流保存·运行·预演/续跑·分支/审计导出；
  2. 快速切换：项目切换、工作流模板切换、统计时间范围、审计筛选/加载更多、共享目录浏览；
  3. 请求失败/超时：用 `page.route` 指定某接口 abort 或延迟/返回 500，断言按钮恢复、错误可见、表单保留；
  4. 返回顺序颠倒：让旧请求延迟于新请求返回，断言界面采用最后一次操作的结果（R2-09/R2-10/R2-01 的直接验收）；
  5. 弹窗反复开关：重点面板（材料/产物/黑板/项目/统计）连续开关并在关闭瞬间让在途请求返回（R2-08/R2-22/§4）；
  6. 刷新恢复与项目切换：运行中刷新恢复、活动运行认领（R2-01）、切换项目后的附件与舞台（R2-11）；
  7. 键盘：菜单方向键/Tab（R2-17）、统计页签方向键（R2-18）、F1 在 modal 上的行为（R2-19）。
- **建议**：Batch 1 新增一组“可靠性”用例（可用一个可配置的 fake core 或 `page.route` 包一层延迟/失败），不必引入新依赖。

#### R2-36 响应式 / 缩放 / 状态矩阵测试缺口

- **严重度**：缺口（P1 级验收要求）　**复现**：—　**核心代码**：否　**建议批次**：Batch 6
- **现状与缺口**：见 §8（缺 320/360/720/1920、低高度窗口、页面缩放 125/150/200%、Loading/Error/Disabled/空状态截图、超长文本与大量列表/节点夹具、窄屏下的弹窗截图）。`e2e/visual.mjs:449-457` 的 `SIZES` 与 `:476-621` 的流程是唯一视觉矩阵。
- **建议**：Batch 6 扩 `visual.mjs` 的 `SIZES` 与状态夹具；为长文本/多列表加一个单独的“压力”夹具（不改服务端契约，只放大 fake core 数据）。若成本高，至少覆盖 320/360/1920 三个宽度与 600 高度，以及 200% 页面缩放。

#### R2-37 桌面端兼容性缺口与待验证项

- **严重度**：缺口（P2）　**复现**：部分代码路径确认，部分待真机　**核心代码**：否（不修改 `desktop/**` 也能修提示；若动 preload 需最小化）　**建议批次**：Batch 4
- **内容**：
  1. `insidePath` 字符串前缀对 `..`/相对路径会给出误导性的“在授权目录内”（`app.js:237-247`、`ui.js:450-478`；仅提示，不参与授权）；
  2. `pickDirectory` 无在途锁，理论上并发的两个调用（项目弹窗的两个选择按钮）可能叠两个系统对话框（`ui.js:481-521`、`projects.js:561-589`、`onboarding.js:386-399`）——**待真机验证**；
  3. 系统原生对话框的实际窗口/取消/键盘操作未自动化（`e2e/desktop.e2e.mjs` 用主进程 `dialog.showOpenDialog` 返回值桩覆盖了 IPC 契约与参数）；
  4. `onMaximizedChange` 返回的取消函数没有渲染侧使用者（单页无累积，记录备查）。
- **建议**：Batch 4 只改前端提示文案/规范化提示（不把 `insidePath` 当权限）；真机补一次手测（目录对话框取消、连续两个选择按钮、最大化/还原、语言切换后 reload 与桥重绑定）。不改主进程除既有 `pick-directory` 之外的任何逻辑。

### P3 / 记录项

- **R2-38 i18n 清理与边界（P3）**：`i18n.js` 至少两个确认死键（见 §11.8）；另有约 90 个候选未被当前静态字符串命中（其中含被长句包含的片段，不能直接删）。服务端带路径/数字插值的错误句在英文模式下仍显示中文（`app.js:63-65` 注释已说明是已知边界），本轮不改服务端，仅记录。
- 深色焦点环对比余量（已列 R2-20，待验证）。

---

## 13. 建议执行批次与实际验收

| 批次 | 内容 | 对应编号 | 验收 |
| --- | --- | --- | --- |
| Batch 1 交互可靠性 | 活动运行认领、新建会话清理、快捷键守卫、工作流在途锁与轮询恢复、触发器 save/refresh、Enter 重复提交、材料序号、面板序号、模板切换序号、运行刷新同步 | R2-01 ~ R2-12（R2-11 可并入 Batch 4）、R2-24（超时）、R2-25 | 每条新增 E2E/单测；连续点击、失败、乱序、反复开关；`npm test` + `test:e2e` + `visual:check` + lint 不新增告警 |
| Batch 2 弹窗与资源（已于 2026-12-16 执行，见 §15） | 材料预览清理、黑板轮询复查、F1 叠加、归档重开、未保存丢弃失败路径、弹窗焦点落点（可选） | R2-08、R2-22、R2-19、R2-14、R2-13 | 弹窗生命周期表复核；关闭瞬间在途请求用例 |
| Batch 3 错误与反馈 | 审计导出、错误本地化统一、导出目录记忆、次要操作在途保护、上传绕过、并发上传提示 | R2-23、R2-28、R2-29、R2-31、R2-26、R2-27、R2-24/25 的 UI 反馈 | 失败注入用例；同类操作反馈方式一致；静默失败为 0 |
| Batch 4 页面状态与桌面 | 项目切换状态、语言 reload 守卫、拖拽范围、桌面提示规范化与手测 | R2-11、R2-15、R2-32、R2-37、R2-12 剩余 | 项目切换/刷新/视图切换测试；Electron 真机 1 条用例复核（不改桥） |
| Batch 5 信息架构（轻量） | 仅产品确认项与主流程小优化，不重排已完成的结构 | R2-33 及产品决定（单活跃运行语义） | 前后截图；功能可达性检查 |
| Batch 6 无障碍与响应式 | 焦点保留/增量渲染、菜单键盘、统计页签、SVG/live region、对比度复核、视觉矩阵扩展 | R2-16、R2-17、R2-18、R2-21、R2-20、R2-36 | 键盘测试 + 自动扫描 + 截图矩阵 + 人工抽查 |
| Batch 7 维护性与回归 | 下载 helper、弹窗入口统一、死 deps、死 i18n 键、`ui.js` 注释约束 | R2-34、R2-38 | 全量回归（`npm test` / `test:e2e` / `visual:check` / `lint`（warning 不超基线 90）/ `deps:check` / `format:check` / `desktop.e2e`）；修改范围审计 |

**本轮 Batch 0 的范围自证**：

- 本次仅新增本文档，未修改任何 `public/**`、`desktop/**`、`e2e/**`、`src/**`、`bin/**`、`scripts/**`、`package.json`、`CHANGELOG.md`。
- 工作树中另外 25 个已修改 + 4 个未跟踪文件均来自上一轮前端重构（见 `frontend-delivery-2026-12-15.md`），与本轮 Batch 0 无关；本轮没有新增依赖、没有升版本、没有提交或推送。
- 文中标注“代码路径确认”的条目是静态审计结论，不是“已运行验证”；正式修复时每条都应在对应批次补上交互测试后再改为“已验证”。

---

### 附：审计时使用的关键核对点（供复核）

- `liveRunId` 的全部写入点（grep）：`public/app/controllers/run-stream.js:214`、`public/app/controllers/run-view.js:653`、`:818`、`public/app/shell.js:789`、`:817` —— 除 `send` 与恢复外没有其他认领入口。
- `followRun(` 的全部调用：`run-actions.js:48`、`:85`、`run-stream.js:217`、`:393`、`shell.js:378`（经注入）、`:812`。
- `resetStage` 的清理列表（`run-stream.js:65-130`）与 `runOverview`/`budgetStrip` 的唯一隐藏点（`run-view.js:339` / `:226`）。
- 直接 `showModal()` 的 10 处（§11.2 列表）。
- `SIZES` 与静态 dialog 数量（25）的当前值。
- 未修改应用核心：`git diff --name-only` 不包含 `src/**`、`bin/**`、`scripts/**`、`package.json`、`CHANGELOG.md`、`.github/**`。


---

## 14. Batch 1 执行记录（2026-12-16）

范围：R2-01、R2-02、R2-03、R2-04、R2-05、R2-06、R2-07、R2-08、R2-09、R2-10、R2-12 及对应 E2E。R2-11 按 §0.3 约定留给 Batch 4；R2-24 未列入 §0.3 的 Batch 1 清单，留给 Batch 3。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 14.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| R2-01 | 已完成 | `session-list.js` 新增并导出 `adoptLiveRun(runId, run?)`：写入 `liveRunId`、清 `settled`、`startHistoryWatch()`、`renderHistory()`、刷新输入区，并用可选的 run 快照先 `rememberRun`；`shell.js` 把它注入 `send()`、`restoreActiveRun()`（成功与失败路径）、`loadRun()` 的非终态分支、`run-actions.js` 的续跑/分支、`workflows/runtime.js` 的 `runTemplate`/`rerunSelected`、`triggers-controller.js` 的 `fire()`（成功且未跳过）。`adoptLiveRun` 只改前端状态，不改变任何请求。 |
| R2-02 | 已完成 | `run-stream.js#resetStage` 补隐藏 `#run-overview`，并隐藏且清空 `#budget-strip`。 |
| R2-03 | 已完成 | `shell.js` 的全局快捷键监听（Ctrl/Cmd+Enter、B、K）在入口加 `dialog[open]` 守卫，与 `bindGlobalKeys` 同规则。 |
| R2-04 | 已完成 | `workflows/editor-state.js` 增加 `saving`/`runPending`/`previewPending`；`workflows/runtime.js#save`、`runTemplate`、`openPreview` 各自持锁并在 `finally` 释放；`syncBusy` 同步按钮 `disabled` 与 `aria-busy`；`openPreview` 在对话框已打开时直接返回，不再二次 `showModal`；`runPending` 覆盖保存、参数对话框与 POST 全程。 |
| R2-05 | 已完成 | `runtime.js#startPolling` 加单飞（`busy`）与轮询代号 `state.pollSeq`，过期响应丢弃；`stopPolling` 递增代号；新增 `resumePolling`（仅当运行非终态且无计时器时重启）；`editor-lifecycle.js#open()` 早退前调用 `resumePolling`；`close()` 不再提前 `suspend()`（确认离开后由 `shell.js#setView` 调 `suspend`），取消离开后轮询保持原样。`workflows.js` 把 `resumePolling` 传给 lifecycle。 |
| R2-06 | 已完成 | `triggers-controller.js` 把 `refresh` 拆成排队外壳 + `loadTriggers`：并发刷新不丢弃，排队补跑；新增 `refreshGen` 代次，保存/删除推进代次，旧代次在飞响应整份丢弃；`save` 成功后先把 `data.trigger` 本地 upsert 再 `select`，随后 `await refresh` 等新数据落地。`triggers.js` 状态初值抽出 `createInitialState()`（含 `refreshPromise/refreshAgain/refreshQueuedQuiet/refreshGen`）。 |
| R2-07 | 已完成 | `harnesses.js#addCustomHarness` 入口检查 `ui.addSubmit.disabled`；新增表单的 Enter 处理器加 `isComposing/keyCode 229` 守卫。`settings.js#saveWorkspace` 入口检查 `ui.wsSave.disabled`；Enter 只绑到单行 `#ws-cwd`（含输入法守卫），`#ws-roots` 恢复 textarea 默认换行。 |
| R2-08 | 已完成 | `materials.js` 增加模块级 `previewSeq`；`clearMaterialPreview` 递增序号并 revoke 旧 Blob URL；`openMaterialText` 在两个 `await` 后检查 `seq === previewSeq && dialog.open`，失败/晚到不再写 DOM；行点击的 catch 在对话框已关时不再弹错误 toast。 |
| R2-09 | 已完成 | `audit.js`：`statsSeq`、`auditSeq`、`auditLoading`（加载更多在途忽略并禁用按钮/改文案），抽出 `auditScanNotes`/`auditHealthNote` 保持复杂度；`artifacts.js`：`artifactsSeq`（校验 runId/对话框 open）、预览对象引用 + `pageSeq`（校验预览对象/对话框 open，请求期间禁用翻页按钮）；`workspace.js`：`workspaceSeq`（校验 runId/对话框 open）、`freezePending`、归档按钮在途禁用并在响应后校验 runId；`projects.js`：`shareSeq`（校验 projectDraft/弹窗 open）、`browseSeq`（收起选择器作废，校验 projectDraft/选择器可见）；`settings.js`：`mcpSeq`（校验弹窗 open）。 |
| R2-10 | 已完成 | `workflows/templates.js`：`selectTemplate` 先取 `state.templateSeq` 序号，`await` 后失配直接返回；`newDraft` 也递增序号作废在途切换。 |
| R2-12 | 已完成 | `adoptLiveRun` 内立即调用 `runViewController.refreshHistory()`（refreshHistory 自带吞错）；`shell.js#setView` 进入 sessions 时补一次 `refreshHistory()`；工作流/触发器启动运行时通过 `onRunStarted` 回调把 run 快照交给 `adoptLiveRun` 先合入侧栏历史。 |

### 14.2 新增 E2E（`e2e/ui.e2e.mjs` 第 13–18 条）

13. 活动运行认领、新建会话清残留、快捷键尊重弹窗（R2-01/02/03）
14. 工作流保存/预演防连点、模板切换旧响应不覆盖画布（R2-04/10）
15. 离开工作流停轮询、回来接着看并收敛到完成（R2-05）
16. 触发器保存遇到在途刷新不被旧列表替换（R2-06）
17. Enter 不绕过禁用态、授权目录可正常换行（R2-07）
18. 材料预览与统计筛选序号丢弃晚到旧响应（R2-08/09，含关闭取消预览）

### 14.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 18/18 通过 |
| `npm run visual:check` | 通过 |
| `npm run lint` | 0 error / 90 warning（= 基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 14.4 未做与注意

- R2-11（切换项目残留附件与舞台）未在 Batch 1 处理，按计划留 Batch 4。
- R2-09 中 R2-23（审计导出立即 revoke / 无禁用）仍按计划在 Batch 3；R2-22（关闭黑板后轮询）按计划在 Batch 2。
- `Explore` 的文件级说明：本批没有新增文件；`e2e/ui.e2e.mjs` 在基线上原本已有 3 条 ESLint 告警（两个长测试函数 + 文件长度），本批保持为同 3 条，未新增。


---

## 15. Batch 2 执行记录（2026-12-16）

范围：R2-13、R2-14、R2-19、R2-22（R2-08 已在 Batch 1 完成，本批复核关闭瞬间在途请求用例）；另做了一处可选焦点落点。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 15.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| R2-13 | 已完成 | `shell.js#setView`：`switchingView = true` 提到未保存询问之前；守卫的保存/放弃与后续切换共用一个 `try/catch/finally`，`discard` 抛错时 catch 用 `toast(errText(error), 'error')` 提示并留在原视图，`finally` 复位。`workflows.js` 的离开守卫 `discard` 改为先 `await selectTemplate(...)`（或 `newDraft()`）成功后再清 `state.dirty`，失败时保留改动并向上抛出。 |
| R2-14 | 已完成 | `projects.js#toggleProjectArchive`：加在途禁用与 `aria-busy`（finally 恢复，`openProjectDialog` 打开时也重置禁用态）；成功后不再调用 `openProjectDialog` 重填表单，只更新 `#project-sub`、`#project-archive` 文案、`#project-export` 显隐与清空 `#project-hint`，未保存输入原样保留；仍刷新项目下拉与历史。 |
| R2-19 | 已完成 | `onboarding.js` 的 F1/? 处理器：先处理自身帮助框的开关；若已有其他 `dialog[open]` 则只 `preventDefault`、不再叠开帮助，与 `bindGlobalKeys` 同规则。 |
| R2-22 | 已完成 | `run-stream.js` 新增模块级 `boardSeq`；`openBoard` 记录 seq、对话框已开时不重复 `showModal`，首次 `await refreshBoard()` 返回后校验 `seq === boardSeq && state.boardOpen && ui.boardDialog.open` 才 `scheduleBoardRefresh()`（错误分支同样只在仍打开时写提示）；`closeBoard` 递增 `boardSeq`。Esc 原生关闭由 `boardOpen`/dialog.open 校验兜住，再次打开会递增 seq 作废旧请求。 |
| R2-08 | 复核通过 | Batch 1 已加 `previewSeq`/关闭作废与 URL 释放；本批新增的材料预览用例覆盖“打开后立即关闭，晚到响应不写 DOM”。 |
| 可选焦点 | 已完成 | `settings.js#openScopePicker` 在 `showModal()` 后聚焦 `#scope-picker-search`，长列表不必先 Tab 过关闭按钮。 |

附带调整：`#run-subtitle` 的 `aria-live="polite"`/`aria-atomic="true"` 从 `shell.js` 移到 `index.html` 静态属性，抵消 `setView` 结构调整增加的行数，使 `shell.js` 保持不超过 ESLint 的 800 行基线（告警数不变）。

### 15.2 新增与调整的 E2E（`e2e/ui.e2e.mjs`）

19. 工作流放弃修改失败时保留草稿并提示（R2-13：500 注入后仍在工作流视图、仍显示未保存、再点离开仍弹确认）
20. 项目归档保留未保存输入、F1 不叠在弹窗上（R2-14 / R2-19：归档在途禁用与连点一次、归档/取消归档均不改表单输入；设置框打开时 F1 不开帮助，无弹窗时 F1 正常开关）
21. 关闭黑板后不再启动轮询（R2-22：首次 board 读取延迟 300ms，期间 Esc 关闭，2.6s 内只有 1 次请求；保持打开时轮询照常、关闭后停止）

测试稳定性修正（不削弱断言）：第 11 条在点击折叠后等待 `localStorage['icolink.session.setup'] === '0'` 再刷新（details 的 `toggle` 事件异步派发）；第 14 条把等待不存在元素 `#toasts` 的 `innerText().catch(...)` 改为零等待的 `page.evaluate(() => document.querySelector('.toasts')?.innerText || '')`（原写法会干等 30 秒超时），单条耗时回到约 3 秒。

### 15.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 21/21 通过 |
| `npm run visual:check` | 通过 |
| `npm run lint` | 0 error / 90 warning（= 基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 15.4 未做

- 其余批次未动：R2-11（项目切换残留附件/舞台）、R2-15（语言 reload 守卫）、R2-32/37（拖拽/桌面）、R2-12 剩余、Batch 3 的错误反馈与在途保护等仍按原计划留在对应批次。


---

## 16. Batch 3 执行记录（2026-12-16）

范围：R2-23、R2-24、R2-25、R2-26、R2-27、R2-28、R2-29、R2-31 及对应 E2E。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 16.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| R2-24 | 已完成 | `public/app.js`：`api` / `apiBlob` 默认 60 秒超时（`AbortController`），`options.timeout` 可覆盖（`0` 关闭）；超时抛 `code:'timeout'` 的可读错误；成功但非 JSON 抛 `code:'bad_response'`，不再把 `SyntaxError` 丢给用户。长任务在调用处放宽：起运行/续跑/分支/单任务重跑/工作流运行/触发器触发/重新探测/统计/审计导出 120 秒，更新检查 120 秒、应用更新 300 秒，导出打包与上传 120 秒。响应状态处理抽到 `public/app/ui.js#handleApiResponse`（401→启动页、错误按 code 本地化、204、JSON/Blob 解析），`api` / `apiBlob` / 上传共用。 |
| R2-26 | 已完成 | `composer.js#apiUpload` 改用 `handleApiResponse`：401 与其它请求一样弹「令牌已失效」启动页、成功调用 `setConn(true)`、离线 `setConn(false)` 并亮连接条、错误按 code 本地化、120 秒超时中止；`data.files` 非数组抛「上传失败：服务返回的格式不正确」，不再出现 `TypeError`。为不改 `src/network.js`（登记 `app/controllers/composer.js` 为本机请求发送模块），上传保留独立 `fetch`，但与 `api` 共享同一套响应处理（§16.4）。 |
| R2-27 | 已完成 | `composer.js`：`pendingUploads` 从 `state.attachments` 独立出来，由 `renderAttachments` 一起渲染；每批上传只移除自己的占位，先完成的一批不会冲掉另一批的「正在上传…」。机械附件按 `path` 去重（原地替换，不叠重复 chip）。 |
| R2-28 | 已完成 | `workflows.js` 默认注入 `errorText`（回落 `t(error.message)`），并传给 `runtime` / `templates` / `editor-lifecycle` / `toolbar`；这些模块与 `triggers.js`、`triggers-controller.js`、`triggers-view.js` 中所有 `error.message` 直出改为 `errorText(error)`（工作流轮询的「找不到」判定继续看 `serverMessage`/服务端原文）。英文界面下触发器保存、工作流保存与示例创建失败均显示英文错误提示。 |
| R2-29 | 已完成 | `export.js`：导出成功后无条件 `state.exportDir = ui.exportDir.value.trim()`；清空输入框再导出会清掉记忆，重新打开不再回填旧目录。 |
| R2-31 | 已完成 | `settings.js#deleteMcpClient`、`projects.js#revokeShare`：用 `ui.js#runOnceWithBusy` 做在途锁（按钮 `disabled` + `aria-busy`，结束后恢复），在途再点不再发第二次 DELETE。`workspace.js#load`：`loadPending` 守卫，`wsRefresh` 在途禁用/标记并在 `finally` 恢复。`triggers-controller.js#cancelLast`：`state.cancelPending` + `updateActions` 统一禁用/`aria-busy`；`save` 增加 `state.saving` 入口守卫。`workspace#freeze`、`workspace` 归档按钮与 `toggleProjectArchive` 的在途保护已在 Batch 1/2 完成，本批复核通过。 |
| R2-23 | 已完成 | `audit.js#exportAudit`：`exportPending` 入口守卫 + `#audit-export` 在途禁用/`aria-busy`/`finally` 恢复；导出请求加 120 秒 `AbortController`；非 2xx 解析 JSON 的 `code/error` 走 `localizeApiError`，错误 toast 使用 `error` 语气；对象 URL 由立即 `revokeObjectURL` 改为 1000 ms 后释放，与另两处下载一致。 |

新增文案已补英文映射（`public/i18n.js`）：`请求超时，本地服务没有在预期时间内响应`、`服务返回了无法解析的内容`、`上传失败：服务返回的格式不正确`、`实时刷新失败（{reason}），正在自动重试…`。

### 16.2 新增 E2E（`e2e/ui.e2e.mjs` 第 22–28 条）

22. 审计导出在途禁用、连点一次、成功后恢复；失败错误 toast 与本地化；导出目录记住非空值、清空后不回填（R2-23 / R2-29）
23. 两批上传并发时占位互不清除、完成后附件不重复；`data.files` 缺失给出可读错误；401 回到启动页（R2-26 / R2-27）
24. 实时流失败降级轮询后，轮询收到 500 仍按退避继续重试，显示重试提示，拿到终态后停止轮询（R2-25）
25. 英文界面下触发器保存失败、工作流保存失败与示例创建失败均不混入中文（R2-28）
26. 取消触发器最近运行、刷新工作空间的在途禁用 + `aria-busy`，连点只发一次请求（R2-31）
27. 删除 MCP 客户端、撤销共享的在途禁用 + `aria-busy`，连点只发一次 DELETE（R2-31）
28. 请求挂起 60 秒后由超时中止，保存按钮恢复、提示可读的超时文案、弹窗保持打开（R2-24，用 Playwright 虚拟时钟推进）

### 16.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,570 通过 / 23 跳过 / 1 条与本批无关的计时敏感用例（`T02 超时兜底期间用户取消`）在并行全量中偶发失败；`node --test test/runner.test.js` 单跑 34/34 通过，另一次全量中 `lifecycle` 的同类计时用例偶发失败、单跑同样通过。本批未改 `src/**` 与这些测试。 |
| `npm run test:e2e` | 28/28 通过 |
| `npm run visual:check` | 通过 |
| `npm run lint` | 0 error / 90 warning（= 基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 16.4 架构注意与未做

- **上传为什么还留在 composer 的 fetch**：`test/network.test.js` 用 `src/network.js` 的登记表反向校验——登记了的模块必须真的含 `fetch(` 调用点，而 `src/network.js` 属于本轮禁止修改的 `src/**`。因此上传没有把 `fetch` 搬进 `app.js` 的 `api`，而是共享 `public/app/ui.js#handleApiResponse`，401/连接状态/错误本地化/JSON 兜底完全一致；`api` 的 `requestInit` 仍支持 `FormData`，后续若允许修改 `src/network.js`，可一步把上传合进 `api` 并从登记表的 `local-api.module` 移除 `app/controllers/composer.js`。
- `public/app/ui.js` 本批新增了两个跨控制器助手 `handleApiResponse` 与 `runOnceWithBusy`；`ui.js` 职责混合问题仍留给 Batch 7（R2-34）统一整理。
- 其余批次未动：R2-11（项目切换残留附件/舞台）、R2-15（语言 reload 守卫）、R2-32/37（拖拽/桌面）、R2-33（产品确认）、R2-34/38（维护性）仍按原计划留在对应批次。


---

## 17. Batch 4 执行记录（2026-12-16）

范围：R2-11、R2-12 剩余、R2-15、R2-32、R2-37 及对应 E2E。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 17.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| R2-11 | 已完成 | 附件：`composer.js#refreshComposer` 发现 `state.projectId` 变化且带着旧附件时清空 `state.attachments`、重画 chip 并 toast「切换项目后已清空旧项目的附件（n 个）」；`uploadFiles` 记录发起时的 `projectId|cwd`，返回时若已变化则丢弃结果并提示，不再挂到新项目。舞台：保持正在查看的运行不销毁，新增 `#run-project-note`（`index.html` + `.run-project-note` 样式）与 `ui.js#syncRunProjectNote`，在 `run-view#applyRun`、`projects#applyProjectSelection`、`run-stream#resetStage` 调用；当舞台运行的 `projectId` 与当前所选项目不一致时显示归属提示（含「未归属项目」），切回「全部运行」或运行属于当前项目时隐藏。 |
| R2-12 剩余 | 已完成 | `run-view.js` 新增 15 秒空闲历史 watcher（在控制器创建时启动）：仅当会话视图可见、页面可见且没有 `state.liveRunId` 时请求 `/api/state`，用 `runsSignature` 比较列表（id/state/outcome/title/projectId）只在真的有变化时 `renderHistory()`；后台触发器/其它窗口新建的运行会出现在侧栏，且不引入每 15 秒的无谓重绘。活动运行仍由原有 3 秒 `startHistoryWatch` 负责。 |
| R2-15 | 已完成 | `unsaved.js` 新增 `confirmReloadDiscard(guard)`：有未保存改动时走既有 `askUnsaved` 三选一（保存并继续 / 放弃 / 取消），保存失败返回 false，「放弃」重新拉取失败向上抛。`settings.js#saveSettings` 在检测到 locale 变化、提交 PATCH 之前调用它；取消则保存按钮恢复、设置不提交不重载；保存则先 `guard.saveNow()` 成功再保存设置；设置 PATCH 成功才按原逻辑写 locale 并 `window.location.reload()`。`shell.js` 把 `dirtyGuard` 注入设置控制器（为保持 shell.js ≤800 行把两组 `let` 声明合并）。`saveSettings` 入口补保存按钮禁用态守卫。 |
| R2-32 | 已完成 | `composer.js` 拖拽处理新增 `acceptsDrop()`：仅当 `body.dataset.view === 'sessions'`、没有 `dialog[open]`、`ui.stage` 可见且未隐藏时才累计高亮并上传；其它视图/弹窗上仍 `preventDefault()` 阻止 Electron 默认导航/打开文件，但不再静默上传。 |
| R2-37 | 已完成（自动化部分） | 1) `app.js#insidePath` 改为词法规范化后比较：统一分隔符、逐段折叠 `.`/`..`、区分盘符/UNC/POSIX 根与相对路径、越根即判否，不再把 `C:\\root\\..\\other` 或 `root2` 误判为在 `root` 内（仍只用于提示与默认值选择，不是权限校验）；`ui.js#syncWorkspaceValidity` 注释同步说明。2) `ui.js#pickDirectory` 增加模块级在途锁：并发调用复用同一个原生选择 Promise，结束后释放；`projects.js#pickProjectDir` 与 `onboarding.js` 的引导页选择按钮改走共享 `pickDirectory`，与工作目录对话框共用同一把锁。3) 真机用例 `node --test e2e/desktop.e2e.mjs` 通过（Electron 真实启动、窗口按钮 IPC 单发、原生目录选择 IPC 链路与取消不改表单）；系统原生对话框的真实手动点选仍属人工验收。4) `onMaximizedChange` 返回的取消函数无渲染侧使用者，单页无累积，沿用记录。 |
| 附带 | — | 为保住 `settings.js` 行数基线，把「关于与更新」的 `setUpdateNote` 移到 `ui.js` 导出，行为不变；`ui.js` 职责混合继续留给 Batch 7（R2-34）。 |

新增文案已补英文映射（`public/i18n.js`）：`未归属项目`、`当前舞台显示的是「{runProject}」的运行，不属于所选项目「{project}」。`、`切换项目后已清空旧项目的附件（{n} 个）。`、`项目或运行目录在传输期间已切换，这次上传没有加入当前会话。`、`切换语言会重新加载界面，当前视图未保存的修改会丢失。`。

### 17.2 新增 E2E（`e2e/ui.e2e.mjs` 第 29–34 条）

29. 切换项目清空旧附件并提示、舞台保留但显示归属、切回「全部运行」隐藏提示；上传在途切项目返回结果被丢弃（R2-11）
30. 拖拽上传只在会话视图且没有弹窗时生效：工作流/触发器视图与弹窗打开时不上传但仍 `preventDefault`；会话正常拖入亮高亮并上传（R2-32）
31. 工作流有未保存改名时切换语言保存：先弹未保存三选一；取消不提交不重载且草稿保留；保存并继续则工作流先落盘、设置保存、按英文重载（R2-15）
32. 停留在会话视图时后台新增运行在空闲历史刷新后出现在最近记录（R2-12 剩余，用虚拟时钟推进 16 秒）
33. 运行目录关系提示按规范化路径判断：`Sub/..` 在授权目录内、`root/../Other` 与 `Root2` 及连续上跳判否（R2-37）
34. 原生目录选择在途只开一个对话框：连续点两个选择按钮只调用一次 `pickDirectory` 并复用结果；结束后释放，取消不改输入；项目弹窗共用（R2-37）

### 17.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 34/34 通过 |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过 |
| `npm run lint` | 0 error / 90 warning（= 基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 17.4 未做与注意

- 真实操作系统原生对话框的视觉/键盘手工点选仍建议按原计划人工过一遍（自动化用主进程 `dialog.showOpenDialog` 桩覆盖 IPC 契约与参数）。
- 其余批次未动：R2-33（默认勾选/广播产品确认，Batch 5）、R2-16/17/18/20/21/36（无障碍与响应式，Batch 6）、R2-34/38（维护性与 i18n 清理，Batch 7）。


---

## 18. Batch 5 执行记录（2026-12-16，信息架构轻量调整）

范围：R2-33 产品决策落地、单活跃运行语义确认与主流程小优化；不重排第一轮已完成的结构。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`；新增的只有 `docs/architecture/batch5-shots/` 下的前后对比截图（文档范围允许），没有新增 `public/**` 文件。

### 18.1 产品决策

| 决策项 | 结论与理由 |
| --- | --- |
| R2-33：首次默认勾选全部可用 Harness + 默认广播 | **保留默认全选与广播的快速路径**（「写一条指令就能发送」是当前产品最大的便利，不改成只勾第一个），但把后果前置说清：发送按钮左侧持续显示发送范围（广播多选时“将并行发送给 N 个 Harness”，其它多选模式“将发送给 N 个 Harness”），并作为发送按钮的 `aria-describedby`（悬停 `title` 同文案）；单执行者时不显示。空状态第 1 步改为「在左侧确认或调整参与协作的 Harness（可用项已默认勾选）」，与实际默认一致。不增加首次发送确认框（避免每次新用户第一键都被拦截），不改后端默认值与模式列表。 |
| 单活跃运行语义 | **前端对用户发起的运行统一单活跃**：会话发送/续跑/分支、工作流运行/单节点重跑、触发器手动触发（Batch 1 的 `adoptLiveRun`）都认领 `liveRunId`，在会话侧锁住发送、显示「运行中」与停止按钮，并提示“另一个会话还在运行…”。**后台调度（定时/文件/webhook）或其它窗口新建的运行不强行打断当前会话**：服务端仍允许并发；Batch 4 的空闲历史刷新会让它们出现在最近记录，用户点开正在跑的那一条时再认领（`loadRun` 非终态分支）。不改服务端并发语义与 API。新增 E2E 第 36 条固化「工作流发起的运行在会话侧同样受约束且可停止」。 |

### 18.2 改动对照

| 编号/位置 | 改动 |
| --- | --- |
| R2-33 | `public/index.html`：`.composer-right` 在发送按钮前新增 `<span id="send-scope" class="send-scope" hidden></span>`；空状态第 1 步文案与 `data-i18n` 更新。`public/app/ui.js`：`ui` 引用表新增 `sendScope`。`public/app/controllers/composer.js`：新增 `renderSendScope(ctx, count)`，在 `refreshComposer` 中根据模式与选中数更新文案/显隐/`aria-describedby`。`public/styles.css`：`.send-scope` 小字号单行省略（≤560px 时 `max-width: 96px`，视觉不溢出，完整文案仍在 DOM、`title` 与 `aria-describedby` 中）。`public/i18n.js`：新增 3 条英文映射（新空状态第 1 步、两条发送范围文案）。 |
| 单活跃运行 | 无行为改动（Batch 1 已实现）；本批确认语义并新增 E2E 第 36 条：工作流启动运行后切回会话 → 最近记录出现该运行、发送禁用且显示「运行中」、停止按钮可用、提示“另一个会话还在运行…”，停止后按 3 秒历史轮询解锁。 |
| 测试稳定性 | `e2e/ui.e2e.mjs` 第 31 条修掉模板加载与编辑的竞态：若「并行」已是当前模板则不再重复点击；若要切换则等待该模板 GET 完成并确认检查器已显示「并行」后再改名。断言不削弱，复跑 5/5 与全量均通过。 |

### 18.3 修改前后截图（`docs/architecture/batch5-shots/`）

- 浅色 1440：`before-light-sessions-1440.png` → `after-light-sessions-1440.png`：发送按钮左侧出现「将并行发送给 2 个 Harness」；空状态第 1 步改为“确认或调整…（可用项已默认勾选）”。
- 深色 1440：`before-dark-sessions-1440.png` → `after-dark-sessions-1440.png`：同一改动在深色主题下的对比度与布局。
- 英文 1440：`before-en-sessions-1440.png` → `after-en-sessions-1440.png`：英文文案分别为 “Check or adjust the harnesses on the left (available ones are selected by default)” 与 “Sending in parallel to 2 harnesses”。
- 浅色 760 / 390：`before-light-sessions-760.png` → `after-light-sessions-760.png`、`before-light-sessions-390.png` → `after-light-sessions-390.png`：窄屏发送范围收窄为省略号（390 下显示“将并行发送给 2 …”且发送按钮不被挤出），DOM 全文不变；`npm run visual:check` 通过（无溢出/越界/遮罩）。

### 18.4 功能可达性检查

- 一级导航（会话/工作流/触发器）、品牌行统计与设置、帮助（F1/`?`）、运行工具栏结果族与「更多」菜单、输入区（模式、Harness 列表、目录、附件、执行选项、发送/停止）、空状态三步与首次引导卡片、工作流画布/检查器/模板列表、触发器列表/表单/状态、设置常用与高级分组、各弹窗关闭入口均保持不变或更明确，没有任何入口被隐藏或删除。
- 新增的 `#send-scope` 是非交互提示：单执行者时隐藏、不占位；多执行者时只读文本 + 按钮描述，不拦截点击。空状态仍是 3 行引导（第 11 条 E2E 校验 `li` 数量为 3）。
- 现有 E2E 第 1–12 条（首次启动/向导、工作流、触发器、MCP、任务/时间线、输出流、桌面桥、弹窗约定、输入区、信息架构、无障碍扫描）全部继续通过，作为可达性回归。

### 18.5 新增 E2E（`e2e/ui.e2e.mjs` 第 35–36 条）

35. 默认仍勾选全部 2 个可用 Harness；发送按钮旁显示“将并行发送给 2 个 Harness”且 `aria-describedby="send-scope"`；空状态第 1 步说明默认已勾选；切到接力文案变为“将发送给 2 个 Harness”；只选 1 个时提示隐藏且移除描述（R2-33）
36. 工作流启动的运行在会话侧显示在最近记录并锁定发送、显示「运行中」与停止按钮、提示另一个会话在运行；点停止后 3 秒内解锁（单活跃运行语义）

### 18.6 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 36/36 通过 |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过（截图矩阵已更新，前后对比见 §18.3） |
| `npm run lint` | 0 error / 90 warning（= 基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 18.7 未做

- 其余批次未动：R2-16/17/18/20/21/36（焦点保留、菜单/页签键盘、静态 SVG、live region、深色焦点环复核、响应式矩阵扩展，Batch 6）；R2-34/38（下载 helper、弹窗入口统一、ui.js 职责整理、死 deps/i18n 键清理，Batch 7）。


---

## 19. Batch 6 执行记录（2026-12-16）

范围：R2-16、R2-17、R2-18、R2-20、R2-21、R2-36。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 19.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| R2-16 | 已完成 | **历史列表**：`session-list.js` 增加内容指纹（当前选中 / liveRunId / 项目筛选 / 每条显示的字段与相对时间），指纹相同直接跳过重建；重建前记录焦点按钮的 `data-run-id`，重建后恢复焦点（`preventScroll`）。**触发器列表**：`triggers-view.js` 同理做显示字段指纹跳过 + 按 `data-id` 恢复焦点，15 秒后台刷新与 `refresh → select → fillForm` 的重复渲染不再重建 DOM。**运行视图**：`run-views.js` 导出 `taskRowsSignature` / `timelineRowsSignature`；`run-view.js` 的任务行、时间线、概况计数与堆叠段都按指纹跳过重建，任务按钮带 `data-step-id` 并在重建时恢复焦点（`.ro-seg` 带 `data-kind` 同样恢复）；任务列表构建抽成 `buildTaskList`。**重开运行的缓存作废**：`resetRenderCaches` 由 `run-stream.js#resetStage` 调用——压力截图阶段发现 `resetStage` 已清空 `#run-tasks` 但指纹残留会让重开同一条运行跳过重建（任务区空白），已修复并补 E2E 断言。 |
| R2-17 | 已完成 | `ui.js#bindRunMoreMenu` 与 `composer.js` 附件菜单：打开后聚焦第一个可见可用 `menuitem`；菜单内 `ArrowDown/ArrowUp/Home/End` 在可见项间循环；触发按钮上 `ArrowDown` 直接开门；菜单/选择器容器 `focusout` 时若下一焦点不在区域内则收起（Tab 离开生效，移回按钮保持打开）；Esc 仍收起并把焦点还给按钮。 |
| R2-18 | 已完成 | `index.html`：`#tab-stats` / `#tab-audit` 增加 `aria-controls` 与 `tabindex`（选中 0、另一个 -1）；`#stats-panel` / `#audit-panel` 增加 `role="tabpanel"` + `aria-labelledby`。`audit.js#setTab` 同步切换 `tabIndex`；新增 `bindTabs` 在 tablist 上监听方向键 / Home / End，切换页签并把焦点带到新页签（与运行视图页签同键位）。 |
| R2-20 | 已完成 | 新增 `--focus-ring`：浅色 `#0066cc`（对白底 5.57:1）；深色 `#8ec5ff`（对 `--surface` #212125 8.85:1、`--surface-2` #26262b 8.30:1、`--bg-window` #161619 9.96:1，替换原 #1a6fd0 的 3.23/3.03/3.64:1）。20 处焦点规则（`:focus-visible` / `:focus-within` / 输入框 `:focus`）改走 `--focus-ring`；节点选中/搜索命中/多选等非焦点强调轮廓保持 `--accent` 不变。`ui-static.test.js` 新增对比度断言（浅色对白底、深色对三层深色底均 ≥ 4.5:1，且焦点规则不再直接用 `--accent`）。 |
| R2-21 | 已完成 | `index.html` 52 个静态装饰 SVG 全部补 `aria-hidden="true"`（现 72 个静态 SVG 均隐藏，动态 `icon()` 原本已有）。9 个内联提示区加 live region：`#settings-note`、`#project-hint` 用 `role="alert"`；`#add-note`、`#hd-note`、`#ws-note`、`#share-hint`、`#update-note`、`#material-note`、`#wf-preview-note` 用 `aria-live="polite" aria-atomic="true"`。关键控件加 `aria-describedby` 指向对应提示（`add-name`/`add-command`/`add-submit` → add-note；`hd-command`/`hd-args`/`hd-save` → hd-note；`ws-cwd`/`ws-roots`/`ws-save` → ws-note；`project-name`/`project-cwd`/`project-roots`/`project-save` → project-hint；`save-settings` → settings-note）。`aria-invalid` 联动：添加 Harness 校验/失败、Harness 启动命令为空/参数含双引号、工作区保存失败、项目保存失败时标记；打开或重开弹窗/重置时清除。 |
| R2-36 | 已完成 | `e2e/visual.mjs` 尺寸矩阵从 7 档扩到 12 档：新增 1920×1080、1280×600（低高度）、720×450（1440×900 在 200% 页面缩放下的等效 CSS 视口）、360×800、320×640；窄屏补充循环扩为 560/390/320，390 与 320 增加运行目录/授权目录与项目编辑弹窗截图；新增加载态（拦截 `/api/stats`，弹窗停在“正在统计…”）与超长文本压力夹具（会话标题/历史标题/任务标题/触发器名称拉长，1440 与 390 各一张，触发器一张），不改服务端数据。原文抽成 `captureEnglish` 保持 `main` ≤ 200 行。截图产物共 103 张（`e2e/shots/`，按原有规则不入库）。 |

### 19.2 测试补充

- 单测 `test/ui-static.test.js` 新增「A11y UI 静态：装饰 SVG 隐藏、提示区可播报、焦点环对比度足够」：扫描 60+ SVG 的 `aria-hidden`、9 个提示区的 live region、4 个关键输入的 `aria-describedby`、`--focus-ring` 浅/深色对比度与焦点规则不残留 `--accent`。
- E2E 第 37–40 条：
  37. 历史列表：运行中焦点停在某条历史，3 秒轮询内容未变时节点不重建、焦点不丢；后台新增一条运行后列表重建但焦点回到原来那条（R2-16）。
  38. 运行视图：任务页签聚焦某一行，轮询内容未变不重建；任务内容变化重建后焦点回到同一 `data-step-id`；完成态「更多」菜单与附件菜单的方向键/Home/End/Esc/Tab 离开行为；`new-btn` 后重开同一条运行任务行仍正常渲染（R2-16 缓存作废 + R2-17）。
  39. 统计/审计页签的 `aria-controls` / `role="tabpanel"` / `aria-labelledby` / `tabindex` 与方向键/Home/End 焦点切换；项目保存失败时 `#project-hint` 文本、`role="alert"`、`#project-name[aria-invalid="true"]` 与重开清除（R2-18 / R2-21）。
  40. 触发器视图：聚焦列表项后 15 秒后台刷新（虚拟时钟推进）内容未变时列表节点不重建、焦点保留（R2-16）。

### 19.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,595 项：1,570 通过 / 2 失败 / 23 跳过；2 条失败均为既有后端计时敏感用例（`test/lifecycle.test.js` B01 kill_timeout、`test/runner.test.js` T02 超时取消），并行全量下偶发；单独复跑均通过（`runner.test.js` 34/34，B01 单条通过） |
| `npm run test:e2e` | 40/40 通过 |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过（12 档尺寸 + 窄屏弹窗 + 加载态 + 长文本压力，共 103 张截图，无溢出/越界/遮罩） |
| `npm run lint` | 0 error / 89 warning（低于 90 条基线；Batch 6 未新增告警） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 19.4 待人工复核

- 读屏播报与键盘焦点恢复已用属性静态断言 + Chromium 键盘 E2E 覆盖，但未在真实屏幕阅读器（NVDA/VoiceOver）里逐项听读；建议交付前人工抽查统计页签、表单错误与菜单方向键。
- 200% 页面缩放用 720×450 等效 CSS 视口模拟（Chromium 实际缩放还会放大字体渲染），如需逐像素验收可再用真实浏览器缩放人工过一遍。
- 其余批次未动：R2-34/38（下载 helper、弹窗入口统一、`ui.js` 职责整理、死 deps/i18n 键清理）留 Batch 7；其余 P3 记录项按原计划。


---

## 20. Batch 7 执行记录（2026-12-16）

范围：R2-34、R2-38（维护性与 i18n 清理）。全部改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 20.1 改动对照

| 编号 / 子项 | 状态 | 改动 |
| --- | --- | --- |
| R2-34 下载 helper | 已完成 | `public/app/dom.js` 新增 `saveBlob(blob, filename)`：统一 `URL.createObjectURL` + `<a download>` + 延时 1000 ms `revokeObjectURL`。`app.js#downloadStepOutput`、`artifacts.js#download`、`audit.js#exportAudit` 三处删掉各自的对象 URL/链接/释放代码，改调 `saveBlob`（文件名兜底与非法字符替换、审计的 Content-Disposition 解析、错误处理与按钮禁用保持原样）。 |
| R2-34 弹窗入口统一 | 已完成 | `public/app/dom.js` 新增 `openSheet(dialog)`：`dialog.open` 时直接返回，支持 `showModal` 则调用、否则退回 `open` 属性。`app.js` 原来局部 `showSheet` 改为 `import { openSheet as showSheet }`（所有经 ctx 调用的控制器行为不变）；其余 13 处直接 `showModal()` 全部改走 `openSheet`：onboarding（快速开始、帮助）、confirm、unsaved、run-actions（存为模板）、run-stream（黑板）、run-view（质量弹窗）、settings（范围选择、设置）、workflows/runtime（动态运行参数弹窗、预演）、workflows/templates（示例）、trigger-test-view、triggers-wizard。现在 `public/` 中只有 `app/dom.js` 自身出现 `.showModal(`。 |
| R2-34 未使用 deps（§11.4） | 已完成 | 删除 `materials.js`、`run-stream.js`、`run-view.js`、`session-list.js` 四个文件里从未被读取的 `const deps = {}` 与 `Object.assign(deps, ctx)`。`channels.js`、`onboarding.js` 仍真正通过 `deps.*` 做延迟调用，保留不动。 |
| R2-34 ui.js 职责与注释（§11.5） | 已完成 | 更新 `public/app/ui.js` 头部注释：不再写“只做查表”，改为列出现有共用助手（`handleApiResponse`、`runOnceWithBusy`、`pickDirectory`、工作区表单校验、运行「更多」菜单）以及它们留在本文件的原因（`STATIC_FILES` 白名单限制），明确约束“只放与业务无关的壳层 / DOM helper，不再塞业务状态与请求编排”。 |
| R2-38 i18n 死键 | 已完成（保守清理） | 把 `public/i18n.js` 的 1,482 条 EN 键与全部源码（`public/**`（除 i18n 自身）、`src/**`、`test/**`、`e2e/**`、`scripts/**`、`desktop/**`、`bin/**`）交叉核对：删除 53 条在任何代码中都不出现、去掉占位符后的片段也不命中的键（含审计指出的 `'找到 {n} 个设置分组'`、`'没有匹配的设置；换个关键词试试。'`，以及旧版确认文案、旧上传提示等遗留）；剩余 69 个未被 public 直接命中的候选仍出现在 `src/`、`test/` 或 `e2e/`（服务端下发的 Harness 描述、模式说明、错误文案等动态键）或其他代码片段，全部保留。清理后 EN 表 1,429 条，`test/i18n.test.js` 的静态/动态覆盖测试全部通过。服务端带路径/数字插值的错误句在英文模式下仍可能显示中文，属审计已记录的已知边界，本轮不改服务端。 |

### 20.2 测试补充

- `test/ui-static.test.js` 新增「M1 UI 静态：showModal 只允许出现在 app/dom.js 的统一入口（R2-34）」：扫描 public 下所有模块，除 `app/dom.js` 的集中入口外不允许出现 `.showModal(`；并断言 `openSheet` / `saveBlob` 已导出。单测总数由 1,595 增至 1,596。

### 20.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,596 项：1,572 通过 / 1 失败 / 23 跳过；失败为既有后端计时敏感用例（`test/lifecycle.test.js` B01 kill_timeout），并行全量下偶发；单条复跑通过 |
| `npm run test:e2e` | 40/40 通过 |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过（103 张截图，无溢出/越界/遮罩） |
| `npm run lint` | 0 error / 89 warning（低于 90 条基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环（852 dependencies）/ 通过 |

### 20.4 批次收尾

- 按 §13 计划的 Batch 1–7 至此全部完成；所有改动仍在工作树，未提交、未推送、未升版本，修改范围始终未越过 `src/**`、`bin/**`、`scripts/**`、`package.json`、`CHANGELOG.md`（`desktop/**` 仅保留上一轮既有最小改动）。
- 仍留给人工/后续的已知项：真实屏幕阅读器听读与真实浏览器 200% 缩放渲染复核、操作系统原生目录对话框手测、服务端插值错误句在英文模式下的已知中文边界（R2-38 记录项）。
