# 代码质量基线（Batch 0）与当前刻度

基线提交：`162c98b`，检查建立于 `09fc781`。这一批只建立**可见、可重复、
不会阻断开发**的检查，不改变任何业务逻辑，也不做全仓格式化。

本文保留"基线快照"与"当前读数"两组数字；结构治理的结论、偏差与剩余工作见
[`refactor-plan.md`](./refactor-plan.md)。下文"基线"指 `09fc781`，"当前"指
2026-12-12 的 `430671c`。

## 工具与入口

| 命令 | 作用 | 当前是否阻断 |
| --- | --- | --- |
| `npm run lint` | ESLint 9 + 复杂度/文件长度规则 | 否：0 error，基线 160 → 当前 157 warning |
| `npm run lint:strict` | 同上，`--max-warnings 0` | 是：留给存量清完后的门禁 |
| `npm run deps:check` | dependency-cruiser 循环依赖检查 | 是：0 个环（基线 122 模块 → 当前 203） |
| `npm run format` | Prettier 写入 | — |
| `npm run format:check` | Prettier 只检查 | 暂不接 CI：基线 195 → 当前 **192** 个文件未格式化 |

代码质量作业只运行 `lint` 与 `deps:check`：前者报告 warning 但不失败，后者在
出现循环依赖时失败；单测、浏览器 E2E 与严格视觉审计由各自作业负责。等存量
warning 降下来，再把 `lint:strict` 接进门禁。

## 基线快照（`09fc781`）

### ESLint

- 基线 0 error / 160 warning；当前 0 error / **157** warning。
- 基线规则分布（`→` 后为当前值）：
  - `complexity`：102 → **107**
  - `no-unused-vars`：23 → 21
  - `max-lines-per-function`：20 → 19
  - `max-lines`：15 → 10
- 基线告警最集中的文件：
  - `src/orchestrator.js`（16）
  - `public/app.js`（15）
  - `src/bridge.js`（10）
  - `public/workflows.js`（9）
  - `src/workflows/schema.js`（7）

`complexity > 25`、函数超过 200 行、文件超过 800 行都先记为 warning。

**warning 总数不能当验收刻度。** 基线 160 → 当前 157，看似下降，但
`complexity` 从 102 升到 107：把一个 40 复杂度的函数拆成两个 28 的，告警数
从 1 变 2，拆分本身会抬高这个数。有效刻度是**最坏单函数复杂度**与
**单文件行数**：

| 区域 | 基线最坏复杂度 | 当前 | 现在的位置 |
| --- | ---: | ---: | --- |
| 路由 | 571 | **158** | `src/routes/runs.js#handleRuns` |
| 编排 | 121 | **99** | `src/orchestrator.js#start` |
| 前端主控 | 114 | **45** | `public/app/controllers/composer.js` |
| 工作流编辑器 | 55 | **38** | `public/workflows/node-card.js` |
| MCP 工具 | 144 | **68** | `src/mcp-tools/dispatch.js` |
| CLI | 76 | **76** | `bin/commands/mcp-clients.js` |
| 配置 | 72 | **72** | `src/config.js#updateOverride` |
| 存储 | 33 | **27** | `src/store.js` |

门禁：改动文件的单函数复杂度 ≤ 40、单文件 ≤ 800 行；存量白名单见
`refactor-plan.md` §7。三个没降的（158 / 76 / 72）是下一步的对象。

### 循环依赖

- 基线 122 个模块 / 392 条依赖 / 0 个环；当前 **203 模块 / 659 条依赖 / 0 环**。
- 规则已设为 `error`：新增环会让 `deps:check` 直接失败。

### 格式化

- Prettier 已配置（单引号、分号、110 列、保留现有换行符）。
- 基线 195 个文件未格式化，当前 **192** 个——只跟着改动的文件推进，总量几乎
  没动。**一次性全仓格式化仍不做**：会制造数千行与业务无关的 diff，掩盖真正
  的结构改动。
- 但现状是"脚本在、门禁不在、数字不降"，必须在 `refactor-plan.md` §6.4 里
  做一次决定：要么单开一个纯格式提交后接入 CI，要么删掉 `format:check`。

## 收紧顺序

1. 新增/拆出的文件必须通过 `format:check` 与 `lint`。
2. 每完成一个结构批次，把对应文件的**最坏单函数复杂度**压到 40 以下；
   不再以"清空告警条数"为目标（拆分会让条数上升）。
3. 三个存量热点（`routes/runs.js` 158、`commands/mcp-clients.js` 76、
   `config.js` 72）处理完后，才讨论 `lint:strict`。
4. `format:check` 先定去留，再谈接入 CI。

## 不做的事

- 不引入 TypeScript 或打包器；当前零构建是明确取舍。
- 不为拆而拆：`task-graph/`、`audit/`、`artifacts/`、`storage/`、
  `mcp-permissions.js` 等边界清楚的部分保持不动。
- 不把安全边界（Host/Origin/令牌/请求体限制）分散到各路由模块。
