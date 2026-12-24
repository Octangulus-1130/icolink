/**
 * 数据目录租约协议（R01）。
 *
 * 这组用例守的是「谁可以和谁同时写」这条边界，而不是文件里有没有那一行字段：
 *
 * - 写入租约与维护租约互斥，两个方向都要拒绝；
 * - 维护租约先立标记再查写入者，所以「检查完才启动的写进程」也会被挡住；
 * - 死进程留下的残片可以清，**活着的持有者一份都不能动**；
 * - 租约靠 token 识别，同进程嵌套不会写出两份、也不会误删别人的；
 * - 服务端与 MCP 拿不到租约时拒绝启动（fail-closed）。
 *
 * 跨进程部分用真实子进程：这比在同一进程里伪造 PID 文件更接近真实竞态。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DataDirBusyError,
  acquireMaintenanceLease,
  acquireWriteLease,
  activeProcesses,
  hasRegistry,
  holdsMaintenanceLease,
  withMaintenanceLease,
  withWriteLease,
} from '../src/data-lease.js';
import { createBackup, restoreBackup } from '../src/backup.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEASE_MODULE = pathToFileURL(path.join(HERE, '..', 'src', 'data-lease.js')).href;

function tempDir(t, prefix = 'icolink-lease-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function registry(dataDir) {
  return `${path.resolve(dataDir)}.active`;
}

function leaseFiles(dataDir) {
  try {
    return fs.readdirSync(registry(dataDir)).filter((name) => name.endsWith('.lease.json'));
  } catch {
    return [];
  }
}

/** 起一个只活着、什么都不做的进程，用来制造「活 PID」。 */
function sleeper(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  return child;
}

/** 在子进程里跑一段用到 data-lease 的代码，返回 {code, stdout, stderr}。 */
function runChild(source) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

test('写入租约可以被同一进程嵌套获取，但只写一份文件', async (t) => {
  const dataDir = tempDir(t);
  const first = acquireWriteLease(dataDir, '测试写');
  const second = acquireWriteLease(dataDir, '测试写');
  assert.equal(leaseFiles(dataDir).length, 1, '嵌套不应写出第二份租约');
  assert.equal(first.token, second.token);

  second.release();
  assert.equal(leaseFiles(dataDir).length, 1, '内层释放后外层仍然持有');
  first.release();
  assert.equal(leaseFiles(dataDir).length, 0);
});

test('维护租约与写入租约互斥：两个方向都拒绝', async (t) => {
  const dataDir = tempDir(t);

  const writer = acquireWriteLease(dataDir, '桌面服务');
  assert.throws(
    () => acquireMaintenanceLease(dataDir, '备份'),
    (error) => error instanceof DataDirBusyError && /写这个数据目录/.test(error.message),
    '持有写入租约时不能再取维护租约',
  );
  writer.release();

  const maintenance = acquireMaintenanceLease(dataDir, '备份');
  assert.throws(
    () => acquireWriteLease(dataDir, 'MCP 服务'),
    (error) => error instanceof DataDirBusyError && /正在备份/.test(error.message),
    '维护期间不允许新的写进程登记',
  );
  maintenance.release();

  // 两边都释放后应当恢复可用。
  const again = acquireWriteLease(dataDir, '桌面服务');
  assert.ok(again.token);
  again.release();
});

test('维护租约先立标记再查写入者：检查之后出现的写进程会被挡住', async (t) => {
  const dataDir = tempDir(t);
  const lease = acquireMaintenanceLease(dataDir, '恢复');
  assert.equal(holdsMaintenanceLease(dataDir), true);

  const child = await runChild(`
    import { acquireWriteLease } from ${JSON.stringify(LEASE_MODULE)};
    try {
      acquireWriteLease(${JSON.stringify(dataDir)}, '外部写进程');
      console.log('acquired');
    } catch (error) {
      console.log('refused:' + error.code);
    }
  `);
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.stdout, 'refused:DATA_DIR_BUSY');

  lease.release();
  assert.equal(holdsMaintenanceLease(dataDir), false);
});

test('活着的其他进程持租约时，维护租约拒绝并列出 PID 与角色', async (t) => {
  const dataDir = tempDir(t);
  const child = sleeper(t);
  fs.mkdirSync(registry(dataDir), { recursive: true });
  fs.writeFileSync(
    path.join(registry(dataDir), `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, role: '测试服务', startedAt: new Date().toISOString() }),
    'utf8',
  );

  assert.throws(
    () => acquireMaintenanceLease(dataDir, '备份'),
    (error) =>
      error instanceof DataDirBusyError &&
      error.message.includes(`PID ${child.pid}`) &&
      error.message.includes('测试服务') &&
      /仍在运行/.test(error.message) &&
      // PID 会被系统复用：探针只能说「这个号还活着」。判据不能放宽（误删活租约
      // 等于两个写者与一次备份同时跑），但拒绝时必须给出人工恢复路径——
      // 谁占着、登记在哪个目录、确认之后删什么。
      error.message.includes('.active') &&
      /\.lease\.json/.test(error.message),
    '错误里要能看出是谁在跑，也要说清残留登记怎么处理',
  );
  // 拒绝之后不能留下自己的标记，否则下一次备份会以为有别的维护在跑。
  assert.equal(
    fs.existsSync(path.join(registry(dataDir), `${child.pid}.json`)),
    true,
    '外部进程那份旧格式租约不能被当成残片删掉',
  );
  assert.equal(leaseFiles(dataDir).length, 0, '维护租约失败后要撤掉自己的标记');
});

test('死进程的租约会被清理，活进程的一份都不动', async (t) => {
  const dataDir = tempDir(t);
  const live = sleeper(t);
  fs.mkdirSync(registry(dataDir), { recursive: true });
  fs.writeFileSync(
    path.join(registry(dataDir), `${live.pid}.json`),
    JSON.stringify({ pid: live.pid, role: '在跑的服务' }),
    'utf8',
  );
  const deadPid = 2 ** 22 + 12345;
  fs.writeFileSync(
    path.join(registry(dataDir), `${deadPid}.json`),
    JSON.stringify({ pid: deadPid, role: '崩溃的服务' }),
    'utf8',
  );
  // 半截文件：写到一半被杀，读不出 JSON。
  fs.writeFileSync(path.join(registry(dataDir), 'broken-token.lease.json'), '{"pid":', 'utf8');

  const lease = acquireWriteLease(dataDir, '测试写');
  const names = fs.readdirSync(registry(dataDir));
  assert.equal(names.includes(`${deadPid}.json`), false, '死进程租约应被清掉');
  assert.equal(names.includes('broken-token.lease.json'), false, '半截文件应被清掉');
  assert.equal(names.includes(`${live.pid}.json`), true, '活进程租约不能动');
  lease.release();
});

test('租约靠 token 识别：释放不会删掉别人那份', async (t) => {
  const dataDir = tempDir(t);
  const lease = acquireWriteLease(dataDir, '测试写');
  const file = path.join(registry(dataDir), `${lease.token}.lease.json`);
  assert.ok(fs.existsSync(file));

  // 模拟「另一个持有者刚好写了同一 PID 的另一份租约」。
  const foreign = path.join(registry(dataDir), 'foreign-token.lease.json');
  fs.writeFileSync(
    foreign,
    JSON.stringify({ token: 'foreign-token', kind: 'write', pid: process.pid, role: '同一 PID 的另一份' }),
    'utf8',
  );

  lease.release();
  assert.equal(fs.existsSync(file), false, '自己那份应被删除');
  assert.equal(fs.existsSync(foreign), true, '别人的那份不能因为 PID 相同被误删');
  fs.rmSync(foreign);
});

test('activeProcesses 不把自己算进去', async (t) => {
  const dataDir = tempDir(t);
  const lease = acquireWriteLease(dataDir, '测试写');
  assert.deepEqual(activeProcesses(dataDir), [], '自己持有的租约不算「其他进程」');
  lease.release();
});

test('备份自取维护租约；跳过租约时必须已有维护租约', async (t) => {
  const dataDir = tempDir(t);
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{"version":1}\n');
  const outDir = path.join(tempDir(t), 'out');

  await assert.rejects(
    () => createBackup({ dataDir, outDir, lease: false }),
    /必须由维护租约包裹/,
    '跳过租约却没有维护租约时必须拒绝，而不是静默复制',
  );

  // 正常路径：备份自己取维护租约，备份结束后标记清干净。
  await createBackup({ dataDir, outDir });
  assert.equal(holdsMaintenanceLease(dataDir), false);
  const restoreTarget = path.join(tempDir(t), 'restored');
  await restoreBackup({ backupDir: outDir, dataDir: restoreTarget });
  assert.equal(fs.readFileSync(path.join(restoreTarget, 'config.json'), 'utf8'), '{"version":1}\n');
});

test('维护租约包住的操作抛错时也会释放', async (t) => {
  const dataDir = tempDir(t);
  await assert.rejects(
    () =>
      withMaintenanceLease(dataDir, '备份', async () => {
        throw new Error('中途失败');
      }),
    /中途失败/,
  );
  assert.equal(leaseFiles(dataDir).length, 0, '失败路径不能留下租约');
  const lease = acquireWriteLease(dataDir, '测试写');
  lease.release();
});

test('写入租约包住的操作抛错时也会释放', async (t) => {
  const dataDir = tempDir(t);
  await assert.rejects(
    () =>
      withWriteLease(dataDir, '测试写', async () => {
        throw new Error('写失败');
      }),
    /写失败/,
  );
  assert.equal(leaseFiles(dataDir).length, 0);
});

test('服务端与 MCP 在维护期间拒绝启动（fail-closed）', async (t) => {
  const dataDir = tempDir(t);
  const maintenance = acquireMaintenanceLease(dataDir, '备份');
  const serverModule = pathToFileURL(path.join(HERE, '..', 'src', 'server.js')).href;
  const mcpModule = pathToFileURL(path.join(HERE, '..', 'src', 'mcp.js')).href;

  // 两个入口都用「假 core」：数据目录由 store 的落盘文件反推，其余字段够启动即可。
  // `storage.indexFile` 与 `file` 指向同一个目录——MCP 是从前者反推数据目录的。
  const sessions = path.join(dataDir, 'sessions.json');
  const child = await runChild(`
    import { startServer } from ${JSON.stringify(serverModule)};
    import { startMcpServer } from ${JSON.stringify(mcpModule)};
    const core = {
      store: { file: ${JSON.stringify(sessions)}, storage: { indexFile: ${JSON.stringify(sessions)} } },
      config: { settings: {}, mcpClients: [], listHarnessesAsync: async () => [] },
      audit: { prune: () => {} },
    };
    const results = [];
    try {
      await startServer({ core, token: 't' });
      results.push('server:started');
    } catch (error) {
      results.push('server:' + (error.code || 'error'));
    }
    // MCP 的失败路径会直接改 process.exitCode 并返回 null。
    const mcp = startMcpServer({ core, clientId: 'default' });
    results.push('mcp:' + (mcp === null ? 'refused' : 'started'));
    console.log(results.join(','));
    process.exit(0);
  `);
  maintenance.release();

  assert.equal(child.code, 0, child.stderr);
  assert.match(child.stdout, /server:DATA_DIR_BUSY/);
  assert.match(child.stdout, /mcp:refused/);
});

test('多进程共用同一个数据目录：对方收掉空目录不会让取租约失败', async (t) => {
  // 名册目录在租约清空后会被删掉。两个进程交替 acquire/release 时，
  // 一方刚 mkdir 完、另一方把空目录删掉，open(..., 'wx') 会拿到 ENOENT——
  // 这正是 CI 上 macOS 那一次的真实原因（多个测试进程共用 ICOLINK_HOME）。
  const dataDir = tempDir(t);
  const child = runChild(`
    import { acquireWriteLease } from ${JSON.stringify(LEASE_MODULE)};
    for (let i = 0; i < 40; i += 1) {
      try {
        const lease = acquireWriteLease(${JSON.stringify(dataDir)}, '子进程');
        lease.release();
      } catch (error) {
        // 把 syscall 与路径一起带出来：只打一个错误码，下一次复现还是得猜。
        const where = [error.syscall, error.path].filter(Boolean).join(' ');
        console.log('ERR:' + (error.code || '?') + ':' + (error.message || error) + (where ? ' @' + where : ''));
        break;
      }
    }
    console.log('DONE');
  `);
  for (let i = 0; i < 40; i += 1) {
    const lease = acquireWriteLease(dataDir, '父进程');
    lease.release();
  }
  const out = await child;
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /DONE/, '子进程必须跑完全部循环');
  assert.doesNotMatch(out.stdout, /ERR:/, `子进程不该失败：${out.stdout}`);
});

test('短锁残留（持有者已死）不会把数据目录永久锁死', async (t) => {
  const dataDir = tempDir(t);
  fs.mkdirSync(registry(dataDir), { recursive: true });
  const lockFile = path.join(registry(dataDir), 'lock.lock');
  // 没有可读的 owner，且文件年龄足够老：按残片处理。
  fs.writeFileSync(lockFile, '{"pid":', 'utf8');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, old, old);

  const lease = acquireWriteLease(dataDir, '测试写');
  assert.ok(lease.token);
  lease.release();
  assert.equal(fs.existsSync(lockFile), false, '残片锁应被接管并清掉');
});

/* ── T05：handle 释放的幂等性 ─────────────────────────── */

/*
 * 共享计数只有一个，handle 却可以有多个。重复释放同一个 handle 要是也去减计数，
 * 外层多放一次就会把内层还在用的租约删掉：租约文件消失 → 维护租约以为目录空闲 →
 * 备份与写进程同时跑。下面每条都只盯这一件事。
 */

test('T05 单 handle 重复释放：第二次调用没有任何副作用', (t) => {
  const dataDir = tempDir(t);
  const lease = acquireWriteLease(dataDir, '测试写');
  assert.equal(leaseFiles(dataDir).length, 1);

  lease.release();
  assert.equal(leaseFiles(dataDir).length, 0, '第一次释放删掉租约');
  assert.doesNotThrow(() => lease.release(), '重复释放不能抛错');
  assert.equal(leaseFiles(dataDir).length, 0);
  assert.equal(hasRegistry(dataDir), false, '空名册目录应被收掉');

  // 释放干净之后目录必须还能正常用。
  const again = acquireWriteLease(dataDir, '测试写');
  assert.equal(leaseFiles(dataDir).length, 1);
  again.release();
});

test('T05 两层嵌套：外层重复释放不会摘掉内层还在用的租约', (t) => {
  const dataDir = tempDir(t);
  const outer = acquireWriteLease(dataDir, '外层');
  const inner = acquireWriteLease(dataDir, '内层');
  assert.equal(leaseFiles(dataDir).length, 1, '嵌套只写一份');

  outer.release();
  assert.equal(leaseFiles(dataDir).length, 1, '内层还在用');
  outer.release();
  assert.equal(leaseFiles(dataDir).length, 1, '外层重复释放不能再摘一份');
  assert.equal(outer.token, inner.token);

  // 内层仍然有效：此刻不能有维护租约。
  assert.throws(() => acquireMaintenanceLease(dataDir, '备份'), DataDirBusyError);

  inner.release();
  assert.equal(leaseFiles(dataDir).length, 0);
});

test('T05 两层嵌套：内层重复释放不会摘掉外层的租约', (t) => {
  const dataDir = tempDir(t);
  const outer = acquireWriteLease(dataDir, '外层');
  const inner = acquireWriteLease(dataDir, '内层');

  inner.release();
  assert.equal(leaseFiles(dataDir).length, 1);
  inner.release();
  assert.equal(leaseFiles(dataDir).length, 1, '内层重复释放不能让外层陪葬');
  assert.throws(() => acquireMaintenanceLease(dataDir, '备份'), DataDirBusyError);

  outer.release();
  assert.equal(leaseFiles(dataDir).length, 0);
});

test('T05 三层乱序释放：只有最后一个有效 handle 释放才删文件', (t) => {
  const dataDir = tempDir(t);
  const first = acquireWriteLease(dataDir, '一');
  const second = acquireWriteLease(dataDir, '二');
  const third = acquireWriteLease(dataDir, '三');

  second.release();
  assert.equal(leaseFiles(dataDir).length, 1, '还剩两个');
  first.release();
  assert.equal(leaseFiles(dataDir).length, 1, '还剩一个');
  // 已经放过的那个再放一次，不能把最后一个的租约一起摘掉。
  second.release();
  first.release();
  assert.equal(leaseFiles(dataDir).length, 1, '乱序 + 重复都不能提前删');
  third.release();
  assert.equal(leaseFiles(dataDir).length, 0, '最后一个释放后才删');
});

test('T05 已释放的 handle 不能再影响另一个 handle', (t) => {
  const dataDir = tempDir(t);
  const first = acquireWriteLease(dataDir, '一');
  const second = acquireWriteLease(dataDir, '二');

  first.release();
  first.release();
  first.release();
  assert.equal(leaseFiles(dataDir).length, 1, '另一个 handle 仍然持有');

  second.release();
  second.release();
  assert.equal(leaseFiles(dataDir).length, 0);
  assert.doesNotThrow(() => first.release(), '全部释放后再调用也安全');
});

test('T05 维护租约嵌套：重复释放同样不会提前摘掉外层', (t) => {
  const dataDir = tempDir(t);
  const outer = acquireMaintenanceLease(dataDir, '备份');
  const inner = acquireMaintenanceLease(dataDir, '恢复');
  assert.equal(holdsMaintenanceLease(dataDir), true);

  inner.release();
  inner.release();
  assert.equal(leaseFiles(dataDir).length, 1);
  assert.equal(holdsMaintenanceLease(dataDir), true, '外层维护租约仍然有效');

  outer.release();
  assert.equal(leaseFiles(dataDir).length, 0);
  assert.equal(holdsMaintenanceLease(dataDir), false);
});

test('T05 新进程仍然能发现有效的租约（重复释放之后）', async (t) => {
  const dataDir = tempDir(t);
  const outer = acquireWriteLease(dataDir, '外层');
  const inner = acquireWriteLease(dataDir, '内层');
  outer.release();
  outer.release();

  // 换成另一个进程来问：它只能看文件，看不到我们的内存计数。
  const child = await runChild(`
    import { acquireMaintenanceLease } from ${JSON.stringify(LEASE_MODULE)};
    try {
      acquireMaintenanceLease(${JSON.stringify(dataDir)}, '备份').release();
      console.log('granted');
    } catch (error) {
      console.log('refused:' + error.code);
    }
  `);
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.stdout, 'refused:DATA_DIR_BUSY', '内层还在写，别的进程不能开维护');

  inner.release();
  const after = await runChild(`
    import { acquireMaintenanceLease } from ${JSON.stringify(LEASE_MODULE)};
    try {
      acquireMaintenanceLease(${JSON.stringify(dataDir)}, '备份').release();
      console.log('granted');
    } catch (error) {
      console.log('refused:' + error.code);
    }
  `);
  assert.equal(after.stdout, 'granted', '全部释放后应当可以维护');
});

test('T05 释放时删不掉文件：计数不被打乱，下一次进短锁顺手清掉', (t) => {
  if (process.platform === 'win32') {
    t.diagnostic('Windows 上 chmod 不改变 ACL，无法只让 unlink 失败，本用例只在 POSIX 注入');
    return;
  }
  const dataDir = tempDir(t);
  const lease = acquireWriteLease(dataDir, '测试写');
  assert.equal(leaseFiles(dataDir).length, 1);

  // 名册目录只读：unlink 会 EACCES，但释放本身不能抛、也不能把计数搞乱。
  fs.chmodSync(registry(dataDir), 0o500);
  try {
    assert.doesNotThrow(() => lease.release());
  } finally {
    fs.chmodSync(registry(dataDir), 0o700);
  }
  assert.equal(leaseFiles(dataDir).length, 1, '删不掉就留着，但计数已经归零');
  assert.doesNotThrow(() => lease.release(), '重复释放仍然安全');

  // 下一次取租约进短锁时会先清掉这份「自己放掉但没删掉」的租约。
  const again = acquireWriteLease(dataDir, '测试写');
  assert.equal(leaseFiles(dataDir).length, 1, '旧残留被清掉，只剩新的一份');
  again.release();
  assert.equal(leaseFiles(dataDir).length, 0);
});
