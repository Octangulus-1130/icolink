# iColink 3.0.0 发布说明

2027-01-02

iColink 3.0.0 是 3.x 正式版：围绕“多 Harness 协作更可解释、更可控、更可评估”完成工作台与协作升级，并补齐真实 Harness 门禁与发布校验。

## 本次升级面向用户的主要变化

iColink 3.x 是一次围绕“多 Harness 协作更可解释、更可控、更可评估”的大版本升级：

- **更清晰的工作台与画布**：冷灰低饱和工作台视觉；计划卡与运行画布统一显示节点类型图标、真实依赖/并行分组、复核与汇总关系；节点检查器展示“为什么选择这个执行者”、结构化复核意见、finding 状态与上下文摘要。
- **更稳健的 Harness 适配层**：统一 HarnessAdapter 契约与兼容矩阵（`icolink compat matrix`）；空输出/超时/取消/空 usage 明确区分；新增状态只记事实，不把失败或未知伪装成成功。
- **有界评分派活（默认 `assist`）**：基于历史实证评分给出低权重辅助建议（可信下界、样本缩放、置信档），可随时在“设置 → 评分与派活”切换为 `off`；旧版被强制写死的 `off` 会一次性迁移为 `assist`，显式保存的 `off` 保留。另提供默认关闭的探索采样开关与只读“校准概览”。
- **强化协作能力**：
  - 结构化交接黑板与 finding 生命周期（人工可标记已处理/接受风险，写审计，不改写原始复核结论）；
  - 接力 `relaySegments`（每槽职责/目标/交付/边界/交接契约）与圆桌角色化 `roundtableRoles`；
  - 运行中受控插话 `steer`（下一步生效，不打断已完成步骤）；
  - 2–4 次运行并排对比（状态/耗时/步骤/质量/复核/token/费用三态/finding/产物与结论差异）；
  - 只读协作时间线（谁在何时做了什么、等待原因、当前阶段，不带正文）。
- **工作区隔离与合并者 MVP（opt-in）**：设置 `workspaceIsolation: task` 时，写文件 maker 任务在授权根内独立目录工作，非重叠且基线未变才自动合并；冲突/基线变化/不安全目标进入冲突列表交人工处理。默认保持 `shared` 行为不变；该能力是文件可见范围与冲突控制，**不是 OS 安全沙箱**。
- **费用与预算口径更诚实**：统一 `measured / estimated / unknown` 三态；API 未返回计价时显示“未知（API 未返回计价）”，**不按 0 计费**，也不会因费用未知误判超限或阻断 Token/时长预算。
- **治理与本地评测实验室**：HTML/Markdown/导出/诊断包统一治理摘要（脱敏、有界、旧记录兼容）；新增只读离线评测任务集与报告 `icolink eval list|report`（不启动 Harness、不调用模型、不耗额度）。
- **更完整的发布校验与演练**：Windows/macOS 打包与发布校验脚本、`verify-release` 资产哈希/签名校验、备份恢复与边界/压力演练证据。

## 已验证与已知限制

**本次发布前门禁实测通过：**

- 全量单元/集成测试：`node scripts/test-run.mjs` → `3000 total / 2972 pass / 0 fail / 28 skip`。
- 安全/权限/沙箱/MCP/脱敏/审计/provenance/资源限制/工作区隔离/adapter 专项（20 个测试文件）：`171 total / 164 pass / 0 fail / 7 skip`。
- 选定浏览器 E2E（g1/g3/g4/g5/c3-findings/f3-blackboard/g6-timeline/b6b-steer/c6-compare/i1-workspace-isolation/exploration/calibration）：`29 total / 29 pass / 0 fail / 0 skip`。
- `lint` 0 error（97 条存量 warning）、`prettier --check`、`deps:check`（0 违规，492 modules / 2028 dependencies）、`check:secrets`、`visual:check` 通过。
- 真实 Harness（临时隔离目录，全部有界短调用、费用未知不编 0）：
  - A 真实独立复核 PASS（`run_Bf9mL65FbLQi`，OpenCode maker → DSH checker，`PASS`、`independenceOk=true`）；
  - B 真实 `relaySegments` 两跳 PASS（`run_aSgUENW2W1wj`，结构化交接两槽完成）；
  - C 运行中动态改派 PASS（`run_03-ynHjJcGVu`，修复内存 `TaskGraph` 同步并新增 HTTP 改派路由）；
  - D 真实杀服务进程树→重启恢复闭环 PASS（`run_mvhezfXJTMmt`，已完成步骤不重跑、0 孤儿）；
  - E 三 Harness 全部成功 PASS（`run_TyZmutyWcFh4`，codex/opencode/dsh 在显式图三任务中全部 COMPLETED）；
  - F steer 下一步 PASS（`run_03-ynHjJcGVu`）；失败隔离/双 Harness 并行汇总（`run_jnYQ2uDwZn7F`、`run_mkxYT2tTLJkz`）与 WorkBuddy `not_ready` 失败表达（`run_rab3KSK7-ZoB`）亦已真实记录。
- 性能基线：离线微基准脚本 `scripts/bench-3x.mjs` 可复跑，结果见 `docs/evidence/3x-performance-2027-01-02.json`（不设硬阈值）。

**已知限制（如实说明）：**

- **可选真实场景**：角色化圆桌 `roundtableRoles` 真实多轮与真实 `workspaceIsolation:task` 文件冲突/合并未消耗额外额度实跑，仅有单测/E2E/受控证据（两类能力本身已实现并有回归覆盖）。
- **兼容性**：本机检测到 Codex/OpenCode/WorkBuddy/DeepSeek Harness；Codex 上游流式网络偶发 `Reconnecting...`/超时（重试/恢复后可成功），WorkBuddy 需本机登录（未登录时如实报 `not_ready`；临时隔离环境无登录态），DSH 需选择模型（未选模型回落 deepseek-official 可能 401）；其他预设未安装未实跑。
- **签名/公证现状（未变）**：Windows 安装包仍只有自签名测试证书（`CN=icolink beta (self-signed)`），自签名不受公共信任（`Get-AuthenticodeSignature` 显示 `UnknownError`），公开分发仍需正式 OV/EV 证书或 Azure Trusted Signing；macOS 产物（`arm64`/`x64` 的 zip 与 dmg）由 CI macOS runner 构建，仅 ad-hoc 签名，无 Developer ID 签名与公证，macOS 真机未实测。
- **发布后收尾修复说明**：`v3.0.0` tag 与已发布二进制早于 main 上随后提交的两处健壮性小修复：`5a0943b` `cleanupSimpleDir`（仅修复 macOS `/var`→`/private/var` 与 Windows 8.3 短 TEMP 下简单只读自动运行结束后空临时目录清理被跳过）与 `89049a9` `atomicWriteJson`（仅 Windows rename 的瞬时 `EPERM`/`EACCES`/`EBUSY` 有界重试，避免快速连续写入与后台 ACL 收紧/杀毒扫描冲突时草稿存储瞬时失败）；均不影响安全校验、数据或运行结果；是否发布 3.0.1 由主人决定。
- **其他既有边界**：960px 等窄桌面右栏依赖 90% 最小缩放与滚动/平移；`workspaceIsolation: task` 不是 OS 沙箱且不自动删除隔离目录；审批/团队多用户/云托管不在本版本范围。

## 升级注意事项

1. **版本与数据**：本版本为 `3.0.0`（`package.json` / `package-lock.json` 已升至 `3.0.0`，tag 为 `v3.0.0`）。旧 `~/.icolink` 数据保持兼容；v1 配置评分派活里被写死的 `off` 会在应用正常启动时一次性迁移为 `assist` 并落盘，显式保存的 `off` 不会被改写。
2. **默认行为变化**：评分派活默认 `assist`（只作低权重辅助，可在设置切回 `off`）；其他默认行为（`workspaceIsolation: shared`、探索率 0、事件落盘关闭、沙箱 off、自动恢复关闭）保持不变。
3. **备份**：升级前建议在应用内或 CLI 执行备份（`icolink backup`），保留旧版本数据与发布资产；本版本不会自动删除旧运行或工作区文件。
4. **费用显示**：学校 API 等不返回计价的 Harness 会显示“费用未知（API 未返回计价）”，这是预期行为，不是错误；预算仍可按 Token/时长控制。
5. **自动更新**：自动更新只接受带 Ed25519 清单签名（`SHA256SUMS.txt.sig`）且 update ZIP 哈希与包内版本一致的新版本；macOS 打包版不自动替换 `.app`，请下载对应 macOS 包核对摘要后手动更新。

## 发布资产

- `icolink-3.0.0-update.zip`（应用内自动更新包）
- `icolink-3.0.0-setup-x64.exe`（Windows x64 安装包，自签名测试证书）
- `icolink-3.0.0-portable-win-x64.zip`（Windows x64 便携包）
- `icolink-3.0.0-mac-arm64.zip`、`icolink-3.0.0-mac-arm64.dmg`（macOS arm64，ad-hoc 签名）
- `icolink-3.0.0-mac-x64.zip`、`icolink-3.0.0-mac-x64.dmg`（macOS x64，ad-hoc 签名）
- `SHA256SUMS.txt`、`SHA256SUMS.txt.sig`（SHA-256 清单与 Ed25519 分离签名，覆盖全部 7 个二进制资产）

使用 `node scripts/verify-release.mjs --dir dist/3.0.0 --version 3.0.0` 校验全部资产的哈希与清单签名（实测通过：7 个二进制资产哈希一致，`SHA256SUMS.txt.sig` Ed25519 签名校验通过；`--mac x64` 与 `--mac arm64` 校验亦通过）；旧 `2.5.0` 发布资产与 Release 保持不变。
