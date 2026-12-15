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

合计：全量 1,590 项（本轮新增约 65 项）。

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
| Windows 11 · node v22.23.4（本机重跑实测） | **1,590 项：1,567 通过 / 0 失败 / 23 跳过** | 补齐了测试卫生后本机也全绿（此前 3 条本机专属失败已修） |
| Windows · node 22（CI） | 全绿 | 含 DACL 真实验证（icacls + Get-Acl） |
| Windows · node 20（CI） | 全绿 | 同上 |
| Ubuntu · node 22（CI） | 全绿 | POSIX 权限位、目录 fsync、进程组回收真跑 |
| macOS · node 22（CI） | 全绿（run #218 / #220） | 同上；另见 §六 的取消现象 |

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
| 49369191400（#220） | `d23ea39` | **8/8 成功（含 macOS）** |
| 49373638648（#222） | `b08273b` | **8/8 成功（含 macOS）** —— 最后一轮清理的代码提交 |

macOS 的三次取消签名一致：`runner_name` 为空、0 个步骤、排队 15 分钟后 cancelled。
同样的代码树在 #218 / #220 都跑通了，属于托管 runner 的容量波动。

## 七、尚未解决的问题

只剩两类，都不是代码缺陷：

| 问题 | 性质 |
| --- | --- |
| macOS 托管 runner 偶发取消（四次里有三次） | 平台容量波动；同样的代码树在 #218 / #220 跑通过，重跑即可 |
| T08 的断电保证未经真实断电验证 | 能力边界：结论来自 POSIX `fsync(dir)` 语义，需要文件系统故障注入环境或虚拟机才能进一步证明 |

**原先记在这里的 4 条测试卫生问题与本轮复审的 4 条残余，已经全部处理完**（见
「最后一轮清理」）。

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

## 十一、最后一轮清理（本轮收尾）

按「把剩下没改完的改完」的要求，把 §七 原先列出的测试卫生问题与复审残余全部处理掉：

| 项 | 处理 | 回归 |
| --- | --- | --- |
| `S-110` 拿 `process.execPath` 当「解释器」样本 | 改成显式 `node` / `node.exe`（只测 `buildInvocation`，不 spawn） | 本机由红转绿 |
| `P-311` 用「8000 层嵌套让 stringify 溢栈」构造 invalid | Node 24 能序列化十万层，改用**循环引用**（确定性的「无法序列化」，产品判词本来就含这一种） | 同上 |
| `A-405` 清理临时目录时 `ENOTEMPTY` | 测试改为「先关监听、再删目录」，删除带重试且失败不抛 | 连跑三次全绿 |
| `triggers-watch.test.js` 跑完不退出 | 同上：句柄在删目录之前就关掉 | 不再需要 `--test-force-exit` |
| `trash` / `pendingCleanup` 的前缀白名单太宽 | 只接受事务自己生成的名字（`old` / `new` / `stage` / `restore` / `failed`），`<目标>.bak` 判 `invalid` | 新增「同前缀兄弟目录不得被删」用例 |
| 备份源 `copyFile` 跟随链接 | 备份复制改用带 `O_NOFOLLOW` 的 `copySourceFile()`（与恢复侧同一份实现） | 既有 R02 链接用例 + 全量回归 |
| 恢复落盘后 `chmod(...).catch(()=>{})` | 删掉这行：文件已由 `open(..., 0o600)` 新建，没有需要吞掉的失败 | 全量回归 |
| Windows 只抽查 3 个文件的 DACL | 一次 PowerShell 调用里核对的样本上限提到 64（文件数 ≤64 时**逐个核对**，成本不变） | 新增「第 6 个文件也必须被核对」用例 |

清理后的读数：**本机全量 1,590 项：1,567 通过 / 0 失败 / 23 跳过**（首次出现 0 失败）；
lint 仍是 0 error / 90 warning；格式与依赖图全过。

跨平台 CI（run **#222** @ `b08273b`，即本轮清理的代码提交）：**8 个作业全部成功**，
含 macOS。至此三平台（ubuntu / macOS / windows×2）在最终代码上都是绿的。

**此后 CI 又替我们发现一处慢机器问题**：run #223 的 Windows node 22 上，最基础的
「备份：包含数据文件」挂在校验 ACL 上（用例耗时 15,154ms）——不是逻辑错，是
`acl.js` 里 15 秒的 PowerShell 超时先到，回读为空就按 fail-closed 判「无法证明」。
修法：读 ACL 的超时单独放宽到 60 秒，单路径读不到重试一次、多路径全空也重试一次；
两次都读不到仍然失败（语义不变）。

最终代码提交 `cf7342e` 的 CI 是 run **#224：8/8 全绿（含 macOS）**。

## 十二、独立总验收（2026-12-15 09:00，HEAD `ad0af93`）

上一节之前的结论由实施方自己记录。这一节是一次**独立复核**：不采信报告里的读数，
重新跑全量、自己写探针验证最关键的几条不变量，并把发现的文档问题改掉。

### 12.1 独立探针（不复用被测方断言）

四条一次性探针直接在真实文件系统上跑，不经过仓库里的测试夹具：

| 探针 | 造了什么现场 | 期望 | 实测 |
| --- | --- | --- | --- |
| P1 日志删除指令越界 | `trash` 指向 `<目标>.bak`（用户自己的备份目录，同前缀兄弟） | `invalid`，兄弟目录一个字不动 | `state=invalid`，`data.bak/keep.txt` 存活 |
| P2 日志被换目标 | 日志 `target` 指向另一个目录 | `invalid`，不碰任何目录 | `state=invalid`，目标文件原样 |
| P3 数据目录是 junction | 备份 → 改真实目录 → 恢复 | 链接保留，链接指向的真实目录被恢复 | `链接=true(→real)`，内容回到 `{"v":1}` |
| P4 外层 handle 重复释放三次 | 嵌套写租约，外层放三次后再取维护租约 | 内层仍持有 → 维护租约被拒；内层释放后才可拿 | 拒绝=true，全释放后 `ok` |

探针没有进仓库：P1/P2 的永久覆盖在 `test/transaction.test.js`（日志越界 / 目标不符），
P3 在 `test/link-safety.test.js`，P4 在 `test/data-lease.test.js`。这里只用来证明
「这些用例的断言不是自说自话」。

### 12.2 七条安全属性逐条判定

| 属性 | 证据 | 结论 |
| --- | --- | --- |
| 恢复不沿符号链接写出目标目录 | `test/backup.test.js` N22；暂存目录每次新建；`resolveRestoreTarget` 先 `realpath` | 通过 |
| 备份不读目录外文件 | `inspectSourcePath` 逐级 `lstat`（平台无关）+ `copySourceFile` 的 `O_NOFOLLOW`；R02 四类用例 | 通过 |
| 事务日志不能引导任意路径 | `layoutProblem` 只认事务自生成的五种兄弟名；P1/P2；“stage 指向目标之外”用例 | 通过 |
| 权限失败不静默 | `backup-permissions.js` 收紧后回读；T06 的 POSIX chmod 失败 / Windows ACL 设置失败 / 回读不通过三类用例 | 通过 |
| 租约不因重复释放提前解除 | `makeHandle` 独立 `released`；P4；嵌套/乱序释放用例 | 通过 |
| 预取消任务不执行外部命令 | T04 五条：预取消时沙箱/上限/复核零调用、标记文件不存在、重复 abort 只终止一次 | 通过 |
| 沙箱不可用不裸跑 | `sandbox-runner` 的 `sandbox_unavailable` 用例：`ok:false` 在 spawn 之前失败 | 通过 |

平台差异如实记录：Windows 上「文件符号链接」用例在未开开发者模式时降级为
`t.diagnostic`（建不出链接），**拒绝逻辑本身与平台无关**（`lstat`），真实链接场景由
Linux/macOS CI 执行；Windows 的目录链接用 junction 全量覆盖。

### 12.3 自动化读数（本机重跑，node v22.23.4）

| 检查 | 结果 |
| --- | --- |
| 单测（分三批：A-D / E-M / N-Z） | 432 + 293 + 842 = **1,567 通过 / 0 失败 / 23 跳过**（合计 1,590） |
| `npm run lint` | 0 error / 90 warning（与基线一致） |
| `npm run format:check` | 通过 |
| `npm run deps:check` | 248 模块 / 830 依赖 / 0 环 |
| `npm run check:secrets` | 263 个已跟踪文件，未发现凭据 |
| `npm run test:e2e` | 7/7 通过 |
| `npm run visual:check` | 通过（无溢出、越界、遮罩） |

### 12.4 跨平台 CI（HEAD `ad0af93`）

run **49432518302**：**8 个作业全部成功**。

| 作业 | 测试数 | 失败 | 跳过 |
| --- | --- | --- | --- |
| 测试 · ubuntu-latest · node 22 | 1,590 | 0 | 20 |
| 测试 · macos-latest · node 22 | 1,590 | 0 | 21 |
| 测试 · windows-latest · node 22 | 1,590 | 0 | 14 |
| 测试 · windows-latest · node 20 | 1,590 | 0 | 14 |

跳过数的差异对应「只在某一平台有意义」的用例（POSIX 权限位 / 目录 fsync / DACL /
进程组回收），每条都带原因文本。

### 12.5 本次复核发现并修掉的文档问题

复核不只是跑测试，还比对「文档承诺」与「代码实际行为」。发现三处不一致，均已修正：

| 编号 | 位置 | 问题 | 处理 |
| --- | --- | --- | --- |
| DOC-1 | `docs/operations.md`「断电能做到什么、做不到什么」 | 仍写着「目录改名没有做父目录同步…是下一批 T08 的内容」，与 T08 实现及 `batch3` 文档直接矛盾 | 改写为三档事实（异常退出可恢复 / POSIX `fsync-dir` / Windows `fsync-only`），并明确未做真实断电验证 |
| DOC-2 | `CHANGELOG.md` 未发布区 | 同一条过期口径（「只对日志文件做 fsync…留待后续批次」） | 同步更正 |
| DOC-3 | `CHANGELOG.md` 未发布区 | 缺 T06（备份权限 fail-closed）与 T09（链接安全）两条用户可见变化 | 补齐 |

另外更正了本报告自己的两处笔误：§四 的「1,588 项」改为实测 1,590；§五 的本机运行时
标注改为本次实际使用的 `node v22.23.4`。

### 12.6 验收提交自己的 CI 抓到一条竞态（已修）

第一次推送本节所在的文档提交（`765a737`，只改文档）时，macOS 作业红了一次：
`多进程共用同一个数据目录…` 的用例拿到 `ERR:EINVAL`。这不是文档引起的，是
`withRegistryDir` 的瞬时错误集合只覆盖了 ENOENT / EPERM / EBUSY / EACCES，而
APFS 在「目录刚被对方 `rmdir` 掉」的瞬间还会返回 EINVAL / ENOTDIR。

修复（`3833659`）：瞬时集合补上这两个码（8 次仍失败就照原样抛出，不吞），退避
从固定 5ms 改成逐次加长（5/10/…/40ms，最坏 180ms），用例里补上 message 与
syscall/path。修复后 CI run **49437384625** 八项全绿（含 macOS）。

这一条正好验证了 T09 的做法：**验收不是把已知读数复述一遍**——如果只跑本地
（Windows）全量，这条只在 APFS 上出现的竞态会一直躺在那里。

### 12.7 结论

**在下列已声明边界内，本轮通过验收。**

- 源码改动只有一处，来自本轮验收自己触发的 CI：租约名册的瞬时错误集合补了
  `EINVAL` / `ENOTDIR`（`3833659`），其余源码与测试与 `cf7342e` 一致。
- 已实测：状态机全分支、13 个故障注入场景、七条安全属性、三平台 CI。
- 未验证（不冒充通过）：真实断电；Windows 无开发者模式下的文件符号链接夹具；
  Windows DACL 只在 Windows 作业与本机验证，Linux/macOS 用的是 POSIX 权限位路径。

这不改变 §七 的两条遗留：macOS 托管 runner 的偶发取消（重跑即可）、断电保证未经
真实断电验证。
