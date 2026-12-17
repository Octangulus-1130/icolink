/**
 * 生成图标与桌面快捷方式。
 *
 * 图标：.ico 格式是定长结构，手写比引入图片库更省事，像素也完全可控。
 *
 * 快捷方式：不手拼字节。曾试过只写 LinkInfo 的精简版 .lnk，字节层面完全合法、
 * 解析器也能读回路径，但 Windows 的 Shell 执行时不认——它还要一个 LinkTargetIDList
 * （逐级路径的二进制编码），缺了就当成「没有关联程序的文件」，双击毫无反应。
 * 这段结构没必要自己复刻，交给 Electron 的 shell.writeShortcutLink（底下是系统
 * IShellLink）写，产出的文件必然合规。
 *
 * 而「用 Electron 起来的那一方」只能是应用自己：打包之后 Electron 只认
 * resources/app，外部再指定一个应用目录不会被加载。所以写快捷方式的逻辑住在
 * desktop/shortcut.js，本脚本只负责生成图标、挑出已安装的成品、把
 * --write-shortcut 传给它，最后按它回报的结果验收。
 *
 * 为什么不拿 node_modules 里的 electron.exe 兜底：那样写出来的快捷方式目标不带
 * 应用路径，双击加载的是 Electron 自带的默认应用，而且指的还是工作区这棵树——
 * 它会被宿主的进程创建策略掐掉。没有成品就报错，不产出一个看着成功、双击无反应
 * 的假货。
 *
 * 用法：node scripts/install-shortcut.mjs [--name icolink] [--out <安装目录>]
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertShortcutName, MIN_BYTES } from '../desktop/shortcut.js';
import { EXE_NAME, resolveInstallDir } from './install-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ICON = path.join(ROOT, 'public', 'icolink.ico');

/* 子进程只是写一个文件，30 秒还不结束就不是「慢」，而是它没听懂参数
   （旧版成品会把 --write-shortcut 当成普通启动，开窗后永不退出）。 */
const WRITE_TIMEOUT_MS = 30_000;

/**
 * 挑出能跑 --write-shortcut 的成品。
 *
 * exists / stat 注入进来是为了能在测试里摆出「装了 / 没装 / 是个链接」几种局面，
 * 不必真的建目录。软链接与目录一律不认：那是「执行了别处的东西」的经典入口。
 */
export function resolveRunner({ installDir, exists = existsSync, stat = lstatSync }) {
  if (!installDir) return null;
  const exe = path.join(installDir, EXE_NAME);
  if (!exists(exe)) return null;

  const info = stat(exe);
  if (!info || !info.isFile() || info.isSymbolicLink()) return null;

  // 成品布局固定：应用在 resources/app，图标在它下面的 public/ 里。
  return { exe, installDir, appRoot: path.join(installDir, 'resources', 'app') };
}

/* ── 一、画图标 ─────────────────────────────────────────── */

const SIZE = 32;
const SS = 4; // 每个像素 4×4 超采样，边缘才不会锯齿

const BLUE_TOP = [0x0a, 0x6c, 0xd6];
const BLUE_BOTTOM = [0x00, 0x45, 0x8f];
const WHITE = [0xff, 0xff, 0xff];

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function insideDisc(x, y, cx, cy, r) {
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIconPixels() {
  // 一个中心节点向三方广播，比三个并排的点更像「编排」。
  // 枢纽要做得比连线明显粗，否则小尺寸下会糊成一个 Y 字。
  // 三臂不取正上方，否则轮廓会读成火箭。
  const center = { cx: 16, cy: 16, r: 3.4 };
  const distance = 10.6;
  const satellites = [0, 120, 240].map((deg) => {
    const rad = (deg * Math.PI) / 180;
    return {
      cx: center.cx + Math.cos(rad) * distance,
      cy: center.cy + Math.sin(rad) * distance,
      r: 2.9,
    };
  });

  // 自下而上存 BGRA，符合 ICO 里 BMP 的排列。
  const rows = [];
  for (let y = SIZE - 1; y >= 0; y -= 1) {
    const row = Buffer.alloc(SIZE * 4);
    for (let x = 0; x < SIZE; x += 1) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (insideRoundRect(px, py, 0.5, 0.5, 31.5, 31.5, 7)) bg += 1;
          const onLink = satellites.some(
            (n) => distToSegment(px, py, center.cx, center.cy, n.cx, n.cy) <= 0.8,
          );
          const onNode =
            satellites.some((n) => insideDisc(px, py, n.cx, n.cy, n.r)) ||
            insideDisc(px, py, center.cx, center.cy, center.r);
          if (onLink || onNode) fg += 1;
        }
      }
      const total = SS * SS;
      const bgCov = bg / total;
      const fgCov = Math.min(fg / total, bgCov);
      const mix = bgCov > 0 ? fgCov / bgCov : 0;
      const gradient = y / (SIZE - 1);
      const offset = x * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const base = BLUE_TOP[channel] * (1 - gradient) + BLUE_BOTTOM[channel] * gradient;
        // BGRA 的通道顺序与 RGB 相反，所以第 2 通道写进 offset+0。
        const value = Math.round(base * (1 - mix) + WHITE[channel] * mix);
        row[offset + (2 - channel)] = value;
      }
      row[offset + 3] = Math.round(bgCov * 255);
    }
    rows.push(row);
  }
  return Buffer.concat(rows);
}

function buildIco() {
  const xor = renderIconPixels();
  const andMask = Buffer.alloc((SIZE / 8) * SIZE); // 32 位色靠 alpha，掩码留空

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(SIZE, 4); // biWidth
  header.writeInt32LE(SIZE * 2, 8); // biHeight = XOR + AND
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression = BI_RGB

  const image = Buffer.concat([header, xor, andMask]);

  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // type = icon
  dir.writeUInt16LE(1, 4); // count

  const entry = Buffer.alloc(16);
  entry[0] = SIZE;
  entry[1] = SIZE;
  entry[2] = 0; // 调色板颜色数
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bitCount
  entry.writeUInt32LE(image.length, 8);
  entry.writeUInt32LE(6 + 16, 12);

  return Buffer.concat([dir, entry, image]);
}

/* ── 二、让成品自己写快捷方式 ───────────────────────────── */

function runWriter(runner, name) {
  const env = { ...process.env };
  // 这两个变量会把 exe 退化成纯 Node，拿不到 shell API。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  return new Promise((resolve, reject) => {
    const child = spawn(runner.exe, ['--write-shortcut', '--name', name], {
      env,
      // cwd 放在安装目录。继承项目目录会让子进程的 DLL 搜索路径指向源码树。
      cwd: runner.installDir,
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });

    let out = '';
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });

    timer = setTimeout(() => {
      child.kill();
      finish(
        new Error(
          `等了 ${WRITE_TIMEOUT_MS / 1000} 秒还没结束。这个成品可能不认识 --write-shortcut` +
            '（旧版本会把参数当成普通启动，开窗后不退出），先 npm run package 重装一份。',
        ),
      );
    }, WRITE_TIMEOUT_MS);

    child.on('error', finish);
    child.on('exit', (code, signal) => {
      if (code === 0) finish(null, out);
      else finish(new Error(`写快捷方式失败：退出码 ${code}${signal ? `（${signal}）` : ''}`));
    });
  });
}

/** 成品在 stdout 上回报一行 JSON；从后往前找，前面可能混着别的输出。 */
function parsePayload(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      /* 不是 JSON 就继续往前找 */
    }
  }
  return null;
}

/**
 * 按成品回报的 JSON 验收。
 *
 * 关键是校验 target：只看「文件存在、体积够」是挡不住「合法但指错地方」的
 * ——正是这次故障的同型问题，一个 2250 字节的废快捷方式能满分通过。
 */
function verify(runner, payload) {
  if (!payload) {
    throw new Error(
      '成品没有回报结果，可能是不认识 --write-shortcut 的旧版本。先 npm run package 重装一份。',
    );
  }

  if (!payload.ok) throw new Error(`写快捷方式失败：${payload.error || '成品没有给出原因'}`);
  if (path.resolve(payload.target) !== path.resolve(runner.exe)) {
    throw new Error(`快捷方式指向 ${payload.target}，但成品在 ${runner.exe}——这次不算成功。`);
  }
  if (!payload.lnkPath || !existsSync(payload.lnkPath)) {
    throw new Error(`成品说写好了，但磁盘上没有 ${payload.lnkPath || '(没有回报路径)'}`);
  }
  if (path.extname(payload.lnkPath).toLowerCase() !== '.lnk') {
    throw new Error(`成品回报的落点不是 .lnk：${payload.lnkPath}`);
  }

  const info = lstatSync(payload.lnkPath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`${payload.lnkPath} 不是普通文件，不认这个结果`);
  }
  if (info.size < MIN_BYTES) {
    throw new Error(`${payload.lnkPath} 只有 ${info.size} 字节，不像有效的快捷方式`);
  }
  return { lnkPath: payload.lnkPath, target: payload.target, size: info.size };
}

/* ── 三、落盘与验收 ─────────────────────────────────────── */

async function main() {
  const nameIndex = process.argv.indexOf('--name');
  const name = nameIndex !== -1 && process.argv[nameIndex + 1] ? process.argv[nameIndex + 1] : 'icolink';

  // 自己先校验一遍，不把「名字合法」这件事寄托在子进程上：万一那个成品是旧的
  // 或者被替换过，这边仍然要挡住。
  assertShortcutName(name);

  const installDir = resolveInstallDir(process.argv);
  const runner = resolveRunner({ installDir });
  if (!runner) {
    throw new Error(
      `没找到成品：${path.join(installDir, EXE_NAME)}\n先执行 npm run package 装一份，再来写快捷方式。`,
    );
  }

  const ico = buildIco();
  writeFileSync(ICON, ico);

  // 成品的图标是打包时随 public/ 一起拷进去的。这里重生成了一遍，就顺手同步
  // 过去，否则快捷方式会指着一个旧图标，改设计之后永远不生效。
  const installedIcon = path.join(runner.appRoot, 'public', 'icolink.ico');
  if (existsSync(path.dirname(installedIcon))) copyFileSync(ICON, installedIcon);

  console.log('');
  console.log(`  写入方   ${runner.exe}`);

  const output = await runWriter(runner, name);
  const done = verify(runner, parsePayload(output));

  console.log(`  图标     ${ICON}（${ico.length} 字节）`);
  console.log(`  快捷方式 ${done.lnkPath}（${done.size} 字节）`);
  console.log(`  目标     ${done.target}`);
  console.log('');
  console.log('  双击桌面快捷方式即可以应用窗口启动；关闭窗口会收进系统托盘继续运行，');
  console.log('  真正退出请右键托盘图标选「退出 icolink」。');
  console.log('  以后快捷方式被删或指错地方，直接跑 icolink.exe --write-shortcut 就能修回来。');
  console.log('');
}

function report(error) {
  console.error('');
  console.error(`  ${error?.message || error}`);
  console.error('');
  process.exitCode = 1;
}

// 被测试 import 时不要真的跑起来。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(report);
}
