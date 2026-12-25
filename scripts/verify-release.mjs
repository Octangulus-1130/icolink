/**
 * 发布产物本地校验（P1-4 本地可完成部分）：
 * - 核对 Windows 安装器 / update.zip（以及 SHA256SUMS.txt 中列出的全部资产）存在、非链接、哈希一致；
 * - 校验 SHA256SUMS.txt.sig 的 Ed25519 签名（与更新器使用同一内嵌公钥）；
 * - 只读 dist/，不联网、不上传、不创建 Release。
 *
 * 用法：node scripts/verify-release.mjs [--dir dist] [--version x.y.z] [--skip-signature]
 *        node scripts/verify-release.mjs --dir dist --mac arm64 [--skip-signature]   # 校验 mac zip/dmg
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSums, verifyUpdateSignature } from '../src/update.js';
import { UPDATE_PUBLIC_KEY } from '../src/update-key.js';

function sha256File(file) {
  const hash = createHash('sha256');
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('不是普通文件');
  const data = readFileSync(file);
  hash.update(data);
  return hash.digest('hex');
}

function argValue(argv, name, fallback = '') {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

/**
 * 校验一个发布目录。
 * @param {string} dir
 * @param {{version?: string, publicKey?: string, requireSignature?: boolean,
 *   requiredFiles?: string[], action?: string}} options
 */
// eslint-disable-next-line complexity -- 逐项校验哈希/签名/必填产物的线性分支
export function verifyReleaseDir(dir, options = {}) {
  const folder = path.resolve(String(dir || ''));
  const errors = [];
  const warnings = [];
  const macArch = typeof options.macArch === 'string' ? options.macArch.trim() : '';
  if (options.macArch !== undefined && !/^(?:arm64|x64)$/.test(macArch)) {
    return {
      ok: false,
      errors: [`macOS 架构不合法：${String(options.macArch).slice(0, 20)}（只支持 arm64 / x64）`],
      warnings,
      files: [],
      version: '',
    };
  }
  const version =
    options.version ||
    (() => {
      try {
        return JSON.parse(readFileSync(path.resolve(folder, '..', 'package.json'), 'utf8')).version;
      } catch {
        return '';
      }
    })();
  const requireSignature = options.requireSignature !== false;
  if (typeof version !== 'string' || !/^[0-9A-Za-z._-]{1,40}$/.test(version)) {
    return {
      ok: false,
      errors: ['版本号不合法（只允许字母、数字、点、下划线和短横线，最长 40）'],
      warnings,
      files: [],
      version: '',
    };
  }
  const macRequired = macArch
    ? [`icolink-${version}-mac-${macArch}.zip`, `icolink-${version}-mac-${macArch}.dmg`]
    : [];
  const required = Array.isArray(options.requiredFiles)
    ? options.requiredFiles
    : macArch
      ? [...macRequired, 'SHA256SUMS.txt', 'SHA256SUMS.txt.sig']
      : [
          `icolink-${version}-update.zip`,
          `icolink-${version}-setup-x64.exe`,
          'SHA256SUMS.txt',
          'SHA256SUMS.txt.sig',
        ];
  for (const name of required) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(name) || name === '.' || name === '..') {
      return {
        ok: false,
        errors: [`产物文件名不合法：${String(name).slice(0, 80)}`],
        warnings,
        files: [],
        version,
      };
    }
  }
  let names = [];
  try {
    const info = lstatSync(folder);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('不是目录');
    names = readdirSync(folder);
  } catch (error) {
    return { ok: false, errors: [`发布目录不可用：${error?.message || error}`], warnings, files: [] };
  }
  const sumsPath = path.join(folder, 'SHA256SUMS.txt');
  if (!existsSync(sumsPath)) {
    errors.push('缺少 SHA256SUMS.txt');
  } else {
    try {
      const info = lstatSync(sumsPath);
      if (info.isSymbolicLink() || !info.isFile()) errors.push('SHA256SUMS.txt 不是普通文件');
    } catch {
      errors.push('SHA256SUMS.txt 不可读');
    }
  }
  if (!existsSync(path.join(folder, 'SHA256SUMS.txt.sig'))) {
    if (requireSignature) errors.push('缺少 SHA256SUMS.txt.sig（未签名清单不能用于正式发布）');
    else warnings.push('缺少 SHA256SUMS.txt.sig：本次只校验哈希，正式分发前必须签名');
  }
  if (errors.some((item) => item.includes('SHA256SUMS.txt'))) {
    return { ok: false, errors, warnings, files: [], version };
  }
  const sumsText = readFileSync(sumsPath, 'utf8');
  const sums = parseSums(sumsText);
  if (!sums.size) errors.push('SHA256SUMS.txt 没有可识别的哈希行');
  for (const name of required) {
    if (name === 'SHA256SUMS.txt' || name === 'SHA256SUMS.txt.sig') continue;
    if (!sums.has(name)) errors.push(`SHA256SUMS.txt 缺少 ${name}`);
  }
  for (const name of [
    `icolink-${version}-update.zip`,
    `icolink-${version}-setup-x64.exe`,
    ...required.filter((item) => !['SHA256SUMS.txt', 'SHA256SUMS.txt.sig'].includes(item)),
  ]) {
    if (!required.includes(name)) continue;
    if (!existsSync(path.join(folder, name))) errors.push(`缺少必需产物：${name}`);
  }
  const files = [];
  for (const [name, expected] of sums) {
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      errors.push(`SHA256SUMS.txt 包含非法文件名：${name}`);
      continue;
    }
    const full = path.join(folder, name);
    if (!existsSync(full)) {
      errors.push(`SHA256SUMS.txt 列出的文件不存在：${name}`);
      continue;
    }
    try {
      const info = lstatSync(full);
      if (info.isSymbolicLink() || !info.isFile()) {
        errors.push(`产物不是普通文件：${name}`);
        continue;
      }
      if (info.size <= 0) {
        errors.push(`产物为空文件：${name}`);
        continue;
      }
      const actual = sha256File(full);
      if (actual !== expected) {
        errors.push(`SHA-256 不匹配：${name}`);
      }
      files.push({ name, bytes: info.size, sha256: actual, matches: actual === expected });
    } catch (error) {
      errors.push(`无法校验 ${name}：${error?.message || error}`);
    }
  }
  const sigPath = path.join(folder, 'SHA256SUMS.txt.sig');
  if (existsSync(sigPath) || requireSignature) {
    if (!existsSync(sigPath)) {
      errors.push('缺少 SHA256SUMS.txt.sig');
    } else {
      try {
        const info = lstatSync(sigPath);
        if (info.isSymbolicLink() || !info.isFile()) {
          errors.push('SHA256SUMS.txt.sig 不是普通文件');
        } else {
          const signature = readFileSync(sigPath, 'utf8');
          const ok = verifyUpdateSignature(sumsText, signature, options.publicKey || UPDATE_PUBLIC_KEY);
          if (!ok) errors.push('SHA256SUMS.txt.sig 签名校验失败');
        }
      } catch (error) {
        errors.push(`签名校验失败：${error?.message || error}`);
      }
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    files,
    version,
    directoryFiles: names.slice(0, 200),
    action: options.action || 'verify',
  };
}

function main() {
  const argv = process.argv.slice(2);
  const dir = argValue(argv, 'dir', 'dist');
  const version = argValue(argv, 'version', '');
  const skipSignature = argv.includes('--skip-signature');
  const macArch = argv.includes('--mac') ? argValue(argv, 'mac', '') : undefined;
  const result = verifyReleaseDir(dir, {
    ...(version ? { version } : {}),
    ...(macArch !== undefined ? { macArch } : {}),
    requireSignature: !skipSignature,
  });
  for (const warning of result.warnings) console.warn(`警告：${warning}`);
  if (!result.ok) {
    for (const error of result.errors) console.error(`失败：${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`发布产物校验通过：${result.files.length} 个资产`);
  for (const file of result.files) {
    console.log(`- ${file.name} (${file.bytes} B) sha256=${file.sha256}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`发布产物校验失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}
