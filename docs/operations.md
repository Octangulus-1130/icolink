# 运维手册：安装、体检、备份与恢复

面向「准备把它用起来」的人。当前版本是 `2.0.0-beta.8`，适合开发者本人日常使用
与小范围受控试用；正式公开发布前还缺受公共信任的代码签名证书与更广泛的真实
Harness 兼容性验证（见文末清单）。

源码目录里命令写作 `node bin/icolink.js <命令>`；打包后的命令行入口是
`icolink <命令>`。

## 安装

### 从源码

需要 Node ≥ 20.11（`package.json` 的 `engines`）与 npm。

```bash
npm ci
npm run build        # 打包到 %LOCALAPPDATA%\Programs\icolink 并重写快捷方式
npm run doctor       # 只读检查：快捷方式跑的是不是当前源码
```

`npm run build` 只装到用户目录，不需要管理员权限；`--out` 可以换落点，但不要
指向项目目录（宿主的进程创建策略会让装在这里的 exe 起不来）。

### 打包目录

`npm run package` 生成的目录可以整体拷到另一台 Windows 机器，目标机不需要
Node。拷走后快捷方式仍需在新机器上重建（`npm run shortcut`，或手动指向
`icolink.exe`）。

### 便携 ZIP（推荐给小范围试用）

```bash
npm run package:portable
```

生成 `dist/icolink-<版本>-portable-win-x64.zip`（约 155 MB）与
`SHA256SUMS.txt`。ZIP 里是完整的 Electron 运行时、应用代码、`icolink.cmd`
与安装说明：

- 解压到任意可写目录，双击 `icolink.exe`；
- `icolink.cmd` 用自带的 Electron 跑 CLI，目标机不需要 Node；
- 不写注册表、不建快捷方式，数据仍在 `%USERPROFILE%\.icolink`；
- 卸载：退出应用，删除解压目录；数据目录与备份要单独删。

演练记录（2026-12-14，`2.0.0-beta.5`）：ZIP 155.4 MB / 292 个文件；
解压后 `icolink.cmd doctor` 通过（2 个 Harness、40 条运行），
`icolink.cmd backup` 生成 143 个文件 / 1.2 MB；删除解压目录后数据目录与
备份仍在，`doctor` 仍全绿。

### 安装包（exe）

```bash
npm run package:installer
```

生成 `dist/icolink-<版本>-setup-x64.exe`（约 152 MB）。双击后第二个页面就是
**选择安装位置**：默认 `%LOCALAPPDATA%\Programs\icolink`，可以点「浏览」选
D 盘等任意有写权限的目录；按用户安装，不需要管理员。交互安装会创建桌面/
开始菜单快捷方式与卸载项；完成页可直接启动。

静默安装（可用于自定义目录，或批量部署）：

```bat
icolink-2.0.0-beta.8-setup-x64.exe /S /D=D:\Apps\icolink
```

`/D=` 必须是最后一个参数，路径不要加引号；静默安装不建快捷方式。卸载用
安装目录里的 `uninstall.exe`（`/S` 静默卸载，保留用户数据）；交互卸载会
询问是否同时删除 `~/.icolink` 与 `~/icolink-backups`。

安装包已用自签名测试证书签名，但证书不受公共信任，SmartScreen 仍可能提示。
演练记录：静默安装到临时目录（自定义目录生效），`icolink.cmd doctor` 通过；
卸载后目录与卸载项移除，用户数据 40 条运行不受影响。

### 代码签名

构建时传证书指纹，安装包与内嵌的 `icolink.exe` 都会签：

```bash
node scripts/package-installer.mjs --thumbprint <证书指纹>
# 或设置 ICOLINK_SIGN_THUMBPRINT
```

- 签名工具用 Windows SDK 的 `signtool`；证书需在当前用户证书存储里。
- 本机测试证书：`CN=icolink beta (self-signed)`，指纹
  `3797FC05765DA8F76746CAE9908F4071F8B66609`，材料在
  `%USERPROFILE%\.icolink-signing`（`.cer`；PFX 未导出，可在证书管理器里
  带密码导出）。
- **自签名不等于公共信任**：`Get-AuthenticodeSignature` 会显示
  `UnknownError`（自签名根不受信任），SmartScreen 仍可能提示。不要为了消除
  提示把测试证书装进系统根——那会让本机信任用它签的任何程序。
- 正式发布需换 OV/EV 代码签名证书或 Azure Trusted Signing；导入证书后传指纹，
  并加时间戳（`--timestamp https://<TSA>`）。

### 更新清单签名

自动更新只接受带独立 Ed25519 签名的发布：

```bash
npm run package:update          # dist/icolink-<版本>-update.zip
node scripts/sign-update.mjs dist/SHA256SUMS.txt
# 生成 dist/SHA256SUMS.txt.sig
```

私钥默认在 `%USERPROFILE%\.icolink-update-signing\update-key.pem`（不进仓库、
不进构建产物，**必须单独备份**：丢了之后旧版本无法验证新签名，只能换钥发版）；
公钥内嵌在 `src/update-key.js`。

发布 Release 时必须同时上传三件资产，缺一不可：

1. `icolink-<版本>-update.zip`（`npm run package:update`，约 1 MB，只含
   `package.json` / `src` / `public` / `desktop` / `bin`）；
2. `SHA256SUMS.txt`（构建脚本会写入 update ZIP 的 SHA-256）；
3. `SHA256SUMS.txt.sig`（用上面的私钥对清单签名）。

更新器先验证清单签名，再核对 update ZIP 的 SHA-256，最后检查包内确有
`package.json`、`src/server.js` 与 `bin/icolink.js`；任何一步缺失或不匹配都会
拒绝安装。ZIP 内版本必须与 Release 版本完全一致（高版本也不能冒充低版本）。

更新安装会按 ZIP 重建一份完整应用目录，再整体换名替换 `resources/app`：新版
本删掉的文件不会残留，回滚使用同盘的旧目录，不跨盘复制。更新只替换应用代码，
不动 Electron 运行时与用户数据。

**版本边界**：只有 beta.8 及以后的更新器会验签。beta.7 及更早版本需要先手动
安装一次 beta.8，之后的自动更新才会走签名校验。

## 第一次使用

1. 启动应用，左栏会探测本机 CLI；没装 Harness 时先装一个。
2. 在设置里配置模型、凭据与执行参数；不确定的保持默认。
3. 跑 `icolink doctor`（源码目录用 `node bin/icolink.js doctor`）：
   数据目录、配置、运行记录、Harness、审计、备份、磁盘与触发器会逐项给出
   结论；有 `✗` 先修，`!` 是提醒。
4. 生成第一份备份：`icolink backup`。
5. 先用一个只读任务验证链路（例如「梳理这个模块的耦合点」），确认 Harness
   的登录、模型与输出都正常，再放开写操作。

权限建议：默认只开工作区权限，不要长期启用完全访问；自动化任务不要直接接到
有破坏性权限的环境。

## 数据放在哪

默认 `~/.icolink`（可用 `ICOLINK_HOME` 改）。

| 路径 | 内容 | 敏感性 |
| --- | --- | --- |
| `config.json` | 设置、Harness 覆盖、密钥 | **含凭据** |
| `sessions.json` | 运行记录（含步骤与输出摘要） | 含任务内容 |
| `workflows.json` | 工作流模板 | 含任务设计 |
| `triggers.json` | 自动触发器与口令 | **含口令** |
| `projects.json` / `project-shares.json` | 项目与跨项目共享授权 | 含路径 |
| `artifacts/` | 产物索引与文件 | 含产出 |
| `audit/` | 审计日志（按月） | 已脱敏，仍属内部记录 |
| `board/` | 共享黑板 | 含任务内容 |
| `mcp-clients.json` | MCP 客户端权限 | 权限边界 |
| `mcp-audit.json` / `mcp-idempotency.json` | MCP 调用审计与幂等键 | 内部记录 |
| `patches/` | 补丁暂存 | 含代码 |

备份默认落在 `~/icolink-backups/`（数据目录旁边，不在里面）。

## 备份与恢复

```bash
icolink backup                          # 备份到 ~/icolink-backups/icolink-<时间>
icolink backup --out D:\backups\icolink-1   # 指定落点（目录必须为空）
icolink restore <备份目录> --yes         # 恢复（必须先退出应用）
```

备份是一个带 `manifest.json` 的目录，逐个文件记录 SHA-256；恢复前会先校验
清单与每个文件的哈希，任何缺失或篡改都会拒绝覆盖。恢复前还会自动把当前数据
备份到 `~/icolink-backups/pre-restore-<时间>`，恢复失败时人还能退回去。

备份与恢复都要求应用、MCP 服务与后台触发器已经退出：工具会检查数据目录旁的
活动进程名册，有活进程时直接拒绝。备份在运行中做会得到「旧索引 + 新分文件」
的不一致快照；恢复在运行中做会被内存里的旧状态重新写回。

恢复是**整体替换**：先把备份完整展开到同盘暂存目录并逐个校验，成功后才换名
替换数据目录。备份里没有的文件不会保留（从旧备份恢复会回到当时的完整状态），
目标目录里的符号链接也不会被跟随写出。

注意事项：

- **备份包含配置与凭据**，按密钥文件保管：不要放进公开仓库，建议放在加密盘。
- 恢复前退出 icolink（包括桌面应用与后台触发器），否则运行中的进程会继续写。
- 备份不压缩；要带走就自己打包整个目录。
- 建议每周一次，并在升级、改触发器、批量导入工作流之前各做一次。
- 恢复后跑一次 `icolink doctor`，确认配置、运行记录与 Harness 都正常。

## 真实 Harness 兼容性测试

单测与 CI 不能证明第三方 CLI 升级后仍然兼容。`npm run compat` 用本机已装的
CLI 跑一条只读小任务，验证完整链路：

```bash
npm run compat                         # 只列计划，不调用
npm run compat -- --yes                # 真实调用（可能消耗额度）
npm run compat -- --only claude --timeout 120
```

每次运行使用临时 `ICOLINK_HOME`（复制 `config.json`，不写用户运行记录），
结束后删除。报告只有状态、失败分类、耗时与输出量，不含 prompt 正文。
这会真实消耗各家 CLI 的额度；先看 `--plan` 会跑哪些再决定。

## 升级与降级

升级（源码安装）：

```bash
git pull --ff-only
npm ci
npm run build
npm run doctor                  # 构建指纹：安装目录是不是当前源码
node bin/icolink.js doctor      # 运行时体检
```

升级前先 `icolink backup`。数据格式以 `package.json` 版本为准；跨 beta 版本
升级不保证向后兼容，出问题用备份恢复。

降级：`git checkout <旧 tag>` 后重跑 `npm ci && npm run build`；旧版本可能读不懂
新版本写的数据，降级前同样先备份，必要时恢复旧备份。不要用旧版本直接写新数据
目录——`v1.2.0-beta` 出过一次 40 条记录被写成空壳的事故。

覆盖安装演练（2026-12-14）：

- beta.4 安装包 → 覆盖装 beta.5 → 再覆盖装 beta.4，每一步 `build-info.json`
  版本都正确，`icolink.exe --version` 正常；
- 全程 `~/.icolink/sessions.json` 哈希不变（40 条运行），卸载后目录与卸载项
  清除、数据保留；
- beta.4 安装包用当前 NSIS 模板封装 `v2.0.0-beta.4` 成品（该版本 Release 没有
  资产），演练的是覆盖安装与数据保留，不是 beta.4 官方安装器；
- 覆盖安装不会删除旧版本多出的文件，降级后安装目录可能有残留；不影响启动，
  但跨 beta 降级仍建议先备份。

## 卸载

Windows：

1. 删除 `%LOCALAPPDATA%\Programs\icolink`；
2. 删除桌面/开始菜单里的快捷方式；
3. 数据默认保留在 `~/.icolink`，备份在 `~/icolink-backups`；确认不再需要后再删，
   删之前先备份。

源码安装：删除仓库目录即可；数据目录同样独立保留。

## 自动触发器的限制

触发器的定时与文件监听依赖桌面应用启动的本地服务。**关闭应用后不会继续调度**，
它不是常驻后台服务。需要长时间运行的任务，要么保持应用打开，要么用系统计划
任务在需要时启动一次 `icolink triggers fire <id>`。

## 故障排查

先跑 `icolink doctor`，多数问题会直接指出是哪一类：

| 现象 | 先看 | 常见原因 |
| --- | --- | --- |
| 界面打不开 / 白屏 | `npm run doctor` | 安装目录不是当前源码，重跑 `npm run build` |
| 左栏没有 Harness | `node bin/icolink.js list` | PATH 里没有命令、只装了占位 shim、未登录 |
| 任务一跑就失败 | 运行详情里的错误分类 | 凭据过期、模型不可用、工作区权限 |
| 数据读不出来 | `icolink doctor` | `config.json` / `sessions.json` 损坏；从备份恢复 |
| 触发器不执行 | 应用是否在运行 | 关窗后服务停止；这是当前设计限制 |
| 更新失败 | 更新对话框的错误 | 签名缺失/不匹配、哈希不一致、网络、下载体积、回滚失败 |

日志：从终端用 `npm start` 启动可以看到主进程与服务端输出；打包版没有单独的
日志文件，这是发布前还需要补的一项。

## 发布前还缺什么

- [x] 可携带 ZIP 与安装/卸载演练（`npm run package:portable`）
- [x] Windows 安装包与卸载器（NSIS，按用户安装，安装时可选目录）
- [x] 安装 → 升级 → 降级 → 卸载演练（beta.4 ↔ beta.5 覆盖安装）
- [x] 真实 Harness 兼容性工具（`npm run compat`；实跑结果按机器而异）
- [x] 更新包签名与摘要校验（Ed25519 清单签名 + update ZIP 哈希 + 包内
      `bin/icolink.js` 完整性检查）
- [ ] 更新链路真实安装演练（打包 → 验签 → 解包 → 覆盖安装 → 启动自检，
      目前由 `test/update-zip.test.js` 覆盖打包与解包，尚未做跨版本真实升级）
- [ ] 受公共信任的代码签名证书（当前为自签名测试证书）
- [ ] 数据恢复演练（备份已生成，尚未从损坏目录实际恢复）
- [ ] 首次启动引导（Harness 自动发现与配置）
