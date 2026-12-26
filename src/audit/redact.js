/**
 * 审计流的脱敏与掩码（A-410）。
 *
 * 审计是**新的一份副本**：写进去就难撤回。所以这里的策略是白名单而不是过滤——
 * 只认明确允许的键与形状，其余一律不写。正文类字段（prompt / stdout / argv 的值）
 * 永远不进审计，只用长度、字节数、变量名这类摘要替代。
 *
 * 三条使用路径共用这一份实现：写入（log.append）、读取（query）与导出（export）。
 * 分散成三份必然漂移，而漂移的那一份就是泄露点。
 */
import { redact } from '../util.js';

/** 键名命中即整键丢弃：这些字段一旦进审计，保留策略在隐私上就形同虚设。 */
export const FORBIDDEN_KEYS = Object.freeze([
  'prompt',
  'output',
  'stdout',
  'stderr',
  'argv',
  'cmd',
  'command',
  'env',
  'envs',
  'headers',
  'authorization',
  'cookie',
  'cookies',
  'token',
  'key',
  'apikey',
  'api_key',
  'secret',
  'password',
  'passwd',
  'body',
  'params',
  'content',
  'text',
  'input',
  'messages',
  'attachment',
  // 这三个最可能承载上游原文：`error`/`message` 是异常文本，`stack` 带代码行。
  // 审计只记分类（reason 短码），要正文就该去看运行记录。
  'error',
  'message',
  'stack',
]);

const FORBIDDEN = new Set(FORBIDDEN_KEYS);

/** 控制字符与换行压成单空格：审计是一行一条，换行会撕开记录。 */
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** 单字段上限。超出的部分不是「少记一点」，而是「记了也读不完」。 */
export const MAX_FIELD_CHARS = 160;

/**
 * 文本字段的统一处理：脱敏 → 压平 → 截断。
 *
 * 先脱敏再截断：反过来的话，一个被截断的密钥前缀谁都认不出，等于漏了半条。
 */
export function redactAuditText(value, maxLen = MAX_FIELD_CHARS) {
  const text = redact(String(value ?? ''))
    .replace(CONTROL, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * 路径比较前先把三种「同一路径的不同写法」拉平：
 *
 * - `\\?\C:/x`（Windows 扩展长度前缀）——直接比对永远不相等；
 * - `\\?\UNC\srv\share` → `\\srv\share`；
 * - `/c/Users/x`（Git Bash / MSYS）→ `C:/Users/x`。
 *
 * 只在**值本身**是路径时做（maskPath）；句子中间的路径靠 prefixPattern
 * 的分隔符通配处理，不改写整句，否则会把正文里的反斜杠一起换掉。
 */
export function normalizePathText(value) {
  let text = String(value ?? '');
  text = text.replace(/^\\\\\?\\UNC\\/i, '\\\\');
  text = text.replace(/^\\\\\?\\/i, '');
  text = text.replace(/^\/([A-Za-z])\//, (_, drive) => `${drive}:/`);
  return text;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把一个具体路径编译成「分隔符任意」的正则片段。
 *
 * `C:/Users/x`、`C:/Users/x`、`/c/Users/x` 指的是同一个目录，但字符串比较
 * 只认一种写法。按路径分段拼接（`C:[\\/]+Users[\\/]+x`），盘符额外接受
 * `/c` 形式——这三种就都能命中。
 */
function prefixPattern(prefix) {
  const raw = String(prefix || '');
  // POSIX 绝对路径的前导 `/` 在 split 时会丢：`/home/alice` 必须匹配
  // 以 `/` 开头的文本，否则整条掩码都不会命中（边界用例抓到的）。
  const absolute = /^[\\/]/.test(raw);
  const parts = raw
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .filter(Boolean);
  if (!parts.length) return '';
  const head = /^[A-Za-z]:$/.test(parts[0])
    ? `(?:${escapeRegExp(parts[0])}|\\/${parts[0][0]})`
    : escapeRegExp(parts[0]);
  const body = [head, ...parts.slice(1).map(escapeRegExp)].join('[\\\\/]+');
  return absolute ? `[\\\\/]+${body}` : body;
}

/**
 * 绝对路径掩码：HOME → `~`，工作区根 → `<root:n>`。
 *
 * 审计要能长期保存，就不该把「这台机器上谁的家目录叫什么」一起存下来。
 * 比较不区分大小写，分隔符通配（见 prefixPattern），但输出保留原文。
 */
export function maskPath(value, { home = '', roots = [] } = {}) {
  const text = normalizePathText(value);
  if (!text) return '';
  // 前缀必须落在**路径分隔符边界**上：`/home/alice2` 不是 `/home/alice` 的子路径，
  // 直接把前缀剥掉会得到 `~2/x` 这种既误导又丢信息的掩码。
  const isBoundary = (rest) => rest === '' || rest.startsWith('/') || rest.startsWith('\\');
  const tryPrefix = (prefix, label) => {
    const source = prefixPattern(prefix);
    if (!source) return null;
    const match = new RegExp(`^${source}`, 'i').exec(text);
    if (!match) return null;
    const rest = text.slice(match[0].length);
    if (!isBoundary(rest)) return null;
    return `${label}${rest}`;
  };
  const hitHome = home ? tryPrefix(home, '~') : null;
  if (hitHome !== null) return hitHome;
  // 长根优先：嵌套根（C:/a 与 C:/a/b）先匹配长的，否则短的会把长的切碎。
  const sorted = [...roots]
    .filter(Boolean)
    .map((root) => String(root))
    .sort((a, b) => prefixPattern(b).length - prefixPattern(a).length);
  for (let index = 0; index < sorted.length; index += 1) {
    const hit = tryPrefix(sorted[index], `<root:${index + 1}>`);
    if (hit !== null) return hit;
  }
  return text;
}

/**
 * 句子里的路径替换（reason / note 这类自由文本）。
 *
 * 与 maskPath 共用同一套分隔符通配：只处理整值时，`reason` 里一句
 * 「分支工作区 D:/…」就会把路径永久写进审计文件。
 */
export function maskTextPaths(value, { home = '', roots = [] } = {}) {
  let out = normalizePathText(value);
  if (!out) return out;
  const replaceAll = (prefix, label) => {
    const source = prefixPattern(prefix);
    if (!source) return;
    // 前面不能紧跟字母/数字/点：避免把 `myhome/u` 里的 `home/u` 也换掉。
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_.])${source}(?=[\\\\/]|$)`, 'gi'), label);
  };
  if (home) replaceAll(home, '~');
  const sorted = [...roots]
    .filter(Boolean)
    .map((root) => String(root))
    .sort((a, b) => prefixPattern(b).length - prefixPattern(a).length);
  sorted.forEach((root, index) => replaceAll(root, `<root:${index + 1}>`));
  return out;
}

/**
 * 整条记录的统一掩码入口（写入、查询、导出共用）。
 *
 * scope/detail 的值按「整值是路径」处理；reason 是自由文本，按文中替换。
 * 两处用同一套分隔符通配（prefixPattern），否则 `C:\x` 与 `C:/x` 会得到
 * 两种不同的掩码结果——「三处共用」就变成了三处各写一遍。
 */
/** 结构化原因的参数里也可能有绝对路径：读侧同样逐层掩码（第三轮 B-07）。 */
function maskPartValue(value, context, depth = 0) {
  if (typeof value === 'string') return maskTextPaths(value, context);
  if (depth >= 4) return value;
  if (Array.isArray(value)) return value.map((item) => maskPartValue(item, context, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = maskPartValue(item, context, depth + 1);
    return out;
  }
  return value;
}

export function maskRecord(record, { home = '', roots = [] } = {}) {
  if (!record || typeof record !== 'object') return record;
  if (!home && !(roots && roots.length)) return record;
  const out = { ...record };
  if (out.scope) {
    const scope = { ...out.scope };
    for (const [key, value] of Object.entries(scope)) {
      if (typeof value === 'string') scope[key] = maskPath(value, { home, roots });
    }
    out.scope = scope;
  }
  if (out.detail) {
    const detail = {};
    for (const [key, value] of Object.entries(out.detail)) {
      detail[key] = typeof value === 'string' ? maskPath(value, { home, roots }) : value;
    }
    out.detail = detail;
  }
  // reason 也可能是绝对路径（例如运行备注里的「分支工作区 D:\…」）：
  // 之前只掩 scope/detail，路径就从 reason 里永久落进审计文件。
  if (typeof out.reason === 'string' && out.reason) {
    out.reason = maskTextPaths(out.reason, { home, roots });
  }
  if (Array.isArray(out.reasonParts)) {
    const context = { home, roots };
    out.reasonParts = out.reasonParts.map((part) => ({
      code: part?.code || '',
      params: maskPartValue(part?.params || {}, context),
    }));
  }
  return out;
}

/**
 * detail 的白名单化：只留标量，键名长度受限，值一律走文本处理。
 *
 * 对象/数组一律丢弃——审计里出现嵌套结构，读的人要自己再解析一遍，
 * 而写的人下次就会往里塞更多东西。
 */
export function sanitizeDetail(detail, { keys = null, maxKeys = 12 } = {}) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const allowed = Array.isArray(keys) ? new Set(keys) : null;
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(detail)) {
    if (count >= maxKeys) break;
    const name = String(key);
    if (!name || name.length > 24) continue;
    if (FORBIDDEN.has(name.toLowerCase())) continue;
    if (allowed && !allowed.has(name)) continue;
    if (value === null || typeof value === 'boolean') {
      out[name] = value;
      count += 1;
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        out[name] = value;
        count += 1;
      }
      continue;
    }
    if (typeof value === 'string') {
      out[name] = redactAuditText(value);
      count += 1;
    }
    // 数组与对象不写：需要结构化信息时，加一个新的白名单标量，而不是塞嵌套。
  }
  return Object.keys(out).length ? out : null;
}
