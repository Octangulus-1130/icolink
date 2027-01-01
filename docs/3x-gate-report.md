# iColink 3.x 发布门禁报告（2027-01-02）

- 分支/提交：`feature/icolink-3x-upgrade` @ `352fbc1`；`package.json` 保持 `2.5.0`（未 bump、未 commit/push/tag/Release）。
- 结构化证据：[`docs/evidence/3x-gate-2027-01-02.json`](evidence/3x-gate-2027-01-02.json)、[`docs/evidence/3x-performance-2027-01-02.json`](evidence/3x-performance-2027-01-02.json)。
- 门禁结论：**质量/安全/性能/构建准备通过；真实 Harness 门禁仅部分通过，仍不建议无条件进入 3.0.0 正式发布**（详见第 6 节）。

## 1. 环境与隔离

- Windows x64 / Node.js `v26.15.1`；全部真实 Harness 调用使用 `%TEMP%` 下独立临时 `ICOLINK_HOME` 与空临时工作目录。
- 临时配置：`workspaceRoots=[临时工作目录]`、`planner.llm.enabled=off`、`secrets={}`（未复制真实数据）、`overrides={}`、`empiricalScoring.enabled=false`、`sandbox.mode=off`；未读写 `~/.icolink`、`~/.codex` 等真实数据/配置。
- 检测到的真实 CLI：Codex `codex-cli 0.167.0-alpha.3.2`、OpenCode `opencode v2.6.4`、WorkBuddy `2.185.0`、DeepSeek Harness `0.2.2-rc.5`（本机 `list --json` 均 `ready`；实际 c-alt 复核步骤 WorkBuddy 运行期返回 `not_ready`）。
- 仅在临时配置中新增受控失败用自定义 Harness `custom_gatefail`（`cmd.exe /c exit 1`，非真实模型调用，不冒充真实 Harness）。
- 运行结束已清理临时目录与临时日志，未杀掉任何其他 bot/系统进程。

## 2. 性能基准（离线、可复跑）

脚本：`node scripts/bench-3x.mjs --out docs/evidence/3x-performance-2027-01-02.json`（纯离线合成输入，不启动 Harness/模型；**不内置通过阈值**）。

| 基准 | 迭代 | 平均 ms | 峰值 RSS MB |
| --- | ---: | ---: | ---: |
| `buildGraphView`（32 节点/38 边） | 1500 | 1.988522 | 90.44 |
| `boundGraphView`（32 节点） | 2000 | 0.315650 | 90.36 |
| `assignHarness`（assist，4 候选） | 20000 | 0.001657 | 94.40 |
| `assignHarness`（exploration 抽样，4 候选） | 20000 | 0.001757 | 95.78 |
| `buildCalibration`（24 合成运行） | 80 | 3.154551 | 93.94 |
| `buildTimeline`（32 任务/32 步骤/60 事件） | 500 | 0.474889 | 95.27 |
| `buildCompareMatrix`（4 运行） | 300 | 3.123142 | 95.91 |
| `buildEvalReport`（示例 fixture 72 结果） | 30 | 2.982987 | 97.14 |

说明：微基准单次运行实测值，仅作 3.x 热路径基线观察；不把数值包装成 SLA 或硬阈值。

## 3. 安全与质量门禁（真实计数）

| 检查 | 命令 | 真实结果 |
| --- | --- | --- |
| 全量单测 | `node scripts/test-run.mjs` | **2997 total / 2969 pass / 0 fail / 28 skip**（与基线一致，102.3s） |
| 安全专项 | `node scripts/test-run.mjs` + 20 个 security/permission/sandbox/mcp/redact/audit/provenance/resource/workspace-isolation/harness-adapter 测试文件（清单见证据 JSON） | **171 total / 164 pass / 0 fail / 7 skip** |
| 选定 E2E | `node --test --test-concurrency=1` 与 `e2e/g1,g3,g4,g5,c3-findings,f3-blackboard,g6-timeline,b6b-steer,c6-compare,i1-workspace-isolation,exploration,calibration` | **29 total / 29 pass / 0 fail / 0 skip** |
| Lint | `npm run lint` | 0 errors / 97 warnings（存量 max-lines/complexity/无效 disable 警告） |
| 格式 | `npx prettier --check .` | 通过（最终文档/脚本已格式化） |
| 架构依赖 | `npm run deps:check` | 0 违规（492 modules / 2028 dependencies） |
| 秘密扫描 | `npm run check:secrets` | 通过，未发现凭据 |
| 视觉审计 | `npm run visual:check` | 通过（无溢出/越界/遮罩问题） |

## 4. 真实 Harness 门禁结果（临时隔离目录，预算内 8 次调用尝试）

| 场景 | Run ID | 状态 / 结果 | 耗时 | 真实步骤 / 复核 | Token / 费用 | 判定 |
| --- | --- | --- | ---: | --- | --- | --- |
| a) 双 Harness 并行 + 汇总 | `run_jnYQ2uDwZn7F` | COMPLETED / ok | 28402 ms | codex:COMPLETED(13279ms, len 3)、opencode:COMPLETED(4316ms, len 3)、汇总 codex:COMPLETED(15060ms, len 141) | 9708 measured / cost unknown（不编 0） | **PASS** |
| b) 接力 `relaySegments` | `run_aoSJkbsxcnPH` | CANCELLED | 121814 ms | 首棒 codex:TIMED_OUT（约 119s 无任何输出，outputLength 0）；第二棒未执行；2 个槽的 role/objective/deliverable/boundaries/handoffContract 均落盘且非空 | unknown / unknown | **BLOCKED**（结构化契约已生效，但完整两跳未证；未循环重试） |
| c) 独立复核（显式图，尝试 1） | `run_SdS_DkAOJT9A` | CANCELLED | 151759 ms | 显式图强制 reviewer=opencode；maker codex:TIMED_OUT（约 149s 无输出），复核步骤未到达 | unknown / unknown | **BLOCKED** |
| c) 独立复核（显式图，尝试 2：opencode → workbuddy） | `run_rab3KSK7-ZoB` | FAILED | 7907 ms | opencode maker:COMPLETED(5059ms, len 3)；workbuddy checker:FAILED `not_ready`(2737ms)；review 记录 `UNREVIEWED`、`independenceOk=true`、`policy=different-harness`、issue 0；任务 FAILED/needsHuman；quality `defective` | tokens 0 measured / cost 0 measured（失败 checker 回报，不据此推断真实价格） | **BLOCKED**（复核步骤真实到达但未产出 PASS/REQUEST_CHANGES verdict 与 findings，不写成通过） |
| d) 失败隔离 / 单 Harness 失败 | `run_mkxYT2tTLJkz` | COMPLETED / partial | 4534 ms | opencode:COMPLETED(4478ms, len 3)；`custom_gatefail`:FAILED（exit 1，84ms，outputLength 0） | unknown / unknown | **PASS（受控失败隔离）**；另有 c-alt 真实 workbuddy `not_ready` 进入复核失败与 needsHuman 的真实失败表达 |
| e) 可选：圆桌角色化 / steer 下一步 / task 隔离真实冲突合并 | — | 未执行 | — | 为控制真实调用额度未跑 | — | **NOT_RUN / 真实 BLOCKED** |

### 真实证据与受控/单测证据分表

| 证据类型 | 内容 | 结论 |
| --- | --- | --- |
| 真实 Harness 通过 | a 双 Harness 并行+汇总（codex/opencode）；d opencode 正常 + 受控失败隔离（partial）；c-alt 真实 workbuddy `not_ready` 任务失败/UNREVIEWED/needsHuman | PASS（对应范围） |
| 真实 Harness 阻塞/失败 | Codex 两次在 b/c 中无输出超时；WorkBuddy 在 c-alt 中 `not_ready`；relaySegments 两跳与真实复核 verdict 未完成 | **BLOCKED**（如实记录原因，无循环重试） |
| 受控 / fake / 单测 / E2E（不冒充真实） | 独立复核策略/verdict 解析/UNREVIEWED（`test/review-independence.test.js`）；relaySegments/roundtableRoles 契约（`test/batch5-relay-roundtable.test.js`）；steer（`test/steer.test.js` + `e2e/b6b-steer`）；workspaceIsolation 冲突/合并（`test/workspace-isolation.test.js` + `e2e/i1-workspace-isolation`）；exploration/calibration E2E；恢复单测与 2027-01-02 备份恢复演练（受控临时目录） | 受控/单测/浏览器 E2E 通过；**真实未证** |
| `custom_gatefail` | 临时配置自定义 Harness，`cmd /c exit 1`，仅验证失败隔离表达 | 明确标为受控失败，非真实模型失败 |

## 5. 仍为 BLOCKED 的真实门禁项

1. **真实独立复核**：需要真实 reviewer 产出 `PASS`/`REQUEST_CHANGES` 与 findings 并落盘；本轮 codex 超时、workbuddy `not_ready`，未获得真实 verdict。
2. **真实 `relaySegments` 两跳结构化交接**：首棒 codex 超时，第二棒未运行；2027-01-01 的旧链路 relay2 PASS 是历史证据，不等于本轮 relaySegments 通过。
3. **执行中动态改派/重新分配**：未构造安全低成本真实场景，无真实证据。
4. **真实进程中断→重启恢复闭环**：恢复单测/演练为受控证据，真实 Harness 闭环未证。
5. **三 Harness 全部成功**：本轮未尝试；workbuddy 再次 `not_ready`。
6. **可选 e 的真实圆桌角色化 / 真实 steer 下一步 / 真实 workspaceIsolation task 冲突合并**：为额度纪律未执行，仅有受控/单测/E2E 证据。

## 6. 门禁结论与发布准备

- **门禁结论**：质量、安全、性能、打包前静态检查与全量回归全部通过；真实 Harness 方面，双 Harness 并行+汇总与失败隔离已真实通过，但**真实独立复核、relaySegments 完整两跳、执行中改派、真实恢复仍 BLOCKED**。因此：
  - **不建议在未解决/未接受上述限制前直接宣布“完整门禁通过”或无条件发布 3.0.0**；
  - 可由主人选择：先排查本机 Codex 无输出超时与 WorkBuddy 未就绪后补跑 c/b，或**显式接受这些已知限制**后以限制说明发布。
- **发布准备已完成（仅准备，未执行任何发布动作）**：CHANGELOG 未发布 3.x 条目、升级报告最终状态、`docs/release-notes-3.0.0-draft.md` 已更新；版本号建议 `3.0.0`，`package.json` 仍为 `2.5.0` 待主人确认后 bump。
- **发布时剩余步骤（待主人确认/执行）**：
  1. 确认 `3.0.0` 版本号并同步更新 `package.json`、`package-lock.json`（及必要的版本文案）；
  2. `npm.cmd run build` / `npm.cmd run package:update` / `npm.cmd run package:portable` / `npm.cmd run package:installer`（或 `.github/workflows/release-verify.yml` 手动工作流）生成新资产；不要覆盖旧 2.5.0 dist 资产，需先备份/新建发布目录；
  3. 签名：Windows 当前仅自签名测试证书、无正式 OV/EV 证书；macOS 仅 ad-hoc、无 Developer ID/公证；更新清单 `SHA256SUMS.txt.sig` 需用发布私钥 `scripts/sign-update.mjs` 签名（私钥在仓库外并已单独备份）；
  4. `node scripts/verify-release.mjs --dir <发布目录>`（未签名试用才可 `--skip-signature`）核对必需资产/哈希/签名；macOS 另跑 `--mac <arch>`；
  5. GitHub Release/CI：推送分支/合并、打 tag、上传 `update.zip`、安装包/便携包、`SHA256SUMS.txt`、`SHA256SUMS.txt.sig`（所有发布动作均留给主人明确执行）。
