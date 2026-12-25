#!/usr/bin/env node
/**
 * macOS 打包入口：把 Electron.app 组装成规范的 `iColink.app`，并产出可直接
 * 拖进「应用程序」的 zip / dmg（与应用内版本号一致）。
 *
 * 只能在 macOS 上真正执行（需要 node_modules/electron/dist/Electron.app、
 * codesign / ditto / hdiutil）；Windows / Linux 上会明确拒绝而不是产出半成品。
 * 纯逻辑（Info.plist、ICNS、Helper 改名、bundle 组装、静态核对）都在
 * scripts/mac-bundle.mjs，Windows 上由 test/mac-bundle.test.js 覆盖。
 *
 * 用法：
 *   npm run package:mac                     构建 dist/mac/iColink.app + zip + dmg
 *   npm run package:mac -- --app-only       只构建 dist/mac/iColink.app
 *   npm run package:mac -- --no-dmg         只构建 .app + zip
 *   npm run package:mac -- --out <目录>     换输出目录（默认 dist）
 *   npm run package:mac -- --no-sign        跳过 ad-hoc 签名（仅调试用；Apple Silicon 可能拒绝启动）
 *   npm run package:mac -- --identity <ID>  用指定 Developer ID 身份签名（默认读 ICOLINK_MAC_SIGN_IDENTITY，未设则 ad-hoc）
 *
 * 本脚本只做 ad-hoc 签名（codesign --sign -），用于本机自测与小范围试用；
 * 面向公众分发仍需主人的 Apple Developer ID 证书签名 + 公证（不在本轮范围）。
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleMacBundle, assertSafeMacOut, macArtifactNames, verifyMacBundle } from './mac-bundle.mjs';
import { codesignVerifyArgs } from './verify-mac-bundle.mjs';
import { upsertSum } from './release-sums.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 读 `--name <值>`：下一个 token 仍是 `--flag` 时视为没给值，避免把开关当目录名。 */
export function argValue(name, fallback, argv = process.argv) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return typeof value === 'string' && value && !value.startsWith('--') ? value : fallback;
}

export function packageVersion(root = ROOT) {
  try {
    return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 跑外部命令；失败抛错（由 main 统一打印）。可注入 spawnImpl 供测试核对参数。 */
export function runTool(command, args, { cwd = ROOT, spawnImpl = spawnSync, stdio = 'inherit' } = {}) {
  const result = spawnImpl(command, args, { cwd, stdio, env: process.env });
  if (!result || result.error) {
    throw new Error(`${command} 无法启动：${result?.error?.message || 'unknown error'}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} 失败（退出码 ${result.status}）：${args.join(' ')}`);
  }
  return result;
}

/** codesign / ditto / hdiutil 的固定参数（单独导出便于单测）。 */
export function signArgs(appPath, { identity = '-' } = {}) {
  const id = typeof identity === 'string' && identity.trim() ? identity.trim() : '-';
  // ad-hoc：没有开发者证书时的本机签名，保证 Apple Silicon 能校验代码页；
  // 不能替代 Developer ID + 公证。传入 Developer ID 时附带 hardened runtime
  // 与时间戳（仅参数钩子；真实证书签名与公证仍需在 mac 真机上核对）。
  if (id === '-') return ['--force', '--deep', '--sign', '-', appPath];
  if (id.startsWith('-') || /[\u0000\r\n]/.test(id)) {
    throw new Error('签名身份不合法：不能以 - 开头或包含控制字符');
  }
  return ['--force', '--deep', '--options', 'runtime', '--timestamp', '--sign', id, appPath];
}

export function zipArgs(appPath, zipPath) {
  // ditto 保留 .app 里的符号链接、扩展属性与签名封条；Node 自写的 ZIP 做不到。
  return ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath];
}

export function dmgArgs(stageDir, dmgPath) {
  return ['create', '-volname', 'iColink', '-srcfolder', stageDir, '-ov', '-format', 'UDZO', dmgPath];
}

/** 准备 dmg 内容目录：iColink.app + 指向 /Applications 的软链（拖拽安装），有硬上限与清理。 */
export function prepareDmgStage(appPath) {
  const stage = mkdtempSync(path.join(os.tmpdir(), 'icolink-dmg-'));
  try {
    cpSync(appPath, path.join(stage, 'iColink.app'), { recursive: true, verbatimSymlinks: true });
    symlinkSync('/Applications', path.join(stage, 'Applications'));
    return stage;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

export function buildMacArtifacts({
  root = ROOT,
  outRoot = path.join(root, 'dist'),
  arch = process.arch,
  appOnly = false,
  noDmg = false,
  noSign = false,
  identity = process.env.ICOLINK_MAC_SIGN_IDENTITY || '',
  spawnImpl = spawnSync,
  log = console.log,
} = {}) {
  const version = packageVersion(root);
  const names = macArtifactNames(version, arch);
  // --out 根与 <out>/mac 都要通过安全校验：zip / dmg / SHA256SUMS.txt 直接写在
  // outRoot 下，只校验子目录会让 `--out /` 这类参数写到根目录。
  const safeOutRoot = assertSafeMacOut(outRoot);
  const appOutDir = assertSafeMacOut(path.join(safeOutRoot, 'mac'));
  const built = assembleMacBundle({
    root,
    outDir: appOutDir,
    version,
    arch,
    log: (line) => log(`  ${line}`),
  });
  const { appPath } = built;

  if (!noSign) {
    const useIdentity = typeof identity === 'string' && identity.trim() ? identity.trim() : '-';
    log(
      useIdentity === '-' ? '  ad-hoc 签名（codesign --sign -）…' : `  Developer ID 签名（${useIdentity}）…`,
    );
    runTool('/usr/bin/codesign', signArgs(appPath, { identity: useIdentity }), { cwd: root, spawnImpl });
    // 签名后立刻按 --deep --strict 复核封条；ad-hoc 签名完整才算可用，公开分发
    // 仍需 Developer ID + 公证（notarize 需在真机手动执行，本脚本不自动提交公证）。
    runTool('/usr/bin/codesign', codesignVerifyArgs(appPath), { cwd: root, spawnImpl });
  } else {
    log('  跳过签名（--no-sign）：Apple Silicon 上可能无法启动');
  }

  const check = verifyMacBundle(appPath, { root });
  if (!check.ok) throw new Error(`产物核对未通过：\n- ${check.errors.join('\n- ')}`);

  if (appOnly) {
    return { appPath, zipPath: '', dmgPath: '', fingerprint: built.fingerprint, check };
  }

  const zipPath = path.join(safeOutRoot, names.zip);
  runTool('/usr/bin/ditto', zipArgs(appPath, zipPath), { cwd: root, spawnImpl });

  let dmgPath = '';
  if (!noDmg) {
    let stage = '';
    try {
      stage = prepareDmgStage(appPath);
      dmgPath = path.join(safeOutRoot, names.dmg);
      runTool('/usr/bin/hdiutil', dmgArgs(stage, dmgPath), { cwd: root, spawnImpl });
    } finally {
      if (stage) rmSync(stage, { recursive: true, force: true });
    }
  }

  const sums = path.join(safeOutRoot, 'SHA256SUMS.txt');
  upsertSum(sums, zipPath);
  if (dmgPath) upsertSum(sums, dmgPath);

  return { appPath, zipPath, dmgPath, sums, fingerprint: built.fingerprint, check };
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('');
    console.error('  macOS 应用包只能在 macOS 上构建。');
    console.error(
      '  当前平台：' + process.platform + '。Windows 上请继续用 npm run package / package:portable；',
    );
    console.error('  纯逻辑部分可以用 npm test 验证（test/mac-bundle.test.js）。');
    console.error('');
    process.exitCode = 1;
    return;
  }
  const argv = process.argv;
  const out = path.resolve(argValue('out', path.join(ROOT, 'dist')));
  const identityArg = argValue('identity', '');
  try {
    const result = buildMacArtifacts({
      root: ROOT,
      outRoot: out,
      appOnly: argv.includes('--app-only'),
      noDmg: argv.includes('--no-dmg'),
      noSign: argv.includes('--no-sign'),
      ...(identityArg ? { identity: identityArg } : {}),
    });
    const names = macArtifactNames(packageVersion(ROOT), process.arch);
    console.log('');
    console.log(`  应用    ${result.appPath}`);
    console.log(`  指纹    ${String(result.fingerprint).slice(0, 16)}…`);
    if (result.zipPath) console.log(`  ZIP     ${result.zipPath}（${names.zip}）`);
    if (result.dmgPath) console.log(`  DMG     ${result.dmgPath}（${names.dmg}）`);
    if (result.sums) console.log(`  校验    ${result.sums}`);
    console.log('');
    console.log('  安装：打开 DMG 把 iColink.app 拖进「应用程序」，或执行');
    console.log('        bash scripts/install-mac.sh dist/mac/iColink.app');
    console.log('  ad-hoc 签名仅供本机自测；公开分发仍需 Developer ID 签名与公证。');
    console.log('');
  } catch (error) {
    console.error('');
    console.error(`  macOS 打包失败：${error?.message || error}`);
    console.error('');
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--help')) main();
  else {
    console.log(
      '用法：node scripts/package-mac.mjs [--out <目录>] [--app-only] [--no-dmg] [--no-sign] [--identity <ID>]',
    );
  }
}
