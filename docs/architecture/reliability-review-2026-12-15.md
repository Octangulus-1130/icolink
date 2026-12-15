# 可靠性与安全复审（2026-12-15 · 第二批）

`main` @ `449e599` + 本轮改动 · 版本 `2.0.0-beta.8`（未升版、未打 Tag、未推送）

本文件回答三件事：**这一轮改了什么、T01–T13 现在是什么状态、哪些结论没有实测支撑**。
凡是没有实测的，这里一律写「未验证」，不写成通过。

## 一、这一轮的边界

计划要求「已经修复的问题不得重复修改」。事务、备份、权限、持久性、沙箱与资源上限
在 2026-12-13 ~ 12-15 的前几轮已经改过并留下验收文档（见 `final-acceptance-2026-12-15.md`、
`transaction-recovery-2026-12-14.md`、`batch2-acceptance-2026-12-14.md`、
`batch3-durability-2026-12-15.md`），本轮对这些条目只做**核对**（读当前代码 + 跑现有用例），
不重复改动；改动集中在核对时仍然成立的四条缺陷。

## 二、缺陷清单

### D1 取消被写成失败（P1，已修）

- **原始问题**：用户点停止、而终止命令本身没成功时（`taskkill` 起不来、进程组杀不掉），
  15 秒宽限到点后收敛成 `FAILED / kill_timeout`。同一操作在「进程恰好退出」时是
  `CANCELLED`，两条路径给出两种结论，界面上显示成「它跑挂了」。
- **根本原因**：`runner.js` 的兜底计时器只按 `timedOut` 分支，没有把
  `signal.aborted` 纳入判定；`close` 分支则先看 abort。两处口径不一致。
- **修改**：兜底收尾先判 `signal.aborted`，并且只在这两种情况下按取消结算——
  ①这次终止本来就是「用户取消」；②终止是超时触发、用户在宽限期内又点了停止。
  输出越界这类**已经在先的失败**不会被随后的一次停止改写。文案同时保留两个原因。
- **文件**：`src/runner.js`（`terminate()` 的 `killTimer` 分支）。
- **用例**：`test/runner.test.js`「T02 超时兜底期间用户取消」；
  `test/lifecycle.test.js` B01「kill 一直不生效」的断言由 `FAILED` 更正为 `CANCELLED`
  （原断言写的正是本轮要求里「取消不得归类为执行失败」的反例）。
- **结果**：`runner.test.js` 34/34、`lifecycle.test.js` 7/7 通过。

### D2 `npm test` 跑在真实数据目录上（P1，已修；工程问题，非产品缺陷）

- **原始问题**：用假 core 启动服务的用例没有 `store.storage.indexFile`，
  `server.js` 的 `dataDirOf()` 回落到真实的 `~/.icolink`。十几个测试进程在同一份目录上
  抢同一把 5 秒的短锁，机器一忙就有进程等不到，报
  「数据目录租约锁被占用」——本机一次跑出 **22 条失败**，全量 25 分钟不收敛；
  更糟的是测试会往用户真实数据目录里写租约、审计与运行记录。
- **根本原因**：测试入口没有把数据目录隔离到临时位置；`node --test` 的每个文件进程
  继承的是开发者的真实环境。
- **修改**：新增 `scripts/test-run.mjs`，先建一个临时目录并设 `ICOLINK_HOME`，再原样执行
  `node --test`（参数透传、退出码透传、跑完清理）。`package.json` 的 `test` 脚本指向它。
  **不改任何被测代码**，所以「多进程共用一份数据目录」仍被真实地测到，只是那份目录是
  本次运行专用的临时目录。
- **效果**：`npm test` 从「25 分钟不收敛 / 22 条失败」变成 **34 秒、1592 项 0 失败**；
  N-Z 单批从 11 分 27 秒降到 20 秒。拆分批次不再是必需手段。
- **注意**：CI 跑的是 `npm test`，因此 CI 的数据目录也随之变成临时目录——这是一次
  行为变化，已在本文件记录。

### D3 MCP 协议用例的等待上限过短（P2，已修）

- **原始问题**：`test/mcp-protocol.test.js` 等应答只给 5 秒；同时跑十几个测试文件时，
  子进程导入整棵模块树能超过 5 秒，失败信息只有一句「等待 MCP 响应超时」，
  与「协议不回包」无法区分。
- **修改**：默认等待放宽到 20 秒（等的是必须回来的响应，「不该有响应」的用例走
  `silently()`，不经过这里），超时文案带上子进程 stderr 的最后三行。
- **结果（含一次自我更正）**：一开始记的是「单文件连跑 6 次全绿」，随后一轮后台实测
  推翻了它——同样命令在**共享真实 `~/.icolink`**、且全量与 E2E 并行时是 3 绿 3 红
  （1/7、0/8、4/4 通过）。改用 `scripts/test-run.mjs` 的临时数据目录后连跑 6 次全是
  8/8，每次约 2 秒。所以主因是 D2 的短锁争用，**不是**这 5 秒；放宽等待只去掉
  「慢启动被误报成协议不回包」这一种假失败，并把 stderr 带出来便于区分。

### D4 租约拒绝没有恢复路径（P2，已修；诊断缺口）

- **原始问题**：备份/恢复被残留租约挡住时，只报「检测到 icolink 仍在运行：角色 (PID n)」。
  崩溃留下的登记被读成「还活着」时（PID 被系统复用），用户不知道该怎么办。
- **修改**：拒绝信息追加恢复路径——登记目录与要删的 `<token>.lease.json` 文件名。
  **判据不放宽**：误删活租约等于两个写者与一次备份同时跑，比多等一次严重得多。
- **文件**：`src/data-lease.js`（`staleHint()`）、`test/data-lease.test.js`（断言恢复路径存在）、
  `docs/operations.md` 与 `README.md` 的已知限制。
- **附带结论（写进文档而不是代码）**：没有用「开机时刻」自动判陈旧。`os.uptime()` 在
  Linux/macOS 上**不含休眠时间**，笔记本挂起后 `now - uptime` 会晚于真实开机时刻，
  活租约会被误判成上一次开机的残留——那是拿互斥换便利，不划算。

## 三、T01–T13 逐项状态

| 任务 | 当前实现位置 | 本轮结论 | 依据 |
| --- | --- | --- | --- |
| T01 生命周期审计 | `runner.js` 单出口 `finish` + `settled`；`orchestrator.#runOnce` 槽位在 `finally` 配对；`store.#record` 状态机 | 核对，除 D1 外未发现新缺陷 | 读码 + `scheduler.test.js` B07-R（三种终态后槽位归零）、`orchestrator.test.js` B01（取消落 step 终态） |
| T02 AbortSignal/取消 | `runner.js` 预取消、spawn 前复查、`settled` 兜底、监听器在 `finish` 摘除 | 修 D1，补 1 条排序用例 | `runner.test.js` T04 五条 + 新增 T02 |
| T03 恢复与重复执行 | `recovery.js`（`#inflight` + O_EXCL 锁 + `ownerPid`）、`task-graph/resume.js`（成果 `lstat`、拒绝链接） | 核对，未发现新缺陷 | `recovery.test.js`、`resume-plan.test.js`、`link-safety.test.js` |
| T04 事务恢复 | `transaction.js` 六态 + 日志 v2 描述符；`blocked`/`invalid` 阻断新事务 | 核对，未重复修改 | `transaction.test.js`、`transaction-faults.test.js` |
| T05 备份安全 | `backup-permissions.js`（收紧 + 回读）、源复制 `O_NOFOLLOW` | 核对，未重复修改 | `backup.test.js` R02/N22 |
| T06 租约与互斥 | `data-lease.js` handle 幂等、嵌套计数、`abandonedLeases` | 修 D4（仅文案与文档） | `data-lease.test.js` 21 条 |
| T07 目录持久性 | `durability.js` 三档（`fsync-dir` / `fsync-only` / 不支持） | 核对；**真实断电未验证** | `durability.test.js` |
| T08 沙箱 | `sandbox/policy.js` fail-closed；`required` 不可用即拒绝启动 | 核对；**本机无 bwrap/sandbox-exec，未复测** | `sandbox.test.js`、`sandbox-runner.test.js`；e2e 在 Linux/macOS CI 才实跑 |
| T09 资源限制 | `sandbox/limits.js`（systemd-run）+ `resource-limits-e2e.test.js`（对照组） | 核对；**本机 Windows 无 cgroup，未复测** | 上一轮 ubuntu CI 实测；本机按平台 skip |
| T10 文件边界 | `authorizeCwd` + 紧贴 spawn 的 `cwdGuard`；`uploads.js` 的 `wx` + 落点复核 | 核对，未发现新缺陷 | `security.test.js`、`uploads.test.js`、`permission.test.js` |
| T11 MCP 权限 | `mcp-permissions.js` 三层检查；`mcp-tools.js` 的 `scoped()` 覆盖全部查询工具 | 核对，未发现新缺陷 | `mcp-permissions.test.js`、`mcp-async.test.js`、`cross-process-idempotency.test.js` |
| T12 跨进程 | 租约名册、幂等 claim、跨进程可见性 | 修 D2（让多进程测试跑在真实临时目录） | `data-lease.test.js` 跨进程用例、`project-shares.test.js` A-409 |
| T13 故障注入 | `transaction-faults.test.js` F01–F06；runner 预取消/超时/kill 失败；`update-zip.test.js` | 补 1 条（超时后取消）；其余沿用既有矩阵 | 见上 |

## 四、测试结果

本机：Windows 11 · node `v22.23.4`。**禁止把 skip 写成 pass。**

| 命令 | 通过 | 失败 | 跳过 | 说明 |
| --- | ---: | ---: | ---: | --- |
| `npm test` | 1,569 | 0 | 23 | 34 秒；1592 项。较基线多 1 条新增用例 |
| `npm run lint` | — | 0 error | — | 90 warning，与基线一致（未新增） |
| `npm run format:check` | — | 0 | — | 通过 |
| `npm run deps:check` | — | 0 | — | 249 模块 / 834 依赖 / 0 环 |
| `npm run check:secrets` | — | 0 | — | 263 个已跟踪文件，未发现凭据 |
| `npm run test:e2e` | 7 | 0 | 0 | 浏览器冒烟 |
| `npm run visual:check` | — | 0 | — | 无溢出、越界、遮罩 |

**未执行 / 未验证**：

| 项 | 原因 |
| --- | --- |
| Linux `bwrap` 隔离与 `systemd-run` 资源上限 | 本机是 Windows；这两项只在 Linux CI 上实跑，本轮未推 CI |
| macOS `sandbox-exec` | 同上 |
| Windows DACL 的真机验证 | 本轮未重跑备份用例的 ACL 分支；上一轮本机 + CI 均实测 |
| 真实断电 | 需要文件系统故障注入环境或虚拟机，本轮没有 |
| 跨平台 CI | 计划明确要求不推送远程，故本轮没有任何新 CI 读数 |

## 五、安全能力矩阵

「已实测」= 有真实进程/真实文件系统的用例或 CI 读数；「仅实现」= 有代码、本轮无实测证据；
「不支持」= 平台没有该能力，代码会在启动前失败或明确记录降级。

| 能力 | Windows | Linux | macOS |
| --- | --- | --- | --- |
| 文件系统隔离 | **不支持**（无标准库机制；`required` 启动前失败） | 已实测（bwrap，上一轮 ubuntu CI） | 已实测（sandbox-exec；只限写与网络，读全开） |
| 网络隔离 | **不支持**（随沙箱） | 已实测（断网沙箱连不上服务） | 已实测（sandbox-exec 网络限制） |
| 资源限制 | **不支持**（无 cgroup；要求时启动前失败） | 已实测（systemd-run，超用内存被真的杀掉） | **不支持**（要求时启动前失败） |
| 进程树管理 | 已实测（`taskkill /T /F`；用例断言子/孙进程不存活） | 已实测（进程组 `SIGKILL`） | 已实测（进程组） |
| ACL / 文件权限 | 已实测（DACL 收紧 + SDDL 回读；读不到即失败） | 已实测（`0700`/`0600` + 属主回读） | 已实测（POSIX 权限位） |
| 断电持久性 | 仅文件级（`fsync-only`，父目录同步不可用） | 已实现 `fsync-dir`，**真实断电未验证** | 同 Linux |

## 六、剩余问题

| 编号 | 级别 | 问题 | 状态 |
| --- | --- | --- | --- |
| R1 | P1 | 真实断电下的持久性没有验证 | 能力边界；结论只到「进程被杀/异常退出可恢复」 |
| R2 | P1 | PID 复用时残留租约会挡住备份/恢复 | fail-closed，已给恢复路径并写进文档；不做自动判陈旧 |
| R3 | P2 | Windows 没有系统级文件系统隔离 | 平台不支持，`required` 下拒绝启动而非裸跑 |
| R4 | P2 | macOS 托管 runner 偶发零步骤取消 | 平台容量波动，重跑即可（上一轮记录） |
| R5 | P2 | 测试数据目录改为临时目录后，CI 与本地不再复用开发者环境 | 有意为之；如果将来需要「用真实目录复现问题」，显式设 `ICOLINK_HOME` 再跑 |

## 七、结论

- 本轮修掉 1 条执行生命周期缺陷（取消被写成失败）、1 条工程可靠性缺陷（测试共用真实
  数据目录导致 22 条假失败并污染用户目录）、2 条诊断/稳定性缺口。
- 本机可执行的全部检查通过：**1592 项、0 失败、23 跳过**（每条跳过都带平台原因）；
  lint 0 error 且未新增 warning；格式、依赖图、密钥扫描、E2E、视觉审计均通过。
- 未验证项已逐条列出（真实断电、Linux/macOS 的沙箱与资源上限、跨平台 CI）。
  在这一边界内，**建议进入下一阶段**；R1/R2 属于能力边界，不是本轮遗漏。
