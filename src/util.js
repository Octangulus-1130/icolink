import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function newId(prefix = '') {
  return prefix + randomBytes(9).toString('base64url');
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
  const left = createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const right = createHash('sha256').update(String(b ?? ''), 'utf8').digest();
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

/** 先写临时文件再重命名，避免进程中断留下半个 JSON。 */
export function atomicWriteJson(file, value, mode = 0o600) {
  ensureDir(path.dirname(file));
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
  { name: 'GitHub 令牌', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS 访问键', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack 令牌', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Bearer 令牌', re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/ },
  { name: 'Google 密钥', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

/** 把明显的凭据形态替换为占位符；宁可误伤也不让密钥进日志。 */
export function redact(text) {
  let out = String(text ?? '');
  for (const rule of SECRET_RULES) {
    out = out.replace(new RegExp(rule.re.source, 'g'), `[已隐藏:${rule.name}]`);
  }
  return out;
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
      if (/-----END [A-Z ]{0,40}PRIVATE KEY-----/.test(line)) this.inPemBlock = false;
      return '[已隐藏:私钥]\n';
    }
    if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/.test(line)) {
      this.inPemBlock = true;
      return '[已隐藏:私钥]\n';
    }
    return redact(line);
  }

  push(chunk) {
    this.buffer += String(chunk ?? '');
    let out = '';
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      out += this.redactLine(this.buffer.slice(0, index + 1));
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
    }

    // 私钥块内部不能按字符放行：块还没结束就放出去，等于漏了整段私钥。
    // 这种块只可能来自有人把 key 打进了输出，等到 END 那一行再一次性给。
    if (this.inPemBlock) return out;
    if (this.buffer.length <= SAFE_TAIL) return out;

    let cut = this.buffer.length - SAFE_TAIL;
    // 退到最近的空白：凭据都是不含空白的连续串，切在空白处就保证没有任何
    // 一条凭据横跨切口。`{prompt}` 之类正常文本也因此不会被中间劈开。
    const space = Math.max(
      this.buffer.lastIndexOf(' ', cut),
      this.buffer.lastIndexOf('\t', cut),
    );
    // 整行没有空白的长数据（一行压缩过的 JSON）不该被这条规则拖住：
    // 只有最近空白还在强制放行窗口内才采纳它。
    if (space > this.buffer.length - FORCE_FLUSH) cut = space + 1;

    out += redact(this.buffer.slice(0, cut));
    this.buffer = this.buffer.slice(cut);
    return out;
  }

  flush() {
    const rest = this.redactLine(this.buffer);
    this.buffer = '';
    this.inPemBlock = false;
    return rest;
  }
}

/** 供 UI 与日志共用：只保留开头若干字符，避免把整段输出写进访问日志。 */
export function shortPreview(text, length = 80) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length > length ? `${oneLine.slice(0, length)}…` : oneLine;
}
