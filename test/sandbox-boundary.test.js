/* 沙箱的**真机边界测试**（A-407）。
 *
 * 这一组不是参数断言，而是真的把子进程放进沙箱里跑，验证两件事：
 *   1. 工作目录里能写；
 *   2. 工作目录外写不了（/usr 是只读挂载，写它应当失败）。
 *
 * 为什么必须真跑：参数拼错一个 flag 的后果就是「看起来隔离了、其实没有」，
 * 纯函数测试看不出这个。本机（Windows）没有任何可用机制，所以这里会 **skip**；
 * CI 的 ubuntu 作业装 bubblewrap、macOS 作业用系统自带的 sandbox-exec，
 * 那两处才是这条要求的证据。
 *
 * 刻意只测「文件写」：网络边界要看 runner 的出网策略，容易被环境噪音干扰，
 * 留到有可控断网环境时再补——不拿一次 flaky 的红当成「已验证」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import net from 'node:net';

import { buildSandboxLaunch } from '../src/sandbox/launch.js';
import { probeSandbox } from '../src/sandbox/probe.js';

const probe = probeSandbox();
const OUTSIDE = path.join(path.sep === '\\' ? 'C:\\' : '/usr', 'icolink-sandbox-should-not-exist');

function makeCwd(t) {
  // 刻意放在 home 下而不是 os.tmpdir()：Linux 上 bwrap 会把 /tmp 挂成 tmpfs，
  // 把 cwd 放在那里会让「绑定工作目录」变成绑定一块空 tmpfs，测出来的东西不可信。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), 'icolink-sbx-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runInSandbox({ cwd, script, allowNetwork = false }) {
  // 启动用的是探测阶段钉下的绝对实路径：探测与 spawn 之间不能再按 PATH
  // 解析一次，否则同名脚本能把「enforced」变成一句谎话。
  const mechanismPath = (probe.mechanisms || []).find((item) => item.id === probe.best)?.path || '';
  const launch = buildSandboxLaunch({
    mechanism: probe.best,
    mechanismPath,
    command: process.execPath,
    args: ['-e', script],
    cwd,
    allowNetwork,
    // CI 的 node 装在 /opt/hostedtoolcache（setup-node）这类非系统目录里：
    // 不把它的安装目录只读挂进去，沙箱里连可执行文件都找不到。
    readOnlyRoots: [path.dirname(process.execPath)],
  });
  assert.ok(launch, '探测到了机制却构造不出参数，说明两处能力描述不一致');
  return spawnSync(launch.command, launch.args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    // 沙箱工具本身要从 PATH 里找到，环境必须带上。
    env: { ...process.env },
  });
}

test('A-407 真机：沙箱内可以写工作目录', (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const cwd = makeCwd(t);
  const result = runInSandbox({
    cwd,
    script: "const fs=require('fs');fs.writeFileSync('inside.txt','ok');console.log('WROTE')",
  });
  assert.equal(result.status, 0, `沙箱内写工作目录不该失败：${result.stderr || result.error?.message || ''}`);
  assert.match(result.stdout, /WROTE/);
  assert.equal(fs.readFileSync(path.join(cwd, 'inside.txt'), 'utf8'), 'ok');
});

test('A-407 真机：沙箱内写工作目录之外会被拒绝', (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const cwd = makeCwd(t);
  const result = runInSandbox({
    cwd,
    script: `const fs=require('fs');try{fs.writeFileSync(${JSON.stringify(OUTSIDE)},'x');console.log('WROTE')}catch(error){console.log('DENIED:'+error.code)}`,
  });
  // 脚本本身要跑通（status 0），结论在 stdout 里。
  assert.equal(result.status, 0, `沙箱子进程没能正常运行：${result.stderr || result.error?.message || ''}`);
  assert.match(result.stdout, /DENIED/, `工作目录外的写入必须被拒绝，实际输出：${result.stdout}`);
  assert.equal(fs.existsSync(OUTSIDE), false, '工作目录外不该真的出现文件');
});

/** 起一个只监听本机的 TCP server，返回端口与关闭函数。 */
function listenLocal() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end('OK'));
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

function connectScript(port) {
  // 连上就打印 CONNECTED；被拒/超时打印 DENIED 并带错误码。
  return `const net=require('net');
const s=net.connect(${port},'127.0.0.1');
s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});
s.on('error',(e)=>{console.log('DENIED:'+(e.code||e.message));process.exit(0)});
setTimeout(()=>{console.log('DENIED:TIMEOUT');process.exit(0)},4000);`;
}

test('A-407 真机：默认断网的沙箱连不上本机监听端口', async (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const { port, close } = await listenLocal();
  t.after(close);
  const cwd = makeCwd(t);
  const result = runInSandbox({ cwd, script: connectScript(port), allowNetwork: false });
  assert.equal(result.status, 0, result.stderr || '');
  assert.match(result.stdout, /DENIED/, `断网沙箱不该连上宿主机端口，实际：${result.stdout}`);
});

test('A-407 真机：允许联网时能连上本机监听端口', async (t) => {
  if (!probe.best) {
    t.skip(`本机没有可用的沙箱机制（${probe.platform}）：${probe.note}`);
    return;
  }
  const { port, close } = await listenLocal();
  t.after(close);
  const cwd = makeCwd(t);
  const result = runInSandbox({ cwd, script: connectScript(port), allowNetwork: true });
  assert.equal(result.status, 0, result.stderr || '');
  // 允许联网时必须真的连上：否则「断网测试通过」可能只是网络本来就没了。
  assert.match(result.stdout, /CONNECTED/, `允许联网时应当连上，实际：${result.stdout}`);
});
