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
  'prompt', 'output', 'stdout', 'stderr', 'argv', 'cmd', 'command',
  'env', 'envs', 'headers', 'authorization', 'cookie', 'cookies',
  'token', 'key', 'apikey', 'api_key', 'secret', 'password', 'passwd',
  'body', 'params', 'content', 'text', 'input', 'messages', 'attachment',
  // 这三个最可能承载上游原文：`error`/`message` 是异常文本，`stack` 带代码行。
  // 审计只记分类（reason 短码），要正文就该去看运行记录。
  'error', 'message', 'stack',
]);

const FORBIDDEN = new Set(FORBIDDEN_KEYS);

/** 控制字符与换行压成单空格：审计是一行一条，换行会撕开记录。 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** 单字段上限。超出的部分不是「少记一点」，而是「记了也读不完」。 */
export const MAX_FIELD_CHARS = 160;

/**
 * 文本字段的统一处理：脱敏 → 压平 → 截断。
 *
 * 先脱敏再截断：反过来的话，一个被截断的密钥前缀谁都认不出，等于漏了半条。
 */
export function redactAuditText(value, maxLen = MAX_FIELD_CHARS) {
  const text = redact(String(value ?? '')).replace(CONTROL, ' ').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * 绝对路径掩码：HOME → `~`，工作区根 → `<root:n>`。
 *
 * 审计要能长期保存，就不该把「这台机器上谁的家目录叫什么」一起存下来。
 * 比较按小写做（Windows 路径不区分大小写），但输出保留原始大小写。
 */
export function maskPath(value, { home = '', roots = [] } = {}) {
  const text = String(value ?? '');
  if (!text) return '';
  const lower = text.toLowerCase();
  // 前缀必须落在**路径分隔符边界**上：`/home/alice2` 不是 `/home/alice` 的子路径，
  // 直接把前缀剥掉会得到 `~2/x` 这种既误导又丢信息的掩码。
  const isBoundary = (rest) => rest === '' || rest.startsWith('/') || rest.startsWith('\\');
  const normalizedHome = home ? String(home).replace(/[\\/]+$/, '') : '';
  if (normalizedHome && lower.startsWith(normalizedHome.toLowerCase())) {
    const rest = text.slice(normalizedHome.length);
    if (isBoundary(rest)) return `~${rest}`;
  }
  // 长根优先：嵌套根（C:\a 与 C:\a\b）先匹配长的，否则短的会把长的切碎。
  const sorted = [...roots]
    .map((item) => String(item || '').replace(/[\\/]+$/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (let i = 0; i < sorted.length; i += 1) {
    const root = sorted[i];
    if (!lower.startsWith(root.toLowerCase())) continue;
    const rest = text.slice(root.length);
    if (isBoundary(rest)) return `<root:${i + 1}>${rest}`;
  }
  return text;
}

/**
 * 句子里的路径掩码：`reason` 这类自由文本不会「以路径开头」，可能写成
 * 「分支工作区 D:\…（复制 3 个文件）」。这里按出现位置替换，前缀同样要求
 * 落在路径分隔符边界上。
 */
export function maskTextPaths(value, { home = '', roots = [] } = {}) {
  let out = String(value ?? '');
  if (!out) return out;
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const normalizedHome = home ? String(home).replace(/[\\/]+$/, '') : '';
  if (normalizedHome) {
    out = out.replace(
      new RegExp(`${escape(normalizedHome)}(?=[\\\\/]|$)`, 'gi'),
      () => '~',
    );
  }
  const sorted = [...roots]
    .map((item) => String(item || '').replace(/[\\/]+$/, ''))
    .map((root) => ({ root, label: '' }))
    .filter((item) => item.root)
    .sort((a, b) => b.root.length - a.root.length);
  sorted.forEach((item, index) => { item.label = `<root:${index + 1}>`; });
  for (const item of sorted) {
    out = out.replace(
      new RegExp(`${escape(item.root)}(?=[\\\\/]|$)`, 'gi'),
      () => item.label,
    );
  }
  return out;
}

/**
 * 一条记录的路径掩码：scope 与 detail 里的字符串逐项过 `maskPath`。
 *
 * 写入、读取、导出三处共用这一份。放在 redact 里而不是 log 里，是因为
 * 读侧不能假设「写的时候已经掩过」——文件可能来自旧版本，也可能被人改过。
 */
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
    // reason 是自由文本：路径可能出现在句子中间，用文中替换而不是前缀匹配。
    out.reason = maskTextPaths(out.reason, { home, roots });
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
