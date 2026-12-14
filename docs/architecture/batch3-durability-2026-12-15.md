# T08 验收：事务目录级持久性

2026-12-15 · `main` @ `313c13b` · 版本仍 `2.0.0-beta.8`

T08 要解决的是「饿了么式」的老问题：文件 fsync 了，但**目录项**没 fsync。
`rename` 出来的新名字可能还在缓存里，断电后会出现「日志内容在、名字不在」，或者
「日志说 OLD_MOVED、target 还在」。这份记录说明现在做到了哪一步、哪些还没有证明。

## 一、落盘顺序

`src/transaction-fs.js` 把每一步都排成「先让事实落盘，再做下一步破坏性操作」：

| 步骤 | 动作 | 持久化 |
| --- | --- | --- |
| 1 | 写 PREPARED 日志 | 临时文件 → `fsync` 文件 → `rename` → **`fsync` 父目录** |
| 2 | `target → old` 改名 | **同步父目录** |
| 3 | 写 OLD_MOVED | 同上（含父目录同步） |
| 4 | `stage → target` 改名 | **同步父目录** |
| 5 | 写 NEW_INSTALLED → 按描述符复核 → 写 VERIFIED | 复核前就已经落盘 |
| 6 | 删旧目录 | 删完同步父目录（失败只记账，下一次恢复重清） |
| 7 | 写 COMMITTED → 删日志 | 删完同步父目录 |

## 二、失败策略

| 失败点 | 行为 | 依据 |
| --- | --- | --- |
| 日志写 / 文件 `fsync` 失败 | 在改名之前抛出；目录一点不动，不留 `.tmp` | 破坏性动作还没开始 |
| 目录项同步**真失败**（EIO / ENOSPC） | 抛 `DurabilityError`；旧目录与日志都不删；恢复侧同样判 `blocked` 而不是假装完成 | fail-closed |
| 平台 / 文件系统**不支持**目录同步 | 显式降级：`durability.level = 'fsync-only'` 写进日志与结果，`degraded: true` | 不假装有同一档保证 |
| rename 失败 / 旧目录删不掉 | 维持第一批语义（`blocked` / `pendingCleanup`） | 与 T01 一致 |

## 三、平台能力（不是同一档）

| 平台 / 文件系统 | 日志里的档位 | 说明 |
| --- | --- | --- |
| Linux / macOS | `fsync-dir` | `open(dir, O_RDONLY)` + `fsync` |
| Windows | `fsync-only` | Node 打不开目录句柄；NTFS 自己决定元数据落盘 |
| 不支持目录同步的文件系统 | `fsync-only`（降级） | `EINVAL` / `ENOTSUP` 按能力不足处理 |

## 四、测试

`test/durability.test.js`（6 条，独立文件：`transaction.test.js` 已接近行数上限）：

| 用例 | 断言 |
| --- | --- |
| 日志写入顺序 | `open → write → fsync → close → rename → dirsync`，父目录同步必须排在改名之后 |
| 每次关键 rename 后都紧跟父目录同步 | 扫描调用序列：每个 `rename:` 的下一条必须是 `dirsync:` |
| 目录同步真的失败 | 抛错；旧目录与日志都保留；随后 `recoverTransaction` 能正常收尾为 `committed` |
| 日志文件 `fsync` 失败 | 不动任何目录、不消费暂存目录、不留 `.tmp` |
| 平台不支持目录同步 | 事务照常完成，结果里 `degraded: true`、`level: fsync-only` |
| 目录同步能力 | POSIX 真同步 / Windows 明确只到文件级；结果里的档位与之一致 |

**这些用例证明的是「调用顺序与失败策略」，不是「断电后一定正确」。** 断电后磁盘缓存
是否真的丢失，需要在文件系统故障注入环境或虚拟机里验证；本仓库没有做，文档与注释
里也没有超出这个承诺。

## 五、顺带的结构调整

- `src/durability.js`：平台层（目录同步、档位、`DurabilityError`）；
- `src/transaction-fs.js`：日志原子写与改名/删除的持久化包装、注入点；
- `src/transaction-verify.js`：按描述符校验目录树（原先挤在 `transaction.js` 里）。

`transaction.js` 因此回到项目的 800 行限制以内，lint 保持 **0 error / 90 warning**
基线；依赖图无新增环（248 模块 / 830 依赖）。

## 六、读数与平台边界

本机（Windows · node 24）：

| 范围 | 结果 |
| --- | --- |
| 受影响集群（transaction / durability / faults / backup / update / install / doctor / lease） | 144 项：138 通过 / 0 失败 / 6 跳过 |
| 全量 | 1,583 项：1,557 通过 / 23 跳过 / 3 失败（三条为既有环境性失败，见第二批记录） |

跨平台 CI（run **#218** @ `45159d9`，代码与 `313c13b` 完全一致，只多了本文件）：
**8 个作业全部成功**。

| 作业 | 结果 |
| --- | --- |
| 测试 ubuntu-latest · node 22 | 成功 —— POSIX 目录同步与 5 条 POSIX 备份权限用例在 Linux 上真跑 |
| 测试 macos-latest · node 22 | 成功 |
| 测试 windows-latest · node 22 / node 20 | 成功 |
| 代码质量基线 / 浏览器冒烟 / 视觉审计 / 依赖漏洞检查 | 成功 |

在此之前有两次尝试（#216 @ `313c13b`、#217 @ 空提交）都只有 macOS 作业被**平台取消**：
`runner_name` 为空、0 个步骤、排队 15 分钟后 cancelled，其余 7 项全绿。第三次（#218）
同样的代码树跑通了，说明是 macOS 托管 runner 的瞬时容量问题，与改动无关。

