import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * C05：幂等的跨进程锁要在真实子进程里成立。
 *
 * 单进程测试用两个 Store 实例只能证明「同一进程里的两个对象」；MCP 的实际
 * 用法是每个客户端一个进程。这里起两个 node 子进程，同时用同一个键 claim：
 * 一个拿到 reserved，另一个必须看到 pending，而不是各自启动一轮。
 */

const MODULE = new URL('../src/mcp-idempotency.js', import.meta.url).href;

function childScript() {
  return `
    import { IdempotencyStore } from ${JSON.stringify(MODULE)};
    const store = new IdempotencyStore(process.argv[1]);
    const result = store.claim('task-cross-001', 'hash-cross');
    process.stdout.write(JSON.stringify(result) + '\\n');
    // 拿着锁等一会儿，让第二个进程有机会看到它。
    setTimeout(() => {}, 700);
  `;
}

function runChild(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript(), file], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('close', () => resolve({ out, err }));
    // 第一个进程拿到结果后就可以收掉，不用等它的保活定时器。
    child.stdout.on('data', () => {
      setTimeout(() => child.kill(), 900);
    });
  });
}

test('C05 跨进程幂等：同一键同时 claim，只有一个拿到 reserved', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-idem-proc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'idem.json');

  const first = runChild(file);
  // 给第一个进程一点时间把锁与 pending 行落盘。
  await new Promise((resolve) => setTimeout(resolve, 250));
  const second = runChild(file);

  const [a, b] = await Promise.all([first, second]);
  const parse = (result, name) => {
    assert.equal(result.err.trim(), '', `${name} 子进程报错：${result.err}`);
    const line = result.out.trim().split('\n').filter(Boolean).pop();
    assert.ok(line, `${name} 没有输出`);
    return JSON.parse(line);
  };
  const one = parse(a, '第一个');
  const two = parse(b, '第二个');

  assert.equal(one.reserved, true, `第一个应拿到占位，实际 ${JSON.stringify(one)}`);
  assert.equal(two.reserved, undefined, `第二个不能再占位，实际 ${JSON.stringify(two)}`);
  assert.equal(two.pending, true, `第二个应看到 pending，实际 ${JSON.stringify(two)}`);
});
