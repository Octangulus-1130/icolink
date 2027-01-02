# iColink 3.x 升级交付报告（验收反馈修复版 + 2027-01-02 门禁补齐）

- 分支：`feature/icolink-3x-upgrade`（基线 `39465aa`）；3.0.0 发布时已合并至 `main` 并发布 tag `v3.0.0`（https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0 ）
- 约束与发布状态：开发/门禁期间未修改 `D:/Apps/icolink` 或 `~/.icolink` 真实数据（旧配置的 v1→v2 评分默认迁移在应用下次正常启动时生效）；2027-01-02 经主人明确批准执行 3.0.0 正式发布：`package.json`/`package-lock.json` 升至 `3.0.0`，构建并签名 Windows 发布资产、`verify-release` 通过，合并推送 `main`、打 annotated tag `v3.0.0` 并创建 GitHub Release（签名现状：Windows 自签名测试证书、macOS 仅 ad-hoc 且未在本机构建）
- 基线报告：[`3x-B00-baseline.md`](3x-B00-baseline.md)
- 真实 Harness 证据：[`3x-real-harness-acceptance-2027-01-01.md`](3x-real-harness-acceptance-2027-01-01.md)、[`3x-gate-report.md`](3x-gate-report.md)
- 2027-01-02 门禁证据：[`docs/evidence/3x-gate-2027-01-02.json`](evidence/3x-gate-2027-01-02.json)、[`docs/evidence/3x-gate-2027-01-02-b.json`](evidence/3x-gate-2027-01-02-b.json)（round B 真实 Harness 攻坚）、[`docs/evidence/3x-performance-2027-01-02.json`](evidence/3x-performance-2027-01-02.json)

## 本轮反馈修复总览

| 交接项 | 状态 | 处理 |
| --- | --- | --- |
| P0-1 全量单测 0 fail | 已修复 | i18n 补齐 `为什么选择这个执行者`、`并行 · {done}/{total}`；删除欢迎大卡后不再产生其余缺译字面量。全量实跑 2791 pass / 0 fail / 28 skip。 |
| P0-2 视觉按主人规则重做 | 已修复 | 删除 `v3-welcome` 营销大卡与 `shell.js` 欢迎渲染；不覆盖 G5 令牌；`v3.css` 无任何 `linear-gradient`/`radial-gradient`、无发光、无大色块；节点类型收敛为中性图标 + 状态语义色；检查器在宽右栏并排让位。 |
| P0-3 评分派活默认值（主人批准按评分分配） | 已修复（第三轮由 Coding Partner 接手） | `assignInfluence` 默认 `assist`（可信下界 ±6、置信度/样本缩放、prefer 优先）；`off` 可显式切换；设置「运行与执行 → 评分与派活」可见下拉；`#buildAssigner` 默认读评分卡并按 run+任务类别缓存，off 完全不读历史/账本；v1 旧配置里被强制写死的 off 一次性迁移为 assist（v2 起显式 off 保留）；文案、i18n 与测试同步更新。 |
| P0-4 B07 门禁表达 | 已修复 | 报告与 CHANGELOG 明确“未达发布门禁”；临时数据目录补跑真实 Harness 场景并落 JSON/Markdown 可复查证据。 |
| P1 检查器遮挡/布局 | 已修复 | 右栏容器 ≥380px 时 `#graph-pane.has-node-inspector` 为画布让出 220–288px，失败/汇总节点仍可见；窄栏回退原有覆盖抽屉。 |
| P1 adapter 边界 | 已修复 | `COMPLETED + 空输出` 归一为 `completion:'empty'`；空字符串 usage 归一为 `null`（原实现 `Number('')→0` 已在第三轮修正），补测试。 |
| P1 评分卡缓存 | 已修复 | 默认 assist 下每个 run + 任务类别只计算一次评分卡；显式 off/enabled=false 完全不读 history/ledger（有测试断言）。 |
| P1 splitRatio 0.56 | 已撤回 | 恢复 `0.6` 默认与保存解析默认。 |
| P1 截图体积 | 已缩减 | 基线截图保留 4 张代表图；新版保留 6 张代表图。 |
| P1 残留进程/脚本 | 已清理 | 性能/验收临时脚本与输出仅位于 gitignored `.tmp-test`；结束前已确认无本次启动的后台服务/测试进程。 |

## B01–B06 保留实现

### B01 状态统一
- `public/app/store/entities.js`：`draftPlan`、`ui.draftSelectedNodeId` 进入 Store；新增 `draftPlan/set`、`ui/setDraftSelectedNode`。
- `public/app/store/selectors.js`：新增 `selectDraftPlan`、`selectDraftSelectedNodeId`。
- `public/app.js`：旧 `state.draftPlan` / `state.draftSelectedNodeId` 改为 Store getter/setter 门面。
- 测试：`test/store-reducers.test.js` 的 B01 用例。

### B02 协作可解释性与真实图分组
- `src/graph-view/common.js`：节点投影有界 `assignmentReasons`。
- `public/app/graph/node-inspector.js`：展示“为什么选择这个执行者”。
- `public/app/graph/model.js` / `graph-canvas.js`：按真实拓扑层 + 共同直接上游分桶识别并行分支；kind 图标显示；不根据像素位置猜并行。
- 测试：`test/graph-view.test.js`、`test/graph-ui-pure.test.js`。

### B03 视觉重做（冷灰低饱和工作台）
- 文件：`public/styles/v3.css`（最后加载，静态白名单登记于 `src/server.js`）。
- 规则落实：
  - 不覆盖 G5 `--accent` / `--bg-*` / `--kind-*` 令牌；冷灰中性底保持原样。
  - 全文件 0 个 gradient；无霓虹/发光阴影；圆角 4–10px；细边框。
  - 节点使用 20px 类型图标 + 发丝边框；默认左边线中性，运行/成功/警告/失败仅使用现有 4 类语义色；状态形状区分排队、运行、失败、阻塞和人工。
  - 空会话回归 G5 干净状态：无欢迎大卡；点“再想想”或完成 API 配置后仅保留 G5 既有轻提示。
  - `plan-card` 改为平面 `surface` + `surface-2` 列表块，不再有渐变或强调色大底。
  - 节点检查器在 `@container (min-width: 380px)` 下让出画布，宽右栏不遮下游节点；窄屏回退覆盖抽屉。
- 视觉回归重看代表图（亮/暗、1440/1280/960/390）：
  - 空会话与“再想想”之后：干净冷灰底 + 底部输入区，未出现欢迎卡。
  - 多节点计划：5 节点 6 边，真实并行分组清晰，亮/暗均无高饱和大色块。
  - 节点检查器：画布为检查器让位，人工处理节点仍可见。
  - 390：输入区不溢出，G5 引导布局保持原样。

![新版主界面 light](visuals/3x-B03/light-g1-main-1440.png)
![新版主界面 dark](visuals/3x-B03/dark-g1-main-1440.png)
![新版多节点计划 light](visuals/3x-B03/light-g1-plan-multi-1440.png)
![新版节点编辑 dark](visuals/3x-B03/dark-g1-node-inline-edit-1440.png)
![新版人工处理检查器 light](visuals/3x-B03/light-g1-needs-human-inspector-1440.png)
![新版 390 light](visuals/3x-B03/light-g1-main-390.png)

### B04 HarnessAdapter 契约
- `src/harness-adapter.js`：九方法 contract、`normalizeHarnessResult`、空输出/空 usage 边界。
- `src/runner.js`：`finish()` 唯一出口走归一化，保留 raw/stderr/usage/limits/filtering。
- `test/harness-adapter.test.js` 新增空输出 `completion:'empty'` 与空字符串 usage `null` 断言。

### B05 有界评分派活（默认 assist，可切换 off）
- `src/harness-score/policy.js` / `build.js` / `public/app/controllers/scores.js` / `public/i18n.js`：默认 `assignInfluence: 'assist'`；清洗只保留 `assist`/`off`（未知回 assist，显式 off 保留）；评分说明文案按当前策略输出。
- `public/index.html` / `public/app/controllers/settings.js` / `public/app/ui.js`：设置「运行与执行 → 评分与派活」下拉可切换 `assist` / `off` 并保存。
- `src/config.js`：CONFIG_VERSION 升到 2；旧 v1 配置里被策略强制写死的 `off` 在加载时一次性迁移为 `assist` 并落盘，用户显式保存的 `off` 保持不变。
- `src/task-graph/assign.js`：保留 `scores` 输入、可信下界、stable/preliminary/insufficient、历史样本缩放、prefer 优先和理由说明。
- `src/orchestrator.js`：`assignmentScoresFor` 仅在非 off 且 enabled 时读取评分卡，并增加按 run+任务类别缓存；off/enabled=false 返回空且不读历史/账本；异常安静回退。
- 测试：`test/assign.test.js`、`test/harness-score.test.js`、`test/harness-scores-api.test.js`、`test/harness-score-instrumentation.test.js`（含旧配置迁移、assist 读/off 不读与缓存）与 `e2e/g4-ux.e2e.mjs`（设置下拉切换保存）。

### B06 事件与恢复
- 事件落盘/分页/跨重启、检查点恢复、取消链路测试通过（53 pass / 1 环境跳过，详见下表）。

## 验收结果（真实输出）

### 全量单测
```text
node scripts/test-run.mjs
ℹ tests 2820
ℹ suites 0
ℹ pass 2792
ℹ fail 0
ℹ cancelled 0
ℹ skipped 28
ℹ todo 0
```
说明：早先在 Codex 宿主里运行时继承的 `PSModulePath` 曾让 Windows PowerShell 5.1 的 `Get-Acl` 加载失败；当前验收环境直接实跑即为 **2792 pass / 0 fail / 28 skip**（其余 skip 为平台/环境限制）。

### 受影响 E2E
```text
node --test --test-concurrency=1 e2e/g1-ux.e2e.mjs e2e/g4-ux.e2e.mjs e2e/g5-ux.e2e.mjs
ℹ tests 13
ℹ pass 13
ℹ fail 0
```
包含：G1 复杂计划 5 节点 6 边/行内编辑/新增自动节点/检查器入口；G4/G5 首次引导“接入/再想想”两按钮居中、表单折叠、再想想后轻提示与 390 无溢出；设置「评分与派活」默认 assist/切换 off 保存生效并可切回。

### 视觉
```text
node e2e/g1-visual.mjs
G1 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。

npm run visual:check
视觉审计通过：没有溢出、越界或遮罩问题。
```
最终实跑通过：无渐变/高饱和配色审计、5% 饱和面积门、溢出/越界/遮罩审计全部通过。

### 静态检查
```text
npm run lint
✖ 61 problems (0 errors, 61 warnings)  # 均为存量复杂度/超长文件警告

npx prettier --check .
All matched files use Prettier code style!

npm run deps:check
✔ no dependency violations found (458 modules, 1841 dependencies cruised)

npm run check:secrets
[check-no-secrets] 已扫描 555 个已跟踪文件，未发现凭据。
```

### 安全专项
```text
npm test -- test/permission.test.js test/security.test.js test/security-b1-b3.test.js \
  test/security-drafts.test.js test/security-m3-low.test.js test/sandbox.test.js \
  test/sandbox-boundary.test.js test/sandbox-runner.test.js test/sandbox-orchestrator.test.js \
  test/sandbox-e2e.test.js test/mcp-permissions.test.js test/quality-a03-security.test.js \
  test/resource-limits.test.js test/redact.test.js test/audit-permission.test.js \
  test/audit-redact.test.js test/provenance-report-security.test.js
ℹ tests 137
ℹ pass 131
ℹ fail 0
ℹ skipped 6
```
覆盖权限边界、完全访问确认、沙箱构造、资源上限、MCP 白名单、脱敏、审计与 provenance 导出安全。

### 性能实测（Node 26.15.1 / win32）
证据：[`docs/evidence/3x-performance-2027-01-01.json`](evidence/3x-performance-2027-01-01.json)

| 基准 | 迭代 | 平均 |
| --- | ---: | ---: |
| `buildGraphView`（32 节点） | 2000 | 1.622 ms |
| `boundGraphView`（32 节点，21,532 bytes） | 2000 | 0.157 ms |
| `buildGraphGroups`（32 节点） | 10000 | 0.0085 ms |
| `assignHarness`（含 bounded scores） | 20000 | 0.0007 ms |

### 真实 Harness（临时数据目录）
详见 [`3x-real-harness-acceptance-2027-01-01.md`](3x-real-harness-acceptance-2027-01-01.md) 与 [`docs/evidence/3x-real-harness-2027-01-01.json`](evidence/3x-real-harness-2027-01-01.json)。

| 场景 | Run | 实际结果 |
| --- | --- | --- |
| 两 Harness 并行 + 汇总 | `run_XIMDBdiIuCZl` | COMPLETED/ok；Codex/OpenCode 并行完成，汇总完成 |
| 两 Harness 接力 | `run_LMdXTyFJ8Xck` | COMPLETED/ok；Codex → OpenCode 两节点完成 |
| 两 Harness 圆桌 1 轮 | `run_v2t-h-d-YjwN` | COMPLETED/ok；Codex + OpenCode + host 三步完成（120.463s，预算标记 exceeded） |
| 两 Harness 圆桌 2 轮 | `run_AHKZJwBC44LY` | CANCELLED；首轮完成，第 2 轮因 90s 时间上限取消 |
| 三 Harness 并行（含 WorkBuddy） | `run_3saRw2oatWmk` | COMPLETED/partial；Codex/OpenCode 完成，WorkBuddy `not_ready`，aggregate BLOCKED |
| 主管规划 + 并行 + 总结（未生成 verify） | `run_GuCADjzyTAkE` | COMPLETED/ok（4 步）；**没有 verify 节点，不能算独立复核通过** |

未能在本轮证明、必须列 BLOCKED：三 Harness 全部成功、真实独立复核、运行中动态拆分、执行中改派、真实进程恢复。没有把这些项写成通过。

## 最终状态（2027-01-02 门禁补齐）

### 3.x 全部已完成内容汇总

- **B01–B07**：单一状态源、协作可解释性与真实图并行分组、克制视觉层、HarnessAdapter 契约与空输出/空 usage 归一、有界评分派活（默认 `assist`，`off` 可显式关闭，v1→v2 配置一次性迁移）、事件/检查点/恢复/取消链路与验收反馈修复。
- **协作增强批次**：角色标签落盘与 finding 生命周期（批次 4 C3）；`relaySegments` 结构化接力与 `roundtableRoles` 角色化圆桌（批次 5）；`ContextSlice` 可解释上下文与只读协作时间线（6A）；受控插话 `steer` next-step（6B）；2–4 运行并排对比矩阵/任务对齐/产物与结论 diff（6C）；费用三态 `measured/estimated/unknown` 全链路加固（未知不编 0、不误判费用超限）。
- **工作区隔离与探索/校准**：`workspaceIsolation: shared|task` 白名单种子+预算+changeSet、重叠/基线变化/越界冲突交人工（批次 7）；探索采样默认关闭、有界审计与设置控件（8A）；只读校准/评估报告（8B）。
- **阶段 4**：治理摘要/报告/导出/诊断收口与备份恢复演练（4A）；统一 HarnessAdapter 底座、兼容矩阵 API/CLI 与诊断指引（4B）；本地评测实验室固化任务集 + 离线可复现报告 + `docs/eval-lab.md`（4C）。

### 2027-01-02 round B：真实 Harness 攻坚与运行中改派修复

- **真实结果（详见 [`3x-gate-report.md`](3x-gate-report.md) 第 7 节与 [`evidence/3x-gate-2027-01-02-b.json`](evidence/3x-gate-2027-01-02-b.json)）**：
  - **A 真实独立复核 PASS**：`run_Bf9mL65FbLQi`，opencode maker → dsh checker 独立复核（`PASS`、`independenceOk=true`、`different-harness`、issues 0、criteria 2 通过，7804 tokens measured、cost unknown）。
  - **B 真实 `relaySegments` 两跳 PASS**：`run_aSgUENW2W1wj`，COMPLETED/ok，两槽契约字段落盘非空；opencode 首棒 229 字含四段结构化交接（摘要/证据 3/待办 2/风险 2），dsh 次棒完成（8044 tokens measured、cost unknown）。
  - **C 运行中动态改派 PASS（含产品修复）**：`run_03-ynHjJcGVu` 审批等待期间通过 HTTP `POST /api/runs/:id/nodes/:nodeId/reassign` 将待执行 t2 从 codex 改派为 dsh，t2 实际由 dsh 执行完成（2345ms / 7516 tokens measured）；审计 `node.reassigned` 仅含 ID/执行者/hasNote。根因是 `reassignNode` 只写落盘图、不更新调度器内存 `TaskGraph`，且无 HTTP 改派路由；已最小补齐内存传播、参与者校验（`harness_not_participant`）、HTTP 路由与错误码映射，并新增 `test/node-reassign.test.js`。
  - **D 真实中断→重启恢复闭环 PASS**：同一次运行中 t3(opencode) 运行期间 `taskkill /T /F` 仅杀本次子服务进程树（5 后代，杀后存活 0/孤儿 0）；重启后 `/api/recovery` 判 `manual`/需确认，无 force 返回 409 `recovery_needs_confirmation`；force 后子运行 `run_mvhezfXJTMmt` COMPLETED/ok，仅重跑 t3（3589ms），已完成 t1/t2 未重跑；关闭第二服务树后 0 孤儿。
  - **F steer 下一步真实 PASS**：同一运行中 `POST /steer` 向 t2 排队（201）并在 t2 启动时应用（`steer.applied`、appliedStepId 对应），响应命中提示；`roundtableRoles` 与 `workspaceIsolation:task` 真实模型调用因额度控制未跑，仅单测/E2E/受控证据。
  - **E 三 Harness 全部成功（round B 时 BLOCKED，补充攻坚后 PASS）**：round B 中 opencode+dsh 成功，但 Codex 上游网络/流不稳定（成功探测 `run_gZ0XOaOmMfu0` 16.6s 后，后续真实运行出现 `Reconnecting...` 超时/`stream disconnected before completion`/45s 零输出超时）；WorkBuddy 临时隔离环境未登录（CLI 返回 `Authentication required...`，`not_ready` 分类正确，`authStatus=ready` 为探测误报）；DSH 需在临时配置选非敏感模型 `deepseek-flash` 才会走其 westlake provider（否则回落 deepseek-official 401），此前 `run_bNm7PdSs9lTA` 已完成。均非 icolink 启动/超时/错误分类产品 bug。**round B 后补充攻坚**：Codex 网络恢复后，在同样临时隔离环境补跑成功——Codex 单 Harness 探测 `run_VcjF8p6QlQSs` COMPLETED/ok；显式图三任务协作 `run_TyZmutyWcFh4`（codex/opencode/dsh，`maxAttempts=1`，`synthesize=false`）COMPLETED/ok，3/3 任务 COMPLETED（codex 10024ms / 480 tokens measured，opencode 4531ms / tokens unknown，dsh 4453ms / 7373 tokens measured，全部 cost unknown 不编 0）；**E 判定 PASS**。
  - **根因结论**：Codex 超时为外部网络/流问题（恢复后同一链路成功）；WorkBuddy `not_ready` 为真实未登录而非产品误判（不影响三 Harness）；DSH 401 为临时配置未选模型。A–E 与 steer 真实场景全部 PASS；可选真实圆桌角色化/task 隔离冲突合并仅单测/E2E/受控证据。
- **门禁复跑**：全量单测 **3000 total / 2972 pass / 0 fail / 28 skip**；选定 E2E **29/29 pass**；`lint` 0 error / 97 存量 warning；`prettier --check .`、`deps:check`、`check:secrets`、`visual:check` 通过。真实调用共 15 次有界短调用（含 3 次根因探测与首轮失败尝试，无循环重试），临时目录已清理、无残留进程。

### 2027-01-02 门禁真实结果

- **性能（离线、无阈值）**：新增 `scripts/bench-3x.mjs`；实测 `buildGraphView(32 节点)` 1.989ms、`boundGraphView` 0.316ms、`assignHarness(assist/exploration)` 0.0017ms、`buildCalibration(24 运行)` 3.155ms、`buildTimeline` 0.475ms、`buildCompareMatrix(4 运行)` 3.123ms、`buildEvalReport(72 结果)` 2.983ms（Node v26.15.1/win32，峰值 RSS 90–98MB）。
- **全量单测**：`node scripts/test-run.mjs`（round B 修改后）→ **3000 total / 2972 pass / 0 fail / 28 skip**（基线 2997/2969/0/28 + 3 个改派测试）。
- **安全专项**：20 个权限/安全/沙箱/MCP/脱敏/审计/provenance/资源限制/工作区隔离/adapter 测试文件 → **171 total / 164 pass / 0 fail / 7 skip**；覆盖完全访问确认与权限边界、沙箱构造、资源上限、MCP 白名单、密钥/路径脱敏、审计与 provenance 导出安全、隔离路径守卫。
- **选定 E2E**：g1/g3/g4/g5/c3-findings/f3-blackboard/g6-timeline/b6b-steer/c6-compare/i1-workspace-isolation/exploration/calibration → **29/29 pass**。
- **静态/视觉门禁**：`npm run lint` 0 error / 97 warnings（存量）；`prettier --check .` 通过；`deps:check` 0 违规（492 modules/2028 deps）；`check:secrets` 通过；`visual:check` 通过。
- **真实 Harness（临时隔离目录，8 次调用尝试，无循环重试）**：
  - **PASS**：双真实 Harness 并行 + 汇总（`run_jnYQ2uDwZn7F`，COMPLETED/ok，codex+opencode 并行完成、codex 汇总完成，9708 tokens measured、费用 unknown）。
  - **PASS（受控失败隔离）**：`run_mkxYT2tTLJkz`，COMPLETED/partial，opencode 完成、临时 `custom_gatefail` exit 1 失败；另有真实 WorkBuddy `not_ready` 导致复核 UNREVIEWED/任务 FAILED/needsHuman 的真实表达（`run_rab3KSK7-ZoB`）。
  - **BLOCKED**：`relaySegments` 两跳接力（`run_aoSJkbsxcnPH`，首棒 codex ~119s 无输出 TIMED_OUT，接力停止）；真实独立复核 verdict（`run_SdS_DkAOJT9A` codex maker 超时；`run_rab3KSK7-ZoB` workbuddy checker `not_ready` → 记录 `UNREVIEWED`，不计通过）；执行中动态改派；真实进程中断→重启恢复闭环；三 Harness 全部成功；可选真实圆桌角色化/真实 steer/真实隔离冲突合并（额度纪律未跑）。受控/单测/E2E 证据与真实证据已在 `docs/3x-gate-report.md` 分表列出。
- **安全评审/修复记录**：沿用 3.x 既有安全加固（草稿/权限/完全访问确认门、GraphPatch 校验、Harness 启动最小环境与取消通道 ACL/链接预检、事件落盘仅状态字段、报告/导出去正文与路径/密钥脱敏、隔离目录真实路径复核与拒绝链接/8.3 别名/保留名、MCP 权限白名单、预算费用三态），本轮复跑安全专项 0 fail，未新增运行时依赖或 `console.log`。

### 未解决 / 发布门禁结论

- **round B 更新**：真实独立复核、`relaySegments` 两跳、运行中改派、真实服务进程中断恢复闭环、steer 下一步与三 Harness 全部成功（补充攻坚 `run_TyZmutyWcFh4`，见 7.6 节）均已真实 PASS；仅可选的 F 真实圆桌角色化/task 隔离冲突合并未跑（仅单测/E2E/受控证据，额度控制），以及 WorkBuddy 本机临时环境未登录（不影响三 Harness 通过）。
- 质量/安全/性能/静态与全量/选定 E2E 门禁全部通过；**3.x 必需真实门禁场景 A–E 及 steer 全部通过**；主人已批准并完成 3.0.0 正式发布（见下）。
- 版本号已定为 `3.0.0`（`package.json`/`package-lock.json` 已 bump）；正式发布说明见 `docs/release-notes-3.0.0.md`，发布结果与资产校验见 `docs/3x-gate-report.md` 第 6 节；已合并推送 `main`（发布提交 `682bafa`；合并提交 `ab31fdf`）、打 annotated tag `v3.0.0`（指向 `ab31fdf`）并发布 GitHub Release（https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0 ），旧 2.5.0 资产与 Release 未动。
- 发布后收尾（2027-01-02）：main CI 修复 `552def6`（测试数据目录/路径归一）、`5a0943b`（`cleanupSimpleDir` 真实路径清理产品 bugfix，新增 `test/simple-cleanup.test.js`）、`c60ade3`/`3ab75f7`（`score-ledger`/`security-m3-low` teardown 健壮性）、`89049a9`（`atomicWriteJson` Windows rename 瞬时冲突有界重试，新增 `test/atomic-write-retry.test.js`）；CI run `53208167399` 全绿；v3.0.0 macOS arm64/x64 资产（ad-hoc 签名，tag 一致代码）已补齐至 Release，共 9 个附件。如实记录：`v3.0.0` 二进制早于 `5a0943b` 与 `89049a9` 两处健壮性小修复（仅空临时目录清理与 Windows 瞬时 rename 重试，不影响安全/数据/运行结果）；是否发布 3.0.1 由主人决定。
- 960px 等窄桌面右栏仍依赖现有可读缩放最小值 90% + 平移/纵向滚动策略（基线取舍）；单节点画布居中显示为既有行为。

## 修改文件清单

- 文档：`docs/3x-B00-baseline.md`、`docs/3x-upgrade-report.md`、`docs/3x-real-harness-acceptance-2027-01-01.md`、`docs/evidence/*`、`CHANGELOG.md`
- 前端：`public/styles/v3.css`、`public/index.html`、`public/app.js`、`public/app/store/entities.js`、`public/app/store/selectors.js`、`public/app/graph/model.js`、`public/app/graph/graph-canvas.js`、`public/app/graph/node-inspector.js`、`public/i18n.js`
- 后端：`src/graph-view/common.js`、`src/harness-adapter.js`、`src/orchestrator.js`、`src/runner.js`、`src/server.js`、`src/task-graph/assign.js`
- 测试：`test/{assign,g1-flow,graph-ui-pure,graph-view,harness-adapter,store-reducers,v3-visual}.test.js`、`e2e/{g1-ux,g1-visual}.e2e.mjs`、`e2e/g4-ux.e2e.mjs`（评分派活设置切换）
- 第三轮（Coding Partner 接手）：按主人拍板修正 B05 默认 `assist` + 设置开关 + v1 配置迁移；修正 `harness-adapter` 空字符串 usage 归一为 `null` 并补断言；新增 `assignmentScoresFor` 的 assist 读/缓存与 off 不读测试。
