/**
 * 应用源码的内容指纹（运行时时用的那一份）。
 *
 * `scripts/app-fingerprint.mjs` 是构建时用的同一套算法，但 `scripts/` 不会被打进
 * `resources/app`，所以运行时（更新安装、事务恢复、doctor）不能 import 它。
 * 这里保留一份能在打包环境里跑的实现，`test/transaction.test.js` 用同一条用例
 * 对比两者在仓库根上算出的值，防止两份算法悄悄漂移。
 *
 * 为什么用内容哈希而不是 mtime：`cpSync` 会把源文件的时间戳一起带过去，
 * `touch` 一下也会让它变，两个方向都能给出错误结论。
 *
 * 指纹只由「会被装进 resources/app 的东西」决定。排除项只保留指纹文件自己——
 * 它每次安装都写，混进来会让下一次比较必然不等。
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** 装进 `resources/app` 的顶层条目。更新器与安装器共用这一份定义。 */
export const APP_FILES = ['package.json', 'src', 'public', 'desktop', 'bin'];

/** 指纹落点，位于安装目录的 `resources/app` 根上。 */
export const FINGERPRINT_FILE = '.fingerprint';

/** 不参与指纹的路径（相对 app 根）：写入动作本身不能被当成一次内容变更。 */
const SKIP = new Set([FINGERPRINT_FILE]);

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 列出 app 根下全部参与指纹的文件，返回 `/` 分隔的相对路径，已排序。
 *
 * 排序是硬要求：`readdirSync` 的顺序由文件系统决定，同一份内容在不同机器上
 * 可能给出不同顺序，最终哈希就对不上了。用码点排序，避免 `localeCompare`
 * 受系统语言影响。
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
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) found.push(childRel);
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

/** 总指纹：把「路径 + 内容哈希」按序串起来再哈希一次，重命名与增删都会改变它。 */
export function appFingerprint(root) {
  const lines = listAppFiles(root).map((rel) => {
    try {
      return `${rel}\u0000${sha256(readFileSync(path.join(root, ...rel.split('/'))))}`;
    } catch {
      return `${rel}\u0000unreadable`;
    }
  });
  return sha256(lines.join('\n'));
}
