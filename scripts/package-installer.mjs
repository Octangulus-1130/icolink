/**
 * 生成 Windows 安装包（NSIS）。
 *
 * 复用 `package-portable.mjs` 的 staging（含 icolink.cmd 与安装说明），
 * 由 `scripts/installer.nsi` 编译成按用户安装的 exe：
 * - 默认装到 %LOCALAPPDATA%\Programs\icolink，不需要管理员；
 * - 交互与静默安装都创建桌面/开始菜单快捷方式与卸载项；演练用
 *   `--define SHORTCUT_ROOT=<临时目录>` 把快捷方式引到临时目录，不碰真实桌面。
 *
 * makensis 不在仓库里：用 --makensis、环境变量 MAKENSIS，或常见的 NSIS 安装
 * 路径。仓库不自动下载构建工具，避免把网络依赖塞进发布链路。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { preparePortableStaging, writePortableExtras } from './package-portable.mjs';
import { upsertSum } from './release-sums.mjs';
import { signFile } from './sign-windows.mjs';
import { sha256File } from './zip-dir.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

/**
 * `--define KEY=VALUE` 原样转成 `/DKEY=VALUE`。
 *
 * 只为一件事：让安装器演练能把注册表位置换成独立的键（`REG_ROOT` /
 * `UNINST_KEY`），不去覆盖用户真实安装留下的 InstallDir 与 DisplayVersion。
 */
function defineArgs() {
  const out = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== '--define') continue;
    const value = process.argv[index + 1];
    // 写错就报错，不能静默丢掉：演练靠这两个键把注册表写到别处，丢一个就会
    // 覆盖用户真实的 Software\icolink，而安装器不会有任何提示。
    if (!value || !value.includes('=')) {
      throw new Error(`--define 需要 KEY=VALUE，收到：${value === undefined ? '(缺参数)' : value}`);
    }
    out.push(`/D${value}`);
  }
  return out;
}

/** 按用户安装的 NSIS（winget 默认落在 %LOCALAPPDATA%\Programs\nsis\<版本>\Bin）。 */
function perUserNsis() {
  const base = process.env.LOCALAPPDATA || '';
  if (!base) return [];
  const root = path.join(base, 'Programs', 'nsis');
  try {
    // 多个版本时取最新的那个（目录名形如 nsis-3.11）；文件系统顺序不可依赖。
    return readdirSync(root)
      .filter((name) => /^nsis-\d/.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(root, name, 'Bin', 'makensis.exe'));
  } catch {
    return [];
  }
}

function findMakensis() {
  const candidates = [
    argValue('makensis', ''),
    process.env.MAKENSIS || '',
    ...perUserNsis(),
    path.join(ROOT, '..', '_scratch', 'nsis-tool', 'nsis-3.10', 'Bin', 'makensis.exe'),
    path.join(ROOT, '..', '_scratch', 'nsis', 'Bin', 'makensis.exe'),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ];
  return candidates.find((item) => item && existsSync(item)) || '';
}

function nsisDirOf(makensis) {
  const bin = path.dirname(makensis);
  return path.basename(bin).toLowerCase() === 'bin' ? path.dirname(bin) : bin;
}

function main() {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = argValue('version', pkg.version);
  const thumbprint = argValue('thumbprint', process.env.ICOLINK_SIGN_THUMBPRINT || '');
  const timestamp = argValue('timestamp', process.env.ICOLINK_SIGN_TIMESTAMP || '');
  const makensis = findMakensis();
  if (!makensis) {
    throw new Error('找不到 makensis。装 NSIS 3.x，或用 --makensis <路径> / 环境变量 MAKENSIS 指定。');
  }
  const out = path.resolve(argValue('out', path.join(ROOT, 'dist', `icolink-${version}-setup-x64.exe`)));
  const keep = process.argv.includes('--keep');
  const stagingArg = argValue('staging', '');
  const externalStaging = Boolean(stagingArg);
  const staging = externalStaging ? path.resolve(stagingArg) : preparePortableStaging(version);
  if (externalStaging) writePortableExtras(staging, version);
  if (thumbprint) {
    console.log('签名应用主程序 …');
    signFile(path.join(staging, 'icolink.exe'), { thumbprint, timestamp });
  } else {
    console.log('未提供签名证书，安装包将保持未签名。');
  }
  // NSIS 的 Unicode 安装器要求脚本带 UTF-8 BOM；仓库文件保持无 BOM，编译时补。
  const nsiDir = mkdtempSync(path.join(os.tmpdir(), 'icolink-nsi-'));
  const nsi = path.join(nsiDir, 'installer.nsi');
  writeFileSync(
    nsi,
    `\ufeff${readFileSync(path.join(ROOT, 'scripts', 'installer.nsi'), 'utf8').replace(/^\ufeff/, '')}`,
    'utf8',
  );

  try {
    console.log(`编译安装包：${out}`);
    const result = spawnSync(
      makensis,
      ['/V2', `/DAPP_VERSION=${version}`, `/DSTAGING=${staging}`, `/DOUTFILE=${out}`, ...defineArgs(), nsi],
      {
        stdio: 'inherit',
        env: { ...process.env, NSISDIR: nsisDirOf(makensis) },
      },
    );
    if (result.status !== 0) throw new Error('makensis 失败，未生成安装包');
    if (!existsSync(out)) throw new Error(`编译成功但找不到产物：${out}`);
    const header = readFileSync(out).subarray(0, 2).toString('latin1');
    if (header !== 'MZ') throw new Error(`产物不是 Windows 可执行文件：${out}`);
    if (thumbprint) {
      console.log('签名安装包 …');
      signFile(out, { thumbprint, timestamp });
    }

    const sums = path.join(path.dirname(out), 'SHA256SUMS.txt');
    upsertSum(sums, out);
    const megabytes = (statSync(out).size / 1024 / 1024).toFixed(1);
    console.log('');
    console.log(`  EXE    ${out}`);
    console.log(`  体积   ${megabytes} MB`);
    console.log(`  摘要   ${sha256File(out)}`);
    console.log(`  校验   ${sums}`);
    console.log('');
    console.log('  安装：双击运行；默认装到 %LOCALAPPDATA%\\Programs\\icolink。');
    console.log('  静默：/S /D=<目录>；静默安装同样创建桌面与开始菜单快捷方式。');
    console.log('  卸载：安装目录里的 uninstall.exe（/S 静默卸载，保留用户数据）。');
    console.log('');
  } finally {
    rmSync(nsiDir, { recursive: true, force: true });
    if (keep || externalStaging) console.log(`临时目录保留：${staging}`);
    else rmSync(staging, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`安装包生成失败：${error?.message || error}`);
  process.exitCode = 1;
}
