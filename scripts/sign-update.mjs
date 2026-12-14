/**
 * 给发布清单生成 Ed25519 分离签名：SHA256SUMS.txt -> SHA256SUMS.txt.sig。
 *
 * 私钥不在仓库里；默认读
 * `%USERPROFILE%\.icolink-update-signing\update-key.pem`，也可用 --key 指定。
 * 签名内容是清单原字节，base64 写入 .sig；更新器用内置公钥验证。
 */

import { sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : '';
}

function main() {
  const file = process.argv.slice(2).find((item) => !item.startsWith('--') && item.endsWith('.txt'));
  if (!file) {
    console.error('用法：node scripts/sign-update.mjs <SHA256SUMS.txt> [--key <私钥.pem>]');
    process.exitCode = 1;
    return;
  }
  const key =
    argValue('key') ||
    process.env.ICOLINK_UPDATE_KEY ||
    path.join(os.homedir(), '.icolink-update-signing', 'update-key.pem');
  if (!existsSync(key)) {
    console.error(`找不到更新签名私钥：${key}`);
    process.exitCode = 1;
    return;
  }
  const data = readFileSync(file);
  const signature = sign(null, data, readFileSync(key)).toString('base64');
  const out = `${file}.sig`;
  writeFileSync(out, `${signature}\n`, { encoding: 'utf8', mode: 0o600 });
  console.log(`已签名：${out}`);
}

try {
  main();
} catch (error) {
  console.error(`更新清单签名失败：${error?.message || error}`);
  process.exitCode = 1;
}
