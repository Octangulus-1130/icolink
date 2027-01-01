# iColink 3.x 升级基线（B00）

- 基线提交：`39465aa`（main，干净工作区）
- 基线版本：`2.5.0`
- 摸底日期：2026-12-31
- 当前迭代分支：`feature/icolink-3x-upgrade`
- 截图入口：`e2e/g1-visual.mjs`（临时目录 + 假 Harness，仅用于布局/视觉回归，不等同真实 Harness 验收）

## 1. 当前架构

```mermaid
flowchart LR
  Desktop[Electron desktop/main.js] --> Bin[bin/icolink.js CLI / MCP]
  Desktop --> Server[src/server.js HTTP + SSE]
  Bin --> Core[src/core.js]
  Server --> Core
  Core --> Store[(sessions / threads / drafts / workflows / triggers)]
  Core --> Config[ConfigStore + Harness Registry + Capability Profiles]
  Core --> Orchestrator[src/orchestrator.js]
  Orchestrator --> Planner[src/planner]
  Orchestrator --> Drafts[src/drafts + graph-patch]
  Orchestrator --> Graph[src/task-graph executor]
  Graph --> Assign[assign / review / quality / resume]
  Orchestrator --> Strategies[broadcast / relay / roundtable / lead]
  Orchestrator --> Runner[src/runner.js -> Harness CLI]
  Orchestrator --> Recovery[checkpoint / cancel-channel / recovery / event spill]
  Server --> Public[public/ 原生 HTML/CSS/ESM UI]
  Public --> AppStore[app/store: entities + sync]
  AppStore --> Controllers[controllers + graph canvas + inspector]
  Controllers --> Editor[workflows editor]
```

### 核心模块职责（以实际代码为准）

| 层 | 模块 | 已核实的职责 |
| --- | --- | --- |
| 桌面/入口 | `desktop/main.js`, `bin/icolink.js`, `src/mcp.js` | Electron 窗口、托盘/快捷方式；CLI；MCP stdio 服务 |
| HTTP | `src/server.js`, `src/routes/*` | `/api/state`、SSE、线程、草稿、运行、审批、自动化、知识、评分等路由 |
| 配置/Harness | `src/registry.js`, `src/config.js`, `src/capabilities.js`, `src/runner.js` | 11 个预设 CLI 的扫描/鉴权/模型参数；能力声明/探测；子进程启动、取消、输出限额/过滤 |
| 规划 | `src/planner/*` | 规则与 LLM 分类、复杂度判断、结构化/降级规划、警告与估算 |
| 草稿/改图 | `src/drafts/*`, `src/graph-patch/*` | Draft 生命周期、编译/校验/哈希/历史、自然语言 GraphPatch、确认门 |
| 图执行 | `src/task-graph/executor.js`, `graph.js`, `assign.js`, `review.js`, `quality.js`, `resume.js` | 依赖调度、并发、分配、复核、规则质量检查、恢复/续跑 |
| 协作策略 | `src/orchestrator.js`, `src/orchestrator/*` | 广播/接力/圆桌/主管四种既有策略；主管模式执行任务图并汇总 |
| 持久化/可观测 | `src/store/*`, `src/recovery.js`, `src/event-spill.js`, `src/step-resume.js`, `src/cancel-channel.js` | 运行/线程/事件记录、检查点、恢复计划、跨进程取消 |
| 前端 Store | `public/app/store/{store,entities,sync,selectors}.js` | 不可变 Store、快照事件归并、seq 缺口重同步、选择器 |
| 前端交互 | `public/app/controllers/*`, `public/app/graph/*` | 会话/计划卡/草稿编辑/运行流/右栏画布/节点检查器 |
| 可视化 | `public/workflows/*`, `public/styles/*` | 编辑器节点、连线、工具栏、检查器；15 个样式文件按历史批次叠加 |

## 2. 前后端数据流

```mermaid
sequenceDiagram
  participant U as 用户
  participant UI as 对话/计划卡
  participant API as HTTP API
  participant D as DraftService
  participant S as Store/Thread
  participant G as GraphCanvas
  U->>UI: 输入需求
  UI->>API: POST /api/threads 或 turns
  API->>D: 创建/规划 Draft + GraphPatch 校验
  D->>S: 持久化 draft/thread
  API-->>UI: draftPlan + graphView
  UI->>UI: Store graph/snapshot + 计划卡渲染
  U->>UI: 编辑节点/自然语言改图
  UI->>API: GraphPatch apply/undo/replan
  API-->>UI: 新 revision + graphView
  U->>UI: 确认并运行
  UI->>API: POST /api/drafts/:id/run（确认 hash/revision）
  API->>S: 创建 Run
  API-->>UI: Run + SSE/GraphView
  UI->>API: GET run graph/stream（断线重同步）
  API-->>G: graph.snapshot / graph.node / run.end
```

## 3. Harness 执行与协作时序

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant BG as Budget/Approval/Decision gates
  participant TG as TaskGraph executor
  participant AS as Assigner
  participant H as Harness process
  participant RV as Reviewer
  participant ST as Store/Event spill
  O->>BG: 启动前策略/预算/确认门
  O->>TG: runGraph(normalized, execute, assign, review)
  loop 可运行节点
    TG->>AS: 任务需求 + 能力画像 + 实时负载
    AS-->>TG: harnessId + 理由
    TG->>H: 子进程执行（沙箱/超时/流式）
    H-->>ST: 输出/状态/事件
    alt 任务配置独立复核
      TG->>RV: 复核执行结果与独立性
      RV-->>TG: PASS / REQUEST_CHANGES / UNREVIEWED
    end
    TG->>ST: checkpoint + graph snapshot
  end
  O->>O: 质量规则 + 汇总 + 恢复记录 + 评分账本
```

## 4. 能力盘点

### 已实现且代码/测试可追踪

- 多 Harness 并行（`orchestrator/strategies.js` 广播；`task-graph/executor.js` 并发 ready 队列）。
- 接力、圆桌与主管式图执行（同文件及 `runRoundtable`）。
- 任务依赖、条件分支、汇合、复核修订、质量报告、恢复/续跑。
- Harness 注册/检测/能力声明/探测（`registry.js`, `capabilities.js`）。
- Draft + GraphPatch + 风险确认 + 撤销/版本/确认门（`src/drafts`, `src/graph-patch`, `public/app/graph-patch.js`）。
- 会话时间线、计划卡、草稿画布联动、节点检查器、审批/提问、黑板、知识库、自动化、评分、事件落盘/恢复。
- API/CLI/MCP 多入口共享核心服务（路由与 CLI 调用同一 Core/Store）。

### 部分实现 / 需要增强

- **前端状态所有权**：`app/store` 已接管 run/graph/thread/draft，`state.run` 也已改为 getter；但 `state.draftPlan`、`state.draftSelectedNodeId` 仍是旧 `state` 对象上的独立字段，`draftSnapshot` 在 workbench 内另有局部副本。
- **分配闭环**：`assignHarness` 具备能力证据、负载、历史完成率和理由，但 `#buildAssigner` 未传入历史，且 `harness-score` 明确 `assignInfluence: off`；实证评分尚未进入派活。
- **画布分组**：`buildGraphGroups` 只在 `legacy=true` 时对广播/圆桌生成组；显式图/草稿虽按 layer 布局，却没有基于图结构的并行层分组。
- **协作可解释性**：`nodeFromParts` 未把真实 `assignmentReasons` 投影给 GraphView；检查器已能显示结构化复核/黑板，但看不到“为什么选它”。
- **真实 Harness 验收**：本机检测到 `codex`、`opencode`、`workbuddy`、`dsh`；尚未在本轮重跑真实多 Harness 验收。

### 缺失 / 未证明

- 统一 `HarnessAdapter` 接口（当前能力声明、探测、启动分别在 `capabilities/registry/runner`，尚无显式 contract 层）。
- 执行中动态重规划/重新分配的生产链路（目前有失败后迭代/续跑，但没有完整运行时策略调整协议）。
- 统一的跨重启时间线查询模型（事件落盘/恢复已有，但前端仍主要依赖运行快照 + SSE）。

## 5. 真实界面基线与问题清单

已运行 `node e2e/g1-visual.mjs`：生成 light/dark × 1440/1280/960/390 的 88 张图，脚本自审计“无问题”。已人工打开检查 12 张代表图，核心基线副本在 `docs/baselines/3x-B00/`。代表截图：

![light main 1440](baselines/3x-B00/light-g1-main-1440.png)
![multi-node plan 1440](baselines/3x-B00/light-g1-plan-multi-1440.png)
![dark main 1440](baselines/3x-B00/dark-g1-main-1440.png)
![needs human](baselines/3x-B00/dark-g1-needs-human-inspector-1440.png)

### 最需要优先改进的 10 个问题

1. 新会话空状态几乎全白，缺少产品识别与“多 Harness 协作”视觉入口；首次引导与默认空态衔接生硬。
2. 右侧运行/草稿画布占宽过小（1440 下约 27%），节点和 12px 状态文字缩放过小，几乎不可读。
3. 画布背景无点阵/层次，节点、分组、连线与背景对比弱，不能形成编辑器空间感。
4. `graph-node` 没有 kind 语义类，执行/复核/汇合/讨论节点外观趋同，只能靠小标签区分。
5. 显式图/草稿不生成基于 layer 的并行分组；并行关系只能靠位置猜测，不满足真实结构表达。
6. 连线是单一灰色细线，依赖/接力/汇总/复核类型缺少视觉语法；运行路径高亮不够明确。
7. 计划卡中任务描述、执行者、编辑按钮、折叠设置采用同权重排版，主次不清；多节点时首屏被文本占满。
8. 侧栏与主区大面积纯平，卡片阴影/边框/表面层级偏弱，整体像默认后台而非协作编辑器。
9. 节点检查器与画布视觉割裂（检查器是通用白/黑面板，缺少分区和状态上下文），且没有分配理由。
10. 390px 下计划卡可读但信息拥挤、操作区与输入区争抢高度；工具条与画布页签需要更清楚的层级。

### 交互/断点问题

- 首屏没有说明“发送后会先出计划，再确认运行”；旧空态约束与当前产品路径不一致。
- 1440 下计划卡与画布之间存在大片无效留白，画布自动 fit 导致节点缩小。
- 暗色计划卡中的弱文本/边框层次不足；亮色主区几乎无分离感。
- 现有 `g1-visual` 只覆盖有限页面，工作流编辑器大画布、并行汇合、运行失败等仍需由后续视觉批次补齐。

## 6. 技术与回归风险

- **CSS 覆盖链**：15 个历史样式文件顺序加载，选择器跨文件互相覆盖；新样式需保持令牌语义并避免无边界 `!important`。
- **状态复制**：`draftPlan`/`draftSelectedNodeId` 未进入 store；切换线程、异步规划返回时存在旧响应覆盖新状态的风险窗口。
- **分配可解释性断点**：后端写入 `assignmentReasons`，GraphView 未投影，前端自然看不到。
- **评分隔离**：`harness-score` 有样本置信度/衰减设计，但尚未进入分配，避免少量样本误判的规则还未在派活链路落地。
- **测试环境说明**：在 Codex 宿主直接继承的 `PSModulePath` 下，Windows PowerShell 5.1 的 `Get-Acl` 会因模块路径冲突读不到 ACL；使用 Windows PowerShell 自带模块路径后这些用例可正常运行（最终全量结果见 `3x-upgrade-report.md`）。不能把未区分环境的失败直接写成产品回归通过。
- **真实 Harness 成本/权限**：本轮真实验收必须单独记录 Harness/模型/命令与失败，不得用假 Harness 截图替代。

## 7. 结论

当前仓库已具备完整的多 Harness 后端骨架与丰富的回归测试，3.x 的主要增量应集中在：

1. 把 Draft/Run/Graph 的权威状态和前端口径收口；
2. 把真实派活理由、并行结构、复核关系投影到统一时间线与画布；
3. 建立明显区别于 2.5 的视觉系统和可读的工作流画布；
4. 再把实证评分/适配 contract/事件恢复按小步接入并验证。

B00 结论：**可以进入 B01**；视觉重做必须等待状态与图投影改造稳定后再落 CSS。
