# 最终验收报告（T09）

2026-12-15 · `main` @ `22af8ea` · 版本 `2.0.0-beta.8`（未升版）

本文件是本轮（第一批 T01–T03、第二批 T04–T07、第三批 T08）的总验收。它按计划
要求回答九件事：每项任务完成没有、改了哪些文件、逻辑上改了什么、新增了哪些测试、
各平台测了什么、CI 跑成了什么样、还有什么没解决、平台限制在哪、需不需要迁移。

## 一、任务完成情况

| 任务 | 结论 | 主要依据 |
| --- | --- | --- |
| T01 事务恢复失败保留现场 | 完成 | `recoverTransaction` 六态结果；只有 committed/rolled_back 删日志；blocked/invalid 阻断新事务。复审又补了两条（唯一副本、隔离失败），见 `da64228` |
| T02 恢复使用持久化校验 | 完成 | 日志 v2 存描述符（restore 文件清单 / update·install 指纹）；恢复不再接收调用方闭包；顺带补了「清单外条目」校验（`b672119`） |
| T03 故障注入审计 | 完成 | 第一批 12 个场景 + 本机/CI 实测；矩阵见 `batch2` 之前的事务恢复文档 §三 |
| T04 预取消 AbortSignal | 完成 | 预取消直接 `CANCELLED`，不 spawn、不结算沙箱/上限/目录复核；spawn 前二次复查 + `settled` 兜底 |
| T05 租约 release 幂等 | 完成 | 每个 handle 自己的 `released` 标记；重复/乱序释放不摘别人的租约；删文件失败不扰乱计数 |
| T06 备份权限 | 完成 | POSIX 0700/0600 + 属主回读；Windows DACL 断开继承 + 摘宽主体 + 回读 SDDL；失败即作废 |
| T07 第二批综合验收 | 完成 | 三组场景逐条对齐；补了「取消后进程树是否真的没了」的用例 |
| T08 目录级持久性 | 完成 | rename 后同步父目录；同步真失败即中止；Windows/不支持 FS 显式降级 |
| T09 全库回归与复审 | 本文件 | 见下 |

## 二、修改文件清单（相对本轮起点 `956df56`）

**源码**

| 文件 | 变化 |
| --- | --- |
| `src/transaction.js` | 状态机重构、校验描述符、日志/目标布局校验、durability 接线（638 行改动） |
| `src/transaction-fs.js` | **新增**：日志原子写、改名/删除的持久化包装、平台调用注入点 |
| `src/transaction-verify.js` | **新增**：按描述符校验目录树（含「清单外条目」检查） |
| `src/durability.js` | **新增**：目录 fsync 能力探测与档位、`DurabilityError` |
| `src/backup.js` | 恢复走 `installDirectory` + 描述符；备份目录准备/清理；权限校验接线 |
| `src/backup-permissions.js` | **新增**：POSIX 权限位与 Windows DACL 的统一收紧与回读 |
| `src/acl.js` | 新增 `readAclSddlMany()`（一次 PowerShell 读多路径） |
| `src/data-lease.js` | handle 释放幂等、`abandonedLeases` 记账 |
| `src/runner.js` | 预取消检查、spawn 前复查、`settled` 兜底 |
| `scripts/package-app.mjs` | 安装器失败时收掉自己造的暂存目录 |

**测试**：`test/transaction.test.js`、`transaction-faults.test.js`、`backup.test.js`、
`data-lease.test.js`、`runner.test.js`、`acl.test.js`，新增 `test/durability.test.js`
与 `test/link-safety.test.js`。

**文档**：`docs/operations.md`、`docs/architecture/transaction-recovery-2026-12-14.md`、
`docs/architecture/batch2-acceptance-2026-12-14.md`、`batch3-durability-2026-12-15.md`、
本文件。

## 三、关键实现逻辑变化

1. **事务结果从布尔变成状态机**：`none / committed / rolled_back / recovered / blocked / invalid`，
   调用方不再靠 `recovered: true/false` 猜；`blocked`/`invalid` 一律阻断新事务。
2. **删日志严格晚于现场处理**：旧目录删不掉、坏副本隔离不掉、终态还挂着待清理项，
   都保留日志并报 `recovered`，下一次重试清干净才删。
3. **校验跟着事务走**：恢复旧事务用**它自己**写进日志的描述符；不再把当前操作的
   规则套到上一次事务上（数据恢复 vs 应用更新是两套规则）。
4. **不认「目录存在」当成功**：恢复要核大小 + SHA-256 + 路径包含性 + 无链接/特殊文件
   + 无清单外条目；更新/安装核应用指纹。
5. **租约按 handle 记账**：同一 handle 重复 `release()` 不再动共享计数。
6. **预取消不落地**：abort 已触发时直接收敛，不构造沙箱、不包资源上限、不 spawn。
7. **备份权限 fail-closed**：收紧 + 回读；Windows 不看 `icacls` 退出码，看 SDDL。
8. **目录项持久化**：日志写入与关键 rename 之后 `fsync` 父目录；同步真失败就停下，
   旧目录与日志都不删。
9. **链接不当目录用**：目标/暂存/待清理路径先 `lstat`，是链接就只摘链接本身，
   恢复也不会把链接目标当成正式数据提交（T09 复审修）。

## 四、新增测试与覆盖场景

| 批次 | 文件 | 新增/覆盖 |
| --- | --- | --- |
| T01/T02 | `test/transaction.test.js` | 状态机全分支、日志损坏/目标不符/stage·trash 越界、blocked 拒绝新事务、旧事务按自己的规则收尾、清单外文件与目录、被替换/丢失/链接 |
| T01/T03 | `test/transaction-faults.test.js` | F01–F06 故障注入 + 安装器两条（含「不留 app.new-*」） |
| T02 | `test/backup.test.js` | 损坏日志拒绝恢复、恢复后无残留 |
| T04 | `test/runner.test.js` | 预取消、沙箱/上限/复核阶段取消、重复取消只收尾一次、**取消后子进程与孙进程都不存活** |
| T05 | `test/data-lease.test.js` | 单/多层嵌套重复释放、乱序释放、跨进程可见性、删文件失败后的计数与清理 |
| T06 | `test/backup.test.js` + `test/acl.test.js` | 新建/已存在目录收紧、chmod 失败、ACL 设置失败、ACL 回读不通过、子文件未继承、符号链接/junction 输出目录、部分失败现场、批量读 SDDL |
| T08 | `test/durability.test.js` | 日志写入顺序、rename 后必有父目录同步、同步失败中止且保留现场、日志 fsync 失败不动目录、平台降级、POSIX 真同步 |

合计：全量 1,588 项（本轮新增约 65 项）。

### T09 复审又抓到的四条（已修，新增 `test/link-safety.test.js` 5 条）

做最终复审时请了一位独立复审员对七条安全属性做对抗性检查，四条用真实链接现场复现成立：

| 缺陷 | 现象（实测） | 修法 |
| --- | --- | --- |
| F1 目标目录是链接时恢复仍「提交」 | 描述符与**链接目标**内容一致时：`state=committed`，链接原样保留，**真实旧副本被删**、日志被删 | `isDirectory()` 改用 `lstat`（链接不算目录）；`verifyRestoreTree` 再 lstat 一次 root。现在判 `blocked`，旧目录/日志/链接都不动 |
| F2 `rm -rf` 穿过 junction | `removeDir()` 删掉链接的同时，**链接目标里的文件也没了** | `removeDir()` 先 `lstat`：是链接就只摘链接（`rmdir`/`unlink`），不递归 |
| F3 租约按字面路径分键 | 同一个数据目录用「链接写法」取维护租约、用「真实写法」取写入租约，**两个都成功**（互斥失效） | 名册目录改用规范路径（解析真实路径；不存在时解析父目录） |
| F4 链接数据目录下恢复失败 | `内部错误：备份跳过租约时必须由维护租约包裹`（取租约用原路径、跳过校验用真实路径，两个名册对不上） | 同 F3；修完后「链接 → 备份 → 恢复」整条链走通且链接保留 |

这四条都加了真实文件系统用例（Windows 用 junction，POSIX 用符号链接），不是 mock。


## 五、各平台测试结果

| 平台 | 结论 | 说明 |
| --- | --- | --- |
| Windows 11 · node 24（本机，Electron 运行时） | 1,588 项：1,562 通过 / 23 跳过 / 3 失败 | 3 条失败均为本机运行时差异，见 §七 |
| Windows · node 22（CI） | 全绿 | 含 DACL 真实验证（icacls + Get-Acl） |
| Windows · node 20（CI） | 全绿 | 同上 |
| Ubuntu · node 22（CI） | 全绿 | POSIX 权限位、目录 fsync、进程组回收真跑 |
| macOS · node 22（CI） | 全绿（run #218） | 同上；另见 §六 的取消现象 |

跳过（23 条）全部是「只在某一平台有意义」的用例，每条都带原因文本，没有当成通过。

## 六、CI 运行记录

| run | 提交 | 结论 |
| --- | --- | --- |
| 49313902457（#214） | `f3c77a4` | 8/8 成功 |
| 49315608325（#215） | `213e019` | 8/8 成功 |
| 49349574232（#216） | `313c13b` | 7/8：macOS 作业零步骤被取消 |
| 49352859945（#217） | `18d5e97` | 同上 |
| 49356856737（#218） | `45159d9` | **8/8 成功（含 macOS）** |
| 49359259324（#219） | `22af8ea` | 7/8：macOS 又被取消（仅文档改动） |
| 49369191400（#220） | `d23ea39` | **8/8 成功（含 macOS）** —— 本条即 T09 的代码提交 |

macOS 的三次取消签名一致：`runner_name` 为空、0 个步骤、排队 15 分钟后 cancelled。
同样的代码树在 #218 / #220 都跑通了，属于托管 runner 的容量波动。**代码层面的三平台
验证以 #220 为准**（`d23ea39`，含 T09 复审修复与 `test/link-safety.test.js`）。

## 七、尚未解决的问题

| 问题 | 性质 | 建议 |
| --- | --- | --- |
| 本机 `S-110 解释器命令强制 stdin` 失败 | Electron 的 `process.execPath` 叫 `DeepSeek Harness.exe`，`isInterpreter()` 认不出；CI 用真 node 时通过 | 用例改为显式 `node`/`node.exe` 示例即可，属测试可移植性 |
| 本机 `P-311 json_schema 嵌套过深` 失败 | Node 24 的 `JSON.stringify` 不再在 8000 层抛栈溢出，于是先撞 64 KB 上限，归为 `too_large` 而非 `invalid`；两者都在转发前拒绝 | 用例应分别构造「只过深」与「只过大」的样本 |
| 本机 `A-405 文件监听回退` 失败 | 清理临时目录时 `ENOTEMPTY`（监听回调还在写），Windows 上的测试清理竞争 | 清理前先停监听/重试 |
| `triggers-watch.test.js` 跑完不退出 | 有未关闭的 watcher 句柄；CI 用 `node --test` 能跑完，本机需要 `--test-force-exit` | 补 after 钩子关闭监听 |
| macOS runner 偶发取消 | 平台容量问题，非代码 | 重跑即可 |
| T08 的断电保证未经真实断电验证 | 能力边界，不是缺陷 | 需要故障注入环境/虚拟机 |

复审里**确认存在但本轮没改**的残余（都已写进上面的威胁模型说明）：

| 残余 | 说明 |
| --- | --- |
| `trash` / `pendingCleanup` 采用「同父目录 + `<目标名>.` 前缀」白名单 | 一份被改写的日志可以指向 `<base>.bak` 这类同前缀兄弟目录并删掉它。能改日志的人本来就能改那个父目录，所以不构成越权升级；但「非对抗性损坏」下仍可能误删同前缀目录 |
| 备份源读取侧 `copyFile` 不跟随保护（恢复侧有 `O_NOFOLLOW`） | 列表阶段已拒绝链接；残余是「列表与复制之间被换成链接」的同 uid 竞态 |
| 恢复落盘后 `chmod(0o600).catch(()=>{})` | 文件由 `open(..., 0o600)` 新建，umask 只会更紧，不构成暴露；与备份侧的 fail-closed 口径不一致 |
| Windows 只抽查 3 个文件的 DACL | 正常路径靠目录显式 ACE 继承；非抽样文件没有逐份证据（有意成本权衡） |

## 八、已知的平台限制

| 场景 | 限制 |
| --- | --- |
| Windows 目录持久性 | 没有可用的目录 fsync；只到文件级，日志记 `fsync-only` |
| Windows 旧目录删除 | Electron 常占用文件，`rm` 失败很常见 → 事务记 `recovered` + `pendingCleanup`，下次重试 |
| Windows 符号链接 | 建目录链接需管理员/开发者模式；测试用 junction 覆盖 |
| Windows 沙箱 | 没有标准库可达的隔离机制，相关用例按平台 skip；`required` 策略下运行期会拒绝启动而不是裸跑 |
| POSIX rename 注入 | rename 只受父目录写权限影响，造不出「只挡 rename」的故障；那几条只在 Windows 注入 |
| 备份权限（Windows） | 读不到 ACL 时备份会失败（fail-closed），而不是假装安全 |

## 九、兼容性与迁移

| 项 | 变化 | 用户需要做什么 |
| --- | --- | --- |
| 事务日志格式 | v2 增加 `expect`（校验描述符）与 `durability` 字段 | 不需要。旧 `update`/`install` 日志有指纹，自动迁移；**旧 `restore` 日志没有哈希，一律判 `invalid` 交人工**（该版本未发布，实际不会遇到） |
| 备份格式 | 未变（`format: 1`，清单结构不变） | 不需要 |
| CLI / HTTP 接口 | 未增删；错误文案更具体 | 不需要 |
| Windows 备份 | 权限收紧改为「不成功就失败」 | 极少数读不到 ACL 的机器上备份会报错——这是有意的 fail-closed |
| 事务恢复 API | `recoverTransaction` 返回结构化 `state`（不再只有 `recovered` 布尔） | 内部模块已全部更新；仓库外没有调用方 |
| 数据目录 | 不迁移、不改名 | 不需要 |

## 十、这一轮没做的事

- 未升版本号、未改 UI、未动配置默认值。
- 未在真实断电 / 文件系统故障注入环境下验证持久性（能力边界已在文档写明）。
- 未对非本批模块（orchestrator、store、registry 等）做逻辑改动。
