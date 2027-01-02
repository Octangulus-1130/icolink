# iColink 3.x 发布门禁报告（2027-01-02）

- 分支/提交：`feature/icolink-3x-upgrade` @ `6a11c1f`（门禁补齐与 round B 修复已本地提交）；3.0.0 发布时已 bump `package.json`/`package-lock.json` 至 `3.0.0`，合并至 `main` 并发布 tag `v3.0.0`（GitHub Release：https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0 ）。
- 结构化证据：[`docs/evidence/3x-gate-2027-01-02.json`](evidence/3x-gate-2027-01-02.json)、[`docs/evidence/3x-gate-2027-01-02-b.json`](evidence/3x-gate-2027-01-02-b.json)（2027-01-02 补充真实 Harness 攻坚）、[`docs/evidence/3x-performance-2027-01-02.json`](evidence/3x-performance-2027-01-02.json)。
- 门禁结论：**质量/安全/性能/构建准备通过；真实 Harness 门禁 A（独立复核）、B（`relaySegments` 两跳）、C（运行中动态改派）、D（真实服务进程中断→重启恢复闭环）、E（三 Harness 全部成功，`run_TyZmutyWcFh4`）与 F（steer 下一步）均已真实 PASS**（E 在 round B 后的补充攻坚中随 Codex 网络恢复而通过，见第 7.6 节）；仅可选真实圆桌角色化/task 隔离冲突合并未跑（单测/E2E/受控证据），以及 WorkBuddy 本机临时环境未登录（不影响三 Harness 通过）。进入 3.0.0 发布见第 6 节结论；主人已批准发布，`v3.0.0` 已按 3.0.0 正式发布（版本、构建与签名现状见第 6 节）。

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

## 6. 门禁结论与 3.0.0 发布结果

- **门禁结论（最终）**：质量、安全、性能、打包前静态检查与全量回归全部通过；真实 Harness 场景 A–E 与 steer 下一步已真实 PASS（由第 7 节 round B 与 7.6 节补充攻坚覆盖第 4/5 节的首轮 BLOCKED 记录）；仅可选真实圆桌角色化（`roundtableRoles`）与真实 `workspaceIsolation:task` 文件冲突/合并未跑（仅单测/E2E/受控证据），WorkBuddy 临时隔离环境需登录（不影响三 Harness 通过），Codex 网络偶发重连/超时（恢复后同一链路成功）。
- **3.0.0 已正式发布（2027-01-02，主人明确批准）**：
  - `package.json` / `package-lock.json` 已升至 `3.0.0`，CHANGELOG 已定稿 3.0.0 条目，正式发布说明见 [`docs/release-notes-3.0.0.md`](release-notes-3.0.0.md)。
  - 发布前门禁真实复跑：全量单测 **3000 total / 2972 pass / 0 fail / 28 skip**；选定 E2E **29 total / 29 pass / 0 fail / 0 skip**；`lint` 0 error / 97 存量 warning；`prettier --check`、`deps:check`（0 违规，492 modules / 2028 deps）、`check:secrets`、`visual:check` 通过。
  - 发布资产（新目录 `dist/3.0.0/`；旧 2.5.0 资产原样归档至 `dist/2.5.0-archive/`，未覆盖）：`icolink-3.0.0-update.zip`、`icolink-3.0.0-portable-win-x64.zip`、`icolink-3.0.0-setup-x64.exe`、`icolink-3.0.0-mac-x64.zip`、`icolink-3.0.0-mac-x64.dmg`、`icolink-3.0.0-mac-arm64.zip`、`icolink-3.0.0-mac-arm64.dmg`、`SHA256SUMS.txt`、`SHA256SUMS.txt.sig`（Ed25519，使用既有发布私钥，覆盖 7 个二进制）。`node scripts/verify-release.mjs --dir dist/3.0.0 --version 3.0.0` 通过（7 个二进制资产哈希一致、清单签名校验通过；`--mac x64` 与 `--mac arm64` 亦通过）。
  - 签名/公证现状：Windows 安装包使用自签名测试证书 `CN=icolink beta (self-signed)`（无正式 OV/EV 证书，不受公共信任，`Get-AuthenticodeSignature` 为 `UnknownError`）；macOS 产物（arm64/x64 zip/dmg）由 CI macOS runner 构建，仅 ad-hoc 签名、无 Developer ID 与公证，macOS 真机未实测。
  - 已合并至 `main` 并推送（发布提交 `682bafa` `chore(release): 3.0.0`；`--no-ff` 合并提交 `ab31fdfc6f30667b967d3a65b8410708a8dd9872`，与发布提交 tree 一致），打 annotated tag `v3.0.0`（tag 对象 `57db250a2baf3b37cbc1483226e4d953223b4436` 指向 `ab31fdf`）并创建 GitHub Release：https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0 （旧 2.5.0 Release 与资产未改动；最终 9 个附件：3 Windows 二进制 + 4 macOS 资产 + 2 清单）。

### 6.1 发布后收尾（2027-01-02）：main CI 复绿与 v3.0.0 macOS 资产补齐

- **CI 红灯根因（首次 main run `53201902235` @ `c31ccb2`）**：① Ubuntu 8 项 `acquireServerLease` 报 `EACCES ... mkdir '/tmp.active'`——`findings-api`/`node-reassign`/`steer`/`workspace-isolation` 测试的 `tempStore` 把 Store 文件直接放在 `os.tmpdir()` 根，`dataDirOf(core)` 得到 `/tmp`，非 root 无法在 `/` 建 `/tmp.active`；② Windows 8.3 短 TEMP 与 macOS `/var` vs `/private/var` 让 `G4.2` 的临时目录路径比较失败（测试断言未做真实路径归一）。
- **第二轮 run `53204124236` @ `552def6` 暴露的失败**：① `G4.2` 路径断言修复后走到清理断言，暴露**真实产品 bug**——`src/drafts/service.js` 的 `cleanupSimpleDir` 用 `path.resolve(os.tmpdir())` 字面比较，而隔离目录是 `realpathSync.native` 真实路径，导致 macOS（恒为 `/private/var` vs `/var`）与 Windows 短 TEMP 下包含判断恒假、清理静默跳过，简单只读自动运行结束后遗留空 `icolink-simple-*` 临时目录；`isIsolatedSimpleCwd` 本身已用 canonical realpath，仅 cleanup 不对齐，**不影响安全校验、数据与运行结果**，但影响已发布 3.0.0 在这些平台上的清理行为；② Windows Node 20 `test/score-ledger.test.js` teardown `rmSync` 偶发 `EBUSY`（测试清理健壮性）；③ macos-26 两个 job 与后续 `mac-arm64.yml` 首次排队 15 分钟被取消（runner 容量，非代码失败）。
- **修复提交（main，均未改写已推送历史）**：
  - `552def6` `test(ci): 修复跨平台测试数据目录与 8.3 短路径断言`（4 个 API 测试 `tempStore` 改为每测试独立 `mkdtemp` 目录并清理；`G4.2` 路径比较改 `fs.realpathSync.native` 归一）；
  - `5a0943b` `fix(drafts): 简单直跑清理按真实路径校验隔离目录`（`cleanupSimpleDir` 先 `realpathSync.native(dir)` 并复用 `isIsolatedSimpleCwd` 同一 canonical 口径；新增 `test/simple-cleanup.test.js` 2 个针对性测试：临时根经由符号链接/接合点别名时仍清理、拒绝非隔离命名/临时目录外目录）；
  - `c60ade3` `test(score): 容忍 Windows 临时目录清理 EBUSY`（`score-ledger` teardown 重试 20×100ms 并容错，不掩盖测试断言失败）；
  - `3ab75f7` `test(security): 容忍 Windows 安全回归临时目录清理 EBUSY`（`security-m3-low` teardown 同口径重试/容错）；
  - `89049a9` `fix(util): Windows 原子写 rename 瞬时冲突有界重试`（`atomicWriteJson` 仅 Windows 对 `renameSync` 的瞬时 `EPERM`/`EACCES`/`EBUSY` 做固定 6 次退避重试共约 2.15s，耗尽后抛出原始错误、临时文件清理不变；根因为 Windows 上后台 ACL 收紧 `icacls`/杀毒扫描与连续 CLI 写入竞争导致 rename 瞬时失败；新增 `test/atomic-write-retry.test.js` 3 测试覆盖瞬时失败最终成功、持久失败抛原始错误、非 Windows/非瞬时错误不重试）。
- **CI 真绿证据**：run **`53208167399`**（main @ `c60ade3`）全部 11 个 job 成功：测试（ubuntu node22、windows node20、windows node22、macos-26 node22、macos-15-intel node22）、浏览器冒烟、视觉审计（严格）、代码质量基线、依赖漏洞检查、macOS 应用包 arm64、macOS 应用包 x64。本地复跑：全量单测 **3002 total / 2974 pass / 0 fail / 28 skip**（+2 新清理测试）；选定 E2E **29/29 pass**；`lint` 0 error / 97 存量 warning；`prettier --check`、`deps:check`（0 违规，492 modules / 2028 deps）、`check:secrets`、`visual:check` 通过。
- **v3.0.0 macOS 资产（与 tag 打包代码一致）**：核对 `git diff v3.0.0..552def6 -- package.json src public desktop bin` 为空（仅测试/文档差异），故 x64 取自 run `53204124236` 的 artifact `mac-bundle-x64`（artifact digest `sha256:4c7cbe63…60462` 校验匹配；`icolink-3.0.0-mac-x64.zip` 129055422 B `b0f0a77e…d52d`、`icolink-3.0.0-mac-x64.dmg` 143792712 B `213e0aec…d22a`）；arm64 由 `mac-arm64.yml` workflow_dispatch `ref=v3.0.0` run **`53210720916`** 成功产出（前两次 15 分钟排队取消，第三次重跑 1m13s 成功；artifact digest `sha256:ef5de3e0…92fa` 校验匹配；`icolink-3.0.0-mac-arm64.zip` 121636180 B `fe75cece…6e51`、`icolink-3.0.0-mac-arm64.dmg` 136374173 B `42b0b5b2…8e75e`）。4 个文件复制到 `dist/3.0.0/`，用 `release-sums` 追加进 `SHA256SUMS.txt` 并以既有发布私钥重签 `SHA256SUMS.txt.sig`；`verify-release` 全量、`--mac x64`、`--mac arm64` 均通过（7 个二进制哈希 + Ed25519 清单签名）；`gh release upload v3.0.0` 上传 4 个 mac 资产并对清单 `--clobber` 覆盖，`Windows` 资产文件未改；Release 最终 9 个附件（3 Windows + 4 macOS + 2 清单）摘要与本地 `SHA256SUMS.txt` 一致，`v2.5.0` Release 未动。
- **如实记录（待主人决定）**：`v3.0.0` tag（`ab31fdf`）与已发布二进制早于 `5a0943b` `cleanupSimpleDir` 与 `89049a9` `atomicWriteJson` 两处健壮性小修复（前者仅影响 macOS/Windows 短 TEMP 下空临时目录清理，后者仅影响 Windows 瞬时 rename 冲突时的草稿扁平存储重试；均不影响安全/数据/运行结果；Windows 3.0.0 二进制未改动，macOS 资产按 tag 一致代码构建）；是否发布 3.0.1 由主人决定。Windows 自签名、macOS ad-hoc 无公证、macOS 真机未实测等限制同前。

## 7. 2027-01-02 补充真实 Harness 攻坚（round B）

- 证据 JSON：[`docs/evidence/3x-gate-2027-01-02-b.json`](evidence/3x-gate-2027-01-02-b.json)。
- 环境：Windows x64 / Node `v26.15.1`；全部真实调用使用 `%TEMP%/opencode/icolink-gate-b/*` 独立临时 `ICOLINK_HOME` 与空临时工作区，结束后清理；`secrets={}`、`workspaceRoots=[临时工作区]`、`planner.llm.enabled=off`、`empiricalScoring.enabled=false`、`sandbox.mode=off`、`autoResume=false`；仅按需在临时配置加入非敏感 `overrides.dsh.model=deepseek-flash`（让 DSH headless 使用其真实 profile 中的 westlake provider 与自带凭据库；未复制/输出密钥、未修改真实 `~/.icolink` 或真实 Harness 配置、未读写真实备份/签名材料）。
- 真实调用纪律：共 15 次短调用尝试（3 次根因探测 + 4 次首轮 A/E 含 Codex 自动重试一次 + 3 次二轮 A/E + 2 次 relay + 3 次 C/D/F 联合）；无循环重试；后续显式 `maxAttempts=1` 限界；费用未回报处一律 `unknown`（不编 0），测到 tokens 处标 `measured`。

### 7.1 根因诊断（Codex / WorkBuddy / DSH）

| 对象 | 真实证据 | 根因与结论 | 是否产品修复 |
| --- | --- | --- | --- |
| Codex 无输出超时 | 成功短探测 `run_gZ0XOaOmMfu0` COMPLETED 16.6s / 47 tokens measured / stdinMode=false；后续 3 次失败：`run_5IsyNTiDbgP7` 首步 TIMED_OUT 64.2s 仅输出 `ERROR: Reconnecting... 1/5`，自动重试 10.9s 输出 `stream disconnected before completion: stream closed before response.completed`；`run_Bf9mL65FbLQi` peer 45s 全程 0 字 TIMED_OUT | 上游 Codex 流式网络不稳定（重连/断流/无输出）；argv 启动参数、stdin/stdio、提示词长度与 45s/60s 超时设置均无产品 bug（成功探测同一启动路径） | 否（记录环境根因） |
| WorkBuddy `not_ready` | 探测 `run_053HvuEZBBLo` FAILED 2.1s，输出 78 字 `Authentication required. Please use /login command to sign in to your account`，失败分类 `not_ready` | 临时隔离配置没有有效 WorkBuddy 登录态；运行期 `not_ready` 分类正确、不是误判；`list` 的 `authStatus=ready` 只按凭据文件存在判断属显示层误报（已知探测局限）；WorkBuddy 经 portable `node.exe` 触发解释器安全规则走 stdin（现有文档注明 stdin 实测可用），非本次失败原因 | 否（未削弱安全规则） |
| DSH 401 | 首轮 `run_5IsyNTiDbgP7` dsh checker FAILED `auth`（401）；加临时非敏感模型覆盖后探测 `run_bNm7PdSs9lTA` COMPLETED 3.35s / 7017 tokens measured / cost unknown | 最小临时配置未选模型时 DSH headless 回落 `deepseek-official` 并 401；选择 `deepseek-flash` 后按其本机 profile 的 westlake provider 与自身凭据库正常完成 | 否（记录配置前提，未改默认口径） |

### 7.2 真实场景结果（round B）

| 场景 | Run ID | 状态 / 关键数据 | 判定 |
| --- | --- | --- | --- |
| A 真实独立复核（显式图） | `run_Bf9mL65FbLQi` | opencode maker COMPLETED 4528ms len 3；dsh checker COMPLETED 6646ms len 347 / 7804 tokens measured / cost unknown；review `PASS`、`independenceOk=true`、`policy=different-harness`、executor=opencode / reviewer=dsh、issues 0、criteria 2（0 FAIL）、unverified 0；run COMPLETED/partial 48234ms（codex peer 超时属 E） | **PASS** |
| B 真实 `relaySegments` 两跳 | `run_aSgUENW2W1wj` | COMPLETED/ok 14342ms；两槽契约字段均落盘非空（role 5/5、objective 46/20、deliverable 13/4、boundaries 25/16、handoffContract 26/15）；opencode COMPLETED 7695ms len 229（tokens unknown），dsh COMPLETED 6047ms len 3 / 8044 tokens measured / cost unknown；第一棒结构化交接摘要 45 字、证据 3、待办 2、风险 2，四段标记识别为真 | **PASS** |
| C 运行中动态改派（真实 HTTP API） | parent `run_03-ynHjJcGVu` | 审批等待期间 `POST /api/runs/:id/nodes/t2/reassign {harnessId:dsh}` 返回 200，t2 由 codex 改派 dsh；实际执行 step `stp_EQXb4Cg2b5tH` harness=dsh COMPLETED 2345ms len 3 / 7516 tokens measured / cost unknown；审计 `node.reassigned {nodeId:t2,harnessId:dsh,hasNote:true}` 且不含备注正文 | **PASS（含产品修复）** |
| D 真实进程中断→重启恢复 | parent `run_03-ynHjJcGVu` → child `run_mvhezfXJTMmt` | t1 审批完成、t2(dsh) 完成、t3(opencode) 运行中；`taskkill /T /F` 仅杀本次子服务进程树（server 373836 + 5 后代，杀后存活 0/孤儿 0）；新进程启动后原运行被孤儿收尾为 FAILED；`GET /api/recovery` 返回 `action=manual`、`needsConfirmation=true`、reuse 2 / interrupted 1（t3）；无 force `POST` 返回 409 `recovery_needs_confirmation`；`{force:true}` 返回 201 子运行；子运行 COMPLETED/ok，仅重跑 t3（opencode COMPLETED 3589ms len 3），t1/t2 未重跑；父运行 `recovery.state=resumed`；关闭第二服务树后存活 0/孤儿 0 | **PASS** |
| E 三 Harness 全部成功 | `run_TyZmutyWcFh4`（round B 后补充，见 7.6） | 显式图 3 个独立任务（t_codex/t_opencode/t_dsh，`maxAttempts=1`，`synthesize=false`）：codex COMPLETED 10024ms len 7 / 480 tokens measured；opencode COMPLETED 4531ms len 3 / tokens unknown；dsh COMPLETED 4453ms len 3 / 7373 tokens measured；全部 cost unknown（不编 0）；run COMPLETED/ok，3/3 任务 COMPLETED | **PASS**（round B 时因外网/登录 BLOCKED：`run_5IsyNTiDbgP7`、`run_Bf9mL65FbLQi`；已补跑解决） |
| F 可选：真实 steer 下一步 | parent `run_03-ynHjJcGVu` | 审批等待期向 t2 排队 `steer`（201，target=t2，queued，17 字），t2 开始时自动应用：steerLog `applied` 且 `appliedStepId=stp_EQXb4Cg2b5tH`，审计 `steer.queued` + `steer.applied`（只记 ID/目标/字符数/步骤 ID，不含正文）；t2 实际输出匹配插话提示（响应命中为真，正文不落证据） | **PASS（steer）**；真实 `roundtableRoles` 与真实 `workspaceIsolation:task` 文件冲突/合并未跑（额度控制），仅单测/E2E/受控证据 |

### 7.3 产品修复（C 场景根因）

- **根因**：`orchestrator.reassignNode` 只更新落盘 `run.graph`，正在执行的调度器 `TaskGraph` 仍持有旧 `assignedHarness`，导致运行中改派“记录改了但实际仍跑旧执行者”；且 HTTP 路由此前没有改派入口。
- **修复**：
  - `src/orchestrator.js`：新增 `activeTaskGraphs`（runId → 运行中任务数组），`reassignNode` 同时更新内存任务 `assignedHarness`；按活动任务状态校验 `PENDING/QUEUED`；新增 `harness_not_participant`（只能改派到本运行参与者，安全有界）；保留 `node.reassigned` 审计仅记 ID 与 `hasNote`；运行收尾/异常 `finally` 清理映射。
  - `src/routes/runs.js`：新增 `POST /api/runs/:runId/nodes/:nodeId/reassign`（经统一令牌/Origin/限流/项目范围校验，项目不匹配返回 `reassign_project_mismatch`，与 CLI/MCP 共用 `orchestrator.reassignNode` 口径）。
  - `public/error-i18n.js`：补齐两个新错误码英文映射。
  - `test/node-reassign.test.js`：新增 3 个测试覆盖内存图传播与真实执行执行者、拒绝未知/非参与者/已启动节点、持久化与审计不含备注正文、HTTP API 成功与错误码。

### 7.4 复核质量门禁（round B 修改后实跑）

| 检查 | 真实结果 |
| --- | --- |
| 全量单测 `node scripts/test-run.mjs` | **3000 total / 2972 pass / 0 fail / 28 skip**（比基线 +3 个新改派测试，92.7s） |
| 选定 E2E（g1/g3/g4/g5/c3-findings/f3-blackboard/g6-timeline/b6b-steer/c6-compare/i1-workspace-isolation/exploration/calibration） | **29 total / 29 pass / 0 fail / 0 skip**（59.8s） |
| `npm run lint` | 0 errors / 97 warnings（存量） |
| `npx prettier --check .` | 通过 |
| `npm run deps:check` | 0 违规（492 modules / 2028 dependencies） |
| `npm run check:secrets` | 通过 |
| `npm run visual:check` | 通过（无溢出/越界/遮罩） |

### 7.5 round B 门禁结论

- **已真实通过**：A 独立复核 PASS（opencode→dsh）、B `relaySegments` 两跳结构化交接 COMPLETED/ok、C 运行中改派真实按新执行者运行且审计正确（产品修复 + 回归）、D 真实杀服务进程树后重启恢复（需确认 409 → force 续跑、已完成不重跑、0 孤儿）、F steer 下一步真实生效。
- **round B 时仍 BLOCKED / 未跑**：E 三 Harness 全部成功（外部 Codex 网络/流不稳定 + WorkBuddy 临时环境无登录；非产品误判或启动 bug）——**已在 7.6 补充攻坚中 PASS**；可选 F 的真实 `roundtableRoles` 与真实 `workspaceIsolation:task` 文件冲突/合并未跑（仅单测/E2E/受控证据）。
- **发布建议**：质量/安全/性能/静态门禁全绿，A–E 与 steer 真实闭环均已补齐（E 见 7.6）；可选真实圆桌/task 隔离冲突合并仅受控/单测/E2E 证据。已按主人批准完成 3.0.0 正式发布（`v3.0.0`，见第 6 节）。

### 7.6 E 三 Harness 全部成功补充攻坚（round B 后，2027-01-02）

- 背景：round B 中 E 因 Codex 上游网络/流不稳定与 WorkBuddy 临时环境未登录而 BLOCKED；为完成门禁，待 Codex 网络恢复后在同样的临时隔离 `ICOLINK_HOME`（`%TEMP%/icolink-gate-e-*-home`）与独立空临时工作区（`%TEMP%/icolink-gate-e-*-ws`）补跑；临时配置 `workspaceRoots=[临时工作区]`、`planner.llm.enabled=off`、`secrets={}`、`overrides.dsh.model=deepseek-flash`（非敏感模型名）、`empiricalScoring.enabled=false`、`sandbox.mode=off`、`autoResume=false`；未读写真实 `~/.icolink` 或真实 Harness 配置，结束后已清理临时目录。
- **探测**：Codex 单 Harness 短任务 broadcast `run_VcjF8p6QlQSs` COMPLETED/ok（输出含 `Reconnecting... 1/5`、`2/5` 后成功 `OK`），确认上游网络恢复。
- **E 真实运行** `run_TyZmutyWcFh4`（lead 显式图，3 个独立任务 `t_codex`/`t_opencode`/`t_dsh`，`maxAttempts=1`，`synthesize=false`）：
  - codex `stp_b7KOdMpZowkO` COMPLETED 10024ms / outputLength 7 / 480 tokens measured / cost unknown；
  - opencode `stp_SBcWW4YX6_Y3` COMPLETED 4531ms / outputLength 3 / tokens unknown / cost unknown；
  - dsh `stp__RYA1p_FMLcA` COMPLETED 4453ms / outputLength 3 / 7373 tokens measured / cost unknown；
  - run **COMPLETED / ok**，3/3 任务 COMPLETED；费用 unknown 保持 unknown（不编 0）。
- **判定**：**E 三 Harness 全部成功 PASS**。WorkBuddy 临时环境仍需登录（本机 CLI 返回 `Authentication required`，`not_ready` 分类正确），不影响三 Harness（Codex/OpenCode/DSH）全部成功；可选真实圆桌角色化/task 隔离冲突合并仍未跑（仅单测/E2E/受控证据）。证据已写入 `docs/evidence/3x-gate-2027-01-02-b.json`（E 场景 follow-up、callBudget 19 次有界短调用含本轮 4 次：1 次探测 + 3 个任务）。
