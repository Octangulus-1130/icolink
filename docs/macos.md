# macOS 适配说明（应用包、安装与 Harness 发现）

本文档对应 macOS 适配（自 2.0.0-beta.18 引入；2.2.x / 2.3.0 未改动 macOS 适配与 Windows 打包链路）。
Windows 的打包链路（`package-app` / `package:portable` / `package:installer`）保持原样；
界面以 README 的版本说明为准。

## 为什么之前应用库里找不到

仓库此前只有 Windows 的打包脚本：`package-app.mjs` 假定运行时是
`node_modules/electron/dist/electron.exe` 并去找 `icolink.exe`。macOS 上直接
拿 `Electron.app` 改名既不是规范的应用包（`Info.plist` 里仍是 Electron 的
`CFBundleName` / Bundle ID / 图标 / 类别，没有 `LSApplicationCategoryType`，
也没有 `.icns`），又无法通过 Spotlight / 启动台 / 「应用程序」的规范发现；
Electron 45 还按 `CFBundleName` 找 `Helper.app`，不改名 Helper 会在
Apple Silicon 上启动即退出（133 / SIGTRAP）。

## 构建 macOS 版本（只能在真实 macOS 上执行）

前提：macOS 12+，Node ≥ 20.11，`npm ci` 已安装 darwin 版 Electron
（`node_modules/electron/dist/Electron.app` 存在）。

```bash
npm run package:mac                 # dist/mac/iColink.app + zip + dmg
npm run package:mac -- --app-only   # 只生成 dist/mac/iColink.app
npm run package:mac -- --no-dmg     # .app + zip
node scripts/verify-mac-bundle.mjs dist/mac/iColink.app --root . --launch
```

产物（与应用内 `package.json` 版本号一致）：

- `dist/mac/iColink.app`：规范应用包
  - `CFBundleName` / `CFBundleDisplayName` = `iColink`
  - `CFBundleIdentifier` = `com.icolink.app`
  - `CFBundleExecutable` = `iColink`
  - `CFBundleIconFile` = `icolink.icns`（`public/icolink.icns`，含 16–1024px）
  - `LSApplicationCategoryType` = `public.app-category.developer-tools`
  - `CFBundleShortVersionString` / `CFBundleVersion` = 三段数字（如 `2.3.0`）；
    `package.json` 的完整版本（如 `2.3.0`，预发布时带 `-beta.18` 这类后缀）写入 `CFBundleGetInfoString`（`iColink <版本>`）
  - `LSMinimumSystemVersion` 保证不低于 macOS 12（Electron 原值更高则保留）
  - Helper 同步改名为 `iColink Helper*.app` / 可执行文件 / plist
  - `Contents/Resources/app/` 与 Windows 成品同布局（`package.json` / `src` /
    `public` / `desktop` / `bin` + `.fingerprint` + `build-info.json`）
- `dist/icolink-<版本>-mac-<arch>.zip`：`ditto` 打包（保留符号链接、签名与 xattr）
- `dist/icolink-<版本>-mac-<arch>.dmg`：含 `iColink.app` 与 `Applications` 软链，
  打开后把 `iColink.app` 拖进「应用程序」即可
- `dist/SHA256SUMS.txt`：zip / dmg 摘要（与 Windows 资产同一格式）

脚本使用 **ad-hoc 签名**（`codesign --force --deep --sign -`）并在签名后立刻跑
`codesign --verify --deep --strict` 复核封条，只够本机自测与小范围试用，不是
公共信任签名；`--deep` 也不适合公开分发。面向公众分发需要主人的 Apple
Developer ID 证书自内向外签名（`--options runtime --timestamp`）+ 公证（本轮未做，
也不动任何签名材料）。

## 安装到「应用程序」

1. 双击 DMG，把 `iColink.app` 拖进 `Applications`；或
2. 先核对压缩包摘要，再执行安装脚本：

   ```bash
   cd dist
   set -o pipefail
   grep -E 'mac-(arm64|x64)\.(zip|dmg)$' SHA256SUMS.txt | shasum -a 256 -c -
   bash ../scripts/install-mac.sh mac/iColink.app
   # 没有 /Applications 写权限时加 --user 装到 ~/Applications
   ```

   脚本会用 `plutil -extract CFBundleIdentifier raw` 精确核对
   `CFBundleIdentifier == com.icolink.app`，安装前跑
   `codesign --verify --deep --strict`，先 `ditto --` 到同级临时目录、校验复制结果
   成功后再替换旧版本（失败保留/回退旧版本）；源与目标相同或互相包含时直接拒绝。
   `--skip-verify` 仅用于本地未签名调试包。
   脚本在 EXIT/INT/TERM 中断时会自动恢复旧版本；若被 SIGKILL 或断电硬杀在两次改名
   之间，旧版本会保留在同目录临时文件夹 `.icolink-install.*/iColink.app.old` 中，
   可手动移回 `/Applications/iColink.app` 后再清理该临时文件夹。

装好后即可在「应用程序 / 启动台 / Spotlight」搜索 **iColink**。

ad-hoc 签名包从网络下载后会被 Gatekeeper 拦截：右击应用选「打开」，或执行
`bash scripts/install-mac.sh ... --clear-quarantine`（等价于
`xattr -dr com.apple.quarantine /Applications/iColink.app`）；使用该选项前请先按
上面的 `grep ... | shasum -a 256 -c -` 核对 mac zip/dmg 摘要。

## 打包后的 CLI

```bash
/Applications/iColink.app/Contents/MacOS/iColink --smoke-exit   # 启动冒烟（0 正常）
ELECTRON_RUN_AS_NODE=1 /Applications/iColink.app/Contents/MacOS/iColink \
  /Applications/iColink.app/Contents/Resources/app/bin/icolink.js doctor
```

## macOS 上的前端外壳

- 窗口按平台分流（`desktop/window-chrome.js`）：
  - macOS：`titleBarStyle: 'hiddenInset'` + `trafficLightPosition: {x: 18, y: 20}`，
    原生红黄绿交通灯；隐藏 Windows 风格的自绘最小化/最大化/关闭按钮
    （`body.is-mac .win-controls { display: none }`）；
  - Windows / Linux：仍是无边框窗口 + 自绘按钮，行为不变。
- 顶部留白：`public/styles.css` 的 `body.is-mac` 规则为左侧品牌行留 82px；
  侧栏折叠时给主工具栏让位；原生全屏（`is-fullscreen`）时收回留白。
- 原生菜单（`desktop/menu.js`）：macOS 始终挂应用 / 编辑 / 窗口菜单，
  Cmd+Q 退出、Cmd+W 关闭窗口（收进隐藏窗口，Dock 图标 / 托盘可唤起同一窗口）、
  Cmd+C/V/X/A/Z 走系统 role；Windows 生产环境仍不显示菜单栏。
- 关闭 / 最小化 / 全屏：macOS 关闭窗口只 `hide()`（不再 `setSkipTaskbar`，Dock
  图标保留，点 Dock 触发 `activate` 还原）；最小化走原生黄色按钮；绿色按钮 /
  `togglefullscreen` 进入原生全屏。`--smoke-exit` 是打包冒烟专用开关。
- 字体：`--font-ui` 已以 `-apple-system` / `SF Pro Text` / `PingFang SC` 开头；
  macOS 滚动条收窄为 9px 悬浮样式。
- 菜单栏托盘：`public/icolink-trayTemplate.png`（16×16）+
  `icolink-trayTemplate@2x.png`（32×32），主进程经
  `nativeImage.createFromPath` → `image.setTemplateImage(true)` 后交给 `new Tray(image)`。

## macOS 上的 Harness 发现（重点 Codex）

- **Dock / Finder 启动的 PATH 补全**（`src/path-env.js`）：
  - 常见目录：`~/.local/bin`、`~/bin`、`~/.npm-global/bin`、`~/.npm/bin`、
    `~/.npm-packages/bin`、`~/.volta/bin`、`~/.yarn/bin`、`~/.bun/bin`、
    `~/.cargo/bin`、`~/.deno/bin`、`~/.claude/local`、`~/.cursor/bin`、
    `~/.codex/bin`、`~/.codex/packages/standalone/current/bin`、`~/.opencode/bin`、
    `~/.n/bin`、`~/.local/share/n/bin`、`~/Library/pnpm`、
    `~/.local/share/pnpm`；
  - Node 版本管理器：nvm（尊重 `NVM_DIR`）、fnm（`~/.fnm`、`~/.local/share/fnm`、
    `~/Library/Application Support/fnm` 及 `aliases/default/bin`）、nodenv、asdf、
    mise；版本目录按数值倒序（`v22` 在 `v9` 前，避免挑到旧 node），最多展开 32 个；
  - Homebrew：`/opt/homebrew/bin`、`/opt/homebrew/sbin`、`/usr/local/bin`、
    `/usr/local/sbin`、`/opt/local/bin`、`/opt/local/sbin`，以及
    `/opt/homebrew/opt/node*/bin`、`/usr/local/opt/node*/bin`；
  - 系统目录：`/usr/bin`、`/bin`、`/usr/sbin`、`/sbin`；
  - 登录 shell PATH：`loginShellPath` 只接受 POSIX 兼容 shell（zsh / bash / sh /
    dash / ksh / mksh），跳过 fish / csh 等；生产环境用 `trustedShell` 校验
    realpath 只落在系统自有目录（`/bin`、`/usr/bin`；明确拒绝 `/usr/local/bin`、
    `/opt/homebrew/bin`、`/opt/local/bin` 等用户常可写的目录与 `/tmp/zsh` 之类
    伪造 shell），属主必须为 root（uid 0）、是普通可执行文件且非 group/world
    可写；子进程失败/超时会继续尝试 `/bin/zsh`、`/bin/bash`、`/bin/sh`（所有候选
    共享 2000ms 总预算，超时 `SIGKILL`，`cwd: '/'`，输出上限 256KB）；
    传给登录 shell 的是 `shellProbeEnv` 最小非敏感环境：仅 HOME/USER/LOGNAME/
    SHELL/PATH/TERM/COLORTERM/LANG/LANGUAGE、标准 locale 类别显式白名单
    （`LC_ALL` / `LC_CTYPE` 等，不再按 `LC_*` 前缀放行任意变量）、TMPDIR/TMP/TEMP/
    ZDOTDIR/NVM_DIR、XDG 目录（CONFIG/DATA/CACHE/STATE/RUNTIME）与安装位置相关
    目录变量（PNPM_HOME/FNM_DIR/MISE_DATA_DIR/BUN_INSTALL/VOLTA_HOME/
    HOMEBREW_PREFIX），空白值按未设置，绝不带 `OPENAI_API_KEY`、`SSH_AUTH_SOCK`、
    `ICOLINK_TOKEN` 等父进程密钥；
  - 目录读取与排序有界：`opendirSync` 流式读取，达到上限立即停止；版本目录按数值
    倒序最多 32 个，`/opt/homebrew/opt` 最多扫描 1024 条；PATH 缓存键包含登录 shell
    开关（`ICOLINK_NO_LOGIN_SHELL` / `ICOLINK_TEST_LOGIN_SHELL` / `NODE_TEST_CONTEXT`）
    与 `APPDATA`/`HOME`/`SHELL`/`NVM_DIR`/`ZDOTDIR`、全部 `XDG_*` 目录与
    `PNPM_HOME`/`FNM_DIR`/`MISE_DATA_DIR`/`BUN_INSTALL`/`VOLTA_HOME`/
    `HOMEBREW_PREFIX` 等变量。
- **环境变量白名单**（`src/util.js` 的 `BASE_ENV_NAMES`，探测与运行共用）：
  新增 `USER`、`LOGNAME`、`SHELL`、`XDG_CONFIG_HOME` / `XDG_DATA_HOME` /
  `XDG_CACHE_HOME` / `XDG_STATE_HOME`；`CODEX_HOME` 不在全局白名单，只在 Codex
  预设的 `envPassthrough` 里给 Codex 运行子进程，并通过 `probeEnvPassthrough`
  给 Codex 的 `--version` / `--help` / 登录终端探测；其余凭据仍不继承，
  `NODE_OPTIONS` / `NODE_PATH` / `ELECTRON_*` 仍拒绝透传。
- **Codex 安装方式**（`src/registry.js`）：
  - 独立安装脚本：`~/.local/bin/codex` 与实体目录
    `~/.codex/packages/standalone/current/bin` 都在补全路径里；
  - Homebrew cask：`/opt/homebrew/bin`（Apple Silicon）/ `/usr/local/bin`（Intel）；
  - npm 全局：随 Node 安装前缀（Homebrew 前缀、nvm/fnm/volta 等）由上述目录覆盖；
  - 桌面端内置 CLI（`ChatGPT.app` / 旧 `Codex.app`，只在应用内部注入 PATH）：
    `installRoots` 新增 `/Applications/ChatGPT.app`、`~/Applications/ChatGPT.app`、
    `/Applications/Codex.app`、`~/Applications/Codex.app`，`entryCandidates`
    依次尝试 `Contents/Resources/codex-cli/bin/codex`、
    `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`、
    `Contents/Resources/CodexCLI.app/Contents/MacOS/codex`、
    `Contents/Resources/codex-cli/codex-path/codex`、`Contents/Resources/codex`；
    命中后用 `{entry} exec --skip-git-repo-check {prompt}` 启动。家目录下的
    `~/Applications/...` 预设根额外校验：根本身与入口非通配段拒绝符号链接，
    解析链接后必须仍落在安装根内；
  - 登录态：通过 auth 的 `homeEnv: 'CODEX_HOME'` 统一解析唯一的 Codex home——
    设置了非空绝对路径 `CODEX_HOME` 就只检查该目录下的 `auth.json` /
    `config.toml`；未设置或为空才回落到 `~/.codex`（不再两者并集，避免旧残留
    误报已就绪）；
  - 版本探测、help、模型清单、登录终端与真正运行共用解析结果（`resolvedCommand`）
    与补全后的 PATH；探测只额外透传预设声明的 `CODEX_HOME` 并继续按
    `PROBE_ENV_ALLOW` 过滤父进程密钥；
  - 全局扫描线索与 `scanPlainRootTrusted` 都按平台过滤 `installRoots` /
    `entryCandidates`：macOS 的 `ChatGPT.app` 根不会让 Windows 的 `chatgpt`
    目录成为 Codex 可信扫描根。
- **路径解析的 Windows 差异保持不变**：`where` 先行、PATHEXT 仅认
  `.exe/.com/.cmd/.bat`、`.cmd/.bat` 经 `cmd.exe /c` 等逻辑未改；只把 PATH
  分隔符改为按目标平台计算（`;` / `:`），便于跨平台单测。

## 验证边界：哪些只能在真实 macOS 上验证

只能在真实 macOS（或 CI 的 `macos-latest` 作业 `mac-bundle`）验证：

1. `npm ci` 安装 darwin 版 Electron 后 `npm run package:mac` 完整跑通；
2. `codesign --force --deep --sign -` 与 `codesign --verify --deep --strict`
   成功；Apple Silicon 上双击不提示「已损坏」；
3. `iColink.app` 在「应用程序 / 启动台 / Spotlight」显示为 **iColink**、图标正确、
   类别为开发者工具；
4. `ditto` zip 解压后仍可运行；DMG 打开、拖入 `/Applications` 后从应用库启动；
5. Electron 45 用改名的 `iColink Helper*.app` 正常拉起渲染 / GPU 进程
   （`verify-mac-bundle.mjs --launch` 的 `--smoke-exit` 会创建隐藏 BrowserWindow
   加载空白页：主进程 + Renderer Helper 正常时退出 0，Helper 名称不匹配时在
   JS 之前以 133/SIGTRAP 退出或超时返回 1；GPU 等完整进程树与真实界面仍以真机
   手动验收为准）；
6. 原生交通灯位置、`hiddenInset` 拖拽区域、全屏隐藏交通灯后的留白、Cmd+Q/W/C/V、
   关闭后 Dock 图标唤起、原生目录选择框；
7. macOS 真实安装方式下的 Codex 发现与连接：Homebrew cask、npm 全局（nvm /
   Homebrew node）、独立安装脚本、ChatGPT.app 内置 CLI；Finder 启动的
   `iColink.app` 继承最小 PATH 的情况；
8. ad-hoc 包在 Gatekeeper 隔离属性下的首次打开体验，以及真实开发者证书签名 /
   公证后的体验（本轮未做）。

Windows 本机 / 跨平台单测可验证：

- Info.plist 改写与字段、ICNS 构造与解析、Helper 改名规则、bundle 组装、静态核对、
  启动冒烟参数与退出码 133 判定（`test/mac-bundle.test.js`）；
- PATH 补全（darwin mock）、版本数值排序、登录 shell 白名单 / 超时参数、分隔符、
  空格路径与符号链接可执行文件（`test/path-env-mac.test.js`）；
- Codex macOS 布局解析（桌面端 5 种入口、`{entry}` 填充、参数兼容）、
  `CODEX_HOME` 登录识别、`BASE_ENV_NAMES` 新增变量（`test/codex-mac.test.js`）；
- 窗口外壳选项分流、mac 菜单 role、preload 平台字段、`--smoke-exit` 路由
  （`test/desktop-mac.test.js` + 桌面 e2e 的 Windows 回归）。
