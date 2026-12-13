/**
 * 安装落点只有一份定义，打包脚本和快捷方式脚本共用。
 *
 * 以前两个脚本各写一份 `%LOCALAPPDATA%\Programs\icolink`，`--out` 又只有其中
 * 一个认——于是「装到 D 盘、快捷键却去 C 盘找」这种组合会静默走错分支。
 * 落点规则抽出来，两边就不可能再漂。
 *
 * 为什么不给 `LOCALAPPDATA` 缺失的情况兜一个项目内的默认值：那正好会把成品
 * 装回工作区，而工作区这棵树被宿主的进程创建策略管着，从里面启动的可执行文件
 * 会被直接掐掉（0x80000003）。宁可报错让人显式给 --out，也不要悄悄产出一个
 * 双击起不来的东西。
 *
 * 这里还负责挡住几类「不像安装目录」的路径形态：UNC（会先向远端发一次 SMB 认证，
 * 泄漏 NetNTLM）、`\\?\` 与 `\\.\` 设备前缀（绕开路径归一化）、盘符根（删起来是灾难）。
 */
import path from 'node:path';

export const EXE_NAME = 'icolink.exe';

/** 这台机器上能不能放心把这个字符串当目录用。 */
function assertUsableDir(value, label) {
  if (!path.isAbsolute(value)) {
    throw new Error(`${label} 必须是绝对路径：${value}`);
  }
  // 以两个分隔符开头的一律拒绝：UNC、`\\?\`、`\\.\` 都在其中。
  if (/^[\\/]{2}/.test(value)) {
    throw new Error(`${label} 不能是网络路径或设备路径：${value}`);
  }
  const resolved = path.resolve(value);
  if (path.parse(resolved).root === resolved) {
    throw new Error(`${label} 不能是盘符根：${resolved}`);
  }
  return resolved;
}

/** 默认落点：用户目录，不在项目里。没有可用的 LOCALAPPDATA 就返回空串。 */
export function defaultInstallDir(env = process.env) {
  const base = env.LOCALAPPDATA;
  // 相对路径或 UNC 的 LOCALAPPDATA 一律不认：`spawn` 按 cwd 解析相对路径，
  // 等于把「执行哪个 exe」交给了当前目录。
  if (!base || !path.isAbsolute(base) || /^[\\/]{2}/.test(base)) return '';
  return path.join(base, 'Programs', 'icolink');
}

/**
 * `--out <dir>` 优先，其次默认落点。
 *
 * argv 里 `--out` 后面紧跟另一个开关时视为没给值，避免把 `--out --name x`
 * 里的 `--name` 当成目录名。
 */
export function resolveInstallDir(argv = [], env = process.env) {
  const index = argv.indexOf('--out');
  if (index !== -1) {
    const value = argv[index + 1];
    if (typeof value === 'string' && value && !value.startsWith('--')) {
      return assertUsableDir(value, '--out');
    }
  }
  const fallback = defaultInstallDir(env);
  if (!fallback) {
    throw new Error(
      'LOCALAPPDATA 不可用（未设置、相对路径或网络路径），无法确定安装目录；' +
        '用 --out <绝对目录> 显式指定。',
    );
  }
  return fallback;
}
