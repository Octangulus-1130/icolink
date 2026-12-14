/**
 * Authenticode 签名（Windows）。
 *
 * 只做「把一个 PE 文件签上」这一件事；证书怎么来、是否受信任由发布流程决定。
 * 支持两种来源：
 * - `--thumbprint`：证书在当前用户证书存储里（本机测试/CI 导入 PFX 后常用）；
 * - `--pfx` + 密码：显式 PFX 文件。
 *
 * 时间戳服务器不可达时不自动降级——签了但没有时间戳，证书过期后签名会失效。
 * 调用方显式传 `--timestamp` 才加时间戳。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function findSigntool() {
  if (process.env.SIGNTOOL && existsSync(process.env.SIGNTOOL)) return process.env.SIGNTOOL;
  const kits = ['C:\\Program Files (x86)\\Windows Kits\\10\\bin', 'C:\\Program Files\\Windows Kits\\10\\bin'];
  for (const root of kits) {
    if (!existsSync(root)) continue;
    const versions = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const version of versions) {
      for (const arch of ['x64', 'x86']) {
        const tool = path.join(root, version, arch, 'signtool.exe');
        if (existsSync(tool)) return tool;
      }
    }
  }
  return '';
}

/**
 * @param {string} file
 * @param {{thumbprint?: string, pfx?: string, password?: string, timestamp?: string}} options
 */
export function signFile(file, { thumbprint = '', pfx = '', password = '', timestamp = '' } = {}) {
  const tool = findSigntool();
  if (!tool) {
    throw new Error('找不到 signtool.exe。装 Windows SDK，或用环境变量 SIGNTOOL 指定。');
  }
  if (!thumbprint && !pfx) throw new Error('签名需要 --thumbprint 或 --pfx');

  const args = ['sign', '/fd', 'SHA256'];
  if (timestamp) args.push('/td', 'SHA256', '/tr', timestamp);
  if (thumbprint) args.push('/sha1', thumbprint);
  else args.push('/f', pfx, ...(password ? ['/p', password] : []));
  args.push(file);

  const result = spawnSync(tool, args, { encoding: 'utf8' });
  if (result.status !== 0) {
    const detail = `${result.stdout || ''}${result.stderr || ''}`.trim();
    throw new Error(`签名失败：${detail || `signtool 退出码 ${result.status}`}`);
  }
  return file;
}

function main() {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : '';
  };
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith('--')) {
      if (['thumbprint', 'pfx', 'timestamp'].includes(args[index].slice(2))) index += 1;
      continue;
    }
    positional.push(args[index]);
  }
  const file = positional[0];
  if (!file) {
    console.error('用法：node scripts/sign-windows.mjs <文件> --thumbprint <指纹> [--timestamp URL]');
    process.exitCode = 1;
    return;
  }
  try {
    signFile(file, {
      thumbprint: value('thumbprint') || process.env.ICOLINK_SIGN_THUMBPRINT || '',
      pfx: value('pfx'),
      password: process.env.ICOLINK_SIGN_PASSWORD || '',
      timestamp: value('timestamp'),
    });
    console.log(`已签名：${file}`);
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
