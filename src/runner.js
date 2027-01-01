import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { BASE_ENV_NAMES, HOME_DATA_DIR, StreamRedactor, registerSecrets } from './util.js';
import { expandHome, isWindowsShim } from './registry.js';
import { dshProviderName, listProviders, providerKeyOf, readBoundedRegularFile } from './dsh-profile.js';
import { withSearchPath } from './path-env.js';
import { createDshReasoningParser, createStreamParser } from './parsers.js';
import { createUsageScanner, plainUsageModeFor } from './usage-parser.js';
import { createAnsiStripper } from './ansi-stripper.js';
import { createOutputFilter } from './output-filter.js';
import { mergeFilterStats } from './output-filter-report.js';
import { createBoundedCapture } from './raw-capture.js';
import { MAX_STEP_RAW, MAX_STEP_STDERR } from './store/constants.js';
import { hasSubstantiveLine } from './codex-protocol.js';
import { createKnowledgeFilter } from './knowledge-filter.js';
import { STATES } from './status.js';
import { buildSandboxLaunch } from './sandbox/launch.js';
import { buildLimitedCommand } from './sandbox/limits.js';
import { SPILL_LIMITS, createSpillWriter } from './output-spill.js';
import { normalizeHarnessResult } from './harness-adapter.js';
import { nonNegativeNumberOrNull } from './measure.js';

const MAX_OUTPUT_CHARS = 2_000_000;
/**
 * 原始输出预算：在脱敏之前就按字节计费。
 *
 * 2 MB 那个上限统计的是「脱敏后留给人和会话记录看多少」，管不到脱敏器内部。
 * 一段没有换行的数据（或一个没有 END 的 PEM 块）可以在进入 output 之前就
 * 把内存吃满，所以两道预算必须分开：这里按原始字节，超了就收掉进程树。
 * stdout / stderr 分开计，同时另有总量上限——两条流各 8 MB 不该一起占 16 MB。
 */
const MAX_RAW_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_RAW_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * 发出终止请求后，等 close 事件的宽限时间。
 *
 * taskkill 在管道里还有几 MB 未读数据时要几秒才生效，所以不能设得太短；
 * 但也不能不设——kill 失败时 close 永远不来，Promise 不 resolve，
 * 编排层持有的 lane 与全局槽位就永久泄漏了。
 */
const KILL_GRACE_MS = 15_000;

export const OUTPUT_LIMITS = {
  chars: MAX_OUTPUT_CHARS,
  rawStreamBytes: MAX_RAW_STREAM_BYTES,
  rawTotalBytes: MAX_RAW_TOTAL_BYTES,
};

/**
 * 字节预算。返回一个 add(stream, bytes)：true 表示仍在上限内，
 * false 表示这一块已经越界，调用方应停止读取并终止子进程。
 */
export function createByteBudget({
  streamLimit = MAX_RAW_STREAM_BYTES,
  totalLimit = MAX_RAW_TOTAL_BYTES,
} = {}) {
  const perStream = new Map();
  let total = 0;
  return {
    add(stream, bytes) {
      const size = Number(bytes);
      if (!Number.isFinite(size) || size <= 0) return true;
      total += size;
      const used = (perStream.get(stream) || 0) + size;
      perStream.set(stream, used);
      return total <= totalLimit && used <= streamLimit;
    },
    get total() {
      return total;
    },
  };
}
const IS_WIN = process.platform === 'win32';

/**
 * 高权限变量：默认一个都不继承，必须在某个 Harness 里显式点名。
 *
 * - `SSH_AUTH_SOCK` 交给 Agent，等于把本机 SSH 私钥的使用权交出去：它能以
 *   用户身份连任何 known_hosts 里的主机，不只是 git push。
 * - `GIT_SSH_COMMAND` 更直接——值是一段会被执行的命令。
 *
 * 它们仍然可以被授权（有人确实需要 Agent 推代码），但要按 Harness 逐个
 * 放行，而不是「所有 CLI 默认都有」。界面会单独标出这一类变量。
 */
export const HIGH_PRIVILEGE_ENV = ['SSH_AUTH_SOCK', 'GIT_SSH_COMMAND'];

const TOKEN_KEYS = ['ICOLINK_TOKEN', 'ICOLINK_AUTH_TOKEN', 'CONDUCTOR_TOKEN', 'CONDUCTOR_AUTH_TOKEN'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * 即便用户显式点名，也不许透传的名字。
 *
 * `envPassthrough` 存在 `~/.icolink/config.json`，而任何以当前用户运行的
 * Harness 都能改这个文件——允许写 `NODE_OPTIONS` 等于把「用子进程跑代码」
 * 变成「每次 spawn 都执行一段 --require 的代码」，白名单边界就白设了。
 *
 * 只挡「能改变执行方式」的名字，不挡凭据类名字：转发一个父进程本来就有的
 * `XXX_API_KEY` 不会多泄露什么，而挡掉它会让「密钥只在环境里、不写进配置文件」
 * 这种更安全的用法变得不可能。
 */
const ENV_DENY = [/^NODE_OPTIONS$/i, /^NODE_PATH$/i, /^ELECTRON_/i];

/**
 * 构造子进程环境：白名单继承 + 本次显式注入。
 *
 * 优先级从低到高：系统白名单 → Harness 预设 env → 转译端点 → 用户配置的
 * 模型密钥。后三者都是「这个 CLI 自己的东西」，覆盖同名系统变量是合理的；
 * 白名单之外的系统变量一个都不带。
 */
/** 子进程 PATH 补全（两平台同一套：补全目录里的 CLI 与它们的依赖在运行时也能找到）；显式拉黑 PATH 时不动。 */
function fillSearchPath(env, blockedNames) {
  if (blockedNames.has('path')) return;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = withSearchPath({ [pathKey]: env[pathKey] || '' })[pathKey];
}

export function buildChildEnv({ harness, extraEnv, secrets, passthrough } = {}) {
  const allow = new Set(BASE_ENV_NAMES.map((name) => name.toLowerCase()));
  // 每个 Harness 自己的清单排在前面，`passthrough` 参数留给直接调用
  // buildChildEnv 的场景（模型清单探测、单测）。两者都只做「加白」。
  const asked = [
    ...(Array.isArray(harness?.envPassthrough) ? harness.envPassthrough : []),
    ...(Array.isArray(passthrough) ? passthrough : []),
  ];
  // 黑名单优先：某个 Harness 明确不要的变量，即便是系统白名单里的也摘掉。
  // 典型场景是 `HTTP_PROXY`——Agent 要走直连时，继承来的代理只会让请求失败。
  const blockedNames = new Set(
    (Array.isArray(harness?.envBlocked) ? harness.envBlocked : [])
      .filter((name) => typeof name === 'string' && ENV_NAME.test(name))
      .map((name) => name.toLowerCase()),
  );
  for (const name of blockedNames) allow.delete(name);
  for (const name of asked) {
    if (typeof name !== 'string' || !ENV_NAME.test(name)) continue;
    // 同一个名字同时出现在两份清单里时按黑名单算：否则「不要代理」会被
    // 后面的加白重新打开，而用户看到的配置是两项都在。
    if (blockedNames.has(name.toLowerCase())) continue;
    if (ENV_DENY.some((pattern) => pattern.test(name))) continue;
    allow.add(name.toLowerCase());
  }

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    // 空白值等同于未设置（例如 CODEX_HOME='   '），首尾空白统一 trim，
    // 与 auth 路径解析和探测环境（probePassthroughEnv）看到的值一致。
    if (typeof value !== 'string' || !value.trim()) continue;
    if (!allow.has(key.toLowerCase())) continue;
    env[key] = value.trim();
  }

  // 探测阶段补全过的搜索路径同样要交给真正执行的子进程：GUI 进程的 PATH 只有
  // 系统目录（macOS）、新装的 CLI 不在 PATH（Windows），而 npm 装的 CLI 是
  // `#!/usr/bin/env node` 脚本，PATH 缺 node 所在目录时连启动都失败。这里只补
  // PATH（追加用户级常见目录与登录 shell PATH），其它环境变量仍严格按白名单；
  // 显式拉黑 PATH 的 Harness 保持原样。
  fillSearchPath(env, blockedNames);

  Object.assign(env, {
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    CI: '1',
    ICOLINK_CHILD: '1',
  });
  // 父进程可能正以 Electron 的 node 模式运行，别把这个开关传染给普通 CLI。
  delete env.ELECTRON_RUN_AS_NODE;

  // 预设声明的环境变量优先级最高。
  if (harness?.env && typeof harness.env === 'object') Object.assign(env, harness.env);

  // 转译层给的端点要盖过预设里的地址，否则子进程还是直连网关。
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!ENV_NAME.test(key)) continue;
      if (typeof value !== 'string' || !value) continue;
      env[key] = value;
    }
  }

  // 用户在设置里填的模型密钥：只进这一个子进程的环境，且要盖过继承来的同名变量。
  if (secrets && typeof secrets === 'object') {
    for (const [key, value] of Object.entries(secrets)) {
      if (!ENV_NAME.test(key)) continue;
      if (typeof value !== 'string' || !value) continue;
      env[key] = value;
    }
  }

  // 绝不把指挥台自己的令牌交给子进程（含旧版本遗留的变量名）。
  // 按小写比对：Windows 的环境变量名不区分大小写，父进程里写成 `Icolink_Token`
  // 会被上面那道（同样不区分大小写的）白名单放进来，再躲过精确匹配的删除。
  const blocked = new Set(TOKEN_KEYS.map((name) => name.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (blocked.has(key.toLowerCase())) delete env[key];
  }

  // 这一次真正注入了哪些像凭据的变量，登记进进程级脱敏表。
  //
  // 为什么在这里而不是在读取配置的地方：只有这里知道「合并之后、过滤之后、
  // 实际交给子进程的东西」是什么。用户填的自定义网关令牌形状上千奇百怪，
  // 形状规则认不出来，只能按值抹。登记的是值，落盘的是名字（见 run.envPolicy）。
  registerSecrets(secretValuesOf(env));
  return env;
}

/**
 * 名字像凭据的环境变量。
 *
 * 只按名字圈定范围，不把每个变量都当密钥——`PATH`、`LANG` 也登记进去的话，
 * 正文里每个 `/usr/bin` 都会被抹成占位符，输出直接没法读。
 */
const SECRETISH_ENV = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION)/i;

function secretValuesOf(env) {
  const values = [];
  for (const [key, value] of Object.entries(env)) {
    if (SECRETISH_ENV.test(key)) values.push(value);
  }
  return values;
}

// 认得出「没登录/没凭据/模型没配好」的短讯息。限制长度是为了避免把正常分析里
// 出现的 401、unauthorized 之类的词误判成失败。
//
// 「模型没配好」这一类必须一起认出来：CLI 遇到配置缺失时照样以 0 退出，
// 只把一句报错当正文打出来（实测 WorkBuddy：`Custom model custom-local:xxx
// has no endpoint url configured…`）。不拦下来，这句话就会被当成某位 Agent 的
// 发言，一路汇总进最终答案，用户看到的是一份「有条有理的胡说」。
const SETUP_FAILURE =
  /(authentication required|please use \/login|not logged in|missing_credential|no api key|invalid api key|api key not set|unauthorized|has no endpoint url configured|no endpoint url|model not configured|invalid model)/i;

function looksLikeSetupFailure(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 600) return false;
  return SETUP_FAILURE.test(value);
}

/**
 * P0-1 / P0-1a / P0-2：正常退出但没有可显示正文时的判定。
 * 「有输出但被展示过滤丢弃」与「模型真的一个字没写」必须给出不同原因与文案。
 */
function emptyOutputOutcome({ filtering, rawHasContent, thinkingLength, stdioPrompt }) {
  if (filtering.droppedAnswer || rawHasContent) {
    const reasonText = filtering.dropReason ? `（原因：${filtering.dropReason}）` : '';
    const unknownEvents = Number(filtering.parserUnknownEvents) || 0;
    const nonJsonLines = Number(filtering.parserNonJsonLines) || 0;
    const degradeBits = [];
    if (unknownEvents) degradeBits.push(`${unknownEvents} 条未识别的 JSON 事件`);
    if (nonJsonLines) degradeBits.push(`${nonJsonLines} 行非 JSON 输出`);
    const degradeNote = degradeBits.length
      ? `其中 ${degradeBits.join('、')} 已按降级处理并保留脱敏原始行。`
      : '';
    const detail = filtering.droppedAnswer
      ? `回答内容被安全过滤丢弃${reasonText}，没有可显示的正文。当前保持 fail-closed 安全取舍，未自动放宽；脱敏后的原始输出可在步骤卡片点「查看原始输出」核对（没有保存时会给出提示）。`
      : `有输出，但经展示过滤后没有可显示的正文。${degradeNote}脱敏后的原始输出可在步骤卡片点「查看原始输出」核对（没有保存时会给出提示）。`;
    return {
      error: thinkingLength > 0 ? `只产出了 ${thinkingLength} 字思考过程，没有正文输出。${detail}` : detail,
      reason: 'output_filtered',
    };
  }
  const base = stdioPrompt
    ? '没有输出。指令是从 stdin 送进去的，这个 Harness 可能不读 stdin。'
    : '没有输出。进程正常退出但一个字都没写：可能是模型侧拒答，或者 CLI 中途结束了这一轮。';
  return {
    error: thinkingLength > 0 ? `只产出了 ${thinkingLength} 字思考过程，没有正文输出。${base}` : base,
    reason: 'empty_output',
  };
}

/**
 * 解释器类命令：参数会被当成代码/脚本解析。
 *
 * `.cmd`/`.bat` 已经从 shim 分支强制走 stdin，但 `cmd.exe` / `powershell.exe`
 * 本身不是 shim，`isWindowsShim()` 认不出来。用户若把它们配成自定义 Harness
 * 的命令、再把 `{prompt}` 放进 args，模型输出就会成为一段被执行的脚本。
 * 这里按 basename 识别，一律改走 stdin。
 */
const INTERPRETER =
  /^(?:cmd|powershell|pwsh|bash|sh|zsh|dash|ksh|wsl|node|nodejs|python|pythonw|python3|perl|ruby|php|deno|bun|java|dotnet)(?:\.exe)?$/i;

function isInterpreter(file) {
  const base =
    String(file || '')
      .split(/[\\/]/)
      .pop() || '';
  return INTERPRETER.test(base);
}

/** 只用于配置里的静态参数；用户指令永远不会走这个函数。 */
function quoteStaticArg(arg) {
  const text = String(arg);
  // cmd.exe 没有可靠的引号转义方式，遇到就直接拒绝，不去猜。
  // `%` 也一并拒绝：`%%` 只在批处理文件内部才还原成 `%`，经 `cmd /d /s /c`
  // 执行时会原样留下两个百分号，而 `%VAR%` 仍会被展开成环境变量值——那里面
  // 正是 runtimeSecrets() 注入的密钥。转义不了就 fail closed。
  // 配置层已经过滤过一遍，这里是纵深防御：即便有路径绕过配置校验也注入不进来。
  if (/["\r\n\0%]/.test(text)) {
    throw new Error('参数含无法安全转义的字符（引号、换行或 %）');
  }
  return `"${text}"`;
}

/**
 * 从用户自己的 dsh profile 补丁里读出默认 provider。
 *
 * 为什么要读：`--patch` 覆盖 `config` 是整块替换语义，provider 与 model 必须
 * 一起给，少一个整个插件就起不来。写死一个 `deepseek-official` 在多数机器上
 * 都对，但用户若在自己的 profile 里换过 provider，写死就会把他改回去。
 *
 * 只读一个几十字节的 YAML，不启子进程；读不到就回落到出厂默认值。
 */
export function dshProviderFrom(spec, model = '') {
  const hint = spec?.providerFrom;
  if (!hint) return '';
  const file = expandHome(hint.file || '');
  if (!file) return hint.fallback || '';
  const text = readBoundedRegularFile(file);
  if (text === null) return hint.fallback || '';

  // 1) profile 自己点名了 agent-default-model，就照它的 provider 走。
  // 2) 没点名时，看它声明了哪些 provider：
  //    - 只有一个，就是它（例如用户自建的 westlake 网关）；
  //    - 多个，选声明了当前模型的那一个，唯一命中才用。
  //    这一步是「不要粗暴」的关键：以前读不到就直接落回 deepseek-official，
  //    于是 GUI 用 westlake、icolink 用 deepseek-official，两边各自读不同的
  //    密钥引用——GUI 正常、icolink 报 Invalid token，查起来像“key 又坏了”。
  // 解析规则与凭据检查共用 dsh-profile.js，避免两处选择 provider 漂移。
  return dshProviderName(text, { id: hint.id || '', fallback: hint.fallback || '', model });
}

/**
 * 选中 provider 的线协议（`api` 字段）。
 *
 * 转译层只在「发请求的那一层说 Anthropic Messages」时才有意义。dsh 的自建
 * provider 常常是 `openai-completions`，此时它自己就发 OpenAI 请求，再套一层
 * 转译纯属多余——界面上那个开关该消失，而不是让用户猜。
 */
export function providerApiOf(spec, provider) {
  const hint = spec?.providerFrom;
  if (!hint || !provider) return '';
  const file = expandHome(hint.file || '');
  if (!file) return '';
  const text = readBoundedRegularFile(file);
  if (text === null) return '';
  const found = listProviders(text).find((item) => item.name === provider);
  return found ? found.api : '';
}

// provider 解析（含带引号 provider 键归一化）由 src/dsh-profile.js 提供。

/**
 * 生成「provider 层」的 overlay：把用户填的接口地址写进选中的 provider。
 *
 * 为什么必须连整块 providers 一起写：`--patch` 对 config 是整块替换，只写
 * `baseURL` 会让插件因为缺必填项不激活。这里把 profile 自己声明的 providers
 * 原样搬过来，只改选中那一项的 baseURL。
 *
 * 拿不到 providers 段（例如用户没写过 profile patch）时返回空串，保持原行为：
 * 不猜、不编一份可能缺字段的配置。
 */
export function providerOverlay(spec, provider, baseUrl) {
  const hint = spec?.providerFrom;
  const address = String(baseUrl || '').trim();
  if (!hint || !provider || !address) return '';
  const file = expandHome(hint.file || '');
  if (!file) return '';
  const text = readBoundedRegularFile(file);
  if (text === null) return '';
  const lines = text.split(String.fromCharCode(10));
  let start = -1;
  let indent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== 'providers:') continue;
    indent = line.length - line.trimStart().length;
    start = i;
    break;
  }
  if (start < 0) return '';
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const deep = line.length - line.trimStart().length;
    if (line.trim() && deep <= indent) break;
    block.push(line);
  }
  if (!block.length) return '';

  // 在 providers 段里找目标 provider，只动它自己的 baseURL（带引号键同样匹配）。
  let keyAt = -1;
  for (let i = 0; i < block.length; i += 1) {
    const line = block[i];
    const deep = line.length - line.trimStart().length;
    if (deep !== indent + 2) continue;
    if (providerKeyOf(line) === provider) {
      keyAt = i;
      break;
    }
  }
  if (keyAt < 0) return '';

  let end = block.length;
  for (let i = keyAt + 1; i < block.length; i += 1) {
    const line = block[i];
    const deep = line.length - line.trimStart().length;
    if (line.trim() && deep <= indent + 2) {
      end = i;
      break;
    }
  }
  let replaced = false;
  for (let i = keyAt + 1; i < end; i += 1) {
    const line = block[i];
    if (!line.trim().startsWith('baseURL:')) continue;
    const pad = line.slice(0, line.length - line.trimStart().length);
    block[i] = `${pad}baseURL: "${address}"`;
    replaced = true;
    break;
  }
  if (!replaced) {
    // provider 没写 baseURL（用默认端点）时补一行，缩进跟着同块第一条字段。
    const sample = block[keyAt + 1] || '';
    const pad = sample.slice(0, sample.length - sample.trimStart().length) || ' '.repeat(indent + 4);
    block.splice(keyAt + 1, 0, `${pad}baseURL: "${address}"`);
  }
  return ['- id: llm-pi-ai', '  config:', '    providers:', ...block].join(String.fromCharCode(10));
}

/**
 * 计算模型 overlay 参数（`--patch <file>`）的插入下标。
 *
 * dsh 的 `--patch` 是启动器选项，必须紧跟 profile 名（headless）之后：启动器
 * 遇到第一个 app 级选项（--json / --permission-mode …）就把后面的参数原样交给
 * app，再出现 --patch 会被 headless 判成 unknown option。预设用 after 声明
 * profile 名，用 before 兜底；都没命中时插在指令前面。
 */
export function modelPatchIndex(args, promptAt, spec = {}) {
  let at = promptAt;
  const after = typeof spec.after === 'string' ? spec.after : '';
  if (after) {
    const found = args.indexOf(after);
    if (found !== -1 && found < promptAt) at = found + 1;
  }
  for (const flag of Array.isArray(spec.before) ? spec.before : []) {
    const found = args.indexOf(flag);
    if (found !== -1 && found < at) at = found;
  }
  return at;
}

/**
 * 把模型名写成一份 overlay，供 `--patch` 读。
 *
 * 有些 CLI（dsh）既没有模型环境变量，也没有 `--model` 参数：模型是它自己
 * profile 配置里的一项。要按次覆盖，只能叠一层 patch 文件。
 *
 * 文件写在数据目录而不是工作目录：它是调用参数的一部分，不该出现在用户的
 * 仓库里，也不该因为换工作目录就失效。内容没变就不重写，避免每次运行都动盘。
 *
 * @returns {string} 可以交给 `--patch` 的绝对路径；不需要或写不出来时是空串。
 */
function modelPatchPath(harness, model) {
  const spec = harness.modelPatch;
  if (!spec) return '';
  // 文件名来自预设，这里再挡一次路径分隔符：拼进 --patch 的东西必须是一个
  // 我们自己生成的固定名字，不能有任何来自外部的成分。
  const file = String(spec.file || '');
  if (!/^[A-Za-z0-9_-]{1,40}\.ya?ml$/.test(file)) return '';
  const template = typeof spec.yaml === 'string' ? spec.yaml : '';
  if (!template.includes('{model}')) return '';

  const provider = dshProviderFrom(spec, model || '');
  if (template.includes('{provider}') && !provider) return '';

  const dir = path.join(HOME_DATA_DIR, 'patches');
  const target = path.join(dir, file);
  // 用户填了接口地址时，必须把地址写到**选中的 provider** 上：dsh 的每个
  // provider 自带 baseURL，光改环境变量（DEEPSEEK_BASE_URL）只对内置的
  // deepseek provider 有效，自建 provider（如 westlake）根本不读它。
  // 开了转译时，provider 的地址要写成转译层端点（baseUrlForCli），
  // 上游地址由转译层自己去转发；否则这里写的上游会把转译层绕过去。
  const endpoint = harness.baseUrlForCli || harness.baseUrl;
  const providerBlock = providerOverlay(spec, provider, endpoint);
  // 没选模型时也要写 provider 块：转译端点必须落进 provider 的 baseURL，
  // 否则「界面显示自动转译已开」而实际请求绕过转译层。
  const modelBlock = model ? template.replace(/\{provider\}/g, provider).replace(/\{model\}/g, model) : '';
  const content = [providerBlock, modelBlock].filter(Boolean).join(String.fromCharCode(10));
  if (!content) return '';
  try {
    mkdirSync(dir, { recursive: true });
    let current = '';
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      /* 还没有这个文件，照常写 */
    }
    if (current !== content) writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 写不进去就别塞一个不存在的路径给 CLI：那会让它直接报「读不到 overlay」，
    // 而用户看到的是「模型名填了却跑不起来」。不生效至少还是能跑。
    return '';
  }
  return target;
}

/**
 * 把预设描述翻译成一次真实调用。
 *
 * 安全约束：
 * - 永远 shell:false。原生 exe 直接 argv 传参，不存在 shell 解析。
 * - Windows 的 .cmd/.bat 无法被 Node 直接 spawn，只能经由 cmd.exe；
 *   此时指令强制改走 stdin，命令行里只剩配置文件里的静态参数。
 * - 解释器类命令（cmd.exe / powershell.exe / node / python…）同样强制走
 *   stdin，理由见 isInterpreter()。
 */
export function buildInvocation(harness, prompt) {
  const model = typeof harness.model === 'string' ? harness.model : '';
  const resolved = harness.resolvedCommand || harness.command;
  const shim = IS_WIN && isWindowsShim(resolved);
  const interpreter = isInterpreter(resolved);
  // 显式声明的传输方式优先；旧字段 promptMode 仍能读，避免老配置失效。
  // shim / 解释器两条路强制 stdin：命令行走 cmd.exe 时，任何引号与百分号
  // 都可能被二次解析，把用户指令拼进去等于让它变成一段被执行的命令。
  const declared = harness.promptTransport || (harness.promptMode === 'stdin' ? 'stdin' : 'argv');
  const promptMode = shim || interpreter ? 'stdin' : declared === 'stdin' ? 'stdin' : 'argv';
  const hasPromptPlaceholder = harness.args.some((arg) => String(arg).includes('{prompt}'));
  const useStdin = promptMode === 'stdin' || !hasPromptPlaceholder;

  // 模型补丁的开关必须排在任务文本之前：`dsh headless <flags> <task…>` 里
  // 任务之后的一切都会被当成任务内容，追加开关等于把参数念给模型听。
  const patchFile = modelPatchPath(harness, model);
  const patchArgs = patchFile ? [harness.modelPatch.flag || '--patch', patchFile] : [];

  const args = [];
  // 指令在参数里的位置。走 stdin 时这个位置会被跳过，但仍要记住它——
  // 后面插开关时要插在「指令本该在的地方」，不能插到别人后面。
  let promptAt = -1;
  // 指令作为 argv 元素落进 args 时的下标：找 `--output-format` 要跳过它，
  // 否则用户指令恰好是 `--output-format` 时会被当成启动开关。
  let promptArgAt = -1;
  for (const raw of harness.args) {
    const text = String(raw).replace(/\{model\}/g, model);
    if (!text.includes('{prompt}')) {
      args.push(text);
      continue;
    }
    promptAt = args.length;
    if (!useStdin) {
      promptArgAt = args.length;
      args.push(text.replace(/\{prompt\}/g, prompt));
    }
  }
  if (promptAt === -1) promptAt = args.length;

  // 预设声明的模型开关（codex 的 -m / cursor、qwen、opencode 的 --model）：
  // 只在用户选了模型时追加；不选就不传任何参数，完全沿用 CLI 自己的配置。
  // 位置放在子命令之后、第一个选项或指令之前：`exec -m x <prompt>` 与
  // `--model x -p <prompt>` 都成立，也不会把 `-p` 和它的值拆开。
  // 用户自己在参数里写了同名开关（-m / --model，含 --model=xxx）时不再重复追加。
  const modelFlag = Array.isArray(harness.modelArgs) ? harness.modelArgs : [];
  const modelFlagTokens = [
    ...new Set(
      modelFlag
        .map((item) => String(item))
        .filter((item) => item.startsWith('-') && !item.includes('{model}'))
        .flatMap((flag) => (flag === '-m' || flag === '--model' ? ['-m', '--model'] : [flag])),
    ),
  ];
  const alreadyHasModelFlag = args.some(
    (arg, i) =>
      i !== promptArgAt && modelFlagTokens.some((flag) => arg === flag || String(arg).startsWith(`${flag}=`)),
  );
  if (
    model &&
    modelFlag.length &&
    !alreadyHasModelFlag &&
    !harness.args.some((arg) => String(arg).includes('{model}')) &&
    !/["\r\n\0%]/.test(model)
  ) {
    const filled = modelFlag.map((item) => String(item).replace(/\{model\}/g, model));
    let at = promptAt;
    for (let i = 0; i < promptAt; i += 1) {
      if (String(harness.args[i]).startsWith('-')) {
        at = i;
        break;
      }
    }
    args.splice(at, 0, ...filled);
    if (at <= promptAt) promptAt += filled.length;
    if (at <= promptArgAt) promptArgAt += filled.length;
  }

  // 预设声明的必带开关（例如 Codex 的 --skip-git-repo-check）：在非交互场景下
  // 缺了它 CLI 会在非 Git 工作目录直接失败。用户保存过自己的 args 覆盖时预设
  // 默认参数不会生效，所以启动时补在 {prompt} 之前，已有就不重复。
  for (const flag of Array.isArray(harness.ensureFlags) ? harness.ensureFlags : []) {
    if (typeof flag !== 'string' || !/^--[A-Za-z0-9-]+$/.test(flag)) continue;
    const present = args.some((arg, i) => i !== promptArgAt && arg === flag);
    if (present) continue;
    const at = Math.min(promptAt, args.length);
    args.splice(at, 0, flag);
    if (at <= promptArgAt) promptArgAt += 1;
    promptAt += 1;
  }

  // 预设声明的「逐块流」开关（例如 WorkBuddy 的 --include-partial-messages）：
  // 用户可能保存过自己的 args 覆盖，预设里的默认参数就不会生效，所以在这里
  // 真正启动时补上，已有就不重复；只在确实要 stream-json 输出时才加。
  // 两种写法都要认：`--output-format stream-json` 与 `--output-format=stream-json`。
  const partialFlag = harness.partialMessagesFlag;
  if (typeof partialFlag === 'string' && partialFlag && !args.includes(partialFlag)) {
    for (let i = 0; i < args.length; i += 1) {
      if (i === promptArgAt) continue;
      const arg = args[i];
      if (arg === '--output-format' && args[i + 1] === 'stream-json') {
        const at = i + 2;
        args.splice(at, 0, partialFlag);
        if (at <= promptAt) promptAt += 1;
        if (at <= promptArgAt) promptArgAt += 1;
        break;
      }
      if (arg === '--output-format=stream-json') {
        const at = i + 1;
        args.splice(at, 0, partialFlag);
        if (at <= promptAt) promptAt += 1;
        if (at <= promptArgAt) promptArgAt += 1;
        break;
      }
    }
  }

  // 预设声明的结构化事件开关（DSH 的 --json）：用户可能保存过自己的 args
  // 覆盖，预设默认参数不会生效，所以在真正启动时补在 {prompt} 之前——
  // dsh headless <flags> <task> 里任务之后的一切都会被当成任务内容。
  const eventsFlag = harness.jsonEventsFlag;
  if (typeof eventsFlag === 'string' && /^--[A-Za-z0-9-]+$/.test(eventsFlag)) {
    // 判断「是否已有」要跳过指令参数本身：用户的指令恰好是 --json 时不能被
    // 当成已经带了开关；真正插入仍放在指令之前。
    const present = args.some((arg, i) => i !== promptArgAt && arg === eventsFlag);
    if (!present) {
      const at = Math.min(promptAt, args.length);
      args.splice(at, 0, eventsFlag);
      if (at <= promptArgAt) promptArgAt += 1;
      promptAt += 1;
    }
  }

  if (patchArgs.length) {
    const at = modelPatchIndex(args, promptAt, harness.modelPatch);
    args.splice(at, 0, ...patchArgs);
  }
  // 没写 {prompt} 又不用 stdin 时，指令会被彻底丢掉；这种配置在 runner 之外
  // 已经拦过，这里不重复处理。

  if (shim) {
    const line = [resolved, ...args].map(quoteStaticArg).join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      // /v:off 显式关掉延迟展开：`!VAR!` 在开启时同样会被替换，
      // 静态参数里出现感叹号时不该有意外的展开行为。
      args: ['/d', '/s', '/v:off', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
      stdioPrompt: useStdin,
      shim: true,
    };
  }

  // 走 argv 时整段指令（含内联的材料正文）都在命令行里。Windows 的
  // CreateProcess 上限 32767 字符、POSIX 单参数 131072 字节，超了就是
  // spawn 直接 E2BIG/ENAMETOOLONG——用户看到的是「点了发送跑不起来」，
  // 没有任何可诊断的信息。这里提前判一次，并把原因写成一句话。
  if (!useStdin) {
    const total = resolved.length + args.reduce((sum, item) => sum + String(item).length + 1, 0);
    const limit = IS_WIN ? 30_000 : 120_000;
    if (total > limit) {
      const error = new Error(
        `指令与材料合计 ${total} 字符，超过${IS_WIN ? ' Windows 命令行' : '单参数'}上限（${limit}）。` +
          '请减少内联材料，或把长文档放进工作区让 Agent 自己读。',
      );
      error.code = 'prompt_too_long';
      throw error;
    }
  }

  return {
    command: resolved,
    args,
    windowsVerbatimArguments: false,
    stdioPrompt: useStdin,
    shim: false,
  };
}

/**
 * 收掉整棵进程树。onFail 在「终止命令本身没成功」时被调用，
 * 由调用方决定怎么把这个信息带给用户——终止失败和「进程正常退出」
 * 是两件事，不能都写成一句「已终止」。
 *
 * signalCode 也要判断：被信号杀死的进程 exitCode 仍是 null。
 *
 * deps 只给测试用：真实分支没法在这个进程里制造「taskkill 启动失败」或
 * 「两个平台的 kill 都失败」，只能注入替身。生产调用不传，行为与之前一致。
 */
export function killTree(child, onFail, deps = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const report = typeof onFail === 'function' ? onFail : () => {};
  const isWindows = deps.isWindows ?? IS_WIN;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const killImpl = deps.killImpl ?? process.kill;
  if (isWindows) {
    // CLI 通常会再派生孙进程，必须整棵树一起收掉。
    let killer;
    try {
      killer = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
    } catch (error) {
      report(`taskkill 无法启动：${error.message}`);
      return;
    }
    killer.on('error', (error) => report(`taskkill 无法启动：${error.message}`));
    killer.on('close', (code) => {
      // 128 表示「找不到这个进程」——进程已经没了，不算终止失败。
      if (code !== 0 && code !== 128) report(`taskkill 退出码 ${code}`);
    });
    return;
  }
  try {
    killImpl(-child.pid, 'SIGKILL');
  } catch (groupError) {
    try {
      child.kill('SIGKILL');
    } catch {
      report(groupError.message);
    }
  }
}

/**
 * 执行一次 harness 调用，边跑边把脱敏后的输出交给 onChunk。
 * 该函数不会抛出：所有失败都收敛成 status/error，避免编排层被异常打断。
 *
 * secrets 是用户在设置里填的模型密钥（auth.envKeys）：env 型必需；login 型是可选的，
 * 填了就在这里注入子进程环境，没填就完全沿用 CLI 自己的配置/环境，是这个值唯一的去向。
 *
 * extraEnv 是编排层算出来的临时变量（目前只有协议转译的端点地址），
 * 优先级高于预设里的同名变量：否则 CLI 还是直奔网关，转译层白开。
 */
export function executeHarness({
  harness,
  prompt,
  cwd,
  timeoutMs,
  signal,
  onChunk,
  onStderr,
  onTool,
  onActivity = null,
  secrets,
  extraEnv,
  envPassthrough,
  // 仅测试注入：真实流程里 kill 失败需要 15 秒才能观察到兜底，
  // 而「kill 一直不生效」本身无法用真实进程稳定制造。
  killTreeImpl,
  killGraceMs,
  // A-407：沙箱策略由编排层结算（off / enforced / 要求但不可用）。
  // `readOnlyRoots` 是除系统目录外还要只读挂进去的目录（工作区根、.git）。
  sandbox = null,
  sandboxBuild = buildSandboxLaunch,
  // 授权复核钩子：授权时 realpath 与真正 spawn 之间，目录可能被移动并换成
  // 指向工作区外的链接。这个钩子由编排层提供，紧贴 spawn 再解析一次。
  cwdGuard = null,
  // A-407：资源上限（内存 / 进程数 / CPU）。与沙箱叠加：先包沙箱，再套上限。
  limitsPolicy = null,
  limitsBuild = buildLimitedCommand,
  // P2-5：展示/上下文输出软上限（默认 2 MB）与溢出落盘路径（由编排层按数据目录推导）。
  maxOutputChars = MAX_OUTPUT_CHARS,
  spillPath = '',
  // P1-3 阶段 A1：Harness 流式回报累计用量时交给编排层实时判定预算。
  // 返回 { stop: true, action, reason, error } 时立刻终止当前步骤；不返回则继续。
  onUsage = null,
}) {
  const softLimitChars =
    Number.isFinite(Number(maxOutputChars)) && Number(maxOutputChars) >= 1_000
      ? Math.min(20_000_000, Math.floor(Number(maxOutputChars)))
      : MAX_OUTPUT_CHARS;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    // stdout / stderr 各用一个脱敏器：两个流各自有自己的行边界与缓冲尾巴，
    // 共用一个会让 stderr 的尾巴在 flush 时被当成 stdout 喂给 JSON 解析器。
    const redactors = { out: new StreamRedactor(), err: new StreamRedactor() };
    // 数据块边界不保证落在 UTF-8 字符边界上：一个汉字被拆成两个 chunk 时，
    // 各自 toString('utf8') 会得到两个替换字符。用流式解码器把半个字符留到
    // 下一块，close 时再 end() 冲掉尾部。
    const decoders = {
      out: new StringDecoder('utf8'),
      err: new StringDecoder('utf8'),
    };

    // 生命周期状态全部前置声明：finish 是唯一出口，而它可能在 spawn 之前
    // 就被调用（参数不合法），这些变量必须在那时已经就位。
    let invocation = null;
    let child;
    let parser = null;
    // 纯文本 Harness 的展示过滤：CLI 启动横幅 / 会话参数 / 提示词回显 /
    // 钩子状态不进正文。stdout 与 stderr 各用一个实例：行缓冲与状态不能跨流
    // 共享，否则 stderr 的半截诊断会拼进 stdout 正文，流归属也会错。
    // 结构化流（claude-json / dsh-json）的解析器本来就只投影正文，不过滤；
    // 其余格式与 createStreamParser 同口径按 plain 处理。
    // ANSI 清洗放在脱敏器之前：否则颜色码把密钥切两半时既躲过脱敏、又被
    // 展示过滤器拼回连续明文。清洗器线性逐字符，不缓存转义尾巴。
    const structured = harness.streamFormat === 'claude-json' || harness.streamFormat === 'dsh-json';
    let ansiStrippers = null;
    let displayFilters = null;
    // 展示输出统一去掉 knowledge 提交块（plain 与结构化流都过这一层）；
    // 知识空间收集需要原文，单独保留一份去掉展示过滤后的快照。
    // outText 是过了 knowledge 过滤的 stdout 展示文本（有界），收尾时用来
    // 判断 stdout 是否有真正的正文、以及比对 stderr 的重复回答体。
    const displayShared = { outText: '', outAnswer: false };
    const knowledgeFilters = {
      out: createKnowledgeFilter(),
      sub: createKnowledgeFilter(),
      err: createKnowledgeFilter(),
    };
    let knowledgeSource = '';
    // 本次调用各 Harness 回报的用量（token / 费用）。拿不到就是 null，
    // 不按字符数估一个数——统计与预算条把 null 当作「未知」。
    const usage = {
      tokens: null,
      costUsd: null,
      source: 'unknown',
      costSource: 'unknown',
      note: '',
      costNote: '',
    };
    // 预算中途熔断的状态：一旦置位，说明已经请求终止当前步骤，不再重复触发。
    let usageStop = null;
    let lastUsageGuardKey = '';
    let usageScanners = null;
    // eslint-disable-next-line complexity -- 合并三条 usage 来源并触发一次预算判定，集中在一处避免重复上报。
    const mergeUsage = (info) => {
      if (!info || typeof info !== 'object') return;
      const before = `${usage.tokens}|${usage.costUsd}|${usage.source}|${usage.costSource}|${usage.note}|${usage.costNote}`;
      const tokenSource =
        info.source === 'measured' || info.source === 'estimated'
          ? info.source
          : info.source === 'unknown'
            ? 'unknown'
            : '';
      const tokens = nonNegativeNumberOrNull(info.tokens, 1e12);
      if (Number.isFinite(tokens) && tokens !== null && tokenSource !== 'unknown') {
        usage.tokens = Math.round(tokens);
        usage.source = tokenSource || 'measured';
        if (typeof info.note === 'string' && info.note) usage.note = info.note.slice(0, 160);
      }
      const cost = nonNegativeNumberOrNull(info.costUsd, 1e6);
      // 费用与 Token 可以有不同的三态口径（例如 Aider：Token 实测、费用估算）。
      // 显式 costSource: 'unknown' 不会被回退成 measured；缺失费用时保持 null/unknown。
      const explicitCostSource =
        info.costSource === 'measured' || info.costSource === 'estimated'
          ? info.costSource
          : info.costSource === 'unknown'
            ? 'unknown'
            : '';
      const fallbackCostSource = info.source === 'measured' || info.source === 'estimated' ? info.source : '';
      const costSource =
        explicitCostSource === 'unknown'
          ? 'unknown'
          : explicitCostSource || fallbackCostSource || (cost !== null ? 'measured' : 'unknown');
      const costNoteRaw =
        typeof info.costNote === 'string' && info.costNote
          ? info.costNote
          : typeof info.note === 'string'
            ? info.note
            : '';
      if (cost !== null && costSource !== 'unknown') {
        usage.costUsd = Number(cost.toFixed(6));
        usage.costSource = costSource;
        if (usage.source === 'unknown') usage.source = costSource;
        // 费用单独用费用口径的注记：真实回报 $0 与旧版仅 Token 的误报 $0
        // 靠 note 区分，不再共用一个 token 注记（P1-3a）。
        if (costNoteRaw) usage.costNote = costNoteRaw.slice(0, 160);
      } else if (usage.costUsd === null && typeof info.costNote === 'string' && info.costNote) {
        usage.costNote = info.costNote.slice(0, 160);
      }
      const after = `${usage.tokens}|${usage.costUsd}|${usage.source}|${usage.costSource}|${usage.note}|${usage.costNote}`;
      if (after === before || after === lastUsageGuardKey) return;
      if (typeof onUsage !== 'function' || settled || usageStop || signal?.aborted) return;
      let directive = null;
      try {
        directive = onUsage({ ...usage });
        lastUsageGuardKey = after;
      } catch {
        // 预算回调异常不能打断输出解析，也不能提前吃掉去重键：
        // 下一次同一份快照上报时仍要再判一次。
        lastUsageGuardKey = '';
        directive = null;
      }
      if (directive && directive.stop && !settled && !usageStop) {
        usageStop = {
          action: directive.action || 'stop',
          reason:
            typeof directive.reason === 'string' && directive.reason
              ? directive.reason.slice(0, 60)
              : 'budget_exceeded',
          error:
            typeof directive.error === 'string' && directive.error
              ? directive.error.slice(0, 300)
              : '预算用尽，已终止当前步骤',
        };
        terminate(`预算用尽：${usageStop.error}`);
      }
    };
    // stderr 里带思考过程的 Harness（目前是 DSH）专用；没有就是 null。
    let stderrParser = null;
    let settled = false;
    let flushed = false;
    let idleTimer = null;
    let hardTimer = null;
    let killTimer = null;
    let killFailure = '';
    // A-407：沙箱结论。必须和其它生命周期变量一起前置声明——`finish` 可能在
    // spawn 之前就被调用（参数不合法），那时它也要能读到一个确定的值。
    let sandboxInfo = {
      mode: 'off',
      reason: sandbox?.policy?.reason || sandbox?.bypassReason || '未要求沙箱',
    };
    // A-407：资源上限的结论也在 spawn 之前结算，失败同样不 spawn。
    let limitsInfo = { mode: 'off', reason: limitsPolicy?.reason || '未要求资源上限' };

    let output = '';
    // P0-1 / P0-2：脱敏后、展示过滤前的 stdout 原文与原始 stderr（都有硬上限）。
    const rawOutCapture = createBoundedCapture(MAX_STEP_RAW);
    const rawErrCapture = createBoundedCapture(MAX_STEP_STDERR);
    // P1-5：结构化解析降级计数（未知 JSON 事件 / 非 JSON 行）。原始行脱敏后
    // 一并写进 raw 捕获，界面能提示发生了降级并让用户核对原文。
    const parserDegrade = { unknownEvents: 0, nonJsonLines: 0 };
    const handleParserDegrade = (info) => {
      if (!info || typeof info !== 'object') return;
      if (info.kind === 'unknown_json') parserDegrade.unknownEvents += 1;
      else if (info.kind === 'non_json') parserDegrade.nonJsonLines += 1;
      if (typeof info.line !== 'string' || !info.line) return;
      // Claude 非 JSON 行走 out 流时已经由 emit 捕获；其余情况（未知事件、
      // DSH 非 JSON 走 err 诊断）不会进 stdout raw，需要在这里补一份。
      const alreadyCaptured = info.kind === 'non_json' && info.emitted === true && info.stream === 'out';
      if (!alreadyCaptured) rawOutCapture.push(`${info.line.slice(0, 200_000)}\n`);
    };
    // 脱敏后的 stderr 尾部一小段：展示过滤可能把「未就绪」提示当噪声滤掉，
    // 判断假成功时在输出为空的情况下用这份原始副本兜底。
    let stderrTail = '';
    // 思考过程单独攒：不进 output，也不参与「有没有正文」与后续协作者的材料。
    let thinking = '';
    let truncated = false;
    // 'raw' / 'chars' = 不可继续的硬上限（终止进程树）；软上限溢出改走落盘 writer。
    let outputLimitKind = '';
    let softOverflow = false;
    const spillWriter = createSpillWriter({ spillPath, maxChars: SPILL_LIMITS.maxChars });
    const softLimitLabel =
      softLimitChars === MAX_OUTPUT_CHARS ? '2 MB' : `${Math.round(softLimitChars / 1_000)}k 字`;
    const spillVisible = (text) => {
      const outcome = spillWriter.write(text);
      if (outcome.overflow && !outputLimitKind) {
        outputLimitKind = 'chars';
        truncated = true;
        terminate(
          `输出超过 ${softLimitLabel} 展示上限且落盘达到 ${Math.round(SPILL_LIMITS.maxChars / 1_000_000)}M 字硬上限，已终止进程树`,
        );
      }
    };
    const budget = createByteBudget();
    let timedOut = false;
    // 'idle' = 配置的 timeoutMs 内没有任何新字节；'hard' = 整步总时长兜底。
    let timeoutKind = '';
    // 最后一次收到字节的时刻：用来区分「一直在吐字，只是没吐完」和
    // 「从头到尾一个字没有」。两者都是超时，但用户该做的事完全不同。
    let lastDataAt = startedAt;
    // 单步超时按「多久没有新输出」算，而不是「总共跑了多久」：一个持续吐字的
    // 任务不该在固定时刻被腰斩，真正需要担心的是长时间一个字节都没有的卡死。
    // 同时保留一个 2 小时起步的硬上限，防止进程无限期挂着；思考型模型一轮想
    // 二十分钟以上很常见（并会持续有思考内容），30 分钟就把仍在干活的调用砍掉
    // 是之前事故的直接原因。
    const idleLimitMs = Math.max(5_000, Number(timeoutMs) || 0);
    const hardLimitMs = Math.max(idleLimitMs * 6, 2 * 60 * 60_000);

    const env = buildChildEnv({ harness, extraEnv, secrets, passthrough: envPassthrough });

    if (!structured) {
      // 提示词回显要和实际输出走同一条预处理：脱敏之后两边才是同一份文本
      // （含密钥的 prompt 回显会变成相同占位符），才能逐行精确匹配隐藏。
      // 补一个换行再脱敏：输出侧的回显行带换行、走的是按整行 redactLine；
      // 不补换行时 StreamRedactor 的 holdback 会把末尾 `Bearer <token>` 从
      // 空格处切开，导致 prompt 与输出脱敏结果不一致。
      const promptSource = String(prompt ?? '');
      const promptWithNewline = promptSource.endsWith('\n') ? promptSource : `${promptSource}\n`;
      const promptAnsi = createAnsiStripper();
      const promptRedactor = new StreamRedactor();
      const promptChunk = promptAnsi.push(promptWithNewline);
      const promptText = promptRedactor.push(promptChunk) + promptRedactor.flush();
      promptAnsi.flush();
      ansiStrippers = { out: createAnsiStripper(), err: createAnsiStripper() };
      displayFilters = {
        out: createOutputFilter({
          prompt: promptText,
          ansiStripped: true,
          channel: 'out',
          shared: displayShared,
        }),
        err: createOutputFilter({
          prompt: promptText,
          ansiStripped: true,
          channel: 'err',
          shared: displayShared,
        }),
      };
    }

    /**
     * 所有产出都从这里走。
     * - think：只进单独的 thinking 缓冲，不混入正文 output；
     * - 其它：进 output；超过展示软上限后截断内存展示，后续可见文本落盘溢出，
     *   尽量让当前步骤正常收尾；只有原始字节预算或落盘硬上限才终止进程树。
     */
    const emitRaw = (text, streamName) => {
      if (!text) return;
      // 已触硬上限或已判定预算熔断：后续片段一律丢掉。
      if (outputLimitKind || usageStop) return;
      if (streamName === 'think') {
        if (thinking.length >= softLimitChars) return;
        const slice = text.slice(0, softLimitChars - thinking.length);
        if (!slice) return;
        thinking += slice;
        onChunk?.(slice, 'think');
        return;
      }
      if (softOverflow) {
        softOverflow = true;
        spillVisible(text);
        return;
      }
      const room = softLimitChars - output.length;
      if (room <= 0) {
        softOverflow = true;
        truncated = true;
        spillVisible(text);
        return;
      }
      const take = text.slice(0, room);
      if (take) {
        output += take;
        onChunk?.(take, streamName);
      }
      if (text.length > room) {
        softOverflow = true;
        truncated = true;
        spillVisible(text.slice(room));
      }
    };

    // 展示层的第二步：knowledge 提交块不进正文，但知识空间要读到它，
    // 所以先把去掉启动参数的展示文本留一份，再交给 knowledge 过滤器。
    const recordKnowledgeSource = (text) => {
      if (knowledgeSource.length >= MAX_OUTPUT_CHARS) return;
      knowledgeSource += text.slice(0, MAX_OUTPUT_CHARS - knowledgeSource.length);
    };

    let outChunks = [];
    let outChunkChars = 0;
    const recordOutText = (text) => {
      // 只有 plain 流的 Codex stderr 去重会读这份文本；结构化流按 token 发 delta，
      // 不累计，避免每个小片段都复制一遍超长字符串。
      if (!displayFilters || !text) return;
      outChunks.push(text);
      outChunkChars += text.length;
      if (outChunkChars > 200_000) {
        const joined = outChunks.join('');
        const tail = joined.length > 400_000 ? joined.slice(-400_000) : joined;
        outChunks = [tail];
        outChunkChars = tail.length;
      }
    };
    const collectOutText = () => {
      if (!outChunks.length) return '';
      const joined = outChunks.join('');
      return joined.length > 400_000 ? joined.slice(-400_000) : joined;
    };
    const afterDisplay = (text, streamName) => {
      if (!text) return;
      recordKnowledgeSource(text);
      const filter = knowledgeFilters[streamName];
      if (!filter) {
        if (streamName === 'out') recordOutText(text);
        emitRaw(text, streamName);
        return;
      }
      const shown = filter.push(text);
      if (!shown) return;
      if (streamName === 'out') recordOutText(shown);
      emitRaw(shown, streamName);
    };

    const emit = (text, streamName) => {
      if (!text) return;
      if (streamName === 'think') {
        emitRaw(text, streamName);
        return;
      }
      // 展示过滤之前留一份脱敏原文（stdout / sub 合并记入 raw；stderr 在 collect 里捕获）。
      if (streamName !== 'err') rawOutCapture.push(text);
      if (!displayFilters) {
        afterDisplay(text, streamName);
        return;
      }
      const filter = streamName === 'err' ? displayFilters.err : displayFilters.out;
      const visible = filter.push(text);
      if (visible) afterDisplay(visible, streamName);
    };

    /** 把某个流上 knowledge 过滤器滞留的尾行发出去；out 的尾行也计入去重文本。 */
    const flushKnowledgeStream = (name) => {
      const filter = knowledgeFilters[name];
      if (!filter) return;
      const tail = filter.flush();
      if (!tail) return;
      if (name === 'out') recordOutText(tail);
      emitRaw(tail, name);
    };

    /** 收尾单个流的解码器 / 脱敏器 / 解析器残余。 */
    // eslint-disable-next-line complexity -- 在既有收尾分支上增加 usage 扫描器尾巴冲洗。
    const drainStream = (name) => {
      let tail = '';
      try {
        tail = decoders[name].end();
      } catch {
        tail = '';
      }
      if (tail && ansiStrippers) tail = ansiStrippers[name].push(tail);
      let safe = '';
      if (tail) safe += redactors[name].push(tail) || '';
      if (ansiStrippers) {
        const ansiRest = ansiStrippers[name].flush();
        if (ansiRest) safe += redactors[name].push(ansiRest) || '';
      }
      const rest = `${safe}${redactors[name].flush() || ''}`;
      const drainUsageScanner = usageScanners?.[name];
      if (drainUsageScanner && rest) drainUsageScanner.push(rest);
      if (name === 'err' && rest) {
        rawErrCapture.push(rest);
        stderrTail = `${stderrTail}${rest}`.slice(-600);
      }
      if (name === 'err' && !structured && rest && typeof onStderr === 'function') onStderr(rest);
      const segments = [];
      if (name === 'err') {
        if (stderrParser) {
          if (rest) segments.push(...stderrParser.push(rest));
          segments.push(...stderrParser.flush());
        } else if (rest) {
          segments.push({ stream: 'err', text: rest });
        }
      } else {
        if (rest) {
          if (parser) segments.push(...parser.push(rest));
          else segments.push({ stream: 'out', text: rest });
        }
        if (parser) segments.push(...parser.flush());
      }
      // 走 emit 而不是直接 `output +=`：已经判定越界时这里同样要停，
      // 否则解析器残留（claude-json 单行上限 1 MB）能绕开 2 MB 检查
      // 继续进 store / 黑板 / SSE。
      for (const segment of segments) emit(segment.text, segment.stream);
    };

    /** 把解析器残余也放出去；解析器没建时按纯文本处理。只执行一次。 */
    const flushRest = () => {
      // close 与 error 可能先后到达，两边都会想收尾。清一次就够：第二次
      // 执行时缓冲已经空了，重复走一遍只是把「清理」变成了两遍。
      if (flushed) return;
      flushed = true;
      // 先把解码器里剩下的半个字符/尾部字节交给各自的脱敏器，再冲脱敏器与
      // 解析器。顺序不能反：后到的字节必须排在已缓冲文本之后。
      // stdout 与 stderr 分开收尾：stderr 的尾巴要交给 stderr 的解析器，
      // 不能被混进 stdout 的 JSON 行解析。
      for (const name of ['out', 'err']) drainStream(name);
      for (const scanner of Object.values(usageScanners || {})) scanner?.flush();
      // 展示过滤器的滞留尾行也要在 close 的成败判定之前冲出来（否则最后
      // 一行没有换行符时会被误判成空输出）；按各自来源流发出。
      // 先把 stdout 的展示尾行与 knowledge 尾行冲完并判定「有没有正文」，
      // 再冲 stderr 的展示尾行：否则 stderr 的 Codex 重复回答体可能在
      // stdout 尾行还没判定前就被释放出来。
      if (displayFilters) {
        const outTail = displayFilters.out.flush();
        if (outTail) afterDisplay(outTail, 'out');
      }
      flushKnowledgeStream('out');
      if (displayFilters) {
        // 完整 stdout 已过 knowledge 过滤并收齐：判定是否有实质正文，再决定
        // stderr 的 Codex 回答体是否属于重复（诊断行由 err 过滤器另行保留）。
        displayShared.outText = collectOutText();
        displayShared.outAnswer = hasSubstantiveLine(displayShared.outText);
        const errTail = displayFilters.err.flush();
        if (errTail) afterDisplay(errTail, 'err');
      }
      flushKnowledgeStream('sub');
      flushKnowledgeStream('err');
    };

    /**
     * P0-1 / P0-2a：把 raw 与展示文本的差集、加上过滤器上报的丢弃统计，
     * 汇总成 step 上的结构化标记。raw 被截断时差集只作参考，过滤器的
     * droppedAnswer / 诊断截断计数仍然准确。
     */
    const countNonEmptyLines = (text) =>
      String(text || '')
        .split('\n')
        .filter((line) => line.trim()).length;
    const filteringSummary = () => {
      const merged = mergeFilterStats([displayFilters?.out?.stats?.(), displayFilters?.err?.stats?.()]);
      const raw = rawOutCapture.value;
      const stderr = rawErrCapture.value;
      const lineGap = Math.max(
        0,
        countNonEmptyLines(raw) + countNonEmptyLines(stderr) - countNonEmptyLines(output),
      );
      return {
        filteredLines: Math.max(lineGap, merged.droppedLines || 0),
        filteredChars: Math.max(raw.length + stderr.length - output.length, merged.droppedChars || 0),
        droppedAnswer: merged.droppedAnswer === true,
        dropReason: merged.dropReason || '',
        diagnosticsTruncated: merged.diagnosticsTruncated || 0,
        parserUnknownEvents: parserDegrade.unknownEvents,
        parserNonJsonLines: parserDegrade.nonJsonLines,
      };
    };

    /**
     * 唯一出口。除了 state 再给一个结构化的 reason：调用方不该靠 error
     * 文案去分辨「超时」和「退出码非零」——那是给人看的字符串，措辞随时会改。
     */
    // eslint-disable-next-line complexity -- 输出上限/清理/收尾字段集中组装
    const finish = (state, exitCode, error, reason = '') => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
      flushRest();
      // 进程还活着就主动断开管道：终止失败时 close 不会来，data 事件却
      // 还在触发，已收敛的回调会继续往 store 与黑板里写。
      if (child && child.exitCode === null && child.signalCode === null) {
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          try {
            stream?.destroy();
          } catch {
            /* 已经关闭 */
          }
        }
      }
      const spillInfo = spillWriter.summary();
      spillWriter.close();
      const outputLimit =
        softOverflow || spillInfo.spilledChars > 0
          ? {
              limitChars: softLimitChars,
              spilledChars: spillInfo.spilledChars,
              spillSaved: spillInfo.spillSaved,
              spillTruncated:
                spillInfo.spillTruncated || outputLimitKind === 'chars' || outputLimitKind === 'raw',
              ...(spillInfo.spillError ? { spillError: spillInfo.spillError } : {}),
            }
          : null;
      resolve(
        normalizeHarnessResult({
          state,
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          reason,
          output: output.slice(0, softLimitChars),
          // 去掉 knowledge 提交块的展示输出之外，另留一份含提交块的原文快照：
          // 编排层据此收集知识条目与引用，不改变用户看到的正文。
          knowledgeSource: knowledgeSource.slice(0, MAX_OUTPUT_CHARS),
          // P0-1 / P0-2：脱敏后、展示过滤前的原文与 stderr；由编排层写进独立 sidecar，
          // 不进运行记录与公开快照。
          raw: rawOutCapture.value,
          stderr: rawErrCapture.value,
          rawTruncated: rawOutCapture.truncated || outputLimitKind !== '' || softOverflow,
          stderrTruncated: rawErrCapture.truncated,
          filtering: filteringSummary(),
          outputLimit,
          // 思考过程单独返回：调用方按需落库，不混进 output / 后续协作材料。
          thinking: thinking.slice(0, softLimitChars),
          error: error || '',
          durationMs: Date.now() - startedAt,
          truncated,
          stdinMode: invocation?.stdioPrompt ?? false,
          shim: invocation?.shim ?? false,
          // A-407：这次到底隔离没有、用的什么、可写到哪。没隔离也要有理由，
          // 否则界面只能显示「不知道」。
          sandbox: sandboxInfo,
          // A-407：资源上限结论（内存 / 进程数 / CPU，或「没要求」）。
          limits: limitsInfo,
          // Harness 回报的用量（DSH --json / WorkBuddy result / Codex & Aider 输出页脚）；
          // 没回报时字段为 null，费用另有独立三态口径。
          usage: { ...usage },
        }),
      );
    };

    /**
     * 所有终止都走这里：先收进程树，再挂一个「等不到 close」的兜底。
     *
     * 兜底不是保险丝而是必需项：kill 失败时 close 永远不会到达，Promise
     * 不 resolve，编排层的 finally 也不会执行——Harness lane 与全局槽位
     * 会一起永久泄漏，这一轮之后再没有任何任务能跑起来。
     */
    const terminate = (why) => {
      if (settled || killTimer) return;
      const graceMs = Number(killGraceMs) > 0 ? Number(killGraceMs) : KILL_GRACE_MS;
      (killTreeImpl ?? killTree)(child, (message) => {
        killFailure = message;
      });
      killTimer = setTimeout(() => {
        const detail = killFailure ? `；终止命令报告：${killFailure}` : '';
        if (usageStop) {
          finish(
            STATES.CANCELLED,
            null,
            `${usageStop.error}（进程 ${graceMs / 1000} 秒内没有退出，可能仍有残留进程（pid ${child?.pid ?? '未知'}）${detail}）`,
            usageStop.reason,
          );
          return;
        }
        // 终止请求发出之后信号才变成 aborted（超时兜底期间用户又点了停止）：
        // 取消优先。和 close 分支同一口径——那里先看 signal.aborted，再看超时。
        // 不这么判的话，同一次「用户取消 + 杀不掉」会得到两种结论：进程恰好
        // 退出是 CANCELLED，靠兜底收尾是 FAILED。
        //
        // 但不是「只要 aborted 就算取消」：输出越界这类终止已经在先，用户随后
        // 点停止不能把一次真实的失败改写成取消。所以只在「这次终止本来就是
        // 取消」或「只是超时、用户又喊停」时按取消结算。
        const byUser = why === '用户取消';
        const timedOutNow = timeoutKind !== '';
        const cancelledNow = signal?.aborted === true && (byUser || timedOutNow);
        const label = cancelledNow && !byUser ? `${why}；随后用户取消` : why;
        finish(
          // 超时引发的终止失败仍然算超时；「取消后杀不掉」从来不是执行失败。
          cancelledNow ? STATES.CANCELLED : timedOut ? STATES.TIMED_OUT : STATES.FAILED,
          null,
          `已请求终止（${label}），但进程 ${graceMs / 1000} 秒内没有退出，` +
            `可能仍有残留进程（pid ${child?.pid ?? '未知'}）${detail}`,
          cancelledNow ? 'cancelled' : 'kill_timeout',
        );
      }, graceMs);
    };

    const onAbort = () => {
      // 还没 spawn 就被取消：没有进程要收，直接收敛，不必等兜底计时器。
      if (!child) {
        finish(STATES.CANCELLED, null, '已取消', 'cancelled');
        return;
      }
      terminate('用户取消');
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    // 已经取消的 signal 不会因为新注册监听器而**补发** abort 事件：上游先取消、
    // 这一步后启动时，监听器永远等不到回调，函数会一路走到 spawn，起一个注定
    // 被遗弃的子进程（还占着 Harness lane 与全局槽位）。注册完立刻查一次状态，
    // 此时 invocation / 沙箱 / 上限都还没结算，也还没有任何外部副作用。
    if (signal?.aborted) {
      onAbort();
      return;
    }

    try {
      invocation = buildInvocation(harness, prompt);
    } catch (error) {
      // 参数被判为不安全；收敛成一次失败的 step，不要让异常打断整个编排。
      // 「太长」与「不合法」要分开：前者是用户可自己解决的，后者多半是配置问题。
      if (error?.code === 'prompt_too_long') {
        finish(STATES.FAILED, null, error.message, 'prompt_too_long');
        return;
      }
      finish(STATES.FAILED, null, `调用参数不合法：${error.message}`, 'invalid_invocation');
      return;
    }

    // ── A-407：沙箱 ────────────────────────────────────────
    //
    // 决策已经在上层做完（策略结算），这里只负责执行结论。三种情况分开：
    // 1. 要求隔离但做不到 → **在 spawn 之前失败**，绝不静默裸跑；
    // 2. 策略生效 → 用沙箱的 command/args 替换原命令；
    // 3. 未要求隔离 → 照旧，但把「为什么没隔离」记进结果。
    if (sandbox?.policy && sandbox.policy.ok === false) {
      finish(STATES.FAILED, null, sandbox.policy.reason || '要求沙箱但无法提供', 'sandbox_unavailable');
      return;
    }
    if (sandbox?.policy?.mode === 'enforced') {
      // 工具自己的安装目录不一定是系统目录：nvm / setup-node / ~/.local/bin
      // 都在 /usr 之外，不挂进去的话沙箱里连可执行文件都找不到。
      const toolDirs = [path.dirname(process.execPath)];
      if (path.isAbsolute(invocation.command)) toolDirs.push(path.dirname(invocation.command));
      const launch = sandboxBuild({
        mechanism: sandbox.policy.mechanism,
        // 绝对实路径：不能让 spawn 再按 PATH 解析一次，否则探测到一个
        // 真 bwrap、启动时用上另一个同名脚本，「enforced」就是假的。
        mechanismPath: sandbox.policy.mechanismPath || '',
        command: invocation.command,
        args: invocation.args,
        cwd,
        allowNetwork: sandbox.policy.allowNetwork !== false,
        readOnlyRoots: [...toolDirs, ...(Array.isArray(sandbox.readOnlyRoots) ? sandbox.readOnlyRoots : [])],
        readOnlyWorkspace: sandbox.readOnlyWorkspace === true,
      });
      if (!launch) {
        // 探测到了机制却构造不出参数：同样按「不可用」处理，不退回裸跑。
        finish(
          STATES.FAILED,
          null,
          `沙箱机制 ${sandbox.policy.mechanism} 没有可用的参数构造`,
          'sandbox_unavailable',
        );
        return;
      }
      invocation = {
        ...invocation,
        command: launch.command,
        args: launch.args,
        windowsVerbatimArguments: false,
      };
      sandboxInfo = {
        mode: 'enforced',
        mechanism: launch.mechanism,
        allowNetwork: sandbox.policy.allowNetwork !== false,
        writableRoots: launch.writableRoots,
        reason: sandbox.policy.reason || '',
      };
    }

    // ── A-407：资源上限 ────────────────────────────────────
    //
    // 排在沙箱之后：systemd-run 包住的是「沙箱进程 + 它派生的子进程」整棵树，
    // 内存与进程数才统计得全。要求上限但本机做不到时不 spawn。
    if (limitsPolicy && limitsPolicy.ok === false) {
      finish(
        STATES.FAILED,
        null,
        limitsPolicy.reason || '要求资源上限但本机无法提供',
        'resource_limits_unavailable',
      );
      return;
    }
    if (limitsPolicy?.mode === 'enforced') {
      const wrapped = limitsBuild({
        command: invocation.command,
        args: invocation.args,
        limits: limitsPolicy.limits,
        backend: limitsPolicy.backend,
        scope: limitsPolicy.scope || 'user',
      });
      if (!wrapped) {
        finish(
          STATES.FAILED,
          null,
          `资源上限后端 ${limitsPolicy.backend} 没有可用的参数构造`,
          'resource_limits_unavailable',
        );
        return;
      }
      invocation = {
        ...invocation,
        command: wrapped.command,
        args: wrapped.args,
        windowsVerbatimArguments: false,
      };
      limitsInfo = { mode: 'enforced', backend: wrapped.backend, limits: wrapped.limits };
    }

    // 桌面应用里 process.execPath 是 icolink.exe。WorkBuddy 的 Node 入口若按默认
    // 方式启动，会被当成「再开一个应用」而立刻失败；只有确实在跑 Electron 本体时才打开这个开关。
    const sameBinary =
      invocation.command === process.execPath ||
      (IS_WIN && String(invocation.command).toLowerCase() === String(process.execPath).toLowerCase());
    if (process.versions.electron && sameBinary) env.ELECTRON_RUN_AS_NODE = '1';

    // 复核工作目录：授权时 realpath 与此刻可能已经不同，目录被移走、原路径换成
    // 指向工作区外的链接，都在这里拦下。
    //
    // 位置必须**紧贴 spawn**：沙箱与资源上限的包装（上面的两次 invocation 替换）
    // 也要先结算完，否则「复核通过 → 包装失败 → 换一条命令启动」中间还有一段
    // 没人看着的路。原来这段检查写了两遍、而且都在构造参数之前，等于两处都没
    // 贴着真正的启动点。
    //
    // 这仍不能彻底消除操作系统解析路径时的 TOCTOU 窗口，要彻底解决得拿目录句柄
    // 或文件 ID 做授权，属于另一个量级的改动。
    if (typeof cwdGuard === 'function') {
      try {
        cwdGuard();
      } catch (error) {
        finish(STATES.FAILED, null, `工作目录授权已失效：${error?.message || error}`, 'cwd_changed');
        return;
      }
    }

    // 取消也可能发生在上面这段里：参数构造、沙箱结算、资源上限包装与目录复核
    // 都是同步代码，事件循环没机会转，但注入进去的构造函数（sandboxBuild /
    // limitsBuild / cwdGuard）可以主动 abort。取消已经发生就绝不再 spawn——
    // 「已取消」的步骤不该真的拉起一个外部命令。
    if (signal?.aborted) {
      onAbort();
      return;
    }

    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: !IS_WIN,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(STATES.FAILED, null, `无法启动进程：${error.message}`, 'spawn_error');
      return;
    }

    // spawn 是同步的，但收敛可能已经发生在它之前（构造阶段被取消）。此时子进程
    // 已经起来了：必须立刻收掉并返回——下面还要挂空闲计时器与 2 小时硬上限，
    // 而 `finish` 已经执行过、不会再清它们，进程会为一个早已结束的步骤多活两小时。
    if (settled) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
      return;
    }

    parser = createStreamParser(harness.streamFormat, {
      onTool,
      onUsage: mergeUsage,
      onDegrade: handleParserDegrade,
      onActivity,
    });
    // 纯文本 Harness 的 usage 旁路扫描；只认各自 CLI 的页脚流（Codex 在 stderr
    // transcript，Aider 在 stdout 页脚），避免把正文里的同名示例当成真实用量。
    const usageMode = plainUsageModeFor(harness);
    if (usageMode) {
      const scanner = createUsageScanner(usageMode, { onUsage: mergeUsage });
      usageScanners = usageMode === 'codex' ? { err: scanner } : { out: scanner };
    }
    // DSH 把思考过程写在 stderr 上（见 registry 的 thinkingFormat 声明）。
    stderrParser = harness.thinkingFormat === 'dsh-stderr' ? createDshReasoningParser() : null;

    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutKind = 'idle';
        terminate(`${Math.round(idleLimitMs / 1000)} 秒没有新输出`);
      }, idleLimitMs);
    };

    const collect = (streamName) => (buffer) => {
      // 已经判定越界：继续把数据读掉（不读会顶住管道、让子进程退不出去），
      // 但不再脱敏、不再计费，也不再重置空闲计时器。
      if (outputLimitKind || usageStop) return;
      // 先按原始字节计费，再进脱敏器：被脱敏器内部缓冲吞掉的数据同样占
      // 内存，不能等脱敏完再算。
      if (!budget.add(streamName, buffer.length)) {
        outputLimitKind = 'raw';
        truncated = true;
        terminate(`原始输出超过 ${Math.round(MAX_RAW_TOTAL_BYTES / 1024 / 1024)} MB 上限`);
        return;
      }
      let decoded = decoders[streamName].write(buffer);
      if (ansiStrippers) decoded = ansiStrippers[streamName].push(decoded);
      const safe = redactors[streamName].push(decoded);
      if (!safe) return;
      const streamUsageScanner = usageScanners?.[streamName];
      if (streamUsageScanner) {
        streamUsageScanner.push(safe);
        if (usageStop) return;
      }
      if (streamName === 'err') {
        rawErrCapture.push(safe);
        stderrTail = `${stderrTail}${safe}`.slice(-600);
      }
      // 失败分类用的 stderr 副本：脱敏后、展示过滤前，诊断不会被隐藏规则吃掉。
      if (streamName === 'err' && !structured && typeof onStderr === 'function') onStderr(safe);
      lastDataAt = Date.now();
      armIdle();
      if (streamName === 'err') {
        // stderr 不参与 stdout 的结构化解析（否则一半的行会因为不是 JSON 被当成
        // 正文）；但带思考过程的 Harness 会用自己的 stderr 解析器把它切出来，
        // 其余诊断文字仍按 err 放行。
        if (stderrParser) {
          for (const segment of stderrParser.push(safe)) emit(segment.text, segment.stream);
        } else {
          emit(safe, 'err');
        }
        return;
      }
      for (const segment of parser.push(safe)) emit(segment.text, segment.stream);
    };

    child.stdout?.on('data', collect('out'));
    child.stderr?.on('data', collect('err'));

    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') {
        finish(STATES.FAILED, null, `找不到命令：${invocation.command}`, 'command_not_found');
        return;
      }
      finish(STATES.FAILED, null, `进程错误：${error.message}`, 'process_error');
    });

    // eslint-disable-next-line complexity -- 在既有 close 分支上优先结算预算中途熔断。
    child.on('close', (code, signalName) => {
      // error 已经收敛过：这里不能再走一遍清理，否则同一个进程会被收尾两次。
      if (settled) return;
      // 先把脱敏/解析缓冲里的残片放出来：不少 CLI 的最后一行没有换行符，
      // 不先冲掉，output 在这一刻还是空的，会被下面的判断误判成「没有输出」。
      flushRest();
      // 预算中途熔断优先记成预算原因：预算 stop 也会 abort 控制器（signal.aborted
      // 同时为真），若先按取消收尾会把一次预算熔断误记成用户取消。流式 ask
      // 暂停期间的用户取消由编排层在 gate 返回后按运行记录（cancel_requested）
      // 改回 cancelled_by_user。
      if (usageStop) {
        finish(STATES.CANCELLED, code, usageStop.error, usageStop.reason);
        return;
      }
      if (signal?.aborted) {
        finish(STATES.CANCELLED, code, '已取消', 'cancelled');
        return;
      }
      if (outputLimitKind) {
        if (outputLimitKind === 'raw') {
          const mb = Math.round(MAX_RAW_TOTAL_BYTES / 1024 / 1024);
          finish(
            STATES.FAILED,
            code,
            `原始输出超过 ${mb} MB 上限（OUTPUT_LIMIT_EXCEEDED），已终止进程树`,
            'output_limit_raw',
          );
        } else {
          const spillInfo = spillWriter.summary();
          finish(
            STATES.FAILED,
            code,
            `输出超过 ${softLimitLabel} 展示上限且超过落盘硬上限（OUTPUT_LIMIT_EXCEEDED），已终止进程树` +
              (spillInfo.spillSaved ? `；溢出部分已落盘 ${spillInfo.spilledChars} 字` : ''),
            'output_limit_chars',
          );
        }
        return;
      }
      if (timedOut) {
        const silent = Math.round((Date.now() - lastDataAt) / 1000);
        const hasBody = Boolean(output.trim());
        const hasThinking = Boolean(thinking.trim());
        const thinkNote = hasThinking ? `（另有思考过程 ${thinking.length} 字）` : '';
        const onlyThink = hasThinking
          ? `只有思考过程 ${thinking.length} 字、没有正文输出`
          : '全程没有任何输出';
        if (timeoutKind === 'hard') {
          const minutes = Math.round(hardLimitMs / 60_000);
          finish(
            STATES.TIMED_OUT,
            code,
            hasBody
              ? `超时（单步总时长上限 ${minutes} 分钟）：已产出 ${output.length} 字${thinkNote}，最后 ${silent} 秒没有新内容，已终止进程树`
              : hasThinking
                ? `超时（单步总时长上限 ${minutes} 分钟）：${onlyThink}，最后 ${silent} 秒没有新内容，已终止进程树`
                : `超时（单步总时长上限 ${minutes} 分钟）：全程没有任何输出（最后 ${silent} 秒仍无字节），已终止进程树`,
            'timeout_hard',
          );
          return;
        }
        const seconds = Math.round(idleLimitMs / 1000);
        // 空输出和「说了一半」不是一回事：前者多半卡在模型或网络上，
        // 后者往往是这一步真的需要更长时间。只写「超时」会让两种都无从下手。
        finish(
          STATES.TIMED_OUT,
          code,
          hasBody
            ? `超时（${seconds} 秒没有新输出）：已产出 ${output.length} 字${thinkNote}，最后 ${silent} 秒没有新内容，已终止进程树`
            : hasThinking
              ? `超时（${seconds} 秒没有新输出）：${onlyThink}，最后 ${silent} 秒没有新内容，已终止进程树`
              : `超时（${seconds} 秒没有新输出）：全程没有任何输出（进程一直在等，最后 ${silent} 秒仍无字节），已终止进程树`,
          'timeout_idle',
        );
        return;
      }
      // 被信号杀死时 code 是 null。写成「进程退出码 null」既不是我们发起的
      // 取消，也不是普通非零退出，而是崩溃或被系统清理，得单独说清楚。
      if (code === null && signalName) {
        finish(
          STATES.FAILED,
          null,
          `进程被信号 ${signalName} 终止（不是 icolink 主动取消，可能是崩溃或被系统清理）`,
          'crashed',
        );
        return;
      }
      if (code !== 0) {
        finish(STATES.FAILED, code, `进程退出码 ${code}`, 'exit_code');
        return;
      }
      // 未登录、缺凭据、模型没配好时，不少 CLI 照样以 0 退出，只在输出里留一句提示。
      // 这种「假成功」会把协作结论和汇总都带偏，必须按失败上报。
      if (
        looksLikeSetupFailure(output) ||
        (!hasSubstantiveLine(output) && looksLikeSetupFailure(stderrTail))
      ) {
        finish(
          STATES.FAILED,
          code,
          '这个 Harness 还没就绪（登录、凭据或模型配置缺一项），本次没有拿到真正的产出',
          'not_ready',
        );
        return;
      }
      if (!output.trim()) {
        // 空输出的原因不止一种，别一律往 stdin 上推。指令走 argv 的 CLI 根本
        // 不经过 stdin，提示它「不支持 stdin」只会把排查引到错误的方向。
        // P0-1 / P0-1a / P0-2：判定抽到 emptyOutputOutcome，close 回调保持低复杂度。
        const outcome = emptyOutputOutcome({
          filtering: filteringSummary(),
          rawHasContent: Boolean(rawOutCapture.value.trim() || rawErrCapture.value.trim()),
          thinkingLength: thinking.trim().length > 0 ? thinking.length : 0,
          stdioPrompt: invocation?.stdioPrompt === true,
        });
        finish(STATES.FAILED, code, outcome.error, outcome.reason);
        return;
      }
      finish(STATES.COMPLETED, code, '', 'ok');
    });

    // 两道计时器：空闲计时器每收到一块输出就重置；硬上限只防「一直有零碎
    // 输出、但永远不结束」的进程。二者任一触发都收掉整棵进程树。
    armIdle();
    hardTimer = setTimeout(() => {
      timedOut = true;
      timeoutKind = 'hard';
      terminate(`单步总时长超过 ${Math.round(hardLimitMs / 60_000)} 分钟`);
    }, hardLimitMs);

    // 子进程可能在我们写完之前就退出（缺模型、参数不认、自身崩溃），这时
    // 写 stdin 会得到 EPIPE。它必须被吞掉：真正的失败原因在 stderr 与退出码
    // 里，让一个「写不进去」的异常把整步变成未捕获错误，反而看不到原因。
    child.stdin?.on('error', () => {
      /* EPIPE / ERR_STREAM_DESTROYED：交给 close 分支判因 */
    });

    try {
      if (invocation.stdioPrompt) {
        // 原样送进去，不做任何按字符的截断或转义：换行、引号、% 都只是
        // 普通字节，stdin 不经过 shell，也不进 argv。
        child.stdin?.end(prompt.endsWith('\n') ? prompt : `${prompt}\n`, 'utf8');
      } else {
        child.stdin?.end();
      }
    } catch {
      /* 流已经销毁：同上，由 close 分支给出结论 */
    }
  });
}
