# 代码质量基线（Batch 0）

基线提交：`162c98b`。这一批只建立**可见、可重复、不会阻断开发**的检查，
不改变任何业务逻辑，也不做全仓格式化。

## 工具与入口

| 命令 | 作用 | 当前是否阻断 |
| --- | --- | --- |
| `npm run lint` | ESLint 9 + 复杂度/文件长度规则 | 否：0 error，160 warning |
| `npm run lint:strict` | 同上，`--max-warnings 0` | 是：留给存量清完后的门禁 |
| `npm run deps:check` | dependency-cruiser 循环依赖检查 | 是：当前 0 个环 |
| `npm run format` | Prettier 写入 | — |
| `npm run format:check` | Prettier 只检查 | 暂不接 CI：195 个旧文件未格式化 |

代码质量作业只运行 `lint` 与 `deps:check`：前者报告 warning 但不失败，后者在
出现循环依赖时失败；单测、浏览器 E2E 与严格视觉审计由各自作业负责。等存量
warning 降下来，再把 `lint:strict` 接进门禁。

## 当前基线

### ESLint

- 0 error / 160 warning。
- 主要规则分布：
  - `complexity`：102
  - `no-unused-vars`：23
  - `max-lines-per-function`：20
  - `max-lines`：15
- 告警最集中的文件：
  - `src/orchestrator.js`（16）
  - `public/app.js`（15）
  - `src/bridge.js`（10）
  - `public/workflows.js`（9）
  - `src/workflows/schema.js`（7）

`complexity > 25`、函数超过 200 行、文件超过 800 行都先记为 warning。
这些数字就是后续拆分的验收刻度：只允许下降，不允许新增。

### 循环依赖

- 122 个模块、392 条依赖、0 个环。
- 规则已设为 `error`：新增环会让 `deps:check` 直接失败。

### 格式化

- Prettier 已配置（单引号、分号、110 列、保留现有换行符）。
- 全仓仍有 195 个文件未格式化。**不做一次性全仓格式化**：会制造数千行
  与业务无关的 diff，掩盖真正的结构改动。后续每拆一个模块，就顺手把该
  模块格式化，逐步缩小范围；`format:check` 暂不接 CI。

## 收紧顺序

1. 新增/拆出的文件必须通过 `format:check` 与 `lint`。
2. 每完成一个结构批次，把对应文件的 `complexity` / `max-lines` 告警清零。
3. 存量 warning 降到 0 后，CI 改用 `lint:strict`。
4. 最后再把 `format:check` 接入 CI，完成全仓格式化。

## 不做的事

- 不引入 TypeScript 或打包器；当前零构建是明确取舍。
- 不为拆而拆：`task-graph/`、`audit/`、`artifacts/`、`storage/`、
  `mcp-permissions.js` 等边界清楚的部分保持不动。
- 不把安全边界（Host/Origin/令牌/请求体限制）分散到各路由模块。
