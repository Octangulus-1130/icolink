/**
 * dsh（DeepSeek Harness）profile 补丁的只读解析与受限文件读取。
 *
 * 为什么单独一份：运行时写 `--patch` overlay、界面判断当前 provider 用哪个
 * `apiKeyEnv` 检查凭据，必须用同一套规则选 provider；两边各写一份解析器，
 * 很快就会出现「icolink 以为是 westlake、dsh 实际跑 deepseek-official」。
 *
 * 只解析 profile 补丁里 `providers:` 与 `agent-default-model` 这两块需要的
 * 标量，不引 YAML 解析器，也不读取/返回任何密钥值。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

/** 读取 profile / 凭据库这类小文本文件的硬上限。 */
export const MAX_TEXT_FILE_BYTES = 512 * 1024;

/**
 * 受限读取普通文本文件：
 * - 先用 lstat 拒绝符号链接 / 非普通文件与超大文件；
 * - 再用 open + fstat 复核（尽量带 O_NOFOLLOW），消除 stat-then-read 的 TOCTOU；
 * - 只读上限内的字节，FIFO / 设备文件 / 异常宽文件不会把同步读拖死。
 * 失败返回 null，空文件返回 ''。
 */
export function readBoundedRegularFile(file, maxBytes = MAX_TEXT_FILE_BYTES) {
  if (typeof file !== 'string' || !file) return null;
  let fd = -1;
  try {
    const before = lstatSync(file);
    if (before.isSymbolicLink() || !before.isFile() || before.size > maxBytes) return null;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, Math.max(1, info.size + 1)));
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    if (offset > maxBytes) return null;
    return buffer.toString('utf8', 0, offset);
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
  }
}

/** 读某个 loader 条目里的 provider 标量；没有就返回空串。 */
export function providerOfEntry(text, id) {
  const wanted = String(id || '').trim();
  let inside = false;
  for (const raw of String(text || '').split(String.fromCharCode(10))) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('- ')) {
      const item = line.slice(2).trim();
      const match = /^id:\s*(.+)$/.exec(item);
      const entry = match ? match[1].trim().replace(/^["']|["']$/g, '') : '';
      inside = Boolean(wanted) && entry === wanted;
      continue;
    }
    if (!inside) continue;
    if (line.startsWith('provider:')) {
      return line.slice('provider:'.length).trim().replace(/["']/g, '');
    }
  }
  return '';
}

/**
 * 从 provider 段的一行（形如 `      "westlake":`）取出归一化后的键名。
 * 返回空串表示不是有效的 provider 键行。
 */
export function providerKeyOf(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.endsWith(':')) return '';
  const raw = trimmed.slice(0, -1).trim();
  if (!raw) return '';
  const name = raw.replace(/^["']|["']$/g, '');
  if (!name || name.includes(' ')) return '';
  return name;
}

/**
 * 列出 profile 里 llm-pi-ai 声明了哪些 provider、每个带哪些模型与 apiKeyEnv。
 *
 * 只取「providers 下面第一层键 + 每个块里的 api / apiKeyEnv / - id」，
 * 缩进规则足够稳定；保持纯文本解析，不引入新依赖。
 */
export function listProviders(text) {
  const out = [];
  let base = -1;
  let current = null;
  for (const raw of String(text || '').split(String.fromCharCode(10))) {
    const line = raw.replace(/\s+$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (base < 0) {
      if (trimmed === 'providers:') base = indent;
      continue;
    }
    // providers 段结束：回到同级或更外层。
    if (indent <= base) break;
    if (indent === base + 2 && trimmed.endsWith(':')) {
      const name = providerKeyOf(trimmed);
      if (name) {
        current = { name, api: '', apiKeyEnv: '', models: [] };
        out.push(current);
        continue;
      }
    }
    if (current && trimmed.startsWith('api:')) {
      current.api = trimmed.slice('api:'.length).trim().replace(/["']/g, '');
    }
    if (current && trimmed.startsWith('apiKeyEnv:')) {
      current.apiKeyEnv = trimmed.slice('apiKeyEnv:'.length).trim().replace(/["']/g, '');
    }
    if (current && trimmed.startsWith('- id:')) {
      current.models.push(trimmed.slice('- id:'.length).trim().replace(/["']/g, ''));
    }
  }
  return out;
}

/**
 * 选出 headless profile 会用的 provider，并标明是否有把握。
 *
 * 选择顺序与原 runner 完全一致：
 *   1. profile 自己点名了 agent-default-model 的 provider；
 *   2. 只声明了一个 provider；
 *   3. 多个时，当前模型唯一命中的那一个；
 *   4. 否则回落出厂值。
 * `confident` 只用于凭据检查：回落到出厂值或读不到 profile 时不拿它去
 * 断言「凭据冲突」，避免把用户自己的配置误报成橙点。
 */
export function dshProviderSelection(text, { id = '', fallback = '', model = '' } = {}) {
  const source = String(text || '');
  const named = id ? providerOfEntry(source, id) : '';
  if (named) return { name: named, confident: true, source: 'explicit' };
  const providers = listProviders(source);
  if (!providers.length) return { name: fallback || '', confident: false, source: 'fallback' };
  if (providers.length === 1) return { name: providers[0].name, confident: true, source: 'single' };
  if (model) {
    const hits = providers.filter((item) => item.models.includes(model));
    if (hits.length === 1) return { name: hits[0].name, confident: true, source: 'model' };
  }
  return { name: fallback || '', confident: false, source: 'fallback' };
}

/** 与旧接口一致的 provider 名称（永远给出一个名字，可能只是回落值）。 */
export function dshProviderName(text, options = {}) {
  return dshProviderSelection(text, options).name;
}
