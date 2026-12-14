/* 系统级沙箱的能力层（A-407 第一切片）。
 *
 * 这一层**不承诺隔离**，只回答三件事：
 *  1. 本机有没有可用的机制（probe）；
 *  2. 要求隔离但做不到时，是否拒绝启动（policy，失败关闭）；
 *  3. 有机制时该怎么拼启动参数（launch，纯函数）。
 *
 * 为什么先做这一层：计划明写「不得将普通工作目录校验包装成完整沙箱」和
 * 「不支持某项隔离能力时明确显示」。先把「有没有」做成可信的事实，再谈执行，
 * 才不会出现界面上写着「已隔离」而进程其实裸跑。
 *
 * 本机是 Windows + 没有 bwrap / sandbox-exec，所以参数构造只做纯函数断言，
 * **没有任何一条在本机实机验证过**——这一点写进 README，不写进注释了事。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultTrust, findBinary, probeSandbox } from '../src/sandbox/probe.js';
import {
  DEFAULT_SANDBOX_POLICY,
  normalizeSandboxPolicy,
  resolveSandboxPolicy,
} from '../src/sandbox/policy.js';
import { buildSandboxLaunch } from '../src/sandbox/launch.js';

const CWD = path.resolve('/work/project');

/** 造一个「PATH 里只有这些文件」的存在性判断。 */
function existsOnly(files) {
  const set = new Set(files.map((file) => file.toLowerCase()));
  return (candidate) => set.has(candidate.toLowerCase());
}

/**
 * 跨平台模拟「探测到一个真实可用的二进制」。
 *
 * 真实 fs 上 /usr/bin/bwrap 并不存在（本机是 Windows），realpath 必然失败。
 * 这里只替换路径解析这一层，探测的过滤/选择逻辑仍然走真实代码。
 */
function fakeResolve(found) {
  return {
    path: found || '',
    trusted: Boolean(found),
    trustReason: found ? '' : '未找到',
    writableByOthers: false,
    realpathFailed: false,
  };
}

test('A-407 探测：Windows 上如实报告没有可用机制，并写明原因', () => {
  const probe = probeSandbox({ platform: 'win32', pathValue: 'C:\\Windows', exists: existsOnly([]) });
  assert.equal(probe.best, '');
  assert.deepEqual(probe.levels, []);
  assert.match(probe.note, /Win32 API/);
  // 不留假条目：Windows 上根本不该列出 bwrap/sandbox-exec。
  assert.deepEqual(probe.mechanisms, []);
});

test('A-407 探测：sandbox-exec 的读取范围如实标为 unrestricted', () => {
  const probe = probeSandbox({
    platform: 'darwin',
    pathValue: '/usr/bin:/bin',
    exists: existsOnly(['/usr/bin/sandbox-exec']),
    resolve: fakeResolve,
  });
  assert.equal(probe.best, 'sandbox-exec');
  // 只 deny file-write*，读是 allow default：设置页不能把它说成读隔离。
  assert.equal(probe.readScope, 'unrestricted');
});

test('A-407 探测：Linux 上装了 bwrap 才算可用', () => {
  const none = probeSandbox({ platform: 'linux', pathValue: '/usr/bin:/bin', exists: existsOnly([]) });
  assert.equal(none.best, '');
  assert.match(none.note, /bwrap|没有可直接使用/);

  const withBwrap = probeSandbox({
    platform: 'linux',
    pathValue: '/usr/bin:/bin',
    exists: existsOnly(['/usr/bin/bwrap']),
    resolve: fakeResolve,
  });
  assert.equal(withBwrap.best, 'bwrap');
  assert.deepEqual(withBwrap.levels.sort(), ['filesystem', 'network', 'process']);
});

test('A-407 探测：装了 firejail 但不会构造参数，不能当它可用', () => {
  const probe = probeSandbox({
    platform: 'linux',
    pathValue: '/usr/bin',
    exists: existsOnly(['/usr/bin/firejail']),
    resolve: fakeResolve,
  });
  assert.equal(probe.best, '', '不会正确调用就等于没有');
  assert.match(probe.note, /firejail/);
  assert.equal(probe.mechanisms.find((item) => item.id === 'firejail').available, true);
});

test('A-407 findBinary：按 PATH 与扩展名找，找不到就空串', () => {
  const posix = findBinary('bwrap', {
    platform: 'linux',
    pathValue: '/usr/local/bin:/usr/bin',
    exists: existsOnly(['/usr/bin/bwrap']),
  });
  assert.equal(posix, '/usr/bin/bwrap');
  assert.equal(findBinary('bwrap', { platform: 'linux', pathValue: '/bin', exists: existsOnly([]) }), '');
  assert.equal(findBinary('', {}), '');
});

test('A-407 策略：默认不隔离；非法 mode 回落 off 并给原因', () => {
  assert.equal(normalizeSandboxPolicy(undefined).mode, 'off');
  const bad = normalizeSandboxPolicy({ mode: 'on' });
  assert.equal(bad.mode, DEFAULT_SANDBOX_POLICY.mode);
  assert.match(bad.reason, /未知的沙箱模式/);
});

test('A-407 策略：required 但没有机制时拒绝启动，绝不静默降级', () => {
  const result = resolveSandboxPolicy({
    requested: { mode: 'required' },
    probe: { best: '', levels: [], note: '本机没有可用机制' },
  });
  assert.equal(result.ok, false, '要求隔离却做不到，必须拒绝');
  assert.match(result.reason, /要求沙箱但无法提供/);
});

test('A-407 策略：prefer 在没有机制时按未隔离跑，但把原因说出来', () => {
  const result = resolveSandboxPolicy({
    requested: { mode: 'prefer' },
    probe: { best: '', levels: [], note: '本机没有可用机制' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'off');
  assert.match(result.reason, /没有可用的沙箱机制/);
});

test('A-407 策略：有机制时生效，并如实说明网络没被限制', () => {
  const enforced = resolveSandboxPolicy({
    requested: { mode: 'required', allowNetwork: false },
    probe: { best: 'bwrap', levels: ['filesystem', 'process'], note: '' },
  });
  assert.equal(enforced.ok, true);
  assert.equal(enforced.mode, 'enforced');
  assert.equal(enforced.mechanism, 'bwrap');
  // 机制不支持 network 维度时，不能默认「已关」。
  assert.match(enforced.reason, /不支持限制网络/);
});

test('A-407 参数构造：bwrap 把工作目录挂成可写、系统目录只读，并承接原命令', () => {
  const launch = buildSandboxLaunch({
    mechanism: 'bwrap',
    mechanismPath: '/usr/bin/bwrap',
    command: 'claude',
    args: ['-p', 'hi'],
    cwd: CWD,
    allowNetwork: false,
  });
  assert.ok(launch);
  // 启动用的是探测阶段钉下的绝对路径，不是让 spawn 再按 PATH 解析一次。
  assert.equal(launch.command, '/usr/bin/bwrap');
  assert.ok(launch.args.includes('--unshare-all'));
  assert.ok(launch.args.includes('--die-with-parent'));
  // 不联网时不能出现 --share-net。
  assert.equal(launch.args.includes('--share-net'), false);
  // 工作目录必须是可写挂载，且 chdir 到它；系统目录是只读挂载。
  const bindAt = launch.args.findIndex((item) => item === '--bind');
  assert.equal(launch.args[bindAt + 1], CWD);
  assert.equal(launch.args[bindAt + 2], CWD);
  assert.ok(launch.args.includes('--ro-bind'));
  assert.ok(launch.args.includes('--chdir'));
  // `--` 之后必须原样承接命令与参数。
  const at = launch.args.lastIndexOf('--');
  assert.deepEqual(launch.args.slice(at + 1), ['claude', '-p', 'hi']);
  assert.deepEqual(launch.writableRoots, [CWD]);
});

test('A-407 参数构造：允许联网时 bwrap 用 --share-net 把网络还回去', () => {
  const launch = buildSandboxLaunch({
    mechanism: 'bwrap',
    mechanismPath: '/usr/bin/bwrap',
    command: 'claude',
    args: [],
    cwd: CWD,
    allowNetwork: true,
  });
  assert.ok(launch.args.includes('--share-net'));
});

test('A-407 参数构造：sandbox-exec 的 profile 收紧写权限与网络', () => {
  const launch = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: ['-p', 'hi'],
    cwd: CWD,
    allowNetwork: false,
  });
  assert.ok(launch);
  const profile = launch.args[1];
  assert.match(profile, /\(deny network\*\)/);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.ok(profile.includes(CWD.replace(/\\/g, '\\\\')), '工作目录必须出现在可写白名单里（按 SBPL 转义后）');
  assert.deepEqual(launch.args.slice(-3), ['claude', '-p', 'hi']);
});

test('A-407 参数构造：非系统安装的 CLI 要把安装目录只读挂进去', () => {
  // CI 的 node 在 /opt/hostedtoolcache、用户常用 nvm / ~/.local/bin：
  // 只挂系统目录的话，沙箱里连可执行文件都找不到。
  const toolchain = '/opt/hostedtoolcache/node/22.0.0/x64/bin';
  const launch = buildSandboxLaunch({
    mechanism: 'bwrap',
    mechanismPath: '/usr/bin/bwrap',
    command: `${toolchain}/node`,
    args: ['-e', '1'],
    cwd: CWD,
    readOnlyRoots: [toolchain, 'relative/path', ''],
  });
  assert.ok(launch);
  const binds = launch.args.join('\n');
  assert.ok(binds.includes(`--ro-bind-try\n${toolchain}\n${toolchain}`), '工具目录要以只读方式挂进去');
  // 非绝对路径与空串要被丢掉，不能把相对路径塞进挂载列表。
  assert.equal(binds.includes('relative/path'), false);
  // sandbox-exec 靠 allow default 读得到，不需要额外挂载：profile 里不该出现它。
  const mac = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: `${toolchain}/node`,
    args: [],
    cwd: CWD,
    readOnlyRoots: [toolchain],
  });
  assert.ok(mac);
  assert.equal(mac.args[1].includes(toolchain), false, 'profile 不该把工具目录写进去');
  assert.deepEqual(mac.args.slice(2), [`${toolchain}/node`], '命令本身仍要原样承接');
});

test('A-407 参数构造：不支持的机制返回 null，调用方必须按不支持处理', () => {
  for (const mechanism of ['firejail', 'nsjail', 'nope', '']) {
    assert.equal(
      buildSandboxLaunch({ mechanism, command: 'claude', args: [], cwd: CWD }),
      null,
      `${mechanism || '(空)'} 不该有参数构造`,
    );
  }
});

test('A-407 参数构造：没有绝对机制路径就拒绝，不退回按名字解析', () => {
  // 退回 `spawn('bwrap')` 等于把「用哪个 bwrap」交给 PATH——
  // 探测到一个真 bwrap、启动时用上另一个同名脚本，「enforced」就是假的。
  for (const mechanismPath of ['', 'bwrap', './bwrap']) {
    assert.equal(
      buildSandboxLaunch({
        mechanism: 'bwrap',
        mechanismPath,
        command: 'claude',
        args: [],
        cwd: CWD,
      }),
      null,
      `mechanismPath「${mechanismPath}」不该通过`,
    );
  }
});

test('A-407 参数构造：cwd 内的只读挂载排在 --bind 之后，否则会被盖掉', () => {
  // `cwd/.git` 由编排层特意加成只读：hook 由宿主 git 在沙箱外执行，
  // 写它等于把边界捅出去。挂载是后挂载遮蔽先挂载，顺序错了它就实际可写。
  const gitDir = `${CWD}/.git`;
  const launch = buildSandboxLaunch({
    mechanism: 'bwrap',
    mechanismPath: '/usr/bin/bwrap',
    command: 'claude',
    args: [],
    cwd: CWD,
    readOnlyRoots: [gitDir, '/opt/toolchain'],
  });
  assert.ok(launch);
  const bindAt = launch.args.findIndex((item) => item === '--bind');
  const gitAt = launch.args.indexOf(gitDir);
  const toolAt = launch.args.indexOf('/opt/toolchain');
  assert.ok(bindAt > 0 && gitAt > 0 && toolAt > 0);
  assert.ok(toolAt < bindAt, 'cwd 之外的只读根要排在 --bind 之前');
  assert.ok(gitAt > bindAt, 'cwd 之内的只读路径必须在 --bind 之后重挂');
});

test('A-407 参数构造：SBPL 里的引号与反斜杠被转义，目录名注入不了规则', () => {
  const evil = '/tmp/a" (allow file-write* (subpath "/")) "';
  const launch = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: evil,
    allowNetwork: false,
  });
  assert.ok(launch);
  const profile = launch.args[1];
  // 注入的那条规则必须变成普通字符，而不是一条新规则。
  assert.equal(profile.includes('(allow file-write* (subpath "/"))'), false);
  assert.ok(profile.includes('\\"'), '双引号应当被转义');
});

test('A-407 信任判定：同 uid 可替换的二进制不算隔离边界', () => {
  // Windows 没有 uid 语义：宁可判不可信，也不能给一个查不出属主的「已隔离」。
  const win = defaultTrust('C://tools//bwrap.exe', 'win32');
  assert.equal(win.trusted, false);
  assert.match(win.reason, /Windows/);

  if (process.platform !== 'win32') {
    // 当前用户自己写出来的文件（临时目录）一定不满足「属主 root + 祖先不可写」。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-trust-'));
    const file = path.join(dir, 'bwrap');
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, 0o755);
    const verdict = defaultTrust(file, process.platform);
    assert.equal(verdict.trusted, false, '用户自己拥有的二进制不能作为隔离边界');
  }
});

test('A-407 信任判定：64 层还没走到根，必须失败关闭而不是默认可信', () => {
  // 70 层目录：检查到第 64 层时循环用尽，但根本还没到 `/`。
  // 旧实现这时返回 trusted:true——只要把二进制埋得足够深就能骗过检查。
  const deep = `/${Array.from({ length: 70 }, () => 'a').join('/')}/bwrap`;
  const rootStat = () => ({ uid: 0, mode: 0o755 });
  const verdict = defaultTrust(deep, 'linux', rootStat);
  assert.equal(verdict.trusted, false, '没检查完所有祖先就不能说可信');
  assert.match(verdict.reason, /64 层/);

  // 正常深度仍然要在到达根目录后判可信，不能因为加了上限就一律拒绝。
  assert.equal(defaultTrust('/usr/bin/bwrap', 'linux', rootStat).trusted, true);
});

test('A-407 探测：二进制不可信时 best 为空，且原因说清是属主/权限问题', () => {
  const probe = probeSandbox({
    platform: 'linux',
    pathValue: '/home/u/.local/bin:/usr/bin',
    exists: existsOnly(['/home/u/.local/bin/bwrap']),
    resolve: (found) => ({
      path: found || '',
      trusted: false,
      trustReason: '/home/u/.local/bin 的属主不是 root',
      writableByOthers: false,
      realpathFailed: false,
    }),
  });
  assert.equal(probe.best, '', '不可信的二进制不能被当成可用机制');
  assert.equal(probe.mechanisms[0].trusted, false);
  assert.match(probe.note, /不能作为隔离边界/);
  assert.match(probe.note, /属主不是 root/);
});

test('A-409 参数构造：sandbox-exec 必须把 cwd 内的只读路径重新 deny（否则嵌套项目共享目录可写）', () => {
  const shared = path.join(CWD, 'shared-src');
  const launch = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: CWD,
    readOnlyRoots: [shared, path.join(CWD, '.git')],
  });
  assert.ok(launch);
  const profile = launch.args[1];
  const lines = profile.split('\n');
  const allowIndex = lines.findIndex((line) => line.includes('(allow file-write* (subpath'));
  const denyIndex = lines.findIndex((line) => line.includes(shared.replace(/\\/g, '\\\\')));
  assert.ok(denyIndex > allowIndex, 'deny 必须排在 allow 之后（SBPL 后匹配优先）');
  assert.match(lines[denyIndex], /\(deny file-write\* \(subpath/);
  // 祖先/旁系不加 deny：那会把 cwd 自己也变成只读。
  const outside = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: CWD,
    readOnlyRoots: [path.dirname(CWD)],
  });
  const denyLines = outside.args[1].match(/\(deny file-write\* \(subpath/g) || [];
  assert.equal(denyLines.length, 0, '祖先目录不该被 deny（会把 cwd 一起锁成只读）');

  // `..secret` 是 cwd 下的合法子目录，不是父目录；按 startsWith('..') 判断
  // 会把它漏出 denyWriteRoots，嵌套共享目录又变成可写。
  const dotted = path.join(CWD, '..secret');
  const nested = buildSandboxLaunch({
    mechanism: 'sandbox-exec',
    mechanismPath: '/usr/bin/sandbox-exec',
    command: 'claude',
    args: [],
    cwd: CWD,
    readOnlyRoots: [dotted],
  });
  assert.ok(nested.args[1].includes(dotted.replace(/\\/g, '\\\\')), '`..secret` 必须纳入只读约束');
});
