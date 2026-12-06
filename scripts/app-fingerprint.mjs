/**
 * 应用源码的内容指纹。
 *
 * 「改完源码忘了重新打包」是一次静默漂移：桌面快捷方式照样能打开，安装目录里
 * 跑的却还是旧代码。界面上没有的按钮不会报错、不会提示，只会让人以为功能压根
 * 没做。这一轮就是这么被发现的——「完全权限开关」在源码里躺了 4 个小时，
 * 而 `%LOCALAPPDATA%\Programs\icolink\resources\app` 停在上一版。
 *
 * 为什么不用 mtime：`cpSync` 会把源文件的时间戳一起带过去，`touch` 一下也会让
 * 它变，两个方向都能给出错误结论。只有内容哈希是可靠的那面镜子。
 *
 * 指纹只由「会被装进 resources/app 的东西」决定，所以文件清单与 package-app
 * 共用 APP_FILES。排除项只保留指纹文件自己——它每次都写，混进来会让下一次
 * 比较必然不等。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** 装进 `resources/app` 的顶层条目。打包脚本与指纹共用这一份定义。 */
export const APP_FILES = ['package.json', 'src', 'public', 'desktop', 'bin'];

/** 指纹落点，位于安装目录的 `resources/app` 根上。 */
export const FINGERPRINT_FILE = '.fingerprint';

/** 不参与指纹的路径（相对 app 根）。写入动作本身不能被当成一次内容变更。 */
const SKIP = new Set([FINGERPRINT_FILE]);

/**
 * 列出 app 根下全部参与指纹的文件，返回 `/` 分隔的相对路径，已排序。
 *
 * 排序是硬要求：`readdirSync` 的顺序由文件系统决定，同一份内容在不同机器上
 * 可能给出不同顺序，最终哈希就对不上了。用码点排序而不是 `localeCompare`，
 * 后者受系统语言影响。
 */
export function listAppFiles(root) {
  const found = [];

  const walk = (rel) => {
    const full = rel ? path.join(root, ...rel.split('/')) : root;
    let entries;
    try {
      entries = readdirSync(full, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (SKIP.has(childRel)) continue;
      // 符号链接不跟随：它可能指向 app 之外，内容随时会变，也绕开了打包范围。
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(childRel);
      } else if (entry.isFile()) {
        found.push(childRel);
      }
    }
  };

  for (const item of APP_FILES) {
    const full = path.join(root, item);
    if (!existsSync(full)) continue;
    const info = statSync(full);
    if (info.isDirectory()) walk(item);
    else if (info.isFile()) found.push(item);
  }

  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 逐文件哈希 + 总指纹。
 *
 * 逐文件表是给 doctor 用的：只说「不一致」等于让人自己去逐个比对 28 个文件，
 * 指出「就是这两个变了」才有行动价值。
 */
export function hashApp(root) {
  const files = {};
  for (const rel of listAppFiles(root)) {
    const full = path.join(root, ...rel.split('/'));
    try {
      files[rel] = sha256(readFileSync(full));
    } catch {
      // 读不到就记为缺失，比抛出去更合适：doctor 要把「有一半读不到」也报出来。
      files[rel] = null;
    }
  }

  // 把「路径 + 内容哈希」串起来再哈希一次，这样重命名、增删都会改变总指纹。
  const lines = Object.keys(files).map((rel) => `${rel}\u0000${files[rel] ?? 'unreadable'}`);
  return { digest: sha256(lines.join('\n')), files };
}

/** 只取总指纹。 */
export function computeAppFingerprint(root) {
  return hashApp(root).digest;
}

/** 读安装目录里记录下来的指纹；旧版安装没有这个文件，返回 null。 */
export function readFingerprint(appDir) {
  const file = path.join(appDir, FINGERPRINT_FILE);
  try {
    const value = readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 对比源码与已安装产物。
 *
 * 返回结构刻意做成可断言的数据，而不是直接打印：测试要能确认「改一个字节
 * 就必须报 changed」，而不是去 grep 日志。
 */
export function describeDrift(sourceRoot, appDir) {
  const source = hashApp(sourceRoot);
  const installed = readFingerprint(appDir);

  if (installed === null) {
    return {
      ok: false,
      reason: 'no-fingerprint',
      source: source.digest,
      installed: null,
      changed: [],
      missing: [],
      extra: [],
    };
  }

  const target = hashApp(appDir);
  const changed = [];
  const missing = [];
  const extra = [];

  for (const rel of Object.keys(source.files)) {
    const want = source.files[rel];
    const have = target.files[rel];
    if (have === undefined) missing.push(rel);
    else if (have !== want) changed.push(rel);
  }
  for (const rel of Object.keys(target.files)) {
    if (source.files[rel] === undefined) extra.push(rel);
  }

  // 总指纹由 files 表决定，所以正常情况下两者同步。仍然把三个明细一起纳入
  // 判断：万一出现「指纹文件被手写成了当前源码值」这种局面，也不会被判成一致。
  const ok = source.digest === installed
    && changed.length === 0 && missing.length === 0 && extra.length === 0;

  return {
    ok,
    reason: ok ? 'in-sync' : 'drift',
    source: source.digest,
    installed,
    changed,
    missing,
    extra,
  };
}
