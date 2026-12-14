import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { BACKUP_FORMAT, createBackup, readManifest, restoreBackup, verifyBackup } from '../src/backup.js';
import { transactionFileFor } from '../src/transaction.js';

function tempDir(t, prefix = 'icolink-backup-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function seed(dataDir) {
  await fsp.mkdir(path.join(dataDir, 'artifacts'), { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'tmp'), { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"version":1}\n');
  await fsp.writeFile(path.join(dataDir, 'sessions.json'), '{"runs":[{"id":"run_1"}]}\n');
  await fsp.writeFile(path.join(dataDir, 'artifacts', 'index.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'mcp-idempotency.json.lock.abc'), 'lock');
  await fsp.writeFile(path.join(dataDir, 'tmp', 'junk.bin'), 'junk');
}

test('备份：包含数据文件，跳过锁与 tmp', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  const { manifest } = await createBackup({ dataDir, outDir, version: '2.0.0-beta.5' });
  const paths = manifest.files.map((item) => item.path).sort();
  assert.deepEqual(paths, ['artifacts/index.json', 'config.json', 'sessions.json']);
  assert.equal(manifest.format, BACKUP_FORMAT);
  assert.equal(manifest.version, '2.0.0-beta.5');
  assert.equal(manifest.totals.files, 3);

  const checked = await verifyBackup(outDir);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.missing, []);
  assert.deepEqual(checked.tampered, []);
});

test('备份：拒绝写入非空目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, 'existing.txt'), 'x');
  await assert.rejects(() => createBackup({ dataDir, outDir }), /不是空的/);
});

test('校验：文件被篡改时拒绝，并列出差异', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(outDir, 'config.json'), '{"tampered":true}\n');
  const checked = await verifyBackup(outDir);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.tampered, ['config.json']);
});

test('校验：清单里的越界路径被拒绝', async (t) => {
  const outDir = tempDir(t);
  await fsp.writeFile(
    path.join(outDir, 'manifest.json'),
    JSON.stringify({
      format: BACKUP_FORMAT,
      app: 'icolink',
      files: [{ path: '../evil.txt', size: 1, sha256: 'a'.repeat(64) }],
    }),
  );
  await assert.rejects(() => readManifest(outDir), /越界路径/);
});

test('恢复：覆盖当前文件，并先给当前数据留一份安全备份', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  const backupRoot = tempDir(t, 'icolink-backups-');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"changed":true}\n');
  const result = await restoreBackup({ backupDir: outDir, dataDir, backupRoot });
  assert.equal(result.restored, 3);
  assert.ok(result.safetyBackup, '应生成恢复前备份');
  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);

  const safety = await verifyBackup(result.safetyBackup);
  assert.equal(safety.ok, true);
  assert.match(await fsp.readFile(path.join(result.safetyBackup, 'config.json'), 'utf8'), /"changed":true/);
});

test('恢复：全新目录直接展开，没有安全备份', async (t) => {
  const source = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(source);
  await createBackup({ dataDir: source, outDir });

  const fresh = path.join(tempDir(t), 'fresh-data');
  const result = await restoreBackup({ backupDir: outDir, dataDir: fresh });
  assert.equal(result.restored, 3);
  assert.equal(result.safetyBackup, null);
  assert.match(await fsp.readFile(path.join(fresh, 'sessions.json'), 'utf8'), /run_1/);
});

test('N28 清单里的反斜杠路径被拒绝（Windows 分隔符穿越）', async (t) => {
  const outDir = tempDir(t);
  for (const evil of ['..\\evil.txt', 'sub\\..\\..\\evil.txt', 'C:\\evil.txt', 'a/./b']) {
    await fsp.writeFile(
      path.join(outDir, 'manifest.json'),
      JSON.stringify({
        format: BACKUP_FORMAT,
        app: 'icolink',
        files: [{ path: evil, size: 1, sha256: 'a'.repeat(64) }],
      }),
    );
    await assert.rejects(() => readManifest(outDir), /备份清单/, `${evil} 必须被拒绝`);
  }
});

test('N27 恢复是整体替换：备份里没有的新文件不会残留', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(dataDir, 'newer.json'), '{"new":true}\n');
  await restoreBackup({ backupDir: outDir, dataDir });

  await assert.rejects(() => fsp.stat(path.join(dataDir, 'newer.json')), /ENOENT/);
  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);
});

test('N22 恢复不沿目标目录里的符号链接写出数据目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  const outside = tempDir(t, 'icolink-outside-');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  // 把 artifacts 换成指向外部的链接。逐文件覆盖会顺着它写到 outside。
  await fsp.rm(path.join(dataDir, 'artifacts'), { recursive: true, force: true });
  await fsp.symlink(outside, path.join(dataDir, 'artifacts'), 'junction');

  await restoreBackup({ backupDir: outDir, dataDir });

  assert.equal(fs.lstatSync(path.join(dataDir, 'artifacts')).isSymbolicLink(), false);
  assert.match(await fsp.readFile(path.join(dataDir, 'artifacts', 'index.json'), 'utf8'), /items/);
  await assert.rejects(() => fsp.stat(path.join(outside, 'index.json')), /ENOENT/);
});

/** 造一份合法备份，再把其中某个路径换掉；返回备份目录。 */
async function tamperWith(t, replace) {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });
  await replace(outDir);
  return outDir;
}

/** 环境不允许建文件链接时返回 false（Windows 未开开发者模式的普通用户）。 */
function symlinkRefused(error) {
  return ['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code);
}

test('R02 备份源文件是指向目录外的符号链接时，校验与恢复都拒绝', async (t) => {
  const outside = tempDir(t, 'icolink-secret-');
  const secret = path.join(outside, 'secret.txt');
  // 内容与被替换掉的那份完全一致：只靠哈希发现不了，必须先拒链接。
  await fsp.writeFile(secret, '{"version":1}\n');
  let linked = false;

  const outDir = await tamperWith(t, async (dir) => {
    const target = path.join(dir, 'config.json');
    await fsp.rm(target, { force: true });
    try {
      await fsp.symlink(secret, target, 'file');
      linked = true;
    } catch (error) {
      if (!symlinkRefused(error)) throw error;
    }
  });

  if (!linked) {
    t.diagnostic('当前环境不允许创建文件符号链接，跳过文件级用例');
    return;
  }
  await assert.rejects(() => verifyBackup(outDir), /符号链接/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /符号链接/);
  // 拒绝必须发生在读内容之前：目录外的文件没有被复制进任何暂存目录。
  assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);
});

test('R02 备份里父目录被换成指向外部的链接时拒绝（目录链接同样解析）', async (t) => {
  const outside = tempDir(t, 'icolink-secret-');
  await fsp.writeFile(path.join(outside, 'index.json'), '{"items":[]}\n');

  const outDir = await tamperWith(t, async (dir) => {
    await fsp.rm(path.join(dir, 'artifacts'), { recursive: true, force: true });
    await fsp.symlink(outside, path.join(dir, 'artifacts'), 'junction');
  });

  await assert.rejects(() => verifyBackup(outDir), /符号链接/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /符号链接/);
  assert.equal(fs.existsSync(path.join(dataDir, 'artifacts', 'index.json')), false);
});

test('R02 清单本身是符号链接时拒绝', async (t) => {
  let linked = false;
  const outDir = await tamperWith(t, async (dir) => {
    const manifest = path.join(dir, 'manifest.json');
    const real = path.join(dir, 'manifest.real.json');
    await fsp.rename(manifest, real);
    try {
      await fsp.symlink(real, manifest, 'file');
      linked = true;
    } catch (error) {
      if (!symlinkRefused(error)) throw error;
    }
  });
  if (!linked) {
    t.diagnostic('当前环境不允许创建文件符号链接，跳过清单链接用例');
    return;
  }
  await assert.rejects(() => readManifest(outDir), /不是普通文件/);
});

test('R02 清单里的路径被换成目录时拒绝（非普通文件）', async (t) => {
  // 与文件链接命中同一段判断，但在任何平台上都能造出来：Windows 没有
  // 开发者模式时建不了文件链接，这条保证「叶子必须是普通文件」始终被测到。
  const outDir = await tamperWith(t, async (dir) => {
    await fsp.rm(path.join(dir, 'config.json'), { force: true });
    await fsp.mkdir(path.join(dir, 'config.json'));
  });
  await assert.rejects(() => verifyBackup(outDir), /非普通文件/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /非普通文件/);
});

test('N21/N39 有活进程时拒绝备份与恢复', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const registry = `${dataDir}.active`;
  await fsp.mkdir(registry, { recursive: true });
  await fsp.writeFile(
    path.join(registry, `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, role: '测试服务', startedAt: new Date().toISOString() }),
  );

  await assert.rejects(() => createBackup({ dataDir, outDir }), /仍在运行/);
  const backup = path.join(tempDir(t), 'backup');
  // 先在没有活进程时做一份合法备份，再验证恢复守卫。
  fs.rmSync(registry, { recursive: true, force: true });
  await createBackup({ dataDir, outDir: backup });
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(
    path.join(registry, `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, role: '测试服务', startedAt: new Date().toISOString() }),
  );
  await assert.rejects(() => restoreBackup({ backupDir: backup, dataDir }), /仍在运行/);
});

test('T02 目标目录上有损坏的事务日志：拒绝恢复，当前数据不动', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  // 模拟上一次恢复到一半、日志还坏了：此时任何新恢复都必须停下来。
  await fsp.writeFile(transactionFileFor(dataDir), '{ broken');
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /未解决的事务/);

  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);
  assert.equal(
    await fsp.readFile(transactionFileFor(dataDir), 'utf8'),
    '{ broken',
    '损坏的日志不能被覆盖或删除',
  );
});

test('T02 恢复成功后不留事务日志与暂存目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });
  await fsp.writeFile(path.join(dataDir, 'newer.json'), '{"new":true}\n');

  await restoreBackup({ backupDir: outDir, dataDir });

  assert.equal(fs.existsSync(transactionFileFor(dataDir)), false, '事务日志必须清掉');
  const base = path.basename(dataDir);
  const leftovers = fs
    .readdirSync(path.dirname(dataDir))
    .filter((name) => name.startsWith(`${base}.`) && name !== `${base}.active`);
  assert.deepEqual(leftovers, [], '不留下 .restore-* / .old-* / .failed-* 之类旁路目录');
});
