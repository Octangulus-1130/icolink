/**
 * 生成自动更新用的最小 ZIP：只含 resources/app 需要替换的代码。
 *
 * 不能复用 155 MB 的便携包：更新器会把 ZIP 读进内存，便携包里的 Electron
 * 运行时既用不上又会让解压预算爆掉。这里只装 package.json / src / public /
 * desktop / bin，几 MB 足够。
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { upsertSum } from './release-sums.mjs';
import { createZip, sha256File } from './zip-dir.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_FILES = ['package.json', 'src', 'public', 'desktop', 'bin'];

function main() {
  const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const out = path.join(ROOT, 'dist', `icolink-${version}-update.zip`);
  const staging = mkdtempSync(path.join(os.tmpdir(), 'icolink-update-zip-'));
  try {
    for (const item of APP_FILES) {
      cpSync(path.join(ROOT, item), path.join(staging, item), { recursive: true });
    }
    createZip({ dir: staging, outFile: out });
    const sums = path.join(ROOT, 'dist', 'SHA256SUMS.txt');
    upsertSum(sums, out);
    console.log(`  ZIP    ${out}`);
    console.log(`  体积   ${(statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
    console.log(`  摘要   ${sha256File(out)}`);
    console.log(`  校验   ${sums}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`更新 ZIP 生成失败：${error?.message || error}`);
  process.exitCode = 1;
}
