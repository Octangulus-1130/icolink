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

function runChild(file, onClaimed) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript(), file], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let claimed = false;
    child.stdout.on('data', (chunk) => {
      out += chunk;
      // 等到第一行结果真的写出来再通知调用方。固定 sleep 会让「子进程冷启动
      // 慢」被误判成「锁没生效」——Windows Node 20 上实测会超过 250ms。
      if (!claimed && out.includes('\n')) {
        claimed = true;
        onClaimed?.();
        // 第一个进程拿到结果后就可以收掉，不用等它的保活定时器。
        setTimeout(() => child.kill(), 900);
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('close', () => resolve({ out, err }));
  });
}

function runOnce(file, body) {
  const script = `
    import { IdempotencyStore, fingerprintWorkflow } from ${JSON.stringify(MODULE)};
    const store = new IdempotencyStore(process.argv[1]);
    ${body}
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, file], {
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
    child.on('close', () => resolve({ out: out.trim(), err: err.trim() }));
  });
}

test('D-03 跨进程工作流幂等：指纹落盘，同内容复用、不同内容冲突', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-wf-idem-proc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = path.join(dir, 'idem.json');
  const base =
    "const base = { workflowId: 'wf_aaaaaaaa', version: 1, params: { target: 'x' }, projectId: '', cwd: 'C:/work', harnessIds: ['a'], mode: 'lead', budget: { policy: 'stop' } }; const hash = fingerprintWorkflow(base);";
  const first = await runOnce(
    file,
    `${base}
    const claimed = store.claim('wf-task-cross01', hash);
    const committed = claimed.reserved ? store.commit('wf-task-cross01', 'run_wf0001', hash) : claimed;
    process.stdout.write(JSON.stringify({ claimed, committed }) + '\\n');`,
  );
  assert.equal(first.err, '', first.err);
  const created = JSON.parse(first.out.split('\n').pop());
  assert.equal(created.claimed.reserved, true);
  assert.equal(created.committed.ok, true);

  const second = await runOnce(
    file,
    `${base}
    const same = store.lookup('wf-task-cross01', hash);
    const changed = store.lookup('wf-task-cross01', fingerprintWorkflow({ ...base, version: 2 }));
    process.stdout.write(JSON.stringify({ same, changed }) + '\\n');`,
  );
  assert.equal(second.err, '', second.err);
  const checked = JSON.parse(second.out.split('\n').pop());
  assert.equal(checked.same.replayed, true);
  assert.equal(checked.same.runId, 'run_wf0001');
  assert.equal(checked.changed.conflict, true);
});

test('C05 跨进程幂等：同一键同时 claim，只有一个拿到 reserved', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-idem-proc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = path.join(dir, 'idem.json');

  // 同步点：第一个子进程已经写完 claim 结果，第二个才开始。固定等待在这里
  // 是竞态——慢机器上第二个会先占位，测试就会报「第一个应拿到占位」。
  let markClaimed;
  const firstClaimed = new Promise((resolve) => {
    markClaimed = resolve;
  });
  const first = runChild(file, markClaimed);
  await firstClaimed;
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
