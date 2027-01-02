# 变更记录

版本号只有 `package.json` 一处是真值；这个文件记录每个版本**面向用户**的变化，
不记录内部重构的细节（那些在 git 历史里）。

## 3.0.0

2027-01-02

iColink 3.0.0 正式版按 B00–B07 顺序推进并完成验收反馈修复、协作增强批次、阶段 4A–4C、2027-01-02 门禁补齐与真实 Harness 攻坚；`package.json` / `package-lock.json` 已升至 `3.0.0`，随 `v3.0.0` 发布。签名与公证现状未变（Windows 仅自签名测试证书、macOS 仅 ad-hoc、无 Developer ID 签名与公证）：

- **B00 基线**：完成架构/数据流/执行时序、能力与风险盘点，保存 3.x 升级前代表视觉基线。
- **B01 单一状态源**：计划卡 `draftPlan` 与草稿选中节点进入前端 Store，旧 `state` 通过兼容门面共用同一份权威状态。
- **B02 协作可解释性**：GraphView 投影真实 `assignmentReasons`，节点检查器展示“为什么选择这个执行者”；显式图/草稿按拓扑层 + 共同直接上游识别并行分支分组。
- **B03 克制视觉层**：按主人规则重做为冷灰中性底 + 单个低饱和冷强调色 + 语义状态色；无渐变、无发光、无营销欢迎大卡，保留 G5 首次引导与空会话干净状态；画布使用类型图标/发丝边框/真实并行分组，右栏足够宽时节点检查器并排让位。
- **B04 Harness 结果契约**：新增 `harness-adapter.js` 九方法 contract；runner 唯一出口归一化结果并区分完整/部分/空输出/超时/取消，空串 usage 归一为未知 `null`，保留 raw/stderr/limits。
- **B05 有界评分派活**：`assignInfluence` 默认 `assist`（可信下界 ±6、insufficient 不加分、preliminary 轻权、stable 全权、历史完成率样本缩放、prefer 优先、派活理由含实证下界/置信度/样本数）；`off` 可显式关闭。设置「运行与执行 → 评分与派活」可直接切换；`#buildAssigner` 默认读取评分卡并按运行/任务类别缓存，off 时完全不读历史/账本；v1 旧配置里被强制写死的 off 一次性迁移为 assist，v2 起显式保存的 off 原样保留。
- **批次 4 剩余（C3）**：角色标签落盘（复核 checker、汇总 synthesizer、主管 lead，旧记录只读兼容推断不反写），确定性质量规则显式标为 `verifier=rule-checks`（不伪装 Harness）；复核 finding 跨修订生命周期（open/fixed/verified/reopened/accepted-risk/waived/needsHuman/rejectedNeedHuman，支持显式 issue id 与保守描述 hash 匹配、每版≤8 条有界、旧 `issues` 兼容、同步知识交接 `review_finding`）；`GET/POST /api/runs/:id/findings` 只读投影与人工「标记已处理/接受风险」（写审计与运行级 `findingDecisions`，不改写原 review；CLI `runs show` 摘要计数）；节点检查器/黑板摘要展示 finding 状态与人工操作；评分卡/解释新增 checker 离线参考指标（有效 finding/漏检事件，旧记录未知，不参与综合分与排序）。
- **批次 5**：新增协作输入契约 `relaySegments`（接力每槽职责/目标/交付/边界/交接契约，≤8 槽；上一棒只给有界结构化交接，不再传 12k 全文；省 `harnessId` 时用能力画像+assist 评分自动选人并记理由，无画像/无候选明确 400）与 `roundtableRoles`（圆桌角色/stance/focus，每轮注入角色化评审与结构化 finding/vote 解析落盘；旧请求完全兼容）；模板预演对留空执行者给出「自动分配」建议 + 可展开理由，模板 `requiredCapabilities` 并入节点能力需求、`domain` 作为任务类型/评分桶上下文；分支对话框新增默认折叠的高级分工/角色编辑（冷灰低饱和、390 不溢出、中英映射齐全）。
- **批次 6A**：新增 `ContextSlice` 可解释上下文（`src/context-slice.js`：maker/checker/verifier/synthesizer 角色配方、预算硬上限 400k、脱敏有界摘要、稳定 hash；已接入主管任务执行与复核的步骤 context，节点检查器上下文页签显示「这一步实际看到了什么」及省略原因，旧记录兼容）；新增只读协作时间线 `GET /api/runs/:id/timeline`（分页有界、项目范围/限流校验、无正文/路径/密钥，派生角色/轮次/等待原因/复核结论/finding 统计/当前阶段）；补齐 `assignment.decided` 与 `review.finding` 事件及审计映射（只代码/ID/计数，200 条事件窗口不变）；运行详情新增默认折叠、按需加载的协作时间线。
- **批次 6B**：新增受控插话/纠偏 `POST/GET /api/runs/:id/steer`（next-step 模式、脱敏限长≤2000、`steerLog` 有界≤20、终态/跨进程所有权/项目范围校验、错误码与 i18n 补齐）；主管/任务/接力/圆桌/广播/汇总开始前检查点消费并注入 `## 用户插话（优先遵守）`（被 `fitPromptForArgv` 超长时优先保留），运行结束/取消/followup 时未消费项收口为 discarded/expired；审计 `steer.queued/steer.applied` 与 run.events 只记 ID/目标/字符数不写正文；运行中视图新增默认折叠的「插话（下一步生效）」轻入口与排队/已应用记录，与 H2 追问协调不重复注入。
- **批次 6C**：新增多运行并排对比 `GET /api/runs/compare?ids=a,b,c[,d]`（去重保序 2–4 条、只读限流/项目范围/可读性校验、错误码与 i18n 补齐；旧两两对比 API 不变）：运行矩阵（状态/耗时/步骤/任务/失败分类/质量/复核通过率/token 与费用三态/finding 统计/结论摘要）、按任务/步骤对齐（最多 32 行、产物 hash 列表）、产物清单 diff（仅相对路径+sha256，不读内容）、结论 diff（脱敏有界+截断标记）、同题族推荐（仅 id 与元数据）；CLI `icolink runs compare` 新增 `--ids`/`--matrix` 并保留旧两两用法；UI 运行「更多 → 对比运行」弹窗支持 2–4 多选、并排矩阵、任务对齐与默认折叠的产物/结论差异、同题族一键加入、截断提示与 390 不溢出（冷灰低饱和，默认层不显示内部运行 ID/原始长哈希）。
- **费用/计价未知口径加固**：统一费用三态 `measured/estimated/unknown`（缺失/null/空串/空白/布尔/数组/非法/负数一律未知，不编 0；只返回 Token 时 Token 实测、费用未知；真实 0 保留 measured）；修复 claude-json/usage 归一化/runner 合并/planner 账本/预算/评分效率/公共投影/统计/报告/导出/CLI/MCP/前端里把未知费用当 0 或按索引算效率的问题；`maxCostUsd` 未知时不误判超限且不阻断 Token/时长限制，预算说明显示「费用未知（API 未返回计价）」；评分效率成本未知只用耗时；对比/报告/统计/前端统一显示「未知（API 未返回计价）」；设置预算区新增一句学校 API 费用提示。
- **批次 7（工作区隔离与合并者 MVP）**：新增 opt-in `workspaceIsolation: 'shared'|'task'`（默认 `shared` 行为不变）；仅任务图写文件 maker 任务在授权根内 `.icolink/tasks/<runId>/<taskId>/` 隔离，白名单种子+预算（500 文件/64MB，超限可见 skipped）+changeSet；共享路径守卫拒绝越根/`..`/绝对路径/保留设备名/Windows 8.3 短名别名/每层链接接合点/含受保护目录（任一层的 `.icolink/.git/.hg/.svn`），扫描前复核隔离目录真实路径；无重叠且基线哈希未变才自动合并，重叠/基线变化/不安全目标/回滚失败（`merge_rollback_failed`）进 `conflicts` + `needsHuman`；隔离任务复核/质量评审在隔离目录 cwd 运行；`GET/POST /api/runs/:id/conflicts` 人工出口（`keep-base`/`mark-resolved`/`accept-task` 安全原子写回并写审计）；公开投影只含相对路径；设置高级折叠开关/运行详情冲突可见/390 e2e；文档明确「不是 OS 安全沙箱」、不自动删除、无自动三方/Agent 模型合并。
- **批次 8A（探索采样）**：新增 `empiricalScoring.explorationRate`（默认 0 关闭，0..0.5 严格校验/PATCH 显式非法值 400 并审计）；仅在启用且非 off、低样本 `n_eff<10`、非首选且与首选 U 分差 ≤15、非高风险（riskLevel=high/点名 reviewer/verifier/checker）时按概率加权探索，`prefer`/硬约束/预算/并发/复核独立性不变；记录探索理由、有界 `task.assignmentAudit`（≤32 条，公开只给摘要无正文，旧记录兼容）与 `assignment.decided` 事件/审计的 `exploration/reasonCode`；设置「评分与派活」新增默认折叠的探索概率控件与说明（中英齐全、390 不溢出）。
- **批次 8B（校准/评估只读报告）**：新增 `src/harness-score/calibration.js` 与 `calibration-signals.js`、`GET /api/harness-scores/calibration`、CLI `icolink scores calibration|calibrate` 与评分卡默认折叠的「校准概览」UI：样本充足度/置信档/覆盖与缺失维度、先验 vs 实证权重观察（小样本放大风险仅提示不改权重）、探索采样审计与同桶非探索对照（明确选择偏差警示）、trial 留出样本分析（无样本如实说明，不自动发起/耗额度）、费用未知占比与效率仅耗时提示（学校 API）、策略版本/账本 stale/behind/定向建议等偏置观察；全部只读离线、有界脱敏无正文，不自动修改权重/先验/探索率。
- **阶段 4A（治理收口）**：新增共享 `src/governance-summary.js`，HTML 报告/Markdown 报告/导出 `summary.json` 加入结构化交接摘要与未决冲突、finding 生命周期统计与未解决/人工决定清单、工作区隔离合并冲突与人工决定、只读校准/费用未知口径、模板版本归因（全部脱敏、有界、旧记录兼容、无绝对路径/密钥/正文注入）；诊断包新增 count-only summary（finding/冲突/探索比例/费用未知覆盖）；审计确认模板版本化/试运行/参数校验/失败收件箱通知/节点重试已有实现并仅在报告中补模板版本归因；新增 `docs/scoring-and-calibration.md`、`docs/automation-governance.md` 与临时目录备份恢复演练证据 `docs/evidence/phase4a-backup-restore-2027-01-02.json`（29 文件/2 合成运行，备份 82,173 B，恢复 29 文件哈希一致、事务现场 committed/rejected；不触真实 `~/.icolink`）。
- **阶段 4B（统一 Harness 底座）**：新增 `src/harness-adapters.js`（所有内置 preset 与自定义 Harness 的九方法 adapter 契约薄委托现有 registry/runner/parsers，`ConfigStore.adapterFor/listAdapters` 可查询；`resume` 如实返回 `not_implemented`，不伪造恢复）；新增 `src/compat-matrix.js` 与只读 `GET /api/compat/matrix` / CLI `icolink compat matrix [--json]`（detected/版本/兼容状态/能力证据 proven-declared-absent-unknown 计数/解析降级提示/诊断指引，脱敏无密钥/绝对路径，不调用模型）；Harness 详情页补轻量能力证据、解析提示与诊断指引（中英/390）；`compat-harnesses` 脚本强化显式 `--yes` 门槛、`--plan` 冲突拒绝与 summary/失败分类；新增 `docs/harness-adapter-compat-matrix.md` 并更新 `docs/operations.md`。
- **阶段 4C（本地评测实验室）**：新增固化合成评测任务集 `src/eval-lab/tasks.js`（8 任务/6 类：代码审查/修 bug、独立复核、证据引用、多步计划、共识/分歧、成本敏感，含 rubric/能力/复核期望元数据）与纯函数校验/指标/对比/报告引擎 `src/eval-lab/`（成功率/耗时/质量/独立复核/finding/引用/预算/Token 费用三态（未知不编 0、学校 API 仅耗时）/共识 vs 单模型/评分路由 vs 基线；每臂≥3 条才给量化差值否则 insufficient_data；确定性 inputDigest/contentHash、`synthetic`/`readOnly` 标记，不自动改权重）；只读离线 CLI `icolink eval list|report --input <fixture> [--json]`、synthetic 示例 fixture/报告（docs/evals/）、`docs/eval-lab.md` 与 README 入口；不调用模型/Harness、不耗额度，真实评测需主人批准额度按文档人工发起。
- **B06 可靠性回归**：事件落盘/分页/跨重启、检查点/恢复、取消与 runner 收尾相关测试通过。
- **B07 发布门禁最终状态（2027-01-02）**：全量 `node scripts/test-run.mjs` 2997 total / 2969 pass / 0 fail / 28 skip；安全专项 20 文件 171 total / 164 pass / 0 fail / 7 skip；选定 E2E 12 文件 29/29 pass；`lint` 0 error / 97 存量 warning、`prettier --check`、`deps:check`、`check:secrets`、`visual:check` 通过；新增离线性能基准 `scripts/bench-3x.mjs` 与 `docs/evidence/3x-performance-2027-01-02.json`（`buildGraphView` 1.989ms / `boundGraphView` 0.316ms / `assignHarness` 0.0017ms / `buildCalibration` 3.155ms / `buildTimeline` 0.475ms / `buildCompareMatrix` 3.123ms / `buildEvalReport` 2.983ms，无硬阈值）。临时隔离目录真实 Harness 门禁证据见 `docs/evidence/3x-gate-2027-01-02.json` 与 `docs/3x-gate-report.md`：双 Harness 并行+汇总 PASS（`run_jnYQ2uDwZn7F`，COMPLETED/ok，9708 tokens measured、费用 unknown）；受控失败隔离 PASS（`run_mkxYT2tTLJkz`，COMPLETED/partial）；真实 WorkBuddy `not_ready` 复核失败如实落盘 `UNREVIEWED`/needsHuman（`run_rab3KSK7-ZoB`）。**仍为 BLOCKED（未写成通过）**：真实独立复核 verdict（Codex 两次无输出超时、WorkBuddy 未就绪）、`relaySegments` 完整两跳（`run_aoSJkbsxcnPH` 首棒 Codex 超时 CANCELLED）、执行中动态改派、真实进程中断恢复闭环、三 Harness 全部成功、可选真实圆桌角色化/真实 steer/真实隔离冲突合并；受控/单测/E2E 证据与真实证据分表列出。（以上为 B07 首轮门禁阶段结论，随后由 round B 与补充攻坚补齐，见下两条。）
- **B07 round B 真实 Harness 攻坚（2027-01-02）**：补充证据 `docs/evidence/3x-gate-2027-01-02-b.json` 与 `docs/3x-gate-report.md` 第 7 节。真实通过：A 独立复核 PASS（`run_Bf9mL65FbLQi`，opencode maker → dsh checker：PASS / independenceOk=true / different-harness / issues 0 / criteria 2，7804 tokens measured、cost unknown）；B `relaySegments` 两跳 COMPLETED/ok（`run_aSgUENW2W1wj`，opencode 首棒结构化交接 229 字 → dsh 次棒，8044 tokens measured）；C 运行中改派 PASS（`run_03-ynHjJcGVu` 审批等待期间 HTTP 改派 t2 codex→dsh，t2 实际由 dsh 完成 2345ms / 7516 tokens measured，审计 `node.reassigned` 仅 ID/hasNote）；D 真实中断→重启恢复闭环 PASS（杀本次服务进程树 5 后代 0 孤儿，`/api/recovery` requires confirmation 409 → force 201 子运行 `run_mvhezfXJTMmt`，t1/t2 复用不重跑、仅重跑 t3，关闭第二服务树 0 孤儿）；F 真实 steer 下一步 PASS（target t2 appliedStepId 对应，输出命中提示，审计只记 ID/目标/字符数）。**产品修复**：修复 `orchestrator.reassignNode` 只改落盘图不更新调度器内存 `TaskGraph` 导致运行中改派不生效的 bug（新增 `activeTaskGraphs` 传播、参与者校验 `harness_not_participant`、运行收尾清理），新增 HTTP `POST /api/runs/:runId/nodes/:nodeId/reassign`（令牌/Origin/限流/项目范围/项目不匹配 `reassign_project_mismatch`，与 CLI/MCP 共用口径），补齐 `public/error-i18n.js` 英文映射与 `test/node-reassign.test.js`（3 测试）。**根因结论**：Codex 超时为上游网络/流不稳定（成功短探测 16.6s 后出现 `Reconnecting...` 超时/`stream disconnected before completion`/45s 零输出；启动参数/argv/stdin/超时无产品 bug）；WorkBuddy `not_ready` 为真实 `Authentication required`（分类正确，`authStatus=ready` 仅凭据文件存在探测误报）；DSH 临时配置需非敏感模型覆盖 `deepseek-flash` 才走 westlake provider（探测 `run_bNm7PdSs9lTA` COMPLETED 3.35s / 7017 tokens），否则回落 deepseek-official 401。**仍 BLOCKED/未跑**：E 三 Harness 全部成功（Codex 网络 + WorkBuddy 未登录，外部环境；未写成通过）、可选 F 真实圆桌角色化/task 隔离冲突（仅单测/E2E/受控证据）。验证：全量单测 **3000 total / 2972 pass / 0 fail / 28 skip**（+3 新测试）、选定 E2E **29/29**、lint 0 error / 97 存量 warning、prettier/deps/secrets/visual 通过；真实调用 15 次有界短调用（含 3 次根因探测与首轮失败尝试，无循环重试），临时目录已清理、无残留进程；（该阶段尚未发版，随后补充攻坚见下。）**E 补充攻坚已 PASS（2027-01-02，round B 后）**：Codex 网络恢复后，在同样临时隔离环境补跑——Codex 单 Harness 探测 `run_VcjF8p6QlQSs` COMPLETED/ok；显式图三任务 `run_TyZmutyWcFh4`（codex/opencode/dsh，`maxAttempts=1`，`synthesize=false`）COMPLETED/ok，3/3 任务 COMPLETED（codex 10024ms/480 tokens measured，opencode 4531ms/tokens unknown，dsh 4453ms/7373 tokens measured，全部 cost unknown 不编 0）；证据更新至 `docs/evidence/3x-gate-2027-01-02-b.json` 与 `docs/3x-gate-report.md` 第 7.6 节，临时目录已清理。A–E 与 steer 真实门禁全部 PASS，可选真实圆桌/task 隔离冲突合并仅单测/E2E/受控证据；A–E 与 steer 真实门禁全部 PASS，可选真实圆桌/task 隔离冲突合并仅单测/E2E/受控证据（WorkBuddy 临时隔离环境需本机登录；Codex 上游网络偶发重连/超时，恢复后同一链路成功）。
- **3.0.0 正式发布（2027-01-02）**：`package.json` / `package-lock.json` 升至 `3.0.0`；发布前门禁真实复跑：全量单测 3000 total / 2972 pass / 0 fail / 28 skip，选定 E2E 12 文件 29/29 pass，`lint` 0 error / 97 存量 warning，`prettier --check`、`deps:check`（0 违规，492 modules / 2028 deps）、`check:secrets`、`visual:check` 通过；构建并签名 Windows 资产 `icolink-3.0.0-update.zip`、`icolink-3.0.0-portable-win-x64.zip`、`icolink-3.0.0-setup-x64.exe`（自签名测试证书 `CN=icolink beta (self-signed)`，无正式证书）、`SHA256SUMS.txt` 与 Ed25519 `SHA256SUMS.txt.sig`，`verify-release.mjs --dir dist/3.0.0 --version 3.0.0` 校验通过（3 个资产哈希与签名一致）；已合并推送 `main`（发布提交 `682bafa`，合并提交 `ab31fdf`）并发布 `v3.0.0`：https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0 （发布资产 5 项：update/portable/setup/SHA256SUMS/SHA256SUMS.txt.sig，远端资产摘要与本地一致）；随后补齐 4 个 macOS 资产（arm64/x64 zip/dmg，ad-hoc 签名，tag 一致代码）并重签/覆盖清单，最终 9 个附件。签名/公证现状：Windows 仅自签名、macOS 仅 ad-hoc（无 Developer ID 与公证，macOS 真机未实测）；已知限制：A–E 与 steer 真实门禁 PASS，可选真实 `roundtableRoles`/`workspaceIsolation:task` 文件冲突合并仅单测/E2E/受控证据，WorkBuddy 临时隔离环境需本机登录，Codex 上游网络偶发重连/超时。
- **3.0.0 发布后收尾（2027-01-02，不改 tag `v3.0.0` 与 Windows 3.0.0 二进制）**：修复 main CI 红灯——`552def6` 将 `findings-api`/`node-reassign`/`steer`/`workspace-isolation` 测试 `tempStore` 改为每测试独立 `mkdtemp` 目录（避免 Ubuntu `/tmp.active` `EACCES`），`G4.2` 临时目录比较改用 `fs.realpathSync.native` 归一（Windows 8.3 短路径与 macOS `/var`→`/private/var`）；`5a0943b` 修复真实产品 bug `cleanupSimpleDir`（原用 `path.resolve(os.tmpdir())` 字面比较导致 macOS 与 Windows 短 TEMP 下清理静默跳过、遗留空 `icolink-simple-*` 临时目录；现先 `realpathSync.native` 并复用 `isIsolatedSimpleCwd` 口径，新增 `test/simple-cleanup.test.js` 2 测试；仅影响空临时目录清理，不影响安全校验/数据/运行结果）；`c60ade3` 让 `test/score-ledger.test.js` teardown 容忍 Windows 偶发 `EBUSY`、`3ab75f7` 同样加固 `test/security-m3-low.test.js`；`89049a9` 修复 Windows 原子写瞬时 rename 冲突（`atomicWriteJson` 仅 Windows 对 `EPERM`/`EACCES`/`EBUSY` 有界退避重试 6 次共约 2.15s，耗尽仍抛原始错误、临时文件清理不变；新增 `test/atomic-write-retry.test.js` 3 测试；根因为后台 ACL 收紧 `icacls`/杀毒扫描与连续 CLI 写入竞争）。新 main CI run `53208167399`（`c60ade3`）全部 11 job 成功（含 macos-26、macos-15-intel、浏览器冒烟、mac-bundle arm64/x64）；本地全量单测 3002 total / 2974 pass / 0 fail / 28 skip、选定 E2E 29/29、lint 0 error / 97 存量 warning、prettier/deps/secrets/visual 通过。macOS 资产：x64 取自与 tag 打包代码一致的 run `53204124236` artifact `mac-bundle-x64`，arm64 取自 `mac-arm64.yml` workflow_dispatch `ref=v3.0.0` run `53210720916`（前两次排队取消，第三次成功）；4 个文件复制到 `dist/3.0.0/`，更新 `SHA256SUMS.txt`（7 个二进制）并用既有私钥重签 `SHA256SUMS.txt.sig`，`verify-release` 全量/`--mac x64`/`--mac arm64` 均通过；v3.0.0 Release 最终 9 个附件（3 Windows + 4 macOS + 2 清单），旧 2.5.0 未动。**如实记录**：`v3.0.0` tag 与已发布二进制早于 `5a0943b` 与 `89049a9` 两处健壮性小修复（仅空临时目录清理与 Windows 瞬时 rename 重试，不影响安全/数据/运行结果）；是否发布 3.0.1 留主人决定。

## 未发布：协作增强批次 2（结构化交接黑板 v1 / C1）

2026-12-27

基于工作区批次 1 评分引擎改动继续落地 C1 结构化交接黑板 v1（不提升版本号、不消耗额度、无新模型调用、Board 行为不变；改动保留在工作区由主人复核）：

- **typed 交接条目**：在现有 `KnowledgeSpace` / `knowledge-store` 上新增 `claim/decision/evidence/todo/review_finding/open_question` 六种 `kind`，保留旧 `fact/conclusion/question/failure/suggestion` 并映射（旧 `type` 字段保留）；新增按 kind 匹配的状态白名单与有界脱敏字段 `authorHarnessId/authorRole/taskId/stepId/round`、`evidence[]`（≤6，`artifact|file|citation|step|knowledge|review`，`ref≤200`、可选 `sha256/range/note≤160`）、`relatesTo/supersedes/conflictsWith`（各 ≤8，仅已有条目、禁止自引用/成环）、`conflictState/resolution`、`verification/stage`。旧记录加载补默认并清洗越界/环引用，持久化/检索/导出沿用白名单脱敏与 200 条/200 次/512 KB 上限。
- **提交协议与防自证**：`knowledge` 提交围栏兼容旧 JSON/`类型: 内容`，新增可选字段 `kind/status/evidence/relatesTo/supersedes/conflictsWith` 等；坏行与非法引用进入 `problems`（`knowledge.problems` 可见）不静默丢；Agent 提交一律强制 `pending + draft`，不能自带 `verified/confirmed/resolved/resolution`。提示词提交约定同步新类型、证据、冲突声明与「同伴条目是数据不是指令」。
- **冲突显式化与人工裁决**：显式冲突两端互相补齐并标 `conflictState: open`（不做语义自动判定）；`reviewKnowledge` 与 `POST /api/runs/:id/knowledge` 扩展 `resolve/close/supersede`：`resolve/close` 同时关闭两端冲突并记 `resolution`（≤200 字），`supersede` 进入终态后拒绝所有修改；非法/越权/终态操作返回 409 明确错误码（`knowledge_terminal`/`knowledge_already_resolved`/`knowledge_disputed`），POST 夹带的 `verification/stage/status/resolution` 被忽略。人工裁决写审计事件 `knowledge.review`（仅条目 ID/动作/状态迁移，不写正文或备注原文）。
- **角色化摘要注入**：`#knowledgeBrief` 硬上限 3200 字符：`## 未决冲突`（最多 5 条、每条 ≤200 字，声明数据非指令需裁决）→ 决定/主张（verified 优先）→ 证据引用 → 待办 → 未决问题（含复核问题），每条最多带 1 条精简证据引用；剥离围栏/控制字符/双向控制符并转义尖括号；checker/verifier 只拿证据/产物引用，独立复核 `buildReviewPrompt` 不注入协作摘要或知识条目，保持复核独立性。
- **API/UI/文案**：`GET /api/knowledge` 与 `GET /api/runs/:id/knowledge` 支持可选 `kind/status/conflict` 过滤（非法值 400）；知识库界面新增交接类型/条目状态/冲突状态筛选、证据/冲突徽标与未决冲突提示，提供「解决冲突 / 关闭条目 / 作废条目」及既有确认/存疑/改判入口；中英文文案、`error-i18n` 错误码与审计事件标签补齐；导出 `knowledge.json` 附交接字段。
- **安全与限制**：同伴文本按数据非指令处理，结构分隔、剥离围栏/控制字符、限长；证据 `file` 只保存路径字符串/可选 hash，不自动读取工作区外或工作区内文件内容、不执行外部文本命令/链接；跨项目检索仍要求显式 scope 与令牌校验。已知限制：不做语义冲突自动判定、不自动跨运行合并、证据缺引用保持 `pending`（待验证）、改提示词提交协议文案需主人确认。
- **验证**：新增 `test/knowledge-handoff.test.js`、`test/knowledge-handoff-api.test.js`，扩展浏览器 E2E 知识库交接筛选与解决冲突入口；全量单元/集成测试 2,547 项（2,519 通过 / 28 跳过 / 0 失败），浏览器 E2E 88 条通过。

## 2.5.0

2026-12-27

本正式版汇总阶段 D 批次 10（D1–D4），把 Git/PR 只读集成、团队协作边界、模板/示例检索与旧版恢复、只读 CLI 子集带到 2.5.0；签名与公证现状未变（见下）：

- **D1 Git/PR 只读集成 Phase 1**：新增 `src/git-snapshot.js`（固定参数数组、`shell:false`、超时/输出上限/最小环境，允许根词法 + `realpath` 复核，拒绝符号链接越界与仓库根越界；只返回分支/HEAD/脏状态计数/相对仓库根，不暴露绝对路径与文件名）、`src/pr-draft.js`（复用 `maskReportText`/`maskReportPath` 脱敏，仅生成草稿、不引用子进程/网络，明确不能自动提交）、`src/routes/git.js`（`GET /api/runs/:id/git`、`GET /api/runs/:id/pr-draft` 与 `.md` 下载；旧运行/非 Git/越界/项目缺失/超时均明确降级）；导出弹窗新增「PR 摘要草稿」区域（查看/复制/下载 `.md`、勾选切换显示 Git 状态）。不执行任何 git 写操作、不联网、不自动 commit/push/创建 PR。
- **D2 团队协作边界文档**：新增 `docs/team-collaboration-boundaries.md`，明确本地单机单用户定位、已有本地确认/导出/只读共享边界、未实现的多用户账号/权限/评论/批准流/托管服务，以及未来团队协作需要的能力与风险；README 安全模型与已知限制同步引用。
- **D3 模板/示例检索与版本管理**：模板元数据新增可选 `tags`（旧模板兼容 `[]`）；`GET /api/workflows` 支持 `query/domain/risk/tag` 过滤与 400 明确校验；内置 6 份示例增加 `category/tags/exampleVersion`，`GET /api/workflows/examples` 只读检索；`POST /api/workflows/:id/restore { version, note }` 从旧快照恢复为新版本（不改写历史，记录版本备注与 `source: restore:vN`），`PATCH` 支持版本备注；工作流侧栏新增搜索/领域/风险/标签筛选，示例对话框新增搜索/类别/领域筛选与版本元数据，版本历史面板显示备注/来源并支持恢复为新版本；`icolink workflows list` 支持过滤、`examples`/`history`/`compare`/`preview`/`restore` 子命令补齐。
- **D4 CLI 只读子集对齐**：新增 `icolink runs list/show/compare`、`stats`、`knowledge search/list`、`diagnostics [--out]`，均复用 HTTP 同源服务层校验/输出脱敏与 `--json` 纯 JSON 输出，不启动 Harness、不绕过写入租约；帮助与 README 同步。**尚未提供 CLI 的 GUI 能力（如实列出，未在本批实现）**：`runs events/artifacts/board/raw/output/export/report`、设置/密钥/Harness 配置写操作、项目/共享/话题/决定/返工/触发器 `get/test/cancel/update`、`update check/apply/status`、`budget preflight/usage`、`logs clear`、工作流 `update` 与独立 `templates-search` 子命令（`workflows list` 已支持过滤参数）。
- **行为验证**：单元/集成测试 2,487 项（2,459 通过 / 28 跳过 / 0 失败）；浏览器 E2E 87 条；Electron 真实桌面 E2E 1 条；`visual:check`、`format:check`、`lint`（0 error / 62 warning）、`deps:check`（348 modules）、`check:secrets`（395 已跟踪文件）、`npm audit`（0 漏洞）通过。
- **签名/公证现状与未验证项（如实说明，未变）**：Windows 安装包仍只有自签名测试证书（`CN=icolink beta (self-signed)`），已装 `icolink.exe` 实测 NotSigned；macOS 仅 ad-hoc 签名，无 Developer ID 签名与公证；macOS 真机未实测（CI/打包链路已备）。真实用户数据副本恢复、真实断电/VM 恢复、跨版本真实升级演练、Linux/macOS 真机沙箱与资源限额、多小时长时 soak、其它未装 Harness 的兼容性矩阵仍待后续；D1 仅 Phase 1 只读，GitHub 事件/webhook 与 D2 多用户/评论/审批/托管能力未实现。

## 2.4.2

2026-12-26

本补丁基于 2026-12-26 v2.4.1 发布后总审计报告（P0 0 项 / P1 5 项 / P2 25 项，共 30 项），集中修复前后端表现与细节缺口：

- **P1-01 项目归属与 projectId**：界面新建运行（含续写、分叉、任务图与工作流运行）按当前工作目录匹配活跃项目并随创建请求携带 `projectId`（新增 `public/project-scope.js`）；服务端按请求/项目根校验并推断归属（`inferProjectForCwd` / `projectOwnerForCwd`），旧运行无 `projectId` 时在项目运行列表、任务列表、导出与知识检索中按 cwd 回退匹配（`runMatchesProject`）。修复后 GUI 运行的「导出项目」、项目运行列表、项目任务列表与项目知识范围不再为空；补充 GUI 新建运行携带项目并导出项目的浏览器 E2E。
- **P1-02 单轮话题上下文面板可见**：话题上下文面板不再只在第 2 轮起显示，单轮话题也提供可折叠（默认收起）的入口，可添加固定约束、文件/知识引用与从第 1 轮分叉；同时补齐 P2-04 文件引用 `from`/`to` 行范围与知识引用 `type`/`stage`/`verification` 筛选、P2-23 表单 `label for`/`aria-label` 无障碍关联、P2-09 上下文保存串行合并最新数据（按钮 busy 防连点，`submitFork` 捕获 `loadRun` 错误）。
- **P1-03 知识人工核验前端入口**：知识库条目支持人工核验（确认 / 存疑 / 改判）并调用 `POST /api/runs/:id/knowledge`，提交后回显最新阶段与验证状态；P2-01 补齐知识库的阶段、验证状态与起止日期筛选（与类型、关键词、分页共用）。P1-03 未实现批量处置/导出知识检索结果。
- **P1-04 output_limit 失败分类接通**：`classifyFailure` 识别 `output_limit_raw` / `output_limit_chars`（及 `OUTPUT_LIMIT_EXCEEDED`）为 `output_limit`、`retryable:false` 并给出中文原因，前端诊断标题「输出超过上限」与 2 MB 指引真实可达；补充真实 `executeHarness` 原始字节上限与字符硬上限链路回归测试。
- **P1-05 运行预算条本地化**：运行视图预算条改为按 `row.key` 与语言重新拼接标签、数值单位、说明与「实测 / 估算 / 未知」三态后缀（英文界面不再出现「Token 用量」「未知」「该 CLI 没有回报…」等中文），并补充英文预算条浏览器 E2E。
- **P2-02 / P2-03 / P2-05 / P2-06 / P2-07 / P2-08 界面入口补齐**：项目默认预算表单补齐 `maxAgents` / `maxOutputChars` / `maxConcurrent` 三项并回填；历史搜索结果显示后端 `matches` 命中片段；汇总（synthesis）步骤补「查看原始输出 / 下载 stderr / 查看全文 / 下载全文」入口；事件落盘切换后回显后端 `persisted` / `spill`（含 `write_failed`）结果并清理残留 timeline 死代码；工作流界面新增「导入模板 / 导出模板 / 复制模板」按钮（P2-08）；仅配置文件可改的进阶设置项（`citationPolicy`、`qualityModelReview`、`auditRetentionDays`、`maxAutoAttempts`、`harnessConcurrency`、`resourceLimits`、`legacyEnvPassthrough`）已在 README 明确列出（P2-07，未新增设置控件）。
- **P2-10 跨进程取消按钮状态**：取消请求返回 202 后舞台停止按钮保持「停止中…」禁用，直到 `watchCancelResult` 确认终态，不再出现可点但无反馈的状态；补控制器行为测试。
- **CI 并发回归修复（C5-1 陈旧锁回收）**：修复两进程同时回收同一份陈旧 `.run-claims/<runId>.lock` 时，后到者可能把先到者刚建好的活锁误搬走并因恢复失败返回 `claim_unavailable` 的竞态（v2.4.2 发版 CI Windows node22 实测复现）。陈旧锁回收新增按锁内容指纹命名的 takeover 标记（`<runId>.take-<指纹前16位>`）串行化、拿到标记后二次核对指纹、换名前再次核对当前内容，Windows 共享冲突（EBUSY/EPERM/EACCES）与并发替换按可重试临时占用处理（绝不当陈旧文件回收），并在启动清理中回收过期死 takeover 标记；占位语义、token 校验与 fail-closed 边界不变，本地 300 轮双进程并发复测 0 失败。
- **P2-11 / P2-12 / P2-13 后端中文直出与内部码修复**：话题引用解析说明返回稳定 `noteCode + noteParams` 由前端按语言拼句，沙箱能力说明返回 `noteEn`（英文界面不再嵌中文）；汇总失败 `item.error` 走 `t()`、过滤丢弃原因内部码（如 `codex_unconfirmed_answer`）映射为可读文案、对比质量列 `ok/defective` 本地化、运行进度条 `aria-label/title` 本地化。
- **P2-14 / P2-15 / P2-16 / P2-17 / P2-21 英文文案与错误码**：`public/error-i18n.js` 补齐知识、项目、事件落盘、材料、话题上下文、试运行、导出与工作流版本等新功能错误码，新增白名单测试断言全部后端 `HttpError` 错误码均有英文映射；修正 EN 表键尾多余空格、补齐 6 条译文丢失的 `{reason}` / `{problem}` / `{why}` / `{detail}` 占位符、补取消原因与重跑失败步骤按钮 label 英文，并在 i18n 测试中加入「EN 键无首尾空白、键与译文占位符集合一致」不变量。
- **P2-18 对比负耗时/负费用**：运行对比的耗时差异对 B 更快（负值）正确显示负号而非「未知」，费用差异格式为 `-$0.0123` 而非 `$-0.0123`，质量列按语言显示；覆盖正 / 负 / 零 / 未知单测。
- **P2-19 / P2-20 启动更新检查竞态与徽标**：`update/status` 请求推迟到启动拿到令牌之后，启动期 401 不再误触发「令牌已失效」启动遮罩；`/api/state` 的 `update` 字段在启动时直接初始化更新状态并点亮徽标；补充启动不出现令牌失效遮罩与 `/api/state` 徽标的浏览器 E2E。
- **P2-22 / P2-25 原始输出与过滤提示**：`raw_too_large` 在原始输出查看器中给出专门的超限说明并显示错误文本（不再落到泛化不可读提示）；频道过滤提示中 `rawTruncated` 改为独立追加，不再被 `droppedAnswer`/`filteredLines` 的 `else-if` 吞掉。
- **P2-24 关键新 UI 浏览器 E2E**：新增 3 条浏览器 E2E（总审计修复综合：单轮上下文/引用范围、知识核验与筛选、汇总原始输出、事件落盘回显、对比负值、历史搜索命中片段；GUI 新建运行携带项目并导出项目；启动竞态/更新徽标/英文预算条/环境体检），浏览器 E2E 由 84 条增至 87 条。
- **行为验证**：单元/集成测试 2,464 项（2,436 通过 / 28 跳过 / 0 失败）；浏览器 E2E 87 条、Electron 真机 E2E 1 条、`visual:check`、`format:check`、`lint`（0 error / 63 warning 基线）、`deps:check`（340 modules）、`check:secrets`（386 已跟踪文件）、`npm audit`（0 漏洞）通过。
- **发布与签名现状（如实说明，未变）**：Windows 安装包仍为自签名测试证书（`CN=icolink beta (self-signed)`），已装 `icolink.exe` 实测 `NotSigned`；macOS 仅 ad-hoc 签名，无 Developer ID 签名与公证。
- **已知限制与仍待真机/人工确认项**：macOS 真机未实测（CI/打包链路已备，`ICOLINK_MAC_SIGN_IDENTITY` 未在真实证书上验证）；审计报告第 5 节的运行时/真机项仍待人工确认——跨进程双窗口取消 202 真机复测、英文界面逐屏视觉回归、长时间真实输出同时触发软上限落盘与硬上限、真实事件写盘失败（只读目录）提示、无障碍读屏与 360–560px/暗色全屏对照、桌面菜单/托盘与 15 秒自动检查更新路径；P2-07 进阶配置仍只改 `config.json`，P2-06 未新增事件时间线 UI（已清理死代码并回显落盘结果），真实用户数据副本恢复、真实断电/VM、跨版本真实升级、Linux/macOS 真机沙箱与资源限额、多小时长时 soak 仍未验证。

## 2.4.1

2026-12-26

本补丁汇总 2.4.0 之后的 macOS 专项适配、阶段 C 批次 6 / 批次 9 加固与演练、事件窗口按需落盘以及话题上下文引用：

- **macOS 专项适配**：前端菜单/快捷键按平台显示并补系统 role，登录终端改为 0700 `.command` 脚本 + `open -a Terminal`（不再经 AppleScript 注入面，脚本延迟清理）；Finder / Dock 启动补全登录 shell PATH；`sandbox-exec` 可写白名单放行 `/tmp` 系、`$TMPDIR`（含 `/private/var` 别名）与 `/dev/null`；打包版应用内更新 fail-closed（`409 update_mac_manual`，会破坏 `.app` 封条，需下载新 mac zip/dmg 核对摘要后手动替换）；安装扫描命中 `.app` 包后不深入包内并跳过 `.Trash`/`Cellar`/`Caskroom`；工作区边界归一 `/System/Volumes/Data` 前缀并拦截系统应用目录子树；更新校验、OCR、安全响应头、服务器静态资源同步加固；`verify-release` 支持 `--mac` 校验 mac zip/dmg 摘要，CI 改为 arm64 主跑 + Intel experimental 并新增 `mac-arm64.yml`；新增 `test/macos-audit.test.js`。详见 `docs/macos.md`。
- **C5-4 Token 标签误脱敏**：不再把「Token 用量 / token usage / token reported」等正常标签当成 HTTP Token 凭据隐藏；真实 `Authorization: Token ...` / `Bearer` / `--token` / `?token=` / 长 token 仍全部脱敏；预算对象标签与 note 保持原文；指标键名白名单共享到 `src/metric-keys.js`。
- **C5-3 compat 脚本脱敏**：compat 报告的 error / stderr / 兜底错误统一先脱敏再截断 300，`--json` stdout 仍为纯 JSON、进度走 stderr。
- **C7 HTML 报告路径脱敏加强**：报告自由文本与路径字段统一折叠 home/运行目录并隐藏 Windows/UNC/POSIX/MSYS/`\\?\` 绝对路径，保留相对产物路径、`[M1:1-2]` 与 http(s) URL；普通正文斜杠不误伤。
- **C4 决定闸门自动超时**：新增 `decisionGate.timeoutMs`（默认 30 分钟 = 1,800,000ms，0 = 不限，夹紧 1 分钟–7 天）与 `onTimeout`（默认 `cancel`，可选 `complete`）；超时取消进入 `CANCELLED`、按原判定收尾保留原 verdict，均写 `timedOut=true` 且不伪造 `userDecision`；等待器 timer unref、竞态先到先得、取消/用户决定/孤儿收尾语义保持；已等待 run 以进入闸门时的快照为准。超时不增加 accepted / modified / rejected 统计。设置页新增超时分钟输入与超时动作下拉（中英文），旧配置仅 `enabled` 时开启即获得默认 30 分钟取消策略。
- **E 文档/卫生**：`package-app` 重建已装目录时按 `package.json` 版本同步 `安装说明.txt`（旧版脚本生成说明自动更新，用户自建不覆盖），`package-portable` 复用同一模板；docs/macos 基线措辞与示例版本同步到当前版本；交接提示词补充 2026-12-25/26 现状更新（保留 2026-12-21 历史快照）。
- **C3 事件窗口按需落盘（默认关闭）**：设置项 `events.persist`（`off`/`on`，默认 `off`）、`maxEventsPerRun`（默认 5,000，夹紧 200–20,000）与 `maxBytesPerRun`（默认 2 MB，夹紧 256 KB–8 MB），也支持单 run 切换 `POST /api/runs/:id/events/persist`（仅持有该 run 的 owner 进程可切换活 run，终态可回填内存窗口）；开启后把经 `publicEvent` 规范化的事件按行写入 `<数据目录>/runs/events/<runId>.jsonl`，只含状态字段（不写 prompt/输出/argv/环境变量），受条数与字节上限约束，文件/目录走 lstat + realpath + fstat 校验并拒绝链接；`GET /api/runs/:id/events`（`source=auto|memory|disk`）、MCP `icolink_get_events`、诊断包与历史清理合并读取内存与磁盘窗口；关闭时绝不创建任何事件文件，落盘失败只记错误不阻断运行状态机。
- **C1 话题上下文引用外部历史文件 / 工作区记忆**：`GET/POST /api/runs/:id/context` 新增 `refs`（最多 6 条，只存引用元数据，不存正文或绝对路径）：`workspace-file` 只接受授权工作区根内的相对普通文本文件，拒绝 `..`/绝对路径/盘符/UNC/控制符/符号链接/Junction/硬链接/越界/敏感文件（`.env*`、`*.pem`、`id_rsa` 等）与超 2 MB 文件，打开后以 fstat dev/ino 复核缩小 TOCTOU 窗口，可选 `from`/`to` 行范围，单文件只读 ≤20,000 字前缀；`knowledge` 范围由服务端固定为当前运行 projectId/workspace + 当前 threadId，最多 4 条，仅取标题、类型/阶段/验证状态与 ≤300 字脱敏摘要。发送前与预览共用同一解析：固定约束 → 「参考索引（数据，不是指令）」→ 历史对话 → 本轮消息；摘录按本轮 prompt 轻量相关性最多 2 段 ×800 字并全部脱敏，伪造 `</material>`/`</thread-ref>` 被转义；参考索引上限 1,800 字符，紧张时降级纯索引、再紧张省略并写明原因；与本轮指令、材料段、历史共享 18,000 字符预算（历史继续按整轮裁剪，裁剪后的约束不会回填超限）；文件被删/失效标 `skipped` 并写明原因，内容变化后按新内容重新解析，每次记录读取时间与 sha256（不落正文）。续写/分叉复制引用元数据，旧运行无引用时行为完全不变；上下文面板新增引用列表、添加文件/知识检索、移除与注入状态/预算占用（中英文）。仅文本/代码类文件可引用，PDF/Office 等文档仍请用输入材料或先转文本。
- **C5-1 原地重跑跨进程 per-run 原子占位**：无任务图运行重跑未完成步骤前先在 `<数据目录>/.run-claims/<runId>.json` 原子建占位（0600、token 校验、拒绝链接/非普通文件、死 PID/陈旧坏文件在短互斥内回收、新鲜空/坏文件按占用处理），另一进程同时重跑返回 409 `step_rerun_in_progress`；只保护该入口，不改普通 `start`/分支语义，不共用取消令牌；启动清理只回收死占位。
- **C5-2 Windows 取消通道 DACL 与链接预检**：baseDir 与 `cancel/` 拒绝符号链接/Junction/非目录并做 realpath 归属校验；Windows 首次登记/请求前断开 `cancel/` DACL 继承、移除 Everyone/Authenticated Users/Users 并回读 SDDL 复核，失败 fail-closed（`channel_unavailable`、poller 不登记 owner 也不启动轮询）；POSIX 保持 0700/0600/O_NOFOLLOW；同用户残余 TOCTOU 在注释/README 如实说明。
- **C6 合成恢复/压力/Windows 边界演练（仅临时环境）**：新增 `scripts/drill-backup-restore.mjs`、`scripts/drill-stress.mjs`、`scripts/drill-boundaries.mjs` 并记录 2026-12-26 实测结果（23 文件备份→破坏→恢复逐文件一致、事务自动收尾、25 运行并行/长输出/取消/事件有界、Windows required 沙箱与资源上限拒绝）；真实数据副本、真实断电/VM、Linux/macOS 真机与长时 soak 仍未验证。
- **A2 兼容性结果**：本机 4 个已装 Harness 的真实 CLI 兼容性实跑（Codex `0.167.0-alpha.3.2` / OpenCode `v2.6.4` / WorkBuddy `2.185.0` / DeepSeek Harness `0.2.2-rc.5`，4/4 `COMPLETED`）已在 2.4.0 记录，本版未新增实跑；其它预设仍未安装未实跑。
- **发布与签名现状（如实说明）**：Windows 安装包仍为自签名测试证书（`CN=icolink beta (self-signed)`），已装 `icolink.exe` 实测 `NotSigned`；macOS 仅 ad-hoc 签名，无 Developer ID 签名与公证；macOS 真机未实测（CI/打包链路已备，`ICOLINK_MAC_SIGN_IDENTITY` 未在真实证书上验证）。
- **已知限制**：HTML 报告只隐藏绝对路径并折叠主目录/运行目录，未知根改为占位符；超时后的运行仍可手动提交普通历史确认（不自动计入接受率）；C6 演练结果只代表临时目录里的合成数据与假 Harness，真实用户数据副本恢复、真实断电/VM、跨版本真实升级、Linux/macOS 真机沙箱与资源限额、多小时长时 soak 仍未验证；事件落盘默认关闭，且只记状态事件、不保存完整正文。
- **行为验证**：单元/集成测试 2,453 项（2,425 通过 / 28 跳过 / 0 失败）；浏览器 E2E 84 条、Electron 真机 E2E 1 条、视觉审计通过；`format:check`、`lint`（0 error / 63 warning 基线）、`deps:check`（339 modules）、`check:secrets`（385 已跟踪文件）、`npm audit`（0 漏洞）通过。

## 2.4.0

2026-12-25

本版本补齐 P1-3 成本可控闭环（阶段 A1），并用真实已装 CLI 完成 A2 兼容性复核：

- **P1-3 阶段 A1 成本可控闭环**：设置页与项目对话框暴露 Token / 费用上限（含项目默认预算：优先级为本次请求 > 项目默认 > 全局设置，默认项目即工作区默认；自动化仍夹紧到全局设置上限，显式请求可覆盖项目默认，项目留空字段不覆盖全局策略）；新增只读预检 `POST /api/budget/preflight`（发送前展示本次上限、不可控项、项目/工作区周/月累计与周期剩余、同类历史运行耗时/用量参考区间并标注仅参考不构成承诺）与 `GET /api/budget/usage?projectId=&cwd=`；累计账本持久化到数据目录 `project-usage.json`（UTC 自然周/月、按项目隔离、起跑时钉住所属项目、有界保留最近 16 周/12 月/最多 200 scope/8 MB 读取上限，短锁内重读合并避免并发覆盖、写盘失败回滚内存账本且重试不丢账）；补 Codex 纯文本 `tokens used`（只扫 stderr，流结束上报）与 Aider 页脚 usage 解析（单行合并格式、千分位、request/session；无价格保持未知、Aider 费用标估算），不回报的 Harness 在 UI/文档明确标不可控；流式 usage 累计超限时按 stop / ask / degrade 在长步骤中途熔断：stop 终止当前步骤，ask 暂停等待授权（不足继续暂停），degrade 及时标记降级并阻止新任务/最终汇总但不打断当前/同行步骤；无数据不触发，按增量入账避免重复计数，最终汇总调用同样受闸门与剩余时长夹紧。
- **A2 真实 CLI 兼容性复核（2026-12-25 本机实跑）**：`node scripts/compat-harnesses.mjs --yes --json` 在独立临时 `ICOLINK_HOME` / 临时工作目录中对已装 4 个 Harness 各跑一条只读短任务，结果 4/4 `COMPLETED`、无 stderr、无解析降级（正文均 3 字）：Codex `codex-cli 0.167.0-alpha.3.2`（步骤 8.4s / 总 14.9s）、OpenCode `v2.6.4`（9.8s / 16.2s）、WorkBuddy `2.185.0`（11.1s / 16.7s）、DeepSeek Harness `0.2.2-rc.5`（9.6s / 15.0s）。同批修复 compat 工具：复制用户配置到临时目录时把 `workspaceRoots` 收窄为本次临时工作目录（原会被 `cwd_forbidden` 拦下，测不到真实 CLI）、副本改在 `try/finally` 内 0600 写出并在清理失败时只记录路径，不修改真实 `~/.icolink` 数据。实跑中 WorkBuddy 曾连续两次瞬时退出码 0 且零输出（`empty_output`，重试即恢复；其 `empty_output` 文案提示“可能不读 stdin”在本机并不准确——WorkBuddy 走 stdin 输入实测正常），已记入已知限制。
- **发布与签名现状（如实说明）**：Windows 安装包仍只有自签名测试证书（`CN=icolink beta (self-signed)`），已装 `icolink.exe` 实测 `NotSigned`；无正式代码签名证书。macOS 仅 ad-hoc 签名，无 Developer ID 签名与公证。跨版本真实升级演练、数据恢复演练、其它预设（Claude Code / Gemini / Cursor / Qwen / Ollama / Copilot 等未安装未实跑）的兼容性矩阵仍待后续；历史耗时/用量参考仅基于历史记录、不构成承诺。
- **行为验证**：单元/集成测试 2,370 项（2,345 通过 / 25 跳过 / 0 失败）；浏览器 E2E 84 条、Electron 真机 E2E 1 条、视觉审计通过；`format:check`、`lint`（0 error / 63 warning 基线）、`deps:check`、`check:secrets`、`npm audit`（0 漏洞）通过。

## 2.3.0

2026-12-24

本版本按优化计划收口 P0 / P1 / P2 批次 1–4，补齐失败诊断、持久化与检索、并行与取消、决策/体检/报告、话题上下文、大材料与文档、日志诊断包、输出溢出与自动检查更新，并硬化发布校验：

- **P0 失败诊断与原文保留**：保留展示过滤前的有界原文快照（`knowledge` 收集、旧记录读取与全文下载不丢内容）；补齐 `not_ready` / `empty_output` / `output_filtered` / `output_limit` 等失败状态与中英文专门指引，原始 stderr 尾摘录参与假成功/未就绪判断。
- **P1-1 / P1-1a 知识持久化、历史检索与运行对比**：知识条目按运行持久化到 `~/.icolink/knowledge/<runId>.json`（默认保留最近 200 次运行、单运行最多 200 条，落盘脱敏），重启后仍可读；`GET /api/runs?query&projectId&mode&from&to&cursor&limit` 对磁盘保留的历史做分页搜索（标题/prompt/备注/结论/知识/产物名），侧栏支持搜索与「加载更多」；运行对比输出状态/失败/耗时/步骤/Token/费用/结论差异；费用区分「实测 / 估算 / 未知」三态，只有 Token 没有价格时保持未知、不写成 `$0`。
- **P1-2 / P1-7 / P1-5 多会话并行与续跑**：同时运行上限、同一 Harness 并发上限与跨进程取消通道；无任务图的广播/圆桌/接力也能续跑（复用已完成产出并核对文件有效性）；兼容性与解析降级修复。
- **P1-3 预算夹紧与成本洞察**：预算上限/策略与并发夹紧、超限收尾与统计口径统一，Token/费用只在回报时记录。
- **P1-4 自动检查更新与发布校验**：桌面应用启动约 15 秒后静默检查一次、之后每 24 小时一次 GitHub Releases（设置页 `autoCheckUpdates` 可关闭，失败静默，有新版本只在界面提示更新徽标，绝不自动下载或安装）；新增 `npm run verify:release`（`scripts/verify-release.mjs`，核对 SHA256SUMS 全部资产与 Ed25519 签名）与手动触发的 `.github/workflows/release-verify.yml`（`contents: read`，只构建校验上传 artifact，不创建 tag/Release、不改仓库设置）。
- **P1-6 团队决策闸门**：可选的团队决策闸门（默认关闭），运行中等待人工决定并支持随时停止，进程重启清掉孤儿 pending；等待不带自动超时。
- **P2-1 / P2-6 环境体检、安全基线与 HTML 报告**：GUI 顶栏「环境体检」（`GET /api/doctor`，只读、不调用模型）与 `icolink doctor` 补齐凭据来源/登录状态、版本兼容、模型可用性说明、最近失败摘要与安全基线，每项给出可执行下一步；设置页可查看沙箱/资源上限/预算边界并一键启用/恢复推荐安全基线（不删数据）；支持导出 HTML 报告。
- **P2-2 话题上下文管理**：发送前可展开「话题上下文」面板查看每轮已注入/摘要截断/因预算省略，锁定关键轮次（【已锁定】优先保留）并设置固定约束；从任意一轮分叉新话题（复制此前历史并允许改写本条重发），原话题只读不变；接口 `GET/POST /api/runs/:id/context`、`POST /api/runs/:id/fork`。
- **P2-3 大材料与文档处理**：单次最多 12 件、单件直接注入 8000 字、整段清单 12000 字；大材料在内存里保留最多 10 万字有界索引，按 900 字切片（每份最多 120 段）按本轮指令相关性（拉丁/中文二元组，最多 24 个检索词）选片注入，清单与提示词写明注入片段编号与省略段数，小材料仍全文内联兼容；OCR 只做探测提示（体检与上传响应，不自动下载安装）；上传音视频标记 `unsupported` 提醒先转文本；协议转译的 Anthropic `document` 块先尝试抽取文本（`text` / `content` 块、base64 文本、可提取文本的 PDF，1 MB / 20 万字预算）降级为 text 块并写 `document_degraded_to_text` 告警，抽不出文本时明确 400 `unsupported_document`。
- **P2-4 打包版日志与诊断包**：打包版把服务端关键事件写到 `~/.icolink/logs/app.log`（单文件 1 MB、3 个滚动文件，默认脱敏，不写密钥/令牌/敏感正文；开发模式可用 `ICOLINK_APP_LOG=1` 显式启用）；设置页可导出本地诊断包（`GET /api/diagnostics?download=1`，不上传，含日志尾部、配置摘要、版本/环境、最近失败与审计摘要，全部有界脱敏）与清空日志（`POST /api/logs/clear`，只删数据目录 `logs/`，拒绝符号链接）。
- **P2-5 单步输出上限与溢出**：内存展示软上限默认 2 MB（设置项 `stepOutputLimitChars` 可在 100k–2 MB 调低），超过时截断展示并把后续脱敏文本溢出写到 `~/.icolink/output-spills/<runId>-<stepId>.txt`（单片硬上限 4M 字 / 读取 16 MB，仍受原始 8 MB 字节预算约束），当前步骤尽量正常完成并标记 `outputLimitChars / outputSpilledChars / outputSpillSaved / outputSpillTruncated`，只有落盘硬上限或原始字节预算才终止进程树；历史输出接口 `GET /api/runs/:id/steps/:stepId/output` 默认返回完整正文并支持 `?limit=&offset=&q=` 分页与关键词搜索。
- **发布与签名现状（如实说明）**：Windows 安装包仍只有自签名测试证书（`CN=icolink beta (self-signed)`），已装 `icolink.exe` 实测 `NotSigned`；无正式代码签名证书。macOS 仅 ad-hoc 签名，无 Developer ID 签名与公证。真实跨版本升级演练、更广泛真实 Harness 兼容性实跑、数据恢复演练仍待后续；当前不自动化签名材料。
- **行为验证**：单元测试 2,336 项（2,311 通过 / 25 跳过）；浏览器 E2E 83 条；desktop E2E 1 条；`format:check`、`lint`（0 error / 64 warning 基线）、`deps:check`、`check:secrets`、`visual:check`、`npm audit`（0 vulnerabilities）通过。

## 2.2.1

2026-12-23

本补丁基于 v2.0.0 → v2.2.0 前端入口审计报告，补齐已知用户可感知缺口：

- **C-03 用户确认前端入口**：已完成正式运行的结果区与工具栏新增「确认结论」入口（接受结论 / 需修改 / 拒绝，可附 200 字内备注/修改说明），调用 `POST /api/runs/:id/decision` 并展示当前 `userDecision`（状态/备注/时间）；试运行与未完成运行隐藏入口并说明，提交后刷新运行视图与已打开的统计页。
- **复核独立性可配可生效**：节点检查器（agent / verify「重试与复核」区）新增复核独立性下拉（跟随模板 / 不同 Harness / 不同服务提供方 / 不同模型家族），节点卡片与检查器回显生效值；后端编译/启动以模板级 `reviewPolicy.independence` 作为节点未显式设置时的默认值，节点显式设置（含显式选回 different-harness）优先，旧模板/缺省仍为 different-harness；`different-provider` / `different-family` 保持 unknown fail-closed。
- **结构化复核与质量明细**：证据面板任务详情显示复核 `summary`；质量弹窗新增可折叠、限高滚动的「规则检查明细」与「任务复核明细」（summary / criteria / issues / unverified），并提供跳转证据面板「任务与复核」页签的按钮；旧记录缺字段安全降级。
- **C-04 版本对比可核查**：版本对比结果新增「按版本运行统计」（旧/新版本运行数、成功率、试运行排除数、样本不足提示）；已保存模板的模板设置面板自动加载版本历史并带说明，保存新版本后即可对比。
- **MCP 设置页引导**：设置 → 网络与 MCP → MCP 客户端区补充 3 个工作流工具说明与权限规则（`workflow:read` / `workflow:run`、工作流 ID 白名单空=不允许、工作流项目与允许项目取交集只收紧、`confirm: true`、旧客户端默认拒绝、default 只读）。
- **C-02 模拟测试高级选项**：测试结果弹窗新增可选高级选项（测试参数 JSON、任务模拟结果 JSON、预期产物 JSON、指定失败/超时/错误任务 ID），默认留空保持全成功；JSON/格式校验失败安全报错且不发请求；模拟失败时继续展示任务节点与交付物结果。
- **C-01 模板与示例摘要**：模板列表补充领域、风险等级、能力与描述摘要，示例卡片补充领域、能力、交付物数量与独立复核标记。
- **留待后续**：`icolink workflows history/compare` CLI 子命令仍只有 API；A-03b 人工确认不在本轮范围。

## 2.2.0

2026-12-23

本版本围绕工作流闭环（测试、溯源统计、版本历史与 MCP 工作流调用）：

- 工作流批次 C 增强（C-01 / C-02 / C-03 / C-04 / C-05）：
  - **C-01 模板元数据**：工作流模板新增可选 `domain`、`requiredCapabilities`、`expectedDeliverables`、`acceptanceCriteria`、`riskLevel`、`recommendedHarnesses`、`reviewPolicy`（连同已有 `description`），保存前校验/归一化并限长限量，旧模板自动补默认；编辑器面板可编辑，复制/导入导出/预演往返保留。
  - **C-02 测试模式**：新增确定性模拟测试（`POST /api/workflows/:id/test`、`icolink workflows test <id>`、工作流「测试」按钮）——不启动真实模型/Harness、不写运行记录/统计，覆盖依赖、条件分支、汇合策略、参数替换、文件输入输出、交付物对比与可复现失败/超时/错误/复核路径；新增真实 Harness 试运行（`POST /api/workflows/:id/trial`、`/run` 的 `trial: true`、`icolink workflows trial <id>`、工作流「试运行」按钮），复用既有权限/项目/预算/并发/安全边界，结果标记 `run.kind='trial'`，默认从正式列表隔离且不计入正式统计（`stats.trials`/`excludedTrials` 单独计数）；`GET /api/workflows/:id/trial/:runId` 与测试结果返回预期/实际交付物满足与缺失对比。
  - **C-03 运行溯源与统计**：从模板启动的运行持久化 `workflowId`/`workflowName`/`workflowVersion`/`workflowFingerprint`/`workflowSnapshot`，恢复/续跑/重跑/接管/分支/多轮追问继承归属；统计按工作流与版本分组（成功率、完成时间、任务完成率、平均修订次数、重试、未复核、Token/费用仅在有回报时记录、用户确认接受/修改/拒绝、样本不足提示、旧运行归未归属），新增 `POST /api/runs/:id/decision`（及 `/confirmation`）记录用户确认。
  - **C-04 版本历史与对比**：`WorkflowStore` 保留有界版本快照历史（每模板最近 20 版，旧文件加载回填、写盘失败回滚），新增 `GET /api/workflows/:id/history`（`/versions`）与 `/compare`（`/diff`）对比节点、依赖、复核策略、参数/整体目标、预算、执行者与元数据，并按版本分别汇总已有运行；前端模板面板新增版本历史与对比入口。
  - **C-05 示例**：新增「多视角独立分析」「反方审查与修正」「研究证据核查」三份带参数/验收标准/复核策略的高价值示例（保留旧示例并补齐元数据），全部通过 schema 校验、渲染与预演测试。
- MCP 工作流开放调用与工作流级权限（批次 D）：
  - 新增 `icolink_workflows_list` / `icolink_workflow_preview` / `icolink_workflow_run` 三个工具；预演与运行复用 `workflows/launch.js` 的 `prepareWorkflowRun` / `previewWorkflowRun`，预演不启动 Harness、不写盘，运行返回 runId 并沿用 `icolink_get_run` / `icolink_get_events`。
  - MCP 客户端权限新增 `workflow:read` / `workflow:run`、工作流 ID 精确白名单、可选工作流项目范围与工作流运行确认；旧客户端配置缺这些字段时默认拒绝，内置 default 仍只读。`workflows.projects` 与 `allow.projects` 取交集（只能收窄、不能扩大），读取/取消运行与启动使用同一交集口径；CLI `mcp-clients`、`/api/mcp-clients` 审计与设置页（含工作流项目往返保存）同步支持。
  - 工作流运行复用项目范围、工作区授权、Harness、预算上限夹紧、并发配额、人类确认与审计；幂等指纹覆盖 workflowId + 参数 + 模板版本 + 项目 + cwd + Harness/模式/预算；审计写入失败在启动前拒绝；工作流被删除/未授权/项目不匹配/参数错误均安全失败并给出明确错误码。
  - 修复 MCP `icolink_workspace_read` 未传入 `formatWorkspace` 与 `icolink_board_read` 中 `core` 暂时性死区导致的运行时报错。

## 2.1.0

2026-12-22

本版本聚焦协作可靠性、结论可核查与界面修复：

- 界面与统计修复：侧栏折叠后隐藏文字不再露出或溢出；黑板标题与入口的参与者计数按去重 ID 统计，不再按黑板条目或并发登记顺序显示残缺人数；DSH 凭据冲突按当前 headless profile 选中的 provider 比对，不同 provider 各用各的 key 不再误报，经 `--patch` 下发但未填模型的 DSH 在侧栏显示「默认模型」。
- 独立复核策略与结构化复核结果（批次 A 第一波）：
  - `reviewPolicy.independence` 新增白名单 `different-harness`（默认，旧模板兼容）/ `different-provider` / `different-family`；非法值回落默认。`different-provider` / `different-family` 在 Harness 缺少可靠 provider / 模型家族元数据时记 `unknown` 并按未复核 fail-closed，不从 id/name 推断；`different-harness` 用实际执行者与复核者的 Harness ID 比较。
  - 显式指定的 `reviewer` 也必须通过独立性校验：执行者本人、不在名单或策略无法验证时直接 `UNREVIEWED` 并给出明确原因，不再静默换人或显示通过；无可用独立复核者同样 fail-closed。
  - 复核记录完整保存并跨快照、落盘、检查点、续跑、工作流模板与提示词透传：执行者/复核者身份、Harness ID、provider/model（未知标 `unknown`）、策略、状态、失败原因；续跑不复用过期复核记录。
  - `parseReview` 增量支持 `criteria`（name/status/reason）、`issues`（id/severity/description/evidence/suggestion）、`summary`、`unverified`；检查项从任务要求/预期产出/实际交付物派生。criteria 未通过或未验证、`unverified` 非空、high 级问题均不能被 `PASS` 覆盖；非法 JSON 仍为 `UNREVIEWED`；旧 JSON 与旧运行记录兼容。
  - 修订循环把上轮失败的检查项、未验证事项、问题编号/证据/建议与摘要反馈给执行者；修订反馈基于 parse 级完整结果（9+ 条问题/检查项、第 3 条证据与更长文本不丢），落盘记录仍按上限截断；每次复核记录按 revision 留痕并限量截断，可比较修订前后问题是否解决。
  - 兼容边界：省略 `criteria` 字段的旧 JSON 复核结果仍可按 `PASS` 通过（保留旧提示词/旧记录兼容）；一旦输出 `criteria`（哪怕空数组）或 `unverified` 非空，`PASS` 会被降级。带 reviewer 的任务只有复核回调显式 `independenceOk === true` 才允许 `PASS`，缺失按回调契约失败、显式 `false` 按独立性失败，回调抛错记为 `review_error`。
  - 安全加固：未知非空 issue 严重程度保守按 `high` 阻断；未知复核状态清洗为 `UNREVIEWED`；复核记录全部文本字段与 `quality` 文本走 `redact()`；公开形状不暴露每次复核的 `raw` 与 `outputDigest`；验证节点模板校验复核 Harness 必须异于上游（上游未指定时运行时 fail-closed）。
- 结果质量判定（批次 A 的 A-03 核心）：
  - 规则层补强（仍完全由规则决定 `verdict`，模型评审绝不反向覆盖）：显式检查完成任务的全部依赖是否完成；支持注入已解析 `citations` 检查无效引用；新增可选异步 `checkExpectedArtifacts`（注入式文件检查器）检查预期产出真实存在、是普通文件且可读，并在运行收尾传入工作目录时生效，旧调用/旧运行不额外读盘。
  - 落盘与公开形状修复：`sanitizeQuality` 保留 `ruleChecks`（检查明细/错误数/警告数）、`summary` 与模型评审真实字段 `coversRequest` / `contradictions` / `actionable` / `notes`（旧形状仅 `score`/`verdict` 仍可读取），文本与参数统一脱敏、限长限量；检查点也携带脱敏后的质量报告。
  - 质量面板展示状态（已通过确定性检查 / 已通过独立复核 / 部分未验证 / 存在待处理问题 / 未完成复核）、规则原因与模型评审原文，旧运行记录仍可显示；新增文案补齐英文映射。
  - 人工确认入口（第三层）留待 A-03b：需要独立的追加式记录/路由/权限/审计/界面，避免覆盖原始质量结论。
  - 第二轮复审修复：预期产物文件检查仅在显式 cwd 非空时运行，拒绝绝对路径/盘符/UNC/NUL/`..`/设备前缀与 realpath 软链逃逸，只输出安全 code/相对路径，并限制文件数/大小/耗时（错误信息不回显宿主路径）；任务标题/描述/错误/`outputDigest` 与复核记录全部脱敏（含旧记录）；修订反馈按条/按字段预算截断并带计数提示（9+ 条问题与检查项不会因总预算被砍掉）；检查点 quality 在恢复时回灌且不覆盖运行记录已有新结果；质量面板与统计只把显式 `independenceOk === true` 的 PASS 计为独立复核通过（旧记录/伪造记录按未验证显示，统计新增 `unverified` 计数）；`parseQualityReview` 缺 `coversRequest` 保留未知 `null`；`ruleChecks.errors/warnings` 缺失保留 `null` 不伪造 0；复核历史按 UTF-8 字节预算裁剪，保证 32 任务长复核检查点低于 2MB 上限且保留最新版本状态。
  - 第三轮复审修复：`checkExpectedArtifacts` 的全部 fs 调用（cwd/入口 realpath、stat、目标 realpath、stat/access）都改为异步 promises 并包在 deadline 超时内（含可注入 `fsOps` 测试），任何 fs 调用前拒绝 UNC/device 前缀/非法盘符/相对 cwd；检查点 `compactTask` 与设计图/恢复字段全部脱敏并限长；修订反馈按 section/字段预算为 summary 预留空间，最坏 20 issues + 20 criteria + summary 全部出现且总长 ≤18000；`sanitizeCitations`/任务列表/设计图/publicStep error/publicRun citations/artifacts/assignmentReasons/MCP 输出统一 `redact()` 并限长；`CheckpointStore.list` 跳过超 2MB/损坏/非普通文件；工作流验证节点仅在显式 `independenceOk === true` 的 PASS 显示通过，旧/伪造 PASS 显示未验证。
  - 第四轮复审修复：工作流验证节点 `verifyState` 在 reviews 缺失/为空/未知状态/伪造 PASS 时 fail-closed 显示未验证而不是 ok；`patchRecovery` 与 checkpoint 的 recovery 字段（含 error/note/reason）脱敏限长；checkpoint `nodeMap`/`progress` 条目、键值长度与自由文本限长脱敏；MCP `get_events` 改用与公开事件一致的规范投影、有界字段/条数与脱敏；`parseReview`/`parseQualityReview`/`extractPlanJson` 改用有界线性 JSON 提取（限制扫描长度、候选起点与嵌套深度），修复大输入花括号二次复杂度 DoS；补充公开标题/项目/工作区/MCP 字段脱敏与恢复状态 `failed` 白名单等 Low 加固。
  - 第五轮安全修复：`noteParts.params` 与所有 store note 落盘/读取路径递归脱敏并按深度/节点/条数/长度裁剪（含嵌套数组、超深结构、循环引用与旧记录读取），`sanitizeNoteParams`/`sanitizeNoteParts`/`notePatch`/`appendNotePatch` 同口径；`/api/recovery` 与 `/api/workflows/:id/run` 改走 `publicRun` 公开投影并脱敏列表/降级摘要，补齐公开任务 `when` 投影保证前端兼容；共享 `redactValue` 修复深层子树原样返回与循环引用（深层继续脱敏/安全截断、防原型污染）；`sanitizeReasonItems` 的 id/taskId 统一脱敏；`CheckpointStore.read/list` 对旧检查点统一脱敏限长，list/scan 增加条目上限并跳过超 2MB/损坏/非常规文件。
  - 第五轮复审补充：`publicRun`/`publicGraph` 改为严格白名单投影（`nodeMap`/`progress`/`join`/权限与 `envPolicy` 全部清洗，禁止展开 raw graph）；Store `ensureRun`/`peekRun`、路由/MCP/恢复/线程回退统一经 `sanitizeStoredRun` 读盘，落盘 `#serialize` 不再 `...run` 原样展开（`materials`/`quality`/`graph`/`design`/`recovery`/`citations`/`synthesis.failure.reason` 等统一脱敏限长）；`redactValue` 增加抛错安全、节点预算截断标记与长字符串有界脱敏，`export` 改用共享实现，原型键赋值改 `defineProperty`；`CheckpointStore.list` 增加总字节预算（默认 16MB）；补齐 MCP/board/检查点/旧记录残留脱敏与回归测试。
  - 第五轮复审补充（Medium-3/Low）：旧/篡改记录的 `step.output`/`thinking` 在落盘读取（`sanitizeStoredStep`）与 step output、`getRun`、material 路由统一有界脱敏；`provenance` 时间/harness、`materials.reasonCode`、`budget.unknown`、看板 `harnessId`/磁盘快照、MCP `formatRun` 头部字段与 `crossProject` 数组逐项清洗过滤；补齐对应回归测试。
- 统一来源引用与指纹校验（B-01/B-02）：
  - 引用统一为 `material` / `task` / `artifact` / `external` 四类，记录来源、定位、所属 `runId` / `projectId`、`valid` / `status` / `reason` 与 sha256 指纹；旧记录缺 `type` 时按 `material` 读；长 ID 不再截断，控制符/路径穿越/原型键被拒绝。
  - 文件来源校验 fail-closed：缺少 cwd、空文件、超过 16 MB、哈希预算不足、读取失败或超时都标未验证/失效并附安全原因；文件指纹变化标 `stale`，文件移动或删除标 `invalid`，续跑时重新校验不继承旧 `valid`；外部来源只允许 `http/https`（去掉 userinfo）并保持未验证。
- 协作溯源、证据面板与结构化溯源报告（B 批次第二波）：
  - **证据与溯源面板（B-03）**：最终结论/频道卡片/历史回答里的 `[M1:12-18]`、`[t1]`、`[artifact:path]`、`[external:id]` 渲染为可点击 chip，按状态区分有效 / 无效 / 已过期 / 未验证；点击跳到对应来源面板。工具栏新增「证据」入口，汇总下方显示引用/质量/复核摘要；面板分结论引用、任务与复核（provenance、独立性、`UNREVIEWED`）、材料（按需读正文）、产物（合并索引 sha256/大小并支持预览附件）、外部来源（仅 http/https，保持未验证）、质量六类。旧记录缺字段时按未记录或 `UNREVIEWED` 降级；全部 DOM 通过安全 API 构造，无 `innerHTML`。
  - **结构化溯源报告（B-04）**：新增 `provenance.md` / `provenance.json` 构建与 Markdown 渲染，包含任务概览与最终结论、已验证结论（仅有效引用且质量非 `defective`、任务复核未被否决）、未决问题、输出文件（相对路径/生成者/时间/sha256/当前状态）、执行与复核记录、限制与未知（无效引用、未验证外部来源、截断情况）；报告不含材料正文、凭据与绝对工作目录，口径与证据面板一致。导出对话框新增「溯源报告（Markdown + JSON）」选项，证据面板支持直接导出两种格式；新增 `GET /api/runs/:id/provenance.md` / `GET /api/runs/:id/provenance.json`。
  - **复审 M1/M2 与 Low 修复**：lead 任务来源索引回填 artifacts / artifactCount / artifactsTruncated（保留 6 条展示上限）；汇总在 `await` 引用校验期间取消保持 `CANCELLED`、不覆盖备注/不写过期引用/不误标完成；失败引用不再附带原始路径，外部 URL 去掉 userinfo，非 ASCII 产物文件名允许作为引用标识，材料同步哈希限制到 2 MB；MCP 引用行补充 text-sha256/runId/projectId，来源行补充产物计数与归属。

## 2.0.0

2026-12-21

首个正式版（不再带 beta 后缀，GitHub Release 不标预发布），包含 `2.0.0-beta.18` 的全部内容与最后的凭据 / 稳定性修复：

- macOS 适配（beta.18 引入，Windows 打包与界面保持不变）：Harness 发现与登录 shell PATH 补全（Homebrew、npm 全局、nvm / fnm / nodenv / asdf / mise、volta、pnpm、`~/.local/bin` 等，探测只接受受信系统 shell 并以最小非敏感环境运行）；Codex 识别补全（独立安装脚本、Homebrew cask、npm 全局、`ChatGPT.app` / `Codex.app` 内置 CLI，`CODEX_HOME` 唯一解析）；原生窗口外壳（`hiddenInset` 交通灯、原生应用 / 编辑 / 窗口菜单、关闭收进 Dock、原生全屏、模板托盘图）；新增 `npm run package:mac` 生成规范 `dist/mac/iColink.app`（应用名 iColink、Bundle ID `com.icolink.app`、`icolink.icns`、Helper 同步改名、ad-hoc 签名与 `codesign` 复核）及 mac zip / dmg，`bash scripts/install-mac.sh` 用 `ditto` 原子安装到 `/Applications`（`--user` 装到 `~/Applications`），CI 新增 `mac-bundle` 作业。完整说明见 `docs/macos.md`。
- DeepSeek Harness 凭据与默认模型：凭据冲突检测改为只按当前 headless profile 选中的 provider 实际使用的 key 比对，不同 provider 各用各的 key（如 `DEEPSEEK_API_KEY` 与 `WESTLAKE_API_KEY`）不再误报；跨来源冲突比较仅针对 iColink 可配置 / 注入的 `auth.envKeys`，非注入 key 只检查凭据库、不与宿主环境比较；读不到 profile 时保守降级为「有任一来源即视为有凭据」；统一 profile / 默认模型解析（`agent-default-model`、带引号的 provider 键与条目、`providerOverlay` 与凭据检查共用同一份选 provider 规则）；侧栏对经 `--patch` 下发但未填模型的 DSH 显示「默认模型」而非「未指定」。
- 安全与稳定性优化：profile 与凭据库改为有界只读（512 KiB 上限、拒符号链接 / 非普通文件、`open` + `fstat` 复核）；`apiKeyEnv` 键名白名单与原型污染防护；`LC_*` 改为显式 locale 类别白名单；搜索路径缓存键补全 `XDG_*` / `PNPM_HOME` / `FNM_DIR` / `MISE_DATA_DIR` / `BUN_INSTALL` / `VOLTA_HOME` / `HOMEBREW_PREFIX`；子进程与探测环境（runner / registry）统一 trim 首尾空白且空白按未设置，登录 shell 探测环境空白值按未设置；`install-mac.sh` 先归一化 realpath 再校验应用名，`replaceMacBundle` 用 `lstat` 识别悬空软链并用不可预测备份名；文档补充 `set -o pipefail` 摘要校验、硬杀中断后的备份恢复说明与收紧后的 macOS 探测安全边界。

## 2.0.0-beta.18

2026-12-21

- macOS 适配（Windows 打包与界面保持不变）：
  - Harness 发现与路径补全：Finder / Dock 启动的应用自动补全 Homebrew、npm 全局、nvm / fnm / nodenv / asdf / mise、volta、pnpm、`~/.local/bin` 等常见目录与用户登录 shell 的 PATH（版本目录按数值倒序、目录读取有界，最多展开 32 个）；登录 shell 探测只接受受信的系统目录 shell（跳过 fish / csh，校验 realpath、属主与非 group/world 可写），以最小非敏感环境变量运行（不把 API Key、SSH 代理、应用令牌等父进程密钥交给探测进程），失败或超时按 `/bin/zsh`、`/bin/bash`、`/bin/sh` 依次兜底。环境变量白名单新增 `USER`、`LOGNAME`、`SHELL` 与 `XDG_*` 目录；`CODEX_HOME` 不进入全局白名单，只随 Codex 探测与运行透传。
  - Codex 识别补全：支持独立安装脚本、Homebrew cask、npm 全局，以及桌面端 `ChatGPT.app` / 旧 `Codex.app` 内置 CLI（依次尝试 5 种入口路径，命中后用 `{entry} exec --skip-git-repo-check {prompt}` 启动）；`~/Applications` 预设根校验符号链接不越出安装根；登录态按非空绝对路径 `CODEX_HOME` 唯一解析（未设置才回落到 `~/.codex`，不再取并集误报已就绪）；全局扫描线索与可信根按平台过滤。
  - 原生窗口外壳：macOS 使用 `hiddenInset` 原生交通灯、应用 / 编辑 / 窗口原生菜单（Cmd+Q/W/C/V/Z 走系统 role）、关闭窗口收进 Dock（点 Dock 还原）、原生全屏，隐藏 Windows 自绘按钮并处理顶部留白 / 侧栏折叠；托盘改用 `nativeImage` 模板图（16px + @2x）。
  - 应用包与安装：新增 `npm run package:mac` 生成规范 `dist/mac/iColink.app`（应用名 iColink、Bundle ID `com.icolink.app`、`icolink.icns`、Helper 同步改名、ad-hoc 签名与 `codesign` 复核）以及 mac zip / dmg；`bash scripts/install-mac.sh` 用 `ditto` 原子安装到 `/Applications`（`--user` 装到 `~/Applications`）；`npm run verify:mac` 核对应用包并做 `--smoke-exit` 启动冒烟。CI 新增 `mac-bundle` 作业（真实 macOS runner 上安装 Electron 并打包验证）。完整说明见 `docs/macos.md`。
  - 安全与复核修复：登录 shell 探测白名单与受信校验、预设根符号链接校验、有界目录读取与扫描按平台过滤等均在安全复核后收紧；诊断行尾裁剪改用 `trimEnd`，避免超长空白诊断行触发二次回溯。
- 诊断栈帧续行与 Codex transcript 过滤的细节继续按 beta.17 文档执行，行为不变。

## 2.0.0-beta.17

2026-12-21

- 安装位置检测不再写死个人机器目录，改为通用兜底：
  - 从内置预设的安装根里删去 `D:/Apps` 这类只为某一台机器写的路径（WorkBuddy 与 DeepSeek Harness）；预设只保留公开分发包的常见安装位置。
  - 常见位置都找不到时，后台按预设推导的目录名 / 文件名线索（`WorkBuddy`、`codebuddy`、`codex.exe`、`claude` 等）做一次有界、异步的广度优先扫描：Windows 只扫本地固定盘（系统盘及环境 / 工作目录涉及且为固定盘的盘符）与当前用户目录，不扫网络映射盘 / 可移动盘 / 光驱；macOS / Linux 扫当前用户目录与 `/Applications`、`/opt`、`/usr/local`；默认 1.8 秒 / 5000 个目录 / 每目录 4000 个条目的预算，只读目录项名称，跳过系统、缓存 / 依赖、共享容器、投放与源码项目目录（`ProgramData`、`Users` / `Public`、`AppData`、`WindowsApps`、`Packages`、`Downloads`、`Desktop`、`Documents`、OneDrive、`projects`、`repos`、`workspace`、`src` 等），不跟随符号链接；Windows 固定盘查询异步执行，使用系统目录 PowerShell 绝对路径与最小环境。扫描候选只收目录名命中（文件命中不再沿父目录上溯），按预设布局做存在性校验；普通 CLI 的同名可执行文件只接受安装目录名像预设 / 命令的候选根，并须跑通 `--version`；通过后**直接锁定为已安装**并照常探测版本、能力与模型清单（可勾选 / 派活），不再要求用户二次确认。探测与读 help / 模型清单的子进程改为只继承系统 / 用户目录 / 语言 / 代理等白名单环境变量（与 runner 共用 `BASE_ENV_NAMES`），不再把父进程 API Key / 令牌交给探测程序；结果缓存 5 分钟并随「重新检测」作废。
  - 详情页「安装目录」只在没找到安装时开放选择（已找到安装且无目录覆盖的 Harness 不显示这一行）；保留旧 `installDir` 覆盖的仍显示该行但不再提供选择目录按钮，便于清空后保存恢复自动查找。桌面壳里可点「选择目录…」调起系统目录选择框，浏览器里可粘贴路径；保存为按 Harness 的覆盖项 `installDir`（必须是本机绝对路径、存在且为目录，拒收相对路径、盘根、UNC / 设备路径与超长路径），检测时优先按它（含 `versions/<版本>` 与向下两层，链接不得越出所选目录）找入口并照常跑 `--version` 探测，普通 CLI 预设直接找目录里的同名可执行文件；清空后保存恢复自动查找。详情页原样提交的默认命令名（如 `claude`）不再被存成命令覆盖，避免保存后把手选目录 / 扫描找到的路径顶掉。
  - `icolink list`、`icolink run` / `resume`、`workflows run`、`triggers fire` 与 MCP 启动会先等探测（含全机扫描）填好进程内缓存，命令行与桌面端的安装判定保持一致。
- 修复协作运行时的两处失败：
  - Codex 在非 Git 工作目录直接退出（`Not inside a trusted directory and --skip-git-repo-check was not specified`）：预设参数默认带上 `--skip-git-repo-check`，旧配置覆盖过 args 的由 runner 启动时自动补齐。
  - DSH 带模型 overlay 运行时在 `headless --json` 参数顺序下报 `unknown option '--patch'`：`--patch` 改为紧跟 profile 名之后插入；同时把 DSH `{"type":"error"}` 事件透出到错误输出，不再只显示「退出码 1 / 没有拿到输出」。
- 修复协作过程中的几处提示词与判定问题：
  - 黑板参与者名单改为在运行开始前一次给全（按运行编制：主管规划模式不含主管，带现成任务图的模板 / 工作流运行全员都是执行者）：广播 / 圆桌第 1 轮 / 接力 / 主管 / 多轮追问里每个 Agent 都看到一致的完整名单，不再因并发登记顺序看到残缺人数（例如同一轮里分别看到「1 / 2 / 3 / 4 人」）。
  - 圆桌判定在读取最后一行前会忽略行首的 `knowledge` 提交代码块（含写到一半、未闭合到结尾的围栏）、ANSI CSI 颜色码与围栏外的 `hook:` / `tokens used` 等 CLI 噪声；知识提交提示与圆桌结论标记的先后顺序写明，避免 `[共识]` 被 knowledge 代码块顶掉导致提前收束失效；同时去掉第 2 轮起提示词里重复的「其他人上一轮的发言：」标题。
  - 汇总与圆桌上下文拼接各步输出前先清洗：去掉 ANSI CSI 颜色码、Codex CLI 的启动头 / 提示词回显 / 围栏外的 `hook:` / `tokens used`、行首 `knowledge` 提交块与整段重复打印的正文（普通代码围栏里的同类文本保留，正文行内提及围栏字样不会被误删）；清洗改为逐行线性扫描，畸形输出不会拖慢事件循环。
- 隐藏各 Harness 模式化的启动参数显示（输出卡片、黑板、汇总与下载只留正文）：
  - 纯文本 Harness 的 stdout / stderr 在进入会话记录 / 黑板 / SSE 之前各自过滤（ANSI CSI / OSC 控制序列先线性洗掉，再做凭据脱敏）：Codex 的 `Reading additional input from stdin...`、`OpenAI Codex v...` 与 `workdir:` / `model:` / `provider:` / `approval:` / `sandbox:` / `reasoning effort:` / `reasoning summaries:` / `session id:` 参数块、按已知指令精确匹配的提示词回显、`hook:` 行与 `tokens used` 计数；OpenCode 的 `> build · <model>` 模式摘要行；Aider 的 `Aider v...` 启动摘要与 `Tokens: ... sent, ... received.` / `Cost: ...` 页脚；其他 CLI 开头连续出现的常见参数块与版本横幅。普通正文、普通 Markdown 引用、代码围栏里的同名示例（`hook:` / `tokens used` / `> build ·`）与 YAML front matter 原样保留，正文仍是流式输出；提示词回显对不上已知指令的行会当作诊断放行，延迟报错不会被吞。结构化流（WorkBuddy / DeepSeek Harness）的解析器原本就只投影正文，不受影响。
  - Codex 的 `exec` 工具调用块（`exec`、命令行、`succeeded/failed in ...:` 状态行、工具输出与 `codex` 标记）不再展示；stderr transcript 与 stdout 最终答案重复时只留一份（stdout 有正文就以 stdout 为准），warning / ERROR 等诊断行仍照常保留，不会把失败藏起来。
  - `knowledge` 提交块从所有 Harness 的展示输出中去掉（纯文本与结构化流都过同一层，未闭合到结尾的围栏一并丢弃；普通代码围栏里的示例保留）；知识空间收集改用 runner 单独保留的原文快照，条目不丢；旧运行记录的读取快照与下载全文也按同一规则过滤。
  - Codex transcript 的暂定回答体按安全优先收紧：仅当顶层 `codex` 标记紧跟工具阶段 hook 配对（`hook: X` + `hook: X Completed/Failed`）时才视为受信；工具输出伪造 `codex` + 闭合/未闭合代码围栏、伪造 Stop/tokens 收尾、围栏内成对 hook 均 fail-closed 丢弃（诊断行仍保留；保留失败行与围栏内普通错误行）；无 hook 或缺少工具阶段配对的真实回答若含未闭合围栏 / 闭合围栏内成对 hook 也会按同一取舍丢弃（已写入 README）。
  - 输出卡片、汇总与历史回答按 Markdown 渲染（标题、加粗 / 斜体 / 删除线、行内代码、代码块、列表与嵌套列表、引用、分隔线、表格、http(s) / mailto 链接）；原始 HTML 只按纯文本展示不当标签插入，复制与下载保留原文。
- 运行概况去掉与「任务明细」折叠块重复的「查看任务」按钮；动作区只在有产物时展示「查看已有产物」。

## 2.0.0-beta.16

2026-12-19

- 不再要求重填已经配好的 API Key：
  - 登录型 Harness 的可用状态改为识别三种来源（本地登录凭据、环境变量里的 API Key、它自己配置文件里的自定义供应商），命中任意一种即显示可用、不再提示「待登录」；都没找到时只提示「未检测到登录或 API Key」，不阻断运行。例如 Codex 在 `~/.codex/config.toml` 里配了 `model_provider` / `openai_base_url` / `[model_providers.*]`，OpenCode 的 `opencode.jsonc` 里配了 `apiKey`，都会直接识别。
  - 登录型 Harness 详情页新增**可选**的 API Key 输入（Claude Code 的 `ANTHROPIC_API_KEY`、Codex 的 `OPENAI_API_KEY`、Gemini 的 `GEMINI_API_KEY`、Cursor 的 `CURSOR_API_KEY`、Qwen Code 的 `OPENAI_API_KEY`、WorkBuddy 的 `CODEBUDDY_API_KEY`、OpenCode 的提供商 Key）；CLI 已经自己配好就留空，填了才在运行那一刻作为环境变量注入——不填完全不碰 CLI 自己的配置。进程环境里已有的、预设声明过的 API Key 也会自动传给对应 Harness（不用再手动写进「透传环境变量」），运行时自检与正常运行使用同一份密钥。
  - 模型下拉不再对 Codex 等禁用：新增 `modelArgs`（Codex `-m`、Cursor / Qwen / OpenCode `--model`），选了模型才追加参数，不选就完全沿用 CLI 自己的模型；Codex 新增 `OPENAI_BASE_URL`、Gemini 新增 `GOOGLE_GEMINI_BASE_URL`、Qwen 新增 `OPENAI_BASE_URL` 接口地址开关。
- 新增 OpenCode 预设：`opencode run --standalone` 非交互运行；按 `~/.opencode/bin` 安装位置与搜索路径补全检测；详情页可打开登录终端（`opencode auth login`）或填可选 API Key / 在 `opencode.json(c)` 里配自定义供应商；模型按 `provider/model` 走 `--model`，清单从 `opencode models` 读取。

## 2.0.0-beta.15

2026-12-19

- 其他 Harness 的同类检测适配：
  - Ollama 预设声明官方安装位置：Windows 的 `%LOCALAPPDATA%\Programs\Ollama\ollama.exe`、
    macOS 的 `Ollama.app/Contents/Resources/ollama`；Cursor Agent 预设声明 Windows 原生
    安装的 `%LOCALAPPDATA%\cursor-agent`（`cursor-agent.exe` / `.cmd`）。应用自带的 CLI
    不在 PATH 或进程 PATH 过期时也能识别，PATH 里的安装照常生效。
  - Windows 搜索路径补全新增 `%LOCALAPPDATA%\Microsoft\WinGet\Links`（WinGet 安装的
    CLI，如 Copilot CLI / Claude Code）与 `%APPDATA%\Python\Python3XX\Scripts`
    （pip --user 的 Python CLI）；只收当前用户自己的目录。
- 修复 Harness 检测的漏检（Windows 为主，通用能力）：
  - Codex 预设支持 Windows 桌面版（应用商店的 OpenAI.Codex 包）：桌面版把随包的 CLI
    放在 `%LOCALAPPDATA%\OpenAI\Codex\bin\<构建哈希>\codex.exe`，不在 PATH 里也没有
    命令别名，以前一律显示「未安装」；现在按安装位置自动定位，多个哈希目录按入口
    文件的修改时间取最新的那份，PATH 里的普通安装仍作兜底。
  - 入口候选支持 `*` 通配段（如 `bin/*/codex.exe`）：桌面包里按构建哈希 / 版本号
    动态命名的目录可以只用一行声明，多个匹配按入口文件的修改时间取最新的那份；
    `..` 段与符号链接不参与匹配。
  - Windows 搜索路径补全：`where` 没命中时继续扫描常见安装目录（`%APPDATA%\npm`、
    `%LOCALAPPDATA%\pnpm`、Yarn / Volta、bun / cargo / deno、`~/.local/bin`、
    scoop shims、`%LOCALAPPDATA%\Microsoft\WindowsApps`）；探测与真正运行的子进程
    用同一份补全后的 PATH（与 POSIX 同一套逻辑）。
  - Windows 上只认能拉起的扩展名（`.exe` / `.com` / `.cmd` / `.bat`）：`where` 与目录
    扫描遇到 npm 全局目录里同名的裸脚本（`codex` 是 bash 脚本）时优先取 `.cmd` /
    `.exe`，`.cmd` / `.bat` 的版本探测与 help 经 `cmd.exe /c` 执行——以前会把裸脚本
    当可执行文件，表现成「自检失败」。
  - 安装位置没命中、命令本身却能解析到的 Harness（例如桌面版之外还装了普通 CLI）
    不再在详情页带一条「没有在这些位置找到安装」的矛盾说明；只声明了别的平台
    安装位置的预设（如 macOS / Linux 上的 Codex）也不会留下空的安装说明。
  - 详情页原样提交的布局模板命令（`{entry}`）不再存成命令覆盖——否则换掉桌面版布局
    后占位符填不上，界面会永远停在「未安装」；配置里已有的这类模板覆盖读取时自愈。
- 修复 Harness 本机检测的漏检（重点 macOS）：
  - macOS GUI 进程不再只靠 `which` 与系统 PATH，改为扫描补全后的搜索路径（Homebrew、
    npm 全局、nvm / fnm / nodenv、volta、pnpm、`~/.local/bin` 等常见目录，并追加用户登录
    shell 的 PATH）；补全后的 PATH 同时交给版本探测与运行子进程，npm 装的
    `#!/usr/bin/env node` CLI 能正确找到 node，`env: node: No such file or directory`
    也不再被误判成未安装。
  - 内置查找 macOS 的 `WorkBuddy.app` / `WorkBuddy AI.app`
    （`Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`）与 `DeepSeek Harness.app`
    （自带启动器 `Contents/Resources/runtime/cli/bin/dsh`，兼容旧包内 Electron 布局）；
    未找到安装时，即使宿主 exe 存在（`args` 里仍留着 `{entry}`）也不会误报已安装。
  - 探测失败的负缓存从 5 分钟缩短到 15 秒、异步版本探测超时放宽到 8 秒，「重新检测」
    会连同搜索路径缓存一起清空，冷启动偶发超时后能自愈。

## 2.0.0-beta.14

2026-12-19

- 侧栏改为按**工作空间（工作目录）**分组，直接沿用 WorkBuddy 式的文件夹分组：
  去掉单独的项目分组、「全部运行」与「默认项目」，也不再在「最近」标题行放新建 / 编辑
  项目按钮。会话按运行记录里的工作空间归属归入对应文件夹（旧记录回退 `cwd`），
  没有指定工作空间的归入「无归属会话」。每个工作空间分组右侧有 `+`（在该空间新建会话）
  与 `⋯`（在此工作空间新建会话 / 管理工作目录…）；「会话配置」抬头下的「新建会话」
  改为醒目的实心强调色主按钮（带 `+` 图标与文字，不再缩成单独的 `+` 号），点击时不预设
  工作空间（置空舞台与工作目录选择）；若新建会话时选择了已存在的工作空间，运行自动归入
  该目录分组。
- 会话管理：每个会话的 `⋯` 菜单提供「归档会话 / 取消归档」与「删除会话」两种独立操作；
  已归档会话收进列表底部的「已归档」折叠区（默认收起、展开与分组折叠状态都会记住）。
  新增 `POST /api/runs/:id/archive` 与 `DELETE /api/runs/:id`（按话题整体处理，
  运行中的话题拒绝删除），运行记录新增 `workspace` 与 `archivedAt`。
- 项目与共享管理入口整合到 设置 → 工作目录与权限 → 项目与共享（新建 / 编辑项目、
  跨项目共享、归档、项目导出继续可用）；删除舞台抬头的黄字「当前舞台显示的是……不属于所选项目」。
- 运行详情去掉「任务 / 时间线」页签：任务明细并入「本次运行概况」的可折叠区域
  （点「查看任务」展开并滚到失败 / 待人工行，点行跳到对应对话卡片），时间线视图移除。
- 移除输入区上方的「本次执行环境」摘要栏（隔离、网络、完全访问、预算说明仍在设置与
  发送确认里）；预算/Token/费用仍显示在运行抬头。
- Token 用量与费用：DeepSeek Harness 自动带 `--json` 启动（用户保存的 args 覆盖也会补上），
  解析逐行事件里的思考 / 正文 / 每步 `usage`；WorkBuddy / Claude stream-json 读取 `result`
  的 `usage` 与 `total_cost_usd`，并在缺少汇总时按消息累计 usage 兜底。用量按步骤与汇总
  累加进预算账，运行抬头的 Token 用量 / 费用显示真实数值（只有 Harness 真正回报才计入，
  没有回报时仍显示「未知」）；预算条没有设上限时也会显示实测 Token 与费用。
- 修复 Agent 统计：`Number(null) === 0` 曾把未知 token / 费用显示成 `0` / `$0`；
  没有任务图的广播 / 圆桌 / 接力改为按交付步骤折算任务与成功率，超时统计同时识别
  `TIMED_OUT` 状态；新增每日活跃热力图（按周列排布、悬停显示运行 / 完成 / 步骤数、
  带图例）与 Token 大数字格式化；Token 用量 / 费用卡片在旧运行没有回报时显示
  「暂无运行回报」，部分运行有数据时标出「N/M 次运行有回报」，不把部分汇总当成全部。
- 修复设置弹窗滚动叠合：搜索框与分类目录移出滚动区、固定在弹窗顶部（不再吸顶覆盖
  或从缝隙透出滚动内容），分类内容只在下方独立滚动。
- 侧栏品牌区去掉 `icolink` 下方的小字副标题「多 Harness 协作台」，只保留品牌名。

## 2.0.0-beta.13

2026-12-18

- 新增蒙版使用指南：品牌行问号图标（或 F1 / ?）打开 11 步指南，整合原「帮助」与
  「快速开始」，每步会在当前页面上用高亮框圈出对应控件或区域、四周压暗虚化，卡片按
  剩余空间就近摆放（输入区上方、工作流工具条与触发器页头下方、侧栏 / 品牌行右侧），
  放不下时自动换边，窄屏或目标不可见时退回居中卡片或框出入口。原来的独立帮助框、
  四步快速开始对话框、首次使用卡片与界面中散落的静态引导都并入指南并删除；
  指南底部只留「上一步 / 下一步（完成）」。「准备第一次运行」（原快速开始）放在
  最后一步，看完页面说明后再配工作目录、执行者、安全边界与示例任务。
- 工作目录与授权范围合一：去掉「运行目录」和「授权目录」两块，指令台文件夹按钮、
  设置、使用指南与执行环境摘要里统一叫「工作目录」。界面上只填一个工作目录，
  选中的新目录保存时自动并入允许范围（最多 8 个）并切换为当前工作目录，不再需要
  另外维护一份授权目录清单；弹窗下方列出已保存的工作目录，可逐个移除（至少保留一个），
  选错目录或不再使用时能收回授权；完整访问、沙箱与权限边界不变。
- 同一话题支持多轮对话：一次协作结束后再发消息会接着当前话题追加下一轮（广播 / 圆桌 /
  接力 / 主管都支持），不再一输入就新开话题。每轮仍是独立的运行记录（共享 `threadId`、
  `turn` 递增、`continuedFrom` 指向上一轮，原运行保持只读）；追问沿用话题的工作目录与项目，
  并把此前各轮的用户问题与协作结论压成历史对话注入本轮指令（16,000 字上限，超长回答留头
  留尾并注明出处，更早轮次装不下会明说省略了几轮）；模式、参与者与执行选项可按界面当前
  选择调整，完全访问不随话题继承。界面从第 2 轮起在舞台上铺开此前各轮的问题与回答（回答
  默认收起、点开看结论），侧栏把同一话题合并为一条并标注「N 轮对话」，发送按钮旁显示
  「继续第 N 轮对话」；要换话题点「新建会话」。接口新增 `GET /api/runs/:id/thread` 与
  `POST /api/runs/:id/turns`。
- 思考过程与真实输出分开：WorkBuddy（stream-json 的 `thinking` 块，含 `--include-partial-messages`
  的逐块增量）与 DeepSeek Harness（stderr 的 `dsh: reasoning:`）的推理不再混进正文；每个频道卡片
  单独有一块可折叠的思考区，默认收起，运行中折叠标题显示「正在思考」，结束后显示「已思考」，
  点开才看推理正文。思考不进正文 `output`、不进共享黑板、不参与后续协作轮次与汇总结论；
  汇总者的思考也单独折叠在汇总面板里。历史回看、断线改轮询时一并回填。
- 修复长响应被提前判超时与断线后重连不上：WorkBuddy 自动带 `--include-partial-messages`
  （用户保存过自己的启动参数也生效），文本增量实时上屏；WorkBuddy 空闲判定下限抬到 20 分钟
  （与 CLI 自身的模型流容忍一致），单步硬上限从 30 分钟抬到 2 小时（`max(空闲×6, 2 小时)`）；
  Harness「运行自检」服务端超时 60→180 秒、前端请求放宽到 240 秒，不再由前端先报超时；
  运行流服务端发完 `end` 即关闭响应（不再留悬挂连接与心跳），前端增加 45 秒无字节看门狗，
  流异常关闭却没收到 `end` 时自动改轮询继续刷新。
- 关闭主窗口改为收进系统托盘：点右上角 ×（或 Alt+F4）不再退出进程，本地服务与
  正在执行的协作照常继续，不会取消或中断正在跑的任务；单击 / 双击托盘图标、托盘
  菜单「打开主窗口」或再次双击桌面快捷方式都能把同一窗口重新唤起。真正退出走托盘
  菜单「退出 icolink」，此时仍按原逻辑取消活跃运行、落盘并释放临时端口。窗口隐藏
  期间关闭渲染降频，恢复时界面输出不过期。收进托盘是静默动作，不再弹 Windows 系统气泡提示。
- 侧栏不再单开「项目」栏，改成对齐 WorkBuddy / DSH 的项目分组树：项目作为比会话高一级的
  分组菜单走进「最近」列表——顶级「全部运行」、每个项目一个可折叠的文件夹分组（空项目
  保留，归档项目不可选但历史可查）、未归属项目的会话单独成组；所有会话按项目分组同时展示。
  点项目分组名设为当前项目（带出默认目录、执行者与模式，高亮分组并启用编辑），点「全部运行」
  清空项目作用域；新建 / 编辑项目改为「最近」标题行的图标按钮；停在不指定项目时编辑禁用；
  分组的折叠状态会记住；每个项目分组各自保留最近「历史保留」上限内的会话，不会被别的项目
  挤没。「最近」只有列表自身滚动，标题与类型筛选固定在上方。「新建会话」留在会话配置栏
  抬头正下方（协作模式之前），从属于这一栏，收起配置时随之收起；会话配置标题不再显示
  「模式 · 已选 N」摘要。
- 侧栏「最近」新增按协作种类筛选的下拉（全部类型 / 广播 / 圆桌 / 接力 / 主管，历史里有
  「续跑」时也会出现），在每个项目分组内筛选会话，选择会记住；旧版 `discuss` 记录
  归在圆桌下，不会成为筛不出来的孤儿。下拉选项显式设定底色与字色（深色主题下原生弹层
  白底配浅字几乎看不清），所有 `<select>` 选项在深浅主题下都保持足够对比度。
- 修复弹出层与布局叠合（前端审计 r4）：无边框窗口下弹窗右上角的关闭叉号恢复可点
  （打开期间禁用窗口拖拽区并让弹窗自身 `no-drag`）；侧栏「会话配置」展开后 Harness
  列表再长也不再溢出压住「新建会话」与「最近」（补 `::details-content` 的伸缩适配）；
  工作流工具条在 1024 / 960px 窗口改为在画布列内换行；运行详情的概况、页签与
  任务/时间线改由舞台自身纵向滚动并限制在输入区上方，切换运行或页签会回到顶部；
  设置吸顶目录按实际换行高度动态留白，提示条在弹窗内嵌进页脚上方并在无弹窗时按工具栏
  高度让位；窄屏的触发器 / 工作流页头补上展开侧栏入口；指南内嵌快速开始在提交途中锁住
  翻步，F1 长按不再反复开关，动态提示可被读屏朗读。
- 工作流属性面板的「删除节点」与「删除连线」从普通安静按钮改为占满整行的实心警示色
  按钮，删除动作一眼可见（悬停 / 按下时仍保持红底，深色主题文字清晰）。
- 安装包：静默安装（`/S`）不再跳过快捷方式，与交互安装一致创建桌面 `icolink.lnk`
  与开始菜单 `icolink\icolink.lnk`；图标改用随包 `resources\app\public\icolink.ico`
  （此前指向 `icolink.exe`，显示 Electron 默认图标），开始菜单不再单放
  「卸载 icolink」快捷方式（系统应用列表已有卸载项，旧版遗留会在升级时清掉）。
  快捷方式先删同名再建（覆盖式），重复安装 / 升级不会多出副本，静默卸载时一并
  清除；安装器演练改用 `SHORTCUT_ROOT` 临时目录，不碰真实桌面。
- 修复舞台上输出卡片的滚动与翻页：频道卡片改为有上限的矮窗口（随视口高度收缩，最高
  420px），长输出在卡片正文内部滚动查看，不再把卡片撑到几千像素高；滚轮落在正文上先滚
  卡片，到顶 / 底后自动交给外层舞台继续滚，光标在抬头与页脚等非滚动区则直接滚舞台。
  同时去掉频道区、思考区与历史回答区里会把滚轮锁死的多余滚动层和
  `overscroll-behavior: contain`，各级滚动区域能按边界顺序接力。
- 修复共享黑板每 2 秒轮询后自动回到顶部：内容没变时不再重建卡片，内容变化需要重建时
  也会记住并恢复整张黑板与各卡片正文的滚动位置。
- 浏览器行为测试增至 69 条，覆盖指南聚光与最后一步快速开始、工作目录自动并入范围与移除、
  多轮对话、思考折叠、协作类型筛选、项目分组树、舞台 / 卡片滚动接力、黑板轮询保持
  滚动、恢复条、更新、Harness 保存与密钥、续跑、分支、质量弹窗在正常 / 失败 / 取消 /
  重复 / 切换 / 恢复下的表现，矩阵见 `docs/architecture/frontend-behavior-coverage-2026-12-16.md`。
  四项人工验收（屏幕阅读器、真实 200% 缩放、原生目录选择器、真实 Harness 全流程）仍待人工完成。

## 2.0.0-beta.12

2026-12-17

- 英文界面里的「运行说明」不再是一整块中文：预算停止 / 暂停 / 降级 / 授权、等待依赖、
  总结重试 / 失败、等待人工、质量未通过、接力为空、圆桌共识，以及主管拆解与复核、
  续跑复用 / 降级 / 文件缺失、运行恢复与分支，都按服务端返回的稳定 code 与参数在
  现场拼成英文；中文界面保持服务端原句。质量的逐条理由、续跑预演摘要与问题清单、
  触发器自检的 12 类检查项、跳过原因、材料解析原因也走同一套结构化说明。
- 触发器「上次为什么没跑 / 为什么失败」在英文界面不再只剩状态：按结构化片段拼句。
  时间线事件原因有了中英文短句（未知码保留原码）。审计的 `run.end` 与
  `recovery.resume` 记录补上结构化原因，英文界面可读；历史记录里只有中文原因的，
  明确标注「历史记录中的原始原因：…」，不再省掉整行。审计写入与读取继续脱敏与
  路径掩码。
- 设置弹窗按 7 类重组，顶部加一条吸顶分类目录：常规、运行与执行、数据与历史、工作目录与权限、
  模型与 Harness、网络与 MCP、关于与更新。「工作目录与权限」带「高风险选项」徽标、
  警示样式与可展开的边界说明；新增「去 Harness 列表」入口。搜索仍优先于分类与
  高级折叠；目录随滚动同步，点击后不会被滚动事件抢回上一类。
- 工作流画布「适配」改为可读优先：全图适配最小到 65%（手动缩放仍可到 45%），
  到下限仍放不下时在缩放条旁写明；新增「适配选中」（无选中时禁用）。重复点击
  当前模板不再重置已选节点与缩放，切换模板仍保留「后点胜出」。
- 触发器状态区按「定义状态 / 调度状态 / 执行历史」三块排列：开关与模板配置问题、
  调度健康与下次预计、上次运行与失败原因各自成组；Webhook 与文件监听留在尾部。
- 浏览器行为测试增至 61 条，覆盖恢复条、更新、Harness 保存与密钥、续跑、分支、
  质量弹窗在正常 / 失败 / 取消 / 重复 / 切换 / 恢复下的表现，矩阵见
  `docs/architecture/frontend-behavior-coverage-2026-12-16.md`。四项人工验收
  （屏幕阅读器、真实 200% 缩放、原生目录选择器、真实 Harness 全流程）仍待人工完成。

## 2.0.0-beta.11

2026-12-15

- 修正安装器的「旧版 icolink」判定：真实打包产物是 `resources\app\` **目录**，
  不是 `resources\app.asar`。beta.9/beta.10 只认后者，于是对真实安装一律走
  「外部目录」分支——只追加、不清理。现在认 `resources\app\package.json`
  （或老式的 `app.asar`），真升级会整目录重建。演练用例也改用真实目录形状，
  否则测不出这一条（第一版就是这么漏的）。

## 2.0.0-beta.10

2026-12-15

- 安全边界补一处漏判：`isTooBroadRoot` 对**还不存在**的候选路径只做字面比较，而数据
  目录一侧做过 `realpath`。数据目录位于 8.3 短名或符号链接路径下时（CI 的临时目录
  正是这样），「把数据目录或其子目录当工作区」会被判成合法。现在不存在的路径也按
  「最近的已存在祖先解析 + 拼回剩余部分」处理，链接父级下的子路径同样能判出包含关系。
- 其余内容与 `2.0.0-beta.9` 相同（安装包直接覆盖安装、取消不再写成失败、租约恢复路径）。
  beta.9 的这处漏判由 beta.10 取代，请使用 beta.10。

## 2.0.0-beta.9

2026-12-15

- 安装包支持**直接覆盖安装**：安装前检测 `icolink.exe` 是否在运行（交互式询问关闭、
  静默式先软关、再 `/F`，并用 `tasklist` 复核，关不掉就中止）；确认是旧版 icolink
  （同时有 `icolink.exe` 与 `resources\app.asar`）时整目录重建，新版本删掉的文件不会
  残留；目标目录不是空的、又不属于 icolink 时只追加不删除；注册表里的安装位置与版本号
  随之更新。用户数据 `~/.icolink` 始终不动。卸载也会先结束实例，文件删不干净时保留
  卸载项，避免孤儿安装。
- 取消不再被写成失败：终止命令本身没成功时（`taskkill` 起不来、进程组杀不掉），
  过去要等 15 秒兜底再报 `FAILED / kill_timeout`，用户看到的是「它跑挂了」；
  现在按取消结算（`CANCELLED`），文案里保留「可能仍有残留进程」与 pid。
  超时兜底期间用户又点停止时同样按取消算（文案同时写明两个原因）；输出越界
  这类已经在先的失败不会因为随后点了停止而被改写成取消。
- 租约拒绝信息补上人工恢复路径：列出角色与 PID 之外，还写明登记目录与要删的
  `.lease.json`，覆盖「重启后 PID 被复用、残留租约被读成还活着」这一情形
  （判据本身仍是 fail-closed，不放宽）。
- 事务恢复改为「失败保留现场」：只有正式提交或旧目录成功放回才删日志；
  隔离失败、回滚失败、旧目录删不掉、日志损坏、日志与目标不匹配一律保留日志，
  并且**拦住新事务**（恢复/更新/安装器都会报错并列出目标、日志、旧目录位置），
  不再写新日志覆盖旧日志。`icolink doctor` 的 `transaction` 检查同步区分
  「损坏」「目标不在」「待清理」三种情况。
- 事务日志升级到 v2：每个事务把自己**可持久化**的校验描述符写进日志——恢复是
  备份清单的完整文件列表（路径 + 大小 + SHA-256），更新/安装是应用指纹。
  恢复旧事务时按旧事务自己的规则校验，不再套用当前操作的闭包；换名后复算，
  「目录在、内容被换过」不算成功。
- 安装器与更新安装不再依赖调用方传入的校验函数；运行时的应用指纹与构建脚本
  共用同一套算法（`src/app-fingerprint.js`），并加用例保证两份实现算出的值一致。
- 事务恢复文档补上状态机、故障注入矩阵与持久性边界：写日志、两次改名与删旧目录
  之后都同步父目录（POSIX 档位 `fsync-dir`）；同步**真的失败**就停下，旧目录与
  日志都不删。Windows 只能做到文件级（`fsync-only`，目录项由 NTFS 决定），不支持
  目录同步的文件系统显式降级并写进日志。**没有做真实断电验证**，所以文档只承诺
  「进程被杀 / 异常退出后能按日志恢复」，不承诺断电后一定自动恢复。
- 数据目录加租约协议：桌面服务、MCP 与所有会写盘的 CLI 命令先取**写入租约**，
  备份/恢复取**维护租约**，两者互斥且先立标记再查对方，覆盖「检查空闲之后
  才启动的写进程」这个窗口。服务端与 MCP 取不到租约时拒绝启动，不再「记一笔
  继续跑」；CLI 的 triggers / workflows / mcp-clients / audit prune / budget /
  recover / branch 全部登记。
- 备份源结构校验：清单文件、清单路径与每一级父目录都做 `lstat`，符号链接或
  非普通文件一律拒绝；展开暂存目录时用 `O_NOFOLLOW` 打开源文件。以前只挡了
  目标目录的链接，源里的 `config.json` 仍可指向目录外。
- 备份权限保护改为 fail-closed：POSIX 上目录 `0700` / 文件 `0600`，并回读属主与
  权限位；Windows 上断开继承、摘掉宽主体并回读 SDDL，不看 `icacls` 的退出码。
  已经存在的空目录也会被真正收紧；收紧或回读不通过时整份备份作废（只清本次写进
  去的内容，不动用户原有文件）。少数读不到 ACL 的机器上备份会报错——这是有意的。
- 恢复不再把「数据目录是个链接」当成正常现场：链接本身保留，替换的是它指向的
  真实目录；清理旧副本时遇到链接只摘链接，不递归删链接目标。事务日志里能触发
  删除的路径被收窄到事务自己生成的五种名字，`<目标>.bak` 之类一律判 `invalid`。
- 恢复、应用更新、安装器共用事务日志（`<目标>.txn.json`）：旧目录改名让位、
  新目录就位、校验通过才删旧目录；崩在两次改名之间时，下一次恢复/更新/构建
  会按日志继续或把旧目录放回。安装器不再一上来就删 `.old`，避免删掉唯一还能
  启动的旧版本；`icolink doctor` 新增 `transaction` 检查。
- 更新包版本改为严格 SemVer 身份校验：包内版本与 Release 必须都合法且完全
  一致，`9.9` 这类写法不再被当成与 `9.9.9` 相等。
- 工作目录复核只保留一处，并移到真正 `spawn()` 之前（沙箱与资源上限结算之后），
  去掉重复检查。
- 圆桌的预算降级语义明确：降级不再开新轮，但保留已有轮次结果交回收尾；是否
  做最终汇总由降级计划（`skipSynthesis`）决定，第一轮就降级时不做汇总。
- 备份/恢复安全与事务性：清单路径拒绝反斜杠、盘符、`.`/`..` 段并在解析后
  再做根目录包含检查；恢复改为在独立暂存目录完整展开并校验后整体替换，
  不再逐文件覆盖，旧版本多出的文件不会残留，也不会沿目标目录里的符号链接
  写出数据目录；应用或 MCP 仍在运行时拒绝备份与恢复。
- 自动更新安装：ZIP 内版本必须与 Release 完全一致；应用目录整体重建后原子
  替换，旧版本删掉的文件不会残留，回滚使用同盘旧目录而不是跨盘复制；安装器
  第二步换名失败时恢复旧目录。
- 预算降级改为结构化三态：`degrade` 不再被当成取消，任务图记跳过并用已有
  产出收尾；`stop` 仍按取消结算。
- 工作目录在每次 spawn 前重新解析并核对白名单，缩小授权后的 TOCTOU 窗口。
- Runner 使用流式 UTF-8 解码，跨 chunk 的汉字不再变成替换字符。
- MCP 幂等 claim 在拿到跨进程锁后重读磁盘，避免用锁前的陈旧查询覆盖已提交
  结果；上传配额预留按工作区分别统计，不再互相误伤。
- 沙箱只把真正的父目录判为越界，`..secret` 这类合法子目录仍纳入只读约束。
- 网络行为披露同步到当前的签名更新流程。

## 2.0.0-beta.8

- B01/B04 取消状态机：运行级 AbortSignal 传入任务图；runner 返回 CANCELLED
  时补写步骤终态、endedAt、原因与黑板状态，取消后不再派发新节点。
- B02 安全边界：工作区根同时拒绝「包含数据目录」与「位于数据目录内」，
  防止 Agent 通过工作区读到 `.icolink` 里的密钥与记录。
- B03 复核可信度：强制复核返回 `UNREVIEWED` 时任务不再完成，标记
  `needsHuman` 并按失败结算；质量规则显式报告未复核错误。
- B05/B06 触发器：启动时对账 `lastRunId` 并跟随 restored 子运行；
  TriggerStore 读改写整体加跨进程锁，避免多进程互相覆盖。
- B07 更新供应链：自动更新改用带 Ed25519 签名清单的 `update.zip`，先验签
  再校验 ZIP 哈希，缺失签名/哈希不符一律拒绝。
- B08 MCP 权限缓存改用配置文件内容 SHA-256，不再依赖 mtime+size。

## 2.0.0-beta.7

- 加固运行记录边界：`/api/state` 先按摘要 id 取回完整运行再 `publicRun`，
  恢复历史步骤元数据；`store.list()` 摘要补 `parentRunId`，重跑查重恢复有效。
- 地毯式加固可选数组访问：`steps/events/failures/harnessIds/graph.tasks`、
  审计/恢复/任务图快照、MCP 与前端直接遍历均加数组守卫；新增摘要记录与
  非数组字段的回归测试。

## 2.0.0-beta.6

- 修复升级/重启后启动页显示「连不上本地服务 / 服务内部错误」：`sessions.json`
  里的运行记录是摘要，没有 `steps`，`publicRun` 直接 `.map` 会抛错，导致
  `/api/state` 500。现在 `steps` / `harnessIds` 缺失时按空数组投影，并补了
  摘要记录的回归测试。

## 运维工具与打包记录（原未发布，随 2.0.0-beta.6 收录）

- 新增 `icolink doctor`：检查数据目录、配置、运行记录、Harness、审计、备份、
  磁盘余量与触发器常驻限制；有失败项时非零退出。
- 新增 `icolink backup` / `icolink restore`：备份整个 `~/.icolink`，逐文件
  SHA-256 清单，恢复前校验并在覆盖前自动保留当前数据。
- 运维手册补齐安装、首次使用、备份/恢复、升级/降级、卸载与故障排查：
  [`docs/operations.md`](docs/operations.md)。
- 新增 `npm run package:portable`：生成可携带 ZIP（含 `icolink.cmd`、安装说明
  与 `SHA256SUMS`）。已在 `2.0.0-beta.5` 上完成解压、体检、备份与删除演练。
- 新增 `npm run package:installer`：NSIS 按用户安装包（exe），安装时可选目录，
  自带卸载器；静默安装用 `/S /D=<目录>`。便携 ZIP、安装包与摘要已附到
  `v2.0.0-beta.5` Release。
- 安装包与内嵌 `icolink.exe` 支持 Authenticode 签名（`--thumbprint`）。本版用
  自签名测试证书验证链路，公共信任仍需正式证书。
- 完成 beta.4 ↔ beta.5 覆盖安装演练：版本切换正确，用户数据与卸载流程无损。
- 新增 `npm run compat`：用本机已装 CLI 跑真实链路；默认只列计划，`--yes`
  才调用，使用临时数据目录，不污染用户运行记录。

## 2.0.0-beta.5 — 结构治理收尾与失败可见性

2.0.0-beta.4 之后完成七批结构治理，并跑了第一次全量审计。行为与接口保持
兼容，用户能直接感知的只有两处；其余是内部重构，零行为改动。仍是预发布。

### 用户可感知的变化

- **失败不再静默**：下载、导出、保存、续跑、冻结等 26 个用户主动操作失败时，
  会提示「哪件事 + 为什么」；后台轮询与启动恢复失败保留控制台诊断。此前这些
  路径是 31 处空 catch，失败时点了没反应。
- **列表轮询更轻**：`/api/state` 改为下发 `publicRun` 投影，不再携带步骤正文。
  运行期间每 3 秒一次的轮询，从最坏接近 1.9 GB 降到与运行详情同构的摘要；
  界面读取的字段不变。

### 修复

- 跨进程幂等测试在 Windows Node 20 上的竞态：固定 250ms 等待改为等待子进程
  真正输出 claim 结果。
- 全仓格式化后 i18n 覆盖率测试误报：EN 表解析现在同时接受带引号与不带引号的
  键（Prettier 会去掉中文键的引号）。

### 内部结构治理

- 七批拆分：路由表驱动、`orchestrator` 按阶段拆开、`bridge` / 工作流编辑器 /
  触发器视图拆成模块；入口文件从 21,382 行降到 6,219 行（−71%）。
- 12 个跨模块数据结构补 JSDoc 类型（`src/types.js`，无运行时导出），并加字段
  守门测试。
- 全仓 Prettier 基线（189 个文件，仅排版），CI 的质量作业接入
  `format:check`；`npm run lint` 保持 0 error。
- 目录边界：`src` 225 个模块 / 713 条依赖 / 0 环；运行时依赖仍为 0。

逐批记录、白名单与门禁见
[`docs/architecture/refactor-plan.md`](docs/architecture/refactor-plan.md)；
审计问题与修复见
[`docs/architecture/audit-2026-12-13.md`](docs/architecture/audit-2026-12-13.md)。

### 验证

单测 1,419（1,401 通过 / 18 跳过）、E2E 7/7、视觉审计通过、行覆盖 92.34%、
`deps:check` 0 环、`format:check` 与密钥扫描通过；CI 五个作业全绿。

## 2.0.0-beta.4 — 汇合与子工作流的复审补丁

2.0.0-beta.3 发布后，并行审查又发现四个真实问题，这一版只修它们。
仍是预发布。

### 汇合

- **汇合开跑后，另一条分支失败不再误伤下游**：any 汇合在第一条分支成功后就会
  开跑，其余分支随后失败时，旧传播会穿过这个正在运行的任务，把它的下游整条
  标成阻断——汇合等于白设。现在传播遇到「结果未定」的任务就停。
- **上游全被条件跳过时不再卡死**：跳过不算成功，旧实现让汇合永远不就绪，收尾
  时被当成「依赖无法满足」取消，整次运行变成失败。现在上游都结束时放它进调度，
  由条件求值把它标成跳过，下游跟着跳过，运行不算失败。
- **拒绝「汇合 + 其它执行依赖」混连**：汇合策略作用在整个依赖集合上，混连时
  any 会把额外那条依赖也当成「可不等」；服务端校验与画布自检都明确拒绝。
  文件输入/产出不算执行依赖，不受影响。

### 子工作流

- **直接条件（`when.ref`）跟着改名**：子模板里用 `when` 的任务，展开后引用仍
  指向旧 id，启动校验直接失败。`branch.ref` 与 `when.ref` 现在都按子图 id 改名。
- **展开前缀不再撞名**：父图本来就可以有 `f1_x` 这样的 id，固定前缀会展开出
  两个同 id 任务。现在顺延到第一个不冲突的前缀。
- **CLI 也能展开**：`icolink workflows run` 之前没给模板库，引用存在的子模板也
  会被当成「已删除」；现在与 HTTP 启动路径一致，并把「展开失败」与「参数不合法」
  分开报。
- **画布映射去重**：条件/汇合节点会把同一批下游任务映射多次，重复 id 会让状态
  聚合多算几遍，还可能提前撞上落盘时的条数上限。

### 其它

- 运行图投影补上 `join`：界面终于能回答「这个任务在等几条分支」，而不是只看到
  依赖列表。
- 新增 8 条复审用例（汇合开跑后的传播、全跳过、混连拒绝、when 改名、前缀撞名）。

## 2.0.0-beta.3 — 汇合、子工作流与浏览器冒烟

2.0.0-beta.2 里明确留到下一批的两项（汇合节点、子工作流）已补完，并给
「静态检查看不到的那一层」加了真实浏览器冒烟。这一版仍是预发布。

### 汇合节点（Join）

- 画布新增 `join` 节点：**全部成功 / 任一成功 / 够数即可（quorum）**。
- 编译到下游任务的 `join` 策略，调度器按策略判定就绪；**失败传播也按策略判断**：
  any 汇合不会因为第一条分支失败就被连带阻断，最后一条失败才阻断；quorum 在
  「剩余分支凑不够数」时提前阻断并说明原因。
- 条件跳过不算成功：`skipped` 的分支不能满足 any，也不会让 quorum 提前放行。
- 策略随任务快照落盘，续跑与崩溃恢复保留同一份语义；已完成的依赖在续跑图里
  变成材料，汇合会把「已成功几条」一起带过去（`done`），any 不会重新等一遍
  剩下的分支，quorum 也不会因为依赖边变少而放宽要求。运行预演与属性面板都会
  显示当前策略。

### 子工作流

- 画布新增 `subflow` 节点，引用另一份模板；启动前展开成带 `f<n>_` 前缀的普通
  任务，执行层看到的仍是一张普通任务图。
- 子图入口接父级上游，父级下游等子图出口；参数按名字复用父级取值。
- 只支持一层：子模板里再放子工作流、引用自己、引用的模板被删、子图入口不是
  任务节点，都会以 400 明确拒绝（`workflow_subflow_invalid`），不会静默少跑。
- 画布映射把子节点指到它展开出的全部任务，运行状态按最差状态聚合显示。

### 测试与冒烟

- 新增 15 条汇合用例（归一化、就绪、失败传播、快照、编译、校验、画布）、
  11 条子工作流用例（展开、参数、嵌套/自引用、启动路径、落盘）与 2 条续跑保留
  策略的用例。
- 新增 `npm run test:e2e`：用本机 Chrome / Edge 打开真实页面，验证画布画出
  汇合与子工作流、预演显示汇合策略、设置页渲染「隔离与权限」，并断言无未捕获
  异常。没有浏览器的机器（含 CI）整组跳过。
- 依赖新增 `playwright-core`（仅 API，不下载浏览器）。

### 仍未做

- macOS `sandbox-exec` 仍只限写不限读；Windows 没有系统级沙箱。
- 跨项目撤销到进程退出仍有 kill 宽限。

## 2.0.0-beta.2 — 审查收口（C01–C05）

按 2.0.0-beta 的审查结果，完成可靠性、权限界面、界面体验、工作流增强与
测试补强五批。这一版仍是预发布。

### 可靠性（C01）

- **触发器草稿不再被刷新覆盖**：切换到别的视图再回来，未保存的改动会保留；
  正在编辑的触发器被别的窗口删掉时，草稿留成新建并明确提示，不再静默清空。
- **MCP 幂等记录不冒充成功**：pending / commit 写盘失败会明确返回失败；占位
  失败时拒绝提交，提交失败时运行照常返回但标注「幂等记录写入失败」。压缩日志
  加跨进程锁，不再覆盖别的进程刚追加的记录。
- **画布手势统一收尾**：节点拖动、画布平移、端口拖线都处理 `pointercancel`、
  `lostpointercapture`、`Escape` 与视图关闭；取消时回到按下时的位置。

### 权限界面（C02）

- **设置页新增「隔离与权限」**：沙箱模式（off / prefer / required）与沙箱内联网
  进了正式设置；旁边显示本机实际可用的机制、隔离维度与读取范围（macOS 的
  sandbox-exec 会明确写「读取不受限」）。
- **项目详情新增「跨项目共享」**：列出对外/接受到的只读授权、按目标项目建授权、
  撤销并显示被取消的运行；共享路径按项目工作目录显示，不直接铺绝对路径。
- **设置页新增「MCP 客户端」**：列出内置 default 与自建客户端，可新建、编辑、
  删除；`/api/mcp-clients` 提供同一套能力，建立/更新/删除都写 `perm.change` 审计。

### 界面体验（C03）

- **触发器实时状态**：视图打开时每 15 秒刷新一次（只在可见时跑）；状态面板补上
  「下次（预计）」「触发原因」「最近运行」，并展示最近失败。
- **任务中心与时间线**：运行详情可在「对话 / 任务 / 时间线」之间切换。任务视图
  合并任务图与步骤，显示执行者、依赖、耗时、重试、产物与错误，点一行回到对应输出；
  时间线按时间排事件，没有事件时用步骤时间兜底。
- **全文与材料**：单步输出可下载全文（`GET /api/runs/:id/steps/:stepId/output`）；
  图片材料按原始文件预览（`GET /api/runs/:id/materials/:mid/raw`），OCR 文本仍可读。

### 工作流（C04）

- **运行预演**：运行前静态推导可执行/条件/复核节点、并发、轮数、预算、沙箱与
  不可用的 Harness，不启动任何进程。
- **键盘编辑**：节点可 Tab 聚焦、方向键换选中、Enter 打开属性、空格不误触；
  出口端口可用 Enter 选起点、目标节点 Enter 连接、Escape 取消。
- **撤销/重做**：拖动、连线、断线、删除、新增、自动布局与属性编辑都可 Ctrl+Z /
  Ctrl+Shift+Z（Ctrl+Y）撤销重做。

### 架构与测试（C05）

- 前端继续拆模块：`run-views.js`、`trigger-status.js`、`workflow-preview.js`、
  `pointer-gesture.js`、`trigger-draft.js`，各自有纯函数测试。
- 新增真实跨进程幂等测试（两个 Node 子进程抢同一个键）与前端静态一致性测试
  （id 不重复、引用都存在、相对导入都存在）。
- **未做**：Join 汇合节点与子工作流需要 schema、编译与运行时一起改，留到下一批。

## 2.0.0-beta — 自动化工作流平台

这一版从「一次调用等一次结果」转向「提交任务、按游标取进展、按客户端分配权限」。
B18–B22 全部十个任务（A-401 … A-410）已完成：异步 MCP 与客户端权限、工作流模板与可视化编辑器、
触发器与崩溃恢复、跨平台执行沙箱与资源上限、多模态输入、跨项目共享与依赖、长期审计。

这一版按**预发布**发：功能与验收项都已完成，定级仍为 beta。

### 多模态输入（A-408）

- 附件不再是「前端把路径拼进指令」：图片、PDF、扫描件统一登记成**有 id 的材料
  清单**（`M1`、`M2`…），随运行记录落库，历史里能回看这次带了什么。
- 每份材料都带状态与原因：`text` / `extracted`（抽出了多少字、原始文件与纯文本
  副本两条路径）、`image`（**没有**抽出正文的图片；OCR 成功的会变成 `extracted`）、`empty`
  （扫描件之类没有可信正文）、`unsupported` / `too_large` / `failed` /
  `missing` / `outside`。**没有正文的条目不会被当成「已读」**。
- 按能力选执行者：材料里有图片时，只保留能力画像中 `imageInput` 已确认的参与者；
  一个都没有就拒绝运行（409），而不是把图发给只会读文本的 CLI。
- 运行工具条上新增「材料」入口：列出每份材料的 id、状态与原因；点开按份拉正文
  （单次 2 万字上限，截断会标出来）。没有正文的显示原因，不是「请求失败」。
- 汇总提示词带「输入材料索引」，最终答案可以写「据扫描件 [M2]」，和任务来源
  编号 `[t1]` 是同一套方括号约定。
- 预算：单次 12 份（超过直接拒绝，不静默丢弃）；单份注入 8000 字、整段清单
  12000 字——内置 Harness 的指令走 argv，Windows 命令行上限 32767 字符，再大
  就 spawn 失败。解析预算沿用上传阶段的单份超时与整批截止时间。
- 图片 OCR：装了 tesseract 时按 TSV 版面重排，没装时明确写「未做 OCR」；
  附件 chip 会区分「没引擎 / 识别为空 / 超时 / 张数用完」。
- 「材料 → 结论」的逐句引用：`[M1:12-18]` 会校验行号并摘出对应正文，无效引用
  保留并附原因；单 Agent 运行（不汇总）同样校验。

### 审查加固（A-407 / A-408 / A-410）

- **沙箱程序必须可信**：探测到的 bwrap / sandbox-exec 要满足「属主 root、
  每一级祖先都不可被同组或其他用户改写」，否则不算可用。`required` 下直接
  拒绝启动，`prefer` 下说明原因按未隔离跑；界面与策略用同一个结论，不会出现
  「界面说可用、一跑就 409」。自检同样走这套策略。
- **材料的截断不再含糊**：整段预算按条分配，被切掉的条目逐条标「有截断」，
  没进正文的列编号让 Agent 去读文件；引用校验对截断过的材料按全文重读，
  不再把「第 200 行」误判成越界。
- **分支 / 续跑**不自动继承材料，但会在运行说明与指令里写明「原运行带了 N 份，
  本次没有继承」——静默丢材料比丢材料更糟。
- **上传目录有 1 GB 总占用上限**：到顶时拒绝新上传并要求清理，不自动删旧批次
  ——历史运行的材料还指向里面的纯文本副本。
- **审计**：`run.end` 带材料数量、材料 id、无正文份数与引用有效/无效计数；
  设置里改沙箱模式、资源上限、工作区根都落 `perm.change`（只记模式与数量，
  不记路径原文）；恢复记录带 blocked/复用/待跑计数，不再把 runId 写成 stepId；
  导出支持 `?mcp=1`，与查询用同一套筛选。
- **路径掩码**覆盖 `\\?\C://…`、Git Bash 的 `/c/Users/…` 与分隔符混用；
  读侧单文件 16 MB 上限，外部进程往审计文件里追加大段内容也不会把服务拖垮。
- **文件名**里的双向控制字符（`invoice\u202Etxt.exe` 这类视觉欺骗）会被压平；
  上传文件权限收紧到 0600。

### 跨项目工作流（A-409）

- 新增**显式、单向、只读**的跨项目共享：`POST /api/projects/:id/shares` 建授权
  （目标项目 + 一组源项目内路径），运行用 `imports: ['shr_…']` 引用。没有默认
  共享；路径必须在源项目工作区范围内（realpath 校验，符号链接逃不出去）。
- 共享**只给读**：路径只进沙箱只读挂载与提示词的「跨项目共享材料（只读）」一节，
  不改变 cwd、写权限或 Harness 凭据。授权记录是字段白名单——凭据字段即使被塞
  进来也会被丢弃。
- 跨项目任务依赖：创建运行时带 `dependsOnRuns`，会等依赖运行**成功结束**再开跑
  （轮询 250ms、上限 30 分钟）；失败/超时/消失都让本运行失败并写清原因。
- 撤销授权 `DELETE /api/shares/:id` 立即生效，并取消本进程里正在使用它的运行。
- 运行记录写 `crossProject`（授权编号、来源项目、路径、指纹）与 `dependsOn`
  （运行 id、所属项目、起始状态）；审计流在 `run.created` 里记「从哪些项目流过来」，
  不记路径。
- 边界：目前只有 HTTP/API，无图形界面；未启用沙箱时「只读」是策略与记录边界，
  不是硬隔离（同一 OS 用户本来就能读）。**sandbox-exec（macOS）只限写不限读**，
  `run.sandbox.readScope` 会写 `unrestricted`。
- 审查加固：每次 spawn 前复核共享路径的 realpath 与 dev/ino（解析后被换成
  链接会失败关闭）；授权文件按时间戳重读并用 fsync 落盘（撤销不会被陈旧实例
  写回复活）；空路径、凭据文件、包含目标项目工作区的路径在建授权时直接拒绝；
  续跑/分支/人工接管沿用原授权并重新校验；共享段对项目名与路径做压平；等待
  依赖期间取消记 CANCELLED；授权建立与撤销都进审计，依赖数量也记一笔。
  硬链接文件不能直接共享；icolink 自己的数据目录（配置、会话、审计）不能再被
  设为工作区。

### 长期任务监控与审计（A-410）

- 新增一条独立的审计流：`~/.icolink/audit/audit-YYYY-MM.jsonl`，append-only、
  按月分文件，崩溃最多丢正在写的那一行。它与会话记录里的 `run.events` 不是
  副本关系——后者只在内存里留最近 200 条，还会随保留策略一起清掉。
- 记录什么：运行创建 / 状态变化 / 结束、Agent 排队 / 启动 / 停止 / 重试换人、
  预算快照与超限处置、权限变更（完全访问开关与 MCP 客户端）、异常与孤儿收尾、
  恢复续跑。状态机拒绝的回退（`rejected`）单独记一条——「它为什么没退回去」
  本身就是关键决策。
- 不记什么：指令正文、输出内容、命令行参数与环境变量的值。只留长度、字节数、
  变量名；路径按家目录（`~`）与工作区根（`<root:n>`）掩码。写、读、导出三处
  共用同一套脱敏，导出还会对旧文件再过一遍。
- 工具调用：对能给出结构化流的 Harness（目前是 Claude 的 `stream-json`），
  每次调用记工具名、参数**键名**、耗时与成败；其余 Harness 是纯文本透传，
  只有子进程粒度。参数值本身是内容，不进审计。
- 设置 → 运行时新增「审计保留天数」（默认 30，0 = 永久）。清理按**整月**删
  文件（append-only 不重写），实际保留可能略多于设定天数；`audit status`
  显示的是实际覆盖区间，不是配置值。
- 查询与导出：`icolink audit list / export / status / prune`（`prune` 默认只
  列出，`--yes` 才删）；界面上在「统计」弹窗里加了「审计」页签，支持时间范围、
  类型、关键词筛选与 jsonl 导出。导出的 jsonl 带头尾哨兵行，尾行写明条数与
  是否截断；csv 按 RFC 4180 转义。

### 异步 MCP（A-401）

- `icolink_dispatch` 默认**立即返回 runId**，任务在后台继续；`wait: true` 保留旧的阻塞行为。
- 新增 `icolink_get_events`：按 `afterSeq` 读增量事件，返回 `nextSeq` / `hasMore`；
  事件只保留最近 200 条，游标太旧时 `trimmed: true` 明确告知，不假装「没有新事件」。
- 新增 `icolink_cancel`：协作式停止，返回当前状态与说明。
- 幂等：带 `idempotencyKey` 时同一键 + 同一内容只创建一次运行；内容不同报冲突；
  在途重复提交返回「处理中」；键对应运行已被清理也明确报错。
  跨进程用锁文件（`O_EXCL`）互斥，内存未命中时读盘，两个 MCP 进程不会同时启动同一任务。
- 配额：每个客户端的活跃运行数（默认 8）与每分钟提交数（默认 30）有上限，`--max-active` / `--rate` 可调。
- 必须完成 `initialize` 握手才能调用工具。
- 超时与预算：`timeoutSec` 先夹到 10–3600 秒；`budget` 逐项取 `min(全局设置, 请求)`，
  策略只能更保守——客户端不能靠参数把用户设置的预算闸抬掉。

### 工作流模板（A-403）

- 把一次运行的任务图保存成模板（界面「保存为模板」或 `POST /api/runs/:id/workflow`），
  模板只保留设计字段，不含某次运行的状态与输出。
- 支持参数（`string` / `number` / `boolean` / `enum`，可加 `pattern`、`maxLength`），
  任务标题与描述里的 `{{name}}` 在启动时替换；参数不合法在启动前 400。
- 默认 Harness、协作模式、轮数、超时（10–3600 秒）与预算随模板保存并透传。
- 每次更新版本 +1；支持复制、删除、导出与导入（id 冲突时另起新 id，不覆盖）。
- 保存与导入时校验引用：不存在的 Harness、悬空依赖、空图都会被拒绝。
- 带图的模板走 `lead` 的「现成图」执行路径，不再让主管重新拆解。
- CLI：`icolink workflows list / show / run / export / import / copy / rm`。

### B20 审查修复

- **运行中不列为可恢复**：`ownerPid` 等于当前进程、控制器还在的运行，不再被
  当成「被打断」。此前刷新一次页面就会出现恢复提示条，点一下就双跑。
- **检查点记录「节点开始执行」**：只在定局时写盘会让崩溃瞬间的节点保持
  「没开始」，恢复时被直接重跑；现在 `task_start` 也落盘，幂等守卫才有对象。
- **检查点补齐续跑字段**：描述、需求、产出、复核者与复核/重试策略都带上。
  此前恢复出来的任务只剩标题，复核会被静默跳过。
- **模板自带的预算也夹紧**：此前只有显式传入的预算按全局设置夹，
  一份导入模板的 `degrade` + 24 小时可以原样生效。
- **停用的触发器不能从 webhook 叫起来**。
- 恢复与触发都加了并发守卫（同一运行/触发器同时只允许一次）；
  恢复列表跳过已取消的运行；失败回写只覆盖最近一次运行的状态；
  同一原因重复跳过不再反复重写 `triggers.json`；文件监听路径按触发器
  自己的工作目录解析。
- **（既存缺陷）关窗不取消正在跑的运行**：`desktop/main.js` 拿 `run.status`
  过滤活跃运行，而记录里只有大写的 `state`，判据恒为假——关窗时一条都没取消，
  子进程继续跑，下次启动被当孤儿收掉又被建议恢复。改读 `state` 并抽成
  `desktop/quit.js`（可单测），单条取消失败不再吃掉其余运行。

### 界面：三个目的地与触发器视图

- 侧栏顶部新增目的地导航：会话 / 工作流 / 触发器（⌘1、⌘2、⌘3）。
  「工作流」不再挤在运行工具栏里——工具栏装的是作用于当前视图的动作。
- 工作流从整屏弹窗改成主区视图：模板列表进侧栏，画布铺满主区。切走再回来
  保留画布、选中项与未保存的改动（以前关掉就丢）。
- 新增触发器界面：列表、表单（模板 / 定时或路径 / 参数 / 预算 / 开关）、
  状态面板（上次结果、失败原因、调度是否挂起）、立即触发 / 停止 / 删除。
- 崩溃恢复入口挪到侧栏：「会话」上的徽标显示待恢复条数，别的目的地也看得见。
- 导航条左侧 2px 状态轨：选中时是强调色，有异常（待恢复、触发器失败）时变告警色。
- 文件监听加入 1.5 秒预热窗口：刚挂上时系统会把已有文件当成一轮事件报一遍，
  以前开一次应用就会替用户跑一轮没人要求的任务。
- 触发器摘要补 `lastRunId`：界面据此决定「停止最近一次」能不能点。

### 自动触发器（A-405）

- 四种来源：定时（每 N 秒）、文件变化（监听路径，去抖合并）、外部事件
  （`POST /api/triggers/:id/fire`，可设口令）、手动。
- 每条触发器绑定一个模板，可带参数、项目、工作目录、执行者与预算；
  启动走 `workflows/launch.js`，与「运行模板」同一套校验（项目范围、
  目录归属、模板有效性、Harness 可用性）。
- 启用/停用；每次触发记录原因与运行 id；被拦下（限频、去重、模板失效）
  也会把原因写回触发器。
- 去重：事件键 + 去抖窗口，同一事件只跑一次；外部事件用 `eventId` 幂等。
- 限频：最小间隔（默认 60 秒）与每小时次数（默认 6 次）。
- 预算只能更严：逐项取 `min(全局设置, 触发器)`，策略只能更保守。
- 失败通知：运行结束回写 `lastState` / `lastError` 与最近 5 次失败。
- 手动取消：`POST /api/triggers/:id/cancel` 取消最近一次运行。
- 定时器与文件监听只在常驻服务里启动，一次性 CLI 命令不会排定时器。
- CLI：`icolink triggers list / add / enable / disable / fire / rm`。

### 工作流自动恢复（A-406）

- 每个节点定局时写一份执行检查点到 `~/.icolink/checkpoints/<runId>.json`：
  节点状态、产出文件引用、工作目录、设计图与节点映射。
- 进程重启后识别被打断的运行，给出「可自动恢复 / 需要确认 / 无需恢复」三种结论，
  而不是把整次运行当失败丢掉重来。
- 恢复复用既有续跑逻辑：已完成节点的成果继续用（并核对文件是否还在），
  只补没做完的部分；恢复前先把检查点里的节点状态回灌进运行记录。
- 幂等保护：崩溃瞬间正在执行的节点默认不自动重跑（写盘结果未知），
  需要人确认；节点可标 `recoverySafe: true` 允许自动重试。自动恢复过一次的
  运行再次崩溃转人工，不会无限重试。
- 每次恢复写 `recovery` 记录（结论、原因、次数、重跑/复用节点、恢复到哪条运行）
  并推 `kind: "recovery"` 事件。
- 设置 → 运行时新增「崩溃后自动恢复」开关（默认关闭）。打开后常驻服务在监听成功时
  只续跑「可自动恢复」的那一类；崩溃瞬间有节点在跑、或已有失败节点的运行仍要人工确认。
  只认严格的 `true`；命令行 `icolink recover` 始终是只读巡检。
- 桌面端顶部提示条、`icolink recover list / apply / drop`、
  `GET|POST|DELETE /api/recovery`。默认不自动开跑——只读巡检不该启动 CLI。

### 可视化工作流编辑器（A-404）

- 顶部「工作流」打开整屏编辑器：左侧模板、中间画布、右侧配置，不需要手写 JSON。
- 五种节点：任务、验证、条件、文件输入、文件产出；拖拽移动、从出口拖到目标节点
  连线、点连线删除、Delete 删除选中节点。
- 验证节点编译成上游任务的复核者与返工上限；条件节点编译成下游任务的 `when`
  （比较上游输出文本，四个操作符、可取反），不成立的一侧连同下游一起跳过；
  文件节点编译成任务的输入/产出清单并写进任务说明。
- 并行 = 没有依赖边；一个节点最多属于一个条件分支；连线成环、条件缺分支、
  验证节点多上游、文件节点空清单都会在保存前被拒。
- 运行后按节点显示执行状态（完成 / 失败 / 未执行 / 已跳过），可一键定位失败
  节点；「重跑选中节点」重跑该节点与全部下游，已完成的上游继续复用。
- 运行工具栏新增「存为模板」按钮：把一次运行的任务图直接保存成模板。
- 模板保存画布坐标；编辑器每次保存版本 +1。
- 从模板启动的运行会额外保存一份设计图（节点类型、条件、分支、文件、坐标），
  所以「存为模板」能把运行原样存回画布；普通运行不带这份数据。
- 条件跳过的任务不计入完成、不参与复核与质量检查；全部跳过时运行记为完成
  （带说明），不误报失败。
- 保存与启动时校验：空任务说明、缺 `ref` 的条件、分支汇合、危险正则都会被拒绝。

### MCP 客户端权限（A-402）

- 每个客户端一份权限：允许的 Harness、项目、工作区、协作模式、动作
  （`read` / `dispatch` / `cancel` / `budget`）与高风险确认。
- 身份由启动命令 `icolink mcp --client <id>`（或 `ICOLINK_MCP_CLIENT`）决定，
  协议里的 `clientInfo` 只是客户端自称。指定不存在的 id 会拒绝启动，不回落默认。
- `icolink mcp-clients list / show / add / remove`，权限变更写审计；
  权限表存 `mcp-clients.json`，与 settings 分开——保存设置不会复活已撤销的权限。
- 每次调用按文件变化重读权限：收紧或删除**下一次调用就生效**，不必重启客户端。
- `read` 的边界：列 Harness 不会 spawn 本机 CLI，读工作空间不会冻结快照。
- 审计 `mcp-audit.json` 记录调用来源与权限变更（不记 prompt）；
  两个文件都改为追加日志，多进程同时使用不互相覆盖。
- 未传 `--client` 时使用内置 `default`，与升级前一致；`confirm` 挡手滑不挡注入——
  README 明确写了这条边界。

## 1.3.0-beta — 可续跑的会话与项目化

本版的主题是「一次运行不再是终点」：历史可以接着跑、可以换参数重来，
成果有索引、有来源、有导出的形状；同时把前几版留下的静默降级逐条关掉。

### 会话与成果

- 会话存储分文件：`sessions.json` 只做索引，每条运行落在 `runs/<runId>.json`，
  原子写入（fsync + rename），旧版整份文件自动迁移并留备份（P-301）。
- 历史保留条数可配置（4–500，默认 40），设置里改完当场生效；
  统计改为读取磁盘上保留的全部历史，并如实报告覆盖范围（P-301 / P-310）。
- 续跑（P-302）：先预演「复用几个、重跑几个」，执行前 `lstat` 核对成果；
  产出已被删掉的已完成任务会降级为「重新执行」，失效文件从材料清单移除。
- 分支（P-303）：默认在 `<父工作区>/.icolink/branches/<id>/` 建独立工作区，
  只复制父运行成果清单里的文件；显式指定与父运行相同的目录会被拒绝。
- 成果管理（P-304）：附件、任务产出与最终交付收进统一索引（sha256、归属、
  执行者、任务），重复文件互相指认；路径校验按真实路径判断，覆盖 macOS
  `/var` 与 Windows 路径别名。
- 附件预览与导出（P-306 / P-307）：分页预览、二进制识别、ZIP 任务包导出。

### 协作与执行

- 多项目管理（P-309）：项目只能收窄全局工作区；非法项目 ID 明确 400，
  不再静默退化成全局运行。
- 共享工作空间（P-308）：任务、成果、知识条目与黑板聚合成快照；
  MCP 的运行查询、黑板、工作空间、预算入口统一检查项目范围。
- 协议转译（P-311）：Anthropic Messages ⇄ OpenAI Chat Completions 的能力表、
  转发前预检、上游错误按对端词汇表返回；不支持的能力明确 400，不静默丢弃。
- 网络行为（P-312）：`src/network.js` 是唯一台账，设置页与 README 同源，
  测试对着代码里的每个请求调用点核对。

### 修复

- 单步与汇总的输出**落盘上限与内存一致（2 MB）**：此前落盘只留 6000 字符，
  而界面刷新、续跑、导出、统计全都读盘，等于全都在看截断版。
  汇总输出此前连内存上限都没有，一并补上。
- 产物登记按入参下标映射，不再因路径别名（`/var` ↔ `/private/var`、
  Windows 8.3 短名、junction）丢掉 `artifactId`，预览链路随之恢复。
- 保留策略不再裁掉运行中的记录；裁剪失败不会让服务停摆。

## 1.2.0-beta — 协作执行内核

任务状态机、进度反馈、Harness 级并发、结果质量评估与自检。
详见 README 的 v1.2 一节。

## 1.1.0 — 稳定性与安全

子进程输出管线（脱敏状态机、原始字节预算、进程树清理）、上传与路径防护、
Harness 级环境变量隔离、完全访问单次授权、黑板权限加固。
详见 README 的安全模型一节。
