/**
 * macOS `.app` 包组装（纯 Node，可跨平台单测）。
 *
 * 之前仓库只有 Windows 的打包链路（package-app / portable / installer）：macOS
 * 上直接拿 node_modules 里的 Electron.app 改个名，既没有改 Info.plist，也没有
 * 换图标 / 重命名 Helper，结果在「应用程序 / 启动台 / Spotlight」里查不到规范的
 * 应用（名字仍是 Electron、没有图标、类别不对），在 Apple Silicon 上还会因为
 * 签名失效与 Helper 名称不匹配直接闪退。
 *
 * 这里做的是一份规范 bundle：
 * - 目录 `${appName}.app`（iColink.app），可执行文件 Contents/MacOS/iColink；
 * - Info.plist 写入 CFBundleName / CFBundleDisplayName / CFBundleIdentifier /
 *   CFBundleExecutable / CFBundleIconFile / LSApplicationCategoryType / 版本；
 *   注意 Electron 45 用 `${CFBundleName} Helper.app` 找渲染/GPU 等 Helper，
 *   所以 Helper 必须同步改名为 `iColink Helper*.app`、可执行文件与 plist 一起改；
 * - 图标换成 public/icolink.icns（Contents/Resources/icolink.icns）；
 * - 应用代码按 APP_FILES 拷进 Contents/Resources/app（与 Windows 成品同布局），
 *   写 .fingerprint 与 build-info.json；移除 Electron 自带的 default_app.asar；
 * - 不依赖任何新 npm 依赖：plist 用 XML 文本改写，ICNS 用容器格式拼接/解析。
 *
 * 只能在 macOS 上执行的步骤（codesign / ditto / hdiutil / 启动冒烟）留在
 * scripts/package-mac.mjs 与 scripts/verify-mac-bundle.mjs 里。
 */
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_FILES, FINGERPRINT_FILE, computeAppFingerprint, readFingerprint } from './app-fingerprint.mjs';

export const MAC_APP_NAME = 'iColink';
export const MAC_EXECUTABLE = 'iColink';
export const MAC_BUNDLE_ID = 'com.icolink.app';
export const MAC_ICON_FILE = 'icolink.icns';
export const MAC_CATEGORY = 'public.app-category.developer-tools';
export const MAC_BUILD_INFO_FILE = 'build-info.json';
export const MAC_MIN_SYSTEM = '12.0';

/** 产物命名：与应用内版本号保持一致，归档名用小写 icolink 与 Windows 资产同一风格。 */
export function macArtifactNames(version, arch = process.arch) {
  const safe = String(version || '0.0.0')
    .trim()
    .replace(/[^0-9A-Za-z._-]/g, '-');
  const safeArch = String(arch || 'arm64').replace(/[^0-9A-Za-z_-]/g, '');
  return {
    app: `${MAC_APP_NAME}.app`,
    zip: `icolink-${safe}-mac-${safeArch}.zip`,
    dmg: `icolink-${safe}-mac-${safeArch}.dmg`,
  };
}

/**
 * 版本号统一成三段数字：`2.0.0-beta.17` → `2.0.0`，`2.1` → `2.1.0`。
 * CFBundleShortVersionString / CFBundleVersion / LSMinimumSystemVersion 都用它。
 */
export function macBundleVersion(version) {
  const numeric = String(version || '')
    .trim()
    .match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!numeric) return '0.0.0';
  return [numeric[1], numeric[2] ?? '0', numeric[3] ?? '0'].join('.');
}

function compareNumericVersions(a, b) {
  const pa = String(a || '')
    .split(/[^\d]+/)
    .filter(Boolean)
    .map(Number);
  const pb = String(b || '')
    .split(/[^\d]+/)
    .filter(Boolean)
    .map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

/** LSMinimumSystemVersion：缺失或低于文档所述 macOS 12 时抬到 12.0，更高则保留原值。 */
export function macMinimumSystemValue(existing) {
  const value = typeof existing === 'string' ? existing.trim() : '';
  if (/^\d+(?:\.\d+){1,2}$/.test(value) && compareNumericVersions(value, MAC_MIN_SYSTEM) >= 0) {
    return value;
  }
  return MAC_MIN_SYSTEM;
}

/** Info.plist 必须字段；完整版本号（可带 prerelease）保留在 CFBundleGetInfoString。 */
export function macInfoPlistValues({
  version = '0.0.0',
  appName = MAC_APP_NAME,
  executable = MAC_EXECUTABLE,
  bundleId = MAC_BUNDLE_ID,
  iconFile = MAC_ICON_FILE,
} = {}) {
  const short = String(version || '0.0.0')
    .trim()
    .slice(0, 64);
  const displayVersion = /^[0-9A-Za-z._-]+$/.test(short) && short ? short : '0.0.0';
  const numericVersion = macBundleVersion(version);
  return {
    CFBundleName: appName,
    CFBundleDisplayName: appName,
    CFBundleIdentifier: bundleId,
    CFBundleExecutable: executable,
    CFBundleIconFile: iconFile,
    CFBundlePackageType: 'APPL',
    CFBundleSignature: '????',
    // Apple 要求这两项是点分数字（最多三段）；prerelease 原值只放进展示字段。
    CFBundleShortVersionString: numericVersion,
    CFBundleVersion: numericVersion,
    CFBundleGetInfoString: `${appName} ${displayVersion}`,
    LSApplicationCategoryType: MAC_CATEGORY,
    NSHighResolutionCapable: true,
    NSPrincipalClass: 'NSApplication',
  };
}

const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => XML_ESCAPES[ch]);
}

function unescapeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function plistValueXml(value) {
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (typeof value === 'number' && Number.isFinite(value)) return `<integer>${Math.trunc(value)}</integer>`;
  return `<string>${escapeXml(value)}</string>`;
}

/**
 * 找 `<tag>…</tag>` 值元素的结束位置（支持自闭合与同名嵌套）。
 * 只处理 Info.plist 里会出现的普通元素；输入上限 512 KB（plist 实际只有几 KB）。
 */
function valueElementEnd(xml, start, limit = 512 * 1024) {
  if (start < 0 || start >= xml.length || xml[start] !== '<') return -1;
  const slice = xml.slice(start, Math.min(xml.length, start + limit));
  const self = /^<[A-Za-z][\w.-]*(?:\s[^>]*)?\/>/.exec(slice);
  if (self) return start + self[0].length;
  const open = /^<([A-Za-z][\w.-]*)(?:\s[^>]*)?>/.exec(slice);
  if (!open) return -1;
  const tag = open[1];
  const tagRe = new RegExp(`<\\/?${escapeRegExp(tag)}\\b[^>]*>`, 'g');
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(xml))) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0 && match.index + match[0].length - start <= limit) return match.index + match[0].length;
      if (depth < 0) return -1;
    } else if (match[0].endsWith('/>')) {
      if (depth === 0 && match.index + match[0].length - start <= limit) return match.index + match[0].length;
    } else {
      depth += 1;
    }
    if (match.index - start > limit) return -1;
  }
  return -1;
}

function findKeyMatch(xml, key) {
  const re = new RegExp(`<key>\\s*${escapeRegExp(key)}\\s*</key>`);
  return re.exec(xml);
}

/** 改写 XML Info.plist：已有键就地替换值，没有的键在最后一个 </dict> 前插入。 */
export function patchInfoPlist(xml, values) {
  let out = String(xml || '');
  if (!out.includes('<plist') || !out.includes('</plist>')) {
    throw new Error('Info.plist 不是可改写的 XML plist');
  }
  for (const [key, value] of Object.entries(values || {})) {
    if (value === undefined || value === null) continue;
    const serialized = plistValueXml(value);
    const match = findKeyMatch(out, key);
    if (match) {
      let at = match.index + match[0].length;
      while (at < out.length && /\s/.test(out[at])) at += 1;
      const end = valueElementEnd(out, at);
      if (end === -1) throw new Error(`Info.plist 里的 ${key} 值无法解析`);
      out = out.slice(0, at) + serialized + out.slice(end);
      continue;
    }
    const closeAt = out.lastIndexOf('</dict>');
    if (closeAt === -1) throw new Error('Info.plist 缺少 </dict>');
    const lineStart = out.lastIndexOf('\n', closeAt) + 1;
    const indent = /^[ \t]*/.exec(out.slice(lineStart))?.[0] || '';
    const snippet = `${indent}<key>${escapeXml(key)}</key>\n${indent}${serialized}\n`;
    out = out.slice(0, lineStart) + snippet + out.slice(lineStart);
  }
  return out;
}

/** 读回 Info.plist 里的简单标量值（验证与测试用）。 */
export function readPlistValue(xml, key) {
  const text = String(xml || '');
  const match = findKeyMatch(text, key);
  if (!match) return null;
  let at = match.index + match[0].length;
  while (at < text.length && /\s/.test(text[at])) at += 1;
  if (text.startsWith('<true/>', at)) return true;
  if (text.startsWith('<false/>', at)) return false;
  const scalar = /^<(string|integer|real)>([\s\S]*?)<\/\1>/.exec(text.slice(at));
  if (!scalar) return null;
  return scalar[1] === 'string' ? unescapeXml(scalar[2]) : Number(scalar[2]);
}

/** 删除指定键（键 + 紧随其后的值元素）。 */
export function removePlistKey(xml, key) {
  let out = String(xml || '');
  const match = findKeyMatch(out, key);
  if (!match) return out;
  let at = match.index + match[0].length;
  while (at < out.length && /\s/.test(out[at])) at += 1;
  const end = valueElementEnd(out, at);
  if (end === -1) return out;
  let start = match.index;
  // 顺带吃掉键所在行的缩进与行尾换行，保持 plist 干净。
  while (start > 0 && (out[start - 1] === ' ' || out[start - 1] === '\t')) start -= 1;
  if (out[end] === '\r' && out[end + 1] === '\n') return out.slice(0, start) + out.slice(end + 2);
  if (out[end] === '\n') return out.slice(0, start) + out.slice(end + 1);
  return out.slice(0, start) + out.slice(end);
}

/** PNG 尺寸（只读 IHDR，签名不对返回 null）。 */
export function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const MAX_ICNS_ENTRY = 8 * 1024 * 1024;
const MAX_ICNS_TOTAL = 24 * 1024 * 1024;

/** 把若干 `{type, data}`（type 为 4 个字母的 ICNS 块类型，如 ic07）拼成 .icns 容器。 */
export function buildIcns(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) throw new Error('ICNS 至少需要一个图标块');
  const sorted = [...list].sort((a, b) => String(a.type).localeCompare(String(b.type)));
  const chunks = [];
  let total = 8;
  for (const entry of sorted) {
    const type = String(entry?.type || '');
    const data = entry?.data;
    if (!/^[A-Za-z0-9]{4}$/.test(type)) throw new Error(`非法 ICNS 块类型：${type}`);
    if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_ICNS_ENTRY) {
      throw new Error(`ICNS 块 ${type} 的数据非法（空或超过上限）`);
    }
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(8 + data.length, 4);
    total += 8 + data.length;
    chunks.push(header, data);
  }
  if (total > MAX_ICNS_TOTAL) throw new Error('ICNS 总大小超过上限');
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(total, 4);
  return Buffer.concat([head, ...chunks], total);
}

/** 解析 .icns 并做边界校验（验证脚本与测试共用）。 */
export function readIcnsEntries(buffer) {
  const text = String(buffer?.path || 'icolink.icns');
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || buffer.toString('ascii', 0, 4) !== 'icns') {
    throw new Error(`${text} 不是有效的 ICNS 文件`);
  }
  const total = buffer.readUInt32BE(4);
  if (total !== buffer.length) throw new Error(`${text} 的长度字段与实际大小不一致`);
  const entries = [];
  let at = 8;
  while (at + 8 <= buffer.length) {
    const type = buffer.toString('ascii', at, at + 4);
    const length = buffer.readUInt32BE(at + 4);
    if (!/^[A-Za-z0-9]{4}$/.test(type) || length < 8 || at + length > buffer.length) {
      throw new Error(`${text} 在第 ${at} 字节处有损坏的图标块`);
    }
    entries.push({ type, data: buffer.subarray(at + 8, at + length), length });
    at += length;
  }
  if (at !== buffer.length) throw new Error(`${text} 末尾有多余字节`);
  return entries;
}

function helperBundleId(oldId, baseName, bundleId) {
  const role = baseName.replace(/^.*Helper/, '').replace(/[^A-Za-z0-9]/g, '');
  const kind = /Login Helper/i.test(baseName) ? 'loginhelper' : 'helper';
  const slug = role ? `.${role}` : '';
  // 旧标识保留非 Electron 的自定义前缀之外一律归到新 Bundle ID 名下，避免
  // 多个应用共用 com.github.Electron.helper，也避免和主应用同一个 ID。
  if (oldId && !/electron/i.test(oldId) && oldId !== bundleId && oldId.startsWith(`${bundleId}.`)) {
    return oldId;
  }
  return `${bundleId}.${kind}${slug}`;
}

/**
 * 重命名 Contents/Frameworks 与 LoginItems 里的 Electron Helper*.app：
 * 目录名、Contents/MacOS 可执行文件名与 Info.plist 三处必须同步（Electron 45
 * 按 `${CFBundleName} Helper.app` 找 Helper）。
 */
export function renameMacHelpers(
  contents,
  { appName = MAC_APP_NAME, bundleId = MAC_BUNDLE_ID, version } = {},
) {
  const renames = [];
  const dirs = [path.join(contents, 'Frameworks'), path.join(contents, 'Library', 'LoginItems')];
  for (const parent of dirs) {
    let entries;
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith('.app')) continue;
      if (!/^Electron (?:Login )?Helper/.test(entry.name)) continue;
      const oldDir = path.join(parent, entry.name);
      const oldBase = entry.name.slice(0, -4);
      const newBase = oldBase.replace(/^Electron/, appName);
      const newDir = path.join(parent, `${newBase}.app`);
      if (oldDir !== newDir) renameSync(oldDir, newDir);
      const macosDir = path.join(newDir, 'Contents', 'MacOS');
      let executableName = newBase;
      try {
        for (const bin of readdirSync(macosDir, { withFileTypes: true })) {
          if (!bin.isFile() && !bin.isSymbolicLink()) continue;
          if (!bin.name.startsWith('Electron')) continue;
          const nextName = bin.name.replace(/^Electron/, appName);
          renameSync(path.join(macosDir, bin.name), path.join(macosDir, nextName));
          if (bin.name === oldBase) executableName = nextName;
        }
      } catch {
        /* 个别 Helper 目录布局不同：保留原可执行文件名，只改 plist 里能确认的字段 */
      }
      const plistPath = path.join(newDir, 'Contents', 'Info.plist');
      if (existsSync(plistPath)) {
        const xml = readFileSync(plistPath, 'utf8');
        const oldId = readPlistValue(xml, 'CFBundleIdentifier') || '';
        const values = {
          CFBundleName: newBase,
          CFBundleDisplayName: newBase,
          CFBundleExecutable: executableName,
          CFBundleIdentifier: helperBundleId(oldId, oldBase, bundleId),
        };
        if (version) values.CFBundleVersion = version;
        writeFileSync(plistPath, patchInfoPlist(removePlistKey(xml, 'ElectronTeamID'), values), 'utf8');
      }
      renames.push({ from: oldBase, to: newBase });
    }
  }
  return renames;
}

/**
 * 输出目录安全校验：outRoot 与其子目录都要过同一道校验（package-mac 会先校验
 * --out 根，再校验 <out>/mac）。禁止磁盘根、家目录本身与系统/应用程序目录树，
 * 拒绝符号链接输出根（含指向 /Applications 的 dist 软链），并对真实路径再查一遍。
 */
const MAC_FORBIDDEN_EXACT = [
  '/Users',
  '/home',
  '/Library',
  '/Applications',
  '/System',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/private',
  '/private/var',
  '/var',
  '/opt',
  '/dev',
  '/Volumes',
];
const MAC_FORBIDDEN_TREES = [
  '/Applications',
  '/System',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/Library',
  '/opt',
  '/dev',
  '/Network',
  '/cores',
];

export function assertSafeMacOut(outDir) {
  if (typeof outDir !== 'string' || !outDir.trim()) throw new Error('输出目录不能为空');
  const target = path.resolve(outDir);
  if (path.parse(target).root === target) throw new Error(`拒绝使用磁盘根作为输出目录：${target}`);
  const home = path.resolve(os.homedir());
  if (target === home) throw new Error(`拒绝使用家目录作为输出目录：${target}`);
  const exact = MAC_FORBIDDEN_EXACT.map((dir) => path.resolve(dir));
  const trees = MAC_FORBIDDEN_TREES.map((dir) => path.resolve(dir));
  const check = (value) => {
    for (const dir of exact) {
      if (value === dir) {
        throw new Error(`拒绝写入系统或应用程序目录：${value}（安装请用 scripts/install-mac.sh）`);
      }
    }
    for (const dir of trees) {
      if (value === dir || value.startsWith(`${dir}${path.sep}`)) {
        throw new Error(`拒绝写入系统或应用程序目录：${value}（安装请用 scripts/install-mac.sh）`);
      }
    }
  };
  check(target);
  // 逐级向上检查每一个已存在的祖先段：目标不存在时也要解析最近已存在祖先的
  // 真实路径，并拒绝路径链上任何符号链接（例如 --out <symlink>/a/b）。
  let cursor = target;
  const missing = [];
  let existingAncestor = '';
  while (true) {
    let info = null;
    try {
      info = lstatSync(cursor);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw new Error(`无法校验输出目录：${cursor}（${error?.message || error}）`);
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new Error(`无法校验输出目录：${target}`);
      missing.unshift(path.basename(cursor));
      cursor = parent;
      continue;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`拒绝使用符号链接作为输出目录：${cursor}`);
    }
    if (!existingAncestor) existingAncestor = cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  let real = '';
  try {
    real = realpathSync(existingAncestor);
  } catch (error) {
    throw new Error(`无法解析输出目录：${target}（${error?.message || error}）`);
  }
  if (missing.length) real = path.join(real, ...missing);
  if (existsSync(target)) {
    // 已存在目标再解析一次真实路径，防止中间段被替换后检查与写入不是同一处。
    try {
      real = realpathSync(target);
    } catch {
      /* 上面已拿到最近存在祖先的真实路径拼出的结果 */
    }
  }
  check(real);
  return target;
}

function electronVersionOf(root) {
  try {
    return (
      JSON.parse(readFileSync(path.join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version ||
      null
    );
  } catch {
    return null;
  }
}

/** 与 Windows 成品同形状的 build-info.json（平台写 darwin-<arch>）。 */
export function macBuildInfo({ root, version, fingerprint, arch = process.arch }) {
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch {
    /* 读不到就只留运行时信息 */
  }
  return {
    name: pkg.name || 'icolink',
    version: version || pkg.version || '0.0.0',
    electron: electronVersionOf(root),
    node: process.version,
    platform: `darwin-${String(arch)}`,
    dependencies: pkg.dependencies || {},
    devDependencies: pkg.devDependencies || {},
    fingerprint,
    builtAt: new Date().toISOString(),
  };
}

/** 把源码里的 APP_FILES 拷进 Contents/Resources/app，并写入指纹与构建信息。 */
function installMacAppResources(contents, { root, version, arch }) {
  const appDir = path.join(contents, 'Resources', 'app');
  rmSync(appDir, { recursive: true, force: true });
  mkdirSync(appDir, { recursive: true });
  for (const item of APP_FILES) {
    const source = path.join(root, item);
    if (!existsSync(source)) continue;
    cpSync(source, path.join(appDir, item), { recursive: true });
  }
  const fingerprint = computeAppFingerprint(appDir);
  writeFileSync(path.join(appDir, FINGERPRINT_FILE), `${fingerprint}\n`);
  writeFileSync(
    path.join(appDir, MAC_BUILD_INFO_FILE),
    `${JSON.stringify(macBuildInfo({ root, version, fingerprint, arch }), null, 2)}\n`,
  );
  return { appDir, fingerprint };
}

/** 用 lstat 语义判断路径是否存在：悬空符号链接也算存在，不能当成旧产物不存在。 */
function lstatExists(target) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用 staging 目录原子替换旧产物：先把旧 .app 改名为同级备份，新包就位成功后再
 * 删除备份；新包改名失败时尝试把备份改回原名，恢复失败则在错误里保留备份路径。
 * 存在性按 lstat 判断（悬空软链也备份替换），备份名带随机段不可预测。
 */
export function replaceMacBundle(
  staging,
  finalApp,
  { rename = renameSync, rm = rmSync, exists = lstatExists, log = () => {} } = {},
) {
  const backup = `${finalApp}.backup-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const hadExisting = exists(finalApp);
  if (hadExisting) {
    rm(backup, { recursive: true, force: true });
    rename(finalApp, backup);
  }
  try {
    rename(staging, finalApp);
  } catch (error) {
    if (hadExisting) {
      try {
        rename(backup, finalApp);
      } catch (restoreError) {
        throw new Error(
          `替换应用包失败：${error?.message || error}；恢复旧版本也失败：${restoreError?.message || restoreError}（旧版本保留在 ${backup}）`,
        );
      }
    }
    throw error;
  }
  if (hadExisting) {
    try {
      rm(backup, { recursive: true, force: true });
    } catch (error) {
      log(`旧版本备份清理失败：${backup}（${error?.message || error}）`);
    }
  }
  return { backup: hadExisting ? backup : '' };
}

/**
 * 组装 iColink.app 到 `<outDir>/iColink.app`（替换旧的同名产物）。
 * electronApp 传入 `node_modules/electron/dist/Electron.app`；测试可传假目录。
 */
export function assembleMacBundle({
  root,
  electronApp,
  outDir,
  version,
  arch = process.arch,
  icon = path.join(root, 'public', MAC_ICON_FILE),
  log = () => {},
} = {}) {
  if (!root) throw new Error('缺少源码根目录');
  const targetOut = assertSafeMacOut(outDir);
  const sourceApp = electronApp || path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
  const sourceExec = path.join(sourceApp, 'Contents', 'MacOS', 'Electron');
  const sourcePlist = path.join(sourceApp, 'Contents', 'Info.plist');
  if (!existsSync(sourceExec) || !existsSync(sourcePlist)) {
    throw new Error(
      `找不到 Electron.app：${sourceApp}\n` +
        'macOS 上先执行 npm ci（会装 darwin 版 Electron）；Windows 上无法构建 .app，只能跑单测。',
    );
  }
  if (!existsSync(icon)) throw new Error(`找不到应用图标：${icon}`);
  const iconData = readFileSync(icon);
  const iconEntries = readIcnsEntries(iconData);
  const sized = iconEntries
    .map((entry) => ({ type: entry.type, size: pngSize(entry.data) }))
    .filter((entry) => entry.size && entry.size.width === entry.size.height);
  if (!sized.some((entry) => entry.size.width >= 512)) {
    throw new Error(`图标 ${icon} 缺少 512px 以上的清晰尺寸（需要 ic09/ic10 等块）`);
  }

  const pkgVersion = (() => {
    if (version) return String(version);
    try {
      return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0';
    } catch {
      return '0.0.0';
    }
  })();

  mkdirSync(targetOut, { recursive: true });
  const finalApp = path.join(targetOut, `${MAC_APP_NAME}.app`);
  const staging = path.join(targetOut, `.${MAC_APP_NAME}.app.staging-${process.pid}-${Date.now()}`);
  rmSync(staging, { recursive: true, force: true });

  try {
    cpSync(sourceApp, staging, { recursive: true, verbatimSymlinks: true });
    const contents = path.join(staging, 'Contents');
    const exe = path.join(contents, 'MacOS', 'Electron');
    if (existsSync(exe)) renameSync(exe, path.join(contents, 'MacOS', MAC_EXECUTABLE));

    const resources = path.join(contents, 'Resources');
    mkdirSync(resources, { recursive: true });
    const defaultApp = path.join(resources, 'default_app.asar');
    if (existsSync(defaultApp)) rmSync(defaultApp, { force: true });
    for (const oldIcon of ['electron.icns', 'Electron.icns']) {
      const stale = path.join(resources, oldIcon);
      if (existsSync(stale)) rmSync(stale, { force: true });
    }
    const iconPath = path.join(resources, MAC_ICON_FILE);
    writeFileSync(iconPath, iconData);

    const plistPath = path.join(contents, 'Info.plist');
    let xml = readFileSync(plistPath, 'utf8');
    const values = macInfoPlistValues({ version: pkgVersion });
    // 无论 Electron 原值是多少，最终都保证不低于文档声明的 macOS 12（更高则保留）。
    values.LSMinimumSystemVersion = macMinimumSystemValue(readPlistValue(xml, 'LSMinimumSystemVersion'));
    // Electron 自带的团队标识属于 Electron 发行签名，换签名后不应再留着。
    xml = removePlistKey(xml, 'ElectronTeamID');
    writeFileSync(plistPath, patchInfoPlist(xml, values), 'utf8');

    const renames = renameMacHelpers(contents, {
      appName: MAC_APP_NAME,
      bundleId: MAC_BUNDLE_ID,
      version: values.CFBundleVersion,
    });
    const { appDir, fingerprint } = installMacAppResources(contents, {
      root,
      version: pkgVersion,
      arch,
    });

    replaceMacBundle(staging, finalApp, { log });
    log(`bundle: ${finalApp}`);
    for (const item of renames) log(`  helper: ${item.from}.app → ${item.to}.app`);
    return { appPath: finalApp, appDir, fingerprint, renames, version: pkgVersion };
  } catch (error) {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

const PLIST_EXPECT = {
  CFBundleName: MAC_APP_NAME,
  CFBundleDisplayName: MAC_APP_NAME,
  CFBundleIdentifier: MAC_BUNDLE_ID,
  CFBundleExecutable: MAC_EXECUTABLE,
  CFBundleIconFile: MAC_ICON_FILE,
  LSApplicationCategoryType: MAC_CATEGORY,
};

function verifyPlistFields(contents, errors, info) {
  let xml = '';
  try {
    xml = readFileSync(path.join(contents, 'Info.plist'), 'utf8');
  } catch {
    errors.push('缺少 Contents/Info.plist');
    return;
  }
  for (const [key, want] of Object.entries(PLIST_EXPECT)) {
    const got = readPlistValue(xml, key);
    if (got !== want) errors.push(`Info.plist ${key} 应为 ${want}，实际 ${got}`);
  }
  const shortVersion = readPlistValue(xml, 'CFBundleShortVersionString');
  const buildVersion = readPlistValue(xml, 'CFBundleVersion');
  if (!shortVersion) errors.push('Info.plist 缺少 CFBundleShortVersionString');
  if (!buildVersion || !/^\d+(?:\.\d+){0,2}$/.test(String(buildVersion))) {
    errors.push(`Info.plist CFBundleVersion 应为点分数字，实际 ${buildVersion}`);
  }
  info.version = shortVersion;
  info.bundleVersion = buildVersion;
  info.minimumSystem = readPlistValue(xml, 'LSMinimumSystemVersion');
}

function verifyMainExecutable(contents, errors) {
  const exePath = path.join(contents, 'MacOS', MAC_EXECUTABLE);
  if (!existsSync(exePath)) {
    errors.push(`缺少主可执行文件 Contents/MacOS/${MAC_EXECUTABLE}`);
    return;
  }
  if (process.platform === 'win32') return;
  try {
    if (!(statSync(exePath).mode & 0o111)) errors.push('主可执行文件没有执行权限');
  } catch {
    errors.push('主可执行文件无法 stat');
  }
}

function verifyIcon(contents, errors, info) {
  const iconPath = path.join(contents, 'Resources', MAC_ICON_FILE);
  try {
    const entries = readIcnsEntries(readFileSync(iconPath));
    const widths = entries.map((entry) => pngSize(entry.data)?.width || 0);
    info.iconSizes = [...new Set(widths.filter(Boolean))].sort((a, b) => a - b);
    if (!widths.some((width) => width >= 512)) errors.push('应用图标缺少 512px 以上尺寸');
  } catch (error) {
    errors.push(`应用图标无效：${error.message}`);
  }
}

function helperExecutableOk(frameworks, helper, errors) {
  const helperContents = path.join(frameworks, helper, 'Contents');
  const helperXmlPath = path.join(helperContents, 'Info.plist');
  if (!existsSync(helperXmlPath)) return;
  try {
    const hxml = readFileSync(helperXmlPath, 'utf8');
    const exec = readPlistValue(hxml, 'CFBundleExecutable');
    if (exec && !existsSync(path.join(helperContents, 'MacOS', String(exec)))) {
      errors.push(`${helper} 的 CFBundleExecutable=${exec} 在 Contents/MacOS 下不存在`);
    }
  } catch {
    errors.push(`${helper} 的 Info.plist 无法读取`);
  }
}

function verifyHelpers(contents, errors, info) {
  const frameworks = path.join(contents, 'Frameworks');
  const helpers = [];
  try {
    for (const entry of readdirSync(frameworks, { withFileTypes: true })) {
      if (entry.isDirectory() && /Helper.*\.app$/.test(entry.name)) helpers.push(entry.name);
    }
  } catch {
    errors.push('缺少 Contents/Frameworks');
  }
  info.helpers = helpers.sort();
  if (!helpers.includes(`${MAC_APP_NAME} Helper.app`)) {
    errors.push(`缺少 ${MAC_APP_NAME} Helper.app（Electron 45 按 CFBundleName 找 Helper）`);
  }
  if (helpers.some((name) => name.startsWith('Electron Helper'))) {
    errors.push(
      `仍残留未改名的 Electron Helper：${helpers.filter((n) => n.startsWith('Electron')).join(', ')}`,
    );
  }
  for (const helper of helpers) helperExecutableOk(frameworks, helper, errors);
}

function verifyAppResources(contents, root, errors, info) {
  const appDir = path.join(contents, 'Resources', 'app');
  const pkgFile = path.join(appDir, 'package.json');
  if (!existsSync(pkgFile)) errors.push('缺少 Contents/Resources/app/package.json');
  else {
    try {
      info.appVersion = JSON.parse(readFileSync(pkgFile, 'utf8')).version || '';
    } catch {
      errors.push('Contents/Resources/app/package.json 不是有效 JSON');
    }
  }
  const recorded = readFingerprint(appDir);
  info.fingerprint = recorded;
  if (!recorded) {
    errors.push('Contents/Resources/app 缺少 .fingerprint');
  } else if (root) {
    const drift = computeAppFingerprint(root);
    if (drift !== recorded) {
      errors.push(`应用指纹与源码不一致：源码 ${drift.slice(0, 12)}… 产物 ${recorded.slice(0, 12)}…`);
    }
  }
  if (existsSync(path.join(contents, 'Resources', 'default_app.asar'))) {
    errors.push('仍残留 Electron 自带的 default_app.asar');
  }
}

/**
 * 产物静态核对（跨平台可跑；--launch 启动冒烟在 verify-mac-bundle.mjs 里）。
 * 返回 { ok, errors, info }，不抛错。
 */
export function verifyMacBundle(appPath, { root = '' } = {}) {
  const errors = [];
  const info = {};
  const app = path.resolve(appPath || '');
  if (!existsSync(app) || !statSync(app).isDirectory()) {
    return { ok: false, errors: [`应用目录不存在：${app}`], info };
  }
  if (path.basename(app) !== `${MAC_APP_NAME}.app`) {
    errors.push(`应用目录应命名为 ${MAC_APP_NAME}.app，实际为 ${path.basename(app)}`);
  }
  const contents = path.join(app, 'Contents');
  verifyMainExecutable(contents, errors);
  verifyPlistFields(contents, errors, info);
  verifyIcon(contents, errors, info);
  verifyHelpers(contents, errors, info);
  verifyAppResources(contents, root, errors, info);
  info.appPath = app;
  return { ok: errors.length === 0, errors, info };
}
