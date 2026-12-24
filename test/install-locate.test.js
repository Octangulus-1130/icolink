/* 安装位置兜底的回归测试：不写死个人机器路径、用户手选安装目录、全机扫描。
 *
 * 预设的安装根只覆盖公开分发包的常见位置；装在别处（例如软件商店换盘安装）
 * 需要两条通用兜底：① 用户可在详情页指定安装目录；② 常见位置都没命中时
 * 扫一次整机线索。这里钉住 preset 声明的安装根不含个人机器路径，以及这两条
 * 兜底在版本化布局、普通 CLI 与扫描命中上的解析结果。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PRESETS,
  clearDetectCache,
  inspectHarness,
  inspectHarnessAsync,
  readHelpAsync,
  scanRootsFromHits,
} from '../src/registry.js';
import { listModels } from '../src/models.js';

test('内置预设的安装根不含个人机器专用路径（D:/Apps 之类）', () => {
  for (const preset of PRESETS) {
    for (const raw of preset.installRoots || []) {
      const value = typeof raw === 'string' ? raw : raw.path;
      assert.doesNotMatch(
        String(value),
        /^[A-Za-z]:[\\/]Apps([\\/]|$)/i,
        `${preset.id} 不应写死本机路径：${value}`,
      );
    }
  }
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const wbRoots = wb.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(!wbRoots.includes('D:/Apps/workbuddy'));
  assert.ok(wbRoots.includes('%LOCALAPPDATA%/Programs/WorkBuddy'));
  const dsh = PRESETS.find((item) => item.id === 'dsh');
  const dshRoots = dsh.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(
    !dshRoots.some((value) => /^[A-Za-z]:[\\/]Apps([\\/]|$)/i.test(value)),
    '不再包含个人机器专用的 D:/Apps 路径',
  );
});

test('用户手选的安装目录命中版本化布局（选应用根或上一级都能找到），失败时列出该目录', (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'icolink-userdir-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const root = path.join(parent, 'WorkBuddy');
  const versionDir = path.join(root, 'versions', '5.13.2');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, 'x', 'utf8');
  const wb = PRESETS.find((item) => item.id === 'workbuddy');

  for (const chosen of [root, parent]) {
    const result = inspectHarness({ ...wb, installDir: chosen }, {}, { probe: false });
    assert.equal(result.detectedByInstall, true, `选 ${chosen} 应能找到安装`);
    assert.equal(result.resolvedEntry, entry);
    assert.equal(result.resolvedRoot, versionDir);
    assert.equal(result.args[0], entry);
    assert.ok(result.args.includes('{prompt}'));
  }

  const missingDir = path.join(parent, 'no-such-dir');
  const miss = inspectHarness({ ...wb, installDir: missingDir }, {}, { probe: false });
  assert.equal(miss.detectedByInstall, false);
  assert.equal(miss.missingRoots[0], missingDir);
  assert.match(miss.missingHint, /没有在这些位置找到安装/);
});

test('普通 CLI 预设选安装目录后直接找到可执行文件，模板不冻结绝对路径', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-plaindir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const exeName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  const exe = path.join(dir, exeName);
  writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(exe, 0o755);
  const claude = PRESETS.find((item) => item.id === 'claude');
  const result = inspectHarness({ ...claude, installDir: dir }, {}, { probe: false });
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.resolvedEntry, exe);
  assert.equal(result.command, exe);
  assert.equal(result.commandTemplate, 'claude', '模板保持预设命令，保存时不会把绝对路径固化成覆盖');
  assert.equal(result.resolvedRoot, dir);
  assert.deepEqual(result.args, ['-p', '{prompt}']);
});

test('扫描命中转候选根：只收目录命中，忽略文件命中，盘根与重复项被剔除', () => {
  const driveRoot = path.parse(process.cwd()).root;
  const wbDir = path.join(driveRoot, 'LenovoSoftstore', 'Install', 'WorkBuddy');
  const dshFile = path.join(driveRoot, 'Apps', 'Deepseek Harness', 'DeepSeek Harness.exe');
  const roots = scanRootsFromHits([
    { kind: 'dir', path: wbDir, presetIds: ['workbuddy'] },
    { kind: 'file', path: dshFile, presetIds: ['dsh'] },
    { kind: 'file', path: path.join(driveRoot, 'root-file.exe'), presetIds: ['codex'] },
  ]);
  assert.deepEqual(roots.get('workbuddy'), [path.normalize(wbDir)]);
  assert.equal(roots.get('dsh'), undefined, '文件命中不再沿父目录上溯成候选根');
  assert.equal(roots.get('codex'), undefined, '只在盘根下的文件不产生候选根');

  const many = scanRootsFromHits(
    Array.from({ length: 12 }, (_, index) => ({
      kind: 'dir',
      path: path.join(driveRoot, `app-${index}`),
      presetIds: ['claude'],
    })),
  );
  assert.equal(many.get('claude').length, 10, '每个预设最多保留 10 个候选根');

  // 盘根自身不当安装根；重复目录去重。
  const filtered = scanRootsFromHits([
    { kind: 'dir', path: driveRoot, presetIds: ['claude'] },
    { kind: 'dir', path: wbDir, presetIds: ['workbuddy'] },
    { kind: 'dir', path: wbDir, presetIds: ['workbuddy'] },
  ]);
  assert.equal(filtered.get('claude'), undefined, '盘根不作为候选根');
  assert.deepEqual(filtered.get('workbuddy'), [path.normalize(wbDir)]);
});

test('异步探测：扫描命中的安装直接锁定并照常探测版本，不要求用户二次确认；手选目录仍优先', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-scanint-'));
  t.after(() => {
    clearDetectCache();
    rmSync(root, { recursive: true, force: true });
  });
  clearDetectCache();
  const versionDir = path.join(root, 'store', 'Install', 'WorkBuddy', 'versions', '7.0.0');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  const marker = path.join(path.dirname(entry), 'probe-ran');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('workbuddy 7.0.0');\n`;
  writeFileSync(entry, script, 'utf8');
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  // 合并后的预设：静态安装根在当前平台一个都不命中，只能靠扫描线索找到临时根。
  const cloned = { ...wb, installRoots: [], baseCommand: wb.command, baseArgs: wb.args };
  const result = await inspectHarnessAsync(cloned, { secrets: {}, scanRoots: [root] });
  // 扫描命中直接锁定为已安装（detected=true、可勾选 / 派活 / 自检 / 登录），
  // 与预设安装根命中同等对待，不需要用户再去详情页保存确认。
  assert.equal(result.detected, true, '扫描来源校验通过后直接算已检测');
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.installSource, 'scan');
  assert.equal(
    result.resolvedCommand,
    process.execPath,
    '锁定后直接给出可执行命令（WorkBuddy 用宿主 node 跑入口脚本）',
  );
  assert.equal(result.resolvedEntry, entry);
  assert.equal(result.resolvedRoot, versionDir);
  assert.equal(result.probeOk, true);
  assert.equal(result.version, 'workbuddy 7.0.0', '扫描命中的安装照常跑 --version 探测');
  assert.equal(existsSync(marker), true, '扫描命中的安装会按常规流程探测');

  // 同一进程里的同步查询复用扫描缓存：界面显示与派活用的命令一致。
  const sync = inspectHarness(cloned, {}, { probe: false });
  assert.equal(sync.detected, true);
  assert.equal(sync.installSource, 'scan');
  assert.equal(sync.resolvedCommand, process.execPath);
  assert.equal(sync.resolvedEntry, entry);

  // 扫描来源不再被各种「待确认」闸门拦住：读帮助 / 模型清单照常执行它。
  const help = await readHelpAsync(result, { refresh: true });
  assert.equal(help.ok, true, '扫描来源应照常执行 --help');
  const models = await listModels(result, { refresh: true });
  assert.notEqual(models.source, 'unavailable', '扫描来源应照常读取模型清单');

  // 用户显式指定的安装目录没命中时，不回落扫描候选（限定范围，如实报缺失）。
  const emptyDir = path.join(root, 'empty-dir');
  mkdirSync(emptyDir, { recursive: true });
  const limited = inspectHarness({ ...cloned, installDir: emptyDir }, {}, { probe: false });
  assert.equal(limited.detectedByInstall, false);
  assert.equal(limited.installSource, undefined, '指定了安装目录就不再回落到扫描候选');
  assert.equal(limited.missingRoots[0], emptyDir);

  // 用户显式手选目录命中时来源记为 user，同样按常规探测版本。
  const appDir = path.join(root, 'store', 'Install', 'WorkBuddy');
  const chosen = await inspectHarnessAsync({ ...cloned, installDir: appDir }, { secrets: {} });
  assert.equal(chosen.detected, true);
  assert.equal(chosen.installSource, 'user');
  assert.equal(chosen.version, 'workbuddy 7.0.0');
  assert.equal(existsSync(marker), true, '手选目录会按常规探测版本');
});

test('并发探测：一个 Harness 完成的扫描结果也让同轮其它 Harness 用上（不漏重试）', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-scanrace-'));
  t.after(() => {
    clearDetectCache();
    rmSync(root, { recursive: true, force: true });
  });
  clearDetectCache();
  const versionDir = path.join(root, 'apps', 'WorkBuddy', 'versions', '1.0.0');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "console.log('workbuddy 1.0.0');\n", 'utf8');
  const plainDir = path.join(root, 'tools', 'claude');
  mkdirSync(plainDir, { recursive: true });
  const exe = path.join(plainDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  writeFileSync(
    exe,
    process.platform === 'win32' ? '@echo off\r\necho claude 1.0.0\r\n' : '#!/bin/sh\necho claude 1.0.0\n',
    'utf8',
  );
  if (process.platform !== 'win32') chmodSync(exe, 0o755);
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const claude = PRESETS.find((item) => item.id === 'claude');
  const context = { secrets: {}, scanRoots: [root] };
  const [wbResult, claudeResult] = await Promise.all([
    inspectHarnessAsync({ ...wb, installRoots: [], baseCommand: wb.command, baseArgs: wb.args }, context),
    inspectHarnessAsync(claude, context),
  ]);
  assert.equal(wbResult.installSource, 'scan');
  assert.equal(wbResult.resolvedEntry, entry);
  assert.equal(wbResult.detected, true, '扫描命中自动锁定');
  assert.equal(wbResult.probeOk, true);
  assert.equal(claudeResult.installSource, 'scan', '同轮扫描完成后另一个 Harness 也应重试并命中');
  assert.equal(claudeResult.resolvedEntry, exe);
  assert.equal(claudeResult.detected, true, '扫描命中自动锁定');
  assert.equal(claudeResult.probeOk, true);
});

test('扫描锁定收紧：--version 失败的命中不算已安装；任意目录里的同名文件不被自动锁定', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-scantrust-'));
  t.after(() => {
    clearDetectCache();
    rmSync(root, { recursive: true, force: true });
  });
  clearDetectCache();
  const claude = PRESETS.find((item) => item.id === 'claude');
  const exeName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  const makeExe = (dir, content) => {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, exeName);
    writeFileSync(file, content, 'utf8');
    if (process.platform !== 'win32') chmodSync(file, 0o755);
    return file;
  };
  const okBody =
    process.platform === 'win32' ? '@echo off\r\necho claude 9.9.9\r\n' : '#!/bin/sh\necho claude 9.9.9\n';
  const badBody = process.platform === 'win32' ? '@echo off\r\nexit /b 1\r\n' : '#!/bin/sh\nexit 1\n';

  // 1) 不可信目录（例如项目 / 插件缓存目录）里的同名可执行文件：即使能跑通也不自动锁定。
  const pluginDir = path.join(root, 'proj', '.plugins', '.appserver');
  const pluginExe = makeExe(pluginDir, okBody);
  makeExe(path.join(root, 'proj', 'bin'), okBody);
  const context = { secrets: {}, scanRoots: [root] };
  const untrusted = await inspectHarnessAsync({ ...claude, installRoots: [] }, context);
  assert.equal(untrusted.detected, false, '任意目录里的同名文件不算本机安装');
  assert.notEqual(untrusted.resolvedEntry, pluginExe);

  // 2) 可信安装目录名（目录名等于命令名）里的同名可执行文件，但 --version 失败：不算锁定。
  const trustedDir = path.join(root, 'apps', 'claude');
  const trustedBad = makeExe(trustedDir, badBody);
  clearDetectCache();
  const failedProbe = await inspectHarnessAsync({ ...claude, installRoots: [] }, context);
  assert.equal(failedProbe.installSource, 'scan');
  assert.equal(failedProbe.resolvedEntry, trustedBad);
  assert.equal(failedProbe.detected, false, '--version 未通过的扫描命中不锁定');

  // 同一进程里 probe:false（MCP 列表路径）复用失败的探测缓存，也不能算已安装。
  const syncAfterFail = inspectHarness({ ...claude, installRoots: [] }, {}, { probe: false });
  assert.equal(syncAfterFail.detected, false, 'probe:false 不能绕过扫描来源的 --version 门槛');
  // 读模型清单也不能执行未通过探测 / 未检测到的 CLI。
  const modelsMarker = path.join(root, 'models-ran');
  const modelsScript = path.join(root, 'models-probe.js');
  writeFileSync(
    modelsScript,
    `require('node:fs').writeFileSync(${JSON.stringify(modelsMarker)}, 'x'); console.log('m1');\n`,
    'utf8',
  );
  const blockedModels = await listModels(
    {
      ...claude,
      detected: false,
      resolvedCommand: process.execPath,
      command: process.execPath,
      args: [modelsScript],
      modelsFrom: {
        via: 'lines',
        args: [modelsScript],
        linePattern: /^(.+)$/,
        skipLines: 0,
        fallback: [],
      },
    },
    { refresh: true },
  );
  assert.equal(blockedModels.source, 'unavailable', '未检测到的候选不执行模型清单命令');
  assert.equal(existsSync(modelsMarker), false, '模型清单探测脚本不应被拉起');

  // 3) 同一个可信目录里的同名可执行文件，--version 通过：直接锁定。
  writeFileSync(trustedBad, okBody, 'utf8');
  clearDetectCache();
  const locked = await inspectHarnessAsync({ ...claude, installRoots: [] }, context);
  assert.equal(locked.installSource, 'scan');
  assert.equal(locked.detected, true);
  assert.equal(locked.probeOk, true);
  assert.equal(locked.version, 'claude 9.9.9');
});

test('用户手选目录里的符号链接目录不参与查找（不越出所选目录）', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-userlink-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-userlink-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const versionDir = path.join(outside, 'versions', '5.13.2');
  const entry = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, 'x', 'utf8');
  symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = inspectHarness({ ...wb, installDir: dir }, {}, { probe: false });
  assert.equal(result.detectedByInstall, false, '手选目录里的链接不应被跟随去别处找安装');
});

test('手选目录内的链接段不能把布局入口引到所选目录之外', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-linkseg-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-linkseg-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const entry = path.join(outside, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, 'x', 'utf8');
  symlinkSync(outside, path.join(dir, 'resources'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = inspectHarness({ ...wb, installDir: dir }, {}, { probe: false });
  assert.equal(result.detectedByInstall, false, '链接段不应把入口引到所选目录外');
});

test('布局入口在根内但启动命令链接指向根外时不接受（command 也要 containment，路径含花括号也一样）', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-cmdlink-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-cmdlink-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  // 祖先目录名里合法地包含花括号：不能用「路径含 {x} 就当未填占位符」跳过校验。
  const appDir = path.join(dir, '{a}', 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'entry.js'), 'x', 'utf8');
  writeFileSync(path.join(outside, 'runner'), 'x', 'utf8');
  const link = path.join(appDir, 'bin');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const preset = {
    id: 'tmp',
    name: 'Tmp',
    command: '{root}/bin/runner',
    args: ['{prompt}'],
    promptTransport: 'argv',
    versionArgs: ['--version'],
    installRoots: [],
    entryCandidates: ['entry.js'],
  };
  const result = inspectHarness({ ...preset, installDir: appDir }, {}, { probe: false });
  assert.equal(result.detectedByInstall, false, 'command 链接越出安装目录时不应被接受');
});

test('安装目录路径含字面 {root} / {entry} 时不参与布局，不能被占位符混淆绕过', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-brace-'));
  t.after(() => {
    clearDetectCache();
    rmSync(root, { recursive: true, force: true });
  });
  const claude = PRESETS.find((item) => item.id === 'claude');
  const exeName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  const okBody =
    process.platform === 'win32' ? '@echo off\r\necho claude 9.9.9\r\n' : '#!/bin/sh\necho claude 9.9.9\n';
  for (const token of ['{entry}', '{root}']) {
    const dir = path.join(root, token, 'claude');
    mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, exeName);
    writeFileSync(exe, okBody, 'utf8');
    if (process.platform !== 'win32') chmodSync(exe, 0o755);
    clearDetectCache();
    const result = await inspectHarnessAsync(
      { ...claude, installRoots: [] },
      { secrets: {}, scanRoots: [root] },
    );
    assert.equal(result.detected, false, `含字面 ${token} 的安装目录不应被自动锁定`);
  }
});

test('用户手选目录里的同名可执行文件若是链接指向目录外，也不被接受', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-plainlink-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-plainlink-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const target = path.join(outside, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  writeFileSync(target, '#!/bin/sh\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(target, 0o755);
  const linkName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  try {
    symlinkSync(target, path.join(dir, linkName), 'file');
  } catch {
    // Windows 没有文件符号链接权限：环境不支持时跳过（标成 skip 而不是静默通过）。
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }
  const claude = PRESETS.find((item) => item.id === 'claude');
  const result = inspectHarness({ ...claude, installDir: dir }, {}, { probe: false });
  assert.equal(result.detectedByInstall, false, 'plain 入口的链接也不能越出所选目录');
});
