# icolink · 本地多 Harness 协作台

把本机已经装好的多个 Agent CLI（Claude Code、Codex、Gemini、Cursor Agent、Qwen、Ollama、Aider、Copilot…）当成一支队伍来用：在一个窗口里勾选谁参与，写一条指令，同时下发，各自作答，最后汇成一份。

零运行时依赖：业务代码只用 Node 标准库。唯一的第三方依赖是桌面外壳 Electron，它只负责开窗口，不参与任何推理。所有推理都发生在你本机已有的 CLI 里——icolink 自己不托管模型，但它确实会主动发出几类请求（检查更新、模型清单、转译层的上游转发），逐条列在下面的[网络行为](#网络行为)一节。

![icolink 主界面](docs/main.png)

---

## 快速开始

要求 Node ≥ 20.11（`node -v` 确认）。首次运行先装桌面外壳：

```bash
cd icolink
npm install
npm start            # 等同 electron .
```

> 如果 `npm install` 卡在 Electron 二进制下载（国内常见），换镜像再来：
>
> ```bash
> npm config set registry https://registry.npmmirror.com
> set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
> npm install
> ```

之后日常直接双击桌面上的 **icolink** 图标，或项目里的 `start.cmd`。窗口里跑完一次协作，关掉窗口进程就结束——没有常驻后台，也不占用固定端口。

命令行入口仍然保留：

```bash
node bin/icolink.js list     # 本机检测到哪些 Harness，是否可用
node bin/icolink.js run "梳理这个模块的耦合点" --with claude,codex --mode broadcast
node bin/icolink.js mcp      # 以 MCP server 方式启动，供其他 Agent 调用
```

icolink 只有桌面一种形态：界面由 Electron 窗口加载本地服务渲染，服务只监听 `127.0.0.1` 上的一个临时端口，关窗即释放。没有网页版，也没有可用的固定地址。

### 装成一份可以双击、也能拷走的目录

```bash
npm run build        # 打包 + 重写桌面快捷方式（改完源码就用这条）
npm run package      # 只装到 %LOCALAPPDATA%\Programs\icolink
npm run package -- --out D:\Apps\icolink    # 换落点
npm run doctor       # 只读检查：桌面跑的是不是当前源码
```

会把 Electron 运行时和应用文件装到一起并重命名为 `icolink.exe`。整个目录可以拷到别的机器上用，目标机不需要装 Node。

**改完 `src/` 或 `public/` 之后必须重跑 `npm run build`。** 桌面快捷方式加载的是安装目录里的那份副本，源码改动不会自动过去。漏了这一步的表现不是报错，而是「新功能在界面上找不到」——已经踩过一次：源码改到 02:38，安装目录还停在 18:35，`完全权限开关` 在源码里躺了四个小时没被看见。

`npm run doctor` 就是用来回答「我改的东西进去了没有」的。它比对源码与安装目录的**内容指纹**——不是时间戳，`cpSync` 会把时间戳一起带过去，`touch` 一下也会让它变，两个方向都会给出错误结论。不一致时它会列出具体哪几个文件没进到产物里，并以非零码退出。

**默认落点在用户目录，不在项目里**——原因见下面「桌面快捷方式」一节：工作区这棵树受宿主的进程创建策略管制，装在这里的 exe 双击起不来。脚本会拒绝把成品装进项目目录，也会拒绝清空一个「不是它自己装出来的」目录（防止 `--out` 指错时把别的东西删掉）。

## 四种协作模式

| 模式 | 行为 | 适合 |
|---|---|---|
| **广播** broadcast | 同一指令并发给所有人，各自独立作答，可选汇总并指定由谁收口 | 想要多个独立视角 |
| **接力** relay | 按侧栏顺序依次传递，后一棒读到前一棒的产出，最后一棒即成品 | 任务有先后依赖 |
| **圆桌** roundtable | 每人先答一轮，之后每轮逐点回应别人上一轮的发言、补遗漏，最后写 `[共识]` 或 `[待议]`；**只看最后一行**，且本轮所有参与者都有效产出、全部 `[共识]` 才提前结束，可设 1–12 轮（默认 4） | 需要互相挑错、收敛共识 |
| **主管** lead | 第一位当主管，把任务拆成子任务派给其余人，最后统一汇总；分工 JSON 逐项校验执行者（缺字段、重名、查无此人都算无效），失败会自动退化成广播并在会话里说明原因 | 任务大、需要分工 |

> 早先单列过一个「讨论」模式 `discuss`，行为与圆桌几乎一致，已并入圆桌。传 `--mode discuss` 仍可用，会自动归一化为 `roundtable`。

## 共享黑板

参与协作的 Agent 之间靠一块黑板交换中间结果：

- 每个 Agent 一登记就拿到自己那份文件的路径，以及同场其他人的文件路径；
- 输出边产生边落盘（180ms 批量），**同一轮里并行的人也能读到别人已经写下的部分**，不必等整轮结束；
- 结构化输出（如 `stream-json`）会把 subagent 的产出单独标记，一并进黑板；
- `board.md` 是整场对话的合并稿，随时可读；
- 界面右上角「黑板」可实时看每个人写到哪，也能回看已归档的运行。

目录在 `~/.icolink/board/<runId>/`，只保留最近 20 次。Agent 侧也可以用 MCP 的 `icolink_board_read` 主动读取别人的产出。


## Harness 从哪来

启动时自动探测本机已安装的 CLI，**左栏只列探测到的（以及你自定义的）**；没装的不占地方，列表下方留一行「另有 N 个未安装 · 显示」，点开才展开，再点收起。

**点左栏的名字（不是勾选框）打开详情**，可以改启动命令、参数、超时、模型名与接口地址，也能补凭据或打开登录终端。勾选框只管「这一轮要不要它参与」。

模型名和接口地址不是每个 CLI 都吃，两项各按预设核对过的开关来：Claude Code 写 `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL`，WorkBuddy 写 `CODEBUDDY_BASE_URL` / `CODEBUDDY_MODEL`，DSH 只认 `DEEPSEEK_BASE_URL`，模型则走 `--patch`（见「模型怎么选」）。接口地址框只在有开关时才出现；模型框恒出现——一个连名字都读不到的 Harness，也一定有个地方能告诉它用哪个模型，找不到就不是「不支持」，是没找。

探测（`where` + 每个 CLI 一次的 `--version`）是并发异步跑的，结果缓存 5 分钟，服务起来就开始预热。早先是十个串行 `spawnSync`，实测冷启动 900 ms，而那 900 ms 里事件循环是死的——别的 Harness 正在流式输出的字会整段停住。现在同样的活 250 ms 跑完，单次停顿不到一个进程启动的时间。

**接口地址下面那个「协议转译」勾选框**是给网关两副面孔不一致时用的。有些网关的 Anthropic 接口只回思考块、不出正文，同一个网关的 OpenAI 接口却是正常的（西湖网关就是这样：`/v1/messages` 只有 `Qwen_claude` 会说话，`/v1/chat/completions` 全都正常）。勾上之后，icolink 起一个只监听 `127.0.0.1` 的转换层：CLI 仍然说 Anthropic Messages，请求先到本机翻成 OpenAI 格式，再发往你填的那个接口地址。模型、密钥、CLI 自己的配置都不用动，接口地址仍然是「真实网关」的语义。这个开关只在说 Anthropic 协议、且有地址开关的 Harness 上出现（Claude Code、DSH）。

参数模板**一行一个**，不会被空格切分——DSH 的入口路径里就有空格，WorkBuddy 还带一个空参数（那一行写 `""`）。`{root}` / `{entry}` 这类占位符会按本机安装位置自动填充，页面上编辑的始终是带占位符的原件，保存不会把绝对路径固化进配置。改坏了可以点「恢复默认」清掉命令与参数的覆盖。

内置 9 个常见 CLI 预设，外加两个桌面端：

- **WorkBuddy** —— 复用 WorkBuddy 自带的 `codebuddy` CLI，走 `stream-json`，能看到它派发的 subagent 输出。首次使用需要在终端里登录一次，详情页有「打开登录终端」。
- **DeepSeek Harness** —— 直接调用其内置 Node 入口（`ELECTRON_RUN_AS_NODE=1`），需要 `DEEPSEEK_API_KEY`，在它的详情页里填，也可以放环境变量。

状态含义：

- **未安装**：PATH 里找不到命令，或命令只是个占位 shim、跑起来只提示本体没装。
- **已登录 / 待登录**：账号授权型（OAuth、设备码）。只看本地有没有留下凭据文件，找不到时显示「待登录」，不阻断运行。
- **缺凭据**：声明了必需的环境变量但没配。可以在详情页补，只写进本机 0600 的配置文件。
- **自检失败**：命令能起，但 `--version` 没跑通。

自定义 Harness 的入口在左栏 Harness 标题右侧的 **+**：填名称、启动命令、参数模板（指令用 `{prompt}` 占位）即可，添加后同样点名字进去细调。

> 未登录、缺凭据时，不少 CLI 仍以退出码 0 结束，只在输出里留一句提示。这种「假成功」会被识别成失败，并在卡片上写明原因，不会污染结论和汇总。

## 安全模型

这是本地单用户应用，威胁模型是「本机其他进程，以及浏览器里被诱导的恶意页面」。

- **令牌**：`randomBytes(24)` 生成，只在本进程内经 `loadURL` 的 URL fragment 交给渲染进程——不打印、不落盘、不进任何子进程的命令行。比较前两侧先做 SHA-256 再定长比对。所有接口（含 `/api/health`）都要令牌。
- **只在本机开一个临时端口**：桌面应用启动时由系统分配空闲端口，只监听 `127.0.0.1`，关窗即释放；不再有固定端口，也没有浏览器把地址留在历史记录里。
- **渲染进程没有 Node**：`contextIsolation` + `sandbox` + 无 `nodeIntegration`，preload 只暴露「最小化 / 最大化 / 关闭」四个动作，不暴露 `ipcRenderer`；新窗口、外部导航、`webview`、权限请求一律拒绝。
- **不执行用户指令**：指令永远不会拼进命令行。Windows 的 `.cmd`/`.bat` 无法被 Node 直接 spawn，只能经 `cmd.exe`，此时指令强制走 stdin，命令行里只剩配置文件中的静态参数（且静态参数会被校验，含引号、换行或 `%` 直接拒绝）。
- **永远 `shell: false`**：原生 exe 直接 argv 传参，没有 shell 解析。
- **工作目录白名单**：默认只放行启动服务时所在的目录，`realpathSync` 解析后再比对，防符号链接绕过；文件系统根、用户主目录及其祖先、系统目录（`Windows`/`Program Files`/`ProgramData`）一律不允许写进白名单。
- **防 DNS rebinding**：校验 `Host`；**防 CSRF**：非 GET 请求校验 `Origin`。
- **子进程不继承令牌**：`ICOLINK_TOKEN` / `ICOLINK_AUTH_TOKEN`（以及旧名 `CONDUCTOR_*`）都从环境变量里删掉再 spawn。
- **输出脱敏**：流式按行扫描，私钥块整段吞掉，日志里不出现凭据。
- **凭据只进不出**：模型密钥只接受预设声明过的变量名（避免配置文件变成任意环境变量注入点），值去空白、截断到 200 字符、禁 NUL 与换行，写进 0600 的配置文件；接口只回「是否已配置」，不回传原值，也不进日志。
- **密钥只在执行那一刻落地**：启动子进程时按 `auth.envKeys` 逐个注入环境，且只注入这一个进程；不会写进 `publicHarness`、不会进登录终端脚本、不会出现在任何请求响应里。
- **自定义接口地址只做格式校验**：必须是 `http` / `https` 绝对地址，拒收引号、反斜杠、空白与 userinfo（`user:pass@` 这种写法）；不做联网探测。它只进子进程的环境变量，永远不拼进命令行。
- **协议转译层只听回环、只去一个地方**：`127.0.0.1` 随机端口，路径带一次性 128 位令牌（没有令牌连路由都不匹配）；上游地址只取自该 Harness 保存的那一个接口地址，`redirect: 'error'` 不跟随跳转，避免变成任意 SSRF 跳板；不存密钥，调用方带来的凭据转发完即止；只做形状转换，不执行工具、不落盘。
- **黑板路径**：运行 id 走白名单正则，文件名剥掉路径字符，读取时再拒绝任何带 `..` 或斜杠的写法，清理只删本应用命名的目录。
- **资源上限**：脱敏后的单步输出 2 MB；脱敏**之前**另有一道 8 MB 原始字节预算（stdout / stderr 分开计，且合计不超过 8 MB），命中即收掉整棵进程树，不会因为私钥块、无换行长行这类「不进 output」的数据把内存吃满。可配超时、全局并发信号量、每分钟 20 次运行；同一个 Harness 默认只跑 1 个（可在设置里放宽到 8），不同 Harness 之间仍并行。
- **解压有预算**：docx / xlsx / pptx 只解真正要读的那几个 XML（`word/document.xml` 这类），媒体文件根本不进内存；pdf 只解 `FlateDecode` 流。解压前先读 ZIP 中央目录里声明的原体积，单条目 32 MB、单次 96 MB、压缩比 200 倍封顶，`inflateRawSync` 再带 `maxOutputLength` 兜底——**声明的体积可以造假，实际吐出的字节不能**。
- **子进程环境变量走白名单**：不再 `{...process.env}` 整份继承。PATH、临时目录、代理、语言这些必需的按名单挑，其他变量（含各种 API Key）要显式写进设置里的「透传环境变量」才会过去。令牌无条件删除。
- **上传落盘三层防线**：`.icolink`、`uploads` 逐级 `lstat` 拒绝符号链接与 Windows Junction，建完再 `realpath` 复核是否仍在工作区内；文件用 `wx` 排他创建，同名换序号而不是覆盖；单文件 32 MB 封顶，同时只解析 2 个上传请求。
- **指令不进日志**：`/api/run` 只记「几个 Harness、指令多少字」。日志被别人看到，不该等于指令被别人看到。
- **更新只从自己的仓库来**：域名白名单（`api.github.com` / `codeload.github.com` / `objects.githubusercontent.com`），跟随跳转后再复核落地域名；下载有体积上限，ZIP 条目做越界校验；覆盖前把当前版本整目录备份到临时目录，失败自动回滚。

安全审查用 wrasse 跑：

```bash
py -3.14 -m wrasse audit . --mode standard --focus all --include-tests --format json
```

当前结果：25 个文件，0 findings（critical/high/medium/low 均为 0）。

静态扫描覆盖不到的运行时行为（命令拼接、进程树回收、取消链路）已单独复核。

## 完全访问

指令台底部那个「完全访问」勾选框，是唯一能突破工作区边界的开关。默认关闭。

它同时松开两道闸，缺一道都不够：

1. **工作目录白名单**（`assertCwd`）：关着时 `cwd` 必须是 `workspaceRoots` 里某个目录的子目录；打开后只要求目录真实存在，可以把任意目录当工作目录。
2. **CLI 权限模式**：关着时 WorkBuddy 用 `--permission-mode acceptEdits`（只改工作目录内，越界要确认）；打开后换成 `bypassPermissions`。`-p` 是非交互模式，没有可应答的终端，所以 `acceptEdits` 下越界写文件等于直接失败——这正是「AI 说自己写不进去」的成因。

两件都放开，才等于界面上那个勾选框的字面意思。

各家的开关不一样，值都在预设的 `permission` 里声明：WorkBuddy 是 `--permission-mode acceptEdits / bypassPermissions`，
dsh 是 `--permission-mode workspace-write / danger-full-access`，codex 是 `--sandbox`。

dsh 这里有个坑值得单说：它的命令行是 `dsh headless <flags> <task>`，**任务文本是位置参数**。
如果把 `--permission-mode` 追加到参数末尾，它会被当成任务内容的一部分——权限一点没变，
而界面上那个勾明明是打开的。所以 `applyPermission()` 在 flag 缺失时会插在 `{prompt}` **之前**，
不是 `push` 到末尾。「开了完全访问还是写不出去」就是这么来的。

它**不会**被写进 `config.json` 的 `overrides`：开关只影响「这一次怎么跑」，关掉就回到最保守的档位，不会把你手写过的参数改掉。

系统目录（`C:\Windows`、`Program Files`、`ProgramData`）即使打开这个开关也不建议当工作目录——不是拦你，是那些地方写下去通常也跑不起来。

## 数据落在哪

- 配置：`~/.icolink/config.json`（权限 0600，含模型凭据）
- 会话索引：`~/.icolink/sessions.json`（只放列表要用的字段，体积小）
- 会话记录：`~/.icolink/runs/<runId>.json`（每次运行一份；单步与汇总的落盘上限与内存一致：2 MB）
- 旧版整份 `sessions.json` 首次启动时自动迁移，原文件改名成 `sessions.json.v1.bak` 留在原地
- 黑板：`~/.icolink/board/<runId>/`（保留最近 20 次）
- 项目：`~/.icolink/projects.json`（工作目录、文件范围、默认 Harness 与模式；归档只改标记）
- 工作流模板：`~/.icolink/workflows.json`（任务图、参数、默认值；与运行记录分开）
- 工作空间快照：`~/.icolink/workspaces/<runId>.json`（运行结束后第一次打开时冻结）
- MCP 权限：`~/.icolink/mcp-clients.json`（每个客户端的范围与动作；与 settings 分开，保存设置不会碰它）
- MCP 审计：`~/.icolink/mcp-audit.json`（追加日志；调用来源 500 条、权限变更 200 条；不记 prompt）
- MCP 幂等键：`~/.icolink/mcp-idempotency.json`（提交键 → runId，24 小时、最多 500 条）
- 导出包：`~/.icolink/exports/*.zip`（默认落点，可在导出时改成工作区内的目录）
- 窗口：`~/.icolink/window.json`（位置、大小、是否最大化）
- 可用 `ICOLINK_HOME` 改目录（老脚本里的 `CONDUCTOR_HOME` 仍然认）

界面本地只存 UI 偏好（令牌、侧栏折叠、上次选的工作目录），不存任何输出内容。

## 网络行为

这一节写的是**真实发生**的请求，不是「设计上应该发生」的。台账只有一份：`src/network.js`，
设置页渲染的是它，`test/network.test.js` 拿代码里每个 `fetch(` 调用点跟它对着核——
代码里新加一条请求却不登记，测试会红；台账里留着一条早就不发的，测试同样会红。

**本地（不出这台机器）**

- `127.0.0.1:<随机端口>`：界面与本地服务的全部通信（状态、历史、上传、流式输出）。
  只监听回环，并校验 `Host` 与 `Origin`。MCP 走 stdio，不占端口。

**由 icolink 自己发出（离开这台机器）**

| 什么时候发 | 发到哪 | 带什么 |
| --- | --- | --- |
| 点「检查更新」，或点「更新到 x.y.z」（下载前会重新确认一次最新版） | `api.github.com` 的 Releases | 只读公开接口；只带一个固定的 user-agent（`icolink-updater`），不带版本、令牌或机器信息；30 秒内重复点走缓存 |
| 点「更新到 x.y.z」 | `codeload.github.com` 的 zipball | 只有点了才下载，校验域名与体积后覆盖 |
| 打开 Harness 的模型列表（或点「重新读取」），**且该 Harness 用 HTTP 网关列模型** | 该 Harness 的**接口地址** + `/models` | 带上该 Harness 的密钥；同一 Harness 缓存 10 分钟 |
| 该 Harness 的请求走了**协议转译**（自动判定或手动强制） | 该 Harness 的**接口地址** | CLI 的原始请求（含 prompt），由本机转换层转发 |

前两条完全由用户点按触发，没有定时轮询，启动时也不检查。下载只认 GitHub 的五个域名
（`api.github.com`、`github.com`、`codeload.github.com` 与两个 release-assets 域），
跟随重定向之后还会再复核一次落点，体积另有上限。后两条只在你自己配置的接口地址上发生——
**填的是谁的地址，就发给谁**；不填自定义地址的 Harness 走它自己 CLI 的配置。

模型清单要分两种：HTTP 网关型的 Harness（如 dsh 的自建 provider）才会向网关发 GET；
靠 help/list 子命令列模型的 Harness 只在本机跑一次命令，不发网络请求。

**不归 icolink 管**

- 推理请求由各 Agent CLI 自己发出。icolink 不代理它的流量（开了转译时那一层会经过本机），
  不记录它访问了哪里，也无法替你保证它的行为——它读的是自己的配置文件和环境变量。
- 没有遥测、没有崩溃上报、没有第三方 CDN 或字体：界面是本地文件，不做外部加载。

## 隐私

一句话：**icolink 不在后台采集任何东西；它写下的内容都留在这台机器上，发出去的内容都由你触发，并已列在上一节。**

**只留在本机**

- 会话、任务图、知识条目、工作空间快照、产物索引、黑板：都在 `~/.icolink`（或 `ICOLINK_HOME` 指定的目录，见[数据落在哪](#数据落在哪)）。
- 附件与产物：在你选的工作区里（附件在 `<工作目录>/.icolink/uploads/`，产物是 CLI 自己写的文件）。
- 界面偏好（本地服务令牌、侧栏、上次目录）在浏览器 `localStorage`，不含输出内容；MCP 走 stdio，不监听端口。

**会离开本机**

- 只有[网络行为](#网络行为)一节列出的四类：检查更新、下载更新、模型清单、转译上游。没有别的。
- 没有遥测、崩溃上报、第三方 CDN 或字体；不会上传会话、prompt、任务标题或文件内容。

**你需要注意的两处**

- 开启协议转译时，CLI 的原始请求（含 prompt）会经过本机转换层并发往**你配置的接口地址**；地址填谁的，就发给谁。
- 模型清单请求会带上该 Harness 的密钥，只用于这一次 GET；转译层转发调用方带来的凭据，自己不保存密钥。

**保留与删除**

- 运行记录默认保留 40 条（设置里可调 4–500），另有字节上限；产物索引默认保留 30 天（`0` = 永久，只清元数据、不删文件）；黑板保留最近 20 次。
- 删除 `~/.icolink`（或 `ICOLINK_HOME`）即清掉全部应用数据；工作区里的 `.icolink/uploads` 与你自己选的导出目录要单独删。
- 导出包里的文本会脱敏，二进制附件保持原字节——分享给谁之前自己看一眼。

## 版本与更新

版本号只有 `package.json` 一处是真的：`/api/state`、MCP 的 `serverInfo`、设置页标题旁的药丸
都从它取值，不会出现「界面写 1.0.0、接口写 1.0.0-beta」这种各说各话。
每个版本面向用户的变化记在 [CHANGELOG.md](CHANGELOG.md)。

设置页拉到底有一个「关于」区：左边是当前版本，右边是 **检查更新**。
点了会去 GitHub Releases 取最新一条（30 秒内重复点走缓存），结果只有两种：

- 已经是最新：`当前已是最新版本（1.3.0-beta）。`
- 有新版本：写清「发现 1.4.0（当前 1.3.0-beta）」，并多出一个「更新到 1.4.0」按钮

**只有点了那个按钮才会下载。** 之后的过程是：下载 zipball → 校验域名与体积 → 解出
`package.json` / `src` / `public` / `desktop` / `bin` → 把当前版本整目录备份 → 覆盖 → 写指纹 →
`app.relaunch()` 重启。中间任何一步失败都回滚到备份，不会留下一个「半新半旧」装不起来的目录。

版本比较按语义而不是按字符串：`1.0.0-beta.2` 比 `1.0.0-beta` 新，但不比 `1.0.0` 新——
beta 用户不会被莫名其妙推到正式版，除非正式版确实更高。

从源码跑（`npm start`，仓库里有 `.git`）走的是另一条路：`git pull --ff-only`，
`package.json` 变了才补一次 `npm install`。既不是打包版、也没有 `.git` 的时候，
按钮会置灰，并在旁边说明原因，而不是点下去才报错。

## 持续集成与依赖

依赖只有一份真值：`package-lock.json`。CI 用 `npm ci` 而不是 `npm install`——两者不一致时
它直接失败，而不是装出第三棵树。「在我机器上是好的」这件事，先从这里排掉一半。

`.github/workflows/ci.yml` 干四件事：

- **测试**：Windows 跑 Node 20 与 22，Linux / macOS 各跑 22。Windows 是主运行环境；
  另外两个平台的价值不在「再测一遍」，而在覆盖差异部分——符号链接与 Junction、
  路径大小写、进程树清理、ACL 都只有特定平台才有。需要提权的 5 条符号链接用例
  在 Windows runner 上会自己 skip，不会把流水线染红。
- **凭据检查**：`npm run check:secrets` 用 `git ls-files` 扫已跟踪文件。`test/` 被显式排除，
  因为测试必须写出「长得像密钥」的合成样本才能验证脱敏；除此之外不接受任何白名单。
- **依赖漏洞**：单独一个作业跑 `npm audit --audit-level=high`。只对 high / critical 失败——
  moderate 级在传递依赖里几乎必然存在，拿它卡流水线只会训练大家忽略红色。
- **不用任何 secrets**：整个流程没有 `secrets.*`，提交权限也只给 `contents: read`。
  CI 里没有可泄露的东西，是最省事的防泄露方式。

打包产物里会多一份 `resources/app/build-info.json`：版本、Electron 与 Node 版本、
依赖版本、构建时间与内容指纹。它在指纹算完之后写入——构建时间每次都不同，
放进指纹会让同一份代码的两次构建算出两个值，增量更新判断也就失去意义了。

## 工作流模板

把一次跑通的流程存成模板，下次只填参数就能重跑（A-403）。模板是「任务图 + 参数 + 执行默认值」，
不是运行记录——它不保存某次运行的状态、输出与重试历史。

**创建**

- 跑完一次之后，在运行工具栏点「存为模板」；也可以
  `POST /api/runs/:id/workflow` 或 `icolink workflows save <runId> --name "名字"`。
  读的是原始记录，任务描述不会被界面的 200 字上限截断。
- **从模板跑出来的运行会把设计图一起存下来**：节点类型、条件、分支、文件清单
  与画布坐标都在，存回模板能原样回到画布。运行图本身是编译产物（验证节点变成
  复核者、条件节点变成 `when`），只读它会把整张图拍平成一排普通任务。
- 也可以直接提交一份 JSON：`POST /api/workflows`。

**可视化编辑器**（A-404）

顶部「工作流」打开编辑器：左侧模板列表、中间画布、右侧配置。不需要手写 JSON。

- **五种节点**：任务（交给一个 Harness 执行）、验证（对上游任务独立复核）、
  条件（按上游输出走两条分支之一）、文件输入（给下游提供文件）、文件产出
  （要求上游交付文件）。
- **连线**：从节点右侧的出口拖到目标节点；条件节点有两个出口，分别标「成立」
  与「不成立」。点一条连线可以删除；选中节点按 Delete 也能删。
- **并行的含义**：没有依赖边的节点会同时跑。一个节点最多属于一个条件分支，
  普通依赖可以有多条。
- **执行状态**：运行时按 1.4 秒轮询，节点上直接显示完成 / 失败 / 未执行 /
  已跳过；「定位失败节点」跳到第一个失败的节点，「重跑选中节点」会重跑它和
  全部下游，已完成的上游继续复用。验证节点没有自己的任务，重跑的是被验证
  的那个任务。
- **保存**：每次保存版本号 +1。画布坐标随模板保存，下次打开保持原样。

编辑器里的节点不是「另一种任务」，启动前会编译成执行层认识的东西：

| 节点 | 编译成 |
| --- | --- |
| 验证 | 上游任务的 `reviewer` 与 `reviewPolicy`（O-207 的复核返工循环） |
| 条件 | 下游任务的 `when`：比较上游输出的文本（`contains` / `notContains` / `equals` / `matches`，可取反） |
| 文件输入 | 下游任务的 `inputArtifacts`，并写进任务说明 |
| 文件产出 | 上游任务的 `expectedOutput`，并写进任务说明 |

条件的边界：只看上游任务的**输出文本**，不读文件、不调用模型；条件不成立时
整条下游一起跳过（节点记为「已跳过」，不算失败）。条件本身无法求值（引用丢了、
上游没成功）时任务会失败，而不是安静地少跑一条分支。条件也不能让「失败」的
上游继续走：上游失败时下游照常是被阻塞的。

几条明确的限制：

- **分支汇合暂不支持**：一个节点同时依赖同一条件的两侧会在保存时被拒绝，
  因为总有一侧会被跳过，它必然跟着跳过。需要汇合时请拆成独立节点。
- **续跑/重跑按原运行的记录判条件**，不重新比较输出（落盘只有 120 字摘要，
  重判会与运行时的 8000 字比较得出不同结论）。父运行里跳过的节点不会被执行；
  从没跑过的条件节点会要求连同条件上游一起重跑。
- **单个模板最多 32 个节点**；`matches` 只接受不含嵌套量词与反向引用的正则
  （JS 没有正则超时，这类写法会把整个进程卡住）。

**参数**

```json
"params": [
  { "name": "target", "label": "目标模块", "type": "string", "required": true, "maxLength": 40 },
  { "name": "depth", "type": "enum", "options": ["浅", "深"], "default": "浅" }
]
```

支持 `string` / `number` / `boolean` / `enum`；字符串可以加 `pattern` 与 `maxLength`。
任务标题与描述里的 `{{target}}` 会在启动时替换。必填项缺失、类型不对、枚举越界都会在**启动前** 400，
不会先跑起来再报错。

**执行默认值**

`defaults.harnesses`（默认 Harness）、`defaults.mode`、`rounds`、`synthesize`、
`timeoutSec`（10–3600）与 `budget`。带任务图的模板一律按 `lead` 的「现成图」路径执行，
不再请主管重新拆解——否则模板里的依赖关系会被忽略。

**版本与交换**

- 每次 `PATCH` 版本号 +1；`copy` 另起一份（版本回到 1）
- `GET /api/workflows/:id/export` 导出、`POST /api/workflows/import` 导入；
  导入时 id 冲突不覆盖，另起一个新 id
- 上限 50 个模板；引用了不存在的 Harness、悬空依赖或空图会被拒绝保存

**命令行**

```bash
icolink workflows list
icolink workflows save <runId> --name "修 bug 流程"
icolink workflows run <id> --params '{"target":"登录模块"}'
icolink workflows export <id> --out flow.json
icolink workflows import flow.json
```

命令行不提供画布编辑：连线与节点配置在「工作流」面板里做；CLI 负责列出、
导入导出、从运行保存与启动。

## MCP 集成

`node bin/icolink.js mcp` 会以 stdio 方式启动 MCP server，暴露八个工具：

- `icolink_list_harnesses` — 列出可用 Harness 与状态（按客户端权限过滤）
- `icolink_dispatch` — 提交任务，**立即返回 runId**（默认异步；`wait: true` 保留旧的阻塞行为）
- `icolink_get_run` — 查状态与各 Agent 产出
- `icolink_get_events` — 按游标读增量事件（`afterSeq` → `nextSeq`）
- `icolink_cancel` — 取消运行
- `icolink_board_read` — 读共享黑板里某个参与者的产出（协作中互看用）
- `icolink_workspace_read` — 读一次运行的共享工作空间快照（任务、文件元数据、成果、知识）；受项目与工作区权限约束，不返回文件正文
- `icolink_decide_budget` — 对预算挂起的运行授权追加或停止

### 异步任务与事件游标

`icolink_dispatch` 创建运行后立刻返回 runId，任务在后台继续跑。典型的调用顺序是：
提交 → 去做别的事 → 用 runId 查状态或读事件。

- **增量事件**：`icolink_get_events({ runId, afterSeq })` 返回 `events`、`nextSeq`、`hasMore`。
  事件只保留最近 200 条；游标太旧、中间有事件已被裁掉时返回 `trimmed: true`，不会假装「没有新事件」。
  流式正文不在事件里——事件是状态变化（排队/开始/完成/失败/重试），正文用 `get_run` 或 `board_read`。
- **幂等**：带上 `idempotencyKey`（8–128 个字符）时，同一个键 + 同一份内容只会创建一次运行，
  重复提交返回原来的 runId；**同一个键换了内容会报冲突**，不会悄悄返回旧任务；键对应的运行已被清理也会明确报错。
- **超时与预算**：`timeoutSec` 与 `budget: { limits: { maxDurationMs, maxOutputChars } }` 和界面/CLI 同义。
- **连接中断**：runId 在 MCP 进程存活期间一直可查。stdio 形态下没有常驻调度：MCP 进程退出后，
  它启动的子 CLI 可能还会跑一段，而运行记录会停在「运行中」，下次启动时按孤儿收掉。
  要真正脱离调用方，需要常驻的桌面应用在跑。
- **兼容旧调用**：`wait: true` 会阻塞到运行结束再返回，与升级前一致。
- **握手**：必须先发 `initialize` 再调用工具；未握手的调用会被拒绝（协议本身要求如此）。
- **配额**：每个客户端的活跃运行数与每分钟提交数有上限（默认 8 / 30，`--max-active` / `--rate` 可调，0 = 不限）。
  只在进程内计数，挡的是「一个客户端狂发」；全局并发与预算仍是最终闸门。
- **跨进程幂等**：同键提交用锁文件（`O_EXCL`）互斥，并且内存未命中时会读盘——
  另一个 MCP 进程刚提交的键，本进程不会重复启动。

运行属于某个项目时，**所有按 runId 操作的工具**（取产出、读事件、取消、读黑板、读工作空间、预算授权）都必须同时带 `projectId`；
只给 runId 会被拒绝。省略 runId 的默认查询只会落到「不属于任何项目」的运行，或该项目内最近一次运行。

### 客户端权限

每个 MCP 客户端可以有独立的权限，身份由**启动命令**决定（协议里的 `clientInfo` 是客户端自称，不能当权限依据）：

```bash
icolink mcp-clients add work --name 工作用 --harnesses claude,codex \
  --actions read,dispatch --modes broadcast,lead --confirm true
icolink mcp-clients list          # 看已配置的客户端
icolink mcp --client work         # 或者给客户端设环境变量 ICOLINK_MCP_CLIENT=work
```

权限项：

| 项 | 取值 | 不传时 |
| --- | --- | --- |
| `--harnesses` | `claude,codex` 或 `*` | 不允许任何 Harness |
| `--projects` | `prj_xxx,...`、`*`、或空 | 只允许「不属于任何项目」的运行 |
| `--roots` | 目录列表 | 跟随全局工作区 |
| `--modes` | `broadcast,lead,...` 或 `*` | 不允许任何协作模式 |
| `--actions` | `read,dispatch,cancel,budget` | 只允许 `read` |
| `--max-active` | 0–64 | 8；同时进行的运行数，0 = 不限 |
| `--rate` | 0–600 | 30；每分钟提交次数，0 = 不限 |
| `--confirm` | `true` / `false` | 不额外确认；打开后 dispatch/cancel/budget grant 必须带 `confirm: true` |

「不传时」那一列是**新建**客户端的默认值。更新已有客户端时，未指定的项保留原值——
改个名字不会顺手把权限清空；要收紧请显式指定（`--roots` 传空会直接报错，避免「想撤销却变成跟随全局」）。

`read` 的边界：`icolink_list_harnesses` 只用已有信息，**不会**为了版本号去 spawn 本机 CLI；
`icolink_workspace_read` 只读当前视图，**不冻结**快照（冻结由界面/HTTP 首次打开触发）。

- 未传 `--client` 时使用内置 `default`，权限与升级前一致（读写都允许）。收紧是显式动作，不是默认。
- 指定了不存在的 id 会**拒绝启动**，不会静默回落到 `default`——那等于把刚配好的限制取消。
- 高风险确认（`--confirm true`）：dispatch / cancel 必须显式带 `confirm: true`。
  它挡的是**手滑与误触发**，不挡被注入的模型——`confirm` 和其他参数来自同一个调用方，
  能构造参数的人也能构造它。真正的隔离靠动作与范围白名单，以及不要把这台 MCP 直接接到不可信的模型上。
- **审计**：`mcp-audit.json` 记录每次调用的来源（客户端 id、工具、run、成不成，**不记 prompt**）与每次权限变更（前后摘要）。
  权限变更只通过 `mcp-clients` 命令写；手工改 `mcp-clients.json` 也能生效（下次调用时按文件变化重读），
  但不会进变更历史。

把它注册到你常用的 Agent 客户端里，就能让别的 Agent 反过来调度这台机器上的其他 Agent。

## 界面

原生 HTML/CSS/JS，无构建步骤，无外部字体与 CDN。窗口本身是 Electron 的无边框窗口，标题栏由界面自绘：左上角品牌区与整条工具栏都是拖动区，「最小化 / 最大化 / 关闭」在最右侧，配色跟随系统。

- 中英双语：设置里的「界面语言」切换，切换后整页重载，正在跑的协作会自动接回
- 明暗两套外观：可选跟随系统／浅色／深色，正文对比度 ≥ 4.5:1
- 唯一的动效是输出中的扫描条，`prefers-reduced-motion` 下自动关闭
- `prefers-contrast: more` 下加深分隔线
- 键盘：`Enter` 发送，`Shift + Enter` 换行（`Ctrl/Cmd + Enter` 仍然可用，老习惯不用改），`Cmd/Ctrl + B` 折叠侧栏，`Cmd/Ctrl + K` 聚焦指令框
- 被其他窗口遮住时不降频：协作在后台跑，切回来就是最新进度
- 设置页标题右侧常驻一枚版本药丸（等宽字体），当前跑的是哪一版一眼能看到
- ≤900px 时侧栏变成浮层并默认收起，点遮罩关闭

### 设置里有什么

只放「整体调控」，跟单个 Harness 有关的都收在它自己的详情页里。

| 分组 | 项目 | 说明 |
|---|---|---|
| 通用 | 界面语言 | 简体中文 / English，写在配置里，换设备也一致 |
| | 主题 | 跟随系统 / 浅色 / 深色。`<head>` 里有个几行的 `theme.js` 先落主题，深色用户不会看到一帧白屏 |
| | 最近记录条数 | 4–40，只决定左栏「最近」显示多少条 |
| | 历史保留条数 | 4–500，默认 40；磁盘上真正留下多少条运行记录，统计能看到的范围由它决定 |
| | 新会话默认 | 「结束后汇总」的初始勾选状态 |
| 运行时 | 同时运行上限 | 1–12，同时跑几个 Harness |
| | 同一 Harness 并发上限 | 1–8，默认 1。多数 CLI 共用一份登录态和会话目录，同时开多个会互相干扰；不同 Harness 之间不受此限制 |
| | 默认单步超时（秒） | 兜底值：某个 Harness 在详情页里没单独配过超时，才用它；含义是「多久没有新输出」 |
| | 透传环境变量 | 逗号分隔的变量名，默认空。子进程默认只继承 PATH、临时目录、代理、语言这些必需项，其余的要在这里点名 |
| 关于 | 版本 / 检查更新 | 当前版本就在标题旁的药丸里；「检查更新」去 GitHub Releases 问有没有新版 |
| 网络行为 | 台账 | 这版应用会发出去的每一条请求：发到哪、什么时候发、带不带密钥。内容和 `src/network.js` 是同一份数据 |

模型凭据、模型名、接口地址、登录状态、启动命令与参数模板都在 **点左栏 Harness 名字** 打开的详情页里；工作目录只在指令台的文件夹按钮里改。左栏「最近」的高度按窗口高度自适应（约 168–360px），条数由上面的设置决定。

「最近」那一列写的是**这条会话在问什么**，不是把你打的第一句原样贴上去。规则分三层：

1. **多条目指令报件数**：`1. … 2. … 3. …` 压成「附件和文件夹整合 等 3 项」，
   只报第一件事、再报一共几件——把第一件截断，读起来仍然是半句话。
2. **长句挑主句**：分句打分，跳过「用三句话解释一下」这类元话语和「能读到这份文件吗」
   这类问句，选含动词、长度像标题的那一句。
3. **压掉修饰**：方位（「在桌面上」）、时间（「现在」）、指示代词（「同一个」）、
   长路径（只留文件名）、程度补语（「差异很大」）都不进标题，最后按 14 字截断，
   且不停在「的 / 成 / 很」这种接不下去的字上。

所以「用三句话解释一下：为什么同一个模型在不同任务上表现差异很大」会变成
「模型在不同任务上表现差异」，「请帮我看看这个报错是怎么回事，顺便看看日志」
会变成「报错是怎么回事」。原始指令在开会话时已经存进 `sessions.json`，
标题只是它的摘要，规则改了下次读取就跟着变，不需要数据迁移。

详情页里「启动命令 / 参数模板 / 指令传入方式 / 超时」四类折叠在 **高级选项** 里：
它们只在「换了个 CLI、要告诉 icolink 怎么调用它」时才用得上，绝大多数人一辈子不用展开，
但展开之前页面已经被它们撑得很长、把上面的状态和模型挤到了屏幕外。

### 谁来做汇总

指令台那一行有个 **汇总者** 下拉。留空＝自动（第一个真正发过言的参与者），也可以点名某一位。
点名只是「优先」：被点名的那位这一轮跑空（限流、超时、工具全关）时，服务端仍会按名单顺序
换下一个人接手，否则前面几轮的成果会跟着一起作废。

### 超时怎么算

一次调用的上限取三层里**最具体**的那一层：

1. 本次运行显式指定的（API / MCP 的 `timeoutMs`，界面上没暴露这一项）
2. 这个 Harness 在自己详情页里配的
3. 设置里的「默认单步超时」

以前这里是「取两者更小的那个」，而第 1 层没指定时会代入全局默认的 300 秒，
于是每个预设里那 600 秒从来没生效过：模型慢一点就在第 300 秒被砍，界面上永远写着
「超时（300 秒）」，详情页里却明明填着 600。**取最小值听起来更安全，实际是把更具体的
配置悄悄作废**，改哪个数字都不对。

超时的报错现在区分两种情况，因为该做的事完全不同：

- `全程没有任何输出`：进程一直活着但一个字节都没吐，多半卡在模型侧或网络上
- `已产出 N 字，最后 M 秒没有新内容`：说了一半才停，往往是这一步真的需要更长时间

再往上还有一层：**这个秒数是「没有新输出」的容忍时间，不是整步的总时长**。
只要进程还在断断续续吐字，计时就一直在续；真跑不完的情况由另一条硬上限收掉。

| 计时器 | 取值 | 什么时候触发 |
|---|---|---|
| 空闲 | 上面三层算出来的秒数，下限 5 秒 | 连续这么久没有新输出 |
| 硬上限 | `max(空闲 × 3, 30 分钟)` | 一直在冒字但整步就是跑不完 |

以前这里只有一个「总时长」，于是长任务会在第 600 秒被无条件砍掉——哪怕它那一刻刚刚吐出第 5000 行。
把「卡住」和「慢」用同一把尺子量，结果就是两头都不对。

HTTP 层同理：跟模型网关的连接**5 分钟没有数据**才断，单次请求的总上限是 2 小时。
Node 自带的 `requestTimeout`（默认 5 分钟）在这个应用里被明确关掉——它会把「模型正在想」
误判成「连接超时」，那正是之前频繁断线的来源。

## 模型怎么选

模型只在 **点左栏 Harness 名字** 打开的详情页里选，位置在「模型与接口」。不让人手打名字：
能读到清单就给下拉框，读不到才退到「自定义模型名…」让用户填。

清单一律从 CLI 自己身上读，不在代码里抄一份静态表——静态表一定会随版本升级而过期，
然后把人引到一个根本调不通的名字上。各家方式不同，按预设里声明的 `modelsFrom` 走：

- WorkBuddy / codebuddy：解析 `--help` 里 `--model` 的 `Currently supported: (…)` 段
- Ollama：`ollama list` 的表
- dsh：没有可查询的命令，但它配了网关地址，于是直接请求 `$DEEPSEEK_BASE_URL/models`
  （网关返回 OpenAI 兼容的 `{data:[{id}]}`）
- 其余 CLI 没有可查询的接口，界面就退回手填

读到的清单缓存 10 分钟，装完新模型可以点「重新读取」。

读清单这一步和跑任务是同一种子进程，所以同样要过 `runAsNodeEnv()`：打包后
`process.execPath` 是 icolink.exe 本身，不显式给 `ELECTRON_RUN_AS_NODE=1`，
启动会被单实例锁接走、子进程静默退出——自检和跑任务都记得这一条，只有读清单漏了，
表现就是详情页永远读不到模型清单。读失败时界面会把原因带出来
（超时 / 命令没输出 / 接口不是清单），保存过的模型名如果不在清单里，也会标成
「当前值，不在清单里」，而不是假装它有效。

**没有模型名开关的 Harness 怎么设。** dsh 不接受 `--model`，也没有模型名环境变量，
它从自己的配置文件里读「默认用哪个」。icolink 的做法是生成一个只含一行配置的 patch 文件，
用 dsh 自己的 `--patch` 传进去：

```yaml
- id: agent-default-model
  config:
    provider: deepseek-official   # 必须同时给 provider
    model: Qwen_claude
```

三个坑都踩过，写在这里省得再踩：

1. `--patch` 是**启动器**选项，必须排在 `--permission-mode` 之前，否则报 `unknown option`。
2. `agent-default-model` 的 `config` 是**整块替换**，只写 `model` 会报 `$.provider missing required value`，
   所以 provider 得一起写。它从 `~/.dsh/profiles/headless/cordis.patch.yml` 里读，
   读不到就回落 `deepseek-official`。
3. 只读 headless 那个 profile。desktop profile 里配的 `westlake` 依赖一个 headless 不加载的插件，
   照抄过去会让 dsh 直接起不来。

清单是空的时候，先看左栏那个 Harness 是不是「未安装」：`modelsFrom` 要先把 `{entry}`
换成真实路径才能跑 `--help`。WorkBuddy 5.12.3 起把安装目录改成了
`<安装根>/versions/<版本>/resources/...`，写死 `resources/...` 的老路径会全部落空，
表现就是「清单为空 + 一跑就 MODULE_NOT_FOUND + 侧栏看起来仍是已安装」。
`registry.js` 的 `materialize()` 现在同时试平铺与版本化两种布局，并按版本号取最大的那个。

## 接口地址与协议转译

自定义接口地址不是「填了就算数」：它必须进到真正发请求的那一层。每个接受地址的 Harness 都在预设里声明了 `baseUrlVia`，并有契约测试守住：

| Harness | 地址怎么生效 | 说明 |
| --- | --- | --- |
| Claude Code | `env` | 通过 `ANTHROPIC_BASE_URL` |
| WorkBuddy | `env` | 通过 `CODEBUDDY_BASE_URL` |
| DeepSeek Harness | `provider-overlay` | 写进它所选 provider 的 `baseURL`（同时保留环境变量给内置 provider） |

**要不要勾「协议转译」，看“发请求的那一层”说什么协议——不是看端点属于谁：**

| dsh 当前用的 provider | 它发出的协议 | 目标端点 | 需要转译 |
| --- | --- | --- | --- |
| 内置 `deepseek-official` | Anthropic Messages | 官方 `https://api.deepseek.com/anthropic` | 否 |
| 内置 `deepseek-official` | Anthropic Messages | 官方 `https://api.deepseek.com/v1`（OpenAI 形状） | 是 |
| 内置 `deepseek-official` | Anthropic Messages | 学校 `.../v1`（OpenAI-only） | 是 |
| 自建 `westlake` | OpenAI（`api: openai-completions`） | 学校 `.../v1` | **否** |
| 自建任意 provider | OpenAI | 任意 OpenAI 网关 | 否 |
| 自建任意 provider | OpenAI | Anthropic 端点（`/anthropic`） | 是（**反向转译**） |

Claude Code 与 WorkBuddy 本身就说 Anthropic Messages，官方端点也是 Anthropic，所以官方不需要转译；只有把它们指向「只收 OpenAI」的网关时才需要。

**转译是自动的**：默认按「provider 协议 vs 端点协议」判断，不匹配就自动开启（两个方向都支持：Anthropic → OpenAI，以及 OpenAI → Anthropic），匹配就关闭。界面上还有「强制开启 / 强制关闭」两档，用于 URL 判断不出来时的人工覆盖；判断不出来时默认保持关闭，并说明原因。

旧配置里打开过的转译开关会在启动时迁移成「自动」，所以升级后不会继续带着一个多余的转换层；显式关闭过的保持关闭。

### 转译能做什么、不能做什么（P-311）

转译层按一张**能力表**工作（`src/protocols.js`），而不是遇到不认识的块就跳过。每一行都是 `native / converted / degraded / unsupported / ignored` 之一：

- **能忠实转的**：文本、system、图片（base64 与 URL 双向）、工具定义与工具调用、工具结果（文本）、`tool_choice`、`max_tokens`、停用词。
- **有损但保留内容的**：`is_error` 没有对应字段，转成正文前的 `[tool_error]` 前缀；`thinking` / `redacted_thinking` 丢弃（正文不受影响）；`json_schema` 只能写成文字提示；`disable_parallel_tool_use` 无法强制。
- **没有等价物、直接 400 的**：`document`（PDF 块）、Anthropic 侧的工具执行记录（`server_tool_use` / `web_search_tool_result`）、`tool_result` 里的图片、OpenAI 的 `input_audio` / `file` / `n>1`、以及工具参数不是合法 JSON 的 `tool_calls`。
- **只忽略不报的**：`cache_control`、`metadata`、`logprobs`。前两个只影响计费与延迟，`logprobs` 是采样细节；都不参与语义，因此既不拦也不发警告。

这四类是**按「会不会丢内容」分的摘要，不是穷尽清单**：表里还有 `citations`（引用标注丢弃并警告）、`reasoning_content`、`thinking` 的预算参数、`parallel_tool_calls`、`stop_sequences` 等行。逐行的权威状态以 `/{令牌}/capabilities` 返回的为准；`test/capability-coverage.test.js` 会核对「表里每一行都能在测试里找到证据」，新增一行却没人测过会直接红。

**错误不会被悄悄吞掉**：预检在转发**之前**完成，400 的响应体里 `error.detail` 会指出具体位置（例如 `messages[0].content[1]`），上游一个字节都收不到。降级项写进响应头 `x-icolink-warnings`（逗号分隔的 code）；流式响应还会补 `: icolink-warning <code>` 注释行（SSE 注释会被客户端忽略，不破坏解析）。

**上游错误按对端的词汇表返回**：转发到 OpenAI 时，401 → `authentication_error`、429 → `rate_limit_error`、529 → `overloaded_error`；反向则给 OpenAI 的类型。上游的 `retry-after` 原样带回，错误正文保留上游原话（JSON 取 `message`，HTML 截断）。

**想知道这台机器上的转译支持什么**：`GET http://127.0.0.1:<端口>/<令牌>/capabilities` 返回完整能力表（令牌在转换层启动后才存在，界面里不显示）。

## 附件

两个入口，走同一条上传链路：`附件` 按钮、直接把文件/文件夹拖进窗口。

`附件` 按钮点开是二选一（选择文件 / 选择文件夹），因为浏览器的两个选择器互斥：
`multiple` 只能选文件，`webkitdirectory` 只能选目录，没有一种能同时选两者。
并排摆两个同权重的按钮会让人以为「附件」和「文件夹」是两件事，其实是一件事。

- 落点固定为 `<工作目录>/.icolink/uploads/<时间戳>/`。放在工作目录内是因为 Harness 的
  cwd 就是它，文件才能被相对路径直接读到；放别处还得绕 `--add-dir`。
- 单次请求上限 64 MB、最多 64 个文件，超出部分计入 `skipped` 并提示，不会静默丢。
- 文件名只取叶子名，再做净化：`../` 穿越、Windows 保留设备名（`CON` / `LPT1`）、
  结尾的点和空格、控制字符全部处理掉；同名冲突加序号，不覆盖。
- 上传成功后把**磁盘路径**拼在指令末尾，让 Harness 自己按路径读。把 PDF/ZIP 的内容
  塞进提示词只会得到一堆乱码，还白占上下文。
- 但 docx / xlsx / pptx / pdf 按路径也读不出东西：前三个是 ZIP 包，pdf 是压缩流，
  只会按文本读文件的工具（dsh 的 fs 就是这类）拿到的全是二进制。所以落盘那一刻会顺手
  抽一份纯文本出来，写在原文件旁边（`<原名>.extracted.txt`），并在附件 chip 上标「已转文本」。
  指令里会同时给出两个路径。
- 抽不出来就**不写**：一份假的「纯文本」比没有更糟，模型会基于它编答案。宁可让用户
  看到「没抽出」，也别让他以为有内容。加密条目、扫描件、CID 编码字体的 PDF 都属于这一类。
- 解析在独立线程里跑，主线程只等一条消息。原因很实际：ZIP/PDF 解压是同步 CPU 活，
  跑在主线程上时，一份构造过的 32 MB 文档能让整个服务在 `inflate` 期间完全停摆——
  这期间连「取消」都送不进来。线程化之后，卡住就 terminate。
- 三个预算是分开的：**解压**（单条 32 MB、累计 96 MB、压缩比 200、条目数 512）管内存，
  **单份解析** 8 秒管时间，**整批** 60 秒管一次上传的总时长。64 个附件各等满一次
  就是十几分钟，上传请求早该返回了。
- 要不要抽文本由**内容**决定，不由后缀决定：PDF 看 `%PDF-`，Office 文档看 ZIP
  中央目录里的 `word/document.xml` / `xl/workbook.xml` / `ppt/presentation.xml`。
  一个改名成 `.bin` 的 docx 仍然会被正确抽出；一个改名成 `.docx` 的纯文本不会
  被送进 OOXML 解析器。后缀只用来细分 `text/markdown` 与 `text/plain`。
- 每条附件都带一个 `textStatus`：`text`（本来就是文本）/ `extracted`（已抽出）/
  `unsupported`（图片、压缩包、未知二进制）/ `empty`（解析跑完但没有可信正文）/
  `timeout` / `crashed` / `busy` / `deadline` / `too_large` / `write_failed`。
  **任何一种都不影响附件本身落盘**——上传成功与「能不能读出字」是两件事，
  不该被合成一个成败。
- 元数据一起返回：`mediaType`、`sha256`（超过 16 MB 的文件不计算，标
  `hashSkipped`）、`extractorVersion`、`textChars`。相同内容的两份附件会被
  标成 `duplicateOf`，而不是两条互不相干的记录。
- 点附件 chip 可以看预览：类型、大小、解析状态与分页正文（P-306）。

## v1.2（1.2.0-beta）：协作执行内核

版本号是 `1.2.0-beta`：十二项功能都已完成，并已在真实 CLI（WorkBuddy + DeepSeek Harness）
上跑过四种协作模式；失败路径另做了六类场景验证。稳定版用户不会被推到这里，beta 用户可以正常收到。

**相比 v1.0，多了什么：**

- **从「一次问答」到「一张任务图」**：主管拆出的任务带依赖、执行者、复核与重试策略，能校验环与缺失依赖；执行过程可暂停、可取消、可预算。
- **从「固定轮转」到「按能力分配」**：有任务要求、执行者画像与分配理由，冲突时可以先看理由再决定。
- **从「失败就重来」到「分类 → 重试 / 换人 / 复核 / 交给人」**：限流才重试，鉴权与余额不重试；复核不让执行者审自己；复核耗尽会阻断下游并标 `needsHuman`。
- **从「对话历史」到「可续跑、可分支的运行记录」**：索引 + 分文件、原子写入、v1 自动迁移；历史运行可以续跑（只补没做完的）或分支（换参数重来），原运行只读。
- **从「看不到产出」到「产物有归属」**：每个文件能回到任务、步骤与执行者，共享文件有标记；运行记录里保留来源追踪。

这一版把「靠 Prompt 协调」换成了可检查的基础设施。十二项都落在运行时里，不是文档：

- **任务依赖图（O-201/202）**：主管输出带依赖的任务图，校验环、缺失依赖与执行者；非法规划只修正一次，仍失败就**停下并展示具体错误**（不再自动退化为广播）。
- **能力分配（O-203/204/205）**：按 Harness 能力画像筛选与排序，只有「明确声明不支持」才淘汰；未知不淘汰、只降权。能力画像可做**三级自检**（参数 / 启动 / 真跑一次），三级都过才标记为已验证。
- **失败恢复与复核（O-206/207/208）**：白名单重试、备用执行者、独立复核（不允许自我审查）、修改上限后标 `needsHuman` 并阻断下游；质量检查先跑规则，模型评分只作附加信息。
- **知识、预算与来源（O-209/210/211/212）**：结构化知识条目可引用、可人工核验；预算覆盖时长/轮数/Agent/输出/并发，超限时停止、等授权或降级；上游成果按 Harness 的上下文预算组装（引用优先、去重、摘要留痕）；每个任务图与质量报告都写进运行记录，汇总按任务编号标注来源。

超限的「等授权」在三个入口都能处置：界面上的按钮、`icolink budget <runId> --grant`、MCP 的 `icolink_decide_budget`。

## 界面上的新入口

跑完一次之后，工具栏会按情况出现三个按钮：

- **产出**：列出这次运行写过的文件，标出任务、执行者与「共享」；一个文件一行，不按任务重复。
- **续跑**（有任务图时）：先预演「复用几个、重跑几个」，确认后才执行；已完成的任务不重跑。
  预演时还会**核对成果文件还在不在**：产出被删掉的已完成任务会降级成「重新执行」，
  部分缺失的文件从材料清单里移除并在运行说明里写清楚。
- **分支**：改指令或协作模式另起一支，原运行保持只读。分支默认**另开一个工作区**
  （`<父工作区>/.icolink/branches/<id>/`，只按成果清单复制文件），不再和父运行写同一个目录。

失败时，错误框在原始报文下会多一行可操作说明（例如「鉴权失败：检查这个 Harness 的密钥或登录状态」）。

## 已知限制

- **单步与汇总输出上限 2 MB**：内存、一次性写入与落盘共用同一个上限（以前落盘只留 6000 字符、一次性写入还有一道 40 万字截断，界面刷新、续跑、导出读到的都是截断版）。**界面**一次最多渲染 40 万字符（`MAX_RENDER`），需要完整内容时用 `icolink run` 或导出；整库另有 64 MiB 预算与保留策略兜底。
- **取消粒度**：取消会杀掉整棵进程树（Windows 走 `taskkill /T /F`）；已经写进会话文件的产出保留。
- **PATH 探测**：只认启动进程时的 PATH；从桌面图标启动拿不到交互式 shell 的 PATH，此时用绝对路径配置。
- **无并发隔离**：同一 harness 被多个运行同时调用时，取决于该 CLI 自身是否支持；icolink 只限制总并发数。
- **静态扫描边界**：wrasse 不覆盖运行时行为，因此命令拼接、取消、超时这些路径是人工复核的，不是机器保证的。
- **体积**：桌面外壳约 350 MB，其中 Electron 运行时占绝大部分；这是使用 icolink 的前提，没有更轻的形态。
- **知识空间只在内存**：运行结束后可查（保留最近 20 次），进程重启即消失；跨运行复用要等 v1.3 的共享工作空间。
- **预算的 Token 与费用是「未知」**：多数 CLI 不回报用量。icolink 不会按字符数估一个数当真，界面会明确显示未知。
- **未必能阻止重复写文件**：外部 CLI 的写操作无法拦截；重试时会把「上一轮已产出的文件」列给执行者，并标注并发窗口内可能共享的文件（`shared`）。
- **产物索引不是账本**：桌面端、CLI、MCP 可能同时写 `artifacts/index.json`，写入前会重读合并，但「读—合并—写」之间仍有窗口；丢一条元数据可以由运行记录重建。清理索引不会删除工作区里的文件。
- **预览的路径检查有 TOCTOU 窗口**：POSIX 上读取带 `O_NOFOLLOW`，并在 open 后用 dev/ino 复核；Windows 没有 `O_NOFOLLOW`，只能保证「检查那一刻」路径合法。它不是系统级沙箱（A-407 才做那件事）。
- **硬链接不在防护范围**：工作区里的一个硬链接指向区外 inode 时，`lstat` 仍是普通文件、`realpath` 也在根内，预览读到的就是同一份 inode。要彻底挡住需要平台特定手段（Linux 的 `/proc/self/fd` 复核）或一律拒绝 `nlink > 1`，两者都会误伤合法用法，因此明确记为未覆盖。
- **配置的授权根在保存时会落成真实路径**：产物层拒绝对链接根授权（否则把根换成指向 home 的 junction 就等于扩大授权），所以设置保存时会把链接解析成真实目录；运行期间真实目录被换成链接仍会被拒绝。
- **大文件不参与重复识别**：超过 16 MB 的产物只记 `hashSkipped`，不算 sha256；这是为了让打开产出面板不被一次全盘哈希拖住。
- **统计仍受保留策略限制**：`/api/stats` 会读磁盘上保留的全部运行记录（不再只看内存），但超过「历史保留条数」（默认 40，可调到 500）的旧记录不再参与统计，并会按策略清理；个别删不掉的文件会保留到下次重试，不会被索引「假装删掉」。界面会把「读到几条 / 保留上限 / 是否降级」一并显示。
- **项目不是系统级隔离**：项目只约束 icolink 自己启动进程时的 cwd 与可见文件范围；同一用户下的其他进程仍能直接读文件。项目配置（`projects.json`）多进程写入时最后一份生效——它是手工配置，不是账本。
- **导出的二进制不脱敏**：文本会被扫描并替换凭据，图片/压缩包保持原字节；因此对明显是凭据的文件名直接跳过。单个产物上限 32 MB、整包 96 MB，超出部分写进 `manifest.json` 的 `skipped`。
- **冻结快照不会跟随文件变化**：工作空间冻结后，文件被删除或改写都不会改变快照——这正可追溯的意义；点开正文时预览仍会重新校验路径，文件没了就是 404。
- **导出目录的创建不是原子操作**：逐级 `lstat` + `mkdir`，叶子位置被换成链接会失败（`mkdir` 返回 `EEXIST`），但两个 `mkdir` 之间父目录被换成 junction 时，可能先在根外留下空目录，最终 `authorizeCwd` 才发现并 403——不会回滚，因为回滚等于按对方给的路径删目录。Node 没有 `openat` 这类句柄相对创建，关不掉这个窗口。
- **Windows 上 `mode` 不是 ACL**：导出目录用 `0o700`、ZIP 用 `0o600`，在 POSIX 上有效；Windows 只影响只读属性，新建文件继承父目录 ACL。把导出目录选在共享目录时，同机其他用户可读——默认的 `~/.icolink/exports` 不是这种情况。
- **授权根在运行期被替换仍会跟随**：`authorizeCwd` 每次都重新 `realpath` 根，根（或其祖先）被换成 junction 后，新目标就成了根。项目路径有 `rootsFor` 复核，全局根与数据目录没有；利用前提是攻击者已能写授权根的父目录，那时本机隔离已经失守（A-407 之前不声称这是沙箱）。
- **转译会丢思考块**：Anthropic 的 `thinking` / `redacted_thinking` 没有 OpenAI 等价物，Anthropic → OpenAI 时被丢弃（正文保留，响应头有警告）。需要完整思维链的场景不要开转译。
- **转译的 token 用量不总是真实值**：上游在流里报了 `usage` 就用上游的；没报时 `output_tokens` 是按字符数估算的，只表示「产出了多少字」，不能拿去算钱。
- **转译不做文档与音频**：PDF 块、`input_audio`、OpenAI 的 `file` 分片一律 400，需要先抽出文本或转成图片再发。`response_format=json_schema` 只降级成文字提示，不保证结构。
- **转译层有资源上限**：请求体 8 MB、上游成功响应 16 MB、错误正文 64 KB、单条 SSE 行 2 MB、单个工具参数 1 MB、一次最多 64 个工具调用、工具参数合计 8 MB、非流客户端要攒的正文 8 MB。超过就明确报错（不会静默截断成半份内容）。

### v1.2 明确未完成的部分

这不是「忘记写」，是**还没做到**。列出来是为了不让文档比代码更乐观：

- **O-204 只做到三级自检**（参数存在 / CLI 能启动 / 真跑一次）。计划里的 stdin、流式输出、异常退出、取消、结构化输出、临时目录读写、网络能力都还没有各自独立的验证；`verified` 只代表这三关过了。
- **能力画像不完整**：模型发现、图片输入、并发与会话隔离特征还没进画像。缺的那几项在界面上显示为「未知」，不参与硬性筛选。
- **质量评估只有规则层**：模型评审的提示词与解析函数都在（`src/task-graph/quality.js`），但没有接进执行流程，运行记录里 `modelReview` 恒为 `null`。
- **知识空间没有管理界面**：`GET/POST /api/runs/:id/knowledge` 与人工核验逻辑可用，但没有可视化的条目列表、筛选与批量处置。
- **真实模型已验收（2026-12-08）**：`WorkBuddy` 与 `DeepSeek Harness` 两种真实 CLI 各跑 broadcast / relay / roundtable（1 轮）/ lead，**全部 `COMPLETED`**。这一轮抓到两处只有真模型才会暴露的问题，均已修复：① `expectedOutput` 写成结论（如「文本回复：OK」）时被当成文件名，误报「没有产出这些文件」；② WorkBuddy 的 Git Bash 提示混进了模型输出。
- **失败路径已按场景验过（2026-12-08）**：鉴权 / 限流 / 余额不足 / 超时 / 崩溃 / 取消，六条都用真实子进程跑过。结论：限流重试一次（共 2 次调用）、鉴权与余额不足不重试（各 1 次）、取消不参与失败分类。每一步的分类（`failure.kind / reason / retryable`）都会落盘，界面在原始报文下补一句可操作说明。分类优先读 stderr；没有 stderr 时只接受 1200 字以内的短输出——长正文里出现「429」是讨论，不是报错。
- **仍未覆盖**：真实网络抖动（需要可控的断网环境）、长任务的上下文退化、真实 429 的退避曲线。这三项无法用本地桩模拟出可信结论。
- **旧 `sessions.json` 迁移**：已在本机真实数据上完成（40 次运行 / 138 个步骤，输出 49,523 字全部保留），原文件字节级备份为 `sessions.json.v1.bak`。
- **dsh 有两层配置：provider 与它自己的凭据库。** 桌面端可能用自建 provider（如 `westlake`，读 `WESTLAKE_API_KEY`、指向学校网关），而 headless 的默认 provider 是 `deepseek-official`（读 `DEEPSEEK_API_KEY`、指向官方端点）。两边各读各的引用，于是会出现「dsh 自己正常、icolink 报 Invalid token」。
  现在 icolink 写模型 overlay 时**跟随 headless profile**：只声明了一个 provider 就用它；多个时选声明了当前模型的那一个；读不到才回落 `deepseek-official`。
- **dsh 的接口地址会真的写进选中的 provider**：以前只设 `DEEPSEEK_BASE_URL`，而自建 provider（如 `westlake`）不读这个变量，所以「填了地址却没生效」。现在生成 overlay 时会把地址写进该 provider 的 `baseURL`，并原样保留它声明的 `models` / `apiKeyEnv`（少写会让插件不激活）。
  想换官方 key：把 headless profile 的 provider 指向 `deepseek-official`（或删掉自建 provider），icolink 不会覆盖你的选择。
- **密钥检测只查库内引用是否互相打架**（`DEEPSEEK_API_KEY` 与 `WESTLAKE_API_KEY` 指向不同值），不比较「设置与库」——那是两条独立通道，可以合法地不同。
- **dsh 的密钥不在 icolink 里**：它读自己的 `~/.dsh/.credentials.yaml`。那份文件里有多个引用时，只改一处会出现「界面正常、一跑就 Invalid token」；现在会检测引用之间、以及引用与设置是否一致，不一致时状态显示「凭据不一致」。

## v1.3（1.3.0-beta）：可续跑的会话

- **会话存储分文件**（P-301）：`sessions.json` 只做索引，每条运行落在 `runs/<runId>.json`；只写变过的那条，fsync + rename，保留策略按条数与字节两个维度裁旧，v1 文件自动迁移并留备份。
- **续跑**（P-302）：先预演再执行。
  - 预演：`GET /api/runs/:id/resume-plan`，回答「复用几个、重跑几个」
  - 执行：`POST /api/runs/:id/resume` 或 `icolink resume <runId> [--with 甲,乙] [--note "…"]`
  - 已完成的任务不重跑，产出以「文件引用 + 摘要」注入下游；未完成的保留依赖顺序；新运行带 `parentRunId`，原运行只读。
  - **执行前核对成果**：预演阶段会 lstat 每个要复用的文件。全部失效的已完成任务降级为「重新执行」，依赖边随之恢复；
    部分失效的文件从材料清单里摘掉，缺失清单写进运行说明。这样下游不会拿到一条指向空气的路径。
    链接不算可用材料（目标随时可能被改写），目录与特殊文件也不算。
- **分支**（P-303）：在历史运行上改 Prompt / Harness / 协作模式 / 轮数，另起一支。
  - 入口：`POST /api/runs/:id/branch` 或 `icolink branch <runId> [--prompt "…"] [--with 甲,乙] [--mode lead] [--rounds 4]`
  - 父运行只读；新运行带 `parentRunId` 与 `branchOf.changes`（改了哪几项）
  - **默认独立工作区**：没指定 `cwd` 时，分支在 `<父工作区>/.icolink/branches/<id>/` 里跑，
    并按父运行的成果清单复制文件（单文件与总量都有上限，越界/缺失/符号链接/超预算一律跳过并计入运行说明）。
    显式给 `--cwd` 才按用户指定的目录跑，但不能与父运行相同（400 `branch_cwd_shared`，否则等于没隔离）。
  - **清理**：`icolink prune-branches [目录] [--keep 20] [--days 30]` 默认只列出候选，加 `--yes` 才删除：
    只动 `branch-` 命名、超过保留数且早于指定天数的目录，仍活跃的运行目录受保护。
  - 父运行若是续跑（`mode: resume`），分支会退回「有任务图用主管模式，否则广播」
- **产物管理**（P-304）：附件、任务产出与最终交付收进同一张表。
  - `artifacts/index.json` 只存元数据（类型、大小、sha256、归属、任务、执行者），
    文件仍留在用户的工作区；同一个文件被两次运行写到只有一条记录。
  - 内容相同的文件互相标 `duplicateOf`（超过 16 MB 的文件不算哈希，标 `hashSkipped`）。
  - 索引按 `artifactRetentionDays`（默认 30 天，0 = 永久）裁旧；**只删元数据，不删文件**。
  - 查询：`GET /api/artifacts?runId=…`、`GET /api/artifacts/:id`；
    运行产出按需登记：`GET /api/runs/:id/artifacts`（大小/mtime 没变不重复哈希）。
- **附件预处理**（P-305）：按内容识别类型，统一状态码，记录提取器版本；
  解析仍在 Worker 里跑（S-108），超时/崩溃只是状态，附件照常落盘。
- **附件内容预览**（P-306）：点附件 chip 或产出行打开预览——文件名、类型、大小、
  哈希、归属、任务、执行者、解析状态与分页正文。二进制不会硬解成乱码；
  抽取失败会说明原因（超时 / 扫描件 / 不支持的格式）。一次最多读 2 MB、
  一页 2 万字符。
- **成果导出**（P-307）：一次运行或一个项目打成 ZIP，六类内容可选：Markdown 报告、
  JSON、完整任务记录、输入材料引用、生成附件、知识条目。
  - 入口：`POST /api/runs/:id/export`、`POST /api/projects/:id/export`，或运行工具栏的「导出」
  - 文本导出前脱敏；`.env`、`id_rsa`、`*.pem` 这类明显是凭据的文件不打包，原因写进 `manifest.json`
  - 默认落在 `~/.icolink/exports/`；指定其他目录必须位于工作区内。同名文件不覆盖，冲突加序号
  - 目录不存在会逐级创建：只在授权根内建，遇符号链接直接拒绝（先授权最深的已存在祖先，
    再一级一级 `mkdir`，建完再复核一次真实路径）
  - ZIP 用 store 模式（不压缩），运行时仍然零依赖
- **共享工作空间**（P-308）：把任务状态、文件、各 Agent 成果、知识条目与黑板合成一份视图。
  - 入口：运行工具栏「工作空间」或 `GET /api/runs/:id/workspace`
  - 运行结束后第一次打开就**冻结**成 `workspaces/<runId>.json`，之后不再随文件变化；
    归档某条知识 / 某个文件只改 `archived` 标记，不改历史事实
  - MCP 的 `icolink_workspace_read` 读同一份视图，只给元数据；跨项目读取会被拒绝
- **多项目**（P-309）：每个项目有独立工作目录、文件范围、默认 Harness 与默认协作模式，
  历史按 `run.projectId` 筛。项目只能收窄全局工作区，不能借建项目扩大授权；
  归档只拒绝新运行，历史仍可查、可导出。
- **Agent 统计**（P-310）：侧栏「统计」按时间范围与当前项目汇总真实运行记录：
  任务成功率、平均单步耗时、超时比例、重试、复核通过率、按 Harness / 任务类型比较。
  **分母为 0 的指标显示「未知」**；token 与费用没有数据时不估算。
- **协议转译**（P-311）：Anthropic Messages ⇄ OpenAI Chat Completions 双向转换有了明确的能力表：
  `native / converted / degraded / unsupported / ignored` 五档，每项写明「怎么转、丢什么、为什么必须报错」。
  - 转发前预检：不支持的块（文档、音频、`server_tool_use`、`n>1` 等）一律 400，
    `error.detail` 指到 `messages[0].content[1]` 这样的具体位置，上游一个字节都收不到。
  - 降级项写 `x-icolink-warnings` 响应头；流式响应开始后才发现的问题补 `: icolink-warning <code>` 注释。
  - 反向流式工具参数改为在 `content_block_stop` 校验后一次性发出；坏 JSON、参数没收齐都明确报错，
    不再退回空对象。`GET /{token}/capabilities` 返回同一份能力表。
- **网络行为**（P-312）：`src/network.js` 是唯一台账，区分本机通信、icolink 主动外发与 CLI 自己的出网；
  设置页与 README 同源，测试对着代码里的每个请求调用点核对，新请求不登记就红。
  README 另有「隐私」一节，交代哪些数据只留本机、哪些请求会外发、密钥怎么用。

## 发布检查清单

**只更新源码不算升级。** 改过数据格式的版本尤其如此：安装版没重建时，快捷方式打开的还是旧程序，它会用旧格式写回新数据（v1.2.0-beta 发过一次这样的事故，40 条记录被写成空壳，靠 `runs/` 与备份才救回来）。

发一版至少走完这些：

1. `npm test`（Node 22 与 24 各跑一遍，0 失败）
2. 改版本号——只有 `package.json` 一处，`package-lock.json` 跟着更
3. **动过数据格式的，先用真实数据的副本演练迁移**，确认 `sessions.json.v1.bak` 字节与原件一致
4. `node scripts/package-app.mjs` 重建安装目录（增量，不动 Electron 运行时）
5. `npm run shortcut`（快捷方式已指向安装目录时可跳过）
6. `npm run doctor`——**源码指纹与已装指纹必须一致**，快捷方式指向正确
7. 真机跑一次四种模式，确认历史能打开、产出能读到
8. 打标签 + 写 GitHub Release；预发布要标 `prerelease: true`

第 6 步是这条清单里最容易被跳过、也最容易出事的一步：它证明「双击打开的那个程序」就是刚测过的代码。

## 目录结构

```
desktop/main.js       桌面应用主进程：内嵌服务、窗口、单实例、窗口状态、--write-shortcut
desktop/mode.js       启动分流：写快捷方式 / 交棒给已有实例 / 正常启动（单独成文件是为了能测）
desktop/shortcut.js   写 .lnk（交给系统 IShellLink），也是快捷方式的自修入口
desktop/preload.cjs   给界面的最小桥：最小化/最大化/关闭，只此四项
bin/icolink.js        CLI 入口：app / list / run / mcp / mcp-clients
start.cmd             双击启动：有成品开成品，有 Electron 开 Electron，都没有就提示安装
scripts/install-layout.mjs    安装落点的唯一一份定义，两个脚本共用
scripts/install-shortcut.mjs  生成图标，然后让已安装的成品把自己挂到桌面上
scripts/package-app.mjs       装到 %LOCALAPPDATA%\Programs\icolink（增量，不重写 exe）
scripts/app-fingerprint.mjs   源码与安装产物的内容指纹（打包时写入，诊断时比对）
scripts/doctor.mjs            只读诊断：桌面快捷方式跑的是不是当前源码
scripts/check-no-secrets.mjs  CI 用：扫已跟踪文件里有没有真的凭据
.github/workflows/ci.yml      三平台测试、依赖漏洞检查、凭据检查
src/server.js         HTTP 服务、路由、令牌校验、NDJSON 流
src/orchestrator.js   四种协作模式的编排
src/runner.js         子进程执行、超时、取消、输出上限
src/parsers.js        结构化输出（stream-json）解析，区分正文与 subagent
src/board.js          共享黑板：登记、增量落盘、合并稿、快照
src/registry.js       内置预设与 PATH 探测
src/models.js         按预设声明读取各 CLI 当前可选的模型清单（help / list，带缓存）
src/uploads.js        multipart 附件解析、文件名净化、落盘到 <cwd>/.icolink/uploads
src/attachments.js    附件预处理：内容识别 + 统一状态 + 提取器版本
src/projects.js       多项目：工作目录、文件范围、默认值、归档；只能收窄全局根
src/workspace.js      共享工作空间：任务/文件/成果/知识聚合，结束后冻结
src/export.js         成果导出：零依赖 ZIP、报告、脱敏、防覆盖
src/stats.js          Agent 统计：真实记录聚合，未知值不编造
src/artifacts/        产物索引（P-304/P-306）
  metadata.js         内容识别、sha256、产物 id
  registry.js         artifacts/index.json 的原子读写、合并、裁剪
  validation.js       路径 lstat/realpath/归属校验与记录清洗
  storage.js          正文分页读取（字节与字符双上限）
  manager.js          统一入口：登记、按需索引、预览、保留策略
src/extract.js        零依赖的 docx/xlsx/pptx/pdf 取文本，带解压预算
src/extract-pool.js   抽取的调度层：并发上限、超时终止、线程崩溃隔离
src/extract-worker.js 抽取线程的入口（阶段与结果的消息协议）
src/config.js         配置读写与所有输入的校验
src/appinfo.js        版本号的唯一来源：读 package.json，供服务、MCP、界面共用
src/update.js         检查 GitHub Releases、校验与暂存、备份回滚后覆盖
src/bridge.js         本机协议转译：Anthropic Messages ⇄ OpenAI Chat Completions
src/protocols.js      转译协议模型：能力表、请求预检、上游错误映射
src/workflows/        工作流模板：模型与校验（schema.js）、存储（store.js）
src/store.js          运行状态与落盘
src/security.js       Host/Origin/路径白名单/安全响应头
src/mcp.js            MCP stdio server：传输、身份、审计装配
src/mcp-tools.js      MCP 工具的 schema 与执行（异步 dispatch、事件游标、取消）
src/mcp-permissions.js MCP 客户端权限模型与审计
src/mcp-idempotency.js MCP 提交的幂等键（落盘、TTL、内容指纹）
public/               界面（原生 HTML/CSS/JS，无构建步骤）
  app.js              全部交互逻辑
  i18n.js             中文原文当键 + EN 映射表，t() 与 localizeDom()
  theme.js            <head> 里同步执行：首帧就把 data-theme 落好
  styles.css          设计令牌（明暗各一套）与所有样式
test/                 配置层、编排层与转译层回归测试，`npm test`（node --test）
docs/                 README 用的界面截图
```

## 桌面快捷方式

```bash
npm run build       # 打包 + 写桌面上的 icolink.lnk
npm run package     # 只装到 %LOCALAPPDATA%\Programs\icolink
npm run shortcut    # 只生成图标并写桌面上的 icolink.lnk
```

`icolink.lnk` 指向 `%LOCALAPPDATA%\Programs\icolink\icolink.exe`，工作目录取 exe 所在目录。**没有装成品时脚本会直接报错，不会拿 `node_modules/electron/dist/electron.exe` 凑一个**：那样写出来的快捷方式不带应用路径，双击加载的是 Electron 自带的默认应用，而且目标还在项目目录里——一个看着成功、双击无反应的假货，比报错更难查。

**成品不能装在项目目录里。** 工作区这棵树被宿主的进程创建策略管着，从里面启动的可执行文件会被直接掐掉——`0x80000003`（`STATUS_BREAKPOINT`），连一行 JS 都没跑到，界面上看到的是「双击毫无反应」或者被 SmartScreen 拦一道。同一份二进制拷到用户目录就活得好好的，所以 `npm run package` 的默认落点不在 `dist/` 下面。要换地方用 `--out`。

快捷方式被删了、指错了位置、或者整个目录搬了家，跑一次

```bash
"%LOCALAPPDATA%\Programs\icolink\icolink.exe" --write-shortcut
```

就修回来了：不需要 Node，不需要 `node_modules`，也不需要联网。这条路径先于单实例锁，应用正开着也能执行。

图标是脚本按字节画出来的（32×32、4×4 超采样），快捷方式则交给 Electron 的 `shell.writeShortcutLink`（`desktop/shortcut.js`）——它底下就是系统的 `IShellLink`。这里踩过一个坑：`.lnk` 只写 `LinkInfo` 的话，字节层面合法、也能解析出目标路径，但 Windows 执行时还要一个 `LinkTargetIDList`（逐级路径的二进制编码），缺了就被当成「没有关联程序的文件」，双击毫无反应。所以不要试图手拼 `.lnk`，也没法用外部脚本替应用代劳——打包之后 Electron 只认 `resources/app`，外部的应用目录不会被加载。

「快捷方式指错」和「装的代码是旧的」是两件不同的事：前者双击可能毫无反应或者开在别处；后者窗口和界面一切正常，只是你新加的东西不在里面——这才更像「功能找不到」。`npm run doctor` 两项都查：先读 `.lnk` 的字节确认它指向本安装目录的 exe，再比对源码与安装目录的内容指纹。
