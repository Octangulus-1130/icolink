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
  t.after(() => rmSync(parent, { recursive: true, force: true }));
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

test('扫描命中转候选根：目录直接作根，文件沿父目录上溯，盘根与重复项被剔除', () => {
  const driveRoot = path.parse(process.cwd()).root;
  const wbDir = path.join(driveRoot, 'LenovoSoftstore', 'Install', 'WorkBuddy');
  const dshFile = path.join(driveRoot, 'Apps', 'Deepseek Harness', 'DeepSeek Harness.exe');
  const roots = scanRootsFromHits([
    { kind: 'dir', path: wbDir, presetIds: ['workbuddy'] },
    { kind: 'file', path: dshFile, presetIds: ['dsh'] },
    { kind: 'file', path: path.join(driveRoot, 'root-file.exe'), presetIds: ['codex'] },
  ]);
  assert.deepEqual(roots.get('workbuddy'), [path.normalize(wbDir)]);
  const dshRoots = roots.get('dsh') || [];
  assert.ok(dshRoots.includes(path.normalize(path.dirname(dshFile))), '文件命中应包含所在目录');
  assert.ok(
    dshRoots.every((item) => item !== path.parse(item).root),
    '盘根不作为候选根',
  );
  assert.equal(roots.get('codex'), undefined, '只在盘根下的文件不产生候选根');

  const many = scanRootsFromHits(
    Array.from({ length: 12 }, (_, index) => ({
      kind: 'dir',
      path: path.join(driveRoot, `app-${index}`),
      presetIds: ['claude'],
    })),
  );
  assert.equal(many.get('claude').length, 10, '每个预设最多保留 10 个候选根');

  // 精确命中的目录要排在文件命中的父目录链之前（哪怕列在后面）。
  const ordered = scanRootsFromHits([
    {
      kind: 'file',
      path: path.join(driveRoot, 'a', 'b', 'c', 'd', 'e', 'f', 'codebuddy'),
      presetIds: ['workbuddy'],
    },
    { kind: 'dir', path: wbDir, presetIds: ['workbuddy'] },
  ]);
  assert.equal(
    ordered.get('workbuddy')[0],
    path.normalize(wbDir),
    '精确目录命中应排在文件命中的父目录链之前',
  );
});

test('异步探测：扫描命中的候选只做结构校验，不自动执行 --version；手选目录才探测版本', async (t) => {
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
  // 扫描命中是「待确认」候选：不算 detected（不可勾选 / 派活 / 自检 / 登录），
  // 但保留 installSource / resolvedRoot / resolvedEntry 供详情页预填安装目录。
  assert.equal(result.detected, false, '扫描来源未确认前不算已检测');
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.installSource, 'scan');
  assert.equal(result.resolvedCommand, null, '未确认前不给出可执行命令（自检 / 登录 / 派活都被挡住）');
  assert.equal(result.resolvedEntry, entry);
  assert.equal(result.resolvedRoot, versionDir);
  assert.equal(result.probeOk, false);
  assert.equal(result.version, '', '扫描来源不自动跑 --version');
  assert.equal(existsSync(marker), false, '扫描命中的候选不应被自动执行');

  // 同一进程里的同步查询复用扫描缓存：界面显示与派活用的命令一致（同样是待确认）。
  const sync = inspectHarness(cloned, {}, { probe: false });
  assert.equal(sync.detected, false);
  assert.equal(sync.installSource, 'scan');
  assert.equal(sync.resolvedEntry, entry);
  assert.equal(existsSync(marker), false, '同步查询也不执行扫描候选');

  // 扫描来源在确认前也不会通过读帮助 / 模型清单去执行它。
  const help = await readHelpAsync(result, { refresh: true });
  assert.equal(help.ok, false, '扫描来源不应执行 --help');
  const models = await listModels(result, { refresh: true });
  assert.equal(models.source, 'unavailable', '扫描来源不应执行 CLI 读模型清单');
  assert.equal(existsSync(marker), false, '读取帮助 / 模型清单也不应执行扫描候选');

  // 用户显式指定的安装目录没命中时，不回落扫描候选（限定范围，如实报缺失）。
  const emptyDir = path.join(root, 'empty-dir');
  mkdirSync(emptyDir, { recursive: true });
  const limited = inspectHarness({ ...cloned, installDir: emptyDir }, {}, { probe: false });
  assert.equal(limited.detectedByInstall, false);
  assert.equal(limited.installSource, undefined, '指定了安装目录就不再回落到扫描候选');
  assert.equal(limited.missingRoots[0], emptyDir);

  // 用户在详情页手选这个目录后，才按常规探测版本（执行 --version）。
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
  writeFileSync(entry, 'x', 'utf8');
  const plainDir = path.join(root, 'tools', 'claude');
  mkdirSync(plainDir, { recursive: true });
  const exe = path.join(plainDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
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
  assert.equal(wbResult.detected, false, '扫描候选待确认');
  assert.equal(claudeResult.installSource, 'scan', '同轮扫描完成后另一个 Harness 也应重试并命中');
  assert.equal(claudeResult.resolvedEntry, exe);
  assert.equal(claudeResult.detected, false, '扫描候选待确认');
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

test('手选目录里的同名可执行文件若是链接指向目录外，也不被接受', (t) => {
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
