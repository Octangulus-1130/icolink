/**
 * 应用自身的元信息。
 *
 * 版本号只有一份来源：package.json。打包后的 `resources/app/package.json`
 * 与源码里的那份内容相同，所以安装版与开发版读到的是同一个值。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 应用根目录（源码模式是仓库根，打包后是 resources/app）。 */
export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const APP_VERSION = readVersion();

/** 仓库地址与展示名集中在这里，更新模块与界面文案共用。 */
export const APP_REPO = 'Octangulus-1130/icolink';
export const APP_NAME = 'icolink';
