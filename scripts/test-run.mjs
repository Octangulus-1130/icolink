#!/usr/bin/env node
/**
 * `npm test` 的入口：先把数据目录指到一个临时目录，再跑 `node --test`。
 *
 * 为什么需要这一层：启动服务的用例大多用「假 core」——只有 config / projects，
 * 没有 `store.storage.indexFile`。`startServer()` 里的 `dataDirOf()` 于是回落到
 * 真实的 `~/.icolink`，十几个测试进程便在**同一份数据目录**上抢同一把短锁
 * （`<数据目录>.active/lock.lock`，只等 5 秒）。机器一忙就会有一个进程等不到，
 * 报「数据目录租约锁被占用」，一次跑出二十几条失败；更糟的是测试会往用户真实的
 * 数据目录里写租约、审计与运行记录。
 *
 * 这里不改任何被测代码：只在子进程环境里设 `ICOLINK_HOME`。`node --test` 派生的
 * 每个测试文件都继承这份环境，于是「多进程共用一份数据目录」这件事仍然被真实
 * 地测到（同一个临时目录），而用户自己的目录一个字都不动。
 *
 * 想跑某几个文件：`npm test -- test/runner.test.js`。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-test-home-'));
// resolveDataDir() 先看 ICOLINK_HOME，CONDUCTOR_HOME 只是老名字，一并设上更稳。
const env = { ...process.env, ICOLINK_HOME: home, CONDUCTOR_HOME: home };

const requested = process.argv.slice(2);
// 默认有界并发：node --test 默认按 CPU 核数一次性拉起全部测试文件，
// 在内存/句柄紧张的机器上会把系统压到 VirtualAlloc/spawn 失败。
// 可用 ICOLINK_TEST_CONCURRENCY 覆盖；命令行显式传 --test-concurrency 时以命令行为准。
const parsedConcurrency = Number.parseInt(String(process.env.ICOLINK_TEST_CONCURRENCY || ''), 10);
const concurrency =
  Number.isInteger(parsedConcurrency) && parsedConcurrency > 0 ? Math.min(parsedConcurrency, 16) : 4;
const hasConcurrency = requested.some(
  (arg) => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='),
);
const args = ['--test', ...(hasConcurrency ? [] : [`--test-concurrency=${concurrency}`]), ...requested];
const child = spawn(process.execPath, args, { stdio: 'inherit', env, windowsHide: true });

const code = await new Promise((resolve) => {
  child.on('error', (error) => {
    console.error(`[test] 无法启动 node --test：${error.message}`);
    resolve(1);
  });
  // 被信号杀掉时 code 是 null：按失败算，别把一次被杀写成通过。
  child.on('exit', (value, signal) => resolve(value ?? (signal ? 1 : 0)));
});

// 服务被 SIGKILL 时可能还占着目录里的文件：重试几次，删不掉也不影响结论。
for (let attempt = 0; attempt < 5; attempt += 1) {
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    break;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

process.exit(code);
