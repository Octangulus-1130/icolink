import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scheduleAclPin } from './acl.js';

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
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode });
  renameSync(tmp, file);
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

const SECRET_RULES = [
  { name: '私钥', re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/ },
  { name: 'OpenAI 密钥', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  // Anthropic 的 key 也是 `sk-` 开头，但中间多一段 `ant-`，单独列出来是为了
  // 让日志里的占位符能说清是哪一类，而不是统一糊成「OpenAI 密钥」。
  { name: 'Anthropic 密钥', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub 令牌', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS 访问键', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack 令牌', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  // Stripe：`sk_live_…` / `rk_test_…` 是纯标识符字符，形状上跟普通工具名
  // 没区别（`sk_live_4f9a…` 能通过「只留标识符」的过滤）。这类只能靠
  // 前缀 + 长度识别。
  { name: 'Stripe 密钥', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/ },
  { name: 'Bearer 令牌', re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/ },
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
    let out = String(text ?? '');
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

/**
 * 尾部保留长度。
 *
 * 为什么要留：脱敏靠正则，正则需要看到完整的一条凭据才能认出来。若把
 * `sk-lQiipJ8Y…` 从中间切开，前半截谁都匹配不上，等于把密钥漏出去半条。
 * 96 字符足够盖住所有规则的完整长度（最长的是 Bearer + base64）。
 */
const SAFE_TAIL = 96;
/** 单行宽度上限：超过就强制放行，避免一行 200 KB 的 JSON 把内存吃满。 */
const FORCE_FLUSH = 8000;
/**
 * PEM 丢弃态下保留的尾部长度。
 *
 * 进入私钥块之后正文一律不留在内存里，只留这一小段用来认出可能被切开的
 * `-----END … PRIVATE KEY-----`（最长约 45 字符，128 足够跨块拼接）。
 * 以前是「整段留在 buffer 里等 END」：一段没有换行的数据就能让缓冲区无限
 * 增长，而且这部分内存不计入 runner 的 2 MB 输出上限——那个上限统计的是
 * 脱敏之后的文本。
 */
const PEM_TAIL = 128;
const PEM_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/;

/**
 * 流式脱敏。
 *
 * 早期版本只在遇到 `\n` 时放行，注释里写着「CLI 的输出本来就按行到达」——
 * 这个假设只对 claude-json 那种逐行 JSON 成立。走 plain 流的 CLI（dsh 就是）
 * 是逐字吐的，一个换行可能要等十几秒，于是正文在半分钟里一卡一卡地往外蹦，
 * 而快的 Harness 早就打完了。同一个界面里「有的快有的慢」多半就是这个差别。
 *
 * 现在改成：有换行按行放行（PEM 块要靠行首行尾判断），没有换行也照样放行，
 * 只把尾巴 SAFE_TAIL 个字符留在缓冲里等下一块。
 */
export class StreamRedactor {
  constructor() {
    this.buffer = '';
    this.inPemBlock = false;
  }

  redactLine(line) {
    if (this.inPemBlock) {
      if (PEM_END.test(line)) this.inPemBlock = false;
      return '[已隐藏:私钥]\n';
    }
    if (!PEM_BEGIN.test(line)) return redact(line);
    // 单行里 BEGIN 和 END 都齐了（有些工具会这么打印）就不该把状态卡在 PEM：
    // 否则后面所有正常输出都会被当成私钥吞掉。
    if (!PEM_END.test(line)) this.inPemBlock = true;
    return '[已隐藏:私钥]\n';
  }

  push(chunk) {
    this.buffer += String(chunk ?? '');
    let out = '';

    for (;;) {
      // PEM 态：不攒正文，只找 END。找不到就只留一小段尾巴，等下一块拼。
      if (this.inPemBlock) {
        const match = this.buffer.match(PEM_END);
        if (!match) {
          this.buffer = this.buffer.slice(-PEM_TAIL);
          return out;
        }
        // END 之后可能还有正常文本（下一段输出、下一个块），从那里接着处理。
        this.buffer = this.buffer.slice(match.index + match[0].length);
        this.inPemBlock = false;
        continue;
      }

      // BEGIN 可能出现在还没有换行的位置（整段私钥打在一行里），也可能在
      // 某个完整行里。必须先按「最早的 BEGIN」切一刀：如果等按行/按尾巴
      // 放行，BEGIN 之后那截正文会被当成普通文本发出去，而 redact() 只替换
      // 标记本身，认不出剩下的是私钥。
      const begin = this.buffer.match(PEM_BEGIN);
      const newline = this.buffer.indexOf('\n');

      if (begin && (newline === -1 || begin.index < newline)) {
        out += redact(this.buffer.slice(0, begin.index));
        out += '[已隐藏:私钥]\n';
        const rest = this.buffer.slice(begin.index + begin[0].length);
        const end = rest.match(PEM_END);
        if (!end) {
          // 从这里开始都是私钥正文：整段丢掉，只留识别 END 的窗口。
          this.buffer = rest.slice(-PEM_TAIL);
          this.inPemBlock = true;
          return out;
        }
        // 同一块里就闭合了（单行私钥）：跳过正文，继续处理 END 之后的内容。
        this.buffer = rest.slice(end.index + end[0].length);
        continue;
      }

      if (newline === -1) break;
      out += this.redactLine(this.buffer.slice(0, newline + 1));
      this.buffer = this.buffer.slice(newline + 1);
    }

    // 「留多少尾巴」不只是为了正则：已登记的密钥具体值也可能是自定义形状，
    // 被切在两块中间时同样认不出来。尾巴长度必须盖住最长的那一个。
    const holdback = this.#holdback();
    if (this.buffer.length <= holdback) return out;

    let cut = this.buffer.length - holdback;
    // 退到最近的空白：凭据都是不含空白的连续串，切在空白处就保证没有任何
    // 一条凭据横跨切口。`{prompt}` 之类正常文本也因此不会被中间劈开。
    const space = Math.max(this.buffer.lastIndexOf(' ', cut), this.buffer.lastIndexOf('\t', cut));
    // 整行没有空白的长数据（一行压缩过的 JSON）不该被这条规则拖住：
    // 只有最近空白还在强制放行窗口内才采纳它。
    if (space > this.buffer.length - FORCE_FLUSH) cut = space + 1;

    out += redact(this.buffer.slice(0, cut));
    this.buffer = this.buffer.slice(cut);
    return out;
  }

  /**
   * 尾巴要留多长。
   *
   * 下限是 SAFE_TAIL：正则必须看到完整的一条凭据才能认出来（最长规则约 90 字符）。
   * 上限是 FORCE_FLUSH，而登记值最长 `MAX_SECRET_LENGTH`（4096），所以「留够
   * 尾巴」永远不会把输出卡在原地——最坏是延迟 4 KB 字符，不是无限等待。
   */
  #holdback() {
    return Math.min(FORCE_FLUSH, Math.max(SAFE_TAIL, longestKnownSecret() - 1));
  }

  flush() {
    // PEM 态说明 END 一直没来：缓冲区里只有一段尾巴，绝不能当正文交出去。
    const rest = this.inPemBlock ? '' : redact(this.buffer);
    this.buffer = '';
    this.inPemBlock = false;
    return rest;
  }
}
