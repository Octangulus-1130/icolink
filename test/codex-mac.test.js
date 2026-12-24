/* macOS 上 Codex（及通用 CLI）发现 / 启动链路的回归测试。
 *
 * Windows 本机用 platform:'darwin' 注入与临时 .app 目录树验证预设布局解析；
 * 不依赖真实 /Applications，也不碰用户主目录（CODEX_HOME 测试把 HOME/USERPROFILE
 * 临时指向隔离目录）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PRESETS,
  authSourceFor,
  authStatusFor,
  clearDetectCache,
  expandHome,
  inspectHarness,
  scanPlainRootTrusted,
} from '../src/registry.js';
import { BASE_ENV_NAMES } from '../src/util.js';
import { buildInstallHints } from '../src/install-scan.js';
import { buildChildEnv, buildInvocation } from '../src/runner.js';

const CODEX = PRESETS.find((item) => item.id === 'codex');

function tempDir(t, prefix = 'icolink-codexmac-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function withEnv(patch, run) {
  const before = new Map();
  for (const key of Object.keys(patch)) {
    before.set(key, process.env[key]);
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeExecutable(file, body = '#!/bin/sh\necho codex-cli 0.177.0\n') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
}

/** 克隆 Codex 预设，只把 darwin 安装根换到临时应用目录（模拟 /Applications/ChatGPT.app）。 */
function codexWithRoot(appRoot, { roots = null } = {}) {
  const installRoots = (roots || [{ path: appRoot, platforms: ['darwin'] }]).concat(
    (CODEX.installRoots || []).filter((item) => item.platforms && item.platforms.includes('win32')),
  );
  return { ...CODEX, installRoots };
}

test('Codex 预设声明 macOS 桌面端安装根与全部入口候选，Windows 桌面版布局保持不变', () => {
  const roots = CODEX.installRoots.map((item) => ({ path: item.path, platforms: item.platforms }));
  const darwinRoots = roots.filter((item) => item.platforms.includes('darwin')).map((item) => item.path);
  assert.deepEqual(darwinRoots.sort(), [
    '/Applications/ChatGPT.app',
    '/Applications/Codex.app',
    '~/Applications/ChatGPT.app',
    '~/Applications/Codex.app',
  ]);
  assert.ok(
    roots.some((item) => item.path === '%LOCALAPPDATA%/OpenAI/Codex' && item.platforms.includes('win32')),
    'Windows 应用商店桌面版安装根不能被改掉',
  );

  const win = CODEX.entryCandidates.filter((item) => item.platforms.includes('win32'));
  assert.ok(win.some((item) => item.path === 'bin/*/codex.exe' && item.command === '{entry}'));
  const mac = CODEX.entryCandidates.filter((item) => item.platforms.includes('darwin'));
  const paths = mac.map((item) => item.path);
  for (const expected of [
    'Contents/Resources/codex-cli/bin/codex',
    'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    'Contents/Resources/CodexCLI.app/Contents/MacOS/codex',
    'Contents/Resources/codex',
  ]) {
    assert.ok(paths.includes(expected), `macOS 入口候选缺少 ${expected}`);
  }
  for (const spec of mac) {
    assert.equal(spec.command, '{entry}');
    assert.deepEqual(spec.args, ['exec', '--skip-git-repo-check', '{prompt}']);
    assert.ok(!spec.platforms.includes('win32'), 'darwin 候选不应出现在 Windows 上');
  }
  // 每一步都必须带上 --skip-git-repo-check（非 Git 目录直接失败）与 exec 子命令。
  assert.deepEqual(CODEX.args, ['exec', '--skip-git-repo-check', '{prompt}']);
  assert.deepEqual(CODEX.ensureFlags, ['--skip-git-repo-check']);
});

test('macOS 桌面端内置 Codex CLI：各种版本的包内布局都能找到并正确构造启动参数', (t) => {
  const variants = [
    'Contents/Resources/codex-cli/bin/codex',
    'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    'Contents/Resources/CodexCLI.app/Contents/MacOS/codex',
    'Contents/Resources/codex-cli/codex-path/codex',
    'Contents/Resources/codex',
  ];
  for (const variant of variants) {
    const base = tempDir(t, 'icolink-codexapp-');
    const appRoot = path.join(base, 'ChatGPT.app');
    const entry = path.join(appRoot, ...variant.split('/'));
    writeExecutable(entry);
    clearDetectCache();
    const harness = codexWithRoot(appRoot);
    const result = inspectHarness(harness, {}, { probe: false, platform: 'darwin' });
    assert.equal(result.detectedByInstall, true, `${variant} 应命中`);
    assert.equal(result.installSource, 'preset');
    assert.equal(result.resolvedEntry, entry);
    assert.equal(result.command, entry, '启动命令必须是包内真实入口');
    assert.equal(result.detected, true);
    assert.equal(result.resolvedCommand, entry);
    assert.equal(result.missingHint, undefined);
    assert.deepEqual(result.args, ['exec', '--skip-git-repo-check', '{prompt}']);
    assert.deepEqual(result.versionArgs, ['--version']);
    assert.deepEqual(result.helpArgs, ['exec', '--help']);
    assert.ok(!/\{(?:entry|root)\}/.test([result.command, ...result.args].join(' ')), '占位符必须全部填好');

    const plain = buildInvocation(result, '修复测试');
    assert.equal(plain.command, entry);
    assert.deepEqual(plain.args, ['exec', '--skip-git-repo-check', '修复测试']);
    const withModel = buildInvocation({ ...result, model: 'gpt-5-codex' }, '修复测试');
    assert.equal(withModel.command, entry);
    assert.deepEqual(withModel.args, ['exec', '-m', 'gpt-5-codex', '--skip-git-repo-check', '修复测试']);
  }
});

test('同一桌面端安装里多个入口同时存在时取优先级更高的新布局；两者均无时回落 PATH 命令名', (t) => {
  const base = tempDir(t, 'icolink-codexprefer-');
  const appRoot = path.join(base, 'Codex.app');
  const preferred = path.join(appRoot, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');
  const legacy = path.join(appRoot, 'Contents', 'Resources', 'codex');
  writeExecutable(preferred);
  writeExecutable(legacy);
  clearDetectCache();
  const hit = inspectHarness(codexWithRoot(appRoot), {}, { probe: false, platform: 'darwin' });
  assert.equal(hit.resolvedEntry, preferred, '新布局 codex-cli/bin/codex 优先于旧兼容入口');

  const empty = path.join(base, 'Empty.app');
  mkdirSync(empty, { recursive: true });
  clearDetectCache();
  const miss = inspectHarness(codexWithRoot(empty), {}, { probe: false, platform: 'darwin' });
  clearDetectCache();
  assert.equal(miss.detectedByInstall, false);
  assert.equal(miss.command, 'codex', '桌面端没找到时仍按 PATH 里的 codex 命令探测');
  assert.ok(!String(miss.command).includes('{entry}'));
  if (!miss.detected) assert.match(miss.missingHint, /没有在这些位置找到安装/);
  if (miss.missingHint) assert.ok(!miss.missingHint.includes('{entry}'));
});

test('Windows 上 Codex 桌面版布局照旧：bin/<hash>/codex.exe 命中并保持 {entry} 参数', (t) => {
  const base = tempDir(t, 'icolink-codexwin-');
  const root = path.join(base, 'Codex');
  const exe = path.join(root, 'bin', 'abc123', 'codex.exe');
  writeExecutable(exe, '@echo off\r\n');
  const harness = {
    ...CODEX,
    installRoots: [{ path: root, platforms: ['win32'] }],
  };
  clearDetectCache();
  const result = inspectHarness(harness, {}, { probe: false, platform: 'win32' });
  assert.equal(result.detectedByInstall, true);
  assert.equal(result.resolvedEntry, exe);
  assert.equal(result.command, exe);
  assert.deepEqual(result.args, ['exec', '--skip-git-repo-check', '{prompt}']);
});

test('CODEX_HOME：设置非空时只检查该目录；未设置/为空才回落到 ~/.codex（不再并集）', (t) => {
  const home = tempDir(t, 'icolink-codexhome-');
  const codexHome = path.join(home, 'custom-codex');
  mkdirSync(codexHome, { recursive: true });
  withEnv({ HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, OPENAI_API_KEY: undefined }, () => {
    assert.equal(expandHome('%CODEX_HOME%/auth.json'), path.join(codexHome, 'auth.json'));
    assert.equal(authSourceFor(CODEX, {}), '', '目录存在但没有 auth.json / config.toml 时不应误判为已登录');
    writeFileSync(path.join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":"dummy"}', 'utf8');
    assert.equal(authSourceFor(CODEX, {}), 'credential', 'CODEX_HOME/auth.json 应被识别为登录凭据');
  });

  // 回归（M3）：~/.codex 有旧凭据，但 CODEX_HOME 指向空目录 → 不能算已就绪。
  const legacyHome = tempDir(t, 'icolink-codexlegacy-');
  const legacyCodex = path.join(legacyHome, '.codex');
  const emptyCodex = path.join(legacyHome, 'empty-codex');
  mkdirSync(legacyCodex, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  writeFileSync(path.join(legacyCodex, 'auth.json'), '{"OPENAI_API_KEY":"dummy"}', 'utf8');
  withEnv(
    { HOME: legacyHome, USERPROFILE: legacyHome, CODEX_HOME: emptyCodex, OPENAI_API_KEY: undefined },
    () => {
      assert.equal(authSourceFor(CODEX, {}), '', 'CODEX_HOME 非空时不能因旧 ~/.codex 凭据误报已就绪');
      assert.equal(authStatusFor(CODEX, {}), 'unknown');
    },
  );
  // CODEX_HOME='' 等同于未设置：回落到 ~/.codex。
  withEnv({ HOME: legacyHome, USERPROFILE: legacyHome, CODEX_HOME: '', OPENAI_API_KEY: undefined }, () => {
    assert.equal(expandHome('%CODEX_HOME%/auth.json'), '%CODEX_HOME%/auth.json', '空变量按未展开处理');
    assert.equal(authSourceFor(CODEX, {}), 'credential', '空 CODEX_HOME 回落到 ~/.codex');
    assert.equal(authStatusFor(CODEX, {}), 'ready');
  });
  withEnv(
    { HOME: legacyHome, USERPROFILE: legacyHome, CODEX_HOME: undefined, OPENAI_API_KEY: undefined },
    () => {
      assert.equal(authSourceFor(CODEX, {}), 'credential');
    },
  );

  // CODEX_HOME 下 config.toml 的自定义供应商也算可用；旧 ~/.codex 不影响该目录为空时的结论。
  const home2 = tempDir(t, 'icolink-codexhome2-');
  const codexHome2 = path.join(home2, 'custom-codex');
  mkdirSync(codexHome2, { recursive: true });
  writeFileSync(
    path.join(codexHome2, 'config.toml'),
    'model_provider = "westlake"\n[model_providers.westlake]\nbase_url = "https://example.invalid/v1"\n',
    'utf8',
  );
  withEnv({ HOME: home2, USERPROFILE: home2, CODEX_HOME: codexHome2, OPENAI_API_KEY: undefined }, () => {
    assert.equal(authSourceFor(CODEX, {}), 'config', 'CODEX_HOME/config.toml 的自定义供应商应被识别');
  });
  // 未设置 CODEX_HOME 且默认目录没有凭据 → ''。
  withEnv({ HOME: home2, USERPROFILE: home2, CODEX_HOME: undefined, OPENAI_API_KEY: undefined }, () => {
    assert.equal(authSourceFor(CODEX, {}), '');
  });
});

test('expandHome：保留 ./、.\\ 相对形态；只在实际展开时规范化；空变量不展开成根路径', () => {
  assert.equal(expandHome('./tool'), './tool');
  assert.equal(expandHome('.\\tool'), '.\\tool');
  assert.equal(expandHome('foo/bar'), 'foo/bar');
  assert.equal(expandHome(''), '');
  withEnv({ CODEX_HOME: '' }, () => {
    assert.equal(expandHome('%CODEX_HOME%/auth.json'), '%CODEX_HOME%/auth.json');
    assert.equal(expandHome('$NO'), '$NO');
  });
  // 真实相对命令解析行为：./tool 必须按 cwd 解析，而不是被当成裸命令名去搜 PATH。
  const dir = mkdtempSync(path.join(os.tmpdir(), 'icolink-relcmd-'));
  const cwd = process.cwd();
  try {
    const tool = path.join(dir, 'tool');
    writeFileSync(tool, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\necho 1.0\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(tool, 0o755);
    process.chdir(dir);
    clearDetectCache();
    const harness = {
      id: 'rel-tool',
      name: 'Rel Tool',
      command: './tool',
      args: [],
      versionArgs: ['--version'],
      promptTransport: 'argv',
    };
    const result = inspectHarness(harness, {}, { probe: false });
    // macOS 的 /var 是指向 /private/var 的软链：chdir 后 process.cwd()/resolve 得到真实路径。
    assert.equal(
      result.resolvedCommand,
      path.join(realpathSync(dir), 'tool'),
      './tool 应按 cwd 的真实路径解析成绝对路径',
    );
    assert.equal(result.detected, true);
  } finally {
    process.chdir(cwd);
    clearDetectCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BASE_ENV_NAMES / buildChildEnv：macOS 身份与 XDG 全局保留；CODEX_HOME 只随 Codex 预设透传', () => {
  for (const name of [
    'USER',
    'LOGNAME',
    'SHELL',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
    'TMPDIR',
    'HOME',
  ]) {
    assert.ok(BASE_ENV_NAMES.includes(name), `BASE_ENV_NAMES 应包含 ${name}`);
  }
  assert.ok(!BASE_ENV_NAMES.includes('CODEX_HOME'), 'CODEX_HOME 不能进全局白名单');
  assert.deepEqual(CODEX.envPassthrough, ['CODEX_HOME']);
  assert.deepEqual(CODEX.probeEnvPassthrough, ['CODEX_HOME']);
  withEnv(
    {
      USER: 'mac-user',
      LOGNAME: 'mac-logname',
      SHELL: '/bin/zsh',
      XDG_CONFIG_HOME: '/Users/mac/.config',
      CODEX_HOME: '/Users/mac/.codex-custom',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GIT_SSH_COMMAND: 'ssh -i key',
      ICOLINK_TOKEN: 'secret-token',
      OPENAI_API_KEY: 'sk-should-not-leak',
      NODE_OPTIONS: '--require ./evil.js',
    },
    () => {
      // 其它 Harness 不应拿到 Codex 凭据目录路径。
      const other = buildChildEnv({ harness: { id: 'claude' }, passthrough: [] });
      assert.equal(other.CODEX_HOME, undefined, '非 Codex 子进程不应继承 CODEX_HOME');
      const env = buildChildEnv({
        harness: { id: 'codex', envPassthrough: CODEX.envPassthrough },
        passthrough: [],
      });
      assert.equal(env.USER, 'mac-user');
      assert.equal(env.LOGNAME, 'mac-logname');
      assert.equal(env.SHELL, '/bin/zsh');
      assert.equal(env.XDG_CONFIG_HOME, '/Users/mac/.config');
      assert.equal(env.CODEX_HOME, '/Users/mac/.codex-custom', 'Codex 通过 envPassthrough 拿到 CODEX_HOME');
      assert.equal(env.SSH_AUTH_SOCK, undefined);
      assert.equal(env.GIT_SSH_COMMAND, undefined);
      assert.equal(env.ICOLINK_TOKEN, undefined);
      assert.equal(env.OPENAI_API_KEY, undefined, '父进程的 API Key 仍不进普通子进程（只走密钥注入）');
      assert.equal(env.NODE_OPTIONS, undefined);
    },
  );
});

test('全机扫描线索与可信扫描根按平台过滤：Windows 拒绝 chatgpt，darwin 接受', () => {
  const mac = buildInstallHints(PRESETS, 'darwin');
  assert.ok(mac.byDirName.get('chatgpt')?.has('codex'), 'darwin 扫描应按 ChatGPT 目录名命中 Codex');
  assert.ok(mac.byDirName.get('codex')?.has('codex'));
  const win = buildInstallHints(PRESETS, 'win32');
  assert.equal(win.byDirName.has('chatgpt'), false, 'Windows 不应因 macOS 安装根多出 ChatGPT 线索');
  assert.ok(win.byDirName.get('codex')?.has('codex'));
  assert.ok(win.byFileName.get('codex.exe')?.has('codex'));

  // entryCandidates.platforms 过滤：dsh 的 macOS 入口 dsh 只在 darwin 产生文件线索，
  // Windows 不再从 macOS 候选借来 dsh 线索（Windows 仍保留自己的 dsh.exe 线索）。
  const dshDarwin = buildInstallHints(PRESETS, 'darwin');
  assert.ok(dshDarwin.byFileName.get('dsh')?.has('dsh'));
  assert.equal(win.byFileName.has('dsh'), false);

  // scanPlainRootTrusted：Windows 上 chatgpt 目录不能成为 Codex 可信扫描根。
  assert.equal(scanPlainRootTrusted(CODEX, path.join('/tmp', 'chatgpt'), 'win32'), false);
  assert.equal(scanPlainRootTrusted(CODEX, path.join('/tmp', 'chatgpt'), 'darwin'), true);
  assert.equal(scanPlainRootTrusted(CODEX, path.join('/tmp', 'codex'), 'win32'), true);
  assert.equal(scanPlainRootTrusted(CODEX, path.join('/tmp', 'random'), 'darwin'), false);
});

test('探测环境行为：只透传 probeEnvPassthrough 的 CODEX_HOME，父进程 API Key / SSH / 令牌不进入探测', (t) => {
  const dir = tempDir(t, 'icolink-probeenv-');
  const marker = path.join(dir, 'probe-env.json');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.env)); console.log('codex-cli 0.177.0');`;
  const harness = {
    id: 'codex',
    name: 'Codex',
    command: process.execPath,
    args: [],
    versionArgs: ['-e', script],
    promptTransport: 'argv',
    envPassthrough: ['CODEX_HOME'],
    probeEnvPassthrough: ['CODEX_HOME'],
  };
  const sentinels = {
    OPENAI_API_KEY: 'sk-sentinel-not-a-real-key',
    SSH_AUTH_SOCK: '/tmp/icolink-sentinel-agent.sock',
    ICOLINK_TOKEN: 'icolink-sentinel-token',
    GIT_SSH_COMMAND: 'ssh -i sentinel',
  };
  t.after(() => clearDetectCache());
  withEnv({ ...sentinels, CODEX_HOME: dir }, () => {
    clearDetectCache();
    const result = inspectHarness(harness, {}, {});
    assert.equal(result.detected, true);
    assert.equal(result.probeOk, true, '探测脚本应被拉起并返回版本');
  });
  const seen = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(seen.CODEX_HOME, dir, '预设声明的 CODEX_HOME 应透传给 Codex 探测');
  assert.equal(seen.ELECTRON_RUN_AS_NODE, undefined);
  for (const key of Object.keys(sentinels)) {
    assert.equal(seen[key], undefined, `${key} 不应出现在探测子进程环境里`);
  }

  // 没有声明 probeEnvPassthrough 的 Harness 即使 envPassthrough 有 CODEX_HOME 也不进入探测。
  withEnv({ ...sentinels, CODEX_HOME: dir }, () => {
    clearDetectCache();
    const result = inspectHarness({ ...harness, id: 'other', probeEnvPassthrough: [] }, {}, {});
    assert.equal(result.detected, true);
  });
  const seenOther = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(seenOther.CODEX_HOME, undefined);
  for (const key of Object.keys(sentinels)) assert.equal(seenOther[key], undefined);
});

test('家目录下的预设根（~/Applications/ChatGPT.app）拒绝符号链接根与指向根外的入口', (t) => {
  const home = tempDir(t, 'icolink-homepreset-');
  const outside = tempDir(t, 'icolink-homeoutside-');
  const appRoot = path.join(home, 'Applications', 'ChatGPT.app');
  const entry = path.join(appRoot, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');
  writeExecutable(entry);
  const harness = {
    ...CODEX,
    installRoots: [{ path: appRoot, platforms: ['darwin'] }],
  };
  withEnv({ HOME: home, USERPROFILE: home }, () => {
    clearDetectCache();
    const ok = inspectHarness(harness, {}, { probe: false, platform: 'darwin' });
    assert.equal(ok.detectedByInstall, true, '家目录下正常的预设根应命中');
    assert.equal(ok.resolvedEntry, entry);
    // 入口非通配段是符号链接（即使目标存在）应被拒绝。
    rmSync(entry, { force: true });
    const outsideEntry = path.join(outside, 'codex');
    writeExecutable(outsideEntry);
    let linked = true;
    try {
      symlinkSync(outsideEntry, entry, 'file');
    } catch {
      linked = false;
    }
    if (linked) {
      clearDetectCache();
      const linkedResult = inspectHarness(harness, {}, { probe: false, platform: 'darwin' });
      assert.equal(linkedResult.detectedByInstall, false, '符号链接入口不能被家目录预设根接受');
    }
  });

  // 根自身是符号链接指向家目录外：应拒绝。
  const linkedHome = tempDir(t, 'icolink-homelink-');
  const linkedApp = path.join(linkedHome, 'Applications', 'ChatGPT.app');
  mkdirSync(path.dirname(linkedApp), { recursive: true });
  const outsideApp = path.join(outside, 'ChatGPT.app');
  writeExecutable(path.join(outsideApp, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'));
  let rootLinked = true;
  try {
    symlinkSync(outsideApp, linkedApp, 'dir');
  } catch {
    rootLinked = false;
  }
  if (rootLinked) {
    const harness2 = { ...CODEX, installRoots: [{ path: linkedApp, platforms: ['darwin'] }] };
    withEnv({ HOME: linkedHome, USERPROFILE: linkedHome }, () => {
      clearDetectCache();
      const result = inspectHarness(harness2, {}, { probe: false, platform: 'darwin' });
      assert.equal(result.detectedByInstall, false, '家目录预设根自身是符号链接时应拒绝');
    });
  }
});

test('L3：darwin 非家目录预设根（/Applications 型）也拒绝符号链接根、入口与指向根外的命令', (t) => {
  const home = tempDir(t, 'icolink-darwinhome-');
  const base = tempDir(t, 'icolink-darwinroot-');
  const outside = tempDir(t, 'icolink-darwinoutside-');
  const outsideEntry = path.join(outside, 'codex');
  writeExecutable(outsideEntry);

  // 正常目录应命中，证明严格检查没有破坏真实 /Applications 型的结构。
  const goodRoot = path.join(base, 'ChatGPT.app');
  writeExecutable(path.join(goodRoot, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'));
  const harnessFor = (root) => ({ ...CODEX, installRoots: [{ path: root, platforms: ['darwin'] }] });
  withEnv({ HOME: home, USERPROFILE: home }, () => {
    clearDetectCache();
    const good = inspectHarness(harnessFor(goodRoot), {}, { probe: false, platform: 'darwin' });
    assert.equal(good.detectedByInstall, true, '非家目录下正常的预设根应命中');
  });

  // 根自身为符号链接：拒绝。
  const linkedRoot = path.join(base, 'Linked.app');
  let canLink = true;
  try {
    symlinkSync(outside, linkedRoot, 'dir');
  } catch {
    canLink = false;
  }
  if (canLink) {
    withEnv({ HOME: home, USERPROFILE: home }, () => {
      clearDetectCache();
      const linked = inspectHarness(harnessFor(linkedRoot), {}, { probe: false, platform: 'darwin' });
      assert.equal(linked.detectedByInstall, false, 'darwin 非家目录预设根为符号链接时应拒绝');
    });

    const linkedEntryRoot = path.join(base, 'LinkedEntry.app');
    mkdirSync(path.join(linkedEntryRoot, 'Contents', 'Resources'), { recursive: true });
    const entryLink = path.join(linkedEntryRoot, 'Contents', 'Resources', 'codex');
    let fileLink = true;
    try {
      symlinkSync(outsideEntry, entryLink, 'file');
    } catch {
      fileLink = false;
    }
    if (fileLink) {
      const symlinkOnlyPreset = {
        id: 'tmpdarwin',
        name: 'Tmp Darwin',
        command: '{entry}',
        args: ['{prompt}'],
        installRoots: [{ path: linkedEntryRoot, platforms: ['darwin'] }],
        entryCandidates: [
          {
            path: 'Contents/Resources/codex',
            platforms: ['darwin'],
            command: '{entry}',
            args: ['{prompt}'],
          },
        ],
      };
      withEnv({ HOME: home, USERPROFILE: home }, () => {
        clearDetectCache();
        const escaped = inspectHarness(symlinkOnlyPreset, {}, { probe: false, platform: 'darwin' });
        assert.equal(escaped.detectedByInstall, false, '符号链接入口不能从 darwin 非家目录预设根被接受');
      });

      // 布局命令自身（根内路径）是符号链接指向根外：即使入口文件真实，也要拒绝。
      const linkedCommandRoot = path.join(base, 'LinkedCommand.app');
      writeExecutable(path.join(linkedCommandRoot, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'));
      const runnerLink = path.join(linkedCommandRoot, 'Contents', 'Resources', 'runner');
      symlinkSync(outsideEntry, runnerLink, 'file');
      const symlinkCommandPreset = {
        id: 'tmpdarwin2',
        name: 'Tmp Darwin 2',
        command: '{root}/Contents/Resources/runner',
        args: ['{prompt}'],
        installRoots: [{ path: linkedCommandRoot, platforms: ['darwin'] }],
        entryCandidates: [
          {
            path: 'Contents/Resources/codex-cli/bin/codex',
            platforms: ['darwin'],
            args: ['{prompt}'],
          },
        ],
      };
      withEnv({ HOME: home, USERPROFILE: home }, () => {
        clearDetectCache();
        const escaped = inspectHarness(symlinkCommandPreset, {}, { probe: false, platform: 'darwin' });
        assert.equal(escaped.detectedByInstall, false, '指向根外的符号链接命令应被拒绝');
      });
    }
  }
});

test('L6：空白 CODEX_HOME 语义统一——auth 回落 ~/.codex，runner 与探测都不透传空白值', (t) => {
  const home = tempDir(t, 'icolink-blankcodex-');
  const legacy = path.join(home, '.codex');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(path.join(legacy, 'auth.json'), '{"OPENAI_API_KEY":"dummy"}', 'utf8');
  withEnv({ HOME: home, USERPROFILE: home, CODEX_HOME: '   ', OPENAI_API_KEY: undefined }, () => {
    assert.equal(authSourceFor(CODEX, {}), 'credential', '空白 CODEX_HOME 按未设置回落到 ~/.codex');
    const env = buildChildEnv({
      harness: { id: 'codex', envPassthrough: CODEX.envPassthrough },
      passthrough: [],
    });
    assert.equal(env.CODEX_HOME, undefined, '空白 CODEX_HOME 不应透传给子进程');
  });

  const dir = tempDir(t, 'icolink-blankprobe-');
  const marker = path.join(dir, 'probe-env.json');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.env)); console.log('codex-cli 0.177.0');`;
  const harness = {
    id: 'codex',
    name: 'Codex',
    command: process.execPath,
    args: [],
    versionArgs: ['-e', script],
    promptTransport: 'argv',
    envPassthrough: ['CODEX_HOME'],
    probeEnvPassthrough: ['CODEX_HOME'],
  };
  t.after(() => clearDetectCache());
  withEnv({ CODEX_HOME: '   ' }, () => {
    clearDetectCache();
    const result = inspectHarness(harness, {}, {});
    assert.equal(result.probeOk, true);
  });
  const seen = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(seen.CODEX_HOME, undefined, '空白 CODEX_HOME 不应进入探测/登录子进程环境');

  // L12：首尾空白值统一 trim —— auth / 探测 / runner 子进程看到同一个去空白路径。
  const spacedHome = tempDir(t, 'icolink-spacedcodex-');
  writeFileSync(path.join(spacedHome, 'auth.json'), '{"OPENAI_API_KEY":"dummy"}', 'utf8');
  withEnv(
    { HOME: home, USERPROFILE: home, CODEX_HOME: `  ${spacedHome}  `, OPENAI_API_KEY: undefined },
    () => {
      assert.equal(authSourceFor(CODEX, {}), 'credential', 'auth 应按 trim 后的 CODEX_HOME 查凭据');
      const env = buildChildEnv({
        harness: { id: 'codex', envPassthrough: CODEX.envPassthrough },
        passthrough: [],
      });
      assert.equal(env.CODEX_HOME, spacedHome, 'runner 子进程应拿到 trim 后的路径');
    },
  );
  withEnv({ CODEX_HOME: `  ${spacedHome}  ` }, () => {
    clearDetectCache();
    const result = inspectHarness(harness, {}, {});
    assert.equal(result.probeOk, true);
  });
  const seenSpaced = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(seenSpaced.CODEX_HOME, spacedHome, '探测子进程应拿到 trim 后的路径');
});

test('DSH 预设集成：~/.dsh 下两个 provider key 不同不误报，按 profile provider 检查', (t) => {
  const home = tempDir(t, 'icolink-dshhome-');
  const dshDir = path.join(home, '.dsh');
  const profileDir = path.join(dshDir, 'profiles', 'headless');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(
    path.join(dshDir, '.credentials.yaml'),
    'refs:\n  DEEPSEEK_API_KEY: sk-official\n  WESTLAKE_API_KEY: sk-westlake\n',
    'utf8',
  );
  writeFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      westlake:',
      '        apiKeyEnv: WESTLAKE_API_KEY',
      '        models:',
      '        - id: deepseek-flash',
      '',
    ].join('\n'),
    'utf8',
  );
  const dsh = PRESETS.find((item) => item.id === 'dsh');
  withEnv({ HOME: home, USERPROFILE: home, DEEPSEEK_API_KEY: undefined, WESTLAKE_API_KEY: undefined }, () => {
    assert.equal(authStatusFor(dsh, {}), 'ready', '两个 provider 各自不同 key 不应被误判为冲突');
  });
});
