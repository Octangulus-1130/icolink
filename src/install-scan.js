/**
 * 全机范围的 Harness 安装线索扫描。
 *
 * 预设里声明的安装根只覆盖常见布局；装在自定义目录（例如联想软件商店的
 * `D:\LenovoSoftstore\Install\WorkBuddy`，或用户自选的盘符目录）里的应用
 * 就找不到。这里在「常见位置都没命中」时，按整机范围找线索：
 *
 *   - 从预设推导两类线索：目录名（WorkBuddy、DeepSeek Harness、Ollama…）
 *     与文件名（codebuddy、codex.exe、dsh、claude…）；
 *   - 从各磁盘根做广度优先遍历：先浅后深，装在顶层的应用目录最先遇到；
 *     只读目录项名称，不读任何文件内容；
 *   - 受时间与目录数双重预算约束，超时即停。异步 fs、周期性让出事件循环，
 *     不阻塞正在流式输出的会话。
 *
 * 扫描只产出候选线索：调用方（registry）按预设的安装布局做存在性校验，
 * 校验通过后与预设安装根命中同等对待（直接锁定为已安装并照常探测版本），
 * 不要求用户二次确认；只有所有来源都没命中时详情页才露出手选安装目录入口。
 * 本模块不导入 registry，避免循环依赖。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 遍历时直接跳过的目录：系统、缓存/依赖与共享目录。
// 后几项（ProgramData / Users / Public / AppData / Packages / WindowsApps）是
// 其他用户可写或放系统/商店容器的位置：既占预算，也不该被自动扫描当成安装根。
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '$recycle.bin',
  'system volume information',
  'windows',
  'winsxs',
  'windowsapps',
  'programdata',
  'users',
  'public',
  'appdata',
  'packages',
  'perflogs',
  'msocache',
  'boot',
  'efi',
  'recovery',
  'config.msi',
  'temp',
  'tmp',
  'cache',
  'code cache',
  'gpucache',
  'crashpad',
  'crashdumps',
  'logs',
  '.cache',
  'proc',
  'sys',
  'dev',
  'run',
  'lost+found',
  'library',
  'system',
  'private',
  'volumes',
  // 用户投放 / 文档 / 云盘目录：下载来的同名可执行文件不是「本机安装」，
  // 自动锁定后会跑探测，不应把这些位置纳入自动发现。
  'downloads',
  'desktop',
  'documents',
  // 常见源码 / 项目容器目录：里面同名目录属于仓库，不是应用安装。
  'projects',
  'repos',
  'repositories',
  'workspace',
  'workspaces',
  'src',
  // macOS：废纸篓、Homebrew 内部目录；.app / .framework 等在命中时单独按包处理。
  '.trash',
  'cellar',
  'caskroom',
]);

/** 跳过目录判断：精确表 + OneDrive 同步目录（如 `OneDrive - Personal`）。 */
function skipScanDir(lower) {
  return SKIP_DIR_NAMES.has(lower) || lower.startsWith('onedrive');
}

// 过于泛化的目录名：就算和预设名称/安装根重名也不该成为扫描线索。
const GENERIC_DIR_NAMES = new Set([
  'contents',
  'resources',
  'bin',
  'local',
  'programs',
  'applications',
  'opt',
  'apps',
  'app',
  'lib',
  'share',
  'versions',
  'current',
  'latest',
  'dist',
  'build',
  'data',
  'config',
  'users',
  'appdata',
  'roaming',
]);

// 入口候选的最后一段若是这些通用文件名，不能作为全盘扫描线索（会命中成千上万个）。
const GENERIC_FILE_NAMES = new Set([
  'cli.js',
  'cli.cjs',
  'cli.mjs',
  'index.js',
  'index.cjs',
  'main.js',
  'app.js',
  'server.js',
  'start.js',
  'run.js',
  'bin',
]);

// 运行时命令本身不是某个 Harness 的专属入口。
const RUNTIME_NAMES = new Set([
  'node',
  'node.exe',
  'node.cmd',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'sh',
  'bash',
  'zsh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'ruby',
  'java',
  'dotnet',
]);

function addHint(map, name, id) {
  const key = String(name || '')
    .trim()
    .toLowerCase();
  if (!key) return;
  const set = map.get(key) || new Set();
  set.add(id);
  map.set(key, set);
}

/**
 * 目录名线索：带 `.app` 的去掉后缀、带前导点的同时收去掉点的写法；
 * 泛化名（Contents / Resources / bin…）一律不收。
 */
function addDirHint(map, raw, id) {
  let name = String(raw || '').trim();
  if (!name) return;
  if (/\.app$/i.test(name)) name = name.slice(0, -4);
  if (!name || /[%{}]/.test(name)) return;
  const add = (value) => {
    const lower = value.toLowerCase();
    if (lower.length < 2 || GENERIC_DIR_NAMES.has(lower)) return;
    addHint(map, lower, id);
  };
  add(name);
  if (name.startsWith('.')) add(name.slice(1));
}

/** 文件名线索：Windows 上给无扩展名的命令名补可执行扩展名变体。 */
function addFileHint(map, raw, id, platform) {
  const name = String(raw || '')
    .trim()
    .split(/[\\/]/)
    .pop();
  if (!name || /[{*%]/.test(name)) return;
  const lower = name.toLowerCase();
  if (lower.length < 2 || GENERIC_FILE_NAMES.has(lower) || RUNTIME_NAMES.has(lower)) return;
  addHint(map, lower, id);
  if (platform === 'win32' && !lower.includes('.')) {
    // 与 path-env 的 windowsExecutableNames 同一组可拉起扩展名；
    // 裸脚本（npm 的 bash 包装）不在其中。
    for (const ext of ['.exe', '.cmd', '.bat', '.com']) addHint(map, `${lower}${ext}`, id);
  }
}

/** 从安装根字符串里取目录名线索：Contents / Resources 这类末尾段往前找 .app 包名。 */
function rootNameHints(value) {
  const segments = String(value || '')
    .split(/[\\/]+/)
    .filter(Boolean);
  let last = segments[segments.length - 1] || '';
  if (GENERIC_DIR_NAMES.has(last.toLowerCase())) {
    for (let i = segments.length - 2; i >= 0; i -= 1) {
      if (/\.app$/i.test(segments[i])) {
        last = segments[i];
        break;
      }
    }
  }
  const out = [];
  if (!last) return out;
  out.push(last);
  if (last.startsWith('.')) out.push(last.slice(1));
  return out;
}

/** 安装根列表 → 目录名线索（按平台过滤：macOS 的 ChatGPT.app 不应成为 Windows 的扫描线索）。 */
function addRootHints(byDirName, preset, id, platform) {
  for (const raw of Array.isArray(preset.installRoots) ? preset.installRoots : []) {
    const item = raw && typeof raw === 'object' ? raw : null;
    if (item && Array.isArray(item.platforms) && !item.platforms.includes(platform)) continue;
    const value = typeof raw === 'string' ? raw : item ? item.path : '';
    if (typeof value !== 'string') continue;
    for (const name of rootNameHints(value)) addDirHint(byDirName, name, id);
  }
}

/** 启动命令模板 → 文件名线索（纯命令名，或 `{root}/DeepSeek Harness.exe` 的最后一段）。 */
function addCommandHints(byFileName, preset, id, platform) {
  const command = typeof preset.command === 'string' ? preset.command.trim() : '';
  if (!command || command === process.execPath) return;
  if (!command.includes('{') && !/[\\/]/.test(command)) {
    addFileHint(byFileName, command, id, platform);
    return;
  }
  if (!command.includes('{root}')) return;
  // `{root}/DeepSeek Harness.exe` 这种模板：取最后一段作为可执行文件名。
  const tail = command.split(/[\\/]/).pop() || '';
  if (!tail.includes('{')) addFileHint(byFileName, tail, id, platform);
}

/** 入口候选列表 → 文件名线索（最后一段；通配段与占位符跳过；按平台过滤）。 */
function addCandidateHints(byFileName, preset, id, platform) {
  for (const raw of Array.isArray(preset.entryCandidates) ? preset.entryCandidates : []) {
    const spec = raw && typeof raw === 'object' ? raw : null;
    if (spec && Array.isArray(spec.platforms) && !spec.platforms.includes(platform)) continue;
    const value = typeof raw === 'string' ? raw : spec ? spec.path : '';
    if (typeof value !== 'string') continue;
    const last = value.split('/').filter(Boolean).pop() || '';
    if (!last || last.includes('*') || last.includes('{')) continue;
    addFileHint(byFileName, last, id, platform);
  }
}

/**
 * 从预设推导扫描线索表。返回两个 Map：小写目录名 / 文件名 → 关联的预设 id 集合。
 * 只在模块加载后算一次；新装预设（PRESETS 变化）时由调用方重建。
 */
export function buildInstallHints(presets, platform = process.platform) {
  const byDirName = new Map();
  const byFileName = new Map();
  for (const preset of Array.isArray(presets) ? presets : []) {
    if (!preset || typeof preset.id !== 'string' || !preset.id) continue;
    const id = preset.id;
    if (typeof preset.name === 'string') addDirHint(byDirName, preset.name, id);
    addDirHint(byDirName, id, id);
    addRootHints(byDirName, preset, id, platform);
    addCommandHints(byFileName, preset, id, platform);
    addCandidateHints(byFileName, preset, id, platform);
  }
  return { byDirName, byFileName };
}

/** 从环境变量 / 家目录 / 工作目录 / cwd 里收集涉及的盘符（如 `C:`、`D:`）。 */
function collectDriveLetters(env, home, cwd) {
  const drives = new Set();
  const addFrom = (value) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z]):[\\/]/g)) {
      drives.add(match[1].toUpperCase());
    }
  };
  const system = String(env.SystemDrive || env.SYSTEMDRIVE || 'C:')
    .replace(/[\\/]+$/, '')
    .replace(/:$/, '')
    .toUpperCase();
  drives.add(system);
  addFrom(home);
  addFrom(cwd);
  for (const value of Object.values(env)) addFrom(value);
  return { system, drives };
}

let fixedDrivesCache = null;
let fixedDrivesAt = 0;
const FIXED_DRIVES_TTL_MS = 5 * 60_000;

/**
 * 查询 Windows 本地固定磁盘的盘符（DriveType = 3）。
 *
 * 扫描根不能直接拿环境变量里出现的所有盘符：映射的网络盘、可移动 U 盘、光驱
 * 都可能被另一个用户 / 外部介质写入同名文件，自动锁定后还会执行探测。只有
 * 本地固定盘才值得自动扫描。异步执行（不阻塞事件循环），使用系统目录下
 * PowerShell 的绝对路径、固定 cwd 与最小环境，避免被项目目录里的同名
 * powershell.exe 劫持或继承父进程凭据。查询失败返回 null，由调用方保守回落。
 */
export function detectFixedDriveLettersAsync({ execFileImpl = execFile } = {}) {
  const injected = execFileImpl !== execFile;
  const now = Date.now();
  if (!injected && fixedDrivesCache && now - fixedDrivesAt < FIXED_DRIVES_TTL_MS) {
    return Promise.resolve(fixedDrivesCache);
  }
  const rawRoot = process.env.SystemRoot || process.env.windir || '';
  const systemRoot = /^[A-Za-z]:[\\/]/.test(rawRoot) ? rawRoot : 'C:\\Windows';
  const systemDrive = /^([A-Za-z]:)/.exec(systemRoot)?.[1] || 'C:';
  const system32 = path.win32.join(systemRoot, 'System32');
  const shellDir = path.win32.join(system32, 'WindowsPowerShell', 'v1.0');
  const executable = path.win32.join(shellDir, 'powershell.exe');
  const env = {
    SystemRoot: systemRoot,
    windir: systemRoot,
    SystemDrive: systemDrive,
    ComSpec: path.win32.join(system32, 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: `${system32};${shellDir}`,
  };
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-CimInstance Win32_LogicalDisk | ForEach-Object { $_.DeviceID + '=' + $_.DriveType }",
  ];
  return new Promise((resolve) => {
    try {
      execFileImpl(
        executable,
        args,
        { encoding: 'utf8', timeout: 2500, windowsHide: true, shell: false, cwd: shellDir, env },
        (error, stdout) => {
          if (error || !stdout) {
            resolve(null);
            return;
          }
          const set = new Set();
          for (const line of String(stdout).split(/\r?\n/)) {
            const match = /^([A-Za-z]):=(\d+)\s*$/.exec(line.trim());
            if (match && match[2] === '3') set.add(match[1].toUpperCase());
          }
          if (!set.size) {
            resolve(null);
            return;
          }
          if (!injected) {
            fixedDrivesCache = set;
            fixedDrivesAt = Date.now();
          }
          resolve(set);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/** 测试 / 调用方传入的盘符集合归一化成大写字母集合；未提供返回 null。 */
function normalizeFixedDrives(value) {
  if (value instanceof Set) {
    const out = new Set();
    for (const item of value) {
      const letter = String(item || '')
        .replace(/[\\/:]+$/g, '')
        .replace(/:+$/g, '')
        .trim()
        .toUpperCase();
      if (/^[A-Z]$/.test(letter)) out.add(letter);
    }
    return out.size ? out : null;
  }
  if (Array.isArray(value)) return normalizeFixedDrives(new Set(value));
  return null;
}

/** 解析 Windows 要扫描的盘符：只保留本地固定盘；查不到类型时只保留系统盘。 */
function resolveWindowsScanDrives({ env, home, cwd, fixedDrives }) {
  const { system, drives } = collectDriveLetters(env || {}, home || '', cwd || '');
  const ordered = [system, ...[...drives].filter((item) => item !== system).sort()];
  let allowed = normalizeFixedDrives(fixedDrives);
  if (!allowed && typeof fixedDrives === 'function') {
    try {
      allowed = normalizeFixedDrives(fixedDrives());
    } catch {
      allowed = null;
    }
  }
  if (allowed) return ordered.filter((letter) => allowed.has(letter));
  // 查不到固定盘类型：宁可少扫，也不把环境变量 / cwd / 家目录里的网络盘当扫描根。
  return ordered.filter((letter) => letter === system);
}

/**
 * 默认扫描根。
 *
 * - Windows：本地固定盘的盘根（系统盘在前，按环境变量 / 家目录 / 工作目录
 *   涉及的盘符排序；不盲探 A–Z，也不扫网络映射盘 / 可移动盘 / 光驱），再加
 *   当前用户目录（扫描盘根时跳过 `Users`，其他用户与 Public 不进遍历）。
 * - macOS / Linux：当前用户目录与常见应用位置（/Applications、/opt、/usr/local）。
 * `exists` 可注入，便于测试不碰真实磁盘；`fixedDrives` 可注入测试用的盘符集合。
 */
export function defaultScanRoots({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  cwd = process.cwd(),
  exists = existsSync,
  fixedDrives,
} = {}) {
  const safeExists = (value) => {
    try {
      return Boolean(exists(value));
    } catch {
      return false;
    }
  };
  const out = [];
  const add = (value) => {
    if (value && !out.includes(value)) out.push(value);
  };
  if (platform === 'win32') {
    const driveLetters = resolveWindowsScanDrives({ env, home, cwd, fixedDrives });
    for (const drive of driveLetters) {
      const root = `${drive}:\\`;
      if (safeExists(root)) add(root);
    }
    // 家目录只在不属于 UNC / 网络路径、且位于已选扫描盘上时加入。
    const homeLetter = /^([A-Za-z]):[\\/]/.exec(String(home || ''))?.[1].toUpperCase();
    if (
      safeExists(home) &&
      !/^[\\/]{2}/.test(String(home || '')) &&
      (!homeLetter || driveLetters.includes(homeLetter))
    ) {
      add(home);
    }
    return out;
  }
  for (const candidate of [home, '/Applications', '/opt', '/usr/local']) {
    if (safeExists(candidate)) add(candidate);
  }
  return out;
}

/** 命中线索时返回对应的预设 id 列表；没命中返回 null。 */
function hitIds(map, lower) {
  const ids = map.get(lower);
  return ids && ids.size ? [...ids] : null;
}

function mapsOf(hints) {
  return {
    dirMap: hints?.byDirName instanceof Map ? hints.byDirName : new Map(),
    fileMap: hints?.byFileName instanceof Map ? hints.byFileName : new Map(),
  };
}

/** 扫描队列的初始项：去重后只收非空字符串根。 */
function seedScanQueue(roots) {
  const queue = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    if (typeof root === 'string' && root && !queue.some((item) => item.dir === root)) {
      queue.push({ dir: root, depth: 0 });
    }
  }
  return queue;
}

/** 去重键：Windows 上路径大小写不敏感。 */
function scanKey(dir, platform) {
  return platform === 'win32' ? dir.toLowerCase() : dir;
}

/** 处理一个条目列表：命中记入 hits，子目录入队；返回是否达到命中上限。 */
function visitEntries(entries, context) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length > context.maxEntriesPerDir) context.capped = true;
  const limit = Math.min(list.length, context.maxEntriesPerDir);
  for (let index = 0; index < limit; index += 1) {
    visitEntry(list[index], context);
    if (context.hits.length >= context.maxHits) return true;
  }
  return false;
}

/** 处理一个目录项：命中线索就记下，是目录就按深度决定是否入队。 */
function visitEntry(entry, context) {
  const { dir, depth, dirMap, fileMap, queue, hits, maxDepth } = context;
  const name = entry && typeof entry.name === 'string' ? entry.name : '';
  if (!name) return;
  const directory = Boolean(entry.isDirectory && entry.isDirectory());
  const file = !directory && Boolean(entry.isFile && entry.isFile());
  if (!directory && !file) return;
  const lower = name.toLowerCase();
  const full = path.join(dir, name);
  // 目录名线索会把 `.app` 后缀去掉（WorkBuddy.app → workbuddy）；条目名本身带
  // `.app`，不按去后缀再查一次的话 macOS 应用包永远命不中目录线索。
  const dirKey = directory && lower.endsWith('.app') ? lower.slice(0, -4) : lower;
  const ids = hitIds(directory ? dirMap : fileMap, dirKey);
  if (ids) {
    hits.push({ kind: directory ? 'dir' : 'file', path: full, name, presetIds: ids });
  }
  if (!directory || depth >= maxDepth || skipScanDir(lower)) return;
  // .app / .framework 等是应用包：包名本身已经是扫描线索，继续深入 Contents /
  // Resources 会迅速吃满 1.8s / 5000 目录预算，还可能命中包内无关同名文件。
  if (/\.(?:app|framework|xcodeproj|xcworkspace|bundle)$/i.test(lower)) return;
  if (queue.length < context.maxQueue) queue.push({ dir: full, depth: depth + 1 });
  else context.capped = true;
}

/**
 * 按线索扫描指定根目录（广度优先、有界）。
 *
 * @returns {Promise<{hits: Array<{kind: 'dir'|'file', path: string, name: string, presetIds: string[]}>, dirsScanned: number, truncated: boolean}>}
 */
export async function scanMachineDirectories({
  roots = null,
  hints = { byDirName: new Map(), byFileName: new Map() },
  platform = process.platform,
  fixedDrives,
  budgetMs = 1800,
  maxDirs = 5000,
  maxDepth = 10,
  maxHits = 200,
  maxEntriesPerDir = 4000,
  now = Date.now,
  readdir = (dir) => fs.promises.readdir(dir, { withFileTypes: true }),
} = {}) {
  let scanRoots = roots;
  if (!Array.isArray(scanRoots)) {
    let drives = fixedDrives;
    if (drives === undefined && platform === 'win32') {
      drives = await detectFixedDriveLettersAsync();
    }
    scanRoots = defaultScanRoots({ platform, fixedDrives: drives });
  }
  const started = now();
  const hits = [];
  const seen = new Set();
  const queue = seedScanQueue(scanRoots);
  const maps = mapsOf(hints);
  const maxQueue = Math.max(maxDirs * 4, 1000);
  let dirsScanned = 0;
  let truncated = false;
  let cursor = 0;

  while (cursor < queue.length) {
    const elapsed = now() - started;
    const exhausted = dirsScanned >= maxDirs || elapsed >= budgetMs || hits.length >= maxHits;
    if (exhausted) {
      truncated = queue.length - cursor > 0 || hits.length >= maxHits;
      break;
    }
    const item = queue[cursor];
    cursor += 1;
    const key = scanKey(item.dir, platform);
    if (seen.has(key)) continue;
    seen.add(key);

    let entries;
    try {
      entries = await readdir(item.dir);
    } catch {
      continue; // 不存在 / 没权限 / 读不了：跳过这一支
    }
    dirsScanned += 1;

    const context = {
      ...maps,
      dir: item.dir,
      depth: item.depth,
      queue,
      hits,
      maxDepth,
      maxHits,
      maxQueue,
      maxEntriesPerDir,
      capped: false,
    };
    visitEntries(entries, context);
    if (context.capped) truncated = true;
    // 每读一批目录就让出一次事件循环：扫描在后台跑，不能把别的请求/流饿死。
    if (dirsScanned % 64 === 0) await new Promise((resolve) => setImmediate(resolve));
  }

  return { hits, dirsScanned, truncated };
}
