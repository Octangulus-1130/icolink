#!/usr/bin/env node
/**
 * 只读诊断：桌面快捷方式启动的那份代码，是不是当前源码。
 *
 * 起因是一次真实的静默漂移——源码改到 02:38，安装目录停在上一版 18:35，
 * 双击快捷方式看到的是八小时前的界面。新增的按钮不会报错，也不会提示缺失，
 * 唯一的表现就是「功能找不到」。这类问题必须有一个不依赖记忆的检查手段。
 *
 * 只读是硬约束。诊断工具一旦会写，就会有人拿它当修复工具跑，而它无法区分
 * 「装歪了」和「用户有意改过安装目录」。修只有一条路：npm run build。
 *
 * 退出码：0 = 一致；1 = 需要重建（不一致、无指纹、没装、目录不像成品）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeDrift } from './app-fingerprint.mjs';
import { DEFAULT_NAME } from '../desktop/shortcut.js';
import { EXE_NAME, resolveInstallDir } from './install-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 短哈希只用于显示；完整值不打印，避免一眼看不出差异的 64 个字符占满屏幕。 */
function short(value) {
  return value ? `${value.slice(0, 16)}…` : '（无）';
}

/**
 * 快捷方式是否指向本安装目录。
 *
 * 不能匹配整串绝对路径：IShellLink 会把目标拆进 LinkInfo 的 LocalBasePath
 * 和 CommonPathSuffix，或者干脆只写「工作目录 + 相对目标」。实测这份 .lnk
 * 里能找到的三段是 `..\AppData\…\icolink.exe`、目录 `C:\…\Programs\icolink`
 * 和图标 `C:\…\icolink.ico`——完整的 `C:\…\icolink.exe` 一次都没出现。按整串
 * 去比，必然得出「指向错了」的假警。
 *
 * 所以改成两段分别确认：目录出现过、exe 文件名也出现过。这比解析 .lnk 结构
 * 简单得多，而且是保守方向——任一段缺失就报，宁可让人多跑一次 build，
 * 不让人对着一个指错的快捷方式以为装好了。
 */
export function lnkPointsTo(lnkPath, exePath) {
  let buffer;
  try {
    buffer = readFileSync(lnkPath);
  } catch {
    return false;
  }

  // 两种编码都试：LinkInfo 里的 LocalBasePath 是 ANSI，Unicode 字段是 UTF-16LE。
  const mentions = (text) => ['utf16le', 'latin1']
    .some((encoding) => buffer.indexOf(Buffer.from(text, encoding)) !== -1);

  return mentions(path.dirname(exePath)) && mentions(path.basename(exePath));
}

/** 快捷方式可能在桌面，也可能被 OneDrive 接管。找不到不算失败。 */
function findShortcut(name = DEFAULT_NAME) {
  const candidates = [
    path.join(os.homedir(), 'Desktop', `${name}.lnk`),
    path.join(os.homedir(), 'OneDrive', 'Desktop', `${name}.lnk`),
    path.join(process.env.PUBLIC || '', 'Desktop', `${name}.lnk`),
  ].filter((item) => item && existsSync(item));
  return candidates[0] || null;
}

function main() {
  const out = resolveInstallDir(process.argv);
  const appDir = path.join(out, 'resources', 'app');
  const exe = path.join(out, EXE_NAME);

  console.log('');
  console.log(`  安装目录  ${out}`);
  console.log(`  源码      ${ROOT}`);

  if (!existsSync(exe)) {
    console.log('');
    console.log(`  ✖ 没安装：${exe} 不存在。`);
    printRebuild('这台机器上还没有一份能双击启动的成品。');
    return;
  }

  if (!existsSync(appDir)) {
    console.log('');
    console.log(`  ✖ 安装不完整：${appDir} 不存在（exe 在旁边，应用却没了）。`);
    printRebuild('目录是半残的，双击只会黑屏或直接退出。');
    return;
  }

  const drift = describeDrift(ROOT, appDir);
  console.log(`  源码指纹  ${short(drift.source)}`);
  console.log(`  已装指纹  ${short(drift.installed)}`);

  const shortcut = findShortcut();
  if (shortcut) {
    const size = statSync(shortcut).size;
    console.log(`  快捷方式  ${shortcut}（${size} 字节）`);
    if (!lnkPointsTo(shortcut, exe)) {
      printRebuild(`快捷方式没有指向本安装目录的 exe（${exe}）。`);
      return;
    }
    console.log(`  指向      ${exe}  ✓`);
  } else {
    console.log('  快捷方式  （桌面没找到，跳过）');
  }

  if (drift.reason === 'no-fingerprint') {
    printRebuild('这份安装早于指纹机制，无法证明它等于哪一份源码。');
    return;
  }

  if (drift.ok) {
    console.log('');
    console.log('  ✓ 一致：桌面快捷方式跑的就是当前源码。');
    console.log('');
    return;
  }

  const detail = [];
  if (drift.changed.length) detail.push(`改动 ${drift.changed.length} 个`);
  if (drift.missing.length) detail.push(`安装里缺 ${drift.missing.length} 个`);
  if (drift.extra.length) detail.push(`安装里多 ${drift.extra.length} 个`);
  console.log('');
  console.log(`  ✖ 不一致（${detail.join('，') || '总指纹不同'}）：源码已改，安装目录还是旧的。`);

  const listed = [...drift.changed, ...drift.missing.map((item) => `${item}（缺失）`)];
  for (const item of listed.slice(0, 12)) console.log(`      ${item}`);
  if (listed.length > 12) console.log(`      … 还有 ${listed.length - 12} 个`);

  printRebuild('这些改动没有进到双击启动的那份代码里。');
}

function printRebuild(reason) {
  console.log('');
  console.log(`  ${reason}`);
  console.log('');
  console.log('  修：npm run build');
  console.log('      （= 重新打包 + 重写桌面快捷方式，一步到位）');
  console.log('');
  process.exitCode = 1;
}

// 只在被直接执行时跑诊断。测试会 import 本文件来验证 lnkPointsTo，
// 那种情况下打印和 exitCode 都是噪音，也不能影响测试进程的退出码。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error('');
    console.error(`  诊断失败：${error?.message || error}`);
    console.error('');
    process.exitCode = 1;
  }
}
