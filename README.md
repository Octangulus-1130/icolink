# icolink · 本地多 Harness 协作工作台

iColink 把本机已经装好的多个 AI Agent CLI（Claude Code、Codex、Gemini、Cursor Agent、OpenCode、Qwen、Ollama、Aider、Copilot、WorkBuddy、DeepSeek Harness 等）组织到同一个本地工作台里：在一个窗口里选执行者、写指令、拆计划、并行或接力协作、独立复核、汇总交付，并把过程沉淀为可解释、可恢复、可评估的运行记录。

它提供桌面窗口（Electron 加载本地服务）、本地 Web 界面、CLI 与 MCP stdio 服务；业务代码零运行时依赖（只用 Node 标准库），唯一第三方依赖是桌面外壳 Electron。所有推理都发生在你本机已有的 Harness CLI 里——iColink 自己不托管模型，但会按你的操作或明确配置发出与更新检查、模型清单、转译上游等相关的网络请求。产品定位是**本地单用户**（单机单用户），不含账号体系、多用户协作或云托管。

---

## 当前版本与发布

- **最新正式版**：`3.0.0`（2027-01-02），tag `v3.0.0`。
- **GitHub Release**：<https://github.com/Octangulus-1130/icolink/releases/tag/v3.0.0>
- **正式发布说明**：[`docs/release-notes-3.0.0.md`](docs/release-notes-3.0.0.md)

### 下载资产（v3.0.0 共 9 个附件）

| 平台 | 资产 | 说明 |
| --- | --- | --- |
| Windows x64 | `icolink-3.0.0-setup-x64.exe` | 安装包（默认装到 `%LOCALAPPDATA%\Programs\icolink`，按用户安装，无需管理员） |
| Windows x64 | `icolink-3.0.0-portable-win-x64.zip` | 便携包（解压即用，自带 `icolink.exe`、`icolink.cmd` 与安装说明） |
| 跨平台更新 | `icolink-3.0.0-update.zip` | 应用内自动更新包（需配合已签名的 `SHA256SUMS.txt.sig` 校验） |
| macOS arm64 | `icolink-3.0.0-mac-arm64.zip`、`icolink-3.0.0-mac-arm64.dmg` | Apple Silicon 构建（ad-hoc 签名） |
| macOS x64 | `icolink-3.0.0-mac-x64.zip`、`icolink-3.0.0-mac-x64.dmg` | Intel 构建（ad-hoc 签名） |
| 校验清单 | `SHA256SUMS.txt`、`SHA256SUMS.txt.sig` | 7 个二进制资产的 SHA-256 清单与 Ed25519 分离签名 |

### 签名、公证与发布后修复（如实说明）

- **Windows**：安装包使用自签名测试证书 `CN=icolink beta (self-signed)`，**不受公共信任**（`Get-AuthenticodeSignature` 显示 `UnknownError`，SmartScreen 仍可能提示）；当前没有正式 OV/EV 代码签名证书。正式公开分发仍需更换受信任证书。
- **macOS**：产物由 CI macOS runner 构建，仅 **ad-hoc 签名**，无 Developer ID 签名与 Apple 公证；macOS 真机未实测。Gatekeeper 拦截时请核对摘要后右击「打开」；macOS 打包版的应用内更新会 fail-closed（`409 update_mac_manual`），需下载新的 mac zip/dmg 核对摘要后手动替换。
- **发布清单签名**：`SHA256SUMS.txt` 使用既有 Ed25519 发布私钥签名；自动更新只接受签名有效、update ZIP 哈希一致且包内版本匹配的发布。
- **main 在 v3.0.0 之后的健壮性修复**：`5a0943b`（简单只读自动运行的隔离临时目录清理改用真实路径校验，修复 macOS `/var`→`/private/var` 与 Windows 8.3 短 TEMP 下清理被跳过的问题）与 `89049a9`（Windows 上 `atomicWriteJson` 对瞬时 `EPERM`/`EACCES`/`EBUSY` rename 冲突做有界重试）。两项都只影响健壮性，**不影响安全校验、数据与运行结果**；已发布的 `v3.0.0` 包与 tag 早于这两项修复；这些修复将随后续补丁版一起发布，当前**没有** 3.0.1 发布（按维护安排等收集更多改动后统一发下一个补丁版）。
- **验证现状**：v3.0.0 发布资产用 `node scripts/verify-release.mjs --dir dist/3.0.0 --version 3.0.0`（及 `--mac x64`/`--mac arm64`）校验通过；发布后 main 最终 CI run 全部必需 job 成功。最终本地收尾验证：全量单测 `3005 total / 2977 pass / 0 fail / 28 skip`，选定浏览器 E2E `29/29`，`lint` 0 error（97 条存量 warning），`prettier --check`、`deps:check`（0 违规，492 modules / 2028 dependencies）、`check:secrets`、`visual:check` 通过。真实 Harness 门禁 A–E 与 steer 下一步在临时隔离环境中真实 PASS，详见 [`docs/3x-gate-report.md`](docs/3x-gate-report.md)；可选真实 `roundtableRoles` 与 `workspaceIsolation:task` 冲突合并仅有单测/E2E/受控证据，不写成“所有可选场景均真实证明”。

---

## 界面截图（3.0.0 / 当前 main 真实界面）

以下截图均由当前 main 源码启动的真实界面截取（隔离 `ICOLINK_HOME`、临时工作目录、合成数据与假 Harness），不包含真实用户路径、个人材料或密钥。截图目录：[`docs/screenshots/3.0.0/`](docs/screenshots/3.0.0/)。

| 界面 | 预览 |
| --- | --- |
| 主对话工作台：冷灰低饱和工作台、会话列表与对话优先输入区 | ![主对话工作台](docs/screenshots/3.0.0/01-workbench.png) |
| 计划卡与运行画布：节点类型、真实并行分组与依赖关系 | ![计划卡与运行画布](docs/screenshots/3.0.0/02-plan-graph.png) |
| 运行详情与节点检查器：需人工处理节点、复核失败原因与处理入口 | ![运行详情与节点检查器](docs/screenshots/3.0.0/03-run-inspector.png) |
| 设置 · 运行与执行：评分与派活（默认 `assist`）、探索采样（默认关闭）与预算口径 | ![设置：评分与派活](docs/screenshots/3.0.0/04-settings-scoring.png) |
| 工作流模板画布：模板节点、依赖连线与运行入口 | ![工作流模板画布](docs/screenshots/3.0.0/05-workflows.png) |

---

## 快速开始

### 从源码运行

要求 Node.js `>=20.11` 与 npm：

```bash
cd icolink
npm ci
npm start            # 桌面应用（Electron）；npm run dev 可打开开发者工具
```

数据目录默认是 `~/.icolink`（可用环境变量 `ICOLINK_HOME` 指向隔离的临时目录）。首次使用可在设置页配置 Harness 与模型，或先运行只读体检：

```bash
node bin/icolink.js list --json     # 本机检测到的 Harness 与安装状态
node bin/icolink.js doctor --json   # 数据目录、配置、Harness、备份、磁盘、触发器体检
```

### 使用发布包

- **Windows 安装包**：双击 `icolink-3.0.0-setup-x64.exe`，默认安装到 `%LOCALAPPDATA%\Programs\icolink`，无需管理员；安装后可从开始菜单、桌面快捷方式或 `icolink.cmd` 使用命令行。卸载使用安装目录里的 `uninstall.exe`（用户数据需另行处理）。
- **Windows 便携包**：解压到任意可写目录，双击 `icolink.exe`；命令行用包内 `icolink.cmd`（自带运行时，目标机不需要 Node）。
- **macOS**：按芯片选择 `arm64` 或 `x64` 的 zip/dmg，解压/挂载后把 `iColink.app` 拖入「应用程序」。当前为 ad-hoc 签名，详见 [`docs/macos.md`](docs/macos.md)。

### 常用 CLI（源码入口为 `node bin/icolink.js`，安装后为 `icolink` 或 `icolink.cmd`）

```bash
icolink list [--json]                                  # 列出本机 Harness
icolink doctor [--json]                                # 本地体检
icolink run "梳理这个模块的风险" --with codex,opencode --mode lead --cwd .
icolink compat matrix [--json]                         # 只读 Harness 兼容矩阵
icolink eval list [--json]                             # 本地评测实验室固化任务集（离线）
icolink eval report --input docs/evals/example-fixture.json [--json]  # 离线可复现基准报告
icolink runs list [--json]                             # 只读查看/搜索历史运行
icolink scores calibration [--json]                    # 只读校准/评估报告
icolink backup                                         # 备份数据目录
icolink mcp                                            # 以 MCP stdio 服务运行
```

`icolink run` 常用参数：`--with`、`--mode broadcast|roundtable|relay|lead`、`--cwd`、`--rounds`、`--timeout`、`--no-synthesize`、`--plan-fallback`。更多命令（`workflows`、`triggers`/`automations`、`inbox`、`nodes`、`recover`、`audit`、`knowledge`、`diagnostics`、`mcp-clients` 等）见 `icolink --help` 与 [`docs/operations.md`](docs/operations.md)。

> `icolink eval list|report` 只读离线，不启动 Harness、不调用模型、不联网、不消耗额度、不写运行数据。`npm run compat -- --yes` 等真实 Harness 回归会消耗模型额度，默认只列计划，必须显式批准后再执行。

### 开发与测试命令（对应 `package.json` scripts）

```bash
npm test                    # node scripts/test-run.mjs（隔离临时 ICOLINK_HOME）
npm run test:e2e            # 浏览器 E2E（使用本机 Chrome/Edge，配合 playwright-core）
npm run lint                # ESLint 基线（0 error；存量 max-lines/complexity 警告）
npm run format:check        # Prettier 格式检查
npm run deps:check          # 依赖方向/循环依赖检查
npm run check:secrets       # 跟踪文件凭据扫描
npm run visual:check        # 严格视觉/尺寸/配色审计（输出到 gitignored e2e/shots/）
npm run build               # package-app 安装到用户目录 + 桌面快捷方式
npm run package             # node scripts/package-app.mjs
npm run package:update      # dist/icolink-<版本>-update.zip
npm run package:portable    # dist/icolink-<版本>-portable-win-x64.zip
npm run package:installer   # dist/icolink-<版本>-setup-x64.exe（需要 NSIS）
npm run package:mac         # macOS .app / zip / dmg（仅 macOS）
npm run verify:release -- --dir dist --version 3.0.0
npm run compat              # 真实 Harness 兼容回归计划（默认不调用，--yes 才执行）
```

---

## 3.x 核心功能概览

### 工作台、画布与节点检查器

- 冷灰低饱和工作台视觉；主界面对话优先，计划卡与运行画布统一显示节点类型图标、真实依赖/并行分组、复核与汇总关系。
- 节点检查器展示“为什么选择这个执行者”（`assignmentReasons`）、结构化复核意见、finding 状态与上下文摘要（`ContextSlice` 展示这一步实际看到了什么及省略原因）。
- 支持需求澄清、计划草稿、行内编辑、确认门、运行中进度/失败分类/人工处理入口，以及桌面/窄屏自适应布局。

### Harness 适配层与兼容矩阵

- 统一 `HarnessAdapter` 九方法契约（`src/harness-adapter.js` / `src/harness-adapters.js`）：探测、能力、认证状态、准备、执行、流解析、取消、恢复（当前如实返回 `not_implemented`）、结果归一化。
- 结果归一化明确区分完整/部分/空输出/超时/取消/截断；空 usage 归一为未知 `null`，不把失败或未知伪装成成功。
- `icolink compat matrix [--json]` 与 `GET /api/compat/matrix` 只读输出检测状态、版本兼容结论、能力证据计数（`proven`/`declared`/`absent`/`unknown`）、解析降级提示与诊断指引，不调用模型、不泄露密钥或绝对路径。

### 有界评分派活、探索采样与校准

- 评分派活默认 `assist`：基于历史实证评分给出**低权重辅助**建议（可信下界、样本缩放、置信档；样本不足不加分，初步样本轻量参考），不覆盖硬约束、用户点名、预算/并发限制与独立复核。
- 可在「设置 → 运行与执行 → 评分与派活」切换为 `off`（仅展示评分，不影响派活）；旧版 v1 配置里被强制写死的 `off` 会在应用正常启动时一次性迁移为 `assist` 并落盘，之后显式保存的 `off` 保留。
- 探索采样 `empiricalScoring.explorationRate`（默认 `0` 关闭，范围 `0..0.5`）仅在低样本、非首选、非高风险场景按概率加权尝试其他执行者，并记录有界审计与探索理由。
- 只读校准/评估报告 `icolink scores calibration|calibrate` 与设置页「校准概览」：样本充足度、先验 vs 实证权重、留出样本、探索对照与选择偏差提示、费用未知覆盖；不会自动修改权重/先验/探索率。口径见 [`docs/scoring-and-calibration.md`](docs/scoring-and-calibration.md)。

### 协作能力

- **结构化交接黑板**：`claim/decision/evidence/todo/review_finding/open_question` 等类型、状态、证据引用与显式冲突；Agent 提交强制 `pending + draft`，人工可裁决冲突/确认/存疑/改判并写审计。
- **finding 生命周期**：复核 finding 跨修订跟踪（open/fixed/verified/reopened/accepted-risk/waived/needsHuman 等），`GET/POST /api/runs/:id/findings` 支持只读投影与人工标记（写审计，不改写原始 review）。
- **接力与圆桌**：`relaySegments`（每槽职责/目标/交付/边界/交接契约，上一棒只传有界结构化交接）与 `roundtableRoles`（角色/stance/focus 与结构化 finding/vote 解析落盘）。
- **受控插话 `steer`**：运行中向下一步排队插话/纠偏（`POST/GET /api/runs/:id/steer`、`icolink nodes steer`），下一步开始前消费并注入，终态/非法请求被拒绝；审计只记 ID/目标/字符数，不落正文。
- **并排对比与协作时间线**：`GET /api/runs/compare?ids=a,b,c[,d]` 与 `icolink runs compare --ids ... [--matrix]` 支持 2–4 次运行矩阵、任务/步骤对齐、产物清单与结论 diff；`GET /api/runs/:id/timeline` 提供只读协作时间线（角色、轮次、等待原因、复核结论、finding 统计，不带正文）。
- **上下文切片**：`ContextSlice` 为 maker/checker/verifier/synthesizer 组装脱敏有界上下文，预算硬上限 400k，旧记录兼容。

### 工作区隔离与合并者 MVP（opt-in）

- `workspaceIsolation: shared | task`，默认 `shared` 不变。`task` 模式下，任务图里的写文件 maker 任务在授权根内的 `.icolink/tasks/<runId>/<taskId>/` 隔离目录工作（白名单种子 + 500 文件/64MB 预算 + `changeSet`）。
- 仅无重叠且基线哈希未变的任务自动合并；重叠、基线变化、不安全目标/链接/保留设备名/8.3 别名/受保护目录等进入 `conflicts` + `needsHuman`，通过 `GET/POST /api/runs/:id/conflicts` 人工处理（`keep-base`/`mark-resolved`/`accept-task`）。
- 该能力是文件可见范围与冲突控制，**不是 OS 安全沙箱**，不会自动删除隔离目录，也不做自动三方/模型合并。

### 费用与预算口径

- 统一 `measured / estimated / unknown` 三态。API 未返回计价时显示「未知（API 未返回计价）」，**不按 0 计费**；未知费用不会误判超限或阻断 Token/时长预算（Token/时长限制仍生效）。
- 预算/累计账本按项目隔离，支持发送前预检 `POST /api/budget/preflight` 与 `GET /api/budget/usage`；设置页与项目对话框可配置总时长、Token、费用、并发、输出上限与超限策略。

### 治理、诊断与恢复

- HTML/Markdown 报告、导出 `summary.json` 与诊断包共用治理摘要（finding/冲突/探索/费用未知/模板版本归因等），脱敏、有界、旧记录兼容。
- `icolink diagnostics [--out 文件] [--json]` 本地生成脱敏诊断包（不上传）；`icolink backup` / `icolink restore <备份目录> --yes` 提供带清单校验与恢复前自动备份的备份恢复；`icolink doctor` 检查数据目录、配置、Harness、备份、磁盘、触发器。
- 运行恢复：`icolink recover list|apply|drop`，孤儿/中断运行默认需确认（`force`）才续跑已完成步骤不重跑。

### 本地评测实验室（eval-lab）

- 固化合成任务集：8 个任务覆盖 6 类能力（代码审查/修 bug、独立复核、证据引用、多步计划、共识/分歧、成本敏感），带 rubric、能力与复核期望元数据。
- `icolink eval list [--json]` 与 `icolink eval report --input <fixture.json> [--json]` 输出可复现离线报告：成功率、耗时、质量、独立复核、finding、引用、预算、Token/费用三态、共识 vs 单模型、评分路由 vs 基线；样本不足给 `insufficient_data`，不自动改权重。
- 不启动 Harness、不调用模型、不联网、不消耗额度。详见 [`docs/eval-lab.md`](docs/eval-lab.md)。

### 自动化、MCP 与现有集成

- **工作流模板**：列表/检索/标签筛选、查看、导入/导出、复制/删除、预演（不落盘/不启动）、模拟测试、真实试运行（`trial` 不计入正式统计）、版本历史/比较/恢复、从运行保存模板。
- **触发器与自动化总览**：`schedule`/`file`/`webhook`/`manual`/`runComplete`/`mcp` 等触发类型、启停/暂停/恢复/立即运行/测试/历史、失败收件箱与审批/确认门；规则见 [`docs/automation-governance.md`](docs/automation-governance.md)。
- **MCP**：`icolink mcp [--client <id>]` 以 stdio 服务供其他 Agent 调用；`icolink mcp-clients list|show|add|remove` 管理白名单权限（Harness、项目、模式、动作、工作流范围、速率/并发/确认）。
- **项目与只读共享**：项目工作目录/授权根/默认执行者与预算；跨项目只读共享授权与撤销；`GET /api/runs/:id/git` 与 `pr-draft` 只读 Git/PR 摘要草稿（不执行 git 写操作、不自动提交/开 PR）。
- **导出与只读 CLI**：`icolink runs list/show/compare`、`stats`、`knowledge search/list`、`diagnostics`、`workflows ...` 等复用同源服务层校验与脱敏；GUI 与 CLI 尚未覆盖的能力以 `icolink --help` 与实际实现为准。

---

## 数据、安全与隐私边界

- 默认数据目录 `~/.icolink`（可用 `ICOLINK_HOME` / `CONDUCTOR_HOME` 覆盖）；默认备份目录 `~/icolink-backups`。数据目录含配置、运行、草稿、工作流、触发器、审计、知识、产物索引等，属于本地敏感数据。
- 服务只监听 `127.0.0.1` 上的临时端口，HTTP API 使用启动令牌；路由统一做 Origin/令牌/限流/项目范围校验。
- 工作区根白名单（`workspaceRoots` / 项目 `allowedRoots`）限制可访问目录；路径校验使用真实路径并拒绝符号链接/Junction 越界、根目录/系统目录/用户主目录本身等危险目标。
- 报告/导出/诊断包/MCP 输出按白名单脱敏与限长；密钥只写不回显；终端/审计不记录插话正文或密钥。
- 工作区隔离 `task` 模式是文件可见范围与冲突控制，不是 OS 沙箱；OS 沙箱与资源上限按平台能力探测（Windows 无标准机制时 `required` 返回 `sandbox_unavailable`，`prefer` 如实降级），`off` 为默认。
- 本仓库不包含正式代码签名证书、Developer ID 或公证；更新清单签名私钥在仓库外单独保存，不进构建产物。
- 运行 `icolink doctor` 或打开 GUI「环境体检」可只读检查凭据来源/登录状态、版本兼容、模型可用性说明、最近失败摘要与安全/资源边界；设置页可查看当前安全/资源边界并启用「推荐安全基线」（一键恢复启用前设置，不删除 `~/.icolink` 现有数据）。Windows 安装包会在开始菜单放置「icolink 命令行」快捷方式（等价于打开终端运行安装目录里的 `icolink.cmd`）。
- 仅配置文件可改/高级项包括 `citationPolicy`、`qualityModelReview`、`auditRetentionDays`、`resourceLimits` 等；修改前请参考 [`docs/operations.md`](docs/operations.md) 与相关测试口径。

## 网络行为

本节说明实际发生的外发请求，台账唯一来源是 `src/network.js`（设置页与 `/api/state` 渲染同一份表，测试会核对代码中的网络调用点）。**推理请求由各 Agent CLI 自己发出**，iColink 不代理、不记录 CLI 的访问目标（启用协议转译时除外），也无法保证 CLI 自身行为。

**本地（不出这台机器）**

- `127.0.0.1:<随机端口>`：界面与本地服务的全部通信（状态、历史、上传、流式输出）；只监听回环并校验 `Host`/`Origin`。MCP 走 stdio，不占端口。

**由 iColink 自己发出（离开这台机器）**

| 什么时候发 | 发到哪 | 带什么 / 说明 |
| --- | --- | --- |
| 点「检查更新」或点「更新到 x.y.z」（下载前重新确认最新版） | `api.github.com` 的 GitHub Releases | 只读公开接口，仅固定 user-agent；不带版本、令牌或机器信息；30 秒内重复点击走缓存 |
| 点「更新到 x.y.z」下载 | `github.com` / `codeload.github.com` / `objects.githubusercontent.com` / `release-assets.githubusercontent.com` | 只下载 `SHA256SUMS.txt`、`SHA256SUMS.txt.sig` 与 `icolink-<版本>-update.zip`；先验证 Ed25519 清单签名，再核对 ZIP 哈希与包内版本，任何一步失败都不安装 |
| 打开 Harness 的**模型列表**（或点「重新读取」），且该 Harness 用 HTTP 网关列模型 | 该 Harness 的接口地址 + `/models` | 带上该 Harness 的密钥；靠本地 help/list 子命令列模型的 Harness 不发网络请求；结果缓存 10 分钟 |
| 使用自有 API 作为规划模型（设置里的「规划接口」）或点「测试连接」 | 你在设置里填写的 OpenAI 兼容接口地址 | 仅在拆解复杂任务、分类复杂度或测试连接时发请求；API Key 只放在请求头发给该地址，拒绝重定向，响应有上限与超时；不填 API 就不发 |
| 该 Harness 的请求走了**协议转译**（自动判定或手动强制） | 该 Harness 的接口地址 | CLI 请求先到本机转换层，再由 iColink 转发到配置的地址；未走转译则没有这条 |

启用自动检查更新时，桌面应用启动约 15 秒后静默检查一次，之后每 24 小时一次（设置页可关闭 `settings.autoCheckUpdates`）；发现新版本只提示，不自动下载或安装。应用内更新只接受签名有效、哈希与版本一致的发布；macOS 打包版更新 fail-closed（`409 update_mac_manual`），需手动下载替换。

## 隐私

一句话：**iColink 不在后台采集任何东西；写下的内容留在这台机器上，发出去的内容由你触发并已列在「网络行为」一节。**

- **只留在本机**：会话、任务图、知识条目、工作空间快照、产物索引、黑板、审计、草稿、工作流、触发器、日志等都在 `~/.icolink`（或 `ICOLINK_HOME` 指定目录）；附件与产物在你选的工作区里；界面偏好（本地服务令牌、侧栏、上次目录）在浏览器 `localStorage`，不含输出内容；MCP 走 stdio，不监听端口。
- **会离开本机**：只有[网络行为](#网络行为)列出的检查更新、下载更新、模型列表、规划接口与协议转译；没有遥测、崩溃上报、第三方 CDN 或字体；不会上传会话、prompt、任务标题或文件内容。
- **需要注意**：开启协议转译时 CLI 原始请求（含 prompt）会经本机转换层发往你配置的接口地址；模型列表请求会带上该 Harness 的密钥且只用于该次 GET；转译层转发调用方凭据但不保存密钥。
- **保留与删除**：运行记录默认保留 40 条（可调 4–500），产物索引默认 30 天（`0` = 永久，只清元数据不删文件）；删除 `~/.icolink`（或 `ICOLINK_HOME` 目录）即清掉全部应用数据，工作区里的 `.icolink/uploads` 与导出目录需单独删除；导出包含脱敏文本与原始二进制附件，分享前请自行检查。

## 已知限制与诚实说明

- **费用与用量**：学校 API 等不返回计价的 Harness 显示「费用未知（API 未返回计价）」，这是预期行为；不按 0 计费，效率评分在成本未知时只用耗时；预算仍可按 Token/时长控制。不回报 usage 的 Harness 的 Token/费用不可控。
- **Harness 兼容性**：本机实际检测/验证过 Codex、OpenCode、WorkBuddy、DeepSeek Harness（其他预设未安装未实跑或仅保留预设声明）。Codex 上游流式网络偶发 `Reconnecting...`/超时（恢复后可成功）；WorkBuddy 需本机登录，临时隔离环境无登录态时如实报 `not_ready`（`authStatus=ready` 可能仅按凭据文件存在判断）；DSH 未显式选模型时可能回落 `deepseek-official` 并 401（临时配置可用非敏感模型覆盖如 `deepseek-flash`）。
- **真实门禁范围**：A–E 与 steer 下一步已在临时隔离环境真实 PASS（见 [`docs/3x-gate-report.md`](docs/3x-gate-report.md)）；可选的真实多轮 `roundtableRoles` 与真实 `workspaceIsolation:task` 文件冲突/合并未消耗额外额度实跑，仅有单测/E2E/受控证据。
- **签名与平台实测**：Windows 安装包仅自签名测试证书（不受公共信任）；macOS 仅 ad-hoc 签名、无 Developer ID 与公证，macOS 真机未实测；Windows 沙箱/资源上限无原生机制；跨版本真实升级演练、真实用户数据副本恢复、真实断电/VM 与多小时长时 soak 仍未验证。
- **版本与更新**：`3.0.0` 发布包早于 main 上 `5a0943b`/`89049a9` 两处健壮性小修复（不影响安全/数据/运行结果），这些修复将随后续补丁版一起发布（当前没有 3.0.1 发布）；macOS 打包版应用内更新 fail-closed 需手动替换；beta.7 及更早版本不支持验签更新，需手动安装一次 beta.8+。
- **界面与协作边界**：960px 等窄桌面右栏依赖最小可读缩放 90% 与滚动/平移；390px 窄屏做布局适配但非独立移动 App；`workspaceIsolation:task` 不自动删除隔离目录；审批/团队多用户/云托管不在本版本范围（详见 [`docs/team-collaboration-boundaries.md`](docs/team-collaboration-boundaries.md)）。

---

## 文档导航

- 发布与门禁：[`docs/release-notes-3.0.0.md`](docs/release-notes-3.0.0.md) · [`docs/3x-gate-report.md`](docs/3x-gate-report.md) · [`docs/3x-upgrade-report.md`](docs/3x-upgrade-report.md) · [`docs/3x-B00-baseline.md`](docs/3x-B00-baseline.md) · [`docs/3x-real-harness-acceptance-2027-01-01.md`](docs/3x-real-harness-acceptance-2027-01-01.md)
- 使用与运维：[`docs/operations.md`](docs/operations.md) · [`docs/macos.md`](docs/macos.md) · [`docs/automation-governance.md`](docs/automation-governance.md) · [`docs/team-collaboration-boundaries.md`](docs/team-collaboration-boundaries.md)
- 评分、兼容与评测：[`docs/scoring-and-calibration.md`](docs/scoring-and-calibration.md) · [`docs/harness-adapter-compat-matrix.md`](docs/harness-adapter-compat-matrix.md) · [`docs/eval-lab.md`](docs/eval-lab.md) · [`docs/evals/example-fixture.json`](docs/evals/example-fixture.json)
- 门禁与性能证据：[`docs/evidence/3x-gate-2027-01-02.json`](docs/evidence/3x-gate-2027-01-02.json) · [`docs/evidence/3x-gate-2027-01-02-b.json`](docs/evidence/3x-gate-2027-01-02-b.json) · [`docs/evidence/3x-performance-2027-01-02.json`](docs/evidence/3x-performance-2027-01-02.json)
- 变更记录：[`CHANGELOG.md`](CHANGELOG.md)；旧版 README 的历史过程日志已归档到 [`docs/archive/readme-history-pre-3.0.md`](docs/archive/readme-history-pre-3.0.md)（仅作历史记录，其中版本号、截图与行为声明已过时，以本 README 与正式发布说明为准）。

## 许可证

MIT，见 [`LICENSE`](LICENSE)。
