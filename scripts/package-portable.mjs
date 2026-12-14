/**
 * 生成可携带 ZIP（Windows x64），同时供安装包脚本复用 staging。
 *
 * 复用 `package-app.mjs` 的成品目录，但装在系统临时目录：那个脚本明确拒绝
 * 把成品装进项目目录（宿主进程创建策略会让 exe 起不来）。压完就删临时目录，
 * ZIP 留在 `dist/`。
 *
 * 便携包额外带两样东西：
 * - `icolink.cmd`：用 `ELECTRON_RUN_AS_NODE=1` 让自带的 exe 跑 CLI，
 *   目标机不需要 Node；
 * - `安装说明.txt`：解压、启动、数据位置、升级与卸载。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { upsertSum } from './release-sums.mjs';
import { createZip, sha256File } from './zip-dir.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function packageJson() {
  return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

export function writePortableExtras(staging, version) {
  const note = `icolink ${version} · 便携版（Windows x64）

1. 把整个目录解压到一个你有写权限的位置，不要在压缩包里直接双击。
2. 双击 icolink.exe 启动界面。
3. 数据保存在 %USERPROFILE%\\.icolink，升级、换目录、删除本目录都不会动它。
4. 备份与恢复：在本目录打开命令提示符，执行
     icolink.cmd backup
     icolink.cmd restore <备份目录> --yes
   （icolink.cmd 用自带的 Electron 跑 CLI，不需要安装 Node。）
5. 卸载：先退出应用，再删除本目录。数据目录要单独删：
     %USERPROFILE%\\.icolink
     %USERPROFILE%\\icolink-backups
6. 体检：icolink.cmd doctor
`;
  writeFileSync(path.join(staging, '安装说明.txt'), note, 'utf8');

  const cmd = [
    '@echo off',
    'chcp 65001 >nul',
    'set ELECTRON_RUN_AS_NODE=1',
    '"%~dp0icolink.exe" "%~dp0resources\\app\\bin\\icolink.js" %*',
    '',
  ].join('\r\n');
  writeFileSync(path.join(staging, 'icolink.cmd'), cmd, 'utf8');
}

/** 生成一份带 `icolink.cmd` 与安装说明的成品目录；调用方负责清理。 */
export function preparePortableStaging(version) {
  const staging = mkdtempSync(path.join(os.tmpdir(), 'icolink-portable-'));
  console.log(`打包到临时目录：${staging}`);
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'package-app.mjs'), '--out', staging],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error('package-app 失败，未生成成品目录');
  }
  writePortableExtras(staging, version);
  return staging;
}

function main() {
  const pkg = packageJson();
  const version = pkg.version || '0.0.0';
  const out = path.resolve(
    argValue('out', path.join(ROOT, 'dist', `icolink-${version}-portable-win-x64.zip`)),
  );
  const keep = process.argv.includes('--keep');
  const staging = preparePortableStaging(version);

  try {
    const zipped = createZip({ dir: staging, outFile: out });
    const hash = sha256File(out);
    const sums = path.join(path.dirname(out), 'SHA256SUMS.txt');
    upsertSum(sums, out);

    const megabytes = (statSync(out).size / 1024 / 1024).toFixed(1);
    console.log('');
    console.log(`  ZIP    ${out}`);
    console.log(`  体积   ${megabytes} MB · ${zipped.files} 个文件`);
    console.log(`  摘要   ${hash}`);
    console.log(`  校验   ${sums}`);
    console.log('');
    console.log('  安装：解压到任意目录，双击 icolink.exe；CLI 用 icolink.cmd。');
    console.log('  卸载：退出应用后删除解压目录，数据目录另删（见安装说明）。');
    console.log('');
  } finally {
    if (keep) console.log(`临时目录保留：${staging}`);
    else rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`便携包生成失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}
