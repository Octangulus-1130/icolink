import path from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import {
  HOME_DATA_DIR,
  asStringArray,
  atomicWriteJson,
  clampInt,
  readJsonFile,
} from './util.js';
import { PRESETS, inspectHarness, inspectHarnessAsync, readHelpAsync } from './registry.js';
import { describeSelfCheck, runSelfCheck } from './harness-check.js';
import { dshProviderFrom, providerApiOf } from './runner.js';
import {
  CapabilityCache,
  buildProfile,
  declaredFromPreset,
  profileIsStale,
  summarizeProfile,
} from './capabilities.js';
import { HttpError, isTooBroadRoot } from './security.js';
// 只借两个纯函数：上限归一化与策略词表。budget.js 不 import 任何模块，
// 不会和 config 形成环。
import { normalizeLimits, normalizePolicy } from './budget.js';
import { normalizeRetentionRuns } from './store.js';
import { normalizeSandboxPolicy } from './sandbox/policy.js';
import { normalizeResourceLimits } from './sandbox/limits.js';
// MCP 客户端的权限表（A-402）。清洗函数放在权限模块里：配置层与运行期读的
// 必须是同一份规则，否则「配置里存了 A、启动时按 B 判断」这种偏差极难查。
import { MAX_MCP_CLIENTS, sanitizeMcpClient, sanitizeMcpClients } from './mcp-permissions.js';

export const CONFIG_FILE = path.join(HOME_DATA_DIR, 'config.json');
// 能力画像单独一份文件：它是探测结果，会被整份覆盖写。
// 混进 config.json 时，一次「恢复默认配置」就会把画像一起清掉。
export const CAPABILITIES_FILE = path.join(HOME_DATA_DIR, 'capabilities.json');
const CONFIG_VERSION = 1;

function defaultSettings() {
  return {
    maxConcurrent: 6,
    // 同一个 Harness 的并发上限。默认 1：多数 CLI 共用一份登录态、会话目录
    // 和工作区文件，同时开两个会互相干扰。不同 Harness 之间不受此限制。
    defaultHarnessConcurrency: 1,
    // 按 Harness id 单独放宽，例如 { "codex": 2 }；没列出的走上面的默认值。
    harnessConcurrency: {},
    defaultTimeoutMs: 300000,
    // 只放行启动服务时所在的目录。默认放开整个 home 权限过大，
    // 而绝大多数时候用户就是在项目目录里启动的。需要更多目录可在工作空间里追加。
    workspaceRoots: [process.cwd()],
    // 界面语言与主题只影响呈现，不参与任何执行决策。
    locale: 'zh',
    theme: 'system',
    // 侧栏「最近」显示多少条。**显示**上限，与下面的保留策略是两件事。
    historyLimit: 12,
    // 历史保留条数（P-301）：磁盘上真正留下多少条运行记录。
    // 以前这个数是写死的 40，用户改不动——统计也就永远只能看到最近 40 条。
    historyRetentionRuns: 40,
    // 产物索引的保留天数（P-304）。0 表示永久保留。
    // 它只决定「元数据留多久」，**不会删除工作区里的任何文件**——清理索引
    // 与删用户成果是两件事，后者只能由用户显式发起。
    artifactRetentionDays: 30,
    // 审计流的保留天数（A-410）。0 表示永久保留。
    // 与上面两项不同：审计按**整月**删文件（append-only 不重写），所以实际
    // 留下的可能略多于这个天数。真正保留了多久要看 audit 的 status。
    auditRetentionDays: 30,
    // 新会话默认是否勾选「结束后汇总」。
    synthesizeByDefault: true,
    // O-208 模型评审（规则校验之外的主观判断）。默认关闭：它是**额外一次完整
    // CLI 调用**，和独立复核同理，不该让所有人替这个功能买单。
    qualityModelReview: false,
    // 崩溃后自动恢复（A-406）。默认关闭：它会在启动时自己起 CLI 进程，
    // 必须由用户显式打开；打开后也只恢复「可以自动恢复」的那一类。
    autoResume: false,
    // 自动恢复最多尝试几次（A-406）。超过就转人工：确定性失败不该每次启动都重试。
    maxAutoAttempts: 1,
    // 系统级沙箱（A-407）。默认关闭：大多数人在本机跑自己的 CLI，加沙箱会改行为。
    // 打开后按探测到的机制执行；`required` 在本机没有机制时**拒绝启动**。
    sandbox: { mode: 'off', allowNetwork: true },
    // 资源上限（A-407）。0 = 不限；非 0 时要求本机有 systemd-run，否则拒绝启动。
    resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
    // 引用策略（A-408）：warn = 结论没引用材料时记一条提示；strict = 再试一次
    // 并在提示词里强调要标来源；off = 不检查。默认 warn：不干扰、但不再静默。
    citationPolicy: 'warn',
    // 完全访问的「能力开关」，不是默认授权。
    // 打开它只表示允许用户为某一次任务单独申请完全访问；每次运行仍要带
    // 一次显式确认（见 orchestrator.resolvePermission）。默认关闭：它等于
    // 把本机文件系统的写权限交给模型，既不能默认，也不能由请求体自行宣称。
    allowFullAccess: false,
    // 预算（O-210）。默认**不设上限**：给一个看起来合理的默认值（比如 30 分钟）
    // 会让长任务在没人要求的情况下被砍断，而「跑完了但被截断」比「跑得久」更难查。
    // 上限要么用户在这里设，要么这次请求带；`policy` 决定超限后怎么处置。
    budget: { policy: 'stop', limits: {} },
    // 旧版全局 envPassthrough 的原文。只用于界面提示与迁移说明，
    // 不参与任何一次 spawn —— 旧配置不能自动变成「所有 Harness 都拿到」。
    legacyEnvPassthrough: [],
  };
}

/**
 * 保存时把工作区根落成真实路径。
 *
 * 产物层在读取时会拒绝「根本身是链接」的授权根（防止根被换成指向 home 的
 * junction）。如果配置里存的是链接字符串，用户就会看到「上传成功但产出全部
 * 不可预览」——保存时解析一次，把真实目录存下来，两边语义就一致了。
 */
function canonicalRoot(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const absolute = path.resolve(value.trim());
  if (!existsSync(absolute)) return '';
  try {
    const real = realpathSync.native(absolute);
    return statSync(real).isDirectory() ? real : '';
  } catch {
    return '';
  }
}

function sanitizeLocale(value) {
  return value === 'en' ? 'en' : 'zh';
}

function sanitizeTheme(value) {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/**
 * 产物元数据保留天数。
 *
 * 0 是合法值（永久保留）；负数、布尔、空串一律回落到默认 30。
 * 不用 clampInt：它会把 -1 读成 0，等于用户多打一个负号就把清理关掉了。
 */
function sanitizeRetentionDays(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(3650, Math.max(0, Math.trunc(value)));
  }
  if (typeof value === 'string' && /^\d{1,4}$/.test(value.trim())) {
    return Math.min(3650, Number(value.trim()));
  }
  return fallback;
}

/**
 * 按 Harness 的并发覆盖表。
 *
 * 只收「id 形状合法 + 数值 1..8」的项，其它静默丢弃：这张表直接决定同时
 * 开几个 CLI 会话，写错一个值不该把整份配置拦下来，但也不该被当成有效。
 */
function sanitizeHarnessConcurrency(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 24) break;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(id)) continue;
    // 只收真正的数字或纯数字字符串：Number(true) === 1、Number([2]) === 2，
    // 用 Number() 会把「写错了」当成有效配置。
    const numeric = typeof value === 'number'
      ? value
      : (typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN);
    const limit = Math.trunc(numeric);
    if (!Number.isFinite(limit) || limit < 1) continue;
    out[id] = Math.min(8, limit);
    count += 1;
  }
  return out;
}

function sanitizeSettings(raw) {
  const base = defaultSettings();
  const source = raw && typeof raw === 'object' ? raw : {};
  const roots = asStringArray(source.workspaceRoots, { maxItems: 8, maxLength: 400 }) ?? [];
  // 落成真实路径后再判「过宽」：链接指向 home 的情况，字面字符串看不出来。
  const usable = roots
    .map(canonicalRoot)
    .filter((value) => value && !isTooBroadRoot(value));
  // 兜底的 cwd 也可能是根目录（从 C:\ 启动时），过不了同样的检查就留空，
  // 让 assertCwd 用 roots_empty 明确报错，而不是悄悄放开整个盘。
  const fallback = base.workspaceRoots
    .map(canonicalRoot)
    .filter((value) => value && !isTooBroadRoot(value));
  return {
    maxConcurrent: clampInt(source.maxConcurrent, 1, 12, base.maxConcurrent),
    defaultHarnessConcurrency: clampInt(
      source.defaultHarnessConcurrency,
      1,
      8,
      base.defaultHarnessConcurrency,
    ),
    harnessConcurrency: sanitizeHarnessConcurrency(source.harnessConcurrency),
    defaultTimeoutMs: clampInt(source.defaultTimeoutMs, 10_000, 3_600_000, base.defaultTimeoutMs),
    workspaceRoots: usable.length ? usable : fallback,
    locale: sanitizeLocale(source.locale),
    theme: sanitizeTheme(source.theme),
    historyLimit: clampInt(source.historyLimit, 4, 40, base.historyLimit),
    // 保留策略与展示条数分开校验：上限比展示大得多（统计要靠它）。
    historyRetentionRuns: normalizeRetentionRuns(source.historyRetentionRuns, base.historyRetentionRuns),
    // 0 是合法值（永久保留）；负数与写错的值回落到默认 30 天。
    artifactRetentionDays: sanitizeRetentionDays(
      source.artifactRetentionDays,
      base.artifactRetentionDays,
    ),
    // 审计保留（A-410）。同一套「0 = 永久」语义，上限放到 3650 天。
    auditRetentionDays: sanitizeRetentionDays(
      source.auditRetentionDays,
      base.auditRetentionDays,
    ),
    synthesizeByDefault: source.synthesizeByDefault === undefined
      ? base.synthesizeByDefault
      : Boolean(source.synthesizeByDefault),
    qualityModelReview: source.qualityModelReview === undefined
      ? base.qualityModelReview
      : Boolean(source.qualityModelReview),
    // 安全开关只认严格的 true：字符串 "false"、1、"no" 都不该把「启动时自动起
    // CLI 进程」这件事打开。这不是宽容解析的场合。
    autoResume: source.autoResume === undefined ? base.autoResume : source.autoResume === true,
    // 1..5：0 会让「自动恢复」永远不跑，>5 又等于无限重试，都拒绝。
    maxAutoAttempts: clampInt(source.maxAutoAttempts, 1, 5, base.maxAutoAttempts),
    // 沙箱是安全开关：非法 mode 回落到 off（不是 required），并把原因留给调用方；
    // allowNetwork 只认严格 false——「关掉网络」这种事不能靠字符串推断。
    sandbox: normalizeSandboxPolicy(source.sandbox, base.sandbox),
    resourceLimits: normalizeResourceLimits(source.resourceLimits, base.resourceLimits),
    // 只认三个已知值；写错就回落到默认，避免一个拼写错误把「不检查」静默生效。
    citationPolicy: ['warn', 'strict', 'off'].includes(source.citationPolicy)
      ? source.citationPolicy
      : base.citationPolicy,
    // 只认真正的 true：字符串 "false"、1、"on" 都不该把这道闸打开。
    allowFullAccess: source.allowFullAccess === true,
    budget: {
      policy: normalizePolicy(source.budget?.policy, base.budget.policy),
      // 写错的项归一化成 null（= 这一项不限制），而不是 0。0 会让每一次运行
      // 一开头就被判超限，用户只会看到「预算用尽」却查不到是谁设的。
      limits: normalizeLimits(source.budget?.limits || {}),
    },
    // 旧版全局透传的存档。runner 只读每个 Harness 自己的清单，这一项
    // 永远不参与 spawn；留着是为了在界面上说清「它们已经不再生效」。
    legacyEnvPassthrough: sanitizeEnvNames(source.legacyEnvPassthrough),
  };
}

/**
 * 命令会被拼进 Windows 的 cmd 命令行，字符校验只能有一套标准：
 * 引号会破坏引号配对，换行与 NUL 会截断命令，`%` 会触发变量展开
 * （展开出来的正是 runtimeSecrets() 注入的密钥）。三者一律拒收。
 */
function sanitizeCommand(value) {
  if (typeof value !== 'string') return undefined;
  const command = value.trim().slice(0, 400);
  if (!command || /[\u0000\r\n"%]/.test(command)) return undefined;
  return command;
}

/**
 * 静态参数会被拼进 Windows 的 cmd 命令行，因此在这里挡掉能改变命令结构的字符。
 * `%` 与 command 同样处理：`%%` 在 `cmd /c` 下不会还原成 `%`，`%VAR%` 却仍会
 * 展开成环境变量值。配置层挡不住的话，会出现「保存成功、一运行就抛错」。
 */
function sanitizeStaticArgs(value) {
  const list = asStringArray(value, { maxItems: 16, maxLength: 300 });
  if (!list) return null;
  return list.filter((arg) => !/[\u0000\r\n"%]/.test(arg));
}

/**
 * 旧版本把 `--tools ''`（完全禁用内置工具）写成了 workbuddy 预设的默认参数。
 * 用户只要点过一次保存，这个默认值就被当成「他的选择」存进 overrides.args，
 * 于是升级后预设改成 `--tools default` 也会被这条覆盖盖回去——
 * 表现就是「AI 还是只会聊天，碰不到本机文件」，而且界面上看不出任何异常。
 *
 * 判据要求「预设自己现在不禁用工具」，所以不会误伤那些真心想关掉工具的配置。
 */
function isLegacyToolsDisabled(preset, args) {
  if (!Array.isArray(args)) return false;
  const at = args.indexOf('--tools');
  if (at === -1 || args[at + 1] !== '') return false;
  const presetAt = Array.isArray(preset?.args) ? preset.args.indexOf('--tools') : -1;
  return !(presetAt !== -1 && preset.args[presetAt + 1] === '');
}

/**
 * 指令传入方式。
 *
 * 只认 stdin / argv 两种；旧配置里的 promptMode: 'arg' 在这里归一化成
 * 'argv'，不让两个名字长期并存。返回值空串表示「没写」，由调用方决定
 * 默认值（自定义 Harness 落 stdin，内置预设落 argv）。
 */
function sanitizePromptTransport(value) {
  if (value === 'stdin') return 'stdin';
  if (value === 'argv' || value === 'arg') return 'argv';
  return '';
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// 能改变「子进程怎么执行」的名字一律不进入任何透传清单：这个配置文件
// 任何以当前用户运行的 Harness 都能改，允许写 NODE_OPTIONS 等于给
// 「每次 spawn 都执行一段 --require 的代码」留后门。
const ENV_DENY_RE = [/^NODE_OPTIONS$/i, /^NODE_PATH$/i, /^ELECTRON_/i];

/** 环境变量名清单：去非法名、去执行类名字、去重（Windows 不区分大小写）。 */
function sanitizeEnvNames(raw, maxItems = 32) {
  const list = asStringArray(raw, { maxItems, maxLength: 64 }) || [];
  const out = [];
  for (const name of list) {
    if (!ENV_NAME_RE.test(name)) continue;
    if (ENV_DENY_RE.some((pattern) => pattern.test(name))) continue;
    if (out.some((item) => item.toLowerCase() === name.toLowerCase())) continue;
    out.push(name);
  }
  return out;
}

/**
 * `process.execPath` 这类动态命令不能落库。
 *
 * 详情页「启动命令」输入框显示的就是 harness.command，而 workbuddy 这个预设的
 * command 正是 process.execPath（打包后是 icolink.exe 自己）。用户哪怕只想改模型名，
 * 点一次保存也会把这个绝对路径连同别的字段一起提交回来，于是 overrides 里多出一条
 * `command: C:\...\<当时的安装位置>\icolink.exe`。
 *
 * 覆盖优先级高于预设，而预设的 command 每次启动都重新取 process.execPath。
 * 结果就是：应用换了个位置安装（或旧目录被清理），覆盖仍指着空路径，
 * resolveCommand 返回 null，界面永远停在「未安装·找不到命令」——
 * 明明 CLI 本体、运行时、登录状态都是好的。
 *
 * 判据分两条，都只在「预设命令就是当前应用自己」时启用，不会误伤别的预设：
 *   1. 覆盖值与 process.execPath 同名 —— 同一次安装被搬走留下的旧路径；
 *   2. 覆盖值指向的文件已不存在 —— 无论叫什么名字，这条覆盖都已经废了，
 *      而回落到 process.execPath 一定存在，留着它只会让条目永远显示「未安装」。
 * 用户真把可执行文件放到别处并填进来时，文件存在，覆盖照常保留。
 */
function isStaleSelfCommand(preset, value) {
  if (!preset || preset.command !== process.execPath) return false;
  if (typeof value !== 'string' || !value) return false;
  if (path.basename(value).toLowerCase() === path.basename(process.execPath).toLowerCase()) {
    return true;
  }
  return path.isAbsolute(value) && !existsSync(value);
}

/**
 * 解析自定义接口地址，返回 `{ url }` 或 `{ code, message }`。
 *
 * 用 URL 解析而不是正则：正则挡不住 `http://user:pass@gw/v1`、`http://?x`、
 * `http://[` 这几种形态。其中 userinfo 必须拒——它会跟着地址进子进程环境，
 * 登录终端把它拼进临时 .cmd 时也更容易出事，而且几乎没人真想把密钥写在 URL 里。
 *
 * 这个值只会进环境变量，不会拼进命令行，所以不用挡 `%`；但引号、反斜杠与
 * 控制字符仍然拒收——它要写进 config.json，也要显示在界面上。
 */
function parseBaseUrl(value) {
  const invalid = { code: 'invalid_base_url', message: '接口地址格式不正确，请重新填写' };
  if (typeof value !== 'string') return invalid;
  const url = value.trim();
  // 超长不做静默截断：截断后的地址可能指向另一个路径，比直接拒收更危险。
  if (!url || url.length > 400) return invalid;
  if (/[\u0000-\u001f"'\\]/.test(url)) return invalid;
  // 整串都不许有空白：URL 里不会出现裸空格，放过去多半是粘贴时带了尾随内容。
  if (/\s/.test(url)) return invalid;
  if (!/^https?:\/\//i.test(url)) {
    return { code: 'invalid_base_url', message: '接口地址必须以 http:// 或 https:// 开头' };
  }
  // 空 userinfo（`http://@gw`）解析出的 username 是空串，只看 parsed 会漏掉。
  if (/^https?:\/\/[^/?#]*@/i.test(url)) {
    return { code: 'base_url_has_credentials', message: '接口地址不能带用户名或密码' };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return invalid;
  }
  if (!parsed.hostname) return invalid;
  if (parsed.username || parsed.password) {
    return { code: 'base_url_has_credentials', message: '接口地址不能带用户名或密码' };
  }
  // 片段对接口地址没有意义，留着只会让人以为它会被发出去。
  if (parsed.hash) return invalid;
  // 存规范化后的串：`http:///gw`、大小写混写的主机名都会在 href 里归位。
  // 校验通过的串和真正进环境变量的串必须是同一个。
  return { url: parsed.href };
}

/** 读配置时只关心「能不能用」，原因只有写入路径需要。 */
function sanitizeBaseUrl(value) {
  const parsed = parseBaseUrl(value);
  return parsed.url;
}

/**
 * 模型名有几种落地方式：
 *   1. 写进 modelEnv 环境变量（claude / workbuddy）；
 *   2. 替换参数里的 {model}（ollama、自定义 Harness）；
 *   3. 生成一份 overlay 文件、由参数里的 --patch 叠给 CLI 自己读（dsh）。
 *
 * 第三种是给「不读模型名、也没有模型变量」的 Harness 准备的：以前这一类
 * 在界面上只能显示「模型请在它自己的设置里选」，等于让用户去翻另一个应用的
 * 配置文件。既然它能被一份 YAML 覆盖，就没理由不把这个入口留在协作台里。
 */
function modelAppliesTo(harness, args) {
  if (!harness) return false;
  if (harness.modelEnv) return true;
  if (harness.modelPatch) return true;
  return (args || []).some((arg) => String(arg).includes('{model}'));
}

/**
 * 能不能给这个 Harness 挂本机协议转译（Anthropic Messages → OpenAI）。
 *
 * 两个条件缺一不可：有接口地址开关，CLI 说的是 Anthropic Messages。
 * 别的协议挂上去只会把请求翻译成对方看不懂的形状，不如不给这个开关。
 */
function bridgeAppliesTo(harness) {
  return Boolean(harness?.baseUrlEnv) && harness?.wire === 'anthropic';
}

/**
 * model 会被 runner 替换进参数，在 Windows .cmd shim 下还要拼进 cmd.exe 命令行。
 * 引号与换行会破坏引号配对、逃逸出命令边界，所以这里直接拒收。
 */
function sanitizeModel(value) {
  if (typeof value !== 'string') return undefined;
  const model = value.trim().slice(0, 80);
  if (!model || /[\u0000\r\n"%]/.test(model)) return undefined;
  return model;
}

/** 只接受预设声明过的密钥名，避免配置文件变成任意环境变量的注入点。 */
const SECRET_KEYS = new Set(
  PRESETS.flatMap((preset) => preset.auth?.envKeys || []),
);

function sanitizeSecretValue(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, 200);
  if (!text || /[\u0000\r\n]/.test(text)) return undefined;
  return text;
}

function sanitizeSecrets(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (!SECRET_KEYS.has(key)) continue;
    const clean = sanitizeSecretValue(value);
    if (clean) out[key] = clean;
  }
  return out;
}

function sanitizeCustomHarness(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
  const command = sanitizeCommand(raw.command);
  if (!name || !command) return null;
  const args = sanitizeStaticArgs(raw.args) ?? ['{prompt}'];
  const id = typeof raw.id === 'string' && /^custom_[A-Za-z0-9_-]{1,40}$/.test(raw.id)
    ? raw.id
    : `custom_${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    name,
    monogram: (typeof raw.monogram === 'string' ? raw.monogram : name.slice(0, 2)).slice(0, 2).toUpperCase(),
    command,
    args,
    versionArgs: sanitizeStaticArgs(raw.versionArgs) ?? ['--version'],
    // 自定义 Harness 默认走 stdin：指令不进 argv，就不会出现在同机其他
    // 用户的进程列表里，也不用为引号/换行/百分号做转义。只有明确知道
    // 这个 CLI 不读 stdin 时，用户才该把它改成 argv。
    promptTransport: sanitizePromptTransport(raw.promptTransport ?? raw.promptMode) || 'stdin',
    // 每个 Harness 自己的一份环境变量授权。默认空：系统白名单之外一个都不带。
    envPassthrough: sanitizeEnvNames(raw.envPassthrough),
    envBlocked: sanitizeEnvNames(raw.envBlocked, 16),
    timeoutMs: clampInt(raw.timeoutMs, 10_000, 3_600_000, 300_000),
    model: sanitizeModel(raw.model),
    note: typeof raw.note === 'string' ? raw.note.slice(0, 120) : '自定义 Harness',
    custom: true,
  };
}

/**
 * 这个 Harness 该不该出现「协议转译」开关。
 *
 * 预设在 CLI 层面声明 wire=anthropic，但那描述的是内置 provider。dsh 的自建
 * provider 可能是 `openai-completions`：它自己就发 OpenAI 请求，再套一层转译
 * 只会多一次转换。这里按**选中 provider 的线协议**收窄，避免「学校是 OpenAI
 * 端点，所以必须转译」这种看似合理、实际取决于 provider 的误解。
 */
/**
 * 从地址推断端点说的是哪种协议。
 *
 * 只认有把握的形状：`/anthropic`、anthropic.com 是 Anthropic；`/v1`、
 * openai.com、学校网关是 OpenAI。其余返回空串——**不知道就别猜**，
 * 猜错会把请求翻译成对方看不懂的形状，比不转译更糟。
 */
export function endpointProtocolOf(url) {
  const value = String(url || '').trim().toLowerCase();
  if (!value) return '';
  if (value.includes('anthropic.com') || value.includes('/anthropic')) return 'anthropic-messages';
  if (value.includes('openai.com') || value.includes('/v1') || value.includes('/openai')) return 'openai-completions';
  // 学校网关（westlake）是 OpenAI-only；这条是实测出来的，不是猜的。
  if (value.includes('westlake.edu.cn')) return 'openai-completions';
  return '';
}

/** 这个 Harness 实际会发出的协议：provider-overlay 看 provider，其余看 wire。 */
function providerProtocolOf(harness) {
  if (harness?.baseUrlVia === 'provider-overlay') {
    const provider = dshProviderFrom(harness.modelPatch, harness.model || '');
    return providerApiOf(harness.modelPatch, provider) || '';
  }
  return harness?.wire === 'anthropic' ? 'anthropic-messages' : '';
}

/**
 * 该不该开转译：由「provider 协议」与「端点协议」是否一致决定。
 *
 * 转译层只做 Anthropic → OpenAI 这一个方向；反过来（provider 说 OpenAI、
 * 端点只收 Anthropic）它辦不到，如实返回 reverse，让用户换 provider，
 * 而不是硬开一个会失败的开关。
 */
export function decideBridge(harness) {
  const providerApi = providerProtocolOf(harness);
  const endpointApi = endpointProtocolOf(harness?.baseUrl);
  const base = { providerApi, endpointApi };
  if (!bridgeAppliesTo(harness)) return { ...base, auto: false, reason: 'unsupported' };
  if (!harness?.baseUrl) return { ...base, auto: false, reason: 'no_url' };
  if (!providerApi || !endpointApi) return { ...base, auto: false, reason: 'unknown' };
  if (providerApi === endpointApi) return { ...base, auto: false, reason: 'matched' };
  if (providerApi === 'anthropic-messages' && endpointApi === 'openai-completions') {
    return { ...base, auto: true, reason: 'mismatch' };
  }
  if (providerApi === 'openai-completions' && endpointApi === 'anthropic-messages') {
    // 反方向现在也支持：转译层把 OpenAI 请求翻成 Anthropic Messages。
    return { ...base, auto: true, reason: 'mismatch_reverse' };
  }
  return { ...base, auto: false, reason: 'unknown' };
}

/** 手动模式：auto 是默认，on/off 覆盖自动判断；旧字段 bridge 仍兼容。 */
function bridgeModeOf(override = {}) {
  if (override.bridgeMode === 'on' || override.bridgeMode === 'off' || override.bridgeMode === 'auto') {
    return override.bridgeMode;
  }
  if (override.bridge === true) return 'on';
  if (override.bridge === false) return 'off';
  return 'auto';
}

/** 把模式与自动判断合成最终结果。界面、执行、转译层共用这一处。 */
export function bridgePlan(harness, override = {}) {
  const decision = decideBridge(harness);
  const mode = bridgeModeOf(override);
  const on = bridgeAppliesTo(harness) && (mode === 'on' || (mode === 'auto' && decision.auto));
  return { ...decision, mode, on };
}

export function bridgeSuggestedFor(harness) {
  if (!bridgeAppliesTo(harness)) return false;
  if (harness?.baseUrlVia !== 'provider-overlay') return true;
  const provider = dshProviderFrom(harness.modelPatch, harness.model || '');
  const api = providerApiOf(harness.modelPatch, provider);
  // 协议未知时不吓唬人：没读到 profile 不代表用不上转译。
  if (!api) return true;
  return api === 'anthropic-messages';
}

export class ConfigStore {
  constructor(file = CONFIG_FILE, capabilitiesFile = CAPABILITIES_FILE, mcpClientsFile = '') {
    this.file = file;
    // #load() 会把「旧版本写下的默认值」丢掉并把这里置位，构造函数末尾再回写。
    // 不回写的话有两个后果：每次启动都要重判一遍；更要紧的是配置文件里
    // 那条 `--tools ""` 会一直躺着，看代码的人会以为「禁用工具」仍然生效。
    this.rewriteNeeded = false;
    // MCP 权限表单独一份文件（A-402）。
    //
    // 为什么不放 config.json：桌面端的 ConfigStore 是长生命周期的，而
    // `save()` 整份写 `data`。用户用 CLI 收紧或删除一个客户端之后，桌面端
    // 任何一次「保存设置」都会把内存里的旧权限表写回去——撤销被无声复活，
    // 而 mcp 进程拿到的还是旧权限。拆出去之后，settings 的写入永远不会碰它。
    this.mcpFile = mcpClientsFile || path.join(path.dirname(file), 'mcp-clients.json');
    this.legacyMcp = null;
    this.data = this.#load();
    this.mcp = { clients: this.#loadMcpClients() };
    if (this.rewriteNeeded) {
      try {
        this.save();
      } catch {
        // 只读安装、文件被占用时不该让应用起不来：内存里已经是清理过的结果，
        // 这一次照常可用，下一次启动再试。
      }
    }
    // 由 core 装配时挂进来。这里只反向问它「这个 Harness 现在该用哪个地址」，
    // 不反过来管它的生命周期。
    this.bridge = null;
    // 能力画像缓存：构造时读一次盘，之后探测结果直接覆盖写。
    // 它与 config.json 分家——「恢复默认配置」不该把花了十几秒测出来的画像清空。
    this.capabilityCache = new CapabilityCache(capabilitiesFile);
  }

  /**
   * 读权限表：独立文件优先；没有就尝试从旧 config.json 迁移一次。
   *
   * 迁移后把 config.json 里的旧字段清掉（`rewriteNeeded`），否则每次启动
   * 都会重新尝试，而且「config.json 里明明还写着」会让排查的人以为它仍然生效。
   */
  #loadMcpClients() {
    const raw = readJsonFile(this.mcpFile, null);
    if (raw && typeof raw === 'object' && Array.isArray(raw.clients)) {
      // 独立文件已在，旧字段还留着：清掉它，避免「config.json 里写着、实际不生效」。
      if (this.legacyMcp) this.rewriteNeeded = true;
      return sanitizeMcpClients(raw.clients);
    }
    const legacy = this.legacyMcp;
    if (!legacy || !Array.isArray(legacy.clients) || !legacy.clients.length) return [];
    const migrated = sanitizeMcpClients(legacy.clients);
    if (!migrated.length) {
      // 旧字段里全是非法项，没有可迁移的内容；允许清掉。
      this.rewriteNeeded = true;
      return [];
    }
    try {
      atomicWriteJson(this.mcpFile, { version: 1, clients: migrated }, 0o600);
    } catch {
      // 写不进去时仍返回内存里的结果，但**不能**清掉 config.json 里的旧字段：
      // 那会让下一次启动找不到任何权限，等于把用户的配置删了。下次再迁。
      return migrated;
    }
    this.rewriteNeeded = true;
    return migrated;
  }

  #load() {
    const raw = readJsonFile(this.file, null);
    const source = raw && typeof raw === 'object' ? raw : {};
    const rawSettings = source.settings && typeof source.settings === 'object' ? source.settings : {};
    // 旧版全局 envPassthrough 迁移：原文搬进 legacyEnvPassthrough 存档，
    // 但绝不复制给任何 Harness —— 那会把「用户当年为某一个 CLI 放行过
    // GITHUB_TOKEN」变成「所有 CLI 都能读到」。要生效就逐个 Harness 重新授权。
    const legacyEnv = sanitizeEnvNames(rawSettings.envPassthrough);
    if (legacyEnv.length) {
      rawSettings.legacyEnvPassthrough = [
        ...new Set([...sanitizeEnvNames(rawSettings.legacyEnvPassthrough), ...legacyEnv]),
      ];
      delete rawSettings.envPassthrough;
      this.rewriteNeeded = true;
    }
    // 旧 fullAccess 是「一开全开」的全局授权，新版拆成能力开关 + 单任务确认。
    // 迁移只保留意图（允许用户申请），不会给任何一次运行自动发放权限。
    if (rawSettings.fullAccess !== undefined) {
      if (rawSettings.allowFullAccess === undefined) {
        rawSettings.allowFullAccess = rawSettings.fullAccess === true;
      }
      delete rawSettings.fullAccess;
      this.rewriteNeeded = true;
    }
    const custom = Array.isArray(source.custom)
      ? source.custom.map(sanitizeCustomHarness).filter(Boolean).slice(0, 24)
      : [];
    const overrides = {};
    if (source.overrides && typeof source.overrides === 'object') {
      for (const [id, value] of Object.entries(source.overrides)) {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !value || typeof value !== 'object') continue;
        // 逐项判断后再赋值：把非法值写成 `command: undefined` 会让
        // `'command' in override` 为真，界面据此显示「恢复默认」，
        // 但实际并没有任何覆盖项可恢复。
        const preset = PRESETS.find((item) => item.id === id);
        const entry = {};
        if (typeof value.enabled === 'boolean') entry.enabled = value.enabled;
        const command = sanitizeCommand(value.command);
        // 历史脏数据在这里自愈：旧版本保存过一次就会把 process.execPath 存成绝对
        // 路径，换安装位置后它指向空路径。丢掉它，command 会回落到预设的动态值。
        if (command && !isStaleSelfCommand(preset, command)) entry.command = command;
        else if (command) this.rewriteNeeded = true;
        const args = sanitizeStaticArgs(value.args);
        if (args && args.length) {
          if (isLegacyToolsDisabled(preset, args)) this.rewriteNeeded = true;
          else entry.args = args;
        }
        const model = sanitizeModel(value.model);
        if (model) entry.model = model;
        const baseUrl = sanitizeBaseUrl(value.baseUrl);
        if (baseUrl) entry.baseUrl = baseUrl;
        // 转译层：旧配置里的布尔开关迁移成三档。以前打开过的，现在交给
        // 自动判断（协议不匹配才开）；显式关掉的保持关闭，尊重用户意图。
        if (value.bridgeMode === 'auto' || value.bridgeMode === 'on' || value.bridgeMode === 'off') {
          entry.bridgeMode = value.bridgeMode;
        } else if (value.bridge === true && baseUrl) {
          entry.bridgeMode = 'auto';
          this.rewriteNeeded = true;
        } else if (value.bridge === false) {
          entry.bridgeMode = 'off';
          this.rewriteNeeded = true;
        }
        // 旧字段 promptMode 一并接住：配置里写的是 'arg'，归一化成 'argv'。
        const transport = sanitizePromptTransport(value.promptTransport ?? value.promptMode);
        if (transport) entry.promptTransport = transport;
        if (Array.isArray(value.envPassthrough)) entry.envPassthrough = sanitizeEnvNames(value.envPassthrough);
        if (Array.isArray(value.envBlocked)) entry.envBlocked = sanitizeEnvNames(value.envBlocked, 16);
        if (Number.isFinite(Number(value.timeoutMs))) {
          entry.timeoutMs = clampInt(value.timeoutMs, 10_000, 3_600_000, 300_000);
        }
        // 全部字段都被判定为非法时不留空对象：`{}` 会让 `'command' in override`
        // 这类判断在别处留下歧义，配置文件里攒一堆空壳也没法看。
        if (Object.keys(entry).length) overrides[id] = entry;
      }
    }
    // MCP 权限表已经搬到独立文件；这里只记下旧字段，是否清掉由迁移是否
    // 真的写盘成功决定（见 #loadMcpClients）。
    this.legacyMcp = source.mcp && typeof source.mcp === 'object' ? source.mcp : null;

    return {
      version: CONFIG_VERSION,
      settings: sanitizeSettings(source.settings),
      secrets: sanitizeSecrets(source.secrets),
      overrides,
      custom,
    };
  }

  get settings() {
    return this.data.settings;
  }

  /** 已配置的 MCP 客户端权限表。永远返回数组，调用方不必判空。 */
  get mcpClients() {
    return Array.isArray(this.mcp?.clients) ? this.mcp.clients : [];
  }

  #saveMcp() {
    atomicWriteJson(this.mcpFile, { version: 1, clients: this.mcpClients }, 0o600);
  }

  /**
   * 新增或更新一个 MCP 客户端。
   *
   * 返回 `{ before, client, created }`：权限变更是安全事件，调用方要拿
   * before/after 写审计，这里不能只回一个 bool。
   */
  upsertMcpClient(raw) {
    const client = sanitizeMcpClient(raw);
    if (!client) throw new HttpError(400, 'MCP 客户端配置不合法：id 只允许小写字母、数字、- 和 _', 'mcp_client_invalid');
    if (client.id === 'default') {
      // default 是内置身份，不能被外部配置覆盖——否则「没指定客户端」的
      // 含义会随配置漂移，审计里也分不清是内置还是自建。
      throw new HttpError(400, 'default 是内置身份，不能覆盖；请为客户端另取一个 id', 'mcp_client_reserved');
    }
    const list = this.mcpClients.slice();
    const index = list.findIndex((item) => item.id === client.id);
    const before = index >= 0 ? list[index] : null;
    if (index >= 0) list[index] = client;
    else {
      if (list.length >= MAX_MCP_CLIENTS) {
        throw new HttpError(400, `MCP 客户端最多 ${MAX_MCP_CLIENTS} 个`, 'mcp_client_limit');
      }
      list.push(client);
    }
    this.mcp = { clients: list };
    this.#saveMcp();
    return { before, client, created: index < 0 };
  }

  removeMcpClient(id) {
    const wanted = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (!wanted || wanted === 'default') {
      throw new HttpError(400, '不能删除内置的 default 身份', 'mcp_client_reserved');
    }
    const list = this.mcpClients.slice();
    const index = list.findIndex((item) => item.id === wanted);
    if (index < 0) throw new HttpError(404, '找不到这个 MCP 客户端配置', 'mcp_client_missing');
    const [before] = list.splice(index, 1);
    this.mcp = { clients: list };
    this.#saveMcp();
    return { before };
  }

  save() {
    atomicWriteJson(this.file, this.data, 0o600);
  }

  updateSettings(patch) {
    const merged = { ...this.data.settings, ...(patch || {}) };
    // 旧客户端（CLI / MCP）还在发 fullAccess。语义已经从「一开全开」
    // 收窄成「允许用户为单次任务申请」，这里只做字段改名，不发放权限。
    if (patch && patch.fullAccess !== undefined && patch.allowFullAccess === undefined) {
      merged.allowFullAccess = patch.fullAccess === true;
    }
    const roots = asStringArray(merged.workspaceRoots, { maxItems: 8, maxLength: 400 }) || [];
    // 读配置时非法值静默丢弃就够了；用户主动提交时必须给出原因，
    // 否则界面上会出现「填了却被悄悄改回默认」的困惑。
    for (const root of roots) {
      if (isTooBroadRoot(root)) {
        // 文案固定，不把路径拼进去：i18n 按中文原文匹配，拼接后英文界面
        // 就翻不了。前端本来就知道用户刚填的是哪一项。
        throw new HttpError(400, '设为工作区的目录范围过大，等于取消白名单', 'root_too_broad');
      }
    }
    this.data.settings = sanitizeSettings(merged);
    this.save();
    return this.data.settings;
  }

  updateOverride(id, patch) {
    const preset = PRESETS.find((item) => item.id === id);
    if (!preset) return null;
    const current = this.data.overrides[id] || {};
    const next = { ...current };
    if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
    // args / command 传 null 表示「清掉这条覆盖」，回落到预设原值。
    // 参数必须先落位：下面判断「模型名还用不用得上」，要看保存之后的样子。
    // 用改之前的参数判断会犯两个反向的错——同一次提交里加 {model} 和模型名被
    // 误拒，删掉 {model} 时又留着一条用不上的模型名。
    if (patch?.args === null) delete next.args;
    else if (Array.isArray(patch?.args) && patch.args.length) {
      const args = sanitizeStaticArgs(patch.args);
      // 旧默认值不该再被写回去，否则每次保存都把「禁用工具」重新钉上。
      if (args && args.length && isLegacyToolsDisabled(preset, args)) delete next.args;
      else if (args && args.length) next.args = args;
    }
    const effectiveArgs = next.args || preset.args;
    const modelApplies = modelAppliesTo(preset, effectiveArgs);
    if (typeof patch?.model === 'string') {
      const model = sanitizeModel(patch.model);
      // 换成另一个名字、又没有落地方式时直接拒绝：界面上写着在用某个模型，
      // 实际请求根本没带这个值，是最难自查的一类失败。
      // 但值没变、只是跟着表单一起回来的，说明用户正在删掉 {model}：
      // 那不是「设置模型」，静默丢掉即可。
      if (model && model !== current.model && !modelApplies) {
        throw new HttpError(400, '这个 Harness 不支持设置模型名', 'model_not_supported');
      }
      if (model && modelApplies) next.model = model;
      else delete next.model;
    }
    // 参数里已经不剩 {model} 了，留着的模型名就是死配置。
    if (next.model && !modelApplies) delete next.model;
    // 传 null 或空串都表示「用回官方地址」。
    if (patch?.baseUrl === null) delete next.baseUrl;
    else if (typeof patch?.baseUrl === 'string') {
      const text = patch.baseUrl.trim();
      if (!text) delete next.baseUrl;
      else {
        // 没有地址开关的 Harness 收下这个值，只会变成看不见、用不上、
        // 也清不掉的死配置，所以同样直接拒绝。
        if (!preset.baseUrlEnv) {
          throw new HttpError(400, '这个 Harness 没有可用的接口地址开关', 'base_url_unsupported');
        }
        const parsed = parseBaseUrl(text);
        // 非空但格式不对时必须报出来。静默丢弃会让界面显示「已保存」、
        // 实际还跑在官方地址上，是最难自查的一类失败。
        if (!parsed.url) throw new HttpError(400, parsed.message, parsed.code);
        next.baseUrl = parsed.url;
      }
    }
    if (patch?.command === null) delete next.command;
    else if (typeof patch?.command === 'string' && patch.command.trim()) {
      const command = sanitizeCommand(patch.command);
      // 表单里「启动命令」显示的就是 harness.command，对 workbuddy 这类
      // command 取 process.execPath 的预设来说，它天生就是一个绝对路径。
      // 用户只改模型名/超时也会把它一起提交回来，这时落库毫无意义，
      // 反而会在下次换安装位置后变成一条指向空路径的覆盖。
      // 等于当前可执行文件时按「恢复默认」处理：清掉覆盖，回落到动态值。
      if (command && isStaleSelfCommand(preset, command)) delete next.command;
      else if (command) next.command = command;
    }
    // 转译开关必须在 baseUrl 之后判定：它要的上游就是这个地址。
    // 地址被清空时连同开关一起收掉，否则会留下一条「打开着但没地方转发」的配置，
    // 用户下次跑起来只看到一句 503，很难联想到是这里。
    if (!next.baseUrl) { delete next.bridge; delete next.bridgeMode; }
    if (patch?.bridgeMode === 'auto' || patch?.bridgeMode === 'on' || patch?.bridgeMode === 'off') {
      const mode = patch.bridgeMode;
      if (mode === 'on') {
        if (!bridgeAppliesTo(preset)) {
          throw new HttpError(400, '这个 Harness 用不上协议转译', 'bridge_unsupported');
        }
        if (!next.baseUrl) {
          throw new HttpError(400, '先填接口地址：转译层要知道往哪里转发', 'bridge_needs_base_url');
        }
      }
      next.bridgeMode = mode;
      // 新字段优先，避免旧值继续覆盖自动判断。
      delete next.bridge;
    } else if (typeof patch?.bridge === 'boolean') {
      if (patch.bridge) {
        if (!bridgeAppliesTo(preset)) {
          throw new HttpError(400, '这个 Harness 用不上协议转译', 'bridge_unsupported');
        }
        if (!next.baseUrl) {
          throw new HttpError(400, '先填接口地址：转译层要知道往哪里转发', 'bridge_needs_base_url');
        }
        next.bridge = true;
        delete next.bridgeMode;
      } else { delete next.bridge; delete next.bridgeMode; }
    }
    const transport = sanitizePromptTransport(patch?.promptTransport ?? patch?.promptMode);
    if (transport) next.promptTransport = transport;
    // 传 null 表示「清空这份授权」，空数组同义：两者都回到「一个都不额外透传」。
    if (patch?.envPassthrough === null) delete next.envPassthrough;
    else if (Array.isArray(patch?.envPassthrough)) {
      const names = sanitizeEnvNames(patch.envPassthrough);
      if (names.length) next.envPassthrough = names;
      else delete next.envPassthrough;
    }
    if (patch?.envBlocked === null) delete next.envBlocked;
    else if (Array.isArray(patch?.envBlocked)) {
      const names = sanitizeEnvNames(patch.envBlocked, 16);
      if (names.length) next.envBlocked = names;
      else delete next.envBlocked;
    }
    if (Number.isFinite(Number(patch?.timeoutMs))) {
      next.timeoutMs = clampInt(patch.timeoutMs, 10_000, 3_600_000, 300_000);
    }
    // 全部字段都清掉时不留空对象：`'command' in override` 之类的判断会被
    // 一个空壳带偏，配置文件里攒一堆 `{}` 也没法看。
    if (Object.keys(next).length) this.data.overrides[id] = next;
    else delete this.data.overrides[id];
    this.save();
    return next;
  }

  addCustom(raw) {
    const harness = sanitizeCustomHarness(raw);
    if (!harness) return null;
    // 参数里没有 {model} 的，模型名存下来也用不上，直接丢掉。
    // 与 updateCustom 同口径，避免新建时先塞进一条死配置。
    if (harness.model && !modelAppliesTo({}, harness.args)) delete harness.model;
    this.data.custom.push(harness);
    this.save();
    return harness;
  }

  removeCustom(id) {
    const before = this.data.custom.length;
    this.data.custom = this.data.custom.filter((item) => item.id !== id);
    if (this.data.custom.length === before) return false;
    delete this.data.overrides[id];
    this.save();
    return true;
  }

  /**
   * 改写一个已有的自定义 Harness。名称和命令是必填项，
   * 调用方只传要改的字段，其余沿用原值。
   */
  updateCustom(id, patch) {
    const index = this.data.custom.findIndex((item) => item.id === id);
    if (index === -1) return null;
    const current = this.data.custom[index];
    // 自定义 Harness 没有环境变量通道，模型名只能靠参数里的 {model}。
    // 判定要用「保存之后的参数」：用户可能在同一次提交里既加 {model} 又填模型名。
    const nextArgs = Array.isArray(patch?.args) && patch.args.length
      ? (sanitizeStaticArgs(patch.args) ?? current.args)
      : current.args;
    const modelGiven = typeof patch?.model === 'string' ? patch.model.trim() : '';
    // 换成另一个名字、又没有落地方式才拒绝。值没变说明用户正在删 {model}，
    // 那不是「设置模型」，放行之后下面会把用不上的值丢掉。
    if (modelGiven && modelGiven !== (current.model || '') && !modelAppliesTo({}, nextArgs)) {
      throw new HttpError(400, '这个 Harness 不支持设置模型名', 'model_not_supported');
    }
    const merged = sanitizeCustomHarness({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      id: current.id,
    });
    if (!merged) return null;
    // sanitizeCustomHarness 会重新生成 id，这里必须钉回原值。
    merged.id = current.id;
    // 参数里已经没有 {model} 了，这个模型名就用不上，不留死配置。
    if (merged.model && !modelAppliesTo({}, merged.args)) delete merged.model;
    this.data.custom[index] = merged;
    this.save();
    return merged;
  }

  isCustom(id) {
    return this.data.custom.some((item) => item.id === id);
  }

  /** 前端只能看到「哪些密钥已配置」，永远拿不到密钥本身。 */
  secretsSummary() {
    const out = {};
    for (const key of SECRET_KEYS) out[key] = Boolean(this.data.secrets[key]);
    return out;
  }

  /** 传空字符串即删除该密钥。 */
  setSecret(key, value) {
    if (!SECRET_KEYS.has(key)) return null;
    const clean = sanitizeSecretValue(value);
    if (clean) this.data.secrets[key] = clean;
    else delete this.data.secrets[key];
    this.save();
    return { key, configured: Boolean(clean) };
  }

  /**
   * 只做「配置合并」，不碰进程。
   *
   * 合并是纯计算，探测要起子进程——把两者拆开，才能只跑一次合并、
   * 让探测并发跑（或干脆复用缓存），而不是每个 Harness 串一条 `--version`。
   */
  mergeHarnesses() {
    const all = [...PRESETS, ...this.data.custom];
    return all.map((preset) => {
      const override = this.data.overrides[preset.id] || {};
      // 自定义地址与模型只在预设声明了对应变量名时才注入。声明是逐个人工核对过
      // 的（见 registry.js 里的注释），没核对的 Harness 不写——把值塞进一个
      // CLI 根本不读的变量，只会让界面看起来配置成功、实际毫无作用。
      const env = { ...(preset.env || {}) };
      if (preset.baseUrlEnv && override.baseUrl) env[preset.baseUrlEnv] = override.baseUrl;
      if (preset.modelEnv && override.model) env[preset.modelEnv] = override.model;
      // 完全访问不再在合并阶段改 args：它是「单次运行」的授权，由编排层在
      // 真正要跑的那一刻按 run.permission 计算（见 orchestrator）。合并阶段
      // 只回放用户配置，详情页看到的也就是原样的参数。
      const baseArgs = override.args || preset.args;
      const merged = {
        ...preset,
        ...override,
        args: baseArgs,
        command: override.command || preset.command,
        promptTransport: override.promptTransport || preset.promptTransport || 'argv',
        // 每个 Harness 自己的一份授权；没有就是空数组，等于只继承系统白名单。
        envPassthrough: override.envPassthrough ?? preset.envPassthrough ?? [],
        envBlocked: override.envBlocked ?? preset.envBlocked ?? [],
        timeoutMs: override.timeoutMs || preset.timeoutMs,
        enabled: typeof override.enabled === 'boolean' ? override.enabled : undefined,
      };
      if (Object.keys(env).length) merged.env = env;
      else delete merged.env;
      return { merged, override };
    });
  }

  /** 探测完之后补上「前端要用、但探测本身算不出来」的那几个判断。 */
  decorateHarness(inspected, merged, override) {
    // 这个 Harness 到底会不会用上配的模型名。前端据此决定模型输入框
    // 可不可编辑、状态行该写模型名还是「由 Harness 自己决定」。
    const modelApplies = modelAppliesTo(merged, merged.args);
    const bridgeApplies = bridgeAppliesTo(merged);
    // 转译默认按「provider 协议 vs 端点协议」自动决定，on/off 只是覆盖。
    const plan = bridgePlan(merged, override);
    // 能力画像：有落盘结果就回放它，没有就先拿预设里的声明拼一份。
    // 这里刻意不触发探测——列表页每次刷新都跑十个 --help，没人受得了；
    // 真正读 help 只发生在用户点「检测能力」时。
    const stored = this.capabilityCache.get(inspected.id);
    const profile = stored || buildProfile({
      harnessId: inspected.id,
      declared: declaredFromPreset(merged),
      version: inspected.version,
    });
    return {
      ...inspected,
      // 用不上的模型名不留在结果里：界面显示一个「正在用」的名字其实是假的，
      // 比空着更糟。配置里的原值不动，等参数里出现 {model} 时它会重新生效。
      model: modelApplies ? (inspected.model || '') : '',
      modelApplies,
      // 转译层：applies 决定界面上有没有这个开关，on 是它现在开着没有。
      bridgeApplies,
      bridgeSuggested: plan.auto,
      bridgeMode: plan.mode,
      bridgeAuto: plan.auto,
      bridgeReason: plan.reason,
      bridge: plan.on,
      enabled: merged.enabled ?? (inspected.detected && inspected.probeOk),
      // 详情页的「恢复默认」靠这个判据出现：只改过超时/模型名时，
      // 重置命令与参数没有意义，按钮就没必要露出来。
      launchOverridden: 'command' in override || 'args' in override,
      // 只给统计，完整画像走单独接口：九项 × 十个 Harness 全塞进 /api/state
      // 会让每次轮询多背十几 KB，而用户一次只看一个详情页。
      capabilitySummary: {
        ...summarizeProfile(profile),
        source: profile.source,
        at: profile.at || '',
        stale: profileIsStale(profile, inspected.version),
        // 运行时自检（O-204）：与「帮助里有没有这个参数」分开显示。
        // 没有记录就是 null，界面不该画成「已验证」。
        runtime: profile.runtime || null,
        runtimeNote: profile.runtime ? describeSelfCheck(profile.runtime) : '',
      },
    };
  }

  /** 汇总探测结果，附带当前可用的密钥。同步：给脚本、单测和 MCP 用。 */
  listHarnesses(options = {}) {
    const context = { secrets: this.data.secrets };
    return this.mergeHarnesses().map(({ merged, override }) =>
      this.decorateHarness(inspectHarness(merged, context, options), merged, override));
  }

  /**
   * 全部 Harness 的逐项能力画像（同步，不探测、不落盘）。
   *
   * 和 `capabilitySummary` 的分工：摘要够界面显示「6/9 已确认」，但分配器要
   * 逐项判断任务的 `requires`，必须拿到完整的 entries。
   *
   * 这里**绝不触发探测**：`probeHarnessCapabilities` 会起子进程读 help，一次
   * 十几秒。分配发生在每次派活时，那个代价不可接受。也只回放已有结果：没测过
   * 的用预设声明拼一份，于是它的未测项是 unknown——分配器会当成「不知道」
   * 而不是「不支持」，这正是我们要的语义。
   */
  capabilityProfiles() {
    const out = {};
    for (const { merged } of this.mergeHarnesses()) {
      const stored = this.capabilityCache.get(merged.id);
      out[merged.id] = stored || buildProfile({
        harnessId: merged.id,
        declared: declaredFromPreset(merged),
        version: '',
      });
    }
    return out;
  }

  /**
   * 并发探测版：界面和 HTTP 接口走这条。
   *
   * 十个 Harness 串行跑 `--version` 实测约 900 ms，而且是 spawnSync——
   * 那 900 ms 里事件循环是死的，正在流式输出的会话会整段停住。
   * 并发之后等的是「最慢的那一个」。
   *
   * 但「同时」不等于「同一拍」：Windows 上每次 CreateProcess 本体也要
   * 十毫秒级，十个挤在同一个微任务里连着起，照样能拼出一次上百毫秒的卡顿。
   * 所以每起一个就让出一拍——总时长几乎不变，单次停顿落到一个进程的量级。
   */
  async listHarnessesAsync() {
    const context = { secrets: this.data.secrets };
    const pending = [];
    for (const { merged, override } of this.mergeHarnesses()) {
      pending.push(inspectHarnessAsync(merged, context)
        .then((inspected) => this.decorateHarness(inspected, merged, override)));
      await new Promise((resolve) => setImmediate(resolve));
    }
    return Promise.all(pending);
  }

  /**
   * 读一次 --help，生成能力画像并落盘（O-203 / O-204）。
   *
   * 与列表探测分开：列表只跑 --version（3.5 秒上限），这里跑 --help。
   * 实测 codebuddy 1.3 秒、dsh 2.3 秒，但慢机器上可能是十几秒（要加载整个
   * bundle），所以只能由用户显式触发，或者详情页打开时命中缓存。
   *
   * 返回 null 表示没有这个 Harness（调用方转 404）。
   */
  /**
   * 跑一次运行时自检（O-204）。
   *
   * `execute` 由调用方注入（HTTP 层传 orchestrator 的执行器）：config 不负责
   * 起子进程，它只管把结果写进画像。自检发的是最小指令，但它仍然是一次真实
   * 的模型调用——会花时间、可能计费，所以只能由用户显式触发。
   */
  async selfCheckHarness(id, { execute, cwd = '', timeoutMs = 60_000 } = {}) {
    const harness = (await this.listHarnessesAsync()).find((item) => item.id === id);
    if (!harness) return null;
    const stored = this.capabilityCache.get(id);
    const profile = stored || buildProfile({
      harnessId: id,
      declared: declaredFromPreset(harness),
      version: harness.version,
    });
    const runtime = await runSelfCheck({
      harness,
      profile,
      execute,
      cwd,
      timeoutMs,
    });
    // 只合并 runtime，不覆盖能力条目：自检不重新读 help，没有资格改 args 结论。
    const saved = this.capabilityCache.set(id, { ...profile, runtime });
    return {
      runtime,
      note: describeSelfCheck(runtime),
      capabilities: saved || { ...profile, runtime },
    };
  }

  async probeHarnessCapabilities(id, { refresh = false } = {}) {
    const harness = (await this.listHarnessesAsync()).find((item) => item.id === id);
    if (!harness) return null;

    const stored = this.capabilityCache.get(id);
    if (!refresh && stored && !profileIsStale(stored, harness.version)) {
      return { capabilities: stored, probed: false, durationMs: 0, error: '' };
    }

    const declared = declaredFromPreset(harness);
    if (!harness.detected) {
      const profile = buildProfile({ harnessId: id, declared, version: harness.version });
      return { capabilities: profile, probed: false, durationMs: 0, error: '未检测到安装' };
    }

    const help = await readHelpAsync(harness, { refresh });
    const profile = buildProfile({
      harnessId: id,
      declared,
      helpText: help.text,
      version: harness.version,
    });
    // 读失败时不要把「只剩声明」的结果落盘：那会把上一次真实探测的结果覆盖掉，
    // 用户下次打开详情页会以为能力退化了。宁可不更新，也不能倒退。
    const capabilities = help.ok ? (this.capabilityCache.set(id, profile) || profile) : profile;
    return {
      capabilities,
      probed: help.ok,
      durationMs: help.durationMs,
      error: help.error || '',
    };
  }

  /**
   * 取出某个 Harness 真正需要的密钥，用于注入子进程环境。
   *
   * 单独开一个方法而不是塞进 listHarnesses 的返回值：这份数据只能流向
   * spawn 的 env，绝不能进 /api/state、日志或登录终端脚本。
   */
  runtimeSecrets(harness) {
    const auth = harness?.auth;
    if (!auth || auth.mode !== 'env') return null;
    const out = {};
    for (const key of auth.envKeys || []) {
      const value = this.data.secrets[key];
      if (value) out[key] = value;
    }
    return Object.keys(out).length ? out : null;
  }

  findHarness(id) {
    return this.listHarnesses().find((item) => item.id === id) || null;
  }

  /** 装配时把转换层挂进来；之后编排层与界面都从这里问「现在走不走转译」。 */
  attachBridge(bridge) {
    this.bridge = bridge || null;
  }

  /**
   * 某个 Harness 现在该用的本机转译端点；空串表示不转译。
   *
   * 转换层没起来时这里也会是空串，调用方据此回落到直连——宁可像以前那样
   * 直接打网关，也不要把 CLI 指向一个不存在的端口。
   */
  bridgeEndpoint(harnessId) {
    if (!this.bridge) return '';
    return this.bridge.baseUrlFor(harnessId) || '';
  }

  /**
   * 转译层该把请求转发到哪。与 bridgeEndpoint 成对：一个给 CLI，一个给转换层。
   * 没开转译、或没有上游地址时返回空串，转换层据此回 503 而不是乱猜地址。
   */
  bridgeUpstream(harnessId) {
    const preset = PRESETS.find((item) => item.id === harnessId);
    if (!preset) return '';
    const override = this.data.overrides[harnessId] || {};
    if (!override.baseUrl) return '';
    // 与 decorateHarness 共用 bridgePlan：自动模式的判断必须在「界面显示的
    // 状态」与「转发目标」之间完全一致，否则会出现开着却不转发。
    const merged = { ...preset, ...override };
    return bridgePlan(merged, override).on ? override.baseUrl : '';
  }
}
