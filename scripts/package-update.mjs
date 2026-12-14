/**
 * 生成自动更新用的最小 ZIP：只含 resources/app 需要替换的代码。
 *
 * 不能复用 155 MB 的便携包：更新器会把 ZIP 读进内存，便携包里的 Electron
 * 运行时既用不上又会让解压预算爆掉。这里只装 package.json / src / public /
 * desktop / bin，几 MB 足够。
 *
 * 注意：产出是**扁平** ZIP（顶层就是 package.json、src/…），解包器必须
 * 能识别「没有公共前缀」；`zipRootPrefix()` 与 `test/update-zip.test.js`
 * 一起守住这条边界。
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { upsertSum } from './release-sums.mjs';
import { createZip, sha256File } from './zip-dir.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
export const APP_FILES = ['package.json', 'src', 'public', 'desktop', 'bin'];

/**
 * 把仓库里的应用代码打成更新 ZIP。
 *
 * 独立导出是为了让集成测试用**真实打包代码**产出 ZIP，再交给真实解包器，
 * 而不是在测试里另写一份近似实现。
 */
export function packUpdate({ root = ROOT, outFile = '' } = {}) {
  const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const out = outFile || path.join(root, 'dist', `icolink-${version}-update.zip`);
  const staging = mkdtempSync(path.join(os.tmpdir(), 'icolink-update-zip-'));
  try {
    for (const item of APP_FILES) {
      cpSync(path.join(root, item), path.join(staging, item), { recursive: true });
    }
    const result = createZip({ dir: staging, outFile: out });
    return { out: result.outFile, version, files: result.files, bytes: result.bytes };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function main() {
  const { out, files, bytes } = packUpdate();
  const sums = path.join(ROOT, 'dist', 'SHA256SUMS.txt');
  upsertSum(sums, out);
  console.log(`  ZIP    ${out}`);
  console.log(`  体积   ${(statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
  console.log(`  文件   ${files}（${bytes} 字节）`);
  console.log(`  摘要   ${sha256File(out)}`);
  console.log(`  校验   ${sums}`);
}

// 只有直接运行才产出资产；被测试 import 时不能有副作用。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`更新 ZIP 生成失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}
