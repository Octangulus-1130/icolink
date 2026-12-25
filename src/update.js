/**
 * 应用更新：检查 GitHub Releases，必要时把安装目录替换成新版本。
 *
 * 两条路径：
 * - 源码运行（仓库里有 .git）：`git pull --ff-only`，必要时补一次依赖安装；
 * - 打包安装（resources/app）：下载对应 tag 的源码包，校验后覆盖应用文件。
 *
 * 为什么不用 electron-updater：它要求发布产物带 `latest.yml` 和增量包，
 * 而本项目的 release 是源码 tag。对这样一个纯 JS、零运行时依赖的应用，
 * 下载源码包并替换 `resources/app` 已经足够，也少一个需要信任的更新器。
 *
 * 安全约束：
 * - 只允许 GitHub 的域名，下载有体积上限；
 * - 解压同样有单条与累计上限，且拒绝 `..` / 绝对路径；
 * - 覆盖前先整份备份，失败回滚；
 * - 版本必须真的比当前新，避免被一个旧 tag 覆盖。
 */

import { createHash, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { APP_FILES, FINGERPRINT_FILE, appFingerprint } from './app-fingerprint.js';
import { APP_REPO } from './appinfo.js';
import { withSearchPath } from './path-env.js';
import { installDirectory } from './transaction.js';
import { UPDATE_PUBLIC_KEY } from './update-key.js';

const RELEASES_URL = `https://api.github.com/repos/${APP_REPO}/releases?per_page=30`;
const USER_AGENT = 'icolink-updater';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2048;
/** ZIP 与清单的整包哈希（不是应用指纹，别和 app-fingerprint 混用）。 */
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/* ── 版本比较 ─────────────────────────────────────────── */

function parseVersion(value) {
  const text = String(value || '')
    .trim()
    .replace(/^v/i, '');
  const matched = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!matched) return null;
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    pre: matched[4] ? matched[4].split('.') : [],
  };
}

/** 返回 -1 / 0 / 1；任何一边无法解析时按「不新」处理。 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const length = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 从 release 列表里挑最新的一条。
 *
 * 预发布版不是所有人都该收到：稳定版用户被推一个 `1.0.1-beta.1` 过去，
 * 等于让 beta 版的 bug 顺着自动更新扩散。规则是「只有当前版本自己就是
 * 预发布时，才允许拿预发布版比较」——beta 用户可以继续 beta，
 * 正式版用户只等正式版。
 */
function latestRelease(list, currentVersion) {
  const currentIsPrerelease = /-/.test(String(currentVersion || ''));
  const candidates = (Array.isArray(list) ? list : [])
    .filter((item) => item && item.draft !== true && typeof item.tag_name === 'string')
    .filter((item) => currentIsPrerelease || item.prerelease !== true)
    .map((item) => ({ item, parsed: parseVersion(item.tag_name) }))
    .filter((entry) => entry.parsed);
  candidates.sort((a, b) => compareVersions(b.item.tag_name, a.item.tag_name));
  return candidates[0]?.item || null;
}

/* ── 检查 ─────────────────────────────────────────────── */

/**
 * @returns {{current:string, hasUpdate:boolean, latest:null|object}}
 * latest 里的字段是给界面直接用的，不含任何需要二次解析的原始响应。
 */
export async function checkForUpdate(currentVersion, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(RELEASES_URL, {
    headers: {
      'user-agent': USER_AGENT,
      accept: 'application/vnd.github+json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    // 403/429 基本都是未登录状态下的限流：GitHub 按 IP 给每小时 60 次，
    // 一个办公室出口、或者一天里点了几十次，就会撞上。
    // 「GitHub 返回 403」这种话对用户没有任何用——把配额、恢复时间说出来，
    // 他才知道该等一会儿，而不是以为按钮坏了。
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers?.get?.('x-ratelimit-remaining');
      const reset = Number(response.headers?.get?.('x-ratelimit-reset') || 0);
      const waitMinutes = reset > 0 ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60_000)) : 0;
      throw new Error(
        remaining === '0'
          ? `GitHub 接口限流了（未登录每小时 60 次）${waitMinutes ? `，约 ${waitMinutes} 分钟后恢复` : '，过一会儿再试'}`
          : 'GitHub 拒绝了这次请求（403），可能被限流或网络受限，过一会儿再试',
      );
    }
    throw new Error(`GitHub 返回 ${response.status}`);
  }
  const list = await response.json().catch(() => null);
  const release = latestRelease(list, currentVersion);
  if (!release) {
    return { current: currentVersion, hasUpdate: false, latest: null };
  }
  const version = String(release.tag_name).replace(/^v/i, '');
  const hasUpdate = compareVersions(version, currentVersion) > 0;
  return {
    current: currentVersion,
    hasUpdate,
    latest: {
      version,
      tag: release.tag_name,
      name: typeof release.name === 'string' ? release.name.slice(0, 200) : release.tag_name,
      url: typeof release.html_url === 'string' ? release.html_url : '',
      notes: typeof release.body === 'string' ? release.body.slice(0, 8000) : '',
      publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
      prerelease: release.prerelease === true,
      zipball: typeof release.zipball_url === 'string' ? release.zipball_url : '',
      // 更新器只认有独立签名的 release；这里把资产名和 HTTPS 地址带出去，
      // 真正验签/校验发生在 applyPackagedUpdate，而不是「检查更新」阶段。
      assets: Array.isArray(release.assets)
        ? release.assets
            .filter(
              (asset) =>
                asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string',
            )
            .map((asset) => ({ name: asset.name.slice(0, 200), url: asset.browser_download_url }))
        : [],
    },
  };
}

/* ── 下载与解压 ───────────────────────────────────────── */

function assertAllowedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('更新地址不合法');
  }
  if (url.protocol !== 'https:') throw new Error('更新地址必须是 HTTPS');
  if (!ALLOWED_HOSTS.has(url.hostname)) throw new Error(`拒绝从 ${url.hostname} 下载更新`);
  return url;
}

async function download(url) {
  assertAllowedUrl(url);
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`下载更新失败：HTTP ${response.status}`);
  // 跟随重定向后要复核最终落点，避免 30x 把我们带到别的主机。
  assertAllowedUrl(response.url || url);
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error('更新包超过体积上限');

  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('下载更新失败：响应不可读');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_DOWNLOAD_BYTES) {
      try {
        await reader.cancel();
      } catch {
        /* 已经断了 */
      }
      throw new Error('更新包超过体积上限');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/** 解析 `sha256  filename` 清单；返回 Map<文件名, 小写哈希>。 */
export function parseSums(text) {
  const out = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const matched = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (matched) out.set(matched[2], matched[1].toLowerCase());
  }
  return out;
}

/**
 * 验证发布清单的 Ed25519 分离签名。
 *
 * 公钥内嵌在应用里；私钥只在发布者机器上。不能用「和 ZIP 放在同一个
 * Release 的 SHA256」替代——那和 ZIP 同源，仓库被攻破时一起被换掉。
 */
export function verifyUpdateSignature(data, signature, publicKey = UPDATE_PUBLIC_KEY) {
  try {
    return verify(
      null,
      Buffer.from(data),
      publicKey,
      Buffer.from(String(signature || '').replace(/\s+/g, ''), 'base64'),
    );
  } catch {
    return false;
  }
}

/** GitHub 的源码包是标准 ZIP；这里只需要「按名字取出全部文件」。 */
function readZipEntries(buffer) {
  const out = new Map();
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 0xffff - 22);
  for (let at = buffer.length - 22; at >= floor; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIG) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error('更新包不是合法的 ZIP');

  const declared = buffer.readUInt16LE(eocd + 10);
  // 这里不能像读文档那样「截断到上限就算了」：少装一半文件仍然能通过后面的
  // 完整性检查（package.json 与 src/server.js 都在），然后被合进安装目录，
  // 得到一个缺模块、启动即崩的版本。更新比读文档严格得多——超预算就整份拒绝。
  if (declared > MAX_ZIP_ENTRIES) {
    throw new Error(`更新包含 ${declared} 个文件，超过 ${MAX_ZIP_ENTRIES} 上限`);
  }
  const count = declared;
  let cursor = buffer.readUInt32LE(eocd + 16);
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIG) break;
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localAt = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) continue;
    if (method !== 0 && method !== 8) continue;
    if (!name || name.includes('\\') || name.startsWith('/')) continue;
    if (name.split('/').some((part) => part === '..')) continue;
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (localAt + 30 > buffer.length || buffer.readUInt32LE(localAt) !== LOCAL_SIG) continue;

    const localNameLen = buffer.readUInt16LE(localAt + 26);
    const localExtraLen = buffer.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localNameLen + localExtraLen;
    const end = start + compressedSize;
    if (end > buffer.length || end < start) continue;
    const raw = buffer.subarray(start, end);
    const room = Math.min(MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES - total);
    if (room <= 0) break;
    try {
      const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: room });
      total += data.length;
      out.set(name, data);
    } catch {
      /* 坏条目跳过；缺关键文件会在后面被整体拒绝 */
    }
  }
  return out;
}

/* ── 安装 ─────────────────────────────────────────────── */

function run(command, args, cwd, timeoutMs = 180_000, env = process.env) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        // npm 在 Windows 上只有 .cmd；静态参数不需要经过 shell 拼接，但 .cmd 必须由
        // cmd.exe 启动，这是 Node 在 Windows 上的硬限制。
        shell: process.platform === 'win32' && command.endsWith('.cmd'),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let tail = '';
    const keep = (chunk) => {
      tail = `${tail}${chunk.toString('utf8')}`.slice(-4000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      reject(new Error(`${command} 超时`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`${command} 失败（退出码 ${code}）：${tail.trim().slice(-600)}`));
    });
  });
}

/**
 * 找出 ZIP 条目的公共顶层目录；只有**所有**文件都在同一个顶层目录下才返回它。
 *
 * GitHub 的源码 zipball 是 `icolink-<ref>/...`，可以直接剥；发布脚本打的是
 * 扁平包（`package.json`、`src/...` 直接在根），不能剥。以前无条件把第一个
 * 路径段当前缀，扁平包排序后第一个是 `bin/...`，于是 prefix 变成 `bin`：
 * `bin/` 被削成 `commands/...` 后被 APP_FILES 过滤掉，更新"成功"但 CLI
 * 仍是旧版本——完整性检查只要求 package.json 和 src/server.js，发现不了。
 */
export function zipRootPrefix(names) {
  const files = (Array.isArray(names) ? names : []).filter(
    (name) => typeof name === 'string' && name && !name.endsWith('/'),
  );
  if (!files.length) return '';
  // 根目录直接有文件（扁平包）→ 没有公共前缀可剥。
  if (!files.every((name) => name.includes('/'))) return '';
  const roots = new Set(files.map((name) => name.split('/')[0]));
  if (roots.size !== 1) return '';
  const [root] = roots;
  if (!root || root === '.' || root === '..') return '';
  return `${root}/`;
}

/**
 * 身份校验：包内版本必须与 Release **完全一致**。
 *
 * 不能复用 `compareVersions(...) !== 0`：那个函数在任一版本解析失败时返回 0
 * （「不新」），更新检查据此决定「不升级」是对的；但这里问的是「是不是同一个
 * 版本」——把「解析不了」映射成「相等」，等于让一个版本号根本不是 SemVer 的
 * 包通过身份校验。两处语义不同，必须先确认两边都合法。
 */
export function assertSameVersion(actual, expected) {
  if (!parseVersion(actual) || !parseVersion(expected)) {
    throw new Error(`更新包版本号不是合法的 SemVer：${actual}（目标 ${expected}）`);
  }
  if (compareVersions(actual, expected) !== 0) {
    throw new Error(`更新包版本 ${actual} 与目标 ${expected} 不一致`);
  }
}

function stageFromZip(zip, expectedVersion) {
  const names = [...zip.keys()];
  if (!names.length) throw new Error('更新包里没有任何文件');
  const prefix = zipRootPrefix(names);
  const stage = path.join(tmpdir(), `icolink-update-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  // POSIX 上含代码的暂存目录只给当前用户（0600/0700 约定与数据目录一致）。
  mkdirSync(stage, { recursive: true, mode: 0o700 });

  // 暂存目录从建出来的那一刻就要有人负责收尸：中途任何一步抛错
  // （越界路径、内容不完整、版本偏低）都不能把半个包留在 temp 里。
  try {
    let count = 0;
    for (const [name, data] of zip) {
      const rel = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
      if (!rel || rel.endsWith('/')) continue;
      if (!APP_FILES.some((item) => rel === item || rel.startsWith(`${item}/`))) continue;
      const full = path.join(stage, ...rel.split('/'));
      if (!full.startsWith(`${stage}${path.sep}`)) throw new Error('更新包包含越界路径');
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
      count += 1;
    }
    if (
      !count ||
      !existsSync(path.join(stage, 'package.json')) ||
      !existsSync(path.join(stage, 'src', 'server.js')) ||
      // CLI 入口也是应用的一部分。少了它宁可整包拒绝，也不能覆盖一半后
      // 让桌面端与 CLI 跑在不同版本上。
      !existsSync(path.join(stage, 'bin', 'icolink.js'))
    ) {
      throw new Error('更新包内容不完整');
    }
    const version = JSON.parse(readFileSync(path.join(stage, 'package.json'), 'utf8')).version;
    // 必须**完全一致**：签名只证明「这是发布者签的」，不证明「Release 标签
    // 写的版本就是包内版本」。只拒绝低版本时，标签 beta.8 + 包内 beta.9
    // 也能装上，更新界面与最终版本从此对不上。
    assertSameVersion(version, expectedVersion);
    return { stage, version };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 从 ZIP 字节解到暂存目录。安装流程与回归测试共用同一条路径，
 * 避免「测试解包器」和「真实解包器」各写一份、只测到假实现。
 */
export function stageUpdateZip(buffer, expectedVersion) {
  return stageFromZip(readZipEntries(buffer), expectedVersion);
}

/**
 * 用暂存目录里的代码重建一份完整应用目录，再整体换名。
 *
 * 不能逐目录 `cpSync(..., {force:true})` 到现有安装目录：cpSync 只增不减，
 * 新版本删掉的文件会永远留着，最后得到一个既不是新版也不是旧版的目录，
 * 而 `.fingerprint` 还按这个混合目录重新算，诊断也看不出来。
 *
 * 新目录与旧目录放在同一盘、同一父目录下，换名是原子的；换名本身走
 * `installDirectory` 的事务日志——崩在两次 rename 之间时，下次安装或
 * `icolink doctor` 能按日志把旧目录放回去，而不是留下一个空的 app 目录。
 *
 * @param {string} stage 已解包并校验过的更新暂存目录
 * @param {string} appDir 实际运行的 resources/app
 * @param {(message: string) => void} [log]
 * @returns {{fingerprint: string}}
 */
export function installStagedApp(stage, appDir, log = null) {
  const parent = path.dirname(appDir);
  const base = path.basename(appDir);
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const next = path.join(parent, `${base}.new-${stamp}`);

  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  for (const item of APP_FILES) {
    const source = path.join(stage, item);
    if (!existsSync(source)) throw new Error(`更新包缺少 ${item}，已拒绝安装`);
    cpSync(source, path.join(next, item), { recursive: true });
  }
  const fingerprint = appFingerprint(next);
  writeFileSync(path.join(next, FINGERPRINT_FILE), `${fingerprint}\n`, { encoding: 'utf8', mode: 0o600 });

  // build-info 不是应用代码，但它是排查时唯一能回答「装的是哪一版」的文件。
  // 保留运行时信息，只把随代码变化的三项更新掉。
  try {
    const infoPath = path.join(appDir, 'build-info.json');
    const info = JSON.parse(readFileSync(infoPath, 'utf8'));
    info.version = JSON.parse(readFileSync(path.join(next, 'package.json'), 'utf8')).version;
    info.fingerprint = fingerprint;
    info.builtAt = new Date().toISOString();
    writeFileSync(path.join(next, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* 旧目录没有 build-info（源码安装）时不必造一份 */
  }

  // 校验描述符随日志落盘：换名后（以及崩溃后下一次恢复）都按这个指纹复核，
  // 不再依赖本次调用里的闭包。旧更新事务也永远用它自己的指纹验证。
  installDirectory({
    target: appDir,
    stage: next,
    kind: 'update',
    expect: { kind: 'update', fingerprint },
    log,
  });
  return { fingerprint };
}

async function applyPackagedUpdate({ appDir, release, log }) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const sumsAsset = assets.find((asset) => asset.name === 'SHA256SUMS.txt');
  const sigAsset = assets.find((asset) => asset.name === 'SHA256SUMS.txt.sig');
  const updateName = `icolink-${release.version}-update.zip`;
  const zipAsset = assets.find((asset) => asset.name === updateName);
  if (!sumsAsset || !sigAsset || !zipAsset) {
    throw new Error('更新包缺少发布者签名或 update ZIP，已拒绝安装');
  }

  log?.(`验证 ${release.tag} 的发布者签名`);
  const sumsText = (await download(sumsAsset.url)).toString('utf8');
  const signature = (await download(sigAsset.url)).toString('utf8');
  if (!verifyUpdateSignature(sumsText, signature)) {
    throw new Error('更新包签名验证失败，已拒绝安装');
  }
  const expected = parseSums(sumsText).get(updateName);
  if (!expected) throw new Error('发布清单里没有这个更新包，已拒绝安装');

  log?.(`下载 ${updateName}`);
  const zipBuffer = await download(zipAsset.url);
  if (sha256(zipBuffer) !== expected) {
    throw new Error('更新包哈希与已签名清单不一致，已拒绝安装');
  }
  const { stage, version } = stageUpdateZip(zipBuffer, release.version);
  try {
    log?.(`安装 ${version}`);
    // 重建完整目录再换名：不向正在使用的目录逐文件覆盖，删掉的文件不会
    // 残留，失败时回滚也不需要跨盘复制。
    installStagedApp(stage, appDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { version, mode: 'packaged' };
}

async function applySourceUpdate({ appRoot, platform = process.platform }) {
  if (!existsSync(path.join(appRoot, '.git'))) {
    throw new Error('当前是源码运行但找不到 git 仓库，无法自动更新');
  }
  // Finder / Dock 启动的 GUI 进程 PATH 往往只有 /usr/bin:/bin:/usr/sbin:/sbin：
  // Homebrew 的 npm、nvm 的 node/bin、/usr/local/bin 都不在里面。直接 spawn
  // `npm install` 会 ENOENT，更新只成功了一半。用与探测/运行相同的补全路径。
  const env = updateCommandEnv({ platform });
  const before = readFileSync(path.join(appRoot, 'package.json'), 'utf8');
  await run('git', ['-C', appRoot, 'pull', '--ff-only'], appRoot, 120_000, env);
  const after = readFileSync(path.join(appRoot, 'package.json'), 'utf8');
  const version = JSON.parse(after).version;
  if (before !== after) {
    // 依赖只在 package.json 变了时才装；这是个零运行时依赖的项目，通常不会走到这里。
    const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
    await run(npm, ['install', '--no-audit', '--no-fund'], appRoot, 300_000, env).catch((error) => {
      throw new Error(`代码已更新，但依赖安装失败：${error.message}`);
    });
  }
  return { version, mode: 'source' };
}

/**
 * 更新命令的环境副本：保留调用方原环境（git / npm 配置、代理、密钥），只把
 * PATH 补全成常见安装目录 + 登录 shell PATH。抽成纯函数便于在非 macOS 上测。
 */
export function updateCommandEnv({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  return withSearchPath(env, { platform, env, home });
}

/**
 * 应用目录是否位于某个 `.app` 包内部（macOS 打包形态：iColink.app/Contents/Resources/app）。
 * 用路径分段而不是只看当前平台，便于跨平台单测。
 */
export function isMacAppBundlePath(appDir) {
  if (typeof appDir !== 'string' || !appDir.trim()) return false;
  const parts = appDir.split(/[\\/]+/).filter(Boolean);
  const at = parts.findIndex((part) => /\.app$/i.test(part));
  return at >= 0 && at < parts.length - 1;
}

/**
 * 执行更新。调用方必须先让用户确认；这里不再做二次询问。
 */
export async function applyUpdate({ packaged, appRoot, appDir, release, log, platform = process.platform }) {
  if (!release || !release.version) throw new Error('缺少目标版本');
  if (packaged) {
    if (!appDir || !existsSync(path.join(appDir, 'package.json'))) {
      throw new Error('找不到安装目录，无法自动更新');
    }
    // macOS 打包版：在运行中的 .app 里替换 Contents/Resources/app 会改掉
    // CodeResources 封条；ad-hoc 签名下或许还能启动，但今后 Developer ID +
    // 公证（hardened runtime）会直接拒绝启动，属于「更新完应用打不开」的坑。
    // 这里 fail-closed，明确让用户下载签名的 mac zip/dmg 手动替换 iColink.app。
    if (platform === 'darwin' && isMacAppBundlePath(appDir)) {
      const error = new Error(
        'macOS 打包版不能在应用内替换 iColink.app 里的文件（会破坏代码签名封条，也不兼容后续 Developer ID 签名与公证）。' +
          '请从 GitHub Release 下载对应的 mac zip/dmg，核对 SHA256SUMS.txt 后重新安装 iColink.app。',
      );
      error.code = 'update_mac_manual';
      throw error;
    }
    return applyPackagedUpdate({ appDir, release, log });
  }
  return applySourceUpdate({ appRoot, platform });
}
