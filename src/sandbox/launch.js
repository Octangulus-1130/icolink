/**
 * 沙箱启动参数构造（A-407）。
 *
 * 纯函数：给定机制与命令，产出「真正要 spawn 的 command + args」。不执行任何东西，
 * 因此可以被单测完全覆盖——**但这不代表隔离被验证过**。本机是 Windows，没有
 * 任何可用的机制，这里的参数只在 Linux/macOS 上才有机会生效，且尚未实机验证。
 *
 * 写法上的两条硬要求：
 * 1. 只覆盖**确定正确**的机制（bwrap / sandbox-exec）。写错一个 flag 的后果是
 *    「看起来隔离了、其实没有」，比明确不支持更糟。
 * 2. 产出里必须能看出**写权限实际给了谁**：调用方要能把这句话展示给用户，
 *    而不是让他以为整台机器都被关起来了。
 */

import path from 'node:path';

/** 目前只会构造这两种。其余机制探测到了也不自动用（见 probe.js 的 buildable）。 */
export const BUILDABLE_MECHANISMS = Object.freeze(['bwrap', 'sandbox-exec']);

/**
 * bwrap 的参数。
 *
 * `--unshare-all` 一次性断开用户/网络/PID/IPC/UTS 命名空间；要联网时用
 * `--share-net` 只把网络还回去。系统目录只读挂载、工作目录可写挂载，
 * `--die-with-parent` 保证父进程死了不留孤儿沙箱。
 *
 * `/lib64`、`/sbin` 在部分发行版不存在：用 `--ro-bind-try`，缺了也不报错。
 */
function bwrapArgs({ command, args, cwd, allowNetwork, readOnlyRoots }) {
  const out = [
    '--die-with-parent',
    '--unshare-all',
    ...(allowNetwork ? ['--share-net'] : []),
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind-try', '/bin', '/bin',
    '--ro-bind-try', '/sbin', '/sbin',
    '--ro-bind-try', '/lib', '/lib',
    '--ro-bind-try', '/lib32', '/lib32',
    '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind-try', '/etc', '/etc',
    // 命令行工具自己不一定是系统装的：nvm / setup-node / ~/.local/bin 都在
    // /usr 之外。只挂系统目录的话，沙箱里连可执行文件都找不到，表现为
    // 「bwrap 启动失败」，很容易被误读成隔离机制不可用。
    ...readOnlyRoots.flatMap((root) => ['--ro-bind-try', root, root]),
    '--bind', cwd, cwd,
    '--chdir', cwd,
    '--',
    command,
    ...args,
  ];
  return out;
}

/**
 * sandbox-exec 的 SBPL profile。
 *
 * 默认允许一切，再逐项收回：写文件只给工作目录与 /tmp，网络按需关闭。
 * 这是「最小可用的收紧」，不是完整的安全策略——SBPL 能表达的远不止这些。
 */
function sandboxExecProfile({ cwd, allowNetwork }) {
  const rules = [
    '(version 1)',
    '(allow default)',
    ...(allowNetwork ? [] : ['(deny network*)']),
    '(deny file-write*)',
    `(allow file-write* (subpath "${cwd}"))`,
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/tmp"))',
  ];
  return rules.join('\n');
}

/**
 * 构造沙箱启动参数。
 *
 * @returns {{command: string, args: string[], mechanism: string, writableRoots: string[]} | null}
 *   `null` 表示这个机制没有可靠的参数构造——调用方必须按「不支持」处理，
 *   不能退化成不带沙箱直接跑。
 */
export function buildSandboxLaunch({
  mechanism,
  command,
  args = [],
  cwd,
  allowNetwork = true,
  // 额外的只读挂载：命令行工具自己的安装目录（nvm / setup-node / ~/.local/bin）。
  // 不传的话，非系统安装的 CLI 在沙箱里会「找不到可执行文件」，看起来像沙箱坏了。
  readOnlyRoots = [],
} = {}) {
  if (!mechanism || typeof command !== 'string' || !command) return null;
  if (!cwd || typeof cwd !== 'string') return null;
  const list = Array.isArray(args) ? args.map((item) => String(item)) : [];
  const extraRoots = (Array.isArray(readOnlyRoots) ? readOnlyRoots : [])
    .filter((root) => typeof root === 'string' && root && path.isAbsolute(root));

  if (mechanism === 'bwrap') {
    return {
      command: 'bwrap',
      args: bwrapArgs({ command, args: list, cwd, allowNetwork: allowNetwork !== false, readOnlyRoots: extraRoots }),
      mechanism,
      // 明确告诉调用方：可写的只有这一个目录（外加沙箱内的 tmpfs /tmp）。
      writableRoots: [cwd],
    };
  }
  if (mechanism === 'sandbox-exec') {
    return {
      command: 'sandbox-exec',
      args: ['-p', sandboxExecProfile({ cwd, allowNetwork: allowNetwork !== false }), command, ...list],
      mechanism,
      writableRoots: [cwd, '/tmp'],
    };
  }
  return null;
}
