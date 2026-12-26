/**
 * 系统级沙箱的能力探测（A-407）。
 *
 * 这一层只回答一个问题：**这台机器上到底有什么能真的限制子进程**。
 *
 * 为什么必须先有它：计划里 A-407 的要求是「限制文件目录 / 限制网络 / 限制子进程 /
 * 资源上限」，同时明写「不得将普通工作目录校验包装成完整沙箱」「不支持某项隔离
 * 能力时明确显示」。Node 标准库本身**不提供**任何系统级隔离：
 *
 * - Windows：Job Object、受限令牌、AppContainer 都要调 Win32 API，标准库够不着，
 *   也没有内置命令行等价物 → 没有可用机制（本机实测）。
 * - Linux：靠外部工具 bwrap / firejail / nsjail（或用户命名空间），存在与否取决于
 *   发行版与是否安装。
 * - macOS：`sandbox-exec` 系统自带（已标记废弃但仍在），能限制文件与网络。
 *
 * 因此「有没有沙箱」是运行时探测出来的事实，不是配置里写的一个光环。探测不到就
 * 如实说没有，让上层拒绝「必须隔离」的任务，而不是悄悄按普通模式跑。
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * 已知机制。`level` 表示它能覆盖的隔离维度：
 * - `filesystem`：能限制可写/可读目录；
 * - `network`：能切断或限制网络；
 * - `process`：能限制子进程派生（Linux 的 PID 命名空间之类）。
 *
 * 只声明「这个工具本身能做什么」，能不能用还要看本机有没有。
 */
export const SANDBOX_MECHANISMS = Object.freeze([
  {
    id: 'bwrap',
    label: 'bubblewrap',
    platforms: ['linux'],
    binary: 'bwrap',
    levels: ['filesystem', 'network', 'process'],
    // 读范围：bwrap 有命名空间，可读目录是白名单；sandbox-exec 只限制写。
    readScope: 'restricted',
    // 只有能生成正确启动参数的机制才算「可用」：探测到了但不知道怎么正确调用，
    // 和没有是同一回事，不能拿它去声称「已隔离」。
    buildable: true,
    note: '不依赖 root 的命名空间沙箱；多数发行版可通过包管理器安装',
  },
  {
    id: 'nsjail',
    label: 'nsjail',
    platforms: ['linux'],
    binary: 'nsjail',
    levels: ['filesystem', 'network', 'process'],
    // nsjail 需要一份配置（protobuf），本批不生成，宁可不选它。
    buildable: false,
    note: '基于命名空间的隔离；需要额外配置，本批不自动生成',
  },
  {
    id: 'firejail',
    label: 'firejail',
    platforms: ['linux'],
    binary: 'firejail',
    levels: ['filesystem', 'network'],
    // setuid 工具的语义差异较大，参数写错会静默不生效——不纳入自动构造。
    buildable: false,
    note: 'setuid 工具；本批不自动生成参数（写错会静默不生效）',
  },
  {
    id: 'sandbox-exec',
    label: 'sandbox-exec',
    platforms: ['darwin'],
    binary: 'sandbox-exec',
    levels: ['filesystem', 'network'],
    // SBPL profile 只 deny 写与网络，读是 allow default：整台机器都可读。
    // 声明清楚，别让界面把「filesystem」读成「读写都受限」。
    readScope: 'unrestricted',
    buildable: true,
    note: 'macOS 自带（已废弃但可用）；用 SBPL profile 限制文件与网络',
  },
]);

/** Windows 上没有任何标准库可达的系统级机制——如实声明，不留一个假的条目。 */
export const WINDOWS_NOTE =
  'Windows 需要 Job Object / AppContainer 等 Win32 API，Node 标准库不可达；' +
  '本项目不为此引入原生依赖，因此 Windows 上系统级沙箱不可用。';

export const WINDOWS_NOTE_EN =
  'Windows needs Win32 APIs such as Job Objects or AppContainer, which Node standard libraries cannot reach; ' +
  'icolink does not add native dependencies for this, so system-level sandboxing is unavailable on Windows.';

/**
 * 在 PATH 里找一个可执行文件。
 *
 * Windows 要试 PATHEXT 的组合；POSIX 直接按名字找并用 X_OK 校验。
 * 注入 `exists` 是为了测试：探测逻辑不该依赖本机装没装那些工具。
 */
export function findBinary(
  binary,
  { platform = process.platform, pathValue = process.env.PATH || '', exists = defaultExists } = {},
) {
  if (!binary) return '';
  // 按**目标平台**的路径规则拼接：测试会在 Windows 上模拟 Linux，
  // 直接用宿主平台的 path.join 会拼出反斜杠，探测结论就跟着错。
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const dirs = String(pathValue)
    .split(platform === 'win32' ? ';' : ':')
    .filter(Boolean);
  const exts =
    platform === 'win32'
      ? [
          '',
          ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT')
            .split(';')
            .filter(Boolean),
        ]
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, binary + ext);
      if (exists(candidate)) return candidate;
    }
  }
  return '';
}

function defaultExists(file) {
  try {
    const info = fs.statSync(file);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') {
      // 不可执行的文件不算命中：PATH 里有同名目录/数据文件是常见的。
      fs.accessSync(file, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 把探测到的路径钉成**实路径 + 可信度**。
 *
 * 为什么不能只留 `findBinary` 的结果：那个路径是按 PATH 顺序拼出来的，
 * 而 `spawn('bwrap')` 会**再按 PATH 解析一次**——探测与启动之间有一次
 * 重新解析，攻击者只要在 PATH 靠前的位置放一个同名脚本就能让「enforced」
 * 变成一句谎话。这里返回绝对实路径，启动时直接用它。
 */

/**
 * 判定一个沙箱二进制能不能当作隔离边界。
 *
 * 威胁模型里攻击者与 icolink 是**同一个 uid**：只要文件属于当前用户，或者
 * 它所在的某一级目录属于当前用户，就能被替换。所以不能只看文件本身，
 * 要沿着实路径逐级检查到 `/`：
 *
 * - 每一级都必须属于 root（`uid === 0`）；
 * - 每一级都不能有组/其他写位（`mode & 0o022`）。
 *
 * 这条判断会有真实的可用性代价，必须如实告知：发行版包（root 所有）与
 * setuid bwrap 能过；`~/.local/bin`、单用户 nix / conda、源码 `make install`
 * 到 home 的会被判不可信——`required` 下直接拒绝启动，`prefer` 下说明原因
 * 按未隔离跑。这正是「enforced 不能是谎话」的代价。
 *
 * Windows 没有 uid 语义（本平台也没有可选机制）：统一按不可信处理，
 * 宁可说「不支持」，也不要给一个查不出属主的「已隔离」。
 */
export function defaultTrust(file, platform = process.platform, statImpl = fs.statSync) {
  if (!file) return { trusted: false, reason: '没有路径' };
  if (platform === 'win32') {
    return { trusted: false, reason: 'Windows 无法校验二进制属主，不能认定可信' };
  }
  let current = file;
  for (let depth = 0; depth < 64; depth += 1) {
    let info;
    try {
      info = statImpl(current);
    } catch {
      return { trusted: false, reason: `无法读取 ${current} 的属性` };
    }
    if (typeof info.uid === 'number' && info.uid !== 0) {
      return { trusted: false, reason: `${current} 的属主不是 root` };
    }
    if ((info.mode & 0o022) !== 0) {
      return { trusted: false, reason: `${current} 对同组或其他用户可写` };
    }
    const parent = path.dirname(current);
    // 只有真的走到根目录，才等于「所有祖先都检查过了」。
    if (parent === current) return { trusted: true, reason: '' };
    current = parent;
  }
  // 64 层还没到根：没检查完就不能说可信。旧实现让循环自然结束然后
  // `return { trusted: true }`——一棵足够深的目录树就能让它 fail-open，
  // 而攻击者可以控制路径深度（`~/.local/share/.../bin/bwrap`）。
  return {
    trusted: false,
    reason: `目录层级超过 64 层仍未到根，无法确认 ${file} 的所有祖先目录`,
  };
}

function resolveBinary(found, { platform = process.platform, trust = defaultTrust } = {}) {
  if (!found) {
    return {
      path: '',
      writableByOthers: false,
      realpathFailed: false,
      trusted: false,
      trustReason: '未找到',
    };
  }
  let resolved = found;
  let realpathFailed = false;
  try {
    resolved = fs.realpathSync(found);
  } catch {
    realpathFailed = true;
  }
  let writableByOthers = false;
  try {
    const info = fs.statSync(resolved);
    // 0o022 = 组写 + 其他写。属主写是正常的（用户自己装的 CLI）。
    writableByOthers = (info.mode & 0o022) !== 0;
  } catch {
    writableByOthers = true;
  }
  let verdict = { trusted: false, reason: '' };
  if (realpathFailed) verdict = { trusted: false, reason: '无法解析实路径' };
  else {
    try {
      verdict = trust(resolved, platform) || { trusted: false, reason: '信任判定没有给出结论' };
    } catch (error) {
      verdict = { trusted: false, reason: `信任判定失败：${error?.message || error}` };
    }
  }
  return {
    path: resolved,
    writableByOthers,
    realpathFailed,
    trusted: verdict.trusted === true,
    trustReason: verdict.reason || '',
  };
}

/**
 * 探测本机的沙箱能力。
 *
 * @returns {{
 *   platform: string,
 *   mechanisms: Array<{id: string, label: string, available: boolean, path: string, levels: string[]}>,
 *   best: string,
 *   levels: string[],
 *   note: string,
 * }}
 */
export function probeSandbox({
  platform = process.platform,
  pathValue = process.env.PATH || '',
  exists = defaultExists,
  trust = defaultTrust,
  // 测试注入：在别的平台上模拟「探测到了某个路径」时，真实 fs 上并不存在
  // 那个文件，realpath 必然失败。允许整段替换路径解析，只为测试用。
  resolve = null,
} = {}) {
  const mechanisms = SANDBOX_MECHANISMS.filter((item) => item.platforms.includes(platform)).map((item) => {
    const found = findBinary(item.binary, { platform, pathValue, exists });
    const resolved =
      typeof resolve === 'function' ? resolve(found) : resolveBinary(found, { platform, trust });
    return {
      id: item.id,
      label: item.label,
      available: Boolean(found),
      buildable: item.buildable === true,
      path: resolved.path,
      // 探测到了路径但拿不到实路径：不可信，按「不可用」对待。
      writableByOthers: resolved.writableByOthers,
      realpathFailed: resolved.realpathFailed,
      // trusted=false 的成因写清楚：界面与 409 的文案都靠它。
      trusted: resolved.trusted,
      trustReason: resolved.trustReason,
      levels: [...item.levels],
      readScope: item.readScope || 'restricted',
      note: item.note,
    };
  });

  // 只有「装了 + 会正确调用 + 二进制可信」才算可用。装了 firejail 但没有可靠
  // 参数构造，或者 bwrap 是从 ~/.local/bin 里找到的（同 uid 可替换），把它当成
  // best 都是在拿安全冒险——UI 说「可用」而 required 却 409，正是那条分歧。
  const best = mechanisms.find((item) => item.available && item.buildable && item.trusted) || null;
  const levels = best ? [...best.levels] : [];
  const unusable = mechanisms.filter((item) => item.available && !item.buildable);
  const untrusted = mechanisms.filter((item) => item.available && item.buildable && !item.trusted);
  let note = '';
  let noteEn = '';
  if (platform === 'win32') {
    note = WINDOWS_NOTE;
    noteEn = WINDOWS_NOTE_EN;
  } else if (!best && untrusted.length) {
    // 装了但不可信：这不是「没装」，用户按提示装第二遍也没用。必须说清
    // 是属主/权限的问题，以及正确的装法（root 所有 + 不可被同组改写）。
    const labels = untrusted.map((item) => item.label).join(' / ');
    note =
      `检测到 ${labels}，但不能作为隔离边界：` +
      `${
        untrusted
          .map((item) => item.trustReason)
          .filter(Boolean)
          .join('；') || '二进制不可信'
      }。` +
      '请安装发行版提供的版本（属主为 root、不可被同组或其他用户改写）。';
    noteEn =
      `Detected ${labels}, but it cannot be used as an isolation boundary: ` +
      'its owner or permissions are not trusted. Install the distribution package ' +
      '(owned by root and not writable by group or others).';
  } else if (!best) {
    const known = mechanisms.map((item) => item.label).join(' / ') || '本平台无已知机制';
    note = `没有可直接使用的沙箱工具（候选：${known}）；安装 bwrap（Linux）或确认 sandbox-exec（macOS）存在后重试。`;
    noteEn = `No sandbox tool is directly usable (candidates: ${known}); install bwrap (Linux) or make sure sandbox-exec (macOS) exists, then retry.`;
  } else if (unusable.length) {
    note = `同时检测到 ${unusable.map((item) => item.label).join(' / ')}，但本批不自动构造它们的参数，未采用。`;
    noteEn = `Also detected ${unusable.map((item) => item.label).join(' / ')}, but this build does not construct their arguments automatically, so they are not used.`;
  } else if (untrusted.length) {
    note = `另有 ${untrusted.map((item) => item.label).join(' / ')} 不可信（${untrusted[0].trustReason}），未采用。`;
    noteEn = `Also found ${untrusted.map((item) => item.label).join(' / ')} untrusted (owner or permissions not trusted), not used.`;
  }

  return {
    platform,
    mechanisms,
    best: best ? best.id : '',
    levels,
    // 当前选用机制的读取范围；没有可用机制时为空，界面按「未知」展示。
    readScope: best ? best.readScope : '',
    note,
    noteEn,
  };
}
