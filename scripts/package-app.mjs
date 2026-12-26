/**
 * 把 Electron 运行时 + 本应用装成一份可以直接双击的独立目录。
 *
 * 装到哪里：默认 `%LOCALAPPDATA%\Programs\icolink`，也就是用户目录。
 * 以前装在项目里的 `dist/icolink`，结果是**双击起不来**：工作区这棵树被宿主
 * 的进程创建策略管着，从里面启动的可执行文件会被直接掐掉（STATUS_BREAKPOINT，
 * 一行 JS 都没跑到）。同一份二进制拷到用户目录就能正常活，所以位置本身就是
 * 故障点——产物不能再落回项目目录。
 *
 * 为什么不再每次删掉重建：cpSync 一遍 250 MB 的运行时毫无必要，而且重写 exe
 * 会把文件时间、系统对它的缓存判断一起清掉。现在按运行时版本判断，版本没变就
 * 只替换应用自己的那几个目录，exe 原地不动。
 *
 * --out 是能指向任意目录的，而整棵重建要删目录，所以删之前必须确认「这个目录
 * 是本脚本装出来的」。校验放在 assertSafeOut()，别把这条规则散到各处。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_FILES, FINGERPRINT_FILE, computeAppFingerprint } from './app-fingerprint.mjs';
import { EXE_NAME, resolveInstallDir } from './install-layout.mjs';
import { syncInstallNote } from './install-note.mjs';
import { installDirectory } from '../src/transaction.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUNTIME = path.join(ROOT, 'node_modules', 'electron', 'dist');

// 文件清单住在 app-fingerprint 里，打包与指纹共用一份，避免「装了 A、算了 B」。
export { APP_FILES };

/** 运行时里已经改过名的那一个，单独处理，不参与整目录拷贝。 */
const RUNTIME_EXE = 'electron.exe';

/**
 * 随应用一起交付的构建信息文件名。
 *
 * 放在 `resources/app/` 里而不是别处：那一整棵目录会随应用一起被拷走/替换，
 * 信息跟着自己的代码走，不会出现「exe 换了、记录还是上一版」的错位。
 */
const BUILD_INFO_FILE = 'build-info.json';

/** 从 package.json 读一个 devDependency 的真实安装版本（没装就是 null）。 */
function installedVersion(name) {
  try {
    const raw = readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8');
    return JSON.parse(raw).version || null;
  } catch {
    return null;
  }
}

/** 打包时写进交付目录的构建信息。字段都取「事后真的会有人问」的那几个。 */
function buildInfo(fingerprint) {
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  } catch {
    /* 读不到就只留运行时信息，不要让打包因为一份说明文件失败 */
  }
  return {
    name: pkg.name || 'icolink',
    version: pkg.version || '0.0.0',
    // 运行时版本决定了很多行为差异（进程树清理、worker、zlib 限额），
    // 排查「只有某台机器出问题」时第一个要看的往往是它。
    electron: installedVersion('electron'),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dependencies: pkg.dependencies || {},
    devDependencies: pkg.devDependencies || {},
    fingerprint,
    builtAt: new Date().toISOString(),
  };
}

function assertRuntime() {
  if (!existsSync(path.join(RUNTIME, RUNTIME_EXE))) {
    throw new Error(`找不到桌面运行时：${RUNTIME}\n先在项目目录执行 npm install。`);
  }
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}

/**
 * child 是否等于 parent 或位于其下。
 *
 * 不能写成 `!rel.startsWith('..')`：`path.relative(ROOT, ROOT + '\\..foo')` 的结果
 * 是 `..foo`，会被误判成「在外面」，于是项目保护对名字以两个点开头的目录失效。
 * 必须只认 `..` 本身和 `..\` 前缀。
 */
function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 允许在 out 上做删除的前提。
 *
 * --out 是谁都能给的参数，而整棵重建会 rmSync(out, {recursive:true, force:true})。
 * 光有「目录非空」还不够——`--out C:\Users\dev\Documents` 也是非空目录，
 * 少了下面这几道判断，一条手滑的参数就能把文档目录清空。
 */
export function assertSafeOut(out) {
  const target = path.resolve(out);

  if (inside(target, ROOT)) {
    throw new Error(
      `拒绝装到项目目录里：${target}\n` +
        '工作区这棵树受宿主的进程创建策略管制，装在这里的 exe 双击起不来。换一个项目外的目录。',
    );
  }
  if (inside(ROOT, target) || inside(RUNTIME, target)) {
    throw new Error(`拒绝使用 ${target} 作为安装目录：它包含了项目源码或 Electron 运行时。`);
  }

  // 系统目录：连「装在里面」都不允许。默认落点是 %LOCALAPPDATA%\Programs\icolink，
  // 所以这里只对 Windows 自身的目录做「内部也禁止」，AppData 只禁止「就是它本身」。
  const systemDirs = [
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ]
    .filter(Boolean)
    .map((item) => path.resolve(item));
  for (const dir of systemDirs) {
    if (inside(target, dir)) {
      throw new Error(`拒绝使用 ${target} 作为安装目录：它落在系统目录 ${dir} 里。`);
    }
  }

  const userRoots = [process.env.USERPROFILE, process.env.LOCALAPPDATA, process.env.APPDATA]
    .filter(Boolean)
    .map((item) => path.resolve(item));
  if (userRoots.includes(target)) {
    throw new Error(`拒绝使用 ${target} 作为安装目录：它是用户数据根目录本身。`);
  }

  if (!existsSync(target)) return;

  // 空目录可以随便用；非空目录必须带着本脚本留下的双份印记。
  // 只认其中一个是不够的：一个普通仓库只要有 `VERSION` 文件就会被 `version` 撞上，
  // 而 Windows 的文件名不分大小写，撞上的代价是整目录被删。
  if (readdirSync(target).length === 0) return;
  const hasExe = existsSync(path.join(target, EXE_NAME));
  const hasVersion = existsSync(path.join(target, 'version'));
  if (!hasExe || !hasVersion) {
    throw new Error(
      `拒绝清空 ${target}：它不像本脚本装出来的目录` +
        `（需要同时有 ${EXE_NAME} 和 version，实际 ${hasExe ? '只有 exe' : hasVersion ? '只有 version' : '两个都没有'}）。\n` +
        '确认路径没写错；确实想装到那里的话，先手动清空或换一个空目录。',
    );
  }
}

/** 运行时版本变了（升级 Electron）才值得整棵重建，否则沿用已有文件。 */
function runtimeChanged(out) {
  try {
    const want = readFileSync(path.join(RUNTIME, 'version'), 'utf8').trim();
    const have = readFileSync(path.join(out, 'version'), 'utf8').trim();
    return want !== have;
  } catch {
    return true;
  }
}

/**
 * 拷运行时。force 关掉，已存在的文件跳过——这就是「增量」那部分。
 * 目录本身存在时会合并，不会报错。
 */
function copyRuntime(out) {
  for (const entry of readdirSync(RUNTIME, { withFileTypes: true })) {
    if (entry.name === RUNTIME_EXE) continue;
    cpSync(path.join(RUNTIME, entry.name), path.join(out, entry.name), {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  }
}

/**
 * 应用自己的代码整体替换，但先拷到旁路目录再换名。
 *
 * 直接 rmSync(app) 再拷的话，中途失败（磁盘满、被杀毒软件锁住某个 .js、Ctrl+C）
 * 会留下「exe 完整、resources/app 残缺」的安装——而 version 没变，下次增量不会
 * 自愈，双击就是黑屏或直接退出，正好复现这次要修的症状。
 *
 * 换名走 `installDirectory` 的事务日志：即使构建进程在两次 rename 之间被杀，
 * 下一次构建也能按日志把旧目录放回，而不是从「app 不存在」重新猜。
 */
export function installApp(out) {
  const app = path.join(out, 'resources', 'app');
  const stage = `${app}.new-${Date.now()}-${process.pid}`;

  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const item of APP_FILES) {
    cpSync(path.join(ROOT, item), path.join(stage, item), { recursive: true });
  }

  // 指纹必须在换名前写进旁路目录。两个理由：换名成功后 app 天然带着属于自己
  // 的那份指纹；换名失败时旧 app 原样还在，也不会被盖上一个不属于它的值。
  const fingerprint = computeAppFingerprint(stage);
  writeFileSync(path.join(stage, FINGERPRINT_FILE), `${fingerprint}\n`);
  // 构建的「出生证明」：版本、运行时、依赖版本、构建时刻与本次指纹。
  // 没有它时，「我装的到底是哪个版本、绑的是哪个 electron」只能靠翻发行记录猜。
  // 写在指纹算完之后：构建时刻每次都不同，放进指纹会让同一份代码的两次构建
  // 算出两个值，增量更新的判断也就失去意义了。
  writeFileSync(path.join(stage, BUILD_INFO_FILE), `${JSON.stringify(buildInfo(fingerprint), null, 2)}\n`);

  // 校验描述符随事务日志落盘：换名后与崩溃后的下一次构建都按这个指纹复核，
  // 不再依赖本次构建进程里的闭包。
  try {
    installDirectory({
      target: app,
      stage,
      kind: 'install',
      expect: { kind: 'install', fingerprint },
      log: (message) => console.log(`  ${message}`),
    });
  } catch (error) {
    // 换名失败时暂存目录是我造的，得由我收掉，否则下次构建只会换一个名字再来一份。
    // 但只有「正式目录还在」才可以删：旧目录没能放回时，暂存目录可能是唯一的一份
    // 应用代码，留给人工，别拿清理换掉现场。
    if (existsSync(app) && existsSync(stage)) {
      rmSync(stage, { recursive: true, force: true });
    } else if (existsSync(stage)) {
      throw new Error(
        `${error.message}\n暂存目录 ${stage} 与正式目录 ${app} 至少有一个缺了，先按 docs/operations.md「事务恢复」处理，暂时留着这一份。`,
      );
    }
    throw error;
  }
  return { app, fingerprint };
}

/** exe 只在缺失时写入。它在 Windows 上是个 250 MB 的大文件，重写没有收益。 */
function installExe(out) {
  const source = path.join(RUNTIME, RUNTIME_EXE);
  const exe = path.join(out, EXE_NAME);

  let reused = existsSync(exe);
  if (reused) {
    // 体积对不上说明这一份不是本脚本放的（被替换、或者上次拷坏了）。重写。
    // 这不是安全边界（同一用户本来就能改），但它能让「重装一次」真的修好被换掉的 exe。
    try {
      reused = statSync(exe).size === statSync(source).size;
    } catch {
      reused = false;
    }
  }
  if (!reused) cpSync(source, exe);

  // 早期版本会把改名前的 electron.exe 留在目录里，白占 250 MB。
  const stray = path.join(out, RUNTIME_EXE);
  if (existsSync(stray)) rmSync(stray, { force: true });

  return { exe, reused };
}

/** 整棵重建：先把旧目录挪开再建新的，中途失败不至于删到一半。 */
function rebuild(out) {
  if (!existsSync(out)) {
    // 上一次重建崩在「旧目录已改名、新目录还没建」之间：不要在这里删任何东西，
    // `installApp` 的事务日志会把那份旧目录认回来。
    mkdirSync(out, { recursive: true });
    return;
  }
  const old = `${out}.old`;
  // 顺序有讲究：只有当前的 out 还在，清掉上一次残留的 .old 才是安全的。
  // 反过来说，out 已经不在时，.old 很可能是唯一还能启动的一份。
  rmSync(old, { recursive: true, force: true });
  // 目录被占用时这一步就抛，旧目录原样还在，不会留下半残的安装。
  renameSync(out, old);
  try {
    rmSync(old, { recursive: true, force: true });
  } catch {
    // exe 正在跑的时候删不掉（Windows 锁文件）。新安装已经就位，留着不碍事。
    console.log(`  注意：${old} 里有文件被占用，没能删干净，稍后手动删除。`);
  }
  mkdirSync(out, { recursive: true });
}

function main() {
  assertRuntime();

  const out = resolveInstallDir(process.argv);
  assertSafeOut(out);

  const full = runtimeChanged(out);
  if (full) rebuild(out);
  mkdirSync(out, { recursive: true });

  copyRuntime(out);
  const { app, fingerprint } = installApp(out);
  const { exe, reused } = installExe(out);

  // 已装目录的安装说明按当前 package.json 版本同步；旧版脚本生成的会更新，
  // 用户自建说明不动（同步失败不阻断成品重建）。
  try {
    let version = '0.0.0';
    try {
      version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || version;
    } catch {
      /* 版本读不到时不阻断重建 */
    }
    const noteUpdated = syncInstallNote(out, version);
    if (noteUpdated) console.log(`  说明   ${path.join(out, '安装说明.txt')} → ${version}`);
  } catch (error) {
    console.log(`  注意：安装说明同步失败：${error?.message || error}`);
  }

  // 有 resources/app 时 Electron 不会再碰默认应用，留着只是白占空间。
  const fallback = path.join(out, 'resources', 'default_app.asar');
  if (existsSync(fallback)) rmSync(fallback, { force: true });

  const megabytes = Math.round(dirSize(out) / 1024 / 1024);
  console.log('');
  console.log(`  成品   ${exe}`);
  console.log(`  应用   ${app}`);
  console.log(`  体积   ${megabytes} MB`);
  console.log(
    `  方式   ${full ? '重建（运行时版本有变化）' : `增量${reused ? '，exe 沿用' : '，首次写入 exe'}`}`,
  );
  console.log(`  指纹   ${fingerprint.slice(0, 16)}…`);
  console.log('');
  console.log('  接下来执行 npm run shortcut，把桌面快捷方式指过来。');
  console.log('  或者直接用 npm run build 一步做完打包和快捷方式。');
  console.log('  整个目录可以整体拷走，不再依赖 node_modules。');
  console.log('  验证装的是不是当前源码：npm run doctor。');
  console.log('');
}

/** 把文件系统错误翻译成能照着做的动作，而不是一段裸 stack。 */
function report(error) {
  const code = error?.code || '';
  let message = error?.message || String(error);
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    message =
      `装不上：${error.path || '目标目录'} 正被占用。` +
      '先退出正在运行的 icolink（包括后台残留进程），再跑一次 npm run package。';
  } else if (code === 'ENOSPC') {
    message = '装不上：磁盘空间不够。这份成品约 350 MB，清出空间后再试。';
  }
  console.error('');
  console.error(`  ${message}`);
  console.error('');
  process.exitCode = 1;
}

// 被测试 import 时不要真的跑起来：这个脚本会建目录、也会删目录。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    report(error);
  }
}
