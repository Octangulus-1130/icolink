# 阶段 C 批次 9 演练与加固记录（2026-12-26）

> 本文件记录 C5-1 / C5-2 的 RED/GREEN 证据，以及 C6 在**临时目录 + 合成数据 + 假 Harness**下的非破坏演练结果。
> 所有演练都只使用系统临时目录（`%TEMP%`）下的 `icolink-*` 临时根目录，**没有读取或修改真实的 `~/.icolink`、`~/icolink-backups` 或 `D:/Apps/icolink` 用户数据**，也没有调用任何真实模型 Harness（不消耗额度）。

## 1. C5-1：原地重跑跨进程 per-run 原子占位（R1）

- 新模块：`src/run-claim.js`
  - 位置：`<数据目录>/.run-claims/<runId>.json`（`runId` 走 `^run_[A-Za-z0-9_-]{4,40}$` 白名单，路径纯推导）。
  - 获取：`open(path, 'wx', 0o600)` 原子创建并写入 `{schema:1, runId, pid, token, startedAt}`；EEXIST 时读取校验。
  - 活 PID（`pidAlive` 含 EPERM）→ 返回 `claim_held`；持有进程在 `rerunIncompleteSteps` 映射为 409 `step_rerun_in_progress`，且发生在 `ownerPid` 存活检查之后、`stepResumePlanOf` 之前。
  - 死 PID / 损坏或空文件且 mtime 超过 5 秒 → 在 per-run 短互斥（`<runId>.lock`，PID 存活 + mtime 10 秒兜底）里重读并 rename 到唯一 `.stale-*` 后删除，再原子创建新占位；两个回收者只可能一个成功。
  - 空/坏文件但 mtime 很新（5 秒内）→ 按占用/重试处理（`claim_busy`），不误判陈旧。
  - 数据目录、`.run-claims/` 与占位文件拒绝符号链接/Junction/非普通文件并做 realpath 归属校验；POSIX 下目录 0700、文件 0600；释放校验 token，不误删别人的占位。
  - 释放：`rerunIncompleteSteps` 成功交给 `#runIncompleteStepRerun` 后由 `finally` 删除占位；预检失败/同步异常在 `finally` 中释放；`core.js` 启动时调用 `cleanupDeadClaims` 清死亡占位（不创建目录、不动活占位）。
  - 只保护 `rerunIncompleteSteps`，不改变普通 `start`/分支语义，不共用 cancel/owner 令牌。

### RED / GREEN

- RED 命令：`node --test test/run-claim.test.js test/cancel-channel-hardening.test.js`
  - 结果（实现前）：`test/run-claim.test.js` 因 `src/run-claim.js` 不存在而整套失败；`test/cancel-channel-hardening.test.js` 多项失败（baseDir 链接未拒绝、cancel 目录 Everyone 未清理、注入 ACL 失败未 fail-closed、`start()` 未返回 false 等）。
- GREEN 命令：
  - `node --test test/run-claim.test.js` → 9 项：8 通过 / 1 跳过 / 0 失败（跳过：当前 Windows 无创建文件符号链接权限）。
  - `node --test test/cancel-channel-hardening.test.js` → 5 项：4 通过 / 1 跳过 / 0 失败（跳过：文件符号链接；目录 Junction 用例已实跑）。
  - `node --test test/step-resume.test.js test/cancel-channel.test.js test/acl.test.js` 原有测试全过（含 C5-1/C5-2 改动后）。
- 测试覆盖：真实双进程同时 acquire 只一方成功；真实双进程同时 `rerunIncompleteSteps` 只有一个进入执行、另一方 409 且不进入 `stepResumePlanOf`/不执行；持有占位时另一进程 409 且完成后释放；死 PID 回收；活 PID/新鲜损坏/空文件不抢占；释放 token 校验；目录/文件链接拒绝；启动清理只清死占位；**陈旧锁 + 陈旧占位两进程并发回收只一个成功、不互删新占位**（ECC 复核后补充的竞态回归）。
- ECC 复核后的加固：`withReclaimMutex` 写入锁后回读校验自身 token；陈旧锁/占位换名后用内容指纹核对换走的正是刚才判定为陈旧的那份（指纹不符时用 link 无损放回/fail-closed，绝不删除新活占位）；陈旧锁换名只对 ENOENT 重试并受 deadline 约束；未知打开错误不再当成可回收的“损坏”；释放失败有限重试并在 orchestrator 保留句柄下次按 token 重试；注入 ACL 依赖要求 `__testOnly` 标记；`atomicWritePrivate` 失败清理临时文件；`acl.js` 宽主体识别补充 Anonymous Logon / Interactive Users / All Application Packages。复核修复后于 08:44 复跑三个演练脚本仍全部 `ok:true`（备份恢复 28.3s / 压力 17.6s / 边界 6.1s）。

## 2. C5-2：Windows 取消通道 DACL/链接预检

- `src/cancel-channel.js`：
  - `ensurePrivateDirAt`：baseDir 与 cancel 都必须是普通目录（拒绝符号链接/Junction/非普通文件），创建/复用后 realpath 复核 cancel 直接位于 baseDir 真实路径之下；POSIX 继续要求 0700/0600 与 `O_NOFOLLOW`。
  - Windows 上首次登记/请求（`poller.start` 的 `registerOwner` 与 `requestCancel`，不在 400ms `poll` 热路径）调用 `acl.js` 的 `pinWindowsAcl` 断开继承、移除 Everyone/Authenticated Users/Users，并用 `readAclSddl` 回读复核无宽主体且 `D:P` 已断继承；失败抛错 → `requestCancel` 返回 `channel_unavailable`，poller `start()` 返回 false 且不登记 owner / 不启动轮询。
  - `readSmallJson` 增加打开前 `lstat` 拒绝符号链接/非普通文件、打开后 `fstat` dev/ino 比对与有界读取；`unlinkRegular` 保持 lstat 后再删。
  - 注释与 README 如实说明 Windows 无 `O_NOFOLLOW`，lstat/open/fstat 与 unlink 之间仍存在同用户可替换文件的窄 TOCTOU 残余。
- 测试覆盖：Windows 实测 cancel/ 断开继承（`D:P`）、无宽主体、owner 子文件不继承宽主体、父目录事后重新放宽不影响 cancel/ 与子文件；注入 ACL 失败/读不到 SDDL/仍有宽主体全部 fail-closed；baseDir Junction、cancel Junction、cancel 普通文件拒绝；文件符号链接（平台允许时）拒绝且不跟随不误删目标。

## 3. C6-A：合成备份/恢复演练

- 可重复脚本：`node scripts/drill-backup-restore.mjs`（`--keep` 保留临时现场；默认由 node 脚本自行清理临时目录）。
- 环境：Windows（`win32`）、Node `v26.15.1`、`%TEMP%` 下临时 `ICOLINK_HOME` + 临时工作区；假 Harness 为本地 Node 脚本。
- 2026-12-26 实测结果（`startedAt 2026-12-26T08:18:02.983Z`，总耗时 30,460 ms）：

| 项 | 结果 |
| --- | --- |
| 合成数据 | 23 个文件（2 条由真实 CLI + 假 Harness 生成的运行记录、分片 `runs/raw/`、工作流模板及 2 个版本、触发器、项目、知识、审计、产物索引、输出溢出、日志、检查点、项目累计账本、配置含假密钥） |
| 备份 `icolink backup --out <tmp>/backup --json` | 3,668 ms；23 文件 / 42,140 字节；`manifest.json` SHA-256 `936aceda4f795fdfd461d875ca08e9c44b8a491941c91ab9d23a034581f0e225`；`verifyBackup` 通过；Windows ACL 抽查 4 项（目录+3 文件）宽主体为空 |
| 破坏现场 | 删除 1 个 `runs/*.json`、截断 `workflows.json`、塞入清单外文件/空目录/指向临时外部目录的 Junction；外部目录与工作区文件保持不动 |
| 恢复 `icolink restore <backup> --yes --json` | 2,578 ms；`restored=23` 等于 manifest 文件数；安全备份 `pre-restore-2026-12-26T08-18-21-a58f7ca3` 生成且 `verifyBackup` 通过（保留损坏现场 `injected-extra.txt`）；恢复后文件集合/大小/SHA-256 与备份前完全一致，无多余文件/空目录/链接残留；无事务日志/暂存/旧目录残留 |
| 临时环境只读验证 | `list --json` 通过；`doctor --json` 18 项检查 0 失败（4 提醒）；`createCore` 读回 2 条运行、工作流 2 个版本、1 条知识、触发器、产物索引、项目累计账本；历史搜索「恢复演练合成运行」命中 2 条 |
| 事务中断现场 | 构造 `OLD_MOVED` → `recoverTransaction` 返回 `committed`，数据变为新版本且 old/stage/日志清理；构造 `NEW_INSTALLED` → `committed`，旧目录与日志清理；损坏 `txn.json` → `icolink restore` 退出非 0，当前数据逐文件未变、损坏日志保留 |

## 4. C6-D：合成并行/取消/事件/长输出压力演练

- 可重复脚本：`node scripts/drill-stress.mjs`（`--keep` 保留现场；默认安全清理临时目录）。
- 环境：临时 `ICOLINK_HOME` + 临时工作区；假 Harness 为本地 Node 脚本（不消耗额度）。
- 2026-12-26 实测结果（`startedAt 2026-12-26T08:18:02.912Z`，总耗时 19,465 ms）：

| 项 | 结果 |
| --- | --- |
| 并行会话 | 12 个运行（11 普通 + 1 长输出；全局并发 4、同 Harness 并发 2）5,436 ms 全部 `COMPLETED` |
| 长输出 | 触发溢出落盘 1 个文件 220,170 字节，展示文本按 100k 软上限截断，溢出文件保留末尾标记，体积有界 |
| 跨进程取消 | 通过 cancel 通道请求取消挂起步骤 993 ms 后终态 `CANCELLED`；记录到的父/孙进程 2 个全部退出（`allPidsDead`） |
| 突发轮次 | 背靠背 12 个运行 7,755 ms 全部 `COMPLETED` |
| 事件落盘 | 25 个 `runs/events/<runId>.jsonl`；单文件最多 9 行 / 1,673 字节（上限 200 行 / 256 KB 未触顶），每行合法 JSON |
| 进程清理 | 假 Harness 记录 25 个 PID，结束后 0 个仍存活（无孤儿/孙进程） |
| 泄漏检查 | `activeRunIds`/`controllers`/`runSignals`/`budgets`/`stepRerunning`/`stepRerunClaims` 均为 0；未处理 rejection / 未捕获异常均为 0；全局并发队列空闲 |
| 体积 | `sessions.json` 17,551 B；`audit/` 75,434 B；`runs/` 666,238 B；`output-spills/` 220,170 B；应用日志 0 B（未开启写盘） |
| 内存/延迟 | 进程 RSS 77 → 峰值 105 MB（增长 29 MB），heap 峰值 36 MB；事件循环延迟峰值 1,485.8 ms（宽松阈值内，如实记录） |
| 重启与体检 | 重新加载 Store 可读回 25 条运行且终态保留；临时目录 `doctor --json` 18 项检查 0 失败 |

## 5. C6-E：Windows 沙箱/资源限制边界最小非破坏核对

- 可重复脚本：`node scripts/drill-boundaries.mjs`（2026-12-26 实测 9,445 ms，`ok:true`）。
- 已验证（Windows 本机、临时配置，不修改用户环境）：
  - `probeSandbox()` 返回 `best=''`，如实说明 Windows 无标准库可达机制（Job Object / AppContainer 需要 Win32 API 或原生依赖）；
  - `resolveSandboxPolicy({mode:'required'})` 拒绝（`ok:false`），`prefer` 返回 `ok:true, mode:'off'` 且说明未隔离原因；
  - `resolveLimitsPolicy({memoryMb:64,tasks:16,cpuPercent:25})` 拒绝（`ok:false`，win32 无标准库可达资源上限机制）；
  - 临时 `createCore` 实际启动：`sandbox.mode='required'` → 409 `sandbox_unavailable`，`resourceLimits` 非 0 → 409 `resource_limits_unavailable`，两种拒绝都没有执行假 Harness；
  - 推荐安全基线在无资源后端平台保持 `resourceLimits` 全 0、沙箱为 `prefer`；
  - `sandbox.mode='off'` 正常运行记录 `sandboxEnforced:false`、步骤 `sandbox.mode='off'`、`limits.mode='off'`。

## 6. 未验证 / 留待后续（如实列出）

- 真实用户数据副本的备份/恢复演练（需要主人批准并复制 `~/.icolink` 到临时副本；本批未读取真实数据）；
- 真实断电 / VM 强制断电 / 磁盘缓存丢失后的恢复验收（当前仅构造 `OLD_MOVED`/`NEW_INSTALLED` 日志与既有故障注入测试）；
- Linux（bwrap / systemd-run 资源限额）与 macOS（sandbox-exec / Developer ID）真机边界；
- 多小时长时 soak、真实 CLI 并发与额度消耗场景（本批只跑合成假 Harness 短时压力）；
- 跨版本真实升级演练、正式代码签名与 macOS 公证。

## 7. 相关文件

- `src/run-claim.js`、`src/orchestrator.js`、`src/core.js`、`src/cancel-channel.js`
- `public/error-i18n.js`、`public/i18n.js`
- `test/run-claim.test.js`、`test/cancel-channel-hardening.test.js`
- `scripts/drill-backup-restore.mjs`、`scripts/drill-stress.mjs`、`scripts/drill-boundaries.mjs`
- `README.md`、`CHANGELOG.md`、`docs/operations.md`、交接提示词「现状更新」
