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

import os from 'node:os';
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
/** 严格后代判定：`rel !== ''` 排除自身，`..` 只排除真正的父目录。 */
function isWithin(cwd, root) {
  const rel = path.relative(cwd, root);
  // 不能写成 rel.startsWith('..')：`..secret` 是合法子目录名，不是父目录。
  // 按 `..` + 分隔符判断，才只挡住祖先与旁系。
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function bwrapArgs({ command, args, cwd, allowNetwork, readOnlyRoots, readOnlyWorkspace = false }) {
  // 挂载是「后挂载遮蔽先挂载」。落在 cwd 里面的只读路径（典型是 cwd/.git）
  // 如果排在 `--bind cwd` 之前，会被那一步整个盖掉——它看起来只读，实际可写，
  // 而 `.git/hooks/*` 由宿主 git 在沙箱外执行，等于把边界捅了个洞。
  // 所以按「是否在 cwd 之内」分两段：祖先/旁系在前，后代在后。
  const within = (root) => isWithin(cwd, root);
  const outsideRoots = readOnlyRoots.filter((root) => !within(root));
  const insideRoots = readOnlyRoots.filter((root) => within(root));
  const out = [
    '--die-with-parent',
    '--unshare-all',
    ...(allowNetwork ? ['--share-net'] : []),
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind-try',
    '/bin',
    '/bin',
    '--ro-bind-try',
    '/sbin',
    '/sbin',
    '--ro-bind-try',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib32',
    '/lib32',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--ro-bind-try',
    '/etc',
    '/etc',
    // 命令行工具自己不一定是系统装的：nvm / setup-node / ~/.local/bin 都在
    // /usr 之外。只挂系统目录的话，沙箱里连可执行文件都找不到，表现为
    // 「bwrap 启动失败」，很容易被误读成隔离机制不可用。
    ...outsideRoots.flatMap((root) => ['--ro-bind-try', root, root]),
    // readOnlyWorkspace=true 时工作目录本身也只读挂载（LLM 改图等只读意图调用）。
    readOnlyWorkspace ? '--ro-bind' : '--bind',
    cwd,
    cwd,
    // cwd 内的只读路径必须在 `--bind cwd` **之后**再挂一次，否则被它盖掉。
    ...insideRoots.flatMap((root) => ['--ro-bind-try', root, root]),
    '--chdir',
    cwd,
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
 *
 * `denyWriteRoots` 是落在 cwd **内部**的只读路径（`.git`、跨项目共享目录）。
 * 没有它时 `(allow file-write* (subpath cwd))` 会把它们一起放开：项目嵌套时
 * 共享目录正好在 cwd 里，「只读」就是一句空话。SBPL 是后匹配优先，所以
 * deny 必须排在 allow 之后。
 */
/**
 * macOS 每用户临时目录的可写白名单。
 *
 * macOS 的 `TMPDIR` 是 `/var/folders/.../T/`，`/var` 实际是 `/private/var` 的
 * 软链；sandbox-exec 按真实路径匹配，只放行 `/tmp` 时 Node / CLI 写临时文件、
 * 建 Unix socket 或重定向到临时目录都会 EPERM，真实 Agent 在沙箱里直接跑不起来。
 * `/dev/null` 同理：`(deny file-write*)` 会把写空设备也拦掉，很多 CLI 的标准
 * 做法是把不需要的输出重定向到 `/dev/null`。
 *
 * 只接受绝对 POSIX 路径（跨平台单测 / 错误配置里的盘符路径直接丢弃），并同时
 * 放行 `/var/...` 与 `/private/var/...` 两种写法；转义仍走 SBPL 字符串规则。
 */
function macTempWriteRoots(value) {
  const raw = Array.isArray(value) ? value : value ? [value] : [];
  const out = [];
  const underTemp = (dir) =>
    dir === '/tmp' ||
    dir === '/private/tmp' ||
    dir.startsWith('/var/folders/') ||
    dir.startsWith('/private/var/folders/');
  const add = (dir) => {
    if (typeof dir !== 'string') return;
    const trimmed = dir.trim();
    if (!trimmed || !trimmed.startsWith('/') || /[\u0000\r\n]/.test(trimmed)) return;
    // 归一化 .. 与重复斜杠，避免 TMPDIR 写成 /var/folders/../../Users/x 绕过前缀判断。
    const clean = path.posix.normalize(trimmed).replace(/\/+$/, '');
    if (!clean || !clean.startsWith('/') || /[\u0000\r\n]/.test(clean)) return;
    // 只接受系统临时目录树的路径：TMPDIR 来自父进程环境，若被设成家目录或工作区
    // 父目录，不能顺势把整片目录加进可写白名单。
    if (!underTemp(clean)) return;
    if (!out.includes(clean)) out.push(clean);
    let alias = '';
    if (clean.startsWith('/var/')) alias = `/private${clean}`;
    else if (clean.startsWith('/private/var/')) alias = clean.slice('/private'.length);
    if (alias && underTemp(alias) && !out.includes(alias)) out.push(alias);
  };
  for (const item of raw) add(item);
  return out;
}

function sandboxExecProfile({
  cwd,
  allowNetwork,
  denyWriteRoots = [],
  tempRoots = [],
  readOnlyWorkspace = false,
}) {
  // SBPL 是带引号的字符串字面量：`"` 会闭合字符串、`\` 是它自己的转义符。
  // cwd 来自工作区配置，含这两个字符在 POSIX 上完全合法——不转义就等于
  // 让一个目录名往 profile 里注入任意规则（比如再加一条 (allow file-write*)）。
  const quote = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const quoted = quote(cwd);
  const rules = [
    '(version 1)',
    '(allow default)',
    ...(allowNetwork ? [] : ['(deny network*)']),
    '(deny file-write*)',
    ...(readOnlyWorkspace ? [] : [`(allow file-write* (subpath "${quoted}"))`]),
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/tmp"))',
    ...tempRoots.map((root) => `(allow file-write* (subpath "${quote(root)}"))`),
    '(allow file-write-data (literal "/dev/null"))',
    // 后匹配优先：把 cwd 内本应只读的子树收回来。
    ...denyWriteRoots.map((root) => `(deny file-write* (subpath "${quote(root)}"))`),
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
  // 探测阶段钉下的绝对实路径。为空时**不启动**：让 spawn 退回按名字解析，
  // 等于把「用哪个 bwrap」交给 PATH，而这正是可被伪造的地方。
  mechanismPath = '',
  command,
  args = [],
  cwd,
  allowNetwork = true,
  // 额外的只读挂载：命令行工具自己的安装目录（nvm / setup-node / ~/.local/bin）。
  // 不传的话，非系统安装的 CLI 在沙箱里会「找不到可执行文件」，看起来像沙箱坏了。
  readOnlyRoots = [],
  // macOS 临时目录：默认取 TMPDIR / os.tmpdir()；测试可注入。
  tempDirs = process.env.TMPDIR || os.tmpdir(),
  // true 时工作目录本身也只读（仅保留 /tmp 与系统目录），用于只读规划/改图调用。
  readOnlyWorkspace = false,
} = {}) {
  if (!mechanism || typeof command !== 'string' || !command) return null;
  if (!cwd || typeof cwd !== 'string') return null;
  if (!mechanismPath || !path.isAbsolute(mechanismPath)) return null;
  const list = Array.isArray(args) ? args.map((item) => String(item)) : [];
  const extraRoots = (Array.isArray(readOnlyRoots) ? readOnlyRoots : []).filter(
    (root) => typeof root === 'string' && root && path.isAbsolute(root),
  );

  if (mechanism === 'bwrap') {
    return {
      command: mechanismPath,
      args: bwrapArgs({
        command,
        args: list,
        cwd,
        allowNetwork: allowNetwork !== false,
        readOnlyRoots: extraRoots,
        readOnlyWorkspace: readOnlyWorkspace === true,
      }),
      mechanism,
      // 明确告诉调用方：可写的只有这一个目录（外加沙箱内的 tmpfs /tmp）。
      writableRoots: readOnlyWorkspace === true ? [] : [cwd],
    };
  }
  if (mechanism === 'sandbox-exec') {
    const tempRoots = macTempWriteRoots(tempDirs);
    const writableRoots = [
      ...new Set([...(readOnlyWorkspace === true ? [] : [cwd]), '/tmp', '/private/tmp', ...tempRoots]),
    ];
    return {
      command: mechanismPath,
      args: [
        '-p',
        sandboxExecProfile({
          cwd,
          allowNetwork: allowNetwork !== false,
          // 只有 cwd 的后代需要单独收回；祖先/旁系本来就被「只允许写 cwd」
          // 挡住了，对祖先再加 deny 会反过来把 cwd 也变成只读。
          denyWriteRoots: extraRoots.filter((root) => isWithin(cwd, root)),
          tempRoots,
          readOnlyWorkspace: readOnlyWorkspace === true,
        }),
        command,
        ...list,
      ],
      mechanism,
      writableRoots,
    };
  }
  return null;
}
