#!/usr/bin/env node
/**
 * 核对 iColink.app 的结构、签名与启动（CI / 本地构建后都能跑）。
 *
 * 静态核对（跨平台可跑）：目录名、Info.plist 关键字段、图标尺寸、Helper 改名与
 * 可执行文件存在、Resources/app 指纹、default_app.asar 已移除。
 * macOS 额外核对：`codesign --verify --deep --strict`（ad-hoc 签名也能验证封条是否
 * 完整；公开分发仍需 Developer ID + 公证）；`--launch` 以 `--smoke-exit` 启动
 * 包内主程序——主进程 + 一个隐藏 BrowserWindow 加载空白页，会拉起 Renderer
 * Helper，Helper 改名不匹配时进程会以 133 / SIGTRAP 退出或超时返回 1。
 *
 * 用法：node scripts/verify-mac-bundle.mjs <iColink.app> [--root <源码根>] [--launch]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAC_EXECUTABLE, verifyMacBundle } from './mac-bundle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function smokeFailureReason(result, timeoutMs) {
  const status = result?.status ?? null;
  if (result?.signal === 'SIGTRAP' || status === 133) {
    return '主进程以 133 / SIGTRAP 退出：Electron 找不到 Helper.app（检查 Contents/Frameworks 下的 Helper 名称是否与 CFBundleName 一致）';
  }
  if (result?.error?.code === 'ETIMEDOUT') return `启动后 ${Math.round(timeoutMs / 1000)} 秒内没有退出`;
  const tail = String(result?.stderr || '')
    .trim()
    .split(/\r?\n/)
    .slice(-3)
    .join(' | ');
  return `退出码 ${status ?? result?.signal ?? '未知'}${tail ? `：${tail}` : ''}`;
}

/** codesign 校验参数（单独导出便于单测）。 */
export function codesignVerifyArgs(appPath) {
  return ['--verify', '--deep', '--strict', path.resolve(appPath)];
}

function signatureFailureReason(result) {
  if (result?.error) return `codesign 失败：${result.error.message || result.error}`;
  const tail = String(result?.stderr || '')
    .trim()
    .split(/\r?\n/)
    .slice(-3)
    .join(' | ');
  return `codesign 校验未通过（退出码 ${result?.status ?? '未知'}）${tail ? `：${tail}` : ''}`;
}

/**
 * 校验 .app 的代码签名封条（仅 macOS）。ad-hoc 签名同样会验证内部一致性；
 * 它不等于公共信任或公证，后者不在本脚本范围内。
 */
export function verifySignature(
  appPath,
  { platform = process.platform, spawn = spawnSync, exists = existsSync, timeoutMs = 30_000 } = {},
) {
  if (platform !== 'darwin') return { ok: false, skipped: true, reason: 'only on macOS' };
  const app = path.resolve(appPath || '');
  if (!exists(path.join(app, 'Contents', 'Info.plist'))) {
    return { ok: false, status: null, reason: `找不到应用包：${app}` };
  }
  let result;
  try {
    result = spawn('/usr/bin/codesign', codesignVerifyArgs(app), {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    return { ok: false, status: null, reason: `codesign 无法启动：${error?.message || error}` };
  }
  const ok = !result?.error && result?.status === 0;
  return ok
    ? { ok: true, status: 0, reason: '' }
    : { ok: false, status: result?.status ?? null, reason: signatureFailureReason(result) };
}

/** 启动冒烟用的最小非敏感环境：不继承父进程的密钥 / 代理 / 用户真实 HOME。 */
function smokeEnv(isolatedHome) {
  const user = process.env.USER || process.env.LOGNAME || 'icolink';
  return {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: isolatedHome,
    USER: user,
    LOGNAME: user,
    TMPDIR: isolatedHome,
    LANG: process.env.LANG || 'en_US.UTF-8',
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
    ICOLINK_NO_LOGIN_SHELL: '1',
  };
}

/**
 * 启动冒烟：返回结构化结果（测试可注入 spawn / platform，不真的起进程）。
 * 隔离 HOME 与 user-data-dir，使用最小环境、cwd '/'、SIGKILL 超时，避免碰到
 * 真实用户数据或留下子进程。133 / SIGTRAP 是 Electron 找不到 Helper 时的退出码。
 */
export function launchSmoke(
  appPath,
  { platform = process.platform, spawn = spawnSync, timeoutMs = 30_000, exists = existsSync } = {},
) {
  if (platform !== 'darwin') return { ok: false, skipped: true, reason: 'only on macOS' };
  const binary = path.join(path.resolve(appPath), 'Contents', 'MacOS', MAC_EXECUTABLE);
  if (!exists(binary)) return { ok: false, status: null, signal: null, reason: `缺少可执行文件 ${binary}` };
  let isolatedHome = '';
  try {
    isolatedHome = mkdtempSync(path.join(os.tmpdir(), 'icolink-smoke-'));
    const userDataDir = path.join(isolatedHome, 'userdata');
    mkdirSync(userDataDir, { recursive: true });
    let result;
    try {
      result = spawn(binary, ['--smoke-exit', `--user-data-dir=${userDataDir}`], {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        cwd: '/',
        env: smokeEnv(isolatedHome),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      return { ok: false, status: null, signal: null, reason: `无法启动：${error?.message || error}` };
    }
    const status = result?.status ?? null;
    const signal = result?.signal ?? null;
    const error = result?.error || null;
    const ok = !error && status === 0;
    return {
      ok,
      status,
      signal,
      error: error ? String(error.message || error) : '',
      reason: ok ? '' : smokeFailureReason(result, timeoutMs),
    };
  } finally {
    if (isolatedHome) {
      try {
        rmSync(isolatedHome, { recursive: true, force: true });
      } catch {
        /* 临时目录清理失败不影响结论 */
      }
    }
  }
}

/** 显式循环解析参数：`--root` 的值即使与目标同名（如 `.`）也不会被当成位置参数。 */
export function parseVerifyArgs(argv = []) {
  const out = { target: '', root: ROOT, launch: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[i + 1];
      if (value && !value.startsWith('--')) {
        out.root = path.resolve(value);
        i += 1;
      }
      continue;
    }
    if (arg === '--launch') {
      out.launch = true;
      continue;
    }
    if (!arg.startsWith('--') && !out.target) out.target = arg;
  }
  return out;
}

function main() {
  const args = parseVerifyArgs(process.argv.slice(2));
  if (!args.target) {
    console.error('用法：node scripts/verify-mac-bundle.mjs <iColink.app> [--root <源码根>] [--launch]');
    process.exitCode = 1;
    return;
  }
  const result = verifyMacBundle(path.resolve(args.target), { root: args.root });
  if (!result.ok) {
    console.error('应用包核对未通过：');
    for (const error of result.errors) console.error(`  ✗ ${error}`);
    process.exitCode = 1;
    return;
  }
  const { info } = result;
  console.log(
    `iColink.app 结构核对通过：版本 ${info.version}（build ${info.bundleVersion}），图标 ${info.iconSizes?.join('/')}px，Helper ${info.helpers?.length} 个，指纹 ${String(info.fingerprint).slice(0, 16)}…`,
  );
  if (process.platform === 'darwin') {
    const signature = verifySignature(args.target);
    if (!signature.ok) {
      console.error(`签名校验失败：${signature.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log('签名封条校验通过（codesign --verify --deep --strict；ad-hoc 签名不等于公证）');
  }
  if (args.launch) {
    const smoke = launchSmoke(args.target);
    if (smoke.skipped) {
      console.log(`启动冒烟跳过：${smoke.reason}`);
      return;
    }
    if (!smoke.ok) {
      console.error(`启动冒烟失败：${smoke.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log('启动冒烟通过（--smoke-exit：主进程 + 隐藏窗口 Renderer 加载成功，退出码 0）');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
