/* 安装布局与权限模式的回归测试。
 *
 * 这两件事都属于「装完之后什么都没报错，但功能就是不工作」的类型：
 *   - 版本化布局改了目录层级，entry 拼不出来只会在跑的时候报 MODULE_NOT_FOUND，
 *     界面上仍显示「已安装」；
 *   - 权限模式换错，AI 就只能在工作目录里打转，输出里一句「Access is denied」
 *     容易被当成模型自己不肯干。
 * 所以这里把路径解析和参数替换分别钉住。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PRESETS,
  applyPermission,
  authSourceFor,
  authStatusFor,
  credentialConflictDetail,
  credentialConflictKeys,
  inspectHarness,
  probeVersion,
  readCredentialRefs,
  runAsNodeEnv,
} from '../src/registry.js';

/** 造一棵假的安装树；relFile 为相对安装根的入口文件路径。 */
function fakeInstall(relFile) {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-inst-'));
  const entry = path.join(root, ...relFile.split('/'));
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, '#!/usr/bin/env node\n', 'utf8');
  return { root, entry, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** 探针参数刻意不含 {entry}：这里只验证路径解析，不想真的去执行假入口。 */
function presetFor(root) {
  return {
    id: 'tmp',
    command: process.execPath,
    installRoots: [root],
    entryCandidates: ['resources/cli/bin/tool'],
    args: ['{entry}', '--version'],
    probeArgs: ['--version'],
  };
}

test('平铺布局仍然能命中（老安装不能被版本化改造带坏）', () => {
  const { root, entry, done } = fakeInstall('resources/cli/bin/tool');
  try {
    const result = inspectHarness(presetFor(root));
    assert.equal(result.detectedByInstall, true);
    assert.equal(result.resolvedEntry, entry);
    assert.equal(result.resolvedRoot, root);
  } finally {
    done();
  }
});

test('版本化布局能在 versions/<版本>/ 下找到入口', () => {
  const { root, entry, done } = fakeInstall('versions/5.12.3/resources/cli/bin/tool');
  try {
    const result = inspectHarness(presetFor(root));
    assert.equal(result.detectedByInstall, true);
    assert.equal(result.resolvedEntry, entry);
    // resolvedRoot 要指向版本目录本身，否则 {root}/xxx 这类模板照样拼错。
    assert.equal(result.resolvedRoot, path.join(root, 'versions', '5.12.3'));
  } finally {
    done();
  }
});

test('多个版本并存时取版本号最大的那个，不按目录列表顺序', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-inst-'));
  try {
    // 先建 5.9.2 再建 5.12.3：目录顺序等于创建顺序，
    // 按 readdir 原样取会选到 5.9.2，正是要防的那类错。
    for (const ver of ['5.9.2', '5.12.3']) {
      const entry = path.join(root, 'versions', ver, 'resources/cli/bin/tool');
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, '#!/usr/bin/env node\n', 'utf8');
    }
    const result = inspectHarness(presetFor(root));
    assert.equal(result.detectedByInstall, true);
    assert.equal(result.resolvedRoot, path.join(root, 'versions', '5.12.3'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('两个位置都没有时如实报告未安装，不编一个路径出来', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-inst-'));
  try {
    const result = inspectHarness(presetFor(root));
    assert.equal(result.detectedByInstall, false);
    assert.equal(result.resolvedEntry, undefined);
    // C-10：英文界面按稳定 code + 根目录列表拼句，不再查含真实路径的中文整句。
    assert.equal(result.missingCode, 'harness_install_missing');
    assert.deepEqual(result.missingRoots, [root]);
    assert.match(result.missingHint, /没有在这些位置找到安装/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const SPEC = { flag: '--permission-mode', safe: 'acceptEdits', full: 'bypassPermissions' };
const ARGS = ['x', '-p', '{prompt}', '--permission-mode', 'acceptEdits'];

test('完全访问关着时参数就是预设原值', () => {
  assert.deepEqual(applyPermission(ARGS, SPEC, false), ARGS);
});

test('完全访问打开时换成 bypassPermissions', () => {
  const out = applyPermission(ARGS, SPEC, true);
  assert.equal(out[out.indexOf('--permission-mode') + 1], 'bypassPermissions');
  // 其余参数一位都不能动，否则会把 {prompt} 之类的位置挤错。
  assert.equal(out.length, ARGS.length);
  assert.equal(out[1], '-p');
  assert.equal(out[2], '{prompt}');
});

test('参数里没有权限开关时：关着不动，开着补回去', () => {
  const bare = ['x', '-p', '{prompt}'];
  assert.deepEqual(applyPermission(bare, SPEC, false), bare);
  const filled = applyPermission(bare, SPEC, true);
  // 补在 {prompt} 之前而不是末尾：dsh 那类 `headless <flags> <task…>` 的命令行
  // 里，任务之后的开关会被当成任务文本，权限等于没开。
  assert.deepEqual(filled, ['x', '-p', '--permission-mode', 'bypassPermissions', '{prompt}']);
});

test('不传 spec 时原样返回，不能因为缺声明就崩掉', () => {
  assert.deepEqual(applyPermission(ARGS, null, true), ARGS);
});

/* 读模型清单曾经漏掉 ELECTRON_RUN_AS_NODE：自检和跑任务都记得加，只有它忘了。
   打包后命令就是 icolink.exe 本体，不加这个开关只会拉起第二个实例、输出空白，
   界面上一直显示「没读到模型清单」。这条把补丁的适用条件钉死。 */

const WIN_RUNTIME = { electron: true, execPath: 'C://Apps//icolink//icolink.exe', isWin: true };

test('Electron 下用宿主本体当命令：必须显式进 node 模式', () => {
  const env = runAsNodeEnv('C://Apps//icolink//icolink.exe', {}, WIN_RUNTIME);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('Windows 路径大小写不同也算同一个可执行文件', () => {
  const env = runAsNodeEnv('c://apps//ICOLINK//icolink.EXE', {}, WIN_RUNTIME);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('换成真正的 CLI 或纯 node 运行时：不要乱塞这个变量', () => {
  assert.equal(runAsNodeEnv('codebuddy', {}, WIN_RUNTIME).ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(
    runAsNodeEnv('C://Apps//icolink//icolink.exe', {}, { ...WIN_RUNTIME, electron: false })
      .ELECTRON_RUN_AS_NODE,
    undefined,
  );
});

test('原有环境变量要原样带走，不能被补丁覆盖掉', () => {
  const env = runAsNodeEnv(
    'C://Apps//icolink//icolink.exe',
    { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' },
    WIN_RUNTIME,
  );
  assert.equal(env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

/* ── dsh 凭据一致性（本次 Invalid token 事故的回归）────────── */

function writeRefs(dir, lines) {
  const file = path.join(dir, '.credentials.yaml');
  writeFileSync(
    file,
    [
      'version: 1',
      'records:',
      '  x:',
      '    kind: grant',
      'refs:',
      ...lines.map((line) => `  ${line}`),
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

function dshHarness(file) {
  return {
    auth: {
      mode: 'env',
      envKeys: ['DEEPSEEK_API_KEY'],
      credentialRefs: { file, keys: ['DEEPSEEK_API_KEY', 'WESTLAKE_API_KEY'] },
    },
  };
}

test('dsh 凭据：两条引用指向不同密钥时判为冲突', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-old', 'WESTLAKE_API_KEY: sk-new']);

  const harness = dshHarness(file);
  assert.equal(authStatusFor(harness, {}), 'conflict');
  assert.match(credentialConflictDetail(harness, {}), /指向不同的密钥/);
  assert.deepEqual(credentialConflictKeys(harness), ['DEEPSEEK_API_KEY', 'WESTLAKE_API_KEY']);
});

test('dsh 凭据：设置里的密钥与库不同不算冲突（两条独立通道）', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-file', 'WESTLAKE_API_KEY: sk-file']);

  const harness = dshHarness(file);
  // 用官方 key 配设置、库里留学校 key 是合法组合；把它判成冲突等于逼用户换 key。
  assert.equal(authStatusFor(harness, { DEEPSEEK_API_KEY: 'sk-official' }), 'ready');
  assert.equal(credentialConflictDetail(harness, { DEEPSEEK_API_KEY: 'sk-official' }), '');
});

test('dsh 凭据：引用一致且与设置一致时就绪；读不到文件时回落到原判断', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-same', 'WESTLAKE_API_KEY: sk-same']);

  const harness = dshHarness(file);
  assert.equal(authStatusFor(harness, { DEEPSEEK_API_KEY: 'sk-same' }), 'ready');
  assert.equal(credentialConflictDetail(harness, { DEEPSEEK_API_KEY: 'sk-same' }), '');
  assert.deepEqual(credentialConflictKeys(harness), []);

  const missing = dshHarness(path.join(dir, 'nope.yaml'));
  assert.equal(authStatusFor(missing, { DEEPSEEK_API_KEY: 'sk-any' }), 'ready');
});

test('dsh 凭据：refs 段只读到自己的键，不会吃进后面的顶层配置', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.credentials.yaml');
  const lines = ['refs:', '  DEEPSEEK_API_KEY: sk-a', 'other:', '  DEEPSEEK_API_KEY: sk-b', ''];
  writeFileSync(file, lines.join(String.fromCharCode(10)), 'utf8');
  const refs = readCredentialRefs(file, ['DEEPSEEK_API_KEY']);
  assert.equal(refs.DEEPSEEK_API_KEY, 'sk-a');
});

/*
 * 契约测试：只要一个 Harness 接受自定义接口地址，就必须说明这个地址
 * 「怎么进到 CLI」。上一版的 dsh 事故就是只声明了环境变量，而它实际用的
 * provider 不读那个变量——界面上填了、运行时不生效。
 */
test('每个接受自定义接口地址的 Harness 都声明了生效方式', () => {
  const withUrl = PRESETS.filter((preset) => preset.baseUrlEnv);
  assert.ok(withUrl.length >= 3, '至少 claude / workbuddy / dsh 三个');
  for (const preset of withUrl) {
    assert.ok(
      ['env', 'provider-overlay'].includes(preset.baseUrlVia),
      `${preset.id} 缺少 baseUrlVia：新加接口地址时必须说明它是环境变量还是写进 provider`,
    );
    if (preset.baseUrlVia === 'provider-overlay') {
      assert.ok(
        preset.modelPatch?.providerFrom,
        `${preset.id} 声明了 provider-overlay，但没有 modelPatch.providerFrom，地址写不进去`,
      );
    }
  }
});

test('声明了 provider-overlay 的 Harness 必须有地址字段', () => {
  for (const preset of PRESETS.filter((item) => item.baseUrlVia === 'provider-overlay')) {
    assert.ok(preset.baseUrlEnv, `${preset.id} 没有 baseUrlEnv，界面不会有地址输入框`);
  }
});

/* ── macOS 安装布局与漏检回归 ─────────────────────────────── */

test('入口候选对象可覆盖本布局的 command/args/probeArgs/helpArgs，并填好占位符', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-mac-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'Resources', 'runtime', 'cli', 'bin', 'dsh');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, '#!/bin/sh\n', 'utf8');
  const preset = {
    id: 'tmp',
    command: '{root}/DeepSeek Harness.exe',
    installRoots: [{ path: root, platforms: [process.platform] }],
    entryCandidates: [
      'resources/app/dsh/missing-cli.js',
      {
        path: 'Resources/runtime/cli/bin/dsh',
        platforms: [process.platform],
        command: '{entry}',
        args: ['headless', '{prompt}'],
        probeArgs: ['--version'],
        versionArgs: ['--version'],
        helpArgs: ['headless', '--help'],
      },
    ],
    args: ['--expose-internals', '{entry}', 'headless', '--json', '{prompt}'],
    probeArgs: ['--expose-internals', '{entry}', '--version'],
  };
  const result = inspectHarness(preset, {}, { probe: false });
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.resolvedEntry, entry);
  assert.equal(result.command, entry, '启动器布局的命令是入口脚本本身');
  assert.deepEqual(result.args, ['headless', '{prompt}']);
  assert.deepEqual(result.probeArgs, ['--version']);
  assert.deepEqual(result.helpArgs, ['headless', '--help']);
  assert.equal(result.commandTemplate, '{entry}');
  assert.deepEqual(result.argTemplate, ['headless', '{prompt}']);
});

test('平台过滤：非当前平台的安装根与入口候选都不参与检测', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-plat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'Resources', 'app', 'cli.js');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, '#!/bin/sh\n', 'utf8');
  const wrongRoot = inspectHarness(
    {
      id: 'tmp',
      command: '{entry}',
      installRoots: [{ path: root, platforms: ['__never__'] }],
      entryCandidates: ['Resources/app/cli.js'],
      args: ['{prompt}'],
    },
    {},
    { probe: false },
  );
  assert.equal(wrongRoot.detectedByInstall, false);
  assert.equal(wrongRoot.detected, false);
  const wrongEntry = inspectHarness(
    {
      id: 'tmp',
      command: '{entry}',
      installRoots: [root],
      entryCandidates: [{ path: 'Resources/app/cli.js', platforms: ['__never__'] }],
      args: ['{prompt}'],
    },
    {},
    { probe: false },
  );
  assert.equal(wrongEntry.detectedByInstall, false);
  assert.equal(wrongEntry.detected, false);
});

test('用户显式覆盖的命令/参数优先于布局默认值，但模板仍是布局默认', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-ovr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'Resources', 'runtime', 'cli', 'bin', 'dsh');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, '#!/bin/sh\n', 'utf8');
  const result = inspectHarness(
    {
      id: 'tmp',
      command: 'custom-command',
      baseCommand: '{root}/DeepSeek Harness.exe',
      commandOverridden: true,
      args: ['custom-arg', '{prompt}'],
      baseArgs: ['headless', '{prompt}'],
      argsOverridden: true,
      installRoots: [root],
      entryCandidates: [
        {
          path: 'Resources/runtime/cli/bin/dsh',
          platforms: [process.platform],
          command: '{entry}',
          args: ['headless', '{prompt}'],
        },
      ],
      probeArgs: ['--version'],
    },
    {},
    { probe: false },
  );
  assert.equal(result.command, 'custom-command');
  assert.deepEqual(result.args, ['custom-arg', '{prompt}']);
  assert.equal(result.commandTemplate, '{entry}', '模板保持布局默认，供恢复默认/展示');
  assert.deepEqual(result.argTemplate, ['headless', '{prompt}']);
});

test('安装根缺失时，command=process.execPath 的预设（WorkBuddy 型）不能误判为已检测', () => {
  const missingRoot = path.join(tmpdir(), 'icolink-no-such-install-dir');
  const result = inspectHarness(
    {
      id: 'tmp',
      command: process.execPath,
      installRoots: [missingRoot],
      entryCandidates: ['resources/app.asar.unpacked/cli/bin/codebuddy'],
      args: ['{entry}', '--version'],
      probeArgs: ['{entry}', '--version'],
    },
    {},
    { probe: false },
  );
  assert.equal(result.detectedByInstall, false);
  assert.equal(result.detected, false, 'args 里还留着 {entry}，不能因为宿主 exe 存在就算已安装');
  assert.equal(result.probeOk, false);
});

test('内置预设声明了 macOS 的安装位置与入口', () => {
  const wb = PRESETS.find((item) => item.id === 'workbuddy');
  const wbRoots = wb.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(wbRoots.includes('/Applications/WorkBuddy.app/Contents'));
  assert.ok(wbRoots.includes('~/Applications/WorkBuddy.app/Contents'));
  assert.ok(wbRoots.includes('/Applications/WorkBuddy AI.app/Contents'));
  assert.ok(
    wb.entryCandidates.some(
      (item) =>
        (typeof item === 'string' ? item : item.path) === 'Resources/app.asar.unpacked/cli/bin/codebuddy',
    ),
  );

  const dsh = PRESETS.find((item) => item.id === 'dsh');
  const dshRoots = dsh.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(dshRoots.includes('/Applications/DeepSeek Harness.app/Contents'));
  const launcher = dsh.entryCandidates.find(
    (item) => typeof item === 'object' && item.path === 'Resources/runtime/cli/bin/dsh',
  );
  assert.ok(launcher, 'DSH 应通过 App 自带的 runtime/cli/bin/dsh 启动器检测 macOS 安装');
  assert.equal(launcher.command, '{entry}');
  assert.deepEqual(launcher.args, ['headless', '{prompt}']);
});

/* ── 通配入口（桌面版动态目录）与 Windows 桌面版 Codex 回归 ─────────────── */

test('入口候选的通配段能找到 bin/<哈希>/codex.exe，多个匹配取最近修改的文件', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-glob-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldEntry = path.join(root, 'bin', 'aaaa1111', 'codex.exe');
  const newEntry = path.join(root, 'bin', 'bbbb2222', 'codex.exe');
  const other = path.join(root, 'bin', 'cccc3333', 'rg.exe');
  for (const file of [oldEntry, newEntry, other]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'x', 'utf8');
  }
  const now = Date.now() / 1000;
  utimesSync(oldEntry, now - 3600, now - 3600);
  utimesSync(newEntry, now, now);
  const preset = {
    id: 'tmp',
    command: 'codex',
    args: ['exec', '{prompt}'],
    installRoots: [root],
    entryCandidates: [
      {
        path: 'bin/*/codex.exe',
        platforms: [process.platform],
        command: '{entry}',
        args: ['exec', '{prompt}'],
      },
    ],
  };
  const result = inspectHarness(preset, {}, { probe: false });
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.resolvedEntry, newEntry, '两个哈希目录都有入口时取最近修改的那份');
  assert.equal(result.command, newEntry);
  assert.equal(result.commandTemplate, '{entry}');
  assert.deepEqual(result.args, ['exec', '{prompt}']);
});

test('通配段只在一段内匹配，不跨目录；没有匹配时如实报告未安装', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-glob2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deep = path.join(root, 'bin', 'a', 'b', 'codex.exe');
  mkdirSync(path.dirname(deep), { recursive: true });
  writeFileSync(deep, 'x', 'utf8');
  const preset = {
    id: 'tmp',
    command: 'codex',
    args: ['exec', '{prompt}'],
    installRoots: [root],
    entryCandidates: [{ path: 'bin/*/codex.exe', platforms: [process.platform] }],
  };
  const result = inspectHarness(preset, {}, { probe: false });
  assert.equal(result.detectedByInstall, false, 'bin/*/codex.exe 不能匹配到 bin/a/b/ 下更深层的路径');
  assert.equal(result.resolvedEntry, undefined);
});

test('安装根缺失不阻断普通命令探测，检测成功后不再带「没有找到安装」的说明', () => {
  const missingRoot = path.join(tmpdir(), 'icolink-no-such-codex-root');
  const result = inspectHarness(
    {
      id: 'tmp',
      command: process.execPath,
      installRoots: [missingRoot],
      entryCandidates: [
        {
          path: 'bin/*/codex.exe',
          platforms: [process.platform],
          command: '{entry}',
          args: ['exec', '{prompt}'],
        },
      ],
      args: ['exec', '{prompt}'],
    },
    {},
    { probe: false },
  );
  assert.equal(result.detectedByInstall, false);
  assert.equal(result.detected, true, '命令本身能解析时仍应判定为已检测');
  assert.equal(result.missingHint, undefined);
  assert.equal(result.missingCode, undefined);
  assert.equal(result.missingRoots, undefined);
});

test('内置预设声明了 Windows 的 Codex 桌面版安装位置与通配入口', () => {
  const codex = PRESETS.find((item) => item.id === 'codex');
  const roots = codex.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(roots.includes('%LOCALAPPDATA%/OpenAI/Codex'));
  const spec = codex.entryCandidates.find(
    (item) => typeof item === 'object' && item.path === 'bin/*/codex.exe',
  );
  assert.ok(spec, '应通过 bin/*/codex.exe 通配定位桌面版随包的 CLI');
  assert.ok(spec.platforms.includes('win32'));
  assert.equal(spec.command, '{entry}');
  assert.deepEqual(spec.args, ['exec', '--skip-git-repo-check', '{prompt}']);
});

test('安装根被平台过滤光时不会留下空的「没有找到安装」说明', () => {
  const result = inspectHarness(
    {
      id: 'tmp',
      command: 'codex',
      args: ['exec', '{prompt}'],
      installRoots: [{ path: '/never/on/this/platform', platforms: ['__never__'] }],
      entryCandidates: [
        {
          path: 'bin/*/codex.exe',
          platforms: ['__never__'],
          command: '{entry}',
          args: ['exec', '{prompt}'],
        },
      ],
    },
    {},
    { probe: false },
  );
  assert.equal(result.detectedByInstall, false);
  assert.equal(result.missingHint, undefined, '不能出现「没有在这些位置找到安装：」这种残句');
  assert.equal(result.missingCode, undefined);
  assert.equal(result.missingRoots, undefined);
});

test('通配入口拒绝 .. 段与符号链接，不把安装根外面或链接到的东西当成本地安装', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-glob3-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'icolink-glob-out-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  // 安装根取 root/sub：可执行文件就放在上一级 root 下，去掉 .. 防护时 `../codex.exe`
  // 会真的命中它——这样断言才钉得住「.. 被拒绝」而不是恒真。
  const sub = path.join(root, 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(root, 'codex.exe'), 'x', 'utf8');
  writeFileSync(path.join(outside, 'codex.exe'), 'x', 'utf8');
  const escaped = inspectHarness(
    {
      id: 'tmp',
      command: 'codex',
      args: ['exec', '{prompt}'],
      installRoots: [sub],
      entryCandidates: [
        { path: '../codex.exe', platforms: [process.platform] },
        { path: '..', platforms: [process.platform] },
        { path: '..\\codex.exe', platforms: [process.platform] },
      ],
    },
    {},
    { probe: false },
  );
  assert.equal(escaped.detectedByInstall, false, '带 ..（含反斜杠写法）的入口候选必须被拒绝');
  // Windows 上建目录链接用 junction（不需要管理员权限），POSIX 用普通目录链接。
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  symlinkSync(outside, path.join(root, 'bin', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = inspectHarness(
    {
      id: 'tmp',
      command: 'codex',
      args: ['exec', '{prompt}'],
      installRoots: [root],
      entryCandidates: [{ path: 'bin/*/codex.exe', platforms: [process.platform], command: '{entry}' }],
    },
    {},
    { probe: false },
  );
  assert.equal(linked.detectedByInstall, false, '通配段不能跟随符号链接越出安装根');
});

test('内置预设声明了 Ollama 与 Cursor CLI 的官方安装位置与入口', () => {
  const ollama = PRESETS.find((item) => item.id === 'ollama');
  const ollamaRoots = ollama.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(ollamaRoots.includes('%LOCALAPPDATA%/Programs/Ollama'));
  assert.ok(ollamaRoots.includes('/Applications/Ollama.app/Contents'));
  const ollamaWin = ollama.entryCandidates.find(
    (item) => typeof item === 'object' && item.path === 'ollama.exe',
  );
  assert.ok(ollamaWin, 'Windows 的 Ollama 应通过 %LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe 检测');
  assert.equal(ollamaWin.command, '{entry}');
  assert.deepEqual(ollamaWin.args, ['run', '{model}', '{prompt}']);
  const ollamaMac = ollama.entryCandidates.find(
    (item) => typeof item === 'object' && item.path === 'Resources/ollama',
  );
  assert.ok(ollamaMac, 'macOS 的 Ollama 应通过 Ollama.app 自带的 Contents/Resources/ollama 检测');
  assert.equal(ollamaMac.command, '{entry}');

  const cursor = PRESETS.find((item) => item.id === 'cursor');
  const cursorRoots = cursor.installRoots.map((item) => (typeof item === 'string' ? item : item.path));
  assert.ok(cursorRoots.includes('%LOCALAPPDATA%/cursor-agent'));
  const cursorSpecs = cursor.entryCandidates.filter((item) => typeof item === 'object');
  assert.deepEqual(
    cursorSpecs.map((item) => item.path),
    ['cursor-agent.exe', 'cursor-agent.cmd'],
  );
  for (const spec of cursorSpecs) {
    assert.ok(spec.platforms.includes('win32'));
    assert.equal(spec.command, '{entry}');
    assert.deepEqual(spec.args, ['-p', '{prompt}']);
  }
});

test('Ollama / Cursor 的安装布局命中后 command/args 正确，Cursor 同目录同时有 .exe 与 .cmd 时取 .exe', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-layout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel) => {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'x', 'utf8');
    return file;
  };
  // 克隆内置预设，把安装根与入口的平台都换成当前平台，在临时目录里走一遍真实解析。
  const asCurrentPlatform = (preset, base = root) => ({
    ...preset,
    installRoots: [{ path: base, platforms: [process.platform] }],
    entryCandidates: preset.entryCandidates.map((item) =>
      typeof item === 'object' ? { ...item, platforms: [process.platform] } : item,
    ),
  });

  const ollama = PRESETS.find((item) => item.id === 'ollama');
  const ollamaWinEntry = write('ollama.exe');
  write('Resources/ollama');
  const ollamaResult = inspectHarness(asCurrentPlatform(ollama), {}, { probe: false });
  assert.equal(ollamaResult.detectedByInstall, true);
  assert.equal(ollamaResult.resolvedEntry, ollamaWinEntry);
  assert.equal(ollamaResult.command, ollamaWinEntry);
  assert.deepEqual(ollamaResult.args, ['run', '{model}', '{prompt}']);

  // 只有 macOS 布局的入口（Resources/ollama）时也要能解析。
  const macRoot = mkdtempSync(path.join(tmpdir(), 'icolink-ollama-mac-'));
  t.after(() => rmSync(macRoot, { recursive: true, force: true }));
  const macEntry = path.join(macRoot, 'Resources', 'ollama');
  mkdirSync(path.dirname(macEntry), { recursive: true });
  writeFileSync(macEntry, 'x', 'utf8');
  const ollamaMacResult = inspectHarness(asCurrentPlatform(ollama, macRoot), {}, { probe: false });
  assert.equal(ollamaMacResult.detectedByInstall, true);
  assert.equal(ollamaMacResult.resolvedEntry, macEntry);
  assert.equal(ollamaMacResult.command, macEntry);
  assert.deepEqual(ollamaMacResult.args, ['run', '{model}', '{prompt}']);

  const cursor = PRESETS.find((item) => item.id === 'cursor');
  const exe = write('cursor-agent.exe');
  write('cursor-agent.cmd');
  const cursorResult = inspectHarness(asCurrentPlatform(cursor), {}, { probe: false });
  assert.equal(cursorResult.detectedByInstall, true);
  assert.equal(cursorResult.resolvedEntry, exe, '候选顺序 .exe 在 .cmd 之前');
  assert.equal(cursorResult.command, exe);
  assert.equal(cursorResult.commandTemplate, '{entry}');
  assert.deepEqual(cursorResult.args, ['-p', '{prompt}']);
});

test('Windows 的 .cmd 探测经 cmd.exe 执行，含无法安全转义的字符时 fail-closed', (t) => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-cmd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 路径里带空格也要能经 cmd.exe 正确引用。
  const cmd = path.join(dir, 'probe tool.cmd');
  writeFileSync(cmd, '@echo off\r\necho codex-cli 9.9.9\r\n', 'utf8');
  const ok = probeVersion(cmd, { args: ['--version'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, 'codex-cli 9.9.9');
  // % 在 cmd 里会展开环境变量，属无法安全转义的字符：直接 fail-closed 不执行。
  const bad = probeVersion(cmd, { args: ['%PATH%'] });
  assert.equal(bad.ok, false);
});

test('login 型凭据来源：已配好的 API Key / 自定义供应商同样算可用，不必账号登录', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-authsrc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.toml');
  writeFileSync(
    config,
    'model_provider = "westlake"\n[model_providers.westlake]\nbase_url = "https://gw.example.com/v1"\n',
    'utf8',
  );
  const auth = {
    mode: 'login',
    envKeys: ['ICOLINK_TEST_UNSET_KEY_9F3A'],
    credentialPaths: [path.join(dir, 'missing-cred.json')],
    configChecks: [{ file: config, pattern: /^\s*model_provider\s*=\s*["'](?!openai["'])/m }],
  };
  assert.equal(authSourceFor({ auth }, {}), 'config');
  assert.equal(authStatusFor({ auth }, {}), 'ready');
  // 在 icolink 里填的 key 优先说明为 secret。
  assert.equal(authSourceFor({ auth }, { ICOLINK_TEST_UNSET_KEY_9F3A: 'sk-x' }), 'secret');
  assert.equal(authStatusFor({ auth }, { ICOLINK_TEST_UNSET_KEY_9F3A: 'sk-x' }), 'ready');
  // 本地登录凭据文件命中算 credential。
  const cred = path.join(dir, 'auth.json');
  writeFileSync(cred, '{}', 'utf8');
  const withCred = { mode: 'login', envKeys: [], credentialPaths: [cred], configChecks: [] };
  assert.equal(authSourceFor({ auth: withCred }, {}), 'credential');
  // 都不命中 → unknown，而不是 missing（只提示、不阻断）。
  const none = {
    mode: 'login',
    envKeys: ['ICOLINK_TEST_UNSET_KEY_9F3A'],
    credentialPaths: [path.join(dir, 'nope.json')],
    configChecks: [{ file: path.join(dir, 'nope.toml'), pattern: /x/ }],
  };
  assert.equal(authSourceFor({ auth: none }, {}), '');
  assert.equal(authStatusFor({ auth: none }, {}), 'unknown');
});

test('所有 login 型预设都声明了可选 API Key 变量与本地凭据位置', () => {
  const loginPresets = PRESETS.filter((preset) => preset.auth?.mode === 'login');
  assert.ok(loginPresets.length >= 7, `只找到 ${loginPresets.length} 个 login 型预设`);
  for (const preset of loginPresets) {
    assert.ok(
      Array.isArray(preset.auth.envKeys) && preset.auth.envKeys.length,
      `${preset.id} 应声明 envKeys（识别环境变量里的 key，也用于可选注入）`,
    );
    assert.ok(
      Array.isArray(preset.auth.credentialPaths) && preset.auth.credentialPaths.length,
      `${preset.id} 应声明 credentialPaths`,
    );
  }
});

test('Codex 识别 config.toml 里的自定义供应商 / base_url，不被误判成待登录', () => {
  const codex = PRESETS.find((preset) => preset.id === 'codex');
  const checks = codex.auth.configChecks;
  const matches = (text) => checks.some((check) => check.pattern.test(text));
  assert.equal(matches('model_provider = "westlake"\n[model_providers.westlake]\nbase_url = "x"\n'), true);
  assert.equal(matches('openai_base_url = "http://127.0.0.1:15721/v1"\n'), true);
  assert.equal(matches('[model_providers.custom]\nexperimental_bearer_token = "t"\n'), true);
  // 只写了 model、只有内置 openai provider 的表、或值其实是空的，都不算自带 API 配置。
  assert.equal(matches('model = "gpt-5"\n'), false);
  assert.equal(matches('[model_providers.openai]\nbase_url = "x"\n'), false);
  assert.equal(matches('[model_providers.openai.http_headers]\n'), false);
  assert.equal(matches('openai_base_url = ""\n'), false);
  assert.equal(matches('model_provider = ""\n'), false);
  assert.equal(matches('model_provider = "openai"\n'), false);
});

test('configChecks：JSONC 注释里的 apiKey、env 引用与非普通文件都不算命中', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-jsonc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'opencode.jsonc');
  const opencode = PRESETS.find((preset) => preset.id === 'opencode');
  const auth = {
    mode: 'login',
    envKeys: ['ICOLINK_TEST_UNSET_KEY_9F3A'],
    credentialPaths: [],
    configChecks: opencode.auth.configChecks.map((check) => ({ ...check, file })),
  };
  writeFileSync(file, '// "apiKey": "sk-commented-out"\n{ "model": "x" }\n', 'utf8');
  assert.equal(authSourceFor({ auth }, {}), '', '注释掉的 apiKey 不算');
  writeFileSync(
    file,
    '{ "provider": { "westlake": { "options": { "apiKey": "{env:OPENAI_API_KEY}" } } } }\n',
    'utf8',
  );
  assert.equal(authSourceFor({ auth }, {}), '', 'env 引用不算字面 apiKey');
  writeFileSync(file, '{ "providers": { "westlake": { "settings": { "apiKey": "sk-live" } } } }\n', 'utf8');
  assert.equal(authSourceFor({ auth }, {}), 'config');

  // 目录与超过上限的大文件都不读取正文。
  const dirCheck = { ...auth, configChecks: [{ file: dir, pattern: /apiKey/ }] };
  assert.equal(authSourceFor({ auth: dirCheck }, {}), '');
  const big = path.join(dir, 'big.json');
  writeFileSync(big, `{"apiKey":"${'x'.repeat(600 * 1024)}"}`, 'utf8');
  const bigCheck = { ...auth, configChecks: [{ file: big, pattern: /apiKey/ }] };
  assert.equal(authSourceFor({ auth: bigCheck }, {}), '');
});

test('authSourceFor：环境变量里的 API Key 也算可用来源（由 runtimeSecrets 注入子进程）', () => {
  const key = 'ICOLINK_TEST_ENV_KEY_7B2C';
  const previous = process.env[key];
  process.env[key] = 'sk-from-env';
  try {
    const auth = {
      mode: 'login',
      envKeys: [key],
      credentialPaths: [path.join(tmpdir(), 'icolink-no-such-cred-7b2c.json')],
      configChecks: [],
    };
    assert.equal(authSourceFor({ auth }, {}), 'env');
    assert.equal(authStatusFor({ auth }, {}), 'ready');
    assert.equal(authSourceFor({ auth }, { [key]: 'sk-from-settings' }), 'secret', 'icolink 里填的优先');
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test('Codex / Cursor / Qwen / OpenCode 都用按次的模型参数，不选模型时不传参数', () => {
  for (const id of ['codex', 'cursor', 'qwen', 'opencode']) {
    const preset = PRESETS.find((item) => item.id === id);
    assert.ok(Array.isArray(preset.modelArgs) && preset.modelArgs.length, `${id} 应声明 modelArgs`);
    assert.ok(
      preset.modelArgs.some((arg) => arg.includes('{model}')),
      `${id} 的 modelArgs 应含 {model}`,
    );
    assert.equal(
      preset.args.some((arg) => String(arg).includes('{model}')),
      false,
      `${id} 不应把模型写死进 args（否则默认时只能传空值）`,
    );
  }
  // 新增的登录型接口地址开关都声明了生效方式。
  for (const id of ['codex', 'gemini', 'qwen']) {
    const preset = PRESETS.find((item) => item.id === id);
    assert.ok(preset.baseUrlEnv, `${id} 应声明 baseUrlEnv`);
    assert.equal(preset.baseUrlVia, 'env');
  }
});

test('内置预设包含 OpenCode，并声明了安装位置、登录 / API Key、模型与清单', () => {
  const opencode = PRESETS.find((preset) => preset.id === 'opencode');
  assert.ok(opencode, '应内置 OpenCode 预设');
  assert.equal(opencode.command, 'opencode');
  assert.deepEqual(opencode.args, ['run', '--standalone', '{prompt}']);
  assert.ok(
    opencode.installRoots.some((root) => (typeof root === 'string' ? root : root.path) === '~/.opencode'),
  );
  assert.deepEqual(
    opencode.entryCandidates.map((item) => item.path),
    ['bin/opencode.exe', 'bin/opencode'],
  );
  assert.deepEqual(opencode.modelArgs, ['--model', '{model}']);
  assert.equal(opencode.modelsFrom.via, 'lines');
  assert.equal(opencode.auth.mode, 'login');
  assert.deepEqual(opencode.auth.loginArgs, ['auth', 'login']);
  assert.ok(opencode.auth.credentialPaths.includes('~/.local/share/opencode/auth.json'));
  assert.ok(opencode.auth.envKeys.includes('ANTHROPIC_API_KEY'));
  assert.ok(opencode.auth.envKeys.includes('OPENAI_API_KEY'));
});

test('OpenCode 安装布局命中后入口、参数与模型参数正确', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'icolink-opencode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, 'x', 'utf8');
  const preset = PRESETS.find((item) => item.id === 'opencode');
  const onCurrent = {
    ...preset,
    installRoots: [{ path: root, platforms: [process.platform] }],
    entryCandidates: preset.entryCandidates.map((item) =>
      typeof item === 'object' ? { ...item, platforms: [process.platform] } : item,
    ),
  };
  const result = inspectHarness(onCurrent, {}, { probe: false });
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.resolvedEntry, entry);
  assert.equal(result.command, entry);
  assert.deepEqual(result.args, ['run', '--standalone', '{prompt}']);
  assert.deepEqual(result.modelArgs, ['--model', '{model}']);
});
