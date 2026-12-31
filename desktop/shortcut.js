/**
 * 写桌面快捷方式（.lnk）。
 *
 * 为什么不自己拼字节：.lnk 里除了 LinkInfo 还必须带一个 LinkTargetIDList
 * （逐级路径的二进制编码）。少了它 Shell 不报错，只认为这个文件「没有关联的
 * 程序」，双击全无反应——这个坑踩过一次。electron 的 shell.writeShortcutLink
 * 底下就是系统的 IShellLink，产出的文件必然合规，所以这件事只能由 Electron
 * 进程来做。
 *
 * 那它为什么在应用里而不是安装脚本里：能被 Electron 起来的进程，只有应用自己。
 * 打包之后 Electron 只认 resources/app，外部再给一个应用目录也不会被加载，
 * 所以「写快捷方式」天生就是应用的一项能力。附带的好处是它成了自修手段——
 * 快捷方式被删了、还指着旧路径、或者整目录搬了家，跑一次
 *
 *   icolink.exe --write-shortcut
 *
 * 就修回来了：不需要 Node，不需要 node_modules，不需要联网。
 *
 * 这个文件不 import electron，只接一个注入的 shell，所以可以直接被 node --test
 * 加载——几处「失败必须当失败」的判断都在这里测。
 */
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

export const SHORTCUT_FLAG = '--write-shortcut';
export const DEFAULT_NAME = 'iColink';
export const DESCRIPTION = 'iColink · 多 AI 协作工作台';

/* 合规的快捷方式带 IDList，正常 700 字节以上。旧版本只写 LinkInfo 的精简版
   大约 300 字节——字节合法但 Shell 不认，所以拿体积当一道粗筛。阈值只在这里
   定义，安装脚本 import 过去用，避免两边各写一个数。 */
export const MIN_BYTES = 512;

/* 名字要拼进文件名，所以把 Windows 的非法文件名字符全挡掉，并额外排除
   `.` / `..`——`--name "..\..\Startup\x"` 能把快捷方式直接种进启动目录。 */
const NAME_PATTERN = /^[^\\/:*?"<>|\x00-\x1f]{1,80}$/;
/* 保留设备名。`CON.lnk` 在 Windows 上不是文件，是控制台设备。 */
const RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * 交给 IShellLink 的那组参数。
 *
 * cwd 取 exe 所在目录。只有打包成品才会被写进快捷方式——纯 electron.exe 不带
 * 应用路径启动时加载的是它自带的默认应用，cwd 救不回来，所以那种快捷方式
 * 干脆不生成（见 scripts/install-shortcut.mjs）。
 */
export function shortcutOptions({ exePath, appRoot }) {
  if (!exePath) throw new Error('缺少可执行文件路径');
  const dir = path.dirname(exePath);
  const options = {
    target: exePath,
    cwd: dir,
    description: DESCRIPTION,
    icon: exePath,
    iconIndex: 0,
  };

  // 有专门的图标就用它，没有就退回 exe 自带的。图标指错路径时 Windows 会
  // 静默显示白纸，比报错更难查，所以这里只做存在性判断，不做任何猜测。
  const ico = appRoot ? path.join(appRoot, 'public', 'icolink.ico') : '';
  if (ico && existsSync(ico)) options.icon = ico;

  return options;
}

export function assertShortcutName(name) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name) || name === '.' || name === '..') {
    throw new Error(`快捷方式名不合法：${JSON.stringify(name)}`);
  }
  // CON / COM1 这类保留设备名会被 Windows 当成设备而不是文件。
  if (RESERVED_NAMES.test(name)) {
    throw new Error(`快捷方式名不能用系统保留名：${name}`);
  }
  return name;
}

/**
 * 落点校验。现在只有一个调用方（桌面目录 + 名字），这两条属于纵深防御：
 *
 * - 后缀必须是 `.lnk`：`'create'` 会覆盖同名文件，写错一次就把别的文件变成快捷方式；
 * - 父目录必须存在：否则 IShellLink 只返回 false，用户看到的是没有信息量的
 *   「系统拒绝了写入」。
 */
function assertLnkPath(lnkPath) {
  if (!lnkPath) throw new Error('缺少快捷方式的目标路径');
  if (path.extname(lnkPath).toLowerCase() !== '.lnk') {
    throw new Error(`快捷方式必须写进 .lnk 文件：${lnkPath}`);
  }
  const dir = path.dirname(lnkPath);
  if (!existsSync(dir)) throw new Error(`目录不存在：${dir}`);
  return lnkPath;
}

/** 写一个快捷方式，返回落盘结果。shell 由调用方注入，便于脱离 Electron 验证。 */
export function writeShortcut({ shell, lnkPath, exePath, appRoot }) {
  assertLnkPath(lnkPath);
  if (!shell || typeof shell.writeShortcutLink !== 'function') {
    throw new Error('当前进程没有 shell.writeShortcutLink，无法写快捷方式');
  }

  const options = shortcutOptions({ exePath, appRoot });

  // 'create' 会覆盖同名文件，避免旧版本残留成一个指错地方的快捷方式。
  // Windows 文件系统大小写不敏感：旧的 icolink.lnk 与新 iColink.lnk 是同一个文件，
  // 直接覆盖不会更新显示大小写；先按目录项精确匹配删掉仅大小写不同的旧名再写。
  try {
    const dir = path.dirname(lnkPath);
    const wanted = path.basename(lnkPath);
    for (const entry of readdirSync(dir)) {
      if (entry !== wanted && entry.toLowerCase() === wanted.toLowerCase()) {
        unlinkSync(path.join(dir, entry));
      }
    }
  } catch {
    /* 目录不可读时交给下面的系统写入报错 */
  }
  let ok = false;
  try {
    ok = shell.writeShortcutLink(lnkPath, 'create', options);
  } catch (error) {
    throw new Error(`写快捷方式出错：${error?.message || error}`);
  }
  if (!ok) throw new Error(`系统拒绝了写入：${lnkPath}`);

  const size = statSync(lnkPath).size;
  if (size < MIN_BYTES) {
    throw new Error(`生成的文件只有 ${size} 字节，不像有效的快捷方式`);
  }
  return { lnkPath, size, target: options.target, options };
}

/**
 * 解析 --name。
 *
 * 只留名字这一个参数是刻意的：这个 CLI 的职责是「把本应用挂到桌面上」，落点由
 * 系统决定（app.getPath('desktop')）。曾经有 `--lnk`（任意落点）和 `--result`
 * （任意结果文件），两者都把自修入口扩成了无校验的覆盖写——为了排查方便加的口子，
 * 结构上就不该留。
 */
export function parseShortcutArgs(argv = []) {
  const index = argv.indexOf('--name');
  if (index === -1) return { name: DEFAULT_NAME };
  const value = argv[index + 1];
  const name = typeof value === 'string' && !value.startsWith('--') ? value : '';
  return { name: name || DEFAULT_NAME };
}
