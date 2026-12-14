# 代码质量基线（Batch 0）与当前刻度

基线提交：`162c98b`，检查建立于 `09fc781`。这一批只建立**可见、可重复、
不会阻断开发**的检查，不改变任何业务逻辑，也不做全仓格式化。

本文保留"基线快照"与"当前读数"两组数字；结构治理的结论、偏差与剩余工作见
[`refactor-plan.md`](./refactor-plan.md)。下文"基线"指 `09fc781`，"当前"指
2026-12-12 收尾后的 `main`。

## 工具与入口

| 命令 | 作用 | 当前是否阻断 |
| --- | --- | --- |
| `npm run lint` | ESLint 9 + 复杂度/文件长度规则 | 否：0 error，基线 160 → 当前 92 warning |
| `npm run lint:strict` | 同上，`--max-warnings 0` | 是：留给存量清完后的门禁 |
| `npm run deps:check` | dependency-cruiser 循环依赖检查 | 是：0 个环（基线 122 模块 → 当前 239） |
| `npm run format:check` | Prettier 只读检查 | 是：quality 作业（第 7 批接入） |
| `npm run format` | Prettier 写入 | —（手工工具） |

代码质量作业运行 `lint`、`format:check` 与 `deps:check`：`lint` 报告 warning 但
不失败，后两者在格式不符或出现循环依赖时失败；单测、浏览器 E2E 与严格视觉
审计由各自作业负责。等存量 warning 降下来，再把 `lint:strict` 接进门禁。

## 基线快照（`09fc781`）

### ESLint

- 基线 0 error / 160 warning；当前 0 error / **92** warning。
- 基线规则分布（`→` 后为当前值）：
  - `complexity`：102 → **69**
  - `no-unused-vars`：23 → **0**
  - `max-lines-per-function`：20 → 12
  - `max-lines`：15 → 11
- 第 7 批全仓格式化后，两项按行计数的规则从 7 抬到 12 / 从 7 抬到 11：
  对象与参数被展开，行数变多，但 `complexity` 与最坏单函数（60）都没变。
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
| 路由 | 571 | **56** | `src/routes/artifacts.js` |
| 编排 | 121 | **35** | `src/orchestrator/synthesis-attempt.js` |
| 前端主控 | 114 | **45** | `public/app/controllers/composer.js` |
| 工作流编辑器 | 55 | **38** | `public/workflows/node-card.js` |
| MCP 工具 | 144 | **27** | `src/mcp-tools.js` |
| CLI | 76 | **35** | `bin/commands/*.js` |
| 配置 | 72 | **38** | `src/config.js` 的 `#load` |
| 存储 | 33 | **27** | `src/store.js` |

门禁：改动文件的单函数复杂度 ≤ 40、单文件 ≤ 800 行；存量白名单见
`refactor-plan.md` §7。全局最坏现为 `src/task-graph/executor.js` 的 **60**
（白名单，审计明确不拆 `task-graph/`），八处入口里最高的是
`routes/artifacts.js`（56）；`src/bridge/`、`public/workflows.js` 与
`public/triggers.js`（装配层）都已无告警。

### 循环依赖

- 基线 122 个模块 / 392 条依赖 / 0 个环；当前 **241 模块 / 791 条依赖 / 0 环**。
- 规则已设为 `error`：新增环会让 `deps:check` 直接失败。

### 格式化

- Prettier 已配置（单引号、分号、110 列、保留现有换行符）。
- 第 7 批完成全仓基线：`prettier --write .` 改 189 个文件，+17,080 / −8,382；
  `format:check` 已进 CI 的 quality 作业。
- 原「格式化会让 390 条文案缺英文映射」是误诊：`enKeys` 只认带引号的键，
  Prettier 去掉中文键的引号后整张 EN 表被读空。修正解析器后真实缺口为 **0**，
  不需要补任何翻译。
- 顺序（已执行）：修解析器（`06e63fd`）→ 纯格式提交（`823f46b`）→
  CI 接 `format:check`（`a56d414`）。新文件仍可单独
  `npx prettier --check <file>` 自查。

## 收紧顺序

1. 新增/拆出的文件按 Prettier 风格写，`npx prettier --check <file>` 通过。
2. 每完成一个结构批次，把对应文件的**最坏单函数复杂度**压到 40 以下；
   不再以"清空告警条数"为目标（拆分会让条数上升）。
3. 四个历史热点（`routes/runs.js` 158、`commands/mcp-clients.js` 76、
   `commands/audit.js` 68、`config.js#updateOverride` 72）与
   `mcp-tools/dispatch.js`（68）、`commands/workflows.js`（63）、
   `bridge.js` 的两个中继（75 / 146）、`workflows.js` 的编辑器（1,468 行）、
   `triggers.js` 的视图工厂（768 行）均已归零；余下最高的是
   `task-graph/executor.js`（60，白名单）与 `routes/artifacts.js`（56）。
4. `format:check` 已恢复并进 CI（第 7 批）；新增文件直接按 Prettier 落盘即可。

## 不做的事

- 不引入 TypeScript 或打包器；当前零构建是明确取舍。
- 不做全仓类型检查：`src/types.js` 的 JSDoc 只描述跨模块结构，由
  `test/types.test.js` 守住「引用能解析、`PublicRun` 字段不漂移」；单个函数
  内部不追求逐行类型注释。
- 不为拆而拆：`task-graph/`、`audit/`、`artifacts/`、`storage/`、
  `mcp-permissions.js` 等边界清楚的部分保持不动。`task-graph/executor.js`
  的内层箭头复杂度 60 因此作为白名单保留，不计入「≤ 40」门禁。
- 不把安全边界（Host/Origin/令牌/请求体限制）分散到各路由模块。
