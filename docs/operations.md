# 运维手册：安装、体检、备份与恢复

面向「准备把它用起来」的人。当前版本是 `2.5.0`（正式版；Windows 打包链路与
macOS `iColink.app` 均由仓库内脚本生成）。公开分发仍缺受公共信任的代码签名证书与
更广泛的真实 Harness 兼容性验证（见文末清单）；macOS 的构建、安装与验证边界见
[`macos.md`](macos.md)。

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

### macOS（iColink.app / DMG）

macOS 走独立的打包链路，不改 Windows 产物：

```bash
npm run package:mac        # 生成 dist/mac/iColink.app、mac zip 与 dmg（仅 macOS）
npm run verify:mac         # 核对 .app 结构并做 --smoke-exit 启动冒烟（仅 macOS）
bash scripts/install-mac.sh dist/mac/iColink.app   # 用 ditto 装进 /Applications
node scripts/verify-release.mjs --dir dist --mac arm64 --skip-signature  # 核对 mac zip/dmg 摘要
```

装好后可在「应用程序 / 启动台 / Spotlight」搜索 **iColink**。构建脚本做 ad-hoc
签名（可选 `ICOLINK_MAC_SIGN_IDENTITY` 追加 Developer ID 参数钩子，未在真实证书上
验证），公开分发仍需 Developer ID 签名 + 公证。macOS 打包版的应用内更新 fail-closed
（会破坏 `.app` 代码签名封条），需从 Release 下载新的 mac zip/dmg 核对摘要后手动
替换 `iColink.app`；首次打开被 Gatekeeper 拦截时右击「打开」或核对摘要后用
`bash scripts/install-mac.sh ... --clear-quarantine`。完整说明（应用包字段、安装、
`$TMPDIR`/`/dev/null` 沙箱白名单、`.command` 登录终端、macOS 上的 Harness / Codex
发现、CI runner 矩阵与验证边界）见 `docs/macos.md`。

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
- 安装说明随版本生成：安装说明.txt 的版本号来自 package.json（package-app 重建已装目录时也会同步旧版脚本生成的说明，不覆盖用户自建说明）；当前本机已装目录重建后应与 build-info.json 版本一致。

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
D 盘等任意有写权限的目录；按用户安装，不需要管理员。交互与静默安装都会创建桌面/
开始菜单启动快捷方式与系统卸载项（图标取随包 `icolink.ico`；不再单放「卸载 icolink」
快捷方式）；交互完成页可直接启动。

静默安装（可用于自定义目录，或批量部署）：

```bat
icolink-2.5.0-setup-x64.exe /S /D=D:\Apps\icolink
```

`/D=` 必须是最后一个参数，路径不要加引号；静默安装同样会写桌面与开始菜单快捷方式
（安装器演练用 `--define SHORTCUT_ROOT=<临时目录>` 把它们引到临时目录）。卸载用
安装目录里的 `uninstall.exe`（`/S` 静默卸载，保留用户数据）；交互卸载会
询问是否同时删除 `~/.icolink` 与 `~/icolink-backups`。

**覆盖安装（升级）**：直接运行新版本的安装包即可，不需要先卸载。

- 安装界面默认指向注册表里的旧安装位置（`HKCU\Software\icolink\InstallDir`）；
- 安装前检测 `icolink.exe` 是否在运行：交互式提示先关闭再点「重试」；
  静默式（`/S`）先 `taskkill`（软关），关不掉再 `/F`，之后再用 `tasklist` 复核，
  **仍关不掉就中止**（退出码非 0）——不会留下「旧 exe + 新资源」的混合安装；
- 目标目录同时有 `icolink.exe` 与**应用目录**（`resources\app\package.json`，
  老打包方式是 `resources\app.asar`）时——确认是旧版 icolink——**整目录重建**，
  新版本删掉的文件不会残留，这一点和自动更新安装的做法一致。
  只看 `uninstall.exe` 不算数：那是 Windows 上最常见的文件名之一，据此删目录会
  让选错文件夹的用户丢数据；
- 目标目录不是空的、又不属于 icolink 时，只提示后追加内容，不会删除已有文件；
- 用户数据（`~/.icolink`、`~/icolink-backups`）不随安装目录变化，升级不会碰。
- 卸载时同样先 `/F` 结束实例；万一仍有文件删不掉（被占用），**保留卸载项**并提示
  用户关掉应用后再卸一次，避免出现「卸载项没了、目录还在」的孤儿安装。

2026-12-15 的演练（`2.0.0-beta.9` 安装包）：v1 → v2 覆盖后，旧版本多出的
`old-version.dll` 与已移除的 `locales/zh-CN.pak` 都不再存在，新文件到位；
「应用正在运行」时静默安装会先关掉实例再写；装进带 `uninstall.exe` 的非 icolink
目录时，用户文件与其它程序的文件都保留。同一条流水线进了
`test/installer-upgrade.test.js`（Windows + 本机有 NSIS 才跑，注册表用一次性键）。

安装包已用自签名测试证书签名，但证书不受公共信任，SmartScreen 仍可能提示。
演练记录：静默安装到临时目录（自定义目录生效），`icolink.cmd doctor` 通过；
卸载后目录与卸载项移除，用户数据 40 条运行不受影响。

### 代码签名

构建时传证书指纹，安装包与暂存目录里**本次构建**的内嵌 `icolink.exe` 都会尝试签名：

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
  并加时间戳（`--timestamp https://<TSA>`）。本仓库当前**没有**正式代码签名证书，
  Windows 产物不能声称已完成正式签名。
- **实际签名行为与本机已装目录（2026-12-24 复核）**：自签名构建的 `setup-x64.exe`
  签名者为 `CN=icolink beta (self-signed)`；但已装 `D:\Apps\icolink\icolink.exe`
  与 `uninstall.exe` 实测为 **NotSigned**（与便携包里的 Electron 原生未签名二进制
  相同），说明「当前装在机器上的那份」可能来自便携包或未签名/覆盖更新，不能因为
  安装包传过 `--thumbprint` 就假定安装目录里的 exe 一定带签名。发布或分发前请用
  `Get-AuthenticodeSignature` 分别核对 **setup 与安装后的 icolink.exe / uninstall.exe**；
  正式分发仍需受公共信任的证书，并且需要在安装到干净机器后复核嵌入 exe 的实际签名。
- macOS 侧当前只有 ad-hoc 签名，**未做 Developer ID 签名与 Apple 公证**；公开分发
  仍需要 Developer ID 证书 + 公证，见 [`macos.md`](macos.md)。不要在发布说明里
  把 ad-hoc 或自签名写成「已公证 / 已正式签名」。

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
**macOS 打包版例外（fail-closed）**：`appDir` 位于 `*.app/Contents/Resources/app`
时直接返回 `409 update_mac_manual`——在运行中的 `.app` 内替换代码会破坏代码签名
封条，也不兼容后续 Developer ID / 公证（hardened runtime）。请从 Release 下载
`icolink-<版本>-mac-<arch>.zip/.dmg`，核对 `SHA256SUMS.txt` 后重新安装
`iColink.app`（应用内仍可检查更新并提示新版本，只是不自动应用）。源码模式更新
（仓库含 `.git`）会用补全后的 PATH 运行 `git pull` 与必要的 `npm install`。

**版本边界**：只有 beta.8 及以后的更新器会验签。beta.7 及更早版本不验签，且没有
应用内自动检查更新；这些旧版本需要先**手动下载并安装一次** beta.8 或更高版本的
安装包（推荐直接装当前正式版），之后的版本才会走验签的自动更新链路。

**应用内自动检查更新（当前行为，P1-4）**：
- 桌面应用启动约 15 秒后检查一次，之后每 24 小时静默检查一次 GitHub Releases；
  结果只更新状态与提示（设置页关于区与侧栏更新徽标），**不会自动下载或安装**。
- 设置页可关闭「自动检查更新」（`settings.autoCheckUpdates: false`），关闭后不再
  定时请求网络；失败静默处理，不弹错误、不影响使用。
- 下载/应用仍需用户在「关于与更新」里明确点击「检查更新」→「更新到 x.y.z」；
  校验流程与手动更新完全相同（Ed25519 清单签名 → update ZIP SHA-256 → 包内版本 →
  事务替换与失败回滚）。
- 开发模式或测试入口默认不启用真实联网检查；`npm start` 下走同一配置开关。

**本地发布校验（不创建 Release）**：
```bash
npm run verify:release -- --dir dist                 # 校验 SHA256SUMS 与 .sig
node scripts/verify-release.mjs --dir dist --skip-signature  # 未签名试用构建仅校验哈希
node scripts/verify-release.mjs --dir dist --mac arm64 --skip-signature  # 校验 mac zip/dmg 摘要
```
`.github/workflows/release-verify.yml` 是可手动触发的可复现 Windows 构建与校验
工作流（`workflow_dispatch`）：构建 update.zip / 便携包 / 安装包并按可用 secrets
条件签名（`ICOLINK_SIGN_THUMBPRINT`、`ICOLINK_UPDATE_SIGN_KEY`），最后跑
`verify-release.mjs` 并上传构建产物 artifact；它只有 `contents: read`，**不会**
创建 tag、不会发布 Release、也不会修改仓库设置。没有证书/私钥时会明确警告产物
未签名，正式发布前必须在发布者本机或受保护的 runner 上完成签名与校验。

## 第一次使用

1. 启动应用，左栏会探测本机 CLI；没装 Harness 时先装一个。
2. 在设置里配置模型、凭据与执行参数；不确定的保持默认。
3. 跑 `icolink doctor`（源码目录用 `node bin/icolink.js doctor`）：
   数据目录、配置、运行记录、Harness、审计、备份、磁盘、OCR 引擎与触发器会逐项给出
   结论；有 `✗` 先修，`!` 是提醒。OCR（tesseract）只做探测与安装指引，不自动下载安装。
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
| `drafts.json` | 草稿（≤4 MB / ≤100 份 / 单份 ≤128 KB） | 含任务设计 |
| `drafts/history/` | 草稿历史快照（每份最多 10 份） | 含任务设计 |
| `threads.json` | 会话/轮次索引（≤1 MB / ≤200 条） | 含任务摘要 |
| `workflows.json` | 工作流模板 | 含任务设计 |
| `triggers.json` | 自动触发器与口令 | **含口令** |
| `projects.json` / `project-shares.json` | 项目与跨项目共享授权 | 含路径 |
| `artifacts/` | 产物索引与文件 | 含产出 |
| `audit/` | 审计日志（按月） | 已脱敏，仍属内部记录 |
| `board/` | 共享黑板 | 含任务内容 |
| `mcp-clients.json` | MCP 客户端权限 | 权限边界 |
| `mcp-audit.json` / `mcp-idempotency.json` | MCP 调用审计与幂等键 | 内部记录 |
| `patches/` | 补丁暂存 | 含代码 |
| `logs/` | 打包版滚动应用日志 `app.log(.1/.2)` | 已脱敏，仍属内部记录 |
| `output-spills/` | 单步输出超过展示上限后的溢出文本（脱敏、有界） | 含任务内容 |
| `runs/events/` | 事件窗口按需落盘（`events.persist='on'` 或单 run 开启后才创建；只含状态事件，有界） | 内部记录 |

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

备份源也会做结构检查：清单文件、清单里的每个路径以及它的每一级父目录都用
`lstat` 看过，**任何符号链接或非普通文件一律拒绝**。备份目录是用户给的，
里面完全可以把 `config.json` 做成指向 `~/.ssh/id_rsa` 的链接；顺着链接读，
验证器就成了读目录外文件的工具——内容一致时连哈希都发现不了。

### 租约：谁能和谁同时写

数据目录旁边有一个 `<数据目录>.active/` 目录，里面是租约文件（`<token>.lease.json`）
和一把毫秒级的短锁（`lock.lock`）。它解决的不是「只允许一个 icolink」，而是
「备份/恢复期间不允许任何写进程」：

| 角色 | 谁持有 | 作用 |
| --- | --- | --- |
| 写入租约 | 桌面服务、MCP 服务、CLI 的 run / resume / recover / branch / budget / triggers / workflows / mcp-clients / audit prune | 「我从现在起会写这个目录」 |
| 维护租约 | `icolink backup`、`icolink restore` | 「我要复制/替换整个目录，谁都别写」 |

两类租约互斥，且是**先立标记再查对方**：任何一方要么看到对方的标记而拒绝，
要么在短锁里排在对方前面，不存在两边都通过的交错。租约靠随机 token 识别，
不靠 PID；进程被杀留下的残片按 PID 存活判断清理，活着的持有者一份都不动。

因此备份与恢复都要求应用、MCP 服务与后台触发器已经退出。遇到
「检测到 icolink 仍在运行：…（PID n）」时，按提示关掉对应进程再重试。
如果确认没有任何 icolink 在跑、仍报「租约锁被占用」，删掉 `.active/lock.lock`
（或整个 `.active` 目录）即可——里面的文件都会自动重建。

**已知边界：PID 复用**。存活判断只有一道「这个进程号还在不在」的探针，而系统会
回收 PID——重启之后同一个号很可能已经发给了别的进程。这时一份崩溃残留会被读成
「还活着」，备份/恢复会一直拒绝启动。这是**有意的 fail-closed**：放宽判据的代价
是两个写者与一次备份同时跑，比多等一次严重得多。所以拒绝时会直接给出恢复路径
（角色、PID、登记目录与要删的文件名）。确认那些进程确实不存在之后，删掉
`<数据目录>.active/<token>.lease.json` 里对应的那一份再重试即可；`.active`
目录本身会自动重建。

恢复是**整体替换**：先把备份完整展开到同盘暂存目录并逐个校验，成功后才换名
替换数据目录。备份里没有的文件不会保留（从旧备份恢复会回到当时的完整状态），
目标目录里的符号链接也不会被跟随写出。

注意事项：

- **备份包含配置与凭据**，按密钥文件保管：不要放进公开仓库，建议放在加密盘。
- 恢复前退出 icolink（包括桌面应用与后台触发器），否则运行中的进程会继续写。
- 备份不压缩；要带走就自己打包整个目录。
- 建议每周一次，并在升级、改触发器、批量导入工作流之前各做一次。
- 恢复后跑一次 `icolink doctor`，确认配置、运行记录与 Harness 都正常。

## 事务恢复（换目录做到一半）

恢复数据、安装更新、构建安装包都要「旧目录改名让位 → 新目录改名就位 →
成功后才删旧目录」。进程如果在两次改名之间被杀，正式目录会暂时不存在。
三类操作共用一份事务日志：`<目标>.txn.json`，就在目标目录旁边。

日志状态依次是 `PREPARED` → `OLD_MOVED` → `NEW_INSTALLED` → `VERIFIED` →
`COMMITTED`；回滚成功会写 `ROLLED_BACK`。恢复时**以磁盘为准**，状态只作提示：
目标目录 / 暂存目录 / 旧目录谁还在，决定是继续换名、把旧目录放回，还是停下来。

### 恢复会返回什么

| 结果 | 含义 | 日志 |
| --- | --- | --- |
| `none` | 没有待恢复事务 | — |
| `committed` | 新目录已确认有效，事务提交 | 已删除 |
| `rolled_back` | 旧目录已放回正式位置 | 已删除 |
| `recovered` | 事务已推进到可用状态，但有残留删不掉，待清理 | **保留**（`VERIFIED` 或 `ROLLED_BACK` + `pendingCleanup`） |
| `blocked` | 有现场，但无法安全继续或回滚 | **保留** |
| `invalid` | 日志损坏、与目标不匹配、或校验信息不可用 | **保留** |

`blocked` / `invalid` 时**不允许开新事务**：恢复、更新、安装器都会直接报错并列出
目标目录、日志路径与旧目录位置，等人工处理。这是故意的——写一份新日志覆盖旧日志，
等于把唯一能说明现场的证据丢掉。**不要删这两个状态下的日志。**

### 校验不是「目录存在」

- 恢复事务的日志里存着备份清单的完整描述符：每个文件的相对路径、大小、SHA-256；
- 更新 / 安装事务存的是应用指纹（`package.json`、`src`、`public`、`desktop`、`bin`
  的内容哈希）。

恢复旧事务时用的是**它自己**写进日志的规则，不是当前操作的规则。换名后还会按
描述符复算一遍，所以「目录在、内容被换过」不会被当成成功。

恢复事务还要求**目录里没有清单之外的东西**：多出来的文件、空目录、符号链接都算不符。
备份时的清单本来就不记录空目录，所以这条不会误伤正常恢复；它挡的是「往暂存目录里
塞一个清单外的文件，等着它一起装进正式目录」。

### 断电与持久性

事务日志走「临时文件 → fsync → 改名 → **同步父目录**」，两次目录改名与删旧目录之后
也都会同步父目录。但两个平台的保证**不是一回事**：

| 平台 / 文件系统 | 保证 | 日志里的档位 |
| --- | --- | --- |
| Linux / macOS | 日志与关键改名都落盘之后才做下一步 | `fsync-dir` |
| Windows | 只到文件级（Node 打不开目录句柄，NTFS 自己决定） | `fsync-only` |
| 不支持目录同步的文件系统 | 只到文件级，显式降级 | `fsync-only` |

同步**真的失败**（磁盘错误一类）时事务会停下：旧目录与日志都不删，下一次恢复按日志
收尾。看到 `DurabilityError` 不要手工删日志——先看 `icolink doctor` 的 `transaction`
一条，再按下面的手工步骤处理。

删日志永远晚于「现场真的处理完」：旧目录删不掉、坏副本隔离不掉、终态日志上还挂着
待清理项，都会保留日志并报 `recovered`，下一次恢复或更新时重试，清干净了才删。

### 什么时候会自动收尾

- `icolink restore` 开始前，会先按日志把上一次恢复收尾；
- 应用更新开始安装前，会先收尾上一次更新；
- `npm run build` / 安装器下一次构建时，会先收尾上一次安装；
- `icolink doctor` 会报一条 `transaction`：日志损坏是 fail；目标目录不在是 fail；
  其余是 warn，明细里会写待清理的旧目录。

### 手工处理

```bash
icolink doctor                                  # 看 transaction 这一条的状态与路径
cat ~/.icolink.txn.json                         # 目标 / 暂存 / 旧目录分别是哪个
```

| 现场 | 处理 |
| --- | --- |
| 日志在、正式目录在、旧目录也在 | 新目录已就位，只是没删旧目录：确认新数据可用后删掉旧目录；下次恢复会自己清掉日志 |
| 正式目录不在、旧目录在 | 把旧目录改名回正式目录，删日志；再重跑一次恢复/更新 |
| 正式目录在、后缀 `.failed-*` 的目录也在 | 那是校验失败的坏副本，排查后删掉即可 |
| 正式目录不在、旧目录也不在 | 从备份恢复；`PREPARED` 的日志可以删掉，其它状态先看 doctor 的明细 |
| 日志损坏（`invalid`） | 不要删日志。先确认正式目录内容是否完整；确认后手工删日志，再重跑恢复 |

`.old-*` / `.restore-*` / `.new-*` / `.failed-*` 都是同父目录下的旁路目录，不会混进
数据。**不要手工删 `.old-*` 里唯一还能启动的那份**：先确认新目录能用了再删。

### 断电能做到什么、做不到什么

两种故障要分开说，它们的保证不一样：

- **进程被杀 / 崩溃 / 异常退出**（三个平台）：事务日志已经落盘，下一次恢复能按它
  判断「继续换名」还是「把旧目录放回」。这一条是实测过的，故障注入矩阵与每个状态
  的磁盘现场见
  [`docs/architecture/transaction-recovery-2026-12-14.md`](architecture/transaction-recovery-2026-12-14.md)。
- **突然断电**（丢掉磁盘缓存）：POSIX 上日志与关键改名之后都同步了父目录，顺序是
  「先落盘、再做下一步」；Windows 只能做到文件级（`fsync-only`，目录项由 NTFS
  决定），不支持目录同步的文件系统显式降级。两档都写进事务日志的 `durability`。

**没有做真实断电验证**：上面的结论来自 `fsync` 语义与调用顺序测试，不是「拔掉电源
再开机」的实测。要把它升级成保证，需要在文件系统故障注入环境或虚拟机里跑一遍。
2026-12-26 的 C6 合成恢复演练在临时目录里验证了备份→破坏→恢复与 `OLD_MOVED` /
`NEW_INSTALLED` 日志自动收尾（见下文「恢复与压力演练记录」），但它不是断电实测。
平台能力表与失败策略见
[`docs/architecture/batch3-durability-2026-12-15.md`](architecture/batch3-durability-2026-12-15.md)。

Windows 上的应用更新目前仍在运行中的进程里换目录（Electron 会占住文件，
换不动就失败并回滚）。改成独立更新进程需要单独的可执行入口与重启编排，
这一轮没有做，见 `docs/architecture/refactor-plan.md`「有意没做」。

## 真实 Harness 兼容性测试

单测与 CI 不能证明第三方 CLI 升级后仍然兼容。`npm run compat` 用本机已装的
CLI 跑一条只读小任务，验证完整链路。默认只列计划；只有显式 `--yes` 才执行真实调用：

```bash
npm run compat                         # 只列计划，不调用
npm run compat -- --json               # 只输出计划 JSON（dryRun）
npm run compat -- --yes                # 真实调用（可能消耗额度）
npm run compat -- --yes --json         # 机器可读报告（含 summary/byFailure，进度日志走 stderr）
npm run compat -- --only claude --timeout 120
icolink compat matrix --json           # 只读兼容矩阵：版本/能力证据计数/解析降级/诊断指引
```

`--plan` 与 `--yes` 同时出现会被拒绝（`conflicting_flags`），避免误触发真实额度；
`--yes=1` 这类值形态不算显式确认。仅看 `--json` 报告就有稳定失败分类
（`timeout` / `no_run` / `auth` / 等）与 `summary` 汇总，不依赖错误文案。
兼容矩阵的字段、Adapter 契约与扩展矩阵步骤详见
[`docs/harness-adapter-compat-matrix.md`](harness-adapter-compat-matrix.md)。

每次运行使用临时 `ICOLINK_HOME`（复制 `config.json` 的自定义命令/覆盖项/凭据，
但把副本里的 `settings.workspaceRoots` 收窄成本次临时工作目录，不写用户运行记录、
不改真实 `~/.icolink`），结束后删除；临时目录若出错也在 `finally` 清理（`--keep`
会保留并提示其中含凭据副本）。报告只有状态、失败分类、耗时、输出量与有界 stderr
（不含 prompt 正文与凭据）。这会真实消耗各家 CLI 的额度；先看 `--plan` 会跑哪些再决定。

**已验证版本范围（2026-12-25 本机实跑，`compat --yes --json`，4/4 COMPLETED）**：

| Harness | 实测版本 | 状态 | 步骤耗时 / 总耗时 | 备注 |
| --- | --- | --- | --- | --- |
| Codex | `codex-cli 0.167.0-alpha.3.2` | COMPLETED | 8.4s / 14.9s | 纯净输出，无解析降级 |
| OpenCode | `opencode v2.6.4` | COMPLETED | 9.8s / 16.2s | 纯净输出，无解析降级 |
| WorkBuddy | `2.185.0` | COMPLETED | 11.1s / 16.7s | 曾出现两次瞬时空输出，重试恢复 |
| DeepSeek Harness | `0.2.2-rc.5` | COMPLETED | 9.6s / 15.0s | 纯净输出，无解析降级 |

- 这只是本机、这几个版本、一条只读短任务的抽样结果，不是对任意 CLI 升级的持续保证；CLI 升级后请重跑 `compat` 并更新上表。
- **阶段 4B 未执行任何真实 Harness/模型/额度调用**；以下项仍未在本机实跑，不得标成已验证：Claude Code、Gemini CLI、Cursor Agent、Qwen Code、Ollama、Aider、Copilot CLI 等其它预设（本机未安装）。主人批准额度后按 [`docs/harness-adapter-compat-matrix.md`](harness-adapter-compat-matrix.md) 的扩展矩阵步骤用 `--only` 逐项执行并回填本表。
- 流式长输出、工具块、失败诊断与取消路径仍主要由单测/既有真机记录覆盖，A2 只验证短任务完整链路。
- WorkBuddy 偶发「退出码 0 且零输出」（`empty_output`，可重试恢复）；产品通用空输出文案会提示“指令从 stdin 送进去的，这个 Harness 可能不读 stdin”，但对 WorkBuddy（经 stdin 输入实测正常）并不准确，属已知文案局限。
- 成本上限/不可控项与历史参考区间口径见 README「已知限制」：只有回报 usage 的 Harness 受 Token/费用上限约束，其它标「不可控」；参考区间仅基于历史记录、不构成承诺。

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

覆盖安装演练：

- 2026-12-15（`2.0.0-beta.9` 模板）：v1 → v2 覆盖后，旧版本多出的
  `old-version.dll` 与已移除的 `locales/zh-CN.pak` 都不再存在，新文件到位；
  运行中安装会先关实例；装进非 icolink 目录时用户文件保留；`DisplayVersion`
  随安装更新。
- 2026-12-14（beta.4 ↔ beta.5）：beta.4 安装包 → 覆盖装 beta.5 → 再覆盖装
  beta.4，每一步 `build-info.json` 版本都正确，`icolink.exe --version` 正常；
  全程 `~/.icolink/sessions.json` 哈希不变（40 条运行）；卸载后目录与卸载项
  清除、数据保留。beta.4 安装包用当时的 NSIS 模板封装 `v2.0.0-beta.4` 成品
  （该版本 Release 没有资产），演练的是覆盖安装与数据保留，不是 beta.4 官方
  安装器。
- **口径更正**：那次演练记录过「覆盖安装不会删除旧版本多出的文件」。从
  `2.0.0-beta.9` 起安装器会在确认目标目录是旧版 icolink 后整目录重建，这条
  结论已经不再成立；降级仍建议先备份。

应用内更新与安装器现在都走事务日志：安装目录整体重建 → 改名就位 → 按指纹
复核 → 才删旧目录。构建在两次改名之间被杀时，下一次构建/更新会先按
`resources/app.txn.json` 把旧目录认回来，不再出现「删掉唯一还能启动的版本」
（见「事务恢复」）。安装包内版本必须是合法 SemVer 且与 Release 完全一致，
`9.9` 这种写法会被整包拒绝。

## 卸载

Windows：

1. 删除 `%LOCALAPPDATA%\Programs\icolink`；
2. 删除桌面/开始菜单里的快捷方式；
3. 数据默认保留在 `~/.icolink`，备份在 `~/icolink-backups`；确认不再需要后再删，
   删之前先备份。

源码安装：删除仓库目录即可；数据目录同样独立保留。

## 自动触发器的限制

触发器的定时与文件监听依赖桌面应用启动的本地服务。**从托盘菜单「退出 icolink」
真正退出后不会继续调度**；关闭窗口只是收进托盘，服务与触发器仍会继续运行。
需要长时间运行的任务，要么保持应用运行，要么用系统计划任务在需要时启动一次
`icolink triggers fire <id>`（或 `icolink automations run <id>`）。

Phase 4 起运维还需注意：
- `inbox-state.json`（新目录）只保存有界已读/忽略/处置记录（≤500 条，忽略原型键）；收件箱本身是实时派生的，不是第二套 run 状态。
- 文件/定时/Webhook 触发去重是时间窗（内存）；`runComplete` 与 MCP `eventId` 用持久去重（避免重启重复，同时不会永久封死文件触发器）。
- MCP 触发自动化（`icolink_automations_fire`）除 `dispatch` 外还需 `workflow:run` 权限且工作流白名单必须精确包含该模板；`inbox_resolve` 按条目来源直接做项目/工作区/执行者范围校验。
- 自动化授权绑定模板版本 + 指纹（默认 pinned）：编辑模板产生新版本后旧自动化会返回 `automation_reauthorization_required`，需在 `/api/automations/:id/resume`（或 PATCH）以 `confirm:true` 重新授权。
- `permissions.sandboxMode='required'` 且本机无可用沙箱机制时触发会被 fail-closed 跳过并记录 `automation_sandbox_unavailable`，不会降级为无沙箱运行。
- GitHub 触发器在 Phase 4 保持关闭（默认门控，无出站网络请求）；需要外部事件可由本机桥接器调用本地 `/fire` 并配置 secret/eventId。
- `icolink nodes steer` 目前只写有界 `steerLog` 并审计，运行期自动把插话注入模型上下文留后续版本。

## 故障排查

先跑 `icolink doctor`，多数问题会直接指出是哪一类：

| 现象 | 先看 | 常见原因 |
| --- | --- | --- |
| 界面打不开 / 白屏 | `npm run doctor` | 安装目录不是当前源码，重跑 `npm run build` |
| 左栏没有 Harness | `node bin/icolink.js list` | PATH 里没有命令、只装了占位 shim、未登录 |
| 任务一跑就失败 | 运行详情里的错误分类 | 凭据过期、模型不可用、工作区权限 |
| 数据读不出来 | `icolink doctor` | `config.json` / `sessions.json` 损坏；从备份恢复 |
| 触发器不执行 | 应用是否在运行 | 关闭窗口只收进托盘；从托盘菜单「退出 icolink」退出后服务与触发器才会停止 |
| 更新失败 | 更新对话框的错误 | 签名缺失/不匹配、哈希不一致、网络、下载体积、回滚失败 |
| 「检测到 icolink 仍在运行」 | 提示里的角色与 PID | 桌面应用/MCP/CLI 没退；关掉再重试（见「租约」） |
| 「租约锁被占用」 | `<数据目录>.active/lock.lock` | 有进程卡住或残片；确认没人跑后删掉该文件 |
| 「上次目录替换没有收尾」 | `icolink doctor` 的 transaction | 恢复/更新/构建崩在换名之间；见「事务恢复」 |
| 「重跑未完成步骤」返回 `step_rerun_in_progress` | `<数据目录>/.run-claims/<runId>.json`（及临时 `runId.lock` / `runId.take-<指纹>`） | 另一个 icolink 进程正在重跑该运行；若确认进程已不存在（崩溃残留死 PID），下次获取/启动会自动回收，也可确认后手动删对应死占位（不要删活进程的占位；`.take-*` 是陈旧锁回收的短时标记，过期死标记启动清理会回收） |
| 跨进程取消返回 `cancel_channel_unavailable` | `<数据目录>/cancel/` 的 DACL/链接 | Windows 上取消目录 ACL 收紧或回读失败、或 baseDir/cancel 是链接/Junction；修复权限或链接后重试（通道 fail-closed，不会走弱权限目录） |

日志与诊断（P2-4）：

- 打包版把服务端关键事件写到 `<数据目录>/logs/app.log`（单文件 1 MB、最多 3 个滚动
  文件 `app.log` / `.1` / `.2`；默认复用脱敏规则，不写密钥、令牌或完整敏感正文）。
  开发模式 `npm start` 默认不重复写日志文件（可用 `ICOLINK_APP_LOG=1` 显式开启）。
- 设置页可一键**导出诊断包**（`GET /api/diagnostics?download=1`，默认仅本地生成
  并下载 JSON，不自动上传）与**清空日志**（`POST /api/logs/clear`）。诊断包包含
  日志尾部、配置摘要（仅键名/非敏感值，不含 secrets 值与路径原文）、版本/环境
  信息、最近失败运行的步骤摘要与对应审计摘要，全部有界脱敏；阶段 4A 起另含
  `summary` 计数摘要（最近最多 200 条运行的 finding 各状态计数、合并冲突总数/
  未解决/需人工、探索派活比例与配置率、trial/正式运行数、费用未知覆盖与耗时
  占比），只含计数/比例，不含正文、描述、绝对路径或密钥，CLI `icolink diagnostics`
  复用同一服务层。
- 单步展示输出上限：默认 2 MB（设置项 `stepOutputLimitChars` 可在 100k–2 MB 配置）。
  超过展示上限时先截断展示并把溢出写到 `<数据目录>/output-spills/<runId>-<stepId>.txt`
  （硬上限 4M 字/16 MB，仍受原始 8 MB 字节预算约束），当前步骤尽量正常完成并
  在步骤上标记 `outputLimitChars / outputSpilledChars / outputSpillSaved /
  outputSpillTruncated`；只有超过硬上限才终止进程树。历史输出接口
  `GET /api/runs/:id/steps/:stepId/output` 默认返回完整正文（含落盘溢出、脱敏），
  也支持 `?limit=&offset=&q=` 分页与关键词搜索。建议长文档/长日志让 Agent 写入
  工作区文件并只回报路径与摘要。

## 恢复与压力演练记录（C6，2026-12-26，仅临时环境）

> 本节所有结果都来自**临时 `ICOLINK_HOME` + 临时工作区 + 本地假 Harness**下的合成数据，**没有读取或修改真实 `~/.icolink`、`~/icolink-backups` 或 `D:/Apps/icolink` 用户数据**，也没有调用任何真实模型（不消耗额度）。详细记录与 RED/GREEN 证据见 [`docs/notes/2026-12-26-phase-c-batch9-drills.md`](notes/2026-12-26-phase-c-batch9-drills.md)。

可重复脚本（默认由 node 脚本在校验临时路径后自行清理临时目录；`--keep` 保留现场）：

```bash
node scripts/drill-backup-restore.mjs   # 合成备份→破坏→恢复→只读验证→事务中断/损坏日志
node scripts/drill-stress.mjs           # 假 Harness 并行/长输出/跨进程取消/事件落盘/清理检查
node scripts/drill-boundaries.mjs       # Windows 沙箱/资源上限拒绝边界最小非破坏核对
```

本次实测（Windows `win32` + Node `v26.15.1`，2026-12-26）：

| 脚本 | 结果 | 关键数据 |
| --- | --- | --- |
| `drill-backup-restore.mjs` | `ok:true`（30.5s） | 23 个合成文件（2 条真实 CLI+假 Harness 运行、工作流 2 版本、触发器、项目、知识、审计、产物索引、输出溢出、日志、检查点、累计账本、含假密钥配置）；备份 3,668 ms / 42,140 B，manifest SHA-256 `936aceda4f795fdfd461d875ca08e9c44b8a491941c91ab9d23a034581f0e225`，`verifyBackup` 通过，Windows ACL 抽查 4 项无宽主体；破坏（删运行文件/截断 workflows/塞多余文件空目录与目录链接）后恢复 2,578 ms，`restored=23`、安全备份校验通过、恢复后逐文件大小/SHA-256 与集合完全一致且无残留；`list --json`、`doctor --json`（18 项 0 失败）和 `createCore` 读回/历史搜索通过；`OLD_MOVED`/`NEW_INSTALLED` 自动 `committed`，损坏 `txn.json` 拒绝恢复且数据不动 |
| `drill-stress.mjs` | `ok:true`（19.5s） | 12 运行并行（含长输出）5.4s 全 `COMPLETED`，溢出 220,170 B、展示按 100k 上限截断；跨进程取消挂起步骤 993 ms 进入 `CANCELLED`，父/孙 2 个 PID 全部退出；再 12 个突发运行 7.8s 全完成；25 个事件文件单文件 ≤9 行/1,673 B；25 个假 Harness PID 结束后 0 孤儿；活跃集合/控制器/信号/预算/占位均为 0、无未处理 rejection/未捕获异常；RSS 77→峰值 105 MB（+29 MB）、heap 峰值 36 MB、事件循环延迟峰值 1,485.8 ms；重载 Store 可读 25 条运行，临时 `doctor` 18 项 0 失败 |
| `drill-boundaries.mjs` | `ok:true`（9.4s） | Windows 上 `probeSandbox().best=''`；`required` 沙箱返回 409 `sandbox_unavailable`、非 0 资源上限返回 409 `resource_limits_unavailable`，均未执行假 Harness；`prefer` 如实退回未隔离（`mode:'off'`）；推荐安全基线保持资源上限 0 / 沙箱 `prefer`；`off` 运行记录 `sandboxEnforced:false` 与步骤 `sandbox.mode='off'` |

**仍待真机/批准（未验证，不写成通过）**：真实用户数据副本的备份/恢复演练（需批准复制到临时副本）；真实断电/VM/磁盘缓存丢失；Linux `bwrap`/`systemd-run` 与 macOS `sandbox-exec`/Developer ID 真机；多小时长时 soak 与真实 CLI 并发；跨版本真实升级演练；正式代码签名与公证。Windows Job Object/AppContainer 需要 Win32 API 或改用户环境/管理员权限，本项目不引入原生依赖，未做。

## 阶段 4A 备份恢复演练（2027-01-02，仅临时环境）

> 本次执行仍只使用**临时 `ICOLINK_HOME` + 临时工作区 + 本地假 Harness**下的合成数据，**没有读取或修改真实 `~/.icolink`、`~/icolink-backups` 或 `D:/Apps/icolink` 用户数据**，也没有调用任何真实模型（不消耗额度）。原始摘要见 [`docs/evidence/phase4a-backup-restore-2027-01-02.json`](evidence/phase4a-backup-restore-2027-01-02.json)。

脚本 `scripts/drill-backup-restore.mjs` 为适配 Phase 1 确认门，调用 `icolink run` 时显式带上
`--confirm`（否则只生成草稿并退出码 2）；其余安全边界、临时路径断言与清理逻辑不变。实测：

```bash
node scripts/drill-backup-restore.mjs
```

- 环境：Windows `win32`、Node `v26.15.1`；`startedAt 2027-01-01T16:20:41.191Z`（本地 2027-01-02），总耗时 13,156 ms，`ok:true`。
- 合成数据：29 个文件、2 条真实 CLI + 假 Harness 运行（工作流 2 版本、触发器、项目、知识、审计、产物索引、输出溢出、日志、检查点、累计账本、含假密钥配置）。
- 备份：1,604 ms，29 文件 / 82,173 字节；`manifest.json` SHA-256 `2791f64f9e04fde2ab16aefe4b184ff73ab69cf5e86651a0a8edf0ce4d564996`；`verifyBackup` 通过；Windows ACL 抽查 4 项宽主体为空。
- 破坏与恢复：删除运行文件/截断 `workflows.json`/塞入多余文件、空目录与目录链接后恢复 1,386 ms，`restored=29`，安全备份 `pre-restore-2027-01-01T16-20-48-f553b561` 生成并通过校验，恢复后 29 个文件集合/大小/SHA-256 与备份前一致，无残留。
- 只读验证：`list --json`、`doctor --json`（18 项检查 0 失败 / 4 提醒）通过；`createCore` 读回 2 条运行、工作流 2 个版本、1 条知识、触发器、产物索引、项目累计账本；历史搜索命中 2 条。
- 事务现场：`OLD_MOVED` 与 `NEW_INSTALLED` 均自动收尾为 `committed`，损坏 `txn.json` 时 `restore` 被拒绝（`rejected`）且当前数据不动。
- 关联口径文档：[`scoring-and-calibration.md`](scoring-and-calibration.md)（评分/派活/校准/费用未知/冲突边界）、[`automation-governance.md`](automation-governance.md)（模板版本化/试运行/失败通知与治理审计）。

**仍待**：真实用户数据副本与真实断电/VM 恢复演练（需批准，当前仍未验证）；macOS/Linux 真机与正式签名/公证同前节。

## 公开发布后仍待完成

- [x] 可携带 ZIP 与安装/卸载演练（`npm run package:portable`）
- [x] Windows 安装包与卸载器（NSIS，按用户安装，安装时可选目录）
- [x] 安装 → 升级 → 降级 → 卸载演练（beta.4 ↔ beta.5；beta.9 起改为整目录重建，
      见「覆盖安装」）
- [x] 真实 Harness 兼容性工具（`npm run compat`；实跑结果按机器而异）
- [x] 本机已装 4 个 Harness 的真实兼容性实跑（2026-12-25：Codex 0.167.0-alpha.3.2 / OpenCode v2.6.4 / WorkBuddy 2.185.0 / DSH 0.2.2-rc.5，见上节）
- [ ] 更广泛的真实 Harness 兼容性实跑（在目标机器上逐一验证各 CLI 的检测、登录与运行，尤其是 Claude Code / Gemini / Cursor / Qwen / Ollama / Aider / Copilot 与长输出/工具/取消场景）
- [x] 更新包签名与摘要校验（Ed25519 清单签名 + update ZIP 哈希 + 包内
      `bin/icolink.js` 完整性检查）
- [ ] 更新链路真实安装演练（打包 → 验签 → 解包 → 覆盖安装 → 启动自检，
      目前由 `test/update-zip.test.js` 覆盖打包与解包，尚未做跨版本真实升级）
- [ ] 受公共信任的代码签名证书（当前为自签名测试证书；已装 icolink.exe 实测
      NotSigned，正式分发前仍需证书并核对安装后的 exe）
- [ ] macOS Developer ID 签名与公证（当前仅 ad-hoc 签名）
- [x] 应用内自动检查更新（启动/每日静默、可关闭、失败静默、有更新仅提示不自动安装）
- [x] 打包版滚动应用日志与本地诊断包（默认脱敏、可清空、可导出，不自动上传）
- [x] 合成数据备份/恢复演练（2026-12-26，临时 `ICOLINK_HOME`，见「恢复与压力演练记录」）
- [ ] 真实用户数据副本与真实断电/VM 恢复演练（需批准环境，当前仍未验证）
- [ ] 首次启动引导（Harness 自动发现与配置）
## 环境体检与命令行入口（批次 3）

- 运行 icolink doctor 或打开 GUI「环境体检」可以只读检查凭据来源/登录状态、版本兼容、模型可用性说明、最近失败摘要与安全/资源边界；界面每项提供下一步按钮，运行能力自检需用户显式点击且会真实调用模型。
- 安装包会在开始菜单放置「icolink 命令行」快捷方式（等价于打开终端后运行安装目录里的 icolink.cmd），卸载时随开始菜单组清理；便携版仍直接使用 icolink.cmd。
- 设置页可查看当前安全/资源边界并启用「推荐安全基线」，可一键恢复启用前设置，不会删除 ~/.icolink 现有数据。
- 决定闸门自动超时（2.4.1）：设置页可配置等待超时分钟（默认 30，0 = 不限，服务端夹紧 1 分钟–7 天）与超时动作（取消运行 / 按原判定收尾）；超时取消进入 CANCELLED，按原判定收尾保留原 verdict，两种都写 timedOut=true 且不写 userDecision；已在等待的 run 以进入闸门时的快照为准。超时后的运行仍可按终态正式运行规则手动记录历史确认，但不会自动计入接受率；进程重启孤儿收尾与手动取消语义不变。

## Git / PR 只读集成与只读 CLI（阶段 D 批次 10）

- 运行详情「导出」弹窗可查看/复制/下载 PR 摘要草稿，并勾选切换显示 Git 分支/HEAD/脏状态；对应只读接口 `GET /api/runs/:id/git`、`GET /api/runs/:id/pr-draft(.md)`。只读采集仅允许运行 cwd 位于允许工作区/所属项目根内（realpath 复核，拒绝符号链接越界），固定参数、无 shell、超时/输出上限、最小环境；不执行任何 git 写操作或联网，不自动 commit/push/创建 PR。旧运行、非 Git 目录、越界或缺少 git 以 `available:false` + `reason` 降级显示，不报错。
- 只读 CLI：`icolink runs list/show/compare`、`stats`、`knowledge search/list`、`diagnostics [--out]`、`workflows list`（支持 `--query/--domain/--risk/--tag`）/`examples`/`history`/`compare`/`preview`。均复用 HTTP 同源服务层校验与输出脱敏、`--json` 输出纯 JSON、不启动 Harness；知识检索必须显式指定范围；`workflows restore` 等写动作仍走写入租约。
- 排障：若运行所在目录不是 Git 仓库或不在允许工作区，Git 面板会显示具体降级原因（`not_git` / `not_allowed` / `no_cwd` / `missing` / `timeout` / `output_too_large` / `git_unavailable` / `project_missing`），这是预期行为而不是服务故障。
- 产品边界仍为本地单机单用户，多用户/账号/权限/评论/批准流/托管服务未实现，详见 `docs/team-collaboration-boundaries.md`。
