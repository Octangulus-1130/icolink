/* 全机安装线索扫描的回归测试。
 *
 * 装的目录不在预设安装根里时（例如软件商店换盘安装），靠「目录名/文件名线索 +
 * 有界广度优先遍历」找出候选。这里钉住四件事：
 *   1. 线索只来自预设、不收泛化名（Contents / cli.js）与运行时命令；
 *   2. 优先目录、跳过缓存/依赖目录、不跟随符号链接；
 *   3. 目录数与命中数上限会让扫描及时停下（不拖死启动）；
 *   4. 默认扫描根只取存在的盘，系统盘在前。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildInstallHints,
  defaultScanRoots,
  detectFixedDriveLettersAsync,
  scanMachineDirectories,
} from '../src/install-scan.js';
import { PRESETS } from '../src/registry.js';

function tempTree(t, prefix = 'icolink-scan-') {
  const dir = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('扫描线索：从预设推导目录名与文件名线索，不收泛化名与运行时名', () => {
  const hints = buildInstallHints(PRESETS, 'win32');
  const dirIds = (name) => [...(hints.byDirName.get(name) || [])];
  assert.ok(dirIds('workbuddy').includes('workbuddy'));
  assert.ok(dirIds('deepseek harness').includes('dsh'));
  assert.ok(dirIds('opencode').includes('opencode'));
  assert.ok(dirIds('.opencode').includes('opencode'), '带点目录名同时收去掉点的写法');
  // 泛化目录名不能成为线索。
  for (const generic of ['contents', 'resources', 'bin', 'programs', 'app', 'appdata']) {
    assert.equal(hints.byDirName.has(generic), false, `不应收录泛化目录名：${generic}`);
  }
  const fileIds = (name) => [...(hints.byFileName.get(name) || [])];
  assert.ok(fileIds('codebuddy').includes('workbuddy'));
  assert.ok(fileIds('codebuddy.exe').includes('workbuddy'), 'Windows 上补可执行扩展名变体');
  assert.ok(fileIds('codex.exe').includes('codex'));
  assert.ok(fileIds('deepseek harness.exe').includes('dsh'));
  assert.equal(hints.byFileName.has('dsh'), false, 'macOS 入口的 dsh 线索不应进入 Windows');
  // 通用入口文件名 / 运行时命令不收。
  assert.equal(hints.byFileName.has('cli.js'), false);
  assert.equal(hints.byFileName.has('node.exe'), false);
  assert.equal(hints.byFileName.has(path.basename(process.execPath).toLowerCase()), false);

  // POSIX 平台不补 .exe 变体（候选里明写的 codex.exe 照收），命令名本身仍在。
  const linuxHints = buildInstallHints(PRESETS, 'linux');
  assert.equal(linuxHints.byFileName.has('claude.exe'), false);
  assert.ok((linuxHints.byFileName.get('claude') || new Set()).has('claude'));
  assert.ok((linuxHints.byFileName.get('codex') || new Set()).has('codex'));
  // macOS 的 dsh 入口候选只在 darwin 产生 dsh 文件线索。
  const darwinHints = buildInstallHints(PRESETS, 'darwin');
  assert.ok((darwinHints.byFileName.get('dsh') || new Set()).has('dsh'));
  assert.equal(linuxHints.byFileName.has('dsh'), false);
});

test('默认扫描根：Windows 只扫本地固定盘 + 用户目录，不盲探全盘符；POSIX 只扫常见位置', () => {
  const fixed = new Set(['C', 'D']);
  const roots = defaultScanRoots({
    platform: 'win32',
    env: { SystemDrive: 'D:', PATH: 'C:\\Windows\\System32' },
    home: '',
    cwd: '',
    exists: (value) => value === 'C:\\' || value === 'D:\\',
    fixedDrives: fixed,
  });
  assert.deepEqual(roots, ['D:\\', 'C:\\'], '系统盘在前；只收环境涉及的盘，不探 Z: 等不存在的盘');
  const withHome = defaultScanRoots({
    platform: 'win32',
    env: { SystemDrive: 'C:' },
    home: 'C:\\Users\\u',
    cwd: 'D:\\work',
    exists: (value) => value === 'C:\\' || value === 'D:\\' || value === 'C:\\Users\\u',
    fixedDrives: fixed,
  });
  assert.deepEqual(withHome, ['C:\\', 'D:\\', 'C:\\Users\\u'], '额外附加当前用户目录');
  // 网络映射盘 / 可移动盘（不在固定盘集合里）即便出现在环境变量里也不扫。
  const filtered = defaultScanRoots({
    platform: 'win32',
    env: { SystemDrive: 'C:', PATH: 'Z:\\tools;C:\\Windows' },
    home: 'C:\\Users\\u',
    cwd: '',
    exists: (value) => value === 'C:\\' || value === 'Z:\\' || value === 'C:\\Users\\u',
    fixedDrives: fixed,
  });
  assert.deepEqual(filtered, ['C:\\', 'C:\\Users\\u'], '不扫非固定盘根');
  // 查不到盘类型（null）时保守回落：只扫系统盘（不扫环境变量 / 家目录里的其它盘）。
  const fallback = defaultScanRoots({
    platform: 'win32',
    env: { SystemDrive: 'C:', PATH: 'Z:\\net' },
    home: 'D:\\Users\\u',
    cwd: '',
    exists: (value) => value === 'C:\\' || value === 'D:\\' || value === 'Z:\\',
    fixedDrives: null,
  });
  assert.deepEqual(fallback, ['C:\\'], '查询失败时只扫系统盘，不扫网络盘 / 其它盘');
  const posix = defaultScanRoots({
    platform: 'darwin',
    home: '/Users/u',
    cwd: '',
    exists: (value) => value === '/' || value === '/Users/u' || value === '/Applications',
  });
  assert.deepEqual(posix, ['/Users/u', '/Applications'], '不再从文件系统根 / 扫起');
});

test('固定盘查询：Windows PowerShell 用绝对路径、固定 cwd 与最小环境，不继承父进程凭据', async () => {
  const prev = process.env.ICOLINK_FIXED_DRIVE_SECRET;
  process.env.ICOLINK_FIXED_DRIVE_SECRET = 'sk-sentinel-fixed-drive';
  let seen = null;
  try {
    const result = await detectFixedDriveLettersAsync({
      execFileImpl: (file, args, options, callback) => {
        seen = { file, args, options };
        callback(null, 'C:=3\r\nZ:=4\r\nY:=2\r\n', '');
      },
    });
    assert.deepEqual([...result], ['C'], '只收 DriveType=3 的本地固定盘');
    assert.equal(path.win32.isAbsolute(seen.file), true, '必须使用 PowerShell 绝对路径');
    assert.match(seen.file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    assert.equal(
      seen.options.cwd,
      path.win32.dirname(seen.file),
      'cwd 固定在 PowerShell 目录，避免被项目目录劫持',
    );
    assert.equal(seen.options.env.ICOLINK_FIXED_DRIVE_SECRET, undefined, '不把父进程敏感环境传给查询子进程');
    assert.equal(seen.options.env.SystemRoot, process.env.SystemRoot || process.env.windir || 'C:\\Windows');
    assert.equal(seen.options.shell, false);
  } finally {
    if (prev === undefined) delete process.env.ICOLINK_FIXED_DRIVE_SECRET;
    else process.env.ICOLINK_FIXED_DRIVE_SECRET = prev;
  }
});

test('全机扫描在临时目录树里找到 WorkBuddy / DSH 的目录与文件线索', async (t) => {
  const root = tempTree(t);
  const versionDir = path.join(root, 'store', 'Install', 'WorkBuddy', 'versions', '5.13.2');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, 'x', 'utf8');
  const dshDir = path.join(root, 'tools', 'Deepseek Harness');
  mkdirSync(dshDir, { recursive: true });
  writeFileSync(path.join(dshDir, 'DeepSeek Harness.exe'), 'x', 'utf8');

  const { hits, dirsScanned, truncated } = await scanMachineDirectories({
    roots: [root],
    hints: buildInstallHints(PRESETS, process.platform),
    budgetMs: 5000,
    maxDirs: 1000,
  });
  assert.equal(truncated, false);
  assert.ok(dirsScanned > 0);
  const appDir = path.join(root, 'store', 'Install', 'WorkBuddy');
  assert.ok(
    hits.some((hit) => hit.kind === 'dir' && hit.presetIds.includes('workbuddy') && hit.path === appDir),
    '应命中 WorkBuddy 应用目录',
  );
  assert.ok(
    hits.some((hit) => hit.kind === 'file' && hit.presetIds.includes('workbuddy') && hit.path === entry),
    '应命中 codebuddy 入口文件',
  );
  assert.ok(
    hits.some((hit) => hit.kind === 'dir' && hit.presetIds.includes('dsh') && hit.path === dshDir),
    '应命中 DeepSeek Harness 目录',
  );
});

test('扫描跳过缓存/依赖目录、不跟随符号链接，并受目录数与命中数上限约束', async (t) => {
  const root = tempTree(t);
  // 跳过目录里的同名目录不算命中。
  mkdirSync(path.join(root, 'cache', 'WorkBuddy'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules', 'WorkBuddy'), { recursive: true });
  // 共享容器目录跳过；Program Files 这类正常应用目录照常命中。
  mkdirSync(path.join(root, 'ProgramData', 'WorkBuddy'), { recursive: true });
  mkdirSync(path.join(root, 'Users', 'WorkBuddy'), { recursive: true });
  mkdirSync(path.join(root, 'AppData', 'WorkBuddy'), { recursive: true });
  const programFilesHit = path.join(root, 'Program Files', 'WorkBuddy');
  mkdirSync(programFilesHit, { recursive: true });
  const deepHit = path.join(root, 'a', 'b', 'WorkBuddy');
  mkdirSync(deepHit, { recursive: true });
  let linkedHit = '';
  if (process.platform !== 'win32') {
    // 链接指向的结构不算命中（符号链接目录不进入遍历）。
    mkdirSync(path.join(root, 'real', 'WorkBuddy'), { recursive: true });
    linkedHit = path.join(root, 'link', 'WorkBuddy');
    symlinkSync(path.join(root, 'real'), path.join(root, 'link'), 'dir');
  }
  const hints = {
    byDirName: new Map([['workbuddy', new Set(['workbuddy'])]]),
    byFileName: new Map(),
  };

  const limited = await scanMachineDirectories({
    roots: [root],
    hints,
    maxDirs: 2,
    budgetMs: 5000,
  });
  assert.equal(limited.truncated, true, '撞到目录数上限应标记截断');
  assert.ok(limited.dirsScanned <= 2);

  const all = await scanMachineDirectories({
    roots: [root],
    hints,
    maxDirs: 100,
    budgetMs: 5000,
  });
  const paths = all.hits.map((hit) => hit.path);
  const relPaths = paths.map((item) => path.relative(root, item));
  assert.ok(!paths.some((item) => item.includes(`${path.sep}cache${path.sep}`)), 'cache 目录应跳过');
  assert.ok(
    !paths.some((item) => item.includes(`${path.sep}node_modules${path.sep}`)),
    'node_modules 应跳过',
  );
  for (const shared of ['ProgramData', 'Users', 'AppData']) {
    assert.ok(
      !relPaths.some((item) => item.split(path.sep)[0] === shared),
      `共享 / 容器目录应跳过：${shared}`,
    );
  }
  // 下载 / 桌面 / 文档 / OneDrive 这些投放目录不参与自动发现。
  for (const drop of [
    path.join('Downloads', 'WorkBuddy'),
    path.join('Desktop', 'WorkBuddy'),
    path.join('Documents', 'WorkBuddy'),
    path.join('OneDrive - Personal', 'WorkBuddy'),
    path.join('projects', 'WorkBuddy'),
    path.join('repos', 'WorkBuddy'),
  ]) {
    mkdirSync(path.join(root, drop), { recursive: true });
  }
  const afterDrops = await scanMachineDirectories({
    roots: [root],
    hints,
    maxDirs: 200,
    budgetMs: 5000,
  });
  const dropPaths = afterDrops.hits.map((hit) => hit.path);
  for (const dirName of ['Downloads', 'Desktop', 'Documents', 'OneDrive - Personal', 'projects', 'repos']) {
    assert.ok(
      !dropPaths.some((item) => item.includes(`${path.sep}${dirName}${path.sep}`)),
      `投放目录应跳过：${dirName}`,
    );
  }
  assert.ok(paths.includes(programFilesHit), 'Program Files 下的应用目录应命中');
  assert.ok(paths.includes(deepHit), '深层目录也能命中');
  if (linkedHit) assert.ok(!paths.includes(linkedHit), '不跟随符号链接目录');

  const capped = await scanMachineDirectories({
    roots: [root],
    hints,
    maxHits: 1,
    budgetMs: 5000,
    maxDirs: 100,
  });
  assert.equal(capped.hits.length, 1);
  assert.equal(capped.truncated, true);

  // 单目录条目上限同样要标截断（root 有多个条目，maxEntriesPerDir: 1 只看一个）。
  const entryCapped = await scanMachineDirectories({
    roots: [root],
    hints,
    maxEntriesPerDir: 1,
    budgetMs: 5000,
    maxDirs: 100,
  });
  assert.equal(entryCapped.truncated, true);
});

test('读不到的目录被跳过而不是抛错', async () => {
  const missing = path.join(os.tmpdir(), 'icolink-scan-definitely-missing-9f3a');
  const result = await scanMachineDirectories({
    roots: [missing],
    hints: { byDirName: new Map([['x', new Set(['p'])]]) },
    budgetMs: 1000,
  });
  assert.deepEqual(result, { hits: [], dirsScanned: 0, truncated: false });
});
