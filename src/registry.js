/* eslint-disable max-lines -- 内置预设表与安装探测逻辑必须同文件：预设里声明的安装根/入口与 materialize 的解析规则是一体契约，拆开会让两处漂移。 */
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  opendirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROBE_ERRORS } from './capabilities.js';
import {
  buildInstallHints,
  defaultScanRoots,
  detectFixedDriveLettersAsync,
  scanMachineDirectories,
} from './install-scan.js';
import { clearSearchPathCache, findExecutable, searchPath, withSearchPath } from './path-env.js';
import { dshProviderSelection, listProviders, readBoundedRegularFile } from './dsh-profile.js';
import { BASE_ENV_NAMES, compareVersionDesc } from './util.js';
const IS_WIN = process.platform === 'win32';

// 版本探测输出里出现这些字样，说明命令只是个壳、本体并没装。
// 注意不要收「No such file / ENOENT」：macOS 上 npm 装的 CLI 是
// `#!/usr/bin/env node` 脚本，GUI 进程 PATH 缺少 node 时会打印
// `env: 'node': No such file or directory`——那是运行时缺失（自检失败），
// 不是没装；以前把这个也当「占位启动器」会直接把已安装的 CLI 判成未安装。
const LOOKS_UNINSTALLED = /(?:was not found|not recognized|command not found|is not installed)/i;

const DEFAULT_RUNTIME = {
  electron: Boolean(process.versions.electron),
  execPath: process.execPath,
  isWin: IS_WIN,
};

/**
 * 跑子进程前的环境补丁。
 *
 * 打包后的 `process.execPath` 是 icolink.exe 本身，dev 下是 electron.exe。
 * 拿它去跑 CLI 的 node 入口时，不显式进 node 模式就会被当成「再开一个应用」：
 * 单实例锁把启动交棒给已开着的窗口，子进程立刻退出且没有任何输出。自检、跑任务
 * 两条路都记得关这个开关，只有「读模型清单」忘了，表现就是详情页永远显示
 * 「没读到模型清单」——偏偏那里最需要清单。
 *
 * runtime 只是给测试留的注入点，默认取当前进程的真实值。
 */
export function runAsNodeEnv(command, env = {}, runtime = DEFAULT_RUNTIME) {
  const sameBinary =
    command === runtime.execPath ||
    (runtime.isWin && String(command).toLowerCase() === String(runtime.execPath).toLowerCase());
  if (runtime.electron && sameBinary) return { ...env, ELECTRON_RUN_AS_NODE: '1' };
  return { ...env };
}

export const MODES = [
  {
    id: 'broadcast',
    name: '广播',
    hint: '同一指令同时发给所有 Harness，各自独立作答。',
  },
  {
    id: 'roundtable',
    name: '圆桌',
    hint: '多轮互评：每轮逐点回应别人上一轮的发言，全员给出 [共识] 就提前结束。',
  },
  {
    id: 'relay',
    name: '接力',
    hint: '按列表顺序传递，后一位看到前一位的产出并继续推进。',
  },
  {
    id: 'lead',
    name: '主管',
    hint: '由主管拆解任务并派活，其余 Harness 执行，最后统一汇总。',
  },
];

/** 旧版本把「讨论」单独列过一个模式，语义已经并进圆桌，这里做向后兼容。 */
const MODE_ALIASES = { discuss: 'roundtable' };

export function normalizeMode(id) {
  const key = String(id || '').trim();
  return MODE_ALIASES[key] || key;
}

/**
 * 内置预设。
 *
 * promptTransport:
 *   argv  —— 指令作为命令行参数传入（原生 exe 的默认方式）
 *   stdin —— 指令走标准输入（Windows 的 .cmd/.bat 只能这样，见 runner.js）
 *
 * streamFormat:
 *   plain       —— 逐字透传
 *   claude-json —— 逐行 JSON（stream-json），保留可读文本与思考过程（think 流，
 *                  与正文分开）、丢弃工具噪声，并把 parent_tool_use_id 非空的块
 *                  识别为 subagent 产出
 * thinkingFormat:
 *   dsh-stderr  —— 思考过程写在 stderr，用独立解析器切到 think 流（DSH）
 *
 * auth:
 *   env    —— 需要一组 API Key，值存在本机配置文件里，界面只显示是否已配置
 *   login  —— 账号授权（OAuth / 设备码），可以在本机终端里完成；
 *              credentialPaths 是几个常见的登录凭据落盘位置，命中即可认为已登录。
 *              但不少 CLI 根本不需要账号登录：填了 envKeys 里的 API Key 环境变量，
 *              或者在 configChecks 命中的自有配置文件里配好自定义供应商，同样能用。
 *              三者都不命中时状态是 unknown（可能只是换了存储方式），只做提示、不阻断。
 *   envKeys —— 这个 CLI 认的 API Key 环境变量名：既用于只读识别（环境变量里已有、
 *              或在 icolink 里填了），也用于运行时的可选注入；不填就完全沿用 CLI 自己的配置。
 *   configChecks —— 只读检查 CLI 自己的配置文件：[{ file, pattern }]，命中即视为
 *              已有可用配置（自定义供应商 / 本地保存的 API Key），不提示待登录。
 *   loginArgs —— 打开登录终端时传给 CLI 的参数，例如 codex 的 `login`
 */
export const PRESETS = [
  {
    id: 'claude',
    name: 'Claude Code',
    monogram: 'CL',
    command: 'claude',
    args: ['-p', '{prompt}'],
    versionArgs: ['--version'],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // Claude Code 官方支持的端点与模型变量，用于接自建网关或兼容实现。
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    // 地址怎么生效：env 表示 CLI 自己读这个环境变量；provider-overlay 表示它
    // 只认配置里的 provider.baseURL，必须由 runner 写进 overlay。
    baseUrlVia: 'env',
    modelEnv: 'ANTHROPIC_MODEL',
    // 它说的是 Anthropic Messages，网关那面不通时可以改走本机转译（见 bridge.js）。
    wire: 'anthropic',
    auth: {
      mode: 'login',
      credentialPaths: ['~/.claude/.credentials.json', '~/.claude.json'],
      envKeys: ['ANTHROPIC_API_KEY'],
      // 不登录账号也能用：settings.json 里配了 API Key（env 段）或 apiKeyHelper 时
      // CLI 直接用这份，不需要 OAuth 记录。
      configChecks: [
        {
          file: '~/.claude/settings.json',
          pattern: /"(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)"\s*:\s*"[^"]+"|"apiKeyHelper"\s*:\s*"[^"]+"/,
        },
      ],
      hint: '在终端里运行 claude，按提示用 Anthropic 账号完成授权；也可以直接配 ANTHROPIC_API_KEY（或接口地址 + 兼容网关）。',
    },
    note: 'Anthropic Claude Code 打印模式',
  },
  {
    id: 'codex',
    name: 'Codex',
    monogram: 'CX',
    command: 'codex',
    // `codex exec` 在非 Git 目录会直接拒绝运行（exit 1：「Not inside a trusted
    // directory and --skip-git-repo-check was not specified」）。icolink 的工作目录
    // 允许是任意文件夹，默认带上这个开关；旧配置覆盖过 args 的由 runner 的
    // ensureFlags 自动补上。
    args: ['exec', '--skip-git-repo-check', '{prompt}'],
    ensureFlags: ['--skip-git-repo-check'],
    versionArgs: ['--version'],
    // 能力开关（--json / --sandbox / --model）挂在 exec 子命令下，
    // 顶层 `codex --help` 看不到它们，必须问对地方。
    helpArgs: ['exec', '--help'],
    // 桌面版内置 CLI 不进 PATH，只能按安装位置定位：
    // - Windows：应用商店的 OpenAI.Codex 包放在 %LOCALAPPDATA%\OpenAI\Codex\bin\<构建哈希>\；
    // - macOS：ChatGPT.app（Codex 桌面端，bundle id com.openai.codex）与旧
    //   Codex.app 把 CLI 放在 Contents/Resources 下，只对应用自己启动的进程
    //   注入 PATH，Finder / 终端里 `which codex` 找不到。入口随版本换过位置
    //   （codex-cli/bin/codex、嵌套的 CodexCLI.app、旧的 Resources/codex），
    //   全部列出来；没找到时仍按普通命令（PATH 里的 npm / Homebrew / 独立安装）
    //   探测。
    installRoots: [
      { path: '%LOCALAPPDATA%/OpenAI/Codex', platforms: ['win32'] },
      { path: '/Applications/ChatGPT.app', platforms: ['darwin'] },
      { path: '~/Applications/ChatGPT.app', platforms: ['darwin'] },
      { path: '/Applications/Codex.app', platforms: ['darwin'] },
      { path: '~/Applications/Codex.app', platforms: ['darwin'] },
    ],
    entryCandidates: [
      {
        path: 'bin/*/codex.exe',
        platforms: ['win32'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
      {
        path: 'Contents/Resources/codex-cli/bin/codex',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
      {
        path: 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
      {
        path: 'Contents/Resources/CodexCLI.app/Contents/MacOS/codex',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
      {
        path: 'Contents/Resources/codex-cli/codex-path/codex',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
      {
        path: 'Contents/Resources/codex',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['exec', '--skip-git-repo-check', '{prompt}'],
      },
    ],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // 只在 Codex 自己运行时透传 CODEX_HOME（自定义配置根，默认 ~/.codex）：
    // 从终端启动 icolink 时用户可能设了它，不给 Codex 会看到两份不同登录态。
    // 不放进全局 BASE_ENV_NAMES，避免其它 Harness 子进程拿到 Codex 凭据目录路径；
    // probeEnvPassthrough 只用于 --version / --help / 登录终端这些只读探测。
    envPassthrough: ['CODEX_HOME'],
    probeEnvPassthrough: ['CODEX_HOME'],
    // 模型按次覆盖：`codex exec -m <model>`（exec --help 里核对过）。不选模型时
    // 不加这个参数，完全沿用 config.toml 里自己的 model。
    modelArgs: ['-m', '{model}'],
    // 内置 OpenAI provider 的地址可以用 OPENAI_BASE_URL 覆盖；自定义 provider
    // （[model_providers.*]）的地址仍写在它自己的 config.toml 里。
    baseUrlEnv: 'OPENAI_BASE_URL',
    baseUrlVia: 'env',
    auth: {
      mode: 'login',
      // CODEX_HOME 是官方支持的自定义配置根。auth 里统一用 %CODEX_HOME% 占位：
      // 设置了这个变量就只看该目录；没设置/为空才回落到默认的 ~/.codex，
      // 不再把两者做并集（旧 ~/.codex 残留会在 CODEX_HOME 鉴权失败时误报已就绪）。
      homeEnv: 'CODEX_HOME',
      homeDefault: '~/.codex',
      credentialPaths: ['%CODEX_HOME%/auth.json'],
      envKeys: ['OPENAI_API_KEY'],
      // 不登录账号也能用：自定义供应商（model_provider / [model_providers.*] /
      // openai_base_url）或 bearer token 写进 config.toml 就是完整的一套配置。
      configChecks: [
        {
          file: '%CODEX_HOME%/config.toml',
          pattern: /^\s*openai_base_url\s*=\s*["'][^"']+["']/m,
        },
        {
          file: '%CODEX_HOME%/config.toml',
          pattern: /^\s*experimental_bearer_token\s*=\s*["'][^"']+["']/m,
        },
        {
          file: '%CODEX_HOME%/config.toml',
          pattern: /^\s*model_provider\s*=\s*["'](?!openai["'])[^"']+["']/m,
        },
        {
          file: '%CODEX_HOME%/config.toml',
          pattern: /^\s*\[model_providers\.(?!openai[\].])[^\]\s]+\]/m,
        },
      ],
      loginArgs: ['login'],
      hint: '运行 codex login，用 ChatGPT 账号完成授权；也可以在 config.toml 配自定义供应商，或填 OPENAI_API_KEY，都不需要账号登录。',
    },
    note: 'OpenAI Codex CLI 非交互执行',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    monogram: 'GM',
    command: 'gemini',
    args: ['-p', '{prompt}'],
    versionArgs: ['--version'],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // GEMINI_MODEL 是官方文档里的默认模型变量；GOOGLE_GEMINI_BASE_URL 在
    // GEMINI_API_KEY 认证方式下覆盖 Gemini API 的根地址（Google GenAI SDK 读它）。
    modelEnv: 'GEMINI_MODEL',
    baseUrlEnv: 'GOOGLE_GEMINI_BASE_URL',
    baseUrlVia: 'env',
    auth: {
      mode: 'login',
      credentialPaths: ['~/.gemini/oauth_creds.json'],
      envKeys: ['GEMINI_API_KEY'],
      // 它的 .env / settings.json 里已经放了 API Key 也算可用；没有 OAuth 记录
      // 不代表它不能用。
      // 官方文档：项目 .env 向上找不到时回落 ~/.env（家目录）。
      configChecks: [
        { file: '~/.gemini/.env', pattern: /^\s*GEMINI_API_KEY\s*=\s*\S+/m },
        { file: '~/.env', pattern: /^\s*GEMINI_API_KEY\s*=\s*\S+/m },
        { file: '~/.gemini/settings.json', pattern: /"(?:apiKey|GEMINI_API_KEY)"\s*:\s*"[^"]+"/ },
      ],
      hint: '运行 gemini，按提示用 Google 账号登录；也可以填 GEMINI_API_KEY（可配 GOOGLE_GEMINI_BASE_URL 走兼容网关）。',
    },
    note: 'Gemini CLI 单次提问',
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    monogram: 'CU',
    command: 'cursor-agent',
    args: ['-p', '{prompt}'],
    versionArgs: ['--version'],
    // Cursor CLI 的 Windows 原生安装（irm cursor.com/install?win32=true | iex）
    // 落在 %LOCALAPPDATA%\cursor-agent：根目录放 cursor-agent.exe / .cmd 启动器，
    // 版本目录在 versions\<版本>\ 下。安装器会把它加到用户 PATH，但 icolink 进程的
    // PATH 可能是旧的（装完没重启）。POSIX 装在 ~/.local/bin（已在搜索路径补全里）。
    installRoots: [{ path: '%LOCALAPPDATA%/cursor-agent', platforms: ['win32'] }],
    // 官方安装器根目录里的启动器随版本而异（.exe / .cmd / .ps1）：.exe 直接起；
    // .cmd 的版本探测走 probeInvocation（cmd.exe），运行时由 runner 经 cmd.exe 并
    // 强制 stdin 传指令（对 .cmd/.bat 的统一策略，与 npm 装的 CLI 相同）。
    entryCandidates: [
      {
        path: 'cursor-agent.exe',
        platforms: ['win32'],
        command: '{entry}',
        args: ['-p', '{prompt}'],
      },
      {
        path: 'cursor-agent.cmd',
        platforms: ['win32'],
        command: '{entry}',
        args: ['-p', '{prompt}'],
      },
    ],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // Cursor CLI 的 `--model` 按次覆盖模型；不选就不传，沿用它自己的默认。
    modelArgs: ['--model', '{model}'],
    auth: {
      mode: 'login',
      credentialPaths: ['~/.cursor/cli-config.json', '~/.local/share/cursor-agent'],
      envKeys: ['CURSOR_API_KEY'],
      loginArgs: ['login'],
      hint: '运行 cursor-agent login，按提示在浏览器里完成授权；也可以直接填 CURSOR_API_KEY（脚本 / CI 用的那条路）。',
    },
    note: 'Cursor 命令行 Agent',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    monogram: 'OC',
    command: 'opencode',
    // `run` 是非交互入口。v2 默认把会话和配置交给共享后台服务，环境变量要经
    // `--standalone` 起私有服务才拿得到（官方 CI 示例同款）：icolink 注入的
    // API Key 与临时环境变量都靠这一条传到真正发请求的进程。
    args: ['run', '--standalone', '{prompt}'],
    versionArgs: ['--version'],
    helpArgs: ['run', '--help'],
    // 官方安装脚本把二进制放在 ~/.opencode/bin（Windows 的 Git Bash 下是
    // opencode.exe）；npm 全局（@opencode/cli / opencode-ai）、Scoop shims、
    // Homebrew 由搜索路径补全覆盖。
    installRoots: [{ path: '~/.opencode', platforms: ['win32', 'darwin', 'linux'] }],
    entryCandidates: [
      {
        path: 'bin/opencode.exe',
        platforms: ['win32'],
        command: '{entry}',
        args: ['run', '--standalone', '{prompt}'],
      },
      {
        path: 'bin/opencode',
        platforms: ['darwin', 'linux'],
        command: '{entry}',
        args: ['run', '--standalone', '{prompt}'],
      },
    ],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // 模型名是 provider/model 形式，`opencode run --model` 按次指定；不选就沿用
    // opencode.json 里自己的 model。
    modelArgs: ['--model', '{model}'],
    // `opencode models` 一行一个 provider/model；不写死静态清单，读不到就退回手填。
    modelsFrom: {
      via: 'lines',
      args: ['models'],
      linePattern: /^([^\s/]+\/\S+)/,
      skipLines: 0,
      fallback: [],
    },
    auth: {
      mode: 'login',
      // v1 把凭据写在 auth.json；v2 存进 SQLite（opencode.db 只要跑过就会建，
      // 不能当凭据证据），旧 auth.json 在迁移时会被导入。
      credentialPaths: ['~/.local/share/opencode/auth.json'],
      envKeys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'],
      configChecks: [
        {
          file: '~/.config/opencode/opencode.json',
          jsonc: true,
          pattern: /"apiKey"\s*:\s*"(?!\{env:)[^"]+"/,
        },
        {
          file: '~/.config/opencode/opencode.jsonc',
          jsonc: true,
          pattern: /"apiKey"\s*:\s*"(?!\{env:)[^"]+"/,
        },
      ],
      loginArgs: ['auth', 'login'],
      hint: '运行 opencode auth login 选择提供商完成授权；也可以直接填提供商的 API Key（环境变量方式），或在 opencode.json 里配自定义供应商。',
    },
    note: 'OpenCode 非交互单轮运行',
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    monogram: 'QW',
    command: 'qwen',
    args: ['-p', '{prompt}'],
    versionArgs: ['--version'],
    promptTransport: 'argv',
    timeoutMs: 600000,
    // `qwen --model <name>` 是官方文档里的显式指定方式（不依赖 auth 类型）。
    modelArgs: ['--model', '{model}'],
    // 只靠环境变量走 OpenAI 兼容认证时认 OPENAI_API_KEY / OPENAI_BASE_URL；
    // provider 专属 key（QWENCLOUD_API_KEY 等）还得有 settings.json 里的
    // modelProviders 条目才会生效，那种情况由 configChecks 识别为已配置。
    baseUrlEnv: 'OPENAI_BASE_URL',
    baseUrlVia: 'env',
    auth: {
      mode: 'login',
      credentialPaths: ['~/.qwen/oauth_creds.json'],
      envKeys: ['OPENAI_API_KEY'],
      configChecks: [
        {
          file: '~/.qwen/settings.json',
          pattern: /"(?:OPENAI_API_KEY|OPENAI_BASE_URL|QWENCLOUD_API_KEY)"\s*:\s*"[^"]+"/,
        },
        // 官方文档：.env 搜索顺序 .qwen/.env → .env（向上）→ ~/.qwen/.env → ~/.env。
        { file: '~/.qwen/.env', pattern: /^\s*OPENAI_API_KEY\s*=\s*\S+/m },
        { file: '~/.env', pattern: /^\s*OPENAI_API_KEY\s*=\s*\S+/m },
      ],
      hint: '运行 qwen，按提示用 Qwen 账号登录；也可以填 OPENAI_API_KEY + 接口地址（OpenAI 兼容网关），或在它自己的 settings.json 里配置提供商。',
    },
    note: 'Qwen Code CLI',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    monogram: 'OL',
    command: 'ollama',
    args: ['run', '{model}', '{prompt}'],
    versionArgs: ['--version'],
    // Ollama 桌面应用自带 CLI，官方安装器通常把它加进用户 PATH，但 icolink 进程的
    // PATH 可能是旧的（装完没重启）。按官方安装位置找：Windows 的 OllamaSetup 装在
    // %LOCALAPPDATA%\Programs\Ollama（安装器把它加进用户 PATH 的也是这个目录）；
    // macOS 的应用包自带 Contents/Resources/ollama（应用首次启动时问要不要在
    // /usr/local/bin 建链接，拒绝了也仍在这里）。Linux 的 install.sh 装到 /usr/local/bin。
    installRoots: [
      { path: '%LOCALAPPDATA%/Programs/Ollama', platforms: ['win32'] },
      { path: '/Applications/Ollama.app/Contents', platforms: ['darwin'] },
      { path: '~/Applications/Ollama.app/Contents', platforms: ['darwin'] },
    ],
    entryCandidates: [
      {
        path: 'ollama.exe',
        platforms: ['win32'],
        command: '{entry}',
        args: ['run', '{model}', '{prompt}'],
      },
      {
        path: 'Resources/ollama',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['run', '{model}', '{prompt}'],
      },
    ],
    promptTransport: 'argv',
    timeoutMs: 600000,
    model: 'qwen2.5-coder',
    // `ollama list` 第一行是表头（NAME/ID/SIZE/MODIFIED），之后每行首列是模型名。
    modelsFrom: {
      via: 'lines',
      args: ['list'],
      linePattern: /^([^\s|]+)/,
      skipLines: 1,
      fallback: [],
    },
    note: '本地模型，需要先 ollama pull',
  },
  {
    id: 'aider',
    name: 'Aider',
    monogram: 'AI',
    command: 'aider',
    args: ['--message', '{prompt}', '--yes', '--no-auto-commits', '--no-stream'],
    versionArgs: ['--version'],
    promptTransport: 'argv',
    timeoutMs: 600000,
    experimental: true,
    note: 'Aider 单条消息模式，可能在仓库里留下改动',
  },
  {
    id: 'copilot',
    name: 'Copilot CLI',
    monogram: 'CP',
    command: 'copilot',
    args: ['-p', '{prompt}'],
    versionArgs: ['--version'],
    promptTransport: 'argv',
    timeoutMs: 600000,
    experimental: true,
    note: 'GitHub Copilot 命令行（实验性）',
  },
  {
    // 桌面版自带的 CLI，不走 PATH，必须从安装目录里定位。
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    installRoots: [
      // 只列公开分发包的常见安装位置；装在自定义目录（例如软件商店选定的其它盘）
      // 的情况由全机扫描与用户在详情页选择的安装目录兜底，不为某一台机器写死路径。
      { path: '%LOCALAPPDATA%/Programs/WorkBuddy', platforms: ['win32'] },
      { path: '%LOCALAPPDATA%/Programs/workbuddy', platforms: ['win32'] },
      { path: '%PROGRAMFILES%/WorkBuddy', platforms: ['win32'] },
      // macOS：WorkBuddy.app（国内版）与 WorkBuddy AI.app（国际版），可装在
      // /Applications 或 ~/Applications；CLI 在 Contents/Resources/app.asar.unpacked/cli/bin。
      { path: '/Applications/WorkBuddy.app/Contents', platforms: ['darwin'] },
      { path: '~/Applications/WorkBuddy.app/Contents', platforms: ['darwin'] },
      { path: '/Applications/WorkBuddy AI.app/Contents', platforms: ['darwin'] },
      { path: '~/Applications/WorkBuddy AI.app/Contents', platforms: ['darwin'] },
      // 若 macOS 新版也改成 versions/<版本>/ 布局：根落在 Resources 上，
      // versionedRoots() 会展开 Resources/versions/<v>/ 再拼入口。
      { path: '/Applications/WorkBuddy.app/Contents/Resources', platforms: ['darwin'] },
      { path: '~/Applications/WorkBuddy.app/Contents/Resources', platforms: ['darwin'] },
      // Linux deb / 应用商店包。
      { path: '/opt/WorkBuddy', platforms: ['linux'] },
      { path: '/opt/apps/workbuddy', platforms: ['linux'] },
    ],
    entryCandidates: [
      'resources/app.asar.unpacked/cli/bin/codebuddy',
      'resources/app/cli/bin/codebuddy',
      // macOS 的 Resources 首字母大写；Windows 大小写不敏感，统一列出来也兼容
      // 大小写敏感的磁盘/测试环境。
      'Resources/app.asar.unpacked/cli/bin/codebuddy',
      'Resources/app/cli/bin/codebuddy',
      // 根落在 Contents/Resources 时（含 versions/<v>/ 版本目录）的相对入口。
      'app.asar.unpacked/cli/bin/codebuddy',
      'app/cli/bin/codebuddy',
    ],
    command: process.execPath,
    // `--tools default` 才会真的给 CLI 装上内置工具（Bash/Read/Edit/Write…），
    // 协作才可能落到本机文件与命令上；留空串时它只能对话。
    // `--permission-mode acceptEdits` 让非交互模式下的文件编辑不必逐个弹窗确认
    // （`-p` 没有可应答的终端，任何交互式询问都等于直接失败）。
    // 不用 bypassPermissions：它把权限判断整个关掉，风险不对等；用户若确实需要，
    // 可以在详情页里自己把参数补上。
    args: [
      '{entry}',
      '-p',
      '{prompt}',
      '--output-format',
      'stream-json',
      '--tools',
      'default',
      '--permission-mode',
      'acceptEdits',
    ],
    // 界面上那个「完全访问」开关就改这一段：safe 只允许在工作目录内改动，
    // full 是 bypassPermissions（CLI 侧不再做任何权限判断）。
    // 声明成数据而不是硬编码在 config 里，换 Harness / 换参数名时只动这里。
    permission: {
      flag: '--permission-mode',
      safe: 'acceptEdits',
      full: 'bypassPermissions',
    },
    probeArgs: ['{entry}', '--version'],
    promptTransport: 'argv',
    streamFormat: 'claude-json',
    // 让 CLI 把逐块文本/思考增量也写进 stream-json（见 runner 的 buildInvocation：
    // 预设只声明开关名，启动时补进参数——用户保存过自己的 args 覆盖也能生效）。
    partialMessagesFlag: '--include-partial-messages',
    // 思考型模型一轮可能连续想十几分钟，而这段 reasoning 不一定被 CLI 回传到
    // stdout（只能等消息结束才有完整 thinking）。CLI 自己给模型流留了 20 分钟
    // 空闲容忍（streamIdleTimeoutMs=1200000），icolink 的空闲判定若比它还短，
    // 就会把仍在正常工作的调用提前收掉，界面上只留下「超时」。
    idleFloorMs: 1_200_000,
    timeoutMs: 600000,
    // 这个 WorkBuddy 构建只带 dist/codebuddy-lite-wb.mjs，headless 与 full 产物都缺。
    // bin/codebuddy 按 lite-wb → headless → full 逐级回退，但 `-p` 会先把 isHeadless
    // 判成真，于是去 require 不存在的 headless 产物，直接 MODULE_NOT_FOUND。
    // 这里显式钉住 lite-wb —— 它是当前安装里唯一齐全的形态。
    // 注意这不是普适结论：换到只带 headless 产物的构建时，去掉这一行才对。
    // `CODEBUDDY_SKIP_GIT_BASH_CHECK`：非交互模式下它会先打三行「Git Bash 未检测到」
    // 的提示。那几行会被当成模型输出存进运行记录，也会被下游任务当材料读。
    // icolink 不依赖 Git Bash-only 特性，这里关掉提示，保持输出干净。
    env: { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1', CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
    baseUrlEnv: 'CODEBUDDY_BASE_URL',
    baseUrlVia: 'env',
    modelEnv: 'CODEBUDDY_MODEL',
    // 可选模型清单只存在于 `--model` 的 help 文本里，形如
    //   --model <model> ... Currently supported: (fast-model, balanced-model, ...)
    // 它是构建期写死的，随 CLI 版本变，所以运行时按需解析一次并缓存，
    // 不在源码里抄一份——抄了必然与安装的 CLI 脱节。
    modelsFrom: {
      via: 'help',
      args: ['{entry}', '--help'],
      pattern: /Currently supported:\s*\(([^)]+)\)/,
      env: { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' },
      // lite-wb 是精简构建，help 里没有 --model 段时不要报错，回退成手填。
      fallback: [],
    },
    auth: {
      mode: 'login',
      credentialPaths: ['~/.codebuddy/local_storage', '~/.codebuddy/user-state.json'],
      // 中国版 / iOA 版的 API Key 还要配合 CODEBUDDY_INTERNET_ENVIRONMENT
      // （internal / ioa），可以在详情页「透传环境变量」里放行它。
      envKeys: ['CODEBUDDY_API_KEY'],
      configChecks: [{ file: '~/.codebuddy/settings.json', pattern: /"CODEBUDDY_API_KEY"\s*:\s*"[^"]+"/ }],
      // 不带 -p 启动就是交互模式，首次会引导登录。
      loginArgs: ['{entry}'],
      hint: '在终端里运行一次 codebuddy 并完成账号登录；也可以填 CODEBUDDY_API_KEY（走第三方模型服务时配 CODEBUDDY_BASE_URL），不需要登录账号。',
    },
    note: 'WorkBuddy 自带的 codebuddy CLI，非交互打印模式',
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    monogram: 'DS',
    installRoots: [
      { path: '%LOCALAPPDATA%/Programs/DeepSeek Harness', platforms: ['win32'] },
      { path: '%PROGRAMFILES%/DeepSeek Harness', platforms: ['win32'] },
      // macOS 桌面版：DeepSeek Harness.app（可装在 /Applications 或 ~/Applications）。
      { path: '/Applications/DeepSeek Harness.app/Contents', platforms: ['darwin'] },
      { path: '~/Applications/DeepSeek Harness.app/Contents', platforms: ['darwin'] },
    ],
    entryCandidates: [
      // macOS 桌面版自带启动器（与 Windows 的 resources/runtime/cli/bin/dsh.cmd 对应）：
      // 脚本自己设好 ELECTRON_RUN_AS_NODE 与 --expose-internals，直接接 headless 子命令。
      // 必须排在通用候选前面：macOS 文件系统默认大小写不敏感，通用的
      // `resources/app/dsh/...` 会命中 App 包里的 Resources/…，但那条布局的默认
      // 命令是 Windows 的 `DeepSeek Harness.exe`，在 macOS 上解析不到，反而漏检。
      {
        path: 'Resources/runtime/cli/bin/dsh',
        platforms: ['darwin'],
        command: '{entry}',
        args: ['headless', '{prompt}'],
        probeArgs: ['--version'],
        versionArgs: ['--version'],
        helpArgs: ['headless', '--help'],
      },
      // 没有启动器时退回旧布局：用 App 包内的 Electron 当 node 跑 desk-host CLI。
      {
        path: 'Resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
        platforms: ['darwin'],
        command: '{root}/MacOS/DeepSeek Harness',
      },
      {
        path: 'Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
        platforms: ['darwin'],
        command: '{root}/MacOS/DeepSeek Harness',
      },
      {
        path: 'Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
        platforms: ['darwin'],
        command: '{root}/MacOS/DeepSeek Harness',
      },
      // Windows / Linux 的通用布局。
      'resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
      'resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
      'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
    ],
    // 借 Electron 的二进制当 node 用，避免再依赖一个外部运行时。
    command: '{root}/DeepSeek Harness.exe',
    // `--json` 让 headless 输出逐行事件（thinking / text / status.usage / final）：
    // 只有这样才拿得到真实 token 用量，思考也不再依赖 stderr 文本切割。
    args: ['--expose-internals', '{entry}', 'headless', '--json', '{prompt}'],
    // 用户保存过自己的 args 覆盖时，启动时仍自动补上（见 runner buildInvocation）。
    jsonEventsFlag: '--json',
    // 能力开关全在 headless 子命令上：顶层 help 只有 profile/插件管理，
    // 问错地方会把「支持 --json」判成未知。实机 help 已核对。
    helpArgs: ['--expose-internals', '{entry}', 'headless', '--help'],
    probeArgs: ['--expose-internals', '{entry}', '--version'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    // dsh-headless 的权限预设名只有这两个（在 dsh-permission-presets 的默认
    // presets 里核对过；read-only 只在 schema 里、没有对应预设）。
    // 不声明这一段，「完全访问」开关对它就是个摆设：界面开关亮着，实际参数
    // 里什么都没有，模型照样被 sandbox 关在工作目录里。
    permission: {
      flag: '--permission-mode',
      safe: 'workspace-write',
      full: 'danger-full-access',
    },
    // dsh-llm-deepseek 的 BASE_URL_ENV 常量就是这个名字（已在其 lib/index.js 核对）。
    // 换掉它，模型请求才会打到自建/校园网关而不是 api.deepseek.com。
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    // 内置 provider 认这个环境变量；自建 provider 只认自己的 baseURL，
    // 所以地址由 runner 写进 overlay（providerOverlay）。两件事都要做：
    // env 照顾内置 provider，overlay 照顾自建 provider。
    baseUrlVia: 'provider-overlay',
    // 模型清单走 OpenAI 形状的 /models，所以探测用这个根地址。
    // 真正跑内置 provider 时它说的是 Anthropic Messages，官方地址是
    // https://api.deepseek.com/anthropic（见 README「接口地址与协议转译」）。
    defaultBaseUrl: 'https://api.deepseek.com',
    // dsh 既没有模型环境变量，也没有 `--model` 参数：模型写在它自己的 profile
    // 配置里（agent-default-model 的 provider/model），只能靠 `--patch` 把一个
    // overlay 叠在 profile 层之上。这里声明怎么生成那份 YAML，实际写入在
    // runner.js —— 只有真要跑的时候才需要它存在。
    modelPatch: {
      flag: '--patch',
      // `--patch` 是启动器选项，必须紧跟 profile 名（headless）之后：启动器遇到
      // 第一个 app 级选项（--json / --permission-mode …）就把后面的参数原样交给
      // app，再出现 --patch 会被 headless 判成 unknown option。
      after: 'headless',
      // 兜底：用户把 profile 写成别的形式时，仍尽量插在 app 级选项之前。
      before: ['--json', '--permission-mode'],
      file: 'dsh-model.yml',
      // provider 也必须写：`--patch` 对 config 是整块替换，不是深合并，
      // 少写一个 provider 会让这个插件因为「必填项缺失」直接不激活，
      // 整次运行以「1 required plugin did not activate」告终。
      // 所以不能凭空猜：读用户 headless profile 自己的补丁层，读不到才用出厂值。
      // 只认 headless——桌面版把 provider 配在 desktop 里，那套 provider
      // （例如自建的 westlake）在 headless 里并没有注册，抄过来只会起不来。
      providerFrom: {
        file: '~/.dsh/profiles/headless/cordis.patch.yml',
        id: 'agent-default-model',
        fallback: 'deepseek-official',
      },
      // {model} / {provider} 由调用方替换；模型名在配置层已过滤掉引号与换行。
      yaml: [
        '# 由 icolink 生成：只为这一次调用覆盖默认模型，不改 dsh 自己的设置。',
        '- id: agent-default-model',
        '  config:',
        '    provider: "{provider}"',
        '    model: "{model}"',
        '',
      ].join('\n'),
    },
    // 模型清单只能问网关。dsh 自己拼地址时会 `new URL('/models', origin)`，
    // 把 baseUrl 里的 /v1 前缀吃掉，于是请求打到了站点首页（返回 HTML）。
    // 所以这里按「baseUrl 原样 + /models」拼，由 models.js 负责。
    modelsFrom: {
      via: 'http',
      path: '/models',
      // 网关的模型清单接口要鉴权；键名与 auth.envKeys 保持一致。
      authEnv: 'DEEPSEEK_API_KEY',
      timeoutMs: 8000,
    },
    // dsh-llm-deepseek 走的是 DeepSeek Messages 传输（Anthropic 形状），
    // 所以同样能受益于本机那次协议转译。
    wire: 'anthropic',
    promptTransport: 'argv',
    // DSH --json 的逐行事件由专门解析器翻译成正文 / 思考 / token 用量。
    streamFormat: 'dsh-json',
    // stderr 仍可能带 `dsh: AUTH:` 等诊断；保留 stderr 解析器把 reasoning
    // 标记（旧版 / 非 json 调用）切到 think，其余诊断照常按 err 放行。
    thinkingFormat: 'dsh-stderr',
    timeoutMs: 600000,
    auth: {
      mode: 'env',
      envKeys: ['DEEPSEEK_API_KEY'],
      // dsh 其实读自己的凭据库，不认 icolink 注入的环境变量。不同 provider 各用
      // 各的 key（westlake → WESTLAKE_API_KEY，deepseek-official → DEEPSEEK_API_KEY），
      // 两个 key 本来就该不同；只有 iColink 实际允许配置/注入的 auth.envKeys
      // （DEEPSEEK_API_KEY）在设置/环境变量与凭据库出现不同值时才提示冲突，非注入
      // provider key（WESTLAKE_API_KEY）只检查凭据库是否存在。
      credentialRefs: {
        file: '~/.dsh/.credentials.yaml',
        keys: ['DEEPSEEK_API_KEY', 'WESTLAKE_API_KEY'],
        providerFrom: {
          file: '~/.dsh/profiles/headless/cordis.patch.yml',
          id: 'agent-default-model',
          fallback: 'deepseek-official',
        },
        defaultKey: 'DEEPSEEK_API_KEY',
      },
      hint: '需要 DeepSeek API Key；dsh 以自己的凭据库为准，改 key 要改那里',
    },
    note: 'DeepSeek Harness 的 headless 单轮模式',
  },
];

const detectCache = new Map();
/**
 * 探测结果的保鲜期。
 *
 * 每读一次 /api/state 都是一轮 `where` + 10 次 `--version`，冷启动实测 900 ms
 * 上下，而这期间事件循环被 spawnSync 独占，页面上的流式输出会整段停住。
 * 版本号不会在一分钟内变三次，所以把窗口拉长：真正装完新东西时，
 * 界面上那个「重新检测」会 clearDetectCache()，那条路径不受这里影响。
 */
const DETECT_TTL_MS = 5 * 60_000;
// 未找到 / 探测失败的负缓存只保留很短：冷启动时的一次超时或临时占用不该让界面
// 「未安装 / 自检失败」钉住五分钟，过后再查一次能自愈。手动刷新仍立即清空。
const NEGATIVE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 3500;
// 异步探测不阻塞事件循环，给 Electron 打包的 CLI（先加载整个 runtime 才打印版本）
// 留足冷启动时间；同步探测仍用短超时，避免卡住主线程。
const PROBE_TIMEOUT_ASYNC_MS = 8000;

/* ── 全机范围扫描（仅在常见位置与预设安装根都没命中时启动） ───────────────
 *
 * 扫描结果按进程缓存：异步探测（/api/state、icolink list、启动预热）需要时
 * 才触发一次；同一进程里的同步查询（findHarness / orchestrator）复用这份
 * 缓存，于是界面看到的「已检测到」与真正派活时用的命令一致。缓存与其它探测
 * 结果同寿命，用户点「重新检测」时一并清空。
 */
const SCAN_TTL_MS = 5 * 60_000;
const SCAN_BUDGET_MS = 1800;
const SCAN_MAX_DIRS = 5000;
const SCAN_ROOTS_PER_PRESET = 10;
const PRESET_IDS = new Set(PRESETS.map((item) => item.id));
let installHintsCache = null;
let scanState = null; // { at, rootsById: Map<string, string[]> }
let scanInflight = null;
let scanGeneration = 0;

function installHints() {
  if (!installHintsCache) {
    installHintsCache = buildInstallHints(PRESETS, process.platform);
  }
  return installHintsCache;
}

/** 进程内可用的扫描候选根；缓存过期、或这个 id 没被扫到时返回 null。 */
function scanRootsFor(preset) {
  if (!scanState || !PRESET_IDS.has(preset?.id)) return null;
  if (Date.now() - scanState.at >= SCAN_TTL_MS) return null;
  const roots = scanState.rootsById.get(preset.id);
  return roots && roots.length ? roots : null;
}

function hitPresetIds(hit) {
  if (!hit || typeof hit.path !== 'string') return [];
  return Array.isArray(hit.presetIds) ? hit.presetIds : [];
}

/**
 * 把扫描命中的目录换成「可能的安装根」。
 *
 * 只收目录命中（应用文件夹名是预设名 / 安装根目录名）：扫描结果会直接锁定
 * 并执行探测，文件命中沿父目录上溯出来的任意目录（项目 / 仓库 / 插件缓存…）
 * 不能当成安装根，否则放一个同名文件就能让 icolink 自动执行它。每个预设最多
 * 保留 10 个候选。
 */
export function scanRootsFromHits(hits) {
  const byId = new Map();
  const add = (id, root) => {
    if (!root || typeof root !== 'string') return;
    const normalized = path.normalize(root);
    if (normalized === path.parse(normalized).root) return; // 盘根自身不当安装根
    let list = byId.get(id);
    if (!list) {
      list = [];
      byId.set(id, list);
    }
    if (list.length >= SCAN_ROOTS_PER_PRESET || list.includes(normalized)) return;
    list.push(normalized);
  };
  const entries = (Array.isArray(hits) ? hits : []).filter((hit) => hitPresetIds(hit).length > 0);
  for (const hit of entries) {
    if (hit.kind !== 'dir') continue;
    for (const id of hitPresetIds(hit)) add(id, hit.path);
  }
  return byId;
}

async function ensureMachineScan(scanRoots = null) {
  if (scanState && Date.now() - scanState.at < SCAN_TTL_MS) return scanState;
  if (scanInflight) return scanInflight;
  const generation = scanGeneration;
  scanInflight = (async () => {
    try {
      let roots = scanRoots;
      if (!Array.isArray(roots)) {
        // 固定盘查询是异步的（且不继承父进程敏感环境）；测试注入 scanRoots 时不碰磁盘。
        const fixedDrives = process.platform === 'win32' ? await detectFixedDriveLettersAsync() : undefined;
        roots = defaultScanRoots({ fixedDrives });
      }
      const result = await scanMachineDirectories({
        roots,
        hints: installHints(),
        platform: process.platform,
        budgetMs: SCAN_BUDGET_MS,
        maxDirs: SCAN_MAX_DIRS,
      });
      if (generation !== scanGeneration) return null;
      scanState = { at: Date.now(), rootsById: scanRootsFromHits(result.hits) };
      return scanState;
    } catch {
      if (generation === scanGeneration) scanState = { at: Date.now(), rootsById: new Map() };
      return scanState;
    } finally {
      if (generation === scanGeneration) scanInflight = null;
    }
  })();
  return scanInflight;
}

function freshEnough(cached, ok) {
  const ttl = ok ? DETECT_TTL_MS : NEGATIVE_TTL_MS;
  return Date.now() - cached.at < ttl;
}

/** Windows 的环境变量名大小写不敏感，这里按不敏感方式取值。 */
export function envValue(name) {
  if (!name) return undefined;
  if (process.env[name] !== undefined) return process.env[name];
  const upper = String(name).toUpperCase();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

/**
 * 展开 %VAR% / ~，未定义或为空的环境变量原样保留（交由后续存在性判断）。
 * 只有确实发生展开时才规范化分隔符；`./foo`、`.\foo` 这类相对命令原样保留，
 * 否则 `./tool` 会变成裸 `tool` 被当成 PATH 命令搜索。
 */
export function expandHome(value) {
  let text = String(value || '');
  let expanded = false;
  text = text.replace(/%([^%]+)%/g, (match, name) => {
    const found = envValue(name);
    if (found === undefined || found === '') return match;
    expanded = true;
    return found;
  });
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return expanded ? path.normalize(text) : text;
}

/** 占位符版本：详情页编辑的是它，不是填好绝对路径的真实参数。 */
function templatesOf(preset) {
  return {
    commandTemplate: typeof preset.command === 'string' ? preset.command : '',
    argTemplate: Array.isArray(preset.args) ? [...preset.args] : [],
  };
}

/**
 * 版本化安装布局：真正的应用在 `<root>/versions/<version>/` 下。
 *
 * WorkBuddy 从 5.12.3 起改成了这种布局——安装根只剩一个 0.5 MB 的启动器和
 * `versions/`，原来的 `resources/app.asar.unpacked/cli/bin/codebuddy` 被整体
 * 挪进了版本目录。继续按老路径拼，entry 永远命中不了，`{entry}` 就带着花括号
 * 原样交给 node，报 MODULE_NOT_FOUND 且 requireStack 为空。
 *
 * 只读目录，不执行任何东西；目录不存在或不可读时返回空数组，
 * 让调用方回落到平铺布局。
 */
function versionedRoots(root) {
  const dir = path.join(root, 'versions');
  let entries;
  try {
    // versions 目录本身若是符号链接 / junction，直接不认：否则下面的 readdir
    // 会穿过链接读到目标里的版本目录，把入口带到扫描根 / 手选目录之外。
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return (
    entries
      // 版本项本身是链接同样不跟。
      .filter((item) => item.isDirectory() && !item.isSymbolicLink())
      .map((item) => item.name)
      .sort(compareVersionDesc)
      .map((name) => path.join(dir, name))
  );
}

/** 只取当前平台适用的安装根（字符串根对所有平台生效，`{path, platforms}` 按平台过滤）。 */
function normalizedRoots(preset, platform) {
  const out = [];
  for (const item of Array.isArray(preset.installRoots) ? preset.installRoots : []) {
    if (typeof item === 'string') {
      const value = expandHome(item);
      if (value) out.push(path.normalize(value));
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.platforms) && !item.platforms.includes(platform)) continue;
    const value = expandHome(item.path || '');
    if (value) out.push(path.normalize(value));
  }
  return [...new Set(out)];
}

/** 入口候选：字符串沿用预设的命令/参数，对象可覆盖本布局的 command/args/probeArgs 等。 */
function candidateSpecs(preset, platform) {
  const out = [];
  for (const raw of preset.entryCandidates || []) {
    const spec = typeof raw === 'string' ? { path: raw } : raw && typeof raw === 'object' ? raw : null;
    if (!spec || typeof spec.path !== 'string') continue;
    if (Array.isArray(spec.platforms) && !spec.platforms.includes(platform)) continue;
    out.push(spec);
  }
  return out;
}

/** 通配段（`*`）→ 正则：只在一段之内匹配、不跨目录；Windows 大小写不敏感。 */
function segmentPattern(segment, platform) {
  const escaped = segment.replace(/[+.^$?{}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*');
  return new RegExp(`^${escaped}$`, platform === 'win32' ? 'i' : '');
}

/**
 * 展开入口候选里的通配段，返回真实存在的文件（修改时间从新到旧）。
 *
 * 桌面应用的安装目录里常有一层写不出固定名字：除了版本目录，还有按构建哈希
 * 命名的一层（Codex 桌面版 `bin/<hash>/codex.exe`）。预设的入口路径用 `*`
 * 声明这一段；这里只读目录、不执行任何东西。多个匹配时最近修改的最先，
 * 旧版本的残留目录不会抢在新版本前面；时间相同按路径名排，结果确定。
 *
 * 纵深防御：预设是静态可信数据，但仍拒绝 `..` / 绝对段，通配段不跟符号链接
 * （Windows 的 junction 也是链接）——不让安装根外面递进来的东西被当成本地安装。
 */
function expandEntryPattern(root, specPath, platform = process.platform, { rejectSymlinks = false } = {}) {
  const raw = String(specPath || '');
  // 预设入口一律用 `/` 分隔；出现反斜杠（`..\..\evil` 这类）直接拒绝。
  if (raw.includes('\\')) return [];
  const segments = raw.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '..' || path.isAbsolute(segment))) return [];
  let current = [root];
  for (const segment of segments) {
    const next = [];
    const pattern = segment.includes('*') ? segmentPattern(segment, platform) : null;
    for (const dir of current) {
      if (!pattern) {
        const candidate = path.join(dir, segment);
        if (rejectSymlinks) {
          // 家目录下的预设根（~/Applications/...）对当前用户可写：非通配段也不能
          // 经过符号链接，避免一条软链把入口引到根外或引到别的可执行文件。
          try {
            if (lstatSync(candidate).isSymbolicLink()) continue;
          } catch {
            /* 不存在：交给下一段/最终 stat 判断 */
          }
        }
        next.push(candidate);
        continue;
      }
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // 目录不存在或不可读：这一支没有候选
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !pattern.test(entry.name)) continue;
        next.push(path.join(dir, entry.name));
      }
    }
    current = next;
    if (!current.length) break;
  }
  const found = [];
  for (const file of current) {
    try {
      const stat = rejectSymlinks ? lstatSync(file) : statSync(file);
      if (stat.isFile()) found.push({ file, mtimeMs: stat.mtimeMs });
    } catch {
      /* 候选路径不存在或不可读 */
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || String(a.file).localeCompare(String(b.file)));
  return found.map((item) => item.file);
}

/**
 * 当前平台适用的安装根列表。
 * 不是安装布局型预设（没声明 installRoots）返回 null，与「声明了但当前平台
 * 一个都适用不上（如 codex 只声明了 Windows 桌面版）」区分开。
 */
function layoutRoots(preset, platform) {
  if (!Array.isArray(preset.installRoots)) return null;
  return normalizedRoots(preset, platform);
}

/** 用户手选的安装目录（配置层已校验；这里再兜一层：本机绝对路径、拒 UNC/设备路径）。 */
function userInstallDir(preset) {
  const raw = typeof preset.installDir === 'string' ? preset.installDir.trim() : '';
  if (!raw || raw.length > 400) return '';
  if (/^[\\/]{2}/.test(raw)) return '';
  const expanded = path.normalize(expandHome(raw));
  const localAbsolute = IS_WIN
    ? /^[A-Za-z]:[\\/]/.test(expanded) && path.isAbsolute(expanded)
    : expanded.startsWith('/');
  return localAbsolute ? expanded : '';
}

// 用户手选目录里再往下找两层：选到应用根、版本目录或它的上一级目录都能命中。
const USER_ROOT_MAX_DIRS = 120;
const USER_ROOT_MAX_DEPTH = 2;
const USER_ROOT_MAX_ENTRIES = 256;
const USER_ROOTS_TTL_MS = 60_000;
const USER_ROOT_SKIP = new Set(['node_modules', '.git', 'cache', 'temp', 'tmp', 'logs']);
const userRootsCache = new Map();

/** 读一个目录的条目，最多取 limit 条：宽目录（家目录 / AppData）不该整份读进内存。 */
function readDirLimited(dir, limit) {
  let handle = null;
  const out = [];
  try {
    handle = opendirSync(dir);
    for (let entry = handle.readSync(); entry && out.length < limit; entry = handle.readSync()) {
      out.push(entry);
    }
  } catch {
    /* 不存在或不可读：这一支没有候选 */
  } finally {
    try {
      handle?.closeSync();
    } catch {
      /* 已经关闭 */
    }
  }
  return out;
}

/** 选定目录的候选根计算（BFS，有界）：目录本身 + versions/* + 往下两层的子目录。 */
function collectUserInstallRoots(dir) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  const jobs = [{ dir, depth: 0 }];
  for (let cursor = 0; cursor < jobs.length && cursor < USER_ROOT_MAX_DIRS; cursor += 1) {
    const job = jobs[cursor];
    push(job.dir);
    for (const versioned of versionedRoots(job.dir)) push(versioned);
    if (job.depth >= USER_ROOT_MAX_DEPTH) continue;
    const entries = readDirLimited(job.dir, USER_ROOT_MAX_ENTRIES);
    for (const entry of entries) {
      if (jobs.length >= USER_ROOT_MAX_DIRS) break;
      // 符号链接不是目录（isDirectory 为 false），不会跟着链接跑到安装根外面去。
      if (!entry.isDirectory() || USER_ROOT_SKIP.has(entry.name.toLowerCase())) continue;
      jobs.push({ dir: path.join(job.dir, entry.name), depth: job.depth + 1 });
    }
  }
  return out;
}

/**
 * 选定目录作为安装根。每次都同步读盘代价不小（宽目录可达近百毫秒），
 * 而每个 `/api/state` 轮询、每次 `findHarness` 都会走 materialize，所以
 * 结果按目录短时缓存（60 秒），点「重新检测」时清空。
 */
function userInstallRoots(dir) {
  const key = IS_WIN ? dir.toLowerCase() : dir;
  const cached = userRootsCache.get(key);
  if (cached && Date.now() - cached.at < USER_ROOTS_TTL_MS) return cached.value;
  const value = collectUserInstallRoots(dir);
  if (userRootsCache.size >= 16) userRootsCache.clear();
  userRootsCache.set(key, { at: Date.now(), value });
  return value;
}

/** 纯命令名的预设（claude / codex / gemini…）：可在任意候选目录第一层直接找同名可执行文件。 */
function plainCommandOf(preset) {
  const command = typeof preset.command === 'string' ? preset.command.trim() : '';
  if (!command || command === process.execPath) return '';
  if (command.includes('{') || command.includes('/') || command.includes('\\')) return '';
  return /^[A-Za-z0-9._-]+$/.test(command) ? command : '';
}

/** 入口布局命中的返回形状：占位符填真实路径，模板字段保留原始布局。 */
function layoutFill(preset, root, entry, spec, source = 'preset') {
  const defaultCommand = typeof preset.baseCommand === 'string' ? preset.baseCommand : preset.command;
  const defaultArgs = Array.isArray(preset.baseArgs) ? preset.baseArgs : preset.args;
  const commandOverridden = preset.commandOverridden === true;
  const argsOverridden = preset.argsOverridden === true;
  // 单次替换：root 路径里若含字面 `{entry}` / `{root}` 字样不会被二次展开成别的路径。
  const fill = (text) =>
    String(text).replace(/\{(root|entry)\}/g, (_, key) => (key === 'root' ? root : entry));
  const layoutCommand = typeof spec.command === 'string' ? spec.command : defaultCommand;
  const layoutArgs = Array.isArray(spec.args) ? spec.args : defaultArgs;
  const layoutProbe = Array.isArray(spec.probeArgs) ? spec.probeArgs : preset.probeArgs;
  const layoutVersion = Array.isArray(spec.versionArgs) ? spec.versionArgs : preset.versionArgs;
  const layoutHelp = Array.isArray(spec.helpArgs) ? spec.helpArgs : preset.helpArgs;
  return {
    ...preset,
    // 详情页展示与「恢复默认」用的是这套布局的原始模板，不混入用户覆盖后的值。
    commandTemplate: typeof layoutCommand === 'string' ? layoutCommand : '',
    argTemplate: Array.isArray(layoutArgs) ? [...layoutArgs] : [],
    resolvedRoot: root,
    resolvedEntry: entry,
    // 命中的来源：user（详情页手选目录）/ preset（预设静态安装根）/ scan（全机扫描，
    // 自动锁定，与其它来源一样照常探测版本与能力）。
    installSource: source,
    command: fill(commandOverridden ? preset.command : layoutCommand),
    args: (argsOverridden ? preset.args : layoutArgs || []).map(fill),
    probeArgs: (layoutProbe || []).map(fill),
    versionArgs: (layoutVersion || []).map(fill),
    // 能力检测要跑的是 --help，不是 --version，占位符同样得填。
    helpArgs: (layoutHelp || []).map(fill),
    auth: preset.auth ? { ...preset.auth, loginArgs: (preset.auth.loginArgs || []).map(fill) } : undefined,
    detectedByInstall: true,
  };
}

/** 在普通目录里找到同名可执行文件后的返回形状：命令用绝对路径，模板保持预设原样。 */
function plainFill(preset, root, found, source = 'preset') {
  const argsOverridden = preset.argsOverridden === true;
  const defaultCommand = typeof preset.baseCommand === 'string' ? preset.baseCommand : preset.command;
  const defaultArgs = Array.isArray(preset.baseArgs) ? preset.baseArgs : preset.args;
  // 提交的 command 等于预设默认命令（如详情页原样提交的 `codex`）时不算有效覆盖：
  // 布局预设的默认模板虽是 `{entry}`，但 plain 命中时预设命令只是个要查 PATH 的
  // 命令名，用它当 command 会把刚找到的绝对路径顶掉、检测立刻变「未安装」。
  // 用户填了不同的命令（如 `/opt/my-codex`）时仍尊重覆盖。
  const hasDistinctOverride = preset.commandOverridden === true && preset.command !== defaultCommand;
  return {
    ...preset,
    commandTemplate: typeof defaultCommand === 'string' ? defaultCommand : '',
    argTemplate: Array.isArray(defaultArgs) ? [...defaultArgs] : [],
    resolvedRoot: root,
    resolvedEntry: found,
    installSource: source,
    command: hasDistinctOverride ? preset.command : found,
    args: [...(argsOverridden ? preset.args : defaultArgs || [])],
    // 普通 CLI 的探测参数里没有 {root}/{entry}：没有就交回 probePlan 的默认值。
    probeArgs: Array.isArray(preset.probeArgs) ? [...preset.probeArgs] : [],
    versionArgs: Array.isArray(preset.versionArgs) ? [...preset.versionArgs] : ['--version'],
    helpArgs: Array.isArray(preset.helpArgs) ? [...preset.helpArgs] : [],
    auth: preset.auth ? { ...preset.auth, loginArgs: [...(preset.auth.loginArgs || [])] } : undefined,
    detectedByInstall: true,
  };
}

/**
 * 命中文件是否真的落在指定的基准根里面（解析符号链接 / junction 之后再比）。
 * 用于用户手选目录与扫描根：目录里的某一段链接不能把入口引到基准根之外。
 */
function insideRealRoot(entry, baseRoot) {
  try {
    const realRoot = realpathSync(baseRoot);
    const realEntry = realpathSync(entry);
    const rel = path.relative(realRoot, realEntry);
    if (!rel || path.isAbsolute(rel)) return false;
    return rel !== '..' && !rel.startsWith(`..${path.sep}`);
  } catch {
    return false;
  }
}

/**
 * 扫描来源的普通同名可执行文件只接受「像安装目录」的候选根：目录名等于预设
 * id / 名称 / 命令 / 预设安装根的末段。不再无条件信任任意 bin / shims 目录
 * 或任意项目里的同名文件夹。布局型入口同样要求目录命中（见 scanRootsFromHits）。
 */
export function scanPlainRootTrusted(preset, root, platform = process.platform) {
  const base = path.basename(root).toLowerCase();
  const allowed = new Set();
  for (const value of [preset.id, preset.name, plainCommandOf(preset)]) {
    const name = String(value || '')
      .trim()
      .toLowerCase();
    if (name) allowed.add(name);
  }
  for (const raw of Array.isArray(preset.installRoots) ? preset.installRoots : []) {
    const item = raw && typeof raw === 'object' ? raw : null;
    if (item && Array.isArray(item.platforms) && !item.platforms.includes(platform)) continue;
    const value = typeof raw === 'string' ? raw : item ? item.path : '';
    if (typeof value !== 'string') continue;
    const tail =
      value
        .split(/[\\/]+/)
        .filter(Boolean)
        .pop() || '';
    const clean = tail.replace(/\.app$/i, '').toLowerCase();
    if (clean && !['contents', 'resources', 'bin', 'programs', 'app', 'local'].includes(clean)) {
      allowed.add(clean);
    }
  }
  return allowed.has(base);
}

/** 路径是否在词法上位于 baseRoot 内部（不解析链接；用于判断要不要做 realpath 校验）。 */
function commandInsideBaseRoot(command, baseRoot) {
  if (!command || !baseRoot) return false;
  const rel = path.relative(path.resolve(baseRoot), path.resolve(command));
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

/**
 * 先按预设的入口布局找，再（允许时）按命令名在目录第一层找可执行文件。
 * `baseRoot` 是用户确认的安装目录（仅 user 来源传入）：布局入口与 plain 可执行
 * 文件都必须解析链接后仍落在它里面；扫描根没有「已确认」的上级，就以各候选根为基准。
 */
/** Preset 根是否位于当前用户家目录下。 */
function rootInsideHome(root) {
  const home = os.homedir();
  const rel = path.relative(home, root);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 直接父目录不是符号链接且仍是目录（/Applications 这类可被管理员改写的根）。 */
function parentDirSafe(root) {
  const resolved = path.resolve(root);
  const parent = path.dirname(resolved);
  if (parent === resolved) return false;
  try {
    const info = lstatSync(parent);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 预设安装根的安全检查：
 * - 家目录下的根（~/Applications/...）对当前用户可写：根不能是符号链接，真实路径
 *   必须仍在家目录内；
 * - darwin 上其余预设根（/Applications/...）同样是管理员组可写：根与直接父目录
 *   不能是符号链接，入口解析后必须仍落在根内。
 */
function presetRootSafe(root, platform, strictHome = false) {
  try {
    const info = lstatSync(path.resolve(root));
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    if (strictHome) return insideRealRoot(root, os.homedir());
    if (platform === 'darwin') return parentDirSafe(root);
    return true;
  } catch {
    return false;
  }
}

function locateInRoots(preset, specs, roots, platform, allowPlain, source = 'preset', baseRoot = '') {
  // 根路径里出现字面 `{root}` / `{entry}` 占位符字样时直接跳过：填充、探测参数与
  // 「占位符是否已解析」的判定都靠这两个标记，不能让合法目录名把它们搅乱。
  const usableRoots = roots.filter((root) => !/\{(?:root|entry)\}/.test(String(root || '')));
  const strictPresetRoot = (root) => source === 'preset' && (rootInsideHome(root) || platform === 'darwin');
  const contained = (file, root) => {
    if (source === 'preset') {
      // 家目录下与 darwin 的预设根都要过 realpath containment；只有其它平台的
      // 系统预设根保留原有信任（如 Windows 的 Program Files / LOCALAPPDATA）。
      if (strictPresetRoot(root)) return insideRealRoot(file, root);
      return true;
    }
    return insideRealRoot(file, baseRoot || root);
  };
  for (const root of usableRoots) {
    const strictRoot = strictPresetRoot(root);
    if (strictRoot && !presetRootSafe(root, platform, rootInsideHome(root))) continue;
    for (const spec of specs) {
      const entry = expandEntryPattern(root, spec.path, platform, { rejectSymlinks: strictRoot })[0];
      if (!entry || !contained(entry, root)) continue;
      const hit = layoutFill(preset, root, entry, spec, source);
      // 布局生成的启动命令若指向候选根内部（如 `{root}/DeepSeek Harness.exe`），
      // 同样要过 realpath containment：入口文件在根内、但 command 本身是链接
      // 指向根外时不能放行。根外命令（例如宿主 node.exe）不在此列。
      if ((source !== 'preset' || strictRoot) && commandInsideBaseRoot(hit.command, baseRoot || root)) {
        if (!insideRealRoot(hit.command, baseRoot || root)) continue;
      }
      return hit;
    }
  }
  if (!allowPlain) return null;
  const command = plainCommandOf(preset);
  if (!command) return null;
  for (const root of usableRoots) {
    if (source === 'scan' && !scanPlainRootTrusted(preset, root, platform)) continue;
    const found = findExecutable(command, { platform, pathValue: root });
    if (found && contained(found, root)) return plainFill(preset, root, found, source);
  }
  return null;
}

/** 把安装根列表展开成「根 + versions/<v>」的候选序列。 */
function layoutCandidates(roots) {
  const out = [];
  for (const root of roots) {
    out.push(root);
    out.push(...versionedRoots(root));
  }
  return out;
}

/**
 * 把预设里的占位符换成真实路径；detectedByInstall=false 表示没找到安装。
 *
 * 查找顺序：用户手选的安装目录（可在详情页指定，选到上一级或版本目录也认）→
 * 预设声明的公开安装根（先平铺、再 versions/<v> 版本化）→ 全机扫描得到的
 * 候选根（仅进程内已有扫描结果时）。前三者都没有候选时保持原样，交给
 * PATH / where 探测。
 */
function materialize(preset, platform = process.platform) {
  const templates = templatesOf(preset);
  const roots = layoutRoots(preset, platform); // null = 非布局型预设；[] = 声明了但当前平台无适用根
  const userDir = userInstallDir(preset);
  const scanned = scanRootsFor(preset);
  if (!roots && !userDir && !scanned) return { ...preset, ...templates };
  const specs = candidateSpecs(preset, platform);

  if (userDir) {
    const hit = locateInRoots(preset, specs, userInstallRoots(userDir), platform, true, 'user', userDir);
    if (hit) return hit;
  }
  if (roots && roots.length) {
    const hit = locateInRoots(preset, specs, layoutCandidates(roots), platform, false, 'preset');
    if (hit) return hit;
  }
  // 用户已经显式指定安装目录时不再回落到扫描候选：他就是在限定查找范围，
  // 找不到就如实报缺失（missingRoots 里会列出该目录），清空后才恢复自动扫描。
  if (scanned && !userDir) {
    const hit = locateInRoots(preset, specs, layoutCandidates(scanned), platform, true, 'scan');
    if (hit) return hit;
  }

  const searched = [...(userDir ? [userDir] : []), ...(roots || [])];
  if (searched.length) {
    return {
      ...preset,
      ...templates,
      detectedByInstall: false,
      missingHint: `没有在这些位置找到安装：${searched.join('、')}`,
      // 稳定 code + 参数：英文界面由前端按 code 拼句，不再把含真实路径的中文
      // 整句丢给 t() 去碰运气查表（英文表不可能穷举磁盘上的安装路径）。
      // missingHint 仍保留给既有 API 消费者与中文回退。
      missingCode: 'harness_install_missing',
      missingRoots: searched,
    };
  }
  // 非布局型预设（或当前平台没有声明安装根）：保持既有形状，占位符不被误填，
  // 也不产出空的「没有在这些位置找到安装：」残句。
  return roots === null && !userDir
    ? { ...preset, ...templates }
    : { ...preset, ...templates, detectedByInstall: false };
}

/**
 * 按设置把参数里的权限模式换成 safe / full 对应的值。
 *
 * 为什么要单独一个函数：`--permission-mode acceptEdits` 在 `-p` 非交互下写不了
 * 工作目录之外的文件（没有可应答的终端，越界等于直接失败），而
 * `bypassPermissions` 会把权限判断整个关掉。这是安全上的分水岭，只能由用户
 * 在界面上显式打开，不能靠参数默认值静默生效。
 *
 * `flag` 不在参数里时：关着就保持原样（用户可能自己删了这一段）；
 * 要求 full 才补回去——否则「打开开关却不生效」是最难自查的一类失败。
 */
export function applyPermission(args, spec, full) {
  if (!Array.isArray(args) || !spec || !spec.flag) return args;
  const want = full ? spec.full : spec.safe;
  const out = [...args];
  const at = out.indexOf(spec.flag);
  if (at === -1) {
    if (!full) return out;
    // 插在 {prompt} 之前，不能 push 到末尾。dsh 的命令行是
    // `dsh headless <flags> <task…>`，任务文本是位置参数；把开关追加在
    // 任务后面，它会被当成任务内容的一部分，而权限一点没变——正是
    // 「开了完全访问还是写不出去」那种最难自查的失败。
    const promptAt = out.findIndex((arg) => String(arg).includes('{prompt}'));
    if (promptAt === -1) out.push(spec.flag, want);
    else out.splice(promptAt, 0, spec.flag, want);
    return out;
  }
  if (want) out[at + 1] = want;
  return out;
}

/**
 * where 的输出里挑一个真实可用的路径。
 *
 * Windows 上 where 会把 npm 全局目录里的裸脚本（`codex`，给 Git Bash 用的
 * `#!/usr/bin/env bash`）排在 `codex.cmd` 前面；裸名不是 CreateProcess 能起的
 * 可执行文件，所以只取带可拉起扩展名的那一行，一行都没有就返回空（交给
 * findExecutable 按补全后的搜索路径再扫；那里同样只认能拉起的扩展名）。
 */
function pickPath(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (IS_WIN) return lines.find((line) => /\.(?:exe|com|cmd|bat)$/i.test(line)) || '';
  return lines[0] || '';
}

/**
 * 起一个子进程并把它的一次性输出收回来。
 *
 * 存在的理由只有一个：`spawnSync` 在等待期间会**独占事件循环**。一个 Harness
 * 慢 300 ms 看不出来，十个串起来就是首屏白等 1 秒，而这 1 秒里别的 Harness 的
 * 流式输出整段停住——这正是「有的快有的慢」里最不直观的那一半。
 * 这里超时后立即 resolve，不等子进程真的死透：拿不到版本号也比卡住好。
 */
function runOnce(command, args, { timeout = 3500, env = process.env, verbatim = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: verbatim,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ status: -1, stdout: '', stderr: '' });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    };
    // 上限 64 KB：`--version` 的输出只有一行，收多了纯属浪费内存。
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
      finish(-1);
    }, timeout);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 65536) stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 65536) stderr += chunk;
    });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code == null ? -1 : code));
  });
}

/** 同步解析命令：绝对路径查存在；Windows 先 where、没命中再扫补全后的搜索路径；POSIX 直接扫补全路径。 */
function resolveCommandNow(command) {
  const raw = typeof command === 'string' ? command.trim() : '';
  if (!raw) return null;
  const wanted = expandHome(raw);
  if (path.isAbsolute(wanted)) return existsSync(wanted) ? wanted : null;
  if (IS_WIN) {
    const result = spawnSync('where', [wanted], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      shell: false,
    });
    if (result.status === 0) {
      const first = pickPath(result.stdout);
      if (first && existsSync(first)) return first;
    }
    // where 只看进程的 PATH。装在常见目录（npm -g / pnpm / cargo / scoop…）里
    // 但没进 PATH 时，再按补全后的搜索路径扫一遍目录。
    return findExecutable(wanted, { pathValue: searchPath() });
  }
  // POSIX（尤其 macOS GUI）：不再依赖 `which`。GUI 进程继承的 PATH 只有系统
  // 目录，`which` 会把 Homebrew / npm -g / nvm / volta 装的 CLI 全部漏掉；
  // 这里改为扫描补全后的搜索路径（含常见用户目录、Node 版本管理器与登录 shell PATH）。
  return findExecutable(wanted, { pathValue: searchPath() });
}

/** 异步解析命令：POSIX 与同步版共用文件系统扫描；Windows 先异步 where，没命中再扫补全路径。 */
async function resolveCommandAsyncNow(command) {
  if (!IS_WIN) return resolveCommandNow(command);
  const raw = typeof command === 'string' ? command.trim() : '';
  if (!raw) return null;
  const wanted = expandHome(raw);
  if (path.isAbsolute(wanted)) return existsSync(wanted) ? wanted : null;
  const result = await runOnce('where', [wanted], { timeout: 4000 });
  if (result.status === 0) {
    const first = pickPath(result.stdout);
    if (first && existsSync(first)) return first;
  }
  // 同同步版：where 没命中时按补全后的搜索路径再找一遍。
  return findExecutable(wanted, { pathValue: searchPath() });
}

/** 在 PATH 里定位可执行文件；只返回真实存在的路径。 */
export function resolveCommand(command) {
  const key = `cmd:${command}`;
  const cached = detectCache.get(key);
  // 和 probeVersion 一个道理：过期了也先用旧值，刷新放到后台去跑。
  // 这条路径被编排层直接调用，堵在这里就是堵住「开始跑」那一下。
  if (cached) {
    if (!freshEnough(cached, Boolean(cached.value))) {
      resolveCommandAsync(command).catch(() => {
        /* 后台刷新失败就继续用旧值 */
      });
    }
    return cached.value;
  }

  const resolved = resolveCommandNow(command);
  detectCache.set(key, { at: Date.now(), value: resolved });
  return resolved;
}

/** 异步版的 resolveCommand。两条路写同一份缓存，谁先落谁算数。 */
export async function resolveCommandAsync(command) {
  const key = `cmd:${command}`;
  const cached = detectCache.get(key);
  if (cached && freshEnough(cached, Boolean(cached.value))) return cached.value;

  const resolved = await resolveCommandAsyncNow(command);
  detectCache.set(key, { at: Date.now(), value: resolved });
  return resolved;
}

const versionKey = (command, args, env) => `ver:${command}:${args.join('\u0000')}:${JSON.stringify(env)}`;

/** 从一次子进程输出里还原出版本号与是否成功。 */
function versionFrom(result) {
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const version =
    String(text)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0] || '';
  return { version: version.slice(0, 80), ok: result.status === 0 };
}

// PATH 一并补全：npm 装的 CLI 是 `#!/usr/bin/env node` 脚本，子进程 PATH 缺 node
// 目录时版本探测会直接失败（macOS GUI 的典型漏检原因）。
// 继承范围与 runner 的 buildChildEnv 一致：只带系统 / 用户目录 / 语言 / 代理等
// 白名单变量，绝不把父进程里的 API Key、令牌交给探测子进程（探测也可能是
// 全机扫描命中的第三方可执行文件）。
const PROBE_ENV_ALLOW = new Set(BASE_ENV_NAMES.map((name) => name.toLowerCase()));
function baseProbeEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    if (!PROBE_ENV_ALLOW.has(key.toLowerCase())) continue;
    env[key] = value.trim();
  }
  return env;
}
const probeEnv = (env) =>
  withSearchPath({ ...baseProbeEnv(), NO_COLOR: '1', FORCE_COLOR: '0', CI: '1', ...env });

const PROBE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PROBE_PASSTHROUGH_DENY = [/^NODE_OPTIONS$/i, /^NODE_PATH$/i, /^ELECTRON_/i];

/**
 * 只读探测（--version / --help / 登录终端）允许透传的预设声明变量。
 * 目前只有 Codex 的 CODEX_HOME（自定义配置根路径）；其它 envPassthrough 仍只给
 * 真正运行的子进程，避免 SSH_AUTH_SOCK / 用户额外点名的变量进入探测程序。
 */
function probePassthroughEnv(harness) {
  const out = {};
  for (const raw of Array.isArray(harness?.probeEnvPassthrough) ? harness.probeEnvPassthrough : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || !PROBE_ENV_NAME.test(name)) continue;
    if (PROBE_PASSTHROUGH_DENY.some((pattern) => pattern.test(name))) continue;
    const value = envValue(name);
    if (typeof value === 'string' && value.trim()) out[name] = value.trim();
  }
  return out;
}

/**
 * 探测 / 读 help 的启动规格：Windows 的 `.cmd` / `.bat` 不能直接 spawn
 * （Node 22 对 shell:false 的 .cmd 直接 EINVAL），必须像 runner 那样经
 * `cmd.exe /d /s /v:off /c` 执行。
 *
 * 只用于探测参数（`--version` / `--help` 这类静态内容，来自预设、不含用户指令），
 * 所以按 runner 的同一套规则加引号。出现引号、换行、NUL 或 `%` 时返回 null
 * （fail-closed：不猜转义），由调用方当成探测失败处理。
 */
export function probeInvocation(command, args) {
  if (!IS_WIN || !isWindowsShim(command)) return { command, args, verbatim: false };
  const parts = [command, ...args].map((part) => String(part));
  if (parts.some((part) => /["\r\n\0%]/.test(part))) return null;
  const line = parts.map((part) => `"${part}"`).join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/v:off', '/c', `"${line}"`],
    verbatim: true,
  };
}

export function probeVersion(command, { args = ['--version'], env = {} } = {}) {
  const key = versionKey(command, args, env);
  const cached = detectCache.get(key);
  // 过期了也先用旧值：版本号不是会在一秒内变的东西。让刷新在后台跑，
  // 前台的这条路径就永远不会为了「可能变了」去堵事件循环。
  if (cached) {
    if (!freshEnough(cached, Boolean(cached.value?.ok))) {
      probeVersionAsync(command, { args, env }).catch(() => {
        /* 后台刷新失败就继续用旧值 */
      });
    }
    return cached.value;
  }

  let value = { version: '', ok: false };
  try {
    const inv = probeInvocation(command, args);
    if (inv) {
      const result = spawnSync(inv.command, inv.args, {
        encoding: 'utf8',
        // 3.5 秒够了：`--version` 是纯本地读取。跑满 8 秒的那种（Electron 打包的
        // CLI 会先把整个 runtime 引一遍）说明它根本不是在报版本，等下去也只是
        // 让首屏多卡 8 秒，然后照样拿不到版本号。
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: inv.verbatim,
        env: probeEnv(env),
      });
      value = versionFrom(result);
    }
  } catch {
    value = { version: '', ok: false };
  }
  detectCache.set(key, { at: Date.now(), value });
  return value;
}

// 同一个命令的并发探测只跑一次：十个 Harness 里常常有好几个共用同一个 CLI，
// 缓存还没落的时候一起打进来，会把同一个 `--version` 跑十遍。
const inFlightProbes = new Map();

export function probeVersionAsync(command, { args = ['--version'], env = {} } = {}) {
  const key = versionKey(command, args, env);
  const cached = detectCache.get(key);
  if (cached && freshEnough(cached, Boolean(cached.value?.ok))) return Promise.resolve(cached.value);

  const pending = inFlightProbes.get(key);
  if (pending) return pending;

  const inv = probeInvocation(command, args);
  if (!inv) return Promise.resolve({ version: '', ok: false });

  const task = runOnce(inv.command, inv.args, {
    timeout: PROBE_TIMEOUT_ASYNC_MS,
    env: probeEnv(env),
    verbatim: inv.verbatim,
  })
    .then((result) => {
      const value = versionFrom(result);
      detectCache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      inFlightProbes.delete(key);
    });
  inFlightProbes.set(key, task);
  return task;
}

/**
 * 一次 `--help` 要跑哪条命令。
 *
 * 默认从已有的 versionArgs / probeArgs 推：把结尾的 `--version` 换成 `--help`。
 * 这样预设只维护一份「这个 CLI 的入口长什么样」，不会出现 version 用 `{entry}`、
 * help 却忘了填的错位。子命令差异明显的（codex exec、dsh headless）用 helpArgs
 * 显式声明——顶层 help 里根本看不到子命令的开关。
 */
export function helpArgsOf(harness) {
  if (!harness || typeof harness !== 'object') return [];
  if (Array.isArray(harness.helpArgs) && harness.helpArgs.length) return harness.helpArgs;
  const base =
    Array.isArray(harness.probeArgs) && harness.probeArgs.length
      ? harness.probeArgs
      : Array.isArray(harness.versionArgs) && harness.versionArgs.length
        ? harness.versionArgs
        : ['--help'];
  const at = base.lastIndexOf('--version');
  return at === -1 ? [...base, '--help'] : [...base.slice(0, at), '--help'];
}

/** help 文本最多留 200 KB：正常 CLI 十几 KB，再多的部分是异常刷屏。 */
const HELP_MAX_CHARS = 200_000;
const HELP_TTL_MS = 10 * 60_000;
const helpCache = new Map();

/**
 * 读一次 `--help`，供能力检测使用。
 *
 * 与探版本分开的理由：`--version` 3.5 秒就够，而 codebuddy 这类打包成单文件的
 * CLI 光加载 bundle 就要十几秒；混用一个超时会把「能测」变成「测不出来」。
 *
 * 退出码不作为唯一判据：有些 CLI 把 help 打到 stderr、然后以非零码退出，
 * 但文本本身是完整的。只要能看到 Usage/用法 或至少一行正文，就算读到了。
 */
export async function readHelpAsync(harness, { timeout = 20_000, refresh = false } = {}) {
  const command = harness?.resolvedCommand || harness?.command || '';
  const args = helpArgsOf(harness);
  if (!command) {
    return { ok: false, text: '', error: PROBE_ERRORS.noCommand, durationMs: 0, args };
  }
  // 没定位到安装时，参数里还留着 {entry}/{root}，spawn 只会得到 ENOENT。
  if (/\{(?:entry|root)\}/.test([command, ...args].join(' '))) {
    return { ok: false, text: '', error: PROBE_ERRORS.notLocated, durationMs: 0, args };
  }

  const key = `help:${command}:${args.join('\u0000')}`;
  const cached = helpCache.get(key);
  if (!refresh && cached && Date.now() - cached.at < HELP_TTL_MS) return cached.value;

  const started = Date.now();
  const inv = probeInvocation(command, args);
  const result = inv
    ? await runOnce(inv.command, inv.args, {
        timeout,
        // 以前这里只传了 harness.env（没有 process.env/补全后的 PATH），绝对路径的
        // CLI 能跑，但它调起的 node/子命令在 macOS GUI 下常找不到；与版本探测统一。
        env: probeEnv(runAsNodeEnv(command, { ...probePassthroughEnv(harness), ...(harness.env || {}) })),
        verbatim: inv.verbatim,
      })
    : { status: -1, stdout: '', stderr: '' };
  const text = `${result.stdout || ''}\n${result.stderr || ''}`.slice(0, HELP_MAX_CHARS);
  const usage = /(?:^|\n)\s*(?:usage|用法)\s*[:：]/i.test(text);
  const value = {
    ok: usage || (result.status === 0 && text.trim().length > 0),
    text,
    error: usage || text.trim() ? '' : PROBE_ERRORS.emptyHelp,
    durationMs: Date.now() - started,
    args,
  };
  helpCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * 从 YAML 的 refs 段里读出指定键的值。
 *
 * 只认这一段、只认给定的键：不需要通用 YAML 解析器，也不会因为文件里别的
 * 结构变化而读错。读不到就返回 null，调用方回落到原有判断。
 */
export function readCredentialRefs(file, keys) {
  if (!file || !Array.isArray(keys) || !keys.length) return null;
  // 与 profile 读取共用受限读取：只接受普通文件、不跟随符号链接、上限 512 KiB。
  const text = readBoundedRegularFile(file);
  if (text === null) return null;
  const wanted = new Set(
    keys.filter((key) => typeof key === 'string' && key.trim()).map((key) => key.trim()),
  );
  const out = Object.create(null);
  let inRefs = false;
  for (const line of text.split('\n')) {
    if (line.trim() === 'refs:') {
      inRefs = true;
      continue;
    }
    if (inRefs && /^\S/.test(line)) break;
    if (!inRefs) continue;
    const match = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!match || !wanted.has(match[1])) continue;
    out[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** 凭据状态：
 *   ready   —— 需要的密钥已经在环境或设置里，或本地能找到登录记录
 *   missing —— 明确缺少凭据，调用一定会失败，界面上要提前说明
 *   unknown —— 需要账号授权，但没有可离线确认的凭据文件
 */

/** JSONC 去注释（字符串内的 `//` / `/*` 不动）：只用于配置文件识别的正则匹配。 */
function stripJsonComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 只读检查 preset 声明的配置文件：文件里有没有它自带的 API Key / 自定义供应商。
 *
 * 先 stat 再读：只接受尺寸有上限的普通文件，避免把大文件 / 设备文件 / FIFO 同步读爆
 * （这些路径都在用户目录、同机进程可写）。只返回是否命中，绝不返回文件内容。
 */
/**
 * 登录型 auth 的路径解析：声明了 homeEnv（如 Codex 的 CODEX_HOME）时，
 * `%CODEX_HOME%` 统一解析成唯一有效目录——环境变量非空且是绝对路径就只用它，
 * 否则回落到 homeDefault（~/.codex）。避免旧 ~/.codex 残留与 CODEX_HOME 并集
 * 造成「界面已就绪、实际子进程用的目录里没凭据」的误判。
 */
function authHomeBase(auth) {
  const homeEnv = typeof auth?.homeEnv === 'string' ? auth.homeEnv.trim() : '';
  if (!homeEnv) return '';
  const raw = envValue(homeEnv);
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value) {
    const expanded = expandHome(value);
    if (path.isAbsolute(expanded)) return path.normalize(expanded);
  }
  return expandHome(auth.homeDefault || '');
}

function authPathFor(file, auth) {
  const text = String(file || '');
  const homeEnv = typeof auth?.homeEnv === 'string' ? auth.homeEnv.trim() : '';
  if (!homeEnv) return expandHome(text);
  const token = `%${homeEnv}%`;
  if (!text.includes(token)) return expandHome(text);
  const base = authHomeBase(auth);
  if (!base) return text;
  return path.normalize(text.split(token).join(base));
}

function configCheckMatches(check, auth) {
  if (!check || typeof check !== 'object') return false;
  const file = authPathFor(check.file || '', auth);
  if (!file) return false;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size > 512 * 1024) return false;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  if (!text || text.length > 512 * 1024) return false;
  if (!(check.pattern instanceof RegExp)) return false;
  const subject = check.jsonc ? stripJsonComments(text) : text;
  // 预设里的正则没有 g/y 标志；仍重置一次，避免将来复制到别处后带状态。
  check.pattern.lastIndex = 0;
  return check.pattern.test(subject);
}

/**
 * login 型 Harness 的可用凭据来源（只用于界面措辞，不参与执行决策）：
 *   secret     —— 用户在 icolink 里填的 API Key（登录型是可选项）
 *   env        —— 进程环境里已经有的 API Key 变量
 *   config     —— CLI 自己的配置文件里已经配好了 API Key / 自定义供应商
 *   credential —— 本地留下的账号登录凭据文件
 *   ''         —— 都没发现（仍可能能用，只是无法离线确认）
 */
export function authSourceFor(harness, secrets) {
  const auth = harness?.auth;
  if (!auth || auth.mode !== 'login') return '';
  const keys = Array.isArray(auth.envKeys) ? auth.envKeys : [];
  if (keys.some((key) => String(secrets?.[key] || '').trim())) return 'secret';
  if (keys.some((key) => String(envValue(key) || '').trim())) return 'env';
  for (const check of Array.isArray(auth.configChecks) ? auth.configChecks : []) {
    if (configCheckMatches(check, auth)) return 'config';
  }
  const paths = (auth.credentialPaths || []).map((item) => authPathFor(item, auth)).filter(Boolean);
  return paths.some((item) => existsSync(item)) ? 'credential' : '';
}

const ENV_KEY_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * 设置/环境变量里某个密钥键的有效值（只用于比较，绝不返回给界面/日志）。
 * 仅接受合法大写环境变量名；设置里的值优先于环境变量，与 runner 注入顺序一致。
 */
function externalKeyValue(key, secrets) {
  if (typeof key !== 'string' || !ENV_KEY_NAME.test(key)) return '';
  const fromSecrets =
    secrets && typeof secrets === 'object' && Object.hasOwn(secrets, key)
      ? String(secrets[key] || '').trim()
      : '';
  if (fromSecrets) return fromSecrets;
  const raw = envValue(key);
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 凭据库文件里 refs 段的快照：只含键名与布尔判断所需的最小结构。 */
function credentialRefsSnapshot(harness, extraKey = '') {
  const auth = harness?.auth;
  const refs = auth?.credentialRefs;
  if (!refs) return { file: '', keys: [], values: Object.create(null) };
  const file = expandHome(refs.file || '');
  const keys = [];
  const candidates = [
    ...(Array.isArray(refs.keys) ? refs.keys : []),
    ...(Array.isArray(auth.envKeys) ? auth.envKeys : []),
    extraKey,
  ];
  for (const key of candidates) {
    if (typeof key !== 'string') continue;
    const name = key.trim();
    if (ENV_KEY_NAME.test(name) && !keys.includes(name)) keys.push(name);
  }
  const values = (file && keys.length ? readCredentialRefs(file, keys) : null) || Object.create(null);
  return { file, keys, values };
}

function activeDshKeyForSelection(harness, hint, selection, text) {
  const auth = harness?.auth;
  const refs = auth?.credentialRefs || {};
  const refsKeys = Array.isArray(refs.keys) ? refs.keys : [];
  const envKeys = Array.isArray(auth?.envKeys) ? auth.envKeys : [];
  // apiKeyEnv 只能取声明过且合法的环境变量名，避免任意键 / __proto__ 之类被拿来查环境。
  const allowed = new Set(
    [...refsKeys, ...envKeys, refs.defaultKey].filter(
      (key) => typeof key === 'string' && ENV_KEY_NAME.test(key),
    ),
  );
  const providers = listProviders(text);
  const declared = providers.find((item) => item.name === selection.name);
  if (declared?.apiKeyEnv) return allowed.has(declared.apiKeyEnv) ? declared.apiKeyEnv : '';
  const fallbackName = hint.fallback || '';
  if (selection.name === fallbackName || selection.name === 'deepseek-official') {
    const fallbackKey = typeof refs.defaultKey === 'string' ? refs.defaultKey : envKeys[0] || '';
    return allowed.has(fallbackKey) ? fallbackKey : '';
  }
  return '';
}

function resolveDshCredentialKey(harness) {
  const auth = harness?.auth;
  const refs = auth?.credentialRefs;
  const hint = refs?.providerFrom || harness?.modelPatch?.providerFrom || null;
  const refsKeys = Array.isArray(refs?.keys) ? refs.keys : [];
  if (!hint) {
    if (refsKeys.length !== 1 || !ENV_KEY_NAME.test(refsKeys[0])) {
      return { key: '', confident: false, provider: '' };
    }
    return { key: refsKeys[0], confident: true, provider: '' };
  }
  const file = expandHome(hint.file || '');
  const text = file ? readBoundedRegularFile(file) : null;
  if (text === null || text === '') return { key: '', confident: false, provider: '' };
  const model = typeof harness?.model === 'string' ? harness.model : '';
  const selection = dshProviderSelection(text, {
    id: hint.id || '',
    fallback: hint.fallback || '',
    model,
  });
  if (!selection.confident || !selection.name) {
    return { key: '', confident: false, provider: selection.name || '' };
  }
  const key = activeDshKeyForSelection(harness, hint, selection, text);
  if (!key) return { key: '', confident: false, provider: selection.name };
  return { key, confident: true, provider: selection.name };
}

/**
 * 一次凭据判断所需的 profile + 凭据库快照：只读 profile 与凭据库各一次，
 * 供状态、冲突键、冲突说明共用（finishInspect 传入同一份快照）。
 */
function dshCredentialContext(harness) {
  if (!harness?.auth?.credentialRefs) return null;
  const active = resolveDshCredentialKey(harness);
  const snapshot = credentialRefsSnapshot(harness, active.key);
  return { active, snapshot };
}

function credentialDetailText(keys) {
  return `${keys.join(' 与 ')} 在设置/环境变量与凭据库中的值不一致；这个版本优先用库里的值`;
}

function ownRefValue(snapshot, key) {
  return snapshot.values && Object.hasOwn(snapshot.values, key)
    ? String(snapshot.values[key] || '').trim()
    : '';
}

function activeCredentialState(active, snapshot, envKeySet, secrets) {
  if (!active.confident || !active.key) return null;
  const refValue = ownRefValue(snapshot, active.key);
  const comparable = envKeySet.has(active.key);
  const external = comparable ? externalKeyValue(active.key, secrets) : '';
  if (comparable && refValue && external && refValue !== external) {
    return { status: 'conflict', source: '', conflictKeys: [active.key] };
  }
  const ready = Boolean(refValue) || (comparable && Boolean(external));
  return { status: ready ? 'ready' : 'missing', source: '', conflictKeys: [] };
}

function uncertainCredentialState(snapshot, secrets) {
  // 无法确定 provider 时保守降级：不报 conflict，只要存在任一来源就算 ready。
  const anyRef = snapshot.keys.some((key) => ownRefValue(snapshot, key));
  const anyProvided = snapshot.keys.some((key) => externalKeyValue(key, secrets));
  return { status: anyRef || anyProvided ? 'ready' : 'missing', source: '', conflictKeys: [] };
}

/**
 * env 型凭据状态与冲突键（纯函数：给定快照后不再读盘）。
 *
 * 跨来源比较只针对 iColink 实际允许配置/注入的 auth.envKeys；像 dsh 的
 * WESTLAKE_API_KEY 这类非注入 provider key 只看凭据库里是否存在，不比较宿主
 * 环境（否则宿主旧值会造成用户无法在界面里修复的 conflict 误报）。
 */
function envAuthState(harness, secrets, suppliedContext = null) {
  const auth = harness?.auth;
  if (!auth) return { status: 'none', source: '', conflictKeys: [] };
  const envKeys = Array.isArray(auth.envKeys)
    ? auth.envKeys.filter((key) => typeof key === 'string' && ENV_KEY_NAME.test(key))
    : [];
  const provided = envKeys.map((key) => externalKeyValue(key, secrets)).find(Boolean) || '';
  if (!auth.credentialRefs) {
    return { status: provided ? 'ready' : 'missing', source: '', conflictKeys: [] };
  }
  const context = suppliedContext || dshCredentialContext(harness);
  const active = context?.active || { key: '', confident: false };
  const snapshot = context?.snapshot || { keys: [], values: Object.create(null) };
  return (
    activeCredentialState(active, snapshot, new Set(envKeys), secrets) ||
    uncertainCredentialState(snapshot, secrets)
  );
}

export function authStatusFor(harness, secrets) {
  const auth = harness?.auth;
  if (!auth) return 'none';
  if (auth.mode === 'env') return envAuthState(harness, secrets).status;
  if (auth.mode === 'login') {
    // 账号登录只是其中一条路：环境变量里的 API Key、CLI 自己配置里写好的
    // 自定义供应商、本地登录凭据，命中任意一种都算可用。
    // 都没命中也不能报 missing——可能只是换了存储方式，所以是 unknown。
    return authSourceFor(harness, secrets) ? 'ready' : 'unknown';
  }
  return 'none';
}

/** 探测收尾用：一次算出状态、来源与冲突键，复用同一份快照避免重复读盘。 */
function authOutcomeFor(harness, secrets, credentialContext = null) {
  const auth = harness?.auth;
  if (auth?.mode === 'login') {
    const source = authSourceFor(harness, secrets);
    return { status: source ? 'ready' : 'unknown', source, conflictKeys: [] };
  }
  if (auth?.mode === 'env') return envAuthState(harness, secrets, credentialContext);
  return { status: 'none', source: '', conflictKeys: [] };
}

/** 凭据库里哪些引用/来源指向了不同值；空数组表示没有冲突。 */
export function credentialConflictKeys(harness, secrets) {
  if (!harness?.auth?.credentialRefs) return [];
  return envAuthState(harness, secrets).conflictKeys;
}

export function credentialConflictDetail(harness, secrets) {
  const keys = credentialConflictKeys(harness, secrets);
  if (!keys.length) return '';
  return credentialDetailText(keys);
}

/**
 * 打开登录终端所需的信息。null 表示这个 Harness 不走账号登录。
 * 这里的 command/args 已经被 materialize 填过 {entry}/{root}。
 */
export function loginSpec(harness) {
  const auth = harness.auth;
  if (!auth || auth.mode !== 'login') return null;
  const command = harness.resolvedCommand || harness.command;
  if (!command) return null;
  return {
    command,
    args: Array.isArray(auth.loginArgs) ? auth.loginArgs.map(String) : [],
    env: { ...probePassthroughEnv(harness), ...(harness.env || {}) },
    // 打包后 execPath 是 icolink.exe，必须显式降级成 Node 才能跑 js 入口。
    runAsNode: Boolean(process.versions.electron) && command === process.execPath,
    hint: auth.hint || '',
  };
}

/**
 * 探测计划：把「要跑什么」和「怎么跑」拆开。
 * 同步与异步两条路只在「怎么跑」上不同，跑什么必须一致——否则界面上的
 * 版本号和真正启动时用的命令会对不上，那种错最难查。
 */
function probePlan(harness, platform = process.platform) {
  const prepared = materialize(harness, platform);
  const unresolved = /\{(?:root|entry)\}/;
  // 没找到安装目录时，预设自带的命令或参数还带着占位符，探测没有意义。
  // 必须同时看 args：WorkBuddy 预设的 command 是 process.execPath（永远存在），
  // 占位符只在 args 的 `{entry}` 里。以前只看 command，macOS 上找不到
  // WorkBuddy.app 时反而因为 icolink 自己的 exe 存在而把它误判成「已安装」。
  // 但用户可能已经把「启动命令」改成了真实路径，那种情况必须照常探测，
  // 否则他按提示改了路径，界面还是永远显示「未安装」。
  const execTemplate = [prepared.command, ...(Array.isArray(prepared.args) ? prepared.args : [])].join(' ');
  if (prepared.detectedByInstall === false && unresolved.test(execTemplate)) {
    return { prepared, command: '' };
  }

  const env = runAsNodeEnv(prepared.command, {
    ...probePassthroughEnv(prepared),
    ...(prepared.env || {}),
  });
  const probeArgs =
    prepared.probeArgs && prepared.probeArgs.length
      ? prepared.probeArgs
      : [...(prepared.probePrefix || []), ...(prepared.versionArgs || ['--version'])];
  return {
    prepared,
    command: prepared.command,
    args: probeArgs,
    env,
    // 只改了 command、没动 probeArgs 时，自检参数里的占位符仍然填不上。
    // 这种情况下没法确认版本，但也不该因此把条目判定成坏的。
    measurable: !unresolved.test(probeArgs.join(' ')),
  };
}

/** 探测的统一收尾：拿到 resolved 与 probe 之后，结论只有这一种算法。 */
function finishInspect(plan, resolved, probe, context) {
  const { prepared } = plan;
  // 有些 CLI 会留下一个「占位」启动器，跑起来只提示本体没装。
  // 这种情况必须按未安装处理，否则界面上会多出一个点了就报错的条目。
  const placeholder = !probe.ok && LOOKS_UNINSTALLED.test(probe.version);
  const candidate = Boolean(resolved) && !placeholder;
  // 全机扫描命中的候选与预设安装根命中同等对待：本机找到了就直接锁定为
  // 已安装，不再要求用户二次确认；只有所有来源都没找到时，详情页才露出
  // 手选安装目录的入口。扫描命中的可执行文件必须真的跑通版本探测才算锁定，
  // 同名但无法启动的文件仍按未找到处理（避免把坏文件 / 假文件钉成已安装）。
  const detected = candidate && (prepared.installSource !== 'scan' || probe.ok);
  const credentialContext =
    detected && prepared.auth?.mode === 'env' && prepared.auth?.credentialRefs
      ? dshCredentialContext(prepared)
      : null;
  const auth = detected
    ? authOutcomeFor(prepared, context.secrets, credentialContext)
    : { status: 'none', source: '', conflictKeys: [] };
  const conflictKeys = auth.status === 'conflict' ? auth.conflictKeys : [];
  const result = {
    ...prepared,
    resolvedCommand: detected ? resolved : null,
    detected,
    version: detected ? probe.version : '',
    probeOk: detected && probe.ok,
    authStatus: auth.status,
    // login 型可用凭据从哪来（secret / env / config / credential），供界面说准话；
    // 其它认证模式没有这个区分，给空串。
    authSource: auth.source,
    authDetail: conflictKeys.length ? credentialDetailText(conflictKeys) : '',
    // 稳定参数版（A-10）：英文界面按 keys 拼句，不依赖中文整句查表。
    authDetailKeys: conflictKeys,
    // 这个 Harness 的密钥以它自己的凭据库为准。设置里的密钥仍会注入环境，
    // 但实测这个版本会用库里那份——界面据此把话说清楚，而不是假装已生效。
    authUsesStore: Boolean(prepared.auth?.credentialRefs),
  };
  if (detected) {
    // 预设的安装根没命中、命令本身却解析到了（典型：Codex 在桌面版之外还装了
    // 普通 CLI，或用户把启动命令改成了真实路径）：不能再把「没有在这些位置找到
    // 安装」的说明带在结果上，否则详情页会照着它显示一条自相矛盾的状态。
    delete result.missingHint;
    delete result.missingCode;
    delete result.missingRoots;
  }
  return result;
}

const NOT_PROBED = { version: '', ok: false };

/** 汇总探测结果：路径 + 版本 + 凭据 + 是否可用。同步，只用在脚本与单测里。 */
export function inspectHarness(harness, context = {}, options = {}) {
  const plan = probePlan(harness, options.platform || process.platform);
  if (!plan.command) return finishInspect(plan, null, NOT_PROBED, context);
  const resolved = resolveCommand(plan.command);
  // `probe: false` 只确认命令能否解析，不为了版本号去 spawn 一次子进程。
  // 只读的 MCP 客户端不该因为「看一眼列表」就在本机起进程。但扫描来源必须
  // 真的跑通过 --version 才算锁定：这里优先复用探测缓存，缓存里没有成功结果
  // 就按未验证处理（ok:false），不能让 MCP 列表看到与界面相反的「已安装」。
  let probe;
  if (options.probe === false) {
    if (plan.prepared.installSource === 'scan') {
      const cached =
        resolved && plan.measurable
          ? detectCache.get(versionKey(resolved, plan.args, plan.env))?.value
          : null;
      probe = cached || { version: '', ok: false, skipped: true };
    } else {
      probe = { version: '', ok: Boolean(resolved), skipped: true };
    }
  } else {
    probe =
      resolved && plan.measurable
        ? probeVersion(resolved, { args: plan.args, env: plan.env })
        : { version: '', ok: Boolean(resolved) };
  }
  return finishInspect(plan, resolved, probe, context);
}

/** 只探测一次（不触发全机扫描）；同步与异步两条路共用同一套判定。 */
async function inspectOnceAsync(harness, context, platform = process.platform) {
  const plan = probePlan(harness, platform);
  if (!plan.command) return finishInspect(plan, null, NOT_PROBED, context);
  const resolved = await resolveCommandAsync(plan.command);
  const probe =
    resolved && plan.measurable
      ? await probeVersionAsync(resolved, { args: plan.args, env: plan.env })
      : { version: '', ok: Boolean(resolved) };
  return finishInspect(plan, resolved, probe, context);
}

/**
 * 异步版：一次把所有 Harness 并发探完，等待时间从「总和」变成「最慢那个」，
 * 而且整段期间事件循环是空的——别的会话的流式输出照常往下走。
 *
 * 常见位置与预设安装根都没命中时，才跑（或等待在途的）一次全机扫描，再判定
 * 一遍。扫描结果按进程缓存，随后的同步查询（findHarness / 派活）直接复用，
 * 界面显示与真正启动用的命令不会出现两套结论。
 */
export async function inspectHarnessAsync(harness, context = {}, options = {}) {
  const platform = options.platform || process.platform;
  // 记下首轮开始时的扫描状态：首轮等 resolve/probe 期间别的 Harness 可能刚跑完
  // 一次扫描；那种情况下必须按新扫描结果重试一次，不能因为「现在有新鲜缓存」就跳过。
  const scanAtStart = scanState;
  const first = await inspectOnceAsync(harness, context, platform);
  if (first.detected) return first;
  if (!harness || harness.custom || !PRESET_IDS.has(harness.id)) return first;
  // 用户显式指定了安装目录时，materialize 不会使用扫描候选，也就没必要为它起扫描。
  if (userInstallDir(harness)) return first;
  // 首轮已经用上了同一份新鲜扫描结果（首轮开始前就在），且仍没命中：不必重跑。
  if (scanAtStart && scanState === scanAtStart && Date.now() - scanAtStart.at < SCAN_TTL_MS) {
    return first;
  }
  // context.scanRoots 是测试注入点：只让扫描看临时目录，不碰真实磁盘。
  await ensureMachineScan(context?.scanRoots);
  if (!scanRootsFor(harness)) return first;
  return inspectOnceAsync(harness, context, platform);
}

export function clearDetectCache() {
  detectCache.clear();
  // 重新探测也重算搜索路径：用户可能刚装完 CLI / 改了 shell 配置，
  // 不该被缓存的 PATH 挡到 TTL 过期。
  clearSearchPathCache();
  // 用户点「重新检测」时，能力文本也必须重新读：CLI 刚升级过的场景下，
  // 只清版本缓存会让画像一直停在上一个版本上。
  helpCache.clear();
  // 全机扫描结果同样作废；在途的那次扫描按代号丢弃，不覆盖新结果。
  scanGeneration += 1;
  scanState = null;
  scanInflight = null;
  userRootsCache.clear();
}

export function isWindowsShim(file) {
  return IS_WIN && /\.(cmd|bat)$/i.test(file || '');
}
