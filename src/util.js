import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scheduleAclPin } from './acl.js';
import {
  PEM_PLACEHOLDER,
  PemEndScanner,
  PemLabelAccumulator,
  findPemBeginCandidate,
  redactPemBlocks,
} from './redact-pem.js';
import { isSensitiveUrlQueryName, redactUrlQuerySecrets } from './redact-text.js';
import { advanceSpill, pendingSecretContext } from './redact-spill.js';
import {
  findCredentialProtectedStart,
  hasPendingCredentialQuote,
  pendingCredentialContext,
  scanConnectionCredentials,
} from './credential-spans.js';
import {
  credentialValueSpan,
  isExactCredentialPlaceholder,
  isInlineSpace,
  isSensitiveCredentialName,
  scanCliFlags,
  scanCredentialAssignments,
  scanSetCommands,
  scanXmlCredentialTags,
  INLINE_WS_SOURCE,
} from './credential-scan.js';

export { isSensitiveCredentialName, isSensitiveUrlQueryName, redactUrlQuerySecrets };
export { sensitiveSpans } from './credential-spans.js';

export function newId(prefix = '') {
  return prefix + randomBytes(9).toString('base64url');
}

/**
 * 子进程允许继承的环境变量白名单（系统 / 临时目录 / 语言 / 代理 / CA）。
 *
 * runner 的实际执行环境与 registry 的探测环境（--version / --help / 读模型清单）
 * 共用这一份：探测同样是在本机跑第三方可执行文件（包括全机扫描命中的 CLI），
 * 不能把父进程里的 API Key、令牌或 SSH 代理变量交给它。
 */
export const BASE_ENV_NAMES = [
  // Windows 进程与命令解析
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  // 临时目录与用户目录：CLI 的登录态、缓存、配置都落在这里
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  // 系统信息：部分 CLI 用它选择二进制（x64/arm64）
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'OS',
  'USERNAME',
  'USERDOMAIN',
  // macOS / Unix 身份与登录环境：Finder 启动的 Electron 里 USER / LOGNAME / SHELL
  // 常常缺失或不完整，而不少 CLI（含 Node 写的启动器、会调 shell 的 Agent）
  // 依赖它们定位用户目录、登录态与默认 shell；它们只是用户名 / shell 路径，
  // 不携带凭据，放进白名单不会扩大泄露面。XDG_* 是跨平台 CLI 的配置 / 缓存
  // 根目录，缺了会读错登录凭据位置。
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  // 语言与终端
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  // 代理：企业网络里没有它 CLI 连不上网关
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  // 自定义 CA：公司网关常见
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'XDG_RUNTIME_DIR',
];

/**
 * 版本号降序比较：`5.12.3` > `5.9.10` > `5.9.2`，`v22.1.0` > `v9.0.0`。
 * 非数字段先切开再逐段按数值比；数值段全相同才用 localeCompare 兜底。
 * package-app 之外的版本目录排序（nvm/fnm、版本化安装布局）共用这一份。
 */
export function compareVersionDesc(a, b) {
  const pa = String(a)
    .split(/[^\d]+/)
    .filter(Boolean)
    .map(Number);
  const pb = String(b)
    .split(/[^\d]+/)
    .filter(Boolean)
    .map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  return String(b).localeCompare(String(a));
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * 定长比较，避免用 === 比对令牌时泄露长度/前缀信息。
 *
 * 两侧先各自 SHA-256 成固定的 32 字节再比：直接比原文时，长度不等会走
 * 另一个分支，长度本身就成了可观测的旁路（哪怕分支里做了哑比较）。
 * 哈希之后长度恒等，比较耗时才只与内容有关。
 */
export function safeEqual(a, b) {
  const left = createHash('sha256')
    .update(String(a ?? ''), 'utf8')
    .digest();
  const right = createHash('sha256')
    .update(String(b ?? ''), 'utf8')
    .digest();
  return timingSafeEqual(left, right);
}

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 圆桌轮数的上界与默认值。
 *
 * 以前这个范围写死在四个地方（编排层、store 的两次校验、MCP 的工具描述），
 * 改一处漏三处，界面上填 12 也会被 store 静默压回 4。现在只有这一份。
 *
 * 12 是「一次协作还愿意等多久」的上限：每轮最慢十分钟，跑满就是两小时，
 * 再往上不是讨论而是在烧模型调用。
 */
export const MAX_ROUNDS = 12;
export const DEFAULT_ROUNDS = 4;

export function normalizeRounds(value, fallback = DEFAULT_ROUNDS) {
  return clampInt(value, 1, MAX_ROUNDS, fallback);
}

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 只接受字符串数组，逐项截断，防止配置里塞入超长或非字符串内容。 */
export function asStringArray(value, { maxItems = 24, maxLength = 400 } = {}) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== 'string') continue;
    out.push(item.slice(0, maxLength));
  }
  return out;
}

export function ensureDir(dir, mode = 0o700) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode });
  return dir;
}

export function readJsonFile(file, fallback) {
  try {
    const raw = readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 只对应用自己的数据目录做权限收紧。
 *
 * 会话/配置默认就在 ~/.icolink 下；但 Store 允许传任意路径（测试、调试、
 * 用户用 ICOLINK_HOME 指到别处）。如果对「文件所在目录」无条件收紧，等于
 * 去改 %TEMP% 或用户指定目录的 ACL —— 既越界，又会在目录条目很多时卡住。
 */
function isAppDataDir(dir) {
  const resolved = path.resolve(dir);
  const data = path.resolve(HOME_DATA_DIR);
  return resolved === data || resolved.startsWith(`${data}${path.sep}`);
}

/** 先写临时文件再重命名，避免进程中断留下半个 JSON。 */
export function atomicWriteJson(file, value, mode = 0o600, options = {}) {
  const dir = path.dirname(file);
  ensureDir(dir);
  // 配置与会话都在这个目录里：POSIX 靠上面的 mode，Windows 靠 DACL。
  // 两条路各管各的，不能拿 0600 当成 Windows 上也生效了。
  // 这里只排队、不同步等 icacls：权限收紧是后台动作，落盘不该被一次
  // 子进程调用卡住（受限环境下它可能十几秒才返回）。
  // options.pinAcl 供测试与显式调用覆盖「是否收紧」的判断。
  if (options.pinAcl ?? isAppDataDir(dir)) scheduleAclPin(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode, flag: 'wx' });
    renameWithRetrySync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore cleanup */
    }
    throw error;
  }
}

const RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Windows 瞬时 rename 冲突的有界退避间隔（毫秒）；总计约 2.15 秒。 */
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 600, 800];

function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

/**
 * 原子替换目标文件；仅 Windows 对瞬时 EPERM/EACCES/EBUSY 做有界重试。
 *
 * Windows 上后台 ACL 收紧（icacls）、杀毒扫描或索引器可能短暂占用刚写出的
 * 临时文件或目标文件，让 rename 瞬时失败；其它平台与其它错误码保持原样，
 * 重试耗尽后抛出原始错误，不掩盖持久权限问题。
 */
export function renameWithRetrySync(
  from,
  to,
  { rename = renameSync, platform = process.platform, sleep = sleepSync } = {},
) {
  let attempt = 0;
  for (;;) {
    try {
      return rename(from, to);
    } catch (error) {
      const retryable = platform === 'win32' && RENAME_TRANSIENT_CODES.has(error?.code);
      if (!retryable || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error;
      sleep(RENAME_RETRY_DELAYS_MS[attempt]);
      attempt += 1;
    }
  }
}

/**
 * 数据目录。改名后默认落在 ~/.icolink；老版本的 ~/.conductor 存在时先整份复制过来，
 * 这样凭据、会话、黑板都不会因为换名字而丢。旧目录保持原样，出问题还能手动回退。
 */
function resolveDataDir() {
  const override = process.env.ICOLINK_HOME || process.env.CONDUCTOR_HOME;
  if (override) return path.resolve(override);

  const home = process.env.USERPROFILE || process.env.HOME || '.';
  const current = path.join(home, '.icolink');
  const legacy = path.join(home, '.conductor');
  if (!existsSync(current) && existsSync(legacy)) {
    try {
      cpSync(legacy, current, { recursive: true });
    } catch {
      /* 复制失败就只用新目录，界面仍能启动，只是要重新填一次配置 */
    }
  }
  return current;
}

export const HOME_DATA_DIR = resolveDataDir();

const REDACTED_CREDENTIAL = '[已隐藏:凭据]';
function isCredentialHeaderName(name) {
  const raw = String(name ?? '')
    .trim()
    .replace(/^\\*["']+|\\*["']+$/g, '')
    .toLowerCase();
  return raw.includes('-') || ['authorization', 'cookie'].includes(raw);
}

function credentialPlaceholderFor(value, name) {
  if (isCredentialHeaderName(name)) return REDACTED_CREDENTIAL;
  const trimmed = String(value ?? '').trim();
  for (const rule of SECRET_RULES) {
    if (new RegExp(`^(?:${rule.re.source})$`).test(trimmed)) {
      // 占位符里不保留 `Bearer` 等疑似凭据的字样，统一按通用凭据隐藏。
      if (rule.name === 'Bearer 令牌') return REDACTED_CREDENTIAL;
      return `[已隐藏:${rule.name}]`;
    }
  }
  return REDACTED_CREDENTIAL;
}

function preserveNewlines(original, replacement) {
  const text = String(original ?? '');
  let breaks = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\r' || ch === '\n') breaks += ch;
  }
  return breaks ? replacement + breaks : replacement;
}

function redactAssignmentPairs(value) {
  const input = String(value ?? '');
  let out = '';
  let cursor = 0;
  for (const match of scanCredentialAssignments(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    const original = input.slice(match.spanStart, match.spanEnd);
    if (isExactCredentialPlaceholder(original)) continue;
    out +=
      input.slice(cursor, match.spanStart) +
      preserveNewlines(original, credentialPlaceholderFor(original, match.name));
    cursor = match.spanEnd;
  }
  return cursor ? out + input.slice(cursor) : input;
}

function redactCliFlagValues(value) {
  const input = String(value ?? '');
  let out = '';
  let cursor = 0;
  for (const match of scanCliFlags(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    const original = input.slice(match.spanStart, match.spanEnd);
    if (isExactCredentialPlaceholder(original)) continue;
    out +=
      input.slice(cursor, match.spanStart) +
      preserveNewlines(original, credentialPlaceholderFor(original, match.name));
    cursor = match.spanEnd;
  }
  return cursor ? out + input.slice(cursor) : input;
}

function redactSetCommands(value) {
  const input = String(value ?? '');
  let out = '';
  let cursor = 0;
  for (const match of scanSetCommands(input)) {
    if (match.spanEnd <= match.spanStart) continue;
    const original = input.slice(match.spanStart, match.spanEnd);
    if (isExactCredentialPlaceholder(original)) continue;
    out +=
      input.slice(cursor, match.spanStart) +
      preserveNewlines(original, credentialPlaceholderFor(original, match.name));
    cursor = match.spanEnd;
  }
  return cursor ? out + input.slice(cursor) : input;
}

function redactXmlCredentialTags(value) {
  const input = String(value ?? '');
  let out = '';
  let cursor = 0;
  for (const match of scanXmlCredentialTags(input)) {
    const original = input.slice(match.contentStart, match.closeAt);
    if (isExactCredentialPlaceholder(original)) continue;
    out +=
      input.slice(cursor, match.contentStart) +
      preserveNewlines(original, credentialPlaceholderFor(original, match.name));
    cursor = match.closeAt;
  }
  return cursor ? out + input.slice(cursor) : input;
}

function redactConnectionCredentials(value) {
  const input = String(value ?? '');
  let out = '';
  let cursor = 0;
  for (const span of scanConnectionCredentials(input)) {
    if (span.kind !== 'connection') continue;
    const original = input.slice(span.start, span.end);
    if (isExactCredentialPlaceholder(original)) continue;
    out += input.slice(cursor, span.start) + '[已隐藏:连接串口令]';
    cursor = span.end;
  }
  return cursor ? out + input.slice(cursor) : input;
}

/** 请求头/环境赋值/JSON 键值/CLI flag 里的凭据整值脱敏，保留键名、引号与后续普通文本。 */
export function redactCredentialAssignments(value) {
  const source = String(value ?? '');
  return redactXmlCredentialTags(redactSetCommands(redactCliFlagValues(redactAssignmentPairs(source))));
}

function isInsideCredentialPlaceholder(input, index) {
  const open = input.lastIndexOf('[', index);
  if (open === -1) return false;
  const close = input.indexOf(']', open + 1);
  if (close === -1 || close < index) return false;
  return /^\[已隐藏:[^\]]*\]$/.test(input.slice(open, close + 1));
}

/**
 * 判断裸 `Token <值>` 后面的是普通标签/文案而不是凭据。
 *
 * HTTP `Token <credential>` 与「Token 用量 / Token usage / token reported」在纯文本上
 * 只差一个词。这里只放行两类明确非凭据形状：含中文的标签词，或 1–24 位纯字母的
 * 普通英文单词（全小写或首字母大写，如 usage / reported / Usage）。引号/方括号
 * （含中文引号/括号）包住的值、数字、符号、全大写长串仍按凭据隐藏（fail-closed）。
 */
export function isTokenSchemeLabelValue(value) {
  const core = String(value ?? '')
    .trim()
    .replace(/[.,;:!?]+$/, '');
  if (!core) return false;
  // 引号/方括号是既有规则里的“凭据形状”，中文引号/括号也不能例外；先判形状再判标签词。
  if (/["'`[\](){}<>“”‘’「」『』【】（）〈〉《》]/.test(core)) return false;
  if (/[\u3400-\u9fff]/.test(core)) return true;
  return /^(?:[a-z]{1,24}|[A-Z][a-z]{0,23})$/.test(core);
}

/** 裸 `Scheme value`（方括号/引号/普通 token，含 Unicode/零宽分隔符）只隐藏值。 */
function redactBareSchemeBrackets(value) {
  const input = String(value ?? '');
  const schemeRe = new RegExp(
    `\\b(Bearer|Basic|Token|Digest|Negotiate|ApiKey|Bot)(${INLINE_WS_SOURCE}+)`,
    'gi',
  );
  let out = '';
  let cursor = 0;
  let match;
  while ((match = schemeRe.exec(input))) {
    if (isInsideCredentialPlaceholder(input, match.index)) continue;
    const valueStart = schemeRe.lastIndex;
    if (valueStart >= input.length) continue;
    let span;
    if (/["'`{<([]/.test(input[valueStart])) {
      span = credentialValueSpan(input, valueStart, null, false);
    } else {
      let end = valueStart;
      while (
        end < input.length &&
        input[end] !== '\r' &&
        input[end] !== '\n' &&
        !isInlineSpace(input[end]) &&
        !/["'`<>[\]{}|),;&#]/.test(input[end])
      ) {
        end += 1;
      }
      span = { start: valueStart, end };
    }
    if (span.end <= span.start) {
      schemeRe.lastIndex = Math.max(schemeRe.lastIndex, valueStart + 1);
      continue;
    }
    const original = input.slice(span.start, span.end);
    // 标签豁免只对“裸值”生效：引号/方括号包住的 span（valueKind=quote/paired，且
    // start 已跳过前引号）必须照旧按凭据隐藏，中文也不能例外。
    const labelExempt =
      /^Token$/i.test(match[1]) &&
      (span.valueKind === undefined || span.valueKind === 'unquoted') &&
      isTokenSchemeLabelValue(original);
    if (labelExempt) {
      schemeRe.lastIndex = Math.max(span.end, valueStart);
      continue;
    }
    const normalBearer =
      /^Bearer$/i.test(match[1]) && /^[ \t]+$/.test(match[2]) && /^[A-Za-z0-9._~+/-]{16,}=*$/.test(original);
    if (!isExactCredentialPlaceholder(original) && !normalBearer) {
      out += input.slice(cursor, span.start) + preserveNewlines(original, '[已隐藏:凭据]');
      cursor = span.end;
    }
    schemeRe.lastIndex = Math.max(span.end, valueStart);
  }
  return cursor ? out + input.slice(cursor) : input;
}

const SECRET_RULES = [
  {
    name: '私钥',
    re: /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)? ----)/,
  },
  { name: 'OpenAI 密钥', re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])/ },
  // Anthropic 的 key 也是 `sk-` 开头，但中间多一段 `ant-`，单独列出来是为了
  // 让日志里的占位符能说清是哪一类，而不是统一糊成「OpenAI 密钥」。边界用
  // 非字母数字：`run_sk-...` 这类嵌在下划线后的 id 也要认出来（`_` 属于 `\w`）。
  { name: 'Anthropic 密钥', re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])/ },
  {
    name: 'GitHub 令牌',
    re: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  { name: '凭据', re: /\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9_]{16,})\b/ },
  { name: 'AWS 访问键', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack 令牌', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  // Stripe：`sk_live_…` / `rk_test_…` 是纯标识符字符，形状上跟普通工具名
  // 没区别（`sk_live_4f9a…` 能通过「只留标识符」的过滤）。这类只能靠
  // 前缀 + 长度识别。
  { name: 'Stripe 密钥', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/ },
  { name: 'Bearer 令牌', re: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/ },
  { name: 'Google 密钥', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  // JWT：三段 base64url，头段永远以 `eyJ`（`{"` 的 base64）开头。它在日志里
  // 比裸 token 更常见——网关、代理、错误响应都会把它原样写进去。
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  // 连接串里的口令段：`scheme://user:pass@host`。只抹 `user:pass`，保留主机名，
  // 否则「哪个库连不上」这个最有用的信息也没了。
  { name: '连接串口令', re: /(?<=\/\/)[^\s:@/]{1,64}:[^\s@/]{1,128}(?=@)/ },
];

/**
 * 已经确认的密钥**具体值**。
 *
 * 规则只能认出「长得像密钥」的东西。用户自己在设置里填的模型密钥完全可以
 * 是 `my-local-gateway-token` 这种形状——正则永远认不出它，但它恰恰是这台
 * 机器上最不该出现在会话记录里的字符串。所以除了按形状匹配，还要按**值**匹配：
 * 谁注入了什么，就登记什么，落盘前原样抹掉。
 *
 * 只在内存里存：这是「当前进程见过哪些密钥」，不是配置，不该被持久化。
 */
const KNOWN_SECRETS = new Set();
/** 排序缓存，让每次 redact 都不必重排；登记时失效。 */
let knownSecretList = [];
/**
 * 太短的值不当密钥处理。
 *
 * `"1"`、`"test"`、`"true"` 这类值抹掉会把整篇正常文本打成马赛克——而它们
 * 作为密钥本身也没有任何保密价值。8 是「短到可能是普通词」与「长到大概率
 * 是密钥」之间的经验分界。
 */
const MIN_SECRET_LENGTH = 8;
/** 超长的值多半不是密钥（而是整份配置被误当值），匹配它的代价大于收益。 */
const MAX_SECRET_LENGTH = 4096;

/**
 * 登记本次进程确认过的密钥值。
 *
 * 返回值是「真正新增的条数」，方便调用方与测试断言去重行为。
 */
export function registerSecrets(values) {
  let added = 0;
  for (const value of Array.isArray(values) ? values : [values]) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length < MIN_SECRET_LENGTH || trimmed.length > MAX_SECRET_LENGTH) continue;
    if (KNOWN_SECRETS.has(trimmed)) continue;
    KNOWN_SECRETS.add(trimmed);
    added += 1;
  }
  if (added) knownSecretList = [...KNOWN_SECRETS].sort((a, b) => b.length - a.length);
  return added;
}

/** 清空登记表。测试收尾用；生产路径不需要「忘掉密钥」。 */
export function clearKnownSecrets() {
  KNOWN_SECRETS.clear();
  knownSecretList = [];
}

/** 最长密钥的长度。流式脱敏靠它决定「至少要留多少尾巴在手」。 */
export function longestKnownSecret() {
  return knownSecretList.length ? knownSecretList[0].length : 0;
}

/**
 * 把明显的凭据形态换掉，再抹掉所有登记过的具体值。
 *
 * 顺序是先形状后值：形状替换会把 `sk-xxx` 变成占位符，值替换再兜住那些
 * 形状认不出的自定义令牌。反过来做也行，但先形状能少扫一遍长文本。
 *
 * 失败时**丢掉整段内容**而不是交回原文：脱敏器本身出问题（例如正则栈溢出）
 * 时，唯一可接受的保守策略是「宁可没有，也不泄露」。
 */
export function redact(text) {
  try {
    let out = redactPemBlocks(String(text ?? ''));
    out = redactUrlQuerySecrets(out);
    out = redactCredentialAssignments(out);
    out = redactConnectionCredentials(out);
    out = redactBareSchemeBrackets(out);
    for (const rule of SECRET_RULES) {
      out = out.replace(new RegExp(rule.re.source, 'g'), `[已隐藏:${rule.name}]`);
    }
    // 长值先抹：短值若是长值的子串，先抹短值会把长值切成认不出的碎片。
    for (const secret of knownSecretList) {
      if (out.includes(secret)) out = out.split(secret).join('[已隐藏:注入密钥]');
    }
    return out;
  } catch {
    return '[已隐藏:脱敏失败，内容已丢弃]';
  }
}

// eslint-disable-next-line complexity -- 凭据边界保留多类 scheme/密钥形态判断
function findSensitiveCutStart(line, cut) {
  let protectedStart = findCredentialProtectedStart(line, cut);
  const protect = (start) => {
    if (protectedStart === null || start < protectedStart) protectedStart = start;
  };
  for (const rule of SECRET_RULES) {
    const re = new RegExp(rule.re.source, 'g');
    let match;
    while ((match = re.exec(line))) {
      const start = match.index;
      const end = start + match[0].length;
      if (cut > start && cut < end) protect(start);
      if (match[0].length === 0) re.lastIndex += 1;
    }
  }
  for (const secret of knownSecretList) {
    if (!secret) continue;
    let at = line.indexOf(secret);
    while (at !== -1) {
      if (cut > at && cut < at + secret.length) protect(at);
      at = line.indexOf(secret, at + 1);
    }
  }
  const schemeRe = new RegExp(
    `\\b(Bearer|Basic|Token|Digest|Negotiate|ApiKey|Bot)(?:${INLINE_WS_SOURCE})+`,
    'gi',
  );
  let match;
  while ((match = schemeRe.exec(line))) {
    if (isInsideCredentialPlaceholder(line, match.index)) continue;
    const schemeStart = match.index;
    let valueIndex = schemeRe.lastIndex;
    let valueEnd = valueIndex;
    if (valueIndex < line.length) {
      if (/["'`{<([]/.test(line[valueIndex])) {
        valueEnd = credentialValueSpan(line, valueIndex, null, false).end;
      } else {
        while (valueIndex < line.length && /[A-Za-z0-9._~+/=-]/.test(line[valueIndex])) valueIndex += 1;
        valueEnd = valueIndex;
      }
    }
    if (/^Token$/i.test(match[1]) && isTokenSchemeLabelValue(line.slice(schemeRe.lastIndex, valueEnd))) {
      continue;
    }
    if (cut > schemeStart && (cut <= valueEnd || valueEnd >= line.length)) protect(schemeStart);
  }
  const potentialRe =
    /(?<![A-Za-z0-9])(?:sk[-_][A-Za-z0-9_-]*|rk_(?:live|test)_[A-Za-z0-9_-]*|gh[posur]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|glpat-[A-Za-z0-9_-]*|npm_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|AIza[0-9A-Za-z_-]*|eyJ[A-Za-z0-9_.-]*)/gi;
  while ((match = potentialRe.exec(line))) {
    const start = match.index;
    const end = start + match[0].length;
    if (cut > start && (cut < end || (end >= line.length && cut <= line.length))) protect(start);
  }
  return protectedStart;
}

/**
 * 流式脱敏。
 *
 * 非 PEM 文本按整行/未决引号上下文有界缓存，仅在完整行或安全切口处执行 redact()，
 * 不再按空格/固定尾巴切分未完成行；大行超阈值 fail-closed 输出脱敏整段并抑制余行。
 * 流式重复 chunk 通过增量关键词探测与检查点阈值避免二次方全量重扫。
 */
const SAFE_TAIL = 96;
/** 单行未决敏感上下文超过该宽度即 fail-closed 并进入有界 spill，避免内存放大/首输出过晚。 */
const FORCE_FLUSH = 1024;
const STREAM_CHECKPOINT = 512;
const HOLD_RECHECK_STEP = 256;

export class StreamRedactor {
  constructor() {
    this.buffer = '';
    this.inPemBlock = false;
    this.pemLabelAcc = null;
    this.pemEndScanner = null;
    this.suppressLine = false;
    this.pemPending = false;
    this.pemLookTail = '';
    this.holdCredential = false;
    this.nextHoldCheck = 0;
    this.spill = null;
  }

  redactLine(line) {
    return redact(line);
  }

  #resetPem() {
    this.inPemBlock = false;
    this.pemLabelAcc = null;
    this.pemEndScanner = null;
  }

  #enterBody(labelHash) {
    this.inPemBlock = true;
    this.pemLabelAcc = null;
    this.pemEndScanner = new PemEndScanner(labelHash);
    this.pemPending = false;
    this.holdCredential = false;
    this.pemLookTail = '';
  }

  #pemStep() {
    for (;;) {
      if (this.pemLabelAcc) {
        if (!this.buffer) return false;
        const remainder = this.pemLabelAcc.feed(this.buffer);
        this.buffer = '';
        if (remainder === null) return false;
        const labelHash = this.pemLabelAcc.finish();
        this.pemLabelAcc = null;
        this.pemEndScanner = new PemEndScanner(labelHash);
        this.buffer = remainder;
      }
      if (!this.pemEndScanner || !this.buffer) return false;
      const remainder = this.pemEndScanner.feed(this.buffer);
      this.buffer = '';
      if (remainder === null) return false;
      this.#resetPem();
      this.buffer = remainder;
      return true;
    }
  }

  #appendChunk(incoming) {
    if (!this.suppressLine) {
      this.buffer += incoming;
      return true;
    }
    const newlineAt = incoming.indexOf('\n');
    if (newlineAt === -1) return false;
    this.suppressLine = false;
    this.buffer = `\n${incoming.slice(newlineAt + 1)}`;
    return true;
  }

  #fastTailReturn(incoming) {
    if (incoming.includes('\n') || this.pemPending || this.inPemBlock) {
      this.pemLookTail = '';
      return false;
    }
    const probe = this.pemLookTail + incoming;
    if (/BEGIN\b/i.test(probe)) {
      this.pemLookTail = '';
      return false;
    }
    this.pemLookTail = probe.slice(-6);
    const threshold = this.holdCredential ? this.nextHoldCheck : this.#checkpointLimit();
    return this.buffer.length < Math.min(threshold, FORCE_FLUSH);
  }

  #holdTail() {
    this.holdCredential = true;
    this.nextHoldCheck = this.buffer.length + HOLD_RECHECK_STEP;
  }

  #pemCandidateStep() {
    const candidate = findPemBeginCandidate(this.buffer);
    if (candidate.status === 'ready') {
      const out = redact(this.buffer.slice(0, candidate.index)) + `${PEM_PLACEHOLDER}\n`;
      this.buffer = this.buffer.slice(candidate.end);
      this.#enterBody(candidate.labelHash);
      return { out };
    }
    if (candidate.status === 'overflow-open') {
      const out = redact(this.buffer.slice(0, candidate.index)) + `${PEM_PLACEHOLDER}\n`;
      const accumulator = new PemLabelAccumulator();
      const remainder = accumulator.feed(candidate.labelText);
      this.buffer = '';
      this.inPemBlock = true;
      this.pemLabelAcc = accumulator;
      this.pemEndScanner = null;
      this.pemPending = false;
      if (remainder !== null) {
        const labelHash = accumulator.finish();
        this.pemLabelAcc = null;
        this.pemEndScanner = new PemEndScanner(labelHash);
        this.buffer = remainder;
      }
      return { out };
    }
    if (candidate.status === 'pending') {
      this.pemPending = true;
      return { pending: true };
    }
    this.pemPending = false;
    return null;
  }

  #lineStep() {
    const newline = this.buffer.indexOf('\n');
    const firstLine = this.buffer.slice(0, newline + 1);
    if (!hasPendingCredentialQuote(firstLine)) {
      const out = this.redactLine(firstLine);
      this.buffer = this.buffer.slice(newline + 1);
      this.holdCredential = false;
      this.pemPending = false;
      this.pemLookTail = '';
      return { out, stop: false };
    }
    const safeEnd = this.buffer.lastIndexOf('\n') + 1;
    if (safeEnd > 0 && !hasPendingCredentialQuote(this.buffer.slice(0, safeEnd))) {
      const out = redact(this.buffer.slice(0, safeEnd));
      this.buffer = this.buffer.slice(safeEnd);
      this.holdCredential = false;
      this.pemLookTail = '';
      return { out, stop: false };
    }
    if (this.buffer.length >= FORCE_FLUSH) return { out: this.#failClosedSpill(), stop: true };
    this.#holdTail();
    return { out: '', stop: true };
  }

  #tailStep() {
    if (this.buffer.length <= this.#checkpointLimit()) {
      if (this.holdCredential && this.nextHoldCheck <= this.buffer.length) {
        this.nextHoldCheck = this.buffer.length + HOLD_RECHECK_STEP;
      }
      return { out: '', stop: true };
    }
    const cut = this.buffer.length - this.#holdback();
    const protectedStart = cut > 0 ? findSensitiveCutStart(this.buffer, cut) : 0;
    const emitLength = cut <= 0 ? 0 : protectedStart === null ? cut : Math.min(cut, protectedStart);
    if (emitLength > 0) {
      const out = redact(this.buffer.slice(0, emitLength));
      this.buffer = this.buffer.slice(emitLength);
      this.pemLookTail = '';
      this.holdCredential = false;
      return { out, stop: false };
    }
    if (this.buffer.length >= FORCE_FLUSH) return { out: this.#failClosedSpill(), stop: true };
    this.#holdTail();
    return { out: '', stop: true };
  }

  push(chunk) {
    const incoming = String(chunk ?? '');
    let out = '';
    if (this.spill) {
      const fed = advanceSpill(this.spill, incoming);
      this.spill = fed.spill;
      out += fed.out;
      if (fed.rest === null) return out;
      this.buffer = fed.rest;
    } else if (!this.#appendChunk(incoming)) return out;

    let skipFast = false;
    if (this.inPemBlock) {
      if (!this.#pemStep()) return out;
      skipFast = true;
    }
    if (!skipFast && this.#fastTailReturn(incoming)) return out;

    for (;;) {
      if (this.inPemBlock) {
        if (!this.#pemStep()) return out;
        continue;
      }
      if (!this.buffer) break;
      const newline = this.buffer.indexOf('\n');
      const lineEnd = newline === -1 ? this.buffer.length : newline;
      const firstSegment = newline === -1 ? this.buffer : this.buffer.slice(0, lineEnd);

      if (this.pemPending || /BEGIN\b/i.test(firstSegment)) {
        const pem = this.#pemCandidateStep();
        if (pem?.pending) break;
        if (pem) {
          out += pem.out;
          continue;
        }
      }

      if (newline !== -1) {
        const step = this.#lineStep();
        out += step.out;
        if (step.stop) break;
        continue;
      }

      const step = this.#tailStep();
      out += step.out;
      if (step.stop) break;
    }

    if (!this.inPemBlock) this.pemLookTail = this.buffer.slice(-6);
    return out;
  }

  #checkpointLimit() {
    return STREAM_CHECKPOINT + this.#holdback();
  }

  #holdback() {
    return Math.min(FORCE_FLUSH, Math.max(SAFE_TAIL, longestKnownSecret()));
  }

  #failClosedSpill() {
    const context = pendingCredentialContext(this.buffer);
    let out;
    if (context?.kind === 'connection' && Number.isInteger(context.authorityStart)) {
      out = redact(this.buffer.slice(0, context.authorityStart)) + '[已隐藏:连接串口令]';
      this.spill = { kind: 'connection' };
    } else if (!context) {
      const secretContext = pendingSecretContext(this.buffer);
      if (secretContext) {
        out = redact(this.buffer.slice(0, secretContext.start)) + `[已隐藏:${secretContext.placeholder}]`;
        this.spill = { kind: 'token', stop: secretContext.stop, dots: 0 };
      } else {
        out = redact(this.buffer);
        this.spill = null;
      }
    } else {
      out = redact(this.buffer);
      if (context.kind === 'quote') {
        this.spill = {
          kind: 'quote',
          quote: context.delimiter.quote,
          backslashes: context.delimiter.backslashes,
          backslashesBefore: 0,
        };
      } else if (context.kind === 'xml') {
        this.spill = { kind: 'xml', closeToken: context.closeToken, tail: '' };
      } else if (context.kind === 'url-query') {
        this.spill = { kind: 'url-query' };
      } else if (context.kind === 'connection') {
        this.spill = { kind: 'connection' };
      } else {
        this.spill = { kind: 'unquoted', pending: '' };
      }
    }
    this.buffer = '';
    this.holdCredential = false;
    this.pemPending = false;
    this.pemLookTail = '';
    return out;
  }

  flush() {
    const rest = this.inPemBlock || this.suppressLine || this.spill ? '' : redact(this.buffer);
    this.buffer = '';
    this.suppressLine = false;
    this.pemPending = false;
    this.pemLookTail = '';
    this.holdCredential = false;
    this.nextHoldCheck = 0;
    this.spill = null;
    this.#resetPem();
    return rest;
  }
}
