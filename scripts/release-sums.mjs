/**
 * SHA256SUMS.txt 的增量写入：同一个文件名只保留一行。
 *
 * 便携 ZIP 与安装包分两次构建，谁后跑都不能把对方的摘要抹掉。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { sha256File } from './zip-dir.mjs';

export function upsertSum(sumsPath, file) {
  const name = path.basename(file);
  let lines = [];
  try {
    lines = readFileSync(sumsPath, 'utf8')
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line && !line.endsWith(`  ${name}`));
  } catch {
    lines = [];
  }
  lines.push(`${sha256File(file)}  ${name}`);
  writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');
}
