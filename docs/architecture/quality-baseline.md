# 代码质量基线（Batch 0）与当前刻度

基线提交：`162c98b`，检查建立于 `09fc781`。这一批只建立**可见、可重复、
不会阻断开发**的检查，不改变任何业务逻辑，也不做全仓格式化。

本文保留"基线快照"与"当前读数"两组数字；结构治理的结论、偏差与剩余工作见
[`refactor-plan.md`](./refactor-plan.md)。下文"基线"指 `09fc781`，"当前"指
2026-12-12 收尾后的 `main`。

## 工具与入口

| 命令 | 作用 | 当前是否阻断 |
| --- | --- | --- |
| `npm run lint` | ESLint 9 + 复杂度/文件长度规则 | 否：0 error，基线 160 → 当前 87 warning |
| `npm run lint:strict` | 同上，`--max-warnings 0` | 是：留给存量清完后的门禁 |
| `npm run deps:check` | dependency-cruiser 循环依赖检查 | 是：0 个环（基线 122 模块 → 当前 225） |
| `npm run format` | Prettier 写入 | —（手工用；`format:check` 脚本已恢复但不进 CI） |

代码质量作业只运行 `lint` 与 `deps:check`：前者报告 warning 但不失败，后者在
出现循环依赖时失败；单测、浏览器 E2E 与严格视觉审计由各自作业负责。等存量
warning 降下来，再把 `lint:strict` 接进门禁。

## 基线快照（`09fc781`）

### ESLint

- 基线 0 error / 160 warning；当前 0 error / **87** warning。
- 基线规则分布（`→` 后为当前值）：
  - `complexity`：102 → **73**
  - `no-unused-vars`：23 → **0**
  - `max-lines-per-function`：20 → 7
  - `max-lines`：15 → 7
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

- 基线 122 个模块 / 392 条依赖 / 0 个环；当前 **225 模块 / 713 条依赖 / 0 环**。
- 规则已设为 `error`：新增环会让 `deps:check` 直接失败。

### 格式化

- Prettier 已配置（单引号、分号、110 列、保留现有换行符）。
- 全仓仍有 192 个文件未格式化。试过一次 `npm run format`：190 个文件、
  +17,414 / −8,613 行，并让 `test/i18n.test.js` 当场变红——`index.html` 288 条、
  `public/` 模块 102 条文案没有英文映射，此前被引号风格挡住了扫描。
- 结论：**不接全仓格式化**。第 1 批把 `format:check` 脚本加回了
  `package.json`（逐文件自查用），但不进 CI；`format` 保留为手工工具，
  新文件用 `npx prettier --check <file>` 自查。
- 要恢复门禁，顺序不能反：补英文映射 → 单开一个纯格式提交 → 再进 CI。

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
4. `format:check` 不恢复，除非上面"格式化"的三步走完。

## 不做的事

- 不引入 TypeScript 或打包器；当前零构建是明确取舍。
- 不做全仓类型检查：`src/types.js` 的 JSDoc 只描述跨模块结构，由
  `test/types.test.js` 守住「引用能解析、`PublicRun` 字段不漂移」；单个函数
  内部不追求逐行类型注释。
- 不为拆而拆：`task-graph/`、`audit/`、`artifacts/`、`storage/`、
  `mcp-permissions.js` 等边界清楚的部分保持不动。`task-graph/executor.js`
  的内层箭头复杂度 60 因此作为白名单保留，不计入「≤ 40」门禁。
- 不把安全边界（Host/Origin/令牌/请求体限制）分散到各路由模块。
