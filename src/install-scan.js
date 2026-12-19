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
 * 扫描只产出候选线索，**不**把命中的东西直接当成本地安装：调用方
 * （registry）按预设的安装布局做存在性校验，命中只标成「待确认」候选，
 * 不自动执行 `--version` / `--help` / 模型清单（用户在详情页保存该目录
 * 确认后才按常规探测）。本模块不导入 registry，避免循环依赖。
 */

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
]);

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

/** 安装根列表 → 目录名线索。 */
function addRootHints(byDirName, preset, id) {
  for (const raw of Array.isArray(preset.installRoots) ? preset.installRoots : []) {
    const value = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.path : '';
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

/** 入口候选列表 → 文件名线索（最后一段；通配段与占位符跳过）。 */
function addCandidateHints(byFileName, preset, id, platform) {
  for (const raw of Array.isArray(preset.entryCandidates) ? preset.entryCandidates : []) {
    const value = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.path : '';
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
    addRootHints(byDirName, preset, id);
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

/**
 * 默认扫描根。
 *
 * - Windows：系统盘 + 环境变量 / 家目录 / 工作目录涉及的盘根（存在才收），
 *   再加当前用户目录（扫描盘根时跳过 `Users`，其他用户与 Public 不进遍历）。
 *   不去盲探 A–Z 全部盘符：断开的网络映射盘会让同步路径检查卡住主线程。
 * - macOS / Linux：当前用户目录与常见应用位置（/Applications、/opt、/usr/local）。
 * `exists` 可注入，便于测试不碰真实磁盘。
 */
export function defaultScanRoots({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  cwd = process.cwd(),
  exists = existsSync,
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
    const { system, drives } = collectDriveLetters(env || {}, home || '', cwd || '');
    const ordered = [system, ...[...drives].filter((item) => item !== system).sort()];
    for (const drive of ordered) {
      const root = `${drive}:\\`;
      if (safeExists(root)) add(root);
    }
    if (safeExists(home)) add(home);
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
  const ids = hitIds(directory ? dirMap : fileMap, lower);
  if (ids) {
    hits.push({ kind: directory ? 'dir' : 'file', path: full, name, presetIds: ids });
  }
  if (!directory || depth >= maxDepth || SKIP_DIR_NAMES.has(lower)) return;
  if (queue.length < context.maxQueue) queue.push({ dir: full, depth: depth + 1 });
  else context.capped = true;
}

/**
 * 按线索扫描指定根目录（广度优先、有界）。
 *
 * @returns {Promise<{hits: Array<{kind: 'dir'|'file', path: string, name: string, presetIds: string[]}>, dirsScanned: number, truncated: boolean}>}
 */
export async function scanMachineDirectories({
  roots = defaultScanRoots(),
  hints = { byDirName: new Map(), byFileName: new Map() },
  platform = process.platform,
  budgetMs = 1800,
  maxDirs = 5000,
  maxDepth = 10,
  maxHits = 200,
  maxEntriesPerDir = 4000,
  now = Date.now,
  readdir = (dir) => fs.promises.readdir(dir, { withFileTypes: true }),
} = {}) {
  const started = now();
  const hits = [];
  const seen = new Set();
  const queue = seedScanQueue(roots);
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
